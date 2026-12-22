/**
 * Backfilling a replicated bucket's existing objects into its recovery bucket.
 *
 * Live replication copies only objects written after the rule exists, so a
 * bucket loaded first has an incomplete second-region copy until a Batch
 * Replication job fills it. What these pin: the job runs under the role the
 * live rule uses and only when that rule names the expected destination and
 * the role trusts S3 Batch Operations; S3 generates the manifest, limited to
 * objects never replicated or failed, and writes it and the report under the
 * prefix the role may write, except for the legacy mirror cold copy, which is
 * compared with the archive by version id and given a manifest of exactly the
 * versions it lacks, or no job when it lacks nothing, and is proved on every
 * object being its current version there; only the directly authenticated
 * operator user in this account creates a job; production takes a typed confirmation and is
 * refused with no terminal; an unfinished job is resumed rather than doubled;
 * the run is judged on the job's end state and on sampled keys being in the
 * destination at the source's current version; and nothing is created in the dry-run and status modes.
 *
 * AWS and Terraform are stand-ins answering from files in a per-test scratch
 * directory; every AWS call is logged so a case can assert what was, and was
 * not, asked for.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/backfill-replication.sh');
// The project's account id is fixed in the identity library, not configurable,
// so the stand-in answers in that account.
const ACCOUNT = '041904915126';
const OPERATOR = `arn:aws:iam::${ACCOUNT}:user/footbag-operator`;
const ROLE = `arn:aws:iam::${ACCOUNT}:role/footbag-env-s3-replication`;
const SRC = 'footbag-env-archive';
const DEST = 'footbag-env-archive-dr';
const LOGS = 'footbag-env-archive-logs';

let dir: string;

beforeEach(() => {
  dir = createScratchDir('backfill-replication');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const SNAP_SOURCE = 'footbag-env-db-snapshots';

/** One version, or delete marker, of a key, as a version listing reports it. */
interface Version {
  Key: string;
  VersionId: string;
  IsLatest: boolean;
  marker?: boolean;
}

/** The id S3 gave the only version of a key, which its replica keeps. */
const only = (Key: string): Version => ({ Key, VersionId: `v-${Key}`, IsLatest: true });

interface World {
  archiveOutput: string;
  destOutput: string;
  /** The snapshot bucket and its recovery copy, as Terraform's JSON outputs. */
  snapOutput?: string;
  snapDestOutput?: string;
  /** The legacy mirror cold copy bucket, as Terraform's JSON output. */
  coldOutput?: string;
  replication: unknown | null;
  trustServices: string[];
  caller: string;
  jobs: Array<{ JobId: string; Description: string }>;
  /** Successive describe-job rows: Status, total, succeeded, failed. */
  describe: string[];
  reasons: string;
  keys: string[];
  /** Replication status each source key reports; COMPLETED unless named. */
  status: Record<string, string>;
  /** Keys present in the destination bucket. */
  present: string[];
  /** Keys present in the destination once a job has been created, as the job's copying would leave it. */
  presentAfterJob?: string[];
  /** Every version the source holds; one current version of each key unless named. */
  sourceVersions?: Version[];
  /** Every version the destination holds; the source's own, for each key present, unless named. */
  destVersions?: Version[];
  /** The same once a job has been created. */
  destVersionsAfterJob?: Version[];
  /** The CLI's error line when a bucket's version listing is refused. */
  versionsErr?: { bucket: string; line: string };
  /** What a bucket's version listing prints instead, with a clean exit. */
  versionsRaw?: { bucket: string; out: string };
  /** What the source's key listing prints instead, with a clean exit. */
  keysRaw?: string;
  /** The poll interval the run is given; zero unless named. */
  pollSeconds?: string;
  /** The CLI's error line when the replication read is refused. */
  replicationErr?: string;
  /** The CLI's error line when the role's trust read is refused. */
  trustErr?: string;
}

function healthy(): World {
  const keys = ['_gate/denied.html', 'index.html', 'members/a b.html'];
  return {
    archiveOutput: JSON.stringify(SRC),
    destOutput: JSON.stringify(DEST),
    replication: {
      ReplicationConfiguration: {
        Role: ROLE,
        Rules: [{ ID: 'replicate-all-to-archive-dr', Status: 'Enabled', Destination: { Bucket: `arn:aws:s3:::${DEST}` } }],
      },
    },
    trustServices: ['s3.amazonaws.com', 'batchoperations.s3.amazonaws.com'],
    caller: OPERATOR,
    jobs: [],
    describe: ['Active\t3\t1\t0', 'Complete\t3\t3\t0'],
    reasons: '',
    keys,
    status: {},
    present: [...keys],
  };
}

