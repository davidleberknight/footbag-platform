/**
 * Restarting the application stack on a deployed host, and proving it came back.
 *
 * A restart is proved by the site answering afterwards, not by a command having
 * run. What these pin: the
 * root-side body judges the restart on the outcome (unit active, every container
 * running and healthy, readiness answering) rather than on systemctl's exit
 * status; and the operator half refuses a missing or unknown target, a host that
 * records another environment, and an unconfirmed production restart, each
 * before anything is restarted.
 *
 * The root-side body runs here with the host's tools stubbed, as its tests seam
 * allows; the operator half runs against a stand-in ssh.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';

const REMOTE_HALF = join(process.cwd(), 'scripts/internal/restart-host-remote.sh');
const OPERATOR_SCRIPT = join(process.cwd(), 'scripts/restart-host.sh');
const READINESS_LIB = join(process.cwd(), 'scripts/lib/stack-readiness-remote.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');

let workDir: string;
let binDir: string;
let envPath: string;
let callLog: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-restart-'));
  binDir = join(workDir, 'bin');
  mkdirSync(binDir);
  envPath = join(workDir, 'env');
  writeFileSync(envPath, 'FOOTBAG_ENV=test\n');
  callLog = join(workDir, 'calls.log');

  // systemctl records every call and reports the unit active unless told not to.
  writeFileSync(join(binDir, 'systemctl'), [
    '#!/usr/bin/env bash',
    `echo "systemctl $*" >> ${JSON.stringify(callLog)}`,
    'if [[ "$1" == "is-active" ]]; then exit "${UNIT_ACTIVE_EXIT:-0}"; fi',
    'if [[ "$1" == "restart" ]]; then exit "${RESTART_EXIT:-0}"; fi',
    'exit 0',
  ].join('\n'));
  // docker answers `compose ps` with CONTAINERS (one "service state health" per
  // line) and `compose exec ... health/ready` with READY_EXIT.
  writeFileSync(join(binDir, 'docker'), [
    '#!/usr/bin/env bash',
    `echo "docker $*" >> ${JSON.stringify(callLog)}`,
    'case "$*" in',
    '  *" ps "*) printf "%b" "${CONTAINERS-web running healthy\\nworker running \\nnginx running healthy\\n}"; exit 0 ;;',
    '  *health/ready*) exit "${READY_EXIT:-0}" ;;',
    'esac',
    'exit 0',
  ].join('\n'));
  chmodSync(join(binDir, 'systemctl'), 0o755);
  chmodSync(join(binDir, 'docker'), 0o755);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/**
 * The root-side body as the host receives it: the report library, the shared
 * readiness library, then the half, on bash's standard input. A bound of zero
 * gives a stack that is not ready a single poll.
 */
