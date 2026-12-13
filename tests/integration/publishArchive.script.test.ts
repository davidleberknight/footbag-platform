/**
 * Integration tests for scripts/publish-archive.sh.
 *
 * The publisher is the single repeatable way the legacy mirror becomes the
 * members-only archive. Its post-publish checks decide whether the CDN is
 * invalidated, which is what makes the bucket's contents public, so the suite
 * drives the whole run against stand-ins rather than reading the script: a
 * fixture mirror in a scratch directory, a stand-in AWS CLI that logs every call
 * and answers listings from a file the case writes, a stand-in Terraform, and
 * stand-ins for the mirror verifier and the edge proof. Nothing real is reached
 * or mutated.
 *
 * The stand-in listing is in the plain `aws s3 ls --recursive` line shape (date,
 * time, size, key), modelled on the example output in the AWS CLI reference for
 * `s3 ls`, not captured from a live run. The script reads the key as the fourth
 * whitespace field; the happy-path case shows a listing in that shape parses to
 * the keys it names, so a parser that matched nothing would fail there.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { createScratchDir } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = 'scripts/publish-archive.sh';
const VERIFY_MIRROR = path.join(REPO_ROOT, 'legacy_data', 'legacy_mirror', 'verify_mirror.sh');

/** A session with no controlling terminal, as a scheduled job or agent has. */
const SETSID = requireToolInCI('setsid', '--version');

const MANIFESTS = ['sitemap.txt', 'redirect_map.json', 'skipped_videos.json', 'skipped_videos_summary.txt'];

let root: string;
let mirror: string;
let stubKey: string;
let caseCount = 0;

function writeExec(file: string, body: string) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

beforeAll(() => {
  root = createScratchDir('publish-archive');
  // The signing key's readability is checked before anything else; no case
  // here reaches the real edge proof, so any readable file stands in.
  stubKey = path.join(root, 'archive-signing-key-staging.pem');
  fs.writeFileSync(stubKey, 'not a key; the edge proof is a stand-in here\n', { mode: 0o600 });

  // A complete mirror root: the www subtree plus the four crawl manifests.
  mirror = path.join(root, 'mirror');
  const www = path.join(mirror, 'www.footbag.org');
  fs.mkdirSync(www, { recursive: true });
  for (const m of MANIFESTS) fs.writeFileSync(path.join(mirror, m), 'manifest\n');
  fs.writeFileSync(path.join(mirror, 'transient_failures.txt'), transientList([]));
  fs.writeFileSync(path.join(www, 'index.html'), '<html><head><meta charset="utf-8"></head><body>archive</body></html>\n');
  fs.writeFileSync(path.join(www, 'photo.jpg'), 'jpeg bytes');
  fs.writeFileSync(path.join(www, 'photo.jpg.sanitized'), '');
});

/**
 * The crawler's transient-failures manifest, in the shape its writer emits
 * (create_mirror_footbag_org.py save_transient_failures): comment lines, a
 * blank line, then one URL per line.
 */
const CRAWL_GENERATED = '2026-11-18T22:32:44.880089';
function transientList(urls: string[]): string {
  return [
    '# URLs whose last fetch attempt exhausted its retries on a transient failure',
    '# (503, timeout, DNS). Each is marked visited, so nothing will re-read it',
    '# until a revisit pass; an empty list is the completeness proof for a crawl.',
    `# Generated: ${CRAWL_GENERATED}`,
    `# Total: ${urls.length}`,
    '',
    ...urls,
  ].join('\n') + '\n';
}

/** A copy of the fixture mirror whose transient list is `content`, or absent when null. */
function mirrorWithTransient(content: string | null): string {
  const copy = path.join(root, `mirror-${++caseCount}`);
  fs.cpSync(mirror, copy, { recursive: true, preserveTimestamps: true });
  const file = path.join(copy, 'transient_failures.txt');
  if (content === null) fs.rmSync(file);
  else fs.writeFileSync(file, content);
  return copy;
}

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

interface RunOpts {
  /** Lines the stand-in returns for every `s3 ls`. */
  listing?: string[];
  /** Extra environment for the run. */
  env?: Record<string, string>;
  /** Run with no controlling terminal. */
  noTerminal?: boolean;
  /** Replace the stand-in mirror verifier. */
  treeVerifier?: string;
  /** The first `s3 ls` (the listing before the sync) fails with this message. */
  firstListingFails?: string;
  /** What the stand-in sync prints, and the status it exits with. */
  sync?: { lines: string[]; status: number };
  /** `s3api head-object` fails with this message. */
  headObjectFails?: string;
  /** A directory put at the front of PATH, for a stand-in system tool. */
  pathFront?: string;
  /** Lines of bash the stand-in edge proof runs after logging its call. */
  edgeBody?: string[];
  /** What the archive-source parameter reads; "crawl" unless a case says otherwise. */
  archiveSource?: string;
  /** `ssm get-parameter` fails with this message instead of answering. */
  archiveSourceFails?: string;
  /** `cloudfront create-invalidation` fails with this message. */
  invalidationFails?: string;
  /** The second `s3 ls` (the reconciliation listing after the sync) fails with this message. */
  reconcileListingFails?: string;
  /** `s3 rm` fails with this message. */
  rmFails?: string;
  /** What the archive-source parameter reads on each successive call; the last repeats. */
  archiveSourceSequence?: string[];
  /** `s3 cp` fails with this message. */
  cpFails?: string;
  /** `cloudfront wait invalidation-completed` exits with this status. */
  invalidationWaitStatus?: number;
  /** Run the publisher from this scratch copy of the repository rather than the real one. */
  repo?: string;
}