/** Runs the script; with `typed`, at a terminal, typing it when the script asks. */
function run(args: string[], w: World, typed?: string) {
  const f = (name: string) => join(dir, name);
  writeFileSync(f('archive'), w.archiveOutput);
  writeFileSync(f('snap'), w.snapOutput ?? 'null');
  writeFileSync(f('snapdest'), w.snapDestOutput ?? 'null');
  writeFileSync(f('cold'), w.coldOutput ?? 'null');
  writeFileSync(f('snapreport'), JSON.stringify({ bucket: SNAP_SOURCE, prefix: 'batch-replication' }));
  // The source buckets' own names, which head-object answers replication status for.
  writeFileSync(f('srcnames'), [w.archiveOutput, w.snapOutput ?? '']
    .filter((o) => o.startsWith('"')).map((o) => JSON.parse(o) as string).join('\n') + '\n');
  writeFileSync(f('dest'), w.destOutput);
  writeFileSync(f('report'), JSON.stringify({ bucket: LOGS, prefix: 'batch-replication' }));
  if (w.replication) writeFileSync(f('replication.json'), JSON.stringify(w.replication));
  if (w.replicationErr) writeFileSync(f('replication.err'), `${w.replicationErr}\n`);
  if (w.trustErr) writeFileSync(f('trust.err'), `${w.trustErr}\n`);
  writeFileSync(f('trust.json'), JSON.stringify({
    Version: '2012-10-17',
    Statement: w.trustServices.map((s) => ({ Effect: 'Allow', Principal: { Service: s }, Action: 'sts:AssumeRole' })),
  }));
  writeFileSync(f('caller'), `${w.caller}\n`);
  writeFileSync(f('jobs.json'), JSON.stringify({ Jobs: w.jobs }));
  writeFileSync(f('describe'), `${w.describe.join('\n')}\n`);
  writeFileSync(f('reasons'), `${w.reasons}\n`);
  writeFileSync(f('keys.json'), JSON.stringify(w.keys));
  rmSync(f('keys-raw'), { force: true });
  if (w.keysRaw !== undefined) writeFileSync(f('keys-raw'), w.keysRaw);
  writeFileSync(f('status.json'), JSON.stringify(Object.fromEntries(w.keys.map((k) => [k, w.status[k] ?? 'COMPLETED']))));
  writeFileSync(f('present'), w.present.join('\n') + '\n');
  rmSync(f('present-after'), { force: true });
  if (w.presentAfterJob) writeFileSync(f('present-after'), w.presentAfterJob.join('\n') + '\n');

  // A whole ListObjectVersions response: versions and delete markers in their own
  // lists, and a list with nothing in it left out, as S3 leaves it out.
  const versionListing = (rows: Version[]) => {
    const of = (marker: boolean) => rows.filter((v) => (v.marker ?? false) === marker)
      .map(({ Key, VersionId, IsLatest }) => ({ Key, VersionId, IsLatest, LastModified: '2026-12-01T00:00:00+00:00' }));
    return JSON.stringify({
      ...(of(false).length > 0 ? { Versions: of(false) } : {}),
      ...(of(true).length > 0 ? { DeleteMarkers: of(true) } : {}),
      RequestCharged: null,
    });
  };
  writeFileSync(f('src-versions.json'), versionListing(w.sourceVersions ?? w.keys.map(only)));
  writeFileSync(f('dest-versions.json'), versionListing(w.destVersions ?? w.present.map(only)));
  rmSync(f('dest-versions-after.json'), { force: true });
  const after = w.destVersionsAfterJob ?? w.presentAfterJob?.map(only);
  if (after) writeFileSync(f('dest-versions-after.json'), versionListing(after));
  if (w.versionsErr) writeFileSync(f(`versions-err.${w.versionsErr.bucket}`), `${w.versionsErr.line}\n`);
  if (w.versionsRaw) writeFileSync(f(`versions-raw.${w.versionsRaw.bucket}`), w.versionsRaw.out);

  const aws = f('aws');
  writeFileSync(aws, [
    '#!/usr/bin/env bash',
    `F=${JSON.stringify(dir)}`,
    'printf "%s\\n" "aws $*" >> "$F/calls.log"',
    'bucket=""; key=""; query=""; prefix=""; prev=""',
    'for a in "$@"; do case "$prev" in --bucket) bucket="$a" ;; --key) key="$a" ;; --query) query="$a" ;; --prefix) prefix="$a" ;; esac; prev="$a"; done',
    'case "$1 $2" in',
    '  "sts get-caller-identity") cat "$F/caller" ;;',
    // A read the CLI refuses prints its error line and exits 254; a bucket with
    // no configuration answers the CLI's own not-found error code.
    '  "s3api get-bucket-replication")',
    '    [[ -f "$F/replication.err" ]] && { cat "$F/replication.err" >&2; exit 254; }',
    '    [[ -f "$F/replication.json" ]] || { echo "An error occurred (ReplicationConfigurationNotFoundError) when calling the GetBucketReplication operation: The replication configuration was not found" >&2; exit 254; }',
    '    cat "$F/replication.json" ;;',
    '  "iam get-role")',
    '    [[ -f "$F/trust.err" ]] && { cat "$F/trust.err" >&2; exit 254; }',
    '    jq . "$F/trust.json" ;;',
    '  "s3control list-jobs") cat "$F/jobs.json" ;;',
    '  "s3control create-job")',
    '    printf "%s\\n" "$@" > "$F/create-args"',
    '    [[ -f "$F/present-after" ]] && cp "$F/present-after" "$F/present"',
    '    [[ -f "$F/dest-versions-after.json" ]] && cp "$F/dest-versions-after.json" "$F/dest-versions.json"',
    '    echo job-new-0001 ;;',
    '  "s3control describe-job")',
    '    if [[ "$query" == *FailureReasons* ]]; then cat "$F/reasons"; exit 0; fi',
    '    n=$(( $(cat "$F/polls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$F/polls"',
    '    line="$(sed -n "${n}p" "$F/describe")"; [[ -n "$line" ]] || line="$(tail -n 1 "$F/describe")"',
    '    printf "%s\\n" "$line" ;;',
    // A source answers its keys, filtered by --prefix as S3 does; any other
    // bucket answers the keys present in it.
    '  "s3api list-objects-v2")',
    '    [[ -f "$F/keys-raw" ]] && { cat "$F/keys-raw"; exit 0; }',
    '    if grep -qxF -- "$bucket" "$F/srcnames"; then jq -c --arg p "$prefix" \'map(select(startswith($p)))\' "$F/keys.json"; exit 0; fi',
    '    jq -R . "$F/present" | jq -sc \'map(select(length > 0))\' ;;',
    // A version listing, put through the --query as the CLI would: a list S3 left
    // out of its response comes back as null. A query it does not know is refused.
    '  "s3api list-object-versions")',
    '    [[ -f "$F/versions-err.$bucket" ]] && { cat "$F/versions-err.$bucket" >&2; exit 254; }',
    '    [[ -f "$F/versions-raw.$bucket" ]] && { cat "$F/versions-raw.$bucket"; exit 0; }',
    '    held="$F/dest-versions.json"; grep -qxF -- "$bucket" "$F/srcnames" && held="$F/src-versions.json"',
    '    case "$query" in',
    '      "Versions[?IsLatest].{Key: Key, VersionId: VersionId, LastModified: LastModified}")',
    '        jq "if .Versions then .Versions | map(select(.IsLatest) | {Key, VersionId, LastModified}) else null end" "$held" ;;',
    '      "Versions[].{Key: Key, VersionId: VersionId, IsLatest: IsLatest}")',
    '        jq "if .Versions then .Versions | map({Key, VersionId, IsLatest}) else null end" "$held" ;;',
    '      *) echo "the stand-in has no answer for this --query: $query" >&2; exit 64 ;;',
    '    esac ;;',
    '  "s3api put-object")',
    '    body=""; prev=""; for a in "$@"; do [[ "$prev" == --body ]] && body="$a"; prev="$a"; done',
    '    cp "$body" "$F/manifest.csv"; printf "%s\\n" "$bucket/$key" > "$F/manifest-at"; echo \'"etag-0001"\' ;;',
    // The current version of a key: its replication status at the source, and its
    // version id at either end, tab-separated as --output text prints a list.
    '  "s3api head-object")',
    '    held="$F/dest-versions.json"; status=""',
    '    if grep -qxF -- "$bucket" "$F/srcnames"; then held="$F/src-versions.json"; status="$(jq -r --arg k "$key" ".[\\$k] // empty" "$F/status.json")"; fi',
    '    version="$(jq -r --arg k "$key" ".Versions // [] | map(select(.Key == \\$k and .IsLatest)) | .[].VersionId" "$held")"',
    '    [[ -n "$version" ]] || { echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254; }',
    '    case "$query" in',
    '      ReplicationStatus) printf "%s\\n" "$status" ;;',
    '      "[ReplicationStatus,VersionId]") printf "%s\\t%s\\n" "$status" "$version" ;;',
    '      VersionId) printf "%s\\n" "$version" ;;',
    '      "") echo "{}" ;;',
    '      *) exit 64 ;;',
    '    esac ;;',
    '  *) exit 64 ;;',
    'esac',
  ].join('\n'));
  chmodSync(aws, 0o755);

  const tf = f('terraform');
  writeFileSync(tf, [
    '#!/usr/bin/env bash',
    `F=${JSON.stringify(dir)}`,
    'case "$*" in',
    '  *"-json archive_bucket_name"*) cat "$F/archive" ;;',
    '  *"-json archive_dr_bucket_name"*) cat "$F/dest" ;;',
    '  *"-json archive_batch_replication_report"*) cat "$F/report" ;;',
    '  *"-json snapshots_bucket_name"*) cat "$F/snap" ;;',
    '  *"-json dr_bucket_name"*) cat "$F/snapdest" ;;',
    '  *"-json snapshots_batch_replication_report"*) cat "$F/snapreport" ;;',
    '  *"-json legacy_mirror_backup_bucket_name"*) cat "$F/cold" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  chmodSync(tf, 0o755);

  const env = {
    ...process.env,
    BACKFILL_REPLICATION_AWS_BIN: aws,
    BACKFILL_REPLICATION_TERRAFORM_BIN: tf,
    BACKFILL_REPLICATION_POLL_SECONDS: w.pollSeconds ?? '0',
  };
  if (typed !== undefined) {
    // At a terminal, which shows stdout and stderr together.
    const quoted = [SCRIPT, ...args].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    const t = spawnAtTerminal(`bash ${quoted}`, { typed, env });
    return { status: t.status ?? -1, stdout: t.stdout, stderr: t.stdout };
  }
  const res = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env, ...SPAWN_GUARD });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function calls(): string {
  const p = join(dir, 'calls.log');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

/** The create-job arguments, flag to value. */
function createArgs(): Record<string, string> {
  const lines = readFileSync(join(dir, 'create-args'), 'utf8').split('\n');
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('--')) out[lines[i]] = lines[i + 1]?.startsWith('--') ? '' : lines[i + 1];
  }
  return out;
}

