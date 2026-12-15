/**
 * scripts/provision-origin-tls.sh: the origin certificate that encrypts the
 * CloudFront-to-origin hop on production.
 *
 * Two halves are driven here. The operator half is run end to end against
 * stand-ins for Terraform's outputs, public DNS, IAM's policy simulator and the
 * host: every precondition it refuses on is pinned beside a run that passes
 * them all and stops only at the typed confirmation, which a test has no
 * terminal to give. The host half is run directly, as the wrapper streams it,
 * against stand-in certbot, openssl, docker, systemctl, rpm, dnf and aws, with
 * scratch paths for the certificate directory, the AWS config and the systemd
 * drop-ins, because what it reports (issued or not, served or not) is what the
 * operator acts on.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { connectingAs, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { detachedRun, handedOnRun } from '../fixtures/productionPasswordHandoff';

const SCRIPT = join(process.cwd(), 'scripts/provision-origin-tls.sh');
const HALF = join(process.cwd(), 'scripts/internal/provision-origin-tls-remote.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');

const HOST = 'origin.example.org';
const ROLE = 'arn:aws:iam::000000000000:role/footbag-production-origin-tls';
const IP = '203.0.113.10';
const ZONE = 'Z0000000000EXAMPLE';

const SOURCE_USER = 'arn:aws:iam::000000000000:user/footbag-production-source-profile';
const KMS_KEY = 'arn:aws:kms:us-east-1:000000000000:key/00000000-0000-0000-0000-000000000000';
const COPY = 'arn:aws:ssm:us-east-1:000000000000:parameter/footbag-host/production/origin-tls';

// An assume-role trust document in the shape get-role returns it.
function trust(principal: unknown, extra: Record<string, unknown> = {}): unknown {
  return { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: principal === undefined ? undefined : { AWS: principal }, Action: 'sts:AssumeRole', ...extra }] };
}

let work: string;

function exec(path: string, lines: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...lines].join('\n') + '\n');
  chmodSync(path, 0o755);
}

describe('provision-origin-tls.sh, the operator half', () => {
  let calls: string;

  beforeEach(() => {
    work = createScratchDir('origin-tls');
    calls = join(work, 'calls.log');
    // terraform output -raw <name>, answered from OUT_<name>.
    exec(join(work, 'terraform'), [
      'name="${!#}"',
      'var="OUT_${name}"',
      'printf "%s" "${!var-}"',
    ]);
    // dig +short ... @resolver <name> <type>, answered from DIG_<type>.
    exec(join(work, 'dig'), [
      `echo "dig $*" >> ${JSON.stringify(calls)}`,
      'type="${!#}"',
      'var="DIG_${type}"',
      'printf "%b" "${!var-}"',
    ]);
    // The edge: the status code curl's -w asks for, from EDGE_STATUS.
    exec(join(work, 'curl'), [
      `echo "curl $*" >> ${JSON.stringify(calls)}`,
      // The public certificate logs, as crt.sh answers for one name.
      `if [[ "$*" == *crt.sh* ]]; then [[ -z "\${CRT_FAIL:-}" ]] || { echo "curl: (22) The requested URL returned error: 502" >&2; exit 22; }; cat ${JSON.stringify(join(work, 'crt.json'))}; exit 0; fi`,
      'printf "%s" "${EDGE_STATUS:-200}"',
    ]);
    // iam simulate-principal-policy: a model of the challenge and application
    // roles' policies as Terraform writes them, one "<action> <decision>" line
    // per action asked, each widened by one case's variable; iam get-role: the
    // trust, from TRUST; cloudfront get-distribution-config: the live origin's
    // protocol.
    exec(join(work, 'aws'), [
      `echo "aws $*" >> ${JSON.stringify(calls)}`,
      '[[ "$1 $2" == "cloudfront get-distribution-config" ]] && { echo "${ORIGIN_POLICY:-https-only}"; exit 0; }',
      '[[ "$1 $2" == "ssm get-parameter" ]] && { echo "${COPY_FP-AA}"; exit 0; }',
      `[[ "$1 $2" == "iam get-role" ]] && { cat "\${TRUST_FILE:-${join(work, 'trust.json')}}"; exit 0; }`,
      'shift 2; actions=(); src="" res="" names="" types="" param=""',
      'while (( $# )); do case "$1" in',
      '  --policy-source-arn) src="$2"; shift 2 ;;',
      '  --resource-arns) res="$2"; shift 2 ;;',
      '  --action-names) shift; while (( $# )) && [[ "$1" != --* ]]; do actions+=("$1"); shift; done ;;',
      '  --context-entries) shift; while (( $# )) && [[ "$1" != --* ]]; do v="${1#*ContextKeyValues=}"; v="${v%,ContextKeyType=*}"',
      '      case "$1" in *NormalizedRecordNames*) names="$v" ;; *RecordTypes*) types="$v" ;; *PARAMETER_ARN*) param="$v" ;; esac; shift; done ;;',
      '  *) shift ;;',
      'esac; done',
      'copy="arn:aws:ssm:us-east-1:000000000000:parameter/footbag-host/production/origin-tls"',
      'every() { local list="$1" ok="$2" one; [[ -n "$list" ]] || return 1; IFS=, read -ra all <<<"$list"; for one in "${all[@]}"; do [[ " $ok " == *" $one "* ]] || return 1; done; }',
      'decide() {',
      '  local a="$1"',
      '  [[ " ${ALSO_ALLOWED_ACTIONS:-} " == *" $a "* ]] && { echo allowed; return; }',
      '  [[ " ${DENIED_ACTIONS:-} " == *" $a "* ]] && { echo implicitDeny; return; }',
      '  if [[ "$src" == *app-runtime ]]; then',
      '    [[ "$a" == ssm:GetParameter && ( "$res" == *:parameter/footbag/production/* || -n "${APP_READS_COPY:-}" ) ]] && { echo allowed; return; }',
      '    echo implicitDeny; return',
      '  fi',
      '  case "$a" in',
      '    route53:ChangeResourceRecordSets)',
      '      [[ "$res" == "arn:aws:route53:::hostedzone/Z0000000000EXAMPLE" || -n "${ANY_ZONE:-}" ]] || { echo implicitDeny; return; }',
      '      if [[ -z "$names" && -z "$types" ]]; then [[ -n "${NO_NULL_TEST:-}" ]] && echo allowed || echo implicitDeny; return; fi',
      // A name ALSO_ALLOWED widens the policy to is writable under any type.
      '      every "$names" "${ALSO_ALLOWED:-} ${ALLOWED_NAME:-_acme-challenge.origin.example.org}" && every "$names" "${ALSO_ALLOWED:-}" && { echo allowed; return; }',
      '      every "$names" "${ALLOWED_NAME:-_acme-challenge.origin.example.org} ${ALSO_ALLOWED:-}" && every "$types" "TXT ${ALSO_ALLOWED_TYPES:-}" && echo allowed || echo implicitDeny ;;',
      '    route53:ListHostedZones|route53:GetChange) echo allowed ;;',
      '    ssm:GetParameter|ssm:PutParameter) [[ "$res" == "$copy"/* || -n "${ANY_PARAMETER:-}" ]] && echo allowed || echo implicitDeny ;;',
      '    kms:*) [[ "$param" == "$copy"/fullchain || "$param" == "$copy"/privkey || "$param" == "$copy"/account || -n "${ANY_KMS:-}" ]] && echo allowed || echo implicitDeny ;;',
      '    *) echo implicitDeny ;;',
      '  esac',
      '}',
      'for a in "${actions[@]}"; do [[ "$a" == "${DROP_RESULT:-none}" ]] && continue; echo "$a $(decide "$a")"; done',
    ]);
    // The host: answers the identity probe, records every other session.
    exec(join(work, 'ssh-host.sh'), [
      'case "$*" in *footbag-host-identity*) cat >/dev/null; printf -- "---FOOTBAG-HOST-ENV---\\nproduction\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n"; exit 0 ;; esac',
      'IFS= read -r pass',
      `body="$(cat)"; mode="$(grep -m1 '^MODE=' <<<"$body")"; echo "session $mode" >> ${JSON.stringify(calls)}`,
      `grep '^CERTS_' <<<"$body" >> ${JSON.stringify(calls)}`,
      '[[ "$mode" == MODE=renew ]] && echo "---FOOTBAG-FINGERPRINT-BEFORE--- ${MARK_BEFORE-AA}"',
      '[[ "$mode" == MODE=issue ]] && echo "---FOOTBAG-ISSUED--- ${ISSUED-new}"',
      'echo "---FOOTBAG-FINGERPRINT-DISK--- ${MARK_DISK-AA}"; echo "---FOOTBAG-FINGERPRINT-SERVED--- ${MARK_SERVED-AA}"; echo "---FOOTBAG-NOT-AFTER--- 2027-02-23 12:00:00Z"',
      '[[ "$mode" == MODE=status ]] || echo "---FOOTBAG-FINGERPRINT-COPY--- ${MARK_COPY-${MARK_DISK-AA}}"',
    ]);
    writeFileSync(join(work, 'crt.json'), '[]');
    writeFileSync(join(work, 'known_hosts'),'footbag-production ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    // The challenge role's trust as Terraform writes it.
    writeFileSync(join(work, 'trust.json'), JSON.stringify(trust(SOURCE_USER), null, 4));
    // The cutover log's zone-move section, as the operator records the
    // delegation's convergence there.
    cutoverLog = join(work, 'CUTOVER_LOG.md');
    writeFileSync(cutoverLog, `### 4a. Zone move.\n\n| Row | Value |\n|---|---|\n| Delegation converged | ${CONVERGED} |\n`);
  });
  afterEach(() => removeScratch(work));

  // The delegation converged at CONVERGED; the run's clock reads a minute past
  // the 90000-second wait unless a case moves it.
  const CONVERGED = '2026-12-01T10:00Z';
  const CONVERGED_EPOCH = Date.UTC(2026, 11, 1, 10, 0) / 1000;
  let cutoverLog = '';

  const READY: NodeJS.ProcessEnv = {
    OUT_origin_hostname: HOST,
    OUT_origin_tls_role_arn: ROLE,
    OUT_lightsail_static_ip: IP,
    OUT_route53_zone_id: ZONE,
    OUT_kms_key_arn: KMS_KEY,
    OUT_route53_name_servers: '["ns-1.awsdns-01.org", "ns-2.awsdns-02.net"]',
    OUT_cloudfront_distribution_id: 'E2EXAMPLE0DIST',
    OUT_cloudfront_domain: 'd1234abcdef8.cloudfront.net',
    DIG_NS: 'ns-1.awsdns-01.org.\\nns-2.awsdns-02.net.\\n',
    DIG_A: `${IP}\\n`,
    DIG_CAA: '0 issue "letsencrypt.org"\\n0 issuewild ";"\\n',
    FOOTBAG_ORIGIN_TLS_NOW: String(CONVERGED_EPOCH + 90000 + 60),
  };

  function env(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...connectingAs(SHARED_ACCOUNT, work),
      ...awsIdentityStubEnv(work),
      TF_OUTPUT_BIN: join(work, 'terraform'),
      FOOTBAG_ORIGIN_TLS_AWS_BIN: join(work, 'aws'),
      FOOTBAG_ORIGIN_TLS_DIG_BIN: join(work, 'dig'),
      FOOTBAG_ORIGIN_TLS_CURL_BIN: join(work, 'curl'),
      FOOTBAG_ORIGIN_TLS_CUTOVER_LOG: cutoverLog,
      FOOTBAG_HOST_SSH_BIN: join(work, 'ssh-host.sh'),
      FOOTBAG_KNOWN_HOSTS: join(work, 'known_hosts'),
      FOOTBAG_CR_REPORT_TO: '',
      ...READY,
      ...extra,
    };
  }

  // Production's password is never read from a redirected stdin: a calling run
  // hands it on a pipe with the marker, so a production case is run that way,
  // and one given no password runs detached with nothing handed on.
  function run(args: string[], extra: NodeJS.ProcessEnv = {}, input = 'stub-sudo-pass\n') {
    const production = args[args.indexOf('--target') + 1] === 'production';
    const r = !production
      ? spawnSync('bash', [SCRIPT, ...args], {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input,
        env: env(extra),
        ...SPAWN_GUARD,
      })
      : input
        ? handedOnRun(['bash', SCRIPT, ...args], input.replace(/\n$/, ''), env(extra), process.cwd())
        : detachedRun(['bash', SCRIPT, ...args], env(extra), '', process.cwd());
    const stderr = r.stderr ?? '';
    return {
      status: r.status,
      stdout: r.stdout ?? '',
      stderr,
      report: stderr.slice(stderr.indexOf('==== Closing report')),
      calls: existsSync(calls) ? readFileSync(calls, 'utf-8') : '',
    };
  }

  it('rejects an unknown argument', () => {
    // Defect caught: a mistyped flag read as the issuing run.
    const r = run(['--target', 'production', '--bogus']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown argument '--bogus'/);
  });

  it('refuses staging, which has no name of its own to certify', () => {
    // Defect caught: an issue attempted for a host whose hop is plaintext by
    // design, burning Let's Encrypt's rate limit on a name that cannot validate.
    const r = run(['--target', 'staging', '--dry-run']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--target must be 'production'/);
  });

  it('prints the plan on a dry run and connects to nothing', () => {
    // Defect caught: a dry run that reads Terraform, DNS or the host, so the
    // plan cannot be read safely before the zone has moved.
    const r = run(['--target', 'production', '--dry-run'], {}, '');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/staging authority and then its production one/);
    expect(r.calls).toBe('');
  });

  it('refuses while the origin record and its role do not exist', () => {
    // Defect caught: an issue attempted before enable_origin_record, against
    // a name no zone answers for.
    const r = run(['--target', 'production'], { OUT_origin_hostname: '', OUT_origin_tls_role_arn: '' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/enable_origin_record is off/);
    expect(r.calls).toBe('');
  });

  it.each([
    ['the domain is still delegated away from Route 53', { DIG_NS: 'ns1.legacy-host.example.\\n' }, /ns1\.legacy-host\.example[\s\S]*not delegated to the Route 53 zone/],
    ['the domain is delegated to Route 53 nameservers of another zone', { DIG_NS: 'ns-9.awsdns-09.com.\\nns-2.awsdns-02.net.\\n' }, /ns-9\.awsdns-09\.com[\s\S]*not delegated to the Route 53 zone/],
    ['the origin name resolves elsewhere', { DIG_A: '198.51.100.7\\n' }, /resolves to '198\.51\.100\.7', not the host's static address/],
    ['the origin name does not resolve', { DIG_A: '' }, /resolves to '', not the host's static address/],
    ['the CAA record does not permit Let\'s Encrypt', { DIG_CAA: '0 issue "amazon.com"\\n' }, /does not permit Let's Encrypt/],
  ])('refuses before touching the host when %s', (_label, env, message) => {
    // Defect caught: a DNS-01 challenge Let's Encrypt cannot see, or one its
    // CAA check refuses, run against the host anyway and counted against the
    // name's failed-validation limit.
    const r = run(['--target', 'production'], env);
    expect(r.status).toBe(1);
    expect(r.report).toMatch(message);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it('refuses when the role cannot write the challenge record', () => {
    // Defect caught: certbot's challenge failing on the host part way, after
    // certbot was installed and the profile written.
    const r = run(['--target', 'production'], { ALLOWED_NAME: 'nothing' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/may not write TXT _acme-challenge\.origin\.example\.org/);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it.each([
    ['the apex', 'example.org'],
    ['www', 'www.example.org'],
    ['another TXT name', '_acme-challenge.example.org'],
    ['the origin record itself', 'origin.example.org'],
  ])('refuses when the role can also write %s', (_label, name) => {
    // Defect caught: a challenge role wider than its one record, so a host
    // compromise reaches the zone, accepted because issuance would still work.
    const r = run(['--target', 'production'], { ALSO_ALLOWED: name });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/its reach is wider than the challenge record/);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it.each([
    ['another type at the challenge name', { ALSO_ALLOWED_TYPES: 'CNAME' }, /the challenge role may write CNAME _acme-challenge\.origin\.example\.org \(IAM: allowed/],
    ['TXT beside another type in one request', { ALSO_ALLOWED_TYPES: 'A' }, /may write TXT and A _acme-challenge\.origin\.example\.org in one request/],
    ['a request naming no record and no type', { NO_NULL_TEST: '1' }, /may write the zone in a request naming no record and no type/],
    ['the challenge record in another zone', { ANY_ZONE: '1' }, /may write TXT _acme-challenge\.origin\.example\.org in another hosted zone/],
    ['a zone action beyond the challenge', { ALSO_ALLOWED_ACTIONS: 'route53:DeleteHostedZone' }, /may delete or reshape the hosted zone \(IAM: allowed for route53:DeleteHostedZone\)/],
    ['a parameter outside the copy', { ANY_PARAMETER: '1' }, /may read or write \/footbag\/production\/secrets\/stripe_secret_key/],
    ['the application key for another secret', { ANY_KMS: '1' }, /may decrypt another parameter's secret under the application key/],
  ])('refuses when the challenge role can also reach %s', (_label, env, message) => {
    // Defect caught: a challenge role wider than its record and its copy, so a
    // host compromise reaches the zone's other records, the zone itself or
    // the platform's other secrets, accepted because issuance would still work.
    const r = run(['--target', 'production'], env);
    expect(r.status).toBe(1);
    expect(r.report).toMatch(message);
    expect(r.report).toMatch(/its reach is wider than the challenge record and its copy; nothing was changed/);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it('refuses when the application role can read the certificate copy', () => {
    // Defect caught: the origin's private key readable by the web application,
    // which reads every parameter it is granted.
    const r = run(['--target', 'production'], { APP_READS_COPY: '1' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/the application role may read the copy's fullchain \(IAM: allowed for ssm:GetParameter\); the origin's private key must be beyond the web application's reach/);
    expect(r.calls).toMatch(/--policy-source-arn arn:aws:iam::000000000000:role\/footbag-production-app-runtime --action-names ssm:GetParameter --resource-arns arn:aws:ssm:us-east-1:000000000000:parameter\/footbag-host\/production\/origin-tls\/fullchain/);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it.each([
    ['list the hosted zones', 'route53:ListHostedZones', /may not list the hosted zones \(IAM: implicitDeny for route53:ListHostedZones\)/],
    ['read its change', 'route53:GetChange', /may not read the status of its change/],
    ['write the copy', 'ssm:PutParameter', /may not read and write the copy's fullchain \(IAM: implicitDeny for ssm:PutParameter\)/],
    ['encrypt the copy\'s secrets', 'kms:GenerateDataKey', /may not encrypt and decrypt the copy's fullchain under the application key \(IAM: implicitDeny for kms:GenerateDataKey\)/],
  ])('refuses when the challenge role cannot %s', (_label, action, message) => {
    // Defect caught: certbot's challenge, or the copy a fresh instance
    // restores from, failing on the host after the issue, when the missing
    // grant could have been read before anything was changed.
    const r = run(['--target', 'production'], { DENIED_ACTIONS: action });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(message);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it('refuses when IAM answers for fewer actions than it was asked about', () => {
    // Defect caught: one decision read as the answer for every action asked,
    // so an action IAM never judged passes as allowed or denied.
    const r = run(['--target', 'production'], { DROP_RESULT: 'kms:Decrypt' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/IAM returned no decision for kms:Decrypt on the copy's fullchain under the application key/);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it.each([
    ['a second principal', trust([SOURCE_USER, 'arn:aws:iam::000000000000:user/someone-else']), /trust names 'arn:aws:iam::000000000000:user\/footbag-production-source-profile arn:aws:iam::000000000000:user\/someone-else'/],
    ['any principal', trust('*'), /trust names '\*'/],
    ['the account root in place of the user', trust('arn:aws:iam::000000000000:root'), /trust names 'arn:aws:iam::000000000000:root'/],
    ['a deleted user, left as its unique id', trust('AIDA0000000000EXAMPLE'), /trust names 'AIDA0000000000EXAMPLE'/],
    ['a service principal beside the user', { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { AWS: SOURCE_USER, Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' }] }, /a principal other than an IAM user/],
    ['a condition', trust(SOURCE_USER, { Condition: { Bool: { 'aws:MultiFactorAuthPresent': 'false' } } }), /carries a condition/],
  ])('refuses when the challenge role\'s trust names %s', (_label, doc, message) => {
    // Defect caught: a principal other than the host's source-profile user
    // able to assume the role that writes the zone and holds the origin key,
    // which a simulation of the role's own policies never reads.
    writeFileSync(join(work, 'trust.json'), JSON.stringify(doc, null, 4));
    const r = run(['--target', 'production']);
    expect(r.status).toBe(1);
    expect(r.report).toMatch(message);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it('passes every precondition and then waits for a typed APPLY it cannot get without a terminal', () => {
    // Defect caught: a precondition that refuses a correct estate, so the
    // script could never issue; or an issue sent without the confirmation.
    const r = run(['--target', 'production']);
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/delegated to Route 53, origin\.example\.org resolves to 203\.0\.113\.10/);
    expect(r.report).toMatch(/may write the TXT record _acme-challenge\.origin\.example\.org, list the zones and read its change, and was refused/);
    expect(r.report).toMatch(/not confirmed; nothing was changed/);
    expect(r.calls).not.toMatch(/session MODE=issue/);
    // Fourteen zone questions, eleven on the copy, three beyond it.
    expect((r.calls.match(/simulate-principal-policy/g) ?? []).length).toBe(28);
    expect(r.calls).toMatch(/ContextKeyValues=_acme-challenge\.origin\.example\.org,example\.org,ContextKeyType=stringList/);
    expect(r.report).toMatch(/the challenge role may read and write the five copy parameters and use the application key for the copy's secrets alone, and the application role may not read the copy/);
    expect(r.report).toMatch(/only footbag-production-source-profile may assume the challenge role/);
    // The copy's secrets are asked about with the context Parameter Store
    // sends, naming the parameter, or the simulation proves nothing of the key.
    expect(r.calls).toContain(`--resource-arns ${KMS_KEY} --context-entries ContextKeyName=kms:EncryptionContext:PARAMETER_ARN,ContextKeyValues=${COPY}/privkey,ContextKeyType=string`);
  });

  it('asks every public DNS question of the resolver the shared delegation library names', () => {
    // Defect caught: this script and the other steps that wait on the zone
    // move reading two different resolvers, so one says converged while the
    // other still sees the legacy delegation.
    const lib = readFileSync(join(process.cwd(), 'scripts/lib/delegation-converged.sh'), 'utf-8');
    const resolver = /\nDELEGATION_RESOLVER="([\d.]+)"\n/.exec(lib)![1];
    const r = run(['--target', 'production']);
    const digs = r.calls.split('\n').filter((l) => l.startsWith('dig '));
    expect(digs.length, r.report).toBeGreaterThanOrEqual(3);
    for (const d of digs) expect(d).toContain(`@${resolver} `);
  });

  it.each([
    ['the cutover log is missing', { FOOTBAG_ORIGIN_TLS_CUTOVER_LOG: '/nonexistent/CUTOVER_LOG.md' }, /no cutover log at \/nonexistent\/CUTOVER_LOG\.md/],
    ['the delegation converged under 90000 seconds ago', { FOOTBAG_ORIGIN_TLS_NOW: String(CONVERGED_EPOCH + 89999) }, /89999 seconds ago; the origin certificate's issue waits 90000 seconds/],
  ])('refuses to issue, before any DNS read or session, when %s', (_label, extra, message) => {
    // Defect caught: an issue started while some validation resolver still
    // holds the legacy nameserver set from before the move, so Let's Encrypt
    // reads the challenge from a zone without it and counts a failed
    // validation against the name.
    const r = run(['--target', 'production'], extra);
    expect(r.status).toBe(1);
    expect(r.report).toMatch(message);
    expect(r.calls).not.toMatch(/^dig /m);
    expect(r.calls).not.toMatch(/session MODE=issue/);
  });

  it('runs --status before the origin record exists, and nothing else', () => {
    // Defect caught: the read-only check of the host's certbot refused until
    // the zone moves, or an issue reachable with no record behind it.
    const r = run(['--target', 'production', '--status'], { OUT_origin_hostname: '', OUT_origin_tls_role_arn: '' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toMatch(/session MODE=status/);
  });

  it('reads the state on --status without simulating or issuing', () => {
    // Defect caught: a status read that changes the host or calls IAM.
    const r = run(['--target', 'production', '--status']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toMatch(/session MODE=status/);
    expect(r.calls).not.toMatch(/simulate|MODE=issue/);
  });

  it.each([
    ['holds the certificate on the host', {}, 0, /the Parameter Store copy holds the certificate on footbag-production \(sha256 AA\)/],
    ['is the placeholder before any issue', { COPY_FP: 'none', MARK_DISK: '' }, 0, /no origin certificate has been issued yet, and the copy is its placeholder/],
    ['holds another certificate', { COPY_FP: 'BB' }, 0, /copy holds 'BB', not the certificate on footbag-production \('AA'\)[\s\S]*An issue run on a certificate that holds issues nothing and writes the copy again/],
  ])('on --status, says whether the Parameter Store copy %s', (_label, env, status, message) => {
    // Defect caught: a stale copy found only when a fresh instance restores
    // an older certificate, or a placeholder read as a stale copy.
    const r = run(['--target', 'production', '--status'], env);
    expect(r.status, r.stderr).toBe(status);
    expect(r.report).toMatch(message);
    expect(r.calls).toMatch(/aws ssm get-parameter --name \/footbag-host\/production\/origin-tls\/fingerprint --query Parameter\.Value/);
    expect(r.calls).not.toMatch(/--with-decryption/);
  });

  it('refuses to report an issue done when the host does not report the copy holding the certificate', () => {
    // Defect caught: an issue reported done whose certificate no fresh
    // instance could restore.
    const r = issueAtTerminal({ MARK_COPY: 'BB' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/did not report the Parameter Store copy holding the certificate on disk \(AA\)/);
  });

  it('refuses a forced renewal while CloudFront still reaches the origin over plaintext', () => {
    // Defect caught: a forced renewal, which spends one of the name's five
    // issues a week, run before the hop is https-only, where it proves
    // nothing about CloudFront accepting the renewed certificate.
    const r = run(['--target', 'production', '--force-renewal'], { ORIGIN_POLICY: 'http-only' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/'http-only', not https-only/);
    expect(r.calls).not.toMatch(/session MODE=renew/);
  });

  it('passes the forced renewal\'s preconditions and then waits for a typed APPLY it cannot get without a terminal', () => {
    // Defect caught: a renewal sent without the confirmation, or a
    // precondition that refuses a correct estate.
    const r = run(['--target', 'production', '--force-renewal']);
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/not confirmed; nothing was changed/);
    expect(r.calls).not.toMatch(/session MODE=renew/);
  });

  /** A forced renewal at a terminal, APPLY typed, the credential on stdin. */
  function renewAtTerminal(extra: NodeJS.ProcessEnv) {
    const inner = `printf 'stub-sudo-pass\\n' | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash ${JSON.stringify(SCRIPT)} --target production --force-renewal; echo "EXIT=$?"`;
    const r = spawnAtTerminal(inner, { cwd: process.cwd(), typed: 'APPLY\n', env: env(extra) });
    const out = r.stdout ?? '';
    const m = out.match(/EXIT=(\d+)/);
    return { status: m ? Number(m[1]) : -1, out, calls: existsSync(calls) ? readFileSync(calls, 'utf-8') : '' };
  }

  function issueAtTerminal(extra: NodeJS.ProcessEnv) {
    const inner = `printf 'stub-sudo-pass\\n' | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash ${JSON.stringify(SCRIPT)} --target production; echo "EXIT=$?"`;
    const r = spawnAtTerminal(inner, { cwd: process.cwd(), typed: 'APPLY\n', env: env(extra) });
    const out = r.stdout ?? '';
    const m = out.match(/EXIT=(\d+)/);
    return { status: m ? Number(m[1]) : -1, out };
  }

  it('after an issue, proves the Parameter Store copy holds the certificate nginx serves', () => {
    // Defect caught: the issue's own success reading never checked against
    // the copy, beside the refusal below.
    const r = issueAtTerminal({ ISSUED: 'new' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/the Parameter Store copy a fresh instance restores from holds that certificate/);
  });

  it('fails a forced renewal when the host does not report the copy holding the renewed certificate', () => {
    // Defect caught: a renewal reported done while a fresh instance would
    // restore the certificate before it.
    const r = renewAtTerminal({ MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'BB', MARK_COPY: 'AA' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/did not report the Parameter Store copy holding the renewed certificate \(BB\)/);
  });

  // The public certificate logs. Let's Encrypt allows five certificates for one
  // exact name in seven days, and a refused sixth stops go-live for days.
  const NOW_SEC = CONVERGED_EPOCH + 90000 + 60;
  const DAY = 86400;
  /**
   * One log entry as crt.sh returns it: the fields and time format of the row
   * captured from crt.sh on 2026-11-08 in the certificate-transparency suite,
   * with this name and Let's Encrypt's issuer.
   */
  const logged = (serial: string, agoSec: number, o: Record<string, unknown> = {}) => ({
    issuer_ca_id: 295814,
    issuer_name: "C=US, O=Let's Encrypt, CN=R11",
    common_name: HOST,
    name_value: HOST,
    id: 10034592,
    not_before: new Date((NOW_SEC - agoSec) * 1000).toISOString().slice(0, 19),
    not_after: new Date((NOW_SEC - agoSec + 90 * DAY) * 1000).toISOString().slice(0, 19),
    serial_number: serial,
    result_count: 2,
    ...o,
  });
  const logs = (entries: unknown) => writeFileSync(join(work, 'crt.json'), JSON.stringify(entries));
  const five = () => [1, 2, 3, 4, 5].map((n) => logged(`0${n}`, n * DAY));

  it('refuses a sixth renewal in seven days before asking, naming when the next may run', () => {
    // Defect caught: a renewal spent against Let's Encrypt's refusal, or the
    // operator told a time at which it would still be refused.
    logs(five());
    const r = renewAtTerminal({});
    expect(r.status).toBe(1);
    const free = new Date((NOW_SEC - 5 * DAY + 7 * DAY) * 1000).toISOString().slice(0, 19);
    expect(r.out).toContain(`issued 5 certificates for ${HOST} in the last 7 days, which is its limit; nothing was changed. Run this again after ${free}Z.`);
    expect(r.out).not.toMatch(/Type 'APPLY'/);
    expect(r.calls).not.toMatch(/session MODE=renew/);
  });

  it('counts each certificate once, and only this name\'s, from Let\'s Encrypt, inside seven days', () => {
    // Defect caught: a pre-certificate, an older certificate, another name's
    // or another authority's counted, so a renewal that would succeed is
    // refused.
    logs([
      ...five().slice(0, 4),
      logged('01', DAY),
      logged('06', 7 * DAY + 60),
      logged('07', DAY, { name_value: `${HOST}\nwww.example.org` }),
      logged('08', DAY, { name_value: `x.${HOST}` }),
      logged('09', DAY, { issuer_name: 'C=US, O=Google Trust Services, CN=WR1' }),
    ]);
    const r = renewAtTerminal({ MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'BB' });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toMatch(/session MODE=renew/);
  });

  it('sends an issue the count, so the host refuses only one it would really make', () => {
    // Defect caught: a re-run on a certificate that holds refused at the
    // limit, though it issues nothing; or a count the host never hears of.
    logs(five());
    const r = issueAtTerminal({ ISSUED: 'existing' });
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(calls, 'utf-8')).toMatch(/^CERTS_THIS_WEEK=5$/m);
  });

  it('warns and carries on when the logs cannot be read, and only when one was issued', () => {
    // Defect caught: the log site being down blocking go-live, or the run
    // saying nothing about a limit it could not check.
    for (const broken of [{ CRT_FAIL: '1' }, {}]) {
      writeFileSync(join(work, 'crt.json'), '<html>502 Bad Gateway</html>');
      const r = renewAtTerminal({ MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'BB', ...broken });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toMatch(/the certificate logs could not be read \(.+\), so how many/);
    }
    const issued = issueAtTerminal({ CRT_FAIL: '1' });
    expect(issued.status, issued.out).toBe(0);
    expect(issued.out).toMatch(/the certificate logs could not be read/);
    expect(issueAtTerminal({ CRT_FAIL: '1', ISSUED: 'existing' }).out).not.toMatch(/the certificate logs could not be read/);
  });

  it('after a forced renewal, proves nginx serves the new certificate and CloudFront still answers through the hop', () => {
    // Defect caught: a renewal reported done while the reload hook never ran
    // or CloudFront refuses the new certificate, found only sixty days later
    // when the first real renewal leaves every visitor on 502.
    const r = renewAtTerminal({ MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'BB' });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toMatch(/session MODE=renew/);
    expect(r.calls).toMatch(/^curl .*https:\/\/d1234abcdef8\.cloudfront\.net\/health\/live$/m);
    expect(r.out).toMatch(/served certificate changed from AA to BB/);
  });

  it.each([
    ['nginx still serves the certificate it served before', { MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'AA' }, /still serves the certificate it served before the renewal/],
    ['nginx serves something other than the renewed certificate', { MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'CC' }, /serves a certificate on 443 \(CC\) other than the one on disk \(BB\)/],
    ['CloudFront answers 502 after it', { MARK_BEFORE: 'AA', MARK_DISK: 'BB', MARK_SERVED: 'BB', EDGE_STATUS: '502' }, /answered 502/],
  ])('fails a forced renewal when %s', (_label, extra, message) => {
    // Defect caught: the renewal path's one real proof read as a pass when
    // the hook did not reload nginx or CloudFront refused the result.
    const r = renewAtTerminal(extra);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(message);
  });
});

