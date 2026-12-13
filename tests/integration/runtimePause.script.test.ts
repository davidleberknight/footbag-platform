/**
 * scripts/internal/runtime-pause-remote.sh -- the platform's runtime kill switches.
 *
 * The root-side body takes its inputs as shell variables and operates on a
 * SQLite file, so it runs here directly against a temporary database built from
 * the real schema. The workstation halves (the three levers) are driven end to
 * end through a stand-in ssh client in their own suites.
 *
 * What these pin: the switch reads the same view the application reads; setting
 * it is an INSERT of a newer effective row rather than an UPDATE, because the
 * configuration table is append-only and the history of every pause is its own
 * audit trail; a flip to the state it is already in writes nothing; the reason
 * is recorded verbatim including one carrying an apostrophe; and the body
 * refuses rather than guesses when the database is absent.
 *
 * One body serves every switch, so the same cases cover payments and outbound
 * mail: how a switch is written is the part that must not vary between them.
 * The key it is given is checked against the switches that exist, because a
 * typo would otherwise write a configuration row nothing reads and report
 * success, leaving the switch apparently moved and the platform unchanged.
 *
 * This matters because until these scripts existed the documented kill switches
 * could only be pulled by hand-writing SQL into the production database during
 * an incident: the application has no write path to either and none is planned.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { insertMember } from '../fixtures/factories';

const REMOTE_HALF = join(process.cwd(), 'scripts/internal/runtime-pause-remote.sh');
const PAYMENTS_KEY = 'payments_paused';
const EMAIL_KEY = 'email_outbox_paused';
const BULK_KEY = 'bulk_send_paused';
const SCHEMA = join(process.cwd(), 'database/schema.sql');

let workDir: string;
let dbFile: string;

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function run(env: Record<string, string>): RunResult {
  const res = spawnSync('bash', [REMOTE_HALF], {
    env: { ...process.env, CONFIG_KEY: PAYMENTS_KEY, ...env },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return {
    exitCode: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function reportedState(res: RunResult): string {
  const match = /^SWITCH_PAUSED=(\d)$/m.exec(res.stdout);
  expect(match, `no state line in stdout:\n${res.stdout}\n${res.stderr}`).not.toBeNull();
  return match![1];
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Every payments_paused row, oldest first. The schema seeds one at its
 *  default, so these are counted from a baseline rather than from zero: what
 *  matters is what the script added. */
function pauseRows(key: string = PAYMENTS_KEY): { value_json: string; reason_text: string }[] {
  return withDb((db) => db.prepare(
    `SELECT value_json, reason_text FROM system_config
     WHERE config_key = ? ORDER BY effective_start_at`,
  ).all(key) as { value_json: string; reason_text: string }[]);
}

let seededRows: Record<string, number> = {};

