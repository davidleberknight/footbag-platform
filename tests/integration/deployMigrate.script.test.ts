/**
 * The data-preserving deploy: what happens to a live database when a schema
 * migration is applied to it.
 *
 * The contract these assert: existing rows survive a migration, a migration
 * that fails leaves the database exactly as it was, a migration that corrupts
 * referential integrity is rejected and rolled back rather than shipped, and a
 * migration file that manages its own transaction is refused before the service
 * is ever stopped. The last three are the reason this path takes a copy of the
 * database first: a migration is the one deploy step that can destroy data no
 * rebuild can recreate.
 *
 * The remote half is exercised directly against a real SQLite file, with the
 * host-side steps around it (image load, systemd, compose) out of reach here;
 * what is proved is the part that touches the data.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, copyFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { connectingAs, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
import { HANDED_ON_NOTE, PRODUCTION_PROMPT } from '../fixtures/productionPasswordHandoff';
import { createTestDb, renderSidecarTemplate } from '../fixtures/testDb';
import {
  insertEmailTemplate, insertMember, insertMemberTierGrant,
  insertFreestyleTrick, insertFreestyleTrickAlias, insertFreestyleTrickSource,
  insertFreestyleTrickSourceLink, insertFreestyleTrickModifier, insertFreestyleTrickModifierLink,
  insertFreestyleRecord, insertConsecutiveKicksRecord,
  insertFreestyleEvAdjudication, insertMediaSource, insertVideoMediaItem, insertTag, attachMediaTag,
  insertMemberGallery, insertGalleryCriterionTag, insertGalleryExcludeTag, insertGalleryExternalLink,
} from '../fixtures/factories';

const OPERATOR_SCRIPT = join(process.cwd(), 'scripts/deploy-migrate.sh');
// Sent ahead of the remote half on the deploy's stream; the half reports through it.
const REMOTE_REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
// Sent the same way; defines the readiness wait the half runs after its restart.
const READINESS_LIB = join(process.cwd(), 'scripts/lib/stack-readiness-remote.sh');

/** The closing-report library, the deploy verdict and the statement splitter the script uses, copied into a throwaway checkout. */
function copyReportLibs(root: string): void {
  mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
  // The credential library and what it sources, for production's typed password.
  for (const lib of ['closing-report.sh', 'closing-report-remote.sh', 'verdict-banner.sh', 'deploy-verdict.sh', 'sql_statements.py',
    'operator-credential.sh', 'dev-tester-identity-agreement.sh', 'terminal.sh']) {
    copyFileSync(join(process.cwd(), 'scripts/lib', lib), join(root, 'scripts/lib', lib));
  }
  // The additive gate the script runs on the file it ships.
  mkdirSync(join(root, 'scripts', 'ci'), { recursive: true });
  copyFileSync(join(process.cwd(), 'scripts/ci/check_migrations_additive.sh'), join(root, 'scripts/ci/check_migrations_additive.sh'));
}

let workDir: string;
let dbPath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-migrate-'));
  dbPath = join(workDir, 'footbag.db');
  const db = new BetterSqlite3(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE members (id TEXT PRIMARY KEY, slug TEXT NOT NULL);
    CREATE TABLE payments (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id),
      amount_cents INTEGER NOT NULL
    );
    INSERT INTO members (id, slug) VALUES ('m1', 'one'), ('m2', 'two');
    INSERT INTO payments (id, member_id, amount_cents) VALUES ('p1', 'm1', 2500);
    CREATE TABLE system_config (config_key TEXT, value_json TEXT);
  `);
  db.close();
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** The snapshots bucket as the migration's pin step meets it on a healthy host. */
const DEFAULT_AWS = [
  'aws() {',
  '  echo "aws $*" >> "$AWS_LOG"',
  '  case " $* " in',
  '    *" list-objects-v2 "*) printf "routine/%s/footbag-%s.db.gz\\n" "$(date -u +%Y/%m/%d)" "$(date -u +%Y%m%dT%H%M%SZ)" ;;',
  '    *" copy-object "*) echo "{}" ;;',
  '    *" head-object "*) echo 4096 ;;',
  '  esac',
  '}',
].join('\n');

/**
 * Runs only the migration half of the remote body, against a real database.
 * The surrounding host steps need systemd, docker and root, none of which a
 * test has, so the block under test is extracted and run on its own with the
 * service-control commands stubbed out.
 */
function applyMigration(
  sql: string,
  named?: { name: string; checksum: string },
  opts: { systemctl?: string; aws?: string; env?: string; extraEnv?: NodeJS.ProcessEnv; withExitTrap?: boolean; prelude?: string; through?: 'ready' | 'never ready' | 'restart fails' } = {},
): { status: number; stderr: string; stdout: string } {
  const remote = readFileSync(
    join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8',
  );
  const start = remote.indexOf('if [[ -n "${MIGRATION_SQL:-}" ]]; then');
  // A case about what the run does once the site is back, or fails to come
  // back, goes on through the restart and the readiness wait.
  const end = remote.indexOf(opts.through
    ? '# The CloudWatch agent is re-applied from this release'
    : 'echo "== Restarting service');
  expect(start, 'migration block not found in the remote half').toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = remote.slice(start, end);

  // The migration aims at the directory the compose files mount at /app/db, which
  // the host env file records, so the harness gives it a real env file rather than
  // a variable standing in for one. Taking the reader out of the script under test
  // rather than re-implementing it here keeps the test honest: a re-implementation
  // would go on passing if the real one changed. A directory other than the
  // default is the case that matters, since the defaulted resolution could not
  // express it.
  const envPath = join(workDir, 'env');
  writeFileSync(envPath, [
    `FOOTBAG_ENV=${opts.env ?? 'staging'}`, `FOOTBAG_DB_DIR=${workDir}`,
    'BACKUP_S3_BUCKET=footbag-test-snapshots', 'AWS_REGION=us-east-1', 'AWS_PROFILE=footbag-test-runtime', '',
  ].join('\n'));

  // Ends on a closing brace in the first column, not the next brace of any kind:
  // the function body holds an awk program whose own braces come first.
  const readEnvMatch = remote.match(/^read_env\(\) \{\n[\s\S]*?^\}$/m);
  expect(readEnvMatch, 'read_env not found in the remote half').not.toBeNull();
  const readEnv = readEnvMatch![0];

  const harness = join(workDir, 'harness.sh');
  writeFileSync(harness, [
    'set -euo pipefail',
    // Sent ahead of the remote half on the stream; the half reports through it.
    `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
    // systemd is not present in a test; the migration must not depend on the
    // service actually stopping for its data handling to be correct.
    opts.systemctl ?? 'systemctl() { :; }',
    // The snapshots bucket: the backup the service just took is listed as the
    // newest routine object, named for now, which is after the service stop;
    // the copy into pre-migration/ lands and reads back. Every call is logged.
    opts.aws ?? DEFAULT_AWS,
    `AWS_LOG=${JSON.stringify(join(workDir, 'aws-calls.log'))}`,
    `ENV_PATH=${JSON.stringify(envPath)}`,
    // The remote half's own exit trap, taken from the script, where a case is
    // about what the run leaves behind when it ends part-way.
    ...(opts.withExitTrap
      ? [
          'backup_timer_paused=0; service_stopped_for_migration=0',
          remote.match(/^cleanup_env_tempfiles\(\) \{\n[\s\S]*?^\}$/m)![0],
          'trap cleanup_env_tempfiles EXIT',
          // The half's own signal handling, so a signal ends the run the way it
          // would on the host.
          ...(remote.match(/^trap "trap '' HUP INT TERM; exit \d+" (?:HUP|INT|TERM)$/gm) ?? []),
        ]
      : []),
    opts.prelude ?? '',
    ...(opts.through
      ? [
          'backup_timer_paused=0; service_stopped_for_migration=0',
          `LIVE_DIR=${JSON.stringify(workDir)}`,
          'docker() { :; }',
          'stack_stop_failed() { echo "stack stopped" >&2; }',
          'STACK_READY_REASON="web is unhealthy"',
          // Logged beside the aws calls, so a case can read which came first.
          `stack_wait_ready() { echo "readiness wait" >> "$AWS_LOG"; ${opts.through === 'ready' ? 'return 0' : 'return 1'}; }`,
          ...(opts.through === 'restart fails'
            ? ['systemctl() { [[ "$*" != "restart footbag" ]] || return 1; }']
            : []),
        ]
      : []),
    readEnv,
    block,
    'echo MIGRATION_BLOCK_DONE',
  ].join('\n'));

  const res = spawnSync('bash', [harness], {
    env: {
      ...process.env,
      MIGRATION_SQL: sql,
      MIGRATION_NAME: named?.name ?? '',
      MIGRATION_CHECKSUM: named?.checksum ?? '',
      ...(opts.extraEnv ?? {}),
    },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, stderr: res.stderr ?? '', stdout: res.stdout ?? '' };
}

function readDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe('applying a schema migration to a live database', () => {
  it('adds the new schema and keeps every row that was already there', () => {
    const res = applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;');
    expect(res.status, res.stderr).toBe(0);

    const row = readDb((db) => db.prepare('SELECT * FROM payments WHERE id = ?').get('p1')) as
      { amount_cents: number; currency: string | null };
    // The point of this deploy path: the data is still here afterwards.
    expect(row.amount_cents).toBe(2500);
    expect(row.currency).toBeNull();
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM members').get() as { c: number }).c))
      .toBe(2);
  });

  it('takes a copy of the database before touching it', () => {
    applyMigration('ALTER TABLE payments ADD COLUMN note TEXT;');
    const copies = readDb(() => existsSync(`${dbPath}`)) && spawnSync(
      'bash', ['-c', `ls ${JSON.stringify(dbPath)}.pre-migration.* | wc -l`],
      { env: { ...process.env }, encoding: 'utf8', ...SPAWN_GUARD },
    ).stdout.trim();
    // The copy is the whole safety story for a step that can destroy data no
    // rebuild can recreate.
    expect(Number(copies)).toBe(1);
  });

  it('rolls the transaction back itself, rather than relying on the restore to undo it', () => {
    // Why this exists as a separate case: the test below asserts the database is
    // untouched after a part-way failure, and it passed even while the
    // transaction was broken — because the restore ran and put the copy back.
    // Restore and rollback are indistinguishable through that path, so the
    // promise in the code ("a statement that fails part-way leaves nothing
    // applied") was never actually tested.
    //
    // This runs the same pipeline shape the deploy uses, against a scratch
    // database, with NO restore anywhere. Without `.bail on` the sqlite3 CLI
    // keeps reading after the failing statement, reaches the COMMIT, and commits
    // the first ALTER. With it, nothing lands.
    const scratch = join(workDir, 'txn.db');
    const db = new BetterSqlite3(scratch);
    db.exec('CREATE TABLE payments (id INTEGER PRIMARY KEY);');
    db.close();

    const sql = 'ALTER TABLE payments ADD COLUMN one TEXT;\nALTER TABLE nonexistent ADD COLUMN two TEXT;';
    const res = spawnSync(
      'bash',
      ['-c', `printf '.bail on\\nBEGIN;\\n%s\\nCOMMIT;\\n' ${JSON.stringify(sql)} | sqlite3 ${JSON.stringify(scratch)}`],
      { encoding: 'utf8', ...SPAWN_GUARD },
    );

    expect(res.status).not.toBe(0);

    const after = new BetterSqlite3(scratch, { readonly: true });
    const columns = (after.prepare('PRAGMA table_info(payments)').all() as { name: string }[])
      .map((c) => c.name);
    after.close();
    expect(columns).not.toContain('one');
  });

  it('restores the database untouched when the migration fails part-way', () => {
    // The first statement is valid and the second is not. Without the
    // transaction and the restore, the first would land and the database would
    // be in a state matching neither the old code nor the new.
    const res = applyMigration(
      'ALTER TABLE payments ADD COLUMN one TEXT;\nALTER TABLE nonexistent ADD COLUMN two TEXT;',
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Restoring the pre-migration database');

    const columns = readDb((db) =>
      (db.prepare('PRAGMA table_info(payments)').all() as { name: string }[]).map((c) => c.name));
    expect(columns).not.toContain('one');
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM payments').get() as { c: number }).c))
      .toBe(1);
  });

  it('reports the checksums of the copy and of the restored file before the service restarts', () => {
    // Defect caught: a restore reported byte-identical from one file read
    // twice, or read after the service could already have written to it. The
    // stand-in service writes to the database as it starts.
    const res = applyMigration('ALTER TABLE nonexistent ADD COLUMN one TEXT;', undefined, {
      systemctl: `systemctl() { if [ "$*" = "start footbag" ]; then echo written >> ${JSON.stringify(dbPath)}; fi; }`,
    });
    expect(res.status).toBe(1);
    const mark = res.stdout.match(/^---FOOTBAG-MIGRATION--- RESTORED ([0-9a-f]{64}) ([0-9a-f]{64})$/m);
    expect(mark, res.stdout).not.toBeNull();
    const sum = spawnSync('bash', ['-c', `cat ${JSON.stringify(dbPath)}.pre-migration.* | sha256sum | cut -d' ' -f1`],
      { encoding: 'utf8', ...SPAWN_GUARD }).stdout.trim();
    expect(mark!.slice(1)).toEqual([sum, sum]);
    expect(readFileSync(dbPath, 'latin1').endsWith('written\n'), 'the stand-in service started').toBe(true);
  });

  it('reports different checksums when the file put back is not the copy', () => {
    // Defect caught: the copy compared with itself, so a restore that lost
    // bytes on the way back reads as exact.
    const res = applyMigration('ALTER TABLE nonexistent ADD COLUMN one TEXT;', undefined, {
      systemctl: `systemctl() { :; }; mv() { command mv "$@"; if [ "\${@: -1}" = ${JSON.stringify(dbPath)} ]; then echo damaged >> ${JSON.stringify(dbPath)}; fi; }`,
    });
    const mark = res.stdout.match(/^---FOOTBAG-MIGRATION--- RESTORED ([0-9a-f]{64}) ([0-9a-f]{64})$/m);
    expect(mark, res.stdout).not.toBeNull();
    expect(mark![1]).not.toBe(mark![2]);
  });

  it('keeps rows that were still in the write-ahead log when a migration fails', () => {
    // The service is stopped before the copy is taken, and a clean stop folds
    // the WAL into the database file on the way down. An unclean one does not:
    // the stop ends in SIGKILL after its timeout, and the backup that would
    // have checkpointed is best-effort. What survives is a database file
    // missing rows that a WAL beside it still holds.
    //
    // That state is built here rather than hoped for. A second connection keeps
    // the WAL alive while both files are copied aside; closing it checkpoints
    // and removes the WAL, and restoring the copied pair puts the split back
    // with no live connection holding it.
    const live = new BetterSqlite3(dbPath);
    live.pragma('journal_mode = WAL');
    live.prepare('INSERT INTO payments (id, member_id, amount_cents) VALUES (?, ?, ?)')
      .run('p_wal', 'm2', 4200);
    const stagedDb = join(workDir, 'staged.db');
    const stagedWal = join(workDir, 'staged.db-wal');
    copyFileSync(dbPath, stagedDb);
    copyFileSync(`${dbPath}-wal`, stagedWal);
    live.close();
    copyFileSync(stagedDb, dbPath);
    copyFileSync(stagedWal, `${dbPath}-wal`);

    // The split is the precondition, so it is asserted rather than assumed: the
    // main file on its own does not carry the row.
    const mainOnly = join(workDir, 'main-only.db');
    copyFileSync(dbPath, mainOnly);
    const orphaned = new BetterSqlite3(mainOnly, { readonly: true });
    expect(orphaned.prepare('SELECT COUNT(*) AS c FROM payments WHERE id = ?').get('p_wal'))
      .toEqual({ c: 0 });
    orphaned.close();

    const res = applyMigration(
      'ALTER TABLE payments ADD COLUMN one TEXT;\nALTER TABLE nonexistent ADD COLUMN two TEXT;',
    );
    expect(res.status).toBe(1);

    // The restore is what would lose the row: it deletes the WAL and puts back
    // the copy. The copy has to have carried the row for that to be safe.
    expect(readDb((db) =>
      (db.prepare('SELECT COUNT(*) AS c FROM payments WHERE id = ?').get('p_wal') as { c: number }).c))
      .toBe(1);
  });

  it('rejects and rolls back a migration that breaks referential integrity', () => {
    // A dangling foreign key is not corruption, so the integrity check passes
    // and nothing complains until a read quietly returns nothing months later.
    // Checked while the previous copy is still one command away.
    const res = applyMigration("DELETE FROM members WHERE id = 'm1';");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('foreign-key violations');

    // The member the payment points at is still there.
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM members').get() as { c: number }).c))
      .toBe(2);
  });

  /** A directory put first on PATH holding the named stand-ins. */
  function pathWith(stubs: Record<string, string>): NodeJS.ProcessEnv {
    const bin = join(workDir, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      spawnSync('chmod', ['755', join(bin, name)], { ...SPAWN_GUARD });
    }
    return { PATH: `${bin}:${process.env.PATH ?? ''}` };
  }

  it('refuses a line the sqlite3 shell would run as a command, before stopping the service', () => {
    // Defect caught: the migration is piped into the sqlite3 shell as root, so
    // a dot-command line reaching this half runs on the host, whoever built
    // the stream.
    const log = join(workDir, 'systemctl.log');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;\n.shell touch never', undefined, {
      systemctl: `systemctl() { echo "systemctl $*" >> ${JSON.stringify(log)}; return 0; }`,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the sqlite3 shell would run as a command');
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('stop footbag');
  });

  it('runs the migration in the sqlite3 shell\'s safe mode, so it cannot reach another file', () => {
    // Defect caught: a migration attaching a second database writes a file of
    // its choosing as root, outside the one database the deploy protects.
    const elsewhere = join(workDir, 'elsewhere.db');
    const res = applyMigration(`ATTACH DATABASE '${elsewhere}' AS other;\nCREATE TABLE other.t (a TEXT);`);
    expect(res.status).toBe(1);
    expect(existsSync(elsewhere)).toBe(false);
  });

  it('applies a migration with foreign keys off, whatever the sqlite3 build defaults to, and checks them afterwards', () => {
    // Defect caught: on a build that enforces foreign keys by default, a
    // migration that rebuilds a referenced table fails part-way or cascades
    // its delete into the tables that point at it.
    const real = spawnSync('bash', ['-c', 'command -v sqlite3'], { encoding: 'utf8', ...SPAWN_GUARD }).stdout.trim();
    const env = pathWith({ sqlite3: `exec ${JSON.stringify(real)} -cmd 'PRAGMA foreign_keys=ON;' "$@"` });
    const res = applyMigration([
      'CREATE TABLE members_new (id TEXT PRIMARY KEY, slug TEXT NOT NULL, note TEXT);',
      'INSERT INTO members_new (id, slug) SELECT id, slug FROM members;',
      'DROP TABLE members;',
      'ALTER TABLE members_new RENAME TO members;',
    ].join('\n'), undefined, { extraEnv: env });
    expect(res.status, res.stderr).toBe(0);
    expect(readDb((db) => db.prepare('SELECT m.slug FROM payments p JOIN members m ON m.id = p.member_id').all()))
      .toEqual([{ slug: 'one' }]);
  });

  it('refuses a database that fails its integrity check before the migration, copying and changing nothing', () => {
    // Defect caught: a migration applied on top of a database already damaged,
    // whose pre-migration copy is then the damaged file, so the restore it
    // relies on puts the damage back.
    const env = pathWith({
      sqlite3: [
        'for a in "$@"; do',
        '  if [[ "$a" == *"integrity_check"* ]]; then echo "row 3 missing from index stub_index"; exit 0; fi',
        'done',
        `exec ${JSON.stringify(spawnSync('bash', ['-c', 'command -v sqlite3'], { encoding: 'utf8', ...SPAWN_GUARD }).stdout.trim())} "$@"`,
      ].join('\n'),
    });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, { extraEnv: env });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/integrity check before the migration/);
    const copies = spawnSync('bash', ['-c', `ls ${JSON.stringify(dbPath)}.pre-migration.* 2>/dev/null | wc -l`], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(copies.stdout.trim()).toBe('0');
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .not.toContainEqual(expect.objectContaining({ name: 's' }));
  });

  it('never deletes the live database before its replacement is in hand', () => {
    // Defect caught: the restore removed the live file and then copied the
    // backup over; when that copy failed, the host was left with no database
    // at all.
    const env = pathWith({
      cp: [
        'for a in "$@"; do',
        '  if [[ "$a" == *".pre-migration."* && "$a" != "${@: -1}" ]]; then echo "cp: stub refuses the restore copy" >&2; exit 1; fi',
        'done',
        'exec /bin/cp "$@"',
      ].join('\n'),
    });
    const res = applyMigration(
      'ALTER TABLE payments ADD COLUMN one TEXT;\nALTER TABLE nonexistent ADD COLUMN two TEXT;',
      undefined,
      { extraEnv: env },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('ALSO failed');
    expect(existsSync(dbPath)).toBe(true);
  });
});

describe('the record of which migrations have been applied', () => {
  const NAMED = { name: '2026-08-25-add-currency.sql', checksum: 'a'.repeat(64) };

  function ledger(): Array<{ filename: string; checksum: string; applied_at: string }> {
    return readDb((db) => {
      const present = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
      ).get();
      if (!present) return [];
      return db.prepare('SELECT filename, checksum, applied_at FROM schema_migrations').all();
    }) as Array<{ filename: string; checksum: string; applied_at: string }>;
  }

  it('records what it applied, so the database says which migrations it has had', () => {
    const res = applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED);
    expect(res.status, res.stderr).toBe(0);

    const rows = ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0].filename).toBe(NAMED.name);
    expect(rows[0].checksum).toBe(NAMED.checksum);
    expect(rows[0].applied_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('applies a first-ever migration to a database that has no ledger yet', () => {
    // Every database in service predates this record, so the first migration
    // applied to one finds no table to consult. That is "never applied", not a
    // failure to read, and it must not refuse.
    expect(readDb((db) => db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    ).get())).toBeUndefined();

    const res = applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('MIGRATION APPLIED');
    // The marked line the workstation reads to record that the migration ran.
    expect(res.stdout).toMatch(new RegExp(`^---FOOTBAG-MIGRATION--- APPLIED ${NAMED.name.replace(/\./g, '\\.')}$`, 'm'));
    expect(ledger()).toHaveLength(1);
  });

  it('applies the same migration once, however many times it is named', () => {
    // Re-running a deploy is ordinary. Re-running its ALTER is not: the second
    // one fails on a column that already exists, and the restore that follows
    // would roll the database back for no reason.
    expect(applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED).status).toBe(0);
    const second = applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED);

    expect(second.status, second.stderr).toBe(0);
    // Said loudly, not in passing. Skipping is a success that changed nothing,
    // which is indistinguishable from a successful migration unless the deploy
    // names which one happened: a rehearsal run against a host that already
    // carries the file would otherwise read as proof the migration works.
    expect(second.stdout).toContain('MIGRATION SKIPPED');
    expect(second.stdout).toContain('already applied');
    // A skip is marked as a skip, never as applied, so the workstation cannot
    // record a migration that did not run.
    expect(second.stdout).toMatch(/^---FOOTBAG-MIGRATION--- SKIPPED /m);
    expect(second.stdout).not.toMatch(/^---FOOTBAG-MIGRATION--- APPLIED/m);
    expect(ledger()).toHaveLength(1);
  });

  it('refuses a migration whose file has changed since it was applied', () => {
    // The database now matches neither the recorded file nor the current one,
    // and applying the new bytes would be guesswork about which half already
    // ran. The fix is a new migration, so this refuses rather than choosing.
    expect(applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED).status).toBe(0);
    const edited = applyMigration(
      'ALTER TABLE payments ADD COLUMN currency TEXT;\nALTER TABLE payments ADD COLUMN fee TEXT;',
      { name: NAMED.name, checksum: 'b'.repeat(64) },
    );

    expect(edited.status).toBe(1);
    expect(edited.stderr).toContain('has');
    expect(edited.stderr).toContain('changed since');
    // Refused before the service was stopped, so nothing was applied and the
    // recorded state still describes the database.
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0].checksum).toBe(NAMED.checksum);
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .not.toContainEqual(expect.objectContaining({ name: 'fee' }));
  });

  it('records nothing when the migration itself fails', () => {
    // The row and the change it describes share one transaction, so a rolled
    // back migration must leave no claim to have run.
    const res = applyMigration(
      'ALTER TABLE payments ADD COLUMN ok TEXT;\nALTER TABLE nonexistent ADD COLUMN bad TEXT;',
      NAMED,
    );
    expect(res.status).toBe(1);
    expect(ledger()).toHaveLength(0);
  });

  // Defect caught: the ledger, the permanent record of changes to live member
  // data, does not say who made a change.
  it('records who applied the migration', () => {
    const res = applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED, {
      extraEnv: { DEPLOY_ACTOR: 'host=footbag role-session=alice' },
    });
    expect(res.status, res.stderr).toBe(0);
    const row = readDb((db) => db.prepare('SELECT applied_by FROM schema_migrations WHERE filename = ?').get(NAMED.name)) as { applied_by: string };
    expect(row.applied_by).toBe('host=footbag role-session=alice');
  });

  // Defect caught: an actor value carrying SQL reaches the statement that runs
  // as root against the live database.
  it('refuses an actor it could not safely record, before the service is stopped', () => {
    const res = applyMigration('ALTER TABLE payments ADD COLUMN currency TEXT;', NAMED, {
      extraEnv: { DEPLOY_ACTOR: "x'); DROP TABLE members; --" },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('contains characters this host will not');
    expect(ledger()).toHaveLength(0);
  });

  // Defect caught: a numbered migration applied on top of a database missing an
  // earlier one, so hosts reach the same schema by different orders or skip a step.
  it('refuses a numbered migration whose predecessors have not been applied', () => {
    const third = applyMigration('ALTER TABLE payments ADD COLUMN c TEXT;', { name: '0003_add_c.sql', checksum: 'c'.repeat(64) });
    expect(third.status).toBe(1);
    expect(third.stderr).toContain('comes after migrations this database has not applied');
    expect(third.stderr).toContain('0001, 0002');
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .not.toContainEqual(expect.objectContaining({ name: 'c' }));
  });

  it('applies a numbered migration once every lower-numbered one is in the ledger', () => {
    expect(applyMigration('ALTER TABLE payments ADD COLUMN a TEXT;', { name: '0001_add_a.sql', checksum: '1'.repeat(64) }).status).toBe(0);
    const second = applyMigration('ALTER TABLE payments ADD COLUMN b TEXT;', { name: '0002_add_b.sql', checksum: '2'.repeat(64) });
    expect(second.status, second.stderr).toBe(0);
    expect(ledger().map((r) => r.filename).sort()).toEqual(['0001_add_a.sql', '0002_add_b.sql']);
  });
});

