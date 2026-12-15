/**
 * The production host sudo password: typed at the terminal at most once per
 * run, or handed on by a calling run down a pipe, and never read from a file.
 *
 * Staging reads its password from a file the operator redirects into stdin.
 * Production does not: the typed confirmation proves a person is present, and
 * typing the password as well proves it is a person who holds it. These cases
 * drive the shared acquisition the way the scripts reach it, at a real
 * pseudo-terminal for the typed path and with no controlling terminal at all
 * for the handoff and the refusals, so a case that needs the terminal and does
 * not get one fails rather than borrowing the developer's.
 *
 * Every case gets its own home directory, and its own stand-in ssh, which
 * answers the configuration query the credential rule reads and refuses
 * anything else.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const CREDENTIAL_LIB = join(process.cwd(), 'scripts/lib/operator-credential.sh');
const WIRE_LIB = join(process.cwd(), 'scripts/lib/host-env-remote.sh');
/** `setsid` gives a run no controlling terminal, the condition of a captured child. */
const HAS_SETSID = requireToolInCI('setsid', '--version');

const PROMPT = 'Host sudo password for footbag-production: ';
const TYPED_NOTE = 'credential: typed at the terminal';
const HANDED_NOTE = 'credential: handed on by the calling run';
const PROD_PW = 'prod-typed-correct-horse';

const root = createScratchDir('operator-password-acquire');
afterAll(() => removeScratch(root));

const bin = join(root, 'bin');
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'ssh'), [
  '#!/usr/bin/env bash',
  // The credential rule reads which account the alias connects as; that is all
  // this stand-in answers. Anything else would be a connection, and none is due.
  'if [[ "${1:-}" == "-G" ]]; then printf "user footbag\\nhostname 203.0.113.10\\n"; exit 0; fi',
  'echo "stand-in ssh: no connection is expected here" >&2',
  'exit 99',
].join('\n'));
chmodSync(join(bin, 'ssh'), 0o755);

let homes = 0;
/** A fresh home directory. */
function home(): string {
  const dir = join(root, `home-${homes++}`);
  mkdirSync(join(dir, 'AWS'), { recursive: true, mode: 0o700 });
  return dir;
}

function env(homeDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: homeDir, ...extra };
  if (!('FOOTBAG_HOST_PASSWORD_HANDOFF' in extra)) delete e.FOOTBAG_HOST_PASSWORD_HANDOFF;
  delete e._FOOTBAG_PROD_PASS;
  return e;
}

function body(lib: string, lines: string[]): string {
  return ['set -euo pipefail', `source ${JSON.stringify(lib)}`, ...lines].join('\n');
}

