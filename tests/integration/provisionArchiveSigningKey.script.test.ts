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

function store(target: string) {
  writeFileSync(join(keyDir, `archive-signing-key-${target}.pem`), `signing-key-for-${target}`);
  const res = spawnSync('bash', [SCRIPT, '--target', target, '--profile', 'p', '--key-dir', keyDir, 'store'], {
    encoding: 'utf-8',
    input: '',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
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
});
