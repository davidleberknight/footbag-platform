/**
 * The production copy script replaces a host's copy only after a clean build,
 * and leaves nothing holding member data or credentials behind otherwise.
 *
 * The host half is driven directly, as its wrapper sends it, with the host root
 * moved to a scratch directory and docker replaced by a stand-in that plays the
 * copy builder: it records how it was run and ends the way a case asks, a clean
 * build, a refusal, or a reported success that left no file. What decides the
 * outcome, the builder's own last line and the file it left, comes from a real
 * run of the half. The wrapper's own refusals are driven through the wrapper.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WRAPPER = 'scripts/copy-production-db.sh';
const HALF = path.join(REPO_ROOT, 'scripts/internal/copy-production-db-remote.sh');
const REPORT_LIB = path.join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh');

const scratch = createScratchDir('copy-production-db');
const srv = path.join(scratch, 'srv');
const dbDir = path.join(srv, 'db');
const copyDir = path.join(dbDir, 'production-copy');
const copyFile = path.join(copyDir, 'footbag-copy.db');
const buildFile = path.join(copyDir, 'build.db');
const argsLog = path.join(scratch, 'compose-args.txt');
const stub = path.join(scratch, 'docker-stub.sh');

// The stand-in for docker: logs its arguments, then acts as the builder would
// for the mode the case sets.
fs.writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$@" > ${JSON.stringify(argsLog)}
case "$STUB_MODE" in
  ok)
    printf 'new copy' > ${JSON.stringify(buildFile)}
    echo 'production-copy: copied members 3'
    echo 'production-copy: ok' ;;
  refused)
    printf 'half built' > ${JSON.stringify(buildFile)}
    printf 'credentials' > ${JSON.stringify(path.join(copyDir, 'snapshot-4242.db'))}
    echo 'production-copy: refused: column members.recovery_code is not in the register' >&2
    exit 1 ;;
  ok-no-file)
    echo 'production-copy: ok' ;;
esac
`, { mode: 0o755 });

// The stand-in for the AWS CLI on the host: `s3 cp` keeps the object under
// bucket/key in a scratch store with the metadata it was given, and
// `s3api head-object` answers the stored size and recorded digest. AWS_MODE
// cp-fail refuses the upload; short stores a truncated object, as an upload cut
// off by a dropped connection would.
const s3 = path.join(scratch, 's3');
const awsLog = path.join(scratch, 'aws-calls.txt');
const awsStub = path.join(scratch, 'aws-stub.sh');
fs.writeFileSync(awsStub, `#!/usr/bin/env bash
echo "AWS_PROFILE=$AWS_PROFILE $*" >> ${JSON.stringify(awsLog)}
S=${JSON.stringify(s3)}
case "$1 $2" in
  "s3 cp")
    [[ "$AWS_MODE" == cp-fail ]] && { echo "upload failed: An error occurred (AccessDenied) when calling the PutObject operation" >&2; exit 1; }
    meta=""; src=""; dst=""
    while (( $# )); do case "$1" in --metadata) meta="$2"; shift 2 ;; s3|cp|--only-show-errors) shift ;; s3://*) dst="\${1#s3://}"; shift ;; *) src="$1"; shift ;; esac; done
    mkdir -p "$S/$(dirname "$dst")"
    if [[ "$AWS_MODE" == short ]]; then head -c 5 "$src" > "$S/$dst"; else cp "$src" "$S/$dst"; fi
    if [[ "$AWS_MODE" == wrong-digest ]]; then printf 'deadbeef' > "$S/$dst.sha256"; else printf '%s' "\${meta#sha256=}" > "$S/$dst.sha256"; fi ;;
  "s3api head-object")
    bucket=""; key=""
    while (( $# )); do case "$1" in --bucket) bucket="$2"; shift 2 ;; --key) key="$2"; shift 2 ;; *) shift ;; esac; done
    printf '%s\\t%s\\n' "$(stat -c '%s' "$S/$bucket/$key")" "$(cat "$S/$bucket/$key.sha256")" ;;
  *) exit 255 ;;
esac
`, { mode: 0o755 });

function runHalf(mode: string, extra: Record<string, string> = {}) {
  return spawnSync('bash', ['-c', `cat "$0" "$1" | bash`, REPORT_LIB, HALF], {
    cwd: REPO_ROOT,
    env: { ...process.env, COPY_SRV_DIR: srv, COPY_COMPOSE_BIN: stub, STUB_MODE: mode, ...extra },
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
}

const uploads = () => {
  const dir = path.join(s3, 'footbag-production-db-snapshots', 'staging-copy');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.db.gz')) : [];
};

beforeEach(() => {
  fs.rmSync(srv, { recursive: true, force: true });
  fs.rmSync(argsLog, { force: true });
  fs.rmSync(s3, { recursive: true, force: true });
  fs.rmSync(awsLog, { force: true });
  fs.mkdirSync(copyDir, { recursive: true });
  fs.writeFileSync(path.join(srv, 'env'),
    'FOOTBAG_ENV=production\nBACKUP_S3_BUCKET=footbag-production-db-snapshots\nAWS_PROFILE=footbag-production-runtime\n');
  fs.writeFileSync(path.join(dbDir, 'footbag.db'), 'live database');
  fs.writeFileSync(copyFile, 'previous copy');
});

afterAll(() => removeScratch(scratch));

describe('copy-production-db host half', () => {
  // Defect caught: a finished copy never replaces the previous one, or lands
  // readable by other accounts on the host.
  it('replaces the previous copy with a clean build, private to its owner', () => {
    // A snapshot an interrupted earlier run left behind.
    fs.writeFileSync(path.join(copyDir, 'snapshot-1111.db'), 'stale credentials');
    const res = runHalf('ok');
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(copyFile, 'utf-8')).toBe('new copy');
    expect(fs.statSync(copyFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(copyDir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(copyDir)).toEqual(['footbag-copy.db']);
    expect(res.stdout).toContain(`COPY_PATH=${copyFile}`);
  });

  // Defect caught: the builder is run against the live database as its own
  // database, or built from an image the host fetches or builds on the spot.
  it('runs the builder into the build file, from the live database, with the deployed image only', () => {
    runHalf('ok');
    const args = fs.readFileSync(argsLog, 'utf-8').split('\n');
    expect(args).toContain('FOOTBAG_DB_PATH=/app/db/production-copy/build.db');
    expect(args.slice(args.indexOf('--source'), args.indexOf('--source') + 2)).toEqual(['--source', '/app/db/footbag.db']);
    expect(args.slice(args.indexOf('--pull'), args.indexOf('--pull') + 2)).toEqual(['--pull', 'never']);
    expect(args).toContain('--no-deps');
  });

  // Defect caught: a refused build replaces the copy, or leaves its half-built
  // file and the unstripped snapshot on the host.
  it('keeps the previous copy on a refused build and removes the build and the snapshot', () => {
    const res = runHalf('refused');
    expect(res.status).not.toBe(0);
    expect(fs.readFileSync(copyFile, 'utf-8')).toBe('previous copy');
    expect(fs.readdirSync(copyDir)).toEqual(['footbag-copy.db']);
    expect(res.stderr).toContain('column members.recovery_code is not in the register');
  });

  // Defect caught: a builder that says ok but wrote nothing is taken at its
  // word, and the previous copy is moved aside for nothing.
  it('refuses a reported success that left no file, keeping the previous copy', () => {
    const res = runHalf('ok-no-file');
    expect(res.status).not.toBe(0);
    expect(fs.readFileSync(copyFile, 'utf-8')).toBe('previous copy');
  });

  // Defect caught: a host with no database runs the builder anyway.
  it('refuses a host with no live database before running the builder', () => {
    fs.rmSync(path.join(dbDir, 'footbag.db'));
    const res = runHalf('ok');
    expect(res.status).not.toBe(0);
    expect(fs.existsSync(argsLog)).toBe(false);
    expect(fs.readFileSync(copyFile, 'utf-8')).toBe('previous copy');
  });
});

describe('copy-production-db host half: the copy for staging', () => {
  const toStaging = (mode = '', env = {}) =>
    runHalf('ok', { COPY_TO_STAGING: '1', COPY_AWS_BIN: awsStub, AWS_MODE: mode, ...env });

  // Defect caught: the copy never reaches the prefix staging reads, or goes up
  // under a role other than the host's own runtime role.
  it('uploads the finished copy under staging-copy/ and proves it by reading it back', () => {
    const res = toStaging();
    expect(res.status, res.stderr).toBe(0);
    const [object] = uploads();
    expect(object).toMatch(/^footbag-\d{8}T\d{6}Z-copy\.db\.gz$/);
    const stored = path.join(s3, 'footbag-production-db-snapshots', 'staging-copy', object);
    expect(spawnSync('gzip', ['-dc', stored], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout).toBe('new copy');
    expect(res.stdout).toContain(`STAGING_COPY_KEY=staging-copy/${object}`);
    expect(fs.readFileSync(awsLog, 'utf-8')).toMatch(/^AWS_PROFILE=footbag-production-runtime s3 cp /m);
    // Defect caught: the compressed upload, or the finished copy once staging
    // has it, left on the production host: a second full copy of every
    // member's data beside the live one.
    expect(fs.readdirSync(copyDir)).toEqual([]);
  });

  // Defect caught: an upload cut short taken as done, so staging later
  // installs a truncated copy or fails on it with no cause recorded.
  it('fails when the stored object does not read back as the file sent', () => {
    const res = toStaging('short');
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/reads back as 5 bytes/);
    // Defect caught: the only good copy deleted although staging never got it.
    expect(fs.readFileSync(copyFile, 'utf-8')).toBe('new copy');
    // Defect caught: an object of the right size but other content, or one
    // stored without the digest it was sent with, taken as the copy.
    const digest = toStaging('wrong-digest');
    expect(digest.status).not.toBe(0);
    expect(digest.stderr).toMatch(/sha256 deadbeef/);
  });

  // Defect caught: a refused upload reported as success.
  it("fails with AWS's own reason when the upload is refused", () => {
    const res = toStaging('cp-fail');
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/could not be uploaded for staging: .*AccessDenied/);
  });

  it.each([
    ['a host recording staging', 'FOOTBAG_ENV=staging\nBACKUP_S3_BUCKET=footbag-production-db-snapshots\n', /not production/],
    ['another bucket', 'FOOTBAG_ENV=production\nBACKUP_S3_BUCKET=footbag-staging-snapshots\n', /not footbag-production-db-snapshots/],
    ['the recovery bucket', 'FOOTBAG_ENV=production\nBACKUP_S3_BUCKET=footbag-production-db-snapshots-dr\n', /not footbag-production-db-snapshots/],
  ])('refuses an upload from %s before building', (_label, env, why) => {
    // Defect caught: a copy of staging's data, or one put where staging's own
    // role can read it from anywhere, sent as if it were production's.
    fs.writeFileSync(path.join(srv, 'env'), env);
    const res = toStaging();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(why);
    expect(fs.existsSync(argsLog)).toBe(false);
    expect(uploads()).toEqual([]);
  });

  // Defect caught: an ordinary copy run starting to move data off the host.
  it('uploads nothing without the flag', () => {
    const res = runHalf('ok', { COPY_AWS_BIN: awsStub });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.existsSync(awsLog)).toBe(false);
  });
});

describe('copy-production-db wrapper', () => {
  function runWrapper(args: string[]) {
    return spawnSync('bash', [WRAPPER, ...args], {
      cwd: REPO_ROOT, input: '', encoding: 'utf-8', ...SPAWN_GUARD,
    });
  }

  // Defect caught: a run with no environment named, or a misspelt one, reaches
  // a host at all.
  it('refuses a missing or unknown target before reaching any host', () => {
    expect(runWrapper([]).status).toBe(2);
    expect(runWrapper(['--target', 'prod']).status).toBe(2);
  });

  // Defect caught: an ordinary copy run telling the host to upload member data
  // for staging, or a --to-staging run that never asks the host to.
  it.each([['0', 'without the flag'], ['1', 'with the flag']])('sends COPY_TO_STAGING=%s to the host %s', (value) => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, WRAPPER), 'utf-8').split('\n');
    const start = lines.indexOf('send_copy() {');
    const end = lines.findIndex((l, i) => i > start && l === '}');
    expect(start).toBeGreaterThan(-1);
    const stream = path.join(scratch, `stream-${value}.txt`);
    const ssh = path.join(scratch, `ssh-${value}.sh`);
    fs.writeFileSync(ssh, `#!/usr/bin/env bash\ncat > ${JSON.stringify(stream)}\n`, { mode: 0o755 });
    const body = [
      'set -euo pipefail',
      `SUDO_PASS=x; TO_STAGING=${value}; HOST_SSH_BIN=${JSON.stringify(ssh)}; HOST_SSH_OPTS=(); SSH_ALIAS=footbag-production`,
      `REMOTE_REPORT_LIB=${JSON.stringify(REPORT_LIB)}; REMOTE_HALF=${JSON.stringify(HALF)}`,
      ...lines.slice(start, end + 1),
      'send_copy',
    ].join('\n');
    const res = spawnSync('bash', ['-c', body], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(res.status, res.stderr).toBe(0);
    const sent = fs.readFileSync(stream, 'utf-8').split('\n');
    expect(sent[1]).toBe(`COPY_TO_STAGING=${value}`);
  });

  // Defect caught: a copy sent to staging from staging itself, or from any
  // run but production's.
  it('refuses --to-staging on any target but production', () => {
    const res = runWrapper(['--target', 'staging', '--to-staging']);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/--to-staging is a production run only/);
  });

  // Defect caught: the target guard refuses the real environments too.
  it('accepts staging past the target guard, stopping later for want of a host', () => {
    const res = runWrapper(['--target', 'staging']);
    expect(res.status).not.toBe(2);
    expect(res.stderr).not.toMatch(/--target/);
  });
});