/** How the aws CLI reports a failed call on stderr. */
const awsFailure = (code: string, op: string) =>
  `An error occurred (${code}) when calling the ${op} operation: stub`;

/**
 * One isolated case directory: its own stand-ins and call log, so cases cannot
 * read each other's calls.
 */
function runPublish(args: string[], opts: RunOpts = {}) {
  const dir = path.join(root, `case-${++caseCount}`);
  fs.mkdirSync(dir);
  const calls = path.join(dir, 'aws-calls.log');
  const edgeCalls = path.join(dir, 'edge-calls.log');
  // Both stand-ins also append here, so a case can read which one ran first.
  const order = path.join(dir, 'order.log');
  const listing = path.join(dir, 'listing.txt');
  fs.writeFileSync(listing, (opts.listing ?? []).map((l) => `${l}\n`).join(''));

  const aws = path.join(dir, 'aws');
  writeExec(aws, [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$STUB_AWS_CALLS"',
    'printf "aws %s\\n" "$*" >> "$STUB_ORDER"',
    'case "$1 $2" in',
    opts.firstListingFails
      ? `  "s3 ls") if [[ ! -e "${dir}/listed-once" ]]; then : > "${dir}/listed-once"; echo ${JSON.stringify(opts.firstListingFails)} >&2; exit 1; fi; cat "$STUB_LISTING" ;;`
      : opts.reconcileListingFails
        ? `  "s3 ls") echo x >> "${dir}/listings"; if [[ "$(wc -l < "${dir}/listings")" == 2 ]]; then echo ${JSON.stringify(opts.reconcileListingFails)} >&2; exit 1; fi; cat "$STUB_LISTING" ;;`
        : '  "s3 ls") cat "$STUB_LISTING" ;;',
    opts.sync
      ? `  "s3 sync") printf '%s\\n' ${opts.sync.lines.map((l) => JSON.stringify(l)).join(' ')}; exit ${opts.sync.status} ;;`
      : '  "s3 sync") ;;',
    opts.headObjectFails
      ? `  "s3api head-object") echo ${JSON.stringify(opts.headObjectFails)} >&2; exit 254 ;;`
      : '  "s3api head-object") ;;',
    opts.archiveSourceFails
      ? `  "ssm get-parameter") echo ${JSON.stringify(opts.archiveSourceFails)} >&2; exit 254 ;;`
      : opts.archiveSourceSequence
        ? `  "ssm get-parameter") echo x >> "${dir}/source-reads"; n="$(wc -l < "${dir}/source-reads")"; ` +
          `vals=(${opts.archiveSourceSequence.map((v) => JSON.stringify(v)).join(' ')}); ` +
          'i=$(( n <= ${#vals[@]} ? n - 1 : ${#vals[@]} - 1 )); echo "${vals[$i]}" ;;'
        : `  "ssm get-parameter") echo ${JSON.stringify(opts.archiveSource ?? 'crawl')} ;;`,
    opts.rmFails
      ? `  "s3 rm") echo ${JSON.stringify(opts.rmFails)} >&2; exit 1 ;;`
      : '  "s3 rm") ;;',
    opts.cpFails
      ? `  "s3 cp") echo ${JSON.stringify(opts.cpFails)} >&2; exit 1 ;;`
      : `  "s3 cp") cat "$3" > "${dir}/uploaded-identity.txt" ;;`,
    opts.invalidationFails
      ? `  "cloudfront create-invalidation") echo ${JSON.stringify(opts.invalidationFails)} >&2; exit 254 ;;`
      : '  "cloudfront create-invalidation") echo I-STUBINVALIDATION ;;',
    `  "cloudfront wait") [[ "$3" == invalidation-completed ]] || exit 64; s=${opts.invalidationWaitStatus ?? 0}; ` +
      '[[ $s == 0 ]] || echo "Waiter InvalidationCompleted failed: Max attempts exceeded" >&2; exit $s ;;',
    '  *) echo "unexpected aws invocation: $*" >&2; exit 64 ;;',
    'esac',
  ].join('\n'));

  const terraform = path.join(dir, 'terraform');
  writeExec(terraform, [
    '#!/usr/bin/env bash',
    'case "${*: -1}" in',
    '  archive_bucket_name) echo footbag-archive-stub ;;',
    '  archive_distribution_id) echo EDISTRIBUTIONSTUB ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));

  // The real verifier's output shape for a passed check: two-space indent,
  // status word, check name.
  const tree = path.join(dir, 'verify-tree');
  writeExec(tree, '#!/usr/bin/env bash\necho "  PASS  no excluded surface survived"\n');

  const edge = path.join(dir, 'verify-edge');
  writeExec(edge, ['#!/usr/bin/env bash', 'printf "%s\\n" "$*" >> "$STUB_EDGE_CALLS"', 'printf "edge %s\\n" "$*" >> "$STUB_ORDER"', ...(opts.edgeBody ?? [])].join('\n') + '\n');

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...awsIdentityStubEnv(dir),
    FOOTBAG_AWS_BIN: aws,
    FOOTBAG_TERRAFORM_BIN: terraform,
    PUBLISH_ARCHIVE_TREE_VERIFIER: opts.treeVerifier ?? tree,
    PUBLISH_ARCHIVE_EDGE_VERIFIER: edge,
    STUB_AWS_CALLS: calls,
    STUB_EDGE_CALLS: edgeCalls,
    STUB_ORDER: order,
    STUB_LISTING: listing,
    ...opts.env,
  };
  if (opts.pathFront) env.PATH = `${opts.pathFront}:${env.PATH}`;
  const script = opts.repo ? path.join(opts.repo, SCRIPT) : SCRIPT;
  const argv = [script, '--signing-key', stubKey, '--mirror-root', mirror, ...args];
  const [command, full] = opts.noTerminal ? ['setsid', ['--wait', 'bash', ...argv]] : ['bash', argv];
  const res = spawnSync(command, full, { cwd: REPO_ROOT, env, encoding: 'utf-8', ...SPAWN_GUARD });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  return { ...res, awsCalls: read(calls), edgeCalls: read(edgeCalls), order: read(order), uploadedIdentity: read(path.join(dir, 'uploaded-identity.txt')) };
}

/**
 * The capture identity of a mirror, worked out here from the files on disk:
 * one "key, size, whole-second modification time" line per file the publish
 * means the bucket to hold (sidecars aside; the fixture holds nothing the
 * exclusion list names), sorted bytewise, then hashed.
 */
function expectedIdentity(mirrorRoot: string): string {
  const www = path.join(mirrorRoot, 'www.footbag.org');
  const lines: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!e.name.endsWith('.sanitized')) {
        const st = fs.statSync(p);
        lines.push(`${path.relative(www, p)}\t${st.size}\t${Math.floor(st.mtimeMs / 1000)}`);
      }
    }
  };
  walk(www);
  lines.sort((a, b) => (Buffer.from(a) < Buffer.from(b) ? -1 : 1));
  return createHash('sha256').update(lines.map((l) => `${l}\n`).join('')).digest('hex');
}

