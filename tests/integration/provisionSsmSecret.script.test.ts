/**
 * scripts/provision-ssm-secret.sh — the guards that stand between an operator
 * and an accidental production rotation.
 *
 * This script exists because a Terraform-generated secret is written into state
 * in plaintext, so the values it provisions are deliberately outside Terraform's
 * ownership. That moves a rotation from `terraform apply -replace` to a bare
 * command, and a bare command that signs every member out of the live site
 * needs its refusals to be real rather than documented. These tests pin the
 * refusals that need no AWS: the argument guards, the allowlist that stops a
 * typo creating a parameter nothing declared, store's refusal to replace a value
 * that is set, and the terminal requirement on a rotation. Both write paths run
 * against a stand-in aws on PATH answering from a file, which is how a rotation
 * is proved here: confirmed on a terminal, written by file reference, read back,
 * and its temporary file gone.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/provision-ssm-secret.sh');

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

describe('provision-ssm-secret.sh — argument guards', () => {
  it('refuses without an environment, rather than defaulting to one', () => {
    const result = run(['--secret', 'session_secret', 'status']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/--target is required/);
  });

  it('refuses an unknown environment', () => {
    const result = run(['--target', 'prod', '--secret', 'session_secret', 'status']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/--target must be 'staging' or 'production'/);
  });

  it('has no "both" mode, because each environment needs its own distinct value', () => {
    const result = run(['--target', 'both', '--secret', 'session_secret', 'status']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/--target must be 'staging' or 'production'/);
  });

  it('refuses without a secret name', () => {
    const result = run(['--target', 'staging', 'status']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/--secret is required/);
  });

  it('refuses an action it was not given', () => {
    const result = run(['--target', 'staging', '--secret', 'session_secret']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/name an action/);
  });
});

describe('provision-ssm-secret.sh — the secret allowlist', () => {
  // The allowlist is a safety property rather than tidiness: a free-form name
  // would let a typo create a parameter Terraform never declared, sitting
  // outside every apply and every inventory, holding a live secret nothing
  // reads. The refusal has to come before any AWS call for that to hold.
  it('refuses a secret name it does not provision, before touching AWS', () => {
    const result = run(['--target', 'production', '--secret', 'sesion_secret', 'store']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/is not one this script provisions/);
    expect(result.stderr).toMatch(/session_secret/);
  });

  it('names the supported secrets when refusing', () => {
    const result = run(['--target', 'production', '--secret', 'stripe_secret_key', 'store']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/Supported: session_secret/);
  });
});

describe('provision-ssm-secret.sh — refusals that do not reach AWS', () => {
  it('rejects an unknown flag rather than ignoring it', () => {
    const result = run(['--target', 'staging', '--secret', 'session_secret', '--force', 'store']);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/unknown argument/);
  });

  it('prints its own header as usage, so the help cannot drift from the script', () => {
    const result = run(['--help']);

    // Asking for help is not a failed run.
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/provision-ssm-secret\.sh/);
    expect(result.stdout).toMatch(/status/);
    expect(result.stdout).toMatch(/store/);
    expect(result.stdout).toMatch(/rotate/);
    // The value the whole shape exists for: it must be findable from the help.
    expect(result.stdout).toMatch(/state/);
  });
});

describe('provision-ssm-secret.sh — storing and rotating', () => {
  const REAL = 'c'.repeat(64);
  let workDir: string;
  let binDir: string;
  let valueFile: string;
  let writtenFrom: string;
  let callLog: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'footbag-test-ssm-secret-'));
    binDir = join(workDir, 'bin');
    valueFile = join(workDir, 'value');
    writtenFrom = join(workDir, 'written-from');
    callLog = join(workDir, 'calls.log');
    mkdirSync(binDir);
    // The parameter store, answering from one file. A put copies whatever the
    // file reference names, unless the case asks for a write that does not
    // read back as sent. A missing file answers as the CLI does for a parameter
    // that does not exist, and DENY_READ as it does for a role refused the
    // read, the same shapes the other Parameter Store suites use.
    writeFileSync(join(binDir, 'aws'), [
      '#!/usr/bin/env bash',
      `echo "aws $*" >> ${JSON.stringify(callLog)}`,
      `vfile=${JSON.stringify(valueFile)}`,
      'case "$1 $2" in',
      '  "ssm get-parameter")',
      '    if [[ -n "${DENY_READ:-}" ]]; then echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: not authorized to perform ssm:GetParameter" >&2; exit 254; fi',
      '    [[ -e "$vfile" ]] || { echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254; }',
      '    [[ " $* " == *" --with-decryption "* ]] && cat "$vfile"',
      '    exit 0 ;;',
      '  "ssm put-parameter")',
      '    prev=""; src=""',
      '    for a in "$@"; do [[ "$prev" == --value ]] && src="$a"; prev="$a"; done',
      '    src="${src#file://}"',
      `    printf '%s' "$src" > ${JSON.stringify(writtenFrom)}`,
      '    if [[ -n "${READBACK_SHORT:-}" ]]; then printf short > "$vfile"; else cp "$src" "$vfile"; fi',
      '    exit 0 ;;',
      'esac',
      'exit 64',
    ].join('\n'));
    chmodSync(join(binDir, 'aws'), 0o755);
    // shred, failing on request as it does on a file system it cannot overwrite
    // in place; otherwise the real one, found past this directory on PATH.
    writeFileSync(join(binDir, 'shred'), [
      '#!/usr/bin/env bash',
      'if [[ -n "${SHRED_FAILS:-}" ]]; then echo "shred: cannot overwrite: Operation not permitted" >&2; exit 1; fi',
      'PATH="${PATH#*:}" exec shred "$@"',
    ].join('\n'));
    chmodSync(join(binDir, 'shred'), 0o755);
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const ARGS = ['--target', 'staging', '--secret', 'session_secret', '--profile', 'test-profile'];

  /** No controlling terminal at all, as under an agent, a CI runner or a pipe. */
  function runDetached(action: 'store' | 'rotate' | 'status', extraEnv: NodeJS.ProcessEnv = {}) {
    const res = spawnSync('setsid', ['bash', SCRIPT, ...ARGS, action], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}`, ...extraEnv },
      encoding: 'utf-8',
      input: '',
      ...SPAWN_GUARD,
    });
    return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  }

  /** A pseudo-terminal answering the rotation prompt, as an operator would. */
  function runAtTerminal(action: 'store' | 'rotate', answer: string, typeAhead = '') {
    const inner = [`PATH=${JSON.stringify(`${binDir}:${process.env.PATH ?? ''}`)}`, 'bash', SCRIPT, ...ARGS, action]
      .map((a, i) => (i < 2 ? a : JSON.stringify(a))).join(' ');
    const res = spawnAtTerminal(inner, { env: { ...process.env }, typed: `${answer}\n`, typeAhead });
    return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  }

  function calls(): string {
    return existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
  }

  it('provisions over the placeholder without asking, by file reference, and leaves no copy behind', () => {
    // Defect caught: the value reaching the process list or the output, or the
    // temporary file holding it surviving the run as a live secret in /tmp.
    writeFileSync(valueFile, 'TODO-placeholder');
    const r = runDetached('store');

    expect(r.status, r.out).toBe(0);
    const stored = readFileSync(valueFile, 'utf8');
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(calls()).toMatch(/put-parameter .*--value file:\/\//);
    expect(calls()).not.toContain(stored);
    expect(r.out).not.toContain(stored);
    expect(existsSync(readFileSync(writtenFrom, 'utf8'))).toBe(false);
  });

  it('store never replaces a value that is set, even typed at a terminal, and names rotate', () => {
    // Defect caught: an operator re-running a provisioning step replaces the
    // live session secret, voiding every outstanding unsubscribe link, when
    // they only meant to make sure one was stored.
    writeFileSync(valueFile, REAL);
    const r = runAtTerminal('store', 'APPLY');

    expect(r.status).toBe(1);
    expect(r.out).toMatch(/--secret session_secret rotate/);
    expect(calls()).not.toContain('put-parameter');
    expect(readFileSync(valueFile, 'utf8')).toBe(REAL);
  });

  it('rotate refuses a parameter with no real value yet, and names store', () => {
    // Defect caught: a rotation that silently does first provisioning, so the
    // named replacement path also becomes a second, unconfirmed store path.
    writeFileSync(valueFile, 'TODO-placeholder');
    const r = runAtTerminal('rotate', 'APPLY');

    expect(r.status).toBe(1);
    expect(r.out).toMatch(/--secret session_secret store/);
    expect(calls()).not.toContain('put-parameter');
    expect(readFileSync(valueFile, 'utf8')).toBe('TODO-placeholder');
  });

  it('refuses a rotation with no terminal to confirm it, writing nothing', () => {
    // Defect caught: a rotation that signs every member out going through
    // unattended, from a pipe or an agent session nobody is watching.
    writeFileSync(valueFile, REAL);
    const r = runDetached('rotate');

    expect(r.status).toBe(1);
    expect(r.out).toContain('needs a typed');
    expect(calls()).not.toContain('put-parameter');
    expect(readFileSync(valueFile, 'utf8')).toBe(REAL);
  });

  it('rotates a real value once APPLY is typed at the terminal', () => {
    writeFileSync(valueFile, REAL);
    const r = runAtTerminal('rotate', 'APPLY');

    expect(r.status, r.out).toBe(0);
    // The operator is told nothing is to be kept: the value goes to Parameter
    // Store only, so no vault entry follows a rotation.
    expect(r.out).toMatch(/Nothing goes in the vault/);
    const stored = readFileSync(valueFile, 'utf8');
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toBe(REAL);
  });

  it('warns before the session-secret prompt that a rotation re-opens registration to barred addresses', () => {
    // Defect caught: an operator types APPLY without being told that the
    // barred list is keyed by this value, so every expelled address can
    // register again after the rotation and nothing can re-key the list.
    writeFileSync(valueFile, REAL);
    const r = runAtTerminal('rotate', 'no');

    expect(r.status).toBe(1);
    const prompt = r.out.indexOf("Type 'APPLY'");
    expect(prompt, r.out).toBeGreaterThan(-1);
    expect(r.out.slice(0, prompt)).toMatch(/barred[\s\S]*register again[\s\S]*cannot be re-keyed/);
    expect(calls()).not.toContain('put-parameter');
  });

  it('aborts a rotation on any other answer, writing nothing', () => {
    // Defect caught: a prompt that accepts a near miss, or treats an empty
    // answer as consent.
    writeFileSync(valueFile, REAL);
    const r = runAtTerminal('rotate', 'ROTATE');

    expect(r.status).toBe(1);
    expect(r.out).toContain('Aborted');
    expect(calls()).not.toContain('put-parameter');
    expect(readFileSync(valueFile, 'utf8')).toBe(REAL);
  });

  it('does not take an APPLY typed before the prompt as the confirmation', () => {
    // Defect caught: an APPLY pasted along with the command rotating a live
    // secret before the operator has read what the rotation voids, and the
    // refusal they type at the prompt never being read.
    writeFileSync(valueFile, REAL);
    const r = runAtTerminal('rotate', 'no', 'APPLY\n');

    expect(r.status).toBe(1);
    expect(r.out).toContain('Aborted');
    expect(calls()).not.toContain('put-parameter');
    expect(readFileSync(valueFile, 'utf8')).toBe(REAL);
  });

  it('fails when the parameter does not read back as written', () => {
    // Defect caught: a truncated or misdirected write reported as stored, and
    // the next deploy shipping a value the application refuses at boot.
    writeFileSync(valueFile, 'TODO-placeholder');
    const r = runDetached('store', { READBACK_SHORT: '1' });

    expect(r.status).toBe(1);
    expect(r.out).toContain('read it back');
  });

  it('refuses before generating anything when the parameter does not exist', () => {
    // Defect caught: a value minted for a parameter that cannot take it, a live
    // credential with nowhere to go.
    const r = runDetached('store');

    expect(r.status).toBe(1);
    expect(r.out).toContain('does not exist');
    expect(calls()).not.toContain('put-parameter');
  });

  it('reads a refused call as unreadable with the CLI\'s reason, never as a parameter that does not exist', () => {
    // Defect caught: an expired credential or a role refused the read reported
    // as "terraform has not been applied", so the operator is sent to run an
    // apply over a credential fault, and status passes with exit 0.
    writeFileSync(valueFile, REAL);
    const status = runDetached('status', { DENY_READ: '1' });
    expect(status.status).toBe(1);
    expect(status.out).not.toContain('ABSENT');
    expect(status.out).toMatch(/Errors \(\d+\):\n[^]*could not be read with this profile[^]*not authorized to perform ssm:GetParameter/);

    const store = runDetached('store', { DENY_READ: '1' });
    expect(store.status).toBe(1);
    expect(store.out).not.toContain('does not exist');
    expect(store.out).toContain('not authorized to perform ssm:GetParameter');
    expect(calls()).not.toContain('put-parameter');

    // A parameter that genuinely does not exist is an answer for status.
    rmSync(valueFile);
    const absent = runDetached('status');
    expect(absent.status, absent.out).toBe(0);
    expect(absent.out).toContain('parameter ABSENT');
  });

  it('lists a temporary file it could only remove, not shred, as a warning, and does not claim it shredded', () => {
    // Defect caught: a shred failure swallowed with || true while the run says
    // the file holding a live secret was shredded, so nobody learns its blocks
    // may still be on disk.
    writeFileSync(valueFile, 'TODO-placeholder');
    const r = runDetached('store', { SHRED_FAILS: '1' });

    expect(r.status, r.out).toBe(0);
    const stored = readFileSync(valueFile, 'utf8');
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(r.out).not.toContain(stored);
    expect(r.out).not.toContain('temporary file was shredded');
    expect(r.out).toMatch(/Warnings \(1\):\n[^]*could not be shredded, only removed[^]*Operation not permitted/);
    expect(existsSync(readFileSync(writtenFrom, 'utf8'))).toBe(false);

    // The same store with shred working claims it, and lists no warning.
    writeFileSync(valueFile, 'TODO-placeholder');
    const clean = runDetached('store');
    expect(clean.status, clean.out).toBe(0);
    expect(clean.out).toContain('temporary file was shredded');
    expect(clean.out).not.toMatch(/Warnings \(/);
  });
});
