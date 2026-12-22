/**
 * The origin-failure rehearsal: stop the app on the host, prove the edge serves
 * the maintenance page with a 503, and start the app again whatever was found.
 *
 * The state worth pinning is the one a hand run leaves behind: the site down to
 * the public because the start was never sent. So the run is driven end to end
 * against stand-ins whose answers follow from what the run actually did: the
 * stand-in ssh runs each body it is sent against a stand-in systemctl, which
 * records whether the service is stopped, and the stand-in fetch answers from
 * that same record, the way the edge answers from whether the origin is up.
 *
 * Every refusal sits beside the full staging run, where the same guard lets a
 * valid run through. The stop body also runs alone, with systemctl stubbed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const OPERATOR_SCRIPT = join(process.cwd(), 'scripts/rehearse-origin-failure.sh');
const STOP_HALF = join(process.cwd(), 'scripts/internal/origin-failure-stop-remote.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const LOCK_LIB = join(process.cwd(), 'scripts/lib/host-db-lock-remote.sh');
const PAGE = join(process.cwd(), 'terraform/production/maintenance-page/maintenance.html');
const PASSWORD = 'fixture-sudo-password';

let workDir: string;
let hostBin: string;
let clientBin: string;
let stateFile: string;
let callLog: string;
let invocations: string;
let commands: string;
let passwords: string;

beforeEach(() => {
  workDir = createScratchDir('origin-failure');
  hostBin = join(workDir, 'host-bin');
  clientBin = join(workDir, 'client-bin');
  mkdirSync(hostBin);
  mkdirSync(clientBin);
  stateFile = join(workDir, 'service-state');
  callLog = join(workDir, 'systemctl.log');
  invocations = join(workDir, 'ssh-invocations.log');
  commands = join(workDir, 'ssh-commands.log');
  passwords = join(workDir, 'ssh-passwords.log');
  writeFileSync(stateFile, 'running\n');
  writeFileSync(join(workDir, 'env'), 'FOOTBAG_ENV=staging\n');

  // The host's systemctl: stop and restart move the recorded state (running
  // before the stop, stopped, restarted after the start), is-active reads it.
  // STOP_LEAVES_ACTIVE models a stop that did not take, STOP_EXIT a stop that
  // reports failure, RESTART_EXIT a start that fails.
  writeFileSync(join(hostBin, 'systemctl'), [
    '#!/usr/bin/env bash',
    `state=${JSON.stringify(stateFile)}`,
    `echo "systemctl $*" >> ${JSON.stringify(callLog)}`,
    'case "$1" in',
    '  stop) [[ -n "${STOP_LEAVES_ACTIVE:-}" ]] || echo stopped > "$state"; exit "${STOP_EXIT:-0}" ;;',
    '  restart) [[ "${RESTART_EXIT:-0}" == 0 ]] && echo restarted > "$state"; exit "${RESTART_EXIT:-0}" ;;',
    '  is-active) [[ "$(cat "$state")" != stopped ]] && exit 0; exit 3 ;;',
    'esac',
    'exit 0',
  ].join('\n'));
  // The host's docker: every container running and healthy, readiness answering.
  writeFileSync(join(hostBin, 'docker'), [
    '#!/usr/bin/env bash',
    'case "$*" in',
    '  *" ps "*) printf "web running healthy\\nworker running \\nnginx running healthy\\n"; exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'));

  // The stand-in ssh: answers the alias lookup and the identity question, and
  // for any other session records the command and the password line, then runs
  // the rest of the stream as the host would, against the host's stubs.
  // KILL_ON_STOP sends a terminate to the whole run once the stop has landed.
  // KILL_ON_START names a signal sent to the whole run in the first start
  // session, before the restart lands; a marker lets the next start through.
  // ORPHAN_HOLDS_LOCK models the interrupted session still at work on the
  // host: it keeps the operation lock until a later session waits for it, or
  // until the case ends. Two pipes carry the hand-over, so no case depends on
  // how fast anything ran.
  const startSent = JSON.stringify(join(workDir, 'start-interrupted'));
  const held = JSON.stringify(join(workDir, 'orphan-holds'));
  const letGo = JSON.stringify(letGoPipe());
  spawnSync('mkfifo', [join(workDir, 'orphan-holds'), letGoPipe()], SPAWN_GUARD);
  writeFileSync(join(workDir, 'orphan.sh'), [
    `echo 'app restart, process 4242, started 2026-12-08T10:00:00Z' > ${JSON.stringify(lockFile())}`,
    `exec 3<>${letGo}`,
    `echo held > ${held}`,
    'read -r _ <&3',
  ].join('\n'));
  // The host's flock: one asked to wait is what the orphan lets go for.
  writeFileSync(join(hostBin, 'flock'), [
    '#!/usr/bin/env bash',
    `[[ "$1" == -w ]] && echo go 1<>${letGo}`,
    'PATH="${PATH#*:}" exec flock "$@"',
  ].join('\n'));
  writeFileSync(join(clientBin, 'ssh'), [
    '#!/usr/bin/env bash',
    `echo "ssh $*" >> ${JSON.stringify(invocations)}`,
    hostIdentityAnswer(),
    'for a in "$@"; do',
    '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.30\\nuser footbag\\n"; exit 0; fi',
    'done',
    `printf '%s\\n' "\${@: -1}" >> ${JSON.stringify(commands)}`,
    `IFS= read -r pass; printf '%s\\n' "$pass" >> ${JSON.stringify(passwords)}`,
    `if [[ -n "\${KILL_ON_START:-}" && ! -e ${startSent} ]] && grep -q '^stopped' ${JSON.stringify(stateFile)}; then`,
    `  touch ${startSent}`,
    '  if [[ -n "${ORPHAN_HOLDS_LOCK:-}" ]]; then',
    `    setsid flock ${JSON.stringify(lockFile())} bash ${JSON.stringify(join(workDir, 'orphan.sh'))} </dev/null >/dev/null 2>&1 &`,
    `    read -r _ < ${held}`,
    '  fi',
    '  kill -s "$KILL_ON_START" 0; exit 255',
    'fi',
    `PATH=${JSON.stringify(hostBin)}:"$PATH" ENV_PATH=${JSON.stringify(join(workDir, 'env'))} HOST_DB_LOCK_FILE=${JSON.stringify(lockFile())} READINESS_BOUND_SECS=0 bash`,
    'rc=$?',
    `if [[ -n "\${KILL_ON_STOP:-}" ]] && grep -q '^stopped' ${JSON.stringify(stateFile)}; then kill -TERM 0; fi`,
    'exit "$rc"',
  ].join('\n'));

  // The edge, answering from the service state the way CloudFront answers from
  // whether the origin is up. By default the page's own URL answers 200 with
  // the page; every other path answers 503 with the page while the service is
  // stopped and 200 with the platform otherwise. A case changes single paths in
  // one state through EDGE_BEFORE_STOP, EDGE_WHILE_STOPPED or EDGE_AFTER_START:
  // space-separated `<path>=<status>=<body>` entries, the body being page,
  // xml (the storage service's error) or platform.
  writeFileSync(join(clientBin, 'curl'), [
    '#!/usr/bin/env bash',
    'url=""; want_status=0',
    'for a in "$@"; do',
    '  case "$a" in',
    '    https://*) url="$a" ;;',
    "    '%{http_code}') want_status=1 ;;",
    '  esac',
    'done',
    `state="$(cat ${JSON.stringify(stateFile)})"`,
    'case "$state" in',
    '  stopped) over="${EDGE_WHILE_STOPPED:-}" ;;',
    '  restarted) over="${EDGE_AFTER_START:-}" ;;',
    '  *) over="${EDGE_BEFORE_STOP:-}" ;;',
    'esac',
    'path="/${url#https://*/}"',
    'if [[ "$path" == /maintenance.html ]]; then status=200; body=page',
    'elif [[ "$state" == stopped ]]; then status=503; body=page',
    'else status=200; body=platform; fi',
    'for e in $over; do',
    '  if [[ "${e%%=*}" == "$path" ]]; then rest="${e#*=}"; status="${rest%%=*}"; body="${rest#*=}"; fi',
    'done',
    '(( want_status )) && { printf "%s" "$status"; exit 0; }',
    'case "$body" in',
    `  page) cat ${JSON.stringify(PAGE)} ;;`,
    "  xml) printf '<Error><Code>AccessDenied</Code></Error>' ;;",
    "  *) printf '<html>the platform</html>' ;;",
    'esac',
  ].join('\n'));
  for (const f of [join(hostBin, 'systemctl'), join(hostBin, 'docker'), join(hostBin, 'flock'),join(clientBin, 'ssh'), join(clientBin, 'curl')]) {
    chmodSync(f, 0o755);
  }
});

