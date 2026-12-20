/**
 * scripts/authorize-operator-key.sh — the argument guards, the key checks that
 * run before anything is changed, and the properties the root-side body must
 * hold when it edits a file other people's access lives in.
 *
 * This script is the unblocker for a new operator: these hosts accept
 * public-key authentication only, so somebody whose key is in no
 * authorized_keys file cannot reach a shell at all, whatever password they
 * hold. Once their key is on the shared account they can provision their own
 * named account themselves and choose their own password, so the only thing
 * that ever travels between two people is a public key.
 *
 * Pinned here: everything before the first change; the wire, recorded by a
 * stand-in host (the password as line one, the bound assignments, the root-side
 * body, nothing in argv); and the root-side body run against real files, since
 * its own verification decides what it reports: that the file is appended to
 * rather than rebuilt, that exactly one key moves, that every key belonging to
 * somebody else survives, that the modes are the ones sshd honours, and that an
 * interrupt leaves nothing behind. Those are the failures that report success
 * and lock an unrelated operator out. No host is reached.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';

const SCRIPT = join(process.cwd(), 'scripts/authorize-operator-key.sh');
const REMOTE_HALF = join(process.cwd(), 'scripts/internal/authorize-operator-key-remote.sh');

let VALID_KEY = '';
let SECOND_KEY = '';
// A third key so a fixture can carry somebody else's access alongside both the
// subject and whatever a wrong write adds.
let THIRD_KEY = '';
let WORK_DIR = '';
let PIN = '';
let SSH_STUB = '';
let SSH_BIN_DIR = '';

beforeAll(() => {
  WORK_DIR = mkdtempSync(join(tmpdir(), 'footbag-test-authkey-'));

  const keygen = (name: string): string => {
    const out = join(WORK_DIR, name);
    const res = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', out], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    if (res.status !== 0) throw new Error(`ssh-keygen failed: ${res.stderr}`);
    return `${out}.pub`;
  };
  VALID_KEY = keygen('operator-key');
  SECOND_KEY = keygen('other-key');
  THIRD_KEY = keygen('bystander-key');

  PIN = join(WORK_DIR, 'footbag_known_hosts');
  writeFileSync(PIN, '# pinned host keys fixture\n');
  chmodSync(PIN, 0o600);

  // One stub, reached two ways, because the script reaches ssh two ways.
  //
  // The host call goes through the FOOTBAG_AUTHKEY_SSH seam. The alias guard in
  // scripts/lib/host-env-remote.sh does not: it runs `ssh -G <alias>` against
  // whatever ssh is on PATH, and refuses when the alias does not resolve. So a
  // run that stubbed only the seam still asked the workstation whether the
  // deploy alias exists — and took its answer. On a machine that has the alias
  // the run proceeded and these cases passed; on a clean runner the guard
  // refused and the run exited before reaching anything they assert. That is a
  // test whose verdict came from the machine, and it is why this suite was
  // green here and red on every push.
  //
  // Named `ssh` and placed on PATH so the guard resolves through the same stub,
  // which makes the alias resolve for a reason this file created.
  const binDir = join(WORK_DIR, 'bin');
  mkdirSync(binDir, { recursive: true });
  SSH_STUB = join(binDir, 'ssh');
  writeFileSync(
    SSH_STUB,
    [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(),
      '# `ssh -G <alias>` prints the effective configuration, one keyword per',
      '# line. The guard reads the last `hostname` line, so an address that is',
      '# not the alias itself is what makes the alias count as resolved.',
      'for arg in "$@"; do',
      '  if [[ "$arg" == "-G" ]]; then',
      "    printf 'hostname 203.0.113.10\\nuser footbag\\nport 2222\\n'",
      '    exit 0',
      '  fi',
      'done',
      'cat > /dev/null',
      'exit 0',
    ].join('\n'),
  );
  chmodSync(SSH_STUB, 0o755);
  SSH_BIN_DIR = binDir;
});

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs the script with the sudo password on stdin, as the documented form does. */
function runScript(args: string[]): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: 'fixture-sudo-password\n',
    env: {
      ...process.env,
      ...NO_AWS_CREDENTIALS,
      FOOTBAG_AUTHKEY_SSH: SSH_STUB,
      FOOTBAG_KNOWN_HOSTS: PIN,
      // Ahead of the real ssh, so the alias guard cannot consult the machine.
      PATH: `${SSH_BIN_DIR}:${process.env.PATH ?? ''}`,
    },
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** The full valid argument set, so each case can vary one thing. */
function args(overrides: Record<string, string> = {}): string[] {
  const base: Record<string, string> = {
    '--target': 'staging',
    '--account': 'footbag',
    '--operator': 'Robin Fielder',
    '--key-file': VALID_KEY,
  };
  const merged = { ...base, ...overrides };
  return Object.entries(merged).flatMap(([k, v]) => (v === '' ? [] : [k, v]));
}

