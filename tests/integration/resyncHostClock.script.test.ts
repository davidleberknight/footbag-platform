/**
 * Resynchronizing a deployed host's clock: scripts/resync-host-clock.sh and its
 * root-side body.
 *
 * What these pin: a report-only run changes nothing and marks an
 * unsynchronized clock as an error; an applied run starts chronyd only when it
 * is stopped, steps the clock, waits for it to hold and reads back that it is
 * synchronized, failing when any of that does not happen; a host without
 * chronyd is refused; and the operator half refuses a missing target, a host
 * that records another environment, and an unconfirmed production resync, each
 * before anything reaches the host.
 *
 * The root-side body runs here with timedatectl, systemctl and chronyc
 * stubbed; the operator half runs against a stand-in ssh that records the
 * stream it is sent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';

const REPO = process.cwd();
const REMOTE_HALF = join(REPO, 'scripts/internal/resync-host-clock-remote.sh');
const REPORT_LIB = join(REPO, 'scripts/lib/closing-report-remote.sh');
const SCRIPT = join(REPO, 'scripts/resync-host-clock.sh');
const MARK = '---FOOTBAG-PROBLEM--- ERROR ';

let work: string;
let bin: string;
let callLog: string;
let stateDir: string;

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

/**
 * Stand-ins that keep the clock's state in files, so a change one makes is
 * what the next read sees: `synced` holds what timedatectl reports, `chronyd`
 * what systemctl reports. CHRONYD_START_FAILS and MAKESTEP_FAILS refuse those
 * changes; WAITSYNC_FAILS times the wait out; STAYS_UNSYNCED leaves the clock
 * unsynchronized whatever chronyc does. SYNC_LAGS=<n> is the kernel after a
 * step: the clock holds, but the system reports it unsynchronized for the next
 * n reads, until chronyd's next update of the kernel.
 */
function stubTools(): void {
  const log = JSON.stringify(callLog);
  const synced = JSON.stringify(join(stateDir, 'synced'));
  const lag = JSON.stringify(join(stateDir, 'lag'));
  const chronyd = JSON.stringify(join(stateDir, 'chronyd'));
  exe(join(bin, 'timedatectl'), [
    `echo "timedatectl $*" >> ${log}`,
    `if [[ -f ${lag} ]]; then n="$(cat ${lag})"; if (( n > 0 )); then echo $(( n - 1 )) > ${lag}; echo no > ${synced}; else echo yes > ${synced}; fi; fi`,
    `if [[ "$1" == show ]]; then cat ${synced}; else echo "System clock synchronized: $(cat ${synced})"; fi`,
  ]);
  exe(join(bin, 'systemctl'), [
    `echo "systemctl $*" >> ${log}`,
    `if [[ "$1" == is-active ]]; then s="$(cat ${chronyd})"; echo "$s"; [[ "$s" == active ]]; exit; fi`,
    `if [[ "$1" == restart ]]; then [[ -n "\${CHRONYD_START_FAILS:-}" ]] && { echo "Job for chronyd.service failed." >&2; exit 1; }; echo active > ${chronyd}; fi`,
  ]);
  exe(join(bin, 'chronyc'), [
    `echo "chronyc $*" >> ${log}`,
    `case "$1" in`,
    `  makestep) [[ -n "\${MAKESTEP_FAILS:-}" ]] && { echo "506 Cannot talk to daemon" >&2; exit 1; }; echo 200 OK ;;`,
    `  waitsync) [[ -n "\${WAITSYNC_FAILS:-}" ]] && { echo "try: $2, refid: 00000000, correction: 4.2, skew: 0.0"; exit 1; }`,
    `            if [[ -n "\${SYNC_LAGS:-}" ]]; then echo "$SYNC_LAGS" > ${lag}; elif [[ -z "\${STAYS_UNSYNCED:-}" ]]; then echo yes > ${synced}; fi`,
    `            echo "try: 1, refid: 9C6F5832, correction: 0.000012, skew: 0.043" ;;`,
    `  *) echo "Leap status     : Normal" ;;`,
    `esac`,
  ]);
}

beforeEach(() => {
  work = createScratchDir('resync-host-clock');
  bin = join(work, 'bin');
  stateDir = join(work, 'state');
  callLog = join(work, 'calls.log');
  mkdirSync(bin);
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, 'synced'), 'no\n');
  writeFileSync(join(stateDir, 'chronyd'), 'active\n');
  stubTools();
});

afterEach(() => removeScratch(work));

const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : []);
const changes = () => calls().filter((c) => /^systemctl restart|^chronyc (makestep|waitsync)/.test(c));

