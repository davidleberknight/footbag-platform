/**
 * scripts/host-diagnostics.sh — running the host diagnostics from a workstation.
 *
 * The deploy ships only the scripts the host itself invokes, so a copy of the
 * diagnostics on a host is as old as whoever put it there, and a hand-typed ssh
 * carries none of the host-key pinning. This script sends the current
 * diagnostics over the pinned connection on every run, streamed into one root
 * shell, writing nothing to the host.
 *
 * What is pinned here is the refusal surface, the wire and the report: the one
 * session the script opens is driven against a stand-in host that records what
 * it was sent and answers with what a host half would print, so the password's
 * place in the stream, the body it carries, the quoting of the pass-through
 * arguments and how the host's problems reach the closing report come from a
 * real run. No host is reached.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { connectingAs, SHARED_ACCOUNT, NAMED_ACCOUNT } from '../fixtures/sshConfigStub';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
// skip-fails-in-ci: HAS_SETSID is requireToolInCI('setsid'), which throws on the runner when setsid is missing.
import {
  HAS_SETSID, HANDED_ON_NOTE, PRODUCTION_PROMPT, detachedRun, handedOnRun,
} from '../fixtures/productionPasswordHandoff';

const SCRIPT = join(process.cwd(), 'scripts/host-diagnostics.sh');

let fakeHome: string;

function runEnv(extraEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: fakeHome,
    FOOTBAG_KNOWN_HOSTS: join(fakeHome, 'AWS', 'footbag_known_hosts'),
    // The stand-in ssh answers the one question the credential rule asks: the
    // developer's own ~/.ssh/config would otherwise decide the verdict here.
    ...connectingAs(SHARED_ACCOUNT, fakeHome),
    ...extraEnv,
  };
}

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: runEnv(extraEnv),
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/**
 * `who` is the account the alias connects as, not a file name: the rule derives
 * the name, so a fixture that named the file directly could not catch the rule
 * getting it wrong.
 */
function writeCredential(
  target: 'staging' | 'production',
  contents: string,
  who: 'shared' | 'named' = 'shared',
): void {
  mkdirSync(join(fakeHome, 'AWS'), { recursive: true });
  const pair = who === 'shared' ? 'AWS_OPERATOR' : 'DEV_TESTER_HOST';
  const name = target === 'production' ? `${pair}_PRODUCTION.txt` : `${pair}.txt`;
  const path = join(fakeHome, 'AWS', name);
  writeFileSync(path, contents, 'utf-8');
  chmodSync(path, 0o600);
}

function writePin(): void {
  mkdirSync(join(fakeHome, 'AWS'), { recursive: true });
  const pin = join(fakeHome, 'AWS', 'footbag_known_hosts');
  writeFileSync(pin, '203.0.113.10 ssh-ed25519 AAAATESTKEY\n', 'utf-8');
  chmodSync(pin, 0o600);
}

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'footbag-test-hostdiag-'));
  connectingAs(SHARED_ACCOUNT, fakeHome);
});

afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('host-diagnostics.sh — argument guards', () => {
  it('requires a target rather than defaulting to one', () => {
    // Which host a diagnostic describes is never inherited from ambient state:
    // reading production's state while believing it is staging's is the whole
    // failure this prevents.
    const r = run([]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--target is required \('staging' or 'production'\)/);
    expect(r.stderr).toMatch(/deliberately no default/);
  });

  it('refuses a target that is neither environment', () => {
    const r = run(['--target', 'prod']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/must be 'staging' or 'production'/);
  });

  it('refuses an unknown flag rather than ignoring it', () => {
    const r = run(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown flag '--nope'");
  });

  it('takes a subcommand as a positional, so it can be passed through', () => {
    // Anything after the flags belongs to the diagnostics script, not to this
    // wrapper, and must not be mistaken for an unknown flag.
    writeCredential('staging', 'pw\n');
    const r = run(['--target', 'staging', 'host-access']);
    expect(r.stderr).not.toMatch(/unknown flag/);
  });
});

describe('host-diagnostics.sh — what it refuses before connecting', () => {
  it('refuses without the operator credential file', () => {
    // The diagnostics use sudo on the host, so they need the sudo password of
    // whatever account the alias connects as.
    writePin();
    const r = run(['--target', 'staging']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/AWS_OPERATOR\.txt is missing or unreadable/);
  });

  it('reads the personal file, not the shared one, when the alias connects as a person', () => {
    // The failure this prevents is quiet: connecting as a named account and
    // piping the shared account's password succeeds at the connection and fails
    // at sudo, on the host, which reads as a broken account and is not one.
    writePin();
    writeCredential('staging', 'pw\n', 'shared');
    const r = run(['--target', 'staging'], { FAKE_SSH_USER: NAMED_ACCOUNT });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/DEV_TESTER_HOST\.txt is missing or unreadable/);
    expect(r.stderr).toMatch(/Nothing else is read in its place/);
  });

  it('refuses a credential file anything else on the machine can read', () => {
    writePin();
    writeCredential('staging', 'pw\n');
    chmodSync(join(fakeHome, 'AWS', 'AWS_OPERATOR.txt'), 0o644);
    const r = run(['--target', 'staging']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/must be 600 or 400/);
    expect(r.stderr).toMatch(/Rotate the password/);
  });

  it('refuses on an empty credential file rather than sending a blank password', () => {
    writePin();
    writeCredential('staging', '\n');
    const r = run(['--target', 'staging']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/first line of .* is empty/);
  });

  it('refuses without the pinned host-key file, as the deploy does', () => {
    // The same refusal for the same reason: the sudo password goes out as line
    // one of the stream, so a connection to an unverified host would hand it
    // over before anything about that host had been checked.
    writeCredential('staging', 'pw\n');
    const r = run(['--target', 'staging']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/pinned host-key file not found/);
  });

  it.skipIf(!HAS_SETSID)('refuses production with no terminal and nothing handed on, reading no file', () => {
    // Defect caught: a production diagnostic run by a scheduled job, or by an
    // old `< credential-file` invocation, quietly going ahead on staging's file
    // or on whatever stdin carried, rather than on a password a person typed.
    writePin();
    writeCredential('staging', 'pw\n');
    const r = detachedRun(['bash', SCRIPT, '--target', 'production'], runEnv(), 'pw\n');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(r.stderr).not.toContain(PRODUCTION_PROMPT);
  });
});

