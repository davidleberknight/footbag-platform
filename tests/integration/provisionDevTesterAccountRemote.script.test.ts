/**
 * scripts/internal/provision-dev-tester-account-remote.sh — the offboard branch,
 * the key checks, the inspection and the placing of a sealed onboarding, run for
 * real against a fake host.
 *
 * The root-side half is what actually ends a person's access, and a text match
 * against its source cannot say whether it does. So this suite runs the real
 * script body against a host built out of files: the account database, the
 * group database and each account's home directory live in a scratch tree, and
 * the account tools the script calls (`getent`, `id`, `passwd`, `usermod`,
 * `chage`, `gpasswd`, `install`, `stat`) are small stand-ins that read and write
 * that tree. `ssh-keygen` is the real one, because fingerprint matching is the
 * whole of the sweep and a stand-in would be testing itself.
 *
 * The one line changed before running is the refusal to run unless root. A test
 * cannot be root, and the check is asserted to be present and replaced exactly
 * once, so a rewrite of it fails here rather than going unexercised.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  chmodSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REMOTE_HALF = join(process.cwd(), 'scripts/internal/provision-dev-tester-account-remote.sh');
const ROOT_GUARD = 'if [[ $EUID -ne 0 ]]; then';
const REMOTE_REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const LEAVER = 'leaver_one';

let host: string;
let script: string;
const keys: Record<string, string> = {};

/** The account tools, reading and writing the fake host's files. */
const STUBS: Record<string, string> = {
  getent: `
case "$1" in
  passwd) if [[ -n "\${2:-}" ]]; then grep "^$2:" "$FAKE/passwd"; else cat "$FAKE/passwd"; fi ;;
  group) grep "^$2:" "$FAKE/group" ;;
  *) exit 2 ;;
esac`,
  id: `
if [[ "$1" == "-u" ]]; then shift; [[ "$1" == "--" ]] && shift; grep -q "^$1:" "$FAKE/passwd"; exit; fi
if [[ "$1" == "-nG" ]]; then
  n="$2"; grep -q "^$n:" "$FAKE/passwd" || exit 1
  printf '%s' "$n"
  awk -F: -v n="$n" '{c=split($4,m,","); for(i=1;i<=c;i++) if(m[i]==n) printf " %s",$1}' "$FAKE/group"
  echo; exit 0
fi
exit 2`,
  passwd: `
[[ "$1" == "-S" ]] || exit 2
echo "$3 $(cat "$FAKE/pw/$3" 2>/dev/null || echo P) 2026-01-01 0 99999 7 -1"`,
  usermod: `
case "$1" in
  -aG) touch "$FAKE/write-reached"; exit 3 ;;
  -L) echo LK > "$FAKE/pw/$3" ;;
  -s) awk -F: -v OFS=: -v n="$4" -v s="$2" '$1==n{$7=s}1' "$FAKE/passwd" > "$FAKE/passwd.new" && mv "$FAKE/passwd.new" "$FAKE/passwd" ;;
  *) exit 2 ;;
esac`,
  chage: `
case "$1" in
  -E) touch "$FAKE/expired.$4" ;;
  -l) if [[ -e "$FAKE/expired.$3" ]]; then echo "Account expires : Jan 01, 1970"; else echo "Account expires : never"; fi ;;
  *) exit 2 ;;
esac`,
  gpasswd: `
[[ "$1" == "-d" ]] || exit 2
awk -F: -v OFS=: -v n="$2" -v g="$3" '$1==g{c=split($4,m,","); o=""; for(i=1;i<=c;i++) if(m[i]!=n) o=(o==""?m[i]:o","m[i]); $4=o}1' "$FAKE/group" > "$FAKE/group.new" && mv "$FAKE/group.new" "$FAKE/group"`,
  install: `
mode=600; owner=root
while [[ "$1" == -* ]]; do case "$1" in -m) mode="$2"; shift 2 ;; -o) owner="$2"; shift 2 ;; *) shift 2 ;; esac; done
cp -- "$1" "$2" && chmod "$mode" "$2" && printf '%s\\n' "$owner" > "$2.owner"`,
  // The owner install recorded beside the file, and the real mode.
  stat: `
if [[ "$2" == "%U" && -e "$3.owner" ]]; then cat "$3.owner"
elif [[ "$2" == "%a" ]]; then /usr/bin/stat -c %a "$3"
else echo root; fi`,
  useradd: `touch "$FAKE/write-reached"; exit 3`,
};

