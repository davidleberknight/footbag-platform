/**
 * scripts/verify-data-rights.sh: the staging proof that a member can download
 * their data and delete their account, run in a browser on a throwaway account.
 *
 * What carries the risk: it deletes an account, so it must never act on
 * production, on an account nobody chose, or report a failed check as proved.
 * The browser and the host read are stand-ins here; what the browser itself
 * refuses is proved by the end-to-end spec for it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPT = join(process.cwd(), 'scripts/verify-data-rights.sh');
const BASE = 'https://staging.example.test';
let dir: string;
let calls: string;

beforeEach(() => { dir = createScratchDir('verify-data-rights'); calls = join(dir, 'calls'); });
afterEach(() => removeScratch(dir));

function stub(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\necho "${name} $*" >> ${JSON.stringify(calls)}\n${body}\n`, { mode: 0o755 });
  return path;
}

function run(args: string[], o: { diagnostics?: string; browser?: string } = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      VERIFY_DATA_RIGHTS_BASE_URL: BASE,
      VERIFY_DATA_RIGHTS_DIAGNOSTICS: stub('diagnostics', o.diagnostics ?? 'echo "== legacy_members"; echo "CLAIMABLE 777"'),
      VERIFY_DATA_RIGHTS_BROWSER: stub('browser', o.browser ?? 'echo "  ok    all"'),
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}
const called = () => (existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : []);

describe('verify-data-rights.sh', () => {
  // Defect caught: an account deleted on production, or on an environment
  // nobody named.
  it.each([
    [['--target', 'production']], [['--target', 'development']], [[]], [['--target']],
    [['--target', 'staging', '--record', 'a b']], [['--target', 'staging', '--record', '']],
  ])('refuses %j and reaches nothing', (args) => {
    const r = run(args);
    expect(r.status, r.out).toBe(2);
    expect(called()).toEqual([]);
  });

  it('runs the browser on the record staging names, and says the run is synthetic', () => {
    const r = run(['--target', 'staging']);
    expect(r.status, r.out).toBe(0);
    expect(called()).toEqual(['diagnostics --target staging claimable-player', `browser ${BASE} 777`]);
    expect(r.out).toContain('SYNTHETIC: VERIFY_DATA_RIGHTS_BROWSER');
  });

  // Defect caught: a stopped run that cannot be finished on the account it built.
  it('runs on a record it is given, choosing none', () => {
    const r = run(['--target', 'staging', '--record', '41']);
    expect(r.status, r.out).toBe(0);
    expect(called()).toEqual([`browser ${BASE} 41`]);
  });

  // Defect caught: a run carrying on, or passing, with no record chosen.
  it.each([
    ['none is left', 'echo "NO CLAIMABLE PLAYER: none"; exit 3'],
    ['the host cannot be read', 'exit 1'],
    ['the answer names none', 'echo "== legacy_members"'],
    ['the answer names two', 'echo "CLAIMABLE 1"; echo "CLAIMABLE 2"'],
  ])('stops before the browser when %s', (_label, diagnostics) => {
    const r = run(['--target', 'staging'], { diagnostics });
    expect(r.status, r.out).toBe(1);
    expect(called().some((c) => c.startsWith('browser'))).toBe(false);
  });

  // Defect caught: a failed check recorded as proved, or stopping without
  // naming the record the run would have to be finished on.
  it('fails when the browser check fails, naming the record to finish on', () => {
    const r = run(['--target', 'staging'], { browser: 'echo "ERROR: the deleted account can still sign in" >&2; exit 1' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('--record 777');
    expect(r.out).not.toMatch(/VERDICT: DONE/);
  });
});
