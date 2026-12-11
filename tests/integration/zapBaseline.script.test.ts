/**
 * scripts/pentest/zap-baseline.sh — the passive ZAP leg of the heavyweight pentest.
 *
 * The leg is report-only, so a machine without Docker still passes the pentest
 * gate. What keeps that honest is the line it prints: it says NOT RUN, which the
 * local runner's final report collects ahead of every other notice, so a pentest
 * that passed without its ZAP leg is named as such rather than reading as a full
 * scan. A scan that never finishes is held to a time limit and stopped, because
 * the leg reports only and must not hold the whole run hostage: an unhealthy
 * container otherwise stalls the pentest gate, and the full run with it, forever.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'pentest', 'zap-baseline.sh');
const ACTIVE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pentest', 'zap-active.sh');
const HARNESS = path.join(REPO_ROOT, 'scripts', 'pentest', 'run-heavy.sh');

describe('the pentest harness switch that leaves ZAP out', () => {
  const harness = (args: string[]) =>
    spawnSync('/bin/bash', [HARNESS, ...args], { encoding: 'utf8', env: process.env, ...SPAWN_GUARD });

  // Defect caught: the full run's --no-zap is rejected as unknown, failing the
  // pentest row, or is accepted alongside an active scan it silently cancels.
  it('accepts --no-zap, and refuses it together with a ZAP scan it contradicts', () => {
    const ok = harness(['--no-zap', '--help']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('--no-zap');
    for (const scan of ['--zap-active', '--all', '--require-zap']) {
      const clash = harness(['--no-zap', scan]);
      expect(clash.status, scan).toBe(2);
      expect(clash.stderr).toContain('contradict');
    }
  });
});

const scratch = createScratchDir('zap-baseline');
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The closing report's own section heading for warnings, from the shared library.
const WARNINGS_HEADING = /^Warnings \(\d+\):$/m;

/** The warnings section of a closing report, so a case can assert what it lists. */
function warningsListed(stderr: string): string {
  const at = stderr.search(WARNINGS_HEADING);
  return at === -1 ? '' : stderr.slice(at);
}

describe('zap-baseline.sh on a machine without Docker', () => {
  // Defect caught: the skipped leg is printed mid-stream and then passes, so the
  // closing report reads as a completed scan.
  it.each([
    ['the baseline scan', SCRIPT, '[zap] NOT RUN: Docker not found'],
    ['the opt-in active scan', ACTIVE_SCRIPT, '[zap-active] NOT RUN: Docker not found'],
  ])('passes %s, and lists NOT RUN as a warning in its closing report', (_label, script, notRun) => {
    // A PATH holding only the basic tools the report needs, so no docker is
    // found whatever this machine has.
    const toolsBin = path.join(scratch, 'tools-only-bin');
    mkdirSync(toolsBin, { recursive: true });
    for (const tool of ['mktemp', 'dirname', 'basename', 'rm', 'cat', 'tail', 'grep', 'awk', 'tee', 'timeout']) {
      const from = ['/usr/bin', '/bin'].map((d) => path.join(d, tool)).find((p) => existsSync(p));
      const to = path.join(toolsBin, tool);
      if (from && !existsSync(to)) symlinkSync(from, to);
    }
    const r = spawnSync('/bin/bash', [script], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, PATH: toolsBin },
      ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(warningsListed(r.stderr)).toContain(notRun);
  });
});

describe('zap-baseline.sh reading how the scan ended', () => {
  /** A docker stand-in whose `run` prints a line and exits with the given status. */
  function dockerExiting(key: string, status: number, lastLine: string): string {
    const bin = path.join(scratch, `docker-exit-${key}`);
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, 'docker'),
      ['#!/bin/bash', `[ "$1" = "run" ] && { echo "${lastLine}"; exit ${status}; }`, 'exit 0'].join('\n') + '\n',
      { mode: 0o755 },
    );
    return bin;
  }

  const run = (script: string, bin: string) =>
    spawnSync('/bin/bash', [script], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
      ...SPAWN_GUARD,
    });

  // Defect caught: a scan that could not run at all (no Docker daemon, an image
  // that would not pull) prints its exit code and passes as a clean scan.
  it.each([
    ['the baseline scan', SCRIPT, 'baseline'],
    ['the opt-in active scan', ACTIVE_SCRIPT, 'active'],
  ])('lists %s that did not complete as NOT RUN with the tool message', (_label, script, key) => {
    const r = run(script, dockerExiting(`broken-${key}`, 125, 'daemon-unreachable-marker'));
    expect(r.status, r.stderr).toBe(0);
    const listed = warningsListed(r.stderr);
    expect(listed).toMatch(/NOT RUN: .*exit 125.*daemon-unreachable-marker/);
  });

  // Defect caught: findings are printed as an exit code mid-stream and never
  // reach the closing report, or they fail a leg that only reports.
  it.each([
    ['the baseline scan', SCRIPT, 'baseline'],
    ['the opt-in active scan', ACTIVE_SCRIPT, 'active'],
  ])('lists findings from %s as a warning and still passes', (_label, script, key) => {
    const r = run(script, dockerExiting(`findings-${key}`, 1, 'FAIL-NEW: 1'));
    expect(r.status, r.stderr).toBe(0);
    expect(warningsListed(r.stderr)).toMatch(/findings \(exit 1\)/);
  });

  // The same reading lets a clean scan through with nothing listed.
  it('passes a clean baseline scan with no warning listed', () => {
    const r = run(SCRIPT, dockerExiting('clean', 0, 'PASS: everything'));
    expect(r.status, r.stderr).toBe(0);
    expect(warningsListed(r.stderr)).toBe('');
  });
});