function makeKey(label: string): string {
  const path = join(host, `key-${label}`);
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', label, '-f', path], {
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
  expect(r.status, r.stderr).toBe(0);
  return readFileSync(`${path}.pub`, 'utf-8').trim();
}

/** An account in the sudo group, with a usable password and the given keys. */
function addAccount(name: string, keyLabels: string[], opts: { keyFile?: boolean } = {}): string {
  const home = join(host, 'home', name);
  mkdirSync(join(home, '.ssh'), { recursive: true });
  const uid = 1000 + readFileSync(join(host, 'passwd'), 'utf-8').split('\n').filter(Boolean).length;
  writeFileSync(join(host, 'passwd'), `${name}:x:${uid}:${uid}::${home}:/bin/bash\n`, { flag: 'a' });
  const group = readFileSync(join(host, 'group'), 'utf-8').replace(
    /^wheel:x:10:(.*)$/m,
    (_m, members: string) => `wheel:x:10:${members ? `${members},${name}` : name}`,
  );
  writeFileSync(join(host, 'group'), group);
  if (opts.keyFile !== false) {
    writeFileSync(
      join(home, '.ssh', 'authorized_keys'),
      keyLabels.map((k) => keys[k]).join('\n') + (keyLabels.length ? '\n' : ''),
    );
  }
  return home;
}

function authorizedKeys(name: string): string {
  const path = join(host, 'home', name, '.ssh', 'authorized_keys');
  return existsSync(path) ? readFileSync(path, 'utf-8') : '';
}

function runOffboard(sudoUser = '', opts: { account?: string; shared?: string } = {}) {
  return spawnSync('bash', [script], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${join(host, 'bin')}:${process.env.PATH ?? ''}`,
      FAKE: host,
      DTACC_MODE: 'offboard',
      DTACC_ACCOUNT: opts.account ?? LEAVER,
      DTACC_SHARED_ACCOUNT: opts.shared ?? 'footbag',
      SUDO_USER: sudoUser,
    },
    ...SPAWN_GUARD,
  });
}

/**
 * Create or rotate, run only as far as the key check. Every command after it
 * reaches real host state (the sudoers files, sshd, useradd), so the stand-in
 * for useradd and the one for usermod's -aG record that they were reached and
 * stop there. A run that got that far passed the key check.
 */
function runProvision(
  mode: 'create' | 'rotate',
  account: string,
  keyLine: string,
  shared = 'footbag',
  pw: { password?: string; extraEnv?: Record<string, string> } = {},
) {
  return spawnSync('bash', [script], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${join(host, 'bin')}:${process.env.PATH ?? ''}`,
      FAKE: host,
      DTACC_MODE: mode,
      DTACC_ACCOUNT: account,
      DTACC_KEY_LINE: keyLine,
      DTACC_PASSWORD: pw.password ?? 'unused-by-these-tests',
      DTACC_SHARED_ACCOUNT: shared,
      ...pw.extraEnv,
    },
    ...SPAWN_GUARD,
  });
}

/** Whether a run got past every pre-flight check to the first real write. */
function reachedTheWrite(r: { stderr: string }): boolean {
  return existsSync(join(host, 'write-reached')) || /no sudoers rule grants it/.test(r.stderr);
}

beforeEach(() => {
  host = createScratchDir('offboard-remote-host');
  mkdirSync(join(host, 'bin'));
  mkdirSync(join(host, 'pw'));
  mkdirSync(join(host, 'home'));
  writeFileSync(join(host, 'passwd'), '');
  writeFileSync(join(host, 'group'), 'wheel:x:10:\n');
  for (const [name, body] of Object.entries(STUBS)) {
    const path = join(host, 'bin', name);
    writeFileSync(path, `#!/usr/bin/env bash\nset -u\n${body}\n`);
    chmodSync(path, 0o755);
  }
  const source = readFileSync(REMOTE_HALF, 'utf-8');
  expect(source.split(ROOT_GUARD).length - 1).toBe(1);
  script = join(host, 'remote.sh');
  // The report library travels ahead of the half on the real stream, so it
  // leads the script here too.
  writeFileSync(script, `${readFileSync(REMOTE_REPORT_LIB, 'utf-8')}\n${source.replace(ROOT_GUARD, 'if false; then')}`);
  keys.leaver = makeKey('leaver');
  keys.other = makeKey('other');
});

