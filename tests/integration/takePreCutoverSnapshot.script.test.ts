/**
 * Integration tests for scripts/take-pre-cutover-snapshot.sh.
 *
 * This snapshot is the only way back after the member load, and until now it
 * had no test of its own: it ran only as step one of the pre-cutover checklist,
 * where the orchestrator's test asserts a PASS label and nothing about what the
 * artifact contains. Three properties decide whether a rollback is possible at
 * all, and each of them has failed silently before:
 *
 *   - the artifact is gzipped, because both halves of the restore expect that
 *     format and an uncompressed one is unreadable at the moment it is needed;
 *   - the manifest carries every row count the cutover preflight requires, so
 *     the restore can be reconciled against it rather than merely completing;
 *   - the manifest records where the snapshot came from, because the pre-flip
 *     prefix holds exactly one object and nothing else distinguishes a
 *     production snapshot from one taken of an operator's own machine.
 *
 * Runs local-only so nothing reaches AWS.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import BetterSqlite3 from 'better-sqlite3';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { insertMember, insertLegacyMember } from '../fixtures/factories';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCHEMA_SQL = fs.readFileSync(path.join(REPO_ROOT, 'database', 'schema.sql'), 'utf8');

// Every table the manifest must count. Naming them here rather than reading the
// script's own list is the point: this is the requirement, and a count quietly
// dropped from the script has to fail against it.
const REQUIRED_COUNTS = [
  'members',
  'legacy_members',
  'historical_persons',
  'clubs',
  'audit_entries',
  'name_variants',
  'club_bootstrap_leaders',
  'freestyle_tricks',
  'freestyle_records',
  'consecutive_kicks_records',
];

let workDir: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-snapshot-'));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function buildDb(dbPath: string): void {
  const db = new BetterSqlite3(dbPath);
  // The schema commits each of its ~460 statements separately, so the default
  // durability costs a disk flush per statement and seconds per test. Kept off
  // WAL deliberately: the snapshot script reads this database off disk and
  // handles sidecars, so the fixture stays the single file it encounters.
  db.pragma('synchronous = OFF');
  db.exec(SCHEMA_SQL);
  db.close();
}

function run(env: Record<string, string> = {}) {
  return spawnSync('bash', ['scripts/take-pre-cutover-snapshot.sh'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      FOOTBAG_DB_PATH: path.join(workDir, 'footbag.db'),
      FOOTBAG_SNAPSHOT_DIR: path.join(workDir, 'snapshots'),
      FOOTBAG_SNAPSHOT_LOCAL_ONLY: '1',
      ...env,
    },
    ...SPAWN_GUARD,
  });
}

function manifestFrom(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout.slice(stdout.indexOf('{')));
}

describe('take-pre-cutover-snapshot.sh produces a restorable artifact', () => {
  it('writes a gzipped snapshot, which is the only format the restore reads', () => {
    buildDb(path.join(workDir, 'footbag.db'));
    const res = run();
    expect(res.status, res.stderr).toBe(0);

    const manifest = manifestFrom(res.stdout);
    const archive = manifest.snapshot_path as string;
    expect(archive.endsWith('.db.gz')).toBe(true);
    // Sniff the file rather than trusting the name. An artifact whose extension
    // says gzip and whose bytes do not is exactly the failure the restore hits
    // after the member database has already been replaced.
    const magic = fs.readFileSync(archive).subarray(0, 2);
    expect([...magic]).toEqual([0x1f, 0x8b]);
  });

  it('records both the database hash and the archive hash, which are different things', () => {
    buildDb(path.join(workDir, 'footbag.db'));
    const manifest = manifestFrom(run().stdout);
    // byte_size / sha256 describe the database a restore reconstructs and are
    // what you verify after restoring; archive_* describe the uploaded object
    // and can be checked without decompressing it. Conflating them makes one of
    // the two checks impossible.
    expect(manifest.sha256).not.toEqual(manifest.archive_sha256);
    expect(manifest.byte_size).not.toEqual(manifest.archive_byte_size);
    expect(manifest.integrity_check).toBe('ok');

    // Both hashes are recomputed from the artifact rather than only compared to
    // each other. A manifest whose digests are merely different from one another
    // still satisfies that, and a wrong digest is undetectable at the moment it
    // matters: a restore verifies against this file after the member database
    // has already been replaced.
    const archiveBytes = fs.readFileSync(manifest.snapshot_path as string);
    expect(createHash('sha256').update(archiveBytes).digest('hex')).toBe(manifest.archive_sha256);
    expect(archiveBytes.byteLength).toBe(manifest.archive_byte_size);

    const dbBytes = gunzipSync(archiveBytes);
    expect(createHash('sha256').update(dbBytes).digest('hex')).toBe(manifest.sha256);
    expect(dbBytes.byteLength).toBe(manifest.byte_size);
  });

  it('counts every table the cutover preflight requires of the manifest', () => {
    buildDb(path.join(workDir, 'footbag.db'));
    const counts = manifestFrom(run().stdout).row_counts as Record<string, number>;
    for (const table of REQUIRED_COUNTS) {
      expect(counts, `manifest is missing the ${table} count`).toHaveProperty(table);
      expect(typeof counts[table]).toBe('number');
    }
  });

  it('records where the snapshot came from, so a restore can tell', () => {
    buildDb(path.join(workDir, 'footbag.db'));
    const manifest = manifestFrom(run().stdout);
    expect(manifest.source_host).toBeTruthy();
    expect(manifest.source_db_path).toContain('footbag.db');
  });

  it('refuses a run with no DR bucket unless local-only is explicit', () => {
    buildDb(path.join(workDir, 'footbag.db'));
    const res = spawnSync('bash', ['scripts/take-pre-cutover-snapshot.sh'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: {
        ...process.env,
        FOOTBAG_DB_PATH: path.join(workDir, 'footbag.db'),
        FOOTBAG_SNAPSHOT_DIR: path.join(workDir, 'snapshots'),
        FOOTBAG_SNAPSHOT_LOCAL_ONLY: '',
        FOOTBAG_DR_BUCKET: '',
      },
      ...SPAWN_GUARD,
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('FOOTBAG_DR_BUCKET');
  });

  // Defect caught: the rollback artifact taken, and locked in the DR bucket,
  // from a database in which a legacy account had already been claimed. No
  // member account exists when this snapshot is taken, so a claim means
  // something reached the platform during the freeze, and restoring the
  // snapshot later would silently discard it.
  it('refuses a database holding a claimed legacy account, leaving no artifact behind', () => {
    const dbPath = path.join(workDir, 'footbag.db');
    buildDb(dbPath);
    const db = new BetterSqlite3(dbPath);
    const member = insertMember(db, {});
    insertLegacyMember(db, { claimed_by_member_id: member, claimed_at: '2026-12-15T00:00:00.000Z' });
    insertLegacyMember(db, {});
    db.close();

    const res = run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('1 legacy_members row');
    const snapDir = path.join(workDir, 'snapshots');
    const left = fs.existsSync(snapDir) ? fs.readdirSync(snapDir) : [];
    expect(left, 'no snapshot or manifest is left to be mistaken for the rollback artifact').toEqual([]);
  });

  it('takes the snapshot when legacy accounts are loaded and none is claimed', () => {
    // The positive control: unclaimed legacy rows are the expected state.
    const dbPath = path.join(workDir, 'footbag.db');
    buildDb(dbPath);
    const db = new BetterSqlite3(dbPath);
    insertLegacyMember(db, {});
    db.close();

    const res = run();
    expect(res.status, res.stderr).toBe(0);
    expect((manifestFrom(res.stdout).row_counts as Record<string, number>).legacy_members).toBe(1);
  });

  it('refuses when the database it is told to snapshot is not there', () => {
    const res = run({ FOOTBAG_DB_PATH: path.join(workDir, 'absent.db') });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('DB file not found');
  });
});

describe('take-pre-cutover-snapshot.sh uploads only from the host its bucket belongs to', () => {
  // Defect caught: one environment's database lands in the other's locked,
  // one-object pre-flip slot, because nothing checked which host ran the upload.
  // The bucket stands in as a directory: `s3 cp` stores the file there (or, for
  // a case, exits 0 and stores nothing), and the size read-back answers from it
  // with the real CLI's 404 for a key it does not hold.
  function upload(bucket: string, recorded: string | null, storesNothing = false) {
    buildDb(path.join(workDir, 'footbag.db'));
    const envFile = path.join(workDir, 'host.env');
    if (recorded !== null) fs.writeFileSync(envFile, `FOOTBAG_ENV=${recorded}\n`);
    const binDir = path.join(workDir, 'bin');
    const s3 = path.join(workDir, 's3');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'aws'),
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(workDir, 'aws-calls.log'))}`,
        `S3=${JSON.stringify(s3)}`,
        'if [[ "$1 $2" == "s3 cp" ]]; then',
        storesNothing ? '  exit 0' : '  src="${@: -2:1}"; dst="${@: -1}"; out="$S3/${dst#s3://}"; mkdir -p "$(dirname "$out")"; cp "$src" "$out"; exit $?',
        'fi',
        'if [[ "$1 $2" == "s3api head-object" ]]; then',
        '  b=""; k=""; shift 2',
        '  while (( $# )); do case "$1" in --bucket) b="$2"; shift 2 ;; --key) k="$2"; shift 2 ;; *) shift ;; esac; done',
        '  [[ -f "$S3/$b/$k" ]] || { echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254; }',
        '  stat -c %s "$S3/$b/$k"; exit 0',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    return run({
      FOOTBAG_SNAPSHOT_LOCAL_ONLY: '',
      FOOTBAG_DR_BUCKET: bucket,
      FOOTBAG_ENV_FILE: envFile,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    });
  }
  const uploaded = () => fs.existsSync(path.join(workDir, 'aws-calls.log'));
  const snapshotWritten = () => fs.existsSync(path.join(workDir, 'snapshots'));

  it('uploads when the host records the environment the bucket names, and says the seam is in use', () => {
    const res = upload('footbag-production-db-snapshots-dr', 'production');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('FOOTBAG_ENV_FILE');
    expect(uploaded()).toBe(true);
    expect(res.stdout + res.stderr).toContain('the archive and its manifest were uploaded');
  });

  it('fails, claiming no upload, when the CLI reports the archive copied but stored nothing', () => {
    // Defect caught: the rollback artifact was reported uploaded on the CLI's
    // exit status alone, so a copy that stored nothing left the cutover
    // without its way back while the run said it had one.
    const res = upload('footbag-production-db-snapshots-dr', 'production', true);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/the archive upload reported success, but s3:\/\/footbag-production-db-snapshots-dr\/pre-flip\/.*reads back as absent/);
    expect(res.stdout + res.stderr).not.toContain('the archive and its manifest were uploaded');
  });

  it('refuses a host recording the other environment, before anything is written', () => {
    const res = upload('footbag-production-db-snapshots-dr', 'staging');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('REFUSING');
    expect(snapshotWritten()).toBe(false);
    expect(uploaded()).toBe(false);
  });

  it('refuses a host that records no environment', () => {
    const res = upload('footbag-staging-db-snapshots-dr', null);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('REFUSING');
    expect(snapshotWritten()).toBe(false);
    expect(uploaded()).toBe(false);
  });

  it('refuses a bucket that names no environment', () => {
    const res = upload('footbag-test-dr', 'production');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('REFUSING');
    expect(snapshotWritten()).toBe(false);
    expect(uploaded()).toBe(false);
  });
});

describe('take-pre-cutover-snapshot.sh copies the way that finishes under writes, and keeps it private', () => {
  // A copy taken with sqlite's page-by-page backup restarts whenever another
  // process commits, so on a database members are writing to it may never
  // finish; VACUUM INTO copies from one read transaction and always does. The
  // two are told apart by what they copy: VACUUM INTO writes only live pages,
  // so a database carrying freed pages yields a smaller copy, where the backup
  // reproduces every page byte for byte.
  function buildWithFreedPages(dbPath: string): void {
    buildDb(dbPath);
    const db = new BetterSqlite3(dbPath);
    db.exec('CREATE TABLE scratch_padding (b BLOB)');
    db.prepare('INSERT INTO scratch_padding VALUES (?)').run(Buffer.alloc(4 * 1024 * 1024));
    db.exec('DROP TABLE scratch_padding');
    db.close();
  }

  it('writes a compacted copy, which only a single-transaction copy produces', () => {
    // Defect caught: the rollback snapshot taken by the restarting backup,
    // which never completes while members write during the cutover window.
    const dbPath = path.join(workDir, 'footbag.db');
    buildWithFreedPages(dbPath);
    const res = run();
    expect(res.status, res.stderr).toBe(0);
    const manifest = manifestFrom(res.stdout);
    const restored = gunzipSync(fs.readFileSync(manifest.snapshot_path as string));
    expect(restored.length, 'the copy carries none of the 4 MiB of freed pages').toBeLessThan(fs.statSync(dbPath).size - 3 * 1024 * 1024);
    expect(manifest.byte_size).toBe(restored.length);
  });

  it('leaves the snapshot, its manifest and their directory readable by the owner only', () => {
    // Defect caught: the full member database, written as root on the host
    // under the default umask, readable by every account on the machine.
    buildDb(path.join(workDir, 'footbag.db'));
    const res = run();
    expect(res.status, res.stderr).toBe(0);
    const manifest = manifestFrom(res.stdout);
    const archive = manifest.snapshot_path as string;
    const manifestPath = archive.replace(/\.db\.gz$/, '.manifest.json');
    expect(fs.statSync(archive).mode & 0o777, 'snapshot').toBe(0o600);
    expect(fs.statSync(manifestPath).mode & 0o777, 'manifest').toBe(0o600);
    expect(fs.statSync(path.dirname(archive)).mode & 0o777, 'snapshot directory').toBe(0o700);
  });
});
