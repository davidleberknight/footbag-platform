/**
 * Turning a snapshot back into a running database.
 *
 * The backup producer has been sound for months and no restore had ever been
 * performed, which makes the whole recovery story a belief rather than a control.
 * These cover the procedure that closes that gap, against real SQLite files.
 *
 * The contract they assert: a snapshot is verified before anything is stopped, so
 * a bad artifact costs nothing; the database being replaced is copied aside with
 * its write-ahead log folded in first, because that copy is the only way back; the
 * service is stopped for the swap and restarted afterwards; and the operator half
 * refuses a destination it was not given rather than choosing one.
 *
 * The root-side body runs here with the host's own tools stubbed: it expects to
 * download from S3, drive systemd and run as root, none of which a test has. What
 * is exercised is everything that touches the data, which is the part that can
 * lose it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync, statSync,
  copyFileSync, renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { HANDED_ON_NOTE, handedOnRun } from '../fixtures/productionPasswordHandoff';
import { insertSystemConfig } from '../fixtures/factories';

const REMOTE_HALF = join(process.cwd(), 'scripts/internal/restore-db-remote.sh');
// Sent ahead of the half: the readiness wait every half that starts the stack shares.
const READINESS_LIB = join(process.cwd(), 'scripts/lib/stack-readiness-remote.sh');
// What `compose ps` lists for a stack whose containers all came up; nginx
// carries no healthcheck, so its health column is empty.
const HEALTHY_PS = 'nginx running \\nweb running healthy\\nworker running healthy\\nimage running healthy\\n';
// The stand-in pause waits for nothing, so the wait's clock never moves; a
// bound of zero gives a stack that is not ready one poll.
const ONE_POLL = { READINESS_BOUND_SECS: '0' };
const OPERATOR_SCRIPT = join(process.cwd(), 'scripts/restore-db.sh');
const PRUNE_LIB = join(process.cwd(), 'scripts/internal/prune-db-copies.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const LOCK_LIB = join(process.cwd(), 'scripts/lib/host-db-lock-remote.sh');
// Sent on the same stream; defines the snapshot's ledger read.
const LEDGER_LIB = join(process.cwd(), 'scripts/lib/release-ledger-remote.sh');
/** How the remote half marks a problem for the workstation half's closing report. */
const MARKED_ERROR = '---FOOTBAG-PROBLEM--- ERROR ';
const MARKED_WARN = '---FOOTBAG-PROBLEM--- WARN ';

/** The remote half's exit status when it leaves an erasure replay pending. */
const PENDING_EXIT = 3;

/** A copy-aside timestamp, in the form the scripts name copies with, `days` ago. */
function stampDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString()
    .replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** The tables the restore and the drill report over, and nothing else. */
const FIXTURE_SCHEMA = `
  CREATE TABLE members (id TEXT PRIMARY KEY);
  CREATE TABLE legacy_members (id TEXT PRIMARY KEY);
  CREATE TABLE historical_persons (id TEXT PRIMARY KEY);
  CREATE TABLE clubs (id TEXT PRIMARY KEY);
  CREATE TABLE audit_entries (id TEXT PRIMARY KEY, occurred_at TEXT, action_type TEXT);
  CREATE TABLE payments (id TEXT PRIMARY KEY);
`;

let workDir: string;
let dbDir: string;
let dbPath: string;
let binDir: string;
let s3Dir: string;
let envPath: string;
let callLog: string;

function seedDb(
  path: string, members: string[], schema = FIXTURE_SCHEMA, extraSql = '',
  seed?: (db: BetterSqlite3.Database) => void,
): void {
  const db = new BetterSqlite3(path);
  db.exec(schema);
  const insert = db.prepare('INSERT INTO members (id) VALUES (?)');
  for (const id of members) insert.run(id);
  if (extraSql) db.exec(extraSql);
  if (seed) seed(db);
  db.close();
}

/**
 * The runtime levers' table, its append-only triggers and the view the
 * application reads, cut from the real schema so the pause a restore writes is
 * judged by the same definitions the platform runs on.
 */
const SCHEMA_SQL = readFileSync(join(process.cwd(), 'database/schema.sql'), 'utf8');
const SYSTEM_CONFIG_DDL = (() => {
  const start = SCHEMA_SQL.indexOf('CREATE TABLE system_config (');
  const viewAt = SCHEMA_SQL.indexOf('CREATE VIEW system_config_current AS', start);
  const end = SCHEMA_SQL.indexOf(');', viewAt) + 2;
  if (start < 0 || viewAt < 0 || end < 2) throw new Error('system_config definitions not found in the schema');
  return SCHEMA_SQL.slice(start, end);
})();
const LEVERS_SCHEMA = `${FIXTURE_SCHEMA}\n${SYSTEM_CONFIG_DDL}`;

/** Both levers open, as the schema seeds them and as the pre-flip snapshot holds them. */
function seedLeversOpen(db: BetterSqlite3.Database): void {
  for (const key of ['payments_paused', 'email_outbox_paused']) {
    insertSystemConfig(db, {
      config_key: key, value_json: '0',
      created_at: '2000-01-01T00:00:00.000Z', effective_start_at: '2000-01-01T00:00:00.000Z',
    });
  }
}

/** What the application would read for each lever in the database at `path`. */
function leverStates(path: string): Record<string, string> {
  const db = new BetterSqlite3(path, { readonly: true });
  try {
    const rows = db.prepare(
      `SELECT config_key, value_json FROM system_config_current
        WHERE config_key IN ('payments_paused', 'email_outbox_paused')`,
    ).all() as { config_key: string; value_json: string }[];
    return Object.fromEntries(rows.map((r) => [r.config_key, r.value_json]));
  } finally {
    db.close();
  }
}