afterEach(() => {
  rmSync(host, { recursive: true, force: true });
});

describe('the offboard sweeps a stray copy of the key even when resumed', () => {
  it('reads the fingerprints from a key file an earlier run already moved aside', () => {
    // The stray copy sits on another named account: the shared account is
    // guarded separately, and a copy there refuses the run instead.
    addAccount('footbag', ['other']);
    const leaverHome = addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);
    addAccount('stray_host', ['leaver', 'other']);
    renameSync(
      join(leaverHome, '.ssh', 'authorized_keys'),
      join(leaverHome, '.ssh', 'authorized_keys.offboarded-20260101'),
    );

    const r = runOffboard('other_op');

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REMOVED their key from stray_host');
    expect(r.stdout).not.toContain('No keys of theirs');
    expect(authorizedKeys('stray_host')).not.toContain(keys.leaver.split(' ')[1]);
    expect(authorizedKeys('stray_host')).toContain(keys.other.split(' ')[1]);
  });

  it('refuses rather than reporting a clean sweep when none of their keys can be found', () => {
    addAccount('footbag', ['leaver', 'other']);
    addAccount(LEAVER, [], { keyFile: false });
    addAccount('other_op', ['other']);

    const r = runOffboard('other_op');

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`no key of ${LEAVER}'s can be found`);
    expect(authorizedKeys('footbag')).toContain(keys.leaver.split(' ')[1]);
  });
});

describe('the offboard keeps every record of the keys it retired', () => {
  it('never overwrites an earlier moved-aside key file', () => {
    addAccount('footbag', ['other']);
    const home = addAccount(LEAVER, ['leaver']);
    // Named as a same-day record would have been named before, so a run that
    // chose its name from the date alone would land on it.
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const earlier = join(home, '.ssh', `authorized_keys.offboarded-${today}`);
    writeFileSync(earlier, 'earlier record\n');
    const r = runOffboard();
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(earlier, 'utf-8')).toBe('earlier record\n');
    const records = readdirSync(join(home, '.ssh')).filter((f) => f.startsWith('authorized_keys.offboarded-'));
    expect(records).toHaveLength(2);
  });
});

describe('the offboard never sweeps the last working login off the host', () => {
  it('does not count an account whose only key belongs to the person leaving', () => {
    addAccount('helper', ['leaver']);
    addAccount(LEAVER, ['leaver']);

    const r = runOffboard();

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is the last account on this host');
    expect(authorizedKeys('helper')).toContain(keys.leaver.split(' ')[1]);
    expect(authorizedKeys(LEAVER)).toContain(keys.leaver.split(' ')[1]);
  });

  it('proceeds when another account keeps a key of its own', () => {
    addAccount('footbag', ['other']);
    addAccount(LEAVER, ['leaver']);

    const r = runOffboard();

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('1 other account(s) can still reach this host');
  });
});

describe('the offboard ends the docker grant', () => {
  it('removes the account from the docker group, which reaches root through the daemon', () => {
    // Creation adds the account to docker so the deploy's schema check can
    // read through it. Membership there is root on the host by another door,
    // so leaving it after a departure is a grant that returns the moment the
    // account is unlocked.
    writeFileSync(join(host, 'group'), 'wheel:x:10:\ndocker:x:990:\n');
    addAccount('footbag', ['other']);
    addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);
    writeFileSync(
      join(host, 'group'),
      readFileSync(join(host, 'group'), 'utf-8').replace(/^docker:x:990:$/m, `docker:x:990:${LEAVER},other_op`),
    );

    const r = runOffboard('other_op');

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('OK   not a member of docker');
    const docker = readFileSync(join(host, 'group'), 'utf-8').split('\n').find((l) => l.startsWith('docker:'));
    expect(docker).toBe('docker:x:990:other_op');
  });
});

