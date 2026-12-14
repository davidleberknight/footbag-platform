/**
 * scripts/internal/reconcile-host-config-remote.sh -- putting a host's runtime
 * configuration back to the defaults the schema seeds.
 *
 * Runtime configuration lives in the database, so a rebuild-and-replace deploy
 * carries whatever rows the workstation database held. A value meant only for a
 * developer's machine therefore reaches a host silently: nothing fails, nothing
 * logs, and the host behaves differently from every document describing it.
 *
 * What these pin: a value already at its seeded default is left alone and no row
 * is written; a value that differs is reported and, on apply, corrected by
 * appending rather than editing, because the table is append-only and the
 * history of the change is the record; the restored value comes from the
 * database's own seed row rather than a constant in the script, so the two
 * cannot drift; a key with no seed row is refused rather than guessed at; and a
 * status read never writes.
 *
 * The root-side body takes its inputs as shell variables and operates on a
 * SQLite file, so it runs here directly against a temporary database built from
 * the real schema. The workstation half, scripts/reconcile-host-config.sh, is
 * driven end to end at the bottom of this file through a stand-in ssh client
 * that runs the real body, so its refusals and its report are seen against a
 * real write.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { pauseLeverHarness, type LeverHarness } from '../fixtures/pauseLeverHarness';
import { createScratchDir } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { insertMember, insertSystemConfig } from '../fixtures/factories';

const REMOTE_HALF = join(process.cwd(), 'scripts/internal/reconcile-host-config-remote.sh');
const SCHEMA = join(process.cwd(), 'database/schema.sql');
const KEY = 'outbox_poll_interval_seconds';

let workDir: string;
let dbFile: string;

interface RunResult { exitCode: number; stdout: string; stderr: string }

/** The libraries the wrapper sends ahead of the body, in its order. */
const REMOTE_LIBS = ['scripts/lib/closing-report-remote.sh', 'scripts/lib/host-db-lock-remote.sh']
  .map((p) => join(process.cwd(), p));
const lockFile = (): string => join(workDir, 'db-operation.lock');

