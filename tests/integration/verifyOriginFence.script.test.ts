/**
 * scripts/verify-origin-fence.sh -- the origin answers only through CloudFront.
 *
 * Driven against stand-ins: curl answers each URL from a table (an HTTP status,
 * or curl's own failure exit with no status, as a firewall or nginx's silent
 * close gives), Terraform answers the three outputs the script reads, and the
 * host diagnostic prints what the real one would. Nothing real is reached.
 *
 * The contract pinned here is that a refusal only counts beside a read that
 * succeeds: a fence that shuts CloudFront out too must fail, and so must any
 * HTTP answer to a direct request, an error page included.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { connectingAs, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
// skip-fails-in-ci: HAS_SETSID is requireToolInCI('setsid'), which throws on the runner when setsid is missing.
import {
  HAS_SETSID, HANDED_ON_NOTE, PRODUCTION_PROMPT, detachedRun, handedOnRun,
} from '../fixtures/productionPasswordHandoff';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'verify-origin-fence.sh');

const CF = 'dexample.cloudfront.example.test';
const IP = '203.0.113.10';
const ORIGIN = 'origin.example.test';

/** url -> "<http code> <curl exit>" */
type Table = Record<string, string>;

const FENCED: Table = {
  [`https://${CF}/health/ready`]: '200 0',
  [`http://${IP}/health/ready`]: '000 28',
  [`https://${IP}/health/ready`]: '000 28',
  [`http://${ORIGIN}/health/ready`]: '000 28',
  [`https://${ORIGIN}/health/ready`]: '000 7',
};

// What the host diagnostic prints once the origin certificate is on: both
// listeners read, each closing what it must.
const HOST_OK = [
  '== Origin gate on this host',
  'FENCE OK   http://127.0.0.1/nginx-healthz answered 200: nginx is listening',
  'FENCE OK   http://127.0.0.1/health/ready with no origin header: closed without a response',
  'FENCE OK   http://127.0.0.1/health/ready with a wrong origin header: closed without a response',
  'FENCE OK   https://127.0.0.1/nginx-healthz answered 200: nginx is listening',
  'FENCE OK   https://127.0.0.1/health/ready with no origin header: closed without a response',
  'FENCE OK   https://127.0.0.1/health/ready with a wrong origin header: closed without a response',
  'FENCE VERDICT OK',
].join('\n');

// What it prints before the certificate exists: nothing listens on 443.
const HOST_NO_TLS = [
  '== Origin gate on this host',
  'FENCE OK   http://127.0.0.1/nginx-healthz answered 200: nginx is listening',
  'FENCE OK   http://127.0.0.1/health/ready with no origin header: closed without a response',
  'FENCE OK   http://127.0.0.1/health/ready with a wrong origin header: closed without a response',
  'FENCE NOTE https://127.0.0.1: nothing listens on 443 yet (no origin certificate); not read',
  'FENCE VERDICT OK',
].join('\n');

const dir = createScratchDir('verify-origin-fence');
const bin = join(dir, 'bin');
mkdirSync(bin, { recursive: true });

// The stand-in curl: the URL is the last argument; it prints the status the
// table gives and exits with the table's curl exit.
writeFileSync(join(bin, 'curl'), [
  '#!/usr/bin/env bash',
  'url="${@: -1}"',
  'printf "%s\\n" "$*" >> "$STUB_CALLS"',
  'line="$(grep -F -- "$url " "$STUB_TABLE" | head -n1 || true)"',
  'if [[ -z "$line" ]]; then printf "000"; exit 6; fi',
  'read -r _ code rc <<<"$line"',
  'printf "%s" "$code"',
  'exit "$rc"',
].join('\n'), { mode: 0o755 });

