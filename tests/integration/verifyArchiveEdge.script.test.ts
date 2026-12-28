/**
 * Integration tests for scripts/verify-archive-edge.sh.
 *
 * The edge proof is the only thing that establishes a member can read the
 * archive through the distribution, and that nobody else can: a sync and an
 * invalidation that both report success say nothing about either. It runs at the
 * end of every archive publish, so a proof that cannot fail would wave through a
 * distribution that serves the archive to everyone or to no one.
 *
 * curl, Terraform and the AWS CLI are replaced through the script's named seams;
 * openssl is the real one, signing with a key generated here. The stand-in curl
 * plays the distribution: it reads the cookie header file the script hands it,
 * verifies the signature against the matching public key with openssl, and
 * answers from a table keyed by URL and by whether the request carried no
 * cookie, a valid one or an invalid one. So a case passes only when the script
 * signs a cookie the distribution would accept and corrupts one it would refuse.
 *
 * What the stand-in reads is contracted rather than scraped: curl's
 * `-w '%{http_code}'` prints the bare three-digit status by definition, the
 * cookie header is text the script itself wrote, and the robots check reads one
 * named HTTP response header.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'verify-archive-edge.sh');

const DOMAIN = 'archive.example.test';
const KEY_PAIR_ID = 'KSTUBKEYPAIRID';
const BUCKET = 'footbag-staging-archive-stub';

let dir: string;
let privateKeyPem: string;
let keyPath: string;

/** The distribution as it should behave when content is cookie-gated. */
const CORRECT_TABLE = [
  ['none', `https://${DOMAIN}/_gate/denied.html`, '200', 'the archive is for members'],
  ['none', '*', '403', 'Sign in to read the archive'],
  ['invalid', '*', '403', 'Sign in to read the archive'],
  ['valid', `https://${DOMAIN}/no-such-key-*`, '404', '<title>Not in the archive</title>'],
  ['valid', '*', '200', '<h1>archive</h1>'],
];
const CORRECT_HEADERS =
  'HTTP/2 200\r\ncontent-type: text/html\r\nx-robots-tag: noindex, nofollow\r\n\r\n';

beforeAll(() => {
  dir = createScratchDir('verify-archive-edge');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  keyPath = join(dir, 'archive-signing-key-staging.pem');
  writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });
  writeFileSync(join(dir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));

  const curl = join(dir, 'curl-stub.sh');
  writeFileSync(
    curl,
    [
      '#!/usr/bin/env bash',
      'printf "%s\\x1f" "$@" >> "$STUB_LOG"; printf "\\n" >> "$STUB_LOG"',
      'out=/dev/null; head=0; header=""; url=""',
      'while [[ $# -gt 0 ]]; do',
      '  case "$1" in',
      '    -sSI) head=1; shift ;;',
      '    -sS) shift ;;',
      '    -o) out="$2"; shift 2 ;;',
      '    -w) shift 2 ;;',
      '    -H) header="$2"; shift 2 ;;',
      '    *) url="$1"; shift ;;',
      '  esac',
      'done',
      'if [[ "${STUB_CURL_FAIL:-}" == "$head $url" ]]; then',
      '  [[ "$head" -eq 1 ]] || printf 000',
      '  echo "curl: (6) Could not resolve host: ${url}" >&2; exit 6',
      'fi',
      'if [[ "$head" -eq 1 ]]; then printf "%b" "$(cat "$STUB_HEADERS")"; exit 0; fi',
      'state=none',
      'if [[ -n "$header" ]]; then',
      '  state=invalid',
      '  if [[ "$header" == @* ]]; then',
      '    line="$(cat "${header#@}")"',
      '    pol="$(sed -n "s/.*CloudFront-Policy=\\([^;]*\\).*/\\1/p" <<< "$line")"',
      '    sig="$(sed -n "s/.*CloudFront-Signature=\\([^;]*\\).*/\\1/p" <<< "$line")"',
      '    kp="$(sed -n "s/.*CloudFront-Key-Pair-Id=\\([^;]*\\).*/\\1/p" <<< "$line")"',
      '    printf "%s" "$pol" | tr -- "-_~" "+=/" | base64 -d > "$STUB_DIR/policy.$$" 2>/dev/null',
      '    printf "%s" "$sig" | tr -- "-_~" "+=/" | base64 -d > "$STUB_DIR/sig.$$" 2>/dev/null',
      '    if [[ "$kp" == "$STUB_KEY_PAIR_ID" ]] && openssl dgst -sha1 -verify "$STUB_DIR/public.pem" \\',
      '         -signature "$STUB_DIR/sig.$$" "$STUB_DIR/policy.$$" >/dev/null 2>&1; then',
      '      state=valid',
      '    fi',
      '    rm -f "$STUB_DIR/policy.$$" "$STUB_DIR/sig.$$"',
      '  fi',
      'fi',
      'while IFS=$\'\\t\' read -r s pattern code body; do',
      '  [[ "$s" == "$state" ]] || continue',
      '  # shellcheck disable=SC2053',
      '  [[ "$url" == $pattern ]] || continue',
      '  printf "%s" "$body" > "$out"; printf "%s" "$code"; exit 0',
      'done < "$STUB_TABLE"',
      'printf "no row" > "$out"; printf "000"',
    ].join('\n'),
  );
  chmodSync(curl, 0o755);

  writeFileSync(
    join(dir, 'terraform-stub.sh'),
    [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "${AWS_PROFILE:-}" >> "$STUB_TF_PROFILES"',
      // Terraform is given no profile flag, so a run whose chosen profile never
      // reaches its environment has nothing to read the state with.
      'if [[ -z "${AWS_PROFILE:-}${AWS_ACCESS_KEY_ID:-}" ]]; then',
      "  printf '%s\\n' '╷' '│ Error: No valid credential sources found' '│ ' '│ Please see the S3 backend documentation' '╵' >&2; exit 1",
      'fi',
      // A read the case names fails the way Terraform reports an output it
      // cannot print, so the script's handling of a failed read is exercised.
      'if [[ "${@: -1}" == "${STUB_TF_FAIL:-}" ]]; then echo "Error: Output \\"${@: -1}\\" not found" >&2; exit 1; fi',
      'case "${@: -1}" in',
      `  archive_domain) printf '%s' ${DOMAIN} ;;`,
      `  archive_key_pair_id) printf '%s' ${KEY_PAIR_ID} ;;`,
      `  archive_bucket_name) printf '%s' ${BUCKET} ;;`,
      '  archive_requires_signed_cookies) printf "%s" "${STUB_POSTURE-true}" ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'),
  );
  chmodSync(join(dir, 'terraform-stub.sh'), 0o755);

  // The archive already holds content, so the run never stands up a probe
  // object: the head-object answer is the only AWS call it makes.
  writeFileSync(
    join(dir, 'aws-stub.sh'),
    [
      '#!/usr/bin/env bash',
      'printf "%s\\x1f" "$@" >> "$STUB_LOG"; printf "\\n" >> "$STUB_LOG"',
      '[[ "$1 $2" == "s3api head-object" ]] && exit 0',
      'echo "unexpected aws invocation: $*" >&2; exit 64',
    ].join('\n'),
  );
  chmodSync(join(dir, 'aws-stub.sh'), 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[][];
  /** The AWS_PROFILE each Terraform read ran under. */
  terraformProfiles: string[];
}