// lineage <le dir> <certificate>: certbot's files for the origin as it leaves
// them after an issue or a renewal, in PEM armour around the stand-in content.
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const LINEAGE_FN = [
  'local le="$1" c="$2" d="$1/live/origin" a="$1/accounts/acme-v02.api.letsencrypt.org/directory/' + ACCOUNT_ID + '"',
  'mkdir -p "$d" "$le/renewal" "$a"',
  'printf -- "-----BEGIN CERTIFICATE-----\\n%s\\n-----END CERTIFICATE-----\\n" "$c" > "$d/cert.pem"',
  'printf -- "-----BEGIN CERTIFICATE-----\\n%s\\n-----END CERTIFICATE-----\\n-----BEGIN CERTIFICATE-----\\nR11-INTERMEDIATE\\n-----END CERTIFICATE-----\\n" "$c" > "$d/fullchain.pem"',
  'printf "KEY-FOR %s\\n" "$c" > "$d/privkey.pem"',
  'printf "version = 2.6.0\\narchive_dir = %s/archive/origin\\n[renewalparams]\\naccount = ' + ACCOUNT_ID + '\\nauthenticator = dns-route53\\nserver = https://acme-v02.api.letsencrypt.org/directory\\n" "$le" > "$le/renewal/origin.conf"',
  'for f in private_key.json regr.json meta.json; do printf "{\\"%s\\": \\"stand-in\\"}" "$f" > "$a/$f"; done',
].join('; ');

