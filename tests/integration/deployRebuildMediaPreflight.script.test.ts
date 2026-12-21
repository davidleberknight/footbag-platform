/**
 * A rebuild deploy ships a database only when every stored file it names is in
 * the bucket already or is in the upload the same deploy carries, and it proves
 * that before anything reaches the host.
 *
 * Judged afterwards, a missing file is a broken image on a live site whose
 * previous database is already gone. On the host the upload itself runs while
 * the old site is still serving, so an upload that fails changes nothing.
 *
 * The workstation stretch runs from the gate to the first host connection, with
 * the Terraform read, the identity step and the checker replaced and an ssh that
 * records being called. The host stretch runs from the upload to the promotion,
 * with aws, systemctl and the compose call recording their order.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = process.cwd();
const KEY = 'member_x/detached/media_new-thumb.jpg';

let world: string;
let bin: string;
let log: string;

const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

function slice(file: string, first: string, last: string): string {
  const lines = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(first));
  const end = lines.findIndex((l, i) => i > start && l.startsWith(last));
  expect(start, `${file} has the line that starts the stretch`).toBeGreaterThan(-1);
  expect(end, `${file} has the line that ends the stretch`).toBeGreaterThan(start);
  return lines.slice(start, end).join('\n');
}

function stub(name: string, body: string[]): void {
  writeFileSync(join(bin, name), ['#!/usr/bin/env bash', ...body].join('\n') + '\n', { mode: 0o755 });
}

function bash(lines: string[], env: NodeJS.ProcessEnv = {}) {
  const driver = join(world, 'driver.sh');
  writeFileSync(driver, lines.join('\n') + '\n');
  const res = spawnSync('bash', [driver], {
    cwd: world,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...env },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

beforeEach(() => {
  world = createScratchDir('deploy-media-preflight');
  bin = join(world, 'bin');
  log = join(world, 'calls.log');
  mkdirSync(bin);
});

afterEach(() => removeScratch(world));

describe('the media gate before anything is shipped', () => {
  /**
   * A checker keeping the real one's contract over a single key: present when
   * the named upload folder holds it, or when the bucket folder does and the
   * upload does not replace the bucket.
   */
  function drive(opts: { sync: 'yes' | 'no'; keep: 'yes' | 'no'; inUpload: boolean; inBucket: boolean; crash?: boolean }) {
    const bucket = join(world, 'bucket');
    for (const [dir, held] of [[join(world, '.curated-build'), opts.inUpload], [bucket, opts.inBucket]] as const) {
      mkdirSync(join(dir, 'member_x/detached'), { recursive: true });
      if (held) writeFileSync(join(dir, KEY), 'bytes');
    }
    mkdirSync(join(world, 'database'));
    const db = new Database(join(world, 'database/footbag.db'));
    db.exec('CREATE TABLE sealed (id INTEGER PRIMARY KEY)');
    db.close();
    mkdirSync(join(world, 'scripts/lib'), { recursive: true });
    writeFileSync(join(world, 'scripts/lib/shipped-db-checks.sh'), 'shipped_db_checks() { return 0; }\n');
    stub('ssh', [`echo "ssh $*" >> ${JSON.stringify(log)}`]);
    stub('checker', [
      `echo "checked $MEDIA_STORAGE_S3_BUCKET $FOOTBAG_DB_PATH" >> ${JSON.stringify(log)}`,
      opts.crash ? 'exit 2' : ':',
      `if [[ -n "$MEDIA_CHECK_UPLOAD_DIR" && -f "$MEDIA_CHECK_UPLOAD_DIR/${KEY}" ]]; then exit 0; fi`,
      `if [[ "$MEDIA_CHECK_UPLOAD_REPLACES" != yes && -f "${bucket}/${KEY}" ]]; then exit 0; fi`,
      'exit 1',
    ]);
    return bash([
      'set -euo pipefail',
      `source ${JSON.stringify(join(REPO_ROOT, 'scripts/lib/closing-report.sh'))}`,
      'tf_output_read() { case "$2" in media_bucket_name) TF_OUTPUT_VALUE=footbag-test-media ;; *) TF_OUTPUT_VALUE=E2TESTDIST ;; esac; }',
      'tf_output_explain() { :; }',
      'aws_profile_ensure() { :; }',
      `source ${JSON.stringify(join(REPO_ROOT, 'scripts/lib/media-integrity-gate.sh'))}`,
      `REPO_ROOT=${JSON.stringify(world)}; LOCAL_DB="$REPO_ROOT/database/footbag.db"`,
      'REMOTE=footbag-production; FOOTBAG_ENV=production; SSH_OPTS=(); REMOTE_RELEASE_DIR=/home/footbag/footbag-release',
      `SYNC_MEDIA=${opts.sync}; KEEP_MEDIA=${opts.keep}`,
      slice('scripts/deploy-rebuild.sh', '# Every stored file the database names', 'echo "== Rsyncing source to host..."'),
    ], {
      DEPLOY_MEDIA_CHECK_CMD: join(bin, 'checker'),
      AWS_REGION: 'us-east-1',
      // Left over in the operator's shell: must never vouch for an absent file.
      MEDIA_CHECK_UPLOAD_DIR: join(world, '.curated-build'),
    });
  }

  const reachedHost = () => calls().some((c) => c.startsWith('ssh '));

  it('refuses with the host never reached when the upload is skipped and the bucket lacks the file', () => {
    // Defect: a deploy without the upload replaces the live database and a
    // member sees a broken picture, with the old database already gone.
    const r = drive({ sync: 'no', keep: 'yes', inUpload: true, inBucket: false });
    expect(r.status, r.out).toBe(1);
    expect(calls()[0]).toBe(`checked footbag-test-media ${world}/database/footbag.db`);
    expect(reachedHost()).toBe(false);
    expect(r.out).toMatch(/skips the upload, so nothing was deployed/);
  });

  it('goes on to the host when the missing file is in this deploy\'s upload', () => {
    // Defect: the gate refuses every deploy that carries new media, so a new
    // picture can never be shipped.
    const r = drive({ sync: 'yes', keep: 'yes', inUpload: true, inBucket: false });
    expect(r.status, r.out).toBe(0);
    expect(reachedHost()).toBe(true);
  });

  it('counts the bucket when the upload only adds', () => {
    // Defect: a file already on the live site is called missing and production
    // cannot deploy.
    const r = drive({ sync: 'yes', keep: 'yes', inUpload: false, inBucket: true });
    expect(r.status, r.out).toBe(0);
    expect(reachedHost()).toBe(true);
  });

  it('does not count a file the deleting upload is about to remove', () => {
    // Defect: staging's deleting upload removes the one copy of a file the
    // check had just accepted.
    const r = drive({ sync: 'yes', keep: 'no', inUpload: false, inBucket: true });
    expect(r.status, r.out).toBe(1);
    expect(reachedHost()).toBe(false);
  });

  it('refuses a check that never ran, and does not call it missing media', () => {
    // Defect: an expired key lets an unchecked database through to the host.
    const r = drive({ sync: 'yes', keep: 'yes', inUpload: true, inBucket: true, crash: true });
    expect(r.status, r.out).toBe(1);
    expect(reachedHost()).toBe(false);
    expect(r.out).toMatch(/could not run \(exit 2\)/);
  });
});