describe('the offboard ends the sudo grant', () => {
  it('removes the account from the sudo group and proves it', () => {
    addAccount('footbag', ['other']);
    addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);

    const r = runOffboard('other_op');

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('OK   not a member of wheel');
    expect(readFileSync(join(host, 'group'), 'utf-8')).not.toMatch(new RegExp(`\\b${LEAVER}\\b`));
  });
});

describe('the offboard never sweeps a key off the shared account', () => {
  // The sweep removes the retiring account's keys from every account, the
  // shared one included. A key found in both is how a footbag-operator holder
  // who fires their own named identity would lose their own way in, and the
  // last-login count does not notice while anybody else's key remains there.
  it('refuses, changing nothing, when a key being retired is also on the shared account', () => {
    addAccount('footbag', ['leaver', 'other']);
    addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);
    const groupBefore = readFileSync(join(host, 'group'), 'utf-8');

    const r = runOffboard('other_op');

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`REFUSING: a key on ${LEAVER} is also authorized on the shared`);
    // The route that works: a different key of theirs onto the shared account,
    // proved by a login, before the overlapping one comes off. Re-onboarding
    // is no route, since onboarding makes no key pair and refuses a live
    // account holding any key but the one given.
    expect(r.stderr).toMatch(/move their way into\s+footbag onto a different key of theirs first/);
    expect(r.stderr).toMatch(/setup-operator-workstation\.sh --target <environment>\s+--check/);
    expect(r.stderr).not.toContain('onboard-dev-tester.sh');
    expect(r.stderr).not.toContain('--rotate --key-only');
    expect(r.stderr).toContain('authorize-operator-key.sh --remove');
    expect(r.stderr).toContain('Nothing done.');
    expect(authorizedKeys('footbag')).toContain(keys.leaver.split(' ')[1]);
    expect(authorizedKeys(LEAVER)).toContain(keys.leaver.split(' ')[1]);
    expect(existsSync(join(host, 'pw', LEAVER))).toBe(false);
    expect(existsSync(join(host, `expired.${LEAVER}`))).toBe(false);
    expect(readFileSync(join(host, 'group'), 'utf-8')).toBe(groupBefore);
  });

  it('refuses when the shared account name did not arrive, rather than checking against nothing', () => {
    addAccount('footbag', ['leaver', 'other']);
    addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);

    const r = runOffboard('other_op', { shared: '' });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the shared account's name did not arrive");
    expect(authorizedKeys('footbag')).toContain(keys.leaver.split(' ')[1]);
    expect(authorizedKeys(LEAVER)).toContain(keys.leaver.split(' ')[1]);
  });

  it('does not apply to the shared account itself', () => {
    addAccount('footbag', ['other']);
    addAccount('other_op', ['other', 'leaver']);

    const r = runOffboard('other_op', { account: 'footbag' });

    expect(r.stderr).not.toContain('is also authorized on the shared');
    expect(r.stderr).not.toContain("the shared account's name did not arrive");
  });
});

