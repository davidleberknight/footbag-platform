/**
 * scripts/rotate-host-password.sh: replaces the shared host account's sudo
 * password over the sudo wire, once the vault holds the new one, and proves the
 * host accepts the new one and refuses the old one.
 *
 * Driven end to end against a stand-in host. The stand-in ssh client keeps the
 * host's current password in a file, answers sudo the way sudo does (accepting
 * only that password on line one of the stream), and runs the root-side body
 * for real against stand-in account tools, so chpasswd changing the password is
 * what makes the proof pass. Every argument list any stand-in receives is
 * logged, so the cases can assert neither password ever reached one. The new
 * password is chosen by the operator and typed twice at the terminal, then the
 * confirmation, so the runs that get that far go through a pseudo-terminal
 * typing the answers. Production's current password is typed there too, and no
 * production file exists in any case's home directory.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync, statSync, lstatSync, rmSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { connectingAs, SHARED_ACCOUNT, NAMED_ACCOUNT } from '../fixtures/sshConfigStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/rotate-host-password.sh');
const REMOTE_HALF = join(process.cwd(), 'scripts/internal/rotate-host-password-remote.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const ROOT_GUARD = 'if [[ $EUID -ne 0 ]]; then';

const CURRENT = 'stub-current-password';
const NEW = 'stub-new-password-aaaaaaaaaaaaaaaaaaaaaa';

let work: string;
let home: string;
let cred: string;

const file = (name: string) => join(work, name);
const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf-8') : '');
const hostPassword = () => read('hostpass').trim();
const argvLog = () => read('argv.log');
const sessions = () => read('argv.log').split('\n').filter((l) => l.startsWith('ssh '));

beforeEach(() => {
  work = createScratchDir('rotate-host-password');
  home = join(work, 'home');
  mkdirSync(join(home, 'AWS'), { recursive: true });
  cred = join(home, 'AWS', 'AWS_OPERATOR.txt');
  writeFileSync(cred, `${CURRENT}\n`, { mode: 0o600 });
  writeFileSync(file('hostpass'), `${CURRENT}\n`);
  const bin = join(work, 'bin');
  mkdirSync(bin);
  const exe = (name: string, lines: string[]) =>
    writeFileSync(join(bin, name), ['#!/usr/bin/env bash', `W=${JSON.stringify(work)}`, ...lines].join('\n') + '\n', { mode: 0o755 });
  // The account tools the root-side body calls on the host.
  exe('chpasswd', [
    'echo "chpasswd $*" >> "$W/argv.log"',
    'IFS=: read -r user pass',
    '[[ -f "$W/chpasswd-fails" ]] && { echo "chpasswd: (user footbag) pam_chauthtok() failed" >&2; exit 1; }',
    'printf "%s\\n" "$pass" > "$W/hostpass"',
    'printf "%s\\n" "$user" > "$W/chpasswd-user"',
  ]);
  exe('passwd', [
    'echo "passwd $*" >> "$W/argv.log"',
    '[[ -f "$W/passwd-fails" ]] && { echo "passwd: Authentication token manipulation error" >&2; exit 1; }',
    'echo "$3 $(cat "$W/pwstatus" 2>/dev/null || echo P) 2026-01-01 0 99999 7 -1"',
  ]);
  exe('chage', [
    'echo "chage $*" >> "$W/argv.log"',
    '[[ -f "$W/chage-fails" ]] && { echo "chage: user \'footbag\' does not exist in /etc/passwd" >&2; exit 1; }',
    'echo "Last password change : Jan 01, 2026"',
  ]);
  // The host: sudo accepts only the password the host holds, on line one.
  exe('ssh-host', [
    'echo "ssh $*" >> "$W/argv.log"',
    'cmd="${!#}"',
    'IFS= read -r pass',
    'cur="$(cat "$W/hostpass")"',
    'case "$cmd" in',
    '  *footbag-host-identity*)',
    '    cat >/dev/null',
    '    [[ "$pass" == "$cur" ]] || exit 1',
    '    printf -- "---FOOTBAG-HOST-ENV---\\n%s\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" "$(cat "$W/hostenv" 2>/dev/null || echo staging)"; exit 0 ;;',
    '  *" -v")',
    '    [[ -f "$W/unreachable" ]] && exit 255',
    // A host whose change half-applied: once chpasswd has run, sudo takes no
    // password at all.
    '    [[ -f "$W/refuses-all" && -f "$W/chpasswd-user" ]] && exit 1',
    // A host that kept accepting another password beside the one it holds.
    '    [[ -f "$W/also-accepts" && "$pass" == "$(cat "$W/also-accepts")" ]] && exit 0',
    '    [[ "$pass" == "$cur" ]] && exit 0 || exit 1 ;;',
    '  *" bash")',
    '    [[ "$pass" == "$cur" ]] || { cat >/dev/null; exit 1; }',
    `    sed 's/${ROOT_GUARD.replace(/[[\]$]/g, '\\$&')}/if false; then/' | SUDO_USER=footbag PATH="$W/bin:$PATH" bash; exit $? ;;`,
    'esac',
    'exit 99',
  ]);
  writeFileSync(file('known_hosts'), 'footbag-staging ssh-ed25519 AAAAstub\n', { mode: 0o600 });
});
afterEach(() => removeScratch(work));

function env(account = SHARED_ACCOUNT): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...connectingAs(account, work),
    HOME: home,
    FOOTBAG_HOST_SSH_BIN: join(work, 'bin', 'ssh-host'),
    FOOTBAG_KNOWN_HOSTS: file('known_hosts'),
    FOOTBAG_CR_REPORT_TO: '',
  };
}

/** No terminal: the condition of a scheduled job or an agent session. */
function runDetached(args: string[], account = SHARED_ACCOUNT) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8', input: `${CURRENT}\n`, env: env(account), ...SPAWN_GUARD,
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** At a terminal, with the credential file on stdin, typing `typed`: the new password twice, then the confirmation. */
function runAtTerminal(typed = `${NEW}\n${NEW}\nAPPLY\n`, args = ['--target', 'staging']) {
  const inner = ['bash', JSON.stringify(SCRIPT), ...args.map((a) => JSON.stringify(a)), '<', JSON.stringify(cred)].join(' ');
  const r = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, { typed, env: env() });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

