/**
 * The one readiness wait every host operation that starts the application stack
 * uses: the code deploy, the all-data rebuild, the database restore and the
 * restart. The stack is ready when the unit is active, every container is
 * running with no healthcheck still undecided, and the application answers its
 * readiness route from inside the web container. A container that has exited,
 * or whose healthcheck has judged it unhealthy, is a verdict at once; anything
 * still settling is waited on up to one shared bound, which must outlast the
 * slowest healthcheck's own verdict, and reaching that bound is reported as
 * undecided rather than as a container's failure.
 *
 * Driven as the host runs it: the library sourced into bash, with systemctl and
 * docker stood in for on PATH, each answering from a per-call script so a case
 * can make the stack settle over several polls.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const ROOT = process.cwd();
const LIB = join(ROOT, 'scripts/lib/stack-readiness-remote.sh');
const REPORT_LIB = join(ROOT, 'scripts/lib/closing-report-remote.sh');

let dir: string;
let bin: string;
let log: string;

beforeEach(() => {
  dir = createScratchDir('stack-readiness');
  bin = join(dir, 'bin');
  mkdirSync(bin);
  log = join(dir, 'calls.log');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

interface Host {
  /** What `compose ps` lists on each successive poll; the last repeats. */
  ps?: string[];
  /** Exit status of the readiness probe on each successive call; the last repeats. */
  ready?: number[];
  /** systemctl is-active's exit status. */
  unitExit?: number;
  /** Seconds `compose ps` hangs before answering. */
  psHangs?: number;
  /** Seconds `compose stop` hangs before answering. */
  stopHangs?: number;
  /** The crash-loop breaker's trip marker, as the breaker writes it; absent when unset. */
  marker?: string;
}

/** The trip marker's path for this case, so no run reads the workstation's own. */
const markerEnv = () => ({ STACK_BREAKER_MARKER: join(dir, 'crash-loop-tripped') });

function standIn(host: Host): void {
  const ps = host.ps ?? ['web running healthy\nworker running healthy\nnginx running healthy\n'];
  ps.forEach((listing, i) => writeFileSync(join(dir, `ps-${i + 1}`), listing));
  const ready = host.ready ?? [0];
  if (host.marker !== undefined) writeFileSync(join(dir, 'crash-loop-tripped'), host.marker);
  writeFileSync(join(bin, 'systemctl'), [
    '#!/usr/bin/env bash',
    `echo "systemctl $*" >> ${JSON.stringify(log)}`,
    `[[ "$1" == "is-active" ]] && exit ${host.unitExit ?? 0}`,
    'exit 0',
  ].join('\n'));
  writeFileSync(join(bin, 'docker'), [
    '#!/usr/bin/env bash',
    `echo "docker $*" >> ${JSON.stringify(log)}`,
    `nth() { echo x >> ${JSON.stringify(dir)}/"$1".count; wc -l < ${JSON.stringify(dir)}/"$1".count; }`,
    'case "$*" in',
    `  *" ps "*) ${host.psHangs ? `exec sleep ${host.psHangs};` : ''} n="$(nth ps)"; f=${JSON.stringify(dir)}/ps-$n;` +
      ` [[ -f "$f" ]] || f=${JSON.stringify(dir)}/ps-${ps.length}; cat "$f"; exit 0 ;;`,
    `  *health/ready*) n="$(nth ready)"; codes=(${ready.join(' ')}); i=$(( n <= \${#codes[@]} ? n - 1 : \${#codes[@]} - 1 )); exit "\${codes[$i]}" ;;`,
    `  *" stop "*) ${host.stopHangs ? `exec sleep ${host.stopHangs};` : ''} exit 0 ;;`,
    'esac',
    'exit 0',
  ].join('\n'));
  chmodSync(join(bin, 'systemctl'), 0o755);
  chmodSync(join(bin, 'docker'), 0o755);
}