describe('provision-origin-tls-remote.sh, the host half', () => {
  let store: string;
  let bin: string;
  let le: string;
  let calls: string;
  let served: string;
  let awsConfig: string;
  let systemdDir: string;

  beforeEach(() => {
    work = createScratchDir('origin-tls-half');
    bin = join(work, 'bin');
    le = join(work, 'letsencrypt');
    calls = join(work, 'calls.log');
    served = join(work, 'served');
    awsConfig = join(work, 'aws-config');
    systemdDir = join(work, 'systemd');
    mkdirSync(bin);
    mkdirSync(le);
    writeFileSync(awsConfig, '[profile footbag-production-source-profile]\nregion = us-east-1\n');
    const log = `echo "$(basename "$0") $*" >> ${JSON.stringify(calls)}`;
    exec(join(bin, 'rpm'), [`[[ -e ${JSON.stringify(join(work, 'installed'))} ]]`]);
    // shred: records the files it was given, then removes them as -u does.
    exec(join(bin, 'shred'), [log, 'for a in "$@"; do [[ "$a" == -* ]] || rm -f -- "$a"; done']);
    // dnf: repoquery answers with the queryformat the half asks for, from
    // OFFERED; install records the packages as installed.
    exec(join(bin, 'dnf'), [
      log,
      'if [[ " $* " == *" repoquery "* ]]; then printf "%b" "${OFFERED-certbot 2.6.0\\npython3-certbot-dns-route53 2.6.0\\n}"; exit 0; fi',
      `touch ${JSON.stringify(join(work, 'installed'))}`,
    ]);
    exec(join(bin, 'systemctl'), [
      log,
      'case "$1" in',
      '  cat) exit 0 ;;',
      `  enable) touch ${JSON.stringify(join(work, 'timer-on'))} ;;`,
      `  is-enabled) [[ -e ${JSON.stringify(join(work, 'timer-on'))} ]] && echo enabled || { echo disabled; exit 1; } ;;`,
      `  is-active) [[ -e ${JSON.stringify(join(work, 'timer-on'))} ]] && echo active || { echo inactive; exit 3; } ;;`,
      // systemctl show reads the drop-in the half wrote, as systemd would
      // after the reload, unless the drop-in is not taken up.
      `  show) [[ -n "\${DROPIN_IGNORED:-}" ]] && exit 0; f=${JSON.stringify(join(work, 'systemd', 'certbot-renew.service.d', 'footbag-aws-profile.conf'))}; [[ -r "$f" ]] && sed -n 's/^Environment=//p' "$f" | tr '\\n' ' ' ;;`,
      'esac',
    ]);
    // aws: the challenge role's identity, and Parameter Store as a directory,
    // one file per parameter, read back as get-parameter's text output does;
    // a parameter never written reads as Terraform's placeholder.
    store = join(work, 'store');
    mkdirSync(store);
    exec(join(bin, 'aws'), [
      `store=${JSON.stringify(store)}`,
      'name=""; value=""; for ((i=1;i<=$#;i++)); do j=$((i+1)); case "${!i}" in --name) name="${!j}" ;; --value) value="${!j}" ;; esac; done',
      'case "$1 $2" in',
      '  "sts get-caller-identity")',
      '    [[ -n "${ASSUME_FAILS:-}" ]] && { echo "An error occurred (AccessDenied) when calling the AssumeRole operation" >&2; exit 254; }',
      '    echo "arn:aws:sts::000000000000:assumed-role/footbag-production-origin-tls/botocore-session-1" ;;',
      '  "ssm put-parameter")',
      `    echo "aws $*" >> ${JSON.stringify(calls)}`,
      '    [[ -n "${PUT_FAILS:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the PutParameter operation" >&2; exit 254; }',
      '    [[ "$value" == file://* ]] || { echo "value not passed as file://" >&2; exit 252; }',
      '    cp "${value#file://}" "$store/${name##*/}" ;;',
      '  "ssm get-parameter")',
      `    echo "aws $*" >> ${JSON.stringify(calls)}`,
      '    [[ -n "${GET_FAILS:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254; }',
      '    if [[ -e "$store/${name##*/}" ]]; then cat "$store/${name##*/}"; echo; else echo none; fi ;;',
      'esac',
    ]);
    // certbot writes the lineage it was asked for: the rehearsal from the
    // staging authority, the real one from the production authority, with the
    // full chain, key, renewal configuration and account certbot keeps.
    exec(join(bin, 'certbot'), [
      log,
      `le=${JSON.stringify(le)}`,
      `lineage() { ${LINEAGE_FN}; }`,
      'name=""; for ((i=1;i<=$#;i++)); do [[ "${!i}" == --cert-name ]] && { j=$((i+1)); name="${!j}"; }; done',
      'case "$1" in',
      '  certonly) [[ -n "${CERTBOT_FAILS:-}" ]] && { echo "Some challenges have failed."; exit 1; }',
      '    mkdir -p "$le/live/$name"',
      '    if [[ " $* " == *" --test-cert "* ]]; then echo STAGING-CERT > "$le/live/$name/cert.pem"; else lineage "$le" PROD-CERT; fi ;;',
      '  delete) rm -rf "${le:?}/live/$name" ;;',
      // A forced renewal writes a new certificate and, as certbot does after
      // a successful renewal, runs every executable in the deploy hooks, in
      // name order.
      '  renew) [[ -n "${RENEW_FAILS:-}" ]] && { echo "Failed to renew certificate origin"; exit 1; }',
      '    if [[ " $* " == *" --force-renewal "* ]]; then',
      '      lineage "$le" PROD-CERT-RENEWED',
      '      for h in "$le"/renewal-hooks/deploy/*; do [[ -x "$h" ]] && "$h"; done',
      '    fi; exit 0 ;;',
      'esac',
    ]);
    // openssl: the certificate's content, PEM armour aside, stands in for its
    // identity; a key "KEY-FOR <cert>" is that certificate's key.
    exec(join(bin, 'openssl'), [
      'args=" $* "; file=""; for ((i=1;i<=$#;i++)); do [[ "${!i}" == -in ]] && { j=$((i+1)); file="${!j}"; }; done',
      'body() { if [[ -n "$file" ]]; then cat "$file"; else cat; fi | grep -v -- "^-----" ; }',
      `case "$args" in`,
      '  *" pkey -pubout "*) k="$(body)"; echo "PUB ${k#KEY-FOR }" ;;',
      '  *" -pubkey "*) echo "PUB $(body)" ;;',
      `  *" -verify_return_error "*) [[ -s ${JSON.stringify(served)} && -z "\${CHAIN_INCOMPLETE:-}" ]] ;;`,
      `  *" s_client "*) [[ -s ${JSON.stringify(served)} ]] && cat ${JSON.stringify(served)}; exit 0 ;;`,
      '  *" -startdate "*) echo "notBefore=2026-11-25 12:00:00Z" ;;',
      '  *" -fingerprint "*) c="$(body)"; [[ -n "$c" ]] && echo "sha256 Fingerprint=$c" ; exit 0 ;;',
      '  *" -checkhost "*) [[ "$(body)" == PROD-CERT* ]] && echo "Hostname origin.example.org does match certificate" || echo "Hostname origin.example.org does NOT match certificate"; exit 0 ;;',
      '  *" -checkend "*) [[ "$(body)" == PROD-CERT* && -z "${EXPIRING:-}" ]] ;;',
      '  *" -issuer "*) [[ "$(body)" == *STAGING* ]] && echo "issuer=C=US, O=(STAGING) Let\'s Encrypt" || echo "issuer=C=US, O=Let\'s Encrypt, CN=R11"; exit 0 ;;',
      // A certificate whose content ends -OLDER expires before the issued one,
      // and one ending -LATER after it, so the restore can tell them apart.
      '  *" -enddate "*) case "$(body)" in *-OLDER) echo "notAfter=2026-12-20 12:00:00Z" ;; *-LATER) echo "notAfter=2027-05-01 12:00:00Z" ;; *) echo "notAfter=2027-02-23 12:00:00Z" ;; esac ;;',
      'esac',
    ]);
    // docker: a restart renders the listener, so nginx then serves what is on
    // disk, unless the render is broken.
    exec(join(bin, 'docker'), [
      log,
      'case "$1" in',
      '  ps) echo nginxid ;;',
      '  port) [[ -z "${NO_443:-}" ]] && echo "0.0.0.0:443" ; exit 0 ;;',
      `  restart) [[ -z "\${LISTENER_BROKEN:-}" ]] && cp ${JSON.stringify(join(le, 'live/origin/cert.pem'))} ${JSON.stringify(served)}; exit 0 ;;`,
      '  inspect) if [[ "$*" == *Mounts* ]]; then echo "/etc/nginx/nginx.conf.template /etc/letsencrypt/live /etc/letsencrypt/archive "; else echo healthy; fi ;;',
      // A reload makes a running 443 listener serve what is on disk now; with
      // no listener there is nothing to reload.
      `  exec) [[ "$*" == *"nginx -s reload"* && -s ${JSON.stringify(served)} && -z "\${RELOAD_BROKEN:-}" ]] && cp ${JSON.stringify(join(le, 'live/origin/cert.pem'))} ${JSON.stringify(served)}; exit 0 ;;`,
      'esac',
    ]);
  });
  afterEach(() => removeScratch(work));

  function half(env: NodeJS.ProcessEnv = {}) {
    const stream = [
      `MODE=${env.MODE ?? 'issue'}`,
      `ORIGIN_HOST=${env.ORIGIN_HOST ?? HOST}`,
      `ROLE_ARN=${env.ORIGIN_HOST === '' ? '' : ROLE}`,
      'FOOTBAG_ENV_VAL=production',
      'AWS_REGION_VAL=us-east-1',
      `CERTS_THIS_WEEK=${env.CERTS_THIS_WEEK ?? '0'}`,
      'CERTS_FREE_AT=2026-12-09T10:00:00Z',
      `ORIGIN_TLS_LE_DIR=${le}`,
      `ORIGIN_TLS_AWS_CONFIG=${awsConfig}`,
      `ORIGIN_TLS_AWS_CREDENTIALS=${join(work, 'aws-credentials')}`,
      `ORIGIN_TLS_SYSTEMD_DIR=${systemdDir}`,
      'ORIGIN_TLS_HEALTH_WAIT=4',
      readFileSync(REPORT_LIB, 'utf-8'),
      readFileSync(HALF, 'utf-8'),
    ].join('\n');
    const r = spawnSync('bash', [], {
      encoding: 'utf-8',
      input: stream,
      env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      ...SPAWN_GUARD,
    });
    const stdout = r.stdout ?? '';
    const markedLine = (k: string) => new RegExp(`^---FOOTBAG-${k}--- (.*)$`, 'm').exec(stdout)?.[1];
    return {
      status: r.status,
      stdout,
      stderr: r.stderr ?? '',
      marked: markedLine,
      calls: existsSync(calls) ? readFileSync(calls, 'utf-8') : '',
    };
  }

  // certbot's files for the origin, as certbot leaves them.
  function lineage(cert: string) {
    const r = spawnSync('bash', ['-c', `lineage() { ${LINEAGE_FN}; }; lineage "$1" "$2"`, 'lineage', le, cert], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(0);
  }

  // The host replaced by a fresh instance: no /etc/letsencrypt, no certbot,
  // no timer or drop-in, nothing served on 443; Parameter Store and the
  // carried AWS config are what survive.
  function freshInstance() {
    rmSync(le, { recursive: true, force: true });
    mkdirSync(le);
    rmSync(systemdDir, { recursive: true, force: true });
    rmSync(join(work, 'installed'), { force: true });
    rmSync(join(work, 'timer-on'), { force: true });
    rmSync(served, { force: true });
    writeFileSync(calls, '');
  }

  const ACCOUNT_DIR = () => join(le, 'accounts', 'acme-v02.api.letsencrypt.org', 'directory', ACCOUNT_ID);
  const puts = (c: string) => c.split('\n').filter((l) => l.startsWith('aws ssm put-parameter'));

  it('after the issue, writes the copy: secrets encrypted under the application key, values as files, the fingerprint last', () => {
    // Defect caught: a fresh instance with nothing to restore, because the
    // first copy waited on a hook certbot may not run on a first issue; a
    // private key stored in plain text or under the default key; a value in
    // an argument any process listing shows; or a fingerprint written before
    // the values it vouches for.
    const r = half();
    expect(r.status, r.stderr).toBe(0);
    const p = puts(r.calls);
    expect(p.map((l) => /--name (\S+)/.exec(l)?.[1])).toEqual([
      '/footbag-host/production/origin-tls/fullchain',
      '/footbag-host/production/origin-tls/privkey',
      '/footbag-host/production/origin-tls/account',
      '/footbag-host/production/origin-tls/renewal',
      '/footbag-host/production/origin-tls/fingerprint',
    ]);
    expect(p[0]).toMatch(/--type SecureString --tier Advanced --key-id alias\/footbag-production --overwrite --region us-east-1/);
    expect(p[1]).toMatch(/--type SecureString --tier Standard --key-id alias\/footbag-production /);
    expect(p[2]).toMatch(/--type SecureString --tier Standard --key-id alias\/footbag-production /);
    expect(p[3]).toMatch(/--type String --tier Standard --overwrite/);
    expect(p[3]).not.toMatch(/--key-id/);
    for (const l of p) expect(l).toMatch(/--value file:\/\//);
    expect(readFileSync(join(store, 'fullchain'), 'utf-8')).toBe(readFileSync(join(le, 'live/origin/fullchain.pem'), 'utf-8'));
    expect(readFileSync(join(store, 'privkey'), 'utf-8')).toBe('KEY-FOR PROD-CERT\n');
    expect(readFileSync(join(store, 'renewal'), 'utf-8')).toBe(readFileSync(join(le, 'renewal/origin.conf'), 'utf-8'));
    expect(readFileSync(join(store, 'fingerprint'), 'utf-8')).toBe('PROD-CERT');
    const account = readFileSync(join(store, 'account'), 'utf-8').trim().split('\n');
    expect(account.map((l) => l.split(' ')[0])).toEqual(['private_key.json', 'regr.json', 'meta.json']);
    expect(Buffer.from(account[0].split(' ')[1], 'base64').toString()).toBe(readFileSync(join(ACCOUNT_DIR(), 'private_key.json'), 'utf-8'));
    expect(r.marked('FINGERPRINT-COPY')).toBe('PROD-CERT');
  });

  it('installs the copy as a second deploy hook, which certbot runs after the reload', () => {
    // Defect caught: a renewal whose copy is never refreshed, or one copied
    // before nginx took the certificate up; or the hook readable by anyone
    // on the host while it handles the key.
    const r = half();
    expect(r.status, r.stderr).toBe(0);
    const deploy = join(le, 'renewal-hooks', 'deploy');
    const hooks = readdirSync(deploy).sort();
    expect(hooks).toEqual(['footbag-nginx-reload', 'footbag-store-copy']);
    expect(statSync(join(deploy, 'footbag-store-copy')).mode & 0o777).toBe(0o700);
    const hook = readFileSync(join(deploy, 'footbag-store-copy'), 'utf-8');
    expect(hook).toMatch(/^PREFIX=\/footbag-host\/production\/origin-tls$/m);
    expect(hook).toMatch(/^export AWS_PROFILE=footbag-production-origin-tls /m);
  });

  it('fails the issue, saying the copy was not written, when Parameter Store refuses it', () => {
    // Defect caught: a run reported done whose certificate no fresh instance
    // could restore.
    const r = half({ PUT_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/writing the copy/);
    expect(r.stderr).toMatch(/AccessDeniedException/);
    expect(r.marked('FINGERPRINT-COPY')).toBeUndefined();
  });

  it.each([
    ['a certificate from the staging authority', () => writeFileSync(join(le, 'live/origin/cert.pem'), 'STAGING-CERT\n'), /staging authority; nothing was copied/],
    ['a renewal configuration naming no account', () => writeFileSync(join(le, 'renewal/origin.conf'), 'version = 2.6.0\n'), /names no account/],
    ['an account missing a file', () => rmSync(join(ACCOUNT_DIR(), 'regr.json')), /has no regr\.json/],
  ])('the copy hook refuses %s, writing nothing', (_label, damage, message) => {
    // Defect caught: a copy a fresh instance would restore into a lineage
    // CloudFront refuses or certbot cannot renew.
    expect(half().status).toBe(0);
    writeFileSync(calls, '');
    damage();
    const r = spawnSync(join(le, 'renewal-hooks/deploy/footbag-store-copy'), [], { encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
    expect(puts(readFileSync(calls, 'utf-8'))).toEqual([]);
  });

  it.each([
    ['fullchain.pem', 8192, 8193],
    ['privkey.pem', 4096, 4097],
  ])('the copy hook writes a %s of exactly its parameter\'s limit and refuses one byte more', (file, limit, over) => {
    // Defect caught: a value Parameter Store would refuse half way through
    // the copy, or a limit off by one either way. A real RSA-2048 full chain
    // is about 5.9 KB (two certificates) and its key about 1.7 KB.
    expect(half().status).toBe(0);
    const hook = join(le, 'renewal-hooks/deploy/footbag-store-copy');
    const run = () => spawnSync(hook, [], { encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD });
    const head = file === 'fullchain.pem' ? readFileSync(join(le, 'live/origin/fullchain.pem'), 'utf-8') : 'KEY-FOR PROD-CERT\n';
    writeFileSync(join(le, 'live/origin', file), head + 'x'.repeat(limit - Buffer.byteLength(head)));
    expect(run().status).toBe(0);
    writeFileSync(join(le, 'live/origin', file), head + 'x'.repeat(over - Buffer.byteLength(head)));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(new RegExp(`is ${over} bytes, over its parameter's ${limit}`));
  });

  it('on a fresh instance with no /etc/letsencrypt, restores the copied certificate with no issue, and proves it serves and renews', () => {
    // Defect caught: a rebuilt host answering every visitor with 502 once
    // port 80 is closed; a rebuild spending one of Let's Encrypt's five
    // certificates a week; or a restored certificate nothing renews, because
    // certbot, the timer's profile, the hooks, the account or the renewal
    // configuration did not come back with it.
    expect(half().status).toBe(0);
    const account = readFileSync(join(ACCOUNT_DIR(), 'private_key.json'), 'utf-8');
    const renewal = readFileSync(join(le, 'renewal/origin.conf'), 'utf-8');
    freshInstance();
    // A predecessor that never issued carried no stanza for the role.
    writeFileSync(awsConfig, '[profile footbag-production-source-profile]\nregion = us-east-1\n');
    const r = half({ MODE: 'restore' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.marked('RESTORED')).toBe('new');
    expect(r.calls).not.toMatch(/^certbot certonly/m);
    expect(puts(r.calls)).toEqual([]);
    expect(r.calls).toMatch(/^dnf install -y certbot python3-certbot-dns-route53/m);
    expect(r.calls).toMatch(/^systemctl enable --now certbot-renew\.timer$/m);
    expect(r.calls).toMatch(/^certbot renew --cert-name origin --dry-run --no-random-sleep-on-renew$/m);
    expect(r.calls).toMatch(/^docker restart nginxid$/m);
    expect(r.marked('FINGERPRINT-COPY')).toBe('PROD-CERT');
    expect(r.marked('FINGERPRINT-DISK')).toBe('PROD-CERT');
    expect(r.marked('FINGERPRINT-SERVED')).toBe('PROD-CERT');
    // certbot's own layout, so its next renewal finds the lineage.
    for (const f of ['cert', 'chain', 'fullchain', 'privkey']) {
      expect(readlinkSync(join(le, 'live/origin', `${f}.pem`))).toBe(`../../archive/origin/${f}1.pem`);
    }
    expect(readFileSync(join(le, 'archive/origin/chain1.pem'), 'utf-8')).toMatch(/R11-INTERMEDIATE/);
    expect(readFileSync(join(le, 'archive/origin/cert1.pem'), 'utf-8')).not.toMatch(/R11-INTERMEDIATE/);
    expect(statSync(join(le, 'archive/origin/privkey1.pem')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(le, 'renewal/origin.conf'), 'utf-8')).toBe(renewal);
    expect(readFileSync(join(ACCOUNT_DIR(), 'private_key.json'), 'utf-8')).toBe(account);
    expect(statSync(join(ACCOUNT_DIR(), 'private_key.json')).mode & 0o777).toBe(0o400);
    expect(readdirSync(join(le, 'renewal-hooks/deploy')).sort()).toEqual(['footbag-nginx-reload', 'footbag-store-copy']);
    expect(readFileSync(join(systemdDir, 'certbot-renew.service.d', 'footbag-aws-profile.conf'), 'utf-8')).toMatch(/^Environment=AWS_PROFILE=footbag-production-origin-tls$/m);
    expect(readFileSync(awsConfig, 'utf-8')).toMatch(/\[profile footbag-production-origin-tls\]\nrole_arn = arn:aws:iam::000000000000:role\/footbag-production-origin-tls/);
  });

  it('on a host already holding the copied certificate, restores nothing and restarts nothing', () => {
    // Defect caught: every bootstrap re-run rewriting the lineage or
    // restarting a serving nginx.
    expect(half().status).toBe(0);
    writeFileSync(calls, '');
    const r = half({ MODE: 'restore' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.marked('RESTORED')).toBe('existing');
    expect(r.calls).not.toMatch(/^docker restart/m);
    expect(r.calls).not.toMatch(/get-parameter --name \/footbag-host\/production\/origin-tls\/privkey/);
  });

  it('replaces, never keeps, a certificate for the right name from the staging authority', () => {
    // Defect caught: a rehearsal-authority certificate left in place as
    // "holding", which CloudFront refuses as untrusted the moment the hop is
    // https-only.
    lineage('PROD-CERT-STAGING');
    const r = half();
    expect(r.calls).toMatch(/^certbot certonly --cert-name origin --force-renewal /m);
    expect(r.marked('ISSUED')).toBe('new');
  });

  it('on a host holding the copied certificate near expiry, restores nothing and leaves it to the timer', () => {
    // Defect caught: a host carrying the copy's own certificate, due for
    // renewal, refused as holding another lineage, so the bootstrap cannot
    // finish until someone renews by hand.
    expect(half().status).toBe(0);
    writeFileSync(calls, '');
    const r = half({ MODE: 'restore', EXPIRING: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.marked('RESTORED')).toBe('existing');
    expect(r.stdout).toMatch(/under a third of its lifetime left; certbot-renew\.timer renews it/);
  });

  it('the copy hook shreds every file it staged the values in', () => {
    // Defect caught: the private key and the account key left in a deleted
    // temporary file whose blocks a later reader of the disk can recover.
    expect(half().status, '').toBe(0);
    const shredded = readFileSync(calls, 'utf-8').split('\n').filter((l) => l.startsWith('shred '));
    for (const part of ['fullchain', 'privkey', 'account', 'renewal', 'fingerprint']) {
      expect(shredded.some((l) => new RegExp(`/${part}( |$)`).test(l)), part).toBe(true);
    }
  });

  it('refuses to restore while the copy is still the placeholder, writing nothing', () => {
    // Defect caught: a restore before any issue read as a certificate, or a
    // placeholder written into certbot's layout.
    const r = half({ MODE: 'restore' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/still its placeholder: no origin certificate has been issued yet/);
    expect(existsSync(join(le, 'live', 'origin'))).toBe(false);
  });

  it.each([
    ['another name\'s certificate', 'NEWER-CERT'],
    // Older than the copy, so only the name check refuses it.
    ['an older certificate for another name', 'OTHER-CERT-OLDER'],
    ['a newer certificate for the same name', 'PROD-CERT-LATER'],
  ])('refuses to replace %s on the host', (_label, held) => {
    // Defect caught: a certificate renewed on the host, whose copy failed, or
    // a lineage for another name, overwritten by the copy.
    expect(half().status).toBe(0);
    lineage(held);
    const r = half({ MODE: 'restore' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`holds an origin certificate lineage ('${held}') that is not the copy's (PROD-CERT) and not an older certificate for ${HOST}`);
    expect(readFileSync(join(le, 'live/origin/cert.pem'), 'utf-8')).toContain(held);
    expect(existsSync(join(le, 'superseded'))).toBe(false);
  });

  it('on a host restored from a snapshot older than the last renewal, keeps the older lineage aside and restores the copy', () => {
    // Defect caught: a host restored from a snapshot taken before a renewal
    // refused for good, so its bootstrap and bring-up status stay pending
    // until the next renewal; or the older lineage destroyed rather than kept.
    expect(half().status).toBe(0);
    lineage('PROD-CERT-OLDER');
    writeFileSync(calls, '');
    const r = half({ MODE: 'restore' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.marked('RESTORED')).toBe('new');
    expect(readFileSync(join(le, 'live/origin/cert.pem'), 'utf-8')).toContain('PROD-CERT');
    expect(readFileSync(join(le, 'live/origin/cert.pem'), 'utf-8')).not.toContain('OLDER');
    const aside = readdirSync(join(le, 'superseded'));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(le, 'superseded', aside[0], 'origin', 'cert.pem'), 'utf-8')).toContain('PROD-CERT-OLDER');
    expect(statSync(join(le, 'superseded')).mode & 0o777).toBe(0o700);
    expect(readFileSync(served, 'utf-8')).toContain('PROD-CERT');
  });

  it.each([
    ['a chain whose certificate is not the fingerprint', () => writeFileSync(join(store, 'fingerprint'), 'SOMETHING-ELSE'), /a copy written part way/],
    ['a key that is not its certificate\'s', () => writeFileSync(join(store, 'privkey'), 'KEY-FOR SOMETHING-ELSE\n'), /private key is not the key of its certificate/],
    ['an account missing a file', () => writeFileSync(join(store, 'account'), readFileSync(join(store, 'account'), 'utf-8').split('\n').filter((l) => !l.startsWith('meta.json')).join('\n')), /account holds no readable meta\.json/],
    ['a renewal configuration naming no account', () => writeFileSync(join(store, 'renewal'), 'version = 2.6.0\n'), /names no account or ACME directory/],
  ])('refuses a copy with %s, writing nothing into the layout', (_label, damage, message) => {
    // Defect caught: a fresh instance restored into a certificate nginx
    // cannot load or certbot cannot renew.
    expect(half().status).toBe(0);
    damage();
    freshInstance();
    const r = half({ MODE: 'restore' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
    expect(existsSync(join(le, 'live', 'origin'))).toBe(false);
  });

  it('fails a restore when the copy cannot be read, with AWS\'s own reason', () => {
    // Defect caught: a refused read taken for an absent copy.
    expect(half().status).toBe(0);
    freshInstance();
    const r = half({ MODE: 'restore', GET_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/could not read \/footbag-host\/production\/origin-tls\/fingerprint through footbag-production-origin-tls: An error occurred \(AccessDeniedException\)/);
  });

  it('refuses a restore while the running nginx does not publish 443, restoring nothing', () => {
    // Defect caught: a certificate laid down for a container that cannot
    // serve it, so the run ends in a health wait.
    expect(half().status).toBe(0);
    freshInstance();
    const r = half({ MODE: 'restore', NO_443: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not publish 443 .*nothing was restored/);
    expect(r.calls).not.toMatch(/^dnf /m);
  });

  it('on a fresh host: installs certbot, rehearses on the staging authority, issues, renews, and serves the certificate', () => {
    // Defect caught: a production issue with no rehearsal first, a rehearsal
    // certificate left where a listener could serve it, a certificate with
    // no renewal timer or reload hook, or nginx never restarted onto it.
    const r = half();
    expect(r.status, r.stderr).toBe(0);
    const lines = r.calls.split('\n');
    const rehearsal = lines.findIndex((l) => /^certbot certonly .*--test-cert .*--cert-name origin-rehearsal|^certbot certonly --test-cert --cert-name origin-rehearsal/.test(l));
    const real = lines.findIndex((l) => /^certbot certonly --cert-name origin /.test(l) && !l.includes('--test-cert'));
    expect(lines.some((l) => /^dnf install -y certbot python3-certbot-dns-route53/.test(l))).toBe(true);
    expect(rehearsal).toBeGreaterThan(-1);
    expect(real).toBeGreaterThan(rehearsal);
    expect(lines.findIndex((l) => /^certbot delete --cert-name origin-rehearsal/.test(l))).toBeGreaterThan(rehearsal);
    expect(existsSync(join(le, 'live', 'origin-rehearsal'))).toBe(false);
    expect(lines[real]).toMatch(/--dns-route53 -d origin\.example\.org /);
    expect(r.calls).toMatch(/^systemctl enable --now certbot-renew\.timer$/m);
    expect(r.calls).toMatch(/^docker restart nginxid$/m);
    expect(r.calls).toMatch(/^docker exec nginxid nginx -s reload$/m);
    expect(r.marked('ISSUED')).toBe('new');
    expect(r.marked('FINGERPRINT-DISK')).toBe('PROD-CERT');
    expect(r.marked('FINGERPRINT-SERVED')).toBe('PROD-CERT');
  });

  it('gives the renewal timer the profile that reaches the challenge role, and installs the reload hook', () => {
    // Defect caught: a first issue that works by hand and a renewal, sixty
    // days later, that runs with no AWS identity and fails silently.
    const r = half();
    expect(r.status, r.stderr).toBe(0);
    const dropin = readFileSync(join(systemdDir, 'certbot-renew.service.d', 'footbag-aws-profile.conf'), 'utf-8');
    expect(dropin).toMatch(/^Environment=AWS_PROFILE=footbag-production-origin-tls$/m);
    expect(dropin).toMatch(new RegExp(`^Environment=AWS_CONFIG_FILE=${awsConfig.replace(/[/.]/g, '\\$&')}$`, 'm'));
    const config = readFileSync(awsConfig, 'utf-8');
    expect(config).toMatch(/\[profile footbag-production-origin-tls\]\nrole_arn = arn:aws:iam::000000000000:role\/footbag-production-origin-tls\nsource_profile = footbag-production-source-profile/);
    const hook = join(le, 'renewal-hooks', 'deploy', 'footbag-nginx-reload');
    expect(statSync(hook).mode & 0o111).not.toBe(0);
    expect(readFileSync(hook, 'utf-8')).toMatch(/nginx -t\n.*nginx -s reload/);
  });

  it('issues nothing and does not restart nginx when the certificate already holds and is served', () => {
    // Defect caught: every re-run issuing again and running into Let's
    // Encrypt's duplicate-certificate limit, or restarting a serving nginx.
    lineage('PROD-CERT');
    writeFileSync(served, 'PROD-CERT\n');
    writeFileSync(join(work, 'installed'), '');
    const r = half();
    expect(r.status, r.stderr).toBe(0);
    expect(r.marked('ISSUED')).toBe('existing');
    expect(r.calls).not.toMatch(/^certbot certonly/m);
    expect(r.calls).not.toMatch(/^dnf /m);
    expect(r.calls).not.toMatch(/^docker restart/m);
  });

  it('refuses to issue a sixth certificate in seven days, changing nothing, and not to re-run on one that holds', () => {
    // Defect caught: the issue spent against Let's Encrypt's refusal; or a
    // host whose certificate is good refused for a limit it would not touch.
    const refused = half({ CERTS_THIS_WEEK: '5' });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/issued 5 certificates for origin\.example\.org in the last 7 days.*nothing was changed\. Run this again after 2026-12-09T10:00:00Z/);
    expect(refused.calls).not.toMatch(/^(certbot|dnf|systemctl enable)/m);

    lineage('PROD-CERT');
    writeFileSync(served, 'PROD-CERT\n');
    writeFileSync(join(work, 'installed'), '');
    expect(half({ CERTS_THIS_WEEK: '5' }).marked('ISSUED')).toBe('existing');
  });

  it('issues when four were issued this week, and when the count could not be read', () => {
    // Defect caught: the limit drawn one certificate early, or an unread log
    // blocking the issue.
    expect(half({ CERTS_THIS_WEEK: '4' }).marked('ISSUED')).toBe('new');
    freshInstance();
    expect(half({ CERTS_THIS_WEEK: '' }).marked('ISSUED')).toBe('new');
  });

  it('replaces a certificate near expiry in place, keeping the listener\'s paths', () => {
    // Defect caught: a lineage that no longer holds left in place, or a new
    // lineage under another name the listener does not read.
    mkdirSync(join(le, 'live', 'origin'), { recursive: true });
    writeFileSync(join(le, 'live', 'origin', 'cert.pem'), 'PROD-CERT\n');
    const r = half({ EXPIRING: '1' });
    expect(r.status).not.toBe(0);
    expect(r.calls).toMatch(/^certbot certonly --cert-name origin --force-renewal /m);
  });

  it('fails when nginx does not serve the certificate on disk after the restart', () => {
    // Defect caught: a run reporting success while the 443 listener is
    // missing or serving another certificate, found only when CloudFront's
    // switch to https-only answers every visitor with 502.
    const r = half({ LISTENER_BROKEN: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/nginx serves 'nothing' on 443, not the certificate on disk \('PROD-CERT'\)/);
  });

  it('refuses to issue when the host cannot assume the challenge role', () => {
    // Defect caught: certbot started with no working identity, failing its
    // challenge part way and counting against the name's validation limit.
    const r = half({ ASSUME_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/cannot assume .*footbag-production-origin-tls/);
    expect(r.calls).not.toMatch(/^certbot /m);
  });

  it('refuses a profile stanza that already names another role, rather than rewriting it', () => {
    // Defect caught: an operator's hand edit silently overwritten, or certbot
    // run under a role nobody simulated.
    writeFileSync(awsConfig, '[profile footbag-production-origin-tls]\nrole_arn = arn:aws:iam::000000000000:role/something-else\nsource_profile = footbag-production-source-profile\n');
    const r = half();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/already names a different role for footbag-production-origin-tls/);
    expect(r.calls).not.toMatch(/^certbot /m);
  });

  it('fails, and claims no certificate, when certbot\'s issue fails', () => {
    // Defect caught: a failed challenge read as an issued certificate.
    const r = half({ CERTBOT_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.marked('ISSUED')).toBeUndefined();
    expect(r.stderr).toMatch(/Some challenges have failed/);
  });

  it('proves the renewal before handing back: the service carries the profile, and a dry run renews', () => {
    // Defect caught: a first issue that works and a first renewal, sixty days
    // later, that runs without the challenge role and lets the certificate
    // expire into a 502 for every visitor.
    const r = half();
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toMatch(/^certbot renew --cert-name origin --dry-run --no-random-sleep-on-renew$/m);
  });

  it('fails when the renewal service does not take up the profile', () => {
    // Defect caught: a drop-in written where systemd never reads it.
    const r = half({ DROPIN_IGNORED: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/certbot-renew\.service does not carry AWS_PROFILE=footbag-production-origin-tls/);
    expect(r.calls).not.toMatch(/^certbot renew/m);
  });

  it('fails when the dry-run renewal fails', () => {
    // Defect caught: a renewal path that cannot complete, found only at the
    // first real renewal.
    const r = half({ RENEW_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/renewal dry run/);
  });

  it('refuses to issue while the running nginx does not publish 443', () => {
    // Defect caught: a certificate issued into a container created before
    // the compose file carried 443, which a restart cannot change, so the
    // run ends in a health wait and a wasted issue.
    const r = half({ NO_443: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not publish 443 with the certificate directories mounted/);
    expect(r.calls).not.toMatch(/^certbot /m);
    expect(r.calls).not.toMatch(/^dnf /m);
  });

  it('fails when the served chain does not verify for the origin name', () => {
    // Defect caught: a listener serving the right leaf with an incomplete
    // chain, which CloudFront refuses once the hop is https-only.
    const r = half({ CHAIN_INCOMPLETE: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not verify against the trusted roots/);
  });

  it('on a status read before the origin record exists, reports the certbot the host\'s repositories offer', () => {
    // Defect caught: the session after the zone move finding out mid-issue
    // that the locked release carries no certbot, when a read-only status
    // run could have said so beforehand.
    const r = half({ MODE: 'status', ORIGIN_HOST: '' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.marked('CERTBOT-OFFERED')).toBe('2.6.0');
    expect(r.calls).toMatch(/^dnf -q repoquery --available/m);
    expect(r.calls).not.toMatch(/^dnf install/m);
  });

  it('fails a status read when the host\'s repositories do not offer certbot and its Route 53 plugin', () => {
    // Defect caught: a repository without the plugin read as ready to issue.
    const r = half({ MODE: 'status', ORIGIN_HOST: '', OFFERED: 'certbot 2.6.0\\n' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/do not offer both certbot and python3-certbot-dns-route53/);
  });

  it('says on stderr that its paths are overridden', () => {
    // Defect caught: a stubbed run mistaken for one on a host.
    const r = half({ MODE: 'status' });
    expect(r.stderr).toMatch(/SYNTHETIC: origin TLS paths overridden/);
  });

  it('forces a renewal under the challenge role, and reports what nginx served before and after it', () => {
    // Defect caught: a forced renewal run without the role's profile, so
    // its DNS-01 challenge has no identity; or one whose result the wrapper
    // cannot compare, so a reload that never happened passes.
    expect(half().status).toBe(0);
    writeFileSync(calls, '');
    const r = half({ MODE: 'renew' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toMatch(/^certbot renew --cert-name origin --force-renewal --no-random-sleep-on-renew$/m);
    expect(r.calls).toMatch(/^docker exec nginxid nginx -s reload$/m);
    expect(r.calls).not.toMatch(/^certbot certonly/m);
    expect(r.marked('FINGERPRINT-BEFORE')).toBe('PROD-CERT');
    expect(r.marked('FINGERPRINT-DISK')).toBe('PROD-CERT-RENEWED');
    expect(r.marked('FINGERPRINT-SERVED')).toBe('PROD-CERT-RENEWED');
    // The copy hook ran after the renewal, so a fresh instance restores the
    // renewed certificate, not the one before it.
    expect(r.marked('FINGERPRINT-COPY')).toBe('PROD-CERT-RENEWED');
    expect(readFileSync(join(store, 'privkey'), 'utf-8')).toBe('KEY-FOR PROD-CERT-RENEWED\n');
  });

  it('fails a forced renewal whose copy was not refreshed', () => {
    // Defect caught: a renewal reported done while the copy still holds the
    // certificate before it, so the next fresh instance serves an older
    // certificate and its renewal configuration.
    expect(half().status).toBe(0);
    const r = half({ MODE: 'renew', PUT_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/the Parameter Store copy holds 'PROD-CERT', not the certificate on disk \('PROD-CERT-RENEWED'\)/);
  });

  it('refuses a forced renewal, renewing nothing, while the copy hook is missing', () => {
    // Defect caught: a renewal that leaves the copy stale with no error.
    expect(half().status).toBe(0);
    rmSync(join(le, 'renewal-hooks', 'deploy', 'footbag-store-copy'));
    writeFileSync(calls, '');
    const r = half({ MODE: 'renew' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/copy hook .* is not installed/);
    expect(r.calls).not.toMatch(/^certbot renew/m);
  });

  it('refuses a forced renewal on a host with no certificate that holds, renewing nothing', () => {
    // Defect caught: a forced renewal used as a back door to a first issue,
    // which skips the rehearsal against the staging authority.
    const r = half({ MODE: 'renew' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/no certificate for origin\.example\.org holds on this host/);
    expect(r.calls).not.toMatch(/^certbot /m);
  });

  it('fails a forced renewal when nginx keeps serving the certificate from before it', () => {
    // Defect caught: a renewal whose reload hook did nothing reported done,
    // so nginx serves the old certificate until it expires into a 502.
    expect(half().status).toBe(0);
    const r = half({ MODE: 'renew', RELOAD_BROKEN: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/nginx serves 'PROD-CERT' on 443, not the certificate on disk \('PROD-CERT-RENEWED'\)/);
  });

  it('refuses a forced renewal, renewing nothing, while the reload hook is missing', () => {
    // Defect caught: a renewal run with no hook to reload nginx, which then
    // serves the old certificate until it expires into a 502.
    expect(half().status).toBe(0);
    rmSync(join(le, 'renewal-hooks', 'deploy', 'footbag-nginx-reload'));
    writeFileSync(calls, '');
    const r = half({ MODE: 'renew' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/reload hook .* is not installed/);
    expect(r.calls).not.toMatch(/^certbot renew/m);
  });

  it('refuses a forced renewal, renewing nothing, while nginx does not serve the certificate on disk', () => {
    // Defect caught: a "before" fingerprint that is not the certificate on
    // disk, so the wrapper's changed-fingerprint proof compares against the
    // wrong thing and can pass with the reload never having happened.
    expect(half().status).toBe(0);
    writeFileSync(served, 'SOMETHING-ELSE\n');
    writeFileSync(calls, '');
    const r = half({ MODE: 'renew' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/before the renewal nginx serves 'SOMETHING-ELSE' on 443, not the certificate on disk/);
    expect(r.calls).not.toMatch(/^certbot renew/m);
  });

  it('fails a forced renewal when certbot\'s renewal fails', () => {
    // Defect caught: a failed renewal read as renewed.
    expect(half().status).toBe(0);
    const r = half({ MODE: 'renew', RENEW_FAILS: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Failed to renew certificate origin/);
  });
});