/** `aws s3 ls --recursive` line shape: date, time, size, key. */
const ls = (key: string) => `2026-01-01 00:00:00        123 ${key}`;
const HEALTHY = [ls('_gate/denied.html'), ls('_gate/not-found.html'), ls('index.html'), ls('photo.jpg')];

function invalidated(calls: string[]) {
  return calls.some((c) => c.startsWith('cloudfront create-invalidation'));
}

describe('publish-archive.sh refuses before it can publish the wrong thing', () => {
  function bare(args: string[]) {
    return spawnSync('bash', [SCRIPT, ...args], { cwd: REPO_ROOT, encoding: 'utf-8', ...SPAWN_GUARD });
  }

  it('names no environment by default', () => {
    // Naming the environment is the publish, so there is nothing safe to assume.
    const res = bare([]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--target must be 'staging' or 'production'");
  });

  it('refuses an environment it does not know', () => {
    const res = bare(['--target', 'prod']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--target must be 'staging' or 'production'");
  });

  it('refuses an unreadable signing key before it syncs anything', () => {
    // The key signs the edge proof at the very end of the run. Discovered there,
    // an unreadable one would fail a publish whose bucket is already written and
    // whose cache is already cleared, so the check belongs ahead of the sync.
    const res = runPublish(['--target', 'staging', '--signing-key', path.join(root, 'absent.pem')]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('signing key not readable');
    expect(res.awsCalls).toEqual([]);
  });

  it('refuses a source that is not a mirror root', () => {
    // The sync ships the contents of the www subtree; pointed one level off, it
    // would ship the crawl manifests, and sitemap.txt carries the crawling
    // workstation's filesystem paths.
    const res = runPublish(['--target', 'staging', '--mirror-root', path.join(root, 'nonexistent')]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('www.footbag.org is missing');
    expect(res.awsCalls).toEqual([]);
  });
});

describe('publish-archive.sh: a staging publish, driven end to end', () => {
  it('syncs, verifies the bucket, invalidates once and runs the edge proof', () => {
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY });
    expect(res.status, res.stderr).toBe(0);
    // A run through stand-ins says so, or its output could be taken for proof.
    for (const seam of ['the AWS CLI', 'Terraform', 'the mirror verifier', 'the edge proof']) {
      expect(res.stderr, seam).toContain(`NOTE: using a stand-in for ${seam}`);
    }
    // A size-only comparison never uploads an edit that keeps a file's length, so
    // the archive would keep serving the old page with nothing reported.
    const sync = res.awsCalls.filter((c) => c.startsWith('s3 sync'));
    expect(sync).toHaveLength(1);
    expect(sync[0]).not.toContain('--size-only');
    expect(sync[0]).toContain('--delete');
    expect(sync[0]).toContain('s3://footbag-archive-stub/');
    // The listing parsed to its keys: nothing in a healthy bucket was taken
    // for stale.
    expect(res.awsCalls.filter((c) => c.startsWith('s3 rm'))).toEqual([]);
    expect(res.awsCalls.filter((c) => c.startsWith('cloudfront create-invalidation'))).toEqual([
      'cloudfront create-invalidation --distribution-id EDISTRIBUTIONSTUB --paths /* --query Invalidation.Id --output text',
    ]);
    expect(res.edgeCalls).toEqual([`--target staging --signing-key ${stubKey} --expect-capture ${expectedIdentity(mirror)}`]);
  });

  it('withholds the invalidation when a crawl manifest is still in the bucket after the publish', () => {
    // sitemap.txt carries the crawling workstation's filesystem paths. The stand-in
    // bucket keeps it although the run asked to remove it, which is the outcome
    // the check exists to catch: a removal that was invoked is not one that took.
    // The listing is at the real archive's scale (tens of thousands of keys) with
    // the leak in the middle, the shape that once made a piped `grep -q` close
    // early and the check report nothing.
    const filler = Array.from({ length: 40_000 }, (_, i) => ls(`_gate/filler-${String(i).padStart(5, '0')}.html`));
    const listing = [...HEALTHY, ...filler.slice(0, 20_000), ls('sitemap.txt'), ...filler.slice(20_000)];
    const res = runPublish(['--target', 'staging'], { listing });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('crawl manifest published to the bucket root: sitemap.txt');
    expect(res.stderr).toContain('NOT invalidating');
    expect(invalidated(res.awsCalls)).toBe(false);
    expect(res.edgeCalls).toEqual([]);
  });

  it('withholds the invalidation when a sidecar key is still in the bucket after the publish', () => {
    const res = runPublish(['--target', 'staging'], { listing: [...HEALTHY, ls('photo.jpg.sanitized')] });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('.sanitized sidecar keys present in the bucket');
    expect(invalidated(res.awsCalls)).toBe(false);
    expect(res.edgeCalls).toEqual([]);
  });

  it('refuses before reaching the bucket when the mirror verifier runs without the committee exclusion list', () => {
    // The real verifier, copied into a layout whose private checkout is absent,
    // with a stand-in interpreter. Defect caught: without that list its
    // excluded-surface check reads ok while checking less, and the publish
    // goes ahead.
    const layout = path.join(root, 'verifier-layout');
    const mirrorDir = path.join(layout, 'legacy_data', 'legacy_mirror');
    fs.mkdirSync(path.join(layout, 'legacy_data', 'footbag_venv', 'bin'), { recursive: true });
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.copyFileSync(VERIFY_MIRROR, path.join(mirrorDir, 'verify_mirror.sh'));
    fs.writeFileSync(path.join(mirrorDir, 'member_area_exclusions.txt'), '');
    fs.writeFileSync(path.join(mirrorDir, 'superseded_feature_exclusions.txt'), '');
    writeExec(path.join(layout, 'legacy_data', 'footbag_venv', 'bin', 'python'), '#!/usr/bin/env bash\necho "  PASS  no excluded surface survived"\n');

    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      treeVerifier: path.join(mirrorDir, 'verify_mirror.sh'),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('CRAWL_EXCLUSIONS.txt');
    expect(res.stderr).toContain('the capture did not pass verification');
    expect(res.awsCalls.filter((c) => !c.startsWith('ssm get-parameter'))).toEqual([]);
  });
});

describe('publish-archive.sh: once the bucket is the source of truth, the publish refuses', () => {
  // From the cutover the production bucket holds edits the crawl does not. A
  // publish would overwrite them and its --delete would remove what the edits
  // added, so the run must stop before it touches the bucket.
  function touchedBucket(calls: string[]) {
    return calls.some((c) => c.startsWith('s3 ') || c.startsWith('s3api ') || c.startsWith('cloudfront '));
  }

  it('reads the source of its own environment and publishes while it reads "crawl"', () => {
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, archiveSource: 'crawl' });
    expect(res.status, res.stderr).toBe(0);
    const read = 'ssm get-parameter --name /footbag/staging/archive-source --region us-east-1 --query Parameter.Value --output text';
    expect(res.awsCalls.filter((c) => c.startsWith('ssm get-parameter'))).toEqual([read, read]);
    expect(invalidated(res.awsCalls)).toBe(true);
  });

  for (const target of ['staging', 'production']) {
    it(`refuses a ${target} publish, dry run included, when the source reads "bucket", and names the edit script`, () => {
      const res = runPublish(['--target', target, '--dry-run'], { listing: HEALTHY, archiveSource: 'bucket' });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`/footbag/${target}/archive-source reads 'bucket'`);
      expect(res.stderr).toContain('scripts/archive-edit.sh');
      expect(touchedBucket(res.awsCalls)).toBe(false);
    });
  }

  it('refuses a value that is neither "crawl" nor "bucket", rather than reading it as the crawl', () => {
    // Fail closed: a guard that let anything but "bucket" through would publish
    // over a bucket whose source a typo or a half-written switch had left unclear.
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, archiveSource: 'Crawl' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("reads 'Crawl'");
    expect(touchedBucket(res.awsCalls)).toBe(false);
  });

  it('refuses when the parameter does not exist, since the archive stack declares it', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      archiveSourceFails: awsFailure('ParameterNotFound', 'GetParameter'),
    });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toContain('/footbag/staging/archive-source does not exist');
    expect(touchedBucket(res.awsCalls)).toBe(false);
  });

  it('refuses a failed read with the AWS message, never reading it as absent or as the crawl', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      archiveSourceFails: awsFailure('AccessDeniedException', 'GetParameter'),
    });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/could not read \/footbag\/staging\/archive-source.*AccessDeniedException/);
    expect(touchedBucket(res.awsCalls)).toBe(false);
  });

  it('refuses before the capture verification runs', () => {
    // The verifier parses every page and costs minutes on a full capture; a
    // publish that cannot proceed should say so first.
    const verifierRan = path.join(root, 'verifier-ran-marker');
    const verifier = path.join(root, 'verifier-that-records');
    writeExec(verifier, `#!/usr/bin/env bash\n: > ${JSON.stringify(verifierRan)}\necho "  PASS  no excluded surface survived"\n`);
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, archiveSource: 'bucket', treeVerifier: verifier });
    expect(res.status).toBe(1);
    expect(fs.existsSync(verifierRan)).toBe(false);
  });
});