writeFileSync(join(bin, 'terraform'), [
  '#!/usr/bin/env bash',
  'case "$*" in',
  `  *cloudfront_domain*) printf "%s" "${'$'}{STUB_CF-${CF}}" ;;`,
  `  *lightsail_static_ip*) printf "%s" "${IP}" ;;`,
  '  *origin_hostname*) printf "%s" "${STUB_ORIGIN-}" ;;',
  '  *lightsail_instance_name*) printf "%s" "footbag-production-web-r1" ;;',
  '  *) echo "unexpected terraform call: $*" >&2; exit 1 ;;',
  'esac',
].join('\n'), { mode: 0o755 });

// It records the password a calling run handed it, as the real diagnostic
// would take it, so a case can see what reached the host read and how.
writeFileSync(join(bin, 'host-diag'), [
  '#!/usr/bin/env bash',
  'printf "%s\\n" "$*" >> "$STUB_CALLS"',
  'if [[ "${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" == 1 ]]; then',
  '  IFS= read -r pw || true',
  '  printf "handed=%s\\n" "$pw" >> "$STUB_CALLS"',
  'fi',
  'cat "$STUB_HOST_OUT"',
  'exit "${STUB_HOST_RC:-0}"',
].join('\n'), { mode: 0o755 });

// The stand-in aws CLI: the port-state read answers with the file the case
// wrote, in the shape `lightsail get-instance-port-states --output json` gives,
// or fails with the CLI's own error line.
writeFileSync(join(bin, 'aws'), [
  '#!/usr/bin/env bash',
  'printf "aws %s\\n" "$*" >> "$STUB_CALLS"',
  'if [[ "${STUB_AWS_RC:-0}" != 0 ]]; then',
  '  echo "An error occurred (AccessDeniedException) when calling the GetInstancePortStates operation: denied" >&2',
  '  exit "$STUB_AWS_RC"',
  'fi',
  'cat "$STUB_PORTS"',
].join('\n'), { mode: 0o755 });

interface Port { fromPort: number; toPort: number; protocol?: string; cidrs?: string[]; ipv6Cidrs?: string[] }
// Production's firewall as the live read showed it: CloudFront's ranges on the
// web ports, the operators' on SSH, and no IPv6 range on any port.
const FIREWALL: Port[] = [
  { fromPort: 80, toPort: 80, cidrs: ['130.176.0.0/18'], ipv6Cidrs: [] },
  { fromPort: 443, toPort: 443, cidrs: ['130.176.0.0/18'], ipv6Cidrs: [] },
  { fromPort: 22, toPort: 22, cidrs: ['198.51.100.7/32'], ipv6Cidrs: [] },
];
const portStates = (ports: Port[]) => JSON.stringify({
  portStates: ports.map((p) => ({
    fromPort: p.fromPort, toPort: p.toPort, protocol: p.protocol ?? 'tcp', state: 'open',
    cidrs: p.cidrs ?? [], ipv6Cidrs: p.ipv6Cidrs ?? [], cidrListAliases: [],
  })),
});

interface Opts {
  table?: Table; origin?: string; host?: string; hostRc?: number; cf?: string; ports?: Port[]; awsRc?: number;
  /** Production only: hand on no password, as a run from no terminal. */
  withhold?: boolean;
}

const PROD_PW = 'fixture-production-sudo-password';
const home = join(dir, 'home');
mkdirSync(join(home, 'AWS'), { recursive: true });

