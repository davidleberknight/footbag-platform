/**
 * Rotating the KMS key that signs every session token, as one operation.
 *
 * Rotation replaces the key through the Terraform wrapper, restarts the stack so
 * it loads the new public key, and proves the site answers. Every session ends at
 * the switch by design. What these pin: nothing is replaced until the host has
 * answered, confirmed its environment and accepted the sudo password the restart
 * needs, nor while the site is already failing; nothing is restarted unless the
 * alias provably moved to a new, enabled signing key whose public key differs and
 * the old key is pending deletion; a run stopped after the apply began says what
 * the alias shows and never sends the operator to replace the key twice; a failed
 * step names the step to resume from; the closing confirmation names the address
 * members sign in at, is read from a terminal and cannot be answered by anything
 * in the environment; and no key identifier, public key or password reaches the
 * output.
 *
 * Every external act runs against a stand-in. The KMS stand-in answers from files
 * the Terraform stand-in rewrites, the way a real replacement moves the alias.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPT = join(process.cwd(), 'scripts/rotate-jwt-signing-key.sh');
const PASSWORD = 'fixture-sudo-password';
const OLD_KEY = '1111aaaa-0000-0000-0000-000000000001';
const NEW_KEY = '2222bbbb-0000-0000-0000-000000000002';
const OLD_PEM = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoldpublickeymaterial';
const NEW_PEM = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnewpublickeymaterial';

let workDir: string;
let callLog: string;
let world: string;

function stub(name: string, body: string[]): string {
  const path = join(workDir, name);
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n'));
  chmodSync(path, 0o755);
  return path;
}

function put(file: string, value: string): void {
  writeFileSync(join(world, file), value);
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-rotate-jwt-'));
  callLog = join(workDir, 'calls.log');
  world = mkdtempSync(join(tmpdir(), 'footbag-test-rotate-jwt-world-'));
  put('alias', OLD_KEY);
  put(`shape_${OLD_KEY}`, 'Enabled\tRSA_2048\tSIGN_VERIFY');
  put(`state_${OLD_KEY}`, 'Enabled');
  put(`pem_${OLD_KEY}`, OLD_PEM);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(world, { recursive: true, force: true });
});

interface Opts {
  /** What the replacement leaves behind. null: the alias does not move. */
  rotation?: { shape: string; oldState: string; pem: string } | null;
  applyExit?: number;
  /** The apply moves the alias and only then fails with applyExit. */
  movesThenFails?: boolean;
  /** Nothing can read the alias once the apply has run. */
  aliasUnreadableAfter?: boolean;
  restartExit?: number;
  statusBefore?: string;
  statusAfter?: string;
  extraEnv?: NodeJS.ProcessEnv;
  /**
   * The password handed on by a calling run, marked, down a pipe, the way a
   * production run receives it with no terminal to type at. Node's own stdin
   * for a child is a socket, so the pipe is made by bash.
   */
  handedOn?: boolean;
  /** What the person types at a real terminal; staging's password is still redirected. */
  typed?: string;
  /** What arrives on stdin, when it is not the password file's line. */
  stdin?: string;
  /** How the host answers the identity question. */
  host?: { password?: string; unreachable?: boolean; recorded?: string; url?: string };
}

