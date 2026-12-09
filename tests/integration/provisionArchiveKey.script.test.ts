/**
 * scripts/provision-archive-signing-key.sh — per-environment key isolation.
 *
 * The archive's CloudFront key group validates cookies signed by the private
 * half of this keypair, and each environment stores its own copy in its own
 * Parameter Store namespace. The key file on the operator workstation must
 * carry the environment for that separation to hold: a shared file makes one
 * environment's key group trust a key another environment can read, which is
 * the cross-environment bridge the per-environment secret scoping exists to
 * prevent. These tests pin the isolation and the refusal that protects a key
 * predating the convention, neither of which needs AWS.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync, chmodSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal, HAS_PTY_DRIVER } from '../fixtures/ptySession';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';

const SCRIPT = join(process.cwd(), 'scripts/provision-archive-signing-key.sh');

let keyDir: string;

beforeEach(() => {
  keyDir = mkdtempSync(join(tmpdir(), 'footbag-test-archive-key-'));
});

afterEach(() => {
  rmSync(keyDir, { recursive: true, force: true });
});

function run(args: string[]) {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('provision-archive-signing-key.sh — each environment owns its own keypair', () => {
  it('names the generated keypair after the environment', () => {
    const result = run(['--target', 'production', '--key-dir', keyDir, 'generate']);

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(keyDir, 'archive-signing-key-production.pem'))).toBe(true);
    expect(existsSync(join(keyDir, 'archive-signing-key-production.pub'))).toBe(true);
    expect(existsSync(join(keyDir, 'archive-signing-key.pem'))).toBe(false);
  });

  it('gives two environments two different keys in one key directory', () => {
    expect(run(['--target', 'staging', '--key-dir', keyDir, 'generate']).exitCode).toBe(0);
    expect(run(['--target', 'production', '--key-dir', keyDir, 'generate']).exitCode).toBe(0);

    const staging = readFileSync(join(keyDir, 'archive-signing-key-staging.pub'), 'utf-8');
    const production = readFileSync(join(keyDir, 'archive-signing-key-production.pub'), 'utf-8');

    expect(staging).not.toEqual(production);
  });

  it('emits the tfvars block from this environment’s own public key', () => {
    run(['--target', 'staging', '--key-dir', keyDir, 'generate']);
    run(['--target', 'production', '--key-dir', keyDir, 'generate']);

    const result = run(['--target', 'production', '--key-dir', keyDir, 'tfvars']);
    const production = readFileSync(join(keyDir, 'archive-signing-key-production.pub'), 'utf-8');
    const stagingBody = readFileSync(join(keyDir, 'archive-signing-key-staging.pub'), 'utf-8')
      .split('\n')
      .filter((line) => line && !line.startsWith('-----'))[0];

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('archive_signing_public_key = <<-EOT');
    expect(result.stdout).toContain(production.split('\n')[1]);
    expect(result.stdout).not.toContain(stagingBody);
  });
});

describe('provision-archive-signing-key.sh — a key predating the convention', () => {
  // Deliberately not PEM-shaped. The refusal keys on the file existing under the
  // old name, never on its contents, so a realistic body would buy the test
  // nothing and would trip the repository's private-key secret scan on every
  // run thereafter.
  function writeUnscopedKey() {
    writeFileSync(join(keyDir, 'archive-signing-key.pem'), 'placeholder for an old key file\n');
    writeFileSync(join(keyDir, 'archive-signing-key.pub'), 'placeholder for an old key file\n');
  }

  it('refuses to emit tfvars from it rather than passing another environment’s key on', () => {
    writeUnscopedKey();

    const result = run(['--target', 'production', '--key-dir', keyDir, 'tfvars']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain('archive_signing_public_key');
    expect(result.stderr).toContain('archive-signing-key-production.pem');
    expect(result.stderr).toMatch(/may belong to a\s*\n?.*different environment/);
  });

  it('refuses to generate over it, and names both ways to resolve it', () => {
    writeUnscopedKey();

    const result = run(['--target', 'production', '--key-dir', keyDir, 'generate']);

    expect(result.exitCode).toBe(1);
    expect(existsSync(join(keyDir, 'archive-signing-key-production.pem'))).toBe(false);
    expect(result.stderr).toContain('rename it to');
  });

  it('generates normally once no unscoped key is present', () => {
    const result = run(['--target', 'production', '--key-dir', keyDir, 'generate']);

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(keyDir, 'archive-signing-key-production.pem'))).toBe(true);
  });
});

/**
 * The rotation. CloudFront verifies an archive cookie against the key its
 * CloudFront-Key-Pair-Id names, so the rotation has to follow the order the
 * edge can verify: the next key registered and published as the id the
 * platform names, then the platform's private key replaced, with the old key
 * still trusted for the cookies it already signed. The keypairs are real,
 * generated by the script into a temporary key directory; AWS is a stand-in
 * that keeps each parameter and each registered CloudFront key in a file.
 */
