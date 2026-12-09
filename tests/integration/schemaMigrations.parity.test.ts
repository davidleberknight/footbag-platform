/**
 * A committed migration and `database/schema.sql` describe the same database.
 *
 * Two files have to agree once go-live has happened. `schema.sql` is what every
 * fresh build is made from, and a migration file is the only way a schema change
 * reaches the one database that is never rebuilt. Write one without the other and
 * production diverges from every other environment silently: nothing asserts the
 * running schema at boot, so the first symptom is a query failing against a column
 * that exists in one place and not the other.
 *
 * The check: apply a migration to a database built from `schema.sql`, one statement at
 * a time, and require the schema to be unchanged afterwards. A statement already folded
 * into `schema.sql` either errors on the duplicate or is a pure data change, and both
 * leave the schema identical. One that was never folded in applies cleanly and changes
 * it, which fails, even when an earlier statement in the same file was folded in.
 *
 * An error counts as "already present" only when it is SQLite refusing a duplicate
 * column or an existing object. Any other error is a migration that cannot run at
 * all, and fails here rather than first on the migrating deploy.
 *
 * The check is proved on SQL written here, one statement already in the schema and one
 * deliberately absent from it, before it is turned on the committed directory. Nothing
 * is written into the repository to do that: the fixtures are strings, and the
 * databases they build are temporary.
 *
 * The migration is applied the way the migrating deploy applies it on the host: piped
 * into the pinned `sqlite3` command-line shell with `-safe`, inside `.bail on` and one
 * BEGIN/COMMIT. The application's own driver accepts statements that shell refuses
 * (attaching another database, for one), so a check run through the driver could pass
 * a migration the deploy then fails on production.
 *
 * Before go-live the directory is empty by design: the whole database is replaced on
 * every deploy, so the schema is whatever `schema.sql` says and a migration file has
 * nothing to do. The emptiness is asserted so that vacuum is deliberate rather than a
 * silent hole.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import BetterSqlite3 from 'better-sqlite3';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

/** The sqlite3 version every host, workstation and CI runner is pinned to. */
const PINNED_SQLITE = (readFileSync(join(process.cwd(), 'ops/tool-versions.env'), 'utf8')
  .match(/^SQLITE_VERSION=(\S+)$/m) ?? [])[1];

const SCHEMA = join(process.cwd(), 'database/schema.sql');
/** Read once: every build below applies the same text. */
const SCHEMA_SQL = readFileSync(SCHEMA, 'utf8');
const MIGRATIONS_DIR = join(process.cwd(), 'database/migrations');

function migrationFiles(): string[] {
  if (!existsSync(MIGRATIONS_DIR)) return [];
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
}

let workDir: string;
let counter = 0;

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-migration-parity-'));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** The whole schema as SQLite itself reports it, which is what must not move. */
function schemaFingerprint(db: BetterSqlite3.Database): string {
  const rows = db.prepare(
    'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name',
  ).all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  return rows.map((r) => `${r.type}|${r.name}|${r.tbl_name}|${r.sql ?? ''}`).join('\n');
}

/**
 * The migration's statements, split by the same module the additivity gate and
 * the migrating deploy use, so a trigger body's inner semicolons stay inside it.
 */