describe('staging records a migration it rehearsed on a copy of production', () => {
  const awsLog = () => join(workDir, 'aws-calls.log');
  const markCopy = () => readDb((db) => db.prepare("INSERT INTO system_config (config_key, value_json) VALUES ('production_copy', ?)")
    .run(JSON.stringify({ copied_at: '2026-12-01T09:00:00.000Z' })));

  // Defect caught: a rehearsal on staging that production can never see, so
  // every production migration is refused; or a record carrying other bytes
  // than the ones that ran, so a changed file passes as rehearsed.
  it('publishes the checksum and the copy\'s date for production to read', () => {
    markCopy();
    rmSync(awsLog(), { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN r1 TEXT;', { name: '0001_add_r1.sql', checksum: '9'.repeat(64) }, { through: 'ready' });
    expect(res.status, res.stderr).toBe(0);
    const put = readFileSync(awsLog(), 'utf8').split('\n').find((l) => l.includes('put-parameter')) ?? '';
    expect(put).toMatch(new RegExp(`--name /footbag/staging/app/rehearsals/0001_add_r1 --type String --overwrite --value ${'9'.repeat(64)} 2026-12-01T09:00:00\\.000Z \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z`));
    expect(res.stderr).not.toMatch(/WARN/);
  });

  // Defect caught: a migration that leaves staging unable to start, or the
  // code paired with it, is recorded as rehearsed, so production accepts the
  // change that has just taken staging down.
  it('records the rehearsal only after staging is back up and answering', () => {
    markCopy();
    rmSync(awsLog(), { force: true });
    const up = applyMigration('ALTER TABLE payments ADD COLUMN r6 TEXT;', { name: '0001_add_r6.sql', checksum: '4'.repeat(64) }, { through: 'ready' });
    expect(up.status, up.stderr).toBe(0);
    const calls = readFileSync(awsLog(), 'utf8');
    expect(calls).toContain('readiness wait');
    expect(calls).toContain('put-parameter');
    expect(calls.indexOf('readiness wait')).toBeLessThan(calls.indexOf('put-parameter'));
  });

  it.each(['never ready', 'restart fails'] as const)('records nothing when staging does not come back (%s), and says to rehearse again', (through) => {
    markCopy();
    rmSync(awsLog(), { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN r7 TEXT;', { name: '0001_add_r7.sql', checksum: '3'.repeat(64) }, { through });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('MIGRATION APPLIED: 0001_add_r7.sql');
    expect(readFileSync(awsLog(), 'utf8')).not.toContain('put-parameter');
    expect(res.stderr).toMatch(/ERROR the rehearsal of 0001_add_r7\.sql is not recorded.*earlier rehearsal of the same file still stands.*fresh production copy/);
    expect(res.stderr).toContain('stack stopped');
  });

  // Defect caught: a migration applied to staging's own built data counted as
  // a rehearsal on production's, or a lost record passed over in silence.
  it('records nothing for a database that is not a copy of production, and says so', () => {
    rmSync(awsLog(), { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN r2 TEXT;', { name: '0001_add_r2.sql', checksum: '8'.repeat(64) }, { through: 'ready' });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(awsLog()) ? readFileSync(awsLog(), 'utf8') : '').not.toContain('put-parameter');
    expect(res.stderr).toMatch(/WARN 0001_add_r2\.sql was applied to a staging database that is not a copy of production/);
  });

  // Defect caught: a one-off, which production never checks for a rehearsal,
  // leaves a record behind on every run, so each readiness sitting's
  // throwaway probe migration adds a parameter nothing reads or removes.
  it('records nothing for a one-off migration, even on a copy of production', () => {
    markCopy();
    rmSync(awsLog(), { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN r5 TEXT;', { name: 'probe_r5.sql', checksum: '5'.repeat(64) }, { through: 'ready' });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(awsLog(), 'utf8')).toContain('copy-object');
    expect(readFileSync(awsLog(), 'utf8')).not.toContain('put-parameter');
  });

  it('warns, naming the tool\'s words, when the record cannot be written', () => {
    markCopy();
    const aws = DEFAULT_AWS.replace('  case " $* " in', '  case " $* " in\n    *" put-parameter "*) echo "An error occurred (AccessDeniedException) when calling the PutParameter operation" >&2; return 254 ;;');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN r3 TEXT;', { name: '0001_add_r3.sql', checksum: '7'.repeat(64) }, { aws, through: 'ready' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toMatch(/WARN could not record the rehearsal of 0001_add_r3\.sql \(An error occurred \(AccessDeniedException\)/);
  });

  // Defect caught: production publishes rehearsals of its own, which would
  // let it vouch for itself.
  it('records nothing from production', () => {
    markCopy();
    rmSync(awsLog(), { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN r4 TEXT;', { name: '0001_add_r4.sql', checksum: '6'.repeat(64) },
      { env: 'production', extraEnv: { SKIP_REHEARSAL_REASON: 'unused here' }, through: 'ready' });
    expect(readFileSync(awsLog(), 'utf8')).not.toContain('put-parameter');
    expect(res.stdout + res.stderr).not.toMatch(/rehearsal recorded/);
  });
});

describe('the off-host snapshot and the service around a migration', () => {
  /** A systemctl that logs each call and fails the backup service when told to. */
  const recordingSystemctl = (
    log: string,
    opts: { noBackupUnit?: boolean; backupFails?: boolean; startFails?: boolean } = {},
  ) => [
    'systemctl() {',
    `  echo "systemctl $*" >> ${JSON.stringify(log)}`,
    `  case "$*" in`,
    `    "cat footbag-backup.service") return ${opts.noBackupUnit ? 1 : 0} ;;`,
    `    "start footbag-backup.service") return ${opts.backupFails ? 1 : 0} ;;`,
    ...(opts.startFails
      ? ['    "start footbag") echo "Job for footbag.service failed because the control process exited with error code." >&2; return 1 ;;']
      : []),
    '  esac',
    '  return 0',
    '}',
  ].join('\n');

  // Defect caught: the only copy of the pre-migration database sits on the same
  // disk as the database it protects.
  it('takes an off-host snapshot after the service stops and before the migration runs', () => {
    const log = join(workDir, 'systemctl.log');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, { systemctl: recordingSystemctl(log) });
    expect(res.status, res.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls.indexOf('systemctl stop footbag\n')).toBeLessThan(calls.indexOf('systemctl start footbag-backup.service'));
    expect(res.stdout).toContain('off-host snapshot taken');
  });

  // Defect caught: a migration runs although its off-host snapshot failed.
  it('refuses to migrate, and restarts the service, when the off-host snapshot fails', () => {
    const log = join(workDir, 'systemctl.log');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, {
      systemctl: recordingSystemctl(log, { backupFails: true }),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the off-host snapshot before the migration failed');
    expect(readFileSync(log, 'utf8')).toContain('systemctl start footbag\n');
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .not.toContainEqual(expect.objectContaining({ name: 's' }));
  });

  // Defect caught: the way back from a migration lives only in routine/, which
  // keeps two days, so a migration whose damage shows on the third day has no
  // pre-migration database left to return to.
  it('pins the snapshot it took under pre-migration/, named for the migration, and reads it back', () => {
    const awsLog = join(workDir, 'aws-calls.log');
    rmSync(awsLog, { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN pin1 TEXT;', { name: 'add_pin1.sql', checksum: '7'.repeat(64) },
      { systemctl: recordingSystemctl(join(workDir, 'systemctl.log')) });
    expect(res.status, res.stderr).toBe(0);
    const calls = readFileSync(awsLog, 'utf8');
    const copy = calls.split('\n').find((l) => l.includes('copy-object')) ?? '';
    expect(copy).toMatch(/--bucket footbag-test-snapshots --copy-source footbag-test-snapshots\/routine\/\d{4}\/\d{2}\/\d{2}\/footbag-\d{8}T\d{6}Z\.db\.gz --key pre-migration\/add_pin1\/footbag-\d{8}T\d{6}Z\.db\.gz/);
    expect(calls).toMatch(/head-object .*--key pre-migration\/add_pin1\//);
    expect(res.stdout).toMatch(/^---FOOTBAG-MIGRATION--- PINNED s3:\/\/footbag-test-snapshots\/pre-migration\/add_pin1\/footbag-\d{8}T\d{6}Z\.db\.gz$/m);
  });

  // Defect caught: the service stops in the last second of a UTC day, the
  // backup it takes starts just after midnight and files itself under the next
  // day's folder, and the pin looks only in the stop's day folder, so a backup
  // that is safely in the bucket reads as missing and the migration is refused.
  it('pins a backup filed under the day after a service stop at the last second of the day', () => {
    const awsLog = join(workDir, 'aws-calls.log');
    rmSync(awsLog, { force: true });
    const stopAtLastSecond = [
      'date() {',
      '  if [[ "$*" == "-u +%Y%m%dT%H%M%SZ" ]]; then echo 20261213T235959Z; else command date "$@"; fi',
      '}',
    ].join('\n');
    const aws = DEFAULT_AWS.replace(
      '    *" list-objects-v2 "*) printf "routine/%s/footbag-%s.db.gz\\n" "$(date -u +%Y/%m/%d)" "$(date -u +%Y%m%dT%H%M%SZ)" ;;',
      [
        '    *" list-objects-v2 "*"--prefix routine/2026/12/13/ "*) echo "routine/2026/12/13/footbag-20261213T235500Z.db.gz" ;;',
        '    *" list-objects-v2 "*"--prefix routine/2026/12/14/ "*) echo "routine/2026/12/14/footbag-20261214T000000Z.db.gz" ;;',
        '    *" list-objects-v2 "*) echo None ;;',
      ].join('\n'),
    );
    expect(aws).toContain('routine/2026/12/14/');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN pin3 TEXT;', { name: 'add_pin3.sql', checksum: '9'.repeat(64) },
      { systemctl: recordingSystemctl(join(workDir, 'systemctl.log')), aws, prelude: stopAtLastSecond });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/^---FOOTBAG-MIGRATION--- PINNED s3:\/\/footbag-test-snapshots\/pre-migration\/add_pin3\/footbag-20261214T000000Z\.db\.gz$/m);
    expect(readFileSync(awsLog, 'utf8')).toContain('--copy-source footbag-test-snapshots/routine/2026/12/14/footbag-20261214T000000Z.db.gz');
  });

  // The same proof stays closed: with the stop at the last second of the day,
  // a backup older than the stop in its own day folder and nothing in the next
  // one is still no way back.
  it('still refuses when neither the stop\'s day nor the next holds a backup newer than the stop', () => {
    const stopAtLastSecond = [
      'date() {',
      '  if [[ "$*" == "-u +%Y%m%dT%H%M%SZ" ]]; then echo 20261213T235959Z; else command date "$@"; fi',
      '}',
    ].join('\n');
    const aws = DEFAULT_AWS.replace(
      '    *" list-objects-v2 "*) printf "routine/%s/footbag-%s.db.gz\\n" "$(date -u +%Y/%m/%d)" "$(date -u +%Y%m%dT%H%M%SZ)" ;;',
      [
        '    *" list-objects-v2 "*"--prefix routine/2026/12/13/ "*) echo "routine/2026/12/13/footbag-20261213T235500Z.db.gz" ;;',
        '    *" list-objects-v2 "*) echo None ;;',
      ].join('\n'),
    );
    const res = applyMigration('ALTER TABLE payments ADD COLUMN pin4 TEXT;', { name: 'add_pin4.sql', checksum: '9'.repeat(64) },
      { systemctl: recordingSystemctl(join(workDir, 'systemctl.log')), aws, prelude: stopAtLastSecond });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('is newer than the service stop at 20261213T235959Z (newest: footbag-20261213T235500Z.db.gz)');
  });

  // Defect caught: a migration runs with no pinned way back because the copy
  // was refused, or because the backup it would pin never reached the bucket.
  it.each([
    ['the copy is refused', '    *" copy-object "*) echo "An error occurred (AccessDenied) when calling the CopyObject operation" >&2; return 254 ;;', /copy to pre-migration\/add_pin2\/footbag-\d{8}T\d{6}Z\.db\.gz refused: An error occurred \(AccessDenied\)/],
    ['no backup newer than the stop is listed', '    *" list-objects-v2 "*) echo "routine/2020/01/01/footbag-20200101T000000Z.db.gz" ;;', /no backup in routine\/\S+ or routine\/\S+ is newer than the service stop/],
    ['the pinned copy reads back empty', '    *" head-object "*"--key pre-migration/"*) echo 0 ;;', /pre-migration\/add_pin2\/footbag-\d{8}T\d{6}Z\.db\.gz reads back as 0 bytes/],
    // Defect caught: a pinned copy cut short counted as the way back because
    // it was not empty, and the rollback restores a truncated database.
    ['the pinned copy reads back shorter than the snapshot', '    *" head-object "*"--key pre-migration/"*) echo 4000 ;;', /pre-migration\/add_pin2\/footbag-\d{8}T\d{6}Z\.db\.gz reads back as 4000 bytes, not the 4096 of the snapshot it copies/],
    ['the snapshot\'s own size cannot be read', '    *" head-object "*"--key routine/"*) echo "An error occurred (403) when calling the HeadObject operation: Forbidden" >&2; return 254 ;;', /could not read the size of routine\/\S+: An error occurred \(403\)/],
  ])('refuses to migrate, and restarts the service, when %s', (_label, override, message) => {
    const log = join(workDir, 'systemctl.log');
    rmSync(log, { force: true });
    const aws = DEFAULT_AWS.replace('  case " $* " in', `  case " $* " in\n${override}`);
    const res = applyMigration('ALTER TABLE payments ADD COLUMN pin2 TEXT;', { name: 'add_pin2.sql', checksum: '8'.repeat(64) },
      { systemctl: recordingSystemctl(log), aws });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(message);
    expect(res.stderr).toContain('nothing was migrated');
    expect(readFileSync(log, 'utf8')).toContain('systemctl start footbag\n');
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .not.toContainEqual(expect.objectContaining({ name: 'pin2' }));
  });

  // Defect caught: a refused migration whose restart of the service fails,
  // reported only as "nothing was migrated" while the site stays down, because
  // the restart's failure was swallowed.
  it('reports a failed restart after a refusal as an error carrying systemd\'s message', () => {
    const log = join(workDir, 'systemctl.log');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, {
      systemctl: recordingSystemctl(log, { backupFails: true, startFails: true }),
    });
    expect(res.status).toBe(1);
    expect(readFileSync(log, 'utf8')).toContain('systemctl start footbag\n');
    expect(res.stderr).toMatch(
      /^---FOOTBAG-PROBLEM--- ERROR the migration was refused and footbag\.service did not start again.*Job for footbag\.service failed/m,
    );
  });

  // The same, on the restore path a migration that fails part-way takes: the
  // database comes back, and the restart that follows is not assumed to work.
  it('reports a failed restart after restoring the pre-migration database', () => {
    const log = join(workDir, 'systemctl.log');
    const res = applyMigration('ALTER TABLE no_such_table ADD COLUMN s TEXT;', undefined, {
      systemctl: recordingSystemctl(log, { startFails: true }),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR the migration was refused and footbag\.service did not start again/m);
  });

  // The positive control for both: a restart that works records no such error.
  it('records no restart error when the service starts again after a refusal', () => {
    const log = join(workDir, 'systemctl.log');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, {
      systemctl: recordingSystemctl(log, { backupFails: true }),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).not.toMatch(/did not start again/);
  });

  // Defect caught: production migrates with no off-host snapshot at all, or a
  // staging host without the backup service cannot rehearse a migration.
  it('refuses on a production host with no backup service, and only warns on staging', () => {
    const log = join(workDir, 'systemctl.log');
    const prod = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, {
      systemctl: recordingSystemctl(log, { noBackupUnit: true }), env: 'production',
    });
    expect(prod.status).toBe(1);
    expect(prod.stderr).toContain('this production host has no footbag-backup.service');
    const staging = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, {
      systemctl: recordingSystemctl(log, { noBackupUnit: true }),
    });
    expect(staging.status, staging.stderr).toBe(0);
    expect(staging.stderr).toContain('the on-host copy above is the');
  });

  // Defect caught: a run that ends abnormally while the service is down for the
  // migration leaves the site down with nobody told.
  it('starts the service again when the run ends abnormally while it is stopped', () => {
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const cleanup = remote.match(/^cleanup_env_tempfiles\(\) \{\n[\s\S]*?^\}$/m)![0];
    const log = join(workDir, 'systemctl.log');
    const harness = join(workDir, 'abnormal.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      recordingSystemctl(log),
      'backup_timer_paused=0; service_stopped_for_migration=0',
      cleanup,
      'trap cleanup_env_tempfiles EXIT',
      'systemctl stop footbag',
      'service_stopped_for_migration=1',
      // A command failing under set -e in the window, as an interrupted or
      // failing step would end the run.
      'false',
      'echo SHOULD_NOT_REACH',
    ].join('\n'));
    const res = spawnSync('bash', [harness], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toContain('SHOULD_NOT_REACH');
    const calls = readFileSync(log, 'utf8');
    expect(calls.lastIndexOf('systemctl start footbag\n')).toBeGreaterThan(calls.indexOf('systemctl stop footbag\n'));
    expect(res.stderr).toContain('ended while the service was stopped for the migration');
  });

  // Defect caught: a deploy whose stop of the service fails part-way (a stop
  // that times out after stopping some containers) ends the run under set -e
  // before the run records the service as stopped, so the exit trap never
  // starts it again and the site is left down with nobody told.
  it('starts the service again when its stop for the migration fails', () => {
    const log = join(workDir, 'systemctl.log');
    const stopFails = [
      'systemctl() {',
      `  echo "systemctl $*" >> ${JSON.stringify(log)}`,
      '  case "$*" in',
      '    "stop footbag") echo "Job for footbag.service canceled." >&2; return 1 ;;',
      '  esac',
      '  return 0',
      '}',
    ].join('\n');
    const res = applyMigration('ALTER TABLE payments ADD COLUMN s TEXT;', undefined, {
      systemctl: stopFails, withExitTrap: true,
    });
    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toContain('MIGRATION_BLOCK_DONE');
    const calls = readFileSync(log, 'utf8');
    expect(calls.lastIndexOf('systemctl start footbag\n')).toBeGreaterThan(calls.indexOf('systemctl stop footbag\n'));
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .not.toContainEqual(expect.objectContaining({ name: 's' }));
  });

  /**
   * A sqlite3 that hands the run a real hang-up the moment the post-migration
   * integrity check has run, which is after the migration committed and before
   * either check has been judged: the window a dropped ssh session can land in.
   * Logs the two post-migration checks beside the service calls, so the order
   * of check and restart can be read back. Several signals, space-separated,
   * are sent one after another, in that order.
   */
  const hangUpAfterCommit = (log: string, signal = 'HUP') => [
    'sqlite3() {',
    '  if [[ "$1" != -* && "${2:-}" == "PRAGMA integrity_check;" ]]; then',
    `    echo "sqlite3 post-migration integrity check" >> ${JSON.stringify(log)}`,
    '    local rc=0',
    '    command sqlite3 "$@" || rc=$?',
    ...signal.split(' ').map((s) => `    kill -${s} $$`),
    '    return $rc',
    '  fi',
    `  if [[ "$*" == *foreign_key_check* ]]; then echo "sqlite3 foreign-key check" >> ${JSON.stringify(log)}; fi`,
    '  command sqlite3 "$@"',
    '}',
  ].join('\n');

  it('finds the signal handling the hang-up cases rely on', () => {
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    expect(remote.match(/^trap "trap '' HUP INT TERM; exit \d+" (?:HUP|INT|TERM)$/gm)).toHaveLength(3);
  });

  // Defect caught: a dropped ssh session after the migration commits ends the
  // run at once, and the exit trap starts the site on a database whose
  // integrity and foreign-key checks never ran.
  it('holds a hang-up after the commit until both checks pass, then starts the site and ends with the hang-up status', () => {
    const log = join(workDir, 'systemctl.log');
    rmSync(log, { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN held TEXT;', undefined, {
      systemctl: recordingSystemctl(log), withExitTrap: true, prelude: hangUpAfterCommit(log),
    });
    expect(res.status, res.stderr).toBe(129);
    expect(res.stdout).toContain('---FOOTBAG-MIGRATION--- APPLIED');
    expect(res.stdout).not.toContain('MIGRATION_BLOCK_DONE');
    const calls = readFileSync(log, 'utf8');
    const fkCheck = calls.indexOf('sqlite3 foreign-key check');
    expect(fkCheck, calls).toBeGreaterThan(calls.indexOf('sqlite3 post-migration integrity check'));
    expect(calls.lastIndexOf('systemctl start footbag\n'), calls).toBeGreaterThan(fkCheck);
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .toContainEqual(expect.objectContaining({ name: 'held' }));
  });

  // Defect caught: a terminate that follows a hang-up inside the window
  // replaces the hang-up's status, so the run reports the later signal rather
  // than the one that ended the session.
  it('keeps the status of the first signal held after the commit when another follows it', () => {
    const log = join(workDir, 'systemctl.log');
    rmSync(log, { force: true });
    const res = applyMigration('ALTER TABLE payments ADD COLUMN held TEXT;', undefined, {
      systemctl: recordingSystemctl(log), withExitTrap: true, prelude: hangUpAfterCommit(log, 'HUP TERM'),
    });
    expect(res.status, res.stderr).toBe(129);
    expect(res.stdout).toContain('---FOOTBAG-MIGRATION--- APPLIED');
    expect(readDb((db) => db.prepare('PRAGMA table_info(payments)').all()))
      .toContainEqual(expect.objectContaining({ name: 'held' }));
  });

  // Defect caught: a dropped ssh session after a migration that breaks a
  // foreign key starts the site on the broken database, and the restore that
  // the failed check would have run never happens.
  it('holds a hang-up after the commit through a failed check, so the pre-migration database is restored before any start', () => {
    const log = join(workDir, 'systemctl.log');
    rmSync(log, { force: true });
    const res = applyMigration("DELETE FROM members WHERE id = 'm1';", undefined, {
      systemctl: recordingSystemctl(log), withExitTrap: true, prelude: hangUpAfterCommit(log),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('foreign-key violations');
    expect(res.stdout).toMatch(/^---FOOTBAG-MIGRATION--- RESTORED /m);
    const calls = readFileSync(log, 'utf8');
    expect(calls.indexOf('systemctl start footbag\n'), calls).toBeGreaterThan(calls.indexOf('sqlite3 foreign-key check'));
    expect(calls.indexOf('sqlite3 foreign-key check')).toBeGreaterThan(-1);
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM members').get() as { c: number }).c)).toBe(2);
  });

  // Defect caught: a session dropped with no terminal arrives as a broken pipe,
  // which kills the run outright after the commit, so a migration that broke a
  // foreign key is neither checked nor restored, and the site is left down.
  it('passes over a broken pipe after the commit, so a failed check still restores the pre-migration database', () => {
    const log = join(workDir, 'systemctl.log');
    rmSync(log, { force: true });
    const res = applyMigration("DELETE FROM members WHERE id = 'm1';", undefined, {
      systemctl: recordingSystemctl(log), withExitTrap: true, prelude: hangUpAfterCommit(log, 'PIPE'),
    });
    expect(res.status, res.stderr).toBe(1);
    expect(res.stdout).toMatch(/^---FOOTBAG-MIGRATION--- RESTORED /m);
    const calls = readFileSync(log, 'utf8');
    expect(calls.indexOf('systemctl start footbag\n'), calls).toBeGreaterThan(calls.indexOf('sqlite3 foreign-key check'));
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM members').get() as { c: number }).c)).toBe(2);
  });

  // Defect caught: a session that drops while the service is stopped for the
  // migration leaves the site down, because the exit trap's own write to the
  // dead channel ends the trap before it starts the service.
  it.each([
    ['before the signals are held', false],
    ['after the signals are released', true],
  ])('starts the service when the run ends with stderr on a closed pipe, %s', (_when, released) => {
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const cleanup = remote.match(/^cleanup_env_tempfiles\(\) \{\n[\s\S]*?^\}$/m)![0];
    const releaseSignals = remote.match(/^ {2}release_signals\(\) \{\n[\s\S]*?^ {2}\}$/m);
    expect(releaseSignals, 'release_signals not found in the remote half').not.toBeNull();
    const log = join(workDir, 'systemctl.log');
    rmSync(log, { force: true });
    const harness = join(workDir, 'dropped.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      recordingSystemctl(log),
      'backup_timer_paused=1; service_stopped_for_migration=0',
      cleanup,
      'trap cleanup_env_tempfiles EXIT',
      ...(remote.match(/^trap "trap '' HUP INT TERM; exit \d+" (?:HUP|INT|TERM)$/gm) ?? []),
      ...(released ? [releaseSignals![0], 'release_signals'] : []),
      'systemctl stop footbag',
      'service_stopped_for_migration=1',
      // The session drops: stderr now leads to a pipe whose reader has gone.
      'exec 2> >(:)',
      'wait $!',
      'false',
    ].join('\n'));
    spawnSync('bash', [harness], { encoding: 'utf8', ...SPAWN_GUARD });
    const calls = readFileSync(log, 'utf8');
    expect(calls.lastIndexOf('systemctl start footbag\n'), calls).toBeGreaterThan(calls.indexOf('systemctl stop footbag\n'));
    expect(calls, 'the paused backup timer is started too').toContain('systemctl start footbag-backup.timer\n');
  });

  // Defect caught: the trap starts the service on a run that deliberately left
  // it down because the restore itself failed and there is no database.
  it('sets the flag where the service stops and clears it everywhere the run restarts it or leaves it down', () => {
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    expect(remote).toMatch(/service_stopped_for_migration=1\n\s*systemctl stop footbag\n/);
    expect(remote).toMatch(/must be restored by hand\. NOT starting the[\s\S]{0,200}service_stopped_for_migration=0\n\s*exit 1/);
    // Cleared on both paths out of the restart: the failed one, before its
    // deliberate stop, and the one that came back.
    expect(remote).toMatch(/^if ! systemctl restart footbag; then\n  service_stopped_for_migration=0\n[\s\S]*?^fi\nservice_stopped_for_migration=0$/m);
  });

  // Defect caught: a migrating deploy that leaves backups stopped from the
  // migration until the run ends, through the health checks and persona steps,
  // so the migrated database goes unbacked-up for the whole tail of the run.
  it('restarts the paused backup timer as soon as the service is back, before anything else runs', () => {
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const restart = remote.search(/^fi\nservice_stopped_for_migration=0$/m);
    expect(restart).toBeGreaterThan(-1);
    const after = remote.slice(restart, restart + 900);
    const resume = after.search(/if systemctl start footbag-backup\.timer; then\n\s*backup_timer_paused=0/);
    expect(resume, 'the timer restart and flag clear directly after the service restart').toBeGreaterThan(-1);
    expect(after.slice(0, resume)).not.toMatch(/compose exec|curl /);
  });
});

describe('the operator-facing script', () => {
  // Run through `setsid`, so the child has no controlling terminal. The
  // confirmation prompt reads from /dev/tty rather than stdin, and a suite
  // launched from a terminal would otherwise hand the script the operator's
  // own terminal: it prints the prompt into the middle of the test output and
  // blocks there, eating whatever the operator types next. Detached, the
  // prompt has no terminal to open and refuses, which is the same branch a
  // scripted caller hits.
  //
  // DEPLOY_TARGET is stripped from the inherited environment and supplied per
  // test, so a developer who happens to have it exported cannot change what
  // these assert.
  function runOperator(
    args: string[],
    extraEnv: Record<string, string> = {},
    script: string = OPERATOR_SCRIPT,
    cwd?: string,
  ): { status: number; stderr: string } {
    const inherited = { ...process.env };
    delete inherited.DEPLOY_TARGET;
    const res = spawnSync('setsid', ['bash', script, ...args], {
      env: { ...inherited, FOOTBAG_CPU_CHECK_CMD: 'true', ...extraEnv },
      cwd,
      encoding: 'utf8',
      input: '',
      ...SPAWN_GUARD,
    });
    return { status: res.status ?? -1, stderr: res.stderr ?? '' };
  }

  function ordinaryMigration(name = 'ordinary.sql'): string {
    const file = join(workDir, name);
    writeFileSync(file, 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    return file;
  }

  it('refuses without a migration file, so it can never be a code-only deploy by accident', () => {
    const res = runOperator([]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--migration is required');
  });

  /**
   * A throwaway checkout holding this script, the report library and a stand-in
   * code deploy on that library, which warns, records what reached its stdin, and
   * exits with `deployExit`.
   */
  function stagedHandoff(deployExit: number): { root: string; script: string; stdinLog: string } {
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-migrate-handoff-'));
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true });
    const script = join(root, 'scripts', 'deploy-migrate.sh');
    copyFileSync(OPERATOR_SCRIPT, script);
    copyReportLibs(root);
    const stdinLog = join(root, 'deploy-stdin.log');
    writeFileSync(join(root, 'scripts', 'deploy-code.sh'), [
      'source "$(dirname "${BASH_SOURCE[0]}")/lib/closing-report.sh"',
      `IFS= read -r line; printf '%s\\n' "$line" > ${JSON.stringify(stdinLog)}`,
      'cr_warn "stand-in code deploy warning"',
      deployExit === 0 ? 'cr_finish' : `exit ${deployExit}`,
    ].join('\n') + '\n');
    writeFileSync(join(root, 'database', 'migrations', 'ordinary.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    return { root, script, stdinLog };
  }

  // Defect caught: the hand-off to the code deploy made with exec, which ends
  // this script without its exit handling, so the code deploy's problems never
  // reach the closing report of the command the operator ran.
  it('runs the code deploy as a child and lists its problems in its own closing report', () => {
    const { root, script, stdinLog } = stagedHandoff(0);
    const res = spawnSync('setsid', ['bash', script, '--target', 'staging', '--migration', 'ordinary.sql', '--yes'], {
      env: (() => { const e = { ...process.env }; delete e.DEPLOY_TARGET; return e; })(),
      encoding: 'utf8',
      input: 'fixture-password\n',
      ...SPAWN_GUARD,
    });
    const passed = existsSync(stdinLog) ? readFileSync(stdinLog, 'utf8') : '';
    rmSync(root, { recursive: true, force: true });
    expect(res.status, res.stderr).toBe(0);
    // The password still reaches the code deploy on its stdin.
    expect(passed).toBe('fixture-password\n');
    const reports = res.stderr.match(/==== Closing report: /g) ?? [];
    expect(reports).toHaveLength(1);
    expect(res.stderr).toContain('==== Closing report: deploy-migrate.sh ====');
    expect(res.stderr).toMatch(/Warnings \(1\):\n  - deploy-code\.sh: stand-in code deploy warning/);
  });

  // Defect caught: a migration too large to hand to another program confirmed by
  // the operator, then failing with a bare "Argument list too long"; or the
  // limit set where a migration that would have deployed is refused. The limit
  // that matters is the kernel's 131072 bytes for one environment variable, name
  // included, so the accepted case really starts the next script with it.
  it.each([[131000, true], [131001, false]] as const)('a migration of %d bytes reaches the code deploy: %s', (size, deploys) => {
    const { root, script, stdinLog } = stagedHandoff(0);
    const sql = 'ALTER TABLE payments ADD COLUMN x TEXT;\n';
    const line = `-- ${'x'.repeat(96)}\n`;
    const body = sql + line.repeat(Math.ceil(size / line.length));
    writeFileSync(join(root, 'database', 'migrations', 'ordinary.sql'), `${body.slice(0, size - 1)}\n`);
    const res = spawnSync('setsid', ['bash', script, '--target', 'staging', '--migration', 'ordinary.sql', '--yes'], {
      env: (() => { const e = { ...process.env }; delete e.DEPLOY_TARGET; return e; })(),
      encoding: 'utf8', input: 'fixture-password\n', ...SPAWN_GUARD,
    });
    const reached = existsSync(stdinLog);
    rmSync(root, { recursive: true, force: true });
    expect(reached, res.stderr).toBe(deploys);
    expect(res.status, res.stderr).toBe(deploys ? 0 : 1);
    if (!deploys) expect(res.stderr).toMatch(/is 131001 bytes .*Split it into smaller migrations/);
  });

  // Defect caught: a migration stopping the site on a host with no CPU left to
  // start it again; a reading nobody could take refusing the migration or
  // passing as enough; or no way through for a site already down.
  it.each([
    ['staging', 4, [], false], ['production', 4, [], false],
    ['staging', 4, ['--despite-low-cpu'], true], ['staging', 0, [], true], ['staging', 1, [], true],
  ] as [string, number, string[], boolean][])('on %s, a CPU check exiting %d with %j reaches the code deploy: %s', (target, verdict, flags, deploys) => {
    const { root, script, stdinLog } = stagedHandoff(0);
    writeFileSync(join(root, 'scripts', 'lib', 'production-release-gate.sh'), 'production_release_gate_deploy() { return 0; }\n');
    writeFileSync(join(root, 'database', 'migrations', '0001_ordinary.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    const asked = join(root, 'asked.log');
    const check = join(root, 'cpu-check.sh');
    writeFileSync(check, `#!/usr/bin/env bash\nprintf '%s|' "$*" > ${JSON.stringify(asked)}; cat >> ${JSON.stringify(asked)}\necho "ERROR: burst reading" >&2\nexit ${verdict}\n`, { mode: 0o755 });
    const yes = target === 'staging' ? ['--yes'] : [];
    const res = spawnSync('setsid', ['bash', script, '--target', target, '--migration', '0001_ordinary.sql', ...yes, ...flags], {
      env: (() => { const e: NodeJS.ProcessEnv = { ...process.env, FOOTBAG_CPU_CHECK_CMD: check }; delete e.DEPLOY_TARGET; return e; })(),
      encoding: 'utf8', input: 'fixture-password\n', ...SPAWN_GUARD,
    });
    const password = existsSync(stdinLog) ? readFileSync(stdinLog, 'utf8') : '';
    const read = readFileSync(asked, 'utf8');
    rmSync(root, { recursive: true, force: true });
    // Asked of this migration's own host, and never handed the password.
    expect(read).toBe(`--target ${target} --burst-only --min-burst 20|`);
    expect(res.stderr).toContain('ERROR: burst reading');
    expect(res.status, res.stderr).toBe(deploys ? 0 : 1);
    expect(password).toBe(deploys ? 'fixture-password\n' : '');
    const report = res.stderr.slice(res.stderr.indexOf('==== Closing report'));
    const listed = !deploys ? /Errors \(\d+\):\n {2}- .*--despite-low-cpu/
      : verdict === 4 ? /Warnings \(2\):\n(?: {2}- .*\n)* {2}- .*CPU allowance/
        : verdict === 0 ? /Proven:\n(?: {2}- .*\n)* {2}- .*CPU allowance/ : /Not proven:\n(?: {2}- .*\n)* {2}- .*CPU allowance/;
    expect(report).toMatch(listed);
    if (!deploys) expect(res.stdout).not.toContain('ALTER TABLE');
  });

  // Defect caught: a skip left exported in the operator's shell reaching the
  // host as though --skip-rehearsal had been typed for this run.
  it('never hands the code deploy a rehearsal skip inherited from the shell', () => {
    const { root, script } = stagedHandoff(0);
    const seen = join(root, 'skip-seen.log');
    writeFileSync(join(root, 'scripts', 'deploy-code.sh'), [
      'source "$(dirname "${BASH_SOURCE[0]}")/lib/closing-report.sh"',
      `printf '[%s]\\n' "\${SKIP_REHEARSAL_REASON-unset}" > ${JSON.stringify(seen)}`,
      'cr_finish',
    ].join('\n') + '\n');
    const res = spawnSync('setsid', ['bash', script, '--target', 'staging', '--migration', 'ordinary.sql', '--yes'], {
      env: (() => { const e: NodeJS.ProcessEnv = { ...process.env, SKIP_REHEARSAL_REASON: 'left over' }; delete e.DEPLOY_TARGET; return e; })(),
      encoding: 'utf8', input: 'fixture-password\n', ...SPAWN_GUARD,
    });
    const handed = existsSync(seen) ? readFileSync(seen, 'utf8') : '';
    rmSync(root, { recursive: true, force: true });
    expect(res.status, res.stderr).toBe(0);
    expect(handed).toBe('[]\n');
  });

  // Defect caught: a failed code deploy reported as a migration that succeeded,
  // or its exit status lost on the way out.
  it('fails with the code deploy\'s exit status when the code deploy fails', () => {
    const { root, script } = stagedHandoff(7);
    const res = spawnSync('setsid', ['bash', script, '--target', 'staging', '--migration', 'ordinary.sql', '--yes'], {
      env: (() => { const e = { ...process.env }; delete e.DEPLOY_TARGET; return e; })(),
      encoding: 'utf8',
      input: 'fixture-password\n',
      ...SPAWN_GUARD,
    });
    rmSync(root, { recursive: true, force: true });
    expect(res.status).toBe(7);
    expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*the code deploy carrying ordinary\.sql exited 7/);
  });

  /**
   * A throwaway checkout whose stand-in code deploy records the production deploy
   * acknowledgement it was given. The release-rule library is a stand-in that
   * passes, because what is under test is the hand-off after the typed word, not
   * the release rules, which have their own suite.
   */
  function stagedAckHandoff(): { root: string; script: string; ackLog: string } {
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-migrate-ack-'));
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    const script = join(root, 'scripts', 'deploy-migrate.sh');
    copyFileSync(OPERATOR_SCRIPT, script);
    copyReportLibs(root);
    writeFileSync(join(root, 'scripts', 'lib', 'production-release-gate.sh'), [
      'production_release_gate_deploy() { return 0; }',
      'production_staging_first_reminder() { :; }',
    ].join('\n') + '\n');
    const ackLog = join(root, 'deploy-ack.log');
    writeFileSync(join(root, 'scripts', 'deploy-code.sh'), [
      'source "$(dirname "${BASH_SOURCE[0]}")/lib/closing-report.sh"',
      `printf 'ack=%s\\n' "\${FOOTBAG_PROD_DEPLOY_ACK:-}" > ${JSON.stringify(ackLog)}`,
      // What reached its stdin, when that is not the terminal, and whether a
      // handoff marker leaked to it: it reads its line raw, so none should.
      `line=""; [[ -t 0 ]] || IFS= read -r line || true; printf 'stdin=%s marker=%s\\n' "$line" "\${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" >> ${JSON.stringify(ackLog)}`,
      'cr_finish',
    ].join('\n') + '\n');
    writeFileSync(join(root, 'oneoff.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    return { root, script, ackLog };
  }

  // Defect caught: a production deploy acknowledgement left exported in the
  // operator's shell rides through a migration deploy into the code deploy, where
  // it stands in for a typed confirmation that never happened.
  it('clears an inherited production deploy acknowledgement before the code deploy', () => {
    const { root, script, ackLog } = stagedAckHandoff();
    const res = spawnSync('setsid', ['bash', script, '--target', 'staging', '--migration', join(root, 'oneoff.sql'), '--yes'], {
      env: (() => { const e: NodeJS.ProcessEnv = { ...process.env, FOOTBAG_PROD_DEPLOY_ACK: '1' }; delete e.DEPLOY_TARGET; return e; })(),
      encoding: 'utf8',
      input: 'fixture-password\n',
      ...SPAWN_GUARD,
    });
    const seen = existsSync(ackLog) ? readFileSync(ackLog, 'utf8') : '';
    rmSync(root, { recursive: true, force: true });
    expect(res.status, res.stderr).toBe(0);
    expect(seen).toBe('ack=\nstdin=fixture-password marker=\n');
  });

  // Defect caught: a production migration deploy, confirmed with the typed APPLY,
  // reaches the code deploy without the acknowledgement, so the code deploy
  // refuses and no production migration can ship.
  //
  // Also caught: production's password asked before the APPLY, read from a
  // file, shown on the terminal, or not reaching the code deploy's stdin.
  it.skipIf(!HAS_PTY_DRIVER)('hands the code deploy the acknowledgement and the password typed after APPLY on production', () => {
    const { root, script, ackLog } = stagedAckHandoff();
    const pw = 'migrate-typed-production-password';
    const res = spawnAtTerminal(
      `bash ${JSON.stringify(script)} --target production --migration ${JSON.stringify(join(root, 'oneoff.sql'))}`,
      {
        typed: ['APPLY\n', `${pw}\n`],
        env: (() => {
          const e: NodeJS.ProcessEnv = { ...process.env, ...connectingAs(SHARED_ACCOUNT, root), HOME: root };
          delete e.DEPLOY_TARGET; delete e.FOOTBAG_PROD_DEPLOY_ACK;
          return e;
        })() as Record<string, string>,
      },
    );
    const seen = existsSync(ackLog) ? readFileSync(ackLog, 'utf8') : '';
    rmSync(root, { recursive: true, force: true });
    const shown = res.stdout.replace(/\r\n/g, '\n');
    expect(res.status, shown + res.stderr).toBe(0);
    expect(seen).toBe(`ack=1\nstdin=${pw} marker=\n`);
    expect(shown.indexOf('Type APPLY to continue')).toBeLessThan(shown.indexOf(PRODUCTION_PROMPT));
    expect(shown.split(PRODUCTION_PROMPT).length).toBe(2);
    expect(shown).not.toContain(pw);
  });

  // Defect caught: a calling run (the migration case matrix) that already holds
  // production's password and hands it on, made to type it again here.
  it.skipIf(!HAS_PTY_DRIVER)('takes production\'s password from a calling run that hands it on, asking only for APPLY', () => {
    const { root, script, ackLog } = stagedAckHandoff();
    const pw = 'migrate-handed-production-password';
    const res = spawnAtTerminal(
      `printf '%s\\n' "$HANDED" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash ${JSON.stringify(script)} --target production --migration ${JSON.stringify(join(root, 'oneoff.sql'))}`,
      {
        typed: 'APPLY\n',
        env: (() => {
          const e: NodeJS.ProcessEnv = { ...process.env, ...connectingAs(SHARED_ACCOUNT, root), HOME: root, HANDED: pw };
          delete e.DEPLOY_TARGET; delete e.FOOTBAG_PROD_DEPLOY_ACK;
          return e;
        })() as Record<string, string>,
      },
    );
    const seen = existsSync(ackLog) ? readFileSync(ackLog, 'utf8') : '';
    rmSync(root, { recursive: true, force: true });
    const shown = res.stdout.replace(/\r\n/g, '\n');
    expect(res.status, shown + res.stderr).toBe(0);
    expect(shown).toContain(HANDED_ON_NOTE);
    expect(shown).not.toContain(PRODUCTION_PROMPT);
    expect(seen).toBe(`ack=1\nstdin=${pw} marker=\n`);
  });

  // Defect caught: a one-off migration outside database/migrations, which
  // continuous integration never reads, drops a column or rewrites rows on
  // production with no declaration, so a failed run leaves the new code on a
  // schema it cannot serve and a restore cannot bring the rows back.
  it.each([
    ['drops a column', 'ALTER TABLE payments DROP COLUMN x;\n', 'CONTRACTION'],
    ['rewrites rows', "UPDATE payments SET x = 'y';\n", 'DATA CHANGE'],
  ])('refuses a file that %s without declaring it, before asking anything', (_label, sql, marker) => {
    const file = join(workDir, 'one-off.sql');
    writeFileSync(file, sql);
    const res = runOperator(['--target', 'staging', '--migration', file]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`[needs ${marker}]`);
    expect(res.stderr).toContain('one-off.sql is not additive');
  });

  // Defect caught: the gate refuses a declared change, so the expand and
  // contract it exists to allow can never ship.
  it('lets a declared data change past the additive gate', () => {
    const file = join(workDir, 'declared.sql');
    writeFileSync(file, "-- DATA CHANGE: fills the new column; an earlier snapshot simply lacks it.\nUPDATE payments SET x = 'y';\n");
    const res = runOperator(['--target', 'staging', '--migration', file]);
    expect(res.stderr).not.toContain('is not additive');
  });

  it('refuses a migration file that is not there', () => {
    const res = runOperator(['--migration', join(workDir, 'absent.sql')]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cannot read migration file');
  });

  it('refuses an empty migration file rather than deploying nothing loudly', () => {
    const empty = join(workDir, 'empty.sql');
    writeFileSync(empty, '');
    const res = runOperator(['--migration', empty]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('is empty');
  });

  it('refuses a deploy that does not say which host it means', () => {
    // The shared deploy defaults to staging, and staging carries every
    // committed migration as already applied, so a defaulted run is skipped and
    // reports success having changed nothing. Refusing is the only outcome that
    // cannot be mistaken for a migration that ran.
    const res = runOperator(['--migration', ordinaryMigration()]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not default');
  });

  it('refuses a deploy target that is not one of the two known hosts', () => {
    // A near-miss alias is the realistic mistake, and it must not reach ssh to
    // find out.
    const res = runOperator(['--target', 'prod', '--migration', ordinaryMigration()]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not default');
  });

  it('refuses an unknown option before showing the SQL it would apply', () => {
    // Defect caught: an option forwarded to the code deploy, which takes none,
    // failing only after the operator was shown the migration to confirm.
    const res = runOperator(['--target', 'staging', '--migration', ordinaryMigration(), '--foo']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("unknown argument '--foo'");
    expect(res.stderr).not.toContain('ALTER TABLE');
  });

  it('refuses a DEPLOY_TARGET inherited from the shell rather than honouring it', () => {
    // Defect caught: a value left exported by an earlier session choosing the
    // live database to migrate, with nothing on the command line saying so.
    const res = runOperator(['--target', 'staging', '--migration', ordinaryMigration()], {
      DEPLOY_TARGET: 'footbag-production',
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('DEPLOY_TARGET is set in this shell');
  });

  // Defect caught: a skip with no reason on record, or one accepted on staging,
  // where the rehearsal itself happens and a skip means nothing.
  it.each([
    ['with no reason', ['--target', 'production', '--skip-rehearsal', ' '], 2, '--skip-rehearsal requires a reason'],
    ['on staging', ['--target', 'staging', '--skip-rehearsal', 'urgent'], 1, '--skip-rehearsal applies only to a production migration'],
  ])('refuses a rehearsal skip %s, before showing the SQL', (_label, args, status, message) => {
    const res = runOperator([...args, '--migration', ordinaryMigration()]);
    expect(res.status).toBe(status);
    expect(res.stderr).toContain(message);
    expect(res.stderr).not.toContain('ALTER TABLE');
  });

  it('refuses --yes on production, because a flag cannot say a person is there', () => {
    // This is the one deploy that can destroy rows no rebuild can recreate, and
    // the confirmation exists to establish that somebody is present rather than
    // to slow anybody down. A flag that answered it in advance would leave a
    // scripted caller, a scheduled job or an agent session able to migrate the
    // live database unattended, which is exactly what the rule forbids.
    const res = runOperator(['--target', 'production', '--migration', ordinaryMigration(), '--yes']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--yes does not apply to a production migration');
  });

  it('keeps --yes working on staging, which is fed unattended by design', () => {
    // Refusing it here would break the scripted recovery path for a host whose
    // data is disposable, so the production refusal has to be the narrow one
    // rather than the blanket one.
    const res = runOperator(['--target', 'staging', '--migration', ordinaryMigration(), '--yes']);
    expect(res.stderr).not.toContain('--yes does not apply');
    // It gets past the gate and fails later, with no terminal and no host to
    // reach; what this pins is that the confirmation did not stop it.
    expect(res.stderr).not.toContain('no terminal available to confirm on');
  });

  /** A throwaway checkout whose release gate is a stand-in that says it was reached and refuses. */
  function stagedGate(): { root: string; script: string } {
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-migrate-oneoff-'));
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true });
    const script = join(root, 'scripts', 'deploy-migrate.sh');
    copyFileSync(OPERATOR_SCRIPT, script);
    copyReportLibs(root);
    writeFileSync(join(root, 'scripts', 'lib', 'production-release-gate.sh'),
      'production_release_gate_deploy() { echo "RELEASE GATE REACHED" >&2; return 1; }\n');
    return { root, script };
  }

  // Defect caught: the pre-live one-off, a file outside the tree, is refused on
  // production by name, so the migrating deploy can never be proved on
  // production's own database before launch.
  it('takes a production migration written outside the tree as a pre-live one-off, on to the release rules', () => {
    const { root, script } = stagedGate();
    const res = runOperator(['--target', 'production', '--migration', ordinaryMigration('prelive_probe.sql')], {}, script);
    rmSync(root, { recursive: true, force: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('RELEASE GATE REACHED');
    expect(res.stderr).not.toContain('must be a committed file');
  });

  // Defect caught: a one-off named like a committed migration leaves a ledger
  // row that the real file of that name is later refused against as edited.
  it('refuses a production one-off named like a committed migration', () => {
    const { root, script } = stagedGate();
    const res = runOperator(['--target', 'production', '--migration', ordinaryMigration('0001_probe.sql')], {}, script);
    rmSync(root, { recursive: true, force: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must not be named like a committed one');
    expect(res.stderr).not.toContain('RELEASE GATE REACHED');
  });

  // Defect caught: a committed migration named by a path relative to the
  // checkout, rather than by its bare name, is taken for a one-off because the
  // typed text does not begin with the migrations directory, and production
  // refuses it with advice to rename the committed file.
  it('takes a committed migration named by a relative path as committed on production', () => {
    const { root, script } = stagedGate();
    writeFileSync(join(root, 'database', 'migrations', '0042_add_x.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    const res = runOperator(['--target', 'production', '--migration', 'database/migrations/0042_add_x.sql'], {}, script, root);
    rmSync(root, { recursive: true, force: true });
    expect(res.stderr).not.toContain('must not be named like a committed one');
    expect(res.stderr).toContain('RELEASE GATE REACHED');
    expect(res.status).toBe(1);
  });

  // Defect caught: a file outside the tree reached through a path that starts
  // with the migrations directory and climbs out of it is taken for a committed
  // migration, skipping the one-off rules.
  it('takes a file reached by climbing out of the migrations directory as a one-off', () => {
    const { root, script } = stagedGate();
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'elsewhere', '0001_probe.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    const climbing = join(root, 'database', 'migrations') + '/../../elsewhere/0001_probe.sql';
    const res = runOperator(['--target', 'production', '--migration', climbing], {}, script);
    rmSync(root, { recursive: true, force: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must not be named like a committed one');
    expect(res.stderr).not.toContain('RELEASE GATE REACHED');
  });

  // Defect caught: a committed migration reached through a symbolic link from
  // outside the tree is judged by the link's own path, taken for a one-off
  // named like a committed migration, and refused on production.
  it('takes a committed migration reached through a symbolic link from outside the tree as committed', () => {
    const { root, script } = stagedGate();
    writeFileSync(join(root, 'database', 'migrations', '0042_add_x.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    mkdirSync(join(root, 'elsewhere'));
    const link = join(root, 'elsewhere', '0042_add_x.sql');
    symlinkSync(join(root, 'database', 'migrations', '0042_add_x.sql'), link);
    const res = runOperator(['--target', 'production', '--migration', link], {}, script);
    rmSync(root, { recursive: true, force: true });
    expect(res.stderr).not.toContain('must not be named like a committed one');
    expect(res.stderr).toContain('RELEASE GATE REACHED');
    expect(res.status).toBe(1);
  });

  // Defect caught: a symbolic link placed in the migrations directory and
  // pointing at a file outside it is taken for a committed migration, so a file
  // no commit vouches for skips the one-off rules on production.
  it('takes a symbolic link in the migrations directory that points outside it as a one-off', () => {
    const { root, script } = stagedGate();
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'elsewhere', '0001_probe.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    symlinkSync(join(root, 'elsewhere', '0001_probe.sql'), join(root, 'database', 'migrations', '0001_probe.sql'));
    const res = runOperator(['--target', 'production', '--migration', '0001_probe.sql'], {}, script);
    rmSync(root, { recursive: true, force: true });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must not be named like a committed one');
    expect(res.stderr).not.toContain('RELEASE GATE REACHED');
  });

  // Defect caught: the code deploy never learns the migration is a one-off, so
  // the host never checks production is still before launch.
  it('hands the one-off flag to the code deploy', () => {
    const text = readFileSync(OPERATOR_SCRIPT, 'utf8');
    expect(text).toMatch(/^export MIGRATION_SQL MIGRATION_NAME MIGRATION_CHECKSUM MIGRATION_ONE_OFF$/m);
    expect(text).toMatch(/^MIGRATION_ONE_OFF=0$/m);
  });

  // Defect caught: a file outside the numbered chain inside the tree reaches the
  // live production database, so hosts can diverge in what they applied and in
  // what order.
  it('refuses a production migration in the tree that is not numbered', () => {
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-migrate-tree-'));
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true });
    const script = join(root, 'scripts', 'deploy-migrate.sh');
    copyFileSync(OPERATOR_SCRIPT, script);
    copyReportLibs(root);
    writeFileSync(join(root, 'database', 'migrations', 'add-x.sql'), 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    const unnumbered = runOperator(['--target', 'production', '--migration', 'add-x.sql'], {}, script);
    rmSync(root, { recursive: true, force: true });
    expect(unnumbered.status).toBe(1);
    expect(unnumbered.stderr).toContain('a production migration is named NNNN_snake_case_description.sql');
  });

  // Defect caught: the operator types APPLY and only then learns the tree may
  // not ship to production, or the release rules are skipped on this path.
  it('checks the production release rules before showing the SQL or asking for confirmation', () => {
    const text = readFileSync(OPERATOR_SCRIPT, 'utf8');
    const gate = text.search(/^\s*production_release_gate_deploy "\$\(cd "\$\{SCRIPT_DIR\}\/\.\." && pwd\)" \|\| exit 1$/m);
    expect(gate, 'the release gate is called on a live line').toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(text.indexOf('if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then'));
    expect(gate).toBeLessThan(text.indexOf('printf \'%s\\n\' "$MIGRATION_SQL"'));
    expect(gate).toBeLessThan(text.indexOf("printf 'Type APPLY to continue: '"));
  });

  it('resolves a bare name against the migrations directory', () => {
    // The usual invocation names the migration rather than a path into the
    // checkout. Proved against a throwaway checkout rather than the real one:
    // the committed migrations directory is empty until the first post-go-live
    // schema change, and a test may not write into the tree to populate it.
    // The script resolves the directory from its own location, so copying the
    // script is what moves the resolution.
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-migrate-tree-'));
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true });
    const script = join(root, 'scripts', 'deploy-migrate.sh');
    copyFileSync(OPERATOR_SCRIPT, script);
    copyReportLibs(root);
    writeFileSync(join(root, 'database', 'migrations', 'ordinary.sql'),
      'ALTER TABLE payments ADD COLUMN x TEXT;\n');

    // Reaching the confirmation gate proves the bare name was resolved, found
    // and read: everything that refuses before it is a different message. The
    // gate itself refuses because the test runs with no terminal.
    const res = runOperator(
      ['--target', 'staging', '--migration', 'ordinary.sql'], {}, script,
    );
    rmSync(root, { recursive: true, force: true });

    expect(res.stderr).not.toContain('cannot read migration file');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no terminal available to confirm on');
  });

  it('refuses a migration filename it could not safely record', () => {
    // The name is written into the SQL that records the migration, so the
    // character set is restricted rather than escaped.
    const odd = join(workDir, "od'd.sql");
    writeFileSync(odd, 'ALTER TABLE payments ADD COLUMN x TEXT;\n');
    const res = runOperator(['--migration', odd]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must contain only letters');
  });

  it('refuses a migration that manages its own transaction', () => {
    // The deploy wraps the file in one transaction, so a file opening its own
    // nests them and SQLite refuses it. Caught here, where the operator can fix
    // the file, rather than on the host with the service already stopped.
    const nested = join(workDir, 'nested.sql');
    writeFileSync(nested, 'BEGIN;\nALTER TABLE payments ADD COLUMN x TEXT;\nCOMMIT;\n');
    const res = runOperator(['--migration', nested]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must not manage its own transaction');
  });

  it('refuses every form of transaction control, wherever on its line it sits', () => {
    // Defect caught: END, SAVEPOINT and RELEASE, and a COMMIT after another
    // statement on the same line, each slipped past a match that wanted
    // BEGIN, COMMIT or ROLLBACK at the start of a line; on the host the nested
    // transaction then fails with the service already stopped.
    for (const body of [
      'ALTER TABLE payments ADD COLUMN x TEXT;\nEND;\n',
      'SAVEPOINT s1;\nALTER TABLE payments ADD COLUMN x TEXT;\nRELEASE s1;\n',
      'ALTER TABLE payments ADD COLUMN x TEXT; COMMIT;\n',
    ]) {
      const file = join(workDir, 'txn.sql');
      writeFileSync(file, body);
      const res = runOperator(['--migration', file]);
      expect(res.status, body).toBe(1);
      expect(res.stderr, body).toContain('must not manage its own transaction');
    }
  });

  it('accepts a trigger whose BEGIN and END begin their lines, which are its body, not a transaction', () => {
    // Defect caught: every trigger refused as a nested transaction, so no
    // migration could ever add one.
    const file = join(workDir, 'trigger.sql');
    writeFileSync(file, 'CREATE TRIGGER t AFTER INSERT ON payments\nBEGIN\n  UPDATE members SET slug = slug WHERE id = NEW.member_id;\nEND;\n');
    const res = runOperator(['--migration', file]);
    expect(res.stderr).not.toContain('must not manage its own transaction');
    // It goes on to the next refusal, which needs a named host.
    expect(res.stderr).toContain('name the host');
  });

  it('refuses a line the sqlite3 shell would run as a command, before the service is touched', () => {
    // Defect caught: the migration is piped into the sqlite3 shell as root, so a
    // dot-command line in the file runs as a shell command on the host.
    const file = join(workDir, 'dot.sql');
    writeFileSync(file, 'ALTER TABLE payments ADD COLUMN x TEXT;\n.shell touch /tmp/never\n');
    const res = runOperator(['--migration', file]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('sqlite3 shell command');
  });
});

/**
 * Curated content after the cutover exists in one place only. The authoring
 * tree that could rebuild it is a developer-machine surface that no deployed
 * host carries, and the seeder that reads that tree is never run against the
 * live database, because its orphan cleanup would delete every admin-created
 * row that has no authoring file behind it. So a data-preserving deploy is the
 * only deploy curated content can survive, and that survival is the whole
 * post-cutover authoring model rather than a convenience.
 */
describe('curated content across a data-preserving deploy', () => {
  /**
   * The shape the admin interface writes on a deployed host: a media row, its
   * tags, and a gallery whose criteria select it. Deliberately not the full
   * schema; these are the tables the model depends on surviving.
   */
  function seedCuratedContent(): void {
    const db = new BetterSqlite3(dbPath);
    db.exec(`
      CREATE TABLE media_items (
        id TEXT PRIMARY KEY,
        uploader_member_id TEXT NOT NULL REFERENCES members(id),
        caption TEXT,
        video_platform TEXT,
        video_url TEXT,
        source_id TEXT,
        start_seconds INTEGER,
        end_seconds INTEGER
      );
      CREATE TABLE tags (id TEXT PRIMARY KEY, tag_normalized TEXT NOT NULL);
      CREATE TABLE media_tags (
        media_id TEXT NOT NULL REFERENCES media_items(id),
        tag_id TEXT NOT NULL REFERENCES tags(id)
      );
      CREATE TABLE member_galleries (
        id TEXT PRIMARY KEY,
        owner_member_id TEXT NOT NULL REFERENCES members(id),
        name TEXT NOT NULL
      );
      CREATE TABLE member_gallery_tags (
        gallery_id TEXT NOT NULL REFERENCES member_galleries(id),
        tag_id TEXT NOT NULL REFERENCES tags(id)
      );
      INSERT INTO media_items (id, uploader_member_id, caption, video_platform, video_url,
                               source_id, start_seconds, end_seconds)
      VALUES ('media_curated_1', 'm1', 'Blender', 'youtube',
              'https://www.youtube.com/watch?v=CURATED', 'passback_records', 66, 90);
      INSERT INTO tags (id, tag_normalized) VALUES ('tag_curated', '#curated');
      INSERT INTO media_tags (media_id, tag_id) VALUES ('media_curated_1', 'tag_curated');
      INSERT INTO member_galleries (id, owner_member_id, name)
      VALUES ('gallery_records', 'm1', 'Passback World Records');
      INSERT INTO member_gallery_tags (gallery_id, tag_id) VALUES ('gallery_records', 'tag_curated');
    `);
    db.close();
  }

  it('keeps curated media, its tags and its galleries, with no seeder run', () => {
    seedCuratedContent();

    const res = applyMigration('ALTER TABLE media_items ADD COLUMN mime_type TEXT;');
    expect(res.status, res.stderr).toBe(0);

    const media = readDb((db) =>
      db.prepare('SELECT * FROM media_items WHERE id = ?').get('media_curated_1'),
    ) as { caption: string; source_id: string; start_seconds: number; end_seconds: number;
           mime_type: string | null };
    // Every field the admin edit surface can write is still what it was, which
    // is what "the database is the source of truth" has to mean in practice.
    expect(media.caption).toBe('Blender');
    expect(media.source_id).toBe('passback_records');
    expect(media.start_seconds).toBe(66);
    expect(media.end_seconds).toBe(90);
    expect(media.mime_type).toBeNull();

    expect(readDb((db) =>
      (db.prepare('SELECT COUNT(*) AS c FROM media_tags').get() as { c: number }).c,
    )).toBe(1);
    expect(readDb((db) =>
      (db.prepare('SELECT name FROM member_galleries WHERE id = ?').get('gallery_records') as
        { name: string }).name,
    )).toBe('Passback World Records');
    expect(readDb((db) =>
      (db.prepare('SELECT COUNT(*) AS c FROM member_gallery_tags').get() as { c: number }).c,
    )).toBe(1);
  });

  it('keeps them when the migration fails and the database is rolled back', () => {
    seedCuratedContent();

    // A migration that adds a column and then violates a constraint: the whole
    // file is one transaction, so nothing it did survives.
    const res = applyMigration(
      'ALTER TABLE media_items ADD COLUMN note TEXT;\n' +
      "INSERT INTO media_tags (media_id, tag_id) VALUES ('media_missing', 'tag_curated');\n",
    );
    expect(res.status).not.toBe(0);

    const media = readDb((db) =>
      db.prepare('SELECT caption, source_id FROM media_items WHERE id = ?').get('media_curated_1'),
    ) as { caption: string; source_id: string };
    expect(media.caption).toBe('Blender');
    expect(media.source_id).toBe('passback_records');
    expect(readDb((db) =>
      (db.prepare('SELECT COUNT(*) AS c FROM media_tags').get() as { c: number }).c,
    )).toBe(1);

    // The column the failed migration added is gone too. Without that, the
    // rows surviving would only mean the failure happened to come last, not
    // that the deploy is atomic.
    const columns = readDb((db) =>
      db.prepare('PRAGMA table_info(media_items)').all() as { name: string }[],
    ).map((c) => c.name);
    expect(columns).not.toContain('note');
  });
});

/**
 * Every admin-authored domain across a data-preserving deploy, on the real
 * schema. After cutover the production database is the only copy of what
 * admins have written: an edited email template, a member's account and the
 * flags only an admin sets, the freestyle dictionary and its records and
 * rulings, curated media and galleries. A migrating deploy that loses or
 * resets any of it loses it for good, because nothing is reseeded. Each domain
 * migrates its own table, so each case proves its rows survive a change to the
 * table that holds them.
 */
describe('admin-authored content across a data-preserving deploy, on the real schema', () => {
  const TEMPLATE_KEY = 'account_verify';
  const OPERATOR_KEY = 'member-hof';

  beforeEach(() => {
    for (const ext of ['', '-wal', '-shm']) rmSync(`${dbPath}${ext}`, { force: true });
    createTestDb(dbPath).close();
  });

  function seed(fn: (db: BetterSqlite3.Database) => void): void {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    try {
      fn(db);
    } finally {
      db.close();
    }
  }

  function count(table: string): number {
    return readDb((db) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);
  }

  function seedEditedTemplate(db: BetterSqlite3.Database): void {
    insertEmailTemplate(db, {
      id: `emailtpl_test_${TEMPLATE_KEY}`,
      template_key: TEMPLATE_KEY,
      subject_template: 'Admin-edited subject',
      body_template: 'Admin-edited body for {memberName}',
      is_enabled: 0,
      pii_classification: 'restricted',
    });
  }

  function seedMembers(db: BetterSqlite3.Database): void {
    insertMember(db, {
      id: OPERATOR_KEY, slug: 'hall-of-famer', login_email: 'hof@example.com',
      password_hash: 'argon2id$fixture-hash', is_hof: 1, hof_inducted_year: 1999, is_board: 1,
      bio: 'Admin-corrected biography',
    });
    insertMember(db, { id: 'member-deceased', slug: 'remembered', is_deceased: 1, deceased_at: '2024-05-01T00:00:00.000Z' });
    insertMemberTierGrant(db, { member_id: OPERATOR_KEY, new_tier_status: 'tier2', reason_code: 'admin.manual_grant' });
  }

  function seedDictionary(db: BetterSqlite3.Database): void {
    insertFreestyleTrick(db, {
      slug: 'blender', canonical_name: 'Blender',
      short_description: 'Curator short description',
      execution_summary: 'Curator execution summary',
      learning_notes: 'Curator learning notes',
      prerequisite_notes: 'Curator prerequisites',
      pronunciation: 'BLEN-der',
      operational_notation_source: 'curator',
    });
    insertFreestyleTrickAlias(db, 'blendah', 'blender', 'Blendah', { alias_origin_producer: 'curator-application' });
    const source = insertFreestyleTrickSource(db, { source_label: 'Curator citation' });
    insertFreestyleTrickSourceLink(db, 'blender', source, { external_url: 'https://example.com/blender' });
    insertFreestyleTrickModifier(db, { slug: 'curator-mod' });
    insertFreestyleTrickModifierLink(db, 'blender', 'curator-mod');
  }

  function seedRecords(db: BetterSqlite3.Database): void {
    insertFreestyleRecord(db, {
      id: 'record-1', display_name: 'Record Holder', trick_name: 'Blender', adds_count: 4,
      confidence: 'verified', video_timecode: '1:06',
    });
    insertConsecutiveKicksRecord(db, { id: 'ck-1', sort_order: 7, discipline: 'Open Singles' });
  }

  function seedRulings(db: BetterSqlite3.Database): void {
    insertFreestyleEvAdjudication(db, { candidate_id: 'ev-first', submitted_name: 'First Ruling', note: 'Ruled first' });
    insertFreestyleEvAdjudication(db, { candidate_id: 'ev-second', submitted_name: 'Second Ruling', note: 'Ruled second' });
  }

  function seedCurated(db: BetterSqlite3.Database): void {
    insertMember(db, { id: 'curator-owner', slug: 'curator-owner' });
    insertMediaSource(db, 'passback_records', { sourceName: 'PassBack Records' });
    const media = insertVideoMediaItem(db, {
      id: 'media-real-1', uploader_member_id: 'curator-owner', video_platform: 'youtube',
      video_id: 'CURATED', video_url: 'https://www.youtube.com/watch?v=CURATED',
      caption: 'Admin caption', source_id: 'passback_records',
    });
    const include = insertTag(db, { tag_normalized: '#curated', tag_display: '#curated' });
    const exclude = insertTag(db, { tag_normalized: '#outtake', tag_display: '#outtake' });
    attachMediaTag(db, media, include);
    const gallery = insertMemberGallery(db, { id: 'gallery-real-1', owner_member_id: 'curator-owner', name: 'Admin gallery' });
    insertGalleryCriterionTag(db, gallery, include);
    insertGalleryExcludeTag(db, gallery, exclude);
    insertGalleryExternalLink(db, { gallery_id: gallery, label: 'Admin link', url: 'https://example.com/more' });
  }

  it('keeps an admin-edited email template, with no seeder run', () => {
    // Defect caught: a migrating deploy that replays the committed sidecars or
    // rebuilds the table, so members get the old wording back.
    seed(seedEditedTemplate);
    const before = count('email_templates');

    const res = applyMigration('ALTER TABLE email_templates ADD COLUMN locale TEXT;');
    expect(res.status, res.stderr).toBe(0);

    const row = readDb((db) => db.prepare(
      'SELECT subject_template, body_template, is_enabled, pii_classification FROM email_templates WHERE template_key = ?',
    ).get(TEMPLATE_KEY)) as { subject_template: string; body_template: string; is_enabled: number; pii_classification: string };
    expect(row).toEqual({
      subject_template: 'Admin-edited subject', body_template: 'Admin-edited body for {memberName}',
      is_enabled: 0, pii_classification: 'restricted',
    });
    expect(row.subject_template).not.toBe(renderSidecarTemplate(TEMPLATE_KEY).subject);
    expect(count('email_templates')).toBe(before);
    expect(readDb((db) => db.prepare('SELECT COUNT(*) AS c FROM email_templates_enabled WHERE template_key = ?')
      .get(TEMPLATE_KEY) as { c: number }).c).toBe(0);
  });

  it('keeps member accounts and the flags only an admin sets', () => {
    // Defect caught: members unable to sign in, Hall of Fame listings vanishing,
    // or a deceased member reappearing after a deploy.
    seed(seedMembers);
    const activeBefore = count('members_active');

    const res = applyMigration('ALTER TABLE members ADD COLUMN pronouns TEXT;');
    expect(res.status, res.stderr).toBe(0);

    const hof = readDb((db) => db.prepare(
      'SELECT slug, login_email, password_hash, is_hof, hof_inducted_year, is_board, bio FROM members WHERE id = ?',
    ).get(OPERATOR_KEY));
    expect(hof).toEqual({
      slug: 'hall-of-famer', login_email: 'hof@example.com', password_hash: 'argon2id$fixture-hash',
      is_hof: 1, hof_inducted_year: 1999, is_board: 1, bio: 'Admin-corrected biography',
    });
    expect(readDb((db) => (db.prepare('SELECT is_deceased FROM members WHERE id = ?')
      .get('member-deceased') as { is_deceased: number }).is_deceased)).toBe(1);
    expect(readDb((db) => (db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?')
      .get(OPERATOR_KEY) as { tier_status: string }).tier_status)).toBe('tier2');
    expect(count('members_active')).toBe(activeBefore);
  });

  it('keeps the freestyle dictionary: prose, aliases, citations and modifiers', () => {
    // Defect caught: after cutover the database is the only copy, so a deploy
    // that loses a trick's editorial prose, its alias redirect or its citation
    // loses them for good.
    seed(seedDictionary);

    const res = applyMigration('ALTER TABLE freestyle_tricks ADD COLUMN etymology TEXT;');
    expect(res.status, res.stderr).toBe(0);

    expect(readDb((db) => db.prepare(
      `SELECT short_description, execution_summary, learning_notes, prerequisite_notes,
              pronunciation, operational_notation_source FROM freestyle_tricks WHERE slug = 'blender'`,
    ).get())).toEqual({
      short_description: 'Curator short description', execution_summary: 'Curator execution summary',
      learning_notes: 'Curator learning notes', prerequisite_notes: 'Curator prerequisites',
      pronunciation: 'BLEN-der', operational_notation_source: 'curator',
    });
    expect(readDb((db) => (db.prepare("SELECT trick_slug FROM freestyle_trick_aliases WHERE alias_slug = 'blendah'")
      .get() as { trick_slug: string }).trick_slug)).toBe('blender');
    expect(readDb((db) => (db.prepare("SELECT external_url FROM freestyle_trick_source_links WHERE trick_slug = 'blender'")
      .get() as { external_url: string }).external_url)).toBe('https://example.com/blender');
    expect(count('freestyle_trick_modifier_links')).toBe(1);
  });

  it('keeps freestyle and consecutive-kicks records, including an admin\'s ordering', () => {
    // Defect caught: the record tables reverting or emptying after a deploy.
    seed(seedRecords);

    const res = applyMigration('ALTER TABLE freestyle_records ADD COLUMN verified_by TEXT;');
    expect(res.status, res.stderr).toBe(0);

    expect(readDb((db) => db.prepare(
      "SELECT display_name, adds_count, confidence, video_timecode FROM freestyle_records WHERE id = 'record-1'",
    ).get())).toEqual({ display_name: 'Record Holder', adds_count: 4, confidence: 'verified', video_timecode: '1:06' });
    expect(readDb((db) => db.prepare("SELECT sort_order, discipline FROM consecutive_kicks_records WHERE id = 'ck-1'").get()))
      .toEqual({ sort_order: 7, discipline: 'Open Singles' });
  });

  it('keeps emerging-vocabulary rulings in order, and every symbolic-grammar row', () => {
    // Defect caught: curator rulings lost or reordered, or the symbolic layer
    // the dictionary pages read emptied by a deploy.
    seed(seedRulings);
    const symbolic = readDb((db) => (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'symbolic\\_%' ESCAPE '\\' ORDER BY name",
    ).all() as { name: string }[]).map((t) => t.name));
    expect(symbolic.length).toBeGreaterThan(0);
    const before = Object.fromEntries(symbolic.map((t) => [t, count(t)]));

    const res = applyMigration('ALTER TABLE freestyle_ev_adjudications ADD COLUMN reviewer_note TEXT;');
    expect(res.status, res.stderr).toBe(0);

    expect(readDb((db) => (db.prepare(
      "SELECT candidate_id FROM freestyle_ev_adjudications WHERE candidate_id IN ('ev-first', 'ev-second') ORDER BY sequence_no",
    ).all() as { candidate_id: string }[]).map((r) => r.candidate_id))).toEqual(['ev-first', 'ev-second']);
    expect(readDb((db) => (db.prepare("SELECT note FROM freestyle_ev_adjudications WHERE candidate_id = 'ev-second'")
      .get() as { note: string }).note)).toBe('Ruled second');
    for (const table of symbolic) expect(count(table), table).toBe(before[table]);
  });

  it('keeps curated media and galleries, including exclusions, links and sources', () => {
    // Defect caught: a gallery showing the wrong videos after a deploy, because
    // its exclusion or its source attribution was lost.
    seed(seedCurated);

    const res = applyMigration('ALTER TABLE member_galleries ADD COLUMN banner TEXT;');
    expect(res.status, res.stderr).toBe(0);

    expect(readDb((db) => db.prepare("SELECT caption, source_id FROM media_items WHERE id = 'media-real-1'").get()))
      .toEqual({ caption: 'Admin caption', source_id: 'passback_records' });
    expect(readDb((db) => (db.prepare("SELECT name FROM member_galleries WHERE id = 'gallery-real-1'")
      .get() as { name: string }).name)).toBe('Admin gallery');
    expect(count('media_tags')).toBe(1);
    expect(count('member_gallery_tags')).toBe(1);
    expect(count('member_gallery_exclude_tags')).toBe(1);
    expect(readDb((db) => (db.prepare("SELECT label FROM gallery_external_links WHERE gallery_id = 'gallery-real-1'")
      .get() as { label: string }).label)).toBe('Admin link');
    expect(count('media_sources')).toBeGreaterThan(0);
  });

  it('keeps every domain unchanged when the migration fails and is rolled back', () => {
    // Defect caught: a failed migration that partly lands, or restores a copy
    // missing content written before it.
    seed((db) => {
      seedEditedTemplate(db); seedMembers(db); seedDictionary(db);
      seedRecords(db); seedRulings(db); seedCurated(db);
    });

    const res = applyMigration(
      'ALTER TABLE email_templates ADD COLUMN note TEXT;\n' +
      // factory-cannot-express: the migration must fail, so its row is one the schema refuses
      "INSERT INTO email_templates (id) VALUES ('broken-row');\n",
    );
    expect(res.status).not.toBe(0);

    expect(readDb((db) => (db.prepare('SELECT subject_template FROM email_templates WHERE template_key = ?')
      .get(TEMPLATE_KEY) as { subject_template: string }).subject_template)).toBe('Admin-edited subject');
    expect(readDb((db) => (db.prepare('SELECT password_hash FROM members WHERE id = ?')
      .get(OPERATOR_KEY) as { password_hash: string }).password_hash)).toBe('argon2id$fixture-hash');
    expect(readDb((db) => (db.prepare("SELECT learning_notes FROM freestyle_tricks WHERE slug = 'blender'")
      .get() as { learning_notes: string }).learning_notes)).toBe('Curator learning notes');
    expect(count('freestyle_records')).toBe(1);
    expect(count('freestyle_ev_adjudications')).toBeGreaterThanOrEqual(2);
    expect(count('member_gallery_exclude_tags')).toBe(1);
    const columns = readDb((db) => db.prepare('PRAGMA table_info(email_templates)').all() as { name: string }[])
      .map((c) => c.name);
    expect(columns).not.toContain('note');
  });
});

describe('the StatsD listener check in both deploy halves', () => {
  // Each half carries its own copy of the container monitor's first reading
  // and the listener check after it, so each is run here from its own text.
  const HALVES = ['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'];
  const START = 'if systemctl is-enabled --quiet footbag-container-monitor.timer; then';

  function runCheck(half: string, emptyReads: number) {
    const remote = readFileSync(join(process.cwd(), half), 'utf8');
    const start = remote.indexOf(START);
    expect(start, `monitor block not found in ${half}`).toBeGreaterThan(-1);
    const end = remote.indexOf('\nfi\n', start);
    expect(end, `monitor block end not found in ${half}`).toBeGreaterThan(start);
    const log = join(workDir, 'statsd-calls.log');
    rmSync(log, { force: true });
    const harness = join(workDir, 'statsd-harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `LOG=${JSON.stringify(log)}`,
      'systemctl() { case "$1" in show) echo success ;; esac; }',
      'ss() {',
      '  echo "ss $*" >> "$LOG"',
      `  (( $(grep -c "^ss " "$LOG") > ${emptyReads} )) || return 0`,
      `  printf '%s\\n' 'UNCONN 0 0 127.0.0.1:8125 0.0.0.0:* users:(("amazon-cloudwatch",pid=1,fd=9))'`,
      '}',
      'sleep() { echo "pause $*" >> "$LOG"; }',
      'FOOTBAG_ENV_VAL=staging',
      remote.slice(start, end + '\nfi\n'.length),
      'echo CHECK_DONE',
    ].join('\n'));
    const res = spawnSync('bash', [harness], {
      env: { ...process.env, FOOTBAG_STATSD_POLL_LIMIT_S: '2', FOOTBAG_STATSD_POLL_INTERVAL_S: '1' },
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return {
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      reads: (existsSync(log) ? readFileSync(log, 'utf8') : '').match(/^ss -Hulpn/gm)?.length ?? 0,
    };
  }

  // Defect caught: one deploy path polls for the listener and fails on its
  // absence while the other still reads once and only warns, so which path
  // shipped decides whether the container alarms are watching anything.
  it.each(HALVES)('%s: passes on a listener that appears on the second read', (half) => {
    const r = runCheck(half, 1);
    expect(r.stdout).toContain('CHECK_DONE');
    expect(r.reads).toBe(2);
    expect(r.stderr).not.toMatch(/(ERROR|WARN) nothing listens on UDP 8125/);
  });

  it.each(HALVES)('%s: fails on a listener that never appears within the bound', (half) => {
    const r = runCheck(half, 99);
    expect(r.stdout).toContain('CHECK_DONE');
    expect(r.reads).toBe(3);
    expect(r.stderr).toMatch(/ ERROR nothing listens on UDP 8125 after 2s/);
    expect(r.stderr).toContain('scripts/install-cwagent-staging.sh --upgrade');
  });
});

describe('pruning set-aside database copies after a code deploy', () => {
  const REMOTE = join(process.cwd(), 'scripts/internal/deploy-code-remote.sh');
  const PRUNE_LIB = join(process.cwd(), 'scripts/internal/prune-db-copies.sh');

  /**
   * Runs the remote half from its readiness poll through the prune, with the
   * host's tools stubbed as shell functions: the poll and the identity check
   * answer as a healthy release unless READY_EXIT says otherwise. The prelude
   * stands where the shipped helper does on the wire.
   */
  // What `compose ps` prints for a stack whose four containers all came up:
  // nginx carries no healthcheck, so its health column is empty.
  const HEALTHY_LISTING = 'nginx running \\nweb running healthy\\nworker running healthy\\nimage running healthy\\n';
  // The three agent pins in the shape the shipped pin file carries them.
  const PIN_FILE = [
    'CWAGENT_VERSION=1.300074.0b1920',
    'CWAGENT_URL=https://amazoncloudwatch-agent.s3.amazonaws.com/amazon_linux/amd64/1.300074.0b1920/amazon-cloudwatch-agent.rpm',
    'CWAGENT_SHA256=41609c43d73747c7cf23f28c4ddfdc2370b80cd556aecd296190fc9cdb8c72a4',
    '',
  ].join('\n');
  // What `ss -Hulpn` prints for the agent's StatsD input bound to loopback.
  const STATSD_LOOPBACK = 'UNCONN 0 0 127.0.0.1:8125 0.0.0.0:* users:((\\"amazon-cloudwatch\\",pid=1,fd=9))\\n';

  function runTail(prelude: string, extraEnv?: NodeJS.ProcessEnv) {
    const remote = readFileSync(REMOTE, 'utf8');
    const start = remote.indexOf('STACK_COMPOSE=(docker compose --env-file /srv/footbag/env');
    const endMarker = 'unset _prune_db_dir';
    const end = remote.indexOf(endMarker);
    expect(start, 'readiness poll not found in the remote half').toBeGreaterThan(-1);
    expect(end, 'prune step not found after the readiness poll').toBeGreaterThan(start);
    const readEnv = remote.match(/^read_env\(\) \{\n[\s\S]*?^\}$/m)![0];

    const dbDir = join(workDir, 'host-db');
    mkdirSync(dbDir, { recursive: true });
    const envPath = join(workDir, 'host-env');
    writeFileSync(envPath, `FOOTBAG_ENV=staging\nFOOTBAG_DB_DIR=${dbDir}\n`);
    const log = join(workDir, 'tail-calls.log');
    rmSync(log, { force: true });

    // A stand-in release tree for the agent re-apply: the real report library,
    // a pin file, and an installer half that records how it was called and
    // exits as CWAGENT_EXIT says. The host holds an agent key unless the case
    // removes it, and no stamp, so a first run re-applies.
    const liveDir = join(workDir, 'live');
    mkdirSync(join(liveDir, 'scripts', 'internal'), { recursive: true });
    mkdirSync(join(liveDir, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(liveDir, 'ops'), { recursive: true });
    writeFileSync(join(liveDir, 'scripts', 'lib', 'closing-report-remote.sh'), readFileSync(REMOTE_REPORT_LIB, 'utf8'));
    const pinFile = join(liveDir, 'ops', 'tool-versions.env');
    if (!existsSync(pinFile)) writeFileSync(pinFile, PIN_FILE);
    writeFileSync(join(liveDir, 'scripts', 'internal', 'install-cwagent-remote.sh'), [
      `echo "cwagent keep=$CWAGENT_KEEP_CREDENTIALS profile=$CWAGENT_PROFILE ns=$CWAGENT_NAMESPACE version=$CWAGENT_VERSION" >> ${JSON.stringify(log)}`,
      '[[ "${CWAGENT_EXIT:-0}" == 0 ]] || crr_error "stand-in agent install failed"',
      'exit "${CWAGENT_EXIT:-0}"',
    ].join('\n'));
    const creds = join(workDir, 'cwagent-credentials');
    writeFileSync(creds, '[footbag-staging-cwagent]\naws_access_key_id = stub\n');
    const stamp = join(workDir, 'cwagent-stamp');

    const harness = join(workDir, 'tail-harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      // The shared readiness wait, as the stream carries it ahead of the half.
      // The stand-in pause below waits for nothing, so the wait's clock never
      // moves: a bound of zero gives a stack that is not ready one poll, and
      // the stand-in timeout runs the stand-in docker function it is handed.
      `source ${JSON.stringify(READINESS_LIB)}`,
      'READINESS_BOUND_SECS=0',
      'timeout() { shift; "$@"; }',
      prelude,
      `LOG=${JSON.stringify(log)}`,
      'systemctl() {',
      '  echo "systemctl $*" >> "$LOG"',
      '  case "$1" in',
      '    is-enabled) [[ "$*" != *container-monitor* || "${MONITOR_ENABLED:-1}" == 1 ]] ;;',
      '    show) echo "${MONITOR_RESULT:-success}" ;;',
      '    restart) [[ "${2:-}" != footbag ]] || return "${RESTART_EXIT:-0}" ;;',
      '  esac',
      '}',
      // The flags the half sets earlier in a real run: no migration stopped
      // the service and the backup timer was not paused.
      'service_stopped_for_migration=0',
      'backup_timer_paused=0',
      // The listener answers once STATSD_EMPTY_READS reads have found nothing,
      // as an agent does once its restart has bound the input.
      'ss() {',
      '  echo "ss $*" >> "$LOG"',
      '  (( $(grep -c "^ss " "$LOG") > ${STATSD_EMPTY_READS:-0} )) || return 0',
      `  printf '%b' "\${STATSD-${STATSD_LOOPBACK}}"`,
      '}',
      // The stand-in pause records how long the script asked to wait and waits
      // for nothing.
      'sleep() { echo "pause $*" >> "$LOG"; }',
      'docker() {',
      '  echo "docker $*" >> "$LOG"',
      '  case "$*" in',
      '    *wget*) return "${READY_EXIT:-0}" ;;',
      '    *GetCallerIdentityCommand*) printf "arn:aws:sts::1:assumed-role/footbag-staging-app-runtime/s" ;;',
      `    *" ps --all --format "*) printf '%b' "\${CONTAINERS-${HEALTHY_LISTING}}" ;;`,
      '  esac',
      '}',
      `ENV_PATH=${JSON.stringify(envPath)}`,
      'FOOTBAG_ENV_VAL=staging',
      `LIVE_DIR=${JSON.stringify(liveDir)}`,
      `CWAGENT_CREDS_FILE="\${TEST_CREDS:-${creds}}"`,
      `CWAGENT_STAMP_FILE=${JSON.stringify(stamp)}`,
      readEnv,
      remote.slice(start, end + endMarker.length),
      'echo TAIL_DONE',
    ].join('\n'));

    const res = spawnSync('bash', [harness], {
      env: { ...process.env, ...(extraEnv ?? {}) },
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return {
      status: res.status ?? -1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      dbDir,
      log: existsSync(log) ? readFileSync(log, 'utf8') : '',
      stamp: existsSync(stamp) ? readFileSync(stamp, 'utf8').trim() : '',
    };
  }

  // Defect caught: a new agent pin or agent configuration that only reaches a
  // host when someone remembers a separate upgrade run, so hosts drift from the
  // release and the container readings go nowhere.
  it('re-applies the CloudWatch agent from the release, keeping its key, then records the release', () => {
    const res = runTail('prune_db_copies() { :; }');

    expect(res.status, res.stderr).toBe(0);
    expect(res.log).toMatch(/cwagent keep=1 profile=footbag-staging-cwagent ns=CWAgent\/staging version=1\.300074\.0b1920/);
    expect(res.stamp).toMatch(/^[0-9a-f]{64}$/);
  });

  it('leaves the agent alone once this release is the one applied', () => {
    runTail('prune_db_copies() { :; }');
    const again = runTail('prune_db_copies() { :; }');

    expect(again.log).not.toMatch(/^cwagent /m);
  });

  it('re-applies again when the pin changes', () => {
    runTail('prune_db_copies() { :; }');
    const pins = join(workDir, 'live', 'ops', 'tool-versions.env');
    writeFileSync(pins, PIN_FILE.replace(/1\.300074\.0b1920/g, '1.300080.0b2000'));
    const bumped = runTail('prune_db_copies() { :; }');

    expect(bumped.log).toMatch(/cwagent keep=1 .*version=1\.300080\.0b2000/);
  });

  // Defect caught: a failed agent install recorded as applied, so no later
  // deploy retries it and the host keeps an agent the release no longer pins.
  it('reports a failed re-apply as an error and records nothing, so the next deploy retries', () => {
    const res = runTail('prune_db_copies() { :; }', { CWAGENT_EXIT: '1' });

    expect(res.stderr).toMatch(/ ERROR re-applying the CloudWatch agent failed/);
    expect(res.stamp).toBe('');
  });

  it('warns and installs nothing where the agent holds no key yet', () => {
    const res = runTail('prune_db_copies() { :; }', { TEST_CREDS: join(workDir, 'no-such-credentials') });

    expect(res.stderr).toMatch(/ WARN the CloudWatch agent holds no key on this host yet/);
    expect(res.log).not.toMatch(/^cwagent /m);
  });

  /** A copy-aside timestamp, `days` before now. */
  const stampDaysAgo = (days: number): string =>
    new Date(Date.now() - days * 86_400_000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

  // Defect caught: the deploy's half of the seven-day promise not kept, so a
  // host that migrates routinely fills its disk with copies of the member
  // database; or pruning aimed at a literal directory rather than the one the
  // host records.
  it('deletes old copies from the database directory the host records, once the release is ready', () => {
    const recording = `prune_db_copies() { echo "prune $1" >> ${JSON.stringify(join(workDir, 'tail-calls.log'))}; }`;
    const res = runTail(recording);

    expect(res.status, res.stderr).toBe(0);
    expect(res.log).toContain(`prune ${res.dbDir}`);
    expect(res.log.indexOf('wget')).toBeLessThan(res.log.indexOf('prune '));
    expect(res.log.indexOf('GetCallerIdentityCommand')).toBeLessThan(res.log.indexOf('prune '));
  });

  it('prunes with the shipped helper for real', () => {
    const hostDb = join(workDir, 'host-db');
    mkdirSync(hostDb, { recursive: true });
    const old = join(hostDb, `footbag.db.pre-migration.${stampDaysAgo(8)}`);
    const recent = join(hostDb, `footbag.db.pre-migration.${stampDaysAgo(1)}`);
    writeFileSync(old, 'old');
    writeFileSync(recent, 'recent');

    const res = runTail(readFileSync(PRUNE_LIB, 'utf8'));
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  // Defect caught: copies deleted by a deploy that never came up, removing a
  // way back from an operator who may need it.
  it('does not prune when the release never reports ready', () => {
    const recording = `prune_db_copies() { echo "prune $1" >> ${JSON.stringify(join(workDir, 'tail-calls.log'))}; }`;
    const res = runTail(recording, { READY_EXIT: '1' });

    expect(res.status).toBe(1);
    expect(res.log).not.toContain('prune ');
  });

  // Defect caught: a deploy reported live while the worker or the image
  // processor crash-loops, because only web's readiness was polled; outbound
  // mail or photo processing would then be dead behind a green deploy.
  // A failed poll also names the container that failed and stops the stack,
  // so a container that cannot come up is not left restarting indefinitely
  // on the host (it starved a small host for hours) and the report says which
  // one to look at rather than only that the host half exited 1. The stack is
  // stopped, not removed, so each container's logs stay readable.
  it.each([
    ['worker restarting', 'nginx running \\nweb running healthy\\nworker restarting \\nimage running healthy\\n', /container worker is restarting/],
    ['image unhealthy', 'nginx running \\nweb running healthy\\nworker running healthy\\nimage running unhealthy\\n', /container image is running \(unhealthy\)/],
    ['compose reaching nothing', '', /compose lists no containers/],
  ])('fails the deploy when a container is not healthy (%s)', (_label, listing, named) => {
    const res = runTail('prune_db_copies() { :; }', { CONTAINERS: listing });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the stack did not become ready');
    expect(res.stderr).toMatch(named);
    expect(res.stdout).not.toContain('TAIL_DONE');
    expect(res.log).toMatch(/docker compose .* stop --timeout 30/);
    expect(res.log).not.toMatch(/docker compose .* down\b/);
  });

  // Defect caught: systemd reporting the service restart failed after compose
  // had started some containers, and the half ending there under errexit, so
  // Docker restarts them without limit and the report names nothing; after a
  // migration the exit trap would then start the failing service again.
  it('stops the stack and fails the deploy when the service restart itself fails', () => {
    const res = runTail('prune_db_copies() { :; }', {
      RESTART_EXIT: '1',
      CONTAINERS: 'nginx running \\nweb restarting \\n',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/---FOOTBAG-PROBLEM--- ERROR the service restart failed; the stack is stopped/);
    expect(res.stderr).toMatch(/container web is restarting/);
    expect(res.log).toMatch(/docker compose .* stop --timeout 30/);
    expect(res.stdout).not.toContain('TAIL_DONE');
  });

  it('names no container and stops nothing when the stack comes up healthy', () => {
    // The sibling of the failure cases: a healthy deploy must not stop the stack.
    const res = runTail('prune_db_copies() { :; }');
    expect(res.status, res.stderr).toBe(0);
    expect(res.log).not.toMatch(/ stop --timeout/);
  });

  it('passes the readiness poll once every container is running and healthy', () => {
    const res = runTail('prune_db_copies() { :; }');

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('TAIL_DONE');
    // A healthy stack with the agent on loopback raises nothing.
    expect(res.stderr).not.toMatch(/ ERROR | WARN /);
  });

  // Defect caught: a deploy shipping a container monitor that cannot run, and
  // reporting success, so the host goes unwatched until the heartbeat alarm
  // fires minutes later, or never where that alarm is not yet armed.
  it('runs one container reading after the poll and fails the deploy when it does not succeed', () => {
    const res = runTail('prune_db_copies() { :; }', { MONITOR_RESULT: 'exit-code' });

    expect(res.log).toMatch(/systemctl start footbag-container-monitor\.service/);
    expect(res.stderr).toMatch(/ ERROR the container monitor's first reading ended 'exit-code'/);
  });

  // Defect caught: readings sent by UDP into nothing, because the agent's StatsD
  // input is off, reported as a warning a deploy reads past while every
  // container alarm watches nothing; or an input bound on every interface,
  // which the containers could reach as well.
  it('fails the deploy when no agent listens for the readings within the bound, and refuses one listening beyond loopback', () => {
    const silent = runTail('prune_db_copies() { :; }', {
      STATSD: '', FOOTBAG_STATSD_POLL_LIMIT_S: '3', FOOTBAG_STATSD_POLL_INTERVAL_S: '1',
    });
    expect(silent.stderr).toMatch(/ ERROR nothing listens on UDP 8125 after 3s/);
    expect(silent.stderr).not.toMatch(/ WARN nothing listens on UDP 8125/);
    // A limit of 3s at 1s apart is a read at 0, 1, 2 and 3 seconds, and no
    // pause after the last read.
    expect(silent.log.match(/^ss -Hulpn/gm)?.length, silent.log).toBe(4);
    expect(silent.log.match(/^pause 1$/gm)?.length, silent.log).toBe(3);
    expect(silent.stderr).toContain('SYNTHETIC: FOOTBAG_STATSD_POLL_LIMIT_S');

    const wide = runTail('prune_db_copies() { :; }', { STATSD: 'UNCONN 0 0 *:8125 *:* users:((\\"amazon-cloudwatch\\",pid=1,fd=9))\\n' });
    expect(wide.stderr).toMatch(/ ERROR the CloudWatch agent's StatsD input listens beyond the loopback address/);
  });

  // Defect caught: the listener is read once, straight after the agent re-apply
  // restarted the agent and before its StatsD input has bound, so a healthy
  // host fails the deploy.
  it('waits for the listener the restarted agent binds, and passes once it appears', () => {
    const res = runTail('prune_db_copies() { :; }', { STATSD_EMPTY_READS: '1' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.log.match(/^ss -Hulpn/gm)?.length, res.log).toBe(2);
    expect(res.stderr).not.toMatch(/(ERROR|WARN) nothing listens on UDP 8125/);
    expect(res.stderr).not.toContain('SYNTHETIC: FOOTBAG_STATSD_POLL');
  });

  // Defect caught: the shipped bound is not 30 seconds, so a slow agent start
  // fails a healthy deploy, or a dead input holds the deploy far longer.
  it('reads for 30 seconds, one second apart, when no seam is set', () => {
    const res = runTail('prune_db_copies() { :; }', { STATSD: '' });
    expect(res.stderr).toMatch(/ ERROR nothing listens on UDP 8125 after 30s/);
    expect(res.log.match(/^ss -Hulpn/gm)?.length, res.log).toBe(31);
    expect(res.log.match(/^pause 1$/gm)?.length, res.log).toBe(30);
  });

  it('takes no reading where the monitor timer is not enabled', () => {
    const res = runTail('prune_db_copies() { :; }', { MONITOR_ENABLED: '0' });
    expect(res.log).not.toMatch(/start footbag-container-monitor/);
  });

  // Defect caught: a deploy that had already succeeded reported as failed
  // because tidying up afterwards did not finish.
  it('warns and carries on when pruning fails', () => {
    const res = runTail('prune_db_copies() { return 1; }');

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('TAIL_DONE');
    // Marked, so the caller lists it in the deploy's closing report rather than
    // leaving it as one line in the middle of the host half's output.
    expect(res.stderr).toMatch(/^---FOOTBAG-PROBLEM--- WARN pruning old database copies did not complete/m);
  });

  // The remote half calls a function only the helper defines, so the sender
  // has to put the helper ahead of the body on the stream.
  it('is shipped ahead of the remote half by the code deploy', () => {
    const sender = readFileSync(join(process.cwd(), 'scripts/deploy-code.sh'), 'utf8');
    expect(sender).toContain('PRUNE_LIB="${SCRIPT_DIR}/internal/prune-db-copies.sh"');
    expect(sender).toMatch(/cat (?:"\$[A-Z_]+" )*"\$PRUNE_LIB" (?:"\$[A-Z_]+" )*"\$REMOTE_HALF"/);
    // And the report library the half and the helper report through goes first.
    expect(sender).toMatch(/cat "\$REMOTE_REPORT_LIB" (?:"\$[A-Z_]+" )*"\$REMOTE_HALF"/);
    expect(sender).toContain('REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"');
  });
});