/** The message botocore builds for a refused call. */
const awsSaid = (code: string, op: string, message = 'stub') =>
  `An error occurred (${code}) when calling the ${op} operation: ${message}`;

/**
 * How AWS CLI v2 prints a failure: a blank line, then its own prefix. A real
 * line, captured on 2026-11-10 from a head-object on a missing key:
 *   aws: [ERROR]: An error occurred (404) when calling the HeadObject operation: Not Found
 * A HEAD answer has no body, so its code is the bare HTTP status, and a missing
 * key and a missing bucket read the same.
 */
const cliFailure = (said: string) => `\naws: [ERROR]: ${said}`;

/** The pages Terraform places, which are all a newly applied bucket holds. */
const GATE_KEYS = ['_gate/denied.html', '_gate/not-found.html'];

interface Failure {
  stderr: string;
  status: number;
}

interface BucketWorld {
  /** Every key the bucket holds now. */
  keys: string[];
  /** Keys deleted since: a delete marker over the version it hides. */
  deleted?: string[];
  /** Keys deleted so long ago that the lifecycle rule removed the version and left the marker. */
  markers?: string[];
  head?: Failure;
  /** How the listing of versions fails, or the text it prints in place of an answer. */
  list?: Failure | string;
  /** The probe upload; `interrupted` takes the object, then terminates the run. */
  upload?: Failure | 'interrupted';
  removal?: Failure;
  /** The access-log bucket's listing, or its failure and what it printed first. */
  logs?: string[] | (Failure & { printed?: string[] });
  /** The account id the CLI prints, or its failure. */
  account?: Failure | string;
}

/** One word of shell, whatever it holds. */
const shq = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** How many names S3 puts on a page here: the first page of a listing can hold few. */
const PAGE = 2;

/**
 * What `s3api list-object-versions --output json` prints for a bucket, in the
 * shape S3 documents and the CLI's own source builds. Merged over every page, a
 * list nothing filled is left out, while RequestCharged and Prefix are always
 * there, so an empty bucket still prints an object. With `--no-paginate` the CLI
 * prints S3's first page alone, whose IsTruncated says there is more. With
 * `--max-items` it cuts the versions there and leaves a NextToken.
 */
function versionListing(
  world: Pick<BucketWorld, 'keys' | 'deleted' | 'markers'>,
  grouped: boolean,
  cut: 'none' | 'first page' | 'one item',
): string {
  const { keys, deleted = [], markers = [] } = world;
  const all = [...new Set([...keys, ...deleted, ...markers])].sort();
  const nameOf = (key: string) => (grouped && key.includes('/') ? `${key.split('/')[0]}/` : key);
  const names = [...new Set(all.map(nameOf))];
  const shown = cut === 'first page' ? names.slice(0, PAGE) : names;
  const flat = shown.filter((n) => all.includes(n));
  const entry = (Key: string, IsLatest: boolean) =>
    ({ Key, VersionId: `${IsLatest ? 'new' : 'old'}-${Key}`, IsLatest, LastModified: '2030-01-01T00:00:00+00:00' });
  const versions = flat.filter((k) => !markers.includes(k))
    .map((k) => ({ ETag: '"stub"', Size: 512, StorageClass: 'STANDARD', ...entry(k, keys.includes(k)) }));
  const deleteMarkers = flat.filter((k) => !keys.includes(k)).map((k) => entry(k, true));
  const prefixes = shown.filter((n) => !all.includes(n)).map((Prefix) => ({ Prefix }));
  const page = cut === 'first page';
  const over = cut === 'one item' && versions.length > 1;
  return JSON.stringify({
    ...(page ? { IsTruncated: shown.length < names.length, KeyMarker: '', VersionIdMarker: '' } : {}),
    ...(page && shown.length < names.length ? { NextKeyMarker: shown.at(-1) } : {}),
    ...(versions.length ? { Versions: over ? versions.slice(0, 1) : versions } : {}),
    ...(deleteMarkers.length ? { DeleteMarkers: deleteMarkers } : {}),
    ...(prefixes.length ? { CommonPrefixes: prefixes } : {}),
    RequestCharged: null,
    Prefix: '',
    ...(over ? { NextToken: 'stub-token' } : {}),
  }, null, 4);
}

/**
 * An AWS stand-in for one archive bucket and the access-log bucket beside it.
 * Each is listed under its own name, so a listing of the wrong one answers for
 * the wrong one.
 */