const STAGING = ['--target', 'staging', '--source', 'archive'];
const PRODUCTION = ['--target', 'production', '--source', 'archive'];

describe('backfilling replication', () => {
  it('creates one job that S3 can run and that copies only what is missing, then proves the copy', () => {
    // Defects caught: a job under a role the rule does not use, a manifest
    // that re-copies everything or nothing, or a report the role cannot write
    // would each fail inside S3 with the run reporting success.
    const res = run(STAGING, healthy());
    expect(res.status, res.stderr).toBe(0);
    const a = createArgs();
    expect(a['--role-arn']).toBe(ROLE);
    expect(a['--region']).toBe('us-east-1');
    expect(a['--account-id']).toBe(ACCOUNT);
    expect(JSON.parse(a['--operation'])).toEqual({ S3ReplicateObject: {} });
    const gen = JSON.parse(a['--manifest-generator']).S3JobManifestGenerator;
    expect(gen.SourceBucket).toBe(`arn:aws:s3:::${SRC}`);
    expect(gen.Filter).toEqual({ EligibleForReplication: true, ObjectReplicationStatuses: ['NONE', 'FAILED'] });
    expect(gen.EnableManifestOutput).toBe(true);
    expect(gen.ManifestOutputLocation.Bucket).toBe(`arn:aws:s3:::${LOGS}`);
    expect(gen.ManifestOutputLocation.ManifestPrefix).toMatch(/^batch-replication\//);
    const report = JSON.parse(a['--report']);
    expect(report.Bucket).toBe(`arn:aws:s3:::${LOGS}`);
    expect(report.Prefix).toMatch(/^batch-replication\//);
    expect(report.ReportScope).toBe('AllTasks');
    expect(report.Enabled).toBe(true);
    expect(report.Format).toBe('Report_CSV_20180820');
    expect(gen.ExpectedBucketOwner).toBe(ACCOUNT);
    expect(gen.ManifestOutputLocation.ExpectedManifestBucketOwner).toBe(ACCOUNT);
    expect(gen.ManifestOutputLocation.ManifestFormat).toBe('S3InventoryReport_CSV_20211130');
    // The description is how a re-run finds this job to resume it.
    expect(a['--description']).toBe('backfill-replication archive staging');
    expect(a).toHaveProperty('--no-confirmation-required');
    expect(res.stdout).toContain('Complete: 3 of 3 task(s) succeeded');
    expect(res.stdout).toContain(`3 sampled key(s) from ${SRC} are in ${DEST}`);
  });

  it('fails when a sampled key never reached the destination, even after a clean job', () => {
    // Defect caught: trusting the job's status alone would report a backfill
    // that left the recovery copy incomplete.
    const w = healthy();
    w.present = w.present.filter((k) => k !== 'members/a b.html');
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`members/a b.html is missing from ${DEST}`);
  });

  it('fails when a sampled key reports anything but COMPLETED at the source', () => {
    // Defect caught: a key present in the destination as an older version while
    // its current version failed to replicate would pass a presence-only check.
    const w = healthy();
    w.status = { 'index.html': 'FAILED' };
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("index.html in footbag-env-archive reports replication status 'FAILED'");
  });

  it('fails when a sampled key is in the destination at another version than the source\'s current one', () => {
    // Defect caught: a recovery copy still serving the page as it was before an
    // edit is counted as holding it, because some version of it is there.
    const w = healthy();
    w.destVersions = w.keys.map(only).map((v) => (v.Key === 'index.html' ? { ...v, VersionId: 'v-before-the-edit' } : v));
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`index.html is in ${DEST} at version v-before-the-edit, not the current v-index.html`);
    expect(res.stdout).not.toContain('backfill proven');
  });

  it('does not take two version ids it could not read for the same version', () => {
    // Defect caught: neither end names a version, the CLI prints the same word
    // for both, and two unknowns pass as a proven copy.
    for (const VersionId of ['None', 'null']) {
      const w = healthy();
      w.sourceVersions = w.keys.map((Key) => ({ Key, VersionId, IsLatest: true }));
      w.destVersions = w.sourceVersions;
      const res = run(STAGING, w);
      expect(res.status, VersionId).toBe(1);
      expect(res.stderr).toContain(`index.html is in ${DEST} at version ${VersionId}`);
      expect(res.stdout).not.toContain('backfill proven');
    }
  });

  it('refuses a key listing that is not a list of keys, and takes null for an empty bucket', () => {
    // Defect caught: a listing that came back blank, cut short or in another
    // shape reads as a bucket with nothing in it, and the run ends well.
    const shapes = ['', '""', 'not json', '["index.html", "memb', 'a warning\n["index.html"]', '{}', 'false', '[null]', '["index.html"]\nnull'];
    for (const keysRaw of shapes) {
      const res = run(STAGING, { ...healthy(), keysRaw });
      expect(res.status, `answering '${keysRaw}'`).toBe(1);
      expect(res.stderr).toContain(`the listing of ${SRC}/ is not a list of keys`);
      expect(res.stdout).not.toContain('holds no objects');
      expect(res.stdout).not.toContain('backfill proven');
    }
    const empty = run(STAGING, { ...healthy(), keysRaw: 'null' });
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain('holds no objects');
  });

  it('samples a key holding a newline as the one key it is', () => {
    // Defect caught: the name is cut at its newline into two keys that do not
    // exist, and a complete copy fails.
    const w = healthy();
    w.keys = ['index.html', 'two\nlines.html', 'ends in one\n'];
    w.sourceVersions = w.keys.map((Key, i) => ({ Key, VersionId: `v${i}`, IsLatest: true }));
    w.destVersions = w.sourceVersions;
    const res = run(STAGING, w);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`3 sampled key(s) from ${SRC} are in ${DEST}`);
  });

  it('samples across a large bucket rather than only its first keys', () => {
    // Defect caught: on a bucket of thousands of objects, sampling only the
    // first keys would miss a gap anywhere past them.
    const w = healthy();
    w.keys = Array.from({ length: 200 }, (_, i) => `page-${String(i).padStart(3, '0')}.html`);
    w.present = w.keys.filter((k) => k !== 'page-190.html');
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('page-190.html is missing from');
  });

  it('fails when the job was cancelled before it finished', () => {
    const w = healthy();
    w.describe = ['Cancelled\t3\t1\t0'];
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('was cancelled');
  });

  it('fails when the job completes with failed tasks, and says where the report is', () => {
    const w = healthy();
    w.describe = ['Complete\t3\t2\t1'];
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('completed with 1 failed task(s)');
    expect(res.stderr).toContain(`s3://${LOGS}/batch-replication/`);
  });

  it('treats a job S3 failed for finding nothing to copy as nothing left, judged on the sample', () => {
    // Defect caught: a re-run after a finished backfill would fail forever on
    // S3's empty-manifest refusal, or pass without looking at the copy.
    const w = healthy();
    w.describe = ['Failed\t0\t0\t0'];
    w.reasons = 'Manifest generation found no keys matching the filter criteria.';
    const ok = run(STAGING, w);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('nothing was missing');
    expect(ok.stdout).toContain('sampled key(s)');

    w.present = [];
    rmSync(join(dir, 'polls'), { force: true });
    const missing = run(STAGING, w);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('missing from');
  });

  it('fails on any other job failure, naming the reason', () => {
    const w = healthy();
    w.describe = ['Failed\t0\t0\t0'];
    w.reasons = 'The job report could not be written to your report bucket.';
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not be written to your report bucket');
  });

  it('refuses production with no terminal to type APPLY on, before creating anything', () => {
    // Defect caught: an unattended run creating a production job nobody confirmed.
    const res = run(PRODUCTION, healthy());
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no terminal to confirm on');
    expect(calls()).not.toContain('create-job');
  });

  it('refuses every identity but the operator user in this account, before creating anything', () => {
    // Defect caught: a dev-and-tester session, or the same user name in another
    // account, reaching the create call and failing there, or succeeding there.
    const assumed = healthy();
    assumed.caller = `arn:aws:sts::${ACCOUNT}:assumed-role/FootbagDevTester/someone`;
    const r1 = run(STAGING, assumed);
    expect(r1.status).toBe(1);
    expect(r1.stderr).toContain('not the footbag-operator IAM user');
    expect(calls()).not.toContain('create-job');

    const otherAccount = healthy();
    otherAccount.caller = 'arn:aws:iam::111122223333:user/footbag-operator';
    const r2 = run(STAGING, otherAccount);
    expect(r2.status).toBe(1);
    expect(calls()).not.toContain('create-job');
  });

  it('refuses when the live rule replicates somewhere else', () => {
    // Defect caught: a batch job copies to whatever the rule names, so a rule
    // pointing elsewhere would fill the wrong bucket.
    const w = healthy();
    (w.replication as { ReplicationConfiguration: { Rules: Array<{ Destination: { Bucket: string } }> } })
      .ReplicationConfiguration.Rules[0].Destination.Bucket = 'arn:aws:s3:::somewhere-else';
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("replicates to 'arn:aws:s3:::somewhere-else'");
    expect(calls()).not.toContain('create-job');
  });

  it('judges the enabled rule, not a disabled one naming the right bucket', () => {
    const w = healthy();
    w.replication = {
      ReplicationConfiguration: {
        Role: ROLE,
        Rules: [
          { ID: 'old', Status: 'Disabled', Destination: { Bucket: `arn:aws:s3:::${DEST}` } },
          { ID: 'live', Status: 'Enabled', Destination: { Bucket: 'arn:aws:s3:::somewhere-else' } },
        ],
      },
    };
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(calls()).not.toContain('create-job');
  });

  it('refuses a source with no replication configuration', () => {
    const w = healthy();
    w.replication = null;
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('has no replication configuration');
    expect(calls()).not.toContain('create-job');
  });

  it('fails with the CLI\'s own reason when the replication read is refused, never calling it missing', () => {
    // Defect caught: a permissions failure was reported as a source with no
    // replication configuration, sending the operator to re-apply Terraform.
    const w = healthy();
    w.replicationErr = 'An error occurred (AccessDenied) when calling the GetBucketReplication operation: Access Denied';
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('(AccessDenied) when calling the GetBucketReplication operation');
    expect(res.stderr).not.toContain('has no replication configuration');
    expect(calls()).not.toContain('create-job');
  });

  it('fails with the CLI\'s own reason when the role\'s trust read is refused, and names a missing role as missing', () => {
    // Defect caught: every failed trust read gave one reason with no cause, so a
    // permissions failure and a role that does not exist looked the same.
    const denied = healthy();
    denied.trustErr = 'An error occurred (AccessDenied) when calling the GetRole operation: User is not authorized to perform: iam:GetRole';
    const r1 = run(STAGING, denied);
    expect(r1.status).toBe(1);
    expect(r1.stderr).toContain('(AccessDenied) when calling the GetRole operation');
    const missing = healthy();
    missing.trustErr = 'An error occurred (NoSuchEntity) when calling the GetRole operation: The role with name replication-role cannot be found.';
    const r2 = run(STAGING, missing);
    expect(r2.status).toBe(1);
    expect(r2.stderr).toMatch(/does not exist/);
    expect(r2.stderr).not.toContain('(NoSuchEntity)');
    expect(calls()).not.toContain('create-job');
  });

  it('refuses when the role does not trust S3 Batch Operations', () => {
    // Defect caught: a job S3 accepts and then fails to start, because it
    // cannot assume the role, after the operator has walked away.
    const w = healthy();
    w.trustServices = ['s3.amazonaws.com'];
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not trust batchoperations.s3.amazonaws.com');
    expect(calls()).not.toContain('create-job');
  });

  it('refuses, without touching AWS, when the archive stack is off', () => {
    const w = healthy();
    w.archiveOutput = 'null';
    const res = run(STAGING, w);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('archive stack is off');
    expect(calls()).toBe('');
  });

  it('resumes an earlier run\'s unfinished job instead of starting a second', () => {
    // Defect caught: a re-run after an interrupt doubling the work and the
    // reports over the same objects.
    const w = healthy();
    w.jobs = [
      { JobId: 'job-other-0001', Description: 'something else' },
      { JobId: 'job-old-0001', Description: 'backfill-replication archive staging' },
    ];
    const res = run(STAGING, w);
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).not.toContain('create-job');
    expect(calls()).toContain('describe-job --region us-east-1 --account-id 041904915126 --job-id job-old-0001');
  });

  it('creates nothing in a dry run, after every precondition has been checked', () => {
    const res = run(PRODUCTION.concat('--dry-run'), healthy());
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('every precondition holds; nothing created');
    expect(calls()).toContain('sts get-caller-identity');
    expect(calls()).not.toContain('create-job');
  });

  it('watches a named job and verifies it in status mode, creating nothing', () => {
    const res = run(STAGING.concat('--status', 'job-old-0001'), healthy());
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toContain('--job-id job-old-0001');
    expect(calls()).not.toContain('create-job');
    expect(res.stdout).toContain('sampled key(s)');
  });

  it('refuses a missing target or an unknown source before any call, and announces the seams', () => {
    const noTarget = run(['--source', 'archive'], healthy());
    expect(noTarget.status).toBe(2);
    expect(noTarget.stderr).toContain('--target is required');

    const media = run(['--target', 'staging', '--source', 'media'], healthy());
    expect(media.status).toBe(2);
    expect(media.stderr).toContain("--source must be 'archive'");
    expect(calls()).toBe('');

    const res = run(STAGING.concat('--dry-run'), healthy());
    expect(res.stderr).toContain('TEST SEAM BACKFILL_REPLICATION_AWS_BIN is set');
  });

  it('refuses a poll interval that is not a whole number, as a usage error, before any call', () => {
    // Defect caught: a mistyped tunable reads as a failed backfill (exit 1).
    const res = run(STAGING.concat('--dry-run'), { ...healthy(), pollSeconds: 'soon' });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('backfill-replication: BACKFILL_REPLICATION_POLL_SECONDS must be a whole number of seconds');
    expect(calls()).toBe('');
  });
});