describe('publish-archive.sh: a capture the crawl did not finish is never published', () => {
  function touchedBucket(calls: string[]) {
    return calls.some((c) => c.startsWith('s3 ') || c.startsWith('s3api ') || c.startsWith('cloudfront '));
  }

  for (const dry of [false, true]) {
    it(`refuses while the crawl still owes a URL a read, naming it${dry ? ', dry run included' : ''}`, () => {
      // Defect caught: a page the crawl never managed to read is missing from the
      // capture, and the publish serves the archive without it, with nothing
      // anywhere saying a page is gone.
      const owed = 'http://www.footbag.org/worlds2011/wp-content/themes/emptiness/img/uusilogo150.png';
      const root2 = mirrorWithTransient(transientList(['http://www.footbag.org/cgi-bin/htsearch', owed]));
      const res = runPublish(['--target', 'staging', '--mirror-root', root2, ...(dry ? ['--dry-run'] : [])], { listing: HEALTHY });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`  ${owed}\n`);
      expect(listed(res.stderr, 'Errors')).toContain('the crawl still owes 1 URL(s) a successful read');
      expect(touchedBucket(res.awsCalls)).toBe(false);
    });
  }

  it('refuses a mirror root with no transient list, since its absence says nothing about what was read', () => {
    // Defect caught: a missing list read as an empty one, so a capture from a
    // crawl that never wrote it publishes as complete.
    const res = runPublish(['--target', 'staging', '--mirror-root', mirrorWithTransient(null)], { listing: HEALTHY });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toContain('transient_failures.txt is missing');
    expect(touchedBucket(res.awsCalls)).toBe(false);
  });

  it('publishes when the list names only the search CGI, which never answers, or nothing at all', () => {
    // Defect caught: a gate that refuses every real crawl, since the legacy
    // search CGI fails on every fetch and so is always on the list. Only that
    // one path is excused: the same path on another host, or a longer path
    // beside it, is still owed.
    for (const urls of [['http://www.footbag.org/cgi-bin/htsearch'], ['http://www.footbag.org/cgi-bin/htsearch?words=kick'], []]) {
      const res = runPublish(['--target', 'staging', '--mirror-root', mirrorWithTransient(transientList(urls))], { listing: HEALTHY });
      expect(res.status, `${urls.join(' ')}: ${res.stderr}`).toBe(0);
      expect(invalidated(res.awsCalls)).toBe(true);
    }
    for (const owed of ['http://footbag.example/cgi-bin/htsearch', 'http://archive.footbag.org/cgi-bin/htsearch',
      'http://www.footbag.org/cgi-bin/htsearch2']) {
      const res = runPublish(['--target', 'staging', '--mirror-root', mirrorWithTransient(transientList([owed]))], { listing: HEALTHY });
      expect(res.status, owed).toBe(1);
      expect(touchedBucket(res.awsCalls), owed).toBe(false);
    }
  });
});