/** The rows this test wrote, with the seeded default excluded. */
function writtenRows(key: string = PAYMENTS_KEY): { value_json: string; reason_text: string }[] {
  return pauseRows(key).slice(seededRows[key] ?? 0);
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-pause-'));
  dbFile = join(workDir, 'footbag.db');
  const db = new BetterSqlite3(dbFile);
  // The schema is around 460 DDL statements and carries no transaction of its
  // own, so each one commits separately. Left at the default durability that is
  // a disk flush per statement, which costs seconds per test and is the whole
  // reason this file was slow. A throwaway fixture in a temp directory has
  // nothing to survive, and this leaves the single-file layout the script under
  // test reads exactly as it was.
  db.pragma('synchronous = OFF');
  db.exec(readFileSync(SCHEMA, 'utf8'));
  db.close();
  seededRows = {
    [PAYMENTS_KEY]: pauseRows(PAYMENTS_KEY).length,
    [EMAIL_KEY]: pauseRows(EMAIL_KEY).length,
    [BULK_KEY]: pauseRows(BULK_KEY).length,
  };
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('reading the switch', () => {
  it('reports live when nothing has ever been written', () => {
    const res = run({ DB_FILE: dbFile, ACTION: 'status' });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('0');
    // A read writes nothing at all.
    expect(writtenRows()).toHaveLength(0);
  });

  it('refuses rather than guessing when the database is not there', () => {
    const res = run({ DB_FILE: join(workDir, 'absent.db'), ACTION: 'status' });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('does not exist or is unreadable');
  });

  it('refuses an action it does not recognise', () => {
    const res = run({ DB_FILE: dbFile, ACTION: 'disarm' });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("unknown ACTION");
  });
});

describe('pausing and resuming', () => {
  it('pauses, and the value the application reads changes with it', () => {
    const res = run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'duplicate charges reported' });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('1');

    // Read back through the same view the application reads, not the base
    // table: what the platform acts on is what must have changed.
    const effective = withDb((db) => db.prepare(
      `SELECT value_json FROM system_config_current WHERE config_key = 'payments_paused'`,
    ).get() as { value_json: string });
    expect(effective.value_json).toBe('1');
  });

  it('records the reason verbatim on the permanent row', () => {
    run({ DB_FILE: dbFile, ACTION: 'pause', REASON: "operator's call during incident" });
    const rows = writtenRows();
    expect(rows).toHaveLength(1);
    // An apostrophe in the reason must survive rather than breaking the insert:
    // this is written during an incident, in a hurry, in prose.
    expect(rows[0].reason_text).toBe("operator's call during incident");
  });

  it('takes a reason pasted out of an incident thread, newlines and all', () => {
    // A SQL string literal cannot span a newline, and quoting the value one
    // line at a time wraps quotes around each line separately, producing two
    // adjacent literals and a syntax error. The switch then does not move at
    // the one moment speed matters, and the operator is told only that the
    // remote step failed. Multi-line prose is exactly what someone pastes
    // during an incident, so it has to work.
    const res = run({
      DB_FILE: dbFile,
      ACTION: 'pause',
      REASON: 'duplicate charges reported by two members\nboth on the donation form\nstopping while we look',
    });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('1');
    const rows = writtenRows();
    expect(rows).toHaveLength(1);
    // Collapsed to one line, and every word kept.
    expect(rows[0].reason_text).toBe(
      'duplicate charges reported by two members both on the donation form stopping while we look',
    );
  });

  it('records the operator who flipped it when they name themselves', () => {
    // Without this the platform's own configuration history cannot answer who
    // paused payments, and the question falls back to host access logs outside
    // the application entirely.
    withDb((db) => insertMember(db, { id: 'mem-operator-7', is_admin: 1 }));
    const res = run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop', ACTOR: 'mem-operator-7' });
    expect(res.exitCode, res.stderr).toBe(0);
    // ordering-is-the-contract: system_config is unique on (config_key,
    // effective_start_at), so for one key the ordering column cannot tie and the
    // latest row is exactly defined. A second write in the same instant fails
    // the constraint loudly rather than producing an ambiguous pair.
    const changedBy = withDb((db) => (db.prepare(
      `SELECT changed_by_member_id AS actor FROM system_config
        WHERE config_key = 'payments_paused' ORDER BY effective_start_at DESC LIMIT 1`,
    ).get() as { actor: string | null }).actor);
    expect(changedBy).toBe('mem-operator-7');
  });

  it('refuses an actor that is not an admin member, and writes nothing', () => {
    // Defect caught: the insert runs with foreign keys off, so a mistyped
    // member id lands as a dangling author on the append-only table, which can
    // never shed it, and every later migrating deploy then fails its
    // foreign-key check. A member who is not an admin may not author
    // configuration either. The quoted id proves the actor is quoted rather
    // than spliced into the check, which would otherwise match every member.
    withDb((db) => {
      insertMember(db, { id: 'mem-admin-1', is_admin: 1 });
      insertMember(db, { id: 'mem-ordinary-2', is_admin: 0 });
    });
    for (const actor of ['mem-typo-does-not-exist', 'mem-ordinary-2', "x' OR '1'='1"]) {
      const res = run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop', ACTOR: actor });
      expect(res.exitCode, actor).not.toBe(0);
      expect(res.stdout, actor).not.toMatch(/SWITCH_PAUSED=/);
      expect(writtenRows(), actor).toHaveLength(0);
    }
    // The same guard lets the admin through, so it is not refusing everything.
    const ok = run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop', ACTOR: 'mem-admin-1' });
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect(writtenRows()).toHaveLength(1);
  });

  it('leaves the operator unnamed rather than inventing one', () => {
    run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop' });
    // ordering-is-the-contract: system_config is unique on (config_key,
    // effective_start_at), so for one key the ordering column cannot tie.
    const changedBy = withDb((db) => (db.prepare(
      `SELECT changed_by_member_id AS actor FROM system_config
        WHERE config_key = 'payments_paused' ORDER BY effective_start_at DESC LIMIT 1`,
    ).get() as { actor: string | null }).actor);
    expect(changedBy).toBeNull();
  });

  it('appends rather than overwriting, so every flip stays on the record', () => {
    run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop' });
    run({ DB_FILE: dbFile, ACTION: 'resume', REASON: 'fixed' });
    const rows = writtenRows();
    expect(rows.map((r) => r.value_json)).toEqual(['1', '0']);
    expect(rows.map((r) => r.reason_text)).toEqual(['stop', 'fixed']);
  });

  it('resumes back to live', () => {
    run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop' });
    const res = run({ DB_FILE: dbFile, ACTION: 'resume', REASON: 'fixed' });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('0');
  });

  it('writes nothing when asked for the state it is already in', () => {
    run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop' });
    const res = run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'stop again' });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('1');
    // Still one row. Re-running the command during an incident, which is
    // exactly what a worried operator does, must not litter the permanent
    // record with duplicates.
    expect(writtenRows()).toHaveLength(1);
    expect(res.stderr).toContain('already in the requested state');
  });
});

