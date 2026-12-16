/**
 * scripts/provision-url-screening-key.sh — argument validation, the refusals
 * that run before any AWS call, and the documented handling of the key file.
 *
 * Everything before the first AWS call is pinned by exit status and message,
 * because that is where this script earns its place. A key stored with a
 * trailing newline authenticates nowhere and fails at the first member
 * submission rather than at the command that stored it; a key file left behind
 * at the default mode is readable by every account on the workstation; and
 * destroying the file when a write fails costs the operator the key, since the
 * vault is the only other copy.
 *
 * The write path is driven end to end against a stand-in `aws` that records
 * every call and fails or interrupts where a case tells it to, because the
 * script's own reading of each call decides what it writes next, what it
 * shreds and what it reports. The prompt path runs through a pseudo-terminal.
 * No account is reached: credential resolution is broken and the stub is first
 * on PATH.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  symlinkSync,
  mkdirSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/provision-url-screening-key.sh');

/**
 * The script settles and proves an AWS identity before it reads or writes the
 * parameter, so every spawn here supplies one. It grants no access: the refusals
 * under test are still the script's own.
 */
const IDENTITY_ENV = awsIdentityStubEnv(mkdtempSync(join(tmpdir(), 'footbag-test-sb-identity-')));

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runScript(args: string[]): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: { ...process.env, ...NO_AWS_CREDENTIALS, ...IDENTITY_ENV },
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** A key file in the shape the script demands: regular, mode 600, no newline. */
function keyFile(contents: string, mode = 0o600): string {
  const dir = mkdtempSync(join(tmpdir(), 'footbag-test-sb-key-'));
  const path = join(dir, 'sb-key');
  writeFileSync(path, contents);
  chmodSync(path, mode);
  return path;
}

