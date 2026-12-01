/**
 * Maintainer scripts that change rows in the database they are pointed at never
 * patch a copy of production. A copy is replaced by a fresh copy; the copy
 * builder resets the cutover marker, so only the copy row tells these scripts
 * what they are looking at.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { productionCopyRefusal } from '../../scripts/lib/production-copy-refusal';
import { PRODUCTION_COPY_CONFIG_KEY } from '../../src/lib/productionCopy';

const REPO_ROOT = process.cwd();
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

let dir: string;

beforeEach(() => { dir = createScratchDir('production-copy-refusal'); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A database holding only this file's own system_config table, with the given keys. */
function dbWithKeys(name: string, keys: string[]): string {
  const p = join(dir, name);
  const db = new BetterSqlite3(p);
  db.exec('CREATE TABLE system_config (id TEXT PRIMARY KEY, config_key TEXT NOT NULL, value_json TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO system_config (id, config_key, value_json) VALUES (?, ?, ?)');
  keys.forEach((k, i) => insert.run(`cfg_${i}`, k, '"x"'));
  db.close();
  return p;
}

function sha(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

describe('the copy refusal maintainer scripts share', () => {
  // Defect caught: a copy reads as an ordinary database and a script patches it.
  it('refuses a copy of production', () => {
    const p = dbWithKeys('copy.db', ['post_cutover', PRODUCTION_COPY_CONFIG_KEY]);
    expect(productionCopyRefusal(p, 'a script')).toMatch(/is a copy of production/);
  });

  // Defect caught: the refusal blocks every ordinary database too.
  it('lets an ordinary database through, cutover marker or not', () => {
    expect(productionCopyRefusal(dbWithKeys('plain.db', ['post_cutover']), 'a script')).toBeNull();
  });

  // Defect caught: a fresh or foreign file with no configuration table is refused.
  it('lets a database with no system_config table through', () => {
    const p = join(dir, 'bare.db');
    new BetterSqlite3(p).close();
    expect(productionCopyRefusal(p, 'a script')).toBeNull();
  });

  // Defect caught: a file that cannot be read is taken as "not a copy".
  it('refuses a file it cannot read as a database', () => {
    const p = join(dir, 'garbage.db');
    writeFileSync(p, 'this is not a database, but it is long enough to have a header'.repeat(4));
    expect(productionCopyRefusal(p, 'a script')).toMatch(/could not read whether/);
  });
});

describe('each maintainer script that patches a database refuses a copy before writing', () => {
  function runScript(script: string, args: string[]): { status: number; stderr: string } {
    // The project's own tsx binary, never npx, so the run cannot reach the registry.
    const r = spawnSync(TSX, [join(REPO_ROOT, 'scripts', script), ...args], {
      cwd: REPO_ROOT, encoding: 'utf8', ...SPAWN_GUARD,
    });
    return { status: r.status ?? -1, stderr: r.stderr ?? '' };
  }

  // Defect caught: the club cleanup's --apply rewrites club rows in a copy.
  it('cleanup-club-data-cl1.ts', () => {
    const p = dbWithKeys('copy.db', [PRODUCTION_COPY_CONFIG_KEY]);
    const before = sha(p);
    const r = runScript('cleanup-club-data-cl1.ts', ['--apply', '--db', p]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is a copy of production');
    expect(sha(p)).toBe(before);
  });

  // Defect caught: the provenance applier links persons in a copy.
  it('apply-provenance-candidates.ts', () => {
    const p = dbWithKeys('copy.db', [PRODUCTION_COPY_CONFIG_KEY]);
    const csv = join(dir, 'candidates.csv');
    writeFileSync(csv, 'historical_person_id,candidate_legacy_member_id\n');
    const before = sha(p);
    const r = runScript('apply-provenance-candidates.ts', ['--db', p, '--input', csv, '--audit-dir', dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is a copy of production');
    expect(sha(p)).toBe(before);
  });
});
