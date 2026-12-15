/**
 * The live-recovery rehearsal on staging: the states it stages and the proofs it
 * reads back.
 *
 * The rehearsal is what shows that a live production can be recovered through its
 * scripts, so a check in it that cannot fail would report a recovery path proved
 * that was never exercised. These cases drive the host half against real SQLite
 * files with the host's tools stood in, and the workstation half end to end with
 * the host half running behind a stand-in ssh. The stand-in backup judges the
 * database the way the real one does on the record that matters here: a database
 * that lacks the newest job run the bucket recorded does not continue the stored
 * history and is refused, unless a restore declared itself.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/rehearse-live-recovery.sh');
const REMOTE_HALF = join(process.cwd(), 'scripts/internal/rehearse-live-recovery-remote.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const LOCK_LIB = join(process.cwd(), 'scripts/lib/host-db-lock-remote.sh');
const READINESS_LIB = join(process.cwd(), 'scripts/lib/stack-readiness-remote.sh');
const BUCKET = 'footbag-staging-test-snapshots';
const HEALTHY_PS = 'nginx running \\nweb running healthy\\nworker running healthy\\nimage running healthy\\n';
const MARKED_ERROR = '---FOOTBAG-PROBLEM--- ERROR ';

let workDir: string;
let dbDir: string;
let dbPath: string;
let binDir: string;
let s3Dir: string;
let envPath: string;
let callLog: string;
/** The snapshot two hours older than the database in place, which the rebuilt-host state stages. */
let olderKey: string;

/** A UTC key stamp `minutes` before now, as the backup names its snapshots. */
function stampMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function routineKey(stamp: string): string {
  return `routine/${stamp.slice(0, 4)}/${stamp.slice(4, 6)}/${stamp.slice(6, 8)}/footbag-${stamp}.db.gz`;
}

/** A database holding the given job runs, the record the backup's lineage reads. */
function makeDb(path: string, jobRuns: string[]): void {
  rmSync(path, { force: true });
  const db = new BetterSqlite3(path);
  db.exec('CREATE TABLE system_job_runs (id TEXT PRIMARY KEY, job_name TEXT, started_at TEXT, details_json TEXT)');
  const insert = db.prepare('INSERT INTO system_job_runs (id, job_name, started_at, details_json) VALUES (?, ?, ?, NULL)');
  jobRuns.forEach((id, i) => insert.run(id, 'SYS_Test', `2026-12-01T00:00:${String(i).padStart(2, '0')}Z`));
  db.close();
}

function newestJobRun(path: string): string {
  // ordering-is-the-contract: the newest job run is the record the backup's lineage judges by.
  const db = new BetterSqlite3(path, { readonly: true });
  const row = db.prepare('SELECT id FROM system_job_runs ORDER BY started_at DESC, id DESC LIMIT 1').get() as { id: string } | undefined;
  db.close();
  return row?.id ?? 'none';
}

/** Puts a database holding these job runs in the stand-in bucket under `key`. */
function publish(key: string, jobRuns: string[]): void {
  const raw = join(workDir, 'to-publish.db');
  makeDb(raw, jobRuns);
  const target = join(s3Dir, BUCKET, key);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, gzipSync(readFileSync(raw)));
}

/** The newest job run of a gzipped database in the stand-in bucket. */
function newestJobRunIn(key: string): string {
  const raw = join(workDir, 'read-back.db');
  writeFileSync(raw, gunzipSync(readFileSync(join(s3Dir, BUCKET, key))));
  return newestJobRun(raw);
}

function bucketKeys(prefix: string): string[] {
  const root = join(s3Dir, BUCKET);
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) walk(p); else out.push(p.slice(root.length + 1));
    }
  };
  walk(join(root, prefix));
  return out.sort();
}