describe('provision-url-screening-key.sh — invocation', () => {
  it('refuses an unnamed action rather than guessing one', () => {
    const result = runScript([]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/name an action: status, store or rotate/);
  });

  it('refuses an environment that is not staging, production or both', () => {
    const result = runScript(['--target', 'prod', 'status']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--target must be 'staging', 'production' or 'both'/);
  });

  it('defaults to both environments, so one is never keyed and the other forgotten', () => {
    const help = runScript(['--help']);
    expect(help.stdout).toMatch(/Default: both/);
    expect(help.stdout).toMatch(/writing one and forgetting the other/);
  });

  it('refuses to prompt when there is no terminal, rather than reading the key off stdin', () => {
    // Run in a new session so the child has no controlling terminal at all. A
    // plain spawn inherits this one, and the script would correctly prompt on it
    // and block; the condition under test is the unattended run, where reading a
    // key from stdin would be worse than refusing, because a caller redirecting
    // a credential file in would have its first line consumed as the key.
    const result = spawnSync('setsid', ['bash', SCRIPT, '--target', 'staging', 'store'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      env: { ...process.env, ...NO_AWS_CREDENTIALS, ...IDENTITY_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...SPAWN_GUARD,
    });
    expect(result.status).toBe(2);
    expect(result.stderr ?? '').toMatch(/no terminal to prompt on, and no --key-file given/);
    // The fallback it names is the one that costs shell history, and it says so.
    expect(result.stderr ?? '').toMatch(/records the key in shell history/);
  });
});

describe('provision-url-screening-key.sh — what it accepts as a key file', () => {
  it('refuses a path that does not exist', () => {
    const result = runScript(['--target', 'staging', '--key-file', '/nonexistent/sb-key', 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/is not a regular file/);
  });

  it('refuses a directory, whose shape checks would otherwise all pass', () => {
    // Readable and non-empty are both true of a directory, and the greps error
    // rather than match, so without this refusal a directory reached AWS.
    const dir = mkdtempSync(join(tmpdir(), 'footbag-test-sb-dir-'));
    mkdirSync(join(dir, 'inner'));
    const result = runScript(['--target', 'staging', '--key-file', join(dir, 'inner'), 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/is not a regular file/);
  });

  it('refuses a symlink, which the shred would follow to another file', () => {
    const target = keyFile('AIzaSyExampleKeyValue');
    const link = `${target}-link`;
    symlinkSync(target, link);
    const result = runScript(['--target', 'staging', '--key-file', link, 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/is a symlink/);
    // The target survives: refusing happens before anything destructive.
    expect(existsSync(target)).toBe(true);
  });

  it('refuses a key file the rest of the workstation can read', () => {
    const path = keyFile('AIzaSyExampleKeyValue', 0o644);
    const result = runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/has mode 644; expected 600 or 400/);
    // The remedy creates it restricted rather than fixing it afterwards.
    expect(result.stderr).toMatch(/umask 077/);
  });

  it('accepts mode 400 as well as 600', () => {
    // Read-only is stricter, not wrong. This case is the one that gets past
    // every local check, so it is the case that would reach the write. It runs
    // with credential resolution broken, and the assertion is that it failed at
    // the AWS call rather than at any local refusal: that is the boundary this
    // suite can safely test up to.
    const path = keyFile('AIzaSyExampleKeyValue', 0o400);
    const result = runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(result.stderr).not.toMatch(/expected 600 or 400/);
    expect(result.stderr).not.toMatch(/is not a regular file/);
    expect(result.stderr).not.toMatch(/contains a newline|contains whitespace|is empty/);
    // It got as far as the destination check and stopped there, unauthenticated.
    expect(result.stderr).toMatch(/is not readable/);
    // And the key file survives, because nothing was written anywhere.
    expect(existsSync(path)).toBe(true);
  });
});

describe('provision-url-screening-key.sh — key shape checks before any write', () => {
  it('refuses an empty key file', () => {
    const path = keyFile('');
    const result = runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/is empty/);
  });

  it('refuses a newline, which would be stored as part of the key', () => {
    const path = keyFile('AIzaSyExampleKeyValue\n');
    const result = runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/contains a newline/);
    // The remedy is named, because the obvious way to write a file adds one,
    // and it keeps the key out of shell history.
    expect(result.stderr).toMatch(/printf %s/);
    expect(result.stderr).toMatch(/not recording history/);
  });

  it('refuses embedded whitespace', () => {
    const path = keyFile('AIzaSy Example Key');
    const result = runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/contains whitespace/);
  });

  it("refuses Terraform's placeholder, which is not a key", () => {
    const path = keyFile('TODO-set-via-cli-after-apply');
    const result = runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/holds Terraform's placeholder/);
  });

  it('leaves the key file alone when a check refuses it', () => {
    // A refused file is still the operator's to correct, and destroying it
    // would make a typo cost them the key.
    const path = keyFile('AIzaSy Example Key');
    runScript(['--target', 'staging', '--key-file', path, 'store']);
    expect(existsSync(path)).toBe(true);
  });
});

/**
 * The write path, driven end to end against a stand-in `aws` that records every
 * call it receives and misbehaves where a case tells it to. The script's own
 * reading of each call's outcome decides what it writes next, what it shreds
 * and what it reports, so the verdict has to come from a real run. Nothing
 * real is reached: the stub is first on PATH, credential resolution is broken,
 * and `--profile` names a profile the stub never looks at.
 */
interface AwsStubBehaviour {
  /** Fail `get-parameter` on a parameter whose name contains this. */
  failGet?: string;
  /** Fail `put-parameter` on a parameter whose name contains this. */
  failPut?: string;
  /** Send the calling script a signal (INT unless named) on the first call of this kind to a parameter containing this. */
  interruptOn?: { call: 'get-parameter' | 'put-parameter'; param: string; signal?: 'INT' | 'TERM' };
  /** The decrypted value `get-parameter --with-decryption` returns before any write. */
  value?: string;
  /** A put that exits 0 and stores nothing, on a parameter whose name contains this. */
  putStoresNothing?: string;
}

