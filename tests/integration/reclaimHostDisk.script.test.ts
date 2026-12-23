/**
 * Reclaiming a deployed host's disk: scripts/reclaim-host-disk.sh and its
 * root-side body.
 *
 * What these pin: a report-only run removes nothing; an applied run removes
 * exactly the journal past its size cap, dangling images, the build cache and the
 * set-aside database copies past seven days, and never a tagged image, a
 * container or the live database; a step that fails is reported with the
 * tool's own line while the rest still run; and the operator half refuses a
 * missing target, a host that records another environment, and an unconfirmed
 * production reclaim, each before anything reaches the host.
 *
 * The root-side body runs here with docker and journalctl stubbed and real
 * files in a scratch database directory; the operator half runs against a
 * stand-in ssh that records the stream it is sent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { isoFromNow } from '../fixtures/clock';
import { LOCK_HOLDER, whileHostLockHeld } from '../fixtures/hostLock';

const REPO = process.cwd();
const REMOTE_HALF = join(REPO, 'scripts/internal/reclaim-host-disk-remote.sh');
const REPORT_LIB = join(REPO, 'scripts/lib/closing-report-remote.sh');
const LOCK_LIB = join(REPO, 'scripts/lib/host-db-lock-remote.sh');
const PRUNE_LIB = join(REPO, 'scripts/internal/prune-db-copies.sh');
const SCRIPT = join(REPO, 'scripts/reclaim-host-disk.sh');

/** 2026-12-08T12:00:00Z: copies are judged old or recent against it. */
const NOW_EPOCH = '1796731200';
const OLD = 'footbag.db.pre-restore.20261120T120000Z';
const OLD_MIGRATION = 'footbag.db.pre-migration.20261101T000000Z';
const RECENT = 'footbag.db.pre-migration.20261206T120000Z';
// The newest restore copy, which the prune keeps for thirty days; its presence
// is what lets the older one above go after seven.
const RECENT_RESTORE = 'footbag.db.pre-restore.20261205T120000Z';
const LIVE = ['footbag.db', 'footbag.db-wal', 'footbag.db-shm'];

let work: string;
let bin: string;
let dbDir: string;
let callLog: string;

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

beforeEach(() => {
  work = createScratchDir('reclaim-host-disk');
  bin = join(work, 'bin');
  dbDir = join(work, 'db');
  callLog = join(work, 'calls.log');
  mkdirSync(bin);
  mkdirSync(dbDir);
  for (const f of [...LIVE, OLD, OLD_MIGRATION, RECENT, RECENT_RESTORE]) writeFileSync(join(dbDir, f), 'x');
  // FAIL_STEP names a command line ("docker image prune") that fails.
  for (const tool of ['docker', 'journalctl']) {
    exe(join(bin, tool), [
      `echo "${tool} $*" >> ${JSON.stringify(callLog)}`,
      `[[ -n "\${FAIL_STEP:-}" && "${tool} $*" == "\${FAIL_STEP}"* ]] && { echo "Error response from daemon: stand-in refusal" >&2; exit 1; }`,
      'echo "stand-in output"',
    ]);
  }
});

afterEach(() => removeScratch(work));

const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : []);

/** The stand-in host's database operation lock, inside the case's own directory. */
const lockFile = () => join(work, 'db-operation.lock');

