/**
 * Whether a database's migration ledger covers the release about to run on it.
 *
 * A code-only deploy promotes new code without touching the database. If that
 * code expects a migration the database has never had, the first request to
 * read the new column fails, on production, with nothing having warned. The
 * deploy therefore reads the host's ledger before it promotes anything and
 * refuses a release carrying a migration the ledger does not record, or records
 * with other bytes, and refuses a ledger it cannot read. A restore reports the
 * same gap for the snapshot it puts back.
 *
 * The two helpers are driven directly against a real SQLite file and a real
 * directory of migration files; the wiring into the deploy is pinned by where
 * the remote half calls them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const LIST_LIB = join(process.cwd(), 'scripts/lib/release-migrations.sh');
const LEDGER_LIB = join(process.cwd(), 'scripts/lib/release-ledger-remote.sh');

let dir: string;
let db: string;

beforeEach(() => {
  dir = createScratchDir('releaseledger');
  db = join(dir, 'footbag.db');
});

afterEach(() => {
  removeScratch(dir);
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A database whose ledger records exactly these rows; the table is this file's own. */
function ledger(rows: Array<[string, string]>): void {
  const h = new BetterSqlite3(db);
  h.exec('CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL, applied_by TEXT)');
  const ins = h.prepare("INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES (?, ?, '2030-01-01T00:00:00Z')");
  for (const [name, sum] of rows) ins.run(name, sum);
  h.close();
}

function gaps(list: string, exempt = ''): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-c', `source ${JSON.stringify(LEDGER_LIB)}; release_ledger_gaps "$1" "$2" "$3"`, 'x', db, list, exempt], {
    encoding: 'utf8', ...SPAWN_GUARD,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('the committed migrations a release carries', () => {
  it('lists each committed migration with the checksum of its bytes, in filename order', () => {
    // Defect caught: a list the ledger cannot be compared with, or one that
    // misses a file, so a migration the code needs is never looked for.
    mkdirSync(join(dir, 'database', 'migrations'), { recursive: true });
    const second = 'ALTER TABLE b ADD COLUMN y TEXT;\n';
    const first = 'ALTER TABLE a ADD COLUMN x TEXT;\n';
    writeFileSync(join(dir, 'database', 'migrations', '0002_second.sql'), second);
    writeFileSync(join(dir, 'database', 'migrations', '0001_first.sql'), first);
    writeFileSync(join(dir, 'database', 'migrations', 'README.md'), 'not a migration');
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(LIST_LIB)}; release_migrations_list "$1"`, 'x', dir], {
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`0001_first.sql ${sha(first)}\n0002_second.sql ${sha(second)}\n`);
  });

  it('lists nothing when the tree carries no migration', () => {
    mkdirSync(join(dir, 'database', 'migrations'), { recursive: true });
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(LIST_LIB)}; release_migrations_list "$1"`, 'x', dir], {
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

describe('the ledger against the release', () => {
  const A = `0001_a.sql ${'a'.repeat(64)}`;
  const B = `0002_b.sql ${'b'.repeat(64)}`;

  it('reports nothing when the ledger records every release migration with its bytes', () => {
    ledger([['0001_a.sql', 'a'.repeat(64)], ['0002_b.sql', 'b'.repeat(64)]]);
    const r = gaps(`${A}\n${B}`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('names a release migration the ledger does not record', () => {
    // Defect caught: new code promoted onto a database missing the migration
    // it reads, so its first query fails on production.
    ledger([['0001_a.sql', 'a'.repeat(64)]]);
    const r = gaps(`${A}\n${B}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('missing 0002_b.sql\n');
  });

  it('names a migration recorded with other bytes than the release carries', () => {
    // Defect caught: a migration edited after it ran, so the database no
    // longer matches the file that claims to describe it.
    ledger([['0001_a.sql', 'c'.repeat(64)], ['0002_b.sql', 'b'.repeat(64)]]);
    const r = gaps(`${A}\n${B}`);
    expect(r.stdout).toBe('changed 0001_a.sql\n');
  });

  it('leaves out the migration the caller is about to apply', () => {
    ledger([['0001_a.sql', 'a'.repeat(64)]]);
    const r = gaps(`${A}\n${B}`, '0002_b.sql');
    expect(r.stdout).toBe('');
  });

  it('fails distinctly when the ledger cannot be read, never reporting no gaps', () => {
    // Defect caught: an unreadable ledger, or a database with none, read as
    // "every migration applied", which waves the deploy through.
    writeFileSync(db, 'this is not a database');
    const r = gaps(A);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toBe('');
  });

  it('reads nothing when the release carries no migration', () => {
    const r = gaps('');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

describe('the code deploy checks the ledger before it promotes anything', () => {
  it('sends the release list and the helper, and refuses on production before the promotion', () => {
    // Defect caught: the check written after the promotion, so the new code is
    // live by the time the gap is reported; or the helper never sent, so the
    // call fails and is read as no gaps.
    const sender = readFileSync(join(process.cwd(), 'scripts/deploy-code.sh'), 'utf8');
    expect(sender).toMatch(/release_migrations_list "\$REPO_ROOT"/);
    expect(sender).toMatch(/printf 'RELEASE_MIGRATIONS=%q\\n'/);
    expect(sender).toMatch(/cat [^\n]*"\$RELEASE_LEDGER_LIB"[^\n]*"\$REMOTE_HALF"/);
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const call = remote.indexOf('release_ledger_gaps ');
    const promote = remote.indexOf('echo "== Promoting release');
    expect(call, 'the remote half never calls the ledger check').toBeGreaterThan(-1);
    expect(call).toBeLessThan(promote);
  });
});