function awsStub(behaviour: AwsStubBehaviour = {}): { log: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'footbag-test-sb-aws-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.txt');
  const { interruptOn } = behaviour;
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
    'name=""; decrypt=0; value=""; call="$2"',
    'while (( $# )); do',
    '  case "$1" in --name) name="$2"; shift ;; --value) value="$2"; shift ;; --with-decryption) decrypt=1 ;; esac',
    '  shift',
    'done',
    // Each parameter remembers what a put stored, so the write's read-back
    // reads what was written; a put the case says stores nothing leaves it.
    `store=${JSON.stringify(join(dir, 'store'))}/$(printf '%s' "$name" | tr '/' '_')`,
    `mkdir -p ${JSON.stringify(join(dir, 'store'))}`,
    interruptOn
      ? `if [[ "$call" == ${JSON.stringify(interruptOn.call)} && "$name" == *${JSON.stringify(interruptOn.param)}* ]]; then kill -${interruptOn.signal ?? 'INT'} "$PPID"; exit 1; fi`
      : '',
    behaviour.failGet !== undefined
      ? `if [[ "$call" == get-parameter && "$name" == *${JSON.stringify(behaviour.failGet)}* ]]; then echo "ParameterNotFound" >&2; exit 254; fi`
      : '',
    behaviour.failPut !== undefined
      ? `if [[ "$call" == put-parameter && "$name" == *${JSON.stringify(behaviour.failPut)}* ]]; then echo "AccessDeniedException" >&2; exit 254; fi`
      : '',
    behaviour.putStoresNothing !== undefined
      ? `if [[ "$call" == put-parameter && "$name" == *${JSON.stringify(behaviour.putStoresNothing)}* ]]; then exit 0; fi`
      : '',
    'if [[ "$call" == put-parameter && "$value" == file://* ]]; then cp "${value#file://}" "$store"; exit 0; fi',
    'if [[ "$call" == get-parameter && $decrypt == 1 && -f "$store" ]]; then cat "$store"; printf "\\n"; exit 0; fi',
    `if [[ "$call" == get-parameter && $decrypt == 1 ]]; then printf '%s\\n' ${JSON.stringify(behaviour.value ?? 'TODO-set-via-cli-after-apply')}; exit 0; fi`,
    'if [[ "$call" == get-parameter ]]; then printf "%s\\n" "armed"; exit 0; fi',
    'exit 0',
  ].join('\n'));
  chmodSync(join(bin, 'aws'), 0o755);
  return {
    log,
    env: { ...process.env, ...NO_AWS_CREDENTIALS, PATH: `${bin}:${process.env.PATH ?? ''}` },
  };
}

function calls(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf-8').trimEnd().split('\n') : [];
}

