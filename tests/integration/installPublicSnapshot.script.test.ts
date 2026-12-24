/**
 * Installing the public snapshot as the local database:
 * scripts/install-public-snapshot.sh.
 *
 * A developer types APPLY and gets a site with real public content and test
 * accounts. Their old database is never lost: it is kept beside the new one, and
 * every refusal and failure leaves it exactly as it was. A branch's migrations
 * are applied, and a branch the snapshot is newer than is refused, never offered
 * a wipe.
 *
 * Whole runs at a pseudo-terminal on scratch databases, with a snapshot made by
 * the real builder and the real persona seeder. The last cases open the
 * installed database through the site itself.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import request from 'supertest';
import { setTestEnv, cleanupTestDb, importApp } from '../fixtures/testDb';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal, type PtySessionResult } from '../fixtures/ptySession';
import { insertSchemaMigration } from '../fixtures/factories';
import { createSnapshotSource } from '../fixtures/publicSnapshotSource';

const { dbPath } = setTestEnv('7583');
const REPO = process.cwd();
const SCRIPT = path.join(REPO, 'scripts/install-public-snapshot.sh');
const root = createScratchDir('install-public-snapshot');
const snapshot = path.join(root, 'snapshot.db');

let dir: string;
let target: string;
let branch: string;
let cases = 0;

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const ask = (file: string, sql: string): unknown => {
  const db = new BetterSqlite3(file, { readonly: true });
  try { return db.prepare(sql).pluck().get(); } finally { db.close(); }
};

function install(typed: string, o: { from?: string; env?: Record<string, string>; script?: string } = {}): PtySessionResult {
  const script = o.script ?? SCRIPT;
  return spawnAtTerminal(`bash ${JSON.stringify(script)} --from ${JSON.stringify(o.from ?? snapshot)}`, {
    typed,
    cwd: REPO,
    env: { ...process.env, PUBLIC_SNAPSHOT_TARGET_DB: target, PUBLIC_SNAPSHOT_SCHEMA_ROOT: branch, ...o.env },
  });
}

/** A copy of the snapshot the case may change first. */
function snapshotWith(change: (db: BetterSqlite3.Database) => void): string {
  const file = path.join(dir, 'changed-snapshot.db');
  fs.copyFileSync(snapshot, file);
  const db = new BetterSqlite3(file);
  change(db);
  db.close();
  return file;
}

/** What a developer already has: a database whose newest write is still in its log. */
function oldDatabase(): void {
  const db = new BetterSqlite3(target);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE mine (note TEXT)');
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec(`CREATE TABLE newest AS SELECT 'only in the log' AS note`);
  // Copied while open, as a killed site leaves them, then put back.
  for (const s of ['', '-wal', '-shm']) fs.copyFileSync(`${target}${s}`, `${target}${s}.kept`);
  db.close();
  for (const s of ['', '-wal', '-shm']) fs.renameSync(`${target}${s}.kept`, `${target}${s}`);
}
const oldBytes = (): string => ['', '-wal', '-shm'].map((s) => sha(fs.readFileSync(`${target}${s}`, 'latin1'))).join();
const files = (): string[] => fs.readdirSync(path.dirname(target)).sort();

beforeAll(() => {
  const source = path.join(root, 'source.db');
  createSnapshotSource(source).close();
  const res = spawnSync('node_modules/.bin/tsx', ['src/runPublicSnapshot.ts', '--source', source], {
    cwd: REPO, encoding: 'utf8', env: { ...process.env, FOOTBAG_DB_PATH: snapshot }, ...SPAWN_GUARD,
  });
  if (res.status !== 0) throw new Error(res.stderr);
});

beforeEach(() => {
  cases += 1;
  dir = path.join(root, `case-${cases}`);
  target = path.join(dir, 'database', 'footbag.db');
  branch = path.join(dir, 'branch');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.mkdirSync(path.join(branch, 'database', 'migrations'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'database', 'schema.sql'), path.join(branch, 'database', 'schema.sql'));
});

afterAll(() => {
  removeScratch(root);
  cleanupTestDb(dbPath);
});