describe('the pentest harness when the ZAP scan is asked for by name', () => {
  /**
   * The harness run whole in a throwaway checkout: its own copy and the real
   * scan legs, with the local stack and every probe stood in for as passing, so
   * only the scan can decide the run. `dockerExit` is how the scan container
   * ends; null leaves Docker out of PATH, which holds nothing else of the
   * machine's beyond the tools the harness names.
   */
  function runHarness(key: string, dockerExit: number | null, args: string[]) {
    const root = path.join(scratch, `harness-${key}`);
    const bin = path.join(root, 'bin');
    for (const d of ['scripts/pentest', 'scripts/e2e', 'database', 'bin', 'tmp']) {
      mkdirSync(path.join(root, d), { recursive: true });
    }
    symlinkSync(path.join(REPO_ROOT, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'));
    for (const f of ['run-heavy.sh', 'zap-baseline.sh', 'zap-active.sh']) {
      copyFileSync(path.join(REPO_ROOT, 'scripts', 'pentest', f), path.join(root, 'scripts', 'pentest', f));
    }
    writeFileSync(path.join(root, 'scripts', 'e2e', 'start-stack.sh'), 'exit 0\n');
    writeFileSync(path.join(root, 'database', 'schema.sql'), '');
    for (const tool of ['node', 'sqlite3', 'curl']) {
      writeFileSync(path.join(bin, tool), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    }
    if (dockerExit !== null) {
      writeFileSync(
        path.join(bin, 'docker'),
        ['#!/bin/bash', `[ "$1" = "run" ] && { echo "scan ended"; exit ${dockerExit}; }`, 'exit 0'].join('\n') + '\n',
        { mode: 0o755 },
      );
    }
    for (const tool of ['bash', 'env', 'mktemp', 'dirname', 'basename', 'rm', 'cat', 'tail', 'head', 'grep', 'sed', 'awk', 'tee', 'timeout', 'sleep', 'seq', 'shred', 'sort', 'tr', 'date', 'wc']) {
      const from = ['/usr/bin', '/bin'].map((d) => path.join(d, tool)).find((p) => existsSync(p));
      if (from) symlinkSync(from, path.join(bin, tool));
    }
    return spawnSync('/bin/bash', [path.join(root, 'scripts', 'pentest', 'run-heavy.sh'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: bin, TMPDIR: path.join(root, 'tmp') },
      ...SPAWN_GUARD,
    });
  }

  // Defect caught: the scan that must run before a production deploy is
  // skipped or dies, and the check that requires it still passes.
  it.each([
    ['Docker is missing', 'no-docker', null, []],
    ['the scan did not complete', 'broken', 125, []],
    ['the active scan did not complete', 'broken-active', 125, ['--zap-active']],
  ])('fails when %s, which a run that did not ask only lists', (_label, key, dockerExit, scan) => {
    const asked = runHarness(`${key}-asked`, dockerExit, ['--require-zap', ...scan]);
    expect(asked.status, asked.stdout + asked.stderr).not.toBe(0);
    expect(asked.stderr).toContain('the ZAP scan was asked for and did not complete');
    expect(warningsListed(asked.stderr)).toContain('NOT RUN');
    const unasked = runHarness(`${key}-unasked`, dockerExit, scan);
    expect(unasked.status, unasked.stdout + unasked.stderr).toBe(0);
  });

  // Defect caught: a scan that did run fails the check, for its findings or at all.
  it.each([
    ['a clean baseline', 'clean', 0, ['--require-zap']],
    ['a baseline with findings', 'findings', 2, ['--require-zap']],
    ['an active scan with findings', 'active', 2, ['--require-zap', '--zap-active']],
  ])('passes after %s', (_label, key, dockerExit, args) => {
    const r = runHarness(key, dockerExit, args);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});

describe('zap-baseline.sh when the scan hangs', () => {
  // Defect caught: a ZAP container that never finishes (it once sat unhealthy for
  // forty minutes) blocks the pentest gate and the whole local run with it, and
  // the report then reads as a completed scan.
  it.each([
    ['the baseline scan', SCRIPT, 'baseline'],
    ['the opt-in active scan', ACTIVE_SCRIPT, 'active'],
  ])('stops %s at its time limit, passes, and says NOT RUN', (_label, script, key) => {
    const bin = path.join(scratch, `hanging-docker-${key}`);
    mkdirSync(bin, { recursive: true });
    const calls = path.join(scratch, `docker-calls-${key}.log`);
    // A docker whose `run` never returns on its own and ignores the polite stop
    // signal, as the real client does when the scan inside the container is its
    // first process: only a forced kill ends it.
    writeFileSync(
      path.join(bin, 'docker'),
      ['#!/bin/bash', `echo "$*" >> "${calls}"`, `[ "$1" = "run" ] && trap '' TERM && exec sleep 60`, 'exit 0'].join('\n') + '\n',
      { mode: 0o755 },
    );
    const r = spawnSync('/bin/bash', [script], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, ZAP_TIMEOUT_SECONDS: '1', ZAP_KILL_AFTER_SECONDS: '1' },
      ...SPAWN_GUARD,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(warningsListed(r.stderr)).toMatch(/\[zap(-active)?\] NOT RUN/);
    const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
    const name = /--name (\S+)/.exec(log)?.[1];
    expect(name, log).toBeDefined();
    expect(log).toMatch(new RegExp(`^stop .*${name}`, 'm'));
  });
});