function runStore(args: string[], env: NodeJS.ProcessEnv): RunResult {
  const result = spawnSync('setsid', ['bash', SCRIPT, '--profile', 'fixture-profile', ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    ...SPAWN_GUARD,
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Files the prompt path creates, so a run can be checked for leaving one behind. */
function promptedKeyFiles(): string[] {
  return readdirSync('/tmp').filter((name) => name.startsWith('footbag-sb-key.'));
}

describe('provision-url-screening-key.sh — the write path against a stand-in', () => {
  const KEY = 'AIzaSyExampleKeyValue0123456789';

  it('stores the key by file reference under each environment own KMS key, checking every destination first, then shreds the file', () => {
    // Defect caught: the key reaching the process list as an argument; one
    // environment keyed under the other's KMS key; or a write landing before
    // the second destination was known to exist, leaving a partial state.
    const path = keyFile(KEY);
    const aws = awsStub();
    const result = runStore(['--target', 'both', '--key-file', path, 'store'], aws.env);
    expect(result.exitCode, result.stderr).toBe(0);

    const made = calls(aws.log);
    const puts = made.filter((c) => c.startsWith('ssm put-parameter'));
    // Every destination is checked, and its stored value classified, before
    // the first write; each write is then read back decrypted, after it.
    const firstPut = made.indexOf(puts[0]);
    const before = made.slice(0, firstPut).filter((c) => c.startsWith('ssm get-parameter'));
    const readBacks = made.slice(firstPut).filter((c) => c.startsWith('ssm get-parameter') && c.includes('--with-decryption'));
    expect(puts).toHaveLength(2);
    for (const env of ['staging', 'production']) {
      expect(before.some((c) => c.includes(`/footbag/${env}/`) && !c.includes('--with-decryption')), env).toBe(true);
      expect(before.some((c) => c.includes(`/footbag/${env}/`) && c.includes('--with-decryption')), env).toBe(true);
    }
    expect(readBacks).toHaveLength(2);
    expect(puts[0]).toContain('--name /footbag/staging/secrets/safe_browsing_api_key');
    expect(puts[0]).toContain('--key-id alias/footbag-staging');
    expect(puts[1]).toContain('--name /footbag/production/secrets/safe_browsing_api_key');
    expect(puts[1]).toContain('--key-id alias/footbag-production');
    for (const put of puts) {
      expect(put).toContain(`--value file://${path}`);
      expect(put).not.toContain(KEY);
    }
    expect(existsSync(path)).toBe(false);
    expect(result.stdout).toMatch(/Shredded/);
    // The two-step opt-in is the whole safety property: a key in Parameter
    // Store with the switch still dark stays in standby rather than in use.
    expect(result.stdout).toMatch(/Storing a key does not turn screening on/);
  });

  it('keeps the key file when asked to', () => {
    const path = keyFile(KEY);
    const result = runStore(['--target', 'staging', '--key-file', path, '--keep-key-file', 'store'], awsStub().env);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(path)).toBe(true);
    expect(result.stdout).not.toMatch(/Shredded/);
  });

  it('writes nothing when any destination is unreadable', () => {
    // Defect caught: --target both keying staging, then discovering production
    // was never applied, leaving the operator a partial state and a remedy
    // that names the wrong environment.
    const path = keyFile(KEY);
    const aws = awsStub({ failGet: 'production' });
    const result = runStore(['--target', 'both', '--key-file', path, 'store'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/\/footbag\/production\/secrets\/safe_browsing_api_key is not readable/);
    expect(result.stderr).toMatch(/Nothing was written/);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
  });

  it('never replaces a key already set in either environment, and writes nothing', () => {
    // Defect caught: store overwrote a working screening key, so links members
    // submit were checked with whatever key the run happened to carry.
    const path = keyFile(KEY);
    const aws = awsStub({ value: 'AIzaSyTheKeyAlreadyInService000000' });
    const result = runStore(['--target', 'both', '--key-file', path, 'store'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/safe_browsing_api_key already holds a real key; this run never replaces a key that is set/);
    expect(result.stderr).toMatch(/Nothing was written/);
    // Defect caught: the refusal leaves the operator no named route to replace
    // a compromised key, so they reach for a hand-typed put.
    expect(result.stderr).toMatch(/--target both rotate/);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
  });

  it('leaves the key file in place when a later write fails, naming what was already written', () => {
    // Defect caught: a failed second write shredding the operator's only local
    // copy, so the retry needs a trip back to the vendor console.
    const path = keyFile(KEY);
    const aws = awsStub({ failPut: 'production' });
    const result = runStore(['--target', 'both', '--key-file', path, 'store'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/writing \/footbag\/production\/secrets\/safe_browsing_api_key failed/);
    expect(result.stderr).toMatch(/Already written: \/footbag\/staging\/secrets\/safe_browsing_api_key/);
    expect(result.stderr).toMatch(/The key file is left in place so you can re-run/);
    // Staging's write and production's refused attempt; nothing after the refusal.
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(2);
    expect(existsSync(path)).toBe(true);
  });

  it('fails, keeping the key file, when a write the CLI reported done stored nothing', () => {
    // Defect caught: "Stored the key" was reported on the put's exit status
    // alone, so a write that stored nothing left the environment on its
    // placeholder, and the key file was shredded as though it had landed.
    const path = keyFile(KEY);
    const aws = awsStub({ putStoresNothing: 'production' });
    const result = runStore(['--target', 'both', '--key-file', path, 'store'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/\/footbag\/production\/secrets\/safe_browsing_api_key still holds the Terraform placeholder after the write/);
    expect(result.stderr).toMatch(/Already written: \/footbag\/staging\/secrets\/safe_browsing_api_key/);
    expect(existsSync(path)).toBe(true);
  });

  it('reports a stored key by length only', () => {
    // Defect caught: status printing the live vendor key into a terminal or a
    // captured log.
    const aws = awsStub({ value: KEY });
    const result = runStore(['--target', 'staging', 'status'], aws.env);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`set \\(${KEY.length} characters\\); value not shown`));
    expect(result.stdout).not.toContain(KEY);
    expect(result.stderr).not.toContain(KEY);
  });
});

/**
 * The rotate action: the only route that replaces a key in service. The typed
 * APPLY needs a terminal, so the allowed runs go through a pseudo-terminal; the
 * refusals that fire before it run without one.
 */
describe('provision-url-screening-key.sh — rotate', () => {
  const OLD_KEY = 'AIzaSyTheKeyAlreadyInService000000';
  const NEW_KEY = 'AIzaSyTheRotatedKeyValue0123456789';

  function rotateAtTerminal(aws: ReturnType<typeof awsStub>, path: string, typed: string) {
    const inner = ['bash', SCRIPT, '--profile', 'fixture-profile', '--target', 'both', '--key-file', path, 'rotate'].join(' ');
    return spawnAtTerminal(inner, { cwd: process.cwd(), env: { ...process.env, ...aws.env }, typed });
  }

  it('replaces the key in every environment once APPLY is typed, reading each back', () => {
    // Defect caught: no route at all to replace a compromised key, or a
    // rotation that keys one environment and forgets the other.
    const path = keyFile(NEW_KEY);
    const aws = awsStub({ value: OLD_KEY });
    const result = rotateAtTerminal(aws, path, 'APPLY\n');
    expect(result.status, result.stdout).toBe(0);
    const made = calls(aws.log);
    const puts = made.filter((c) => c.startsWith('ssm put-parameter'));
    expect(puts).toHaveLength(2);
    expect(puts[0]).toContain('--name /footbag/staging/secrets/safe_browsing_api_key');
    expect(puts[1]).toContain('--name /footbag/production/secrets/safe_browsing_api_key');
    const firstPut = made.indexOf(puts[0]);
    expect(made.slice(firstPut).filter((c) => c.startsWith('ssm get-parameter') && c.includes('--with-decryption'))).toHaveLength(2);
    expect(existsSync(path)).toBe(false);
    // Defect caught: the operator left believing the hosts already run on the
    // new key, which the application reads once per process.
    expect(result.stdout).toMatch(/restart-host\.sh --target staging/);
    expect(result.stdout).toMatch(/restart-host\.sh --target production/);
    // Defect caught: a restart command with the wrong credential handling, so
    // the pasted command fails: staging's must carry its file's redirect, and
    // production's must carry none, since production keeps no file.
    // The terminal ends lines with CR LF.
    const shown = (result.stdout ?? '').replace(/\r/g, '');
    expect(shown).toMatch(/< ~\/AWS\/AWS_OPERATOR\.txt \\\n\s+bash scripts\/restart-host\.sh --target staging/);
    expect(shown).toMatch(/^ {2}bash scripts\/restart-host\.sh --target production$/m);
    expect(shown).not.toMatch(/\\\n\s+bash scripts\/restart-host\.sh --target production/);
  });

  it('writes nothing without the typed APPLY, and keeps the key file', () => {
    // Defect caught: a key in service replaced with nobody confirming it.
    const path = keyFile(NEW_KEY);
    const aws = awsStub({ value: OLD_KEY });
    const result = rotateAtTerminal(aws, path, 'yes\n');
    expect(result.status).toBe(1);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
  });

  it('refuses when any environment named holds no key yet, naming store for it, and writes nothing', () => {
    // Defect caught: rotation used as a second way to store a first key, or a
    // rotation that replaces staging and then finds production never keyed.
    const path = keyFile(NEW_KEY);
    const aws = awsStub();
    // Staging holds a key in service; production still holds the placeholder.
    const store = join(dirname(aws.log), 'store');
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, '_footbag_staging_secrets_safe_browsing_api_key'), OLD_KEY);
    const result = runStore(['--target', 'both', '--key-file', path, 'rotate'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/\/footbag\/production\/secrets\/safe_browsing_api_key holds no real key yet \(placeholder\)/);
    expect(result.stderr).toMatch(/--target production store/);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
  });

  it('refuses an environment whose parameter holds an empty value, naming store for it', () => {
    // Defect caught: an emptied parameter treated as unreadable, so the
    // operator is told the parameter cannot be read rather than to store
    // the first key.
    const path = keyFile(NEW_KEY);
    const aws = awsStub();
    const store = join(dirname(aws.log), 'store');
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, '_footbag_staging_secrets_safe_browsing_api_key'), OLD_KEY);
    writeFileSync(join(store, '_footbag_production_secrets_safe_browsing_api_key'), '');
    const result = runStore(['--target', 'both', '--key-file', path, 'rotate'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/\/footbag\/production\/secrets\/safe_browsing_api_key holds no real key yet \(empty\)/);
    expect(result.stderr).toMatch(/--target production store/);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
  });

  it('refuses a set key with no terminal to confirm on, and writes nothing', () => {
    // Defect caught: a run with no terminal taking piped input as the
    // confirmation, or falling through to a prompt nothing can answer.
    const path = keyFile(NEW_KEY);
    const aws = awsStub({ value: OLD_KEY });
    const result = runStore(['--target', 'both', '--key-file', path, 'rotate'], aws.env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/needs a typed confirmation on a terminal/);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
  });
});

/**
 * The prompt path needs a terminal by design, so these drive it through a
 * pseudo-terminal, typing the key where an operator would. An interrupt arrives
 * from the stand-in `aws` at the point under test, as ctrl-c would.
 */
describe('provision-url-screening-key.sh — an interrupt leaves nothing behind that a clean run would not', () => {
  const KEY = 'AIzaSyExampleKeyValue0123456789';

  function runPrompted(aws: ReturnType<typeof awsStub>, extra: string[] = [], typedKey: string = KEY) {
    const inner = ['bash', SCRIPT, '--profile', 'fixture-profile', '--target', 'both', ...extra, 'store'].join(' ');
    return spawnAtTerminal(inner, { cwd: process.cwd(), env: { ...process.env, ...aws.env }, typed: `${typedKey}\n` });
  }

  it.each([
    ['holds whitespace', `${KEY.slice(0, 10)} ${KEY.slice(10)}`, /contains whitespace/],
    ['is empty', '', /is empty/],
  ])('leaves no typed key on disk when the pasted key %s', (_label, typedKey, why) => {
    // Defect caught: a paste that failed its shape check exited with the typed
    // vendor key left in /tmp, where nothing collects it.
    const before = promptedKeyFiles();
    const aws = awsStub();
    const result = runPrompted(aws, [], typedKey);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(why);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
    expect(promptedKeyFiles().filter((f) => !before.includes(f))).toEqual([]);
  });

  it('shreds a file it created from the prompt when interrupted before the key reached any environment', () => {
    // Defect caught: an interrupt between the prompt and the first write leaving
    // a live vendor key in a shared temp directory with nothing to collect it.
    const before = promptedKeyFiles();
    // Interrupted at the first write, the first call after the prompt, which
    // the stand-in refuses: the key has reached no environment.
    const aws = awsStub({ interruptOn: { call: 'put-parameter', param: 'staging' } });
    const result = runPrompted(aws);
    expect(result.status).toBe(130);
    expect(result.stdout).toMatch(/Interrupted before the key reached any environment/);
    const puts = calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'));
    expect(puts).toHaveLength(1);
    expect(puts[0]).toContain('/footbag/staging/');
    expect(promptedKeyFiles().filter((f) => !before.includes(f))).toEqual([]);
  });

  it('leaves no typed key on disk when a destination already holds a real key', () => {
    // Defect caught: the key was asked for and written to the temp directory
    // before the destinations were checked, so the "already holds a real key"
    // refusal exited with the typed vendor key left in /tmp.
    const before = promptedKeyFiles();
    const aws = awsStub({ value: 'AIzaSyTheKeyAlreadyInService000000' });
    const result = runPrompted(aws);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/already holds a real key; this run never replaces a key that is set/);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(0);
    expect(promptedKeyFiles().filter((f) => !before.includes(f))).toEqual([]);
  });

  it('treats a termination signal the same way as an interrupt', () => {
    // Defect caught: a closed terminal or a `kill` leaving the prompted live key
    // in the shared temp directory, where ctrl-c would have shredded it.
    const before = promptedKeyFiles();
    const aws = awsStub({ interruptOn: { call: 'put-parameter', param: 'staging', signal: 'TERM' } });
    const result = runPrompted(aws);
    expect(result.status).toBe(130);
    expect(result.stdout).toMatch(/Interrupted before the key reached any environment/);
    expect(promptedKeyFiles().filter((f) => !before.includes(f))).toEqual([]);
  });

  it('always shreds a file it created from the prompt once every destination took it, even when asked to keep it', () => {
    // Defect caught: --keep-key-file leaving a live vendor key in the shared temp
    // directory that the operator never asked to exist and does not know about.
    const before = promptedKeyFiles();
    const aws = awsStub();
    const result = runPrompted(aws, ['--keep-key-file']);
    expect(result.status, result.stdout).toBe(0);
    expect(calls(aws.log).filter((c) => c.startsWith('ssm put-parameter'))).toHaveLength(2);
    expect(promptedKeyFiles().filter((f) => !before.includes(f))).toEqual([]);
  });

  it('stops shredding once the key has reached an environment', () => {
    // Defect caught: destroying the only local copy over an unreachable second
    // environment, turning a retry into a trip back to the vendor console.
    const aws = awsStub({ interruptOn: { call: 'put-parameter', param: 'production' } });
    const result = runPrompted(aws);
    expect(result.status).toBe(130);
    expect(result.stdout).toMatch(/Interrupted after the key reached at least one environment/);
    expect(result.stdout).toMatch(/in place so you can re-run; delete it yourself/);
    const put = calls(aws.log).find((c) => c.startsWith('ssm put-parameter')) ?? '';
    const path = put.slice(put.indexOf('file://') + 'file://'.length).split(' ')[0];
    expect(existsSync(path)).toBe(true);
    rmSync(path, { force: true });
  });

  it('never shreds a file the operator supplied', () => {
    // Defect caught: the script deleting somebody else's data because they
    // pressed ctrl-c.
    const path = keyFile(KEY);
    const aws = awsStub({ interruptOn: { call: 'get-parameter', param: 'staging' } });
    const result = runStore(['--target', 'both', '--key-file', path, 'store'], aws.env);
    expect(result.exitCode).toBe(130);
    expect(result.stderr).not.toMatch(/was shredded/);
    expect(existsSync(path)).toBe(true);
  });
});