describe.skipIf(!HAS_PTY_DRIVER)('installing the public snapshot', () => {
  // Defect caught: a developer's database, or the work still in its log, is
  // destroyed by the install, or the old log is read into the new database.
  it('keeps the old database whole beside the new one, and says where', () => {
    oldDatabase();
    const ledger = path.join(path.dirname(target), 'stub-payment-provider');
    fs.mkdirSync(path.join(ledger, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(ledger, 'sessions', 'mine.json'), '{}');
    const res = install('APPLY\n');
    expect(res.status, res.stdout).toBe(0);
    const backup = files().find((f) => /^footbag\.before-public-snapshot-\d{8}T\d{6}Z\.db$/.test(f));
    expect(backup, files().join()).toBeDefined();
    // Both the paths it named before asking are the ones it then used.
    const asked = res.stdout.slice(0, res.stdout.indexOf("Type 'APPLY'"));
    expect(asked).toContain(target);
    expect(asked).toContain(backup);
    expect(ask(path.join(path.dirname(target), backup!), 'SELECT note FROM newest')).toBe('only in the log');
    // The stand-in payment records go with the database they belong to.
    expect(fs.existsSync(path.join(ledger, 'sessions', 'mine.json'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(target), `${backup}.bak-stub-payment-provider`, 'sessions', 'mine.json'))).toBe(true);
    expect(ask(target, `SELECT COUNT(*) FROM sqlite_master WHERE name IN ('mine', 'newest')`)).toBe(0);
    expect(ask(target, `SELECT COUNT(*) FROM members WHERE id LIKE 'member\\_persona\\_%' ESCAPE '\\'`)).toBeGreaterThan(10);
    expect(ask(target, `SELECT title FROM events WHERE id = 'event-public'`)).toBe('Snapshot Jam');
    expect(files().filter((f) => f.startsWith('.public-snapshot'))).toEqual([]);
  });

  // Defect caught: a program killed half way through a write leaves the journal
  // that undoes it. Left behind, the journal damages the new database, and the
  // kept one can no longer be repaired.
  it('moves an unfinished write\'s journal with the old database', () => {
    const db = new BetterSqlite3(target);
    db.pragma('journal_mode = DELETE');
    db.exec(`CREATE TABLE mine (note TEXT);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
      INSERT INTO mine SELECT 'before' || hex(zeroblob(200)) FROM n`);
    // Too little cache for the change, so it reaches the file before the commit.
    db.pragma('cache_size = 5');
    db.exec(`BEGIN; UPDATE mine SET note = 'half' || hex(zeroblob(200))`);
    for (const s of ['', '-journal']) fs.copyFileSync(`${target}${s}`, `${target}${s}.kept`);
    db.exec('ROLLBACK');
    db.close();
    for (const s of ['', '-journal']) fs.renameSync(`${target}${s}.kept`, `${target}${s}`);

    const res = install('APPLY\n');
    expect(res.status, res.stdout).toBe(0);
    expect(files()).not.toContain('footbag.db-journal');
    expect(ask(target, 'PRAGMA integrity_check')).toBe('ok');
    const backup = files().find((f) => /^footbag\.before-public-snapshot-\w+\.db$/.test(f));
    // Opened for writing, because undoing the unfinished change writes the file.
    const kept = new BetterSqlite3(path.join(path.dirname(target), backup!));
    try {
      expect(kept.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(kept.prepare(`SELECT COUNT(*) FROM mine WHERE note LIKE 'before%'`).pluck().get()).toBe(3000);
    } finally { kept.close(); }
  });

  // Defect caught: an earlier install killed between its moves leaves the newest
  // writes behind, and the next one files them under a different backup.
  it('refuses when the old database is gone but its side files remain', () => {
    oldDatabase();
    const earlier = path.join(path.dirname(target), 'footbag.before-public-snapshot-20260101T000000Z.db');
    fs.renameSync(target, earlier);
    const res = install('APPLY\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(earlier);
    expect(files()).toEqual([path.basename(earlier), 'footbag.db-shm', 'footbag.db-wal']);
  });

  // Defect caught: the database is replaced although the developer said no.
  it('changes nothing without the typed APPLY', () => {
    oldDatabase();
    const before = oldBytes();
    expect(install('yes\n').status).toBe(1);
    expect(oldBytes()).toBe(before);
    expect(files()).toEqual(['footbag.db', 'footbag.db-shm', 'footbag.db-wal']);
  });

  // Defect caught: a branch with a new migration runs on a database that never
  // had it, or a developer is told to wipe the database to get the column.
  it("applies this branch's pending migration once, and records it", () => {
    const sql = 'ALTER TABLE clubs ADD COLUMN meeting_note TEXT;\n';
    fs.writeFileSync(path.join(branch, 'database', 'migrations', '0001_club_note.sql'), sql);
    fs.appendFileSync(path.join(branch, 'database', 'schema.sql'), sql);
    const res = install('APPLY\n');
    expect(res.status, res.stdout).toBe(0);
    expect(ask(target, `SELECT COUNT(*) FROM pragma_table_info('clubs') WHERE name = 'meeting_note'`)).toBe(1);
    expect(ask(target, `SELECT checksum FROM schema_migrations WHERE filename = '0001_club_note.sql'`)).toBe(sha(sql));
  });

  // Defect caught: a migration that fails half way is installed with half its
  // changes, or takes the old database with it.
  it('leaves the old database as it was when a migration fails', () => {
    oldDatabase();
    const before = oldBytes();
    fs.writeFileSync(path.join(branch, 'database', 'migrations', '0001_broken.sql'),
      'ALTER TABLE clubs ADD COLUMN half_done TEXT;\nALTER TABLE no_such_table ADD COLUMN x TEXT;\n');
    const res = install('APPLY\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/migration 0001_broken\.sql/);
    expect(oldBytes()).toBe(before);
    expect(files()).toEqual(['footbag.db', 'footbag.db-shm', 'footbag.db-wal']);
  });

  // Defect caught: old code runs on a newer database and fails page by page, or
  // a migration edited after it ran is taken as already applied.
  it('refuses a snapshot this branch is older than, and a migration the branch has edited', () => {
    const newer = snapshotWith((db) => {
      insertSchemaMigration(db, { filename: '0007_from_main.sql', checksum: 'a'.repeat(64) });
    });
    const ahead = install('APPLY\n', { from: newer });
    expect(ahead.status).toBe(1);
    expect(ahead.stdout).toMatch(/newer than this branch/);
    expect(ahead.stdout).toContain('0007_from_main.sql');
    expect(ahead.stdout).not.toMatch(/reset|wipe/i);

    fs.writeFileSync(path.join(branch, 'database', 'migrations', '0007_from_main.sql'), 'SELECT 1;\n');
    const edited = install('APPLY\n', { from: newer });
    expect(edited.status).toBe(1);
    expect(edited.stdout).toMatch(/edits a migration the snapshot has already had: 0007_from_main\.sql/);
    expect(files()).toEqual([]);
  });

  // Defect caught: a branch whose schema.sql has a column no migration adds
  // installs a database its own code crashes on.
  it('refuses a branch whose migrations do not produce its schema, naming the column', () => {
    fs.appendFileSync(path.join(branch, 'database', 'schema.sql'), 'ALTER TABLE clubs ADD COLUMN no_migration TEXT;\n');
    const res = install('APPLY\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('clubs.no_migration');
    expect(files()).toEqual([]);
  });

  // Defect caught: the running site goes on writing into the file moved aside,
  // so what the developer does next is lost without a word.
  it('refuses while a program has the database open', () => {
    oldDatabase();
    const open = new BetterSqlite3(target);
    try {
      open.prepare('SELECT COUNT(*) FROM mine').get();
      const res = install('APPLY\n');
      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(new RegExp(`in use \\(process ${process.pid}\\)`));
    } finally { open.close(); }
    expect(files().filter((f) => f.includes('before-public'))).toEqual([]);
  });

  // Defect caught: a full copy of production, with every member in it, or a
  // file that is no database at all, is installed because it was named.
  it('refuses a file that is not a public snapshot', () => {
    const withMembers = path.join(dir, 'copy.db');
    createSnapshotSource(withMembers).close();
    expect(install('APPLY\n', { from: withMembers }).stdout).toMatch(/not a usable public snapshot/);
    const junk = path.join(dir, 'junk.db');
    fs.writeFileSync(junk, 'not a database, but long enough to be read as one'.repeat(20));
    expect(install('APPLY\n', { from: junk }).status).toBe(1);
    expect(files()).toEqual([]);
  });

  // Defect caught: the run is pointed at a deployed environment and replaces
  // its database with a snapshot.
  it('refuses an environment other than development', () => {
    const res = install('APPLY\n', { env: { FOOTBAG_ENV: 'staging' } });
    expect(res.status).toBe(2);
    expect(files()).toEqual([]);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('the site on a freshly installed snapshot', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    const at = path.join(root, 'site');
    fs.mkdirSync(at);
    dir = at;
    target = dbPath;
    branch = REPO;
    const res = install('APPLY\n');
    if (res.status !== 0) throw new Error(res.stdout);
    app = (await importApp())();
  });

  // Defect caught: a page a developer needs opens empty or fails, because a
  // table or column it reads was left out of the snapshot.
  it.each([
    ['/', 'Official News'],
    ['/events', 'Unsanctioned Jam'],
    ['/events/year/2025', 'Snapshot Jam'],
    ['/events/event_2025_snapshot_jam', 'Winning Player'],
    ['/clubs', 'United States'],
    ['/clubs/club_open_kickers', 'Open Kickers'],
    ['/freestyle/tricks', '/freestyle/tricks/whirl'],
    ['/freestyle/tricks/snapshot_whirl', 'Snapshot Whirl'],
    ['/freestyle/records', 'Winning Player'],
    ['/consecutives', 'Kicking Player'],
    ['/news', 'Official News'],
    ['/media', 'href="/media/browse"'],
    ['/media/curated-galleries', 'Curated Gallery'],
    ['/hof', 'page-hof'],
    ['/history/person-claimed', 'Claimed Player'],
    ['/rules', '/rules/'],
    ['/history/person-winner', 'Winning Player'],
  ])('serves %s with its content', async (url, content) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.text).toContain(content);
  });
});
