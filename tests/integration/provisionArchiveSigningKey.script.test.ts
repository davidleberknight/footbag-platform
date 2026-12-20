/**
 * scripts/provision-archive-signing-key.sh: storing the archive's cookie-signing
 * key sets the key CloudFront trusts, so it fills only the placeholder Terraform
 * seeded, never a key already set, and on production it stops for a typed APPLY
 * at a terminal before it writes.
 *
 * Driven against a stand-in AWS CLI on PATH that keeps the parameter's value in a
 * file, so the store's own read-back decides what the run reports.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/provision-archive-signing-key.sh');

let dir: string;
let keyDir: string;
let callLog: string;
let stored: string;

/**
 * Lines for an AWS stand-in. AWS_FAIL names the call that fails ("ssm
 * get-parameter") and AWS_FAIL_WITH what it prints, after a blank line as the
 * CLI does; AWS_SIGNAL names a signal the script receives while its write is in
 * flight.
 */
const FAIL_AS_TOLD = [
  'if [[ "$1 $2" == "${AWS_FAIL:-}" ]]; then printf \'\\n%s\\n\' "$AWS_FAIL_WITH" >&2; exit 254; fi',
  'if [[ "$1 $2" == "ssm put-parameter" && -n "${AWS_SIGNAL:-}" ]]; then kill "-$AWS_SIGNAL" "$PPID"; fi',
];
const awsError = (code: string, operation: string, text: string) => `An error occurred (${code}) when calling the ${operation} operation: ${text}`;
const EXPIRED = awsError('ExpiredTokenException', 'GetParameter', 'The security token included in the request is expired');
const THROTTLED = awsError('ThrottlingException', 'GetParameter', 'Rate exceeded');
const NOT_FOUND = `${awsError('ParameterNotFound', 'GetParameter', '')}`;

beforeEach(() => {
  dir = createScratchDir('archive-signing-key');
  keyDir = join(dir, 'keys');
  mkdirSync(keyDir);
  callLog = join(dir, 'calls.log');
  stored = join(dir, 'stored');
  writeFileSync(stored, 'TODO-placeholder');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    `echo "aws $*" >> ${JSON.stringify(callLog)}`,
    ...FAIL_AS_TOLD,
    'case "$1 $2" in',
    '  "ssm get-parameter")',
    `    [[ " $* " == *" --with-decryption "* ]] && cat ${JSON.stringify(stored)}`,
    '    exit 0 ;;',
    '  "ssm put-parameter")',
    '    for a in "$@"; do [[ "$a" == file://* ]] && cp "${a#file://}" ' + JSON.stringify(stored) + '; done',
    '    exit 0 ;;',
    'esac',
    'exit 64',
  ].join('\n'));
  chmodSync(join(bin, 'aws'), 0o755);
});

afterEach(() => removeScratch(dir));

function act(action: string, target: string, extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, '--target', target, '--profile', 'p', '--key-dir', keyDir, action], {
    encoding: 'utf-8',
    input: '',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, ...extra },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

function store(target: string, extra: NodeJS.ProcessEnv = {}) {
  writeFileSync(join(keyDir, `archive-signing-key-${target}.pem`), `signing-key-for-${target}`);
  return act('store', target, extra);
}

const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf-8') : '');