const PROD_PROMPT = 'Host sudo password for footbag-production: ';

/**
 * Production at a terminal: stdin is the terminal, and the current password is
 * typed there first, then the new one twice, then the confirmation.
 */
function runProduction(typed = `${CURRENT}\n${NEW}\n${NEW}\nAPPLY\n`) {
  writeFileSync(file('hostenv'), 'production\n');
  const inner = ['bash', JSON.stringify(SCRIPT), '--target', 'production'].join(' ');
  const r = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, { typed, env: env() });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

/** What the operator's credential directory holds, so a case can show production filed nothing. */
const awsDir = () => readdirSync(join(home, 'AWS')).sort();

function expectNoPasswordInArgv() {
  const log = argvLog();
  expect(log, 'the current password reached an argument list').not.toContain(CURRENT);
  expect(log, 'the new password reached an argument list').not.toContain(NEW);
}

describe('rotate-host-password.sh: refusals, each beside a run the guard lets through', () => {
  it('requires a target rather than defaulting to one', () => {
    // Defect caught: a forgotten flag rotating whichever host a default named.
    expect(runDetached([]).status).toBe(2);
    expect(runDetached(['--target', 'prod']).status).toBe(2);
    expect(sessions()).toEqual([]);
  });

  it('opens no session without a terminal to type the new password at', () => {
    // Defect caught: a rotation started where nobody can type the new
    // password, taking it from whatever stdin carried instead.
    const r = runDetached(['--target', 'staging']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/no terminal: the new password is typed at the terminal/);
    expect(sessions()).toEqual([]);
    expect(hostPassword()).toBe(CURRENT);
  });

  it('refuses an alias that connects as a named account, before any session', () => {
    // Defect caught: a dev-and-tester's own password replaced by a script for
    // the shared account, locking them out of their own sudo.
    const r = runDetached(['--target', 'staging'], NAMED_ACCOUNT);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/connects as 'ada_lovelace', a named account/);
    expect(sessions()).toEqual([]);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('rotate-host-password.sh: the rotation', () => {
  it('sets the password the operator typed, proves sudo accepts it and refuses the old, files it, and never echoes it', () => {
    // Defects caught: a run reporting success on a host still taking the old
    // password; the host given a password other than the one typed; the typed
    // password echoed into the session's output; the credential file left
    // holding a password the host now refuses; either password on a command
    // line.
    const r = runAtTerminal();
    expect(r.status, r.out).toBe(0);
    expect(hostPassword()).toBe(NEW);
    expect(read('chpasswd-user').trim()).toBe('footbag');
    expect(readFileSync(cred, 'utf-8')).toBe(`${NEW}\n`);
    expect(statSync(cred).mode & 0o777).toBe(0o600);
    expect(r.out).not.toContain(NEW);
    // The operator sees what the password may hold before typing it, so a
    // colon is not discovered only by the refusal.
    expect(r.out.indexOf('except a colon')).toBeGreaterThan(-1);
    expect(r.out.indexOf('except a colon')).toBeLessThan(r.out.indexOf('New sudo password for footbag'));
    // The identity check, the change, and the two proofs after it: sudo -v
    // with the new password, then with the old one.
    const s = sessions();
    expect(s.length).toBe(4);
    expect(s[1]).toMatch(/sudo -k -S -p "" bash$/);
    expect(s[2]).toMatch(/sudo -k -S -p "" -v$/);
    expect(s[3]).toMatch(/sudo -k -S -p "" -v$/);
    expect(r.out).toMatch(/sudo refuses the old password/);
    expectNoPasswordInArgv();
  });

  it('replaces the staging file by a rename at the path its link resolves to', () => {
    // Defects caught: the file truncated and rewritten in place, so an
    // interrupted write leaves a half-written password; the link into the
    // private checkout replaced by a plain file; a temp copy left beside it.
    const privateDir = join(work, 'private');
    mkdirSync(privateDir);
    const real = join(privateDir, 'AWS_OPERATOR.txt');
    writeFileSync(real, `${CURRENT}\n`, { mode: 0o600 });
    rmSync(cred);
    symlinkSync(real, cred);
    const inodeBefore = statSync(real).ino;
    const r = runAtTerminal();
    expect(r.status, r.out).toBe(0);
    expect(lstatSync(cred).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf-8')).toBe(`${NEW}\n`);
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(statSync(real).ino).not.toBe(inodeBefore);
    expect(readdirSync(privateDir)).toEqual(['AWS_OPERATOR.txt']);
  });

  it.each([
    ['the two entries differ', `${NEW}\nnot-the-same\nAPPLY\n`, /two entries of the new password differ/],
    ['it is empty', '\n\nAPPLY\n', /new password was empty/],
    ['it is the current password', `${CURRENT}\n${CURRENT}\nAPPLY\n`, /new password is the current one/],
    ['it holds a colon', 'new:pass\nnew:pass\nAPPLY\n', /contains a colon/],
  ])('changes nothing when the new password is refused because %s', (_label, typed, why) => {
    // Defects caught: the host given a mistyped password nobody holds; an
    // empty password; a "rotation" that keeps the old value; a colon that the
    // host half refuses only after the vault was already edited.
    const r = runAtTerminal(typed);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(why);
    expect(hostPassword()).toBe(CURRENT);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
    expect(sessions().length).toBe(1);
  });

  it('changes nothing without the typed APPLY', () => {
    // Defect caught: the host's password replaced with nobody confirming.
    const r = runAtTerminal(`${NEW}\n${NEW}\napply\n`);
    expect(r.status).toBe(1);
    expect(hostPassword()).toBe(CURRENT);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
    expect(sessions().length).toBe(1);
    expect(r.out).toMatch(/restore the old one, dated in the vault notes/);
  });

  it('fails when the host still accepts the old password beside the new one', () => {
    // Defect caught: a rotation reported done while the old password, which
    // every former holder and old snapshot carries, still opens sudo.
    writeFileSync(file('also-accepts'), `${CURRENT}\n`);
    const r = runAtTerminal();
    expect(r.status).toBe(1);
    expect(hostPassword()).toBe(NEW);
    expect(r.out).toMatch(/still accepts the old password as well as the new one/);
    expect(r.out).not.toMatch(/password is replaced and proved/);
  });

  it('refuses a current password the host does not accept, before changing anything', () => {
    // Defect caught: a rotation attempted with a credential file that is
    // already wrong, which leaves no proven password to fall back on.
    writeFileSync(file('hostpass'), 'something-else\n');
    const r = runAtTerminal();
    expect(r.status).toBe(1);
    expect(sessions().length).toBe(1);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
  });

  it('reports a change the host did not make, leaving the credential file as it was', () => {
    // Defect caught: a failed chpasswd followed by the new password written
    // into the credential file, so every later run fails sudo.
    writeFileSync(file('chpasswd-fails'), '');
    const r = runAtTerminal();
    expect(r.status).toBe(1);
    expect(hostPassword()).toBe(CURRENT);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
    expect(r.out).toMatch(/still accepts the old password and refuses the new one/);
    // The vault was given the new password before the change, so it now holds
    // one the host refuses, and the run says how to put that right.
    expect(r.out).toMatch(/The vault now holds a password the host does not accept: restore the old one/);
    expectNoPasswordInArgv();
  });

  it('says neither password is accepted, and names the break-glass recovery, when the host refuses both', () => {
    // Defect caught: a host that takes neither password after a half-applied
    // change reported as "could not prove which", so the operator retries the
    // old password or waits on a network fault instead of starting recovery.
    writeFileSync(file('refuses-all'), '');
    const r = runAtTerminal();
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/accepts neither the new password nor the old one/);
    expect(r.out).toMatch(/bash scripts\/host-break-glass\.sh --target staging --reason "<why>"/);
    expect(r.out).not.toMatch(/could not prove which password/);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
  });

  it('files neither password when it cannot prove which one the host takes', () => {
    // Defect caught: the credential file overwritten with a password the host
    // may not accept, because the proof could not reach the host.
    writeFileSync(file('unreachable'), '');
    const r = runAtTerminal();
    expect(r.status).toBe(1);
    expect(hostPassword()).toBe(NEW);
    expect(r.out).toMatch(/could not prove which password footbag-staging accepts now/);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
  });

  it('never prints the new password anywhere', () => {
    // Defect caught: the typed password printed on stdout, stderr or the
    // terminal, which a wrapper, a CI job or an agent session may be
    // capturing. Every line naming it is a check on it, the wire, the file
    // write or a proof.
    const lines = readFileSync(SCRIPT, 'utf-8').split('\n');
    const uses = lines.filter((l) => l.includes('"$NEW_PASS"') && !/^\s*#/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) {
      expect(l, l).toMatch(/RHP_NEW=%q|printf '%s\\n' "\$NEW_PASS" > "\$tmp"|sudo_answers "\$NEW_PASS"|\[\[ .*"\$NEW_PASS" (==|!=) |\[\[ -z "\$NEW_PASS" \]\]/);
    }
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('rotate-host-password.sh: production, whose password is typed and never filed', () => {
  it('asks for the current password once, changes it, proves new accepted and old refused, and files nothing', () => {
    // Defects caught: production's rotation writing the new password into a
    // production credential file; asking for the current password
    // more than once; a host still accepting the old password reported done.
    const before = awsDir();
    const r = runProduction();
    expect(r.status, r.out).toBe(0);
    expect(hostPassword()).toBe(NEW);
    expect(r.out.split(PROD_PROMPT).length - 1).toBe(1);
    expect(sessions().length).toBe(4);
    expect(r.out).toMatch(/sudo refuses the old password/);
    expect(awsDir()).toEqual(before);
    expect(readFileSync(cred, 'utf-8')).toBe(`${CURRENT}\n`);
    expectNoPasswordInArgv();
  });

  it('changes nothing when the two entries of the new password differ', () => {
    // Defect caught: production given a mistyped password that nobody holds,
    // while the host already takes it.
    const r = runProduction(`${CURRENT}\n${NEW}\nsomething-else\nAPPLY\n`);
    expect(r.status).toBe(1);
    expect(hostPassword()).toBe(CURRENT);
    expect(sessions().length).toBe(1);
    expect(r.out).toMatch(/two entries of the new password differ/);
  });

  it('fails when the host still accepts the old password beside the new one', () => {
    // Defect caught: the old production password, which the staging host
    // shared, left able to open sudo after a rotation reported done.
    writeFileSync(file('also-accepts'), `${CURRENT}\n`);
    const r = runProduction();
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/still accepts the old password as well as the new one/);
  });

  it('refuses with no terminal, before any session', () => {
    // Defect caught: a production rotation reading its password from a
    // redirected stdin when nobody is at the keyboard.
    writeFileSync(file('hostenv'), 'production\n');
    const r = runDetached(['--target', 'production']);
    expect(r.status).toBe(1);
    expect(sessions()).toEqual([]);
    expect(hostPassword()).toBe(CURRENT);
  });
});

describe('rotate-host-password-remote.sh: the root-side body', () => {
  function runHalf(sudoUser: string, account: string, password: string) {
    const body = readFileSync(REMOTE_HALF, 'utf-8');
    expect(body.split(ROOT_GUARD).length - 1).toBe(1);
    const half = file('half.sh');
    writeFileSync(half, readFileSync(REPORT_LIB, 'utf-8') + body.replace(ROOT_GUARD, 'if false; then'));
    const r = spawnSync('bash', [half], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`, SUDO_USER: sudoUser, RHP_ACCOUNT: account, RHP_NEW: password },
      ...SPAWN_GUARD,
    });
    return { status: r.status, err: r.stderr ?? '' };
  }

  it('changes the password only of the account sudo authenticated, and only when it is the one named', () => {
    // Defect caught: the shared account's password replaced from a session
    // authenticated as someone else, or a named account's replaced from here.
    expect(runHalf('ada_lovelace', 'footbag', NEW).status).toBe(1);
    expect(runHalf('root', 'root', NEW).status).toBe(1);
    expect(hostPassword()).toBe(CURRENT);
    const ok = runHalf('footbag', 'footbag', NEW);
    expect(ok.status, ok.err).toBe(0);
    expect(hostPassword()).toBe(NEW);
  });

  it('fails when the password it set does not read as usable', () => {
    // Defect caught: a locked account, whose sudo every later run depends on,
    // reported as a successful change.
    writeFileSync(file('pwstatus'), 'L');
    const r = runHalf('footbag', 'footbag', NEW);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/password status of footbag is 'L', not a usable password/);
  });

  it('reports the account tools\' own messages when they fail, rather than discarding them', () => {
    // Defect caught: a failed status or age read reported with its cause
    // thrown away, or a failed age read passing silently as "not expired".
    writeFileSync(file('passwd-fails'), '');
    const status = runHalf('footbag', 'footbag', NEW);
    expect(status.status).toBe(1);
    expect(status.err).toMatch(/ERROR the password status of footbag could not be read.*passwd said: passwd: Authentication token manipulation error/);
    rmSync(file('passwd-fails'));
    writeFileSync(file('chage-fails'), '');
    const age = runHalf('footbag', 'footbag', NEW);
    expect(age.status, age.err).toBe(0);
    expect(age.err).toMatch(/WARN the password age of footbag could not be read.*chage said: chage: user 'footbag' does not exist/);
  });

  it('refuses an empty password or one chpasswd would split, before setting anything', () => {
    // Defect caught: an empty or colon-bearing value setting a password nobody
    // generated.
    expect(runHalf('footbag', 'footbag', '').status).toBe(1);
    expect(runHalf('footbag', 'footbag', 'a:b').status).toBe(1);
    expect(hostPassword()).toBe(CURRENT);
  });
});