describe('publish-archive.sh: the source is read again just before the sync', () => {
  it('refuses with nothing synced when the source moved to the bucket while the capture was being checked', () => {
    // Defect caught: the source read once, minutes before the sync, so a switch
    // to the bucket made meanwhile is overwritten and its edits deleted by the
    // publish's --delete.
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, archiveSourceSequence: ['crawl', 'bucket'] });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("/footbag/staging/archive-source reads 'bucket'");
    expect(res.awsCalls.filter((c) => c.startsWith('s3 sync') || c.startsWith('s3 rm') || c.startsWith('s3 cp'))).toEqual([]);
    expect(invalidated(res.awsCalls)).toBe(false);
  });

  it('reads it twice on a publish that goes through, the second read after every source gate', () => {
    // Defect caught: a second read placed before the minutes-long capture
    // verification, which leaves the same window open.
    const verifierRan = path.join(root, `verifier-order-${++caseCount}`);
    const verifier = path.join(root, `verifier-order-bin-${caseCount}`);
    writeExec(verifier, `#!/usr/bin/env bash\necho verified >> ${JSON.stringify(verifierRan)}\necho "  PASS  no excluded surface survived"\n`);
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, treeVerifier: verifier, archiveSourceSequence: ['crawl', 'crawl'] });
    expect(res.status, res.stderr).toBe(0);
    const reads = res.awsCalls.map((c, i) => (c.startsWith('ssm get-parameter') ? i : -1)).filter((i) => i >= 0);
    expect(reads).toHaveLength(2);
    const firstBucketCall = res.awsCalls.findIndex((c) => c.startsWith('s3 '));
    expect(reads[1]).toBeLessThan(firstBucketCall);
    expect(fs.existsSync(verifierRan)).toBe(true);
  });
});