describe('a named account never takes a key the shared account already holds', () => {
  // Checked before anything is created or installed. A key shared between the
  // two would be swept off the shared account the day the named one retires.
  it('refuses to create an account with a key already on the shared account', () => {
    addAccount('footbag', ['other']);
    const passwdBefore = readFileSync(join(host, 'passwd'), 'utf-8');

    const r = runProvision('create', 'newcomer', keys.other);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is already');
    expect(r.stderr).toContain('authorized on the shared account footbag');
    expect(r.stderr).toContain('Nothing done.');
    expect(reachedTheWrite(r)).toBe(false);
    expect(readFileSync(join(host, 'passwd'), 'utf-8')).toBe(passwdBefore);
  });

  it('refuses a rotation onto a key the shared account holds', () => {
    addAccount('footbag', ['other']);
    addAccount('named_op', ['leaver']);

    const r = runProvision('rotate', 'named_op', keys.other);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('authorized on the shared account footbag');
    expect(reachedTheWrite(r)).toBe(false);
    expect(authorizedKeys('named_op')).toContain(keys.leaver.split(' ')[1]);
  });

  it('lets through a key that belongs to the named account alone', () => {
    addAccount('footbag', ['other']);

    const r = runProvision('create', 'newcomer', keys.leaver);

    expect(r.stderr).not.toContain('authorized on the shared account');
    expect(reachedTheWrite(r), r.stderr).toBe(true);
  });

  it('refuses when the shared account name did not arrive', () => {
    addAccount('footbag', ['other']);

    const r = runProvision('create', 'newcomer', keys.leaver, '');

    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the shared account's name did not arrive");
    expect(reachedTheWrite(r)).toBe(false);
  });

  it('never replaces the shared account keys, which belong to several holders', () => {
    // The install writes authorized_keys whole with the one key given, so a
    // rotation of the shared account would remove every other holder's key.
    addAccount('footbag', ['other', 'leaver']);

    const r = runProvision('rotate', 'footbag', keys.other, 'footbag');

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is the shared account');
    expect(r.stderr).toContain('Nothing done.');
    expect(reachedTheWrite(r)).toBe(false);
    expect(authorizedKeys('footbag')).toContain(keys.leaver.split(' ')[1]);
    expect(authorizedKeys('footbag')).toContain(keys.other.split(' ')[1]);
  });
});

describe('every create and rotation sets a password', () => {
  // A lost key is offboarded and re-onboarded, never swapped in place, so there is no
  // rotation that replaces the key and leaves the password alone. A caller
  // saying otherwise is refused rather than obeyed.
  it('refuses a rotation that carries no password, even when told not to set one', () => {
    addAccount('footbag', ['other']);
    addAccount('named_op', ['leaver']);

    const r = runProvision('rotate', 'named_op', keys.leaver, 'footbag', {
      password: '',
      extraEnv: { DTACC_SET_PASSWORD: 'no' },
    });

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('needs a password');
    expect(reachedTheWrite(r)).toBe(false);
  });

  it('refuses a create that carries no password', () => {
    const r = runProvision('create', 'newcomer', keys.leaver, 'footbag', { password: '' });

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('needs a password');
  });

  it('never skips setting the password it was given', () => {
    // The skip is the key swap by another name. Read from the body, because
    // the setting commands are real host writes this suite does not reach.
    const source = readFileSync(REMOTE_HALF, 'utf-8');
    expect(source).not.toMatch(/DTACC_SET_PASSWORD/);
  });
});

/**
 * The read an operator attests against before an unreachable account of their
 * own name is rotated: the keys it accepts and whether it was retired. It must
 * change nothing, because it runs before the operator has agreed to anything.
 */
