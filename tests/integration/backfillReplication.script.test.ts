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
 * compared with the archive and given a manifest of exactly what it lacks, or
 * no job when it lacks nothing, and is proved on every object; only the directly authenticated operator user in
 * this account creates a job; production takes a typed confirmation and is
 * refused with no terminal; an unfinished job is resumed rather than doubled;
 * the run is judged on the job's end state and on sampled keys being present in
 * the destination; and nothing is created in the dry-run and status modes.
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
  writeFileSync(f('status.tsv'), w.keys.map((k) => `${k}\t${w.status[k] ?? 'COMPLETED'}`).join('\n') + '\n');
  writeFileSync(f('present'), w.present.join('\n') + '\n');
  rmSync(f('present-after'), { force: true });
  if (w.presentAfterJob) writeFileSync(f('present-after'), w.presentAfterJob.join('\n') + '\n');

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
    '    echo job-new-0001 ;;',
    '  "s3control describe-job")',
    '    if [[ "$query" == *FailureReasons* ]]; then cat "$F/reasons"; exit 0; fi',
    '    n=$(( $(cat "$F/polls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$F/polls"',
    '    line="$(sed -n "${n}p" "$F/describe")"; [[ -n "$line" ]] || line="$(tail -n 1 "$F/describe")"',
    '    printf "%s\\n" "$line" ;;',
    // A source answers its keys, filtered by --prefix as S3 does; any other
    // bucket answers the keys present in it.
    '  "s3api list-objects-v2")',
    '    if grep -qxF -- "$bucket" "$F/srcnames"; then jq -c --arg p "$prefix" \'map(select(startswith($p)))\' "$F/keys.json"; exit 0; fi',
    '    jq -R . "$F/present" | jq -sc \'map(select(length > 0))\' ;;',
    // The current version of each source key, in the shape the --query asks for.
    '  "s3api list-object-versions")',
    '    jq -c \'map({Key: ., VersionId: ("v-" + .), LastModified: "2026-12-01T00:00:00+00:00"})\' "$F/keys.json" ;;',
    '  "s3api put-object")',
    '    body=""; prev=""; for a in "$@"; do [[ "$prev" == --body ]] && body="$a"; prev="$a"; done',
    '    cp "$body" "$F/manifest.csv"; printf "%s\\n" "$bucket/$key" > "$F/manifest-at"; echo \'"etag-0001"\' ;;',
    '  "s3api head-object")',
    `    if grep -qxF -- "$bucket" "$F/srcnames"; then awk -F'\\t' -v k="$key" '$1==k{print $2; found=1} END{exit !found}' "$F/status.tsv"; exit $?; fi`,
    '    grep -qxF -- "$key" "$F/present" && echo "{}" && exit 0',
    '    exit 254 ;;',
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