function runRemote(extraEnv: NodeJS.ProcessEnv = {}): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('bash', [], {
    input: readFileSync(REPORT_LIB, 'utf8') + readFileSync(READINESS_LIB, 'utf8') + readFileSync(REMOTE_HALF, 'utf8'),
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ENV_PATH: envPath,
      READINESS_BOUND_SECS: '0',
      ...extraEnv,
    },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function calls(): string {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
}

describe('the root-side restart', () => {
  it('restarts the service and reports success once every check holds', () => {
    const res = runRemote();
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toContain('systemctl restart footbag');
    expect(calls()).toContain('health/ready');
    expect(res.stdout).toContain('readiness answering');
  });

  // Each row is one way a restart can look done while the site is not serving:
  // the unit is not active, a container is still starting or has gone
  // unhealthy, a container is not running at all, compose reports nothing, or
  // the application never becomes ready. A check that passed any of these would
  // tell an operator the site was back when visitors were seeing errors.
  it.each([
    ['the unit is not active', { UNIT_ACTIVE_EXIT: '3' }],
    ['a container is still starting', { CONTAINERS: 'web running starting\\nworker running \\n' }],
    ['a container is unhealthy', { CONTAINERS: 'web running unhealthy\\n' }],
    ['a container has exited', { CONTAINERS: 'web running healthy\\nworker exited \\n' }],
    ['compose reports no containers', { CONTAINERS: '' }],
    ['readiness never answers', { READY_EXIT: '1' }],
  ])('fails, with the container state attached, when %s', (_label, env) => {
    const res = runRemote(env);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('did not come back healthy');
    expect(calls()).toContain('docker compose --env-file');
    // Defect caught: a restart that failed leaves Docker restarting a broken
    // container without limit, holding the host's CPU and memory while the
    // site is down anyway; stopped, not removed, so its log stays readable.
    expect(calls()).toMatch(/docker compose .* stop --timeout 30/);
    expect(calls()).not.toMatch(/docker compose .* down\b/);
    // Defect caught: the failure printed mid-stream but never reaching the
    // operator's closing report.
    expect(res.stderr).toMatch(/---FOOTBAG-PROBLEM--- ERROR the stack did not come back healthy/);
  });

  it('stops the stack when the restart itself fails, rather than ending with containers left restarting', () => {
    // Defect caught: systemctl reporting the restart failed after compose had
    // already started some containers, and the half ending there under errexit,
    // so Docker restarts them without limit and the report names nothing.
    const res = runRemote({ RESTART_EXIT: '1' });
    expect(res.status).toBe(1);
    expect(calls()).toMatch(/docker compose .* stop --timeout 30/);
    expect(res.stderr).toMatch(/---FOOTBAG-PROBLEM--- ERROR systemctl restart footbag failed/);
  });

  it('stops nothing when the restart comes back healthy', () => {
    // The sibling of the failure cases: a healthy restart must not stop the stack.
    runRemote();
    expect(calls()).not.toMatch(/ stop --timeout/);
  });

  it('refuses without the host env file rather than restarting blind', () => {
    const res = runRemote({ ENV_PATH: join(workDir, 'absent-env') });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not readable');
    expect(calls()).not.toContain('systemctl restart');
  });
});

describe('the operator-facing restart', () => {
  /** A stand-in ssh: answers the alias lookup and the identity question, and
   *  records any other session's stdin, so a case can tell whether the restart
   *  body was ever sent. */
  function standInHost(recorded?: string): { env: NodeJS.ProcessEnv; sessions: string } {
    const stubDir = join(workDir, 'host-bin');
    mkdirSync(stubDir, { recursive: true });
    const sessions = join(workDir, 'sessions.log');
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(recorded),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.30\\nuser footbag\\n"; exit 0; fi',
      'done',
      `printf '%s\\n' "\${@: -1}" >> "${sessions}.commands"`,
      `cat >> "${sessions}"`,
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    const pin = join(workDir, 'pin');
    writeFileSync(pin, '[203.0.113.30]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
    return {
      env: { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}`, FOOTBAG_KNOWN_HOSTS: pin },
      sessions,
    };
  }

  /**
   * No terminal. Staging's password is its file's line on stdin; production's
   * is handed on by a calling run, piped with the marker on the one call, as a
   * parent such as rotate-jwt-signing-key.sh sends it. Node's own stdin for a
   * child is a socket, so bash makes the pipe.
   */
  function runOperator(args: string[], env: NodeJS.ProcessEnv = process.env) {
    const handOn = args.includes('production');
    const res = spawnSync('setsid', handOn
      ? ['bash', '-c', 'printf "%s\\n" fixture-sudo-password | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$@"', '_', OPERATOR_SCRIPT, ...args]
      : ['bash', OPERATOR_SCRIPT, ...args], {
      encoding: 'utf8',
      ...(handOn ? {} : { input: 'fixture-sudo-password\n' }),
      env,
      ...SPAWN_GUARD,
    });
    return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  it('refuses a missing or unknown target before reaching any host', () => {
    // There is no default host: a restart that picked one would bounce the
    // environment the operator did not mean.
    const { env, sessions } = standInHost();
    for (const args of [[], ['--target', 'prod']]) {
      const res = runOperator(args, env);
      expect(res.status, args.join(' ')).toBe(2);
      expect(res.stderr).toContain('restart-host: --target must be production or staging');
    }
    expect(existsSync(sessions)).toBe(false);
  });

  it('restarts staging without a prompt, sending the restart body to the host', () => {
    const { env, sessions } = standInHost();
    const res = runOperator(['--target', 'staging'], env);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(sessions, 'utf8')).toContain('systemctl restart footbag');
  });

  it('sends the shared readiness wait ahead of the body, and bounds the session at twice its wait', () => {
    // Defect caught: the body sent without the library that defines its wait,
    // so on the host the wait is a missing command and every restart reports
    // failure; or a session with no bound of its own, which a host that stops
    // answering mid-wait holds open indefinitely.
    const { env, sessions } = standInHost();
    expect(runOperator(['--target', 'staging'], env).status).toBe(0);
    const body = readFileSync(sessions, 'utf8');
    expect(body.indexOf('stack_wait_ready() {')).toBeGreaterThan(-1);
    expect(body.indexOf('stack_wait_ready() {')).toBeLessThan(body.indexOf('systemctl restart footbag'));
    const bound = spawnSync('bash', ['-c', `source ${JSON.stringify(READINESS_LIB)}; echo "$READINESS_BOUND_SECS"`], {
      encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, ...SPAWN_GUARD,
    }).stdout.trim();
    const restartCommand = readFileSync(`${sessions}.commands`, 'utf8').split('\n').find((c) => c.includes('sudo')) ?? '';
    expect(restartCommand).toBe(`sudo -k -S -p "" timeout ${2 * Number(bound)} bash`);
  });

  it('refuses a production restart nobody confirmed at a terminal, sending nothing', () => {
    // Defect caught: production bounced from a script or an agent session with
    // no person at a terminal. The confirmation is read from the terminal, so a
    // run with none attached is refused before the restart body is sent.
    const { env, sessions } = standInHost();
    const res = runOperator(['--target', 'production'], env);
    expect(res.status).toBe(1);
    // The password was handed on, so the refusal is the confirmation's own.
    expect(res.stderr).toContain('credential: handed on by the calling run');
    expect(res.stderr).toContain('not confirmed');
    expect(existsSync(sessions) ? readFileSync(sessions, 'utf8') : '').not.toContain('systemctl restart');
  });

  it('refuses a host that records another environment before restarting anything', () => {
    // Defect caught: an ssh config pointing the staging alias at production
    // would restart the live site under a staging label.
    const { env, sessions } = standInHost('production');
    const res = runOperator(['--target', 'staging'], env);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/records FOOTBAG_ENV=production, but this run is --target staging/);
    expect(existsSync(sessions) ? readFileSync(sessions, 'utf8') : '').not.toContain('systemctl restart');
  });
});