describe('publish-archive.sh: the capture it publishes is recorded and proved at the edge', () => {
  it('records the identity after the bucket checks and before the invalidation, and hands it to the edge proof', () => {
    // Defect caught: an edge proof that passes on whatever capture the bucket
    // happens to hold, so a stale capture, or one the cache still serves, reads
    // as published.
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY });
    expect(res.status, res.stderr).toBe(0);
    const sha = expectedIdentity(mirror);
    expect(res.uploadedIdentity).toEqual([`capture ${sha}`, 'files 2', `crawl-generated ${CRAWL_GENERATED}`]);
    const cp = res.awsCalls.findIndex((c) => c.startsWith('s3 cp'));
    expect(res.awsCalls[cp]).toMatch(/ s3:\/\/footbag-archive-stub\/_capture\/identity\.txt /);
    expect(cp).toBeGreaterThan(res.awsCalls.findIndex((c) => c.startsWith('s3 sync')));
    expect(cp).toBeGreaterThan(res.awsCalls.map((c) => c.startsWith('s3 ls')).lastIndexOf(true));
    expect(cp).toBeLessThan(res.awsCalls.findIndex((c) => c.startsWith('cloudfront create-invalidation')));
    expect(res.edgeCalls[0]).toContain(`--expect-capture ${sha}`);
  });

  it('changes the identity when a file of the capture changes', () => {
    // Defect caught: an identity that does not follow the bytes, so a refreshed
    // capture and the stale one it replaced prove as the same thing.
    const changed = mirrorWithTransient(transientList([]));
    fs.appendFileSync(path.join(changed, 'www.footbag.org', 'index.html'), '<!-- revisited -->\n');
    const res = runPublish(['--target', 'staging', '--mirror-root', changed], { listing: HEALTHY });
    expect(res.status, res.stderr).toBe(0);
    expect(expectedIdentity(changed)).not.toBe(expectedIdentity(mirror));
    expect(res.uploadedIdentity[0]).toBe(`capture ${expectedIdentity(changed)}`);

    // A file moved to another directory, bytes and time unchanged, is another
    // key the archive serves, so the identity must change with it.
    const moved = mirrorWithTransient(transientList([]));
    const www = path.join(moved, 'www.footbag.org');
    fs.mkdirSync(path.join(www, 'gallery'));
    for (const name of ['photo.jpg', 'photo.jpg.sanitized']) {
      fs.renameSync(path.join(www, name), path.join(www, 'gallery', name));
    }
    const res2 = runPublish(['--target', 'staging', '--mirror-root', moved], { listing: HEALTHY });
    expect(res2.status, res2.stderr).toBe(0);
    expect(expectedIdentity(moved)).not.toBe(expectedIdentity(mirror));
    expect(res2.uploadedIdentity[0]).toBe(`capture ${expectedIdentity(moved)}`);
  });

  it('never removes the identity record as a stale key, and keeps it out of the sync', () => {
    // Defect caught: the record deleted by the publish's own reconciliation or
    // --delete, so the edge proof always finds it missing.
    const res = runPublish(['--target', 'staging'], { listing: [...HEALTHY, ls('_capture/identity.txt')] });
    expect(res.status, res.stderr).toBe(0);
    expect(res.awsCalls.filter((c) => c.startsWith('s3 rm'))).toEqual([]);
    expect(res.awsCalls.find((c) => c.startsWith('s3 sync'))).toContain('--exclude _capture/*');
  });

  it('withholds the invalidation when the identity cannot be recorded', () => {
    // Defect caught: an invalidation over a bucket whose record names the
    // previous capture, so the edge proof fails a good publish or, worse,
    // passes a stale one.
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, cpFails: awsFailure('AccessDenied', 'PutObject') });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/capture identity could not be recorded.*NOT invalidating/);
    expect(invalidated(res.awsCalls)).toBe(false);
    expect(res.edgeCalls).toEqual([]);
  });

  it('shows the identity a dry run would record, and records nothing', () => {
    const res = runPublish(['--target', 'staging', '--dry-run'], { listing: HEALTHY });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`Capture identity: ${expectedIdentity(mirror)} (2 files, crawl generated ${CRAWL_GENERATED})`);
    expect(res.awsCalls.filter((c) => c.startsWith('s3 cp'))).toEqual([]);
  });
});