function bucketAws(caseDir: string, world: BucketWorld): string {
  const path = join(caseDir, 'aws-bucket.sh');
  const fail = (f: Failure) => `printf '%s\\n' ${shq(f.stderr)} >&2; exit ${f.status}`;
  const buckets: [string, BucketWorld][] = [[BUCKET, world], [`${BUCKET}-logs`, { keys: [] }]];
  for (const [name, held] of buckets) {
    for (const grouped of [true, false]) {
      for (const cut of ['none', 'first page', 'one item'] as const) {
        writeFileSync(join(caseDir, `${name}.${grouped}.${cut}.json`), `${versionListing(held, grouped, cut)}\n`);
      }
    }
  }
  const notFound = { stderr: cliFailure(awsSaid('404', 'HeadObject', 'Not Found')), status: 254 };
  const head = world.head ?? (world.keys.includes('index.html') ? undefined : notFound);
  const logs = world.logs ?? [];
  let listLogs = 'exit 1'; // An empty prefix prints nothing on either stream and exits 1.
  if (!Array.isArray(logs)) {
    // A silent failure prints nothing at all on stderr, not even a line end.
    listLogs = `${(logs.printed ?? []).map((l) => `echo ${shq(l)}; `).join('')}`
      + (logs.stderr ? fail(logs) : `exit ${logs.status}`);
  } else if (logs.length > 0) listLogs = `printf '%s\\n' ${logs.map(shq).join(' ')}; exit 0`;
  let upload = 'exit 0';
  if (world.upload === 'interrupted') upload = 'kill -TERM "$PPID"; exit 0';
  else if (world.upload) upload = fail(world.upload);
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      'printf "%s\\x1f" "$@" >> "$STUB_LOG"; printf "\\n" >> "$STUB_LOG"',
      'case "$1 $2" in',
      `  "s3api head-object") ${head ? fail(head) : 'exit 0'} ;;`,
      '  "s3api list-object-versions")',
      typeof world.list === 'string' ? `    printf '%s' ${shq(world.list)}; exit 0` : '',
      typeof world.list === 'object' ? `    ${fail(world.list)}` : '',
      '    bucket=""; output=""; grouped=false; cut=none; shift 2',
      '    while [[ $# -gt 0 ]]; do case "$1" in',
      '      --bucket) bucket="$2"; shift 2 ;; --output) output="$2"; shift 2 ;;',
      '      --delimiter) [[ "$2" == / ]] && grouped=true; shift 2 ;;',
      '      --no-paginate) cut="first page"; shift ;; --max-items) cut="one item"; shift 2 ;;',
      '      --profile) shift 2 ;; *) echo "unexpected listing argument: $1" >&2; exit 252 ;;',
      '    esac; done',
      '    [[ "$output" == json ]] || { echo "the stand-in answers in JSON alone" >&2; exit 252; }',
      `    cat ${shq(caseDir)}/"$bucket.$grouped.$cut.json"; exit ;;`,
      `  "s3 cp") ${upload} ;;`,
      `  "s3 rm") ${world.removal ? fail(world.removal) : `echo "delete: s3://${BUCKET}/edge-proof/index.html"; exit 0`} ;;`,
      `  "sts get-caller-identity") ${typeof world.account === 'object' ? fail(world.account) : `echo ${shq(world.account ?? '000000000000')}; exit 0`} ;;`,
      `  "s3 ls") ${listLogs} ;;`,
      'esac',
      'echo "unexpected aws invocation: $*" >&2; exit 64',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  return path;
}

/** A bucket holding no content yet, whose probe object is then removed or left. */
function emptyBucket(removal: 'removed' | 'fails'): BucketWorld {
  if (removal === 'removed') return { keys: GATE_KEYS };
  const stderr = `delete failed: s3://${BUCKET}/edge-proof/index.html ${awsSaid('AccessDenied', 'DeleteObject')}`;
  return { keys: GATE_KEYS, removal: { stderr, status: 1 } };
}

/** The closing report's list of errors or warnings, so a case asserts what it lists. */
function listed(stderr: string, heading: 'Errors' | 'Warnings'): string {
  const at = stderr.search(new RegExp(`^${heading} \\(\\d+\\):$`, 'm'));
  if (at === -1) return '';
  const rest = stderr.slice(at);
  const end = rest.slice(1).search(/^(Errors|Warnings|Proven:|Not proven:|No errors)/m);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

function run(
  opts: {
    table?: string[][];
    headers?: string;
    now?: number;
    /** Stand up the probe object, whose removal then succeeds or fails. */
    probe?: 'removed' | 'fails';
    /** What the archive bucket holds and how it answers. */
    bucket?: BucketWorld;
    /** Further arguments. */
    args?: string[];
    /** Variables set over the run's own environment. */
    env?: Record<string, string>;
    /** The one request curl gets no answer to: its URL, and whether it is a HEAD. */
    curlFail?: { url: string; head: boolean };
    /** A caller's report file, as a parent run on the closing-report library exports it. */
    reportTo?: string;
    /** A Terraform output whose read fails. */
    tfFail?: string;
    /** The capture identity the run is told to expect. */
    expectCapture?: string;
    /** Run on a machine with no jq. */
    noJq?: boolean;
  } = {},
): Run {
  const caseDir = createScratchDir('verify-archive-edge-case');
  const log = join(caseDir, 'calls.log');
  const table = join(caseDir, 'table.tsv');
  const headers = join(caseDir, 'headers.txt');
  const tfProfiles = join(caseDir, 'terraform-profiles.log');
  const bucket = opts.bucket ?? (opts.probe ? emptyBucket(opts.probe) : undefined);
  writeFileSync(table, (opts.table ?? CORRECT_TABLE).map((r) => r.join('\t')).join('\n') + '\n');
  writeFileSync(headers, JSON.stringify(opts.headers ?? CORRECT_HEADERS).slice(1, -1));

  let path = process.env.PATH ?? '';
  if (opts.now !== undefined) {
    // The cookie's expiry is the only input to the signature the test does not
    // otherwise own; a stand-in clock fixes it.
    const realDate = spawnSync('bash', ['-c', 'command -v date'], { encoding: 'utf-8', ...SPAWN_GUARD })
      .stdout.trim();
    const clock = join(caseDir, 'date');
    writeFileSync(
      clock,
      `#!/usr/bin/env bash\nif [[ "$*" == "+%s" ]]; then echo ${opts.now}; else exec ${realDate} "$@"; fi\n`,
    );
    chmodSync(clock, 0o755);
    path = `${dirname(clock)}:${path}`;
  }
  if (opts.noJq) {
    // Each directory holding jq is stood in for by links to everything else in it.
    path = path.split(':').map((from, i) => {
      if (!existsSync(join(from, 'jq'))) return from;
      const mirror = join(caseDir, `path-${i}`);
      mkdirSync(mirror);
      for (const tool of readdirSync(from)) if (tool !== 'jq') symlinkSync(join(from, tool), join(mirror, tool));
      return mirror;
    }).join(':');
  }

  const args = [SCRIPT, '--target', 'staging', '--signing-key', keyPath,
    ...(opts.expectCapture ? ['--expect-capture', opts.expectCapture] : []), ...(opts.args ?? [])];
  const res = spawnSync('bash', args, {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: path,
      ...awsIdentityStubEnv(caseDir),
      VERIFY_ARCHIVE_EDGE_CURL_BIN: join(dir, 'curl-stub.sh'),
      VERIFY_ARCHIVE_EDGE_TERRAFORM_BIN: join(dir, 'terraform-stub.sh'),
      VERIFY_ARCHIVE_EDGE_AWS_BIN: bucket ? bucketAws(caseDir, bucket) : join(dir, 'aws-stub.sh'),
      ...(opts.reportTo ? { FOOTBAG_CR_REPORT_TO: opts.reportTo } : {}),
      STUB_DIR: dir,
      STUB_LOG: log,
      STUB_TABLE: table,
      STUB_HEADERS: headers,
      STUB_KEY_PAIR_ID: KEY_PAIR_ID,
      STUB_TF_FAIL: opts.tfFail ?? '',
      STUB_TF_PROFILES: tfProfiles,
      STUB_CURL_FAIL: opts.curlFail ? `${opts.curlFail.head ? 1 : 0} ${opts.curlFail.url}` : '',
      ...opts.env,
    },
    ...SPAWN_GUARD,
  });
  const calls = existsSync(log)
    ? readFileSync(log, 'utf-8')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => l.split('\x1f').slice(0, -1))
    : [];
  const terraformProfiles = existsSync(tfProfiles)
    ? readFileSync(tfProfiles, 'utf-8').split('\n').slice(0, -1)
    : [];
  rmSync(caseDir, { recursive: true, force: true });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', calls, terraformProfiles };
}