describe('authorize-operator-key.sh — invocation guards', () => {
  it('refuses to infer the environment', () => {
    const r = runScript(args({ '--target': '' }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/'staging' or 'production'/);
  });

  it('refuses an unknown environment', () => {
    const r = runScript(args({ '--target': 'prod' }));
    expect(r.exitCode).toBe(2);
  });

  it('refuses to guess which account gains a way in', () => {
    // The whole decision this script makes. A default here would quietly pick
    // the account somebody gets access to.
    const r = runScript(args({ '--account': '' }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/--account is required and has no default/);
  });

  it('refuses a key with nobody named against it', () => {
    // A key nobody is named against is an access nobody will think to
    // withdraw.
    const r = runScript(args({ '--operator': '' }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/--operator is required/);
  });

  it('refuses an account name the host would reject', () => {
    const r = runScript(args({ '--account': 'Robin Fielder' }));
    expect(r.exitCode).toBe(2);
  });

  it('refuses an unknown flag rather than ignoring it', () => {
    const r = runScript([...args(), '--force']);
    expect(r.exitCode).toBe(2);
  });

  it('names the flag that was given no value, rather than stopping in silence', () => {
    // Defect caught: a command cut short at its last flag ending with no
    // message at all, and with the status of a failed run.
    for (const flag of ['--target', '--account', '--operator', '--key-file', '--key-line']) {
      const r = runScript([flag]);
      expect(r.exitCode, flag).toBe(2);
      expect(r.stderr, flag).toContain(`ERROR: ${flag} requires an argument`);
    }
    // The same flags with their values reach the confirmation.
    expect(runScript(args()).stderr).toMatch(/no terminal to confirm on/);
  });
});

describe('authorize-operator-key.sh — what it accepts as a public key', () => {
  it('requires a key at all', () => {
    const r = runScript(args({ '--key-file': '' }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/the key is required/);
  });

  it('refuses both spellings at once, rather than silently picking one', () => {
    const r = runScript([...args(), '--key-line', 'ssh-ed25519 AAAA test@host']);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/not both/);
  });

  it('refuses a key file it cannot read', () => {
    const r = runScript(args({ '--key-file': join(WORK_DIR, 'nope.pub') }));
    expect(r.exitCode).toBe(2);
  });

  it('refuses a file holding two keys, which would authorize a second person', () => {
    const both = join(WORK_DIR, 'two.pub');
    writeFileSync(both, `${readFileSync(VALID_KEY, 'utf-8')}${readFileSync(SECOND_KEY, 'utf-8')}`);
    const r = runScript(args({ '--key-file': both }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/expected exactly one key/);
  });

  it('refuses a key ssh-keygen cannot parse', () => {
    // An unparseable key installs cleanly and fails every login afterwards as
    // "Permission denied (publickey)", which reads as the key owner's problem.
    const bad = join(WORK_DIR, 'bad.pub');
    writeFileSync(bad, 'ssh-ed25519 this-is-not-base64 broken@host\n');
    const r = runScript(args({ '--key-file': bad }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/cannot parse that key/);
  });
});

describe('authorize-operator-key.sh — preconditions before anything changes', () => {
  it('refuses when the sudo password is not on stdin', () => {
    const r = spawnSync('bash', [SCRIPT, ...args()], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: '',
      env: { ...process.env, ...NO_AWS_CREDENTIALS, FOOTBAG_KNOWN_HOSTS: PIN },
      ...SPAWN_GUARD,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/host sudo password/);
  });

  it('announces the ssh stub, because a stubbed run proves nothing about the host', () => {
    const r = runScript(args());
    expect(r.stderr).toMatch(/stubbed via FOOTBAG_AUTHKEY_SSH/);
  });

  it('will not change anything without a typed confirmation', () => {
    // stdin carries the credential, so the confirmation is read from the
    // terminal device; there is none here, which must refuse rather than
    // proceed.
    const r = runScript(args());
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/no terminal to confirm on/);
  });
});

describe('authorize-operator-key.sh — what it never does', () => {
  const source = readFileSync(SCRIPT, 'utf-8');

  it('creates no account, mints no password and names no retired route', () => {
    // The distinction from provision-dev-tester-account.sh: this grants a second
    // way into an identity that exists, never a new identity. Each name below is
    // one a regression could restore; the retired flag is spelled in pieces
    // because written whole it is what the convention gate refuses.
    expect(source).not.toMatch(/useradd/);
    expect(source).not.toMatch(/chpasswd/);
    expect(source).not.toMatch(/openssl rand/);
    expect(source).not.toMatch(/bootstrap/);
    expect(source).not.toMatch(/onboard-operator\.sh/);
    expect(source).not.toContain(`--${'own-password'}`);
  });
});

/**
 * The wire, recorded by a stand-in host. The sudo password travels as line one
 * of the stream, the assignments and the root-side body follow it, and argv
 * carries nothing secret. `--yes` stands in for the typed confirmation, which
 * reads from a terminal there is none of here.
 */
describe('authorize-operator-key.sh — what reaches the host', () => {
  function recordingHost(ending: string[]): { argv: string; stream: string; ssh: string } {
    const dir = mkdtempSync(join(WORK_DIR, 'wire-'));
    const argv = join(dir, 'argv.txt');
    const stream = join(dir, 'stream.txt');
    const ssh = join(dir, 'ssh');
    writeFileSync(ssh, [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(),
      `printf '%s\\n' "$@" > ${JSON.stringify(argv)}`,
      `cat > ${JSON.stringify(stream)}`,
      ...ending,
    ].join('\n'));
    chmodSync(ssh, 0o755);
    return { argv, stream, ssh };
  }

  /** `ending` is how the stand-in host finishes the session that carries the change. */
  function runWire(extra: string[], ending: string[] = ['exit 0'], base: string[] = args()) {
    const host = recordingHost(ending);
    const tmp = mkdtempSync(join(WORK_DIR, 'wire-tmp-'));
    const result = spawnSync('bash', [SCRIPT, ...base, '--yes', ...extra], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: 'fixture-sudo-password\n',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        FOOTBAG_AUTHKEY_SSH: host.ssh,
        FOOTBAG_KNOWN_HOSTS: PIN,
        PATH: `${SSH_BIN_DIR}:${process.env.PATH ?? ''}`,
        TMPDIR: tmp,
      },
      ...SPAWN_GUARD,
    });
    return {
      leftovers: readdirSync(tmp),
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      argv: readFileSync(host.argv, 'utf-8'),
      stream: readFileSync(host.stream, 'utf-8'),
    };
  }

  it('sends the password as line one, then the bound assignments and the root-side body, never through argv', () => {
    // Defect caught: the sudo password in the process list, where every account
    // on the workstation reads it; or a body reaching root with the key or the
    // mode unbound, so it edits the wrong thing or refuses on the host.
    const r = runWire([]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv).not.toContain('fixture-sudo-password');
    expect(r.argv.trimEnd().split('\n').pop()).toBe('sudo -k -S -p "" bash');
    const lines = r.stream.split('\n');
    expect(lines[0]).toBe('fixture-sudo-password');
    expect(lines[1]).toBe('AUTHKEY_MODE=add');
    expect(lines[2]).toBe('AUTHKEY_ACCOUNT=footbag');
    expect(lines[3]).toBe("AUTHKEY_OPERATOR=Robin\\ Fielder");
    expect(lines[4]).toBe(`AUTHKEY_KEY_LINE=${shellQuoted(readFileSync(VALID_KEY, 'utf-8').trim())}`);
    expect(lines[5]).toMatch(/^AUTHKEY_FINGERPRINT=SHA256:/);
    expect(r.stream.endsWith(readFileSync(REMOTE_HALF, 'utf-8'))).toBe(true);
    expect(r.stdout).toMatch(/administrative host access: nothing further is needed/);
  });

  it('sends the remove mode when asked to withdraw', () => {
    const r = runWire(['--remove']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stream.split('\n')[1]).toBe('AUTHKEY_MODE=remove');
    expect(r.stdout).toMatch(/no longer authorized/);
  });

  it('says nothing was removed when the host did not hold the key, and never that access ended', () => {
    // Defect caught: an old key pasted for a departing holder reported as that
    // person's withdrawal, while the key they still use goes on working.
    const r = runWire(['--remove'], ['exit 4']);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/Nothing was removed/);
    expect(r.stderr).toMatch(/Robin Fielder may hold another key/);
    expect(r.stdout + r.stderr).not.toMatch(/no longer authorized/);
  });

  it('passes on any other failure of the host half as a failure, with no closing claim', () => {
    const r = runWire(['--remove'], ['exit 1']);
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).not.toMatch(/no longer authorized|Nothing was removed/);
  });

  it('never answers a failed addition with the report of a withdrawal', () => {
    // Defect caught: an operator adding a key told that nothing was removed,
    // and sent to ask for a different key, when the addition is what failed.
    const r = runWire([], ['exit 4']);
    expect(r.status).toBe(4);
    expect(r.stdout + r.stderr).not.toMatch(/Nothing was removed|can now reach/);
  });

  it.each([['INT', 130], ['TERM', 143], ['HUP', 129]])(
    'stops on %s with exit %i, claiming nothing and leaving no copy of the key',
    (signal, status) => {
      // Defect caught: the handler cleaning up and returning, so the run goes
      // on to print the outcome of a change it was told to abandon. The session
      // itself succeeds here, so only the handler can end the run.
      const pasted = args({ '--key-file': '', '--key-line': readFileSync(VALID_KEY, 'utf-8').trim() });
      const r = runWire(['--remove'], [`kill -${signal} "$PPID"`, 'exit 0'], pasted);
      expect(r.status, r.stderr).toBe(status);
      expect(r.stdout).not.toMatch(/Done\./);
      expect(r.leftovers).toEqual([]);
    },
  );

  /** What bash's `printf %q` makes of a public-key line: spaces escaped, nothing else changed. */
  function shellQuoted(value: string): string {
    const r = spawnSync('bash', ['-c', 'printf %q "$1"', '_', value], { encoding: 'utf-8', ...SPAWN_GUARD });
    return r.stdout ?? '';
  }
});