describe('the inspection of an existing account', () => {
  function runInspect(account: string) {
    return spawnSync('bash', [script], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${join(host, 'bin')}:${process.env.PATH ?? ''}`,
        FAKE: host,
        DTACC_MODE: 'inspect',
        DTACC_ACCOUNT: account,
      },
      ...SPAWN_GUARD,
    });
  }

  it('lists the keys a live account accepts, and changes nothing', () => {
    addAccount(LEAVER, ['leaver']);
    const before = authorizedKeys(LEAVER);
    const r = runInspect(LEAVER);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^SHELL \/bin\/bash$/m);
    expect(r.stdout).toMatch(/^PASSWORD P$/m);
    expect(r.stdout).toMatch(/^OFFBOARDED no$/m);
    expect(r.stdout).toMatch(/^KEY 256 SHA256:\S+ leaver \(ED25519\)$/m);
    expect(authorizedKeys(LEAVER)).toBe(before);
  });

  it('reports an account whose keys an offboard moved aside', () => {
    const home = addAccount(LEAVER, ['leaver']);
    renameSync(
      join(home, '.ssh', 'authorized_keys'),
      join(home, '.ssh', 'authorized_keys.offboarded-20260101'),
    );
    writeFileSync(join(host, 'pw', LEAVER), 'LK');
    const r = runInspect(LEAVER);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^OFFBOARDED yes$/m);
    expect(r.stdout).not.toMatch(/^KEY /m);
    // The keys it was retired with, so the operator reopening it sees them.
    expect(r.stdout).toMatch(/^RETIRED 256 SHA256:\S+ leaver \(ED25519\)$/m);
  });

  it('reports an account reopened after an offboard as live, not retired', () => {
    // The moved-aside file stays as the record after a reopen. Read as retirement,
    // it would send every later run down the reopen path, which replaces a
    // working key and password on one confirmation.
    const home = addAccount(LEAVER, ['other']);
    writeFileSync(join(home, '.ssh', 'authorized_keys.offboarded-20260101'), `${keys.leaver}\n`);
    const r = runInspect(LEAVER);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^OFFBOARDED no$/m);
    expect(r.stdout).toMatch(/^KEY 256 SHA256:\S+ other \(ED25519\)$/m);
  });

  it('refuses an account that does not exist', () => {
    const r = runInspect('nobody_here');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not exist');
  });

  it('reports the keys the shared account authorizes, so a named key on it can be caught', () => {
    addAccount(LEAVER, ['leaver']);
    addAccount('footbag', ['leaver', 'other']);
    const r = spawnSync('bash', [script], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${join(host, 'bin')}:${process.env.PATH ?? ''}`,
        FAKE: host,
        DTACC_MODE: 'inspect',
        DTACC_ACCOUNT: LEAVER,
        DTACC_SHARED_ACCOUNT: 'footbag',
      },
      ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    const leaverFp = r.stdout.match(/^KEY 256 (SHA256:\S+) leaver/m)?.[1];
    expect(leaverFp, r.stdout).toBeTruthy();
    expect(r.stdout).toContain(`SHARED ${leaverFp}`);
    expect(r.stdout.match(/^SHARED SHA256:/gm)).toHaveLength(2);
  });

  it('says unknown, never an empty list, when the shared account name did not arrive', () => {
    // An empty answer would read as "the key is not on the shared account" and
    // pass the check it exists for.
    addAccount(LEAVER, ['leaver']);
    const r = runInspect(LEAVER);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^SHARED unknown$/m);
    expect(r.stdout).not.toMatch(/^SHARED SHA256:/m);
  });
});

/**
 * Reopening a retired account for the same person under the same name. The
 * retirement ended the keys it moved aside, so reinstating one would undo the
 * offboarding for whoever still holds the private half; a re-onboarding takes a
 * key made fresh for it. Refused before anything on the host changes.
 */
describe('reopening a retired account', () => {
  function retire(): void {
    const home = addAccount(LEAVER, ['leaver']);
    renameSync(
      join(home, '.ssh', 'authorized_keys'),
      join(home, '.ssh', 'authorized_keys.offboarded-20260101'),
    );
  }

  function runReopen(mode: 'create' | 'rotate', keyLine: string) {
    return spawnSync('bash', [script], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${join(host, 'bin')}:${process.env.PATH ?? ''}`,
        FAKE: host,
        DTACC_MODE: mode,
        DTACC_ACCOUNT: LEAVER,
        DTACC_KEY_LINE: keyLine,
        DTACC_PASSWORD: 'unused-by-these-tests',
        DTACC_SHARED_ACCOUNT: 'footbag',
        DTACC_REOPEN: 'yes',
      },
      ...SPAWN_GUARD,
    });
  }

  beforeEach(() => {
    addAccount('footbag', ['other']);
  });

  it('refuses a key the account was retired with, before any write', () => {
    retire();
    const r = runReopen('rotate', keys.leaver);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is a key leaver_one was retired with/);
    expect(reachedTheWrite(r)).toBe(false);
  });

  it('takes a key made fresh for the re-onboarding', () => {
    retire();
    keys.fresh = makeKey('fresh');
    const r = runReopen('rotate', keys.fresh);
    expect(r.stderr).not.toMatch(/was retired with/);
    expect(reachedTheWrite(r)).toBe(true);
  });

  it('refuses a reopen that is not a rotation', () => {
    retire();
    keys.fresh = makeKey('fresh');
    const r = runReopen('create', keys.fresh);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/needs rotate mode/);
  });
});

const DELIVERY = `${LEAVER}-staging.onboarding.age`;

/** The sealed onboarding, placed in the account's home. */
function runPlace(content: string, opts: { name?: string; sha?: string } = {}) {
  return spawnSync('bash', [script], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${join(host, 'bin')}:${process.env.PATH ?? ''}`,
      FAKE: host,
      DTACC_MODE: 'place-delivery',
      DTACC_ACCOUNT: LEAVER,
      DTACC_DELIVERY_NAME: opts.name ?? DELIVERY,
      DTACC_DELIVERY_B64: Buffer.from(content).toString('base64'),
      DTACC_DELIVERY_SHA256: opts.sha ?? createHash('sha256').update(content).digest('hex'),
    },
    ...SPAWN_GUARD,
  });
}

