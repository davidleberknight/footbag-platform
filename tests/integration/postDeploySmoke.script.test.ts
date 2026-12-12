/**
 * scripts/lib/post-deploy-smoke.sh: the smoke checks both deploy paths run once
 * a release is live, and how their failures reach the deploy's closing report.
 *
 * The library runs the route smoke and the security probes from REPO_ROOT, so
 * each case points REPO_ROOT at a scratch tree whose two smoke scripts are
 * stand-ins printing the same pass and fail lines the real ones print. The
 * closing report is read from the file FOOTBAG_CR_REPORT_TO names, which is
 * how a calling script collects it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import * as path from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(REPO_ROOT, 'scripts', 'lib', 'post-deploy-smoke.sh');
const CLOSING = path.join(REPO_ROOT, 'scripts', 'lib', 'closing-report.sh');

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

/** A stand-in smoke script printing the given lines, then exiting with `status`. */
function smokeScript(lines: string[], status: number): string {
  return ['#!/usr/bin/env bash', ...lines.map((l) => `printf '%s\\n' ${JSON.stringify(l)}`), `exit ${status}`].join('\n') + '\n';
}

function run(local: { lines: string[]; status: number }, security: { lines: string[]; status: number }) {
  dir = createScratchDir('post-deploy-smoke');
  const fakeRoot = path.join(dir, 'repo');
  mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });
  writeFileSync(path.join(fakeRoot, 'scripts', 'smoke-local.sh'), smokeScript(local.lines, local.status));
  writeFileSync(path.join(fakeRoot, 'scripts', 'smoke-security.sh'), smokeScript(security.lines, security.status));
  // The library writes into a caller's report only when the caller made the file.
  const report = path.join(dir, 'report.tsv');
  writeFileSync(report, '');
  const harness = path.join(dir, 'harness.sh');
  writeFileSync(harness, [
    'set -euo pipefail',
    `source ${JSON.stringify(CLOSING)}`,
    `source ${JSON.stringify(LIB)}`,
    `REPO_ROOT=${JSON.stringify(fakeRoot)}`,
    'if run_post_deploy_smoke https://site.example.test staging; then cr_proved "smoke passed"; fi',
    'cr_finish',
  ].join('\n') + '\n');
  const res = spawnSync('bash', [harness], {
    encoding: 'utf-8',
    env: { ...process.env, FOOTBAG_CR_REPORT_TO: report, TMPDIR: dir },
    ...SPAWN_GUARD,
  });
  const rows = existsSync(report) ? readFileSync(report, 'utf-8').split('\n').filter(Boolean) : [];
  const errors = rows.filter((r) => r.startsWith('ERROR\t')).map((r) => r.replace(/^ERROR\t[^:]*: /, ''));
  // Defect caught: the kept smoke output left in the operator's temp directory
  // after every deploy.
  expect(readdirSync(dir).filter((f) => f.startsWith('footbag-smoke.')), 'kept smoke output left behind').toEqual([]);
  return { res, rows, errors };
}

const PASSING = { lines: ['  ✓  home page (200)'], status: 0 };

describe('post-deploy-smoke.sh', () => {
  it('names every failed security probe in the closing report, not only that the probes failed', () => {
    // Defect caught: a deploy whose security smoke failed reporting only "security
    // smoke probes failed", so which probe failed lived in scrollback alone, gone
    // before the operator of a long sitting or a rollback rehearsal looked, and
    // never reaching the report of the script that ran the deploy.
    const { res, errors } = run(PASSING, {
      lines: [
        '  ✓  member-only route gated (302 → login)',
        '  ✗  password-forgot equivalence — registered 000 (no answer from the site, curl exit 28)',
        '  ✗  Referrer-Policy — header absent',
        'SECURITY SMOKE FAILED',
      ],
      status: 1,
    });
    expect(res.status, res.stderr).not.toBe(0);
    expect(errors).toEqual([
      'security smoke: password-forgot equivalence — registered 000 (no answer from the site, curl exit 28)',
      'security smoke: Referrer-Policy — header absent',
      'security smoke probes failed against https://site.example.test',
    ]);
  });

  it('names every failed route check, and does not go on to the security probes', () => {
    // Defect caught: the route smoke's failures reported without the routes
    // named; or the security probes run against a site already known broken,
    // their failures then reported as though they were the cause.
    const { res, rows, errors } = run(
      { lines: ['  ✓  home page (200)', '  ✗  /events — expected 200, got 502', 'SMOKE CHECK FAILED'], status: 1 },
      { lines: ['  ✗  never run'], status: 1 },
    );
    expect(res.status, res.stderr).not.toBe(0);
    expect(errors).toEqual([
      'route smoke: /events — expected 200, got 502',
      'post-deploy smoke check failed against https://site.example.test',
    ]);
    // The caller is told the smoke failed, so it never records the smoke as passed.
    expect(rows).not.toContain('PROVED\tharness.sh: smoke passed');
  });

  it('still fails the deploy when a check fails without marking any probe', () => {
    // Defect caught: a smoke script that stops before its first probe (a bad
    // argument, a crash) reading as a pass because no failure line was found.
    const { res, rows, errors } = run(PASSING, { lines: ['ERROR: SMOKE_ENV must be set'], status: 1 });
    expect(res.status, res.stderr).not.toBe(0);
    expect(errors).toEqual(['security smoke probes failed against https://site.example.test']);
    expect(rows).not.toContain('PROVED\tharness.sh: smoke passed');
  });

  it('records no error when both checks pass', () => {
    // The other side of the bound: a passing deploy reports nothing to act on.
    const { res, rows, errors } = run(PASSING, { lines: ['  ✓  X-Content-Type-Options: nosniff'], status: 0 });
    expect(res.status, res.stderr).toBe(0);
    expect(errors).toEqual([]);
    expect(rows).toContain('PROVED\tharness.sh: smoke passed');
  });
});