describe('the host uploads media while the old site is still serving', () => {
  function drive(opts: { sync: 'yes' | 'no'; keep: 'yes' | 'no'; folder?: boolean; uploadExit?: number }) {
    if (opts.folder !== false) mkdirSync(join(world, '.curated-build'));
    stub('aws', [`echo "aws $*" >> ${JSON.stringify(log)}`, `exit ${opts.uploadExit ?? 0}`]);
    // Asked whether a backup is running, it answers as an idle host does.
    stub('systemctl', [`echo "systemctl $*" >> ${JSON.stringify(log)}`, '[ "$1" != show ] || echo inactive']);
    return bash([
      'set -euo pipefail',
      readFileSync(join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh'), 'utf8'),
      'require_env() { printf footbag-test-media; }',
      `compose_cmd() { echo "compose $*" >> ${JSON.stringify(log)}; }`,
      `RELEASE_DIR=${JSON.stringify(world)}; AWS_PROFILE_VAL=p; AWS_REGION_VAL=us-east-1`,
      `SYNC_MEDIA=${opts.sync}; KEEP_MEDIA=${opts.keep}`,
      slice('scripts/internal/deploy-rebuild-remote.sh', '# Media upload, ahead of the stop.', 'echo "---FOOTBAG-RELEASE--- PROMOTING"'),
      'echo REACHED-PROMOTION',
    ]);
  }

  const uploads = () => calls().filter((c) => c.startsWith('aws s3 sync'));
  const stopAt = () => calls().findIndex((c) => c === 'systemctl stop footbag');

  it('leaves the service running when the upload fails', () => {
    // Defect: an upload that fails after the stop leaves the site down.
    const r = drive({ sync: 'yes', keep: 'yes', uploadExit: 1 });
    expect(r.status, r.out).toBe(1);
    expect(uploads()).toHaveLength(1);
    expect(stopAt()).toBe(-1);
    expect(r.out).not.toContain('REACHED-PROMOTION');
  });

  it('uploads before the stop and deletes nothing when media is kept', () => {
    // Defect: production's upload deletes objects only the bucket holds.
    const r = drive({ sync: 'yes', keep: 'yes' });
    expect(r.status, r.out).toBe(0);
    expect(uploads()).toHaveLength(1);
    // The media folder alone: the folder above it is the whole release.
    expect(uploads()[0]).toContain(` ${world}/.curated-build/ s3://footbag-test-media/`);
    expect(uploads()[0]).not.toContain('--delete');
    expect(stopAt()).toBeGreaterThan(calls().indexOf(uploads()[0]));
    expect(r.out).toContain('REACHED-PROMOTION');
  });

  it('removes stale objects only after the stop, when media is not kept', () => {
    // Defect: files the running site still shows vanish before it is replaced.
    const r = drive({ sync: 'yes', keep: 'no' });
    expect(r.status, r.out).toBe(0);
    expect(uploads().map((u) => u.includes('--delete'))).toEqual([false, true]);
    expect(calls().indexOf(uploads()[0])).toBeLessThan(stopAt());
    expect(calls().indexOf(uploads()[1])).toBeGreaterThan(stopAt());
  });

  it('refuses before the stop when the upload folder never arrived', () => {
    // Defect: an upload that was asked for is skipped with a warning and the
    // database ships without its files.
    const r = drive({ sync: 'yes', keep: 'yes', folder: false });
    expect(r.status, r.out).toBe(1);
    expect(stopAt()).toBe(-1);
  });

  it.each(['yes', 'no'] as const)('touches the bucket not at all when no upload was asked for (keep=%s)', (keep) => {
    // Defect: a deploy told to leave the bucket alone changes it, or dies in the
    // delete with the service already stopped.
    const r = drive({ sync: 'no', keep });
    expect(r.status, r.out).toBe(0);
    expect(calls().filter((c) => c.startsWith('aws'))).toEqual([]);
    expect(stopAt()).toBeGreaterThan(-1);
  });
});