/** The root-side body that writes a lever, as the wrapper carries it on the stream. */
const PAUSE_BODY_B64 = readFileSync(join(process.cwd(), 'scripts/internal/runtime-pause-remote.sh')).toString('base64');

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-restore-'));
  dbDir = join(workDir, 'db');
  binDir = join(workDir, 'bin');
  s3Dir = join(workDir, 's3');
  mkdirSync(dbDir);
  mkdirSync(binDir);
  mkdirSync(s3Dir);
  dbPath = join(dbDir, 'footbag.db');
  callLog = join(workDir, 'calls.log');

  // The database in place: two members, so a restore that puts the snapshot's
  // single member there is visibly a different database afterwards.
  seedDb(dbPath, ['live-1', 'live-2']);

  envPath = join(workDir, 'env');
  writeFileSync(envPath, [
    `FOOTBAG_DB_DIR=${dbDir}`,
    'BACKUP_S3_BUCKET=footbag-test-snapshots',
    'FOOTBAG_ENV=test',
    '',
  ].join('\n'));

  // The host's tools, stubbed. `aws s3 cp` copies out of a directory standing in
  // for the bucket, and systemctl records that it was called so a case can assert
  // the service was never stopped.
  // The stub is bucket-generic: it strips only the scheme, so the bucket name
  // becomes the first path segment under the stand-in. That is what lets a case
  // assert WHICH bucket was read, which is the whole point of the DR case below.
  writeFileSync(join(binDir, 'aws'), [
    '#!/usr/bin/env bash',
    `echo "aws $*" >> ${JSON.stringify(callLog)}`,
    // The source and destination are the last two arguments, so a --region
    // ahead of them leaves the copy working as the CLI's does.
    // An upload names a local source and an s3:// destination, after which
    // options may follow; a download is the other way round.
    'if [[ "$1" == "s3" && "$2" == "cp" ]]; then',
    '  pos=(); skip=0',
    '  for a in "${@:3}"; do',
    '    if (( skip )); then skip=0; elif [[ "$a" == --region ]]; then skip=1; elif [[ "$a" != --* ]]; then pos+=("$a"); fi',
    '  done',
    '  src="${pos[0]}"; dst="${pos[1]}"',
    '  if [[ "$src" == s3://* ]]; then',
    `    cp ${JSON.stringify(s3Dir)}/"\${src#s3://}" "$dst" || exit 1`,
    '  else',
    '    [[ -n "${AWS_UPLOAD_FAILS:-}" ]] && { echo "upload failed: AccessDenied" >&2; exit 1; }',
    `    mkdir -p "$(dirname ${JSON.stringify(s3Dir)}/"\${dst#s3://}")" && cp "$src" ${JSON.stringify(s3Dir)}/"\${dst#s3://}" || exit 1`,
    '  fi',
    'fi',
    // The listing prints the key's last segment last, as the CLI's does.
    'if [[ "$1" == "s3" && "$2" == "ls" ]]; then',
    '  [[ -n "${AWS_LIST_FAILS:-}" ]] && { echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2; exit 1; }',
    `  d=${JSON.stringify(s3Dir)}/"\${3#s3://}"`,
    '  [[ -d "$d" ]] || exit 1',
    '  for f in "$d"*; do [[ -f "$f" ]] && echo "2026-08-21 05:00:00 10 ${f##*/}"; done',
    'fi',
    'if [[ "$1" == "s3api" && "$2" == "head-object" ]]; then',
    '  while [[ $# -gt 0 ]]; do case "$1" in --bucket) b="$2"; shift 2 ;; --key) k="$2"; shift 2 ;; *) shift ;; esac; done',
    `  stat -c %s ${JSON.stringify(s3Dir)}/"$b/$k" || exit 254`,
    'fi',
    // A server-side copy inside the stand-in; AWS_COPY_FAILS refuses it as S3 does.
    'if [[ "$1" == "s3api" && "$2" == "copy-object" ]]; then',
    '  [[ -n "${AWS_COPY_FAILS:-}" ]] && { echo "An error occurred (AccessDenied) when calling the CopyObject operation: Access Denied" >&2; exit 254; }',
    '  while [[ $# -gt 0 ]]; do case "$1" in --bucket) b="$2"; shift 2 ;; --key) k="$2"; shift 2 ;; --copy-source) cs="$2"; shift 2 ;; *) shift ;; esac; done',
    `  mkdir -p "$(dirname ${JSON.stringify(s3Dir)}/"$b/$k")" && cp ${JSON.stringify(s3Dir)}/"$cs" ${JSON.stringify(s3Dir)}/"$b/$k" || exit 254`,
    'fi',
    'exit 0',
  ].join('\n'));
  // SYSTEMCTL_TIMER_INACTIVE makes the backup timer read as not running, the
  // state a host is in after an earlier restore left its replay pending.
  writeFileSync(join(binDir, 'systemctl'), [
    '#!/usr/bin/env bash',
    `echo "systemctl $*" >> ${JSON.stringify(callLog)}`,
    'if [[ "$1" == "is-active" && "$*" == *footbag-backup.timer* && -n "${SYSTEMCTL_TIMER_INACTIVE:-}" ]]; then exit 3; fi',
    // SYSTEMCTL_SERVICE_INACTIVE: the unit is installed and not running, as the
    // release's first install leaves it. SYSTEMCTL_NO_UNIT: no unit installed.
    'if [[ "$1" == "is-active" && "$*" == *" footbag" && -n "${SYSTEMCTL_SERVICE_INACTIVE:-}" ]]; then exit 3; fi',
    'if [[ "$1" == "cat" && -n "${SYSTEMCTL_NO_UNIT:-}" ]]; then exit 1; fi',
    // SYSTEMCTL_STOP_WRITES_AUDIT: a member acts in the moment before the stop
    // lands, leaving an audit row the first content check could not see.
    'if [[ "$1" == "stop" && "$2" == "footbag" && -n "${SYSTEMCTL_STOP_WRITES_AUDIT:-}" ]]; then',
    `  sqlite3 ${JSON.stringify(dbPath)} "INSERT INTO audit_entries (id, occurred_at, action_type, created_by) VALUES ('audit_late', '\${SYSTEMCTL_STOP_WRITES_AUDIT}', 'member.update', 'member');"`,
    'fi',
    // A final backup that succeeds leaves a routine object named for the time it
    // started, as the backup does; SYSTEMCTL_BACKUP_WRITES_NOTHING keeps its
    // success report and writes nothing, a backup that did not reach the bucket.
    'if [[ "$1" == "start" && "$2" == "footbag-backup.service" && "${SYSTEMCTL_BACKUP_RESULT:-success}" == success && -z "${SYSTEMCTL_BACKUP_WRITES_NOTHING:-}" ]]; then',
    // SYSTEMCTL_BACKUP_NAMED_NEXT_DAY: a backup that started just after
    // midnight UTC, after a service stop just before it.
    '  if [[ -n "${SYSTEMCTL_BACKUP_NAMED_NEXT_DAY:-}" ]]; then ts="$(date -u -d "+1 day" +%Y%m%dT000000Z)"; else ts="$(date -u +%Y%m%dT%H%M%SZ)"; fi',
    `  d=${JSON.stringify(s3Dir)}/footbag-test-snapshots/routine/\${ts:0:4}/\${ts:4:2}/\${ts:6:2}`,
    '  mkdir -p "$d" && echo final > "$d/footbag-${ts}.db.gz"',
    'fi',
    // The final backup's result, as `systemctl show -p Result --value` prints it.
    'if [[ "$1" == "show" && "$*" == *footbag-backup.service* ]]; then echo "${SYSTEMCTL_BACKUP_RESULT:-success}"; exit 0; fi',
    // Each service start records what the levers read in the database in place
    // at that moment, so a case can show the pauses were set before the start.
    'if [[ "$1" == "start" && "$2" == "footbag" ]]; then',
    `  levers="$(sqlite3 -readonly ${JSON.stringify(dbPath)} "SELECT group_concat(config_key || '=' || value_json, ' ') FROM (SELECT config_key, value_json FROM system_config_current WHERE config_key IN ('email_outbox_paused','payments_paused') ORDER BY config_key);" 2>/dev/null)"`,
    `  echo "levers at start: \${levers:-none}" >> ${JSON.stringify(callLog)}`,
    'fi',
    // SYSTEMCTL_START_FAILS: the service will not start; SYSTEMCTL_TIMER_START_FAILS:
    // the backup timer will not start. Each answers as systemd does.
    'if [[ "$1" == "start" && "$2" == "footbag" && -n "${SYSTEMCTL_START_FAILS:-}" ]]; then',
    '  echo "Job for footbag.service failed because the control process exited with error code." >&2; exit 1',
    'fi',
    'if [[ "$1" == "start" && "$2" == "footbag-backup.timer" && -n "${SYSTEMCTL_TIMER_START_FAILS:-}" ]]; then',
    '  echo "Failed to start footbag-backup.timer: Unit footbag-backup.timer is masked." >&2; exit 1',
    'fi',
    'exit 0',
  ].join('\n'));
  // The erasure replay runs in a throwaway container. Stubbed so the call is
  // recorded and its ordering against the service start can be asserted. By
  // default it prints the replay's own success line; a case can make it fail by
  // setting DOCKER_STUB_EXIT, or change what it prints with DOCKER_STUB_OUTPUT.
  // The readiness probe is `docker compose ... exec`, answered by
  // DOCKER_STUB_EXEC_EXIT. DOCKER_STUB_SIGNAL sends that signal to the restore
  // itself from inside the replay, which is how a case lands an interrupt in the
  // window between the snapshot going in place and the replay finishing: the
  // replay runs inside a command substitution, so the restore is the parent of
  // the stub's parent.
  writeFileSync(join(binDir, 'docker'), [
    '#!/usr/bin/env bash',
    `echo "docker $*" >> ${JSON.stringify(callLog)}`,
    // The persona seed a production copy gets; DOCKER_STUB_SEED_EXIT fails it alone.
    'if [[ " $* " == *"/personaSeedRunner.js "* ]]; then echo "seeded 0 new personas"; exit "${DOCKER_STUB_SEED_EXIT:-0}"; fi',
    'if [[ " $* " == *" exec "* ]]; then exit "${DOCKER_STUB_EXEC_EXIT:-0}"; fi',
    // The container listing the readiness wait reads, and a failed start reads
    // to name what failed: every container running and healthy unless a case
    // says otherwise.
    `if [[ " $* " == *" ps --all --format "* ]]; then printf '%b' "\${DOCKER_STUB_PS-${HEALTHY_PS}}"; exit 0; fi`,
    'if [[ " $* " == *" stop --timeout "* ]]; then exit 0; fi',
    'if [[ -n "${DOCKER_STUB_SIGNAL:-}" ]]; then',
    '  kill -"$DOCKER_STUB_SIGNAL" "$(ps -o ppid= -p "$PPID" | tr -d " ")"',
    'fi',
    'printf "%s\\n" "${DOCKER_STUB_OUTPUT-erasure-replay: ok}"',
    'exit "${DOCKER_STUB_EXIT:-0}"',
  ].join('\n'));
  // The readiness poll waits between probes. A no-op stand-in lets a case that
  // never becomes ready reach the poll's verdict without waiting for it.
  writeFileSync(join(binDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
  chmodSync(join(binDir, 'aws'), 0o755);
  chmodSync(join(binDir, 'systemctl'), 0o755);
  chmodSync(join(binDir, 'docker'), 0o755);
  chmodSync(join(binDir, 'sleep'), 0o755);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const HOST_BUCKET = 'footbag-test-snapshots';

/** Writes a snapshot into the stand-in bucket and returns its key. */
function publishSnapshot(
  members: string[],
  key = 'routine/2026/08/21/snap.db.gz',
  {
    bucket = HOST_BUCKET, compress = true, schema = FIXTURE_SCHEMA, extraSql = '', seed,
  }: {
    bucket?: string; compress?: boolean; schema?: string; extraSql?: string;
    seed?: (db: BetterSqlite3.Database) => void;
  } = {},
): string {
  const raw = join(workDir, 'to-publish.db');
  rmSync(raw, { force: true });
  seedDb(raw, members, schema, extraSql, seed);
  const target = join(s3Dir, bucket, key);
  mkdirSync(join(target, '..'), { recursive: true });
  const body = readFileSync(raw);
  writeFileSync(target, compress ? gzipSync(body) : body);
  return key;
}

/**
 * Runs the remote half behind the report library, as the wire always sends it:
 * the half reports through the functions that library defines.
 */
/**
 * The environment the wrapper names on the wire: the one the stand-in host's
 * env file records, as on a run aimed at the right host. A case about a host
 * that is not the one named overrides it.
 */
function namedEnv(): string {
  return /^FOOTBAG_ENV=(.*)$/m.exec(readFileSync(envPath, 'utf8'))?.[1] ?? '';
}

/** The stand-in host's database operation lock, inside the case's own directory. */
function lockFile(): string {
  return join(workDir, 'db-operation.lock');
}

function runRemote(
  snapshotKey: string,
  bucket?: string,
  extraEnv?: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const wire = join(workDir, 'wire-bare.sh');
  writeFileSync(wire, `${readFileSync(REPORT_LIB, 'utf8')}\n${readFileSync(LOCK_LIB, 'utf8')}\n${readFileSync(LEDGER_LIB, 'utf8')}\n${readFileSync(READINESS_LIB, 'utf8')}\n${readFileSync(REMOTE_HALF, 'utf8')}`);
  const res = spawnSync('bash', [wire], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ENV_PATH: envPath,
      EXPECTED_ENV: namedEnv(),
      HOST_DB_LOCK_FILE: lockFile(),
      SNAPSHOT_KEY: snapshotKey,
      ...ONE_POLL,
      ...(bucket === undefined ? {} : { BUCKET: bucket }),
      ...(extraEnv ?? {}),
    },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/**
 * Runs the remote half the way the wire delivers it: the report library, then a
 * prelude (the real pruning helper, or a stand-in for it), then the body, on
 * one stream.
 */
function runRemoteShipped(
  snapshotKey: string,
  prelude: string,
  extraEnv?: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const wire = join(workDir, 'wire.sh');
  writeFileSync(wire, `${readFileSync(REPORT_LIB, 'utf8')}\n${readFileSync(LOCK_LIB, 'utf8')}\n${readFileSync(LEDGER_LIB, 'utf8')}\n${prelude}\n${readFileSync(READINESS_LIB, 'utf8')}\n${readFileSync(REMOTE_HALF, 'utf8')}`);
  const res = spawnSync('bash', [wire], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ENV_PATH: envPath,
      EXPECTED_ENV: namedEnv(),
      HOST_DB_LOCK_FILE: lockFile(),
      SNAPSHOT_KEY: snapshotKey,
      ...ONE_POLL,
      ...(extraEnv ?? {}),
    },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function calls(): string {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
}

function memberIds(path: string): string[] {
  const db = new BetterSqlite3(path, { readonly: true });
  try {
    return (db.prepare('SELECT id FROM members ORDER BY id').all() as { id: string }[])
      .map((r) => r.id);
  } finally {
    db.close();
  }
}

function asideCopies(): string[] {
  return readdirSync(dbDir).filter((f) => f.includes('.pre-restore.'));
}

describe('restoring a snapshot onto a host', () => {
  it('replaces the database with the snapshot and restarts the service', () => {
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key);

    expect(res.status, res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(calls()).toContain('systemctl stop footbag');
    expect(calls()).toContain('systemctl start footbag');
    expect(res.stdout).toContain('DATABASE RESTORED');
  });

  // Defect caught: the session that replaces the database lands on another
  // environment's host (an alias repointed after the identity check), and a
  // staging snapshot overwrites production, or the reverse.
  it.each([
    ['records another environment', 'production'],
    ['was sent no environment', ''],
  ])('refuses, touching nothing, a host that %s', (_label, named) => {
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, { EXPECTED_ENV: named });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`this host records FOOTBAG_ENV=test, but the restore was sent for ${named || '<no environment>'}`);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(calls()).not.toContain('systemctl stop');
  });

  // Defect caught: two database operations on one host at once, a second
  // terminal's restore or a deploy's migration, interleave their stops and
  // swaps, and the database left in place is neither's.
  it('refuses, touching nothing, while another database operation holds the host', async () => {
    const key = publishSnapshot(['snapshot-1']);
    writeFileSync(lockFile(), 'code deploy, process 4242, started 2026-12-08T10:00:00Z\n');
    const holder = spawn('flock', ['-n', lockFile(), '-c', 'echo held; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once('data', () => resolve());
        holder.once('exit', (code) => reject(new Error(`the holder ended (${code}) before taking the lock`)));
      });
      const res = runRemote(key);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('another database operation is running on this host (code deploy, process 4242');
      expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
      expect(calls()).not.toContain('systemctl stop');
    } finally {
      holder.kill('SIGKILL');
    }
  });

  // Defect caught: a run that died part way leaves a lock nobody can clear, so
  // every later restore is refused until someone breaks it by hand.
  it('runs once the operation that held the host has ended, however it ended', async () => {
    // One process from lock to sleep: forked, the sleep would inherit the lock
    // and hold it past the kill whenever the fork won the race.
    const holder = spawn('flock', ['-n', '--no-fork', lockFile(), '-c', 'echo held; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const ended = new Promise((resolve) => holder.once('exit', resolve));
    await Promise.race([new Promise((resolve) => holder.stdout.once('data', resolve)), ended]);
    expect(holder.exitCode, 'the holder took the lock').toBeNull();
    holder.kill('SIGKILL');
    await ended;
    const res = runRemote(publishSnapshot(['snapshot-1']));
    expect(res.status, res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(readFileSync(lockFile(), 'utf8')).toMatch(/^database restore, process \d+, started \d{4}-\d{2}-\d{2}T/);
  });

  // Defect caught: the database being replaced deleted with its newest writes
  // never sent off the host, or a restore refused for want of that backup, so a
  // damaged database, whose backup is the one that fails, cannot be replaced.
  it('takes a final backup of the database it replaces before deleting it, and restores anyway when that backup fails', () => {
    const key = publishSnapshot(['snapshot-1']);
    const ok = runRemote(key);
    expect(ok.status, ok.stderr).toBe(0);
    const log = calls();
    expect(log.indexOf('systemctl start footbag-backup.service')).toBeGreaterThan(log.indexOf('systemctl stop footbag'));
    expect(ok.stderr).not.toMatch(/WARN the final backup/);

    const failed = runRemote(publishSnapshot(['snapshot-2']), undefined, { SYSTEMCTL_BACKUP_RESULT: 'exit-code' });
    expect(failed.status, failed.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-2']);
    expect(failed.stderr).toMatch(/WARN the final backup of the database being replaced ended 'exit-code'.*only in \S+\.pre-restore\.\d{8}T\d{6}Z on this host/);
  });

  it('never removes the database in place before its replacement is whole', () => {
    // Defect caught: the restore deleted the live database and then copied the
    // snapshot over; when that copy and the copy putting the old one back both
    // failed, the host was left with no database at all.
    writeFileSync(join(binDir, 'cp'), [
      '#!/usr/bin/env bash',
      'last="${@: -1}"',
      'for a in "$@"; do',
      '  if [[ "$a" != "$last" && ( "$a" == */snapshot.db || "$a" == *.pre-restore.* ) ]]; then',
      '    echo "cp: stub refuses to copy ${a##*/} into place" >&2; exit 1',
      '  fi',
      'done',
      'exec /bin/cp "$@"',
    ].join('\n'));
    chmodSync(join(binDir, 'cp'), 0o755);
    const res = runRemote(publishSnapshot(['snapshot-1']));
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/could not put the snapshot in place/);
    expect(existsSync(dbPath)).toBe(true);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
  });

  it('says when the snapshot is behind the release\'s migrations, and still restores it', () => {
    // Defect caught: a snapshot restored without a word that it lacks a
    // migration the running code reads, so the first failing query is the
    // first sign; or a restore refused for it, when the database it replaces
    // may be worse.
    const key = publishSnapshot(['snapshot-1'], undefined, {
      extraSql: "CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL, applied_by TEXT);"
        + `INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES ('0001_a.sql', '${'a'.repeat(64)}', '2030-01-01T00:00:00Z');`,
    });
    const res = runRemote(key, undefined, {
      RELEASE_MIGRATIONS: `0001_a.sql ${'a'.repeat(64)}\n0002_b.sql ${'b'.repeat(64)}`,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(res.stderr).toMatch(/WARN the snapshot is behind this release's migrations \(missing 0002_b\.sql/);
  });

  it('says when the snapshot carries a broken foreign key, and still restores it', () => {
    // Defect caught: a dangling reference restored silently, since the
    // integrity check passes it and it shows only as a read returning nothing.
    const key = publishSnapshot(['snapshot-1'], undefined, {
      extraSql: 'PRAGMA foreign_keys = OFF; CREATE TABLE restore_fixture_parent (id TEXT PRIMARY KEY);'
        + " CREATE TABLE restore_fixture_child (pid TEXT REFERENCES restore_fixture_parent(id)); INSERT INTO restore_fixture_child (pid) VALUES ('nobody');",
    });
    const res = runRemote(key);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toMatch(/WARN the snapshot's foreign-key check reported: restore_fixture_child/);
    const clean = runRemote(publishSnapshot(['snapshot-2']));
    expect(clean.stdout).toContain('snapshot foreign keys ok');
  });

  it('re-applies erasures before the service is allowed to serve the restored data', () => {
    // A snapshot older than an erasure carries back the personal data that
    // erasure removed, along with the ledger row that would have said it was
    // already applied. Replaying while the stack is still down is what keeps a
    // restore from serving an erased member's data until the next daily pass.
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key);

    expect(res.status, res.stderr).toBe(0);
    // A warning on every restore is a warning nobody reads.
    expect(res.stderr).not.toContain('erasure replay did not complete');
    const log = calls();
    expect(log).toContain('runErasureReplay.js');
    // The service's own start line, not the backup unit's, which shares its prefix.
    const serviceStart = log.search(/^systemctl start footbag$/m);
    expect(serviceStart).toBeGreaterThan(-1);
    expect(log.indexOf('runErasureReplay.js')).toBeLessThan(serviceStart);
  });

  // Defect caught: a restore whose erasure replay failed started the site
  // anyway, serving personal data members had asked to have erased. The site
  // stays down instead, and the run names the one command that finishes the job.
  it('leaves the site stopped when the erasure replay cannot run', () => {
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, { DOCKER_STUB_EXIT: '1' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(calls()).not.toMatch(/^systemctl start footbag$/m);
    expect(res.stdout).not.toContain('DATABASE RESTORED');
    expect(res.stderr).toContain('erasure replay did not complete');
    expect(res.stderr).toContain('bash scripts/restore-db.sh --target test --resume-erasure-replay');
    // Defect caught: the replay failure reaching the workstation only as an
    // exit status, so its closing report lists no reason; or the marked error
    // overriding the pending status the workstation branches on.
    expect(res.stderr.split('\n').some((l) => l.startsWith(MARKED_ERROR) && l.includes('erasure replay did not complete')))
      .toBe(true);
  });

  it('leaves the site stopped when the replay exits cleanly without reporting that it re-applied the erasures', () => {
    // Defect caught: the restore judged the replay on its exit status alone, so a
    // container that exited 0 without ever reaching the replay's verdict was
    // reported as a completed replay while the restored database served
    // personal data a member had asked to have erased.
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, { DOCKER_STUB_OUTPUT: 'container started' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(calls()).not.toMatch(/^systemctl start footbag$/m);
    expect(res.stderr).toContain('erasure replay did not complete');
  });

  it('refuses, and restarts the service, when it cannot measure the free space', () => {
    // The service is already stopped by this point, so how this fails decides
    // whether the host comes back. An unguarded `db_kb=$(du …)` takes the
    // command's status under set -e and aborts the script where it stands,
    // before the refusal below and before its restart, leaving the host down
    // with nothing printed to say why. A measurement that cannot be taken is
    // not permission to copy blind either: the aside copy is the only way back
    // from restoring the wrong snapshot.
    const failingDu = join(workDir, 'no-du');
    mkdirSync(failingDu, { recursive: true });
    writeFileSync(join(failingDu, 'du'), ['#!/usr/bin/env bash', 'exit 1'].join('\n'));
    chmodSync(join(failingDu, 'du'), 0o755);

    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, {
      PATH: `${failingDu}:${binDir}:${process.env.PATH ?? ''}`,
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not measure the database');
    expect(calls()).toContain('systemctl start footbag');
  });

  it('marks a restart that fails after a refusal as an error, with systemd\'s words', () => {
    // Defect caught: the service the refusal stopped will not start again, the
    // failure is swallowed, and the operator is told only that nothing was
    // replaced while the site is down.
    const failingDu = join(workDir, 'no-du-start');
    mkdirSync(failingDu, { recursive: true });
    writeFileSync(join(failingDu, 'du'), ['#!/usr/bin/env bash', 'exit 1'].join('\n'));
    chmodSync(join(failingDu, 'du'), 0o755);

    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, {
      PATH: `${failingDu}:${binDir}:${process.env.PATH ?? ''}`,
      SYSTEMCTL_START_FAILS: '1',
    });

    expect(res.status).toBe(1);
    const marked = res.stderr.split('\n').filter((l) => l.startsWith(MARKED_ERROR));
    expect(marked.some((l) => l.includes('footbag.service') && l.includes('control process exited')), res.stderr)
      .toBe(true);
  });

  it('fails a restore that otherwise succeeded when the backup timer will not start again', () => {
    // Defect caught: backups left stopped behind a run that exits 0 and prints
    // its success banner, so the stale-backup alarm is the first anyone hears.
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, { SYSTEMCTL_TIMER_START_FAILS: '1' });

    expect(res.status).toBe(1);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    const marked = res.stderr.split('\n').filter((l) => l.startsWith(MARKED_ERROR));
    expect(marked.some((l) => l.includes('footbag-backup.timer') && l.includes('masked')), res.stderr).toBe(true);
  });

  it('copies the database it replaces aside, and says where', () => {
    // The copy is the only way back from restoring the wrong snapshot, so it is
    // taken before the swap and never cleaned up on the way out.
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key);

    expect(res.status, res.stderr).toBe(0);
    const aside = asideCopies();
    expect(aside).toHaveLength(1);
    expect(memberIds(join(dbDir, aside[0]))).toEqual(['live-1', 'live-2']);
    expect(res.stdout).toContain(aside[0]);
  });

  it('keeps rows that were still in the write-ahead log when it copied the database aside', () => {
    // Same lesson the migrating deploy learned. A stop that was not clean can
    // leave committed rows in the WAL, and a copy of the main file alone would
    // not carry them: the operator's only way back would be missing exactly the
    // writes that happened just before the restore.
    const live = new BetterSqlite3(dbPath);
    live.pragma('journal_mode = WAL');
    live.prepare('INSERT INTO members (id) VALUES (?)').run('live-3-in-wal');
    const stagedDb = join(workDir, 'staged.db');
    const stagedWal = join(workDir, 'staged.db-wal');
    writeFileSync(stagedDb, readFileSync(dbPath));
    writeFileSync(stagedWal, readFileSync(`${dbPath}-wal`));
    live.close();
    writeFileSync(dbPath, readFileSync(stagedDb));
    writeFileSync(`${dbPath}-wal`, readFileSync(stagedWal));

    const res = runRemote(publishSnapshot(['snapshot-1']));
    expect(res.status, res.stderr).toBe(0);

    const aside = asideCopies();
    expect(aside).toHaveLength(1);
    expect(memberIds(join(dbDir, aside[0]))).toContain('live-3-in-wal');
  });

  it('refuses a corrupt snapshot without stopping anything', () => {
    // The ordering that makes a failed restore a non-event: verification happens
    // while the site is still serving, so a bad artifact costs nothing.
    const key = 'routine/2026/08/21/corrupt.db.gz';
    const target = join(s3Dir, HOST_BUCKET, key);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, gzipSync(Buffer.from('this is not a database')));

    const res = runRemote(key);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('integrity check');
    expect(res.stderr).toContain('Nothing was stopped');
    expect(calls()).not.toContain('systemctl stop');
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(asideCopies()).toHaveLength(0);
  });

  describe('a snapshot that is a copy of production', () => {
    /** The host env file, recording the environment the restore runs on. */
    function hostIs(env: string): void {
      writeFileSync(envPath, readFileSync(envPath, 'utf8').replace(/^FOOTBAG_ENV=.*$/m, `FOOTBAG_ENV=${env}`));
    }
    function copySnapshot(): string {
      return publishSnapshot(['copy-1'], 'routine/2026/08/21/copy.db.gz', {
        schema: LEVERS_SCHEMA,
        seed: (db) => insertSystemConfig(db, {
          config_key: 'production_copy', value_json: '"2026-08-21T00:00:00.000Z"',
          created_at: '2026-08-21T00:00:00.000Z', effective_start_at: '2026-08-21T00:00:00.000Z',
        }),
      });
    }

    // Defect caught: a stripped copy, every password and Stripe link gone, is
    // put in place as production's database and members can no longer sign in.
    it('is refused on production before anything is stopped, and the live database is untouched', () => {
      hostIs('production');
      const res = runRemote(copySnapshot());

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('is a copy of production');
      expect(calls()).not.toContain('systemctl stop');
      expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
      expect(asideCopies()).toHaveLength(0);
    });

    // Defect caught: a production drill of a copy reports PASSED about a database
    // production could never be recovered to.
    it('is refused by a production drill', () => {
      hostIs('production');
      const res = runRemote(copySnapshot(), undefined, { DRILL: '1' });

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('is a copy of production');
      expect(res.stdout).not.toContain('RESTORE DRILL PASSED');
    });

    // Defect caught: a snapshot whose marker cannot be read is taken as not a copy.
    it('is refused on production when the copy marker cannot be read', () => {
      hostIs('production');
      const res = runRemote(publishSnapshot(['snap-1']));

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('could not read whether the snapshot is a copy');
      expect(calls()).not.toContain('systemctl stop');
      expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    });

    // Defect caught: a run installing a copy of production on staging takes an
    // unstripped production snapshot from the same bucket, putting every
    // member's credentials on the internet-facing staging host.
    it('refuses on staging, before anything is stopped, an object that is not a copy when a copy was asked for', () => {
      hostIs('staging');
      const res = runRemote(publishSnapshot(['prod-1'], 'staging-copy/footbag-20260821T000000Z-copy.db.gz',
        { schema: LEVERS_SCHEMA }), undefined, { PRODUCTION_COPY: '1' });

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('is not a copy of production (no production_copy row)');
      expect(calls()).not.toContain('systemctl stop');
      expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    });

    // Defect caught: the presence check refusing the copy it exists to let through.
    it('installs a marked copy on staging when a copy was asked for', () => {
      hostIs('staging');
      const res = runRemote(copySnapshot(), undefined, { PRODUCTION_COPY: '1' });

      expect(res.status, res.stderr).toBe(0);
      expect(memberIds(dbPath)).toEqual(['copy-1']);
      // Defect caught: testers meet a copy of production with no personas, and
      // work as the real members it holds.
      expect(calls()).toMatch(/docker compose .* exec -T web node dist\/testkit\/personaSeedRunner\.js/);
    });

    // Defect caught: a copy whose persona seed failed reported as installed.
    it('fails a copy install whose persona seed failed, naming the seed\'s words', () => {
      hostIs('staging');
      const res = runRemote(copySnapshot(), undefined, { PRODUCTION_COPY: '1', DOCKER_STUB_SEED_EXIT: '1' });

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('the persona seed failed (seeded 0 new personas)');
    });

    // Defect caught: a restore of staging's own backup seeded personas into
    // whatever it put back, or production seeded at all.
    it('seeds no personas on a restore that is not a production copy', () => {
      hostIs('staging');
      const res = runRemote(copySnapshot());
      expect(res.status, res.stderr).toBe(0);
      expect(calls()).not.toContain('personaSeedRunner');
    });

    // Defect caught: the refusal blocks production's own snapshots.
    it('lets production restore its own snapshot', () => {
      hostIs('production');
      const res = runRemote(publishSnapshot(['snapshot-1'], undefined, { schema: LEVERS_SCHEMA, seed: seedLeversOpen }));

      expect(res.status, res.stderr).toBe(0);
      expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    });

    // Defect caught: staging, whose database is meant to be a copy, cannot take one.
    it('restores onto a host below production', () => {
      hostIs('staging');
      const res = runRemote(copySnapshot());

      expect(res.status, res.stderr).toBe(0);
      expect(memberIds(dbPath)).toEqual(['copy-1']);
    });
  });

  it('refuses a snapshot that is not in the bucket, without stopping anything', () => {
    const res = runRemote('routine/2026/08/21/absent.db.gz');

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not download');
    expect(calls()).not.toContain('systemctl stop');
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
  });

  it('fetches from the bucket the caller named, not the host\'s own', () => {
    // The cutover rollback artifact lives in the DR bucket, which is not the one
    // the host is configured with. Defect caught: --bucket selects the snapshot
    // and prints the confirmation banner, then is dropped before the ssh wire,
    // so the host restores from its own bucket while displaying the DR one. The
    // failure is invisible: correct-looking provenance, wrong database, after
    // the live one has already been replaced.
    const DR = 'footbag-production-db-snapshots-dr';
    const key = publishSnapshot(
      ['from-dr'],
      'pre-flip/pre-cutover-20260905T000000Z/pre-cutover-20260905T000000Z.db.gz',
      { bucket: DR },
    );

    const res = runRemote(key, DR, { BUCKET_REGION: 'us-west-2' });

    expect(res.status).toBe(0);
    expect(calls()).toContain(`s3://${DR}/`);
    expect(calls()).not.toContain(`s3://${HOST_BUCKET}/`);
    // Defect caught: the backup copy fetched through the host's own region,
    // the one a regional outage takes away, rather than where it lives.
    expect(calls()).toContain(`s3 cp --region us-west-2 s3://${DR}/`);
    expect(memberIds(dbPath)).toEqual(['from-dr']);
  });

  it('falls back to the host\'s own bucket when the caller names none', () => {
    const key = publishSnapshot(['from-host']);

    const res = runRemote(key);

    expect(res.status).toBe(0);
    expect(calls()).toContain(`s3://${HOST_BUCKET}/`);
    expect(memberIds(dbPath)).toEqual(['from-host']);
  });

  it('restores an uncompressed snapshot as readily as a gzipped one', () => {
    // The pre-cutover snapshot now gzips, matching the routine stream. This
    // covers the assumption rather than the format: assuming compression is what
    // made the uncompressed artifact unreadable, and it failed at the one moment
    // there was nothing to fall back to. Detect, do not assume.
    const key = publishSnapshot(['plain-1'], 'pre-flip/plain/snap.db', { compress: false });

    const res = runRemote(key);

    expect(res.status).toBe(0);
    expect(memberIds(dbPath)).toEqual(['plain-1']);
  });

  it('refuses when the write-ahead-log checkpoint reports busy, rather than copying an incomplete database aside', () => {
    // The defect this pins: `PRAGMA wal_checkpoint` sets its first column to 1
    // when it could NOT complete, and sqlite3 still exits 0. The old code sent
    // that row to /dev/null and tested only the exit status, so a busy
    // checkpoint reported success and the copy taken next silently omitted
    // committed transactions still in the WAL — losing exactly the data the
    // copy existed to preserve. A stub standing in for a busy result is the only
    // way to reach that branch deterministically.
    writeFileSync(join(binDir, 'sqlite3'), [
      '#!/usr/bin/env bash',
      // Only the checkpoint call is faked busy; every other query passes through.
      'if [[ "$*" == *wal_checkpoint* ]]; then echo "5000"; echo "1|-1|-1"; exit 0; fi',
      `exec ${JSON.stringify(process.env.SQLITE3_BIN ?? '/usr/bin/sqlite3')} "$@"`,
    ].join('\n'));
    chmodSync(join(binDir, 'sqlite3'), 0o755);

    const res = runRemote(publishSnapshot(['snapshot-1']));

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('checkpoint');
    // The database is untouched and no copy was taken, which is the point: the
    // refusal lands before anything is replaced.
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(asideCopies()).toHaveLength(0);
    // And the host is left as it was found: service back up, backup timer back
    // on. A timer left stopped is a silent loss of the recovery point that
    // nothing surfaces until the stale-backup alarm breaches.
    expect(calls()).toContain('systemctl start footbag\n');
    expect(calls()).toContain('systemctl start footbag-backup.timer');
  });

  it('refuses a host whose env names no snapshot bucket', () => {
    writeFileSync(envPath, `FOOTBAG_ENV=test\nFOOTBAG_DB_DIR=${dbDir}\n`);
    const res = runRemote(publishSnapshot(['snapshot-1']));

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('BACKUP_S3_BUCKET');
    expect(calls()).not.toContain('systemctl stop');
  });

  it('reports what the snapshot holds and what it would replace', () => {
    // Reported rather than judged: a count this script called "too low" would be
    // a guess about which snapshot was meant.
    const res = runRemote(publishSnapshot(['snapshot-1']));

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('snapshot contents:');
    expect(res.stdout).toContain('database in place:');
    expect(res.stdout).toContain('members=1');
    expect(res.stdout).toContain('members=2');
  });

  // Defect caught: an operator who restored an in-place database cannot tell how
  // recent the data they put back is, since only the drill reported it.
  it('reports the newest audit row of the database it put in place', () => {
    const key = publishSnapshot(['snapshot-1'], undefined, {
      extraSql: `INSERT INTO audit_entries (id, occurred_at) VALUES
        ('audit_old', '2026-08-20T00:00:00.000Z'), ('audit_new', '2026-08-21T09:30:00.000Z');`,
    });

    const res = runRemote(key);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Newest audit row: 2026-08-21T09:30:00.000Z');
  });
});

describe('a restore onto live production never silently goes back in time', () => {
  /** The audit columns the newest-row rule reads, beside the reporting tables. */
  const AUDITED_SCHEMA = FIXTURE_SCHEMA.replace(
    'CREATE TABLE audit_entries (id TEXT PRIMARY KEY, occurred_at TEXT, action_type TEXT);',
    'CREATE TABLE audit_entries (id TEXT PRIMARY KEY, occurred_at TEXT, action_type TEXT, created_by TEXT, actor_member_id TEXT);',
  );
  const audit = (rows: [string, string][]) => (db: BetterSqlite3.Database): void => {
    const insert = db.prepare("INSERT INTO audit_entries (id, occurred_at, action_type, created_by) VALUES (?, ?, 'member.update', 'member')");
    for (const [id, at] of rows) insert.run(id, at);
  };
  const T1 = '2026-08-21T05:00:00.000Z';
  const T2 = '2026-08-21T05:07:00.000Z';
  const T3 = '2026-08-21T05:09:00.000Z';

  beforeEach(() => {
    // The database in place: two members acted, the second after the snapshot below.
    rmSync(dbPath, { force: true });
    seedDb(dbPath, ['live-1', 'live-2'], AUDITED_SCHEMA, '', audit([['audit_1', T1], ['audit_2', T2]]));
  });

  const older = (): string => publishSnapshot(['snapshot-1'], undefined, { schema: AUDITED_SCHEMA, seed: audit([['audit_1', T1]]) });

  // Defect caught: a live restore of an old snapshot discards every member's
  // actions since it, with nothing asking the operator whether they meant it.
  it('refuses a snapshot older than the database in place, naming the loss, before stopping anything', () => {
    const res = runRemote(older(), undefined, { CONTENT_CHECK: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${MARKED_ERROR}the snapshot is older than the database in place: it does not hold audit row audit_2`);
    expect(res.stderr).toContain(`1 audit row(s) written between ${T1} (the snapshot's newest) and ${T2}`);
    expect(res.stderr).toContain(`--accept-loss-since ${T2}`);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(calls()).not.toContain('systemctl stop footbag');
  });

  // Defect caught: the guard refuses every restore, so a real recovery is blocked.
  it('restores a snapshot holding the newest audit row of the database in place', () => {
    const key = publishSnapshot(['snapshot-1'], undefined, {
      schema: AUDITED_SCHEMA, seed: audit([['audit_1', T1], ['audit_2', T2], ['audit_3', T3]]),
    });
    const res = runRemote(key, undefined, { CONTENT_CHECK: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
  });

  // Defect caught: a deliberate roll-back cannot be made at all, or is made on
  // a time the operator never read.
  it('goes back only on the exact newest time of the database in place', () => {
    const wrong = runRemote(older(), undefined, { CONTENT_CHECK: '1', ACCEPT_LOSS_SINCE: T1 });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain(`--accept-loss-since ${T1} does not match the newest audit row of the database in place, which is now ${T2}`);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);

    const declared = runRemote(older(), undefined, { CONTENT_CHECK: '1', ACCEPT_LOSS_SINCE: T2 });
    expect(declared.status, declared.stdout + declared.stderr).toBe(0);
    expect(declared.stdout).toContain('declared loss accepted: 1 audit row(s)');
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    // Defect caught: the operator who declared the loss is never told where the
    // discarded writes are kept, so the members' actions cannot be re-applied.
    // Defect caught: the discarded writes are left only in routine/, which
    // keeps two days, so they expire before the members' actions are re-applied.
    const kept = /the 1 audit row\(s\) written between .* are kept for thirty days in s3:\/\/footbag-test-snapshots\/(quarantine\/(\d{8}T\d{6}Z)\/footbag-\d{8}T\d{6}Z\.db\.gz);/.exec(declared.stdout);
    expect(kept, declared.stdout).not.toBeNull();
    const keptKey = (kept as RegExpExecArray)[1];
    expect(readFileSync(join(s3Dir, 'footbag-test-snapshots', keptKey), 'utf8')).toBe('final\n');
  });

  // Defect caught: a declared-loss restore goes ahead although the discarded
  // writes could not be kept past routine/'s two days.
  it('refuses, restarting the service, when the discarded writes cannot be kept for thirty days', () => {
    const res = runRemote(older(), undefined, { CONTENT_CHECK: '1', ACCEPT_LOSS_SINCE: T2, AWS_COPY_FAILS: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${MARKED_ERROR}could not keep the database being replaced for thirty days`);
    expect(res.stderr).toContain('CopyObject operation: Access Denied');
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    const log = calls();
    expect(log.lastIndexOf('systemctl start footbag')).toBeGreaterThan(log.indexOf('systemctl stop footbag'));
  });

  // Defect caught: a member's action landing between the first check and the
  // stop is discarded under a declaration that never covered it.
  it('checks again once the service is stopped, and restarts it on a row written in between', () => {
    const res = runRemote(older(), undefined, {
      CONTENT_CHECK: '1', ACCEPT_LOSS_SINCE: T2, SYSTEMCTL_STOP_WRITES_AUDIT: T3,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`which is now ${T3}`);
    expect(res.stderr).toContain('Nothing was replaced; restarting the service.');
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    const log = calls();
    expect(log.lastIndexOf('systemctl start footbag')).toBeGreaterThan(log.indexOf('systemctl stop footbag'));
  });

  // Defect caught: a database whose newest row cannot be read is treated as
  // having nothing to lose.
  it('refuses when the newest audit row of the database in place cannot be read', () => {
    rmSync(dbPath, { force: true });
    seedDb(dbPath, ['live-1'], FIXTURE_SCHEMA.replace(/CREATE TABLE audit_entries[^;]*;/, ''));
    const res = runRemote(older(), undefined, { CONTENT_CHECK: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${MARKED_ERROR}could not read the newest audit row of the database in place`);
    expect(calls()).not.toContain('systemctl stop footbag');
  });

  const newest = (): string => publishSnapshot(['snapshot-1'], undefined, {
    schema: AUDITED_SCHEMA, seed: audit([['audit_1', T1], ['audit_2', T2]]),
  });
  const quarantined = (): string[] => {
    const dir = join(s3Dir, 'footbag-test-snapshots', 'quarantine');
    return existsSync(dir) ? readdirSync(dir).flatMap((stamp) => readdirSync(join(dir, stamp)).map((f) => join(dir, stamp, f))) : [];
  };

  // Defect caught: the database being replaced exists only on the disk the
  // restore is about to overwrite, and a lost host loses it with the restore;
  // or it is kept only in routine/, which expires in two days, because no audit
  // row was lost.
  it('replaces the database only once its final backup is proved in the bucket, and keeps that backup thirty days', () => {
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/final backup proved off the host: s3:\/\/footbag-test-snapshots\/routine\/\d{4}\/\d{2}\/\d{2}\/footbag-\d{8}T\d{6}Z\.db\.gz/);
    const kept = quarantined();
    expect(kept).toHaveLength(1);
    expect(readFileSync(kept[0], 'utf8')).toBe('final\n');
  });

  // Defect caught: a final backup that started after midnight UTC, named for
  // the next day, reads as missing, so a live restore falls back to uploading
  // the database as it stands although its backup is safely in the bucket.
  it('proves a final backup named on the day after the service stop', () => {
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1', SYSTEMCTL_BACKUP_NAMED_NEXT_DAY: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/final backup proved off the host: s3:\/\/footbag-test-snapshots\/routine\/\d{4}\/\d{2}\/\d{2}\/footbag-\d{8}T000000Z\.db\.gz/);
    const kept = quarantined();
    expect(kept).toHaveLength(1);
    expect(readFileSync(kept[0], 'utf8')).toBe('final\n');
  });

  /** The members of a database the restore uploaded compressed to quarantine/. */
  const quarantinedMembers = (path: string): string[] => {
    const raw = join(workDir, 'quarantined.db');
    writeFileSync(raw, gunzipSync(readFileSync(path)));
    return memberIds(raw);
  };

  // Defect caught: on a host rebuilt from a disk snapshot, the database in
  // place is one the backup refuses by design (it does not continue the stored
  // history), so the restore that would put the newest backup back refuses
  // forever and the site stays down; or it goes ahead with the stale database
  // kept nowhere off the host.
  it.each([
    ['ends refused, as a backup refusing a stale database does', { SYSTEMCTL_BACKUP_RESULT: 'exit-code' }],
    ['reports success and leaves nothing in the bucket', { SYSTEMCTL_BACKUP_WRITES_NOTHING: '1' }],
    ['cannot be looked for in the bucket', { AWS_LIST_FAILS: '1' }],
  ])('uploads the database being replaced as it stands, then restores, when the final backup %s', (_label, extra) => {
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1', ...extra });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    const kept = quarantined();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/quarantine\/(\d{8}T\d{6}Z)\/footbag-\1\.db\.gz$/);
    expect(quarantinedMembers(kept[0])).toEqual(['live-1', 'live-2']);
  });

  // Defect caught: an earlier backup from the same day, taken before the
  // service stopped, is taken for the final one, and the writes made since it
  // are replaced with no copy off the host.
  it('uploads the database as it stands when the only backup listed today is older than the service stop', () => {
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    const today = join(s3Dir, 'footbag-test-snapshots', 'routine', String(d.getUTCFullYear()), p(d.getUTCMonth() + 1), p(d.getUTCDate()));
    mkdirSync(today, { recursive: true });
    // A stamp sorting before any real time, so it is older than the stop
    // whatever the clock reads.
    writeFileSync(join(today, 'footbag-00000000T000000Z.db.gz'), gzipSync(Buffer.from('an older backup')));
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1', SYSTEMCTL_BACKUP_WRITES_NOTHING: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('no backup in s3://footbag-test-snapshots/routine/ is newer than the service stop');
    const kept = quarantined();
    expect(kept).toHaveLength(1);
    expect(quarantinedMembers(kept[0])).toEqual(['live-1', 'live-2']);
  });

  // Defect caught: with the final backup failed, a database is replaced
  // although its upload to quarantine/ never landed.
  it('refuses, restarting the service, when the final backup fails and the upload as it stands fails too', () => {
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1', SYSTEMCTL_BACKUP_RESULT: 'exit-code', AWS_UPLOAD_FAILS: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/could not upload \S+ to s3:\/\/footbag-test-snapshots\/quarantine\/\d{8}T\d{6}Z\/footbag-\d{8}T\d{6}Z\.db\.gz: upload failed: AccessDenied/);
    expect(res.stderr).toContain('Nothing was replaced; restarting the service.');
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    const log = calls();
    expect(log.lastIndexOf('systemctl start footbag\n')).toBeGreaterThan(log.indexOf('systemctl stop footbag'));
  });

  // Defect caught: restoring over an earlier restore whose erasure replay is
  // still pending refuses forever on live production, because the backup
  // refuses while the pending marker exists.
  it('restores over an earlier restore\'s pending snapshot without a final backup when the file is the one it installed', () => {
    writeFileSync(join(dbDir, '.erasure-replay-pending'),
      `snapshot=routine/earlier.db.gz\nbucket=footbag-test-snapshots\nbackup_timer_paused=1\ninstalled_inode=${statSync(dbPath).ino}\ninstalled_audit_id=audit_2\n`);
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1', SYSTEMCTL_TIMER_INACTIVE: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(res.stdout).toContain('s3://footbag-test-snapshots/routine/earlier.db.gz, put here by the earlier restore');
    expect(calls()).not.toContain('systemctl start footbag-backup.service');
  });

  // Defect caught: a file put at the path by hand after an earlier restore is
  // taken for that restore's snapshot and replaced with no copy off the host.
  it('proves a database off the host when the pending marker names a different file', () => {
    writeFileSync(join(dbDir, '.erasure-replay-pending'),
      `snapshot=routine/earlier.db.gz\nbucket=footbag-test-snapshots\nbackup_timer_paused=1\ninstalled_inode=${statSync(dbPath).ino + 1}\ninstalled_audit_id=audit_2\n`);
    const res = runRemote(newest(), undefined, { CONTENT_CHECK: '1', SYSTEMCTL_TIMER_INACTIVE: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(calls()).toContain('systemctl start footbag-backup.service');
    expect(quarantined()).toHaveLength(1);
  });

  // Defect caught: a database too damaged to read or back up can never be
  // restored over, or is replaced with no copy of it kept off the host.
  it('restores over a declared-damaged database once it and its log are uploaded as they stand', () => {
    rmSync(dbPath, { force: true });
    seedDb(dbPath, ['live-1'], FIXTURE_SCHEMA.replace(/CREATE TABLE audit_entries[^;]*;/, ''));
    writeFileSync(`${dbPath}-wal`, 'write-ahead log the damage left behind');
    const res = runRemote(older(), undefined, { CONTENT_CHECK: '1', LIVE_DB_DAMAGED: '1' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    const uploads = quarantined();
    expect(uploads.map((p) => p.split('/').pop()).sort()).toEqual(['footbag.db', 'footbag.db-wal']);
    expect(readFileSync(uploads.find((p) => p.endsWith('-wal'))!, 'utf8')).toBe('write-ahead log the damage left behind');
    expect(calls()).not.toContain('systemctl start footbag-backup.service');
  });

  // Defect caught: a damaged database replaced after an upload that never
  // landed, so its only copy is the one on the disk being restored over.
  it('refuses a declared-damaged restore whose upload fails, replacing nothing', () => {
    const res = runRemote(older(), undefined, { CONTENT_CHECK: '1', LIVE_DB_DAMAGED: '1', AWS_UPLOAD_FAILS: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/could not upload \S+ to s3:\/\/footbag-test-snapshots\/quarantine\/\d{8}T\d{6}Z\/footbag\.db: upload failed: AccessDenied/);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
  });

  // Defect caught: a restore that fails after the swap puts a damaged database
  // back without its write-ahead log, dropping the committed rows only the log
  // held while saying the previous database is back.
  it('puts a damaged database back with its write-ahead log when the restored copy cannot be served', () => {
    rmSync(dbPath, { force: true });
    seedDb(dbPath, ['live-1']);
    writeFileSync(`${dbPath}-wal`, 'write-ahead log the damage left behind');
    const res = runRemote(older(), undefined, { LIVE_DB_DAMAGED: '1', PRE_FLIP: '1', PAUSE_BODY_B64: '' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Putting the previous database back');
    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('write-ahead log the damage left behind');
    rmSync(`${dbPath}-wal`);
    expect(memberIds(dbPath)).toEqual(['live-1']);
  });

  // Defect caught: the guard arms before go-live, blocking the rebuilds and
  // wipes the pre-live phase is designed around.
  it('lets an older snapshot through while the check is not armed', () => {
    const res = runRemote(older());
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
  });
});

describe('a cutover rollback restore comes up with payments and outbound mail paused', () => {
  // The pre-flip snapshot is taken before either lever is paused, and both
  // levers are rows in the database a restore replaces, so a pause set before
  // the restore is overwritten by it. The restore therefore sets both on the
  // restored copy itself.
  const PRE_FLIP_KEY = 'pre-flip/pre-cutover-20261215T000000Z/pre-cutover-20261215T000000Z.db.gz';
  const preFlip = (extra?: NodeJS.ProcessEnv) => runRemote(PRE_FLIP_KEY, undefined, {
    PRE_FLIP: '1', PAUSE_BODY_B64, ...(extra ?? {}),
  });
  const firstStart = () => calls().split('\n').find((l) => l.startsWith('levers at start:'));

  // Defect caught: the restored service resending, from the snapshot's outbox,
  // mail members were already sent, and offering a checkout against a database
  // about to be reconciled, because it started with both levers open.
  it('pauses both levers on the restored copy before the service first starts', () => {
    publishSnapshot(['snapshot-1'], PRE_FLIP_KEY, { schema: LEVERS_SCHEMA, seed: seedLeversOpen });
    const res = preFlip();

    expect(res.status, res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(leverStates(dbPath)).toEqual({ payments_paused: '1', email_outbox_paused: '1' });
    expect(firstStart()).toBe('levers at start: email_outbox_paused=1 payments_paused=1');
    // Defect caught: an operator unpausing a restored database that still lacks
    // the first administrator and the other repairs the snapshot predates.
    expect(res.stdout).toContain('PAUSED');
    expect(res.stdout).toContain('post-load repairs');
  });

  // Defect caught: a replay left pending and finished later with the resume
  // command, which starts the service on whatever the database then holds.
  it('has both pauses in place even when the erasure replay fails and holds the site down', () => {
    publishSnapshot(['snapshot-1'], PRE_FLIP_KEY, { schema: LEVERS_SCHEMA, seed: seedLeversOpen });
    const res = preFlip({ DOCKER_STUB_EXIT: '1' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(leverStates(dbPath)).toEqual({ payments_paused: '1', email_outbox_paused: '1' });
  });

  // Defect caught: a restored database coming up with its levers open because a
  // pause that could not be written was reported and then walked past.
  it.each([
    ['the snapshot has no lever table to write to', { schema: FIXTURE_SCHEMA }, {}],
    ['the pause body did not arrive with the restore', { schema: LEVERS_SCHEMA, seed: seedLeversOpen }, { PAUSE_BODY_B64: '' }],
    ['the lever body exits cleanly without reading the pause back',
      { schema: LEVERS_SCHEMA, seed: seedLeversOpen },
      { PAUSE_BODY_B64: Buffer.from('#!/usr/bin/env bash\nexit 0\n').toString('base64') }],
  ])('puts the previous database back and fails when %s', (_label, snap, extra) => {
    publishSnapshot(['snapshot-1'], PRE_FLIP_KEY, snap);
    const res = preFlip(extra as NodeJS.ProcessEnv);

    expect(res.status).toBe(1);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(res.stderr.split('\n').some((l) => l.startsWith(MARKED_ERROR) && l.includes('restored database')))
      .toBe(true);
    expect(calls()).not.toContain('runErasureReplay.js');
    expect(res.stdout).not.toContain('DATABASE RESTORED');
  });

  // Defect caught: an ordinary restore to the latest good backup pausing the
  // levers nobody asked it to, taking payments and mail down after recovery.
  it('leaves the levers as the snapshot holds them on an ordinary restore', () => {
    const key = publishSnapshot(['snapshot-1'], 'routine/2026/12/20/footbag-20261220T120000Z.db.gz', {
      schema: LEVERS_SCHEMA, seed: seedLeversOpen,
    });
    const res = runRemote(key, undefined, { PAUSE_BODY_B64 });

    expect(res.status, res.stderr).toBe(0);
    expect(leverStates(dbPath)).toEqual({ payments_paused: '0', email_outbox_paused: '0' });
    expect(res.stdout).not.toContain('post-load repairs');
  });
});

describe('restoring onto a host that has no database yet', () => {
  const owner = `${process.getuid!()}:${process.getgid!()}`;
  // The release a first install leaves on the host: its compose files, beside
  // the unit and the images the stand-ins answer for.
  function release(): string {
    const dir = join(workDir, 'release-docker');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    writeFileSync(join(dir, 'docker-compose.prod.yml'), 'services: {}\n');
    return dir;
  }

  // Defect caught: a rebuilt host after go-live, where the rebuild deploy is
  // refused for good, has no scripted way to get its database back, because the
  // restore refuses a host with nothing to restore over.
  it('restores onto a host with no database, the directory and file owned by the container account', () => {
    rmSync(dbDir, { recursive: true, force: true });
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, { ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: release() });

    expect(res.status, res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(`${statSync(dbPath).uid}:${statSync(dbPath).gid}`).toBe(owner);
    expect(res.stdout).toContain('created an empty placeholder owned by the container account');
    expect(res.stderr).toContain('SYNTHETIC: RESTORE_CONTAINER_OWNER');
    expect(calls()).toContain('systemctl start footbag');
  });

  it('restores onto a host whose release is installed and its service not running, replaying before it starts the service', () => {
    // The live production rebuilt onto a fresh instance: the first install left
    // the unit installed and inactive. Defect caught: the restore could not run
    // there, or started the service before the erasure replay.
    rmSync(dbDir, { recursive: true, force: true });
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: release(), SYSTEMCTL_SERVICE_INACTIVE: '1',
    });
    expect(res.status, res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    const log = calls();
    expect(log.indexOf('runErasureReplay.js')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('runErasureReplay.js')).toBeLessThan(log.search(/^systemctl start footbag$/m));
  });

  it('refuses a host that does not carry the release the replay runs in, creating nothing', () => {
    // Defect caught: run before any deploy, the restore put the database in
    // place, its erasure replay had no compose files or images to run in, and
    // the pending marker then held a service that did not exist.
    rmSync(dbDir, { recursive: true, force: true });
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: join(workDir, 'no-release'), SYSTEMCTL_NO_UNIT: '1',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/does not carry the release the restore runs in/);
    expect(res.stderr).toMatch(/footbag\.service/);
    expect(res.stderr).toMatch(/deploy-code\.sh --first-install/);
    expect(existsSync(dbPath)).toBe(false);
    expect(calls()).not.toContain('systemctl stop footbag');
  });

  it('leaves a service that was not running stopped when it refuses after the stop', () => {
    // Defect caught: a refusal "restarted" a service the first install had left
    // stopped, starting the site on an empty placeholder, whose new database the
    // restore then refuses as not empty.
    rmSync(dbDir, { recursive: true, force: true });
    const failingDu = join(workDir, 'no-du');
    mkdirSync(failingDu, { recursive: true });
    writeFileSync(join(failingDu, 'du'), ['#!/usr/bin/env bash', 'exit 1'].join('\n'));
    chmodSync(join(failingDu, 'du'), 0o755);
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: release(), SYSTEMCTL_SERVICE_INACTIVE: '1',
      PATH: `${failingDu}:${binDir}:${process.env.PATH ?? ''}`,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not measure the database');
    expect(calls()).not.toMatch(/^systemctl start footbag$/m);
    expect(res.stderr).toMatch(/was not running before this restore, and is left stopped/);
    // Defect caught: the refused run leaves its empty placeholder behind, so
    // the next bootstrap reads the host as holding a database and deploys onto it.
    expect(existsSync(dbPath)).toBe(false);
  });

  // Defect caught: a fresh instance after go-live can never get its database
  // back, because the live content check reads the empty placeholder and
  // refuses, and its final backup of nothing fails.
  it('restores onto an empty host on live production with nothing to compare and no final backup', () => {
    rmSync(dbDir, { recursive: true, force: true });
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      ONTO_EMPTY: '1', CONTENT_CHECK: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: release(), SYSTEMCTL_SERVICE_INACTIVE: '1',
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(calls()).not.toContain('systemctl start footbag-backup.service');
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(true);
  });

  // Defect caught: a placeholder a killed run left behind blocks every later
  // --onto-empty restore, with no scripted way to clear it.
  it('takes an empty file a killed run left as no database', () => {
    writeFileSync(dbPath, '');
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: release(), SYSTEMCTL_SERVICE_INACTIVE: '1',
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
  });

  // Defect caught: an empty main file beside a write-ahead log holding writes
  // is taken for an empty host, and the writes are discarded.
  it('refuses an empty file with a write-ahead log beside it, changing nothing', () => {
    writeFileSync(dbPath, '');
    writeFileSync(`${dbPath}-wal`, 'writes not yet folded in');
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner, RESTORE_COMPOSE_DIR: release(),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('-wal exists beside an empty');
    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('writes not yet folded in');
    expect(calls()).not.toContain('systemctl stop footbag');
  });

  // Defect caught: the bare-host flag stands in for the ordinary restore and a
  // real database is replaced without being treated as one.
  it('refuses the flag on a host that already has a database, changing nothing', () => {
    const before = memberIds(dbPath);
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key, undefined, { ONTO_EMPTY: '1', RESTORE_CONTAINER_OWNER: owner });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('exists, so this host is not empty. Nothing was changed.');
    expect(memberIds(dbPath)).toEqual(before);
    expect(calls()).not.toContain('systemctl stop footbag');
  });

  it('still refuses a host with no database when the flag is absent, and names it', () => {
    rmSync(dbPath, { force: true });
    const key = publishSnapshot(['snapshot-1']);
    const res = runRemote(key);

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('nothing to restore over. On a host built from nothing, pass --onto-empty.');
    expect(calls()).not.toContain('systemctl stop footbag');
  });
});

describe('a restore whose erasure replay has not completed', () => {
  const marker = (): string => join(dbDir, '.erasure-replay-pending');
  const timerStarted = (): boolean => /^systemctl start footbag-backup\.timer$/m.test(calls());

  // Defect caught: the exit trap restarted the backup timer on every exit, so a
  // failed replay had the un-erased database backed up within minutes, into a
  // stream whose promoted generations replicate to an object-locked bucket.
  it('keeps the backup timer stopped when the replay fails', () => {
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, { DOCKER_STUB_EXIT: '1' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(calls()).toContain('systemctl stop footbag-backup.timer');
    expect(timerStarted()).toBe(false);
    expect(res.stderr).toContain('Backups are PAUSED');
  });

  // Defect caught: a failure after the snapshot went in place but before the
  // replay ran (here the hand-over to the application's account) left the
  // un-erased database in place and the trap restarted the backups anyway.
  it('keeps the backup timer stopped when a step between the swap and the replay fails', () => {
    const failing = join(workDir, 'failing-chown');
    mkdirSync(failing, { recursive: true });
    writeFileSync(join(failing, 'chown'), '#!/usr/bin/env bash\nexit 1\n');
    chmodSync(join(failing, 'chown'), 0o755);

    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      PATH: `${failing}:${binDir}:${process.env.PATH ?? ''}`,
    });

    expect(res.status).toBe(PENDING_EXIT);
    expect(memberIds(dbPath)).toEqual(['snapshot-1']);
    expect(timerStarted()).toBe(false);
    expect(calls()).not.toMatch(/^systemctl start footbag$/m);
    expect(existsSync(marker())).toBe(true);
  });

  // Defect caught: an interrupt in the window ran the cleanup, which restarted
  // the backups, and then the restore carried on from where it was.
  it('keeps the backup timer stopped when the run is terminated inside the window', () => {
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, { DOCKER_STUB_SIGNAL: 'TERM' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(timerStarted()).toBe(false);
    expect(calls()).not.toMatch(/^systemctl start footbag$/m);
    expect(res.stdout).not.toContain('DATABASE RESTORED');
    expect(existsSync(marker())).toBe(true);
  });

  // Defect caught: the backups resumed before the replay had re-applied the
  // erasures, or never resumed at all after a clean restore.
  it('restarts the backup timer after a successful replay, and only after it', () => {
    const res = runRemote(publishSnapshot(['snapshot-1']));

    expect(res.status, res.stderr).toBe(0);
    const log = calls();
    expect(timerStarted()).toBe(true);
    expect(log.indexOf('runErasureReplay.js'))
      .toBeLessThan(log.indexOf('systemctl start footbag-backup.timer'));
    expect(existsSync(marker())).toBe(false);
  });

  // Defect caught: the only record of the pending window was the process
  // itself, so a reboot or a deploy's restart served the un-erased database and
  // the next scheduled backup shipped it.
  it('leaves a marker beside the database naming the snapshot it is waiting on', () => {
    const key = publishSnapshot(['snapshot-1']);
    runRemote(key, undefined, { DOCKER_STUB_EXIT: '1' });

    expect(readFileSync(marker(), 'utf8')).toContain(`snapshot=${key}`);
  });

  // Defect caught: putting the previous database back after a failed in-place
  // check left the marker behind, so the host refused to serve or back up a
  // database that never needed a replay.
  it('clears the marker and resumes everything when the previous database is put back', () => {
    const realSqlite = spawnSync('bash', ['-c', 'command -v sqlite3'], { encoding: 'utf8', ...SPAWN_GUARD })
      .stdout.trim();
    const failingCheck = join(workDir, 'in-place-check-fails');
    mkdirSync(failingCheck, { recursive: true });
    writeFileSync(join(failingCheck, 'sqlite3'), [
      '#!/usr/bin/env bash',
      `if [[ "$1" == ${JSON.stringify(dbPath)} && "$2" == "PRAGMA integrity_check;" ]]; then echo corrupt; exit 0; fi`,
      `exec ${JSON.stringify(realSqlite)} "$@"`,
    ].join('\n'));
    chmodSync(join(failingCheck, 'sqlite3'), 0o755);

    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      PATH: `${failingCheck}:${binDir}:${process.env.PATH ?? ''}`,
    });

    expect(res.status).toBe(1);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(existsSync(marker())).toBe(false);
    expect(calls()).toMatch(/^systemctl start footbag$/m);
    expect(timerStarted()).toBe(true);
  });

  // Defect caught: a second restore over a host whose first replay was still
  // pending found the timer already stopped, recorded that it had not paused it,
  // and so never resumed the backups after its own replay succeeded.
  it('resumes the backups an earlier pending restore paused once its own replay succeeds', () => {
    writeFileSync(marker(), 'snapshot=routine/earlier.db.gz\nbackup_timer_paused=1\n');
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, { SYSTEMCTL_TIMER_INACTIVE: '1' });

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(marker())).toBe(false);
    expect(timerStarted()).toBe(true);
  });
});

describe('finishing a pending erasure replay on the host', () => {
  const marker = (): string => join(dbDir, '.erasure-replay-pending');
  const resume = (extraEnv?: NodeJS.ProcessEnv) =>
    runRemote('', undefined, { RESUME_ERASURE_REPLAY: '1', ...(extraEnv ?? {}) });

  // Defect caught: a resume on a host with nothing pending ran the replay and
  // started the service on the strength of the operator's belief alone.
  it('refuses when no replay is pending, without running or starting anything', () => {
    const res = resume();

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no erasure replay is pending');
    expect(calls()).not.toContain('docker');
    expect(calls()).not.toContain('systemctl start');
  });

  // Defect caught: the marker cleared, or the site and backups started, before
  // the replay had succeeded.
  it('re-runs the replay, then clears the marker and starts the site and the backups', () => {
    writeFileSync(marker(), 'snapshot=routine/x.db.gz\nbackup_timer_paused=1\n');
    const res = resume();

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(marker())).toBe(false);
    const log = calls();
    const replayAt = log.indexOf('runErasureReplay.js');
    expect(replayAt).toBeGreaterThan(-1);
    expect(replayAt).toBeLessThan(log.search(/^systemctl start footbag$/m));
    expect(replayAt).toBeLessThan(log.indexOf('systemctl start footbag-backup.timer'));
  });

  it('keeps everything held when the replay fails again', () => {
    writeFileSync(marker(), 'snapshot=routine/x.db.gz\nbackup_timer_paused=1\n');
    const res = resume({ DOCKER_STUB_EXIT: '1' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(existsSync(marker())).toBe(true);
    expect(calls()).not.toContain('systemctl start');
  });

  // Defect caught: a resume cannot tell the restored file from one put in its
  // place afterwards, because the restore never recorded which file it was.
  it('records the file it put in place, by inode and newest audit row', () => {
    const key = publishSnapshot(['snapshot-1'], undefined, {
      seed: (db) => {
        db.prepare('INSERT INTO audit_entries (id, occurred_at, action_type) VALUES (?, ?, ?)').run('audit_old', '2026-08-01T00:00:00.000Z', 'member.update');
        db.prepare('INSERT INTO audit_entries (id, occurred_at, action_type) VALUES (?, ?, ?)').run('audit_snap_newest', '2026-08-02T00:00:00.000Z', 'member.update');
      },
    });
    const originalInode = statSync(dbPath).ino;
    runRemote(key, undefined, { DOCKER_STUB_EXIT: '1' });

    const m = readFileSync(marker(), 'utf8');
    expect(m).toContain(`installed_inode=${statSync(dbPath).ino}\n`);
    expect(m).toContain('installed_audit_id=audit_snap_newest\n');
    // Defect caught: a run stopped between the rename and the line above leaves
    // a resume unable to tell the snapshot from the database it replaced.
    expect(m).toContain(`superseded_inode=${originalInode}\n`);
    expect(m).toContain('snapshot_audit_id=audit_snap_newest\n');
  });

  // Defect caught: a restore stopped just after the snapshot went in place is
  // resumed as one that replaced nothing, so the restore is never declared and
  // every backup then refuses the restored database.
  it('declares the restore when the run stopped after the rename but before recording the file', () => {
    const db = new BetterSqlite3(dbPath);
    db.prepare('INSERT INTO audit_entries (id, occurred_at, action_type) VALUES (?, ?, ?)').run('audit_snap_newest', '2026-08-02T00:00:00.000Z', 'member.update');
    db.close();
    writeFileSync(marker(),
      `snapshot=routine/x.db.gz\nbackup_timer_paused=1\nsuperseded_inode=${statSync(dbPath).ino + 1}\nsnapshot_audit_id=audit_snap_newest\n`);
    // The stop came before the snapshot was handed to the service's account.
    chmodSync(dbPath, 0o644);
    const res = resume();

    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(true);
    expect(existsSync(marker())).toBe(false);
    // Defect caught: the snapshot is left as the stopped run left it, which the
    // replay's container, running as the service's account, cannot open, so
    // every resume fails and the site stays down.
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(statSync(dbPath).uid).toBe(statSync(dbDir).uid);
  });

  // Defect caught: a file somebody put at the path after a stop before the
  // record is taken for the snapshot and declared to the backups.
  it('holds everything when the file after such a stop lacks the snapshot\'s newest audit row', () => {
    writeFileSync(marker(),
      `snapshot=routine/x.db.gz\nbackup_timer_paused=1\nsuperseded_inode=${statSync(dbPath).ino + 1}\nsnapshot_audit_id=audit_snap_newest\n`);
    const res = resume();

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('does not hold audit row audit_snap_newest');
    expect(existsSync(marker())).toBe(true);
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(false);
  });

  // Defect caught: a marker torn after the inode line, carrying no audit row
  // to prove the file by, lets whatever sits at the path be declared as the
  // snapshot unchecked.
  it('holds everything when such a marker records no audit row to prove the file by', () => {
    writeFileSync(marker(),
      `snapshot=routine/x.db.gz\nbackup_timer_paused=1\nsuperseded_inode=${statSync(dbPath).ino + 1}\n`);
    const res = resume();

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('does not hold audit row unrecorded');
    expect(existsSync(marker())).toBe(true);
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(false);
  });

  // Defect caught: a stop before the rename, where the original is still in
  // place, is resumed as a restore and a break in the history is declared.
  it('declares nothing when the database recorded as being replaced is still in place', () => {
    writeFileSync(marker(),
      `snapshot=routine/x.db.gz\nbackup_timer_paused=1\nsuperseded_inode=${statSync(dbPath).ino}\nsnapshot_audit_id=audit_snap_newest\n`);
    const res = resume();

    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(false);
  });

  // Defect caught: a resume finishes the replay on a database somebody put in
  // place by hand after the restore, declares it to the backups as the restore,
  // and starts the site on it.
  it.each([
    ['a different file at the path', (): string => {
      // The restore recorded the file it renamed into place; a copy renamed
      // over it since is a different file at the same path.
      const recorded = statSync(dbPath).ino;
      const other = join(dbDir, 'other.db');
      copyFileSync(dbPath, other);
      renameSync(other, dbPath);
      return `installed_inode=${recorded}\ninstalled_audit_id=none\n`;
    }],
    ['the same file without the restored snapshot\'s newest audit row', (): string =>
      `installed_inode=${statSync(dbPath).ino}\ninstalled_audit_id=audit_snap_newest\n`],
  ])('refuses, holding everything, when it finds %s', (_label, install) => {
    writeFileSync(marker(), `snapshot=routine/x.db.gz\nbackup_timer_paused=1\n${install()}`);
    const res = resume();

    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/is not the file the restore put in place|does not hold audit row audit_snap_newest/);
    expect(existsSync(marker())).toBe(true);
    expect(calls()).not.toContain('runErasureReplay.js');
    expect(calls()).not.toContain('systemctl start');
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(false);
  });

  // Defect caught: a restore that stopped before replacing anything leaves a
  // marker no resume can clear, or one whose resume declares a break in the
  // backup history that never happened.
  it('finishes a marker that records no installed file without declaring a restore', () => {
    writeFileSync(marker(), 'snapshot=routine/x.db.gz\nbackup_timer_paused=1\n');
    const res = resume();

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(marker())).toBe(false);
    expect(calls()).toContain('runErasureReplay.js');
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(false);
    expect(res.stdout).toContain('no break in the backup history is declared');
  });
});

describe('declaring a restore to the backups', () => {
  const declared = (): string => join(dbDir, '.declared-restore');
  const fields = (): Record<string, string> => Object.fromEntries(
    readFileSync(declared(), 'utf8').trim().split('\n').map((l) => {
      const at = l.indexOf('=');
      return [l.slice(0, at), l.slice(at + 1)];
    }),
  );

  // Defect caught: after a restore, every backup refuses the restored database
  // as not continuing the stored history (the stop took one more backup after
  // the snapshot was chosen), so the host runs with no backups until someone
  // reads the journal; or the marker it writes cannot be read as unexpired.
  it('leaves a marker the backup accepts once, valid for six hours, after a restore in place', () => {
    const key = publishSnapshot(['snapshot-1']);
    const before = Math.floor(Date.now() / 1000);

    const res = runRemote(key);

    expect(res.status, res.stderr).toBe(0);
    const m = fields();
    expect(m.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(m.by).toContain(key);
    // budget-is-the-contract: the marker's own six-hour lifetime.
    const expires = Number(m.expires);
    expect(expires).toBeGreaterThanOrEqual(before + 6 * 3600);
    expect(expires).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 6 * 3600);
  });

  // Defect caught: a restore whose replay failed declares itself anyway, so the
  // marker outlives the pending window and later lets an unreplayed or stale
  // database through.
  it('writes no marker when the erasure replay fails', () => {
    const key = publishSnapshot(['snapshot-1']);

    const res = runRemote(key, undefined, { DOCKER_STUB_EXIT: '1' });

    expect(res.status).toBe(PENDING_EXIT);
    expect(existsSync(declared())).toBe(false);
  });

  // Defect caught: finishing a pending replay leaves backups refusing the
  // restored database, because only the uninterrupted path declared it.
  it('declares the restore when a pending replay is finished', () => {
    writeFileSync(join(dbDir, '.erasure-replay-pending'),
      `snapshot=routine/x.db.gz\nbackup_timer_paused=1\ninstalled_inode=${statSync(dbPath).ino}\ninstalled_audit_id=none\n`);

    const res = runRemote('', undefined, { RESUME_ERASURE_REPLAY: '1' });

    expect(res.status, res.stderr).toBe(0);
    expect(fields().expires).toMatch(/^\d+$/);
  });

  // Defect caught: a drill, which replaces nothing, declares a restore, so the
  // live host's next backup skips the lineage check.
  it('writes no marker on a drill', () => {
    const key = publishSnapshot(['snapshot-1']);

    const res = runRemote(key, undefined, { DRILL: '1' });

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(declared())).toBe(false);
  });
});

describe('pruning old database copies after a restore', () => {
  /** A stand-in for the shipped helper that records when it ran and with what. */
  const recordingPrune = (): string =>
    `prune_db_copies() { echo "prune $1" >> ${JSON.stringify(callLog)}; }`;

  // Defect caught: copies pruned before the restored service had proved itself,
  // removing a week-old way back from an operator whose restore did not come up.
  it('prunes only after the restored service reports ready', () => {
    const res = runRemoteShipped(publishSnapshot(['snapshot-1']), recordingPrune());

    expect(res.status, res.stderr).toBe(0);
    const log = calls();
    expect(log).toContain(`prune ${dbDir}`);
    expect(log.indexOf('wget')).toBeGreaterThan(-1);
    expect(log.indexOf('wget')).toBeLessThan(log.indexOf('prune '));
  });

  it('does not prune when the restored service never reports ready', () => {
    const res = runRemoteShipped(publishSnapshot(['snapshot-1']), recordingPrune(), {
      DOCKER_STUB_EXEC_EXIT: '1',
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the service did not become ready (not ready after 0s; the readiness route did not answer)');
    expect(calls()).not.toContain('prune ');
  });

  // Defect caught: the restore's own seven-day promise not kept, with copies of
  // the member database accumulating on the host.
  it('deletes a copy more than seven days old and keeps the one it just made', () => {
    const old = `footbag.db.pre-restore.${stampDaysAgo(8)}`;
    writeFileSync(join(dbDir, old), 'old copy');
    const res = runRemoteShipped(publishSnapshot(['snapshot-1']), readFileSync(PRUNE_LIB, 'utf8'));

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(dbDir, old))).toBe(false);
    expect(asideCopies()).toHaveLength(1);
  });

  // Defect caught: the drill, which promises to touch nothing the host keeps,
  // deleting the host's set-aside copies.
  it('never prunes during a drill', () => {
    const old = `footbag.db.pre-restore.${stampDaysAgo(8)}`;
    writeFileSync(join(dbDir, old), 'old copy');
    const res = runRemoteShipped(publishSnapshot(['snapshot-1']), readFileSync(PRUNE_LIB, 'utf8'), {
      DRILL: '1',
    });

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(dbDir, old))).toBe(true);
  });

  // Defect caught: a restore that had already succeeded reported as failed
  // because tidying up afterwards did not finish.
  it('warns, and still reports the restore done, when pruning fails', () => {
    const res = runRemoteShipped(publishSnapshot(['snapshot-1']), 'prune_db_copies() { return 1; }');

    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain(`${MARKED_WARN}pruning old database copies did not complete`);
    expect(res.stdout).toContain('DATABASE RESTORED');
  });
});

describe('the restore drill on a host', () => {
  /** A scratch root the drill's mktemp lands in, so a case can see what it left. */
  function scratchRoot(): string {
    const dir = join(workDir, 'scratch-root');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('proves the snapshot restores and answers queries, without touching the live database or the service', () => {
    // The drill is how the go-live backup gate is met without production data
    // leaving the production host. A drill that stopped the service, replaced
    // the live database or ran the erasure replay would turn a rehearsal into
    // an outage on the one host it exists to protect.
    const key = publishSnapshot(['snap-1', 'snap-2', 'snap-3'], undefined, {
      extraSql: `
        INSERT INTO payments (id) VALUES ('pay-1'), ('pay-2');
        INSERT INTO audit_entries (id, occurred_at) VALUES
          ('a-1', '2026-10-01T00:00:00.000Z'), ('a-2', '2026-10-05T12:00:00.000Z');
      `,
    });
    const res = runRemote(key, undefined, { DRILL: '1', TMPDIR: scratchRoot() });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('RESTORE DRILL PASSED');
    expect(res.stdout).toMatch(/Members:\s+3\n/);
    expect(res.stdout).toMatch(/Payments:\s+2\n/);
    expect(res.stdout).toContain('Newest audit:  2026-10-05T12:00:00.000Z');
    expect(res.stdout).toMatch(/Elapsed:\s+\d+s/);
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(asideCopies()).toHaveLength(0);
    expect(calls()).not.toContain('systemctl');
    expect(calls()).not.toContain('docker');
  });

  it('leaves no copy of the restored data behind on the host', () => {
    // The scratch directory holds a full copy of the member database. One left
    // behind is a second, unaudited copy of every member's personal data, and
    // a file deleted without shredding leaves its blocks readable on the disk.
    // The stand-in shred records each call and removes what it was given.
    writeFileSync(join(binDir, 'shred'), [
      '#!/usr/bin/env bash',
      `echo "shred $*" >> ${JSON.stringify(callLog)}`,
      'for f in "$@"; do [[ "$f" == -* ]] || rm -f -- "$f"; done',
    ].join('\n'));
    chmodSync(join(binDir, 'shred'), 0o755);
    const root = scratchRoot();
    const res = runRemote(publishSnapshot(['snap-1']), undefined, { DRILL: '1', TMPDIR: root });

    expect(res.status, res.stderr).toBe(0);
    expect(readdirSync(root)).toEqual([]);
    expect(calls()).toMatch(/^shred -u .*scratch-root\//m);
  });

  describe('the audit check: a snapshot taken after a known row was written', () => {
    const withRows = () => publishSnapshot(['snap-1'], undefined, {
      extraSql: `
        INSERT INTO audit_entries (id, occurred_at, action_type) VALUES
          ('a-1', '2026-11-29T09:00:00.000Z', 'auth.login_rate_limited'),
          ('a-2', '2026-11-29T10:15:30.000Z', 'payment.succeeded'),
          ('a-3', '2026-11-29T10:20:00.000Z', 'auth.login_rate_limited');
      `,
    });

    it.each([
      ['a row of the action at or after the time', { AUDIT_SINCE: '2026-11-29T10:20:00Z', AUDIT_ACTION: 'auth.login_rate_limited' }, '1 auth.login_rate_limited row(s) at or after 2026-11-29T10:20:00Z'],
      ['any row after the time, no action named', { AUDIT_SINCE: '2026-11-29T10:00:00Z' }, '2 audit row(s) at or after 2026-11-29T10:00:00Z'],
    ])('passes when the copy holds %s', (_label, env, line) => {
      // The passing cases for the refusals below; and a row written in the
      // very second named, which a plain string comparison of the stored
      // millisecond form would miss.
      const res = runRemote(withRows(), undefined, { DRILL: '1', TMPDIR: scratchRoot(), ...env });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain(`Audit since:   ${line}`);
    });

    it.each([
      ['no row of that action after the time', { AUDIT_SINCE: '2026-11-29T10:00:00Z', AUDIT_ACTION: 'admin.bootstrap_grant' }],
      ['rows of that action only before the time', { AUDIT_SINCE: '2026-11-29T10:20:01Z', AUDIT_ACTION: 'auth.login_rate_limited' }],
    ])('fails when the copy holds %s, as a snapshot taken before the row was written', (_label, env) => {
      // Defect caught: a disaster-recovery copy older than the write it should
      // carry read as proving the copy is current.
      const res = runRemote(withRows(), undefined, { DRILL: '1', TMPDIR: scratchRoot(), ...env });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(new RegExp(`holds no ${env.AUDIT_ACTION.replace('.', '\\.')} row at or after ${env.AUDIT_SINCE}, so it was taken before that row was written`));
      expect(res.stdout).not.toContain('RESTORE DRILL PASSED');
    });

    it('fails a time or action of the wrong shape before it reaches the query', () => {
      // Defect caught: a value written into the SQL the host runs.
      const res = runRemote(withRows(), undefined, { DRILL: '1', TMPDIR: scratchRoot(), AUDIT_SINCE: "2026-11-29T10:00:00Z') OR ('1'='1" });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('of the wrong shape');
    });
  });

  it('fails a snapshot that passes its integrity check but cannot answer the payment query', () => {
    // A well-formed file is not a usable restore. A snapshot missing a table the
    // site depends on passes PRAGMA integrity_check, and a drill judged on that
    // alone would record a recovery that could not serve the payments page.
    const withoutPayments = FIXTURE_SCHEMA.replace('CREATE TABLE payments (id TEXT PRIMARY KEY);', '');
    const key = publishSnapshot(['snap-1'], undefined, { schema: withoutPayments });
    const root = scratchRoot();
    const res = runRemote(key, undefined, { DRILL: '1', TMPDIR: root });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('restore drill FAILED');
    expect(memberIds(dbPath)).toEqual(['live-1', 'live-2']);
    expect(calls()).not.toContain('systemctl');
    expect(readdirSync(root)).toEqual([]);
  });
});

describe('the operator-facing restore script', () => {
  function runOperator(
    args: string[],
    env?: NodeJS.ProcessEnv,
  ): { status: number; stdout: string; stderr: string } {
    // The script settles and proves its identity before it searches the bucket,
    // through its own seams rather than the CLI on PATH, so a case that makes
    // that CLI unusable still makes it unusable for the search itself.
    const res = spawnSync('setsid', ['bash', OPERATOR_SCRIPT, ...args], {
      encoding: 'utf8',
      input: '',
      env: { ...(env ?? process.env), ...awsIdentityStubEnv(workDir) },
      ...SPAWN_GUARD,
    });
    return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  /**
   * An AWS seam that reads production not yet live and its email switch dark,
   * the state a pre-go-live run starts from, so a dry run that reads both gates
   * gets past them.
   */
  function withOpenGates(): NodeJS.ProcessEnv {
    const stub = join(workDir, 'open-gates-aws');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      'if [[ " $* " == *" ssm get-parameter "*production_live* ]]; then echo false; exit 0; fi',
      'if [[ " $* " == *" ssm get-parameter "*email_send_armed* ]]; then echo dark; exit 0; fi',
      'exit 0',
    ].join('\n'));
    chmodSync(stub, 0o755);
    return { ...process.env, RESTORE_DB_AWS_BIN: stub };
  }

  /**
   * An AWS CLI that answers the way an unusable one does: 253 is what it returns
   * when the environment or profile it was told to use does not resolve, which is
   * the state of any machine that holds no credentials for this account.
   */
  function withBrokenAws(): NodeJS.ProcessEnv {
    const stubDir = join(workDir, 'broken-bin');
    mkdirSync(stubDir, { recursive: true });
    const stub = join(stubDir, 'aws');
    writeFileSync(stub, ['#!/usr/bin/env bash', 'exit 253'].join('\n'));
    chmodSync(stub, 0o755);
    return { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
  }

  it('never picks a routine snapshot when the rollback artifact was asked for', () => {
    // The trap this pins: both classes replicate to the DR bucket, where ~1,200
    // routine objects sit beside one pre-flip artifact. A search across both
    // prefixes sorted by recency picks a routine snapshot every time, because
    // one lands every five minutes. That is a silent restore of the wrong point
    // in time during the cutover rollback, which is the moment with nothing
    // behind it. The two classes are therefore never searched together.
    const res = runOperator([
      '--target', 'production', '--pre-flip', '--bucket', 'footbag-production-db-snapshots-dr', '--dry-run',
    ], withOpenGates());

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('pre-flip/');
    expect(res.stdout).not.toContain('routine/');
  });

  it('drills the rollback artifact itself, in scratch, without replacing anything', () => {
    // Defect caught: the cutover's rollback snapshot verified only by a drill of
    // some other snapshot, or the drill flag dropped when the artifact is asked
    // for, turning a verification on the day of the flip into a live restore.
    const res = runOperator([
      '--target', 'production', '--drill', '--pre-flip',
      '--bucket', 'footbag-production-db-snapshots-dr', '--dry-run',
    ]);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('prefix pre-flip/');
    expect(res.stdout).toContain('The live database and the service are not touched.');
  });

  it('searches every retention generation by default, and says so', () => {
    // The producer keeps the fine-grained stream for two days and promotes an
    // hourly and a daily point out of it, so a search confined to the raw
    // stream would find nothing older than two days, and nothing whatever in
    // the disaster-recovery bucket, which carries only the promoted generations.
    const res = runOperator(['--target', 'production', '--drill', '--dry-run']);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('routine/');
    expect(res.stdout).toContain('hourly/');
    expect(res.stdout).toContain('daily/');
    expect(res.stdout).not.toContain('pre-flip/');
  });

  it('picks the newest point across tiers, not the alphabetically last tier', () => {
    // Tier names do not sort in time order, so concatenating the listings and
    // taking the last line would always answer with the raw stream whatever its
    // age. Here the newest point lives in the hourly tier while the raw stream
    // holds an older one, which is exactly the shape of a restore reaching
    // further back than the two-day window.
    const stubDir = join(workDir, 'tiered-bin');
    mkdirSync(stubDir, { recursive: true });
    const stub = join(stubDir, 'aws');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      'args="$*"',
      'case "$args" in',
      // Snapshots written before the backup recorded their contents.
      '  *"head-object"*) printf "None\\tNone\\n"; exit 0 ;;',
      '  *"/routine/"*) echo "2026-09-01 00:00:00 100 routine/2026/09/01/footbag-20260901T000000Z.db.gz"; exit 0 ;;',
      '  *"/hourly/"*)  echo "2026-09-04 00:00:00 100 hourly/2026/09/04/footbag-20260904T000000Z.db.gz"; exit 0 ;;',
      '  *"/daily/"*)   echo "2026-09-03 00:00:00 100 daily/2026/09/03/footbag-20260903T000000Z.db.gz"; exit 0 ;;',
      'esac',
      'exit 1',
    ].join('\n'));
    chmodSync(stub, 0o755);

    const local = join(workDir, 'tiered.db');
    const res = runOperator(
      ['--to-local', local, '--source', 'staging'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.stdout).toContain('hourly/2026/09/04/footbag-20260904T000000Z.db.gz');
    expect(res.stdout).not.toContain('snapshot: s3://footbag-staging-snapshots/routine/');
  });

  it('picks the newest snapshot within a tier by its name, not by when the object was last written', () => {
    // Defect caught: a restore that puts an older database in place because an
    // older snapshot's object was rewritten later (a replication or copy sets a
    // new upload time), so ordering the listing by upload time ranks it newest.
    // The key carries the snapshot's own UTC time and is the only true order.
    const stubDir = join(workDir, 'rewritten-bin');
    mkdirSync(stubDir, { recursive: true });
    const stub = join(stubDir, 'aws');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      'args="$*"',
      'case "$args" in',
      '  *"head-object"*) printf "None\\tNone\\n"; exit 0 ;;',
      '  *"/routine/"*)',
      '    echo "2026-09-02 00:00:05 100 routine/2026/09/02/footbag-20260902T000000Z.db.gz"',
      '    echo "2026-09-09 08:00:00 100 routine/2026/09/01/footbag-20260901T000000Z.db.gz"',
      '    exit 0 ;;',
      '  *"/hourly/"*|*"/daily/"*) exit 0 ;;',
      'esac',
      'exit 1',
    ].join('\n'));
    chmodSync(stub, 0o755);

    const local = join(workDir, 'rewritten.db');
    const res = runOperator(
      ['--to-local', local, '--source', 'staging'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.stdout).toContain('routine/2026/09/02/footbag-20260902T000000Z.db.gz');
    expect(res.stdout).not.toContain('footbag-20260901T000000Z.db.gz');
  });

  /**
   * A stand-in CLI for the recovery region: the locked DR bucket holds the
   * hourly and daily points and an old routine copy, the routine DR bucket
   * beside it holds the five-minute stream. A listing answers only for the
   * bucket and prefix it names, so a search of the wrong bucket finds nothing.
   * Every call is logged.
   */
  function recoveryRegionStub(routineKey: string, hourlyKey: string, routineError = ''): { stubDir: string; log: string } {
    const stubDir = join(workDir, 'recovery-bin');
    mkdirSync(stubDir, { recursive: true });
    const log = join(workDir, 'recovery-calls.log');
    const stub = join(stubDir, 'aws');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(log)}`,
      'args="$*"',
      'case "$args" in',
      '  *"head-object"*) printf "None\\tNone\\n"; exit 0 ;;',
      routineError
        ? `  *"s3://footbag-staging-snapshots-routine-dr/routine/"*) echo ${JSON.stringify(routineError)} >&2; exit 1 ;;`
        : `  *"s3://footbag-staging-snapshots-routine-dr/routine/"*) echo "2026-09-04 00:00:00 100 ${routineKey}"; exit 0 ;;`,
      '  *"s3://footbag-staging-snapshots-dr/routine/"*) echo "2026-06-01 00:00:00 100 routine/2026/06/01/footbag-20260601T000000Z.db.gz"; exit 0 ;;',
      `  *"s3://footbag-staging-snapshots-dr/hourly/"*) echo "2026-09-04 00:00:00 100 ${hourlyKey}"; exit 0 ;;`,
      '  *"s3://footbag-staging-snapshots-dr/daily/"*) echo "2026-09-04 00:00:00 100 daily/2026/09/04/footbag-20260904T000000Z.db.gz"; exit 0 ;;',
      'esac',
      'exit 1',
    ].join('\n'));
    chmodSync(stub, 0o755);
    return { stubDir, log };
  }

  // Defect caught: after the loss of the primary region the operator names the
  // locked DR bucket, which carries only the hourly and daily points, and the
  // restore returns the database up to an hour old although a copy five
  // minutes old sits in the routine DR bucket beside it.
  it('reaches the newest routine copy in the routine DR bucket when the locked DR bucket is named', () => {
    const routine = 'routine/2026/09/04/footbag-20260904T225500Z.db.gz';
    const { stubDir, log } = recoveryRegionStub(routine, 'hourly/2026/09/04/footbag-20260904T220000Z.db.gz');

    const res = runOperator(
      ['--to-local', join(workDir, 'region-loss.db'), '--source', 'staging', '--bucket', 'footbag-staging-snapshots-dr'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.stdout).toContain(`snapshot: s3://footbag-staging-snapshots-routine-dr/${routine}`);
    const calls = readFileSync(log, 'utf8').split('\n');
    // The pick is fetched from the bucket it was found in, in the recovery region.
    const fetch = calls.find((l) => l.includes(' cp '));
    expect(fetch, 'the chosen snapshot was never fetched').toBeDefined();
    expect(fetch).toContain(`s3://footbag-staging-snapshots-routine-dr/${routine}`);
    expect(fetch).toContain('--region us-west-2');
    // routine/ is searched in the routine bucket, never in the locked one,
    // whose routine/ holds only copies replicated before the stream had its own.
    expect(calls.some((l) => l.includes('s3://footbag-staging-snapshots-dr/routine/'))).toBe(false);
  });

  // Defect caught: an operator who names a five-minute copy and the locked DR
  // bucket is sent to the locked bucket, which does not carry it, and the
  // restore fails in the middle of a region loss.
  it('fetches a routine copy the operator names from the routine DR bucket too', () => {
    const named = 'routine/2026/09/04/footbag-20260904T225500Z.db.gz';
    const { stubDir, log } = recoveryRegionStub(named, 'hourly/2026/09/04/footbag-20260904T220000Z.db.gz');

    runOperator(
      ['--to-local', join(workDir, 'named.db'), '--source', 'staging', '--bucket', 'footbag-staging-snapshots-dr', '--snapshot', named],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    const fetch = readFileSync(log, 'utf8').split('\n').find((l) => l.includes(' cp '));
    expect(fetch, 'the named snapshot was never fetched').toBeDefined();
    expect(fetch).toContain(`s3://footbag-staging-snapshots-routine-dr/${named}`);
  });

  // Defect caught: a routine copy chosen merely for living in the routine
  // bucket, when replication of the stream had stalled and the locked
  // bucket's hourly point is newer.
  it('still picks the locked bucket\'s hourly point when it is newer than every routine copy', () => {
    const hourly = 'hourly/2026/09/04/footbag-20260904T230000Z.db.gz';
    const { stubDir } = recoveryRegionStub('routine/2026/09/04/footbag-20260904T120000Z.db.gz', hourly);

    const res = runOperator(
      ['--to-local', join(workDir, 'stalled.db'), '--source', 'staging', '--bucket', 'footbag-staging-snapshots-dr'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.stdout).toContain(`snapshot: s3://footbag-staging-snapshots-dr/${hourly}`);
  });

  // Defect caught: a routine DR bucket the credential cannot list read as an
  // empty one, so the restore silently falls back an hour instead of saying why.
  it('refuses with the CLI\'s words when the routine DR bucket cannot be listed', () => {
    const { stubDir } = recoveryRegionStub('', 'hourly/2026/09/04/footbag-20260904T220000Z.db.gz',
      'An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied');

    const res = runOperator(
      ['--to-local', join(workDir, 'denied-routine.db'), '--source', 'staging', '--bucket', 'footbag-staging-snapshots-dr'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/could not list s3:\/\/footbag-staging-snapshots-routine-dr\/routine\/: An error occurred \(AccessDenied\)/);
    expect(existsSync(join(workDir, 'denied-routine.db'))).toBe(false);
  });

  it('names the routine DR bucket in the dry run when the locked DR bucket is named, and not for the rollback', () => {
    // Defect caught: a rehearsal that hides which bucket the routine search
    // reaches; or the rollback artifact search widened to the routine stream.
    const plain = runOperator(['--target', 'production', '--drill', '--bucket', 'footbag-production-db-snapshots-dr', '--dry-run']);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain('routine/ in footbag-production-db-snapshots-routine-dr');
    const rollback = runOperator(['--target', 'production', '--drill', '--pre-flip', '--bucket', 'footbag-production-db-snapshots-dr', '--dry-run']);
    expect(rollback.status, rollback.stderr).toBe(0);
    expect(rollback.stdout).not.toContain('routine');
  });

  /**
   * A stand-in CLI holding one point per generation, each with the lineage
   * record the backup stores on it: `head-object` with a list query and text
   * output prints the two fields tab-separated, as the real CLI does.
   */
  function lineageStub(points: Record<'routine' | 'hourly' | 'daily', { key: string; at: string; since: string }>): string {
    const stubDir = join(workDir, 'lineage-bin');
    mkdirSync(stubDir, { recursive: true });
    const stub = join(stubDir, 'aws');
    const lines = ['#!/usr/bin/env bash', 'args="$*"', 'case "$args" in'];
    for (const p of Object.values(points)) {
      lines.push(`  *"head-object"*"--key ${p.key} "*) printf "%s\\t%s\\n" "${p.at}" "${p.since}"; exit 0 ;;`);
    }
    for (const [tier, p] of Object.entries(points)) {
      lines.push(`  *"/${tier}/"*) echo "2026-09-01 00:00:00 100 ${p.key}"; exit 0 ;;`);
    }
    lines.push('esac', 'exit 1');
    writeFileSync(stub, lines.join('\n'));
    chmodSync(stub, 0o755);
    return stubDir;
  }

  // Defect caught: a stale database uploaded under a newer name (a host rebuilt
  // from an old disk snapshot, before the backup refused such uploads) is what
  // the restore puts back, because the choice looked at names alone.
  it('restores the point holding the latest data when the newest name holds older data', () => {
    const stubDir = lineageStub({
      routine: { key: 'routine/2026/09/05/footbag-20260905T000000Z.db.gz', at: '2026-09-01T00:00:00.000Z', since: 'none' },
      hourly: { key: 'hourly/2026/09/04/footbag-20260904T230000Z.db.gz', at: '2026-09-04T22:59:00.000Z', since: 'none' },
      daily: { key: 'daily/2026/09/04/footbag-20260904T000000Z.db.gz', at: '2026-09-03T23:59:00.000Z', since: 'none' },
    });

    const res = runOperator(
      ['--to-local', join(workDir, 'by-content.db'), '--source', 'staging'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.stdout).toContain('snapshot: s3://footbag-staging-snapshots/hourly/2026/09/04/footbag-20260904T230000Z.db.gz');
    expect(res.stdout).toContain('newest audit row in the chosen snapshot: 2026-09-04T22:59:00.000Z');
    expect(res.stderr).toContain('holds older data');
  });

  // Defect caught: after a restore that deliberately went back in time, the
  // next restore returns to the abandoned history, because a point from before
  // the restore holds "later" data than everything written since.
  it('never prefers a point from before the newest snapshot\'s history began', () => {
    const stubDir = lineageStub({
      routine: { key: 'routine/2026/09/05/footbag-20260905T120000Z.db.gz', at: '2026-09-01T00:00:00.000Z', since: '2026-09-05T10:00:00Z' },
      hourly: { key: 'hourly/2026/09/05/footbag-20260905T090000Z.db.gz', at: '2026-09-05T08:59:00.000Z', since: 'none' },
      daily: { key: 'daily/2026/09/05/footbag-20260905T000000Z.db.gz', at: '2026-09-04T23:59:00.000Z', since: 'none' },
    });

    const res = runOperator(
      ['--to-local', join(workDir, 'after-rollback.db'), '--source', 'staging'],
      { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` },
    );

    expect(res.stdout).toContain('snapshot: s3://footbag-staging-snapshots/routine/2026/09/05/footbag-20260905T120000Z.db.gz');
    expect(res.stderr).not.toContain('holds older data');
  });

  it('refuses without a destination rather than choosing one', () => {
    const res = runOperator([]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('name a destination');
  });

  it('refuses two destinations at once', () => {
    const res = runOperator(['--target', 'staging', '--to-local', join(workDir, 'out.db')]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('mutually exclusive');
  });

  // Defect caught: a staging snapshot, holding test accounts and rehearsal
  // data, is restored over the production database, whether named by stream or
  // by bucket. The refusal must land before any network step, and on no other
  // direction.
  it('refuses a staging snapshot onto production, by stream or by bucket, before touching the network', () => {
    const stubDir = join(workDir, 'recording-bin');
    mkdirSync(stubDir, { recursive: true });
    const marker = join(workDir, 'network-calls.log');
    for (const tool of ['aws', 'ssh']) {
      writeFileSync(join(stubDir, tool), [
        '#!/usr/bin/env bash',
        `echo "${tool} $*" >> "${marker}"`,
        'exit 1',
      ].join('\n'));
      chmodSync(join(stubDir, tool), 0o755);
    }
    const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}` };
    const refusal = 'a staging snapshot never restores onto production';

    // The refused pair runs for real, not as a dry run, with the identity seams
    // pointed at the recording stub too: a refusal placed after the identity
    // lookup or the snapshot listing would leave a line in the marker.
    const real = spawnSync('setsid', [
      'bash', OPERATOR_SCRIPT, '--target', 'production', '--source', 'staging',
    ], {
      encoding: 'utf8',
      input: '',
      env: { ...env, AWS_PROFILE_BIN: join(stubDir, 'aws'), AWS_IDENTITY_BIN: join(stubDir, 'aws') },
      ...SPAWN_GUARD,
    });
    expect(real.status).toBe(2);
    expect(real.stderr).toContain(refusal);
    expect(existsSync(marker), 'the refusal reached AWS or the host first').toBe(false);

    // The bucket names the object store outright, so a staging bucket handed to
    // a production restore reads a staging snapshot even when the stream says
    // production. Refused for real too, before the network.
    const viaBucket = spawnSync('setsid', [
      'bash', OPERATOR_SCRIPT, '--target', 'production', '--source', 'production',
      '--bucket', 'footbag-staging-snapshots',
    ], {
      encoding: 'utf8',
      input: '',
      env: { ...env, AWS_PROFILE_BIN: join(stubDir, 'aws'), AWS_IDENTITY_BIN: join(stubDir, 'aws') },
      ...SPAWN_GUARD,
    });
    expect(viaBucket.status).toBe(1);
    expect(viaBucket.stderr).toContain(refusal);
    expect(existsSync(marker), 'the bucket refusal reached AWS or the host first').toBe(false);

    // The mirror case: a production bucket passes the bucket check, so only the
    // stream check refuses a staging stream named onto production.
    const viaStream = spawnSync('setsid', [
      'bash', OPERATOR_SCRIPT, '--target', 'production', '--source', 'staging',
      '--bucket', 'footbag-production-db-snapshots',
    ], {
      encoding: 'utf8',
      input: '',
      env: { ...env, AWS_PROFILE_BIN: join(stubDir, 'aws'), AWS_IDENTITY_BIN: join(stubDir, 'aws') },
      ...SPAWN_GUARD,
    });
    expect(viaStream.status).toBe(2);
    expect(viaStream.stderr).toContain(refusal);
    expect(existsSync(marker), 'the stream refusal reached AWS or the host first').toBe(false);

    // The cutover rollback reads production's DR bucket onto production, which
    // is not the refused direction.
    const rollback = runOperator([
      '--target', 'production', '--source', 'production',
      '--bucket', 'footbag-production-db-snapshots-dr', '--dry-run',
    ], { ...env, RESTORE_DB_AWS_BIN: withOpenGates().RESTORE_DB_AWS_BIN });
    expect(rollback.status, rollback.stderr).toBe(0);
  });

  // Defect caught: a production snapshot, holding every member's personal data,
  // lands on a workstation disk or on the internet-reachable staging host,
  // whether named by stream or by bucket. Production data never leaves
  // production, and the refusal must land before anything reaches the network.
  it('never lets a production snapshot leave production, before touching the network', () => {
    const stubDir = join(workDir, 'recording-bin-prod');
    mkdirSync(stubDir, { recursive: true });
    const marker = join(workDir, 'network-calls-prod.log');
    for (const tool of ['aws', 'ssh']) {
      writeFileSync(join(stubDir, tool), [
        '#!/usr/bin/env bash',
        `echo "${tool} $*" >> "${marker}"`,
        'exit 1',
      ].join('\n'));
      chmodSync(join(stubDir, tool), 0o755);
    }
    const env = {
      ...process.env,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      AWS_PROFILE_BIN: join(stubDir, 'aws'),
      AWS_IDENTITY_BIN: join(stubDir, 'aws'),
    };
    const refusal = 'a production snapshot never leaves production';

    // Each run is real, not a dry run, so a refusal placed after the identity
    // lookup or the snapshot listing would leave a line in the marker.
    // The stream check is decided from the flags before anything is looked at,
    // so it refuses with the usage status 2. The bucket check comes after the
    // local destination's checks have looked at the workstation, so it refuses
    // with 1.
    const leaks: Array<[string[], number]> = [
      [['--to-local', join(workDir, 'prod-copy.db'), '--source', 'production'], 2],
      [['--to-local', join(workDir, 'dr-copy.db'), '--source', 'staging', '--bucket', 'footbag-production-db-snapshots-dr'], 1],
      [['--target', 'staging', '--source', 'production'], 2],
      [['--target', 'staging', '--bucket', 'footbag-production-db-snapshots'], 1],
      [['--target', 'staging', '--drill', '--source', 'production'], 2],
      // A staging bucket passes the bucket check, so only the stream check
      // stands between these runs and the staging host or the workstation.
      [['--target', 'staging', '--source', 'production', '--bucket', 'footbag-staging-snapshots'], 2],
      [['--to-local', join(workDir, 'stream-copy.db'), '--source', 'production', '--bucket', 'footbag-staging-snapshots'], 2],
    ];
    for (const [args, status] of leaks) {
      const res = spawnSync('setsid', ['bash', OPERATOR_SCRIPT, ...args], {
        encoding: 'utf8', input: '', env, ...SPAWN_GUARD,
      });
      expect(res.status, args.join(' ')).toBe(status);
      expect(res.stderr, args.join(' ')).toContain(refusal);
    }
    expect(existsSync(marker), 'a refusal reached AWS or the host first').toBe(false);
    expect(existsSync(join(workDir, 'prod-copy.db'))).toBe(false);

    // Each environment still reads its own stream: the refusal is about the
    // direction, not about production or staging as such.
    for (const args of [
      ['--target', 'production', '--source', 'production', '--dry-run'],
      ['--target', 'production', '--drill', '--dry-run'],
      ['--target', 'staging', '--source', 'staging', '--dry-run'],
      ['--to-local', join(workDir, 'staging-copy.db'), '--source', 'staging', '--dry-run'],
    ]) {
      const res = runOperator(args, withOpenGates());
      expect(res.status, `${args.join(' ')}: ${res.stderr}`).toBe(0);
    }
  });

  it('refuses a drill with no host to run it on', () => {
    // The drill exists so a production snapshot is verified where it already
    // is. One that fell through to a local destination would quietly bring
    // back the workstation copy it replaced.
    const res = runOperator(['--drill', '--to-local', join(workDir, 'x.db'), '--source', 'staging']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--drill runs on a host');
    expect(existsSync(join(workDir, 'x.db'))).toBe(false);
  });

  it.each([
    ['the audit check without --drill', ['--target', 'staging', '--audit-since', '2026-11-29T10:20:00Z'], /use them with --drill/],
    ['a time that is not UTC seconds', ['--target', 'staging', '--drill', '--audit-since', '2026-11-29 10:20'], /--audit-since takes a UTC time/],
    ['an action carrying SQL', ['--target', 'staging', '--drill', '--audit-since', '2026-11-29T10:20:00Z', '--audit-action', "x' OR '1'='1"], /--audit-action takes an audit action type/],
  ])('refuses %s before reaching the host', (_label, args, message) => {
    // Defect caught: an in-place restore run where a drill check was meant, or
    // a value of the wrong shape sent toward a query on the host.
    const res = runOperator(args);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(message);
  });

  it('runs the drill on the host without replacing anything or asking for confirmation', () => {
    // Defect caught: a drill sent without its flag runs the in-place restore,
    // which stops production and replaces the live member database. The session
    // the host receives must carry the drill flag, and the run must need no typed
    // confirmation, because it changes nothing the host serves.
    const stubDir = join(workDir, 'drill-host-bin');
    mkdirSync(stubDir, { recursive: true });
    const session = join(workDir, 'drill-session.txt');
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.20\\nuser footbag\\n"; exit 0; fi',
      'done',
      `cat > "${session}"`,
      'echo "RESTORE DRILL PASSED on stand-in"',
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    writeFileSync(join(stubDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stubDir, 'aws'), 0o755);
    const pin = join(workDir, 'drill-pin');
    writeFileSync(pin, '[203.0.113.20]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });

    const res = handedOnRun([
      'bash', OPERATOR_SCRIPT, '--target', 'production', '--drill',
      '--snapshot', 'hourly/2026/10/05/footbag-20261005T120000Z.db.gz',
      '--audit-since', '2026-11-29T10:20:00Z', '--audit-action', 'auth.login_rate_limited',
    ], 'fixture-sudo-password', {
      ...awsIdentityStubEnv(workDir),
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pin,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('restore drill passed on production');
    const sent = readFileSync(session, 'utf8');
    expect(sent).toContain('DRILL=1');
    expect(sent).toContain('SNAPSHOT_KEY=hourly/2026/10/05/footbag-20261005T120000Z.db.gz');
    // Defect caught: the audit check dropped on the way, so the drill passes
    // on a copy older than the row it was asked about.
    expect(sent).toMatch(/^AUDIT_SINCE=2026-11-29T10:20:00Z$/m);
    expect(sent).toMatch(/^AUDIT_ACTION=auth\.login_rate_limited$/m);
    // The same stream carries an in-place restore, whose remote half calls the
    // pruning helper; without it ahead of the body, old copies are never pruned.
    expect(sent.indexOf('prune_db_copies() {')).toBeGreaterThan(-1);
    expect(sent.indexOf('prune_db_copies() {'))
      .toBeLessThan(sent.indexOf('Root-side body of scripts/restore-db.sh'));
    // Defect caught: the half sent without the report library ahead of it, so
    // its first problem is a "command not found" and nothing it meets is listed.
    expect(sent.indexOf('crr_error() {')).toBeGreaterThan(-1);
    expect(sent.indexOf('crr_error() {'))
      .toBeLessThan(sent.indexOf('Root-side body of scripts/restore-db.sh'));
  });

  it('fails, and lists the host\'s problem, when the host half marks an error and still exits 0', () => {
    // Defect caught: a problem the host printed mid-stream followed by "restore
    // drill passed", because the workstation judged the session by its exit alone.
    const stubDir = join(workDir, 'marked-host-bin');
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.21\\nuser footbag\\n"; exit 0; fi',
      'done',
      'cat > /dev/null',
      'echo "---FOOTBAG-PROBLEM--- ERROR stand-in host problem 7f3a" >&2',
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    writeFileSync(join(stubDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stubDir, 'aws'), 0o755);
    const pin = join(workDir, 'marked-pin');
    writeFileSync(pin, '[203.0.113.21]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });

    const res = handedOnRun([
      'bash', OPERATOR_SCRIPT, '--target', 'production', '--drill',
      '--snapshot', 'hourly/2026/10/05/footbag-20261005T120000Z.db.gz',
    ], 'fixture-sudo-password', {
      ...awsIdentityStubEnv(workDir),
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pin,
    });

    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('restore drill passed');
    expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*stand-in host problem 7f3a/);
  });

  /**
   * A stand-in AWS CLI for the snapshot search, through the script's own seam:
   * `aws s3 ls` answers with LS_OUTPUT on stdout, LS_ERROR on stderr and exits
   * LS_EXIT, the way the CLI answers an empty prefix (exit 1, nothing said) or a
   * refused one (non-zero, with the service's message).
   */
  function searchStub(): string {
    const stub = join(workDir, 'search-aws');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(join(workDir, 'search-calls.log'))}`,
      'if [[ "$1" == "s3" && "$2" == "ls" ]]; then',
      '  [[ -n "${LS_OUTPUT:-}" ]] && printf "%s\\n" "$LS_OUTPUT"',
      '  [[ -n "${LS_ERROR:-}" ]] && printf "%s\\n" "$LS_ERROR" >&2',
      '  exit "${LS_EXIT:-0}"',
      'fi',
      'exit 0',
    ].join('\n'));
    chmodSync(stub, 0o755);
    return stub;
  }

  it('refuses with its own reason, in the closing report, when the rollback artifact\'s prefix is empty', () => {
    // Defect caught: an empty pre-flip listing made the search pipeline fail
    // under errexit, so the run died silently before the refusal that names
    // the DR bucket, and the operator was left with no reason at the moment of
    // the cutover rollback.
    const res = runOperator(['--to-local', join(workDir, 'rollback.db'), '--source', 'staging', '--pre-flip'], {
      ...process.env, RESTORE_DB_AWS_BIN: searchStub(), LS_EXIT: '1',
    });
    expect(res.status).toBe(1);
    // Defect caught: a stubbed search passing itself off as one against the estate.
    expect(res.stderr).toContain('SYNTHETIC: RESTORE_DB_AWS_BIN');
    expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*no pre-cutover snapshot under pre-flip\//);
    expect(existsSync(join(workDir, 'rollback.db'))).toBe(false);
  });

  it('reports a listing the bucket refused with the CLI\'s own words, not as an empty bucket', () => {
    // Defect caught: an access-denied listing, its message thrown away,
    // reported as "no snapshots", so the operator chases a missing backup
    // instead of a credential.
    const res = runOperator(['--to-local', join(workDir, 'denied.db'), '--source', 'staging', '--pre-flip'], {
      ...process.env,
      RESTORE_DB_AWS_BIN: searchStub(),
      LS_EXIT: '1',
      LS_ERROR: 'An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/Errors \(\d+\):[\s\S]*AccessDenied/);
    expect(res.stderr).not.toContain('no pre-cutover snapshot');
  });

  it('searches a backup bucket in us-west-2 by name, and the primary bucket without one', () => {
    // Defect caught: the backup copy, which exists to outlive us-east-1, read
    // through a redirect from us-east-1; or the primary bucket sent to the
    // backup region, where it does not exist.
    // A pull to the workstation is the path that searches without a host, and
    // only a staging snapshot may take it; the region follows from the
    // bucket's name, so a -dr name on that path exercises the rule.
    const listing = '2026-09-04 00:00:00 100 pre-flip/footbag-20260904T000000Z.db.gz';
    const log = join(workDir, 'search-calls.log');
    runOperator(['--to-local', join(workDir, 'dr.db'), '--source', 'staging', '--pre-flip',
      '--bucket', 'footbag-staging-snapshots-dr'], {
      ...process.env, RESTORE_DB_AWS_BIN: searchStub(), LS_OUTPUT: listing,
    });
    const dr = readFileSync(log, 'utf8').split('\n').filter((l) => / ?s3 (ls|cp) /.test(` ${l}`));
    expect(dr.length, 'the backup bucket was never searched or fetched').toBeGreaterThan(0);
    for (const call of dr) expect(call, call).toContain('--region us-west-2');
    rmSync(log);
    runOperator(['--to-local', join(workDir, 'primary.db'), '--source', 'staging', '--pre-flip'], {
      ...process.env, RESTORE_DB_AWS_BIN: searchStub(), LS_OUTPUT: listing,
    });
    const primary = readFileSync(log, 'utf8');
    expect(primary).toContain('s3 ls s3://footbag-staging-snapshots/');
    expect(primary).not.toContain('--region');
  });

  describe('a copy of production for staging', () => {
    it.each([
      ['onto production', ['--target', 'production', '--production-copy'], /--production-copy installs on staging only: a copy of production never restores onto production/],
      ['from a key outside staging-copy/', ['--target', 'staging', '--production-copy', '--snapshot', 'routine/2026/08/21/footbag-20260821T000000Z.db.gz'], /--production-copy reads only staging-copy\/ keys \(got 'routine\//],
      ['from a key that climbs out of staging-copy/', ['--target', 'staging', '--production-copy', '--snapshot', 'staging-copy/../routine/footbag-20260821T000000Z.db.gz'], /--production-copy reads only staging-copy\/ keys/],
      ['from a bucket named by hand', ['--target', 'staging', '--production-copy', '--bucket', 'footbag-production-db-snapshots-dr'], /--production-copy takes only --target staging/],
      ['as a drill', ['--target', 'staging', '--production-copy', '--drill'], /--production-copy takes only --target staging/],
    ])('refuses %s before any search', (_label, args, why) => {
      // Defect caught: the one crossing from production's bucket widened into
      // a path that restores production's own snapshots onto staging, or a
      // copy onto production.
      const log = join(workDir, 'search-calls.log');
      rmSync(log, { force: true });
      const res = runOperator(args, { ...process.env, RESTORE_DB_AWS_BIN: searchStub() });
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(why);
      expect(existsSync(log)).toBe(false);
    });

    it('still refuses production\'s bucket to staging without the flag', () => {
      // Defect caught: the exception for a copy lifting the rule for everything.
      const res = runOperator(['--target', 'staging', '--bucket', 'footbag-production-db-snapshots'],
        { ...process.env, RESTORE_DB_AWS_BIN: searchStub() });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/a production snapshot never leaves production/);
    });

    it('searches only staging-copy/ in production\'s bucket and takes the newest copy', () => {
      // Defect caught: the newest routine snapshot of production, unstripped,
      // picked in place of the copy; or an older copy picked over the newest.
      const log = join(workDir, 'search-calls.log');
      rmSync(log, { force: true });
      const res = runOperator(['--target', 'staging', '--production-copy'], {
        ...process.env, RESTORE_DB_AWS_BIN: searchStub(),
        LS_OUTPUT: [
          '2026-11-30 01:00:00 100 staging-copy/footbag-20261130T010000Z-copy.db.gz',
          '2026-11-30 03:00:00 100 staging-copy/footbag-20261130T030000Z-copy.db.gz',
        ].join('\n'),
      });
      const searched = readFileSync(log, 'utf8');
      expect(searched).toContain('s3 ls s3://footbag-production-db-snapshots/staging-copy/');
      expect(searched).not.toMatch(/routine\/|hourly\/|daily\//);
      expect(res.stdout).toContain('snapshot: s3://footbag-production-db-snapshots/staging-copy/footbag-20261130T030000Z-copy.db.gz');
    });
  });

  it('finds the rollback artifact through the same seam when the prefix holds one', () => {
    // The positive control for the two refusals above: the search reads a real
    // listing, skips the manifest beside the artifact, and names the newest one
    // it found, not the first one listed.
    const res = runOperator(['--to-local', join(workDir, 'found.db'), '--source', 'staging', '--pre-flip'], {
      ...process.env, RESTORE_DB_AWS_BIN: searchStub(),
      LS_OUTPUT: [
        '2026-09-01 00:00:00 100 pre-flip/footbag-20260901T000000Z.db.gz',
        '2026-09-04 00:00:00 100 pre-flip/footbag-20260904T000000Z.db.gz',
        '2026-09-04 00:00:01 100 pre-flip/footbag-20260904T000000Z.manifest.json',
      ].join('\n'),
    });
    expect(res.stdout).toContain('snapshot: s3://footbag-staging-snapshots/pre-flip/footbag-20260904T000000Z.db.gz');
    expect(res.stderr).not.toContain('no pre-cutover snapshot');
  });

  /**
   * A stand-in host for a resume run: answers the identity question as `env`,
   * records the session it is sent, and exits with `exitCode` as the remote
   * half would.
   */
  function resumeHost(env: string, exitCode: number): { stubDir: string; session: string; pin: string } {
    const stubDir = join(workDir, `resume-${env}-bin`);
    mkdirSync(stubDir, { recursive: true });
    const session = join(workDir, `resume-${env}-session.txt`);
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(env),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.30\\nuser footbag\\n"; exit 0; fi',
      'done',
      `cat >> "${session}"`,
      `exit ${exitCode}`,
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    const pin = join(workDir, `resume-${env}-pin`);
    writeFileSync(pin, '[203.0.113.30]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
    return { stubDir, session, pin };
  }

  /** Staging's password arrives on stdin from its file; production's is never
   *  filed, so a production case hands it on down a pipe as a calling run does. */
  function runResume(args: string[], host: { stubDir: string; pin: string }) {
    const env = {
      ...process.env,
      ...awsIdentityStubEnv(workDir),
      PATH: `${host.stubDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: host.pin,
    };
    const res = args.includes('production')
      ? handedOnRun(['bash', OPERATOR_SCRIPT, ...args], 'fixture-sudo-password', env)
      : spawnSync('setsid', ['bash', OPERATOR_SCRIPT, ...args], {
        encoding: 'utf8',
        input: 'fixture-sudo-password\n',
        env,
        ...SPAWN_GUARD,
      });
    return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  // Defect caught: the recovery from a failed replay was a pair of commands for
  // an operator to type on the host, in the right order, under pressure.
  it('finishes a pending erasure replay with one command, sending the host the resume and the pruning helper', () => {
    const host = resumeHost('staging', 0);
    const res = runResume(['--target', 'staging', '--resume-erasure-replay'], host);

    expect(res.status, res.stderr).toBe(0);
    const sent = readFileSync(host.session, 'utf8');
    expect(sent).toContain('RESUME_ERASURE_REPLAY=1');
    expect(sent).not.toMatch(/^SNAPSHOT_KEY=/m);
    expect(sent.indexOf('prune_db_copies() {')).toBeGreaterThan(-1);
    expect(sent.indexOf('prune_db_copies() {'))
      .toBeLessThan(sent.indexOf('Root-side body of scripts/restore-db.sh'));
  });

  // Defect caught: the workstation reported a generic failure while the host was
  // holding the site down with its backups paused, so the operator walked away
  // from a host that would neither serve nor back up.
  it('says backups are paused when the host leaves the replay pending', () => {
    const host = resumeHost('staging', PENDING_EXIT);
    const res = runResume(['--target', 'staging', '--resume-erasure-replay'], host);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Backups on footbag-staging are PAUSED');
    // Defect caught: a resume command pasted from this line that leaves out
    // staging's credential redirect, and so is refused for want of it.
    expect(res.stderr).toContain('< ~/AWS/AWS_OPERATOR.txt bash scripts/restore-db.sh --target staging --resume-erasure-replay');
  });

  // Defect caught: a production resume, which starts the public site, sent to
  // the host without the typed confirmation every production change asks for.
  it('asks for the typed confirmation on production, and sends nothing without it', () => {
    const host = resumeHost('production', 0);
    const res = runResume(['--target', 'production', '--resume-erasure-replay'], host);

    expect(res.status).toBe(1);
    // The refusal is the missing confirmation, not a missing password.
    expect(res.stderr).toContain(HANDED_ON_NOTE);
    expect(existsSync(host.session) ? readFileSync(host.session, 'utf8') : '')
      .not.toContain('RESUME_ERASURE_REPLAY');
  });

  it('refuses a resume with no host, or with a snapshot to restore', () => {
    const noHost = runOperator(['--resume-erasure-replay']);
    expect(noHost.status).toBe(2);
    expect(noHost.stderr).toContain('name a destination');

    const withSnapshot = runOperator([
      '--target', 'staging', '--resume-erasure-replay', '--snapshot', 'routine/x.db.gz',
    ]);
    expect(withSnapshot.status).toBe(2);
    expect(withSnapshot.stderr).toContain('--resume-erasure-replay takes only --target');
  });

  it('takes no host other than the target\'s own', () => {
    // Defect caught: `--target staging --ssh-alias footbag-production` replaced
    // the production database with a staging snapshot and skipped the
    // production confirmation, because the host was chosen separately from
    // the label every guard read.
    const res = runOperator(['--target', 'staging', '--ssh-alias', 'footbag-production', '--dry-run']);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/unknown argument '--ssh-alias'/);
  });

  it('refuses a host that records another environment before reading or changing anything on it', () => {
    // Defect caught: a host reached under the wrong label, by an ssh config
    // pointing the alias at the other environment's address. The host is asked
    // which environment it is, and that one question is all it is sent.
    const stubDir = join(workDir, 'mislabelled-host-bin');
    mkdirSync(stubDir, { recursive: true });
    const calls = join(workDir, 'mislabelled-host-calls.log');
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${calls}"`,
      hostIdentityAnswer('production'),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.10\\nuser footbag\\n"; exit 0; fi',
      'done',
      'cat > /dev/null',
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    // The script requires an AWS CLI before it reaches the host, and this case
    // must reach the host's identity question, so it owns the stand-in it
    // depends on rather than relying on one installed on the machine.
    writeFileSync(join(stubDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stubDir, 'aws'), 0o755);
    const pin = join(workDir, 'mislabelled-pin');
    writeFileSync(pin, '[203.0.113.10]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });

    const res = spawnSync('setsid', [
      'bash', OPERATOR_SCRIPT, '--target', 'staging', '--snapshot', 'routine/2026/09/01/footbag-20260901T000000Z.db.gz',
    ], {
      encoding: 'utf8',
      input: 'fixture-sudo-password\n',
      env: {
        ...process.env,
        ...awsIdentityStubEnv(workDir),
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        FOOTBAG_KNOWN_HOSTS: pin,
      },
      ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(1);
    expect(res.stderr).toMatch(/records FOOTBAG_ENV=production, but this run is --target staging/);
    const sessions = readFileSync(calls, 'utf8').split('\n').filter((l) => l.includes('sudo'));
    expect(sessions, 'only the identity question reached the host').toHaveLength(1);
    expect(sessions[0]).toContain('footbag-host-identity');
  });

  /**
   * A production rollback run against stand-ins: the AWS seam answers the email
   * switch read from EMAIL_VALUE (or fails it with EMAIL_ERROR), and the ssh
   * client answers the host's identity as production and records every session
   * it is sent, so a case can show whether the run reached the host at all.
   */
  function runPreFlip(emailEnv: NodeJS.ProcessEnv, extraArgs: string[] = []): { status: number; stdout: string; stderr: string; sessions: string[]; ssmCalls: string[]; liveCalls: string[] } {
    const stubDir = join(workDir, 'pre-flip-bin');
    mkdirSync(stubDir, { recursive: true });
    const sshCalls = join(workDir, 'pre-flip-ssh.log');
    const awsCalls = join(workDir, 'pre-flip-aws.log');
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${sshCalls}"`,
      hostIdentityAnswer('production'),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.40\\nuser footbag\\n"; exit 0; fi',
      'done',
      'cat > /dev/null',
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    const awsStub = join(stubDir, 'restore-aws');
    writeFileSync(awsStub, [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${awsCalls}"`,
      // The production-live marker: false unless a case sets it, and a read of it that fails.
      'if [[ " $* " == *" ssm get-parameter "*production_live* ]]; then',
      '  if [[ -n "${LIVE_ERROR:-}" ]]; then echo "$LIVE_ERROR" >&2; exit 254; fi',
      '  printf "%s\\n" "${LIVE_VALUE-false}"; exit 0',
      'fi',
      'if [[ " $* " == *" ssm get-parameter "* ]]; then',
      '  if [[ -n "${EMAIL_ERROR:-}" ]]; then echo "$EMAIL_ERROR" >&2; exit 254; fi',
      '  printf "%s\\n" "${EMAIL_VALUE-}"; exit 0',
      'fi',
      'exit 0',
    ].join('\n'));
    chmodSync(awsStub, 0o755);
    writeFileSync(join(stubDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stubDir, 'aws'), 0o755);
    const pin = join(workDir, 'pre-flip-pin');
    writeFileSync(pin, '[203.0.113.40]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });

    const res = handedOnRun([
      'bash', OPERATOR_SCRIPT, '--target', 'production', '--pre-flip',
      '--bucket', 'footbag-production-db-snapshots-dr',
      '--snapshot', 'pre-flip/pre-cutover-20261215T000000Z/pre-cutover-20261215T000000Z.db.gz',
      ...extraArgs,
    ], 'fixture-sudo-password', {
      ...awsIdentityStubEnv(workDir),
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pin,
      RESTORE_DB_AWS_BIN: awsStub,
      ...emailEnv,
    });
    const lines = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : []);
    return {
      status: res.status ?? -1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      sessions: lines(sshCalls).filter((l) => l.includes('sudo')),
      ssmCalls: lines(awsCalls).filter((l) => l.includes('ssm get-parameter') && l.includes('email_send_armed')),
      liveCalls: lines(awsCalls).filter((l) => l.includes('ssm get-parameter') && l.includes('production_live')),
    };
  }

  // Defect caught: the cutover rollback restored onto production with email
  // still armed, so the restored service resent, from the pre-flip snapshot's
  // outbox, mail members had already been sent. The switch lives outside the
  // database and is the one lever that survives the restore, so it must read
  // dark before anything reaches the host.
  it.each([
    ['reads armed', { EMAIL_VALUE: 'armed' }, /email switch reads 'armed', not dark/],
    ['reads a value it never holds', { EMAIL_VALUE: 'false' }, /email switch reads 'false', not dark/],
    ['cannot be read', { EMAIL_ERROR: 'An error occurred (AccessDeniedException) when calling the GetParameter operation: denied' }, /could not read \/footbag\/production\/app\/email_send_armed.*AccessDeniedException/],
  ])('refuses a production rollback, before reaching the host, when the email switch %s', (_label, extra, message) => {
    const r = runPreFlip(extra as NodeJS.ProcessEnv);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(r.sessions, 'nothing was sent to the host').toEqual([]);
  });

  it('hands the operator a production disarm command that names an operator profile', () => {
    // Defect caught: the refusal hands over a production arming command with no
    // --profile, so the operator pastes a command missing the operator profile
    // every production arming or disarm runs under.
    const r = runPreFlip({ EMAIL_VALUE: 'armed' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/arming\.sh --target production --switch email --state dark --profile \S+/);
  });

  it('reads the production email switch in its own region, and goes on to the host when it reads dark', () => {
    // Defect caught: a guard that refuses every rollback, or one that asks the
    // DR bucket's region for a parameter that lives beside the application.
    const r = runPreFlip({ EMAIL_VALUE: 'dark' });
    expect(r.stdout).toContain('production email switch reads dark');
    expect(r.ssmCalls).toHaveLength(1);
    expect(r.ssmCalls[0]).toContain('--name /footbag/production/app/email_send_armed');
    expect(r.ssmCalls[0]).toContain('--region us-east-1');
    expect(r.ssmCalls[0]).not.toContain('us-west-2');
    expect(r.sessions.length, 'the run reached the host').toBeGreaterThan(0);
  });

  // Defect caught: a dry run reports a rollback it would refuse, so the
  // operator rehearses one path and meets a refusal on the night; or the dry
  // run reaches the host.
  it.each([
    ['the email switch reads armed', { EMAIL_VALUE: 'armed' }, /email switch reads 'armed', not dark/],
    ['production reads live', { EMAIL_VALUE: 'dark', LIVE_VALUE: 'true' }, /REFUSING: production is live/],
  ])('refuses a dry run where the real run would, when %s', (_label, gates, message) => {
    const refused = runPreFlip(gates as NodeJS.ProcessEnv, ['--dry-run']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(message);
    expect(refused.sessions).toEqual([]);
    const open = runPreFlip({ EMAIL_VALUE: 'dark' }, ['--dry-run']);
    expect(open.status, open.stderr).toBe(0);
    expect(open.stdout).toContain('== dry run:');
    expect(open.sessions).toEqual([]);
  });

  // Defect caught: an in-place restore replacing a live production's
  // database, the writes members made since the snapshot lost, because only
  // the typed confirmation stood in the way.
  it.each([
    ['reads true', { LIVE_VALUE: 'true' }, /REFUSING: production is live \(\/footbag\/production\/app\/production_live reads true\).*--live-recovery/],
    ['reads a value it never holds', { LIVE_VALUE: 'unknown' }, /REFUSING: production is live .*reads unknown/],
    ['cannot be read', { LIVE_ERROR: 'An error occurred (AccessDeniedException) when calling the GetParameter operation: denied' }, /REFUSING: could not read \/footbag\/production\/app\/production_live \(.*AccessDeniedException.*\), so whether production is live is unknown/],
  ])('refuses an in-place production restore, before reaching the host, when the live marker %s', (_label, extra, message) => {
    const r = runPreFlip({ EMAIL_VALUE: 'dark', ...extra } as NodeJS.ProcessEnv);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(r.sessions, 'nothing was sent to the host').toEqual([]);
  });

  it('goes on to the host on a live production only when the operator asks for a live recovery', () => {
    // Defect caught: a guard with no way through, so the cutover rollback or a
    // real recovery cannot restore the live database it exists to restore.
    const r = runPreFlip({ EMAIL_VALUE: 'dark', LIVE_VALUE: 'true' }, ['--live-recovery']);
    expect(r.stdout).toContain('Production is live: restoring under --live-recovery.');
    expect(r.liveCalls[0]).toContain('--region us-east-1');
    expect(r.sessions.length, 'the run reached the host').toBeGreaterThan(0);
  });

  // Defect caught: the declaration of a loss accepted on a drill, a staging
  // restore or a value of the wrong shape, where it either means nothing or
  // reaches the host's comparison unchecked.
  it.each([
    ['a drill', ['--target', 'production', '--drill', '--accept-loss-since', '2026-08-21T05:07:00.000Z'], /use it with --target production, or with --target staging --rehearse-live/],
    ['staging', ['--target', 'staging', '--accept-loss-since', '2026-08-21T05:07:00.000Z'], /use it with --target production, or with --target staging --rehearse-live/],
    ['a value of the wrong shape', ['--target', 'production', '--accept-loss-since', "2026-08-21' OR 1=1"], /takes the newest audit time the refusal printed/],
    ['a damaged database on staging', ['--target', 'staging', '--live-db-damaged'], /--live-db-damaged declares the database on live production too damaged/],
    ['a damaged database with a declared loss', ['--target', 'production', '--live-db-damaged', '--accept-loss-since', '2026-08-21T05:07:00.000Z'], /not with --accept-loss-since/],
    // Defect caught: the rollback artifact restored without its pauses, or the
    // pauses written onto a database that is not the rollback point.
    ['the rollback artifact without --pre-flip', ['--target', 'production', '--snapshot', 'pre-flip/pre-cutover-20261215T000000Z/pre-cutover-20261215T000000Z.db.gz'], /restores only with --pre-flip/],
    ['--pre-flip with a routine key', ['--target', 'production', '--pre-flip', '--snapshot', 'routine/2026/08/21/footbag-20260821T055900Z.db.gz'], /--pre-flip restores the cutover rollback artifact under pre-flip\//],
    // Defect caught: a typed key no writer produces (a typo, a path climbing
    // out of its prefix, a rollback artifact under another id) is fetched and
    // restored.
    ['a key no writer produces', ['--target', 'staging', '--snapshot', 'routine/2026/08/21/footbag-x.db.gz'], /is not a database key/],
    ['a key climbing out of its prefix', ['--target', 'staging', '--snapshot', 'routine/../pre-flip/footbag-20260821T055900Z.db.gz'], /is not a database key/],
    ['a rollback artifact filed under another id', ['--target', 'production', '--pre-flip', '--snapshot', 'pre-flip/pre-cutover-20261215T000000Z/pre-cutover-20261216T000000Z.db.gz'], /is not a database key/],
    // Defect caught: a restore onto an empty host run as a drill or a resume,
    // where the empty-host path would skip the checks those modes need.
    ['an empty host as a drill', ['--target', 'staging', '--onto-empty', '--drill'], /--onto-empty restores onto a named host that has no database/],
    // Defect caught: a resume with nowhere to run the replay falling through
    // to a local restore.
    ['a resume with a local destination', ['--to-local', '/nonexistent/footbag-resume.db', '--source', 'staging', '--resume-erasure-replay'], /--resume-erasure-replay runs on a host/],
  ])('refuses a declaration made on %s, before reaching anything', (_label, args, message) => {
    const res = spawnSync('bash', [OPERATOR_SCRIPT, ...args], { encoding: 'utf8', input: '', ...SPAWN_GUARD });
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(message);
  });

  // Defect caught: the workstation half confirming a rollback and then sending
  // the host neither the rollback flag nor the body that writes the levers, so
  // the host half restores and starts the service with both levers open.
  /**
   * A confirmed production rollback run end to end against stand-ins, with the
   * live marker reading `live`; returns the run's output and the stream the
   * host was sent.
   */
  function confirmedRollback(live: string, extraArgs: string[] = []): { out: string; sent: string } {
    const stubDir = join(workDir, 'rollback-host-bin');
    mkdirSync(stubDir, { recursive: true });
    const session = join(workDir, 'rollback-session.txt');
    // Answers the identity question, its adapters stubbed, and the restore
    // session, which it records.
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer('production', '', { ses: 'stub', payment: 'stub' }),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.41\\nuser footbag\\n"; exit 0; fi',
      'done',
      'stream="$(cat)"',
      'if grep -q "Root-side body of scripts/restore-db.sh" <<<"$stream"; then',
      `  printf "%s\\n" "$stream" > "${session}"; echo "DATABASE RESTORED on stand-in"; exit 0`,
      'fi',
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    const awsStub = join(stubDir, 'restore-aws');
    writeFileSync(awsStub, [
      '#!/usr/bin/env bash',
      `if [[ " $* " == *" ssm get-parameter "*production_live* ]]; then echo ${live}; exit 0; fi`,
      'if [[ " $* " == *" ssm get-parameter "* ]]; then echo dark; fi',
      'exit 0',
    ].join('\n'));
    chmodSync(awsStub, 0o755);
    writeFileSync(join(stubDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stubDir, 'aws'), 0o755);
    const pin = join(workDir, 'rollback-pin');
    writeFileSync(pin, '[203.0.113.41]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
    const inner = ['bash', OPERATOR_SCRIPT, '--target', 'production', '--pre-flip',
      '--bucket', 'footbag-production-db-snapshots-dr',
      '--snapshot', 'pre-flip/pre-cutover-20261215T000000Z/pre-cutover-20261215T000000Z.db.gz',
      ...extraArgs,
    ].map((a) => JSON.stringify(a)).join(' ');
    // Production's password is typed at the terminal, then the confirmation.
    const res = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, {
      typed: ['fixture-sudo-password\n', 'APPLY\n'],
      env: {
        ...process.env,
        ...awsIdentityStubEnv(workDir),
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        FOOTBAG_KNOWN_HOSTS: pin,
        RESTORE_DB_AWS_BIN: awsStub,
      },
    });
    const out = res.stdout ?? '';
    expect(out, out).toMatch(/EXIT=0/);
    return { out, sent: readFileSync(session, 'utf8') };
  }

  // Defect caught: a live recovery reaching the host with the content check
  // unarmed, so an older snapshot silently discards members' writes; or the
  // check armed before go-live, refusing the wipes that phase depends on.
  it('arms the host\'s content check on a live production only, carrying the declared loss', () => {
    const live = confirmedRollback('true', ['--live-recovery', '--accept-loss-since', '2026-08-21T05:07:00.000Z']);
    expect(live.sent).toMatch(/^CONTENT_CHECK=1$/m);
    expect(live.sent).toMatch(/^ACCEPT_LOSS_SINCE=2026-08-21T05:07:00.000Z$/m);
    expect(confirmedRollback('false').sent).toMatch(/^CONTENT_CHECK=0$/m);
    // Defect caught: the replacing session cannot check it reached the host
    // the operator named, because the wrapper never says which that was.
    expect(live.sent).toMatch(/^EXPECTED_ENV=production$/m);
  });

  /** A confirmed in-place staging restore against stand-ins; returns the stream the host was sent. */
  function confirmedStaging(extraArgs: string[]): { out: string; sent: string } {
    const stubDir = join(workDir, 'staging-host-bin');
    mkdirSync(stubDir, { recursive: true });
    const session = join(workDir, 'staging-session.txt');
    rmSync(session, { force: true });
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer('staging', '', { ses: 'stub', payment: 'stub' }),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.43\\nuser footbag\\n"; exit 0; fi',
      'done',
      'stream="$(cat)"',
      'if grep -q "Root-side body of scripts/restore-db.sh" <<<"$stream"; then',
      `  printf "%s\\n" "$stream" > "${session}"; echo "DATABASE RESTORED on stand-in"; exit 0`,
      'fi',
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    writeFileSync(join(stubDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stubDir, 'aws'), 0o755);
    const pin = join(workDir, 'staging-pin');
    writeFileSync(pin, '[203.0.113.43]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
    const credFile = join(workDir, 'staging-cred');
    writeFileSync(credFile, 'fixture-sudo-password\n', { mode: 0o600 });
    const inner = ['bash', OPERATOR_SCRIPT, '--target', 'staging',
      '--snapshot', 'routine/2026/09/01/footbag-20260901T000000Z.db.gz', ...extraArgs,
    ].map((a) => JSON.stringify(a)).join(' ');
    const res = spawnAtTerminal(`${inner} < ${JSON.stringify(credFile)}; echo "EXIT=$?"`, {
      typed: 'APPLY\n',
      env: { ...process.env, ...awsIdentityStubEnv(workDir), PATH: `${stubDir}:${process.env.PATH ?? ''}`, FOOTBAG_KNOWN_HOSTS: pin },
    });
    const out = res.stdout ?? '';
    expect(out, out).toMatch(/EXIT=0/);
    return { out, sent: existsSync(session) ? readFileSync(session, 'utf8') : '' };
  }

  // Defect caught: the live recovery path can be rehearsed nowhere before
  // go-live, because staging never arms the guards a live production restore
  // runs under; or an ordinary staging restore arms them and refuses the
  // rebuilds staging depends on.
  it('arms the host\'s live guards on staging only when rehearsing, carrying a declared loss', () => {
    const rehearsed = confirmedStaging(['--rehearse-live', '--accept-loss-since', '2026-08-21T05:07:00.000Z']);
    expect(rehearsed.sent).toMatch(/^CONTENT_CHECK=1$/m);
    expect(rehearsed.sent).toMatch(/^ACCEPT_LOSS_SINCE=2026-08-21T05:07:00.000Z$/m);
    expect(rehearsed.sent).toMatch(/^EXPECTED_ENV=staging$/m);
    expect(confirmedStaging([]).sent).toMatch(/^CONTENT_CHECK=0$/m);
  });

  // Defect caught: the rehearsal flag reaching production, where it would arm
  // or stand in for the guards the production-live marker decides; or joining
  // a mode that is not the restore being rehearsed.
  it.each([
    ['on production', ['--target', 'production', '--rehearse-live']],
    ['with a drill', ['--target', 'staging', '--rehearse-live', '--drill']],
    ['with a resume', ['--target', 'staging', '--rehearse-live', '--resume-erasure-replay']],
    ['with a production copy', ['--target', 'staging', '--rehearse-live', '--production-copy']],
    ['with a cutover rollback', ['--target', 'staging', '--rehearse-live', '--pre-flip']],
    ['with no host', ['--to-local', 'LOCAL', '--rehearse-live']],
  ])('refuses the rehearsal %s before reaching any host', (_label, args) => {
    const res = runOperator(args.map((a) => (a === 'LOCAL' ? join(workDir, 'unused.db') : a)));
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--rehearse-live rehearses the live production restore on staging');
  });

  // Defect caught: a staging restore declaring a loss or a damaged database
  // without rehearsing, where no guard reads either declaration.
  it.each([
    ['a declared loss', ['--accept-loss-since', '2026-08-21T05:07:00.000Z'], /--accept-loss-since declares/],
    ['a declared-damaged database', ['--live-db-damaged'], /--live-db-damaged declares/],
  ])('refuses %s on staging unless rehearsing', (_label, extra, message) => {
    const res = runOperator(['--target', 'staging', ...extra]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(message);
  });

  it('sends the host the rollback flag and the lever body once a production rollback is confirmed', () => {
    const { out, sent } = confirmedRollback('false');
    expect(sent).toMatch(/^PRE_FLIP=1$/m);
    expect(sent).toContain(`PAUSE_BODY_B64=${PAUSE_BODY_B64}`);
    // Defect caught: an operator told the rollback is done, with no word that the
    // restored database still lacks the repairs the snapshot predates.
    expect(out).toContain('post-load repairs');
  });

  // Defect caught: a staging restore onto a host whose mail or payments are
  // live, which would bring up a database that mails real members; and the
  // check fetching the host's whole secret env file to the workstation to
  // read two settings.
  it.each([
    ['mail', { ses: 'live', payment: 'stub' }],
    ['payments', { ses: 'stub', payment: 'live' }],
  ])('refuses a staging restore onto a host whose %s adapter is live, reading only the settings', (_label, adapters) => {
    const stubDir = join(workDir, `armed-${_label}-bin`);
    mkdirSync(stubDir, { recursive: true });
    const sessions = join(workDir, `armed-${_label}-sessions.txt`);
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer('staging', '', adapters),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.42\\nuser footbag\\n"; exit 0; fi',
      'done',
      `{ cat; echo "---SESSION-END---"; } >> "${sessions}"`,
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    const awsStub = join(stubDir, 'restore-aws');
    writeFileSync(awsStub, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(awsStub, 0o755);
    const pin = join(workDir, `armed-${_label}-pin`);
    writeFileSync(pin, '[203.0.113.42]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });

    const res = spawnSync('setsid', ['bash', OPERATOR_SCRIPT, '--target', 'staging',
      '--snapshot', 'routine/2026/08/21/footbag-20260821T000000Z.db.gz'], {
      encoding: 'utf8',
      input: 'fixture-sudo-password\n',
      env: {
        ...process.env,
        ...awsIdentityStubEnv(workDir),
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        FOOTBAG_KNOWN_HOSTS: pin,
        RESTORE_DB_AWS_BIN: awsStub,
      },
      ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).not.toBe(0);
    expect(res.stderr).toMatch(new RegExp(`outbound adapter armed: SES_ADAPTER=${adapters.ses} PAYMENT_ADAPTER=${adapters.payment}`));
    // Nothing beyond the identity question reached the host: no env-file read,
    // no restore.
    expect(existsSync(sessions) ? readFileSync(sessions, 'utf8') : '').toBe('');
  });

  it('refuses a snapshot stream that is not one of the two environments', () => {
    const res = runOperator(['--to-local', join(workDir, 'out.db'), '--source', 'prod']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("must be 'staging' or 'production'");
  });

  it('reads each environment from its own snapshot bucket', () => {
    // The two buckets are not named to the same pattern. Guessing one shape for
    // both reads an empty listing on the other and calls it "no snapshots".
    const prod = runOperator(['--target', 'production', '--dry-run'], withOpenGates());
    const staging = runOperator(['--to-local', join(workDir, 's.db'), '--source', 'staging', '--dry-run']);

    expect(prod.stdout).toContain('footbag-production-db-snapshots');
    expect(staging.stdout).toContain('footbag-staging-snapshots');
  });

  it('refuses to overwrite an existing local file', () => {
    const existing = join(workDir, 'already-here.db');
    writeFileSync(existing, 'do not clobber me');
    const res = runOperator(['--to-local', existing, '--source', 'staging']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('refusing to overwrite');
    expect(readFileSync(existing, 'utf8')).toBe('do not clobber me');
  });

  it('refuses to overwrite before it needs AWS, so the refusal survives a machine with no credentials', () => {
    // The destination check is a local fact and must answer first. Behind a
    // snapshot listing it never runs on a machine whose AWS CLI cannot resolve
    // an account: the listing fails, the script exits on that instead, and the
    // operator is told about credentials rather than about the file they were
    // about to lose.
    const existing = join(workDir, 'guarded.db');
    writeFileSync(existing, 'do not clobber me');
    const res = runOperator(['--to-local', existing, '--source', 'staging'], withBrokenAws());
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('refusing to overwrite');
    expect(readFileSync(existing, 'utf8')).toBe('do not clobber me');
  });
});

describe('a restored service that does not come up is stopped, not left restarting', () => {
  // Defect caught: a restore whose service failed to start, or started and
  // never reported ready, left Docker restarting the failing container without
  // limit, starving a small host for hours, and its report said only that the
  // host half exited 1. Each failure now names the container and stops the
  // stack (stop, not down, so the container's log stays readable).
  const LISTING = 'nginx exited \\nweb restarting \\nworker running healthy\\nimage running healthy\\n';

  it('names the failing container and stops the stack when the service never reports ready', () => {
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      DOCKER_STUB_EXEC_EXIT: '1', DOCKER_STUB_PS: LISTING,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/container web is restarting/);
    expect(res.stderr).toMatch(/container nginx is exited/);
    expect(res.stderr).not.toMatch(/container worker is/);
    expect(calls()).toMatch(/docker compose .* stop --timeout 30/);
  });

  it('names the failing container and stops the stack when the service fails to start', () => {
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      SYSTEMCTL_START_FAILS: '1', DOCKER_STUB_PS: LISTING,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/footbag\.service did not start/);
    expect(res.stderr).toMatch(/container web is restarting/);
    expect(calls()).toMatch(/docker compose .* stop --timeout 30/);
  });

  it('stops nothing when the restored service comes up', () => {
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, { DOCKER_STUB_PS: HEALTHY_PS });
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).not.toMatch(/ stop --timeout/);
  });

  it('fails a restore whose web answers ready while another container has exited', () => {
    // Defect caught: readiness judged on web's route alone, so a restore that
    // leaves the worker down (no mail, no scheduled jobs) or nginx down (no
    // site) reports the restored database as served.
    const res = runRemote(publishSnapshot(['snapshot-1']), undefined, {
      DOCKER_STUB_PS: 'nginx exited \\nweb running healthy\\nworker running healthy\\nimage running healthy\\n',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/the service did not become ready \(container nginx is exited\)/);
    expect(calls()).toMatch(/docker compose .* stop --timeout 30/);
  });
});