describe('provision-archive-signing-key.sh store', () => {
  it('stops for a typed APPLY before replacing production\'s key, and stores staging\'s straight through', () => {
    // Defect caught: the store overwrote the key production's archive trusts
    // with no confirmation, so a run with nobody at a terminal replaced it.
    const prod = store('production');
    expect(prod.status).not.toBe(0);
    expect(prod.out).toMatch(/no terminal to confirm on/);
    expect(calls()).not.toMatch(/put-parameter/);
    expect(readFileSync(stored, 'utf-8')).toBe('TODO-placeholder');

    writeFileSync(stored, 'TODO-placeholder');
    const staging = store('staging');
    expect(staging.status, staging.out).toBe(0);
    expect(calls()).toMatch(/put-parameter --name \/footbag\/staging\/secrets\/archive_signing_private_key/);
    expect(readFileSync(stored, 'utf-8')).toBe('signing-key-for-staging');
  });

  it('at a terminal, stores production\'s key on APPLY and nothing on any other answer', () => {
    // Defect caught: the prompt accepted the wrong word, so either the operator's
    // APPLY was refused or a stray answer replaced the key production's archive
    // trusts.
    writeFileSync(join(keyDir, 'archive-signing-key-production.pem'), 'signing-key-for-production');
    const cmd = `bash '${SCRIPT}' --target production --profile p --key-dir '${keyDir}' store`;
    const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` };

    const declined = spawnAtTerminal(cmd, { typed: ['yes\n'], env });
    expect(declined.status, declined.stdout).not.toBe(0);
    expect(readFileSync(stored, 'utf-8')).toBe('TODO-placeholder');

    const applied = spawnAtTerminal(cmd, { typed: ['APPLY\n'], env });
    expect(applied.status, applied.stdout).toBe(0);
    expect(readFileSync(stored, 'utf-8')).toBe('signing-key-for-production');
  });

  it('never replaces a signing key that is already set, and leaves a matching one as it is', () => {
    // Defect caught: store overwrote the key the archive already trusts, so
    // every member's archive cookie stopped working at once.
    writeFileSync(stored, 'the-key-the-archive-trusts');
    const prod = store('production');
    expect(prod.status, prod.out).not.toBe(0);
    expect(prod.out).toMatch(/already holds a signing key; this run never replaces a key that is set/);
    expect(prod.out).toMatch(/Nothing was changed/);
    expect(calls()).not.toMatch(/put-parameter/);
    expect(readFileSync(stored, 'utf-8')).toBe('the-key-the-archive-trusts');

    writeFileSync(stored, 'signing-key-for-production');
    const same = store('production');
    expect(same.status, same.out).toBe(0);
    expect(same.out).toMatch(/already holds this key/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  it('tells the operator to apply the archive stack only when AWS says the parameter does not exist', () => {
    // Defect caught: an expired credential or a throttled call is reported as a
    // missing parameter, and the operator is sent to a Terraform apply nobody needs.
    for (const message of [EXPIRED, THROTTLED]) {
      const r = store('staging', { AWS_FAIL: 'ssm get-parameter', AWS_FAIL_WITH: message });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(message);
      expect(r.out).not.toMatch(/does not exist|apply the archive stack/);
    }
    const absent = store('staging', { AWS_FAIL: 'ssm get-parameter', AWS_FAIL_WITH: NOT_FOUND });
    expect(absent.status, absent.out).toBe(1);
    expect(absent.out).toMatch(/does not exist[\s\S]*apply the archive stack/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  it.each([
    ['TERM', 143],
    ['HUP', 129],
  ])('ends on a %s instead of carrying on to report the key stored', (signal, status) => {
    // Defect caught: a terminated run cleans up and goes on with its next
    // command, reporting a success after it was told to stop.
    const r = store('staging', { AWS_SIGNAL: signal });
    expect(r.status, r.out).toBe(status);
    expect(r.out).not.toMatch(/Stored the private key/);
  });
});

describe('provision-archive-signing-key.sh all', () => {
  function all() {
    writeFileSync(join(keyDir, 'archive-signing-key-staging.pem'), 'signing-key-for-staging');
    writeFileSync(join(keyDir, 'archive-signing-key-staging.pub'), 'public-key-for-staging');
    const res = spawnSync('bash', [SCRIPT, '--target', 'staging', '--profile', 'p', '--key-dir', keyDir, 'all'], {
      encoding: 'utf-8',
      input: '',
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` },
      ...SPAWN_GUARD,
    });
    return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  }

  it('prints the values-file assignments after storing the key, and again on a re-run that finds it stored', () => {
    // Defect caught: a re-run of all stopping once the key is found already
    // stored, so the operator gets no values-file assignments and the
    // CloudFront key group is never given the public half.
    const first = all();
    expect(first.status, first.out).toBe(0);
    expect(readFileSync(stored, 'utf-8')).toBe('signing-key-for-staging');
    expect(first.out).toMatch(/archive_signing_public_key = <<-EOT\n {2}public-key-for-staging/);

    const again = all();
    expect(again.status, again.out).toBe(0);
    expect(again.out).toMatch(/already holds this key/);
    expect(again.out).toMatch(/archive_signing_public_key = <<-EOT\n {2}public-key-for-staging/);
  });
});