afterEach(() => {
  // Ends an orphan a case left holding the lock; harmless when there is none.
  spawnSync('bash', ['-c', 'echo go 1<>"$1"', '_', letGoPipe()], SPAWN_GUARD);
  removeScratch(workDir);
});

/** What the stand-in orphan session reads before it lets the host go. */
function letGoPipe(): string {
  return join(workDir, 'orphan-let-go');
}

function read(p: string): string {
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

/** The stand-in host's database operation lock, inside the case's own directory. */
function lockFile(): string {
  return join(workDir, 'db-operation.lock');
}

/** Runs `work` while another operation holds the stand-in host's lock. */
async function whileRestoreHoldsHost(work: () => void): Promise<void> {
  writeFileSync(lockFile(), 'database restore, process 4242, started 2026-12-08T10:00:00Z\n');
  const holder = spawn('flock', ['-n', '--no-fork', lockFile(), '-c', 'echo held; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => resolve());
      holder.once('exit', (code) => reject(new Error(`the holder ended (${code}) before taking the lock`)));
    });
    work();
  } finally {
    holder.kill('SIGKILL');
  }
}

/**
 * The operator half, with no terminal: staging's password is line one of
 * stdin. The polls succeed on their first answer in a passing run, so the bound
 * sits well above that; a case expecting the bound to run out sets it to 0.
 */