function run(args: string[], o: Opts = {}) {
  const table = join(dir, 'table.txt');
  const hostOut = join(dir, 'host.txt');
  const calls = join(dir, 'calls.log');
  writeFileSync(table, Object.entries(o.table ?? FENCED).map(([u, v]) => `${u} ${v}`).join('\n') + '\n');
  writeFileSync(hostOut, `${o.host ?? HOST_OK}\n`);
  writeFileSync(calls, '');
  const ports = join(dir, 'ports.json');
  writeFileSync(ports, portStates(o.ports ?? FIREWALL));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // The production alias connects as the shared account, which is what the
    // credential rule reads before asking for the password.
    ...connectingAs(SHARED_ACCOUNT, dir),
    HOME: home,
    ...awsIdentityStubEnv(dir),
    VERIFY_ORIGIN_FENCE_CURL_BIN: join(bin, 'curl'),
    VERIFY_ORIGIN_FENCE_HOST_DIAG: join(bin, 'host-diag'),
    TF_OUTPUT_BIN: join(bin, 'terraform'),
    VERIFY_ORIGIN_FENCE_AWS_BIN: join(bin, 'aws'),
    STUB_PORTS: ports,
    STUB_AWS_RC: String(o.awsRc ?? 0),
    STUB_TABLE: table,
    STUB_HOST_OUT: hostOut,
    STUB_HOST_RC: String(o.hostRc ?? 0),
    STUB_CALLS: calls,
    STUB_ORIGIN: o.origin ?? ORIGIN,
    ...(o.cf !== undefined ? { STUB_CF: o.cf } : {}),
  };
  // Production's password is handed on, as a calling run hands it; a case
  // that withholds it runs with no terminal and nothing on stdin.
  if (args.includes('production')) {
    const r = o.withhold
      ? detachedRun(['bash', SCRIPT, ...args], env, '', REPO_ROOT)
      : handedOnRun(['bash', SCRIPT, ...args], PROD_PW, env, REPO_ROOT);
    return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(calls, 'utf-8') };
  }
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...awsIdentityStubEnv(dir),
      VERIFY_ORIGIN_FENCE_CURL_BIN: join(bin, 'curl'),
      VERIFY_ORIGIN_FENCE_HOST_DIAG: join(bin, 'host-diag'),
      TF_OUTPUT_BIN: join(bin, 'terraform'),
      VERIFY_ORIGIN_FENCE_AWS_BIN: join(bin, 'aws'),
      STUB_PORTS: ports,
      STUB_AWS_RC: String(o.awsRc ?? 0),
      STUB_TABLE: table,
      STUB_HOST_OUT: hostOut,
      STUB_HOST_RC: String(o.hostRc ?? 0),
      STUB_CALLS: calls,
      STUB_ORIGIN: o.origin ?? ORIGIN,
      ...(o.cf !== undefined ? { STUB_CF: o.cf } : {}),
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: readFileSync(calls, 'utf-8') };
}

const prod = ['--target', 'production'];

describe('arguments', () => {
  it('refuses a run with no target, and one naming no known environment', () => {
    // A fence read against whichever environment happened to be ambient would
    // be read as proof about the other one.
    expect(run([]).status).toBe(2);
    expect(run(['--target', 'preview']).status).toBe(2);
  });
});