describe('verify-archive-edge.sh proves the archive edge or fails', () => {
  it('passes against a distribution that serves members and refuses everyone else', () => {
    // The baseline the refusals below are measured against: a correctly signed
    // cookie is accepted, a corrupted one is refused, and every row passes.
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('EDGE PROOF PASSED');
    expect(r.stdout).not.toContain('FAIL');
    expect(r.stderr).toContain('using a stand-in for curl');
  });

  it('fails, naming the row, when a cookie-less request is served instead of refused', () => {
    // An archive served to anyone without a cookie is the members-only promise
    // broken; the body is the expected one, so only the status can catch it.
    const table = [
      ['none', `https://${DOMAIN}/`, '200', 'Sign in to read the archive'],
      ...CORRECT_TABLE,
    ];
    const r = run({ table });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/FAIL {2}root, no cookies\s+got 200, want 403/);
    expect(r.stderr).toContain('EDGE PROOF FAILED: 1 check(s).');
    // The operator reads the end of the run, so the failure is in its closing
    // report, not only in a row that scrolled past.
    expect(listed(r.stderr, 'Errors')).toContain('EDGE PROOF FAILED: 1 check(s).');
  });

  it('fails the missing-key row when the 404 is not the archive\'s not-found page', () => {
    // A member following a broken archive link would get a bare error, not the
    // page that explains the link and leads back to the site; the status alone
    // cannot catch that, so the row also reads the body.
    const table = [
      ['valid', `https://${DOMAIN}/no-such-key-*`, '404', '<Error><Code>NoSuchKey</Code></Error>'],
      ...CORRECT_TABLE,
    ];
    const r = run({ table });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/FAIL {2}valid cookies, missing key\s+got 404, want 404 \(body did not contain 'Not in the archive'\)/);
  });

  it('stops on a Terraform output it cannot read, listing Terraform\'s own message, and requests nothing', () => {
    // Defect caught: a failed read dropped and reported only as an empty
    // output, so the operator never sees why Terraform could not answer.
    for (const output of ['archive_domain', 'archive_requires_signed_cookies']) {
      const r = run({ tfFail: output });
      expect(r.status, output).not.toBe(0);
      expect(listed(r.stderr, 'Errors'), output).toContain(`could not read the Terraform output ${output}`);
      expect(listed(r.stderr, 'Errors'), output).toContain(`Error: Output "${output}" not found`);
      expect(r.calls, output).toEqual([]);
    }
  });

  it('fails when the gate page does not carry a noindex robots header', () => {
    // Without it, search engines index the gate pages and the archive's
    // existence is advertised to anyone searching.
    const r = run({ headers: 'HTTP/2 200\r\ncontent-type: text/html\r\n\r\n' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL  noindex on gate page');
  });

  it('hands the signed cookie to curl through a header file, never on the command line', () => {
    // The cookie is a bearer credential for the whole archive; on a command line
    // any process reader on the workstation can copy it.
    const r = run();
    const cookieArgs = r.calls.flatMap((c) => c.filter((a, i) => c[i - 1] === '-H'));
    expect(cookieArgs.length).toBeGreaterThan(0);
    for (const arg of cookieArgs) expect(arg.startsWith('@'), `cookie passed inline: ${arg}`).toBe(true);
    for (const call of r.calls) {
      for (const arg of call) expect(arg, `credential in argv: ${call.join(' ')}`).not.toMatch(/CloudFront-(Signature|Policy)=/);
    }
  });

  it('corrupts the signature even when its first two characters are equal', () => {
    // The corrupted-cookie row must present a signature the distribution
    // rejects. A corruption that swaps two characters leaves the signature
    // unchanged whenever they are equal, about one run in sixty-four, and the
    // proof then fails a healthy distribution on that row. The clock is chosen so
    // the signature starts with a repeated character.
    let now = 2_000_000_000;
    let found = false;
    for (let i = 0; i < 10_000 && !found; i += 1) {
      const policy =
        `{"Statement":[{"Resource":"https://${DOMAIN}/*",` +
        `"Condition":{"DateLessThan":{"AWS:EpochTime":${now + 3600}}}}]}`;
      const sig = sign('sha1', Buffer.from(policy), privateKeyPem).toString('base64');
      if (sig[0] === sig[1]) found = true;
      else now += 1;
    }
    expect(found, 'no clock value gave a signature with a repeated first character').toBe(true);
    const r = run({ now });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/PASS {2}corrupted signature/);
  });
});

