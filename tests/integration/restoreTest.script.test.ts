/**
 * The weekly restore test: the newest routine copy in the cross-region DR
 * bucket is downloaded into scratch, decompressed and opened, and passes only
 * when it is whole (integrity and foreign keys clean) and recent (its newest
 * audit row at most a day behind the live database's). A pass writes the
 * health file the backup turns into the age metric the alarm watches.
 *
 * Driven through the real script against real SQLite files, with the AWS CLI
 * stood in for on PATH: the listing names one key, and the download copies a
 * gzipped database this file built.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const SCRIPT = join(process.cwd(), 'scripts/restore-test.sh');
const HAS_SQLITE = requireToolInCI('sqlite3');
const NOW = Math.floor(Date.now() / 1000);
const iso = (epoch: number) => new Date(epoch * 1000).toISOString();

let dir: string;
let dbDir: string;
let bin: string;

beforeEach(() => {
  dir = createScratchDir('restore-test');
  dbDir = join(dir, 'db');
  bin = join(dir, 'bin');
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
});
afterEach(() => { removeScratch(dir); });

/** A database of this file's own shape whose newest real audit row is at `auditAt`. */
function buildDb(path: string, auditAt: number, opts: { orphanPayment?: boolean } = {}): void {
  const db = new BetterSqlite3(path);
  db.exec(`
    CREATE TABLE members (id TEXT PRIMARY KEY);
    CREATE TABLE payments (id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id));
    CREATE TABLE audit_entries (id TEXT PRIMARY KEY, action_type TEXT, created_by TEXT, actor_member_id TEXT, occurred_at TEXT);
    INSERT INTO members (id) VALUES ('m1');
    INSERT INTO payments (id, member_id) VALUES ('p1', 'm1');
  `);
  db.prepare("INSERT INTO audit_entries VALUES ('a1', 'member.login', 'web', 'm1', ?)").run(iso(auditAt));
  // A fixture row is never the newest real activity, however recent.
  db.prepare("INSERT INTO audit_entries VALUES ('a2', 'testkit.seed', 'testkit', NULL, ?)").run(iso(NOW));
  if (opts.orphanPayment) db.exec("PRAGMA foreign_keys = OFF; INSERT INTO payments (id, member_id) VALUES ('p2', 'gone');");
  db.close();
}

/** The DR bucket: lists `key` under today's folder, and downloads `body` for it. */
function standIn(key: string | null, body: Buffer, opts: { listFails?: boolean } = {}): void {
  const obj = join(dir, 'object.gz');
  writeFileSync(obj, body);
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    `echo "$*" >> ${JSON.stringify(join(dir, 'aws.log'))}`,
    'case "$*" in',
    opts.listFails
      ? '  *list-objects-v2*) echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation" >&2; exit 254 ;;'
      : `  *list-objects-v2*"--prefix routine/$(date -u +%Y/%m/%d)/"*) ${key ? `echo ${JSON.stringify(key)}` : 'echo None'} ;;`,
    '  *list-objects-v2*) echo None ;;',
    `  *" s3 cp "*|"s3 cp "*) cp ${JSON.stringify(obj)} "\${@: -1}" ;;`,
    'esac',
  ].join('\n'));
  chmodSync(join(bin, 'aws'), 0o755);
}

function run(): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('bash', [SCRIPT], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FOOTBAG_DB_DIR: dbDir,
      BACKUP_S3_BUCKET: 'footbag-test-db-snapshots',
      FOOTBAG_RESTORE_TEST_DR_REGION: 'us-west-2',
    },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const todayKey = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `routine/${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/footbag-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T000000Z.db.gz`;
};
const gzOf = (path: string) => gzipSync(readFileSync(path));
const stateFile = () => join(dbDir, '.last-restore-test-epoch');

