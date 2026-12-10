/**
 * The deploy reads the host's CPU allowance before any step runs.
 *
 * Contract: a host with too little CPU left to bring the site back up is not
 * deployed to, because the deploy would stop a site it could not start again.
 * The operator can go ahead by naming a flag, for a host that has nothing left
 * to lose. A reading that cannot be taken lets the deploy go on and is listed
 * as not proven. The check is asked about the deploy's own target and never
 * reads the credential the deploy carries on stdin.
 *
 * The preflight is lifted from the shipped entry point by its own first and
 * last lines and run with a stand-in for the check. Nothing reaches AWS or a
 * host.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = process.cwd();
const ENTRY = readFileSync(join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8');
const scratch = createScratchDir('deploy-cpu-preflight');
afterAll(() => removeScratch(scratch));
let seq = 0;

/** A stretch of the entry point, from one whole line to the first later line equal to `last`. */
function stretch(first: string, last: string): string {
  const lines = ENTRY.split('\n');
  const start = lines.indexOf(first);
  expect(start, first).toBeGreaterThan(-1);
  const end = lines.indexOf(last, start);
  expect(end, last).toBeGreaterThan(start);
  return lines.slice(start, end + 1).join('\n');
}

interface Drive {
  target?: 'staging' | 'production';
  /** The stand-in check's exit: 0 enough, 4 too little, anything else unread. */
  verdict: number;
  args?: string[];
  dryRun?: boolean;
}

function drive({ target = 'staging', verdict, args = [], dryRun = false }: Drive) {
  const world = join(scratch, `world-${++seq}`);
  mkdirSync(world, { recursive: true });
  const asked = join(world, 'asked');
  const stdinSeen = join(world, 'stdin-seen');
  const check = join(world, 'check.sh');
  writeFileSync(check, [
    '#!/usr/bin/env bash',
    `printf '%s' "$*" > ${JSON.stringify(asked)}`,
    `cat > ${JSON.stringify(stdinSeen)}`,
    'echo "ERROR: the host has 3% of its CPU burst capacity" >&2',
    'echo "---FOOTBAG-PROBLEM--- LISTED ERROR stand-in problem" >&2',
    `exit ${verdict}`,
  ].join('\n') + '\n', { mode: 0o755 });

  const driver = join(world, 'driver.sh');
  writeFileSync(driver, [
    'set -euo pipefail',
    `source ${JSON.stringify(join(REPO_ROOT, 'scripts/lib/closing-report.sh'))}`,
    `SCRIPT_DIR=${JSON.stringify(world)}`,
    // The entry point's own reading of its arguments, so the flag is proved to
    // reach the preflight and to be kept from the scripts it hands off to.
    stretch('TARGET="staging"', 'DEPLOY_TARGET="footbag-${TARGET}"'),
    `DRY_RUN_ASKED=${dryRun ? 1 : 0}`,
    stretch('# The host\'s CPU allowance, before any step.', 'esac'),
    'echo "REACHED-FIRST-STEP with: $*" >&2',
  ].join('\n') + '\n');

  const res = spawnSync('bash', [driver, '--target', target, ...args], {
    cwd: world, encoding: 'utf8', env: { ...process.env, FOOTBAG_CPU_CHECK_CMD: check },
    input: 'fixture-credential\n', ...SPAWN_GUARD,
  });
  const err = res.stderr ?? '';
  const at = err.indexOf('==== Closing report');
  return {
    status: res.status,
    err,
    report: at < 0 ? '' : err.slice(at),
    asked: existsSync(asked) ? readFileSync(asked, 'utf8') : '',
    stdinSeen: existsSync(stdinSeen) ? readFileSync(stdinSeen, 'utf8') : null,
  };
}

describe('the deploy reads the host\'s CPU allowance before any step', () => {
  // Defect caught: a deploy stopping the site on a host with no CPU left to
  // start it again, so the deploy takes the site down.
  it('stops before the first step on a host short of CPU, naming the reading and the way ahead', () => {
    for (const target of ['staging', 'production'] as const) {
      const r = drive({ target, verdict: 4 });
      expect(r.status, r.err).toBe(1);
      expect(r.err).not.toContain('REACHED-FIRST-STEP');
      expect(r.err).toContain('3% of its CPU burst capacity');
      expect(r.err).not.toContain('---FOOTBAG-PROBLEM---');
      expect(r.report).toMatch(/Errors \(\d+\):\n(?: {2}- .*\n)* {2}- .*--despite-low-cpu/);
      expect(r.asked).toBe(`--target ${target} --burst-only --min-burst 20`);
      expect(r.stdinSeen).toBe('');
    }
  });

  it('goes on when the allowance is enough, and lists it as proven', () => {
    const r = drive({ verdict: 0, args: ['-k'] });
    expect(r.status, r.err).toBe(0);
    expect(r.err).toContain('REACHED-FIRST-STEP with: -k');
    expect(r.report).toMatch(/Proven:\n {2}- .*CPU allowance/);
  });

  // Defect caught: a machine that cannot read AWS refused every deploy, or the
  // unknown reported as enough.
  it('goes on, listing it as not proven, when the allowance cannot be read', () => {
    const r = drive({ verdict: 1 });
    expect(r.status, r.err).toBe(0);
    expect(r.err).toContain('REACHED-FIRST-STEP');
    expect(r.report).toMatch(/Not proven:\n {2}- .*CPU allowance/);
    expect(r.report).not.toMatch(/Errors/);
  });

  // Defect caught: an urgent deploy to a host already down refused for hours
  // with no way through, or the flag reaching a script that rejects it.
  it('goes on with a warning when the operator named the flag, and on a dry run', () => {
    const forced = drive({ verdict: 4, args: ['-k', '--despite-low-cpu'] });
    expect(forced.status, forced.err).toBe(0);
    expect(forced.err).toContain('REACHED-FIRST-STEP with: -k\n');
    expect(forced.report).toMatch(/Warnings \(1\):\n {2}- .*CPU/);
    expect(drive({ verdict: 4, dryRun: true }).status).toBe(0);
  });
});