describe('verify-archive-edge.sh: the capture the distribution serves is the one expected', () => {
  const PUBLISHED = 'a'.repeat(64);
  const STALE = 'b'.repeat(64);
  const IDENTITY_URL = `https://${DOMAIN}/_capture/identity.txt`;
  /** The correct distribution, serving an identity record that names `sha`. */
  const serving = (sha: string, code = '200') => [['valid', IDENTITY_URL, code, `capture ${sha}`], ...CORRECT_TABLE];
  const identityFetches = (r: Run) => r.calls.filter((c) => c.includes(IDENTITY_URL));

  it('passes when the record served through the distribution names the expected capture', () => {
    // The baseline for the refusals below, and proof the record is read with a
    // member's signed cookie: the stand-in serves it only to a valid one.
    const r = run({ table: serving(PUBLISHED), expectCapture: PUBLISHED });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`PASS {2}capture identity\\s+${PUBLISHED}`));
    expect(identityFetches(r)).toHaveLength(1);
  });

  it('fails, naming both, when the distribution serves another capture', () => {
    // Defect caught: a stale capture, or one the cache still serves after a
    // publish, read as the capture just published.
    const r = run({ table: serving(STALE), expectCapture: PUBLISHED });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(new RegExp(`FAIL {2}capture identity\\s+served ${STALE}, want ${PUBLISHED}`));
    expect(listed(r.stderr, 'Errors')).toContain('EDGE PROOF FAILED: 1 check(s).');
  });

  it('fails when the distribution serves no record at all', () => {
    // Defect caught: an absent record taken for a match, so a bucket that was
    // never given one proves as whatever capture the operator expected.
    const r = run({ table: serving(PUBLISHED, '404'), expectCapture: PUBLISHED });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(new RegExp(`FAIL {2}capture identity\\s+served nothing \\(HTTP 404\\), want ${PUBLISHED}`));
  });

  it('says which capture it did not prove when given none to expect, and still proves the rest', () => {
    // Defect caught: a run with no expectation reading as a proof of the
    // capture, when it checked only who may read the archive.
    const r = run({ table: serving(PUBLISHED) });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Not proven:[\s\S]*which capture the archive serves \(no --expect-capture given\)/);
    expect(identityFetches(r)).toEqual([]);
  });
});

