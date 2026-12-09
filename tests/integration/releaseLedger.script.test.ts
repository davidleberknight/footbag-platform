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

/** A throwaway repository; each commit writes the named migration files. */
function repo(): { root: string; commit: (files: Record<string, string>, branch?: string) => void } {
  const root = join(dir, 'repo');
  mkdirSync(join(root, 'database', 'migrations'), { recursive: true });
  const git = (args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
  };
  git(['init', '-q', '-b', 'main']);
  return {
    root,
    commit: (files, branch) => {
      if (branch) git(['checkout', '-q', '-B', branch]);
      for (const [name, text] of Object.entries(files)) writeFileSync(join(root, 'database', 'migrations', name), text);
      git(['add', '-A']);
      git(['commit', '-q', '-m', 'm']);
      if (branch) git(['checkout', '-q', 'main']);
    },
  };
}

function history(root: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-c', `source ${JSON.stringify(LIST_LIB)}; release_migration_history "$1"`, 'x', root], {
    encoding: 'utf8', ...SPAWN_GUARD,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('the migration history a production deploy sends', () => {
  it('marks a file contraction when any commit on any branch gave it the declaration', () => {
    // Defect caught: a contraction committed on a branch the release was not
    // cut from, or declared in a later edit, read as additive, so an older
    // release is waved onto a database that no longer has what it reads.
    const r = repo();
    r.commit({ '0001_add_x.sql': 'ALTER TABLE a ADD COLUMN x TEXT;\n' });
    r.commit({ '0002_drop_y.sql': 'ALTER TABLE a DROP COLUMN y;\n' });
    r.commit({ '0002_drop_y.sql': '-- CONTRACTION: y is read by nothing since the release before\nALTER TABLE a DROP COLUMN y;\n' });
    r.commit({ '0003_drop_z.sql': '-- CONTRACTION: z retired\nALTER TABLE a DROP COLUMN z;\n' }, 'later');
    const h = history(r.root);
    expect(h.status, h.stderr).toBe(0);
    expect(h.stdout).toBe('0001_add_x.sql additive\n0002_drop_y.sql contraction\n0003_drop_z.sql contraction\n');
  });

  it('fails when the checkout holds no history to read', () => {
    // Defect caught: a tree with no git history sends an empty history, and
    // the host then cannot tell a contraction from an additive migration.
    mkdirSync(join(dir, 'bare'), { recursive: true });
    const h = history(join(dir, 'bare'));
    expect(h.status).not.toBe(0);
  });
});

describe('the ledger against a release older than the database', () => {
  const HISTORY = '0001_a.sql additive\n0002_b.sql additive\n0003_c.sql contraction\n';
  const ahead = (list: string) => {
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(LEDGER_LIB)}; release_ledger_ahead "$1" "$2" "$3"`, 'x', db, list, HISTORY], {
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const rows: Array<[string, string]> = [
    ['0001_a.sql', 'a'.repeat(64)], ['0002_b.sql', 'b'.repeat(64)], ['0003_c.sql', 'c'.repeat(64)],
    ['0004_d.sql', 'd'.repeat(64)], ['probe_one_off.sql', 'e'.repeat(64)],
  ];

  it('names each contraction and each migration of unknown history the release lacks, and passes additive ones', () => {
    // Defect caught: code from before a contraction promoted onto the database
    // it changed, so its first read of the removed column fails on production;
    // or a migration the checkout knows nothing of taken to be safe.
    ledger(rows);
    const r = ahead(`0001_a.sql ${'a'.repeat(64)}`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('contraction 0003_c.sql\nunknown 0004_d.sql\n');
  });

  it('names nothing for a release that carries every numbered migration the ledger holds', () => {
    ledger(rows);
    const all = rows.slice(0, 4).map(([n, s]) => `${n} ${s}`).join('\n');
    const r = ahead(all);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });

  /** The remote half's own older-release step, run against this file's ledger on a stand-in production host. */
  function hostStep(list: string, accept: string): { status: number; stdout: string; stderr: string } {
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const start = remote.indexOf('# On production, the other direction');
    const end = remote.indexOf('  unset _ra_dir _ra_rc _ra_ahead\nfi\n');
    expect(start, 'the older-release step not found').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const envFile = join(dir, 'env');
    writeFileSync(envFile, `FOOTBAG_ENV=production\nFOOTBAG_DB_DIR=${dir}\n`);
    const readEnv = remote.match(/^read_env\(\) \{\n[\s\S]*?^\}$/m)![0];
    const script = [
      'set -euo pipefail', `source ${JSON.stringify(LEDGER_LIB)}`, `ENV_PATH=${JSON.stringify(envFile)}`, readEnv,
      remote.slice(start, end), '  unset _ra_dir _ra_rc _ra_ahead', 'fi', 'echo STEP_PASSED',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8', env: { ...process.env, RELEASE_MIGRATIONS: list, MIGRATION_HISTORY: HISTORY, ACCEPT_OLDER_RELEASE: accept }, ...SPAWN_GUARD,
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  it('refuses a release older than a contraction before anything is promoted, and lets it through only as declared', () => {
    // Defect caught: an older release promoted onto the database a
    // contraction changed, or an emergency rollback refused with no way to
    // declare it, or a declared one shipped with nothing said of what it lacks.
    ledger(rows);
    const lacking = `0001_a.sql ${'a'.repeat(64)}`;
    const refused = hostStep(lacking, '0');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/contraction 0003_c\.sql[\s\S]*unknown 0004_d\.sql[\s\S]*Nothing was promoted/);
    expect(refused.stdout).not.toContain('STEP_PASSED');

    const declared = hostStep(lacking, '1');
    expect(declared.status, declared.stderr).toBe(0);
    expect(declared.stdout).toMatch(/^---FOOTBAG-RELEASE--- OLDER contraction 0003_c\.sql unknown 0004_d\.sql$/m);

    const current = hostStep(rows.slice(0, 4).map(([n, s]) => `${n} ${s}`).join('\n'), '0');
    expect(current.status, current.stderr).toBe(0);
    expect(current.stdout).not.toContain('FOOTBAG-RELEASE');
  });

  it('fails distinctly when the ledger cannot be read', () => {
    // Defect caught: an unreadable ledger read as "nothing ahead".
    writeFileSync(db, 'this is not a database');
    const r = ahead('');
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
  });
});

describe('the code deploy checks the ledger before it promotes anything', () => {
  it('sends the history and the declaration, and judges a release older than the database before the promotion', () => {
    // Defect caught: the check after the promotion, so the older code is live
    // before it is refused; or the history never sent, so every migration the
    // release lacks reads as unknown, or the declaration never reaching the host.
    const sender = readFileSync(join(process.cwd(), 'scripts/deploy-code.sh'), 'utf8');
    expect(sender).toMatch(/MIGRATION_HISTORY="\$\(release_migration_history "\$REPO_ROOT"\)"/);
    expect(sender).toMatch(/printf 'MIGRATION_HISTORY=%q\\n'/);
    expect(sender).toMatch(/printf 'ACCEPT_OLDER_RELEASE=%q\\n'/);
    const remote = readFileSync(join(process.cwd(), 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const call = remote.indexOf('release_ledger_ahead ');
    expect(call, 'the remote half never judges an older release').toBeGreaterThan(-1);
    expect(call).toBeLessThan(remote.indexOf('echo "== Promoting release'));
  });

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