function runOperator(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const pin = join(workDir, 'pin');
  writeFileSync(pin, '[203.0.113.30]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
  const res = spawnSync('setsid', ['bash', OPERATOR_SCRIPT, ...args], {
    encoding: 'utf8',
    input: `${PASSWORD}\n`,
    env: {
      ...process.env,
      PATH: `${clientBin}:${process.env.PATH ?? ''}`,
      FOOTBAG_HOST_SSH_BIN: join(clientBin, 'ssh'),
      FOOTBAG_KNOWN_HOSTS: pin,
      FOOTBAG_MAINT_CURL_CMD: join(clientBin, 'curl'),
      ORIGIN_FAILURE_DOMAIN: 'edge.example.invalid',
      ORIGIN_FAILURE_POLL_BOUND_SECS: '10',
      ORIGIN_FAILURE_POLL_SECS: '0',
      ...extraEnv,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function systemctlCalls(verb: string): number {
  return read(callLog).split('\n').filter((l) => l.startsWith(`systemctl ${verb} `)).length;
}

describe('the operator-facing rehearsal: refusals', () => {
  it('refuses a missing or unknown target, and --yes on production, before reaching any host', () => {
    // Defect caught: a run that picked a default host, or accepted production's
    // confirmation in advance, taking the public site down unattended.
    for (const args of [[], ['--target', 'prod'], ['--target', 'production', '--yes']]) {
      const res = runOperator(args);
      expect(res.status, args.join(' ')).toBe(2);
    }
    expect(read(invocations)).toBe('');
    expect(systemctlCalls('stop')).toBe(0);
  });

  it('refuses a poll bound that is not whole seconds before reaching any host', () => {
    // Defect caught: a malformed bound read as zero or as text by the shell's
    // arithmetic, so the outage check gives up at once or the run dies after
    // the stop, part way through the cycle.
    const res = runOperator(['--target', 'staging', '--yes'], { ORIGIN_FAILURE_POLL_BOUND_SECS: '1m' });
    expect(res.status).toBe(2);
    expect(read(invocations)).toBe('');
  });

  it('refuses a lock wait the shell cannot count with before reaching any host', () => {
    // Defect caught: a wait that is text, or whose leading zero the shell reads
    // as octal, ending the run in its arithmetic after the app was stopped.
    for (const wait of ['1m', '08']) {
      const res = runOperator(['--target', 'staging', '--yes'], { ORIGIN_FAILURE_LOCK_WAIT_SECS: wait });
      expect(res.status, wait).toBe(2);
      expect(read(invocations), wait).toBe('');
    }
  });

  it('refuses when the page object does not answer 200, stopping nothing', () => {
    // Defect caught: the outage rehearsed with no page object in the bucket, so
    // the public meets the storage service's error on every path.
    const res = runOperator(['--target', 'staging', '--yes'], { EDGE_BEFORE_STOP: '/maintenance.html=403=xml' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('/maintenance.html answered 403, expected 200');
    expect(res.stderr).toContain('bash scripts/terraform-apply.sh --target staging');
    expect(systemctlCalls('stop')).toBe(0);
  });

  it('refuses when the site root does not answer 200 already, stopping nothing', () => {
    // Defect caught: a window or outage already up reading as a passed
    // rehearsal, since the page it serves is the one the check looks for.
    writeFileSync(stateFile, 'stopped\n');
    const res = runOperator(['--target', 'staging', '--yes']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('/ answered 503 before anything was stopped');
    expect(systemctlCalls('stop')).toBe(0);
    expect(systemctlCalls('restart')).toBe(0);
  });

  it('stops nothing, and starts nothing, when the stop is not confirmed', () => {
    // Defect caught: the stop sent with no person at a terminal and no --yes,
    // or a start sent on the way out of a run that never stopped anything.
    const res = runOperator(['--target', 'staging']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not confirmed; nothing was stopped');
    expect(systemctlCalls('stop')).toBe(0);
    expect(systemctlCalls('restart')).toBe(0);
  });
});

describe('the operator-facing rehearsal: the cycle', () => {
  it('stops the app, proves the outage page, starts the app once and proves normal service', () => {
    const res = runOperator(['--target', 'staging', '--yes']);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('GATE: ORIGIN-FAILURE PASS');
    expect(res.stdout).toMatch(/\/events: 503 carrying the maintenance page/);
    expect(res.stdout).toMatch(/\/maintenance\.html: still 200/);
    expect(res.stdout).toMatch(/\/events: 200, serving the platform again/);
    // Defect caught: the start sent twice, once by the normal path and again by
    // the exit cleanup, bouncing the site a second time after it came back.
    expect(systemctlCalls('stop')).toBe(1);
    expect(systemctlCalls('restart')).toBe(1);
    expect(read(stateFile).trim()).toBe('restarted');
    // Defect caught: a session sent without the password as its first line, or
    // the start sent without its bound, so a hung host holds it open.
    // The identity question is answered before the stand-in records a session,
    // so these are the stop and the start.
    expect(read(passwords).trim().split('\n')).toEqual([PASSWORD, PASSWORD]);
    const sent = read(commands).trim().split('\n');
    expect(sent).toEqual([
      'sudo -k -S -p "" timeout 360 bash',
      // 960 s for the restart and its readiness wait, and 360 s for a lock a
      // cut-off stop can still hold.
      'sudo -k -S -p "" timeout 1320 bash',
    ]);
  });

  it('still starts the app when the outage check fails, and fails the gate', () => {
    // Defect caught: a failed check ending the run with the app still stopped,
    // or an edge that never served the page reported as a pass.
    const res = runOperator(['--target', 'staging', '--yes'], {
      EDGE_WHILE_STOPPED: '/=200=platform',
      ORIGIN_FAILURE_POLL_BOUND_SECS: '0',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('GATE: ORIGIN-FAILURE FAIL');
    expect(res.stderr).toMatch(/\/: expected 503 within 0 s of the stop, last answered 200/);
    expect(systemctlCalls('restart')).toBe(1);
    expect(read(stateFile).trim()).toBe('restarted');
  });

  // Each row is one way the edge can answer wrongly on one path while the rest
  // look right, during the outage or after the start. Every row must fail the
  // gate, and must still reach the start and the check of normal service after
  // it, rather than ending the run part way with the app stopped.
  it.each([
    // Defect caught: a page path answering 200 with the page while the origin
    // is down (a stale cached copy) passing on the body alone.
    ['a page path answers 200 during the outage', { EDGE_WHILE_STOPPED: '/events=200=page' },
      '/events: expected 503 while the window is up, got 200'],
    // Defect caught: a 503 carrying the storage service's XML passing on its
    // status, so a real outage shows visitors a raw error.
    ['a page path serves the storage error during the outage', { EDGE_WHILE_STOPPED: '/events=503=xml' },
      '/events: 503 but not the branded page'],
    // Defect caught: the page's own URL failing during the outage, which every
    // path's custom-error routing resolves against.
    ['the page URL fails during the outage', { EDGE_WHILE_STOPPED: '/maintenance.html=403=xml' },
      '/maintenance.html: expected 200 while the window is up, got 403'],
    // Defect caught: one section still failing after the start reported as
    // normal service because the site root came back.
    ['a page path still fails after the start', { EDGE_AFTER_START: '/freestyle/tricks=502=platform' },
      '/freestyle/tricks: expected 200 after the window, got 502'],
  ])('fails the gate and still checks normal service when %s', (_label, env, problem) => {
    const res = runOperator(['--target', 'staging', '--yes'], env);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('GATE: ORIGIN-FAILURE FAIL');
    expect(res.stderr).toContain(problem);
    expect(systemctlCalls('restart')).toBe(1);
    expect(res.stdout).toMatch(/\/events: 200, serving the platform again/);
  });

  it('fails the gate when the site root stays down after the start', () => {
    // Defect caught: the start reported back while the edge still serves the
    // maintenance page, so the operator walks away from a site that is down.
    const res = runOperator(['--target', 'staging', '--yes'], {
      EDGE_AFTER_START: '/=503=page',
      ORIGIN_FAILURE_POLL_BOUND_SECS: '0',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('GATE: ORIGIN-FAILURE PASS');
    expect(res.stderr).toContain('/: expected 200 within 0 s of the start, last answered 503');
  });

  it('reports a stop that failed, skips the outage check, and still starts the app', () => {
    // Defect caught: a stop the host reported as failed treated as done, so the
    // outage is checked against a state nobody established and the failure is
    // not named for what it was.
    const res = runOperator(['--target', 'staging', '--yes'], { STOP_EXIT: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('did not leave the service stopped; the outage was not checked');
    expect(res.stdout).not.toContain('-- checking the outage --');
    expect(systemctlCalls('restart')).toBe(1);
  });

  it('reports a start that does not come back as the site down, naming the command that brings it back', () => {
    // Defect caught: a failed start buried mid-stream while the run reports a
    // pass, leaving the public site down with nobody told how to recover it.
    const res = runOperator(['--target', 'staging', '--yes'], {
      RESTART_EXIT: '1',
      ORIGIN_FAILURE_POLL_BOUND_SECS: '0',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('GATE: ORIGIN-FAILURE PASS');
    expect(res.stderr).toContain('STAGING IS DOWN: the app was stopped by this run and did not come back');
    expect(res.stderr).toContain('bash scripts/restart-host.sh --target staging');
    expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*staging is down/);
    // Defect caught: normal service polled for after a start known to have
    // failed, so the report blames the edge rather than saying the service
    // after the rehearsal was never proved.
    expect(res.stderr).toMatch(/Not proven:[\s\S]*normal service after the rehearsal: the start did not come back/);
    expect(res.stderr).not.toContain('of the start, last answered');
  });

  it('starts the app again when the run is terminated after the stop', () => {
    // Defect caught: an interrupted run leaving the site down, because the
    // start lived only on the normal path.
    const res = runOperator(['--target', 'staging', '--yes'], { KILL_ON_STOP: '1' });
    expect(res.status).toBe(143);
    expect(systemctlCalls('stop')).toBe(1);
    expect(systemctlCalls('restart')).toBe(1);
    expect(read(stateFile).trim()).toBe('restarted');
  });

  it.each([['INT', 130], ['TERM', 143], ['HUP', 129]])(
    'sends the start again when a %s lands while the start is being sent', (signal, status) => {
      // Defect caught: the start counted as sent before it had returned, so an
      // interrupt during it ends the run with the site down, nothing sent to
      // bring it back and nobody told.
      const res = runOperator(['--target', 'staging', '--yes'], { KILL_ON_START: signal });
      expect(res.status, res.stderr).toBe(status);
      expect(systemctlCalls('restart')).toBe(1);
      expect(read(stateFile).trim()).toBe('restarted');
      expect(res.stderr).not.toContain('IS DOWN');
    });

  it('says the site is down when the start sent again fails too', () => {
    // Defect caught: an interrupted run whose second start also fails ending
    // on "interrupted" alone, with the site left down unannounced.
    const res = runOperator(['--target', 'staging', '--yes'], { KILL_ON_START: 'TERM', RESTART_EXIT: '1' });
    expect(res.status).toBe(143);
    expect(systemctlCalls('restart')).toBe(1);
    expect(res.stderr).toContain('STAGING IS DOWN');
    expect(res.stderr).toContain('bash scripts/restart-host.sh --target staging');
  });

  it('waits for the interrupted session to let go of the host before starting the app again', () => {
    // Defect caught: the interrupted session goes on running on the host and
    // holds the operation lock, so the start sent after it is refused at once
    // and the site stays down after an interrupt.
    const res = runOperator(['--target', 'staging', '--yes'], { KILL_ON_START: 'TERM', ORPHAN_HOLDS_LOCK: '1' });
    expect(res.status, res.stderr).toBe(143);
    expect(systemctlCalls('restart')).toBe(1);
    expect(read(stateFile).trim()).toBe('restarted');
  });

  it('says the site is down, naming what holds the host, when the start sent again is refused', () => {
    // Defect caught: a start the lock refused reported as sent, or the site
    // reported down with no word of what stopped it coming back.
    const res = runOperator(['--target', 'staging', '--yes'], {
      KILL_ON_START: 'TERM', ORPHAN_HOLDS_LOCK: '1', ORIGIN_FAILURE_LOCK_WAIT_SECS: '0',
    });
    expect(res.status).toBe(143);
    expect(systemctlCalls('restart')).toBe(0);
    expect(res.stderr).toContain('STAGING IS DOWN');
    expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*another database operation is running on this host \(app restart, process 4242/);
  });

  it('stops nothing and starts nothing while another operation holds the host, and does not call the site down', async () => {
    // Defect caught: the app stopped, or started, under a restore or a deploy
    // that has it stopped on purpose, so members write to a database about to
    // be replaced; or a refused stop reported as an outage this run caused.
    await whileRestoreHoldsHost(() => {
      const res = runOperator(['--target', 'staging', '--yes'], { ORIGIN_FAILURE_LOCK_WAIT_SECS: '0' });
      expect(res.status).toBe(1);
      expect(systemctlCalls('stop')).toBe(0);
      expect(systemctlCalls('restart')).toBe(0);
      expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*another database operation is running on this host \(database restore, process 4242/);
      expect(res.stderr).not.toContain('IS DOWN');
      expect(res.stdout).not.toContain('GATE: ORIGIN-FAILURE PASS');
    });
  });
});

describe('the root-side stop', () => {
  function runStop(extraEnv: NodeJS.ProcessEnv = {}) {
    const res = spawnSync('bash', [], {
      input: readFileSync(REPORT_LIB, 'utf8') + readFileSync(LOCK_LIB, 'utf8') + readFileSync(STOP_HALF, 'utf8'),
      env: { ...process.env, PATH: `${hostBin}:${process.env.PATH ?? ''}`, HOST_DB_LOCK_FILE: lockFile(), ...extraEnv },
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  it('stops the service and proves it is no longer active', () => {
    const res = runStop();
    expect(res.status, res.stderr).toBe(0);
    expect(systemctlCalls('stop')).toBe(1);
    expect(res.stdout).toContain('footbag is not active');
  });

  it('fails, marked for the closing report, when the service is still active after the stop', () => {
    // Defect caught: a stop judged on its exit status, so a unit left running
    // has the rehearsal probe a site that never went down.
    const res = runStop({ STOP_LEAVES_ACTIVE: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('---FOOTBAG-PROBLEM--- ERROR footbag is still active after the stop');
  });

  it('fails, marked for the closing report, when systemctl reports the stop failed', () => {
    // Defect caught: a stop systemd reported as failed passing because the unit
    // happened to read inactive, so the host's own complaint never reaches the
    // operator's report.
    const res = runStop({ STOP_EXIT: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('---FOOTBAG-PROBLEM--- ERROR systemctl stop footbag failed');
  });
});