describe('verify-archive-edge.sh: a changed page is read as a member reads it', () => {
  const BODY = '<h1>corrected</h1>';
  const FILE_URL = `https://${DOMAIN}/news/a%20b/index.html`;
  const DIR_PAGE = `https://${DOMAIN}/news/a%20b/`;
  const KEY = 'news/a b/index.html';
  /** The fingerprint of a body as the stand-in curl writes it. */
  const etag = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;
  const expecting = (rows: string[][], table: string[][], timeout = '1') => {
    const file = join(dir, 'expected.tsv');
    writeFileSync(file, rows.map((r) => `${r.join('\t')}\n`).join(''));
    return run({ table: [...table, ...CORRECT_TABLE], args: ['--expect-pages', file], env: { VERIFY_ARCHIVE_EDGE_PAGE_TIMEOUT: timeout } });
  };

  it('passes when the file address and its folder address both serve the expected page', () => {
    const r = expecting([[KEY, etag(BODY)]], [['valid', FILE_URL, '200', BODY], ['valid', DIR_PAGE, '200', BODY]], '300');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.calls.filter((c) => c.includes(FILE_URL) || c.includes(DIR_PAGE))).toHaveLength(2);
  });

  it.each([
    ['the file address', [['valid', FILE_URL, '200', 'old'], ['valid', DIR_PAGE, '200', BODY]], FILE_URL],
    ['the folder address', [['valid', FILE_URL, '200', BODY], ['valid', DIR_PAGE, '200', 'old']], DIR_PAGE],
  ])('fails when %s still serves the old page', (_which, table, url) => {
    // Defect caught: a change called live while visitors still get the old page.
    const r = expecting([[KEY, etag(BODY)]], table);
    expect(r.status).toBe(1);
    const failed = r.stdout.split('\n').filter((l) => l.includes('FAIL'));
    expect(failed).toHaveLength(1);
    expect(failed[0].split(/\s+/)).toContain(url);
  });

  it('asks again while the edge still serves the old page, and passes once it serves the new one', () => {
    // Defect caught: a good change called failed because the edge had not dropped the old page yet.
    const slow = join(dir, 'slow');
    mkdirSync(slow, { recursive: true });
    writeFileSync(join(slow, 'curl'), [
      '#!/usr/bin/env bash',
      `if [[ "\${@: -1}" == ${shq(FILE_URL)} && ! -e ${shq(join(slow, 'asked'))} ]]; then`,
      `  touch ${shq(join(slow, 'asked'))}`,
      '  while [[ $# -gt 0 ]]; do if [[ "$1" == -o ]]; then printf old > "$2"; fi; shift; done',
      '  printf 200; exit 0',
      'fi',
      `exec ${shq(join(dir, 'curl-stub.sh'))} "$@"`,
    ].join('\n'), { mode: 0o755 });
    // The wait between two asks is not what this case is about.
    writeFileSync(join(slow, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    const file = join(slow, 'expected.tsv');
    writeFileSync(file, `${KEY}\t${etag(BODY)}\n`);
    const r = run({
      table: [['valid', FILE_URL, '200', BODY], ['valid', DIR_PAGE, '200', BODY], ...CORRECT_TABLE],
      args: ['--expect-pages', file],
      env: {
        VERIFY_ARCHIVE_EDGE_PAGE_TIMEOUT: '300',
        VERIFY_ARCHIVE_EDGE_CURL_BIN: join(slow, 'curl'),
        PATH: `${slow}:${process.env.PATH}`,
      },
    });
    expect(existsSync(join(slow, 'asked'))).toBe(true);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('wants a withdrawn page gone', () => {
    // Defect caught: a withdrawn page still served from the cache.
    const gone = `https://${DOMAIN}/news/old.html`;
    expect(expecting([['news/old.html', 'absent']], [['valid', gone, '404', '<title>Not in the archive</title>']]).status).toBe(0);
    expect(expecting([['news/old.html', 'absent']], [['valid', gone, '200', 'old']]).status).toBe(1);
  });

  it('says a file was not compared when its recorded fingerprint is not one of its content', () => {
    // Defect caught: a large file, whose fingerprint S3 computes another way, failed or passed unread.
    const r = expecting([['news/big.mp4', '"0123456789abcdef0123456789abcdef-3"']], []);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Not proven:[\s\S]*news\/big\.mp4/);
  });

  it('refuses a list it cannot read', () => {
    expect(run({ args: ['--expect-pages', join(dir, 'no-such-list')] }).status).toBe(2);
  });
});

describe('verify-archive-edge.sh: the probe object it stands up is never left behind unreported', () => {
  const PROBE = `s3://${BUCKET}/edge-proof/index.html`;
  const removals = (r: Run) => r.calls.filter((c) => c[0] === 's3' && c[1] === 'rm').map((c) => c[2]);

  // Defect caught: a probe object the run could not remove stays in the archive
  // bucket, served to members as a page of the archive, and the run reports a
  // clean pass, so nobody knows to delete it.
  it('lists a probe object it could not remove as a warning naming it and the AWS message', () => {
    const r = run({ probe: 'fails' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(removals(r)).toEqual([PROBE]);
    const warnings = listed(r.stderr, 'Warnings');
    expect(warnings).toContain(PROBE);
    expect(warnings).toContain('(AccessDenied)');
  });

  // Defect caught: the probe is never removed, or a removal that took is still
  // reported as a leftover.
  it('removes the probe object it stood up, with nothing to list', () => {
    const r = run({ probe: 'removed' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(removals(r)).toEqual([PROBE]);
    expect(listed(r.stderr, 'Warnings')).toBe('');
    expect(r.stderr).not.toContain(PROBE);
  });

  // Defect caught: run by the archive publisher, the leftover probe is printed in
  // a report of its own that scrolls past, and the publisher's closing report,
  // the one the operator reads, says nothing about it.
  it('hands the leftover probe to the report of the run that started it', () => {
    const parent = createScratchDir('verify-archive-edge-parent');
    const reportTo = join(parent, 'nested');
    writeFileSync(reportTo, '');
    try {
      const r = run({ probe: 'fails', reportTo });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const handed = readFileSync(reportTo, 'utf-8');
      expect(handed).toMatch(new RegExp(`^WARN\\tverify-archive-edge\\.sh: .*${PROBE.replace(/[.]/g, '\\.')}`, 'm'));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('verify-archive-edge.sh: only a bucket shown to hold no content is written to', () => {
  const PROBE = `s3://${BUCKET}/edge-proof/index.html`;
  /** Every call that would change a bucket, by command and object. */
  const writes = (r: Run) =>
    r.calls
      .filter((c) => (c[0] === 's3' && c[1] !== 'ls') || (c[0] === 's3api' && !/^(head|list)-/.test(c[1] ?? '')))
      .map((c) => `${c[1]} ${c.find((a) => a.startsWith('s3://')) ?? ''}`);
  const PROBED = [`cp ${PROBE}`, `rm ${PROBE}`];

  it('stands up its probe object in a bucket holding only the gate pages, and fetches it', () => {
    // The case the refusals below are paired with: at first bring-up the same
    // reads let the write through, so a script that refuses everything fails here.
    const r = run({ bucket: { keys: GATE_KEYS } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(writes(r)).toEqual(PROBED);
    expect(r.calls.some((c) => c.includes(`https://${DOMAIN}/edge-proof/index.html`))).toBe(true);
  });

  it('writes nothing to an archive whose landing page is there', () => {
    // Defect caught: a routine check of the live archive changes the archive.
    const r = run({ bucket: { keys: [...GATE_KEYS, 'index.html', 'news/index.html'] } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(writes(r)).toEqual([]);
  });

  it('clears a probe object an earlier run left behind, rather than taking it for content', () => {
    // Defect caught: one failed removal makes every later proof of the same
    // bring-up refuse, with no script to clear it.
    const r = run({ bucket: { keys: [...GATE_KEYS, 'edge-proof/index.html'] } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(writes(r)).toEqual(PROBED);
  });

  it.each<[string, string, number]>([
    ['access is denied', awsSaid('403', 'HeadObject', 'Forbidden'), 254],
    ['the credentials have expired', awsSaid('400', 'HeadObject', 'Bad Request'), 254],
    ['there are no credentials', 'Unable to locate credentials', 253],
    // The address carries a not-found of its own, which is not S3's answer.
    ['AWS cannot be reached', 'Could not connect to the endpoint URL: "https://s3.example.test/(404)/Not Found"', 255],
  ])('stops with the AWS message, writing nothing, when %s', (_why, said, status) => {
    // Defect caught: a failed read taken for an empty archive, so a page is
    // written into the live archive and the run ends as a pass.
    const r = run({ bucket: { keys: GATE_KEYS, head: { stderr: cliFailure(said), status } } });
    expect(writes(r)).toEqual([]);
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain(said);
    expect(r.stdout).not.toContain('EDGE PROOF PASSED');
  });

  it.each([
    ['published pages', 'news/index.html'],
    ['one page at the top level', 'about.html'],
    ['the publish record', '_capture/identity.txt'],
    ['a folder whose name only begins like the gate pages\'', '_gates/index.html'],
    ['a folder whose name only begins like the probe\'s', 'edge-proof2/index.html'],
  ])('stops, writing nothing, when the landing page is missing beside %s', (_what, key) => {
    // Defect caught: an archive that lost its landing page passes on a page the
    // proof wrote itself, and nobody learns that members cannot open it.
    const r = run({ bucket: { keys: [...GATE_KEYS, key] } });
    expect(writes(r)).toEqual([]);
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain('index.html is missing');
  });

  it.each([
    ['the bucket does not exist', awsSaid('NoSuchBucket', 'ListObjectVersions', 'The specified bucket does not exist')],
    ['the listing is refused', awsSaid('AccessDenied', 'ListObjectVersions', 'Access Denied')],
  ])('stops with the AWS message, writing nothing, when the landing page reads as missing and %s', (_why, said) => {
    // Defect caught: a wrong bucket name answers the landing-page read exactly
    // as a missing page does, so only the listing can tell the two apart.
    const r = run({ bucket: { keys: [], list: { stderr: cliFailure(said), status: 254 } } });
    expect(writes(r)).toEqual([]);
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain(said);
  });

  it.each<[string, Partial<BucketWorld>]>([
    ['every page was deleted', { deleted: ['index.html', 'news/index.html'] }],
    ['the deleted pages have aged out, leaving their delete markers', { markers: ['index.html'] }],
    ['only a folder of deleted pages is left', { deleted: ['news/index.html'] }],
  ])('stops, writing nothing and naming the way back, when %s', (_why, history) => {
    // Defect caught: an archive whose pages were all deleted reads as one that
    // never held any, so in the middle of that loss the check writes a page of
    // its own and ends as a pass.
    const r = run({ bucket: { keys: GATE_KEYS, ...history } });
    expect(writes(r)).toEqual([]);
    expect(r.status).toBe(1);
    const errors = listed(r.stderr, 'Errors');
    expect(errors).toContain('index.html is missing');
    expect(errors).toContain('scripts/restore-bucket.sh --target staging --bucket archive');
  });

  it('counts what the archive held beyond the first page of the listing', () => {
    // Defect caught: a listing cut short shows only the gate pages and an old
    // probe, and the archive behind them is taken for an empty bucket.
    const keys = [...GATE_KEYS, 'edge-proof/index.html', 'news/index.html', 'z-about.html', 'z-contact.html'];
    const r = run({ bucket: { keys } });
    expect(writes(r)).toEqual([]);
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(/index\.html is missing.*\b3 top-level names/);
  });

  it.each<[string, BucketWorld]>([
    ['an earlier proof stood up and removed its probe', { keys: GATE_KEYS, deleted: ['edge-proof/index.html'] }],
    ['nothing was ever stored, not even the gate pages', { keys: [] }],
  ])('stands up its probe object where %s', (_what, bucket) => {
    // Defect caught: the proof of a new archive refuses to run a second time,
    // because its own first run left a version behind; or a bucket whose listing
    // names nothing is refused as unreadable.
    const r = run({ bucket });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(writes(r)).toEqual(PROBED);
  });

  it('stops, writing nothing, on a listing that is not a whole answer', () => {
    // Defect caught: output that names no object because it is not a listing, or
    // not all of one, taken for a bucket that holds nothing.
    const empty = '{"RequestCharged": null, "Prefix": ""}';
    const notAnswers = [
      '', 'null', '0', 'None', '[]', '{}', `${empty}\n${empty}`, 'upgrade notice\n{}',
      '{"Versions": "none", "Prefix": ""}', '{"CommonPrefixes": [{}], "Prefix": ""}',
      '{"DeleteMarkers": [null], "Prefix": ""}',
      '{"IsTruncated": true, "CommonPrefixes": [{"Prefix": "_gate/"}], "Prefix": ""}',
      '{"CommonPrefixes": [{"Prefix": "_gate/"}], "Prefix": "", "NextToken": "stub"}',
    ];
    for (const list of notAnswers) {
      const r = run({ bucket: { keys: GATE_KEYS, list } });
      expect(writes(r), list).toEqual([]);
      expect(r.status, list).toBe(1);
      expect(listed(r.stderr, 'Errors'), list).toContain('nothing was written');
    }
    // The answer these are measured against, handed over the same way.
    const whole = run({ bucket: { keys: GATE_KEYS, list: empty } });
    expect(whole.status, whole.stdout + whole.stderr).toBe(0);
    expect(writes(whole)).toEqual(PROBED);
  });

  it('stops, writing nothing, where the listing cannot be counted for want of jq', () => {
    // Defect caught: a missing tool read as an empty bucket, or reported as a
    // fault in the archive.
    const r = run({ noJq: true, bucket: { keys: GATE_KEYS } });
    expect(writes(r)).toEqual([]);
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain('jq is not installed');
  });

  it('gives the AWS message when the probe cannot be stored, and still tries to remove it', () => {
    // Defects caught: a refused upload ends the run with no reason in its report;
    // and an upload whose answer was lost after S3 took the object is left for
    // members to find, because the run believed it had stored nothing.
    const said = `upload failed: probe.html to ${PROBE} ${awsSaid('AccessDenied', 'PutObject')}`;
    const r = run({ bucket: { keys: GATE_KEYS, upload: { stderr: said, status: 1 } } });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain(said);
    expect(writes(r)).toEqual(PROBED);
  });

  it('says only that a probe may be there when neither its upload nor its removal succeeded', () => {
    // Defect caught: the operator is told that an object S3 refused is in the
    // archive, and is sent to delete it.
    const upload = { stderr: `upload failed: probe.html to ${PROBE} ${awsSaid('AccessDenied', 'PutObject')}`, status: 1 };
    const r = run({ bucket: { ...emptyBucket('fails'), upload } });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Warnings')).toContain(`${PROBE} may be in the bucket`);
  });

  it('removes the probe when the run is terminated during its upload', () => {
    // Defect caught: a stop between S3 taking the object and the run noting it
    // leaves a page in the archive that nothing reports.
    const r = run({ bucket: { keys: GATE_KEYS, upload: 'interrupted' } });
    expect(r.status).toBe(143);
    expect(writes(r)).toEqual(PROBED);
  });
});

describe('verify-archive-edge.sh: every tool in the run acts as the one identity', () => {
  const NAMED = ['--profile', 'footbag-operator'];

  it('gives the profile named on the command line to Terraform as well as to the AWS CLI', () => {
    // Defect caught: the documented command stops in a fresh shell, saying the
    // archive stack was never applied, because only the AWS CLI got the profile.
    const r = run({ args: NAMED, env: { AWS_PROFILE: '' } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(new Set(r.terraformProfiles)).toEqual(new Set(['footbag-operator']));
    const heads = r.calls.filter((c) => c[1] === 'head-object');
    expect(heads.map((c) => c[c.indexOf('--profile') + 1])).toEqual(['footbag-operator']);
  });

  it('puts Terraform on the named profile even where the shell exports another', () => {
    // Defect caught: the bucket's name is read as one identity and the bucket
    // itself as another.
    const r = run({ args: NAMED, env: { AWS_PROFILE: 'another-profile' } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(new Set(r.terraformProfiles)).toEqual(new Set(['footbag-operator']));
  });

  it('refuses a named profile beside exported keys, which Terraform would use instead of it', () => {
    // Defect caught: the AWS CLI obeys the profile and Terraform the keys, so one
    // run acts as two identities while naming one.
    const keys = { AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE', AWS_SECRET_ACCESS_KEY: 'stub' };
    const r = run({ args: NAMED, env: { AWS_PROFILE: '', ...keys } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('AWS_ACCESS_KEY_ID');
    expect(r.terraformProfiles).toEqual([]);
    expect(r.calls).toEqual([]);
  });

  it('refuses a profile named as nothing, before any work', () => {
    // Defect caught: a command whose profile variable was unset runs as whatever
    // identity the shell carries, with nothing said.
    const r = run({ args: ['--profile', ''], env: { AWS_PROFILE: 'another-profile' } });
    expect(r.status).toBe(2);
    expect(listed(r.stderr, 'Errors')).toContain('--profile requires an argument');
    expect(r.terraformProfiles).toEqual([]);
    expect(r.calls).toEqual([]);
  });

  it('settles an identity by itself when no profile is named', () => {
    // Defect caught: the runs other scripts start, which name no profile, lose
    // the one supplied for them.
    const r = run({ env: { AWS_PROFILE: '' } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(new Set(r.terraformProfiles)).toEqual(new Set(['footbag-operator']));
  });

  it('reports what Terraform said was wrong, not the edge of the box it draws round it', () => {
    // Defect caught: a credential failure whose report holds one line-drawing
    // character beside advice to apply the archive stack. A default profile is
    // an identity to the shared library, but not to this stand-in Terraform.
    const r = run({ env: { AWS_PROFILE: '', AWS_DEFAULT_PROFILE: 'another-profile' } });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain('Error: No valid credential sources found');
  });
});

describe('verify-archive-edge.sh: a read that failed is never reported as an answer', () => {
  const CONTENT = [...GATE_KEYS, 'index.html'];
  const LOG_LINE = '2030-01-01 00:00:00        512 AWSLogs/000000000000/CloudFront/a.gz';

  it('passes the access-log row when logs are being delivered', () => {
    // Defect caught: a healthy delivery reported as missing.
    const r = run({ args: ['--check-logs'], bucket: { keys: CONTENT, logs: [LOG_LINE, LOG_LINE] } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/PASS {2}access-log delivery\s+2 objects/);
  });

  it('fails the access-log row when nothing has been delivered', () => {
    // Defect caught: a log-bucket policy that silently delivers nothing passes,
    // or its empty listing is reported as a failed read.
    const r = run({ args: ['--check-logs'], bucket: { keys: CONTENT, logs: [] } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/FAIL {2}access-log delivery\s+no objects under AWSLogs\/000000000000\//);
  });

  it.each<[string, Partial<BucketWorld>, string]>([
    ['the log bucket', { logs: { stderr: cliFailure(awsSaid('AccessDenied', 'ListObjectsV2')), status: 254 } }, '(AccessDenied)'],
    ['the account id', { account: { stderr: cliFailure(awsSaid('ExpiredToken', 'GetCallerIdentity')), status: 254 } }, '(ExpiredToken)'],
  ])('fails with the AWS message, not a verdict on delivery, when %s cannot be read', (_what, world, code) => {
    // Defect caught: an access problem sends the operator to a log-bucket policy
    // that is healthy, and what failed is never shown.
    const r = run({ args: ['--check-logs'], bucket: { keys: CONTENT, ...world } });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain(code);
    expect(r.stdout).not.toContain('no objects under');
  });

  it('does not count deliveries from a log listing that failed part way without a word', () => {
    // Defect caught: a listing that broke off is counted as far as it got, and
    // the row passes on a read that failed.
    const logs = { stderr: '', status: 255, printed: [LOG_LINE] };
    const r = run({ args: ['--check-logs'], bucket: { keys: CONTENT, logs } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/FAIL {2}access-log delivery\s+not checked/);
    expect(listed(r.stderr, 'Errors')).toContain(`s3://${BUCKET}-logs could not be listed`);
  });

  it('does not look for logs under an account id that is not one', () => {
    // Defect caught: an answer naming no account makes a prefix nothing is ever
    // delivered to, and the healthy log bucket is reported as broken.
    for (const account of ['None', '', '00000000000', '0000000000000']) {
      const r = run({ args: ['--check-logs'], bucket: { keys: CONTENT, account, logs: [LOG_LINE] } });
      expect(r.status, account).toBe(1);
      expect(r.stdout, account).toMatch(/FAIL {2}access-log delivery\s+not checked/);
      expect(r.calls.filter((c) => c[1] === 'ls'), account).toEqual([]);
    }
  });

  it('takes the cookie posture from true or false alone, and stops on anything else', () => {
    // Defect caught: an answer that is neither is read as an archive meant to be
    // open, so one that serves its pages to everybody passes.
    const open = [['none', `https://${DOMAIN}/_gate/denied.html`, '200', 'the archive is for members'],
      ...CORRECT_TABLE.slice(3), ['none', '*', '200', '<h1>archive</h1>'], ['invalid', '*', '200', '<h1>archive</h1>']];
    for (const posture of ['True', '1', 'null', 'false false']) {
      const r = run({ table: open, env: { STUB_POSTURE: posture } });
      expect(r.status, posture).toBe(1);
      expect(listed(r.stderr, 'Errors'), posture).toContain('archive_requires_signed_cookies');
      expect(r.calls, posture).toEqual([]);
    }
    const declaredOpen = run({ table: open, env: { STUB_POSTURE: 'false' } });
    expect(declaredOpen.status, declaredOpen.stdout + declaredOpen.stderr).toBe(0);
  });

  it.each([
    ['a page', { url: `https://${DOMAIN}/`, head: false }],
    ['the robots header', { url: `https://${DOMAIN}/_gate/denied.html`, head: true }],
  ])('stops with curl\'s own message when the request for %s gets no answer', (_what, curlFail) => {
    // Defect caught: an unreachable distribution reported as a page served
    // without its header, or as a run that stopped for no stated reason.
    const r = run({ curlFail });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toContain('curl: (6) Could not resolve host');
    expect(r.stdout).not.toContain('missing X-Robots-Tag');
  });
});
