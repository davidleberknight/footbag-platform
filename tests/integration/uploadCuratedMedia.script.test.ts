/**
 * scripts/upload-curated-media.sh: add the media files a bucket lacks, without
 * a deploy and without replacing a database.
 *
 * It may only add, only before launch on production, only from a build that
 * satisfies the local database, and only once a person has typed the word. Each
 * refusal sits beside a run the same guard lets through.
 *
 * The AWS CLI, Terraform and the checker are stand-ins; the bucket is a folder,
 * so a run's effect is read from what the folder holds afterwards.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/upload-curated-media.sh');

let work: string;
let bucket: string;
let build: string;
let log: string;

const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
const realUploads = () => calls().filter((c) => c.startsWith('s3 sync') && !c.includes('--dryrun'));

function stub(name: string, body: string[]): string {
  const path = join(work, name);
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n', { mode: 0o755 });
  return path;
}

beforeEach(() => {
  work = createScratchDir('upload-curated-media');
  bucket = join(work, 'bucket');
  build = join(work, 'build');
  log = join(work, 'calls.log');
  mkdirSync(bucket);
  mkdirSync(build);
  writeFileSync(join(bucket, 'only-in-bucket.jpg'), 'x');
  writeFileSync(join(build, 'avatar-thumb.jpg'), 'x');
  writeFileSync(join(work, 'footbag.db'), '');
});

afterEach(() => removeScratch(work));

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...awsIdentityStubEnv(work),
    AWS_REGION: 'us-east-1',
    UPLOAD_CURATED_MEDIA_DB: join(work, 'footbag.db'),
    UPLOAD_CURATED_MEDIA_BUILD_DIR: build,
    UPLOAD_CURATED_MEDIA_AWS_BIN: stub('aws', [
      `echo "$*" >> ${JSON.stringify(log)}`,
      'if [[ "$1 $2" == "ssm get-parameter" ]]; then',
      '  [[ "$MARKER" == unreadable ]] && { echo "AccessDenied" >&2; exit 254; }',
      '  echo "$MARKER"; exit 0',
      'fi',
      `for f in ${JSON.stringify(build)}/*; do`,
      `  [[ -f "$f" && ! -f ${JSON.stringify(bucket)}/"\${f##*/}" ]] || continue`,
      '  if [[ "$*" == *--dryrun* ]]; then echo "(dryrun) upload: $f"; continue; fi',
      `  [[ "$UPLOAD_BROKEN" == 1 ]] || cp "$f" ${JSON.stringify(bucket)}/`,
      'done',
    ]),
    TF_OUTPUT_BIN: stub('terraform', [
      'case "${!#}" in media_bucket_name) printf footbag-staging-media ;; *) printf E2TESTDIST ;; esac',
    ]),
    // Two files are required, the avatar and one only the bucket holds, each in
    // the upload folder named or, unless the upload replaces it, in the bucket.
    DEPLOY_MEDIA_CHECK_CMD: stub('checker', [
      'for f in avatar-thumb.jpg only-in-bucket.jpg; do',
      '  [[ -n "$MEDIA_CHECK_UPLOAD_DIR" && -f "$MEDIA_CHECK_UPLOAD_DIR/$f" ]] && continue',
      `  [[ "$MEDIA_CHECK_UPLOAD_REPLACES" != yes && -f ${JSON.stringify(bucket)}/$f ]] || exit 1`,
      'done',
    ]),
    MARKER: 'false',
    UPLOAD_BROKEN: '',
    ...extra,
  };
}

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', input: '', env: env(extra), ...SPAWN_GUARD });
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

function atTerminal(target: string, typed: string, extra: NodeJS.ProcessEnv = {}) {
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target ${target}; echo "EXIT=$?"`, {
    typed: [`${typed}\n`],
    env: env(extra),
  });
  const m = r.stdout.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out: r.stdout + r.stderr };
}

describe('refusals, with nothing uploaded', () => {
  it('takes no default target', () => {
    // Defect: an upload lands on whichever environment a default named.
    expect(run([]).status).toBe(2);
    expect(calls()).toEqual([]);
  });

  it.each(['true', 'unreadable', ''])('refuses production when the live marker reads "%s"', (marker) => {
    // Defect: after launch, a stale local build puts back media a curator deleted.
    const r = run(['--target', 'production'], { MARKER: marker });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/production-live marker/);
    expect(calls().filter((c) => c.startsWith('s3'))).toEqual([]);
  });

  it('refuses when neither the build nor the bucket holds a file the database names', () => {
    // Defect: the run uploads something, reports success, and the picture is still broken.
    const empty = join(work, 'empty');
    mkdirSync(empty);
    const r = run(['--target', 'staging'], { UPLOAD_CURATED_MEDIA_BUILD_DIR: empty });
    expect(r.status, r.out).toBe(1);
    expect(realUploads()).toEqual([]);
  });

  it('asks on a terminal, and uploads nothing without one', () => {
    // Defect: an unattended run changes a live bucket.
    const r = run(['--target', 'staging']);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/no terminal to confirm on/);
    expect(realUploads()).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('uploads nothing on any word but APPLY', () => {
    // Defect: a mistyped answer is taken as consent.
    const r = atTerminal('staging', 'yes');
    expect(r.status, r.out).toBe(1);
    expect(realUploads()).toEqual([]);
  });
});

describe('an upload', () => {
  it.skipIf(!HAS_PTY_DRIVER)('adds the missing file to production before launch and deletes nothing', () => {
    // Defect: the repair does not repair, or removes media only the bucket holds.
    const r = atTerminal('production', 'APPLY');
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(bucket, 'avatar-thumb.jpg'))).toBe(true);
    expect(existsSync(join(bucket, 'only-in-bucket.jpg'))).toBe(true);
    expect(realUploads()).toHaveLength(1);
    expect(realUploads()[0]).not.toContain('--delete');
  });

  it.skipIf(!HAS_PTY_DRIVER)('fails when the file is still absent after the upload', () => {
    // Defect: success is read from the command having run, not from the bucket.
    const r = atTerminal('staging', 'APPLY', { UPLOAD_BROKEN: '1' });
    expect(r.status, r.out).toBe(1);
    expect(realUploads()).toHaveLength(1);
  });

  it('asks nothing and uploads nothing when the bucket is already complete', () => {
    // Defect: a repeat run rewrites a live bucket, or refuses finished work.
    writeFileSync(join(bucket, 'avatar-thumb.jpg'), 'x');
    const r = run(['--target', 'staging']);
    expect(r.status, r.out).toBe(0);
    expect(realUploads()).toEqual([]);
  });
});
