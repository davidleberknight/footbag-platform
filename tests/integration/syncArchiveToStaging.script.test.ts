/**
 * Integration tests for scripts/sync-archive-to-staging.sh.
 *
 * The script replaces staging's Legacy Archive bucket with production's, inside
 * AWS, and its own comparison of the two buckets afterwards decides whether
 * staging's edge cache is invalidated. So the suite drives whole runs against
 * stand-ins: a stand-in AWS CLI holding both buckets in a file, a stand-in
 * Terraform, and a stand-in edge proof. Nothing real is reached or mutated.
 *
 * The stand-in follows the AWS documentation where the script depends on it. A
 * sync copies a key only when it is absent, its size differs or the source is
 * the newer. An ETag is the content's MD5 for a single-part object, and for one
 * written in parts depends on how it was split and ends in the part count; a
 * copy of 8 MB or more is written in parts. A listing gives each ETag inside its
 * own quotes. A checksum is of the whole object, or composite over its parts.
 * The shapes are modelled on the documented examples, not captured from a run.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { createScratchDir } from '../fixtures/scratchDir';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync-archive-to-staging.sh');

const PROD = 'footbag-production-archive';
const STAGING = 'footbag-staging-archive';
const STAGING_DIST = 'ESTAGINGARCHIVE';

/** One object of a stand-in bucket, beyond the key and size a listing line names. */
interface S3Object {
  Size: number;
  /** Stands for the bytes: two objects with one body hold the same content. */
  body: string;
  /** Last modified, in arbitrary units; only the order matters. */
  modified?: number;
  /** The size of the parts it was written in; absent for a single-part object. */
  partSize?: number;
  /** What S3 stores beside it: a whole-object checksum unless said otherwise. */
  checksum?: 'composite' | 'none';
}
const MB = 1024 * 1024;

/** One object by line: date, time, size, key. */
const ls = (key: string, size = 123) => `2026-01-01 00:00:00 ${String(size).padStart(10)} ${key}`;
const PROD_GATES = [ls('_gate/denied.html', 900), ls('_gate/not-found.html', 800)];
/** Staging's gate pages carry staging's platform URL, so their sizes differ from production's. */
const GATES = [ls('_gate/denied.html', 910), ls('_gate/not-found.html', 810)];
const PROD_LISTING = [...PROD_GATES, ls('index.html', 500), ls('members/page.html', 700)];
/** Staging before the run: an older page size, a key production no longer holds, its own gate pages. */
const STAGING_LISTING = [...GATES, ls('index.html', 400), ls('retired.html', 50)];

/** Every key production holds, for a listing that comes back empty though the objects answer. */
const ALL_PRODUCTION = ['_gate/denied.html', '_gate/not-found.html', 'index.html', 'members/page.html'].map((k) => `${PROD}/${k}`);

let root: string;
let caseCount = 0;