describe('host-diagnostics.sh — the shape of the run', () => {
  const PASSWORD = 'fixture-sudo-password';
  const DIAGNOSTICS = readFileSync(join(process.cwd(), 'scripts/internal/host-diagnostics-remote.sh'), 'utf-8');
  const REPORT_LIB = readFileSync(join(process.cwd(), 'scripts/lib/closing-report-remote.sh'), 'utf-8');
  const REDACT_LIB = readFileSync(join(process.cwd(), 'scripts/lib/log-redaction-remote.sh'), 'utf-8');

  /**
   * A stand-in host that records the one session the script opens: its argv
   * and the stream it is sent. It answers the configuration query and the
   * identity question first, as every host does, and an `scp` beside it
   * records that it was reached at all. `said` is what the session prints on
   * stderr, as a host half reporting a problem would.
   */
  function recordingHost(
    sessionExit = 0,
    said = '',
  ): { argv: string; stream: string; scp: string; env: NodeJS.ProcessEnv } {
    const bin = join(fakeHome, 'recordbin');
    mkdirSync(bin, { recursive: true });
    const argv = join(fakeHome, 'session-argv.txt');
    const stream = join(fakeHome, 'session-stream.txt');
    const scp = join(fakeHome, 'scp-reached.txt');
    writeFileSync(join(bin, 'ssh'), [
      '#!/usr/bin/env bash',
      'if [[ "${1:-}" == "-G" ]]; then',
      '  printf "user footbag\\nhostname 203.0.113.10\\nport 2222\\n"; exit 0',
      'fi',
      hostIdentityAnswer(),
      `printf '%s\\n' "$@" > "${argv}"`,
      `cat > "${stream}"`,
      ...(said ? [`printf '%s\\n' ${JSON.stringify(said)} >&2`] : []),
      `exit ${sessionExit}`,
    ].join('\n'), 'utf-8');
    chmodSync(join(bin, 'ssh'), 0o755);
    writeFileSync(join(bin, 'scp'), `#!/usr/bin/env bash\necho "$*" > "${scp}"\nexit 1\n`, 'utf-8');
    chmodSync(join(bin, 'scp'), 0o755);
    return { argv, stream, scp, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } };
  }

  it('streams the password as line one, then the reporting functions, then the diagnostics body, uploading nothing', () => {
    // Defect caught: the password reaching the host in argv, where every process
    // on the workstation can read it; the body uploaded as a file, which leaves a
    // copy for the next run to read stale; or the body sent without the
    // reporting functions ahead of it, so the host refuses to run it. The stream
    // is the only carrier, so it is read back whole.
    writePin();
    writeCredential('staging', `${PASSWORD}\n`);
    const host = recordingHost();
    const r = run(['--target', 'staging'], host.env);
    expect(r.status, r.stderr).toBe(0);
    const argv = readFileSync(host.argv, 'utf-8');
    expect(argv).not.toContain(PASSWORD);
    expect(argv).toMatch(/sudo -k -S -p '' bash -s\n$/);
    expect(readFileSync(host.stream, 'utf-8')).toBe(`${PASSWORD}\nset --\n${REPORT_LIB}${REDACT_LIB}${DIAGNOSTICS}`);
    expect(existsSync(host.scp)).toBe(false);
  });

  it('sends the password from a credential file whose only line has no trailing newline', () => {
    // Defect caught: a file saved without a final newline (as many editors and
    // a plain printf leave it) read as empty, so the run refuses a correct
    // password, telling the operator its first line is blank.
    writePin();
    writeCredential('staging', PASSWORD);
    const host = recordingHost();
    const r = run(['--target', 'staging'], host.env);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/first line of .* is empty/);
    expect(readFileSync(host.stream, 'utf-8').split('\n')[0]).toBe(PASSWORD);
  });

  it.skipIf(!HAS_SETSID)('sends production the password a calling run handed on, asking nothing', () => {
    // Defect caught: a diagnostic run by another production script (the origin
    // fence, the email bounce read, the readiness sitting) asking the operator
    // for the password a second time, refusing because its output is captured,
    // or sending the host something other than the password it was handed.
    writePin();
    const host = recordingHost();
    const r = handedOnRun(['bash', SCRIPT, '--target', 'production'], PASSWORD, runEnv(host.env));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(HANDED_ON_NOTE);
    expect(r.stderr).not.toContain(PRODUCTION_PROMPT);
    expect(readFileSync(host.argv, 'utf-8')).not.toContain(PASSWORD);
    expect(readFileSync(host.stream, 'utf-8').split('\n')[0]).toBe(PASSWORD);
  });

  it('reports the host session failing as its own failure', () => {
    // Defect caught: a sudo refusal or a diagnostics failure on the host read as
    // a clean run, because the wrapper exits 0 whatever the session returned.
    writePin();
    writeCredential('staging', `${PASSWORD}\n`);
    const host = recordingHost(1);
    const r = run(['--target', 'staging'], host.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Errors \(1\):\n.*diagnostics on footbag-staging: exit 1/);
    expect(r.stderr).toMatch(/VERDICT: FAILED/);
  });

  it('keeps an unreachable host as ssh reported it, so a caller can wait for one', () => {
    // Defect caught: ssh's 255 for a host that does not answer yet folded into
    // a 1, so a caller waiting for a host to finish booting gives up on the
    // first try.
    writePin();
    writeCredential('staging', `${PASSWORD}\n`);
    const host = recordingHost(255);
    const r = run(['--target', 'staging', 'status'], host.env);
    expect(r.status).toBe(255);
    expect(r.stderr).not.toMatch(/the run stopped before the end/);
  });

  it('lists a problem the host marked in its closing report, and fails', () => {
    // Defect caught: the diagnostics meet a failure on the host (nginx refusing
    // its own configuration, say), print it mid-stream, and the run ends on a
    // report that does not name it, so the operator reading the end reads a
    // clean host.
    writePin();
    writeCredential('staging', `${PASSWORD}\n`);
    const host = recordingHost(1, '---FOOTBAG-PROBLEM--- ERROR nginx-test: nginx -t: exit 1: emerg in nginx.conf');
    const r = run(['--target', 'staging', 'nginx-test'], host.env);
    expect(r.status).toBe(1);
    const report = r.stderr.slice(r.stderr.lastIndexOf('Errors ('));
    expect(report, r.stderr).toMatch(/nginx-test: nginx -t: exit 1: emerg in nginx\.conf/);
  });

  it('closes a not-proved answer as not proved, with its exit and no error', () => {
    // Defect caught: a check's "not proved" (exit 3) listed as an error, so a
    // caller branching on 3 to read again meets a failed run instead, or exit 3
    // swallowed into 1, so the caller cannot tell an answer from a fault.
    writePin();
    writeCredential('staging', `${PASSWORD}\n`);
    const host = recordingHost(3);
    const r = run(['--target', 'staging', 'ses-bounces', '--since', '2026-01-01T00:00:00Z'], host.env);
    expect(r.status).toBe(3);
    expect(r.stderr).not.toMatch(/Errors \(/);
    expect(r.stderr).toMatch(/NOT PROVED/);
  });

  it('sends pass-through arguments on the stream, never on the host command line, unsplit', () => {
    // Defect caught: an operator argument (a member's email, an id) placed on the
    // remote command line, where any process on the host can read it from the
    // process table; or an argument carrying a space arriving as two, so the
    // diagnostics run a different subcommand from the one the operator typed.
    writePin();
    writeCredential('staging', `${PASSWORD}\n`);
    const host = recordingHost();
    const r = run(['--target', 'staging', 'member', 'someone@example.com', 'two words'], host.env);
    expect(r.status, r.stderr).toBe(0);
    const argv = readFileSync(host.argv, 'utf-8');
    expect(argv).not.toContain('someone@example.com');
    expect(argv).not.toContain('two');
    const setLine = readFileSync(host.stream, 'utf-8').split('\n')[1] ?? '';
    expect(setLine.startsWith('set -- ')).toBe(true);
    // The quoting round-trips: a shell reading that line sees the three
    // arguments the operator gave, not four.
    const parsed = spawnSync('bash', ['-c', `${setLine}; printf '%s\\n' "$@"`], {
      encoding: 'utf-8', ...SPAWN_GUARD,
    });
    expect(parsed.stdout).toBe('member\nsomeone@example.com\ntwo words\n');
  });
});