describe('publish-archive.sh: production is confirmed by a person at a terminal', () => {
  it.skipIf(!SETSID)('refuses production with no terminal and reaches no bucket, even with the accept flag exported', () => {
    // Replacing what the public archive serves is a production deploy. An exported
    // accept flag is ambient state from whichever shell launched the run, and must
    // not stand in for a typed APPLY.
    const res = runPublish(['--target', 'production'], {
      listing: HEALTHY,
      noTerminal: true,
      env: { ASSUME_YES: 'yes' },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no terminal to confirm on');
    expect(res.stderr).toContain('nothing was uploaded, deleted, or invalidated');
    // The only call before the confirmation is the read of the archive source.
    expect(res.awsCalls.filter((c) => !c.startsWith('ssm get-parameter'))).toEqual([]);
    expect(res.edgeCalls).toEqual([]);
  });

  it.skipIf(!SETSID)('rehearses production with --dry-run without asking, and changes nothing', () => {
    const res = runPublish(['--target', 'production', '--dry-run'], { listing: HEALTHY, noTerminal: true });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('no terminal to confirm on');
    const sync = res.awsCalls.filter((c) => c.startsWith('s3 sync'));
    expect(sync).toHaveLength(1);
    expect(sync[0]).toContain('--dryrun');
    expect(res.awsCalls.filter((c) => c.startsWith('s3 rm'))).toEqual([]);
    expect(invalidated(res.awsCalls)).toBe(false);
  });
});

/** The closing report's list of errors or warnings, so a case asserts what it lists. */
function listed(stderr: string, heading: 'Errors' | 'Warnings'): string {
  const at = stderr.search(new RegExp(`^${heading} \\(\\d+\\):$`, 'm'));
  if (at === -1) return '';
  const rest = stderr.slice(at);
  const end = rest.slice(1).search(/^(Errors|Warnings|Proven:|Not proven:|No errors)/m);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

describe('publish-archive.sh: every problem the run met is in its closing report', () => {
  // Defect caught: a failed listing before the sync is swallowed and reads as
  // an empty bucket, so the dry run's reconciliation preview says nothing is
  // stale when nothing was looked at.
  it('lists a failed listing before the sync as a warning with the AWS message, and still publishes', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      firstListingFails: awsFailure('AccessDenied', 'ListObjectsV2'),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(listed(res.stderr, 'Warnings')).toMatch(/bucket listing before the sync failed.*AccessDenied/);
    expect(invalidated(res.awsCalls)).toBe(true);
  });

  it('does not preview a reconciliation from a listing that failed', () => {
    const res = runPublish(['--target', 'staging', '--dry-run'], {
      listing: HEALTHY,
      firstListingFails: awsFailure('AccessDenied', 'ListObjectsV2'),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).not.toMatch(/Reconciliation: nothing stale/);
    expect(listed(res.stderr, 'Warnings')).toMatch(/AccessDenied/);
  });

  // Defect caught: the terminal shows only the video progress, so a failed
  // upload the sync printed is never seen and the publish goes on to invalidate.
  it('lists a failed upload the sync printed and withholds the invalidation', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      sync: { lines: ['upload failed: ./index.html to s3://footbag-archive-stub/index.html stub-upload-marker'], status: 1 },
    });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/s3 sync: upload failed: .*stub-upload-marker/);
    expect(invalidated(res.awsCalls)).toBe(false);
  });

  it('lists a file the sync skipped with a warning, and still publishes', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      sync: { lines: ['warning: Skipping file ./photo.jpg. File does not exist.'], status: 0 },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(listed(res.stderr, 'Warnings')).toMatch(/s3 sync: warning: Skipping file/);
  });

  // Defect caught: an access denial on the post-publish read is reported as a
  // missing key with the reason thrown away.
  it('names the AWS message when a post-publish key read fails, and withholds the invalidation', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      headObjectFails: awsFailure('403', 'HeadObject'),
    });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/expected key missing after sync: index\.html: .*\(403\)/);
    expect(invalidated(res.awsCalls)).toBe(false);
  });

  // Defect caught: a failed invalidation ends the publish on a bare AWS error,
  // or runs the edge proof against a CDN still serving the old copy, so the
  // operator cannot tell the bucket is already published and a re-run is safe.
  // Defect caught: the bucket listing after the sync fails, the run reads the
  // empty file as a bucket holding nothing stale, and invalidates a CDN in
  // front of keys that should have been removed.
  it('stops at a failed reconciliation listing, naming the stage, and withholds the invalidation', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      reconcileListingFails: awsFailure('AccessDenied', 'ListObjectsV2'),
    });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/stopped at the reconciliation: the bucket could not be listed.*Safe to re-run/);
    expect(res.stdout).not.toMatch(/Reconciliation: nothing stale/);
    expect(invalidated(res.awsCalls)).toBe(false);
    expect(res.edgeCalls).toEqual([]);
  });

  // Defect caught: a stale key the run could not remove stays public, and the
  // run carries on to invalidate as though the bucket held only intended keys.
  it('stops when a stale key cannot be removed, naming it, and withholds the invalidation', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: [...HEALTHY, ls('sitemap.txt')],
      rmFails: awsFailure('AccessDenied', 'DeleteObject'),
    });
    expect(res.status).toBe(1);
    expect(res.awsCalls.filter((c) => c.startsWith('s3 rm'))).toHaveLength(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/stopped at the reconciliation: sitemap\.txt could not be removed.*Safe to re-run/);
    expect(invalidated(res.awsCalls)).toBe(false);
    expect(res.edgeCalls).toEqual([]);
  });

  it('stops at a failed invalidation, naming the stage and that a re-run is safe, and skips the edge proof', () => {
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      invalidationFails: awsFailure('TooManyInvalidationsInProgress', 'CreateInvalidation'),
    });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/stopped at the invalidation: .*Safe to re-run/);
    expect(res.edgeCalls).toEqual([]);
  });

  it('waits for the invalidation to complete before the edge proof reads the edge', () => {
    // Defect caught: an edge proof run while the invalidation is still in
    // progress reads the capture the edge served before, failing a good publish
    // or passing on stale content.
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY });
    expect(res.status, res.stderr).toBe(0);
    const waitAt = res.order.indexOf(
      'aws cloudfront wait invalidation-completed --distribution-id EDISTRIBUTIONSTUB --id I-STUBINVALIDATION',
    );
    const edgeAt = res.order.findIndex((l) => l.startsWith('edge '));
    expect(waitAt, res.order.join('\n')).toBeGreaterThan(-1);
    expect(edgeAt).toBeGreaterThan(waitAt);
  });

  it('stops when the invalidation does not complete, naming it, and skips the edge proof', () => {
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, invalidationWaitStatus: 255 });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/I-STUBINVALIDATION.*Max attempts exceeded/);
    expect(res.edgeCalls).toEqual([]);
  });

  // Defect caught: the edge proof's own warnings, such as a probe object it
  // could not remove from the bucket, print in a report of their own that
  // scrolls past, and the publish ends saying nothing about them.
  it("lists the edge proof's warnings in the publisher's own closing report", () => {
    const probe = 's3://footbag-archive-stub/edge-proof/index.html';
    const res = runPublish(['--target', 'staging'], {
      listing: HEALTHY,
      edgeBody: [
        `source ${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'lib', 'closing-report.sh'))}`,
        `cr_warn "the probe object ${probe} could not be removed"`,
        'cr_finish',
      ],
    });
    expect(res.status, res.stderr).toBe(0);
    expect(listed(res.stderr, 'Warnings')).toContain(probe);
  });

  // Defect caught: a sanitation check whose grep could not read the tree is
  // read as having found nothing, so the gate passes a capture it never looked at.
  it('refuses before the sync when a sanitation check could not read the tree', () => {
    const bin = path.join(root, 'grep-unreadable-bin');
    fs.mkdirSync(bin, { recursive: true });
    const realGrep = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p))!;
    writeExec(path.join(bin, 'grep'), [
      '#!/usr/bin/env bash',
      'if [[ " $* " == *class=\\"admin\\"* ]]; then echo "grep: page.html: Permission denied" >&2; exit 2; fi',
      `exec ${realGrep} "$@"`,
    ].join('\n'));
    const res = runPublish(['--target', 'staging'], { listing: HEALTHY, pathFront: bin });
    expect(res.status).toBe(1);
    expect(listed(res.stderr, 'Errors')).toMatch(/could not read the tree.*Permission denied/);
    expect(res.awsCalls.filter((c) => c.startsWith('s3 sync'))).toEqual([]);
  });
});