function splitStatements(sql: string): string[] {
  const split = spawnSync('python3', ['-I', '-c', [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'scripts/lib'))})`,
    'import sql_statements',
    'statements, _ = sql_statements.split(sys.stdin.read())',
    'print(json.dumps([s.text for s in statements if s.text]))',
  ].join('\n')], { input: sql, encoding: 'utf8', ...SPAWN_GUARD });
  if (split.error) throw split.error;
  if (split.status !== 0) throw new Error(`splitting the migration failed: ${split.stderr.trim()}`);
  return JSON.parse(split.stdout) as string[];
}

/**
 * Builds a database from the committed schema, applies the migration to it
 * through the pinned sqlite3 shell exactly as the migrating deploy does, and
 * reports whether the schema moved. SQLite refusing a duplicate column or table
 * means the change is already there, which is the passing case, and is not
 * asserted, because a data-only migration succeeds instead and both outcomes are
 * correct; the fingerprint decides. Any other error throws.
 */
function schemaMovedBy(sql: string): boolean {
  counter += 1;
  const path = join(workDir, `parity-${counter}.db`);
  let before: string;
  const build = new BetterSqlite3(path);
  try {
    // The schema commits each of its ~460 statements separately, so the default
    // durability costs a disk flush per statement.
    build.pragma('synchronous = OFF');
    build.exec(SCHEMA_SQL);
    before = schemaFingerprint(build);
  } finally {
    build.close();
  }
  // Each statement is applied on its own, so a duplicate refused early cannot
  // roll back, and hide, a later statement the schema file lacks.
  for (const statement of splitStatements(sql)) {
    const applied = spawnSync('sqlite3', ['-safe', path], {
      input: `.bail on\nBEGIN;\n${statement};\nCOMMIT;\n`, encoding: 'utf8', ...SPAWN_GUARD,
    });
    if (applied.error) throw applied.error;
    if (applied.status !== 0) {
      // Only SQLite's refusal of a duplicate means "already folded in"; any other
      // error is a migration that cannot run at all, which is not parity.
      const message = (applied.stderr || `sqlite3 exited ${applied.status}`).trim();
      if (!/duplicate column name|already exists/i.test(message)) {
        throw new Error(`the migration does not apply to a database built from schema.sql: ${message}`);
      }
    }
  }
  const after = new BetterSqlite3(path, { readonly: true });
  try {
    return schemaFingerprint(after) !== before;
  } finally {
    after.close();
  }
}

describe('the schema-parity check itself', () => {
  it('runs on the pinned sqlite3 shell, the one the migrating deploy uses', () => {
    // Defect caught: a parity pass earned on another sqlite3 build, whose
    // parser or safe mode differs from the one production migrates with.
    const version = spawnSync('sqlite3', ['--version'], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(PINNED_SQLITE, 'SQLITE_VERSION in the version list').toMatch(/^\d+\.\d+\.\d+$/);
    expect(version.stdout.split(' ')[0]).toBe(PINNED_SQLITE);
  });

  it('fails a migration the deploy\'s safe shell refuses, though the driver would run it', () => {
    // Defect caught: a migration attaching another database passes a check run
    // through the application's driver, then fails on production's migrating
    // deploy, which applies it under the shell's safe mode.
    expect(() => schemaMovedBy("ATTACH DATABASE ':memory:' AS side;")).toThrow(/does not apply/);
  });

  it('sees no movement from a change the schema already carries', () => {
    // `data_origin` is in the committed schema, so a migration adding it is the
    // shape every correctly authored migration has: already folded in.
    expect(schemaMovedBy(
      "ALTER TABLE audit_entries ADD COLUMN data_origin TEXT NOT NULL DEFAULT 'unknown';",
    )).toBe(false);
  });

  it('sees movement from a change the schema does not carry', () => {
    // The failure this whole check exists to catch: a migration written without
    // the matching edit to the schema file.
    expect(schemaMovedBy(
      'ALTER TABLE members ADD COLUMN never_in_the_schema_file TEXT;',
    )).toBe(true);
  });

  it('fails a migration that cannot run at all, rather than reading it as already folded in', () => {
    // Defect caught: a syntax error, or a statement naming a table that does
    // not exist, swallowed like a duplicate, so a migration that would fail on
    // production passed as matching the schema.
    expect(() => schemaMovedBy('ALTER TABLE no_such_table ADD COLUMN x TEXT;')).toThrow(/does not apply/);
    expect(() => schemaMovedBy('ALTR TABLE members ADD COLUMN x TEXT;')).toThrow(/does not apply/);
  });

  it('sees movement from a migration only partly folded into the schema', () => {
    // Defect caught: the first statement is already in schema.sql, so applying
    // the file whole stops at its duplicate and rolls back, and the second
    // statement, which the schema file lacks, is never applied or compared. The
    // check passes while production gains a column no fresh build has.
    expect(schemaMovedBy([
      "ALTER TABLE audit_entries ADD COLUMN data_origin TEXT NOT NULL DEFAULT 'unknown';",
      'ALTER TABLE members ADD COLUMN never_in_the_schema_file TEXT;',
    ].join('\n'))).toBe(true);
  });

  it('sees no movement from a migration that only touches data', () => {
    expect(schemaMovedBy(
      "UPDATE members SET display_name = display_name WHERE 1 = 0;",
    )).toBe(false);
  });
});

describe('committed migrations against the committed schema', () => {
  it('has no migration files before go-live', () => {
    // Stated as an expectation rather than left implicit. When the first real
    // migration lands this fails, and the per-file check below takes over as the
    // thing doing the work; that is the moment to delete this case.
    expect(migrationFiles()).toEqual([]);
  });

  it.each(migrationFiles())('%s leaves a schema.sql database unchanged', (filename) => {
    expect(schemaMovedBy(readFileSync(join(MIGRATIONS_DIR, filename), 'utf8'))).toBe(false);
  });
});