function runRemote(env: NodeJS.ProcessEnv, path = `${bin}:${process.env.PATH ?? ''}`) {
  const res = spawnSync('bash', [], {
    input: [REPORT_LIB, REMOTE_HALF].map((f) => readFileSync(f, 'utf8')).join('\n'),
    encoding: 'utf8',
    env: { ...process.env, PATH: path, ...env },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

describe('the root-side body', () => {
  it('reports a synchronized clock as clean and changes nothing without APPLY', () => {
    // Defect caught: the read an operator makes during an incident stepping
    // the clock under them, or a healthy clock reported as a problem.
    writeFileSync(join(stateDir, 'synced'), 'yes\n');
    const res = runRemote({ APPLY: '0' });
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain(MARK);
    expect(changes()).toEqual([]);
    expect(calls()).toContain('chronyc tracking');
  });

  it('marks an unsynchronized clock as an error in a report, still changing nothing', () => {
    // Defect caught: a drifted clock read back as healthy because chronyd is
    // running, so the operator looks everywhere but the clock.
    const res = runRemote({ APPLY: '0' });
    expect(res.status).toBe(1);
    expect(res.out).toContain(`${MARK}the clock is not synchronized (NTPSynchronized=no)`);
    expect(changes()).toEqual([]);
  });

  it('with APPLY steps the clock, waits for it to hold and reads it back synchronized, leaving a running chronyd alone', () => {
    // Defect caught: a resync reported done when nothing was stepped, or one
    // that restarts a healthy daemon and throws away its measurements.
    const res = runRemote({ APPLY: '1' });
    expect(res.status, res.out).toBe(0);
    expect(changes()).toEqual(['chronyc makestep', 'chronyc waitsync 6 0.5 0 10']);
    expect(res.out).not.toContain(MARK);
  });

  it('with APPLY waits for the system to report the clock synchronized again after the step', () => {
    // Defect caught: a resync that worked reported as failed, because the one
    // read came straight after the step, while the kernel still marked the
    // clock unsynchronized and before chronyd's next update set it right, which
    // stops a readiness sitting and sends an operator chasing a healthy clock.
    const res = runRemote({ APPLY: '1', SYNC_LAGS: '2', SYNCED_POLL_SECS: '0' });
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain(MARK);
    const reads = calls().filter((c) => c === 'timedatectl show -p NTPSynchronized --value');
    expect(reads, 'the system was asked until it said yes').toHaveLength(3);
  });

  it('with APPLY starts a stopped chronyd before stepping the clock', () => {
    // Defect caught: a step asked of a daemon that is not running, failing
    // with no word that the daemon was the cause.
    writeFileSync(join(stateDir, 'chronyd'), 'inactive\n');
    const res = runRemote({ APPLY: '1' });
    expect(res.status, res.out).toBe(0);
    expect(changes()).toEqual(['systemctl restart chronyd', 'chronyc makestep', 'chronyc waitsync 6 0.5 0 10']);
  });

  it.each([
    ['chronyd will not start', { CHRONYD_START_FAILS: '1' }, 'inactive', /start chronyd: exit 1: Job for chronyd.service failed/, ['systemctl restart chronyd']],
    ['the step is refused', { MAKESTEP_FAILS: '1' }, 'active', /step the clock: exit 1: 506 Cannot talk to daemon/, ['chronyc makestep']],
    ['the clock never holds', { WAITSYNC_FAILS: '1' }, 'active', /wait for sync: exit 1: try: 6/, ['chronyc makestep', 'chronyc waitsync 6 0.5 0 10']],
    // The wait for the system's report is shortened: this case's verdict is that wait running out.
    ['the system still reports it unsynchronized', { STAYS_UNSYNCED: '1', SYNCED_WAIT_SECS: '0' }, 'active', /still does not report the clock synchronized \(NTPSynchronized=no\)/, ['chronyc makestep', 'chronyc waitsync 6 0.5 0 10']],
  ])('with APPLY reports an error and stops when %s', (_label, env, daemon, said, ran) => {
    // Defect caught: a resync that did not take reported as done, so the
    // signatures and links go on failing while the operator believes the
    // clock is fixed.
    writeFileSync(join(stateDir, 'chronyd'), `${daemon}\n`);
    const res = runRemote({ APPLY: '1', ...env });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(said);
    expect(changes()).toEqual(ran);
  });

  it('refuses a host without chronyd, changing nothing', () => {
    // Defect caught: a host keeping time some other way told it was
    // resynchronized because a missing tool was never asked anything.
    const noChrony = join(work, 'bin-no-chrony');
    mkdirSync(noChrony);
    for (const tool of ['timedatectl', 'systemctl']) {
      writeFileSync(join(noChrony, tool), readFileSync(join(bin, tool)), { mode: 0o755 });
    }
    // Every system tool except chronyc, linked into a folder of the case's own,
    // because a machine with chrony installed keeps chronyc in /usr/bin.
    const linked = new Set(readdirSync(noChrony));
    for (const dir of ['/usr/bin', '/bin']) {
      for (const tool of readdirSync(dir)) {
        if (tool === 'chronyc' || linked.has(tool)) continue;
        symlinkSync(join(dir, tool), join(noChrony, tool));
        linked.add(tool);
      }
    }
    const path = noChrony;
    const probe = spawnSync('bash', ['-c', 'command -v chronyc'], { env: { ...process.env, PATH: path }, encoding: 'utf8', ...SPAWN_GUARD });
    expect(probe.status, 'this machine has chronyc on its system path, so the case cannot hide it').not.toBe(0);
    const res = runRemote({ APPLY: '1' }, path);
    expect(res.status).toBe(1);
    expect(res.out).toContain(`${MARK}chronyc is not installed`);
    expect(changes()).toEqual([]);
  });

  it('refuses an APPLY that is neither 0 nor 1, before touching anything', () => {
    const res = runRemote({ APPLY: 'yes' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/APPLY must be 0 or 1/);
    expect(calls()).toEqual([]);
  });
});

describe('the operator half', () => {
  let home: string;
  let streamFile: string;
  let pin: string;

  function client(recordedEnv?: string) {
    exe(join(bin, 'ssh'), [
      hostIdentityAnswer(recordedEnv),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then echo "hostname 203.0.113.20"; echo "user footbag"; exit 0; fi',
      'done',
      `printf '%s\\n' "$*" > ${JSON.stringify(`${streamFile}.argv`)}`,
      `cat > ${JSON.stringify(streamFile)}`,
      'exit 0',
    ]);
  }

  beforeEach(() => {
    home = join(work, 'home');
    streamFile = join(work, 'stream.txt');
    pin = join(work, 'known_hosts');
    mkdirSync(join(home, 'AWS'), { recursive: true });
    // Staging's file only: production's password is never filed, and a copy
    // of it on disk is refused outright.
    writeFileSync(join(home, 'AWS', 'AWS_OPERATOR.txt'), 'stub-sudo-password\n', { mode: 0o600 });
    writeFileSync(pin, '[203.0.113.20]:22 ssh-ed25519 AAAA\n', { mode: 0o644 });
  });

  /**
   * No terminal. Staging's password is its file's line on stdin; production's
   * is handed on by a calling run, piped with the marker on the one call, the
   * only way a run with no terminal has it. Node's own stdin for a child is a
   * socket, so bash makes the pipe.
   */
  function run(args: string[], recordedEnv?: string) {
    client(recordedEnv);
    const handOn = args.includes('production');
    const res = spawnSync('setsid', handOn
      ? ['bash', '-c', 'printf "%s\\n" stub-sudo-password | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$@"', '_', SCRIPT, ...args]
      : ['bash', SCRIPT, ...args], {
      cwd: REPO,
      ...(handOn ? {} : { input: 'stub-sudo-password\n' }),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FOOTBAG_HOST_SSH_BIN: join(bin, 'ssh'),
        FOOTBAG_KNOWN_HOSTS: pin,
        HOME: home,
      },
      ...SPAWN_GUARD,
    });
    const stream = existsSync(streamFile) ? readFileSync(streamFile, 'utf8').split('\n') : null;
    const argv = existsSync(`${streamFile}.argv`) ? readFileSync(`${streamFile}.argv`, 'utf8') : '';
    return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}`, stream, argv };
  }

  it('sends the password, the one value and the two bodies on the stream, reporting only unless --apply', () => {
    // Defect caught: the password anywhere but the first line or on the host
    // command line, a body missing from the stream, or a report that steps.
    const report = run(['--target', 'staging']);
    expect(report.status, report.out).toBe(0);
    expect(report.stream![0]).toBe('stub-sudo-password');
    expect(report.stream![1]).toBe('APPLY=0');
    const sent = report.stream!.join('\n');
    expect(sent).toContain('crr_finish() {');
    expect(sent).toContain('Root-side body of scripts/resync-host-clock.sh');
    expect(report.argv).toContain('sudo -k -S -p "" timeout 300 bash');
    expect(report.argv).not.toContain('stub-sudo-password');

    const apply = run(['--target', 'staging', '--apply']);
    expect(apply.status, apply.out).toBe(0);
    expect(apply.stream![1]).toBe('APPLY=1');
    expect(apply.out).toMatch(/clock on staging resynchronized by chronyd and read back as synchronized/);
  });

  it('refuses production --apply with no terminal to confirm at, sending nothing', () => {
    // Defect caught: a production clock stepped unattended, by a job or an agent.
    const res = run(['--target', 'production', '--apply']);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/not confirmed; nothing was changed/);
    expect(res.stream).toBeNull();
  });

  it('reports on production without asking, since a report changes nothing', () => {
    const res = run(['--target', 'production']);
    expect(res.status, res.out).toBe(0);
    expect(res.stream![1]).toBe('APPLY=0');
  });

  it('refuses a host that records another environment, sending nothing', () => {
    const res = run(['--target', 'staging', '--apply'], 'production');
    expect(res.status).not.toBe(0);
    expect(res.stream).toBeNull();
  });

  it.each([
    [[], /target/i],
    [['--target', 'dev'], /target/i],
    [['--target'], /--target requires a value/],
    [['--target', 'staging', '--yes'], /unknown argument '--yes'/],
  ])('refuses %j before reaching the host', (args, said) => {
    const res = run(args as string[]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(said);
    expect(res.stream).toBeNull();
  });
});
