/**
 * The gate that keeps every append-only table append-only.
 *
 * A permanent record (an audit row, a ballot, a payment transition, an
 * expulsion) is protected by a database trigger that refuses the change. The
 * gate holds a hand-kept list of those triggers, so a trigger missing from the
 * list can be dropped from the schema with nothing noticing.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REPO_ROOT = process.cwd();
const GATE = join(REPO_ROOT, 'scripts/ci/check_append_only_triggers.sh');
const SCHEMA = readFileSync(join(REPO_ROOT, 'database/schema.sql'), 'utf8');
const DECLARED = /^CREATE TRIGGER (trg_\w+_no_(?:update|delete))\b/gm;

function runGate(schema: string): { exitCode: number; stderr: string } {
  const root = createScratchDir('append-only-triggers');
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    mkdirSync(join(root, 'database'));
    writeFileSync(join(root, 'database', 'schema.sql'), schema);
    const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
    return { exitCode: res.status ?? -1, stderr: res.stderr ?? '' };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('the append-only trigger gate', () => {
  it('passes on the schema as it stands', () => {
    const res = runGate(SCHEMA);
    expect(res.exitCode, res.stderr).toBe(0);
  });

  // Defect caught: a new append-only table whose trigger was never added to the
  // gate's list, so a later schema change drops the trigger and an expulsion or
  // a barred address can be quietly rewritten.
  it('names every append-only trigger the schema declares when it is gone', () => {
    const declared = [...SCHEMA.matchAll(DECLARED)].map((m) => m[1]);
    expect(declared.length).toBeGreaterThan(0);
    const res = runGate(SCHEMA.replace(DECLARED, 'CREATE TRIGGER gone_$1'));
    expect(res.exitCode).toBe(1);
    const named = new Set(res.stderr.split('\n'));
    expect(declared.filter((name) => !named.has(name)), 'triggers the gate would not miss').toEqual([]);
  });
});