/**
 * The root-side body, run against real files rather than read.
 *
 * Everything above this point asserts that the body SAYS the right things. That
 * is not the same as doing them, and the difference is measurable: change the
 * `+ 1` in `WANT=$(( BEFORE_COUNT + 1 ))` to `+ 2` and the invariant that
 * exactly one key moved is gone, while every text assertion still passes,
 * because what they check is that the phrase "exactly one changed" appears in
 * the file. This block is what notices.
 *
 * The body is taken in two slices so the real helpers run as themselves:
 *
 *   - the helpers, which bring the cleanup trap, `install_via_tmp` and
 *     `fingerprints_of` in intact;
 *   - the core, from the before-state through both mode branches, the write and
 *     the whole verification block.
 *
 * What is skipped between them is the root check, the account-existence probe
 * and the `getent passwd` home lookup, none of which is the logic under test —
 * and the home lookup is the reason the cut lands where it does. It resolves
 * the account's home from the real passwd database and builds AUTH_FILE from
 * it, so a slice taken any earlier, with the account set to the login running
 * the tests, would rewrite the developer's own ~/.ssh/authorized_keys. Starting
 * after it and supplying AUTH_FILE here makes that impossible.
 *
 * `install` is a shell function in the preamble rather than the real binary.
 * The body writes through `install -m … -o … -g …`, and `-o` is documented
 * super-user-only, so a test resting on it would be green here and possibly red
 * on the runner. The stand-in honours the mode and drops the ownership flags,
 * and the account is this test's own login, so the closing assertion that the
 * file ends up 600 owned by that account still passes honestly rather than
 * being stubbed past.
 */