describe('provision-archive-signing-key.sh rotate and promote: what the operator is told to do next', () => {
  // Real keypairs, because the rotation compares key fingerprints. The AWS
  // stand-in holds the signing key in one file, answers that no key-pair id is
  // published yet (the edge gate is off), and lists one CloudFront key, the
  // next one, so the rotation's own preconditions pass and it reaches its
  // closing lines.
  function genKeypair(stem: string): void {
    const priv = join(keyDir, `${stem}.pem`);
    const made = spawnSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', priv], { ...SPAWN_GUARD });
    expect(made.status, String(made.stderr)).toBe(0);
    const pub = spawnSync('openssl', ['pkey', '-in', priv, '-pubout', '-out', join(keyDir, `${stem}.pub`)], { ...SPAWN_GUARD });
    expect(pub.status, String(pub.stderr)).toBe(0);
  }

  beforeEach(() => {
    genKeypair('archive-signing-key-staging');
    genKeypair('archive-signing-key-staging-next');
    writeFileSync(stored, readFileSync(join(keyDir, 'archive-signing-key-staging.pem'), 'utf-8'));
    const nextPub = join(keyDir, 'archive-signing-key-staging-next.pub');
    writeFileSync(join(dir, 'bin', 'aws'), [
      '#!/usr/bin/env bash',
      `echo "aws $*" >> ${JSON.stringify(callLog)}`,
      ...FAIL_AS_TOLD,
      'case "$1 $2" in',
      '  "ssm get-parameter")',
      '    if [[ " $* " == *" /footbag/staging/app/archive_key_pair_id "* ]]; then',
      '      echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254',
      '    fi',
      `    [[ " $* " == *" --with-decryption "* ]] && cat ${JSON.stringify(stored)}`,
      '    exit 0 ;;',
      '  "ssm put-parameter")',
      '    for a in "$@"; do [[ "$a" == file://* ]] && cp "${a#file://}" ' + JSON.stringify(stored) + '; done',
      '    exit 0 ;;',
      '  "cloudfront list-public-keys") echo K1NEXT; exit 0 ;;',
      `  "cloudfront get-public-key") cat ${JSON.stringify(nextPub)}; exit 0 ;;`,
      'esac',
      'exit 64',
    ].join('\n'));
  });

  const env = () => ({ ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` });
  const run = (action: string) => spawnAtTerminal(
    `bash '${SCRIPT}' --target staging --profile p --key-dir '${keyDir}' ${action}`,
    { typed: ['APPLY\n'], env: env() },
  );

  it('rotate warns against a host restart before the deploy, and times the wait by the session lifetime setting', () => {
    // Defect caught: an operator restarts the host between the rotation and
    // its deploy, the host then signs with the next key under the old key id,
    // and every archive cookie it issues is refused at the edge until the
    // deploy runs; or the operator waits a fixed day where the configured
    // session lifetime is longer, promotes early, and members holding cookies
    // the old key signed lose archive access.
    const r = run('rotate');
    expect(r.status, r.stdout).toBe(0);
    expect(readFileSync(stored, 'utf-8').trim()).toBe(readFileSync(join(keyDir, 'archive-signing-key-staging-next.pem'), 'utf-8').trim());
    const next = r.stdout.indexOf('Next:');
    expect(next, r.stdout).toBeGreaterThan(-1);
    expect(r.stdout.slice(0, next)).toMatch(/Do not restart the host before the deploy/);
    expect(r.stdout.slice(next)).toMatch(/jwt_expiry_hours/);
    expect(r.stdout).not.toMatch(/a day/);
  });

  it('promote times the step that clears the retiring key by the session lifetime, not a fixed day', () => {
    // Defect caught: the operator clears the retiring key a fixed day after
    // the deploy where the configured session lifetime is longer, and members
    // still holding cookies the old key signed lose archive access.
    writeFileSync(stored, readFileSync(join(keyDir, 'archive-signing-key-staging-next.pem'), 'utf-8'));
    const r = run('promote');
    expect(r.status, r.stdout).toBe(0);
    expect(existsSync(join(keyDir, 'archive-signing-key-staging-next.pem'))).toBe(false);
    expect(r.stdout).toMatch(/once one session lifetime has passed/);
    expect(r.stdout).not.toMatch(/a day/);
  });

  it('Ctrl-C at the rotation\'s prompt ends the run at once, leaving the stored key as it was', () => {
    // Defect caught: the interrupt is swallowed and the run goes on waiting at
    // the prompt, so the operator who stopped it has not stopped it.
    const before = readFileSync(stored, 'utf-8');
    const r = spawnAtTerminal(
      `bash '${SCRIPT}' --target staging --profile p --key-dir '${keyDir}' rotate`,
      { typed: ['\x03', 'APPLY\n'], env: env() },
    );
    expect(r.stdout).toContain('Type APPLY to rotate it');
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(130);
    expect(readFileSync(stored, 'utf-8')).toBe(before);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  it('rotate stops with AWS\'s message when CloudFront cannot be read, and says unregistered only of a key it read', () => {
    // Defect caught: a throttled read of a registered key is reported as the key
    // not being registered, and the operator is sent to a Terraform apply.
    const message = awsError('Throttling', 'GetPublicKey', 'Rate exceeded');
    const throttled = act('rotate', 'staging', { AWS_FAIL: 'cloudfront get-public-key', AWS_FAIL_WITH: message });
    expect(throttled.status, throttled.out).toBe(1);
    expect(throttled.out).toContain(message);
    expect(throttled.out).toMatch(/K1NEXT could not be read/);
    expect(throttled.out).not.toMatch(/not registered|terraform/i);

    // The one key CloudFront lists is now some other key: that is unregistered.
    const listed = readFileSync(join(keyDir, 'archive-signing-key-staging.pub'), 'utf-8');
    const aws = join(dir, 'bin', 'aws');
    writeFileSync(join(dir, 'other.pub'), listed);
    writeFileSync(aws, readFileSync(aws, 'utf-8').replace(join(keyDir, 'archive-signing-key-staging-next.pub'), join(dir, 'other.pub')));
    const unregistered = act('rotate', 'staging');
    expect(unregistered.status, unregistered.out).toBe(1);
    expect(unregistered.out).toMatch(/not registered with CloudFront/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  it('rotate says the next key is unregistered when CloudFront holds no public key at all', () => {
    // Defect caught: the CLI prints None for an empty list, and asking CloudFront
    // for a key of that name turns "nothing registered yet" into a read failure,
    // so the operator is never told to apply the values.
    const aws = join(dir, 'bin', 'aws');
    const stub = readFileSync(aws, 'utf-8');
    expect(stub).toContain('echo K1NEXT');
    writeFileSync(aws, stub.replace('echo K1NEXT', 'echo None'));
    const r = act('rotate', 'staging', {
      AWS_FAIL: 'cloudfront get-public-key',
      AWS_FAIL_WITH: awsError('NoSuchPublicKey', 'GetPublicKey', 'The specified public key does not exist.'),
    });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/the next key is not registered with CloudFront/);
    expect(r.out).not.toMatch(/could not be read/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  it('status says a stored value that is no key is unusable, not a key that differs', () => {
    // Defect caught: a damaged or mistyped value is reported as another signing
    // key, so the operator looks for a keypair that does not exist.
    writeFileSync(stored, 'neither a placeholder nor a key');
    const r = act('status', 'staging');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/SSM parameter: +present[^\n]*no usable key/);
    expect(r.out).not.toMatch(/match:/);
  });

  it('promote reads a failed read of the stored key as unread, not as a rotation that never happened', () => {
    // Defect caught: an expired credential sends the operator to run a rotation
    // that has already been done.
    const failed = act('promote', 'staging', { AWS_FAIL: 'ssm get-parameter', AWS_FAIL_WITH: EXPIRED });
    expect(failed.status, failed.out).toBe(1);
    expect(failed.out).toContain(EXPIRED);
    expect(failed.out).not.toMatch(/Run it first/);

    // The old key is still stored, so here the rotation really is missing.
    const unrotated = act('promote', 'staging');
    expect(unrotated.status, unrotated.out).toBe(1);
    expect(unrotated.out).toMatch(/Run it first/);
    expect(existsSync(join(keyDir, 'archive-signing-key-staging-next.pem'))).toBe(true);
  });

  it('status tells a stored key, a placeholder, a missing parameter and a failed read apart', () => {
    // Defect caught: a failed read is reported as a missing parameter with exit
    // zero, so the operator applies Terraform for what is a credential fault.
    const matching = act('status', 'staging');
    expect(matching.status, matching.out).toBe(0);
    expect(matching.out).toMatch(/match: +yes/);

    writeFileSync(stored, readFileSync(join(keyDir, 'archive-signing-key-staging-next.pem'), 'utf-8'));
    expect(act('status', 'staging').out).toMatch(/match: +NO/);

    writeFileSync(stored, 'TODO-placeholder');
    const placeholder = act('status', 'staging');
    expect(placeholder.status, placeholder.out).toBe(0);
    expect(placeholder.out).toMatch(/SSM parameter: +present[^\n]*placeholder/);

    const absent = act('status', 'staging', { AWS_FAIL: 'ssm get-parameter', AWS_FAIL_WITH: NOT_FOUND });
    expect(absent.status, absent.out).toBe(0);
    expect(absent.out).toMatch(/SSM parameter: +ABSENT[^\n]*apply the archive stack first/);

    for (const message of [EXPIRED, THROTTLED]) {
      const unreadable = act('status', 'staging', { AWS_FAIL: 'ssm get-parameter', AWS_FAIL_WITH: message });
      expect(unreadable.status, unreadable.out).toBe(1);
      expect(unreadable.out).toContain(message);
      expect(unreadable.out).not.toMatch(/SSM parameter: +ABSENT|apply the archive stack/);
    }
  });
});
