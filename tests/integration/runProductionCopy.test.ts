/**
 * The production copy's entry point: how it takes its private snapshot of the
 * live database, and what it leaves behind.
 *
 * The snapshot is taken in one read transaction, so it completes while the
 * site goes on writing: an online backup restarts each time another
 * connection writes, and on a busy database may never finish. A copy made in
 * one transaction is also compacted, carrying no freed page, which is how a
 * test can tell the two methods apart. The finished copy is readable by its
 * owner only, since it carries member personal data.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { scratchPath, removeScratch } from '../fixtures/scratchDir';
import { insertMember } from '../fixtures/factories';

const { dbPath } = setTestEnv('3629');
const sourcePath = scratchPath('run-copy-source', '.db');

let entry: typeof import('../../src/runProductionCopy');
let service: typeof import('../../src/services/productionCopyService');
let dbModule: typeof import('../../src/db/db');

/** What the snapshot looked like when the copy service was handed it. */
const seen: { freePages?: number; mode?: number } = {};
let sourceFreePages = 0;

beforeAll(async () => {
  const src = createTestDb(sourcePath);
  insertMember(src, { slug: 'run_copy_admin', is_admin: 1 });
  // Freed pages in the live file: rows written and deleted, as a running site
  // leaves them. A page-by-page backup carries them; a one-transaction copy
  // does not.
  // A table this file creates, filled and dropped, so no schema change survives
  // for the copy's column register to refuse.
  src.exec('CREATE TABLE run_copy_filler (body TEXT)');
  const fill = src.prepare('INSERT INTO run_copy_filler (body) VALUES (?)');
  for (let i = 0; i < 400; i += 1) fill.run('x'.repeat(2000));
  src.exec('DROP TABLE run_copy_filler');
  sourceFreePages = (src.pragma('freelist_count', { simple: true }) as number);
  src.close();

  entry = await import('../../src/runProductionCopy');
  service = await import('../../src/services/productionCopyService');
  dbModule = await import('../../src/db/db');
  const original = service.productionCopyService.buildFromSnapshot.bind(service.productionCopyService);
  vi.spyOn(service.productionCopyService, 'buildFromSnapshot').mockImplementation((snapshot: string, ...rest) => {
    const h = new BetterSqlite3(snapshot, { readonly: true });
    seen.freePages = h.pragma('freelist_count', { simple: true }) as number;
    h.close();
    seen.mode = fs.statSync(snapshot).mode & 0o777;
    return original(snapshot, ...rest);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  dbModule?.checkpointAndCloseDatabase();
  cleanupTestDb(dbPath);
  removeScratch(sourcePath);
});

describe('the production copy entry point', () => {
  it('snapshots the live database in one transaction, readable by its owner only', async () => {
    // Defect caught: a page-by-page online backup, which restarts on every
    // write the site makes and may never finish on a busy database; and a
    // snapshot, which holds every credential, readable by other accounts.
    expect(sourceFreePages, 'the fixture left no freed page to tell the methods apart').toBeGreaterThan(10);
    const code = await entry.runProductionCopy(['--source', sourcePath]);
    expect(code).toBe(0);
    expect(seen.freePages).toBe(0);
    expect(seen.mode).toBe(0o600);
  });

  it('leaves the finished copy readable by its owner only, and no snapshot beside it', () => {
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    const dir = fs.readdirSync(path.dirname(dbPath));
    expect(dir.filter((f) => f.startsWith(`snapshot-${process.pid}.db`))).toEqual([]);
  });
});