describe('the fence read', () => {
  it('passes a fenced origin: CloudFront answers, nothing direct does, nginx closes on the host', () => {
    // The positive case every refusal below stands beside.
    const r = run(prod);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/CloudFront serves the origin/);
    expect(r.out).toMatch(/no direct request to the origin got an answer \(4 read\)/);
  });

  it('fails a fence that shuts CloudFront out as well', () => {
    // A host answering nobody passes every refusal; without this the operator
    // would read an outage as a working fence.
    const r = run(prod, { table: { ...FENCED, [`https://${CF}/health/ready`]: '000 28' } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/CloudFront did not serve the origin/);
  });

  it('fails when the static address answers directly, even with an error page', () => {
    // Any HTTP status means something on the origin spoke to a request that
    // bypassed CloudFront; an error page is still an answer.
    const r = run(prod, { table: { ...FENCED, [`http://${IP}/health/ready`]: '403 0' } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/the origin answered a direct request: http:\/\/203\.0\.113\.10\/health\/ready gave 403/);
  });

  it('fails when the origin name answers directly over TLS', () => {
    // The origin record opens 443 to every CloudFront customer's ranges; an
    // answer there means the gate is missing on the TLS listener.
    const r = run(prod, { table: { ...FENCED, [`https://${ORIGIN}/health/ready`]: '200 0' } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/https:\/\/origin\.example\.test\/health\/ready gave 200/);
  });

  it('reads only the static address before the origin name exists, and says so', () => {
    // An empty origin_hostname is the state before origin TLS, not a failed
    // read: the run must neither fail on it nor claim the name was read.
    const r = run(prod, { origin: '', host: HOST_NO_TLS });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/no direct request to the origin got an answer \(2 read\)/);
    expect(r.out).toMatch(/the origin name: no origin record yet/);
    // Before the certificate, an empty 443 is the expected state: it is named
    // as not proven, not failed.
    expect(r.out).toMatch(/the TLS listener on the host: nothing listens on 443 yet/);
  });

  it('fails when nothing listens on 443 on the host once the origin name exists', () => {
    // With the origin record and certificate on, CloudFront reaches the origin
    // over 443; reading an empty listener there as not proven would pass a
    // fence CloudFront cannot cross.
    const r = run(prod, { host: HOST_NO_TLS });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/nothing listens on 443 on the host although the origin name origin\.example\.test exists/);
  });

  it('fails a direct probe that could not reach the address at all, naming the curl exit', () => {
    // A name that does not resolve (curl exit 6) or a malformed URL (exit 3)
    // returns no HTTP status either; counting it as fenced would pass a probe
    // that never reached the origin.
    for (const rc of ['6', '3']) {
      const r = run(prod, { table: { ...FENCED, [`http://${IP}/health/ready`]: `000 ${rc}` } });
      expect(r.status, `curl exit ${rc}: ${r.out}`).toBe(1);
      expect(r.out, `curl exit ${rc}`).toContain(`the direct probe of http://${IP}/health/ready ended with curl exit ${rc}, which is not a fenced connection`);
    }
  });

  it('counts a TLS handshake failure, an empty reply and a receive failure as fenced', () => {
    // Beside the refusal above: each of these is how a firewall or nginx's
    // silent close looks from outside, so a fence giving one must still pass.
    const r = run(prod, { table: {
      ...FENCED,
      [`http://${IP}/health/ready`]: '000 52',
      [`https://${IP}/health/ready`]: '000 35',
      [`http://${ORIGIN}/health/ready`]: '000 56',
    } });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/no direct request to the origin got an answer \(4 read\)/);
  });

  it('fails when nginx on the host answers a request without the origin header', () => {
    // The firewall in front can hide a gate that is open; the host read is the
    // one that sees nginx itself.
    const host = HOST_OK.replace(
      'FENCE OK   http://127.0.0.1/health/ready with no origin header: closed without a response',
      'FENCE FAIL http://127.0.0.1/health/ready with no origin header: answered 200 (curl exit 0)',
    ).replace('FENCE VERDICT OK', 'FENCE VERDICT FAIL: 1 check(s) failed');
    const r = run(prod, { host, hostRc: 1 });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/host: http:\/\/127\.0\.0\.1\/health\/ready with no origin header: answered 200/);
  });

  it('fails a host read cut short, even when it exits zero', () => {
    // A diagnostic that stopped before its verdict proved nothing about the
    // gate; reading its exit alone would pass it.
    const host = HOST_OK.split('\n').slice(0, 2).join('\n');
    const r = run(prod, { host, hostRc: 0 });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/the on-host origin gate read did not pass/);
  });

  it('fails a host read that reports a failed check yet ends with an OK verdict and exit zero', () => {
    // A diagnostic whose verdict line disagrees with its own checks proved
    // nothing; trusting the verdict alone would pass an open gate.
    const host = HOST_OK.replace(
      'FENCE OK   http://127.0.0.1/health/ready with a wrong origin header: closed without a response',
      'FENCE FAIL http://127.0.0.1/health/ready with a wrong origin header: answered 200 (curl exit 0)',
    );
    const r = run(prod, { host, hostRc: 0 });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/host: http:\/\/127\.0\.0\.1\/health\/ready with a wrong origin header: answered 200/);
    expect(r.out).not.toMatch(/on the host, nginx answers its liveness path/);
  });

  it('runs the host read against the named target', () => {
    // A host read of the other environment would prove the wrong gate.
    const r = run(prod);
    expect(r.calls).toMatch(/^--target production origin-fence$/m);
  });

  it.skipIf(!HAS_SETSID)('hands the host read the production password it was given, so nothing asks twice', () => {
    // Defect caught: the host read on production prompting the operator again
    // for a password this run already holds, or refusing because its output
    // is captured, or reading a credential file that no longer exists.
    const r = run(prod);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain(`handed=${PROD_PW}\n`);
    expect(r.out).toContain(HANDED_ON_NOTE);
    expect(r.out).not.toContain(PRODUCTION_PROMPT);
  });

  it.skipIf(!HAS_SETSID)('refuses production with no password to hand on, before any probe', () => {
    // Defect caught: a scheduled or captured run reading the fence with a host
    // read that can only fail, so its verdict is decided by a missing password
    // rather than by the origin.
    const r = run(prod, { withhold: true });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(r.calls).toBe('');
  });

  it('says on stderr when stand-ins replace curl, the host read and terraform', () => {
    // A stubbed run proves nothing about the estate.
    const r = run(prod);
    expect(r.out).toMatch(/VERIFY_ORIGIN_FENCE_CURL_BIN replaces curl/);
    expect(r.out).toMatch(/VERIFY_ORIGIN_FENCE_HOST_DIAG replaces the host diagnostics/);
    expect(r.out).toMatch(/TF_OUTPUT_BIN replaces terraform/);
    expect(r.out).toMatch(/VERIFY_ORIGIN_FENCE_AWS_BIN replaces the aws CLI/);
  });

  it('refuses an empty CloudFront name rather than reading a blank URL', () => {
    // An unapplied tree reads empty; probing "https:///health/ready" would
    // fail for the wrong reason and read like an outage.
    const r = run(prod, { cf: '' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/cloudfront_domain is empty/);
  });
});