const CURRENT = 'archive-signing-key-production';
const NEXT = 'archive-signing-key-production-next';
const SECRET_PARAM = '/footbag/production/secrets/archive_signing_private_key';
const KEY_ID_PARAM = '/footbag/production/app/archive_key_pair_id';

function awsStandIn(dir: string): { env: NodeJS.ProcessEnv; param: (name: string) => string | null; setParam: (name: string, value: string | null) => void; register: (id: string, pubFile: string | null) => void; puts: () => string[] } {
  const bin = join(dir, 'bin');
  const params = join(dir, 'params');
  const keys = join(dir, 'keys');
  for (const d of [bin, params, keys]) mkdirSync(d, { recursive: true });
  const log = join(dir, 'calls.log');
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    `echo "$*" >> ${JSON.stringify(log)}`,
    'call="$1 $2"; name=""; id=""; value=""',
    'while [[ $# -gt 0 ]]; do',
    '  case "$1" in --name) name="$2"; shift ;; --id) id="$2"; shift ;; --value) value="$2"; shift ;; esac',
    '  shift',
    'done',
    `f=${JSON.stringify(params)}/$(printf '%s' "$name" | tr '/' '_')`,
    'case "$call" in',
    '  "ssm get-parameter")',
    '    if [[ -f "$f" ]]; then cat "$f"; echo; exit 0; fi',
    '    echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: " >&2; exit 254 ;;',
    '  "ssm put-parameter") cp "${value#file://}" "$f" ;;',
    `  "cloudfront list-public-keys") ids=$(ls ${JSON.stringify(keys)} | sed 's/\\.pem$//' | paste -sd' '); echo "\${ids:-None}" ;;`,
    `  "cloudfront get-public-key") cat ${JSON.stringify(keys)}/"$id".pem ;;`,
    'esac',
    'exit 0',
  ].join('\n'));
  chmodSync(join(bin, 'aws'), 0o755);
  const paramFile = (name: string) => join(params, name.replace(/\//g, '_'));
  return {
    env: { ...process.env, ...NO_AWS_CREDENTIALS, PATH: `${bin}:${process.env.PATH ?? ''}` },
    param: (name) => (existsSync(paramFile(name)) ? readFileSync(paramFile(name), 'utf-8') : null),
    setParam: (name, value) => {
      if (value === null) { if (existsSync(paramFile(name))) unlinkSync(paramFile(name)); return; }
      writeFileSync(paramFile(name), value);
    },
    register: (id, pubFile) => {
      const target = join(keys, `${id}.pem`);
      if (pubFile === null) { if (existsSync(target)) unlinkSync(target); return; }
      writeFileSync(target, readFileSync(pubFile, 'utf-8'));
    },
    puts: () => (existsSync(log) ? readFileSync(log, 'utf-8') : '').split('\n').filter((c) => c.startsWith('ssm put-parameter')),
  };
}

describe('provision-archive-signing-key.sh — the rotation\'s keys and values', () => {
  it('generates the next keypair beside the current one, and only when one exists', () => {
    // Defect caught: the next key generated over the current one, which is
    // what the platform signs with until the rotation's deploy; or a "next"
    // key made with no current key to rotate from.
    const none = run(['--target', 'production', '--key-dir', keyDir, 'generate', '--next']);
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toMatch(/no current key to rotate from/);
    expect(run(['--target', 'production', '--key-dir', keyDir, 'generate']).exitCode).toBe(0);
    const current = readFileSync(join(keyDir, `${CURRENT}.pem`), 'utf-8');
    const next = run(['--target', 'production', '--key-dir', keyDir, 'generate', '--next']);
    expect(next.exitCode, next.stderr).toBe(0);
    expect(readFileSync(join(keyDir, `${CURRENT}.pem`), 'utf-8')).toBe(current);
    expect(readFileSync(join(keyDir, `${NEXT}.pem`), 'utf-8')).not.toBe(current);
  });

  it('names the rotation when asked to generate over the current key', () => {
    // Defect caught: the refusal leaving --force as the only route offered,
    // which replaces the key in place and breaks every cookie it signed.
    run(['--target', 'production', '--key-dir', keyDir, 'generate']);
    const again = run(['--target', 'production', '--key-dir', keyDir, 'generate']);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toMatch(/generate --next/);
  });

  it('prints the next key as signing and the current as retiring for the rotation, and clears retiring otherwise', () => {
    // Defect caught: the rotation's values dropping the current key, so every
    // cookie it signed is refused the moment the apply lands; or the plain
    // values leaving a retired key trusted forever.
    run(['--target', 'production', '--key-dir', keyDir, 'generate']);
    run(['--target', 'production', '--key-dir', keyDir, 'generate', '--next']);
    const body = (name: string) => readFileSync(join(keyDir, `${name}.pub`), 'utf-8').split('\n')[1];
    const rotation = run(['--target', 'production', '--key-dir', keyDir, 'tfvars', '--rotation']);
    expect(rotation.exitCode, rotation.stderr).toBe(0);
    const [signing, retiring] = rotation.stdout.split('archive_signing_public_key_retiring = ');
    expect(signing).toContain(body(NEXT));
    expect(signing).not.toContain(body(CURRENT));
    expect(retiring).toContain(body(CURRENT));
    const plain = run(['--target', 'production', '--key-dir', keyDir, 'tfvars']);
    expect(plain.stdout).toContain(body(CURRENT));
    expect(plain.stdout).toMatch(/^archive_signing_public_key_retiring = ""$/m);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('provision-archive-signing-key.sh — rotate and promote', () => {
  let aws: ReturnType<typeof awsStandIn>;
  let currentPem: string;
  let nextPem: string;

  /** A rotation under way: the current key stored and signing, the next generated and registered. */
  beforeEach(() => {
    run(['--target', 'production', '--key-dir', keyDir, 'generate']);
    run(['--target', 'production', '--key-dir', keyDir, 'generate', '--next']);
    currentPem = readFileSync(join(keyDir, `${CURRENT}.pem`), 'utf-8');
    nextPem = readFileSync(join(keyDir, `${NEXT}.pem`), 'utf-8');
    aws = awsStandIn(mkdtempSync(join(keyDir, 'aws-')));
    aws.setParam(SECRET_PARAM, currentPem);
    aws.register('KCURRENT', join(keyDir, `${CURRENT}.pub`));
    aws.register('KNEXT', join(keyDir, `${NEXT}.pub`));
    aws.setParam(KEY_ID_PARAM, 'KNEXT');
  });

  function atTerminal(action: string, typed: string) {
    const r = spawnAtTerminal(
      `bash ${SCRIPT} --target production --profile fixture-profile --key-dir ${keyDir} ${action}`,
      { cwd: process.cwd(), env: aws.env, typed },
    );
    return { status: r.status, out: `${r.stdout}${r.stderr}`.replace(/\r/g, '') };
  }

  it('replaces the stored key with the next one once APPLY is typed, and names the deploy', () => {
    // Defect caught: no route to replace the signing key at all, or one that
    // writes without proving the write landed.
    const r = atTerminal('rotate', 'APPLY\n');
    expect(r.status, r.out).toBe(0);
    expect(aws.param(SECRET_PARAM)?.trim()).toBe(nextPem.trim());
    expect(r.out).toMatch(/deploy_to_aws\.sh --target production/);
    // Defect caught: the private key printed onto the terminal.
    expect(r.out).not.toContain(nextPem.split('\n')[1]);
  });

  it('refuses while the published key-pair id still names the current key, and writes nothing', () => {
    // Defect caught: the platform signing with the next key under the current
    // key's id, which CloudFront refuses for every cookie until the next apply.
    aws.setParam(KEY_ID_PARAM, 'KCURRENT');
    const r = atTerminal('rotate', 'APPLY\n');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/names CloudFront key KCURRENT, which is\s+not the next key/);
    expect(r.out).toMatch(/tfvars --rotation/);
    expect(aws.puts()).toHaveLength(0);
    expect(aws.param(SECRET_PARAM)).toBe(currentPem);
  });

  it('writes nothing without the typed APPLY', () => {
    // Defect caught: the signing key replaced with nobody confirming it.
    const r = atTerminal('rotate', 'yes\n');
    expect(r.status).toBe(1);
    expect(aws.puts()).toHaveLength(0);
    expect(aws.param(SECRET_PARAM)).toBe(currentPem);
  });

  it('refuses when no key is stored yet, naming store', () => {
    // Defect caught: rotation used as a second way to store a first key.
    aws.setParam(SECRET_PARAM, 'TODO-set-via-cli-after-apply');
    const r = atTerminal('rotate', '');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/holds no signing key yet \(placeholder\)/);
    expect(r.out).toMatch(/--target production store/);
    expect(aws.puts()).toHaveLength(0);
  });

  it('warns, and still rotates, when the key signing today is no longer trusted', () => {
    // Defect caught: a rotation that left out the retiring key passing in
    // silence, so nobody learns its cookies were cut off; or the repair, which
    // is this rotation, refused.
    aws.register('KCURRENT', null);
    const r = atTerminal('rotate', 'APPLY\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/WARNING: the key signing today is no longer registered with CloudFront/);
    expect(aws.param(SECRET_PARAM)?.trim()).toBe(nextPem.trim());
  });

  it('refuses to promote before the rotation is written, and changes no file', () => {
    // Defect caught: the local copy of the key the platform still signs with
    // destroyed before Parameter Store holds its successor.
    const r = atTerminal('promote', 'APPLY\n');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/does not hold the next key/);
    expect(readFileSync(join(keyDir, `${CURRENT}.pem`), 'utf-8')).toBe(currentPem);
    expect(existsSync(join(keyDir, `${NEXT}.pem`))).toBe(true);
  });

  it('promotes the next keypair over the current one once Parameter Store holds it', () => {
    // Defect caught: after a rotation the local current key is still the old
    // one, so the next status reads a mismatch and the next rotation starts
    // from a key nothing uses.
    aws.setParam(SECRET_PARAM, nextPem);
    const r = atTerminal('promote', 'APPLY\n');
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(keyDir, `${CURRENT}.pem`), 'utf-8')).toBe(nextPem);
    expect(existsSync(join(keyDir, `${NEXT}.pem`))).toBe(false);
    expect(existsSync(join(keyDir, `${NEXT}.pub`))).toBe(false);
  });

  it('refuses store over a key in service, naming the rotation', () => {
    // Defect caught: the refusal leaving the operator no named route to
    // replace a compromised key, so they reach for a hand-typed put.
    aws.setParam(SECRET_PARAM, nextPem);
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--profile', 'fixture-profile', '--key-dir', keyDir, 'store'], {
      encoding: 'utf-8', env: { ...aws.env, ...NO_AWS_CREDENTIALS }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/already holds a signing key; this run never replaces a key that is set/);
    expect(r.stderr).toMatch(/generate --next/);
    expect(aws.puts()).toHaveLength(0);
  });
});
