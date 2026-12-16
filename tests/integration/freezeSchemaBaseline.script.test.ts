/**
 * scripts/freeze-schema-baseline.sh: makes the frozen schema baseline once,
 * from a committed schema.sql, and never again.
 *
 * Each case runs the script inside a throwaway repository through its root
 * seam, so nothing in this checkout is written.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/freeze-schema-baseline.sh');
const SCHEMA = 'CREATE TABLE t (id TEXT);\n';

let tree: string;
const baseline = () => join(tree, 'database', 'baseline-schema.sql');

function git(...args: string[]): void {
  const r = spawnSync('git', ['-C', tree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf-8', ...SPAWN_GUARD });
  expect(r.status, r.stderr).toBe(0);
}

beforeEach(() => {
  tree = createScratchDir('freeze-schema-baseline');
  mkdirSync(join(tree, 'database'));
  writeFileSync(join(tree, 'database', 'schema.sql'), SCHEMA);
  spawnSync('git', ['init', '-q', tree], SPAWN_GUARD);
  git('add', 'database');
  git('commit', '-qm', 'schema');
});
afterEach(() => removeScratch(tree));

function run() {
  const r = spawnSync('bash', [SCRIPT], { encoding: 'utf-8', env: { ...process.env, FREEZE_BASELINE_ROOT: tree }, ...SPAWN_GUARD });
  return { status: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

describe('freezing the schema baseline', () => {
  // Defect caught: the freeze cannot make the baseline the release-candidate
  // check demands, or makes one that differs from the schema it copies.
  it('writes a byte-identical copy of a committed schema.sql', () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(baseline(), 'utf-8')).toBe(SCHEMA);
  });

  // Defect caught: a second run overwrites the frozen baseline with a later
  // schema, hiding a change that skipped its migration.
  it('refuses when a baseline already exists, leaving it as it was', () => {
    writeFileSync(baseline(), 'CREATE TABLE old (id TEXT);\n');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/already exists/);
    expect(readFileSync(baseline(), 'utf-8')).toBe('CREATE TABLE old (id TEXT);\n');
  });

  // Defect caught: the baseline copies an uncommitted schema no commit names,
  // so the tag can carry a baseline its schema.sql never held.
  it('refuses when schema.sql has uncommitted changes, writing nothing', () => {
    writeFileSync(join(tree, 'database', 'schema.sql'), `${SCHEMA}CREATE TABLE u (id TEXT);\n`);
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/uncommitted changes/);
    expect(existsSync(baseline())).toBe(false);
  });
});