function asideCopies(): string[] {
  return readdirSync(dbDir).filter((n) => n.startsWith('footbag.db.pre-restore.'));
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-rehearse-'));
  dbDir = join(workDir, 'db');
  binDir = join(workDir, 'bin');
  s3Dir = join(workDir, 's3');
  for (const d of [dbDir, binDir, s3Dir]) mkdirSync(d);
  dbPath = join(dbDir, 'footbag.db');
  callLog = join(workDir, 'calls.log');
  envPath = join(workDir, 'env');
  writeFileSync(envPath, [`FOOTBAG_DB_DIR=${dbDir}`, `BACKUP_S3_BUCKET=${BUCKET}`, 'FOOTBAG_ENV=staging', ''].join('\n'));

  // The database in place, and the history the bucket holds: an older snapshot
  // from two hours ago, and the stored lineage naming the newest run in place.
  makeDb(dbPath, ['job_0001', 'job_0002']);
  olderKey = routineKey(stampMinutesAgo(120));
  publish(olderKey, ['job_0001']);
  writeFileSync(join(workDir, 'lineage'), 'job_0002\n');
  writeFileSync(join(workDir, 'service'), 'active\n');
  writeFileSync(join(workDir, 'timer'), 'active\n');

  const lineage = JSON.stringify(join(workDir, 'lineage'));
  const service = JSON.stringify(join(workDir, 'service'));
  const timer = JSON.stringify(join(workDir, 'timer'));
  const journal = JSON.stringify(join(workDir, 'journal'));
  const result = JSON.stringify(join(workDir, 'backup-result'));
  const db = JSON.stringify(dbPath);
  const bucketDir = JSON.stringify(join(s3Dir, BUCKET));

  writeFileSync(join(binDir, 'aws'), [
    '#!/usr/bin/env bash',
    `echo "aws $*" >> ${JSON.stringify(callLog)}`,
    'if [[ "$1" == "s3" && "$2" == "cp" ]]; then',
    '  pos=(); for a in "${@:3}"; do [[ "$a" == --* ]] || pos+=("$a"); done',
    '  src="${pos[0]}"; dst="${pos[1]}"',
    `  if [[ "$src" == s3://* ]]; then cp ${JSON.stringify(s3Dir)}/"\${src#s3://}" "$dst" || exit 1`,
    `  else mkdir -p "$(dirname ${JSON.stringify(s3Dir)}/"\${dst#s3://}")" && cp "$src" ${JSON.stringify(s3Dir)}/"\${dst#s3://}" || exit 1; fi`,
    '  exit 0',
    'fi',
    // A listing names each object as the CLI does: the last segment, or with
    // --recursive the whole key.
    'if [[ "$1" == "s3" && "$2" == "ls" ]]; then',
    '  [[ -n "${AWS_LIST_FAILS:-}" ]] && { echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2; exit 1; }',
    '  if [[ "$3" == --recursive ]]; then',
    `    p="\${4#s3://${BUCKET}/}"; d=${bucketDir}/"$p"`,
    '    [[ -d "$d" ]] || exit 1',
    `    find "$d" -type f | sort | while read -r f; do echo "2026-12-14 05:00:00 10 \${f#${join(s3Dir, BUCKET)}/}"; done`,
    '  else',
    `    d=${JSON.stringify(s3Dir)}/"\${3#s3://}"`,
    '    [[ -d "$d" ]] || exit 1',
    '    for f in "$d"*; do [[ -f "$f" ]] && echo "2026-12-14 05:00:00 10 ${f##*/}"; done',
    '  fi',
    '  exit 0',
    'fi',
    'if [[ "$1" == "s3api" && "$2" == "head-object" ]]; then',
    '  while [[ $# -gt 0 ]]; do case "$1" in --bucket) b="$2"; shift 2 ;; --key) k="$2"; shift 2 ;; *) shift ;; esac; done',
    `  stat -c %s ${JSON.stringify(s3Dir)}/"$b/$k" || exit 254`,
    '  exit 0',
    'fi',
    'exit 0',
  ].join('\n'));

  // systemd, with the backup modelled on the real one's lineage judgement. The
  // worker records a job run on every backup while the service runs. The
  // backup timer keeps its own state, as is-active reports it: 3 when inactive.
  writeFileSync(join(binDir, 'systemctl'), [
    '#!/usr/bin/env bash',
    `echo "systemctl $*" >> ${JSON.stringify(callLog)}`,
    `if [[ "$1" == "stop" && "$2" == "footbag" ]]; then echo inactive > ${service}; exit 0; fi`,
    `if [[ "$1" == "start" && "$2" == "footbag" ]]; then echo active > ${service}; exit 0; fi`,
    `if [[ "$1" == "stop" && "$2" == "footbag-backup.timer" ]]; then echo inactive > ${timer}; exit 0; fi`,
    `if [[ "$1" == "start" && "$2" == "footbag-backup.timer" ]]; then echo active > ${timer}; exit 0; fi`,
    `if [[ "$1" == "is-active" ]]; then f=${service}; [[ "$*" == *footbag-backup.timer* ]] && f=${timer}; cat "$f"; [[ "$(cat "$f")" == active ]] || exit 3; exit 0; fi`,
    `if [[ "$1" == "show" ]]; then cat ${result}; exit 0; fi`,
    'if [[ "$1" == "start" && "$2" == "footbag-backup.service" ]]; then',
    `  [[ -s ${db} ]] || { echo failed > ${result}; exit 1; }`,
    `  if [[ "$(cat ${service})" == active ]]; then sqlite3 ${db} "INSERT INTO system_job_runs VALUES ('job_$(date +%s%N)', 'SYS_Test', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL);"; fi`,
    `  stored="$(cat ${lineage} 2>/dev/null)"`,
    `  if [[ -n "$stored" && ! -e ${JSON.stringify(join(dbDir, '.declared-restore'))} ]] && [[ "$(sqlite3 ${db} "SELECT count(*) FROM system_job_runs WHERE id = '$stored';")" != 1 ]]; then`,
    `    echo "backup-db: this database does not continue the stored history, so it was not uploaded" >> ${journal}`,
    `    echo exit-code > ${result}; exit 1`,
    '  fi',
    `  rm -f ${JSON.stringify(join(dbDir, '.declared-restore'))}`,
    // ordering-is-the-contract: the stored lineage is the newest job run, as the real backup records it.
    `  sqlite3 ${db} "SELECT id FROM system_job_runs ORDER BY started_at DESC, id DESC LIMIT 1;" > ${lineage}`,
    // BACKUP_NAMED_NEXT_DAY: a backup started before midnight UTC and named after it.
    // Each backup is named a second after the last at least, as real ones,
    // which take longer than a second, always are: two backups under one key
    // would hide which one a restore was handed.
    `  e="$(date -u +%s)"; last="$(cat ${JSON.stringify(join(workDir, 'last-backup-epoch'))} 2>/dev/null || echo 0)"; (( e > last )) || e=$((last + 1)); echo "$e" > ${JSON.stringify(join(workDir, 'last-backup-epoch'))}`,
    '  if [[ -n "${BACKUP_NAMED_NEXT_DAY:-}" ]]; then ts="$(date -u -d "+1 day" +%Y%m%dT000001Z)"; else ts="$(date -u -d "@$e" +%Y%m%dT%H%M%SZ)"; fi',
    `  if [[ -z "\${BACKUP_WRITES_NOTHING:-}" ]]; then k=${bucketDir}/routine/\${ts:0:4}/\${ts:4:2}/\${ts:6:2}/footbag-\${ts}.db.gz; mkdir -p "$(dirname "$k")"; gzip -c ${db} > "$k"; fi`,
    // A serving site goes on writing after the backup, so a backup taken while
    // it runs never holds the newest row by the time a restore reads it.
    `  if [[ "$(cat ${service})" == active ]]; then sqlite3 ${db} "INSERT INTO system_job_runs VALUES ('job_$(date +%s%N)', 'SYS_Test', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL);"; fi`,
    `  echo success > ${result}; exit 0`,
    'fi',
    'exit 0',
  ].join('\n'));
  writeFileSync(join(binDir, 'journalctl'), `#!/usr/bin/env bash\ncat ${journal} 2>/dev/null\nexit 0\n`);
  writeFileSync(join(binDir, 'docker'), [
    '#!/usr/bin/env bash',
    `if [[ " $* " == *" ps --all --format "* ]]; then printf '%b' "\${DOCKER_STUB_PS-${HEALTHY_PS}}"; exit 0; fi`,
    'exit 0',
  ].join('\n'));
  writeFileSync(join(binDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
  for (const t of ['aws', 'systemctl', 'journalctl', 'docker', 'sleep']) chmodSync(join(binDir, t), 0o755);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function halfEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    ENV_PATH: envPath,
    EXPECTED_ENV: 'staging',
    HOST_DB_LOCK_FILE: join(workDir, 'db-operation.lock'),
    READINESS_BOUND_SECS: '0',
    ...extra,
  };
}

/** The host half behind its libraries, as the wire sends it. */
function runHalf(mode: string, extra: NodeJS.ProcessEnv = {}): { status: number; stdout: string; stderr: string } {
  const wire = join(workDir, 'wire.sh');
  writeFileSync(wire, [REPORT_LIB, LOCK_LIB, READINESS_LIB, REMOTE_HALF].map((f) => readFileSync(f, 'utf8')).join('\n'));
  const res = spawnSync('bash', [wire], { env: halfEnv({ MODE: mode, ...extra }), encoding: 'utf8', ...SPAWN_GUARD });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function said(out: string, key: string): string {
  return new RegExp(`^REHEARSE_${key}=(.*)$`, 'm').exec(out)?.[1] ?? '';
}

describe('the host half', () => {
  // Defect caught: the rehearsal putting an older database, or none, in place
  // on a host that is not staging, which on production is the live database.
  it.each([
    ['production', 'staging'],
    ['staging', 'production'],
  ])('refuses a host recording %s when sent for %s, changing nothing', (recorded, sentFor) => {
    writeFileSync(envPath, readFileSync(envPath, 'utf8').replace('FOOTBAG_ENV=staging', `FOOTBAG_ENV=${recorded}`));
    const r = runHalf('stage-stale', { EXPECTED_ENV: sentFor });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${MARKED_ERROR}the live-recovery rehearsal runs on staging only`);
    expect(newestJobRun(dbPath)).toBe('job_0002');
    expect(existsSync(callLog) ? readFileSync(callLog, 'utf8') : '').not.toMatch(/systemctl stop/);
  });

  // Defect caught: the rebuilt-host state staged without the database in place
  // proved off the host first, or with a database the backup still takes, so
  // the recovery after it would never meet the refusal it exists to survive.
  it('stages an older database undeclared, after proving the one in place off the host, and proves the backup refuses it', () => {
    const r = runHalf('stage-stale');
    expect(r.status, r.stderr).toBe(0);
    const finalKey = said(r.stdout, 'FINAL_KEY');
    // The database that was in place reached the bucket, the worker's last run with it.
    expect(finalKey).toMatch(/^routine\/\d{4}\/\d{2}\/\d{2}\/footbag-\d{8}T\d{6}Z\.db\.gz$/);
    // Taken once the service stopped, so it is the database exactly as it was left.
    const finalRun = newestJobRunIn(finalKey);
    expect(finalRun).toBe('job_0002');
    // The older snapshot is now the database in place, and nothing declared it.
    expect(said(r.stdout, 'STALE_KEY')).toBe(olderKey);
    expect(newestJobRun(dbPath)).toBe('job_0001');
    expect(said(r.stdout, 'STALE_JOB_RUN')).toBe('job_0001');
    expect(existsSync(join(dbDir, '.declared-restore'))).toBe(false);
    // The database that was in place is kept beside it, whole.
    const aside = asideCopies();
    expect(aside).toHaveLength(1);
    expect(newestJobRun(join(dbDir, aside[0]))).toBe(finalRun);
    // The backup was shown to refuse it. The service stays down until the
    // restore, and the timer runs again only after the refusal is proved, as
    // a rebuilt host boots with it: the restore restarts only a timer it found
    // running, so one left stopped here would leave staging with no backups.
    expect(readFileSync(join(workDir, 'journal'), 'utf8')).toContain('does not continue the stored history');
    const calls = readFileSync(callLog, 'utf8');
    expect(calls).toContain('systemctl stop footbag-backup.timer');
    expect(calls).toContain('systemctl stop footbag');
    expect(calls).not.toMatch(/systemctl start footbag$/m);
    expect(readFileSync(join(workDir, 'service'), 'utf8').trim()).toBe('inactive');
    expect(readFileSync(join(workDir, 'timer'), 'utf8').trim()).toBe('active');
    // Not before: a timer running while the refusal is still unproved would
    // keep uploading the older database if the backup turned out to take it.
    expect(calls.indexOf('systemctl start footbag-backup.timer'))
      .toBeGreaterThan(calls.lastIndexOf('systemctl start footbag-backup.service'));
  });

  // Defect caught: the ordinary recovery restored over a database the site
  // still writes to, so an audit row landing before the restore makes it
  // refuse and the drill fail at random; or the timer stopped with it, so the
  // restore, which restarts only a timer it found running, leaves backups off.
  it('holds the database still for an ordinary recovery: the service stops, the timer runs on', () => {
    const r = runHalf('stage-quiet');
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(callLog, 'utf8');
    expect(calls).toMatch(/^systemctl stop footbag$/m);
    expect(calls).not.toContain('systemctl stop footbag-backup.timer');
    expect(readFileSync(join(workDir, 'timer'), 'utf8').trim()).toBe('active');
    // The backup taken with the service stopped is the database exactly as
    // it stays: the worker wrote nothing after it.
    const finalKey = said(r.stdout, 'FINAL_KEY');
    expect(newestJobRunIn(finalKey)).toBe('job_0002');
    expect(newestJobRun(dbPath)).toBe('job_0002');
    expect(said(r.stdout, 'REPLACED_JOB_RUN')).toBe('job_0002');
    expect(asideCopies()).toHaveLength(0);
  });

  // Defect caught: a database with no job run staged, so a later verify by
  // job run "none" matches any kept copy that has none, the restored one
  // included, and proves nothing about what was kept.
  it.each([
    ['stage-quiet', 'the database in place', () => makeDb(dbPath, [])],
    ['stage-stale', 'the older snapshot', () => publish(olderKey, [])],
  ])('%s refuses when %s holds no job run, and names the restore that puts staging right', (mode, _what, arrange) => {
    arrange();
    // An empty database continues no stored history, so the backup the stage
    // takes first needs no lineage to judge it by.
    rmSync(join(workDir, 'lineage'));
    const r = runHalf(mode);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/holds no job run/);
    expect(r.stderr).toMatch(/scripts\/restore-db\.sh --target staging --rehearse-live --snapshot routine\//);
    expect(asideCopies()).toHaveLength(0);
  });

  // Defect caught: a staged database the backup takes reported as the
  // rebuilt-host state, so the rehearsal proves a recovery from a state it
  // never reached.
  it('fails the staging when the backup takes the older database', () => {
    // The older snapshot already holds the newest job run: nothing ran
    // between them, so it continues the stored history and the backup takes it.
    publish(olderKey, ['job_0001', 'job_0002']);
    const r = runHalf('stage-stale');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${MARKED_ERROR}the backup took the database in place`);
    // The older database is left in place with the service down, so the run
    // names the restore that puts the newest one back.
    expect(r.stderr).toMatch(/is in place, undeclared, .*scripts\/restore-db\.sh --target staging --rehearse-live --snapshot routine\//);
  });

  // Defect caught: a backup that started before midnight UTC and was named
  // after it read as missing, failing a stage whose database is safely off
  // the host.
  it('finds a backup named on the day after it started', () => {
    const r = runHalf('backup-now', { EXPECT: 'taken', BACKUP_NAMED_NEXT_DAY: '1' });
    expect(r.status, r.stderr).toBe(0);
    const key = said(r.stdout, 'BACKUP_KEY');
    expect(key).toMatch(/T000001Z\.db\.gz$/);
    expect(bucketKeys('routine')).toContain(key);
  });

  // Defect caught: with no older snapshot to stage, the database in place
  // replaced anyway, or set aside, leaving a host with nothing to serve.
  it('leaves the database in place when no snapshot is old enough to stage', () => {
    rmSync(join(s3Dir, BUCKET, 'routine'), { recursive: true });
    const r = runHalf('stage-stale');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${MARKED_ERROR}no routine snapshot is 60 minutes or more older`);
    expect(newestJobRun(dbPath)).toBe('job_0002');
    expect(asideCopies()).toHaveLength(0);
  });

  // Defect caught: the fresh-host state staged by deleting the database, or
  // before it is proved off the host.
  it('stages a host with no database, after proving the one in place off the host', () => {
    const r = runHalf('stage-empty');
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    const aside = asideCopies();
    expect(aside).toHaveLength(1);
    expect(newestJobRunIn(said(r.stdout, 'FINAL_KEY'))).toBe(newestJobRun(join(dbDir, aside[0])));
  });

  // Defect caught: staging run over a host mid-recovery, stopping a service an
  // erasure replay holds down or setting aside a database nothing has replayed.
  it.each([
    ['an erasure replay is pending', () => writeFileSync(join(dbDir, '.erasure-replay-pending'), 'x\n'), /an erasure replay is pending/],
    ['no database is in place', () => rmSync(dbPath), /no database in place/],
  ])('refuses to stage when %s, stopping nothing', (_label, arrange, message) => {
    arrange();
    const r = runHalf('stage-empty');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(existsSync(callLog) ? readFileSync(callLog, 'utf8') : '').not.toMatch(/systemctl stop/);
  });

  describe('verify', () => {
    const before = 'quarantine/20261201T000000Z/footbag-20261201T000000Z.db.gz';
    const kept = 'quarantine/20261214T050000Z/footbag-20261214T050000Z.db.gz';
    beforeEach(() => publish(before, ['job_old']));

    // Defect caught: a copy kept by an earlier recovery counted as this one's,
    // so a recovery that kept nothing passes.
    it('judges only what the recovery kept, not what was there before it', () => {
      expect(runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:job_old' }).status).toBe(1);
      publish(kept, ['job_0002']);
      const r = runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:job_0002' });
      expect(r.status, r.stderr).toBe(0);
      expect(said(r.stdout, 'KEPT')).toBe(kept);
    });

    // Defect caught: a kept copy that is not the database the recovery
    // replaced (the restored one, or another) accepted as proof it was kept.
    it('accepts a kept copy as the replaced database only by its newest job run', () => {
      publish(kept, ['job_0002']);
      expect(runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:job_0001' }).status).toBe(1);
      const r = runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:job_0002' });
      expect(r.status, r.stderr).toBe(0);
    });

    // Defect caught: a verify by job run "none" accepting any kept copy with
    // no job run, the restored database included, as the replaced one.
    it('refuses to judge a kept copy by a job run of none', () => {
      publish(kept, []);
      const r = runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:none' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${MARKED_ERROR}verify takes EXPECT_KEPT=jobrun:<id> naming a job run`);
    });

    // Defect caught: a fresh-host restore that wrote to quarantine/ when it
    // replaced nothing, passing unnoticed.
    it('fails a recovery that should keep nothing when it kept something', () => {
      expect(runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'none' }).status).toBe(0);
      publish(kept, ['job_0002']);
      expect(runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'none' }).status).toBe(1);
    });

    // Defect caught: a recovery that left the site down, a replay pending, or
    // backups stopped, reported as proved because the bucket looked right.
    it.each([
      ['the stack is not ready', () => ({ DOCKER_STUB_PS: 'nginx running \\nweb exited \\n' })],
      ['an erasure replay is pending', () => { writeFileSync(join(dbDir, '.erasure-replay-pending'), 'x\n'); return {}; }],
      ['the quarantine listing fails', () => ({ AWS_LIST_FAILS: '1' })],
      ['the backup timer is stopped', () => { writeFileSync(join(workDir, 'timer'), 'inactive\n'); return {}; }],
    ])('fails when %s', (_label, arrange) => {
      publish(kept, ['job_0002']);
      expect(runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:job_0002' }).status).toBe(0);
      const extra = arrange();
      expect(runHalf('verify', { KNOWN: before, EXPECT_KEPT: 'jobrun:job_0002', ...extra }).status).toBe(1);
    });
  });

  // Defect caught: a backup that reports success without reaching the bucket
  // taken as proof the database is off the host.
  it('fails a backup that reports success but wrote nothing', () => {
    const r = runHalf('backup-now', { EXPECT: 'taken', BACKUP_WRITES_NOTHING: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${MARKED_ERROR}the backup reported success, but no snapshot`);
    const ok = runHalf('backup-now', { EXPECT: 'taken' });
    expect(ok.status, ok.stderr).toBe(0);
    expect(bucketKeys('routine')).toContain(said(ok.stdout, 'BACKUP_KEY'));
  });
});

describe('the workstation half', () => {
  // Defect caught: the rehearsal aimed at production, or at no named host.
  it.each([
    [['--target', 'production']],
    [[]],
    [['--target', 'staging', '--bogus']],
  ])('refuses %j before reaching any host', (args) => {
    const r = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8', input: 'pw\n', env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(2);
    expect(existsSync(callLog)).toBe(false);
  });

  // The same guard letting a valid target through: it goes on to need a
  // terminal, since each restore asks for APPLY.
  it('lets staging through to its next precondition', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging'], {
      encoding: 'utf8', input: 'pw\n', env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no terminal');
  });

  /**
   * The whole rehearsal against stand-ins: ssh runs the real host half here,
   * and the restore is a stand-in that keeps the database it replaces under
   * quarantine/ (unless told not to), puts the snapshot in place and declares
   * itself, as scripts/restore-db.sh does under --rehearse-live.
   */
  function rehearse(restoreEnv: NodeJS.ProcessEnv = {}): { status: number | null; out: string; restores: string[] } {
    const restoreLog = join(workDir, 'restores.log');
    writeFileSync(join(binDir, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer('staging', '', { ses: 'stub', payment: 'stub' }),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.44\\nuser footbag\\n"; exit 0; fi',
      'done',
      'IFS= read -r _password',
      'exec bash',
    ].join('\n'));
    chmodSync(join(binDir, 'ssh'), 0o755);
    const restoreStub = join(workDir, 'restore-stub.sh');
    writeFileSync(restoreStub, [
      '#!/usr/bin/env bash',
      'IFS= read -r _password',
      `echo "$*" >> ${JSON.stringify(restoreLog)}`,
      `echo "service=$(cat ${JSON.stringify(join(workDir, 'service'))}) timer=$(cat ${JSON.stringify(join(workDir, 'timer'))})" >> ${JSON.stringify(join(workDir, 'restore-states.log'))}`,
      '[[ -n "${FAKE_RESTORE_FAILS:-}" ]] && exit 1',
      'snap=""; empty=0',
      'while [[ $# -gt 0 ]]; do case "$1" in --snapshot) snap="$2"; shift 2 ;; --onto-empty) empty=1; shift ;; *) shift ;; esac; done',
      `db=${JSON.stringify(dbPath)}; b=${JSON.stringify(join(s3Dir, BUCKET))}`,
      // The live content check: a snapshot that does not hold the newest row
      // of the database in place is refused, as restore-db.sh refuses one
      // missing the newest audit row. Job runs stand in for audit rows here.
      'if (( ! empty )); then',
      // ordering-is-the-contract: the restore judges by the newest row of the database in place.
      '  newest="$(sqlite3 "$db" "SELECT id FROM system_job_runs ORDER BY started_at DESC, id DESC LIMIT 1;")"',
      '  gunzip -c "$b/$snap" > "$db.check"',
      '  held="$(sqlite3 "$db.check" "SELECT count(*) FROM system_job_runs WHERE id = \'$newest\';")"; rm -f "$db.check"',
      '  [[ -z "$newest" || "$held" == 1 ]] || { echo "the snapshot is older than the database in place" >&2; exit 1; }',
      'fi',
      'if (( ! empty )) && [[ -z "${FAKE_RESTORE_KEEPS_NOTHING:-}" ]]; then',
      '  ts="$(date -u +%Y%m%dT%H%M%SZ)"; d="$b/quarantine/${ts}-$$"; mkdir -p "$d"',
      '  gzip -c "$db" > "$d/footbag-${ts}.db.gz"',
      'fi',
      'gunzip -c "$b/$snap" > "$db.in" && mv "$db.in" "$db"',
      `touch ${JSON.stringify(join(dbDir, '.declared-restore'))}`,
      `echo active > ${JSON.stringify(join(workDir, 'service'))}`,
    ].join('\n'));
    chmodSync(restoreStub, 0o755);
    const pin = join(workDir, 'pin');
    writeFileSync(pin, '[203.0.113.44]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
    const cred = join(workDir, 'cred');
    writeFileSync(cred, 'fixture-sudo-password\n', { mode: 0o600 });
    const res = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target staging < ${JSON.stringify(cred)}; echo "EXIT=$?"`, {
      env: {
        ...halfEnv(),
        ...awsIdentityStubEnv(workDir),
        FOOTBAG_KNOWN_HOSTS: pin,
        REHEARSE_RESTORE_DB: restoreStub,
        ...restoreEnv,
      },
    });
    const out = res.stdout ?? '';
    return {
      status: Number(/EXIT=(\d+)/.exec(out)?.[1] ?? -1),
      out,
      restores: existsSync(restoreLog) ? readFileSync(restoreLog, 'utf8').trim().split('\n') : [],
    };
  }

  // Defect caught: the rehearsal reporting the three recoveries proved without
  // running each through the restore with the live guards armed, or onto an
  // empty host without --onto-empty.
  it('runs the three recoveries in order through the restore, armed as live, and proves each', () => {
    const r = rehearse();
    expect(r.status, r.out).toBe(0);
    expect(r.restores).toHaveLength(3);
    for (const call of r.restores) expect(call).toMatch(/^--target staging --rehearse-live /);
    expect(r.restores[2]).toContain('--onto-empty');
    expect(r.restores[0]).not.toContain('--onto-empty');
    expect(r.restores[1]).not.toContain('--onto-empty');
    // Each recovery's own proof line, and backups running on what it left.
    expect(r.out).toMatch(/ordinary recovery: routine\/\S+ restored/);
    expect(r.out).toMatch(/rebuilt-host recovery: the backup refused the stale database/);
    expect(r.out).toMatch(/fresh-host recovery: /);
    expect(newestJobRun(dbPath)).toMatch(/^job_\d{10,}$/);
    // Each restore met the state a live host would hand it: the site stopped
    // so nothing writes past the backup; the timer running where a live host
    // runs it, so the restore pauses and restarts it; none on a fresh host.
    const states = readFileSync(join(workDir, 'restore-states.log'), 'utf8').trim().split('\n');
    expect(states).toEqual([
      'service=inactive timer=active',
      'service=inactive timer=active',
      'service=inactive timer=inactive',
    ]);
    // Staging is left backing itself up.
    expect(readFileSync(join(workDir, 'timer'), 'utf8').trim()).toBe('active');
  });

  // Defect caught: a recovery that kept nothing off the host reported as
  // proved, or the rehearsal going on to stage the next state over a host the
  // failed recovery left unproved.
  it('fails, and stages nothing more, when a recovery keeps nothing of the database it replaced', () => {
    const r = rehearse({ FAKE_RESTORE_KEEPS_NOTHING: '1' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('ordinary recovery was not proved');
    // The operator is handed the restore that puts staging right.
    expect(r.out).toContain('scripts/restore-db.sh --target staging --rehearse-live');
    expect(r.restores).toHaveLength(1);
    expect(asideCopies()).toHaveLength(0);
  });
});