/** Runs with stdin, stdout and stderr captured and no controlling terminal. */
function detached(script: string, input: string, e: NodeJS.ProcessEnv) {
  const r = spawnSync('setsid', ['--wait', 'bash', '-c', script], { encoding: 'utf-8', input, env: e, ...SPAWN_GUARD });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * A parent's handoff, in the form parents write it: the password piped into a
 * child call carrying the marker as a prefix. Node's own stdin for a child is a
 * socket rather than a pipe, so the pipe is made by bash, as a parent makes it.
 */
function handedOn(script: string, input: string, e: NodeJS.ProcessEnv) {
  return detached(
    'printf "%s" "$HANDOFF_INPUT" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash -c "$HANDOFF_SCRIPT"',
    '',
    { ...e, HANDOFF_INPUT: input, HANDOFF_SCRIPT: script },
  );
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe.skipIf(!HAS_PTY_DRIVER)('typed at the terminal', () => {
  it('asks once, silently, and reuses the value for a second use in the same run', () => {
    // Defect caught: an operator asked for the production password at every
    // step of one run, or the password echoed on the screen as it is typed, or
    // the held value exported to every child the run starts.
    const script = body(CREDENTIAL_LIB, [
      'operator_password_acquire footbag-production',
      'first="$SUDO_PASS"',
      // A caller holding another host's password in the same variable, as
      // host_address_for does, must not change what the second use gets.
      'SUDO_PASS=callers-other-host-pw',
      'operator_password_acquire footbag-production',
      'same=no; [[ "$first" == "$SUDO_PASS" ]] && same=yes',
      'printf "FIRST=[%s] SAME=%s\\n" "$first" "$same"',
      'printf "EXPORTED=%s\\n" "$(env | grep -cE "^(_FOOTBAG_PROD_PASS|SUDO_PASS)=" || true)"',
    ]);
    const r = spawnAtTerminal(script, { typed: `${PROD_PW}\n`, env: env(home()) });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`FIRST=[${PROD_PW}] SAME=yes`);
    expect(count(r.stdout, PROMPT), r.stdout).toBe(1);
    expect(count(r.stdout, TYPED_NOTE), r.stdout).toBe(1);
    // Only the line this case printed shows it; the read itself echoed nothing.
    expect(count(r.stdout, PROD_PW), r.stdout).toBe(1);
    expect(r.stdout).toContain('EXPORTED=0');
  });

  it('refuses an empty answer', () => {
    // Defect caught: a bare Enter handing an empty password onward, so the run
    // fails later at sudo on the host, reading as a wrong password.
    const script = body(CREDENTIAL_LIB, [
      'rc=0; operator_password_acquire footbag-production || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const r = spawnAtTerminal(script, { typed: '\n', env: env(home()) });
    expect(r.stdout).toContain('RC=1 PASS=[]');
    expect(r.stdout).toMatch(/password was empty/);
    expect(r.stdout).not.toContain(TYPED_NOTE);
  });

  it('with "optional", takes an empty answer as no password: 3, with no error', () => {
    // Defect caught: a status read that the operator answers with nothing
    // ending in an error instead of reading on without the host.
    const script = body(CREDENTIAL_LIB, [
      'rc=0; operator_password_acquire footbag-production optional || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const r = spawnAtTerminal(script, { typed: '\n', env: env(home()) });
    expect(r.stdout).toContain(PROMPT);
    expect(r.stdout).toContain('RC=3 PASS=[]');
    expect(r.stdout).not.toMatch(/password was empty/);
  });

  it('asks at the terminal when the handoff marker is set but stdin is the terminal', () => {
    // Defect caught: a marker left exported in the operator's shell turning the
    // terminal into a "handoff", so the typed line is read without the silent
    // read, or the run refuses an operator who is sitting right there.
    const script = body(CREDENTIAL_LIB, [
      'operator_password_acquire footbag-production',
      'printf "GOT=[%s] MARKER=[%s]\\n" "$SUDO_PASS" "${FOOTBAG_HOST_PASSWORD_HANDOFF-unset}"',
    ]);
    const r = spawnAtTerminal(script, {
      typed: `${PROD_PW}\n`,
      env: env(home(), { FOOTBAG_HOST_PASSWORD_HANDOFF: '1' }),
    });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain(`GOT=[${PROD_PW}] MARKER=[unset]`);
    expect(r.stdout).toContain(PROMPT);
    expect(r.stdout).toContain(TYPED_NOTE);
    expect(r.stdout).not.toContain(HANDED_NOTE);
    expect(count(r.stdout, PROD_PW), r.stdout).toBe(1);
  });
});

describe.skipIf(!HAS_SETSID)('no terminal', () => {
  it('refuses rather than reading a password from stdin, which is not a handoff', () => {
    // Defect caught: an old `< credential-file` invocation, or a scheduled job,
    // still working because the acquisition falls back to stdin when nobody is
    // at the keyboard.
    const script = body(CREDENTIAL_LIB, [
      'rc=0; operator_password_acquire footbag-production || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const r = detached(script, `${PROD_PW}\n`, env(home()));
    expect(r.stdout, r.stderr).toContain('RC=1 PASS=[]');
    expect(r.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(r.stderr).not.toContain(PROMPT);
  });

  it('takes a handed-on password from a pipe, one line only, with output captured', () => {
    // Defect caught: a child run by a parent that already asked prompting a
    // second time, refusing because its output is captured, reading more than
    // its one line, or passing the marker on to its own children.
    const script = body(CREDENTIAL_LIB, [
      'operator_password_acquire footbag-production',
      'IFS= read -r rest || true',
      'printf "GOT=[%s] REST=[%s]\\n" "$SUDO_PASS" "$rest"',
      'bash -c \'printf "CHILD_MARKER=[%s]\\n" "${FOOTBAG_HOST_PASSWORD_HANDOFF-unset}"\'',
    ]);
    const r = handedOn(script, `${PROD_PW}\nnext-line\n`, env(home()));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`GOT=[${PROD_PW}] REST=[next-line]`);
    expect(r.stdout).toContain('CHILD_MARKER=[unset]');
    expect(r.stderr).toContain(HANDED_NOTE);
    expect(r.stderr).not.toContain(PROMPT);
  });

  it('prints nothing of the password when the run was started traced, and its children are not traced', () => {
    // Defect caught: an operator running a script under `bash -x`, or with
    // xtrace exported in SHELLOPTS, having the production password printed
    // in every traced expansion that carries it, into output a sitting keeps
    // in its logs, and the trace passed on to every script the run starts.
    // Traced from its first line, with the trace exported in SHELLOPTS as a
    // caller's `export SHELLOPTS` would leave it; the handing-on parent is not
    // the script under test and is not traced.
    const script = [
      'set -x',
      'export SHELLOPTS',
      'exec {fd}>&2; BASH_XTRACEFD=$fd',
      `source ${JSON.stringify(CREDENTIAL_LIB)}`,
      'operator_password_acquire footbag-production',
      'printf "%s\\n" "$SUDO_PASS" >/dev/null',
      'held="$SUDO_PASS"; [[ -n "$held" ]] && echo HELD',
      'bash -c \'printf "CHILD_FLAGS=[%s]\\n" "$-"\'',
    ].join('\n');
    const r = handedOn(script, `${PROD_PW}\n`, env(home()));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('HELD');
    expect(r.stdout + r.stderr).not.toContain(PROD_PW);
    expect(r.stdout).not.toMatch(/CHILD_FLAGS=\[[^\]]*x/);
  });

  it('refuses a handoff whose stdin is a regular file', () => {
    // Defect caught: a credential file redirected into a child alongside the
    // marker being accepted as a handoff, which puts a filed production
    // password back into use.
    const file = join(root, 'not-a-pipe');
    writeFileSync(file, `${PROD_PW}\n`, { mode: 0o600 });
    const script = body(CREDENTIAL_LIB, [
      `rc=0; operator_password_acquire footbag-production < ${JSON.stringify(file)} || rc=$?`,
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const r = detached(script, '', env(home(), { FOOTBAG_HOST_PASSWORD_HANDOFF: '1' }));
    expect(r.stdout, r.stderr).toContain('RC=1 PASS=[]');
    expect(r.stderr).toMatch(/stdin is not a pipe/);
  });

  it('keeps the marker from every script the run starts, even before it asks', () => {
    // Defect caught: a script that sourced the library and ran another script
    // before its own acquisition passed the marker on, so that script, or one
    // it runs, took whatever its stdin carried as production's password.
    const script = body(CREDENTIAL_LIB, [
      'bash -c \'printf "CHILD=[%s][%s]\\n" "${FOOTBAG_HOST_PASSWORD_HANDOFF-unset}" "${_FOOTBAG_HANDOFF_MARK-unset}"\' </dev/null',
      `source ${JSON.stringify(CREDENTIAL_LIB)}`,
      'operator_password_acquire footbag-production',
      'printf "GOT=[%s]\\n" "$SUDO_PASS"',
    ]);
    const r = handedOn(script, `${PROD_PW}\n`, env(home()));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('CHILD=[unset][unset]');
    // Sourced a second time, the library still honours the call's own handoff.
    expect(r.stdout).toContain(`GOT=[${PROD_PW}]`);
    expect(r.stderr).toContain(HANDED_NOTE);
  });

  it('ignores a held marker inherited from the environment', () => {
    // Defect caught: an exported copy of the library's own held marker standing
    // in for a calling run's handoff, so a pipe is read as production's password.
    const script = body(CREDENTIAL_LIB, [
      'rc=0; operator_password_acquire footbag-production || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const r = detached('printf "%s" "$PIPED" | bash -c "$INNER"', '', {
      ...env(home()), _FOOTBAG_HANDOFF_MARK: '1', PIPED: `${PROD_PW}\n`, INNER: script,
    });
    expect(r.stdout, r.stderr).toContain('RC=1 PASS=[]');
    expect(r.stderr).not.toContain(HANDED_NOTE);
  });

  it('a typed-only entry point drops the marker and refuses a piped password', () => {
    // Defect caught: a deploy, a sitting or the credential proof started with
    // the marker and a pipe taking the pipe as production's password, so a
    // run goes ahead on a password nobody typed.
    const script = body(CREDENTIAL_LIB, [
      'operator_password_handoff_refuse',
      'rc=0; operator_password_acquire footbag-production || rc=$?',
      'IFS= read -r unread || true',
      'printf "RC=%s PASS=[%s] UNREAD=[%s]\\n" "$rc" "${SUDO_PASS:-}" "$unread"',
    ]);
    const r = handedOn(script, `${PROD_PW}\n`, env(home()));
    expect(r.stdout, r.stderr).toContain(`RC=1 PASS=[] UNREAD=[${PROD_PW}]`);
    expect(r.stderr).toMatch(/handoff marker it was started with is ignored/);
    expect(r.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(r.stderr).not.toContain(HANDED_NOTE);
  });

  it('with "optional", returns 3 holding nothing and saying nothing when there is no terminal', () => {
    // Defect caught: a read that can go on without the password (a status)
    // turned away with an error, or told it has a password it does not.
    const script = body(CREDENTIAL_LIB, [
      'rc=0; operator_password_acquire footbag-production optional || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const r = detached(script, '', env(home()));
    expect(r.stdout, r.stderr).toContain('RC=3 PASS=[]');
    expect(r.stderr).not.toMatch(/ERROR/);
  });

  it('ignores a held value inherited from the environment', () => {
    // Defect caught: an exported variable standing in for the typed password,
    // so a run with no terminal goes ahead on whatever the shell held.
    const script = body(CREDENTIAL_LIB, [
      'rc=0; operator_password_acquire footbag-production || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const e = env(home());
    e._FOOTBAG_PROD_PASS = 'inherited-not-typed';
    const r = detached(script, '', e);
    expect(r.stdout, r.stderr).toContain('RC=1 PASS=[]');
  });
});

describe.skipIf(!HAS_SETSID)('the shared stdin guard routes production to the acquisition', () => {
  it('takes production from a handoff and refuses a bare stdin redirect', () => {
    // Defect caught: the forty scripts that call the stdin guard still taking
    // a production password redirected from a file, or not taking a parent's
    // handoff at all.
    const script = body(WIRE_LIB, [
      'rc=0; require_operator_stdin "x" footbag-production production || rc=$?',
      'printf "RC=%s PASS=[%s]\\n" "$rc" "${SUDO_PASS:-}"',
    ]);
    const handed = handedOn(script, `${PROD_PW}\n`, env(home()));
    expect(handed.stdout, handed.stderr).toContain(`RC=0 PASS=[${PROD_PW}]`);
    expect(handed.stderr).toContain(HANDED_NOTE);
    const redirected = detached(script, `${PROD_PW}\n`, env(home()));
    expect(redirected.stdout, redirected.stderr).toContain('RC=1 PASS=[]');
  });

  it('leaves staging reading its password from stdin, naming its file', () => {
    // Defect caught: staging, whose data is disposable and whose file is kept
    // deliberately, starting to ask for a typed password or refusing its file.
    const script = body(WIRE_LIB, [
      'require_operator_stdin "x" footbag-staging staging',
      'printf "PASS=[%s]\\n" "$SUDO_PASS"',
    ]);
    const r = detached(script, 'staging-file-pw\n', env(home()));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('PASS=[staging-file-pw]');
    expect(r.stderr).toContain('credential: expecting ~/AWS/AWS_OPERATOR.txt');
    expect(r.stderr).not.toContain(PROMPT);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('staging at a terminal', () => {
  it('still refuses an interactive stdin and names the file to redirect', () => {
    // Defect caught: staging prompting for a password nobody types on staging,
    // where the run is meant to read the operator's file.
    const script = body(WIRE_LIB, [
      'rc=0; require_operator_stdin "x" footbag-staging staging || rc=$?',
      'printf "RC=%s\\n" "$rc"',
    ]);
    const r = spawnAtTerminal(script, { typed: 'staging-typed\n', env: env(home()) });
    expect(r.stdout).toContain('RC=1');
    expect(r.stdout).toContain('Run via: < ~/AWS/AWS_OPERATOR.txt bash x');
    expect(r.stdout).not.toContain(PROMPT);
  });
});