describe('the firewall\'s web ports', () => {
  // Defect caught: a firewall that admits an IPv6 range on a web port reads as
  // a fenced origin, because every direct probe goes to the IPv4 address, so
  // the host is reachable around CloudFront over IPv6 with the check passing.
  it('fails when a web port admits an IPv6 range, and passes the same firewall without it', () => {
    const open = run(prod, { ports: [FIREWALL[0], { ...FIREWALL[1], ipv6Cidrs: ['::/0'] }, FIREWALL[2]] });
    expect(open.status, open.out).toBe(1);
    expect(open.out).toMatch(/port 443 admits the IPv6 range ::\/0: the origin is reachable around CloudFront over IPv6/);
    const closed = run(prod);
    expect(closed.status, closed.out).toBe(0);
    expect(closed.out).toMatch(/the firewall admits no IPv6 range on 80 or 443 of footbag-production-web-r1/);
    expect(closed.calls).toMatch(/^aws lightsail get-instance-port-states .*--instance-name footbag-production-web-r1/m);
  });

  // Defect caught: an IPv6 range on a rule spanning the web ports, rather than
  // naming one, missed because only exact port rules were read.
  it('fails when a rule spanning a web port admits an IPv6 range', () => {
    const r = run(prod, { ports: [...FIREWALL, { fromPort: 0, toPort: 65535, protocol: 'all', ipv6Cidrs: ['2001:db8::/32'] }] });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/port 80 admits the IPv6 range 2001:db8::\/32/);
  });

  // The SSH ports are the firewall check's to judge, not this one's: an IPv6
  // range there does not read as an open origin.
  it('leaves IPv6 ranges on ports other than 80 and 443 to the firewall check', () => {
    const r = run(prod, { ports: [FIREWALL[0], FIREWALL[1], { ...FIREWALL[2], ipv6Cidrs: ['2001:db8::1/128'] }] });
    expect(r.status, r.out).toBe(0);
  });

  // Defect caught: a port read that failed counted as a firewall with no IPv6
  // range, so a denied or broken read reads as a fenced origin.
  it('fails when the port states cannot be read, carrying the tool\'s message', () => {
    const r = run(prod, { awsRc: 255 });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/the port-state read of footbag-production-web-r1 failed: .*AccessDeniedException/);
  });
});
