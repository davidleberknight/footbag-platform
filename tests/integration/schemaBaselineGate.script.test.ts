/**
 * The gate that holds schema changes after go-live to numbered migrations.
 *
 * Once production is live, its database changes only by migration, so the
 * frozen baseline (the schema production was built from) with every migration
 * applied in order must build the schema schema.sql describes. A schema.sql
 * change with no migration, or a migration with no schema.sql change, is
 * refused. Before go-live there is no baseline and the gate passes, since every
 * database is then rebuilt from schema.sql.
 *
 * Every case runs the real gate inside a throwaway repository whose schema is
 * this repository's own, so the comparison is exercised on the real tables. The
 * last case runs it against this repository.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const REPO_ROOT = process.cwd();
const GATE = join(REPO_ROOT, 'scripts/ci/check_schema_baseline.sh');
const SCHEMA = readFileSync(join(REPO_ROOT, 'database/schema.sql'), 'utf8');
const HAS_SQLITE = requireToolInCI('sqlite3');

interface Fixture { baseline?: string; schema?: string; migrations?: Record<string, string> }

function inFixtureRepo(f: Fixture): { exitCode: number; stdout: string; stderr: string } {
  const root = createScratchDir('schema-baseline');
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true });
    writeFileSync(join(root, 'database', 'schema.sql'), f.schema ?? SCHEMA);
    if (f.baseline !== undefined) writeFileSync(join(root, 'database', 'baseline-schema.sql'), f.baseline);
    for (const [name, sql] of Object.entries(f.migrations ?? {})) {
      writeFileSync(join(root, 'database', 'migrations', name), sql);
    }
    const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ADD_COLUMN = 'ALTER TABLE members ADD COLUMN nickname TEXT;\n';
const ADD_INDEX = 'CREATE INDEX idx_members_nickname ON members (nickname);\n';

describe('the schema baseline gate', () => {
  // Defect caught: the gate demands migrations before go-live, when every
  // database is rebuilt from schema.sql and a migration is wrong.
  it('passes with no frozen baseline, whatever schema.sql holds', () => {
    const res = inFixtureRepo({ schema: `${SCHEMA}\nCREATE TABLE extra (id TEXT);\n` });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('no frozen baseline');
  });

  // Defect caught: a schema change that came with its migration is refused,
  // so no schema change can ever reach a live production; or the comparison
  // reads text, so an added column never matches one written in CREATE TABLE.
  it.skipIf(!HAS_SQLITE)('passes when the migrations bring the baseline to schema.sql', () => {
    expect(inFixtureRepo({ baseline: SCHEMA }).exitCode, 'no change yet').toBe(0);
    const withColumn = SCHEMA.replace(/CREATE TABLE members \(\n/, 'CREATE TABLE members (\n  nickname TEXT,\n');
    expect(withColumn, 'the members table was found').not.toBe(SCHEMA);
    const res = inFixtureRepo({
      baseline: SCHEMA,
      schema: `${withColumn}\n${ADD_INDEX}`,
      migrations: { '0001_add_member_nickname.sql': `${ADD_COLUMN}${ADD_INDEX}` },
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('baseline + 1 migration(s) build database/schema.sql');
  });

  // Defect caught: production's schema changed in schema.sql alone, so a
  // code-only deploy ships code for a column the live database lacks.
  it.skipIf(!HAS_SQLITE)('refuses a schema.sql change with no migration, naming it', () => {
    const res = inFixtureRepo({ baseline: SCHEMA, schema: `${SCHEMA}\n${ADD_INDEX.replace('nickname)', 'id)')}` });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/^ {2}\+index\|members\|idx_members_nickname\|/m);
    expect(res.stderr).toContain('does not build the schema');
  });

  // Defect caught: a migration that schema.sql never records, so a database
  // built fresh from schema.sql differs from production's.
  it.skipIf(!HAS_SQLITE)('refuses a migration with no schema.sql change', () => {
    const res = inFixtureRepo({ baseline: SCHEMA, migrations: { '0001_add_member_nickname.sql': ADD_COLUMN } });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/^ {2}-table\|members\|nickname\|TEXT\|/m);
  });

  // Defect caught: a change only a column's default, primary key or foreign
  // key carries reaches schema.sql alone, and the comparison, reading names,
  // calls the two schemas equal.
  it.skipIf(!HAS_SQLITE)('refuses a schema.sql change to a default, a primary key or a foreign key alone', () => {
    const BASE = 'CREATE TABLE a (id TEXT PRIMARY KEY);\nCREATE TABLE b (id TEXT, a_id TEXT REFERENCES a(id), n INTEGER DEFAULT 0);\n';
    for (const [label, changed, said] of [
      ['a default', BASE.replace('DEFAULT 0', 'DEFAULT 1'), /\+table\|b\|n\|INTEGER\|0\|1\|0/],
      ['a primary key', BASE.replace('CREATE TABLE b (id TEXT,', 'CREATE TABLE b (id TEXT PRIMARY KEY,'), /\+table\|b\|id\|TEXT\|0\|\|1/],
      ['a foreign key action', BASE.replace('REFERENCES a(id)', 'REFERENCES a(id) ON DELETE CASCADE'), /\+fk\|b\|a_id\|a\|id\|NO ACTION\|CASCADE/],
    ] as const) {
      const res = inFixtureRepo({ baseline: BASE, schema: changed });
      expect(res.exitCode, label).toBe(1);
      expect(res.stderr, label).toMatch(said);
    }
  });

  // Defect caught: a migration that fails to apply is skipped, so the replay
  // passes on a schema production can never reach.
  it.skipIf(!HAS_SQLITE)('refuses a migration that does not apply, naming the file', () => {
    const res = inFixtureRepo({ baseline: SCHEMA, migrations: { '0001_broken.sql': 'ALTER TABLE no_such_table ADD COLUMN x TEXT;\n' } });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('database/migrations/0001_broken.sql did not apply');
  });

  // Defect caught: a migration file carrying a sqlite3 shell command runs that
  // command on the machine of whoever checks it.
  it.skipIf(!HAS_SQLITE)('refuses a migration that asks the sqlite3 shell to run a program, running nothing', () => {
    const dir = createScratchDir('schema-baseline-shell');
    try {
      const ran = join(dir, 'ran');
      const res = inFixtureRepo({ baseline: SCHEMA, migrations: { '0001_shell.sql': `.shell touch '${ran}'\n` } });
      expect(existsSync(ran)).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('database/migrations/0001_shell.sql did not apply');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes against this repository', () => {
    const res = spawnSync('bash', [GATE], { cwd: REPO_ROOT, encoding: 'utf8', ...SPAWN_GUARD });
    expect(res.status, res.stderr).toBe(0);
  });
});
