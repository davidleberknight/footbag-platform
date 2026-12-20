/**
 * scripts/enable-cloudfront.sh: the second Terraform pass of a new
 * environment, driven against a scratch values file and stand-ins for the
 * apply and the read-back.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/enable-cloudfront.sh');

let dir: string;
let tfvars: string;

const STAGING_VALUES = [
  'domain_name     = ""',
  'enable_cloudfront    = false',
  'lightsail_origin_dns = ""        # set on the second pass',
  'enable_backup_alarm  = false',
  '',
].join('\n');
const PRODUCTION_VALUES = [
  'domain_name = "footbag.org"',
  'lightsail_origin_dns = "TODO-origin.footbag.org"',
  'enable_cloudfront             = false',
  '',
].join('\n');

function run(target: string, env: NodeJS.ProcessEnv = {}, args: string[] = ['--yes']) {
  const res = spawnSync('bash', [SCRIPT, '--target', target, '--tfvars', tfvars, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...awsIdentityStubEnv(dir), ENABLE_CLOUDFRONT_STATIC_IP: '203.0.113.20', ...env },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', file: readFileSync(tfvars, 'utf8') };
}

function stub(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

beforeEach(() => {
  dir = createScratchDir('enable-cloudfront');
  tfvars = join(dir, 'terraform.tfvars');
});
afterEach(() => removeScratch(dir));

describe('enable-cloudfront.sh', () => {
  it('sets both lines on staging, deriving the origin from the static address, and leaves every other line as it was', () => {
    // Defect caught: one line set without the other, an origin typed wrong, or
    // an unrelated values-file line rewritten on the way.
    writeFileSync(tfvars, STAGING_VALUES);
    const r = run('staging');
    expect(r.status, r.stderr).toBe(0);
    expect(r.file).toBe([
      'domain_name     = ""',
      'enable_cloudfront    = true',
      'lightsail_origin_dns = "203.0.113.20.nip.io"        # set on the second pass',
      'enable_backup_alarm  = false',
      '',
    ].join('\n'));
  });

  it('names production\'s origin record under its domain, never nip.io', () => {
    writeFileSync(tfvars, PRODUCTION_VALUES);
    const r = run('production');
    expect(r.status, r.stderr).toBe(0);
    expect(r.file).toContain('lightsail_origin_dns = "origin.footbag.org"');
    expect(r.file).toContain('enable_cloudfront             = true');
    expect(r.file).not.toMatch(/nip\.io/);
  });

  it('leaves an environment already on with its own origin alone', () => {
    writeFileSync(tfvars, STAGING_VALUES
      .replace('enable_cloudfront    = false', 'enable_cloudfront    = true')
      .replace('lightsail_origin_dns = ""', 'lightsail_origin_dns = "203.0.113.20.nip.io"'));
    const before = readFileSync(tfvars, 'utf8');
    const apply = stub('apply.sh', 'echo applied');
    const aws = stub('aws', 'echo "https://placeholder.cloudfront.net"');
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: apply, ENABLE_CLOUDFRONT_AWS_BIN: aws });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/already on for staging with origin 203\.0\.113\.20\.nip\.io/);
    expect(r.stdout).not.toMatch(/applied/);
    expect(r.file).toBe(before);
  });

  describe('a staging values file already on, whose apply may never have finished', () => {
    const ON = STAGING_VALUES
      .replace('enable_cloudfront    = false', 'enable_cloudfront    = true')
      .replace('lightsail_origin_dns = ""', 'lightsail_origin_dns = "203.0.113.20.nip.io"');
    // Acknowledged stand-ins: the script reads only the error code the CLI
    // prints in parentheses. The address is published once the apply has run.
    const rerun = (beforeApply: string, args?: string[]) => {
      writeFileSync(tfvars, ON);
      const applied = join(dir, 'applied');
      const tf = stub('terraform-apply.sh', `echo "apply $*" >> ${JSON.stringify(applied)}`);
      const aws = stub('aws', [
        `[[ -e ${JSON.stringify(applied)} ]] && { echo "https://placeholder.cloudfront.net"; exit 0; }`,
        beforeApply.startsWith('http')
          ? `echo ${JSON.stringify(beforeApply)}`
          : `echo "An error occurred (${beforeApply}) when calling the GetParameter operation: stand-in" >&2; exit 254`,
      ].join('\n'));
      const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws }, args);
      return { ...r, applyCalls: existsSync(applied) ? readFileSync(applied, 'utf8') : '' };
    };

    it('finishes the apply when the address is not published, leaving the file as it is', () => {
      // Defect caught: a re-run after a failed apply reporting CloudFront on
      // from the values file alone, so the host bootstrap goes on stopping on
      // the missing address and naming a script that says it is done.
      const r = rerun('ParameterNotFound');
      expect(r.status, r.stderr).toBe(0);
      expect(r.applyCalls).toBe('apply --target staging\n');
      expect(r.stderr).toMatch(/publishes \/footbag\/staging\/app\/public_base_url = https:\/\/placeholder\.cloudfront\.net/);
      expect(r.file).toBe(ON);
    });

    it('finishes the apply when what is published is not an https address', () => {
      // Defect caught: any value at all taken for the address CloudFront
      // publishes, so the site's base address stays a plain one and the run
      // says CloudFront is on.
      const r = rerun('http://203.0.113.20');
      expect(r.status, r.stderr).toBe(0);
      expect(r.applyCalls).toBe('apply --target staging\n');
      expect(r.file).toBe(ON);
    });

    it('asks AWS nothing on a synthetic run with no stand-in for it, and calls the address unproved', () => {
      // Defect caught: a run against a scratch values file reaching the real
      // AWS, or reporting the real environment's address as its own proof.
      writeFileSync(tfvars, ON);
      const asked = join(dir, 'aws-asked');
      stub('aws', [
        `echo "$*" >> ${JSON.stringify(asked)}`,
        'case "$*" in',
        '  "configure list-profiles"*) echo footbag-operator ;;',
        '  "sts get-caller-identity"*) echo arn:aws:iam::000000000000:user/footbag-operator ;;',
        '  *) echo "https://placeholder.cloudfront.net" ;;',
        'esac',
      ].join('\n'));
      const onPath = { PATH: `${dir}:${process.env.PATH ?? ''}`, AWS_PROFILE_BIN: 'aws', AWS_IDENTITY_BIN: 'aws' };
      const r = run('staging', onPath);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(asked), 'aws was asked').toBe(false);
      expect(r.stderr).toMatch(/Not proven:[\s\S]*\/footbag\/staging\/app\/public_base_url/);
      expect(r.file).toBe(ON);
      // The same binary named as the stand-in is asked, so the recorder works.
      const named = run('staging', { ...onPath, ENABLE_CLOUDFRONT_AWS_BIN: 'aws' });
      expect(named.status, named.stderr).toBe(0);
      expect(readFileSync(asked, 'utf8')).toMatch(/ssm get-parameter/);
    });

    it('applies nothing without the typed confirmation', () => {
      // Defect caught: the unfinished apply run because the file already says
      // on, with nobody asked.
      const r = rerun('ParameterNotFound', []);
      expect(r.status).toBe(1);
      expect(r.applyCalls).toBe('');
      expect(r.file).toBe(ON);
    });

    it('stops with the reason AWS gave when the address cannot be read', () => {
      // Defect caught: a denied read taken for "not published", so the tree is
      // applied over an environment nobody could see, or for "published".
      const r = rerun('AccessDeniedException');
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/could not read \/footbag\/staging\/app\/public_base_url.*AccessDeniedException/);
      expect(r.applyCalls).toBe('');
      expect(r.file).toBe(ON);
    });
  });

  it.each([
    ['turning it on', STAGING_VALUES, ['--yes'], 'https://placeholder.cloudfront.net'],
    ['turning it off', STAGING_VALUES.replace('= false', '= true'), ['--disable', '--yes'], 'absent'],
  ])('reads the address back with an AWS identity on a shell that carries none, after %s', (_label, values, args, after) => {
    // Defect caught: the read-back made with no identity on a workstation with
    // no default profile, so a change that worked is reported as failed.
    writeFileSync(tfvars, values);
    const tf = stub('terraform-apply.sh', 'exit 0');
    const aws = stub('aws', [
      '[[ -n "${AWS_PROFILE:-}" ]] || { echo "Unable to locate credentials" >&2; exit 253; }',
      after === 'absent'
        ? 'echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: stand-in" >&2; exit 254'
        : `echo ${JSON.stringify(after)}`,
    ].join('\n'));
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws, AWS_PROFILE: '' }, args);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/Unable to locate credentials/);
  });

  it('calls the address unread, never gone, when no AWS identity is available', () => {
    // Defect caught: a run with no identity reporting CloudFront off, or
    // stopping with nothing said about the apply that did finish.
    writeFileSync(tfvars, STAGING_VALUES.replace('= false', '= true'));
    const tf = stub('terraform-apply.sh', 'exit 0');
    const none = stub('no-identity', 'exit 255');
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, AWS_PROFILE: '', AWS_PROFILE_BIN: none, AWS_IDENTITY_BIN: none }, ['--disable', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the apply finished but \/footbag\/staging\/app\/public_base_url could not be read, so CloudFront is not proved off: no AWS identity is available/);
  });

  it('leaves production alone once CloudFront is on, whatever its origin line names', () => {
    // Defect caught: a re-run on a live production "correcting" its working
    // origin to origin.<domain> while that record does not exist, or while
    // the hop is still plaintext, so the apply points CloudFront at a name
    // nothing answers for and every visitor gets 502. Production's origin
    // name moves only with the https-only switch, which names it itself.
    writeFileSync(tfvars, PRODUCTION_VALUES
      .replace('enable_cloudfront             = false', 'enable_cloudfront             = true')
      .replace('"TODO-origin.footbag.org"', '"203.0.113.20.nip.io"'));
    const before = readFileSync(tfvars, 'utf8');
    const apply = stub('apply.sh', 'echo applied >&2');
    const noIdentity = stub('no-identity', 'echo asked-for-an-identity >&2; exit 255');
    const r = run('production', { ENABLE_CLOUDFRONT_TERRAFORM: apply, AWS_PROFILE_BIN: noIdentity, AWS_IDENTITY_BIN: noIdentity });
    expect(r.status, r.stderr).toBe(0);
    expect(r.file).toBe(before);
    expect(r.stderr).not.toMatch(/applied/);
    // Defect caught: a run that changes nothing stopped for want of an AWS
    // identity it never uses.
    expect(r.stderr).not.toMatch(/asked-for-an-identity/);
  });

  it('corrects the origin of an environment already on whose host was rebuilt onto a new address', () => {
    // Defect caught: a staging host rebuilt after its instance was deleted gets
    // a new static address, and the distribution keeps pointing at the old one
    // with no scripted way to correct it.
    writeFileSync(tfvars, STAGING_VALUES
      .replace('enable_cloudfront    = false', 'enable_cloudfront    = true')
      .replace('lightsail_origin_dns = ""', 'lightsail_origin_dns = "198.51.100.7.nip.io"'));
    const r = run('staging');
    expect(r.status, r.stderr).toBe(0);
    expect(r.file).toContain('lightsail_origin_dns = "203.0.113.20.nip.io"        # set on the second pass');
    expect(r.file).toContain('enable_cloudfront    = true');
  });

  it('refuses a values file without the line rather than inventing it', () => {
    writeFileSync(tfvars, 'enable_cloudfront = false\n');
    const r = run('staging');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/holds no lightsail_origin_dns line/);
    expect(r.file).toBe('enable_cloudfront = false\n');
  });

  it('refuses a static address that is not one', () => {
    writeFileSync(tfvars, STAGING_VALUES);
    const r = run('staging', { ENABLE_CLOUDFRONT_STATIC_IP: 'None' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/is not an IPv4 address/);
    expect(r.file).toBe(STAGING_VALUES);
  });

  it('changes nothing without the typed confirmation', () => {
    // No terminal and no --yes: the shared helper refuses rather than reading
    // an answer from somewhere else.
    writeFileSync(tfvars, STAGING_VALUES);
    const r = run('staging', {}, []);
    expect(r.status).not.toBe(0);
    expect(r.file).toBe(STAGING_VALUES);
  });

  it('applies and proves the published address', () => {
    writeFileSync(tfvars, STAGING_VALUES);
    const tf = stub('terraform-apply.sh', 'echo "applied $*"');
    const aws = stub('aws', 'echo "https://placeholder.cloudfront.net"');
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/applied --target staging/);
    expect(r.stderr).toMatch(/publishes \/footbag\/staging\/app\/public_base_url = https:\/\/placeholder\.cloudfront\.net/);
  });

  it('names the bootstrap re-run each environment takes: staging redirects its credential file, production redirects nothing', () => {
    // Defect caught: one next step printed for both environments, telling a
    // production operator to redirect a file holding the host sudo password,
    // which production never files and asks for at the terminal instead.
    const tf = stub('terraform-apply.sh', 'exit 0');
    const aws = stub('aws', 'echo "https://placeholder.cloudfront.net"');
    const nextStep = (stdout: string) => stdout.split('\n').find((l) => l.includes('bootstrap-host.sh')) ?? '';

    writeFileSync(tfvars, STAGING_VALUES);
    const staging = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws });
    expect(staging.status, staging.stderr).toBe(0);
    expect(nextStep(staging.stdout)).toBe('  < ~/AWS/AWS_OPERATOR.txt bash scripts/bootstrap-host.sh --target staging');

    writeFileSync(tfvars, PRODUCTION_VALUES);
    const production = run('production', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws });
    expect(production.status, production.stderr).toBe(0);
    expect(nextStep(production.stdout)).toBe('  bash scripts/bootstrap-host.sh --target production');
  });

  it('runs the apply as a direct child, so the plan it prints is never kept in a log on disk', () => {
    // Defect caught: the apply wrapped in cr_run, which keeps a command's whole
    // output in a log for the rest of the run; a Terraform plan can print
    // values from state. cr_run makes its log in the run's report directory
    // before the command starts and writes the command's exit status beside it
    // only after it ends, so the stand-in looks there for a log still open.
    writeFileSync(tfvars, STAGING_VALUES);
    const seen = join(dir, 'kept-on-disk.txt');
    const tf = stub('terraform-apply.sh', [
      'kept=not-kept',
      'for f in "$(dirname "$FOOTBAG_CR_REPORT_TO")"/run.*; do',
      '  case "$f" in *.rc|*.nested) continue ;; esac',
      '  if [ -f "$f" ] && [ ! -e "$f.rc" ]; then kept=kept; fi',
      'done',
      `echo "$kept" > ${seen}`,
    ].join('\n'));
    const aws = stub('aws', 'echo "https://placeholder.cloudfront.net"');
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(seen, 'utf8').trim()).toBe('not-kept');
  });

  it('keeps the values file after a failed apply, because the apply may have created part of the distribution', () => {
    // Defect caught: a revert writing "off" over a distribution the apply
    // half-created, which is harder to see than the mismatch it hides.
    writeFileSync(tfvars, STAGING_VALUES);
    const tf = stub('terraform-apply.sh', 'echo "Error: creating CloudFront Distribution" >&2; exit 1');
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf });
    expect(r.status).not.toBe(0);
    expect(r.file).toContain('enable_cloudfront    = true');
  });

  describe('--check, the origin the live distribution reaches', () => {
    const ON_STAGING = STAGING_VALUES.replace('enable_cloudfront    = false', 'enable_cloudfront    = true').replace('lightsail_origin_dns = ""', 'lightsail_origin_dns = "203.0.113.20.nip.io"');
    const ON_PRODUCTION = (https: boolean, origin = '203.0.113.20.nip.io') => [
      'domain_name = "footbag.org"',
      `lightsail_origin_dns = "${origin}"`,
      'enable_cloudfront             = true',
      `enable_origin_https = ${https}`,
      '',
    ].join('\n');
    // terraform output: the distribution id; aws: the live origin's name, from
    // LIVE_ORIGIN, recording each call.
    const check = (target: string, values: string, live: string, env: NodeJS.ProcessEnv = {}) => {
      writeFileSync(tfvars, values);
      const tfOut = stub('terraform', 'echo E1EXAMPLE');
      const aws = stub('aws', `echo "aws $*" >> ${JSON.stringify(join(dir, 'aws.log'))}; [[ -n "\${AWS_FAILS:-}" ]] && { echo "An error occurred (AccessDenied)" >&2; exit 254; }; echo "${live}"`);
      return run(target, { ...awsIdentityStubEnv(dir), TF_OUTPUT_BIN: tfOut, ENABLE_CLOUDFRONT_AWS_BIN: aws, ...env }, ['--check']);
    };

    it.each([
      ['staging', ON_STAGING, '203.0.113.20.nip.io'],
      ['production', ON_PRODUCTION(false), '203.0.113.20.nip.io'],
      ['production', ON_PRODUCTION(true), 'origin.footbag.org'],
    ])('passes on %s when the live origin is the one it should reach now (%#)', (target, values, live) => {
      // The passing case for the mismatches below.
      const r = check(target, values, live);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(`Live origin (lightsail-origin of E1EXAMPLE): ${live}`);
      expect(r.file).toBe(values);
      expect(readFileSync(join(dir, 'aws.log'), 'utf8')).toMatch(/cloudfront get-distribution-config --id E1EXAMPLE --query DistributionConfig\.Origins\.Items\[\?Id=='lightsail-origin'\]\.DomainName/);
    });

    it.each([
      ['staging, asking a static address the host no longer holds', 'staging', ON_STAGING, '198.51.100.7.nip.io', /reaches '198\.51\.100\.7\.nip\.io', not 203\.0\.113\.20\.nip\.io\. Correct it with: bash scripts\/enable-cloudfront\.sh --target staging/],
      ['production, its values file naming the right address but not applied', 'production', ON_PRODUCTION(false), '198.51.100.7.nip.io', /not 203\.0\.113\.20\.nip\.io, which the values file names\. Apply it with: bash scripts\/terraform-apply\.sh --target production/],
      ['production, its values file naming the old address too', 'production', ON_PRODUCTION(false, '198.51.100.7.nip.io'), '198.51.100.7.nip.io', /names the old address too\. Production's static address is protected from destruction and a rebuild keeps it, so it has moved only if someone lifted that protection in Terraform/],
      ['production https-only, still asking the nip.io name', 'production', ON_PRODUCTION(true), '203.0.113.20.nip.io', /reaches '203\.0\.113\.20\.nip\.io', not origin\.footbag\.org/],
    ])('fails on %s, changing nothing', (_label, target, values, live, message) => {
      // Defect caught: a restore or fresh instance that moved the static
      // address, leaving CloudFront asking the old one and serving every
      // visitor 502, read as healthy.
      const r = check(target, values, live);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(message);
      expect(r.file).toBe(values);
    });

    it('checks production https-only with the third-party origin line removed, and still refuses the line missing while the hop is plaintext', () => {
      // Defect caught: once the nip.io line leaves production's values file,
      // the rebuild drills' origin check refused every run for a line the tree
      // no longer reads; or the line went missing while CloudFront still needed
      // it, and the check passed over that.
      const removed = ON_PRODUCTION(true).replace('lightsail_origin_dns = "203.0.113.20.nip.io"\n', '');
      const r = check('production', removed, 'origin.footbag.org');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('Live origin (lightsail-origin of E1EXAMPLE): origin.footbag.org');
      expect(r.file).toBe(removed);
      const plaintext = ON_PRODUCTION(false).replace('lightsail_origin_dns = "203.0.113.20.nip.io"\n', '');
      const refused = check('production', plaintext, '203.0.113.20.nip.io');
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toMatch(/holds no lightsail_origin_dns line/);
    });

    it('fails when CloudFront does not answer, with its reason, never as a match', () => {
      // Defect caught: a refused read taken for the right origin.
      const r = check('staging', ON_STAGING, '203.0.113.20.nip.io', { AWS_FAILS: '1' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/did not return the configuration of distribution E1EXAMPLE: An error occurred \(AccessDenied\)/);
    });

    it('refuses an environment whose values file has CloudFront off', () => {
      // Defect caught: an environment with no distribution reported as
      // reaching the right origin.
      const r = check('staging', STAGING_VALUES, '');
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/CloudFront is not on in the staging values file/);
    });
  });

  describe('--disable, staging\'s rollback', () => {
    const ON_STAGING = STAGING_VALUES
      .replace('enable_cloudfront    = false', 'enable_cloudfront    = true')
      .replace('lightsail_origin_dns = ""', 'lightsail_origin_dns = "203.0.113.20.nip.io"');
    const OFF_STAGING = ON_STAGING.replace('enable_cloudfront    = true', 'enable_cloudfront    = false');
    // Acknowledged stand-ins: the script reads only the error code the CLI
    // prints in parentheses, never the message after it.
    const NOT_FOUND = 'An error occurred (ParameterNotFound) when calling the GetParameter operation: stand-in';
    const DENIED = 'An error occurred (AccessDeniedException) when calling the GetParameter operation: stand-in';
    // terraform-apply stand-in recording each call; aws stand-in answering the
    // parameter read before the apply with BEFORE and after it with AFTER
    // ("absent", "denied" or a value), recording each call.
    const disable = (
      target: string,
      values: string,
      opts: { before?: string; after?: string; applyFails?: boolean; args?: string[]; withApply?: boolean } = {},
    ) => {
      writeFileSync(tfvars, values);
      const applied = join(dir, 'applied');
      const answer = (what: string) => what === 'absent'
        ? `echo ${JSON.stringify(NOT_FOUND)} >&2; exit 254`
        : what === 'denied'
          ? `echo ${JSON.stringify(DENIED)} >&2; exit 254`
          : `echo ${JSON.stringify(what)}; exit 0`;
      const tf = stub('terraform-apply.sh', `echo "apply $*" >> ${JSON.stringify(applied)}; ${opts.applyFails ? 'exit 1' : 'exit 0'}`);
      const aws = stub('aws', [
        `echo "aws $*" >> ${JSON.stringify(join(dir, 'aws.log'))}`,
        `if [[ -e ${JSON.stringify(applied)} ]]; then ${answer(opts.after ?? 'absent')}; fi`,
        answer(opts.before ?? 'https://placeholder.cloudfront.net'),
      ].join('\n'));
      const env: NodeJS.ProcessEnv = { ...awsIdentityStubEnv(dir), ENABLE_CLOUDFRONT_AWS_BIN: aws };
      if (opts.withApply !== false) env.ENABLE_CLOUDFRONT_TERRAFORM = tf;
      const r = run(target, env, opts.args ?? ['--disable', '--yes']);
      const applyCalls = (() => { try { return readFileSync(applied, 'utf8'); } catch { return ''; } })();
      return { ...r, applyCalls };
    };

    it('refuses production, and lets staging through', () => {
      // Defect caught: a scripted rollback destroying production's
      // distribution, which carries the live DNS and the site's address.
      const PROD_ON = PRODUCTION_VALUES.replace('enable_cloudfront             = false', 'enable_cloudfront             = true');
      const refused = disable('production', PROD_ON);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toMatch(/--disable is staging only/);
      expect(refused.file).toBe(PROD_ON);
      expect(refused.applyCalls).toBe('');
      const allowed = disable('staging', ON_STAGING);
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(allowed.applyCalls).toBe('apply --target staging\n');
    });

    it('refuses --disable beside --check, and lets --disable alone through', () => {
      // Defect caught: a run asked both to change nothing and to destroy the
      // distribution doing one of them silently.
      const refused = disable('staging', ON_STAGING, { args: ['--disable', '--check', '--yes'] });
      expect(refused.status).toBe(2);
      expect(refused.stderr).toMatch(/--disable and --check conflict/);
      expect(refused.file).toBe(ON_STAGING);
      expect(refused.applyCalls).toBe('');
      const allowed = disable('staging', ON_STAGING);
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(allowed.applyCalls).toBe('apply --target staging\n');
    });

    it('rewrites only the enable_cloudfront value, showing the diff first, and keeps the origin line for a re-enable', () => {
      // Defect caught: the rollback clearing the origin line or another line,
      // so turning CloudFront back on reaches a different origin, or changing
      // the operator's file without showing what changes.
      const r = disable('staging', ON_STAGING, { withApply: false });
      expect(r.status, r.stderr).toBe(0);
      expect(r.file).toBe([
        'domain_name     = ""',
        'enable_cloudfront    = false',
        'lightsail_origin_dns = "203.0.113.20.nip.io"        # set on the second pass',
        'enable_backup_alarm  = false',
        '',
      ].join('\n'));
      expect(r.stdout).toMatch(/^-enable_cloudfront    = true$/m);
      expect(r.stdout).toMatch(/^\+enable_cloudfront    = false$/m);
      expect(r.applyCalls).toBe('');
    });

    it('changes nothing without the typed confirmation', () => {
      // Defect caught: the file left saying false with no apply behind it
      // after the operator declined, or no terminal standing in for a yes.
      const r = disable('staging', ON_STAGING, { args: ['--disable'] });
      expect(r.status).toBe(1);
      expect(r.file).toBe(ON_STAGING);
      expect(r.applyCalls).toBe('');
    });

    it('does nothing when the file is off and the address is gone', () => {
      // Defect caught: a re-run on a finished rollback applying again, or
      // reporting a state it did not prove.
      const r = disable('staging', OFF_STAGING, { before: 'absent' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/already off for staging/);
      expect(r.file).toBe(OFF_STAGING);
      expect(r.applyCalls).toBe('');
      expect(readFileSync(join(dir, 'aws.log'), 'utf8')).toMatch(/ssm get-parameter --name \/footbag\/staging\/app\/public_base_url --region us-east-1/);
    });

    it('refuses to decide the earlier disable finished when the address cannot be read', () => {
      // Defect caught: a denied read taken for "the address is gone", so a
      // half-finished rollback is reported done.
      const r = disable('staging', OFF_STAGING, { before: 'denied' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/could not read \/footbag\/staging\/app\/public_base_url.*AccessDeniedException/);
      expect(r.applyCalls).toBe('');
    });

    it('finishes an earlier disable that stopped before its apply, leaving the file as it is', () => {
      // Defect caught: a run stopped part way that a re-run refuses or
      // reports done while the distribution still exists.
      const r = disable('staging', OFF_STAGING);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/an earlier disable stopped before its apply finished/);
      expect(r.applyCalls).toBe('apply --target staging\n');
      expect(r.file).toBe(OFF_STAGING);
    });

    it('leaves the file saying false after a failed apply and names the re-run', () => {
      // Defect caught: a revert writing "on" over a distribution the apply
      // half-destroyed, or a failed apply reported as done.
      const r = disable('staging', ON_STAGING, { applyFails: true });
      expect(r.status).toBe(1);
      expect(r.file).toContain('enable_cloudfront    = false');
      expect(r.stderr).toMatch(/left saying enable_cloudfront = false.*--target staging --disable/);
    });

    it.each([
      ['the address gone', 'absent', 0, /CloudFront is off for staging: \/footbag\/staging\/app\/public_base_url no longer exists/],
      ['a denied read', 'denied', 1, /could not be read, so CloudFront is not proved off: An error occurred \(AccessDeniedException\)/],
      ['the address still published', 'https://placeholder.cloudfront.net', 1, /still reads 'https:\/\/placeholder\.cloudfront\.net'/],
    ])('judges the apply by the read-back: %s', (_label, after, status, message) => {
      // Defect caught: a disable proved by the apply's exit alone, or a
      // failed read taken for the address being gone.
      const r = disable('staging', ON_STAGING, { after });
      expect(r.status, r.stderr).toBe(status);
      expect(r.stderr).toMatch(message);
      expect(r.stdout).toMatch(/To turn it back on: bash scripts\/enable-cloudfront\.sh --target staging$/m);
    });
  });

  it('fails when the address does not read back after a successful apply', () => {
    writeFileSync(tfvars, STAGING_VALUES);
    const tf = stub('terraform-apply.sh', 'exit 0');
    const aws = stub('aws', 'echo "An error occurred (ParameterNotFound)" >&2; exit 254');
    const r = run('staging', { ENABLE_CLOUDFRONT_TERRAFORM: tf, ENABLE_CLOUDFRONT_AWS_BIN: aws });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not read back as an https address: An error occurred \(ParameterNotFound\)/);
  });
});