beforeAll(() => {
  root = createScratchDir('sync-archive-to-staging');
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeExec(file: string, body: string) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

interface RunOpts {
  /** The ARN the identity proof resolves to. */
  arn?: string;
  /** Run at a pseudo-terminal, typing this. */
  typed?: string;
  /** Leave the signing key out. */
  noSigningKey?: boolean;
  /** Keys that `s3api head-object` reports missing, as bucket/key. */
  missing?: string[];
  /** The stand-in sync copies and deletes nothing, as a sync that silently failed would. */
  syncChangesNothing?: boolean;
  /** The stand-in sync completes the copy, then reports a failed copy and exits 1. */
  syncFails?: boolean;
  /** Terraform names this bucket for staging. */
  stagingBucket?: string;
  /** The stand-in edge proof exits with this status. */
  edgeStatus?: number;
  /** `cloudfront wait invalidation-completed` exits with this status. */
  invalidationWaitStatus?: number;
  /** `cloudfront create-invalidation` fails. */
  invalidationFails?: boolean;
  /** Run again where an earlier case left its buckets and home directory. */
  after?: { dir: string };
  /** Staging's listing, in place of the one behind production's. */
  stagingBefore?: string[];
  /** Push reports on this computer, each given as its path under archive-edits and its rows. */
  reports?: Record<string, string[][]>;
  /** Objects added to each bucket before the run, by key. */
  prodObjects?: Record<string, S3Object>;
  stagingObjects?: Record<string, S3Object>;
  /** Copying a single key exits 0 and changes nothing, as when production moves on meanwhile. */
  copyChangesNothing?: boolean;
  /** Copying a single key reports a failure and exits 1. */
  copyFails?: boolean;
  /** Keys a listing leaves out though the object is there, as bucket/key. */
  unlisted?: string[];
  /** Keys whose checksum read is refused, as bucket/key. */
  checksumRefused?: string[];
  env?: Record<string, string>;
}

/** The stand-in AWS CLI, configured by the JSON beside it. */
const AWS_STUB = `
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const cfg = JSON.parse(fs.readFileSync(__dirname + '/config.json', 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_AWS_CALLS, args.join(' ') + '\\n');
fs.appendFileSync(process.env.STUB_ORDER, 'aws ' + args.join(' ') + '\\n');
const flag = (name) => args[args.indexOf(name) + 1];
const fail = (status, text) => { fs.writeSync(2, text + '\\n'); process.exit(status); };
const load = (b) => JSON.parse(fs.readFileSync(__dirname + '/bucket-' + b + '.json', 'utf8'));
const save = (b, objects) => fs.writeFileSync(__dirname + '/bucket-' + b + '.json', JSON.stringify(objects));
const hash = (alg, text) => createHash(alg).update(text);
const etag = (o) => o.partSize
  ? '"' + hash('md5', o.body + '/' + o.partSize).digest('hex') + '-' + Math.ceil(o.Size / o.partSize) + '"'
  : '"' + hash('md5', o.body).digest('hex') + '"';
const s3 = (uri) => { const m = /^s3:\\/\\/([^/]+)\\/?([^]*)$/.exec(uri); return { bucket: m[1], key: m[2] }; };
// A copy lands as the CLI writes it: in 8 MB parts from 8 MB up, with a
// whole-object checksum when the source stored none.
const copied = (o) => ({
  Size: o.Size, body: o.body, modified: 1000,
  ...(o.Size >= 8388608 ? { partSize: 8388608 } : {}),
  ...(o.checksum === 'composite' ? { checksum: 'composite' } : {}),
});
const op = args[0] + ' ' + args[1];
if (op === 's3api head-object') {
  const where = flag('--bucket') + '/' + flag('--key');
  const o = load(flag('--bucket'))[flag('--key')];
  if (!o || cfg.missing.includes(where)) fail(254, 'An error occurred (404) when calling the HeadObject operation: Not Found');
  const answer = { ContentLength: o.Size, ETag: etag(o), ServerSideEncryption: 'AES256' };
  if (args.includes('--checksum-mode')) {
    if (cfg.checksumRefused.includes(where)) fail(254, 'An error occurred (403) when calling the HeadObject operation: Forbidden');
    if (o.checksum === 'composite') {
      answer.ChecksumSHA256 = hash('sha256', o.body + '/' + o.partSize).digest('base64') + '-2';
      answer.ChecksumType = 'COMPOSITE';
    } else if (o.checksum !== 'none') {
      answer.ChecksumCRC64NVME = hash('sha256', o.body).digest().subarray(0, 8).toString('base64');
      answer.ChecksumType = 'FULL_OBJECT';
    }
  }
  console.log(JSON.stringify(answer, null, 4));
} else if (op === 's3api list-objects-v2') {
  if (flag('--query') !== 'Contents[].[Key,Size,ETag]' || flag('--output') !== 'json') fail(64, 'unexpected listing shape');
  const objects = load(flag('--bucket'));
  const keys = Object.keys(objects).filter((k) => !cfg.unlisted.includes(flag('--bucket') + '/' + k)).sort();
  console.log(keys.length ? JSON.stringify(keys.map((k) => [k, objects[k].Size, etag(objects[k])]), null, 4) : 'null');
} else if (op === 's3 sync') {
  const src = s3(args[2]).bucket;
  const dst = s3(args[3]).bucket;
  const from = load(src);
  const to = load(dst);
  const dry = args.includes('--dryrun') ? '(dryrun) ' : '';
  if (cfg.syncChangesNothing) process.exit(0);
  for (const [k, o] of Object.entries(from)) {
    if (k.startsWith('_gate/')) continue;
    if (to[k] && to[k].Size === o.Size && (o.modified ?? 0) <= (to[k].modified ?? 0)) continue;
    to[k] = copied(o);
    console.log(dry + 'copy: s3://' + src + '/' + k + ' to s3://' + dst + '/' + k);
  }
  for (const k of Object.keys(to)) {
    if (k.startsWith('_gate/') || from[k]) continue;
    delete to[k];
    console.log(dry + 'delete: s3://' + dst + '/' + k);
  }
  if (!dry) save(dst, to);
  if (cfg.syncFails) {
    fail(1, 'copy failed: s3://' + src + '/members/page.html to s3://' + dst
      + '/members/page.html An error occurred (AccessDenied) when calling the CopyObject operation: stub');
  }
} else if (op === 's3 cp') {
  const src = s3(args[2]);
  const dst = s3(args[3]);
  const o = load(src.bucket)[src.key];
  if (!o) fail(1, 'fatal error: An error occurred (404) when calling the HeadObject operation: Key "' + src.key + '" does not exist');
  if (cfg.copyFails) fail(1, 'copy failed: ' + args[2] + ' to ' + args[3] + ' An error occurred (SlowDown) when calling the CopyObject operation: stub');
  const to = load(dst.bucket);
  if (!cfg.copyChangesNothing) { to[dst.key] = copied(o); save(dst.bucket, to); }
  console.log('copy: ' + args[2] + ' to ' + args[3]);
} else if (op === 'cloudfront create-invalidation') {
  if (cfg.invalidationFails) fail(254, 'An error occurred (AccessDenied) when calling the CreateInvalidation operation: stub');
  console.log('I-STUBINVALIDATION');
} else if (op === 'cloudfront wait' && args[2] === 'invalidation-completed') {
  if (cfg.invalidationWaitStatus) fail(cfg.invalidationWaitStatus, 'Waiter InvalidationCompleted failed: Max attempts exceeded');
} else {
  fail(64, 'unexpected aws invocation: ' + args.join(' '));
}
`;

function run(args: string[], opts: RunOpts = {}) {
  const dir = opts.after?.dir ?? path.join(root, `case-${++caseCount}`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'AWS'), { recursive: true });
  const key = path.join(home, 'AWS', 'archive-signing-key-staging.pem');
  if (!opts.noSigningKey) fs.writeFileSync(key, 'not a key; the edge proof is a stand-in\n', { mode: 0o600 });

  const calls = path.join(dir, 'aws-calls.log');
  const edgeCalls = path.join(dir, 'edge-calls.log');
  // Both stand-ins also append here, so a case can read which one ran first.
  const order = path.join(dir, 'order.log');
  for (const log of [calls, edgeCalls, order]) fs.rmSync(log, { force: true });
  for (const [name, rows] of Object.entries(opts.reports ?? {})) {
    const report = path.join(home, 'footbag-project-dev', 'private', 'archive-edits', name);
    fs.mkdirSync(path.dirname(report), { recursive: true });
    fs.writeFileSync(report, `# target=staging\n${rows.map((r) => `${r.join('\t')}\n`).join('')}`);
  }
  const stagingBucket = opts.stagingBucket ?? STAGING;
  const bucketFile = (bucket: string) => path.join(dir, `bucket-${bucket}.json`);
  const seed = (bucket: string, lines: string[], extra: Record<string, S3Object> = {}) => {
    const objects: Record<string, S3Object> = {};
    for (const line of lines) {
      const [, size, name] = /^\S+ \S+ +(\d+) (.*)$/.exec(line)!;
      objects[name] = { Size: Number(size), body: `${name} at ${size} bytes` };
    }
    fs.writeFileSync(bucketFile(bucket), JSON.stringify({ ...objects, ...extra }));
  };
  if (!opts.after) {
    seed(PROD, PROD_LISTING, opts.prodObjects);
    if (stagingBucket !== PROD) seed(stagingBucket, opts.stagingBefore ?? STAGING_LISTING, opts.stagingObjects);
  }
  const prodBefore = fs.readFileSync(bucketFile(PROD), 'utf8');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    missing: opts.missing ?? [],
    checksumRefused: opts.checksumRefused ?? [],
    unlisted: opts.unlisted ?? [],
    syncChangesNothing: opts.syncChangesNothing,
    syncFails: opts.syncFails,
    copyChangesNothing: opts.copyChangesNothing,
    copyFails: opts.copyFails,
    invalidationFails: opts.invalidationFails,
    invalidationWaitStatus: opts.invalidationWaitStatus,
  }));

  const aws = path.join(dir, 'aws');
  writeExec(aws, `#!${process.execPath}\n${AWS_STUB}`);

  const terraform = path.join(dir, 'terraform');
  writeExec(terraform, [
    '#!/usr/bin/env bash',
    'case "$1:${*: -1}" in',
    `  *terraform/production:archive_bucket_name) echo ${PROD} ;;`,
    `  *terraform/staging:archive_bucket_name) echo ${stagingBucket} ;;`,
    `  *terraform/staging:archive_distribution_id) echo ${STAGING_DIST} ;;`,
    '  *) echo "no such output" >&2; exit 1 ;;',
    'esac',
  ].join('\n'));

  const edge = path.join(dir, 'verify-edge');
  writeExec(edge, `#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$STUB_EDGE_CALLS"\nprintf "edge %s\\n" "$*" >> "$STUB_ORDER"\nexit ${opts.edgeStatus ?? 0}\n`);

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...awsIdentityStubEnv(dir, opts.arn ? { arn: opts.arn } : {}),
    HOME: home,
    FOOTBAG_AWS_BIN: aws,
    FOOTBAG_TERRAFORM_BIN: terraform,
    SYNC_ARCHIVE_EDGE_VERIFIER: edge,
    STUB_AWS_CALLS: calls,
    STUB_EDGE_CALLS: edgeCalls,
    STUB_ORDER: order,
    FOOTBAG_CR_REPORT_TO: '',
    ...opts.env,
  };

  let status: number | null;
  let out: string;
  if (opts.typed !== undefined) {
    const inner = ['bash', JSON.stringify(SCRIPT), ...args.map((a) => JSON.stringify(a)), '</dev/null'].join(' ');
    const r = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, { typed: opts.typed, env });
    out = r.stdout ?? '';
    const m = out.match(/EXIT=(\d+)/);
    status = m ? Number(m[1]) : -1;
  } else {
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', input: '', env, ...SPAWN_GUARD });
    status = r.status;
    out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  }
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  const staging = JSON.parse(fs.readFileSync(bucketFile(stagingBucket), 'utf8')) as Record<string, S3Object>;
  return {
    dir,
    status,
    out: out.replace(/\r/g, ''),
    awsCalls: read(calls),
    edgeCalls: read(edgeCalls),
    order: read(order),
    staging,
    stagingListing: Object.entries(staging).map(([name, o]) => ls(name, o.Size)),
    prodUnchanged: fs.readFileSync(bucketFile(PROD), 'utf8') === prodBefore,
    key,
  };
}