describe('the outbound-mail switch', () => {
  it('pauses outbound mail without touching payments', () => {
    const res = run({ DB_FILE: dbFile, CONFIG_KEY: EMAIL_KEY, ACTION: 'pause', REASON: 'wrong template went out' });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('1');

    const effective = withDb((db) => db.prepare(
      `SELECT value_json FROM system_config_current WHERE config_key = ?`,
    ).get(EMAIL_KEY) as { value_json: string });
    expect(effective.value_json).toBe('1');

    // The two switches are independent levers. Stopping mail must not stop
    // money, or an operator reaching for one gets the other as well.
    expect(writtenRows(PAYMENTS_KEY)).toHaveLength(0);
  });

  it('resumes outbound mail, and both flips stay on the record', () => {
    run({ DB_FILE: dbFile, CONFIG_KEY: EMAIL_KEY, ACTION: 'pause', REASON: 'stop' });
    run({ DB_FILE: dbFile, CONFIG_KEY: EMAIL_KEY, ACTION: 'resume', REASON: 'template corrected' });
    const rows = writtenRows(EMAIL_KEY);
    expect(rows.map((r) => r.value_json)).toEqual(['1', '0']);
    expect(rows.map((r) => r.reason_text)).toEqual(['stop', 'template corrected']);
  });

  it('stops bulk sending without touching the outbox or payments', () => {
    // Three independent levers. The bulk switch is the one to reach for when a
    // send is going wrong, precisely because it leaves the other two alone: the
    // verification mail somebody is waiting on keeps going out.
    const res = run({ DB_FILE: dbFile, CONFIG_KEY: BULK_KEY, ACTION: 'pause', REASON: 'wrong list selected' });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('1');

    const effective = withDb((db) => db.prepare(
      `SELECT value_json FROM system_config_current WHERE config_key = ?`,
    ).get(BULK_KEY) as { value_json: string });
    expect(effective.value_json).toBe('1');

    expect(writtenRows(EMAIL_KEY)).toHaveLength(0);
    expect(writtenRows(PAYMENTS_KEY)).toHaveLength(0);
  });

  it('refuses a switch that does not exist rather than writing a row nothing reads', () => {
    // A configuration row under a mistyped key is read by nothing, so the write
    // would succeed, the script would report the switch moved, and the platform
    // would carry on unchanged. That is the worst outcome available here.
    const res = run({ DB_FILE: dbFile, CONFIG_KEY: 'emails_paused', ACTION: 'pause', REASON: 'typo' });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('unknown CONFIG_KEY');
    expect(withDb((db) => (db.prepare(
      `SELECT COUNT(*) AS n FROM system_config WHERE config_key = 'emails_paused'`,
    ).get() as { n: number }).n)).toBe(0);
  });
});

