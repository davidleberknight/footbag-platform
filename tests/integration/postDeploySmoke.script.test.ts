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

describe('the address a deploy smokes', () => {
  const WWW = 'https://www.example.invalid';
  const PREVIEW = 'https://preview.example.invalid';

  /** What post_deploy_smoke_address prints, and says on stderr, for a host's base and smoke addresses. */
  function choose(base: string, smoke: string) {
    const res = spawnSync('bash', ['-c', `source ${JSON.stringify(LIB)}; post_deploy_smoke_address "$1" "$2"`, 'x', base, smoke], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    return { url: res.stdout.trim(), said: res.stderr };
  }

  it('smokes the smoke address while the host is given www early, and says so', () => {
    // Defect caught: the rehearsal's deploy, or the launch's first one, smoking
    // www, which then reaches the legacy site or the notice and fails the deploy
    // of a release that is fine.
    const r = choose(WWW, PREVIEW);
    expect(r.url).toBe(PREVIEW);
    expect(r.said).toContain(WWW);
    expect(r.said).toContain(PREVIEW);
  });

  it('smokes the base address when the host records no smoke address, or the same one', () => {
    // Defect caught: a host deployed before the tree publishes the smoke address
    // left with nothing to smoke, or a note printed on every ordinary deploy.
    expect(choose(WWW, '')).toEqual({ url: WWW, said: '' });
    expect(choose(WWW, WWW)).toEqual({ url: WWW, said: '' });
  });

  it('gives nothing to smoke for a host with no base address, whatever its smoke address', () => {
    // Defect caught: a host missing its base address smoked through its smoke
    // address and reported done, instead of refused.
    expect(choose('', PREVIEW).url).toBe('');
  });

  it('is what both deploys smoke, read from the host they just confirmed', () => {
    // Defect caught: one deploy path still smoking the base address. Each
    // deploy's own lines, from its host check to its choice, run against a
    // stand-in host check.
    for (const rel of ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh']) {
      const lines = readFileSync(path.join(REPO_ROOT, rel), 'utf-8').split('\n');
      // The host check asked again just before the choice, after the deploy.
      const choice = lines.findIndex((l) => l.startsWith('smoke_url='));
      const start = choice - 1;
      expect(choice, rel).toBeGreaterThan(0);
      expect(lines[start], rel).toBe('require_host_is "$REMOTE" "$FOOTBAG_ENV" || exit 1');
      const res = spawnSync('bash', ['-c', [
        `source ${JSON.stringify(LIB)}`,
        `require_host_is() { HOST_PUBLIC_BASE_URL=${WWW}; HOST_SMOKE_BASE_URL=${PREVIEW}; }`,
        ...lines.slice(start, choice + 1),
        'printf "%s\\n" "$smoke_url"',
      ].join('\n')], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(res.stdout.trim(), `${rel}: ${res.stderr}`).toBe(PREVIEW);
    }
  });
});