function run(env: Record<string, string>): RunResult {
  // Sourced in one shell, as the host's bash runs the stream the wrapper sends.
  const res = spawnSync('bash', ['-c', 'source "$1"; source "$2"; source "$3"', 'bash', ...REMOTE_LIBS, REMOTE_HALF], {
    env: { ...process.env, DB_FILE: dbFile, KEYS: KEY, HOST_DB_LOCK_FILE: lockFile(), ...env },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Layers a later-effective row, the way the local builder used to. */
function overrideTo(value: string): void {
  withDb((db) => insertSystemConfig(db, {
    id: `cfg_test_${value}`,
    created_at: new Date().toISOString(),
    config_key: KEY,
    value_json: value,
    reason_text: 'a developer-only override',
  }));
}

function effectiveValue(): string | undefined {
  return withDb((db) => (db.prepare(
    'SELECT value_json FROM system_config_current WHERE config_key = ?',
  ).get(KEY) as { value_json: string } | undefined)?.value_json);
}

function rowCount(): number {
  return withDb((db) => (db.prepare(
    'SELECT COUNT(*) AS n FROM system_config WHERE config_key = ?',
  ).get(KEY) as { n: number }).n);
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-cfgfix-'));
  dbFile = join(workDir, 'footbag.db');
  const db = new BetterSqlite3(dbFile);
  // The schema commits each of its ~460 statements separately, so the default
  // durability costs a disk flush per statement and seconds per test. A
  // throwaway fixture has nothing to survive, and the on-disk layout the script
  // reads is unchanged.
  db.pragma('synchronous = OFF');
  db.exec(readFileSync(SCHEMA, 'utf8'));
  db.close();
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('reading the host configuration', () => {
  it('reports a value already at its seeded default and writes nothing', () => {
    const before = rowCount();
    const res = run({ ACTION: 'status' });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(new RegExp(`CONFIG_OK=${KEY}`));
    expect(res.stdout).toMatch(/CONFIG_DRIFT_FOUND=0/);
    expect(rowCount()).toBe(before);
  });

  it('reports a value that differs, and still writes nothing', () => {
    overrideTo('2');
    const before = rowCount();
    const res = run({ ACTION: 'status' });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/CONFIG_DRIFT_FOUND=1/);
    expect(res.stdout).toMatch(/current=2/);
    expect(res.stdout).toMatch(/seeded=30/);
    // A status read that wrote would make the diagnosis change the thing being
    // diagnosed.
    expect(rowCount()).toBe(before);
    expect(effectiveValue()).toBe('2');
  });

  it('refuses a key the schema never seeded rather than inventing a default', () => {
    const res = run({ ACTION: 'apply', KEYS: 'not_a_real_config_key', REASON: 'x' });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toMatch(/no seeded row/);
  });
});

describe('restoring the host configuration', () => {
  it('puts the value back by appending, leaving the override on the record', () => {
    overrideTo('2');
    expect(effectiveValue()).toBe('2');
    const before = rowCount();

    const res = run({ ACTION: 'apply', REASON: 'shipped from a workstation build' });
    expect(res.exitCode).toBe(0);
    expect(effectiveValue()).toBe('30');
    // Appended, not edited: the table is append-only and the history of what the
    // host was doing is the thing worth keeping.
    expect(rowCount()).toBe(before + 1);
    expect(res.stdout).toMatch(/CONFIG_RESTORED=outbox_poll_interval_seconds value=30/);
  });

  it('records the reason verbatim on the row it writes', () => {
    overrideTo('2');
    run({ ACTION: 'apply', REASON: "operator's correction after a rebuild deploy" });
    // ordering-is-the-contract: system_config is unique on (config_key,
    // effective_start_at), so for one key the ordering column cannot tie. A
    // second write landing in the same instant fails that constraint loudly
    // rather than leaving two rows a reader has to choose between.
    const reason = withDb((db) => (db.prepare(`
      SELECT reason_text FROM system_config WHERE config_key = ?
      ORDER BY effective_start_at DESC LIMIT 1
    `).get(KEY) as { reason_text: string }).reason_text);
    // An apostrophe must survive rather than breaking the insert: this is
    // written in prose, in a hurry, after something went wrong.
    expect(reason).toBe("operator's correction after a rebuild deploy");
  });

  it('refuses an actor that is not an admin member, and writes nothing for any key', () => {
    // Defect caught: the insert runs with foreign keys off, so a mistyped
    // member id lands as a dangling author on the append-only table, which can
    // never shed it, and every later migrating deploy then fails its
    // foreign-key check. A member who is not an admin may not author
    // configuration either. The quoted id proves the actor is quoted rather
    // than spliced into the check, which would otherwise match every member.
    // Two drifted keys prove the refusal comes before the first write, not
    // part way through.
    const second = 'outbox_batch_limit';
    withDb((db) => {
      insertMember(db, { id: 'mem-admin-1', is_admin: 1 });
      insertMember(db, { id: 'mem-ordinary-2', is_admin: 0 });
      insertSystemConfig(db, {
        id: 'cfg_test_second',
        created_at: new Date().toISOString(),
        config_key: second,
        value_json: '99',
        reason_text: 'a developer-only override',
      });
    });
    overrideTo('2');
    const total = () => withDb((db) => (db.prepare(
      'SELECT COUNT(*) AS n FROM system_config',
    ).get() as { n: number }).n);
    const before = total();
    for (const actor of ['mem-typo-does-not-exist', 'mem-ordinary-2', "x' OR '1'='1"]) {
      const res = run({ ACTION: 'apply', KEYS: `${KEY} ${second}`, REASON: 'r', ACTOR: actor });
      expect(res.exitCode, actor).not.toBe(0);
      expect(res.stdout, actor).not.toMatch(/CONFIG_RESTORED=/);
      expect(total(), actor).toBe(before);
    }
    expect(effectiveValue()).toBe('2');
    // The same guard lets the admin through, so it is not refusing everything.
    const ok = run({ ACTION: 'apply', KEYS: `${KEY} ${second}`, REASON: 'r', ACTOR: 'mem-admin-1' });
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/CONFIG_ROWS_WRITTEN=2/);
    expect(effectiveValue()).toBe('30');
  });

  // Defect caught: a configuration row written while a restore or deploy holds
  // the host lands in the database that operation is about to replace, or in
  // one it has only half put in place.
  it('writes nothing while another database operation holds the host, and reads freely', async () => {
    overrideTo('2');
    writeFileSync(lockFile(), 'database restore, process 4242, started 2026-12-08T10:00:00Z\n');
    const holder = spawn('flock', ['-n', '--no-fork', lockFile(), '-c', 'echo held; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once('data', () => resolve());
        holder.once('exit', (code) => reject(new Error(`the holder ended (${code}) before taking the lock`)));
      });
      const before = rowCount();
      const apply = run({ ACTION: 'apply', REASON: 'r' });
      expect(apply.exitCode).toBe(1);
      expect(apply.stderr).toContain('another database operation is running on this host (database restore, process 4242');
      expect(rowCount()).toBe(before);
      expect(effectiveValue()).toBe('2');

      const status = run({ ACTION: 'status' });
      expect(status.exitCode, status.stderr).toBe(0);
      expect(status.stdout).toContain(`CONFIG_DRIFT=${KEY}`);
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('writes nothing when every value already matches', () => {
    const before = rowCount();
    const res = run({ ACTION: 'apply', REASON: 'routine check' });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/CONFIG_ROWS_WRITTEN=0/);
    // Re-running during an incident, which is exactly what a worried operator
    // does, must not litter the permanent record.
    expect(rowCount()).toBe(before);
  });

  it('takes the restored value from the database rather than from the script', () => {
    // The seeded row is the default of record. A constant in the script would be
    // a second source of truth, and nothing would catch the two drifting apart.
    expect(readFileSync(REMOTE_HALF, 'utf8')).not.toMatch(/\b30\b/);
    overrideTo('2');
    run({ ACTION: 'apply', REASON: 'x' });
    expect(effectiveValue()).toBe('30');
  });
});

describe.skipIf(!requireToolInCI('sqlite3', '-version'))(
  'reconcile-host-config.sh, driven through a stand-in host',
  () => {
    const SCRIPT = 'scripts/reconcile-host-config.sh';
    let scratch: string;
    let h: LeverHarness;
    beforeAll(() => {
      scratch = createScratchDir('reconcile-host-config-wire');
      h = pauseLeverHarness(scratch, SCRIPT, KEY);
    });
    beforeEach(() => h.reset());
    afterAll(() => h.dispose());

    /** The host database the stand-in client's body writes. */
    const drift = (value: string) => {
      const db = new BetterSqlite3(h.hostDbPath());
      try {
        insertSystemConfig(db, {
          id: `cfg_wire_${value}`,
          created_at: new Date().toISOString(),
          config_key: KEY,
          value_json: value,
          reason_text: 'a developer-only override',
        });
      } finally {
        db.close();
      }
    };

    it('refuses to apply without a reason, before reaching the host', () => {
      const res = h.run(['--target', 'staging', '--apply', '--yes']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('--reason is required');
      expect(res.stream).toBeNull();
    });

    it('refuses a run that names no action, or a --target with no value, as a usage error', () => {
      // Defect caught: a mistyped command reported as a failed run (exit 1)
      // rather than a refused invocation (exit 2), or a trailing --target
      // ending the run on a bare shift with no word of what was wrong.
      const noAction = h.run(['--target', 'staging', '--reason', 'r', '--yes']);
      expect(noAction.status).toBe(2);
      expect(noAction.stderr).toContain('one of --status or --apply is required');
      expect(noAction.stream).toBeNull();

      const noTarget = h.run(['--status', '--target']);
      expect(noTarget.status).toBe(2);
      expect(noTarget.stderr).toContain('--target requires an environment name');
      expect(noTarget.stream).toBeNull();
    });

    it('refuses a host that records another environment, and writes nothing', () => {
      drift('2');
      const res = h.run(['--target', 'staging', '--apply', '--reason', 'r', '--yes'], { recordedEnv: 'production' });
      expect(res.status).not.toBe(0);
      expect(res.stream).toBeNull();
      expect(h.effective()).toBe('2');
    });

    it('with no terminal and no --yes, is not confirmed and sends nothing', () => {
      drift('2');
      const res = h.run(['--target', 'staging', '--apply', '--reason', 'r']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('not confirmed; nothing was changed');
      expect(res.stream).toBeNull();
      expect(h.effective()).toBe('2');
    });

    it('reports drift on --status and writes nothing; --apply restores the seeded value', () => {
      drift('2');
      const status = h.run(['--target', 'staging', '--status']);
      expect(status.status, status.stderr).toBe(0);
      expect(status.stdout).toContain(`DIFFERS from seeded default: ${KEY}`);
      expect(status.stdout).toContain('configuration on staging: DIFFERS');
      expect(h.effective()).toBe('2');

      const apply = h.run(['--target', 'staging', '--apply', '--reason', 'developer value reached the host', '--yes']);
      expect(apply.status, apply.stderr).toBe(0);
      expect(apply.stream![0]).toBe('stub-sudo-password');
      expect(apply.stdout).toContain('configuration on staging: 1 value(s) restored.');
      expect(h.effective()).toBe('30');

      const after = h.run(['--target', 'staging', '--status']);
      expect(after.stdout).toContain('every checked value matches its seeded default');
      // Defect caught: a stand-in database used without a word, so a stubbed
      // run reads like one against the host.
      expect(status.stderr).toContain('NOTE: using a stand-in database file (FOOTBAG_HOST_DB_FILE)');
    });

    it('names the problem for --reason, --actor or --key given no value, and sends nothing', () => {
      // Defect caught: a flag at the end of the line with no value ends the run
      // on a bare shift, with no word of what was wrong.
      for (const flag of ['--reason', '--actor', '--key']) {
        const res = h.run(['--target', 'staging', '--apply', flag]);
        expect(res.status, flag).toBe(2);
        expect(res.stderr, flag).toContain(`${flag} requires a value`);
        expect(res.stream, flag).toBeNull();
      }
    });

    it('refuses the go-live latch as a key, beside another key it accepts, and sends nothing', () => {
      // Defect caught: restoring the go-live latch to its seeded pre-live
      // value re-arms every destructive rebuild of a live production database.
      const latch = h.run(['--target', 'staging', '--status', '--key', KEY, '--key', 'post_cutover']);
      expect(latch.status).toBe(2);
      expect(latch.stderr).toContain('post_cutover is the go-live latch');
      expect(latch.stream).toBeNull();

      const other = h.run(['--target', 'staging', '--status', '--key', KEY]);
      expect(other.status, other.stderr).toBe(0);
      expect(other.stream).not.toBeNull();
    });

    it('takes no flag that points it at another database file', () => {
      // Defect caught: a production run aimed at a file other than the host's
      // own database by a typed flag.
      drift('2');
      const res = h.run(['--target', 'staging', '--status', '--db-file', '/tmp/elsewhere.db']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("unknown argument '--db-file'");
      expect(res.stream).toBeNull();
    });
  },
);