function run(args: string[], opts: Opts = {}) {
  const {
    rotation = { shape: 'Enabled\tRSA_2048\tSIGN_VERIFY', oldState: 'PendingDeletion', pem: NEW_PEM },
    applyExit = 0, restartExit = 0, statusBefore = '200', statusAfter = '200',
    movesThenFails = false, aliasUnreadableAfter = false, stdin = `${PASSWORD}\n`,
    host = {},
  } = opts;
  const restarted = join(workDir, 'restarted.marker');
  const w = JSON.stringify(world);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.extraEnv ?? {}),
    ROTATE_JWT_TF_APPLY: stub('tf-apply', [
      `echo "tf-apply $*" >> ${JSON.stringify(callLog)}`,
      `if env | grep -q ${PASSWORD}; then echo "password in the environment" >> ${JSON.stringify(callLog)}; fi`,
      ...(rotation === null || (applyExit !== 0 && !movesThenFails)
        ? []
        : [
            `printf '%s' ${JSON.stringify(NEW_KEY)} > ${w}/alias`,
            `printf '%b' ${JSON.stringify(rotation.shape.replace(/\t/g, '\\t'))} > ${w}/shape_${NEW_KEY}`,
            `printf '%s' ${JSON.stringify(rotation.oldState)} > ${w}/state_${OLD_KEY}`,
            `printf '%s' ${JSON.stringify(rotation.pem)} > ${w}/pem_${NEW_KEY}`,
          ]),
      ...(aliasUnreadableAfter ? [`rm ${w}/alias`] : []),
      `exit ${applyExit}`,
    ]),
    ROTATE_JWT_RESTART: stub('restart', [
      `echo "restart $*" >> ${JSON.stringify(callLog)}`,
      'IFS= read -r line || true',
      // A production password handed on arrives marked, and only by a pipe.
      'how=""; [[ "${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" == 1 ]] && { [[ -p /dev/stdin ]] && how=" (handed on)" || how=" (marked, not a pipe)"; }',
      `echo "restart-stdin $line$how" >> ${JSON.stringify(callLog)}`,
      ...(restartExit === 0 ? [`: > ${JSON.stringify(restarted)}`] : []),
      `exit ${restartExit}`,
    ]),
    ROTATE_JWT_AWS_BIN: stub('aws', [
      `echo "aws $*" >> ${JSON.stringify(callLog)}`,
      'key=""; query=""; prev=""',
      'for a in "$@"; do case "$prev" in --key-id) key="$a" ;; --query) query="$a" ;; esac; prev="$a"; done',
      `if [[ "$key" == alias/* ]]; then key="$(cat ${w}/alias 2>/dev/null)" || exit 254; fi`,
      'case "$2:$query" in',
      '  describe-key:KeyMetadata.KeyId) printf "%s\\n" "$key" ;;',
      `  describe-key:KeyMetadata.KeyState) cat ${w}/state_"$key" 2>/dev/null || exit 254; echo ;;`,
      // A key left with no shape is one whose state cannot be read.
      `  describe-key:*) [[ -s ${w}/shape_"$key" ]] || exit 254; cat ${w}/shape_"$key"; echo ;;`,
      `  get-public-key:*) cat ${w}/pem_"$key" 2>/dev/null || exit 254; echo ;;`,
      '  *) exit 64 ;;',
      'esac',
    ]),
    ROTATE_JWT_TERRAFORM_BIN: stub('terraform', ['echo "d1234abcdef8.cloudfront.net"']),
    ROTATE_JWT_CURL_BIN: stub('curl', [
      `echo "curl $*" >> ${JSON.stringify(callLog)}`,
      `if [[ -e ${JSON.stringify(restarted)} ]]; then printf '%s' ${JSON.stringify(statusAfter)}; else printf '%s' ${JSON.stringify(statusBefore)}; fi`,
    ]),
    ROTATE_JWT_PROBE_TRIES: '1',
  };
  // The host: which account the alias connects as, and the one question the run
  // puts to it before changing anything. Sudo there takes the first line of the
  // stream as its password and refuses a wrong one before any answer.
  const ssh = stub('ssh', [
    'if [[ "${1:-}" == "-G" ]]; then printf "user footbag\\nhostname 203.0.113.10\\n"; exit 0; fi',
    `echo "ssh $*" >> ${JSON.stringify(callLog)}`,
    ...(host.unreachable ? ['cat >/dev/null; exit 255'] : []),
    'IFS= read -r line || true',
    `[[ "$line" == ${JSON.stringify(host.password ?? PASSWORD)} ]] || { cat >/dev/null; exit 1; }`,
    hostIdentityAnswer(host.recorded, host.url),
    'echo "stand-in ssh: no connection is expected here" >&2; exit 99',
  ]);
  env.FOOTBAG_HOST_SSH_BIN = ssh;
  env.PATH = `${workDir}:${process.env.PATH ?? ''}`;
  const pin = join(workDir, 'pin');
  writeFileSync(pin, '[203.0.113.10]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
  env.FOOTBAG_KNOWN_HOSTS = pin;
  // The operator's own staging password file, which a run resumed at the last
  // step opens itself because that step takes nothing on stdin.
  const home = join(workDir, 'home');
  mkdirSync(join(home, 'AWS'), { recursive: true });
  const credential = join(home, 'AWS', 'AWS_OPERATOR.txt');
  writeFileSync(credential, `${PASSWORD}\n`, { mode: 0o600 });
  env.HOME = home;
  if (opts.typed !== undefined) {
    const redirect = args.includes('staging') ? ` < "${credential}"` : '';
    const at = spawnAtTerminal(`bash "${SCRIPT}" ${args.join(' ')}${redirect}`, { typed: opts.typed, env });
    return { status: at.status ?? -1, stdout: at.stdout, stderr: at.stderr };
  }
  const res = opts.handedOn
    ? spawnSync('setsid', ['bash', '-c', `printf "%s\\n" ${PASSWORD} | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$@"`, '_', SCRIPT, ...args], {
      encoding: 'utf8', env, ...SPAWN_GUARD,
    })
    : spawnSync('setsid', ['bash', SCRIPT, ...args], {
      encoding: 'utf8', input: stdin, env, ...SPAWN_GUARD,
    });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** Every part appears in `text`, in the order given; a failure shows the text. */
function expectInOrder(text: string, parts: string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    expect(at, `"${part}" missing or out of order in:\n${text}`).toBeGreaterThanOrEqual(0);
    from = at + part.length;
  }
}