function runRemote(env: NodeJS.ProcessEnv) {
  const res = spawnSync('bash', [], {
    input: [REPORT_LIB, LOCK_LIB, PRUNE_LIB, REMOTE_HALF].map((f) => readFileSync(f, 'utf8')).join('\n'),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOST_DB_LOCK_FILE: lockFile(),
      DB_DIR: dbDir,
      DATA_DIR: work,
      PRUNE_NOW_EPOCH: NOW_EPOCH,
      ...env,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

describe('the root-side body', () => {
  it('reports where the disk went and removes nothing without APPLY', () => {
    // Defect caught: a report that deletes, so the read an operator makes to
    // understand an incident changes the host under them.
    const res = runRemote({ APPLY: '0' });
    expect(res.status, res.out).toBe(0);
    expect(calls()).toEqual(['docker system df', 'journalctl --disk-usage']);
    for (const f of [...LIVE, OLD, OLD_MIGRATION, RECENT]) expect(existsSync(join(dbDir, f)), f).toBe(true);
    expect(res.out).toContain(OLD);
    expect(res.out).toMatch(/report only: nothing was removed/);
  });

  it('lists a damaged database\'s log set aside by a restore beside the other copies', () => {
    // Defect caught: a copy the prune keeps or deletes that the report never
    // shows, so the operator cannot see the disk it holds.
    const wal = 'footbag.db.pre-restore-wal.20261205T120000Z';
    writeFileSync(join(dbDir, wal), 'x');
    const res = runRemote({ APPLY: '0' });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain(wal);
  });

  it('with APPLY reclaims the safe set, deletes only the copies past seven days, and never a tagged image', () => {
    // Defect caught: a reclaim that takes the current release's images while
    // the stack is down, deletes the live database, or keeps copies forever.
    const res = runRemote({ APPLY: '1' });
    expect(res.status, res.out).toBe(0);
    expect(calls()).toEqual([
      'docker system df',
      'journalctl --disk-usage',
      'journalctl --vacuum-size=1G',
      'docker image prune -f',
      'docker builder prune -af',
    ]);
    expect(calls().some((c) => / -a\b|system prune|container/.test(c.replace('builder prune -af', '')))).toBe(false);
    expect(existsSync(join(dbDir, OLD))).toBe(false);
    expect(existsSync(join(dbDir, OLD_MIGRATION))).toBe(false);
    for (const f of [...LIVE, RECENT, RECENT_RESTORE]) expect(existsSync(join(dbDir, f)), f).toBe(true);
  });

  it('reports a failed step with the tool\'s own line and still runs the rest', () => {
    // Defect caught: one refused removal ending the run, so the copies that
    // would have freed the disk are never reached, or the failure going unsaid.
    const res = runRemote({ APPLY: '1', FAIL_STEP: 'docker image prune' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/---FOOTBAG-PROBLEM--- ERROR dangling images: exit 1: Error response from daemon: stand-in refusal/);
    expect(calls()).toContain('docker builder prune -af');
    expect(existsSync(join(dbDir, OLD))).toBe(false);
  });

  it('removes nothing while a restore or a deploy holds the host, and still reports', async () => {
    // Defect caught: the set-aside copy a running restore would fall back to,
    // or the images a running deploy just loaded, deleted from under it.
    await whileHostLockHeld(lockFile(), () => {
      const res = runRemote({ APPLY: '1' });
      expect(res.status).toBe(1);
      expect(res.out).toContain(`another database operation is running on this host (${LOCK_HOLDER})`);
      expect(calls().filter((c) => /prune|vacuum/.test(c))).toEqual([]);
      expect(existsSync(join(dbDir, OLD))).toBe(true);

      const report = runRemote({ APPLY: '0' });
      expect(report.status, report.out).toBe(0);
      expect(report.out).toMatch(/report only: nothing was removed/);
    });
  });

  it('refuses an APPLY that is neither 0 nor 1, before touching anything', () => {
    const res = runRemote({ APPLY: 'yes' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/APPLY must be 0 or 1/);
    expect(calls()).toEqual([]);
  });
});

describe('the operator half', () => {
  let home: string;
  let streamFile: string;
  let pin: string;

  function client(recordedEnv?: string) {
    exe(join(bin, 'ssh'), [
      hostIdentityAnswer(recordedEnv),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then echo "hostname 203.0.113.20"; echo "user footbag"; exit 0; fi',
      'done',
      `cat > ${JSON.stringify(streamFile)}`,
      // HOST_SAYS is a problem the root-side body marked, on stderr as it does.
      '[[ -n "${HOST_SAYS:-}" ]] && printf "%s\\n" "$HOST_SAYS" >&2',
      'exit 0',
    ]);
  }

  beforeEach(() => {
    home = join(work, 'home');
    streamFile = join(work, 'stream.txt');
    pin = join(work, 'known_hosts');
    mkdirSync(join(home, 'AWS'), { recursive: true });
    // Staging's file only: production's password is never filed, and a copy
    // of it on disk is refused outright.
    writeFileSync(join(home, 'AWS', 'AWS_OPERATOR.txt'), 'stub-sudo-password\n', { mode: 0o600 });
    writeFileSync(pin, '[203.0.113.20]:22 ssh-ed25519 AAAA\n', { mode: 0o644 });
    // The backup read. BACKUP is "<YYYY/MM/DD>|<LastModified>": the day prefix
    // the newest routine backup sits under and its time; LIST_FAIL refuses it.
    exe(join(bin, 'aws'), [
      `echo "aws $*" >> ${JSON.stringify(callLog)}`,
      '[[ "$1 $2" == "s3api list-objects-v2" ]] || { echo "stand-in aws: unhandled $*" >&2; exit 2; }',
      '[[ -n "${LIST_FAIL:-}" ]] && { echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2; exit 254; }',
      'pre=""; for a in "$@"; do [[ "$p" == "--prefix" ]] && pre="$a"; p="$a"; done',
      '[[ " $* " == *" --bucket footbag-env-db-snapshots "* && "$pre" == "routine/${BACKUP%%|*}/" ]] && { echo "${BACKUP#*|}"; exit 0; }',
      'echo None',
    ]);
    exe(join(bin, 'terraform'), [
      '[[ "$*" == *"output -raw snapshots_bucket_name"* ]] && { printf %s footbag-env-db-snapshots; exit 0; }',
      'exit 1',
    ]);
    exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
  });

  /** A backup taken the given number of minutes ago, in the stand-in's form. */
  const backup = (minutesAgo: number) => {
    const iso = isoFromNow(-minutesAgo * 60_000);
    return `${iso.slice(0, 10).replace(/-/g, '/')}|${iso.slice(0, 19)}+00:00`;
  };

  /**
   * No terminal. Staging's password is its file's line on stdin; production's
   * is handed on by a calling run, piped with the marker on the one call, the
   * only way a run with no terminal has it. Node's own stdin for a child is a
   * socket, so bash makes the pipe.
   */
  function run(args: string[], recordedEnv?: string, extra: NodeJS.ProcessEnv = {}) {
    client(recordedEnv);
    const handOn = args.includes('production');
    const res = spawnSync('setsid', handOn
      ? ['bash', '-c', 'printf "%s\\n" stub-sudo-password | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$@"', '_', SCRIPT, ...args]
      : ['bash', SCRIPT, ...args], {
      cwd: REPO,
      ...(handOn ? {} : { input: 'stub-sudo-password\n' }),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FOOTBAG_HOST_SSH_BIN: join(bin, 'ssh'),
        FOOTBAG_KNOWN_HOSTS: pin,
        HOME: home,
        RECLAIM_HOST_DISK_AWS_BIN: join(bin, 'aws'),
        RECLAIM_HOST_DISK_TERRAFORM_BIN: join(bin, 'terraform'),
        AWS_PROFILE: 'stub-profile',
        AWS_IDENTITY_BIN: join(bin, 'identity'),
        AWS_PROFILE_BIN: join(bin, 'identity'),
        BACKUP: backup(5),
        ...extra,
      },
      ...SPAWN_GUARD,
    });
    const stream = existsSync(streamFile) ? readFileSync(streamFile, 'utf8').split('\n') : null;
    return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}`, stream };
  }

  it('sends the password, the one value and the three bodies, reporting only unless --apply', () => {
    // Defect caught: the password anywhere but the first line, a body missing
    // from the stream, or a report-only run that reclaims.
    const report = run(['--target', 'staging']);
    expect(report.status, report.out).toBe(0);
    expect(report.stream![0]).toBe('stub-sudo-password');
    expect(report.stream![1]).toBe('APPLY=0');
    const sent = report.stream!.join('\n');
    expect(sent).toContain('prune_db_copies() {');
    expect(sent).toContain('host_db_lock() {');
    expect(sent).toContain('Root-side body of scripts/reclaim-host-disk.sh');
    expect(report.out).toMatch(/nothing removed on staging/);

    const apply = run(['--target', 'staging', '--apply']);
    expect(apply.status, apply.out).toBe(0);
    expect(apply.stream![1]).toBe('APPLY=1');
  });

  it('claims the expired database copies were reclaimed only when the host pruned them all', () => {
    // Defect caught: a closing report that proves the old database copies gone
    // while the warning above it says one could not be deleted.
    const proven = (out: string) => out.slice(out.indexOf('Proven:'), out.includes('Not proven:') ? out.indexOf('Not proven:') : undefined);
    const clean = run(['--target', 'staging', '--apply']);
    expect(clean.status, clean.out).toBe(0);
    expect(proven(clean.out)).toContain('database copies');

    const partial = run(['--target', 'staging', '--apply'], undefined, {
      HOST_SAYS: '---FOOTBAG-PROBLEM--- WARN the database copies in /srv/footbag/db were not all pruned (the reason is above)',
    });
    expect(partial.status, partial.out).toBe(0);
    expect(proven(partial.out)).toContain('disk reclaimed on staging');
    expect(proven(partial.out)).not.toContain('database copies');
    expect(partial.out.slice(partial.out.indexOf('Not proven:'))).toContain('database copies');
  });

  it('removes nothing while the newest backup is older than fifteen minutes, from both sides', () => {
    // Defect caught: the set-aside database copies deleted while the backups
    // have stopped landing, taking away the last way back.
    const stale = run(['--target', 'staging', '--apply'], undefined, { BACKUP: backup(17) });
    expect(stale.status).not.toBe(0);
    expect(stale.out).toMatch(/newest backup in footbag-env-db-snapshots is 17 minutes old, more than 15/);
    expect(stale.stream).toBeNull();

    const fresh = run(['--target', 'staging', '--apply'], undefined, { BACKUP: backup(14) });
    expect(fresh.status, fresh.out).toBe(0);
    expect(fresh.stream![1]).toBe('APPLY=1');
  });

  it('refuses, with the tool\'s reason, a backup listing it cannot make, and sends nothing', () => {
    const res = run(['--target', 'staging', '--apply'], undefined, { LIST_FAIL: '1' });
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/could not list footbag-env-db-snapshots: .*AccessDenied/);
    expect(res.stream).toBeNull();
  });

  it('reads no backup for a report, which removes nothing', () => {
    const res = run(['--target', 'staging'], undefined, { LIST_FAIL: '1' });
    expect(res.status, res.out).toBe(0);
    expect(calls().some((c) => c.startsWith('aws '))).toBe(false);
  });

  it('refuses production --apply with no terminal to confirm at, sending nothing', () => {
    // Defect caught: a production reclaim run unattended, by a job or an agent.
    const res = run(['--target', 'production', '--apply']);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/not confirmed; nothing was removed/);
    expect(res.stream).toBeNull();
  });

  it('reports on production without asking, since a report changes nothing', () => {
    const res = run(['--target', 'production']);
    expect(res.status, res.out).toBe(0);
    expect(res.stream![1]).toBe('APPLY=0');
  });

  it('refuses a host that records another environment, sending nothing', () => {
    const res = run(['--target', 'staging', '--apply'], 'production');
    expect(res.status).not.toBe(0);
    expect(res.stream).toBeNull();
  });

  it.each([
    [[], /target/i],
    [['--target', 'dev'], /target/i],
    [['--target'], /--target requires a value/],
    [['--target', 'staging', '--yes'], /unknown argument '--yes'/],
  ])('refuses %j before reaching the host', (args, said) => {
    const res = run(args as string[]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(said);
    expect(res.stream).toBeNull();
  });
});