describe('backfilling the database snapshots', () => {
  const SNAP = SNAP_SOURCE;
  const SNAP_DR = 'footbag-env-db-snapshots-dr';

  function snapshots(): World {
    // The archive stays on beside the snapshots, so a run that read the
    // archive's outputs would name the archive's buckets.
    const w = healthy();
    w.snapOutput = JSON.stringify(SNAP);
    w.snapDestOutput = JSON.stringify(SNAP_DR);
    w.replication = {
      ReplicationConfiguration: {
        Role: ROLE,
        Rules: [
          { ID: 'replicate-hourly', Status: 'Enabled', Destination: { Bucket: `arn:aws:s3:::${SNAP_DR}` } },
          { ID: 'replicate-daily', Status: 'Enabled', Destination: { Bucket: `arn:aws:s3:::${SNAP_DR}` } },
        ],
      },
    };
    // routine/ never replicates, so its point is in the source and not the copy.
    w.keys = [
      'daily/2026/11/18/footbag-20261118T000000Z.db.gz',
      'hourly/2026/11/18/footbag-20261118T130000Z.db.gz',
      'routine/2026/11/18/footbag-20261118T130500Z.db.gz',
    ];
    w.present = w.keys.filter((k) => !k.startsWith('routine/'));
    return w;
  }

  // Defect caught: a snapshot whose replication failed (which S3 never
  // retries) had no scripted way back into the recovery region; or the job ran
  // against the archive's buckets whatever source was named.
  it('runs the job from the snapshot bucket to its recovery copy, its report kept beside them', () => {
    const res = run(['--target', 'production', '--source', 'snapshots', '--dry-run'], snapshots());

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`${SNAP} -> ${SNAP_DR} (production)`);
    expect(res.stdout).toContain(`s3://${SNAP}/batch-replication/`);
    expect(calls()).toContain(`get-bucket-replication --bucket ${SNAP}`);
    expect(calls()).not.toContain('footbag-env-archive');
  });

  // Defect caught: the proof samples the fine-grained routine/ stream, which
  // never replicates by design, and fails every backfill that worked.
  it('proves the copy by sampling only the generations that replicate', () => {
    const w = snapshots();
    const res = run(['--target', 'production', '--source', 'snapshots', '--status', 'job-snap-0001'], w);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`2 sampled key(s) from ${SNAP} are in ${SNAP_DR}`);
    expect(calls()).not.toMatch(/head-object --bucket \S+ --key routine\//);
  });

  // Defect caught: a backfill on staging, whose snapshot bucket replicates
  // nowhere, reaches AWS looking for a rule that cannot exist.
  it('refuses the snapshots on staging before calling anything', () => {
    const res = run(['--target', 'staging', '--source', 'snapshots', '--dry-run'], snapshots());

    expect(res.status).toBe(2);
    expect(res.stderr).toContain('production only');
    expect(calls()).toBe('');
  });
});