describe.skipIf(!HAS_SQLITE)('the weekly restore test of the newest DR copy', () => {
  // Defect caught: backups that would not restore go unnoticed until the day
  // one is needed, or a test that passes never tells the alarm.
  it('passes a whole, recent copy, records the pass, and leaves no scratch copy behind', () => {
    buildDb(join(dbDir, 'footbag.db'), NOW - 600);
    const copy = join(dir, 'copy.db');
    buildDb(copy, NOW - 900);
    standIn(todayKey(), gzOf(copy));
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(stateFile(), 'utf8').trim()).toMatch(/^\d{10}$/);
    expect(r.stderr).toContain(`s3://footbag-test-db-snapshots-routine-dr/${todayKey()} restored whole`);
    expect(readFileSync(join(dir, 'aws.log'), 'utf8')).toContain('--region us-west-2 --bucket footbag-test-db-snapshots-routine-dr');
    expect(readdirSync(dbDir).filter((f) => f.startsWith('.restore-test.'))).toEqual([]);
  });

  // Defect caught: a damaged, broken or stale copy counted as a passed test,
  // so the alarm stays quiet over backups that cannot bring the site back.
  it.each([
    ['does not decompress', () => Buffer.from('not gzip'), /does not decompress/],
    ['is not a database', () => gzipSync(Buffer.from('not a database at all, just text that runs on '.repeat(200))), /fails its integrity check/],
    ['has a broken foreign key', () => { const c = join(dir, 'c.db'); buildDb(c, NOW - 900, { orphanPayment: true }); return gzOf(c); }, /has foreign-key violations/],
    ['trails the live database by more than a day', () => { const c = join(dir, 'c.db'); buildDb(c, NOW - 600 - 86401); return gzOf(c); }, /trails the live database by \d+ hours/],
  ])('fails, recording no pass, a copy that %s', (_label, body, message) => {
    buildDb(join(dbDir, 'footbag.db'), NOW - 600);
    standIn(todayKey(), body());
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
    expect(existsSync(stateFile())).toBe(false);
    expect(readdirSync(dbDir).filter((f) => f.startsWith('.restore-test.'))).toEqual([]);
  });

  it('passes a copy exactly a day behind', () => {
    buildDb(join(dbDir, 'footbag.db'), NOW - 600);
    const copy = join(dir, 'copy.db');
    buildDb(copy, NOW - 600 - 86400);
    standIn(todayKey(), gzOf(copy));
    expect(run().status).toBe(0);
  });

  // Defect caught: a DR bucket that stopped receiving copies, or cannot be
  // read, read as nothing to test rather than a failed test.
  it.each([
    ['holds nothing from today or yesterday', {}, /holds no routine copy from today or yesterday/],
    ['cannot be listed', { listFails: true }, /could not list s3:\/\/footbag-test-db-snapshots-routine-dr\/routine\/.*AccessDenied/],
  ])('fails when the DR bucket %s', (_label, opts, message) => {
    buildDb(join(dbDir, 'footbag.db'), NOW - 600);
    standIn(null, Buffer.from(''), opts);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
    expect(existsSync(stateFile())).toBe(false);
  });

  // Defect caught: the copy is decompressed onto the disk the live database
  // writes to with no room for it, filling the disk and failing members' writes.
  it('refuses before downloading when the disk beside the live database cannot hold the copy', () => {
    buildDb(join(dbDir, 'footbag.db'), NOW - 600);
    const copy = join(dir, 'copy.db');
    buildDb(copy, NOW - 900);
    standIn(todayKey(), gzOf(copy));
    writeFileSync(join(bin, 'df'), [
      '#!/usr/bin/env bash',
      'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"',
      'echo "/dev/stand-in 1000 999 1 100% /srv"',
    ].join('\n'));
    chmodSync(join(bin, 'df'), 0o755);
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not enough free space beside the live database for the restored copy: database \d+ KB, free 1 KB/);
    expect(existsSync(join(dir, 'aws.log')) ? readFileSync(join(dir, 'aws.log'), 'utf8') : '').not.toContain('s3 cp');
  });

  // Defect caught: a run killed before its cleanup leaves a full copy of the
  // member database beside the live one, week after week, until the disk fills.
  it('removes the scratch copy a killed run left before starting its own', () => {
    buildDb(join(dbDir, 'footbag.db'), NOW - 600);
    const copy = join(dir, 'copy.db');
    buildDb(copy, NOW - 900);
    standIn(todayKey(), gzOf(copy));
    mkdirSync(join(dbDir, '.restore-test.killed'));
    writeFileSync(join(dbDir, '.restore-test.killed', 'copy.db'), 'a member database left behind');
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(dbDir).filter((f) => f.startsWith('.restore-test.'))).toEqual([]);
  });
});