function calls(): string {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
}

describe('rotating the JWT signing key', () => {
  it('replaces through the wrapper, restarts after the proof, and stops for the confirmation it cannot fake', () => {
    // With no terminal the closing confirmation is refused, which is the only
    // way the run ends here: everything before it must have happened in order.
    const res = run(['--target', 'staging']);
    const log = calls();
    expect(log).toContain('tf-apply --target staging --replace aws_kms_key.jwt_signing');
    expect(log).toContain('restart --target staging');
    expect(log.indexOf('tf-apply')).toBeLessThan(log.indexOf('restart --target'));
    expect(log).toContain('https://d1234abcdef8.cloudfront.net/health/ready');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no terminal to confirm on');
    expect(res.stderr).toContain('--from-step 3');
  });

  it('hands the host password to the restart, never to the apply', () => {
    // Defect caught: the apply reading stdin would swallow the password the
    // restart needs, and the restart would then refuse with no credential.
    run(['--target', 'staging']);
    expect(calls()).toMatch(/^restart-stdin fixture-sudo-password$/m);
  });

  it('on production takes the password before the key is replaced, and hands it to the restart', () => {
    // Defects caught: production's restart given the password unmarked, so it
    // asks at the terminal a second time; or the password settled only at the
    // restart, after the key was already replaced, so a run without one stops
    // with every session's key gone and the stack still on the old one.
    const res = run(['--target', 'production'], { handedOn: true });
    expect(res.stderr).toContain('credential: handed on by the calling run');
    expect(calls()).toMatch(/^restart-stdin fixture-sudo-password \(handed on\)$/m);
    expect(calls().indexOf('tf-apply')).toBeLessThan(calls().indexOf('restart --target production'));
  });

  it('on production refuses before replacing anything when no password can be had', () => {
    // The refusing side of the case above: no terminal to type at and nothing
    // handed on, so nothing is applied.
    const res = run(['--target', 'production']);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(calls()).not.toContain('tf-apply');
    expect(calls()).not.toContain('restart --target');
  });

  it('cannot have its closing confirmation answered by an exported variable', () => {
    // An exported ASSUME_YES in the operator's shell must not stand in for a
    // person checking that an earlier session was signed out.
    const res = run(['--target', 'staging'], { extraEnv: { ASSUME_YES: 'yes' } });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not confirmed');
  });

  it('never prints a key identifier or a public key', () => {
    const res = run(['--target', 'staging']);
    for (const value of [OLD_KEY, NEW_KEY, OLD_PEM, NEW_PEM]) {
      expect(res.stdout).not.toContain(value);
      expect(res.stderr).not.toContain(value);
    }
  });

  it('refuses a missing or unknown target before doing anything', () => {
    for (const args of [[], ['--target', 'prod']]) {
      const res = run(args);
      expect(res.status, args.join(' ')).toBe(2);
      expect(res.stderr).toContain('--target must be staging or production');
    }
    expect(calls()).toBe('');
  });

  it('refuses a --from-step that names no step, as a usage error, before doing anything', () => {
    // Defect caught: a mistyped resume point reported as a failed rotation
    // (exit 1) rather than a refused invocation (exit 2). The resume cases
    // below show a valid step still runs.
    const res = run(['--target', 'staging', '--from-step', '4']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--from-step must be 1, 2 or 3 (got '4')");
    expect(calls()).toBe('');
  });

  it('refuses to rotate while the site already fails through CloudFront', () => {
    const res = run(['--target', 'staging'], { statusBefore: '000' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('before anything is changed');
    expect(calls()).not.toContain('tf-apply');
  });

  it('does not restart when the replacement failed to apply', () => {
    const res = run(['--target', 'staging'], { applyExit: 1 });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('did not apply');
    expect(calls()).not.toContain('restart --target');
  });

  // Each row is a replacement that looked applied but left something a restart
  // must not land on: the alias still on the old key, a new key that cannot sign,
  // the same public key, or an old key still live. Restarting onto any of them
  // either changes nothing while reporting a rotation, or signs every member out
  // onto a key that cannot sign them back in.
  it.each([
    ['the alias did not move', null, 'still points at the same key'],
    ['the new key is disabled', { shape: 'Disabled\tRSA_2048\tSIGN_VERIFY', oldState: 'PendingDeletion', pem: NEW_PEM }, 'not an enabled RSA_2048 signing key'],
    ['the new key is not a signing key', { shape: 'Enabled\tSYMMETRIC_DEFAULT\tENCRYPT_DECRYPT', oldState: 'PendingDeletion', pem: NEW_PEM }, 'not an enabled RSA_2048 signing key'],
    ['the public key did not change', { shape: 'Enabled\tRSA_2048\tSIGN_VERIFY', oldState: 'PendingDeletion', pem: OLD_PEM }, 'public key did not change'],
    ['the old key is still enabled', { shape: 'Enabled\tRSA_2048\tSIGN_VERIFY', oldState: 'Enabled', pem: NEW_PEM }, 'not pending deletion'],
  ] as const)('does not restart when %s', (_label, rotation, message) => {
    const res = run(['--target', 'staging'], { rotation });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
    expect(calls()).not.toContain('restart --target');
  });

  it('resumes at the restart without replacing the key a second time', () => {
    const res = run(['--target', 'staging', '--from-step', '2']);
    expect(calls()).not.toContain('tf-apply');
    expect(calls()).toContain('restart --target staging');
    expect(res.stderr).toContain('no terminal to confirm on');
  });

  it('names the step to resume from when the restart fails', () => {
    const res = run(['--target', 'staging'], { restartExit: 1 });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--from-step 2');
  });

  it('fails, naming the step, when the site does not answer after the restart', () => {
    // Defect caught: a container that could not load the new key reported as a
    // finished rotation while every request fails.
    const res = run(['--target', 'staging'], { statusAfter: '000' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('after the restart');
    expect(res.stderr).not.toContain('no terminal to confirm on');
  });

  it('says on stderr that its test seams are in use', () => {
    const res = run(['--target', 'staging']);
    expect(res.stderr).toContain('TEST SEAM ROTATE_JWT_TF_APPLY is set');
  });
});

describe('settling the host before the signing key is replaced', () => {
  // Defect caught by every row: the key is replaced first and the problem found
  // only at the restart, so the running stack refuses every new login until
  // somebody gets a restart through. The valid runs below are the control.
  it.each([
    ['staging', 'the host refuses the password', { host: { password: 'another-password' } }, 'wrong sudo password'],
    ['staging', 'the host records the other environment', { host: { recorded: 'production', url: 'https://x.example.invalid' } }, 'records FOOTBAG_ENV=production'],
    ['staging', 'the host cannot be reached', { host: { unreachable: true } }, 'could not be reached'],
    ['staging', 'the host records no address', { host: { recorded: 'staging', url: '' } }, 'records no PUBLIC_BASE_URL'],
    ['staging', 'no password was redirected in', { stdin: '' }, 'first line of stdin was empty'],
    ['production', 'the host refuses the password', { handedOn: true, host: { password: 'another-password' } }, 'wrong sudo password'],
    ['production', 'the host records the other environment', { handedOn: true, host: { recorded: 'staging', url: 'https://x.example.invalid' } }, 'records FOOTBAG_ENV=staging'],
    ['production', 'the host cannot be reached', { handedOn: true, host: { unreachable: true } }, 'could not be reached'],
  ] as [string, string, Opts, string][])('on %s replaces nothing when %s', (target, _label, opts, reason) => {
    const res = run(['--target', target], opts);
    expect(calls()).not.toContain('tf-apply');
    expect(calls()).not.toContain('restart --target');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(reason);
  });

  it('names the step it was resumed at when the password is missing, so the re-run does not replace the key again', () => {
    // Defect caught: a resume with no password told to re-run the command
    // without its --from-step, which starts at the replacement.
    const res = run(['--target', 'staging', '--from-step', '2'], { stdin: '' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('scripts/rotate-jwt-signing-key.sh --target staging --from-step 2');
    expect(calls()).not.toContain('restart --target');
  });

  it('replaces nothing when the read of the current key succeeds but names none', () => {
    // Defect caught: with no old key to compare against, any key after the
    // apply reads as a new one, so a replacement that did nothing is reported
    // as done. The public key still reads, so only the missing id can stop it.
    put('alias', '');
    put('pem_', OLD_PEM);
    const res = run(['--target', 'staging']);
    expect(calls()).toContain('kms describe-key');
    expect(calls()).not.toContain('tf-apply');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not read the key alias/footbag-staging-jwt points at');
  });

  it('keeps the password out of the apply when the shell had exported the name that holds it', () => {
    // Defect caught: the host's root password in the environment of the apply
    // and everything it starts. The apply fails here, so the run ends without
    // needing a terminal.
    run(['--target', 'staging'], { applyExit: 1, extraEnv: { SUDO_PASS: 'exported-by-the-shell' } });
    expect(calls()).toContain('tf-apply --target staging');
    expect(calls()).not.toContain('password in the environment');
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['staging', 'APPLY\n', /^restart-stdin fixture-sudo-password$/m],
    ['production', `${PASSWORD}\nAPPLY\n`, /^restart-stdin fixture-sudo-password \(handed on\)$/m],
  ])('on %s a valid run asks the host first, hands the password on, completes, and leaks it nowhere', (target, typed, handed) => {
    // Defects caught: a check that refuses every run; and the host's root
    // password readable in the process list, in a captured log, or in the
    // environment of the apply. SUDO_PASS is exported here because a name the
    // shell exported stays exported when the script assigns it.
    const res = run(['--target', target], { typed, extraEnv: { SUDO_PASS: 'exported-by-the-shell' } });
    expect(res.status, res.stdout).toBe(0);
    const log = calls();
    expectInOrder(log, ['footbag-host-identity', 'tf-apply --target', `restart --target ${target}`]);
    expect(log).toMatch(handed);
    expect(res.stdout + res.stderr).not.toContain(PASSWORD);
    expect(log).not.toContain('password in the environment');
    const commandLines = log.split('\n').filter((line) => !line.startsWith('restart-stdin '));
    expect(commandLines.join('\n')).not.toContain(PASSWORD);
  });
});

describe('a run that stops after the replacement began', () => {
  const oldKeyStillLive = { shape: 'Enabled\tRSA_2048\tSIGN_VERIFY', oldState: 'Enabled', pem: NEW_PEM };

  // Defect caught by both rows: the key already changed, so new logins are
  // being refused, and the operator is told nothing happened and sent to
  // replace it a second time.
  it.each([
    ['staging', {}],
    ['production', { handedOn: true }],
  ] as [string, Opts][])('on %s says logins are refused and how to finish, when the apply moved the alias and then failed', (target, opts) => {
    const res = run(['--target', target], { ...opts, rotation: oldKeyStillLive, applyExit: 1, movesThenFails: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('new logins are refused');
    expectInOrder(res.stderr, [
      `bash scripts/terraform-apply.sh --target ${target}\n`,
      `bash scripts/rotate-jwt-signing-key.sh --target ${target} --from-step 2`,
    ]);
    expect(res.stderr).not.toContain('re-run from step 1');
    expect(res.stderr).not.toContain('--replace');
    expect(calls()).not.toContain('restart --target');
    // Staging's resume needs its password redirected in, and a production one
    // must not name a file, because that password is never filed.
    expect(res.stderr.includes('--from-step 2 \\\n      < ~/AWS/AWS_OPERATOR.txt\n')).toBe(target === 'staging');
    expect(res.stderr.includes('--from-step 2\n')).toBe(target === 'production');
  });

  it('says to start again from step 1 when the apply failed and the alias did not move', () => {
    // The control: nothing changed, so a clean restart is right, and a warning
    // that logins are refused would be false.
    const res = run(['--target', 'staging'], { applyExit: 1 });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('re-run from step 1');
    expect(res.stderr).not.toContain('new logins are refused');
  });

  it.each([
    ['the apply failed', 1],
    ['the apply finished', 0],
  ])('says the state is not known, never to start again, when %s and the alias cannot be read', (_label, applyExit) => {
    const res = run(['--target', 'staging'], { applyExit, movesThenFails: true, aliasUnreadableAfter: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not known');
    expect(res.stderr).toContain('bash scripts/kms-key-status.sh --target staging\n');
    expect(res.stderr).not.toContain('re-run from step 1');
    expect(calls()).not.toContain('restart --target');
  });

  it('says logins are refused and how to finish when the old key was not scheduled for deletion', () => {
    const res = run(['--target', 'staging'], { rotation: oldKeyStillLive });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('new logins are refused');
    expectInOrder(res.stderr, ['bash scripts/terraform-apply.sh --target staging\n', '--from-step 2']);
  });

  // A key that cannot sign must be put right before the stack is restarted onto
  // it, whether the apply that made it finished or failed; the repair differs
  // by what is wrong with it.
  it.each([
    ['is disabled', 'Disabled\tRSA_2048\tSIGN_VERIFY', 0, 'kms-key-status.sh --target staging --cancel-deletion'],
    ['is disabled, after a failed apply', 'Disabled\tRSA_2048\tSIGN_VERIFY', 1, 'kms-key-status.sh --target staging --cancel-deletion'],
    ['is the wrong kind', 'Enabled\tSYMMETRIC_DEFAULT\tENCRYPT_DECRYPT', 0, 'terraform/staging/kms.tf'],
  ])('puts the repair before the restart when the new key %s', (_label, shape, applyExit, repair) => {
    const res = run(['--target', 'staging'], {
      rotation: { shape, oldState: 'PendingDeletion', pem: NEW_PEM }, applyExit, movesThenFails: true,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('new logins are refused');
    expectInOrder(res.stderr, [repair, 'bash scripts/terraform-apply.sh --target staging\n', '--from-step 2']);
    expect(res.stderr).not.toContain('re-run from step 1');
    expect(calls()).not.toContain('restart --target');
  });
});

describe('a new key whose state cannot be read', () => {
  it('is read before the restart, not reported as disabled or the wrong kind', () => {
    // Defect caught: a passing AWS read failure sends the operator to rewrite
    // the key's definition, or to change a key, when nothing is wrong with it.
    const res = run(['--target', 'staging'], { rotation: { shape: '', oldState: 'PendingDeletion', pem: NEW_PEM } });
    expect(res.status).toBe(1);
    expectInOrder(res.stderr, [
      'new logins are refused',
      'bash scripts/kms-key-status.sh --target staging\n',
      'bash scripts/terraform-apply.sh --target staging\n',
      '--from-step 2',
    ]);
    expect(res.stderr).not.toContain('kms.tf');
    expect(res.stderr).not.toContain('--cancel-deletion');
    expect(calls()).not.toContain('restart --target');
  });
});

describe('the address the closing check names', () => {
  // Defect caught: a member's session cookie belongs to the address they signed
  // in at, so the CDN's own name always looks signed out and the operator
  // confirms a rotation that was never checked.
  const url = 'https://members.example.invalid';

  it.each([
    ['staging', '1', {}],
    ['staging', '3', {}],
    ['production', '1', { handedOn: true }],
    ['production', '3', { handedOn: true }],
  ] as [string, string, Opts][])('is the one the %s host records, from step %s', (target, step, opts) => {
    const res = run(['--target', target, '--from-step', step], { ...opts, host: { recorded: target, url: `${url}/` } });
    expect(res.stdout).toContain(`signed in to ${url} before`);
    expect(res.stdout).not.toContain('signed in to https://d1234abcdef8.cloudfront.net');
    expect(res.stderr).toContain('no terminal to confirm on');
  });

  it('stops a run resumed at the last step when the host records no address', () => {
    // Defect caught: the operator asked to confirm on a page with no address.
    const res = run(['--target', 'staging', '--from-step', '3'], { host: { recorded: 'staging', url: '' } });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('records no PUBLIC_BASE_URL');
    expect(res.stderr).not.toContain('no terminal to confirm on');
  });

  it.skipIf(!HAS_PTY_DRIVER)('is confirmed at the terminal when resumed at the last step, whatever stdin carries', () => {
    const confirmed = run(['--target', 'staging', '--from-step', '3'], { typed: 'APPLY\n' });
    expect(confirmed.status, confirmed.stdout).toBe(0);
    expect(calls()).not.toContain('tf-apply');
    expect(calls()).not.toContain('restart --target');
    const declined = run(['--target', 'staging', '--from-step', '3'], { typed: 'no\n' });
    expect(declined.status).toBe(1);
  });
});