describe('backfilling the archive into the legacy mirror cold copy', () => {
  const COLD = 'footbag-env-legacy-mirror-backup';
  const COLD_RUN = ['--target', 'production', '--source', 'archive-cold-copy'];

  function coldCopy(): World {
    // The archive replicates through two rules, the replica's listed first, as
    // production's configuration declares them.
    const w = healthy();
    w.coldOutput = JSON.stringify(COLD);
    w.replication = {
      ReplicationConfiguration: {
        Role: ROLE,
        Rules: [
          { ID: 'replicate-all-to-archive-dr', Status: 'Enabled', Destination: { Bucket: `arn:aws:s3:::${DEST}` } },
          { ID: 'replicate-writes-to-legacy-mirror-backup', Status: 'Enabled', Destination: { Bucket: `arn:aws:s3:::${COLD}` } },
        ],
      },
    };
    return w;
  }

  // Defects caught: every archive object already reports COMPLETED from the
  // replica, so a job chosen by status either finds nothing while the cold
  // copy is short, or re-copies the whole archive. Or the run is refused
  // because the cold copy's rule is not the first one the source lists.
  it('targets the cold copy through its own rule and counts only what it lacks', () => {
    const w = coldCopy();
    w.present = w.keys.filter((k) => k !== 'index.html');
    const res = run(COLD_RUN.concat('--dry-run'), w);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`${SRC} -> ${COLD} (production)`);
    expect(res.stdout).toContain(`3 current object(s) in ${SRC}; 1 missing from ${COLD}`);
    expect(res.stdout).toContain('copies   the 1 current object(s)');
    expect(calls()).not.toContain('create-job');
    expect(calls()).not.toContain('put-object');
  });

  // Defect caught: a cold copy already complete, as the rule keeps it once
  // filled, is copied again in full each time the archive switch runs the fill.
  it('creates no job, and proves every object, when the cold copy lacks nothing', () => {
    const res = run(COLD_RUN, coldCopy());

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('nothing to backfill: no job created');
    expect(res.stdout).toContain(`all 3 current object(s) in ${SRC} are in ${COLD}`);
    expect(calls()).not.toContain('create-job');
    expect(calls()).not.toContain('put-object');
  });

  // Defects caught: a manifest naming the whole archive, or a key S3 cannot
  // parse, or a version other than the current one; a job built from status
  // rather than from the manifest; a manifest the job cannot find by its ETag.
  it.skipIf(!HAS_PTY_DRIVER)('gives the job a manifest of exactly the missing objects, by current version', () => {
    const w = coldCopy();
    w.present = ['index.html'];
    w.presentAfterJob = [...w.keys];
    const res = run(COLD_RUN, w, 'APPLY\n');

    expect(res.status, res.stdout).toBe(0);
    const manifest = readFileSync(join(dir, 'manifest.csv'), 'utf8').trim().split('\n').sort();
    expect(manifest).toEqual([
      `${SRC},_gate%2Fdenied.html,v-_gate/denied.html`,
      `${SRC},members%2Fa%20b.html,v-members/a b.html`,
    ]);
    const args = createArgs();
    expect(args['--manifest-generator']).toBeUndefined();
    const spec = JSON.parse(args['--manifest']) as {
      Spec: { Format: string; Fields: string[] }; Location: { ObjectArn: string; ETag: string };
    };
    expect(spec.Spec).toEqual({ Format: 'S3BatchOperations_CSV_20180820', Fields: ['Bucket', 'Key', 'VersionId'] });
    const at = readFileSync(join(dir, 'manifest-at'), 'utf8').trim();
    expect(at.startsWith(`${LOGS}/batch-replication/manifests/`)).toBe(true);
    expect(spec.Location).toEqual({ ObjectArn: `arn:aws:s3:::${at}`, ETag: 'etag-0001' });
    expect(res.stdout).toContain(`all 3 current object(s) in ${SRC} are in ${COLD}`);
  });

  // Defect caught: a clean job judged as proof while an object it was given
  // never reached the cold copy.
  it.skipIf(!HAS_PTY_DRIVER)('fails, naming the key, when an object is still missing after the job', () => {
    const w = coldCopy();
    w.present = ['index.html'];
    w.presentAfterJob = ['index.html', '_gate/denied.html'];
    const res = run(COLD_RUN, w, 'APPLY\n');

    expect(res.status).toBe(1);
    expect(res.stdout).toContain(`missing from ${COLD}: members/a b.html`);
    expect(res.stdout).toContain(`1 of 3 current object(s) in ${SRC} are not in ${COLD}`);
  });

  /** The world after `index.html` was edited and the edit never reached the cold copy. */
  function editNeverArrived(): World {
    const w = coldCopy();
    w.sourceVersions = [
      { Key: 'index.html', VersionId: 'v-edited', IsLatest: true },
      { Key: 'index.html', VersionId: 'v-index.html', IsLatest: false },
      only('_gate/denied.html'),
      only('members/a b.html'),
    ];
    return w;
  }

  // Defect caught: an edited page whose replication failed has its old version in
  // the cold copy, so a comparison of names calls the copy complete and the
  // archive's source is switched to a bucket whose edit nothing else holds.
  it('counts a page as missing when the cold copy holds only its version from before an edit', () => {
    const w = editNeverArrived();
    const dry = run(COLD_RUN.concat('--dry-run'), w);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`3 current object(s) in ${SRC}; 1 missing from ${COLD}`);
    expect(dry.stdout).not.toContain('backfill proven');

    const watched = run(COLD_RUN.concat('--status', 'job-cold-0001'), w);
    expect(watched.status).toBe(1);
    expect(watched.stderr).toContain(`missing from ${COLD}: index.html (version v-edited)`);
    expect(watched.stdout).not.toContain('backfill proven');
  });

  // Defects caught: the job is given the page's old version, or both, and copies
  // back what the cold copy already holds; or the run never settles once the
  // edited version has arrived above the old one.
  it.skipIf(!HAS_PTY_DRIVER)('copies the edited version, and is proved once it is the cold copy\'s current one', () => {
    const w = editNeverArrived();
    w.destVersionsAfterJob = w.sourceVersions;
    const res = run(COLD_RUN, w, 'APPLY\n');

    expect(res.status, res.stdout).toBe(0);
    expect(readFileSync(join(dir, 'manifest.csv'), 'utf8')).toBe(`${SRC},index.html,v-edited\n`);
    expect(res.stdout).toContain(`all 3 current object(s) in ${SRC} are in ${COLD}`);
  });

  // Defects caught: a version held under a delete marker or a later version is
  // called proven, though the cold copy's lifecycle will expire it and a restore
  // by name gives something else; or the run copies it again, which changes
  // nothing, each time it is started.
  it.each<[string, Version]>([
    ['a delete marker', { Key: 'index.html', VersionId: 'v-marker', IsLatest: true, marker: true }],
    ['a later version', { Key: 'index.html', VersionId: 'v-other-writer', IsLatest: true }],
  ])('never proves, and never re-copies, a version the cold copy holds beneath %s', (_name, top) => {
    const w = coldCopy();
    w.destVersions = [top, { ...only('index.html'), IsLatest: false }, only('_gate/denied.html'), only('members/a b.html')];
    for (const args of [COLD_RUN, COLD_RUN.concat('--dry-run'), COLD_RUN.concat('--status', 'job-cold-0001')]) {
      const res = run(args, w);
      expect(res.status, args.join(' ')).toBe(1);
      expect(res.stderr).toContain(`held in ${COLD} but not as its current version: index.html (version v-index.html)`);
      expect(res.stderr).toContain('no batch job can repair');
      expect(res.stdout).not.toContain('backfill proven');
      expect(res.stdout).not.toContain('every precondition holds');
    }
    expect(calls()).not.toContain('create-job');
    expect(calls()).not.toContain('put-object');
  });

  // Defects caught: one object a job cannot repair keeps the missing ones from
  // being copied at all; or it is put in the manifest; or it is forgotten once
  // the job has filled the rest.
  it.skipIf(!HAS_PTY_DRIVER)('copies what is missing beside a buried version, and still ends unproven', () => {
    const w = coldCopy();
    const buried: Version[] = [
      { Key: 'index.html', VersionId: 'v-marker', IsLatest: true, marker: true },
      { ...only('index.html'), IsLatest: false },
    ];
    w.destVersions = [...buried, only('_gate/denied.html')];
    const dry = run(COLD_RUN.concat('--dry-run'), w);
    expect(dry.status).toBe(1);
    expect(dry.stdout).not.toContain('every precondition holds');

    w.destVersionsAfterJob = [...w.destVersions, only('members/a b.html')];
    const res = run(COLD_RUN, w, 'APPLY\n');
    expect(res.status).toBe(1);
    expect(readFileSync(join(dir, 'manifest.csv'), 'utf8')).toBe(`${SRC},members%2Fa%20b.html,v-members/a b.html\n`);
    expect(res.stdout).toContain(`held in ${COLD} but not as its current version: index.html`);
    expect(res.stdout).not.toContain('backfill proven');
  });

  // Defect caught: a page deleted from the archive, which the cold copy keeps by
  // design, or the crawl's own objects beside it, make a complete copy fail.
  it('is not troubled by what the cold copy holds beyond the archive\'s current objects', () => {
    const w = coldCopy();
    w.sourceVersions = [
      ...w.keys.map(only),
      { Key: 'dropped.html', VersionId: 'v-delete', IsLatest: true, marker: true },
      { Key: 'dropped.html', VersionId: 'v-dropped.html', IsLatest: false },
    ];
    w.destVersions = [...w.keys.map(only), only('dropped.html'), only('mirror/index.html')];
    const res = run(COLD_RUN, w);

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`all 3 current object(s) in ${SRC} are in ${COLD}`);
  });

  // Defect caught: objects that hold no version id of their own, which every
  // unversioned object shares, match each other and pass as the same content.
  it('refuses to compare an object whose version id is null', () => {
    const w = coldCopy();
    w.sourceVersions = w.keys.map((Key) => ({ Key, VersionId: Key === 'index.html' ? 'null' : `v-${Key}`, IsLatest: true }));
    w.destVersions = w.sourceVersions;
    const res = run(COLD_RUN, w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('1 current object(s) in the archive carry the null version id');
    expect(res.stdout).not.toContain('backfill proven');
  });

  // Defect caught: a listing that was refused, or came back empty or in some
  // other shape, reads as an archive with nothing left to copy.
  it('stops with the reason when either listing is refused or is not a list of versions', () => {
    for (const bucket of [SRC, COLD]) {
      const denied = coldCopy();
      denied.versionsErr = { bucket, line: 'An error occurred (AccessDenied) when calling the ListObjectVersions operation: Access Denied' };
      const res = run(COLD_RUN, denied);
      expect(res.status, bucket).toBe(1);
      expect(res.stderr).toContain('(AccessDenied) when calling the ListObjectVersions operation');
      expect(res.stdout).not.toContain('backfill proven');
      rmSync(join(dir, `versions-err.${bucket}`));

      // The last is a cold copy that names its versions but not which are current.
      const shapes = ['', '{}', '[{"Key":"index.html"}]', 'not json']
        .concat(bucket === COLD ? ['[{"Key":"index.html","VersionId":"v-index.html"}]'] : []);
      for (const out of shapes) {
        const odd = coldCopy();
        odd.versionsRaw = { bucket, out };
        const r = run(COLD_RUN, odd);
        expect(r.status, `${bucket} answering '${out}'`).toBe(1);
        expect(r.stderr).toMatch(/could not (list|compare)/);
        expect(r.stdout).not.toContain('backfill proven');
        rmSync(join(dir, `versions-raw.${bucket}`));
      }
    }
    expect(calls()).not.toContain('create-job');
  });

  // Defect caught: only the first document of a listing is read, so whatever
  // followed it, the sign of a listing that went wrong, passes unseen.
  it('refuses a listing of more than one JSON document', () => {
    for (const bucket of [SRC, COLD]) {
      const w = coldCopy();
      const rows = w.keys.map((k) => ({ ...only(k), LastModified: '2026-12-01T00:00:00+00:00' }));
      w.versionsRaw = { bucket, out: `${JSON.stringify(rows)}\nnull\n` };
      const res = run(COLD_RUN, w);
      expect(res.status, bucket).toBe(1);
      expect(res.stderr).toContain('is not one JSON document');
      expect(res.stdout).not.toContain('backfill proven');
      rmSync(join(dir, `versions-raw.${bucket}`));
    }
  });

  // Defect caught: a version id and a key run together match another pair whose
  // text joins to the same string, and an object nobody copied is proven.
  it('matches a version by its id and its key apart, not by the two run together', () => {
    const w = coldCopy();
    w.sourceVersions = [{ Key: 'b c.html', VersionId: 'a', IsLatest: true }];
    w.destVersions = [{ Key: 'c.html', VersionId: 'a b', IsLatest: true }];
    const res = run(COLD_RUN.concat('--status', 'job-cold-0001'), w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`missing from ${COLD}: b c.html (version a)`);
  });

  // Defect caught: with the archive listed first, an edit that lands before the
  // cold copy is listed puts a later version above the one compared, and a
  // healthy copy is reported as beyond a job's repair.
  it('lists the cold copy before the archive', () => {
    const res = run(COLD_RUN, coldCopy());

    expect(res.status, res.stderr).toBe(0);
    const listed = calls().split('\n').filter((l) => l.includes('list-object-versions'))
      .map((l) => /--bucket (\S+)/.exec(l)?.[1]);
    expect(listed).toEqual([COLD, SRC]);
  });

  // Defect caught: a run that picks up an earlier job, or one S3 failed for
  // finding nothing to copy, ends well on the job's word alone while the cold
  // copy still holds the page from before the edit.
  it('compares every object after a resumed job, and after one that found nothing to copy', () => {
    const resumed = editNeverArrived();
    resumed.jobs = [{ JobId: 'job-old-0001', Description: 'backfill-replication archive-cold-copy production' }];
    const nothingFound = editNeverArrived();
    nothingFound.describe = ['Failed\t0\t0\t0'];
    nothingFound.reasons = 'Manifest generation found no keys matching the filter criteria.';

    for (const [args, w] of [[COLD_RUN, resumed], [COLD_RUN.concat('--status', 'job-cold-0001'), nothingFound]] as const) {
      const res = run(args, w);
      expect(res.status, args.join(' ')).toBe(1);
      expect(res.stderr).toContain(`missing from ${COLD}: index.html (version v-edited)`);
      expect(res.stdout).not.toContain('backfill proven');
      rmSync(join(dir, 'polls'), { force: true });
    }
    expect(calls()).toContain('--job-id job-old-0001');
    expect(calls()).not.toContain('create-job');
  });

  // Defect caught: while an earlier job is unfinished, the dry run the source
  // switch relies on passes without looking at the cold copy at all.
  it('compares in a dry run while an earlier job is still running, and refuses a buried version there', () => {
    const w = editNeverArrived();
    w.jobs = [{ JobId: 'job-old-0001', Description: 'backfill-replication archive-cold-copy production' }];
    const missing = run(COLD_RUN.concat('--dry-run'), w);
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toContain('job-old-0001 is still running');
    expect(missing.stdout).toContain(`3 current object(s) in ${SRC}; 1 missing from ${COLD}`);
    expect(missing.stdout).toContain('may still be arriving');

    w.destVersions = [
      { Key: 'index.html', VersionId: 'v-marker', IsLatest: true, marker: true },
      { Key: 'index.html', VersionId: 'v-edited', IsLatest: false },
      only('_gate/denied.html'),
      only('members/a b.html'),
    ];
    const buried = run(COLD_RUN.concat('--dry-run'), w);
    expect(buried.status).toBe(1);
    expect(buried.stderr).toContain(`held in ${COLD} but not as its current version: index.html (version v-edited)`);
    expect(buried.stderr).toContain('no batch job can repair');
    expect(calls()).not.toContain('create-job');
    expect(calls()).not.toContain('put-object');
    expect(calls()).not.toContain('describe-job');
  });

  // Defect caught: the operator is told to write an object afresh, and tries the
  // archive's publisher and editor in turn, which both refuse until the switch.
  it('says the archive\'s own scripts refuse before its source switch, where it advises a fresh write', () => {
    const buried = coldCopy();
    buried.destVersions = [
      { Key: 'index.html', VersionId: 'v-marker', IsLatest: true, marker: true },
      { ...only('index.html'), IsLatest: false },
      only('_gate/denied.html'),
      only('members/a b.html'),
    ];
    const unversioned = coldCopy();
    unversioned.sourceVersions = [{ Key: 'index.html', VersionId: 'null', IsLatest: true }];
    for (const w of [buried, editNeverArrived(), unversioned]) {
      const res = run(COLD_RUN.concat('--status', 'job-cold-0001'), w);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('afresh');
      expect(res.stderr).toMatch(/publish-archive\.sh.*archive-edit\.sh.*before the source switch/s);
    }
  });

  // Defect caught: an archive that lists no object at all is "all 0" proven, and
  // the switch makes an empty bucket the archive's source of truth.
  it('refuses an archive that lists no current object', () => {
    const w = coldCopy();
    w.sourceVersions = [];
    const res = run(COLD_RUN, w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${SRC} lists no current object`);
    expect(res.stdout).not.toContain('backfill proven');
  });

  // Defect caught: with thousands missing, the list of the first few ends the
  // run on a broken pipe before it says how many there are.
  it('says how many are missing when they are far more than it names', () => {
    const w = coldCopy();
    w.keys = Array.from({ length: 5000 }, (_, i) => `galleries/a-folder-with-a-long-name/page-${i}.html`);
    w.present = [];
    const res = run(COLD_RUN.concat('--status', 'job-cold-0001'), w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('... and 4980 more');
    expect(res.stderr).toContain(`5000 of 5000 current object(s) in ${SRC} are not in ${COLD}`);
  });

  // Defect caught: an archive backfill into the replica re-copies every object
  // it already holds once the cold copy's rule sits beside it.
  it('leaves the replica backfill taking only what never replicated or failed', () => {
    const res = run(PRODUCTION.concat('--dry-run'), coldCopy());

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`${SRC} -> ${DEST} (production)`);
    expect(res.stdout).toContain('replication status is NONE, FAILED\n');
  });

  // Defect caught: the proof reads the replica, which holds every key, or a
  // sample that skips the missing one, and passes a cold copy still short.
  it('proves a watched job against every object of the cold copy', () => {
    const w = coldCopy();
    w.present = w.keys.filter((k) => k !== 'index.html');
    const res = run(COLD_RUN.concat('--status', 'job-cold-0001'), w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`missing from ${COLD}: index.html`);

    const ok = coldCopy();
    rmSync(join(dir, 'polls'), { force: true });
    const passed = run(COLD_RUN.concat('--status', 'job-cold-0001'), ok);
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toContain(`all 3 current object(s) in ${SRC} are in ${COLD}`);
  });

  // Defect caught: a job created while the archive has no rule to the cold
  // copy would copy only to the replica, and the run would report the cold
  // copy filled.
  it('refuses when no enabled rule on the archive names the cold copy', () => {
    const w = coldCopy();
    (w.replication as { ReplicationConfiguration: { Rules: Array<{ Status: string }> } })
      .ReplicationConfiguration.Rules[1].Status = 'Disabled';
    const res = run(COLD_RUN.concat('--dry-run'), w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`not ${COLD}`);
    expect(calls()).not.toContain('create-job');
  });

  // Defect caught: with the cold copy off, the run reaches AWS for a bucket
  // that does not exist rather than saying the gate is off.
  it('refuses, without touching AWS, when the cold copy is off', () => {
    const w = coldCopy();
    w.coldOutput = 'null';
    const res = run(COLD_RUN.concat('--dry-run'), w);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('output legacy_mirror_backup_bucket_name is null');
    expect(calls()).toBe('');
  });

  // Defect caught: a staging run, where no cold copy exists, reaches AWS
  // looking for one.
  it('refuses the cold copy on staging before calling anything', () => {
    const res = run(['--target', 'staging', '--source', 'archive-cold-copy', '--dry-run'], coldCopy());

    expect(res.status).toBe(2);
    expect(res.stderr).toContain('production only');
    expect(calls()).toBe('');
  });
});