describe('publish-archive.sh: a media file the exclusion list keeps out of the bucket refuses nothing', () => {
  /**
   * A scratch copy of the repository whose exclusion list is `patterns`: the
   * publisher reads its list from beside itself, and the committed list names
   * no media file.
   */
  function repoWithExclusions(patterns: string[]): string {
    const repo = path.join(root, `repo-${++caseCount}`);
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, SCRIPT), path.join(repo, SCRIPT));
    fs.cpSync(path.join(REPO_ROOT, 'scripts', 'lib'), path.join(repo, 'scripts', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scripts', 'archive-publish-exclusions.txt'), patterns.map((p) => `${p}\n`).join(''));
    return repo;
  }

  /** The fixture mirror plus a jpg with no sidecar and an unconverted png. */
  function mirrorWithUnscannedMedia(): string {
    const copy = mirrorWithTransient(transientList([]));
    const www = path.join(copy, 'www.footbag.org');
    fs.mkdirSync(path.join(www, 'withheld'), { recursive: true });
    fs.writeFileSync(path.join(www, 'withheld', 'bare.jpg'), 'never re-encoded');
    fs.writeFileSync(path.join(www, 'withheld', 'leftover.png'), 'never converted');
    return copy;
  }

  // Defect caught: an operator who follows the refusal's own advice and lists
  // the files is refused again, identically, for files the sync would never
  // upload, so the only way left to publish is to delete capture files by hand.
  it('publishes when the unscanned jpg and the unconverted png are both on the list, and keeps them out of the sync', () => {
    const res = runPublish(['--target', 'staging', '--mirror-root', mirrorWithUnscannedMedia()], {
      listing: HEALTHY,
      repo: repoWithExclusions(['withheld/bare.jpg', '*.png']),
    });
    expect(res.status, res.stderr).toBe(0);
    const sync = res.awsCalls.filter((c) => c.startsWith('s3 sync'));
    expect(sync).toHaveLength(1);
    expect(sync[0]).toContain('--exclude withheld/bare.jpg');
    expect(sync[0]).toContain('--exclude *.png');
  });

  // Defect caught: a jpg the list does not name is published as unscanned bytes.
  it('still refuses a jpg with no sidecar that the list does not name', () => {
    const res = runPublish(['--target', 'staging', '--mirror-root', mirrorWithUnscannedMedia()], {
      listing: HEALTHY,
      repo: repoWithExclusions(['*.png']),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('withheld/bare.jpg');
    expect(listed(res.stderr, 'Errors')).toContain('1 media files lack their .sanitized sidecar');
    expect(res.awsCalls.filter((c) => c.startsWith('s3 sync'))).toEqual([]);
  });

  // Defect caught: an unconverted crawler leftover the list does not name is published.
  it('still refuses an unconverted png that the list does not name', () => {
    const res = runPublish(['--target', 'staging', '--mirror-root', mirrorWithUnscannedMedia()], {
      listing: HEALTHY,
      repo: repoWithExclusions(['withheld/bare.jpg']),
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('withheld/leftover.png');
    expect(listed(res.stderr, 'Errors')).toContain('unconverted media extensions on disk (crawler leftovers): 1 file(s)');
    expect(res.awsCalls.filter((c) => c.startsWith('s3 sync'))).toEqual([]);
  });
});