describe('placing the sealed onboarding in the person\'s home', () => {
  it('writes it owned by them at mode 600, proved by reading the content back', () => {
    const home = addAccount(LEAVER, ['leaver']);
    const r = runPlace('age-encryption.org/v1\nsealed body\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Placed ${join(home, DELIVERY)}`);
    expect(readFileSync(join(home, DELIVERY), 'utf-8')).toBe('age-encryption.org/v1\nsealed body\n');
    expect(readFileSync(join(home, `${DELIVERY}.owner`), 'utf-8').trim()).toBe(LEAVER);
    const mode = spawnSync('/usr/bin/stat', ['-c', '%a', join(home, DELIVERY)], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(mode.stdout.trim()).toBe('600');
  });

  it('stops with exit 130 when interrupted mid-write, leaving no copy of the sealed file behind', () => {
    // Defect caught: the handler cleaning up and returning, so the half goes on
    // to its next command after being told to stop. The stand-in installs the
    // file and reports success, so only the handler can end the run.
    const home = addAccount(LEAVER, ['leaver']);
    const tmp = join(host, 'tmp');
    mkdirSync(tmp);
    writeFileSync(join(host, 'bin', 'install'), [
      '#!/usr/bin/env bash',
      STUBS.install,
      `ls ${JSON.stringify(tmp)} > "$FAKE/copies-at-write"`,
      'kill -INT "$SCRIPT_PID"',
      'exit 0',
    ].join('\n'));
    const body = readFileSync(script, 'utf-8');
    writeFileSync(script, `export SCRIPT_PID=$$ TMPDIR=${JSON.stringify(tmp)}\n${body}`);
    const r = runPlace('sealed body\n');
    expect(r.status, r.stderr).toBe(130);
    expect(r.stdout).not.toContain(`Placed ${join(home, DELIVERY)}`);
    expect(readFileSync(join(host, 'copies-at-write'), 'utf-8')).not.toBe('');
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('replaces one placed earlier, as a reissue does', () => {
    const home = addAccount(LEAVER, ['leaver']);
    writeFileSync(join(home, DELIVERY), 'the earlier delivery\n');
    const r = runPlace('the reissued delivery\n');
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(home, DELIVERY), 'utf-8')).toBe('the reissued delivery\n');
  });

  it('fails when what it wrote does not read back as what was sent', () => {
    addAccount(LEAVER, ['leaver']);
    const r = runPlace('sealed body\n', { sha: createHash('sha256').update('something else').digest('hex') });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/did not read back as written/);
  });

  it('refuses to write through a link the account left at the name', () => {
    // The home is the account's to write in; root following its link would
    // write wherever it points.
    const home = addAccount(LEAVER, ['leaver']);
    const target = join(host, 'elsewhere');
    writeFileSync(target, 'not theirs\n');
    symlinkSync(target, join(home, DELIVERY));
    const r = runPlace('sealed body\n');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is a link or not a regular file/);
    expect(readFileSync(target, 'utf-8')).toBe('not theirs\n');
  });

  it('refuses a name that is not this account\'s delivery', () => {
    const home = addAccount(LEAVER, ['leaver']);
    for (const name of ['.ssh/authorized_keys', `someone_else-staging.onboarding.age`, `../${DELIVERY}`]) {
      const r = runPlace('sealed body\n', { name });
      expect(r.status, name).toBe(1);
      expect(r.stderr).toMatch(/is not leaver_one's delivery name/);
    }
    expect(authorizedKeys(LEAVER)).toContain(keys.leaver.split(' ')[1]);
    expect(existsSync(join(home, DELIVERY))).toBe(false);
  });
});

describe('the offboard removes an onboarding they never accepted', () => {
  it('deletes the sealed delivery and nothing else in their home', () => {
    addAccount('footbag', ['other']);
    const home = addAccount(LEAVER, ['leaver']);
    writeFileSync(join(home, DELIVERY), 'never accepted\n');
    writeFileSync(join(home, 'notes.txt'), 'their own file\n');

    const r = runOffboard();

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Removed an onboarding they never accepted: ${join(home, DELIVERY)}`);
    expect(r.stdout).toContain('OK   no onboarding delivery left in their home');
    expect(existsSync(join(home, DELIVERY))).toBe(false);
    expect(readFileSync(join(home, 'notes.txt'), 'utf-8')).toBe('their own file\n');
  });
});

/**
 * What the half reports to its caller. Every problem it meets is one marked
 * line on stderr, which the caller folds into its closing report; a warning
 * printed any other way is read past on the operator's machine.
 */
describe('the half reports its problems as marked lines', () => {
  const SENTINEL = '---FOOTBAG-PROBLEM---';

  /** Replaces one stand-in tool for this case only. */
  function stub(name: string, body: string): void {
    const path = join(host, 'bin', name);
    writeFileSync(path, `#!/usr/bin/env bash\nset -u\n${body}\n`);
    chmodSync(path, 0o755);
  }

  it('marks an unreadable sshd config and a missing docker group as warnings, carrying sshd\'s own message', () => {
    // Before, each was printed as plain text and the run went on to report the
    // account ready, so the caller's closing report said nothing about the
    // AllowUsers check that never ran.
    addAccount('footbag', ['other']);
    // The sudoers rule this host carries, answered here because the real check
    // reads /etc; every other grep is the real one.
    stub('grep', '[[ "${1:-}" == "-Rqs" ]] && exit 0\nexec /usr/bin/grep "$@"');
    stub('sshd', 'echo "sshd: no hostkeys available -- exiting." >&2; exit 1');
    stub('useradd', 'exit 0');

    const r = runProvision('create', 'newcomer', keys.leaver);

    expect(r.stderr).toContain(`${SENTINEL} WARN could not read the effective sshd config`);
    expect(r.stderr).toMatch(/WARN could not read the effective sshd config.*no hostkeys available/);
    expect(r.stderr).toContain(`${SENTINEL} WARN no docker group on this host`);
  });

  it('fails, and never says the account can no longer log in, when the password did not lock', () => {
    // usermod -L that reported success without locking: the proof must refuse,
    // not print the line an operator records the departure on.
    addAccount('footbag', ['other']);
    addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);
    stub('usermod', 'case "$1" in\n  -L) exit 0 ;;\n  -s) awk -F: -v OFS=: -v n="$4" -v s="$2" \'$1==n{$7=s}1\' "$FAKE/passwd" > "$FAKE/passwd.new" && mv "$FAKE/passwd.new" "$FAKE/passwd" ;;\n  *) exit 2 ;;\nesac');

    const r = runOffboard('other_op');

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${SENTINEL} ERROR FAIL password state is 'P', expected locked`);
    expect(r.stdout).not.toContain('can no longer log in');
  });

  it('marks a lock that failed as a warning and the failed proof as an error, and exits non-zero', () => {
    // chage failing was swallowed with || true; the proof caught the result,
    // but as an unmarked FAIL line the caller could not list.
    addAccount('footbag', ['other']);
    addAccount(LEAVER, ['leaver']);
    addAccount('other_op', ['other']);
    stub('chage', 'case "$1" in\n  -E) echo "chage: cannot lock /etc/shadow; try again later." >&2; exit 1 ;;\n  -l) echo "Account expires : never" ;;\nesac');

    const r = runOffboard('other_op');

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${SENTINEL} WARN chage -E 0 could not expire ${LEAVER}`);
    expect(r.stderr).toContain(`${SENTINEL} ERROR FAIL account expiry is 'never'`);
  });
});