const syncs = (calls: string[]) => calls.filter((c) => c.startsWith('s3 sync'));
/** The keys copied one at a time, each to its own name on staging. */
const copiedAgain = (calls: string[]) => calls.filter((c) => c.startsWith('s3 cp')).map((c) => {
  const m = new RegExp(`^s3 cp s3://${PROD}/(.*) s3://${STAGING}/(.*) --copy-props metadata-directive --no-progress$`).exec(c);
  expect(m, c).not.toBeNull();
  expect(m![2], c).toBe(m![1]);
  return m![1];
});
const invalidations = (calls: string[]) => calls.filter((c) => c.startsWith('cloudfront create-invalidation'));

describe('sync-archive-to-staging.sh refuses before it copies anything', () => {
  it('refuses an argument it does not know, such as a target it never takes', () => {
    // Defect caught: a --target flag accepted and ignored would let an operator
    // believe they had chosen the direction, which is fixed.
    const res = run(['--target', 'production']);
    expect(res.status).toBe(2);
    expect(res.out).toContain('unknown argument: --target');
    expect(res.awsCalls).toEqual([]);
  });

  it('refuses an unreadable staging signing key before any call to AWS', () => {
    // Defect caught: the edge proof runs after staging has already been
    // replaced, so a missing key found there fails a run whose damage is done.
    const res = run([], { noSigningKey: true });
    expect(res.status).toBe(1);
    expect(res.out).toContain('signing key is not readable');
    expect(res.awsCalls).toEqual([]);
  });

  it('refuses a dev-and-tester role session, which reads production but writes no bucket', () => {
    // Defect caught: a role session would pass the production reads, then fail
    // part way through the copy with staging half replaced.
    const res = run(['--dry-run'], { arn: 'arn:aws:sts::000000000000:assumed-role/FootbagDevTester/jane_doe' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('which is an assumed role');
    expect(res.awsCalls).toEqual([]);
  });

  it('refuses when production has no landing page, so an empty production cannot empty staging', () => {
    const res = run(['--dry-run'], { missing: [`${PROD}/index.html`] });
    expect(res.status).toBe(1);
    expect(res.out).toContain("production's archive has no landing page");
    expect(syncs(res.awsCalls)).toEqual([]);
  });

  it('refuses when both trees name the same bucket, where --delete would act on the source', () => {
    const res = run(['--dry-run'], { stagingBucket: PROD });
    expect(res.status).toBe(1);
    expect(res.out).toContain('name the same archive bucket');
    expect(syncs(res.awsCalls)).toEqual([]);
  });

  it('refuses a dry run when production lists no landing page row, though the landing page answers', () => {
    // Defect caught: a listing that came back empty, or in a shape the parser
    // does not read, taken for an empty production, so --delete empties staging.
    const res = run(['--dry-run'], { unlisted: ALL_PRODUCTION });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('has no landing page');
    expect(res.out).toContain('nothing was copied');
    expect(syncs(res.awsCalls)).toEqual([]);
  });

  it('refuses with no terminal to type APPLY on, even with the accept flag exported', () => {
    // Defect caught: ambient state from the launching shell standing in for the
    // operator's typed confirmation of a destructive replace.
    const res = run([], { env: { ASSUME_YES: 'yes' } });
    expect(res.status).toBe(1);
    expect(res.out).toContain('no terminal to confirm on');
    expect(res.out).toContain('nothing was copied, deleted, or invalidated');
    expect(syncs(res.awsCalls)).toEqual([]);
    expect(invalidations(res.awsCalls)).toEqual([]);
  });
});

/** Staging holding exactly what production holds, beside its own gate pages. */
const MATCHING = [...GATES, ...PROD_LISTING.filter((l) => !l.includes(' _gate/'))];

describe('sync-archive-to-staging.sh: when staging already matches', () => {
  it.each([[[]], [['--dry-run']]])('ends at once, asking, copying and refreshing nothing (%j)', (args) => {
    // Run with no terminal, so a question would fail it.
    // Defect caught: every run refreshing the whole site, or asking for an APPLY that changes nothing.
    const res = run(args, { stagingBefore: MATCHING });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('Nothing to copy');
    expect(syncs(res.awsCalls)).toEqual([]);
    expect(invalidations(res.awsCalls)).toEqual([]);
    expect(res.edgeCalls).toEqual([]);
  });

  it.each([
    ['a page staging lacks', MATCHING.filter((l) => !l.endsWith('members/page.html'))],
    ['a page only staging has', [...MATCHING, ls('extra.html')]],
    ['a page of another size', [...MATCHING.filter((l) => !l.endsWith('index.html')), ls('index.html', 1)]],
  ])('does not take staging for matching with %s', (_what, stagingBefore) => {
    const res = run([], { stagingBefore });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('Nothing to copy');
    expect(res.out).toContain('no terminal to confirm on');
  });

  it.each([
    ['content of the same size that differs', { Size: 13, body: 'staging wrote', modified: 5 }, { Size: 13, body: 'production ok' }],
    ['content nothing stored can compare',
      { Size: 20 * MB, body: 'staging film', partSize: 5 * MB, checksum: 'composite', modified: 5 },
      { Size: 20 * MB, body: 'production film', partSize: 5 * MB, checksum: 'composite' }],
  ] as Array<[string, S3Object, S3Object]>)('does not take staging for matching where the only difference is %s', (_what, onStaging, onProduction) => {
    // Defect caught: a page edited on staging left there for good, the run saying staging matches.
    const res = run([], { stagingBefore: MATCHING, stagingObjects: { 'x.html': onStaging }, prodObjects: { 'x.html': onProduction } });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('Nothing to copy');
    expect(res.out).toContain('no terminal to confirm on');
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['the copy ended in an error', { syncFails: true }],
    ['the refresh was refused', { invalidationFails: true }],
    ['the edge proof failed', { edgeStatus: 1 }],
  ] as Array<[string, RunOpts]>)('finishes a run that stopped after its copy because %s, without asking again', (_why, stop) => {
    // Defect caught: staging's archive right and its site serving old pages for a
    // year, with every later run saying there is nothing to do.
    const first = run([], { typed: 'APPLY\n', ...stop });
    expect(first.status).toBe(1);
    const second = run([], { after: first });
    // Defect caught: a note to itself kept in a folder nobody agreed to.
    expect(fs.existsSync(path.join(first.dir, 'home', '.config'))).toBe(false);
    expect(second.status, second.out).toBe(0);
    expect(syncs(second.awsCalls)).toEqual([]);
    expect(invalidations(second.awsCalls)).toHaveLength(1);
    expect(second.edgeCalls).toHaveLength(1);
    const third = run([], { after: first });
    expect(third.status, third.out).toBe(0);
    expect(invalidations(third.awsCalls)).toEqual([]);
  });
});

describe('sync-archive-to-staging.sh: pages published only to staging', () => {
  it('names each one the copy would undo, before it asks, and no other', () => {
    // Defect caught: a correction tried on staging wiped by a routine copy with nobody told.
    const etag = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;
    const row = (key: string, body: string) => ['change', key, 'v1', '"before"', 'v2', etag(body)];
    const page = (body: string): S3Object => ({ Size: 13, body, modified: 5 });
    const res = run([], {
      prodObjects: {
        'mine.html': page('production ok'), 'replaced.html': page('production ok'), 'agreed.html': page('both the same'),
        'withdrawn.html': page('production ok'),
        'unreported.html': page('production ok'),
        // Uploaded in parts with no checksum of the whole, so nothing can compare it.
        'parts.html': { Size: 13, body: 'production ok', partSize: 5 * MB, checksum: 'composite' },
      },
      stagingObjects: {
        'mine.html': page('my correction'),
        'parts.html': page('my correction'),
        'new.html': page('my new page  '),
        // Published from here once, and since replaced by someone else.
        'replaced.html': page('someone else '),
        'agreed.html': page('both the same'),
      },
      reports: {
        'publish-1/staging/state/push-1.tsv': [row('mine.html', 'my correction'), row('replaced.html', 'my older text'), row('agreed.html', 'both the same')],
        'publish-2/staging/state/push-2.tsv': [row('new.html', 'my new page  '), row('parts.html', 'my correction')],
        'old/staging/state/push-3.tsv': [
          ['delete', 'withdrawn.html', 'v1', '"before"', 'v2', '-'],
          // Withdrawn by a run that died before it could say so.
          ['# intent', 'delete', 'unreported.html', 'v1', '"before"', '-'],
          // Gone from production too, and put back on staging since: the copy undoes neither.
          ['delete', 'gone-from-both.html', 'v1', '"before"', 'v2', '-'],
          ['delete', 'agreed.html', 'v1', '"before"', 'v2', '-'],
        ],
      },
    });
    expect(res.out).toMatch(/this UNDOES them: 5\n {2}mine\.html\n {2}new\.html\n {2}parts\.html\n {2}unreported\.html\n {2}withdrawn\.html\n(?! )/);
    expect(res.out.indexOf('UNDOES')).toBeLessThan(res.out.indexOf('no terminal to confirm on'));
    expect(syncs(res.awsCalls)).toEqual([]);
  });
});

describe('sync-archive-to-staging.sh: a dry run changes nothing', () => {
  it('previews the staging keys production lacks, never a _gate/ key, and asks nothing', () => {
    // Defect caught: a preview that counted staging's own gate pages as stale
    // would tell the operator the run deletes them.
    const res = run(['--dry-run']);
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('to be removed: 1');
    expect(res.out).toMatch(/^ {2}retired\.html$/m);
    expect(res.out).not.toMatch(/^ {2}_gate\//m);
    expect(res.out).not.toContain('Type APPLY');
    const sync = syncs(res.awsCalls);
    expect(sync).toHaveLength(1);
    expect(sync[0]).toContain('--dryrun');
    expect(invalidations(res.awsCalls)).toEqual([]);
    expect(res.edgeCalls).toEqual([]);
  });

  it('names every key it would copy again, and no key whose content already matches', () => {
    // Defect caught: a preview showing only what the sync itself would copy says
    // nothing about the pages edited on staging that the run will overwrite.
    const res = run(['--dry-run'], EDITED_ON_STAGING);
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(/different content, to be copied again: 4$/m);
    for (const name of ['index.html', 'edited.html', 'edited-no-checksum.html', 'video/edited.mp4']) {
      expect(res.out.split('\n'), name).toContain(`  ${name}`);
    }
    expect(res.out.split('\n')).not.toContain('  video/other-parts.mp4');
    expect(copiedAgain(res.awsCalls)).toEqual([]);
    expect(res.staging['edited.html'].body).toBe('staging wrote');
    expect(res.prodUnchanged).toBe(true);
  });
});

/**
 * Staging edited after its last copy, so no key here is one the sync takes: a
 * page and a video changed to the same size, a page changed where S3 stores no
 * checksum, and a video holding production's content written in other parts, as
 * a single upload of it on production and a copy of it in parts are.
 */
const EDITED_ON_STAGING: RunOpts = {
  prodObjects: {
    'edited.html': { Size: 13, body: 'production ok' },
    'edited-no-checksum.html': { Size: 13, body: 'production ok', checksum: 'none' },
    'video/edited.mp4': { Size: 20 * MB, body: 'production film', partSize: 8 * MB },
    'video/other-parts.mp4': { Size: 20 * MB, body: 'one film' },
  },
  stagingObjects: {
    'edited.html': { Size: 13, body: 'staging wrote', modified: 5 },
    'edited-no-checksum.html': { Size: 13, body: 'staging wrote', modified: 5, checksum: 'none' },
    'video/edited.mp4': { Size: 20 * MB, body: 'staging film', partSize: 8 * MB, modified: 5 },
    'video/other-parts.mp4': { Size: 20 * MB, body: 'one film', partSize: 8 * MB, modified: 5 },
  },
};

describe.skipIf(!HAS_PTY_DRIVER)('sync-archive-to-staging.sh: an applied run, driven end to end', () => {
  it('copies production over staging inside S3, proves they match, invalidates staging once and runs the edge proof', () => {
    const res = run([], { typed: 'APPLY\n' });
    expect(res.status, res.out).toBe(0);
    for (const seam of ['the AWS CLI', 'Terraform', 'the edge proof']) {
      expect(res.out, seam).toContain(`NOTE: using a stand-in for ${seam}`);
    }
    const sync = syncs(res.awsCalls);
    expect(sync).toHaveLength(1);
    // Source first and destination second, both s3:// so the copy is
    // server-side; the reverse order would overwrite production from staging.
    expect(sync[0].startsWith(`s3 sync s3://${PROD}/ s3://${STAGING}/ `)).toBe(true);
    // Without --delete staging would keep pages production retired; without the
    // exclusion it would take production's gate pages, which point members at
    // production's platform.
    expect(sync[0]).toContain('--delete');
    expect(sync[0]).toContain('--exclude _gate/*');
    expect(sync[0]).toContain('--copy-props metadata-directive');
    expect(invalidations(res.awsCalls)).toEqual([
      `cloudfront create-invalidation --distribution-id ${STAGING_DIST} --paths /* --query Invalidation.Id --output text`,
    ]);
    expect(res.edgeCalls).toEqual([`--target staging --signing-key ${res.key}`]);
    // Staging's own gate pages survived; production's never replaced them.
    expect(res.stagingListing.filter((l) => l.includes(' _gate/'))).toEqual(GATES);
  });

  it('copies again what the sync skips because staging edited it to the same size, and nothing already equal', () => {
    // Defect caught: a page edited on staging to the same size is skipped by the
    // sync and equal by size, so the run reports production's copy while staging
    // keeps its own. The film in other parts is the opposite mistake: a
    // different ETag taken for different content fails or recopies it for ever.
    const res = run([], { typed: 'APPLY\n', ...EDITED_ON_STAGING });
    expect(res.status, res.out).toBe(0);
    expect(copiedAgain(res.awsCalls).sort()).toEqual(['edited-no-checksum.html', 'edited.html', 'video/edited.mp4']);
    expect(res.staging['edited.html'].body).toBe('production ok');
    expect(res.staging['edited-no-checksum.html'].body).toBe('production ok');
    expect(res.staging['video/edited.mp4'].body).toBe('production film');
    expect(res.prodUnchanged).toBe(true);
    expect(res.stagingListing.filter((l) => l.includes(' _gate/'))).toEqual(GATES);
    expect(invalidations(res.awsCalls)).toHaveLength(1);
  });

  it('copies a key again by its literal name, whatever characters it holds', () => {
    // Defect caught: a key read back changed, or treated as a pattern, copies
    // the wrong object or none and leaves the edited page in place.
    const names = ['a page/[1]*?.html', 'back\\slash\\nine.html', 'caf\u00e9 100%.html', 'tab\there.html', "it's $HOME.html"];
    const of = (body: string, modified: number) => Object.fromEntries(names.map((n) => [n, { Size: 13, body, modified }]));
    const res = run([], { typed: 'APPLY\n', prodObjects: of('production ok', 0), stagingObjects: of('staging wrote', 5) });
    expect(res.status, res.out).toBe(0);
    expect(copiedAgain(res.awsCalls).sort()).toEqual([...names].sort());
    for (const name of names) expect(res.staging[name].body, name).toBe('production ok');
  });

  it('copies an object S3 holds nothing comparable for, names it as not proved and ends pending', () => {
    // Defect caught: an object that cannot be compared counted among the equal
    // ones, so an edit to it is reported as production's; or refused, so staging
    // can never be refreshed again.
    const film = { Size: 20 * MB, partSize: 5 * MB, checksum: 'composite' as const };
    const res = run([], {
      typed: 'APPLY\n',
      prodObjects: { 'video/old.mp4': { ...film, body: 'production film' } },
      stagingObjects: { 'video/old.mp4': { ...film, body: 'staging film', modified: 5 } },
    });
    expect(res.status, res.out).toBe(3);
    expect(copiedAgain(res.awsCalls)).toEqual(['video/old.mp4']);
    expect(res.staging['video/old.mp4'].body).toBe('production film');
    expect(res.out).toMatch(/the content of 1 object\(s\).*video\/old\.mp4/);
    expect(res.out).toContain('2 of those 3 objects hold');
    expect(res.out).not.toContain('now holds production');
    expect(invalidations(res.awsCalls)).toHaveLength(1);
    expect(res.edgeCalls).toHaveLength(1);
  });

  it('withholds the invalidation when a key still holds other content after it was copied again', () => {
    // Defect caught: the copy taken as its own proof, when production was
    // edited meanwhile or the copy did not land.
    const res = run([], { typed: 'APPLY\n', ...EDITED_ON_STAGING, copyChangesNothing: true });
    expect(res.status).toBe(1);
    expect(res.out).toContain('3 key(s) hold different content');
    expect(invalidations(res.awsCalls)).toEqual([]);
    expect(res.edgeCalls).toEqual([]);
  });

  it('withholds the invalidation when copying a key again fails', () => {
    const res = run([], { typed: 'APPLY\n', ...EDITED_ON_STAGING, copyFails: true });
    expect(res.status).toBe(1);
    expect(res.out).toContain('copying again exited 1');
    expect(res.out).toContain('SlowDown');
    expect(invalidations(res.awsCalls)).toEqual([]);
  });

  it('stops before anything is copied when a checksum it needs cannot be read', () => {
    // Defect caught: a refused read taken for "no checksum stored", or for a match.
    const res = run([], { typed: 'APPLY\n', ...EDITED_ON_STAGING, checksumRefused: [`${STAGING}/video/other-parts.mp4`] });
    expect(res.status).toBe(1);
    expect(res.out).toContain('could not read video/other-parts.mp4 on the staging side');
    expect(res.out).toContain('Forbidden');
    expect(syncs(res.awsCalls)).toEqual([]);
  });

  it('refuses an applied run when production lists nothing, leaving staging as it was', () => {
    const res = run([], { typed: 'APPLY\n', unlisted: ALL_PRODUCTION });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('has no landing page');
    expect(res.out).toContain('nothing was copied');
    expect(syncs(res.awsCalls)).toEqual([]);
    expect(res.stagingListing).toEqual(STAGING_LISTING);
  });

  it('refuses when production lists pages but no landing page row', () => {
    // Defect caught: a count above zero taken as enough, so a truncated or
    // mis-parsed listing without the landing page still replaces staging.
    const res = run([], { typed: 'APPLY\n', unlisted: [`${PROD}/index.html`] });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('has no landing page');
    expect(syncs(res.awsCalls)).toEqual([]);
  });

  it('waits for the invalidation to complete before the edge proof reads the edge', () => {
    // Defect caught: an edge proof run while the invalidation is still in
    // progress reads what staging served before, failing a good sync or passing
    // on stale content.
    const res = run([], { typed: 'APPLY\n' });
    expect(res.status, res.out).toBe(0);
    const waitAt = res.order.indexOf(
      `aws cloudfront wait invalidation-completed --distribution-id ${STAGING_DIST} --id I-STUBINVALIDATION`,
    );
    const edgeAt = res.order.findIndex((l) => l.startsWith('edge '));
    expect(waitAt, res.order.join('\n')).toBeGreaterThan(-1);
    expect(edgeAt).toBeGreaterThan(waitAt);
  });

  it('fails without the edge proof when the invalidation does not complete, naming it', () => {
    const res = run([], { typed: 'APPLY\n', invalidationWaitStatus: 255 });
    expect(res.status).toBe(1);
    expect(res.out).toContain('I-STUBINVALIDATION');
    expect(res.out).toContain('Max attempts exceeded');
    expect(res.edgeCalls).toEqual([]);
  });

  it('fails without the edge proof when the invalidation cannot be created', () => {
    const res = run([], { typed: 'APPLY\n', invalidationFails: true });
    expect(res.status).toBe(1);
    expect(res.out).toContain('AccessDenied');
    expect(res.edgeCalls).toEqual([]);
  });

  it('runs nothing when the operator types anything but APPLY', () => {
    const res = run([], { typed: 'yes\n' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('Not confirmed');
    expect(syncs(res.awsCalls)).toEqual([]);
  });

  it('withholds the invalidation when staging still differs from production after the sync', () => {
    // Defect caught: a sync that exited 0 taken as proof, so the edge goes on
    // to serve a capture production does not hold.
    const res = run([], { typed: 'APPLY\n', syncChangesNothing: true });
    expect(res.status).toBe(1);
    expect(res.out).toContain('does not match production');
    expect(res.out).toContain('NOT invalidating');
    expect(invalidations(res.awsCalls)).toEqual([]);
    expect(res.edgeCalls).toEqual([]);
  });

  it('withholds the invalidation when the sync exits non-zero, even though keys and sizes then match', () => {
    // Defect caught: the comparison reads keys and sizes only, so a copy the CLI
    // reported failed (a same-size page or its content type left stale) would
    // pass it, and staging's edge would be invalidated onto a capture the
    // operator was never told is incomplete.
    const res = run([], { typed: 'APPLY\n', syncFails: true });
    expect(res.status).toBe(1);
    expect(res.out).toContain('the sync exited 1');
    expect(res.out).toContain('AccessDenied');
    expect(invalidations(res.awsCalls)).toEqual([]);
    expect(res.edgeCalls).toEqual([]);
  });

  it.each([['_gate/denied.html'], ['_gate/not-found.html']])("withholds the invalidation when staging's gate page %s is gone after the sync", (gate) => {
    const res = run([], { typed: 'APPLY\n', missing: [`${STAGING}/${gate}`] });
    expect(res.status).toBe(1);
    expect(res.out).toContain(`gate page is missing after the sync: ${gate}`);
    expect(invalidations(res.awsCalls)).toEqual([]);
  });

  it('fails the run when the staging edge proof fails', () => {
    const res = run([], { typed: 'APPLY\n', edgeStatus: 1 });
    expect(res.status).toBe(1);
    expect(res.out).toContain('edge proof failed');
  });
});