describe('the body\'s problems, with the remote report helper sent ahead of it', () => {
  // A caller on the closing-report library sends the helper on the same stream
  // ahead of the body; the body then marks each problem for that caller's report.
  const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
  function runWithHelper(env: Record<string, string>): RunResult {
    const res = spawnSync('bash', ['-s'], {
      input: `${readFileSync(REPORT_LIB, 'utf8')}\n${readFileSync(REMOTE_HALF, 'utf8')}`,
      env: { ...process.env, CONFIG_KEY: PAYMENTS_KEY, ...env },
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  it('marks a refusal for the caller\'s report and fails, writing nothing', () => {
    // Defect caught: the body's refusal was a plain line the caller's closing
    // report never read, so the run ended naming only a failed session.
    const res = runWithHelper({ DB_FILE: dbFile, CONFIG_KEY: 'emails_paused', ACTION: 'pause', REASON: 'typo' });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR unknown CONFIG_KEY/m);
  });

  it('marks a database it cannot read, with sqlite3\'s reason', () => {
    const empty = join(workDir, 'empty.db');
    spawnSync('touch', [empty], SPAWN_GUARD);
    const res = runWithHelper({ DB_FILE: empty, ACTION: 'status' });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR could not read payments_paused .*no such table/m);
    expect(res.stdout).not.toMatch(/SWITCH_PAUSED=/);
  });

  it('pauses and reads the switch back exactly as without the helper, marking nothing', () => {
    const res = runWithHelper({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'incident' });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(reportedState(res)).toBe('1');
    expect(res.stderr).not.toContain('---FOOTBAG-PROBLEM---');
  });
});

describe('the wire the operator half actually uses', () => {
  /**
   * The operator half does not pass these as environment variables: it prints
   * shell assignments ahead of the body on one stdin stream, the same way every
   * privileged remote step here carries its values. That quoting is what a
   * reason typed in prose during an incident passes through, so it is exercised
   * in the form it really takes rather than in the convenient one.
   */
  function runOverWire(assignments: Record<string, string>): RunResult {
    const body = readFileSync(REMOTE_HALF, 'utf8');
    const lines = Object.entries(assignments)
      .map(([name, value]) => `${name}=${quoteForShell(value)}`)
      .join('\n');
    const res = spawnSync('bash', ['-s'], {
      input: `${lines}\n${body}`,
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  /** What printf '%q' produces for these values. */
  function quoteForShell(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  it('carries a multi-line reason pasted out of an incident thread', () => {
    const reason = "duplicate sends reported\nby two members; operator's call";
    const res = runOverWire({
      DB_FILE: dbFile,
      CONFIG_KEY: EMAIL_KEY,
      ACTION: 'pause',
      REASON: reason,
      ACTOR: '',
    });
    expect(res.exitCode).toBe(0);
    expect(reportedState(res)).toBe('1');

    const rows = writtenRows(EMAIL_KEY);
    expect(rows).toHaveLength(1);
    // Collapsed to one line, because a SQL string literal cannot span an
    // unquoted newline, and every word survives: the reason is the only thing
    // that tells the next person why mail stopped.
    expect(rows[0].reason_text).not.toContain('\n');
    for (const word of ['duplicate', 'sends', 'reported', 'members', "operator's"]) {
      expect(rows[0].reason_text).toContain(word);
    }
  });
});

describe('whose account touches the database', () => {
  // A host runs this body as root, and the database belongs to the account the
  // containers run as. Stand-ins put in front of PATH play both parts: `id`
  // answers as root, and `setpriv` records the account it was asked to become
  // and then runs the command it was given.
  let bin: string;
  let calls: string;

  function runAsRoot(env: Record<string, string>): RunResult {
    const res = spawnSync('bash', [REMOTE_HALF], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, CONFIG_KEY: PAYMENTS_KEY, ...env },
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  beforeEach(() => {
    bin = join(workDir, 'bin');
    calls = join(workDir, 'setpriv-calls.txt');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'id'),
      '#!/usr/bin/env bash\n[[ "$1" == "-u" ]] && { echo 0; exit 0; }\nexec /usr/bin/id "$@"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, 'setpriv'),
      [
        '#!/usr/bin/env bash',
        // One line per call: the SQL it carries can span several.
        `{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> ${JSON.stringify(calls)}`,
        'while [[ $# -gt 0 && "$1" != "--" ]]; do shift; done',
        'shift',
        'exec "$@"',
      ].join('\n'),
      { mode: 0o755 },
    );
  });

  it('as root, runs every sqlite3 call as the database file owner', () => {
    // Defect caught: root opens the database itself, and with the stack stopped
    // during an incident leaves root-owned -wal and -shm files the application
    // cannot open when it starts again.
    const res = runAsRoot({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'incident' });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(reportedState(res)).toBe('1');
    const { uid, gid } = statSync(dbFile);
    const owner = `--reuid=${uid} --regid=${gid} --clear-groups -- sqlite3`;
    const lines = readFileSync(calls, 'utf8').trim().split('\n');
    // The read before, the timestamp, the insert and the read-back.
    expect(lines, lines.join('\n')).toHaveLength(4);
    for (const line of lines) expect(line.startsWith(owner), line).toBe(true);
  });

  it('run as the database owner itself, changes account for nothing', () => {
    // Defect caught: the drop applied unconditionally, so a run that already
    // holds the owner's account fails on a needless setpriv.
    const res = run({ DB_FILE: dbFile, ACTION: 'pause', REASON: 'incident' });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(reportedState(res)).toBe('1');
    expect(existsSync(calls)).toBe(false);
  });
});