/** Runs the wait as a caller does, printing its verdict and reason. */
function wait(host: Host, env: Record<string, string> = {}) {
  standIn(host);
  const script = [
    `source ${JSON.stringify(LIB)}`,
    'STACK_COMPOSE=(docker compose --env-file /srv/footbag/env -f a.yml -f b.yml)',
    'rc=0; stack_wait_ready || rc=$?',
    'echo "RC=$rc"; echo "REASON=$STACK_READY_REASON"',
  ].join('\n');
  const res = spawnSync('bash', ['-c', script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...markerEnv(), READINESS_POLL_SECS: '1', READINESS_BOUND_SECS: '60', ...env },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
  return {
    rc: Number(res.stdout.match(/^RC=(\d+)$/m)?.[1] ?? -1),
    reason: res.stdout.match(/^REASON=(.*)$/m)?.[1] ?? '',
    polls: calls.split('\n').filter((l) => / ps /.test(l)).length,
    probes: calls.split('\n').filter((l) => l.includes('health/ready')).length,
    calls,
    stderr: res.stderr,
  };
}

describe('stack_wait_ready: a stack that becomes ready within the bound', () => {
  it('returns ready at once when every check holds, probing readiness inside the web container', () => {
    // Defect caught: a wait that never accepts a healthy stack, which fails
    // every deploy and restore.
    const r = wait({});
    expect(r.rc, r.stderr).toBe(0);
    expect(r.polls).toBe(1);
    expect(r.calls).toMatch(/docker compose --env-file \/srv\/footbag\/env -f a\.yml -f b\.yml exec -T web wget .*localhost:3000\/health\/ready/);
  });

  it('waits through containers still starting and a readiness route not yet answering', () => {
    // Defect caught: a container inside its healthcheck's start period, or an
    // app still opening its database, taken for a failure, so a slow but
    // healthy start rolls back or stops a good release.
    const r = wait({
      ps: ['web running starting\nworker created \n', 'web running healthy\nworker running starting\n', 'web running healthy\nworker running healthy\n'],
      ready: [1, 0],
    });
    expect(r.rc, r.stderr).toBe(0);
    expect(r.polls).toBe(4);
    expect(r.probes).toBe(2);
    // How long it took against the bound, the figure a host's readiness bound
    // is judged by.
    expect(r.stderr).toMatch(/^ {4}stack ready after \d+s \(bound 60s\)$/m);
  });
});

describe('stack_wait_ready: a start that came close to the bound is a warning', () => {
  /** The wait behind the real report library, as a host half runs it. */
  function reportedWait(env: Record<string, string>) {
    standIn({});
    const script = [
      `source ${JSON.stringify(REPORT_LIB)}`,
      `source ${JSON.stringify(LIB)}`,
      'STACK_COMPOSE=(docker compose --env-file /srv/footbag/env -f a.yml -f b.yml)',
      'rc=0; stack_wait_ready || rc=$?',
      'echo "RC=$rc NEAR=$READINESS_NEAR_SECS"',
      'crr_finish',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...markerEnv(), READINESS_POLL_SECS: '1', ...env },
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  const warned = (stderr: string) => stderr.split('\n').filter((l) => / WARN .*close to the \d+s bound/.test(l));

  it('warns, naming the time, when the start took at least the near mark, and the start still counts as ready', () => {
    // Defect caught: a production start that came within seconds of being
    // stopped passes in silence, so the bound is raised only after a deploy
    // has failed on it.
    const r = reportedWait({ READINESS_BOUND_SECS: '60', READINESS_NEAR_SECS: '0' });
    expect(r.stdout, r.stderr).toContain('RC=0');
    expect(r.status, r.stderr).toBe(0);
    expect(warned(r.stderr)).toHaveLength(1);
    expect(warned(r.stderr)[0]).toMatch(/took \d+s to become ready, close to the 60s bound/);
  });

  it('says nothing when the start was well inside the bound', () => {
    const r = reportedWait({ READINESS_BOUND_SECS: '60' });
    expect(r.stdout, r.stderr).toContain('RC=0');
    expect(warned(r.stderr)).toEqual([]);
  });

  it('puts the near mark at four fifths of the bound unless a test sets it', () => {
    // Defect caught: a near mark at or past the bound, so the warning can
    // never fire before the start is stopped instead.
    expect(reportedWait({}).stdout).toContain('NEAR=216');
    expect(reportedWait({ READINESS_BOUND_SECS: '100' }).stdout).toContain('NEAR=80');
  });
});

describe('stack_wait_ready: a verdict as soon as one is reached', () => {
  it.each([
    ['a healthcheck has judged a container unhealthy', 'web running healthy\nworker running unhealthy\n', 'container worker is running (unhealthy)'],
    ['a container has exited', 'web running healthy\nworker exited \n', 'container worker is exited'],
    ['a container is dead', 'web dead \n', 'container web is dead'],
  ])('fails on the first poll when %s, naming it, without probing readiness', (_label, listing, reason) => {
    // Defect caught: a failed container waited on for the whole bound, holding
    // the site on the maintenance page for minutes before the deploy reports
    // what was already known; or its failure reported as a timeout.
    const r = wait({ ps: [listing] });
    expect(r.rc).toBe(1);
    expect(r.reason).toBe(reason);
    expect(r.polls).toBe(1);
    expect(r.probes).toBe(0);
  });
});

describe('stack_wait_ready: the bound', () => {
  it.each([
    ['a container is still starting', { ps: ['web running healthy\nworker running starting\n'] }, 'container worker is still starting'],
    ['the readiness route never answers', { ready: [1] }, 'the readiness route did not answer'],
    ['the unit is not active', { unitExit: 3 }, 'the unit is not active'],
    ['compose lists nothing', { ps: [''] }, 'compose did not list the containers'],
  ])('reports undecided at the bound when %s, saying what was still missing', (_label, host, missing) => {
    // Defect caught: a wait that never ends, or one that ends saying a container
    // failed when it was only still settling.
    const r = wait(host as Host, { READINESS_BOUND_SECS: '2' });
    expect(r.rc).toBe(2);
    expect(r.reason).toBe(`not ready after 2s; ${missing}`);
    expect(r.stderr).not.toContain('stack ready after');
  });

  it('bounds a compose call that hangs, so one stuck probe cannot outlast the bound', () => {
    // Defect caught: a Docker daemon that stops answering holds the wait, and
    // the ssh session it runs in, open without limit.
    const r = wait({ psHangs: 30 }, { READINESS_BOUND_SECS: '2', READINESS_PROBE_SECS: '1' });
    expect(r.rc).toBe(2);
    expect(r.reason).toBe('not ready after 2s; compose did not list the containers');
  });

  it('outlasts the slowest healthcheck\'s verdict in the compose file by half again', () => {
    // Defect caught: a bound that ends before a healthcheck can judge its
    // container unhealthy, so a crash-looping worker reads as undecided, or a
    // slow but healthy one is stopped. A healthcheck reaches its verdict after
    // its start period plus every retry's interval and timeout; the bound the
    // library declares by default must be at least one and a half times the
    // slowest such verdict across the compose file's services.
    const compose = parse(readFileSync(join(ROOT, 'docker/docker-compose.yml'), 'utf8')) as {
      services: Record<string, { healthcheck?: { interval?: string; timeout?: string; retries?: number; start_period?: string } }>;
    };
    const secs = (v: string | undefined) => (v ? Number(v.replace(/s$/, '')) : 0);
    const verdicts = Object.entries(compose.services)
      .filter(([, s]) => s.healthcheck)
      .map(([name, s]) => {
        const h = s.healthcheck!;
        return [name, secs(h.start_period) + (h.retries ?? 3) * (secs(h.interval) + secs(h.timeout))] as const;
      });
    expect(verdicts.length).toBeGreaterThan(0);
    const slowest = Math.max(...verdicts.map(([, v]) => v));
    const res = spawnSync('bash', ['-c', `source ${JSON.stringify(LIB)}; echo "$READINESS_BOUND_SECS $READINESS_POLL_SECS"`], {
      env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    const [bound, poll] = res.stdout.trim().split(' ').map(Number);
    expect(bound, `slowest verdict ${slowest}s: ${JSON.stringify(verdicts)}`).toBeGreaterThanOrEqual(slowest * 1.5);
    expect(poll).toBeGreaterThan(0);
    expect(poll).toBeLessThan(bound);
  });
});

describe('the limits on the stack\'s start', () => {
  // Defect caught: a host short of CPU, which brings the site up slowly, having
  // its start judged a failure and the whole stack taken down. On staging's
  // host with its allowance spent, the web container was still not answering a
  // minute after it started.
  it('let a slow start finish, and outlast the healthchecks the start waits on', () => {
    const compose = parse(readFileSync(join(ROOT, 'docker/docker-compose.yml'), 'utf8')) as {
      services: Record<string, { healthcheck: { interval: string; timeout: string; retries: number; start_period: string } }>;
    };
    const secs = (v: string) => Number(v.replace(/s$/, ''));
    const verdict = (name: string) => {
      const h = compose.services[name].healthcheck;
      return secs(h.start_period) + h.retries * (secs(h.interval) + secs(h.timeout));
    };
    expect(secs(compose.services.web.healthcheck.start_period)).toBeGreaterThanOrEqual(120);
    const unit = readFileSync(join(ROOT, 'ops/systemd/footbag.service'), 'utf8').match(/^TimeoutStartSec=(\d+)s$/m);
    // The web container starts once the image container is healthy, so a start
    // waits on one verdict after the other, plus the containers' own creation.
    expect(Number(unit?.[1])).toBeGreaterThanOrEqual(verdict('image') + verdict('web') + 60);
  });
});

describe('the all-data rebuild stops a stack that never came up', () => {
  /**
   * The shipped stretch of the rebuild's host half, from its readiness wait to
   * the end of its failure branch, run behind the real report and readiness
   * libraries with the host's tools stood in for.
   */
  function rebuildWait(host: Host) {
    standIn(host);
    const half = readFileSync(join(ROOT, 'scripts/internal/deploy-rebuild-remote.sh'), 'utf8');
    const start = half.indexOf('STACK_COMPOSE=(docker compose --env-file "$ENV_PATH"');
    const branch = half.indexOf('if ! stack_wait_ready; then', start);
    const end = half.indexOf('\nfi\n', branch) + '\nfi\n'.length;
    expect(start).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(start);
    const script = [
      `source ${JSON.stringify(REPORT_LIB)}`,
      `source ${JSON.stringify(LIB)}`,
      'ENV_PATH=/srv/footbag/env; LIVE_DIR=/srv/footbag/releases/r1',
      `dump_diagnostics() { echo "diagnostics" >> ${JSON.stringify(log)}; }`,
      half.slice(start, end),
      'echo PAST_THE_WAIT',
      'crr_finish',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...markerEnv(), READINESS_POLL_SECS: '1', READINESS_BOUND_SECS: '60' },
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  }

  it('takes the diagnostics, then stops the stack, naming the failed container', () => {
    // Defect caught: a rebuild that exits on a stack that did not come up and
    // leaves Docker restarting the failing container without limit, holding a
    // small host's CPU and memory while the site is down anyway.
    const r = rebuildWait({ ps: ['web running healthy\nworker exited \n'] });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('PAST_THE_WAIT');
    expect(r.stderr).toContain('the stack did not become ready: container worker is exited.');
    expect(r.stderr).toMatch(/container worker is exited; its log: /);
    const stop =r.calls.search(/docker compose --env-file \/srv\/footbag\/env -f \/srv\/footbag\/releases\/r1\/docker\/docker-compose\.yml -f \/srv\/footbag\/releases\/r1\/docker\/docker-compose\.prod\.yml stop --timeout 30/);
    expect(stop).toBeGreaterThan(r.calls.indexOf('diagnostics'));
    expect(r.calls.indexOf('diagnostics')).toBeGreaterThan(-1);
  });

  it('prints the log of every service that keeps one, the image processor included', () => {
    // Defect caught: a rebuild that failed because the image processor would
    // not start prints three healthy services' logs and not the one that says
    // why. Or one of them prints a live password-reset link into the terminal.
    const half = readFileSync(join(ROOT, 'scripts/internal/deploy-rebuild-remote.sh'), 'utf8');
    const start = half.indexOf('dump_diagnostics() {');
    const body = half.slice(start, half.indexOf('\n}\n', start) + 3);
    const masking = readFileSync(join(ROOT, 'scripts/lib/log-redaction-remote.sh'), 'utf8');
    const res = spawnSync('bash', ['-c', [masking, 'compose_cmd() { echo "compose $* GET /password/reset/notARealResetTokenValue HTTP/1.1"; }', 'systemctl() { :; }; journalctl() { :; }', 'FOOTBAG_ENV=staging', body, 'dump_diagnostics'].join('\n')], {
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    const compose = readFileSync(join(ROOT, 'docker/docker-compose.prod.yml'), 'utf8');
    const services = [...compose.slice(compose.indexOf('\nservices:')).matchAll(/^ {2}([a-z]+):$/gm)].map((m) => m[1]);
    expect(services).toContain('image');
    for (const s of services) expect(res.stdout, res.stderr).toContain(`compose logs ${s} --tail=100`);
    expect(res.stdout + res.stderr).toContain('/password/reset/[redacted]');
    expect(res.stdout + res.stderr).not.toContain('notARealResetTokenValue');
  });

  it('goes on, stopping nothing, once the stack is ready', () => {
    const r = rebuildWait({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('PAST_THE_WAIT');
    expect(r.calls).not.toMatch(/ stop --timeout/);
  });
});

describe('the ssh sessions these waits run in end when the host stops answering', () => {
  it('declares the same connection options in the deploys and the shared host library, with a dead-peer bound', () => {
    // Defect caught: a session to a host that has stopped answering, mid-wait
    // or mid-stream, held open for as long as the network allows, so a deploy
    // or restore neither finishes nor fails; or the three option sets drifting
    // apart so one kind of run keeps the old behaviour. The keepalive ends a
    // silent session after interval times count seconds, a minute.
    const sets = ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh', 'scripts/lib/host-env-remote.sh'].map((f) => {
      const text = readFileSync(join(ROOT, f), 'utf8');
      const line = text.split('\n').find((l) => /(^|\s)(HOST_)?SSH_OPTS=\("\$\{FOOTBAG_SSH_PIN_OPTS\[@\]\}"/.test(l)) ?? '';
      return [f, line.slice(line.indexOf('=(') + 2).trim()] as const;
    });
    for (const [f, opts] of sets) {
      expect(opts, f).toMatch(/-o "ServerAliveInterval=(\d+)" -o "ServerAliveCountMax=(\d+)"/);
      const [, interval, count] = opts.match(/ServerAliveInterval=(\d+)" -o "ServerAliveCountMax=(\d+)/)!;
      expect(Number(interval) * Number(count), f).toBeLessThanOrEqual(60);
    }
    expect(new Set(sets.map(([, o]) => o)).size, JSON.stringify(sets)).toBe(1);
  });
});

describe('stack_stop_failed: a stack that did not come up is stopped, not left restarting', () => {
  function stop(host: Host, env: Record<string, string> = {}) {
    standIn(host);
    const script = [
      `source ${JSON.stringify(REPORT_LIB)}`,
      `source ${JSON.stringify(LIB)}`,
      'STACK_COMPOSE=(docker compose --env-file /srv/footbag/env -f a.yml -f b.yml)',
      'stack_stop_failed',
      'crr_finish',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...markerEnv(), ...env }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    return { status: res.status, stderr: res.stderr ?? '', calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  }

  it('bounds a stop the daemon never answers, and reports it', () => {
    // Defect caught: a Docker daemon that hangs after a failed start holds the
    // rebuild or restore, and the ssh session it runs in, open without limit,
    // since the stop's own grace period bounds the containers, not the daemon.
    const r = stop({ ps: ['worker exited \n'], stopHangs: 30 }, { READINESS_STOP_SECS: '1' });
    expect(r.status).not.toBeNull();
    expect(r.stderr).toContain('stopping the stack after the failed start failed, so Docker may still be restarting a container');
  });

  it('names each container that is not running and healthy, and stops the stack, keeping its containers', () => {
    // Defect caught: a failed start left to Docker's restart policy, which
    // restarts the failing container without limit on a small host; or a stop
    // that removes the containers and their logs the operator needs.
    const r = stop({ ps: ['web running healthy\nworker exited \nnginx running unhealthy\nimage exited \n'] }, { FOOTBAG_ENV: 'staging' });
    // Each names a read that works now and one that works once the container is
    // gone, since the service takes its containers down after a failed start.
    expect(r.stderr).toMatch(/container worker is exited; its log: bash scripts\/host-diagnostics\.sh --target staging worker-logs, .*bash scripts\/search-logs\.sh --target staging --service worker$/m);
    expect(r.stderr).toMatch(/container nginx is running \(unhealthy\); its log: bash scripts\/host-diagnostics\.sh --target staging nginx-logs, .*--service nginx$/m);
    expect(r.stderr).toMatch(/container image is exited; its log: bash scripts\/host-diagnostics\.sh --target staging image-logs, .*--service image$/m);
    expect(r.stderr).not.toContain('container web is');
    // The listing includes stopped containers, or the exited one could not be named.
    expect(r.calls).toMatch(/docker compose --env-file \/srv\/footbag\/env -f a\.yml -f b\.yml ps --all --format/);
    expect(r.calls).toMatch(/docker compose --env-file \/srv\/footbag\/env -f a\.yml -f b\.yml stop --timeout 30/);
    expect(r.calls).not.toMatch(/ down/);
  });
});

describe('a container the crash-loop breaker holds down on its own', () => {
  const HELD_WORKER = 'container=worker\ntripped_at=1700000000\nfailures=5\n';
  const WORKER_DOWN = 'web running healthy\nworker exited \nnginx running healthy\nimage running healthy\n';

  /** The wait behind the real report library, as a host half runs it, ending with its report. */
  function heldWait(host: Host) {
    standIn(host);
    const script = [
      `source ${JSON.stringify(REPORT_LIB)}`,
      `source ${JSON.stringify(LIB)}`,
      'STACK_COMPOSE=(docker compose --env-file /srv/footbag/env -f a.yml -f b.yml)',
      'rc=0; stack_wait_ready || rc=$?',
      'echo "RC=$rc"; echo "REASON=$STACK_READY_REASON"',
      'crr_finish',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...markerEnv(), FOOTBAG_ENV: 'staging',
        READINESS_POLL_SECS: '1', READINESS_BOUND_SECS: '60' },
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    return {
      rc: Number(res.stdout.match(/^RC=(\d+)$/m)?.[1] ?? -1),
      reason: res.stdout.match(/^REASON=(.*)$/m)?.[1] ?? '',
      stderr: res.stderr ?? '',
    };
  }
  const heldWarnings = (stderr: string) => stderr.split('\n').filter((l) => / WARN .*held down by the crash-loop breaker/.test(l));

  it('counts the stack ready without a held worker, warning once with the command that clears the trip', () => {
    // Defect caught: a restart, deploy or restore with the worker tripped reads
    // the worker's deliberate stop as a failed start and stops the whole site,
    // when the breaker holds only the worker down so the rest keeps serving.
    const r = heldWait({ ps: [WORKER_DOWN], marker: HELD_WORKER });
    expect(r.rc, r.stderr).toBe(0);
    expect(heldWarnings(r.stderr)).toHaveLength(1);
    expect(heldWarnings(r.stderr)[0]).toMatch(/the worker container is held/);
    expect(heldWarnings(r.stderr)[0]).toContain('bash scripts/crash-loop-host.sh --target staging --clear');
  });

  it('counts the stack ready without a held image processor too', () => {
    // Defect caught: only a held worker recognised, so a tripped image
    // processor, which the breaker also holds down on its own, takes the whole
    // site down on the next restart or deploy.
    const r = heldWait({
      ps: ['web running healthy\nworker running healthy\nnginx running healthy\nimage exited \n'],
      marker: 'container=image\ntripped_at=1700000000\nfailures=5\n',
    });
    expect(r.rc, r.stderr).toBe(0);
    expect(heldWarnings(r.stderr)).toHaveLength(1);
    expect(heldWarnings(r.stderr)[0]).toMatch(/the image container is held/);
  });

  it('still fails a worker that is down with no trip recorded', () => {
    // Defect caught: every exited worker waved through, so a deploy that leaves
    // the worker unable to start reports success.
    const r = heldWait({ ps: [WORKER_DOWN] });
    expect(r.rc).toBe(1);
    expect(r.reason).toBe('container worker is exited');
    expect(heldWarnings(r.stderr)).toEqual([]);
  });

  it('still fails a site container the breaker has tripped', () => {
    // Defect caught: a tripped web container skipped like a worker, so a start
    // reports the site up while it cannot serve a page.
    const r = heldWait({ ps: ['web exited \nworker running healthy\nnginx running healthy\n'], marker: 'container=web\n' });
    expect(r.rc).toBe(1);
    expect(r.reason).toBe('container web is exited');
  });

  it('leaves out only the held container, failing another that is down', () => {
    // Defect caught: a trip of one container hiding the failure of another.
    const r = heldWait({ ps: ['web running healthy\nworker exited \nimage exited \n'], marker: HELD_WORKER });
    expect(r.rc).toBe(1);
    expect(r.reason).toBe('container image is exited');
  });

  it('does not name the held container as a cause when a failed start stops the stack', () => {
    // Defect caught: the report after a failed start blaming the worker the
    // breaker stopped on purpose, sending the operator after the wrong container.
    standIn({ ps: ['web exited \nworker exited \n'], marker: HELD_WORKER });
    const script = [
      `source ${JSON.stringify(REPORT_LIB)}`,
      `source ${JSON.stringify(LIB)}`,
      'STACK_COMPOSE=(docker compose --env-file /srv/footbag/env -f a.yml -f b.yml)',
      'stack_stop_failed',
      'crr_finish',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...markerEnv() }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(res.stderr).toMatch(/container web is exited; its log: /);
    expect(res.stderr).not.toContain('container worker is');
  });

  it('reads the trip marker where the breaker writes it', () => {
    // Defect caught: the library looking for the marker at a path the breaker
    // never writes, so every held container takes the site down again.
    const unit = readFileSync(join(ROOT, 'ops/systemd/footbag-container-monitor.service'), 'utf8')
      .match(/^StateDirectory=(\S+)$/m)?.[1];
    const breaker = readFileSync(join(ROOT, 'scripts/crash-loop-breaker.sh'), 'utf8')
      .match(/^MARKER="\$\{STATE_DIR\}\/([^"]+)"$/m)?.[1];
    expect(unit).toBeTruthy();
    expect(breaker).toBeTruthy();
    const res = spawnSync('bash', ['-c', `source ${JSON.stringify(LIB)}; echo "$STACK_BREAKER_MARKER"`], {
      env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(res.stdout.trim()).toBe(`/var/lib/${unit}/${breaker}`);
  });
});