describe('authorize-operator-key-remote.sh — what it does to a real file', () => {
  /** How the privileged write behaves, so a wrong outcome can be driven. */
  type WriteBehaviour = 'faithful' | 'adds-a-second-key' | 'drops-a-survivor' | 'wrong-mode' | 'interrupted';

  function fingerprintOf(pubKeyPath: string): string {
    const r = spawnSync('ssh-keygen', ['-l', '-f', pubKeyPath], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    if (r.status !== 0) throw new Error(`ssh-keygen -l failed: ${r.stderr}`);
    const fp = (r.stdout ?? '').trim().split(/\s+/)[1];
    if (!fp?.startsWith('SHA256:')) throw new Error(`unexpected fingerprint: ${r.stdout}`);
    return fp;
  }

  function keyLine(pubKeyPath: string): string {
    return readFileSync(pubKeyPath, 'utf-8').trim();
  }

  /** The same credential, spelled the way somebody else's file might spell it. */
  function withComment(line: string, comment: string): string {
    return `${line.split(/\s+/).slice(0, 2).join(' ')} ${comment}`;
  }

  function withOptions(line: string): string {
    return `no-agent-forwarding,no-X11-forwarding ${line}`;
  }

  function installStub(behaviour: WriteBehaviour, extraKeyLine: string): string[] {
    const tamper =
      behaviour === 'adds-a-second-key'
        ? [`  printf '%s\\n' ${JSON.stringify(extraKeyLine)} >> "$dest"`]
        : behaviour === 'drops-a-survivor'
          ? ['  sed -i "1d" -- "$dest"']
          : behaviour === 'wrong-mode'
            ? ['  mode=644']
            : [];
    return [
      'install() {',
      '  local mode="" dir=0 positional=()',
      '  while [ $# -gt 0 ]; do',
      '    case "$1" in',
      '      -m) mode="$2"; shift 2 ;;',
      // Dropped rather than honoured: chown is super-user-only, and the fixture
      // is already owned by the account the body is asked about.
      '      -o|-g) shift 2 ;;',
      '      -d) dir=1; shift ;;',
      '      *) positional+=("$1"); shift ;;',
      '    esac',
      '  done',
      // The directory form, as GNU install behaves: created if absent, and set
      // to the mode either way.
      '  if (( dir )); then mkdir -p -- "${positional[0]}"; [ -n "$mode" ] && chmod "$mode" -- "${positional[0]}"; return 0; fi',
      // ctrl-c lands while the privileged write is in flight and the write never
      // completes. The stand-in itself reports success, so the run stopping, and
      // the status it stops with, can only be the signal handler's doing.
      ...(behaviour === 'interrupted' ? ['  kill -INT $$', '  return 0'] : []),
      '  cp -- "${positional[0]}" "${positional[1]}"',
      '  local dest="${positional[1]}"',
      ...tamper,
      '  [ -n "$mode" ] && chmod "$mode" -- "$dest"',
      '  return 0',
      '}',
    ];
  }

  interface CoreRun {
    status: number;
    stdout: string;
    stderr: string;
    /** The authorized_keys file as the body left it. */
    after: string;
    /** One fingerprint per parseable key in that file, in order. */
    afterFingerprints: string[];
    /** The permission bits the body left on the account's .ssh directory. */
    sshDirMode: number;
  }

  let caseCounter = 0;

  function runCore(opts: {
    mode: 'add' | 'remove';
    authorizedKeys: string;
    subject: string;
    write?: WriteBehaviour;
    /** Overrides the line written in, so a different spelling can be added. */
    keyLineOverride?: string;
  }): CoreRun {
    const remoteSource = readFileSync(REMOTE_HALF, 'utf-8');
    const helpersStart = remoteSource.indexOf('AUTHKEY_TMPS=()');
    const helpersEnd = remoteSource.indexOf('if ! id -u -- "$AUTHKEY_ACCOUNT"');
    // The core starts where the body first touches the account's files: reading
    // which keys it holds, ahead of every step that writes.
    const coreStart = remoteSource.indexOf('BEFORE_LIST="$(fingerprints_of "$AUTH_FILE")"');
    expect(helpersStart, 'the helper block was not found').toBeGreaterThan(-1);
    expect(helpersEnd).toBeGreaterThan(helpersStart);
    expect(coreStart).toBeGreaterThan(helpersEnd);

    caseCounter += 1;
    const caseDir = join(WORK_DIR, `core-${caseCounter}`);
    mkdirSync(caseDir);
    // The directory exists at a mode sshd ignores, so only the body's own step
    // can bring it to 700.
    const sshDir = join(caseDir, 'ssh');
    mkdirSync(sshDir, { mode: 0o755 });
    chmodSync(sshDir, 0o755);
    const authFile = join(sshDir, 'authorized_keys');
    writeFileSync(authFile, opts.authorizedKeys);
    chmodSync(authFile, 0o600);

    const line = opts.keyLineOverride ?? keyLine(opts.subject);
    const harness = join(caseDir, 'core.sh');
    writeFileSync(
      harness,
      [
        'set -euo pipefail',
        // The account is this login, so the ownership assertion at the end is a
        // real check against a real file rather than one the stub answered.
        'AUTHKEY_ACCOUNT="$(id -un)"',
        'PRIMARY_GROUP="$(id -gn)"',
        `SSH_DIR=${JSON.stringify(sshDir)}`,
        `AUTH_FILE=${JSON.stringify(authFile)}`,
        `AUTHKEY_MODE=${JSON.stringify(opts.mode)}`,
        `AUTHKEY_OPERATOR='Robin Fielder'`,
        `AUTHKEY_KEY_LINE=${JSON.stringify(line)}`,
        `AUTHKEY_FINGERPRINT=${JSON.stringify(fingerprintOf(opts.subject))}`,
        ...installStub(opts.write ?? 'faithful', keyLine(SECOND_KEY)),
        remoteSource.slice(helpersStart, helpersEnd),
        remoteSource.slice(coreStart),
      ].join('\n') + '\n',
    );

    const res = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: { ...process.env, ...NO_AWS_CREDENTIALS, TMPDIR: caseDir },
      ...SPAWN_GUARD,
    });

    const after = readFileSync(authFile, 'utf-8');
    const listing = spawnSync('ssh-keygen', ['-l', '-f', authFile], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    const afterFingerprints = (listing.stdout ?? '')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => l.trim().split(/\s+/)[1]);

    return {
      status: res.status ?? -1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      after,
      afterFingerprints,
      sshDirMode: statSync(sshDir).mode & 0o777,
    };
  }

  /**
   * The preflight that precedes the core: from the helpers through the account
   * check, with the home lookup and everything after it left out, so no account
   * on this machine is ever resolved.
   */
  function runPreflight(account: string): { status: number; stderr: string } {
    const remoteSource = readFileSync(REMOTE_HALF, 'utf-8');
    const helpersStart = remoteSource.indexOf('AUTHKEY_TMPS=()');
    const homeLookup = remoteSource.indexOf('HOME_DIR="$(getent passwd');
    expect(helpersStart).toBeGreaterThan(-1);
    expect(homeLookup).toBeGreaterThan(helpersStart);
    caseCounter += 1;
    const caseDir = join(WORK_DIR, `core-${caseCounter}`);
    mkdirSync(caseDir);
    const harness = join(caseDir, 'preflight.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `AUTHKEY_ACCOUNT=${JSON.stringify(account)}`,
      remoteSource.slice(helpersStart, homeLookup),
      'echo "preflight passed"',
    ].join('\n') + '\n');
    const res = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: { ...process.env, ...NO_AWS_CREDENTIALS, TMPDIR: caseDir },
      ...SPAWN_GUARD,
    });
    return { status: res.status ?? -1, stderr: res.stderr ?? '' };
  }

  it('refuses an account that does not exist rather than creating one', () => {
    // Defect caught: a typo in --account minting a home directory and an
    // authorized_keys file for a login nobody made, with a key in it.
    const r = runPreflight('no-such-account-here');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not exist on this host/);
    expect(r.stderr).toMatch(/never creates one/);
    // The same check lets a real account through.
    expect(runPreflight(spawnSync('id', ['-un'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim()).status).toBe(0);
  });

  // ── the two invariants the text assertions only claimed to make ───────────

  it('refuses a run in which a second key moved as well as the subject', () => {
    // The check an eyeball never makes. A write that added somebody else's key
    // alongside the intended one satisfies every other assertion in the body:
    // the subject is present, the mode and owner are right, and no pre-existing
    // key is missing. Only the count catches it.
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n`,
      subject: VALID_KEY,
      write: 'adds-a-second-key',
    });
    expect(r.status).toBe(1);
    // The refusals go to stderr; the OK lines are the ones on stdout.
    expect(r.stderr).toMatch(/FAIL expected 2 key\(s\) after this change, found 3/);
    expect(r.stdout).toMatch(/authorize_failed/);
    expect(r.stdout).not.toMatch(/exactly one changed/);
    expect(r.afterFingerprints).toHaveLength(3);
  });

  it('refuses a run in which a pre-existing key vanished', () => {
    // A count alone is satisfied by a swap: one key lost, one gained. This is
    // the failure that reports success and locks an unrelated operator out.
    const survivor = fingerprintOf(THIRD_KEY);
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n${keyLine(SECOND_KEY)}\n`,
      subject: VALID_KEY,
      write: 'drops-a-survivor',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`FAIL a pre-existing key is gone: ${survivor}`);
    expect(r.stdout).not.toMatch(/every other key that was here is still here/);
    expect(r.afterFingerprints).not.toContain(survivor);
  });

  // ── the ordinary paths, proved by what is in the file afterwards ──────────

  it('authorizes the key and leaves every other one where it was', () => {
    const before = [keyLine(THIRD_KEY), keyLine(SECOND_KEY)];
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${before.join('\n')}\n`,
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/All checks passed/);
    expect(r.afterFingerprints).toEqual([
      fingerprintOf(THIRD_KEY),
      fingerprintOf(SECOND_KEY),
      fingerprintOf(VALID_KEY),
    ]);
    // Appended, not rebuilt: the earlier lines are unchanged byte for byte.
    expect(r.after.startsWith(`${before.join('\n')}\n`)).toBe(true);
  });

  it('does not fuse two keys into one line when the file has no trailing newline', () => {
    // Without the newline guard the new key is concatenated onto the last
    // existing line, producing one entry that parses as neither key: two
    // people's access lost by one append.
    const r = runCore({
      mode: 'add',
      authorizedKeys: keyLine(THIRD_KEY), // deliberately unterminated
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    expect(r.afterFingerprints).toEqual([fingerprintOf(THIRD_KEY), fingerprintOf(VALID_KEY)]);
  });

  it('adds nothing on a second run', () => {
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n${keyLine(VALID_KEY)}\n`,
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(r.afterFingerprints).toEqual([fingerprintOf(THIRD_KEY), fingerprintOf(VALID_KEY)]);
  });

  it('recognises the same key under a different comment as already authorized', () => {
    // The comment is not part of the credential. Text comparison would install
    // a duplicate.
    const stored = withComment(keyLine(VALID_KEY), 'robin@laptop');
    const r = runCore({ mode: 'add', authorizedKeys: `${stored}\n`, subject: VALID_KEY });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(r.afterFingerprints).toEqual([fingerprintOf(VALID_KEY)]);
  });

  it('recognises the same key behind an options prefix as already authorized', () => {
    const stored = withOptions(keyLine(VALID_KEY));
    const r = runCore({ mode: 'add', authorizedKeys: `${stored}\n`, subject: VALID_KEY });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(r.after.trim()).toBe(stored);
  });

  it('withdraws the key when the stored line is spelled differently', () => {
    // A removal has to find the credential however it was written, or the key
    // stays behind while the run reports it withdrawn.
    const stored = withOptions(withComment(keyLine(VALID_KEY), 'pasted-by-hand'));
    const r = runCore({
      mode: 'remove',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n${stored}\n`,
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/OK   key withdrawn/);
    expect(r.afterFingerprints).toEqual([fingerprintOf(THIRD_KEY)]);
  });

  it('keeps comments and blank lines through a withdrawal', () => {
    // They may be somebody's note about whose key follows, and losing them
    // makes the file harder to read every time afterwards.
    const r = runCore({
      mode: 'remove',
      authorizedKeys:
        `# Casey, workstation\n${keyLine(THIRD_KEY)}\n\n# Robin, bootstrap loan\n${keyLine(VALID_KEY)}\n`,
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    expect(r.after).toBe(`# Casey, workstation\n${keyLine(THIRD_KEY)}\n\n# Robin, bootstrap loan\n`);
    expect(r.afterFingerprints).toEqual([fingerprintOf(THIRD_KEY)]);
  });

  it('changes nothing when asked to withdraw a key that is not there', () => {
    const original = `${keyLine(THIRD_KEY)}\n`;
    const r = runCore({ mode: 'remove', authorizedKeys: original, subject: VALID_KEY });
    // A status of its own, so the caller cannot take it for a withdrawal.
    expect(r.status).toBe(4);
    expect(r.stdout).toMatch(/nothing to remove/);
    expect(r.after).toBe(original);
  });

  it.each([
    ['listed once', () => `# the only way in\n${keyLine(VALID_KEY)}\n`],
    ['listed twice', () => `${keyLine(VALID_KEY)}\n${withComment(keyLine(VALID_KEY), 'old-laptop')}\n`],
  ])('refuses to remove the only key the account has, %s, and writes nothing', (_label, stored) => {
    // Defect caught: the last administrator withdrawn from the shared account,
    // so nobody can log in to it and the run reports success. Two lines holding
    // one key are still one way in.
    const original = stored();
    const r = runCore({ mode: 'remove', authorizedKeys: original, subject: VALID_KEY });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is the only key .* authorizes/);
    expect(r.stderr).toMatch(/Authorize the replacement key first/);
    expect(r.after).toBe(original);
    expect(r.sshDirMode.toString(8), 'the directory was touched').toBe('755');
  });

  it('withdraws every line holding the key when it is listed twice, and says so truthfully', () => {
    // Defect caught: a complete withdrawal reported as a failure that lost
    // somebody else's key, because the count was expected to fall by one.
    const r = runCore({
      mode: 'remove',
      authorizedKeys: `${keyLine(VALID_KEY)}\n${keyLine(THIRD_KEY)}\n${withComment(keyLine(VALID_KEY), 'old-laptop')}\n`,
      subject: VALID_KEY,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.afterFingerprints).toEqual([fingerprintOf(THIRD_KEY)]);
    expect(r.stdout).toMatch(/1 key\(s\) authorized; exactly 2 lines removed/);
    expect(r.stdout).not.toMatch(/exactly one changed/);
  });

  it('still refuses a withdrawal that took somebody else\'s key along with a twice-listed one', () => {
    const r = runCore({
      mode: 'remove',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n${keyLine(VALID_KEY)}\n${keyLine(SECOND_KEY)}\n${keyLine(VALID_KEY)}\n`,
      subject: VALID_KEY,
      write: 'drops-a-survivor',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAIL expected 2 key\(s\) after this change, found 1/);
    expect(r.stderr).toContain(`FAIL a pre-existing key is gone: ${fingerprintOf(THIRD_KEY)}`);
  });

  it('leaves the file and its directory at the modes sshd requires', () => {
    // sshd silently ignores a group- or world-writable authorized_keys, or one
    // inside a directory others can write, with nothing in the client output
    // to say so. The directory starts at 755 here, so only the body's own step
    // brings it to 700.
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n`,
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/is 600 and owned by/);
    expect(r.sshDirMode.toString(8)).toBe('700');
  });

  it('refuses a write that left the file at a mode sshd ignores', () => {
    // Defect caught: a write that landed the key at 644. sshd silently ignores
    // a group- or world-readable authorized_keys, so the key is there and the
    // operator still cannot log in, with nothing in their client output to say why.
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n`,
      subject: VALID_KEY,
      write: 'wrong-mode',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is 644 owned by .*; sshd will ignore it/);
    expect(r.stdout).toMatch(/authorize_failed/);
  });

  it('leaves the file untouched and its temp copies destroyed when interrupted mid-write', () => {
    // Defect caught: a ctrl-c during the privileged write leaving a root-owned
    // copy of every key on the host in a temp directory, or a half-written file.
    const original = `${keyLine(THIRD_KEY)}\n`;
    const r = runCore({
      mode: 'add',
      authorizedKeys: original,
      subject: VALID_KEY,
      write: 'interrupted',
    });
    expect(r.status).toBe(130);
    expect(r.after).toBe(original);
    const leftovers = readdirSync(join(WORK_DIR, `core-${caseCounter}`)).filter((name) =>
      name.startsWith('tmp.'),
    );
    expect(leftovers).toEqual([]);
  });

  it('destroys its temp files and still reports a successful run as successful', () => {
    // Under set -e the exit status of an EXIT trap's last command replaces the
    // script's own. Temp files here are destroyed as soon as they are consumed,
    // so the final loop pass routinely tests one that is already gone; a
    // cleanup ending on that false test turns every successful run into a
    // failure, and the caller, reading a failed pipe, aborts before printing
    // what the operator does next — including the reminder to withdraw the
    // bootstrap key.
    const r = runCore({
      mode: 'add',
      authorizedKeys: `${keyLine(THIRD_KEY)}\n`,
      subject: VALID_KEY,
    });
    expect(r.status).toBe(0);
    const leftovers = readdirSync(join(WORK_DIR, `core-${caseCounter}`)).filter((name) =>
      name.startsWith('tmp.'),
    );
    expect(leftovers).toEqual([]);
  });
});
