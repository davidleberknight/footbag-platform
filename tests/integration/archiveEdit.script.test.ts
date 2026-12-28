/**
 * Integration tests for scripts/archive-edit.sh, the only way the archive
 * bucket changes once it is the source of truth.
 *
 * The push and the rollback decide what they write, and what they report, from
 * what S3 answers to each conditional write, so the suite drives both end to end
 * against a stand-in AWS CLI that keeps a versioned bucket on disk: every write
 * appends a version with its own ETag, a delete appends a delete marker, and a
 * conditional write whose condition fails is refused with S3's 412 error, the
 * way the AWS CLI reference describes --if-match and --if-none-match. The error
 * lines use botocore's "An error occurred (<Code>) when calling the <Op>
 * operation: <message>" shape, modelled on the reference rather than captured;
 * the script reads only the code in parentheses. Terraform, the pinned ffmpeg
 * and the edge proof are stand-ins too. The typed confirmation is answered under
 * a pseudo-terminal; the refusals run with no terminal.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'archive-edit.sh');
const BUCKET = 'footbag-archive-stub';
/**
 * Production's ffmpeg release, from the one version list, without Alpine's
 * package revision: what `ffmpeg -version` reports for the pinned build.
 */
const PINNED_FFMPEG = fs.readFileSync(path.join(REPO_ROOT, 'ops', 'tool-versions.env'), 'utf8')
  .match(/^FFMPEG_VERSION=([0-9.]+)/m)![1];

/**
 * The stand-in AWS CLI. state.json holds the parameter value and, per key, its
 * versions: { v, etag, blob (null for a delete marker), ct }. Every call is
 * appended to calls.log as one JSON array.
 */
const STUB_AWS = String.raw`#!/usr/bin/env python3
import hashlib, json, os, shutil, sys
from urllib.parse import unquote
here = os.environ['STUB_STATE']
state_path = os.path.join(here, 'state.json')
state = json.load(open(state_path))
args = sys.argv[1:]
with open(os.path.join(here, 'calls.log'), 'a') as log:
    log.write(json.dumps(args) + '\n')
def opt(name):
    return args[args.index(name) + 1] if name in args else None
def save():
    json.dump(state, open(state_path, 'w'))
def fail(code, op, msg, status=254):
    sys.stderr.write('An error occurred (%s) when calling the %s operation: %s\n' % (code, op, msg))
    sys.exit(status)
def current(key):
    vs = state['objects'].get(key) or []
    return vs[-1] if vs and vs[-1]['blob'] is not None else None
def add_version(key, src, ct, etag=None):
    state['counter'] += 1
    v = 'v%d' % state['counter']
    blob = os.path.join(here, 'blobs', v)
    shutil.copyfile(src, blob)
    etag = etag or '"%s"' % hashlib.md5(open(blob, 'rb').read()).hexdigest()
    state['objects'].setdefault(key, []).append({'v': v, 'etag': etag, 'blob': blob, 'ct': ct})
    return v, etag
# FAKE_LOSE_ANSWER="<command> <key>": that write lands, then the call fails the
# way a timed-out call whose retry met its own landed write does.
# FAKE_REFUSE="<command> <key>": that write is refused as a precondition
# failure and changes nothing.
def maybe_refuse(op):
    if os.environ.get('FAKE_REFUSE') == '%s %s' % (cmd, key):
        fail('PreconditionFailed', op, 'At least one of the pre-conditions you specified did not hold', 254)
# FAKE_KILL="<command> <key>": that write lands, then the script and this call
# die at once, as they would when the machine loses power.
def script_pids():
    pid, found = os.getppid(), []
    while pid > 1:
        argv = open('/proc/%d/cmdline' % pid, 'rb').read().split(bytes(1))
        if len(argv) > 1 and argv[1].endswith(b'archive-edit.sh'):
            found.append(pid)
        pid = int(open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[1])
    return found
def maybe_kill():
    if os.environ.get('FAKE_KILL') == '%s %s' % (cmd, key):
        for pid in reversed(script_pids()):
            os.kill(pid, 9)
        os._exit(137)
def maybe_lose_answer():
    maybe_kill()
    if os.environ.get('FAKE_LOSE_ANSWER') == '%s %s' % (cmd, key):
        sys.stderr.write('Read timeout on endpoint URL: "https://%s.s3.amazonaws.com/%s"\n' % (opt('--bucket'), key))
        sys.exit(255)
def add_marker(key):
    state['counter'] += 1
    v = 'v%d' % state['counter']
    state['objects'].setdefault(key, []).append({'v': v, 'etag': None, 'blob': None, 'ct': None})
    return v
def conditions(key, op):
    cur = current(key)
    m, n = opt('--if-match'), opt('--if-none-match')
    if m is not None and (cur is None or cur['etag'] != m):
        fail('PreconditionFailed', op, 'At least one of the pre-conditions you specified did not hold', 254)
    if n is not None and cur is not None:
        fail('PreconditionFailed', op, 'At least one of the pre-conditions you specified did not hold', 254)
cmd = ' '.join(args[:2])
key = opt('--key')
if cmd == 'ssm get-parameter':
    if state.get('param') is None:
        fail('ParameterNotFound', 'GetParameter', '')
    print(state['param'])
elif cmd == 's3api list-objects-v2':
    keys = sorted(k for k in state['objects'] if current(k))
    if 'Size' in opt('--query'):
        keys = [[k, os.path.getsize(current(k)['blob']), current(k)['etag']] for k in keys]
    print(json.dumps(keys or None))
elif cmd == 's3api list-object-versions':
    if os.environ.get('FAKE_HISTORY_FAIL'):
        fail('AccessDenied', 'ListObjectVersions', 'Access Denied')
    # Each version's number stands for the time it was written.
    rows = [dict(Key=k, ETag=x['etag'], VersionId=x['v'], LastModified='%08d' % int(x['v'][1:]))
        for k, vs in state['objects'].items() if k.startswith(opt('--prefix')) for x in vs]
    print(json.dumps({'Versions': [r for r in rows if r['ETag']], 'DeleteMarkers': [r for r in rows if not r['ETag']]}))
elif cmd == 's3api get-object':
    cur = current(key)
    wanted = opt('--version-id')
    if wanted is not None:
        cur = next((x for x in state['objects'].get(key, []) if x['v'] == wanted and x['blob']), None)
    if cur is None:
        fail('NoSuchKey', 'GetObject', 'The specified key does not exist.')
    out = [a for a in args[2:] if not a.startswith('--') and a not in (opt('--bucket'), key, opt('--query'), opt('--output'), opt('--if-match'), wanted)][0]
    shutil.copyfile(cur['blob'], out)
    version = 'None' if state.get('unversioned') else cur['v']
    print('%s\t%s\t%d' % (cur['etag'], version, os.path.getsize(cur['blob'])))
elif cmd == 's3api head-object':
    if os.environ.get('FAKE_HEAD_FAIL'):
        fail('AccessDenied', 'HeadObject', 'Forbidden')
    cur = current(key)
    if cur is None:
        fail('404', 'HeadObject', 'Not Found')
    print('%s\t%s' % (cur['v'], cur['etag']))
elif cmd == 's3api put-object':
    conditions(key, 'PutObject')
    v, etag = add_version(key, opt('--body'), opt('--content-type'))
    save()
    maybe_lose_answer()
    print('%s\t%s' % (etag, v))
elif cmd == 's3api delete-object':
    conditions(key, 'DeleteObject')
    v = add_marker(key)
    save()
    maybe_lose_answer()
    print(v)
elif cmd == 's3api copy-object':
    # A copy of a single-part object keeps its ETag, which is its content's MD5.
    conditions(key, 'CopyObject')
    maybe_refuse('CopyObject')
    src_key, version = opt('--copy-source').split('?versionId=')
    src_key = unquote(src_key.split('/', 1)[1])
    src = [x for x in state['objects'][src_key] if x['v'] == version][0]
    v, etag = add_version(key, src['blob'], src['ct'], src['etag'])
    save()
    maybe_lose_answer()
    print(v)
elif cmd == 'cloudfront create-invalidation':
    # FAKE_INVALIDATION_FAIL: the invalidation is refused and nothing is invalidated.
    if os.environ.get('FAKE_INVALIDATION_FAIL'):
        fail('AccessDenied', 'CreateInvalidation', 'User is not authorized to perform cloudfront:CreateInvalidation', 254)
    print('I-STUBINVALIDATION')
else:
    sys.stderr.write('unexpected aws invocation: %s\n' % ' '.join(args))
    sys.exit(64)
`;

let work: string;
let stubState: string;
let bin: string;

function writeExec(file: string, body: string) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function readState() {
  return JSON.parse(fs.readFileSync(path.join(stubState, 'state.json'), 'utf8'));
}
function writeState(s: unknown) {
  fs.writeFileSync(path.join(stubState, 'state.json'), JSON.stringify(s));
}

/** Put a version of a key into the stand-in bucket, as another writer would. */
function seed(key: string, body: string | Buffer, ct = 'text/html') {
  const src = path.join(work, 'seed-src');
  fs.writeFileSync(src, body);
  const s = readState();
  s.counter += 1;
  const v = `v${s.counter}`;
  const blob = path.join(stubState, 'blobs', v);
  fs.copyFileSync(src, blob);
  const etag = `"seed-${v}"`;
  (s.objects[key] ??= []).push({ v, etag, blob, ct });
  writeState(s);
  return v;
}

/** The key's current body in the stand-in bucket, or null when absent. */
function bucketBody(key: string): string | null {
  const vs = readState().objects[key] ?? [];
  const cur = vs[vs.length - 1];
  return cur && cur.blob ? fs.readFileSync(cur.blob, 'utf8') : null;
}
function versions(key: string): Array<{ v: string; blob: string | null; ct: string | null }> {
  return readState().objects[key] ?? [];
}

function calls(): string[][] {
  const f = path.join(stubState, 'calls.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
const callsOf = (op: string) => calls().filter((c) => `${c[0]} ${c[1]}` === op);
const edgeCalls = () => {
  const f = path.join(work, 'edge-calls.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
};
/** What the edge proof was last told each page must serve: an ETag, or absent. */
const expectedPages = () => Object.fromEntries(
  fs.readFileSync(path.join(work, 'expected-pages.tsv'), 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')));
const md5 = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;
const logLines = (name: string) => {
  const f = path.join(work, name);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
};
/** Calls to the pinned still-image runner. */
const ffmpegCalls = () => logLines('ffmpeg-calls.log');
/** Calls the platform's video transcode made to the PATH ffmpeg. */
const videoCalls = () => logLines('video-calls.log');

const PAGE = (body: string) => `<html><head><meta charset="utf-8"></head><body>${body}</body></html>\n`;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')]);

beforeEach(() => {
  work = createScratchDir('archive-edit');
  stubState = path.join(work, 'stub');
  bin = path.join(work, 'bin');
  fs.mkdirSync(path.join(stubState, 'blobs'), { recursive: true });
  fs.mkdirSync(bin);
  writeState({ counter: 0, param: 'bucket', objects: {} });
  writeExec(path.join(bin, 'aws'), STUB_AWS);
  writeExec(path.join(bin, 'terraform'), [
    '#!/usr/bin/env bash',
    'case "${*: -1}" in',
    `  archive_bucket_name) echo ${BUCKET} ;;`,
    '  archive_distribution_id) echo EDISTSTUB ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n') + '\n');
  // The edge proof stand-in logs each call, and fails when FAKE_EDGE_FAIL is set.
  // It keeps the last list of pages it was told to expect.
  writeExec(path.join(bin, 'edge'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(work, 'edge-calls.log'))}`,
    `prev=""; for a in "$@"; do [[ "$prev" == --expect-pages ]] && cp "$a" ${JSON.stringify(path.join(work, 'expected-pages.tsv'))}; prev="$a"; done`,
    '[[ -z "${FAKE_EDGE_FAIL:-}" ]]',
  ].join('\n') + '\n');
  // The ffmpeg the platform's own video transcode finds on the PATH. It answers
  // -version the way ffmpeg does ("ffmpeg version <release> Copyright ...") with
  // FAKE_FFMPEG_VERSION, and otherwise logs its arguments and writes its last
  // argument (the transcode's output) as the input plus a marker.
  fs.mkdirSync(path.join(work, 'pathbin'));
  writeExec(path.join(work, 'pathbin', 'ffmpeg'), [
    '#!/usr/bin/env bash',
    'if [[ "$1" == "-version" ]]; then echo "ffmpeg version ${FAKE_FFMPEG_VERSION} Copyright (c) 2000-2026 the FFmpeg developers"; exit 0; fi',
    `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(work, 'video-calls.log'))}`,
    'in=""; prev=""; for a in "$@"; do [[ "$prev" == -i ]] && in="$a"; prev="$a"; done',
    'out="${*: -1}"',
    'grep -q BADMEDIA "$in" && { echo "Invalid data found when processing input" >&2; exit 1; }',
    '{ cat "$in"; printf "ENCODED"; } > "$out"',
  ].join('\n') + '\n');
  // A push report is named for its second, and a push refuses a name already taken.
  // Each report gets a second of its own here, later than the one before, so two
  // pushes in one case never depend on how fast the machine ran them.
  const reportClock = JSON.stringify(path.join(work, 'report-clock'));
  writeExec(path.join(work, 'pathbin', 'date'), [
    '#!/usr/bin/env bash',
    '[[ "$*" == *%dT%H* ]] || exec /usr/bin/date "$@"',
    `echo tick >> ${reportClock}`,
    `exec /usr/bin/date -u -d "2026-11-01T00:00:00Z + $(wc -l < ${reportClock}) seconds" +%Y%m%dT%H%M%SZ`,
  ].join('\n') + '\n');
  // The pinned still-image runner's interface: "<runner> ffmpeg ARGS". The stand-in copies
  // the input to the output and appends a marker, so a re-encoded file is
  // recognisable, and refuses an input carrying BADMEDIA as ffmpeg would.
  writeExec(path.join(bin, 'ffmpeg'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(work, 'ffmpeg-calls.log'))}`,
    'in=""; prev=""; for a in "$@"; do [[ "$prev" == -i ]] && in="$a"; prev="$a"; done',
    'out="${*: -1}"',
    'grep -q BADMEDIA "$in" && { echo "Invalid data found when processing input" >&2; exit 1; }',
    '{ cat "$in"; printf "ENCODED"; } > "$out"',
  ].join('\n') + '\n');
  seed('_gate/denied.html', PAGE('denied'));
  seed('index.html', PAGE('<a href="news/">news</a>'));
  seed('news/index.html', PAGE('<a href="old.html">old</a><a href="item.html">item</a>'));
  seed('news/item.html', PAGE('item'));
  seed('news/old.html', PAGE('old'));
  seed('news/photo.jpg', JPEG, 'image/jpeg');
  seed('_capture/identity.txt', 'sha256 0123 files 4 generated 2026-11-30T00:00:00Z\n');
});
afterEach(() => removeScratch(work));

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    ...awsIdentityStubEnv(work),
    FOOTBAG_AWS_BIN: path.join(bin, 'aws'),
    FOOTBAG_TERRAFORM_BIN: path.join(bin, 'terraform'),
    ARCHIVE_EDIT_FFMPEG: path.join(bin, 'ffmpeg'),
    ARCHIVE_EDIT_EDGE_VERIFIER: path.join(bin, 'edge'),
    STUB_STATE: stubState,
    FOOTBAG_CR_REPORT_TO: '',
    FAKE_FFMPEG_VERSION: PINNED_FFMPEG,
    PATH: `${path.join(work, 'pathbin')}:${process.env.PATH}`,
    ...extra,
  };
}

/** No terminal attached: the condition of an agent session or a scheduled job. */
function run(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], { cwd: work, env: env(extra), encoding: 'utf-8', input: '', ...SPAWN_GUARD });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** At a terminal, typing `typed`. */
function runAtTerminal(args: string[], typed = 'APPLY\n', extra: Record<string, string> = {}) {
  const inner = ['bash', JSON.stringify(SCRIPT), ...args.map((a) => JSON.stringify(a)), '</dev/null'].join(' ');
  const r = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, { cwd: work, env: env(extra), typed });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

const dest = () => path.join(work, 'edit');
const tree = (key: string) => path.join(dest(), 'tree', key);
const pull = (...extra: string[]) => run(['pull', '--target', 'staging', '--prefix', '', '--dest', dest(), ...extra]);

function writeList(name: string, keys: string[]) {
  const f = path.join(work, name);
  fs.writeFileSync(f, keys.map((k) => `${k}\n`).join(''));
  return f;
}

describe('archive-edit.sh: arguments', () => {
  it('requires a mode, and a target with no default for the modes that reach AWS', () => {
    // Defect caught: a forgotten flag lands an edit on whichever environment a default named.
    expect(run([]).status).toBe(2);
    expect(run(['push', '--dest', dest()]).status).toBe(2);
    expect(run(['push', '--target', 'prod', '--dest', dest()]).status).toBe(2);
    expect(run(['pull', '--target', 'staging', '--prefix', 'a', '--keys', 'f', '--dest', dest()]).status).toBe(2);
    expect(calls()).toEqual([]);
    const ok = pull();
    expect(ok.status, ok.out).toBe(0);
  });

  it('says on stderr that each stand-in is in use', () => {
    // Defect caught: a stubbed run read as proof about the estate.
    const res = pull();
    for (const seam of ['the AWS CLI', 'Terraform', 'the pinned ffmpeg', 'the edge proof']) {
      expect(res.out, seam).toContain(`NOTE: using a stand-in for ${seam}`);
    }
  });

  it('proves the identity a named --profile reaches before touching the bucket', () => {
    // Defect caught: a run naming a profile pulls, pushes or rolls back as
    // whatever that profile happens to reach, and the operator is never told
    // which principal changed the archive.
    const res = pull('--profile', 'footbag-operator');
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('== AWS identity:');
    expect(res.out).toContain('user/footbag-operator');
  });

  it('refuses, reading nothing from the bucket, when the named --profile does not authenticate', () => {
    // Defect caught: a profile whose key was rotated away goes on to call S3,
    // and its failure surfaces as a bucket error rather than as the credential
    // that needs replacing.
    const failing = path.join(work, 'aws-identity-fails.sh');
    writeExec(failing, [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then echo footbag-operator; exit 0; fi',
      'echo "An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation" >&2',
      'exit 254',
    ].join('\n') + '\n');
    const res = run(
      ['pull', '--target', 'staging', '--prefix', '', '--dest', dest(), '--profile', 'footbag-operator'],
      { AWS_PROFILE_BIN: failing, AWS_IDENTITY_BIN: failing },
    );
    expect(res.status).not.toBe(0);
    expect(res.out).toContain('does not authenticate');
    expect(calls().filter((c) => c[0] === 's3api' || c[0] === 's3')).toEqual([]);
  });

  it('refuses a named --profile beside exported keys, before anything reaches AWS', () => {
    // Defect caught: Terraform obeys the exported keys and the AWS CLI the
    // profile, so one edit acts as two identities; and the edge proof, which
    // refuses that shell, says so only after the edit is live.
    const res = run(
      ['pull', '--target', 'staging', '--prefix', '', '--dest', dest(), '--profile', 'footbag-operator'],
      { AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE', AWS_SECRET_ACCESS_KEY: 'stub' },
    );
    expect(res.status).toBe(1);
    expect(res.out).toContain('AWS_ACCESS_KEY_ID');
    expect(calls()).toEqual([]);
  });
});

describe('archive-edit.sh pull', () => {
  it('downloads every editable key with its ETag and version, into a private directory, and never _gate/', () => {
    const res = pull();
    expect(res.status, res.out).toBe(0);
    // Defect caught: members' contact details readable by other accounts on the workstation.
    expect(fs.statSync(dest()).mode & 0o777).toBe(0o700);
    const ledger = fs.readFileSync(path.join(dest(), 'state', 'ledger.tsv'), 'utf8').trim().split('\n').map((l) => l.split('\t'));
    // Defect caught: the Terraform-owned refusal pages pulled, and later pushed over.
    expect(ledger.map((r) => r[0]).sort()).toEqual(['index.html', 'news/index.html', 'news/item.html', 'news/old.html', 'news/photo.jpg']);
    expect(fs.existsSync(tree('_gate/denied.html'))).toBe(false);
    // Defect caught: the publish's capture identity record pulled, edited and
    // pushed back, so it no longer describes what the crawl published.
    expect(fs.existsSync(tree('_capture/identity.txt'))).toBe(false);
    // Defect caught: a ledger without the pulled version, so nothing could be rolled back.
    const item = ledger.find((r) => r[0] === 'news/item.html')!;
    expect(item[1]).toBe('"seed-v4"');
    expect(item[2]).toBe('v4');
    expect(fs.readFileSync(tree('news/item.html'), 'utf8')).toBe(PAGE('item'));
    // The link check needs every bucket key, the reserved ones included.
    const listed = fs.readFileSync(path.join(dest(), 'state', 'bucket-keys.txt'), 'utf8');
    expect(listed).toContain('_gate/denied.html\n');
  });

  it('refuses a directory that already holds something, and touches nothing in it', () => {
    // Defect caught: a pull over an earlier edit silently replacing the operator's work.
    fs.mkdirSync(dest());
    fs.writeFileSync(path.join(dest(), 'mine.html'), 'work in progress');
    const res = pull();
    expect(res.status).toBe(1);
    expect(res.out).toContain('is not empty');
    expect(callsOf('s3api get-object')).toEqual([]);
    expect(fs.readFileSync(path.join(dest(), 'mine.html'), 'utf8')).toBe('work in progress');
  });

  it('refuses a destination inside the repository', () => {
    // Defect caught: archive pages carrying contact details landing where they could be committed.
    const res = run(['pull', '--target', 'staging', '--prefix', '', '--dest', path.join(REPO_ROOT, 'tmp', 'archive-edit-test')]);
    expect(res.status).toBe(1);
    expect(res.out).toContain('inside the repository');
    expect(fs.existsSync(path.join(REPO_ROOT, 'tmp', 'archive-edit-test'))).toBe(false);
  });

  it('refuses a destination inside the repository when the repository is reached through a link', () => {
    // Defect caught: a checkout opened through a symbolic link compares two
    // spellings of one folder, so contact details land inside it after all.
    // The checkout is a scratch one, so a run the guard let through writes nothing here.
    const checkout = path.join(work, 'checkout');
    for (const part of ['archive-edit.sh', 'lib']) {
      fs.cpSync(path.join(REPO_ROOT, 'scripts', part), path.join(checkout, 'scripts', part), { recursive: true });
    }
    for (const dir of ['ops', 'terraform']) fs.symlinkSync(path.join(REPO_ROOT, dir), path.join(checkout, dir));
    const link = path.join(work, 'linked-checkout');
    fs.symlinkSync(checkout, link);
    const pullInto = (to: string) => {
      const r = spawnSync('bash', [path.join(link, 'scripts', 'archive-edit.sh'),
        'pull', '--target', 'staging', '--prefix', '', '--dest', to],
      { cwd: work, env: { ...process.env, ...env() }, encoding: 'utf-8', input: '', ...SPAWN_GUARD });
      return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
    };
    const refused = pullInto(path.join(link, 'pulled'));
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('inside the repository');
    expect(fs.existsSync(path.join(checkout, 'pulled'))).toBe(false);
    const outside = pullInto(dest());
    expect(outside.status, outside.out).toBe(0);
  });

  it('refuses a keys file naming a key the bucket lacks or a _gate/ key, and downloads nothing', () => {
    const res = run(['pull', '--target', 'staging', '--keys', writeList('keys.txt', ['news/item.html', 'news/nope.html', '_gate/denied.html']), '--dest', dest()]);
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/nope.html, which the bucket does not hold');
    expect(res.out).toContain('_gate/ prefix');
    expect(callsOf('s3api get-object')).toEqual([]);
    // The same file without the two bad keys pulls.
    fs.rmSync(dest(), { recursive: true, force: true });
    const ok = run(['pull', '--target', 'staging', '--keys', writeList('keys2.txt', ['news/item.html']), '--dest', dest()]);
    expect(ok.status, ok.out).toBe(0);
    expect(callsOf('s3api get-object').map((c) => c[c.indexOf('--key') + 1])).toEqual(['news/item.html']);
  });

  it('leaves nothing behind when the address matches no page, so the same command can be corrected', () => {
    // Defect caught: one mistyped address blocking the folder for good.
    const bad = run(['pull', '--target', 'staging', '--prefix', 'nwes/', '--dest', dest()]);
    expect(bad.status).toBe(1);
    expect(fs.existsSync(path.join(dest(), 'state'))).toBe(false);
    const good = run(['pull', '--target', 'staging', '--prefix', 'news/', '--dest', dest()]);
    expect(good.status, good.out).toBe(0);
  });

  it('refuses an unversioned bucket, where no edit could be rolled back', () => {
    const s = readState();
    s.unversioned = true;
    writeState(s);
    const res = pull();
    expect(res.status).toBe(1);
    expect(res.out).toContain('not versioned');
  });
});

describe('archive-edit.sh check', () => {
  beforeEach(() => {
    const res = pull();
    expect(res.status, res.out).toBe(0);
  });
  function check(...args: Array<string | Record<string, string>>) {
    const flags = args.filter((a): a is string => typeof a === 'string');
    const extraEnv = Object.assign({}, ...args.filter((a) => typeof a !== 'string'));
    return run(['check', '--dest', dest(), ...flags], extraEnv);
  }

  it('passes a sound edit, re-encodes changed media with the sanitising settings, and stamps it', () => {
    fs.writeFileSync(tree('news/item.html'), PAGE('item, corrected'));
    fs.writeFileSync(tree('news/new.jpg'), Buffer.concat([JPEG, Buffer.from('new')]));
    fs.writeFileSync(tree('news/clip.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom clip')]));
    // A WebM recording is an input the platform's video transcode accepts.
    fs.writeFileSync(tree('news/webm.mp4'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm clip')]));
    const res = check();
    expect(res.status, res.out).toBe(0);
    const stamp = fs.readFileSync(path.join(dest(), 'state', 'check-stamp.tsv'), 'utf8');
    expect(stamp).toMatch(/^file\tnews\/item\.html\t[0-9a-f]{64}$/m);
    // Defect caught: an added photograph or video published with whatever it carried.
    expect(fs.readFileSync(tree('news/new.jpg'), 'utf8').endsWith('ENCODED')).toBe(true);
    expect(fs.readFileSync(tree('news/clip.mp4'), 'utf8').endsWith('ENCODED')).toBe(true);
    expect(fs.readFileSync(tree('news/webm.mp4'), 'utf8').endsWith('ENCODED')).toBe(true);
    // An unchanged pulled photograph is not re-encoded.
    expect(fs.readFileSync(tree('news/photo.jpg'))).toEqual(JPEG);
    // Defect caught: video encoded by a private copy of the ffmpeg options,
    // which drifts from the platform's transcode. The real transcode entry ran
    // (no stand-in is set for it), so the PATH ffmpeg saw the worker's own
    // stripping options, once per video.
    expect(res.out).not.toContain("stand-in for the platform's video transcode");
    expect(videoCalls()).toHaveLength(2);
    for (const call of videoCalls()) {
      for (const arg of ['-map_metadata -1', '-map_chapters -1', '-c:v libx264', '-movflags +faststart']) {
        expect(call, arg).toContain(arg);
      }
    }
    const still = ffmpegCalls().find((c) => c.includes('-q:v'))!;
    expect(still).toContain('-map_metadata -1');
    expect(still).toContain('-frames:v 1');

    // Defect caught: a second check re-encoding its own output, degrading it each time.
    const again = check();
    expect(again.status, again.out).toBe(0);
    expect(ffmpegCalls()).toHaveLength(1);
    expect(videoCalls()).toHaveLength(2);
  });

  it('refuses to encode video when the PATH ffmpeg is not production\'s pinned release', () => {
    // Defect caught: video encoded by a workstation's own ffmpeg release, whose
    // output says nothing about what production would produce.
    fs.writeFileSync(tree('news/clip.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom clip')]));
    const res = check({ FAKE_FFMPEG_VERSION: '6.1.1' });
    expect(res.status).toBe(1);
    expect(res.out).toContain("not production's pinned release");
    expect(res.out).toContain('ffmpeg 6.1.1 is installed');
    expect(videoCalls()).toEqual([]);
    expect(fs.existsSync(path.join(dest(), 'state', 'check-stamp.tsv'))).toBe(false);
    // The same edit passes once the pinned release is the one on the PATH.
    const ok = check();
    expect(ok.status, ok.out).toBe(0);
    expect(videoCalls()).toHaveLength(1);
  });

  it('runs a stand-in for the video transcode when one is named, and says so', () => {
    const stub = path.join(bin, 'transcode');
    writeExec(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(path.join(work, 'transcode-calls.log'))}\n{ cat "$1"; printf ENCODED; } > "$2"\n`);
    fs.writeFileSync(tree('news/clip.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom clip')]));
    const res = check({ ARCHIVE_EDIT_TRANSCODE: stub });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain("NOTE: using a stand-in for the platform's video transcode");
    // The transcode's interface: an input and an .mp4 output, nothing else.
    expect(logLines('transcode-calls.log')).toHaveLength(1);
    expect(logLines('transcode-calls.log')[0]).toMatch(/^\S+\/in\.mp4 \S+\/out\.mp4$/);
    expect(videoCalls()).toEqual([]);
  });

  it('refuses a changed page that breaks an archive promise, encodes nothing and leaves no stamp', () => {
    fs.writeFileSync(tree('news/item.html'), PAGE('<script>alert(1)</script>'));
    fs.writeFileSync(tree('news/new.jpg'), JPEG);
    const res = check();
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html: code: a <script> element');
    expect(fs.existsSync(path.join(dest(), 'state', 'check-stamp.tsv'))).toBe(false);
    expect(ffmpegCalls()).toEqual([]);
  });

  it('refuses media whose bytes are not what the name claims, and media the encoder rejects', () => {
    // Defect caught: an arbitrary file published under an image name.
    fs.writeFileSync(tree('news/fake.jpg'), 'MZ not a picture');
    fs.writeFileSync(tree('news/bad.jpg'), Buffer.concat([JPEG, Buffer.from('BADMEDIA')]));
    // A video's input is judged by the platform's transcode, which refuses non-video.
    fs.writeFileSync(tree('news/fake.mp4'), 'MZ this is not a video file');
    const res = check();
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/fake.jpg: its bytes are not the format its name claims');
    expect(res.out).toMatch(/news\/fake\.mp4: the sanitising encode failed: .*unrecognized video format/);
    expect(videoCalls()).toEqual([]);
    expect(res.out).toMatch(/news\/bad\.jpg: the sanitising encode failed: Invalid data/);
    expect(fs.existsSync(path.join(dest(), 'state', 'check-stamp.tsv'))).toBe(false);
  });

  it('refuses a pulled file removed from the tree but not listed for deletion', () => {
    // Defect caught: an accidental local delete pushed as a withdrawal.
    fs.rmSync(tree('news/item.html'));
    const res = check();
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html was pulled and is missing from the tree, but is not on the delete list');
  });

  it('refuses a delete that a pulled page still links to, and passes it once the link is gone', () => {
    fs.rmSync(tree('news/old.html'));
    const list = writeList('delete.txt', ['news/old.html']);
    const res = check('--delete-list', list);
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/index.html: links to a deleted key: old.html');
    fs.writeFileSync(tree('news/index.html'), PAGE('<a href="item.html">item</a>'));
    const ok = check('--delete-list', list);
    expect(ok.status, ok.out).toBe(0);
  });

  it('refuses a delete of a key still in the tree, or one never pulled', () => {
    const res = check('--delete-list', writeList('delete.txt', ['news/item.html', 'elsewhere/page.html']));
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html, which is still in the tree');
    expect(res.out).toContain('elsewhere/page.html, which was not pulled');
  });

  it('refuses a file under the reserved _gate/ prefix', () => {
    // Defect caught: an edit overwriting the Terraform-owned refusal pages.
    fs.mkdirSync(path.dirname(tree('_gate/denied.html')), { recursive: true });
    fs.writeFileSync(tree('_gate/denied.html'), PAGE('replaced'));
    const res = check();
    expect(res.status).toBe(1);
    expect(res.out).toContain('_gate/denied.html: a key under the reserved _gate/ prefix');
  });

  it('refuses a file under the reserved _capture/ prefix, and a keys file naming one', () => {
    // Defect caught: an edit rewriting the publish's capture identity record,
    // so the edge proof checks the archive against a record no publish wrote.
    fs.mkdirSync(path.dirname(tree('_capture/identity.txt')), { recursive: true });
    fs.writeFileSync(tree('_capture/identity.txt'), 'forged\n');
    const res = check();
    expect(res.status).toBe(1);
    expect(res.out).toContain('_capture/identity.txt: a key under the reserved _capture/ prefix');
    const keys = run(['pull', '--target', 'staging', '--keys', writeList('capture-keys.txt', ['_capture/identity.txt']), '--dest', path.join(work, 'capture-pull')]);
    expect(keys.status).toBe(1);
    expect(keys.out).toContain('_capture/ prefix');
  });

  it('refuses a file under the cold copy\'s own crawl, manifest and drill folders, and passes one in a same-named folder deeper down', () => {
    // Defect caught: archive keys replicate to the cold copy's root beside the
    // frozen crawl, so an edit under mirror/, manifests/ or drill/ lands over
    // the crawl's own copy or its manifest there and starts the expiry on the
    // original it was kept to roll back to.
    for (const key of ['mirror/index.html', 'manifests/crawl.html', 'drill/probe.html', 'news/mirror/page.html']) {
      fs.mkdirSync(path.dirname(tree(key)), { recursive: true });
      fs.writeFileSync(tree(key), PAGE(key));
    }
    const res = check();
    expect(res.status).toBe(1);
    for (const p of ['mirror', 'manifests', 'drill']) {
      expect(res.out, p).toMatch(new RegExp(`${p}/[a-z]+\\.html: a key under the reserved ${p}/ prefix`));
    }
    expect(res.out).not.toContain('news/mirror/page.html: a key under');
    fs.rmSync(path.join(dest(), 'tree', 'mirror'), { recursive: true });
    fs.rmSync(path.join(dest(), 'tree', 'manifests'), { recursive: true });
    fs.rmSync(path.join(dest(), 'tree', 'drill'), { recursive: true });
    const ok = check();
    expect(ok.status, ok.out).toBe(0);
  });
});

describe('archive-edit.sh push', () => {
  /** Pull, make the standard edit, and check it. */
  function prepared(target = 'staging') {
    expect(pull('--target', target).status).toBe(0);
    fs.writeFileSync(tree('news/item.html'), PAGE('item, corrected'));
    fs.writeFileSync(tree('news/added.html'), PAGE('<a href="item.html">item</a>'));
    fs.rmSync(tree('news/old.html'));
    fs.writeFileSync(tree('news/index.html'), PAGE('<a href="item.html">item</a><a href="added.html">added</a>'));
    const list = writeList('delete.txt', ['news/old.html']);
    const c = run(['check', '--dest', dest(), '--delete-list', list]);
    expect(c.status, c.out).toBe(0);
    return list;
  }
  const push = (list: string) => runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list]);

  it.skipIf(!HAS_PTY_DRIVER)('writes each change conditionally, invalidates exactly those paths, runs the edge proof and reports every version', () => {
    const list = prepared();
    const res = push(list);
    expect(res.status, res.out).toBe(0);

    const puts = callsOf('s3api put-object');
    const put = (key: string) => puts.find((c) => c[c.indexOf('--key') + 1] === key)!;
    // Defect caught: a changed key overwritten without proof it is still what was pulled.
    expect(put('news/item.html').slice(put('news/item.html').indexOf('--if-match'), put('news/item.html').indexOf('--if-match') + 2)).toEqual(['--if-match', '"seed-v4"']);
    // Defect caught: a new key silently replacing one another writer created meanwhile.
    expect(put('news/added.html')).toContain('--if-none-match');
    expect(put('news/added.html')[put('news/added.html').indexOf('--if-none-match') + 1]).toBe('*');
    // Defect caught: a page served with a guessed type, downloaded instead of shown.
    expect(versions('news/item.html').at(-1)!.ct).toBe('text/html');
    const del = callsOf('s3api delete-object')[0];
    expect(del[del.indexOf('--key') + 1]).toBe('news/old.html');
    expect(del[del.indexOf('--if-match') + 1]).toBe('"seed-v5"');
    // No whole-bucket operation of any kind.
    expect(calls().some((c) => c.includes('--delete') || c[1] === 'sync')).toBe(false);

    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
    expect(bucketBody('news/old.html')).toBeNull();
    expect(bucketBody('_gate/denied.html')).toBe(PAGE('denied'));

    // Defect caught: the edge serving the old bytes for a year, or a whole-cache invalidation.
    const inv = callsOf('cloudfront create-invalidation');
    expect(inv).toHaveLength(1);
    const paths = inv[0].slice(inv[0].indexOf('--paths') + 1, inv[0].indexOf('--query')).sort();
    expect(paths).toEqual(['/news/added.html', '/news/index.html', '/news/item.html', '/news/old.html']);
    expect(edgeCalls()).toEqual([expect.stringMatching(/^--target staging --expect-pages \S+$/)]);

    // Defect caught: a push whose replaced versions are lost, so it cannot be rolled back.
    const reports = fs.readdirSync(path.join(dest(), 'state')).filter((f) => /^push-.*\.tsv$/.test(f));
    expect(reports).toHaveLength(1);
    const rows = fs.readFileSync(path.join(dest(), 'state', reports[0]), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'));
    const row = (key: string) => rows.find((r) => r[1] === key)!;
    expect(row('news/item.html').slice(0, 3)).toEqual(['change', 'news/item.html', 'v4']);
    expect(row('news/item.html')[4]).toBe(versions('news/item.html').at(-1)!.v);
    expect(row('news/added.html').slice(0, 3)).toEqual(['add', 'news/added.html', '-']);
    expect(row('news/old.html').slice(0, 3)).toEqual(['delete', 'news/old.html', 'v5']);

    // A second push from the same directory has nothing left to write.
    const again = push(list);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain('Nothing to push');
    expect(callsOf('s3api put-object')).toHaveLength(3);
    // Defect caught: a key the push deleted reported as an accidental local
    // removal, so the directory can never be checked again.
    const recheck = run(['check', '--dest', dest(), '--delete-list', list]);
    expect(recheck.status, recheck.out).toBe(0);
  });

  it.skipIf(!HAS_PTY_DRIVER)('stops at a key another writer changed since the pull, writes nothing past it, and reports it', () => {
    const list = prepared();
    seed('news/item.html', PAGE('someone else'));
    const res = push(list);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/news\/item\.html: not written; .*\(PreconditionFailed\)/);
    // Defect caught: the other writer's change lost to a blind overwrite.
    expect(bucketBody('news/item.html')).toBe(PAGE('someone else'));
    // The run stops at the refusal: the delete after it never runs.
    expect(callsOf('s3api delete-object')).toEqual([]);
    expect(bucketBody('news/old.html')).toBe(PAGE('old'));
    // What did land before it (added keys first, then changes in key order) is
    // invalidated, and only that.
    const inv = callsOf('cloudfront create-invalidation');
    expect(inv.map((c) => c.slice(c.indexOf('--paths') + 1, c.indexOf('--query')))).toEqual([['/news/added.html', '/news/index.html']]);
  });

  const reportRows = () => {
    const name = fs.readdirSync(path.join(dest(), 'state')).find((f) => /^push-.*\.tsv$/.test(f))!;
    const file = path.join(dest(), 'state', name);
    return { file, rows: fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t')) };
  };

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['s3api put-object', 'news/item.html', 'change'],
    ['s3api put-object', 'news/added.html', 'add'],
    ['s3api delete-object', 'news/old.html', 'delete'],
  ])('records a %s on %s whose answer was lost but which landed, so a rollback can undo it', (op, key, action) => {
    // Defect caught: a timed-out write whose retry met its own landed write was
    // reported as refused and never recorded, so the edit stayed live while a
    // rollback said there was nothing to roll back.
    const list = prepared();
    const res = runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list], 'APPLY\n', { FAKE_LOSE_ANSWER: `${op} ${key}` });
    expect(res.status, res.out).toBe(0);
    const { file, rows } = reportRows();
    expect(rows.find((r) => r[1] === key)?.[0], res.out).toBe(action);
    const back = runAtTerminal(['rollback', '--target', 'staging', '--report', file]);
    expect(back.status, back.out).toBe(0);
    expect(back.out).not.toContain('Nothing to roll back');
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(bucketBody('news/old.html')).toBe(PAGE('old'));
    expect(bucketBody('news/added.html')).toBeNull();
  });

  it.skipIf(!HAS_PTY_DRIVER)('reports a lost answer it cannot read back as an unknown outcome, records nothing and says so', () => {
    // Defect caught: a write whose outcome nobody checked reported as refused,
    // or recorded as landed, when the key could not be read back at all.
    const list = prepared();
    const res = runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list], 'APPLY\n',
      { FAKE_LOSE_ANSWER: 's3api put-object news/added.html', FAKE_HEAD_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/added.html: outcome unknown');
    expect(reportRows().rows).toEqual([]);
    expect(res.out).toContain('no writes were recorded');
    // The run stops there: nothing after it is written.
    expect(callsOf('s3api put-object')).toHaveLength(1);
  });

  it.skipIf(!HAS_PTY_DRIVER)('refuses unless the archive-source parameter reads exactly "bucket"', () => {
    const list = prepared();
    for (const param of ['crawl', 'Bucket', null]) {
      const s = readState();
      s.param = param;
      writeState(s);
      const res = push(list);
      expect(res.status, String(param)).toBe(1);
      expect(res.out).toContain(param === null ? 'does not exist' : `reads '${param}', not 'bucket'`);
    }
    // Defect caught: an edit made before the cutover, overwritten by the next publish.
    expect(callsOf('s3api put-object')).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('refuses a tree changed after its check, and a different delete list', () => {
    const list = prepared();
    // Defect caught: unchecked bytes pushed because a check once passed.
    fs.writeFileSync(tree('news/item.html'), PAGE('<script>alert(1)</script>'));
    const res = push(list);
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html has changed since the last passing check');
    fs.writeFileSync(tree('news/item.html'), PAGE('item, corrected'));
    const other = push(writeList('other.txt', []));
    expect(other.status).toBe(1);
    expect(other.out).toContain('not the one the last check passed');
    expect(callsOf('s3api put-object')).toEqual([]);
  });

  const invalidatedPaths = () => callsOf('cloudfront create-invalidation')
    .map((c) => c.slice(c.indexOf('--paths') + 1, c.indexOf('--query')).sort());
  const ALL_PUSHED = ['/news/added.html', '/news/index.html', '/news/item.html', '/news/old.html'];

  it.skipIf(!HAS_PTY_DRIVER)('finishes a failed invalidation on the next push, though nothing is left to write, and then stops repeating it', () => {
    // Defect caught: a correction or withdrawal left served from the edge cache
    // for a year, because every later push reads "nothing to push" and done.
    const list = prepared();
    const first = runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list], 'APPLY\n', { FAKE_INVALIDATION_FAIL: '1' });
    expect(first.status, first.out).toBe(1);
    expect(edgeCalls()).toEqual([]);

    const again = push(list);
    expect(again.status, again.out).toBe(0);
    expect(callsOf('s3api put-object')).toHaveLength(3);
    expect(invalidatedPaths()).toEqual([ALL_PUSHED, ALL_PUSHED]);
    expect(edgeCalls()).toEqual([expect.stringMatching(/^--target staging --expect-pages \S+$/)]);

    // Defect caught: a finished invalidation repeated on every later push.
    const third = push(list);
    expect(third.status, third.out).toBe(0);
    expect(third.out).toContain('Nothing to push');
    expect(invalidatedPaths()).toHaveLength(2);
    expect(edgeCalls()).toHaveLength(1);
  });

  it.skipIf(!HAS_PTY_DRIVER)('re-runs the invalidation and the edge proof on the next push when the edge proof failed', () => {
    // Defect caught: an edge proof that failed after the writes, with no way to
    // run it again but a fresh edit.
    const list = prepared();
    const first = runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list], 'APPLY\n', { FAKE_EDGE_FAIL: '1' });
    expect(first.status, first.out).toBe(1);
    expect(invalidatedPaths()).toEqual([ALL_PUSHED]);

    const again = push(list);
    expect(again.status, again.out).toBe(0);
    expect(invalidatedPaths()).toEqual([ALL_PUSHED, ALL_PUSHED]);
    expect(edgeCalls()).toHaveLength(2);
  });

  it.skipIf(!HAS_PTY_DRIVER)('invalidates both the earlier push\'s keys and the new writes when a further edit is pushed', () => {
    // Defect caught: an unfinished invalidation dropped because the next push
    // had writes of its own, so only those were refreshed.
    const list = prepared();
    expect(runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list], 'APPLY\n', { FAKE_INVALIDATION_FAIL: '1' }).status).toBe(1);
    fs.writeFileSync(tree('news/photo.jpg'), Buffer.concat([JPEG, Buffer.from(' changed')]));
    const c = run(['check', '--dest', dest(), '--delete-list', list]);
    expect(c.status, c.out).toBe(0);

    const again = push(list);
    expect(again.status, again.out).toBe(0);
    expect(invalidatedPaths().at(-1)).toEqual([...ALL_PUSHED, '/news/photo.jpg'].sort());
  });

  it.skipIf(!HAS_PTY_DRIVER)('shows every changed line against the page being replaced before asking, and tells the edge proof what to expect', () => {
    const list = prepared('production');
    const res = runAtTerminal(['push', '--target', 'production', '--dest', dest(), '--delete-list', list]);
    expect(res.status, res.out).toBe(0);
    const shown = res.out.slice(0, res.out.indexOf('Type APPLY')).replace(/\r/g, '');
    // Defect caught: a person approving file names, not what changes on the page.
    expect(shown).toContain('-<html><head><meta charset="utf-8"></head><body>item</body></html>');
    expect(shown).toContain('+<html><head><meta charset="utf-8"></head><body>item, corrected</body></html>');
    // Defect caught: a push called proved when nobody read the changed pages.
    expect(expectedPages()).toEqual({
      'news/added.html': md5(PAGE('<a href="item.html">item</a>')),
      'news/index.html': md5(PAGE('<a href="item.html">item</a><a href="added.html">added</a>')),
      'news/item.html': md5(PAGE('item, corrected')),
      'news/old.html': 'absent',
    });
  });

  it('pushes to staging without asking', () => {
    // Defect caught: a confirmation in front of the environment meant for trying things.
    const list = prepared();
    const res = run(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list]);
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain('Type APPLY');
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
  });

  it('says when only the line endings differ, and gives sizes for a picture', () => {
    // Defect caught: a whole page rewritten by an editor and shown as no visible change.
    expect(pull().status).toBe(0);
    fs.writeFileSync(tree('news/item.html'), PAGE('item').replace('\n', '\r\n'));
    fs.writeFileSync(tree('news/photo.jpg'), Buffer.concat([JPEG, Buffer.from(' changed')]));
    expect(run(['check', '--dest', dest()]).status).toBe(0);
    const res = run(['push', '--target', 'staging', '--dest', dest()]);
    expect(res.out).toMatch(/line endings/i);
    expect(res.out).toContain(`${JPEG.length} bytes`);
  });

  it('never says the archive holds an edit that something has since replaced', () => {
    // Defect caught: a staging copy that replaced the edit, and a push that says it is there.
    const list = prepared();
    const again = () => run(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list]);
    expect(again().status).toBe(0);
    seed('news/item.html', PAGE('copied over it'));
    const res = again();
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('Nothing to push');
    expect(res.out).toContain('news/item.html');
    expect(bucketBody('news/item.html')).toBe(PAGE('copied over it'));
  });

  it('refuses before any write when the signing key the proof needs is missing', () => {
    // Defect caught: a change live with no way to prove it, found only afterwards.
    const list = prepared();
    const res = run(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list, '--signing-key', path.join(work, 'none.pem')]);
    expect(res.status).toBe(1);
    expect(res.out).toContain('none.pem');
    expect(callsOf('s3api put-object')).toEqual([]);
  });

  it('refuses on production with no terminal to confirm on, even with the accept flag exported, and writes nothing', () => {
    const list = prepared('production');
    const res = run(['push', '--target', 'production', '--dest', dest(), '--delete-list', list], { ASSUME_YES: 'yes' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('no terminal to confirm on');
    expect(callsOf('s3api put-object')).toEqual([]);
    expect(callsOf('s3api delete-object')).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('writes nothing when the operator types anything but APPLY', () => {
    const list = prepared('production');
    const res = runAtTerminal(['push', '--target', 'production', '--dest', dest(), '--delete-list', list], 'yes\n');
    expect(res.status).toBe(1);
    expect(res.out).toContain('Not confirmed');
    expect(callsOf('s3api put-object')).toEqual([]);
  });

  it('refuses a push to an environment other than the one pulled from', () => {
    const list = prepared();
    const res = run(['push', '--target', 'production', '--dest', dest(), '--delete-list', list]);
    expect(res.status).toBe(1);
    expect(res.out).toContain('was pulled from staging, not production');
    expect(callsOf('s3api put-object')).toEqual([]);
  });
});

describe('archive-edit.sh rollback', () => {
  function pushed() {
    expect(pull().status).toBe(0);
    fs.writeFileSync(tree('news/item.html'), PAGE('item, corrected'));
    fs.writeFileSync(tree('news/added.html'), PAGE('added'));
    fs.rmSync(tree('news/old.html'));
    fs.writeFileSync(tree('news/index.html'), PAGE('<a href="item.html">item</a>'));
    const list = writeList('delete.txt', ['news/old.html']);
    expect(run(['check', '--dest', dest(), '--delete-list', list]).status).toBe(0);
    const p = runAtTerminal(['push', '--target', 'staging', '--dest', dest(), '--delete-list', list]);
    expect(p.status, p.out).toBe(0);
    const name = fs.readdirSync(path.join(dest(), 'state')).find((f) => /^push-.*\.tsv$/.test(f))!;
    return path.join(dest(), 'state', name);
  }

  it.skipIf(!HAS_PTY_DRIVER)('puts every replaced version back, removes what the push added and restores what it deleted', () => {
    const report = pushed();
    const before = callsOf('cloudfront create-invalidation').length;
    const res = runAtTerminal(['rollback', '--target', 'staging', '--report', report]);
    expect(res.status, res.out).toBe(0);
    // Defect caught: a bad edit that cannot be undone.
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(bucketBody('news/index.html')).toBe(PAGE('<a href="old.html">old</a><a href="item.html">item</a>'));
    expect(bucketBody('news/old.html')).toBe(PAGE('old'));
    expect(bucketBody('news/added.html')).toBeNull();
    // The pushed version of the added key stays recoverable under a delete marker.
    expect(versions('news/added.html').filter((v) => v.blob)).toHaveLength(1);
    // Each restore was conditional on the version the push wrote.
    const copy = callsOf('s3api copy-object').find((c) => c[c.indexOf('--key') + 1] === 'news/item.html')!;
    expect(copy).toContain('--if-match');
    expect(copy[copy.indexOf('--copy-source') + 1]).toBe(`${BUCKET}/news/item.html?versionId=v4`);
    const restore = callsOf('s3api copy-object').find((c) => c[c.indexOf('--key') + 1] === 'news/old.html')!;
    expect(restore[restore.indexOf('--if-none-match') + 1]).toBe('*');
    expect(callsOf('cloudfront create-invalidation').length).toBe(before + 1);

    // A second rollback reads back that it is done and changes nothing.
    const writes = callsOf('s3api copy-object').length;
    const again = runAtTerminal(['rollback', '--target', 'staging', '--report', report]);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain('Nothing to roll back');
    expect(callsOf('s3api copy-object').length).toBe(writes);
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['s3api copy-object', 'news/item.html'],
    ['s3api copy-object', 'news/old.html'],
    ['s3api delete-object', 'news/added.html'],
  ])('records a rollback %s on %s whose answer was lost but which landed, and finishes the rest', (op, key) => {
    // Defect caught: a rollback write that landed but lost its answer stopped the
    // rollback part way and was never recorded, so the keys after it stayed as
    // the push left them and a re-run refused the landed key as changed since.
    const report = pushed();
    const res = runAtTerminal(['rollback', '--target', 'staging', '--report', report], 'APPLY\n', { FAKE_LOSE_ANSWER: `${op} ${key}` });
    expect(res.status, res.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(bucketBody('news/old.html')).toBe(PAGE('old'));
    expect(bucketBody('news/added.html')).toBeNull();
    const again = runAtTerminal(['rollback', '--target', 'staging', '--report', report]);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain('Nothing to roll back');
  });

  it.skipIf(!HAS_PTY_DRIVER)('stops a rollback at a copy S3 refused that left the key as the push wrote it, and records it as not rolled back', () => {
    // Defect caught: a refused rollback copy read back as landed because the key
    // holds what it held before, so the run reports a rollback that never happened.
    const report = pushed();
    const res = runAtTerminal(['rollback', '--target', 'staging', '--report', report], 'APPLY\n', { FAKE_REFUSE: 's3api copy-object news/item.html' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html: not rolled back');
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('refuses the whole rollback when a key changed after the push, and changes nothing', () => {
    const report = pushed();
    seed('news/item.html', PAGE('a later fix'));
    const res = runAtTerminal(['rollback', '--target', 'staging', '--report', report]);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/news\/item\.html: not rolled back; its current version is v\d+, not v\d+/);
    // Defect caught: a rollback discarding a later, unrelated fix.
    expect(bucketBody('news/item.html')).toBe(PAGE('a later fix'));
    expect(callsOf('s3api copy-object')).toEqual([]);
    expect(bucketBody('news/old.html')).toBeNull();
  });

  /** Correct one page and push it from a folder of its own; returns the report. */
  function pushEdit(name: string, body: string, extra: Record<string, string> = {}) {
    const d = path.join(work, name);
    const p = run(['pull', '--target', 'staging', '--prefix', 'news/item.html', '--dest', d]);
    expect(p.status, p.out).toBe(0);
    fs.writeFileSync(path.join(d, 'tree', 'news', 'item.html'), body);
    expect(run(['check', '--dest', d]).status).toBe(0);
    const res = run(['push', '--target', 'staging', '--dest', d], extra);
    const report = fs.readdirSync(path.join(d, 'state')).find((f) => /^push-.*Z\.tsv$/.test(f)) ?? 'no-report';
    return { res, dir: d, report: path.join(d, 'state', report) };
  }
  const undo = (report: string, extra: Record<string, string> = {}) =>
    run(['rollback', '--target', 'staging', '--report', report], extra);
  const invalidations = () => callsOf('cloudfront create-invalidation').length;

  it.each([
    ['the cache refresh failed', { FAKE_INVALIDATION_FAIL: '1' }],
    ['the edge proof failed', { FAKE_EDGE_FAIL: '1' }],
    ['the machine stopped as the page was restored', { FAKE_KILL: 's3api copy-object news/item.html' }],
  ] as Array<[string, Record<string, string>]>)('finishes the refresh on the next run when %s, and then stops repeating it', (_when, broken) => {
    // Defect caught: a withdrawn mistake still served from the cache for a year
    // while the undo says there is nothing left to do, or refuses to run again.
    const { report } = pushEdit('one', PAGE('mistake'));
    expect(undo(report, broken).status).not.toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    const before = invalidations();
    const again = undo(report);
    expect(again.status, again.out).toBe(0);
    expect(invalidations()).toBe(before + 1);
    expect(expectedPages()).toEqual({ 'news/item.html': '"seed-v4"' });
    const third = undo(report);
    expect(third.status, third.out).toBe(0);
    expect(third.out).toContain('Nothing to roll back');
    expect(invalidations()).toBe(before + 1);
  });

  it('undoes two edits of one page in turn', () => {
    // Defect caught: the first edit stuck live because undoing the second one
    // gave the page a new version number.
    const first = pushEdit('one', PAGE('first'));
    const second = pushEdit('two', PAGE('second'));
    const b2 = undo(second.report);
    expect(b2.status, b2.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('first'));
    const b1 = undo(first.report);
    expect(b1.status, b1.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
  });

  it('undoes a write that landed just before the machine stopped', () => {
    // Defect caught: an edit live with a record that says nothing was written.
    const { report } = pushEdit('one', PAGE('mistake'), { FAKE_KILL: 's3api put-object news/item.html' });
    expect(bucketBody('news/item.html')).toBe(PAGE('mistake'));
    const back = undo(report);
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
  });

  it('leaves alone a page whose write was refused, and still undoes the rest of that push', () => {
    // Defect caught: an undo refused outright because of a page this push never changed.
    const d = path.join(work, 'mixed');
    expect(run(['pull', '--target', 'staging', '--prefix', 'news/', '--dest', d]).status).toBe(0);
    fs.writeFileSync(path.join(d, 'tree', 'news', 'index.html'), PAGE('index, corrected'));
    fs.writeFileSync(path.join(d, 'tree', 'news', 'item.html'), PAGE('item, corrected'));
    expect(run(['check', '--dest', d]).status).toBe(0);
    seed('news/item.html', PAGE('someone else'));
    expect(run(['push', '--target', 'staging', '--dest', d]).status).toBe(1);
    const report = fs.readdirSync(path.join(d, 'state')).find((f) => /^push-.*Z\.tsv$/.test(f))!;
    const back = undo(path.join(d, 'state', report));
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/index.html')).toBe(PAGE('<a href="old.html">old</a><a href="item.html">item</a>'));
    expect(bucketBody('news/item.html')).toBe(PAGE('someone else'));
  });

  it('prints an undo command that works as printed', () => {
    // Defect caught: a person with a live mistake pasting a command that is refused.
    const { res } = pushEdit('one', PAGE('mistake'));
    const line = res.out.match(/^\s*(bash scripts\/archive-edit\.sh rollback .*)$/m)?.[1];
    expect(line, res.out).toBeTruthy();
    const back = spawnSync('bash', ['-c', line!], { cwd: REPO_ROOT, env: { ...process.env, ...env() }, encoding: 'utf-8', input: '', ...SPAWN_GUARD });
    expect(back.status, `${back.stdout}${back.stderr}`).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('tells the edge proof what each page must serve after an undo', () => {
    // Defect caught: an undo called proved without anyone reading the page.
    const report = pushed();
    expect(undo(report).status).toBe(0);
    expect(expectedPages()).toEqual({
      'news/added.html': 'absent', 'news/index.html': '"seed-v3"', 'news/item.html': '"seed-v4"', 'news/old.html': '"seed-v5"',
    });
  });

  it('refuses an undo before any write when the signing key the proof needs is missing', () => {
    // Defect caught: a page put back with no way to prove it, found only afterwards.
    const { report } = pushEdit('one', PAGE('mistake'));
    const res = run(['rollback', '--target', 'staging', '--report', report, '--signing-key', path.join(work, 'none.pem')]);
    expect(res.status).toBe(1);
    expect(res.out).toContain('none.pem');
    expect(bucketBody('news/item.html')).toBe(PAGE('mistake'));
  });

  it('asks before undoing on production, and changes nothing with nobody to answer', () => {
    // Defect caught: the page members read changed by a run nobody confirmed.
    const { report } = pushEdit('one', PAGE('live edit'));
    fs.writeFileSync(report, fs.readFileSync(report, 'utf8').replace('# target=staging', '# target=production'));
    const res = run(['rollback', '--target', 'production', '--report', report]);
    expect(res.status).toBe(1);
    expect(res.out).toContain('About to roll back');
    expect(res.out).toContain('no terminal to confirm on');
    expect(bucketBody('news/item.html')).toBe(PAGE('live edit'));
  });
});

describe('archive-edit.sh preview', () => {
  it('prints a loopback-only server command for the pulled tree, and refuses a directory with none', () => {
    const none = run(['preview', '--dest', dest()]);
    expect(none.status).toBe(1);
    expect(pull().status).toBe(0);
    const res = run(['preview', '--dest', dest()]);
    expect(res.status, res.out).toBe(0);
    // Defect caught: members-only pages served to the local network.
    expect(res.out).toContain(`python3 -m http.server --bind 127.0.0.1 --directory ${path.join(dest(), 'tree')} 8000`);
  });
});

describe('archive-edit.sh --edit: a named edit in the project folder', () => {
  const home = () => path.join(work, 'home');
  const editDir = (target: string) => path.join(home(), 'footbag-project-dev', 'private', 'archive-edits', 'my-fix', target);
  const page = (target: string) => path.join(editDir(target), 'tree', 'news', 'item.html');
  const reports = (target: string) => fs.readdirSync(path.join(editDir(target), 'state')).filter((f) => /^push-.*\.tsv$/.test(f));
  const E = (extra: Record<string, string> = {}) => ({ HOME: home(), ...extra });
  const args = (mode: string, target: string) => [mode, '--target', target, '--edit', 'my-fix'];
  const pullArgs = (target: string) => [...args('pull', target), '--prefix', 'news/item.html'];

  beforeEach(() => {
    fs.mkdirSync(home());
  });

  /** Download, correct and check the page in one environment's folder. */
  function corrected(target: string) {
    const p = runAtTerminal(pullArgs(target), 'yes\n', E());
    expect(p.status, p.out).toBe(0);
    fs.writeFileSync(page(target), PAGE(`item, corrected on ${target}`));
    const c = run(args('check', target), E());
    expect(c.status, c.out).toBe(0);
  }
  const push = (target: string, extra: Record<string, string> = {}) => runAtTerminal(args('push', target), 'APPLY\n', E(extra));

  it('takes a plain name with a target, in place of --dest', () => {
    // Defect caught: a name that climbs out of the private folder, or an edit
    // whose environment is guessed; or a name the publish command deletes by.
    for (const name of ['../out', 'a/b', '.hidden', 'Name With Space', 'archive-copy', 'publish-mine']) {
      expect(run(['pull', '--target', 'staging', '--edit', name, '--prefix', 'news/'], E()).status, name).toBe(2);
    }
    expect(run(['check', '--edit', 'my-fix'], E()).status).toBe(2);
    expect(run([...pullArgs('staging'), '--dest', dest()], E()).status).toBe(2);
    expect(run(['rollback', '--target', 'staging', '--edit', 'my-fix', '--report', 'x'], E()).status).toBe(2);
    expect(calls()).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('says what, from where and to where, and any answer but yes reaches and creates nothing', () => {
    const res = runAtTerminal(pullArgs('staging'), 'no\n', E());
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html');
    expect(res.out).toContain('the staging archive');
    expect(res.out).toContain(`Saved to: ${editDir('staging')}`);
    // Defect caught: members' details downloaded for a person who said no.
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(home(), 'footbag-project-dev'))).toBe(false);
  });

  it('refuses with no terminal to ask at', () => {
    const res = run(pullArgs('staging'), E());
    expect(res.status).toBe(1);
    expect(res.out).toContain('no terminal to confirm on');
    expect(calls()).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('downloads after a yes into a private folder with a note saying what it is', () => {
    const res = runAtTerminal(pullArgs('staging'), 'yes\n', E());
    expect(res.status, res.out).toBe(0);
    expect(fs.readFileSync(page('staging'), 'utf8')).toBe(PAGE('item'));
    // Defect caught: other accounts on the machine reading members' details.
    for (const d of [editDir('staging'), path.join(home(), 'footbag-project-dev', 'private')]) {
      expect(fs.statSync(d).mode & 0o777, d).toBe(0o700);
    }
    expect(fs.existsSync(path.join(home(), 'footbag-project-dev', 'README.txt'))).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER)('finishes an interrupted download without asking again', () => {
    expect(runAtTerminal(pullArgs('staging'), 'yes\n', E()).status).toBe(0);
    fs.rmSync(path.join(editDir('staging'), 'state', 'pull-complete'));
    const res = run(pullArgs('staging'), E());
    expect(res.status, res.out).toBe(0);
  });

  it('refuses when a folder on the way is a link', () => {
    // Defect caught: a link sending private pages to a shared or synced folder.
    fs.mkdirSync(path.join(work, 'synced'));
    fs.symlinkSync(path.join(work, 'synced'), path.join(home(), 'footbag-project-dev'));
    const res = run(pullArgs('staging'), E());
    expect(res.status).toBe(1);
    expect(res.out).toContain('is a link');
    expect(calls()).toEqual([]);
    expect(fs.readdirSync(path.join(work, 'synced'))).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('keeps the pages after a staging push', () => {
    // Defect caught: the correction lost before it is made on production.
    corrected('staging');
    const res = push('staging');
    expect(res.status, res.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected on staging'));
    expect(fs.readFileSync(page('staging'), 'utf8')).toBe(PAGE('item, corrected on staging'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('deletes the pages of both environments after a proved production push, and its report still rolls back', () => {
    corrected('staging');
    expect(push('staging').status).toBe(0);
    corrected('production');
    const res = push('production');
    expect(res.status, res.out).toBe(0);
    // Defect caught: old members' details left on the machine after the work is done.
    for (const t of ['staging', 'production']) {
      expect(fs.existsSync(path.join(editDir(t), 'tree')), t).toBe(false);
      expect(fs.readdirSync(path.join(editDir(t), 'state')), t).toEqual(reports(t));
      expect(reports(t), t).toHaveLength(1);
    }
    // Defect caught: a live mistake that can no longer be undone.
    const back = runAtTerminal(['rollback', '--target', 'production', '--report', path.join(editDir('production'), 'state', reports('production')[0])], 'APPLY\n', E());
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected on staging'));
    expect(versions('news/item.html').length).toBe(4);
  });

  it.skipIf(!HAS_PTY_DRIVER)('deletes nothing while the production push is unproved, and finishes on the next push', () => {
    corrected('production');
    const res = push('production', { FAKE_EDGE_FAIL: '1' });
    expect(res.status).toBe(1);
    // Defect caught: the pages gone while members may still be served the old ones.
    expect(fs.existsSync(page('production'))).toBe(true);
    const again = push('production');
    expect(again.status, again.out).toBe(0);
    expect(fs.existsSync(path.join(editDir('production'), 'tree'))).toBe(false);
  });

  it.skipIf(!HAS_PTY_DRIVER)('keeps staging pages that hold a change nobody pushed, and says so', () => {
    // Defect caught: unfinished work deleted because another copy went live.
    corrected('staging');
    corrected('production');
    const res = push('production');
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(path.join(editDir('production'), 'tree'))).toBe(false);
    expect(fs.readFileSync(page('staging'), 'utf8')).toBe(PAGE('item, corrected on staging'));
    expect(res.out).toContain('not pushed');
  });

  it.skipIf(!HAS_PTY_DRIVER)('finishes a deletion that was interrupted part way', () => {
    corrected('production');
    expect(push('production').status).toBe(0);
    // The state an interrupt leaves: the deletion begun, some pages still there.
    const state = path.join(editDir('production'), 'state');
    fs.writeFileSync(path.join(state, 'deleting'), '');
    fs.mkdirSync(path.dirname(page('production')), { recursive: true });
    fs.writeFileSync(page('production'), PAGE('left behind'));
    const res = run(args('push', 'production'), E());
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(path.join(editDir('production'), 'tree'))).toBe(false);
    expect(fs.readdirSync(state)).toEqual(reports('production'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('keeps a production download that was never changed or pushed', () => {
    // Defect caught: a push typed too early deleting pages about to be edited.
    expect(runAtTerminal(pullArgs('production'), 'yes\n', E()).status).toBe(0);
    expect(run(args('check', 'production'), E()).status).toBe(0);
    const res = push('production');
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('Nothing to push');
    expect(fs.existsSync(page('production'))).toBe(true);
  });

  /**
   * An rm that, given a path ending in FAKE_RM_STOP, deletes the files under it
   * and then interrupts the script that called it, as a terminate signal there
   * would.
   */
  function interruptibleRm() {
    writeExec(path.join(work, 'pathbin', 'rm'), [
      '#!/usr/bin/env bash',
      'for a in "$@"; do',
      '  if [[ -n "${FAKE_RM_STOP:-}" && "$a" == *"$FAKE_RM_STOP" ]]; then',
      '    find "$a" -type f -delete; kill -TERM "$PPID"; exit 0',
      '  fi',
      'done',
      'exec /bin/rm "$@"',
    ].join('\n') + '\n');
  }

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['before the first page goes', '/state/invalidation-pending.txt'],
    ['while the pages go', '/production/tree'],
    ['after the pages, while the records go', '/state/ledger.tsv'],
  ])('a production push interrupted %s is finished by the next push', (_when, stop) => {
    // Defect caught: members' details left on the machine for good, because the
    // next push reads the half-deleted folder as a broken edit and refuses it.
    interruptibleRm();
    corrected('production');
    const cut = push('production', { FAKE_RM_STOP: stop });
    expect(cut.status, cut.out).toBe(143);
    const again = push('production');
    expect(again.status, again.out).toBe(0);
    expect(fs.existsSync(path.join(editDir('production'), 'tree'))).toBe(false);
    expect(reports('production')).toHaveLength(1);
    expect(fs.readdirSync(path.join(editDir('production'), 'state'))).toEqual(reports('production'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('keeps every page when S3 refused one of the changes', () => {
    // Defect caught: the correction that did not go live deleted with the one
    // that did.
    expect(runAtTerminal([...args('pull', 'production'), '--prefix', 'news/'], 'yes\n', E()).status).toBe(0);
    const index = path.join(editDir('production'), 'tree', 'news', 'index.html');
    fs.writeFileSync(index, PAGE('index, corrected'));
    fs.writeFileSync(page('production'), PAGE('item, corrected'));
    expect(run(args('check', 'production'), E()).status).toBe(0);
    seed('news/item.html', PAGE('changed by someone else'));
    const res = push('production');
    expect(res.status).toBe(1);
    expect(bucketBody('news/index.html')).toBe(PAGE('index, corrected'));
    expect(bucketBody('news/item.html')).toBe(PAGE('changed by someone else'));
    expect(fs.existsSync(page('production'))).toBe(true);
    expect(fs.readFileSync(page('production'), 'utf8')).toBe(PAGE('item, corrected'));
  });

  const reportPath = (target: string) => path.join(editDir(target), 'state', reports(target)[0]);

  it.skipIf(!HAS_PTY_DRIVER)('keeps a page that was changed again while its push was being proved', () => {
    // Defect caught: work saved during the proof deleted although it never went live.
    corrected('production');
    const edge = path.join(work, 'bin', 'edge');
    writeExec(edge, fs.readFileSync(edge, 'utf8').replace('#!/usr/bin/env bash\n',
      `#!/usr/bin/env bash\nprintf 'later work' > ${JSON.stringify(page('production'))}\n`));
    const res = push('production');
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected on production'));
    expect(fs.readFileSync(page('production'), 'utf8')).toBe('later work');
    expect(res.out).toContain('not pushed');
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['proved', {} as Record<string, string>],
    ['unproved', { FAKE_EDGE_FAIL: '1' } as Record<string, string>],
  ])('keeps the pages of a rolled-back push that was %s, and never calls them live', (_how, first) => {
    // Defect caught: the only copy of a correction deleted as live after the
    // archive went back to the old page.
    corrected('staging');
    push('staging', first);
    expect(runAtTerminal(['rollback', '--target', 'staging', '--report', reportPath('staging')], 'APPLY\n', E()).status).toBe(0);
    const again = push('staging');
    expect(again.status).toBe(1);
    expect(again.out).toContain('rolled back');
    expect(again.out).not.toContain('holds no change the bucket lacks');
    // Nor does a production push of the same edit take them.
    corrected('production');
    const live = push('production');
    expect(live.status, live.out).toBe(0);
    expect(fs.readFileSync(page('staging'), 'utf8')).toBe(PAGE('item, corrected on staging'));
    expect(live.out).toContain('rolled back');
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['production', 'while the pages go', '/staging/tree'],
    ['production', 'while the records go', '/staging/state/ledger.tsv'],
    ['staging', 'while the pages go', '/staging/tree'],
    ['staging', 'while the records go', '/staging/state/ledger.tsv'],
  ])('a %s push finishes deleting the staging pages when that was interrupted %s', (next, _when, stop) => {
    // Defect caught: old members' details left in the staging folder for good.
    interruptibleRm();
    corrected('staging');
    expect(push('staging').status).toBe(0);
    corrected('production');
    expect(push('production', { FAKE_RM_STOP: stop }).status).toBe(143);
    const res = push(next);
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(path.join(editDir('staging'), 'tree'))).toBe(false);
    expect(fs.readdirSync(path.join(editDir('staging'), 'state'))).toEqual(reports('staging'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('works when the home directory is reached through a link', () => {
    // Defect caught: a person whose home is a link agrees, then is refused.
    const linked = path.join(work, 'linked-home');
    fs.symlinkSync(home(), linked);
    const res = runAtTerminal(pullArgs('staging'), 'yes\n', { HOME: linked });
    expect(res.status, res.out).toBe(0);
    expect(fs.readFileSync(page('staging'), 'utf8')).toBe(PAGE('item'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('deletes the staging pages when staging is pushed after production is done', () => {
    // Defect caught: pages kept for a production push that already happened.
    corrected('production');
    expect(push('production').status).toBe(0);
    corrected('staging');
    const res = push('staging');
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain('still has to go to production');
    expect(fs.existsSync(path.join(editDir('staging'), 'tree'))).toBe(false);
  });

  it.skipIf(!HAS_PTY_DRIVER)('keeps the pages when the only push wrote nothing', () => {
    // Defect caught: a refused push later read as one that went live.
    corrected('production');
    seed('news/item.html', PAGE('changed by someone else'));
    expect(push('production').status).toBe(1);
    fs.writeFileSync(page('production'), PAGE('item'));
    expect(run(args('check', 'production'), E()).status).toBe(0);
    expect(push('production').out).toContain('Nothing to push');
    expect(fs.existsSync(page('production'))).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER)('keeps the staging folder while its push has not been proved at the edge', () => {
    // Defect caught: the record of a refresh staging still needs deleted, so
    // staging goes on serving the old page and nothing says so.
    corrected('staging');
    expect(push('staging', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    // The stand-in keeps one bucket; the two environments each have their own.
    const stagingBucket = readState();
    corrected('production');
    const res = push('production');
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(page('staging'))).toBe(true);
    expect(res.out).toContain('push it to staging again');
    writeState(stagingBucket);
    const again = push('staging');
    expect(again.status, again.out).toBe(0);
    expect(fs.existsSync(path.join(editDir('staging'), 'tree'))).toBe(false);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('archive-edit.sh publish: one page in one command', () => {
  const home = () => path.join(work, 'home');
  const edits = () => path.join(home(), 'footbag-project-dev', 'private', 'archive-edits');
  const mine = () => path.join(work, 'my page.html');
  /** What was last downloaded into the copy of the archive: this page, as it then was. */
  const record = () => path.join(home(), 'footbag-project-dev', 'private', 'archive-copy', '.footbag-copy', 'record.jsonl');
  const E = (extra: Record<string, string> = {}) => ({ HOME: home(), ...extra });
  const args =(target = 'staging', key = 'news/item.html') => ['publish', '--target', target, '--key', key, '--file', mine()];
  /** A publish asks on either site, so a person is always there to type. */
  const typing = (what: string[], extra: Record<string, string> = {}) => runAtTerminal(what, 'APPLY\n', E(extra));
  const staging = (extra: Record<string, string> = {}) => typing(args(), extra);
  const production = (typed: string, extra: Record<string, string> = {}) => runAtTerminal(args('production'), typed, E(extra));
  const files = () => (fs.existsSync(edits()) ? fs.readdirSync(edits(), { recursive: true, withFileTypes: true }) : [])
    .filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
  /** The undo records of the publishes that wrote. */
  const reports = () => files().filter((f) => /push-[^/]*Z\.tsv$/.test(f));
  const undo = (report: string) => run(['rollback', '--target', 'staging', '--report', report], E());
  const STALE = 'The live page changed after you last downloaded it';
  const UNKNOWN = 'no downloaded copy of the live page to compare with';
  const TRIED = 'This exact file was published to staging from this computer';
  const UNTRIED = 'This file was not published to staging from this computer';

  beforeEach(() => {
    fs.mkdirSync(home());
    fs.mkdirSync(path.dirname(record()), { recursive: true });
    const etag = JSON.parse(readState().objects['news/item.html'].at(-1).etag as string);
    fs.writeFileSync(record(), `${JSON.stringify({ key: 'news/item.html', etag, md5: '', stat: [] })}\n`);
    fs.writeFileSync(mine(), PAGE('item, corrected'));
  });

  it('publishes to staging in one go, shows the change, and leaves only the undo record', () => {
    const res = staging();
    expect(res.status, res.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
    expect(res.out).toContain('+<html><head><meta charset="utf-8"></head><body>item, corrected</body></html>');
    // Defect caught: a warning on every publish, which teaches the reader to skip it.
    expect(res.out).not.toContain(STALE);
    expect(res.out).not.toContain(UNKNOWN);
    // Defect caught: old members' pages left on the machine.
    expect(files()).toHaveLength(1);
    expect(files()).toEqual(reports());
    expect(fs.readFileSync(mine(), 'utf8')).toBe(PAGE('item, corrected'));
    const put = callsOf('s3api put-object')[0];
    expect(put[put.indexOf('--if-match') + 1]).toBe('"seed-v4"');

    const back = undo(reports()[0]);
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('asks one question on production, after showing the change', () => {
    // Defect caught: the disk and download questions in front of a one-page fix,
    // or the change shown only after it was approved.
    const res = production('APPLY\n');
    expect(res.status, res.out).toBe(0);
    expect(res.out.match(/Type (APPLY|yes)|Type yes or no/g)).toHaveLength(1);
    expect(res.out.slice(0, res.out.indexOf('Type APPLY'))).toContain('item, corrected</body>');
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
    expect(files()).toEqual(reports());
  });

  it('needs a target, a key and a file, and takes no folder', () => {
    for (const bad of [
      ['publish', '--key', 'news/item.html', '--file', mine()],
      ['publish', '--target', 'staging', '--file', mine()],
      ['publish', '--target', 'staging', '--key', 'news/item.html'],
      [...args(), '--edit', 'x'],
      [...args(), '--dest', dest()],
    ]) expect(run(bad, E()).status, bad.join(' ')).toBe(2);
    expect(calls()).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['APPLY is not typed on production', () => production('no\n')],
    ['APPLY is not typed on staging', () => runAtTerminal(args(), 'no\n', E())],
    ['production has nobody to ask', () => run(args('production'), E())],
    ['staging has nobody to ask', () => run(args(), E())],
    ['the archive has no such page', () => typing(args('staging', 'news/itme.html'))],
    ['the page is one Terraform owns', () => typing(args('staging', '_gate/denied.html'))],
    ['the page fails its check', () => { fs.writeFileSync(mine(), PAGE('<script>alert(1)</script>')); return staging(); }],
    ['the archive is not yet edited this way', () => { writeState({ ...readState(), param: 'crawl' }); return staging(); }],
    ['the file is not there', () => { fs.rmSync(mine()); return staging(); }],
  ] as Array<[string, () => { status: number | null; out: string }]>)('changes nothing and leaves nothing behind when %s', (_why, attempt) => {
    // Defect caught: a refused publish that wrote, or left members' pages on the machine.
    const res = attempt();
    expect(res.status, res.out).toBe(1);
    expect(callsOf('s3api put-object')).toEqual([]);
    expect(callsOf('cloudfront create-invalidation')).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('says there is nothing to publish when the archive already holds the file', () => {
    fs.writeFileSync(mine(), PAGE('item'));
    const res = staging();
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('Nothing to publish');
    expect(callsOf('s3api put-object')).toEqual([]);
    expect(files()).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['is not the one last downloaded', STALE, () => {}],
    ['was never downloaded', UNKNOWN, () => fs.rmSync(record())],
  ])('warns when the live page %s and was not published here, and only then', (_why, warning, given) => {
    // Defect caught: details someone removed put back by an old copy, with no word said.
    given();
    seed('news/item.html', PAGE('details removed'));
    const res = production('no\n');
    const at = res.out.indexOf(warning);
    expect(at, res.out).toBeGreaterThan(-1);
    expect(at).toBeLessThan(res.out.indexOf('Type APPLY'));
    expect(staging().status).toBe(0);
    fs.writeFileSync(mine(), PAGE('item, corrected again'));
    const next = staging();
    expect(next.status, next.out).toBe(0);
    expect(next.out).not.toContain(warning);
  });

  it('publishes nothing when the record of what was downloaded is damaged', () => {
    // Defect caught: a damaged record read as an empty one, so a page changed since is not named.
    fs.writeFileSync(record(), `{broken\n${fs.readFileSync(record(), 'utf8')}`);
    const res = staging();
    expect(res.status).toBe(1);
    expect(res.out).toContain('could not be read');
    expect(callsOf('s3api put-object')).toEqual([]);
  });

  it('refuses to overwrite a change made since it fetched the page', () => {
    // Defect caught: someone else's correction lost to a write that landed on top of it.
    const real = path.join(bin, 'aws-real');
    const raced = path.join(work, 'raced');
    fs.renameSync(path.join(bin, 'aws'), real);
    writeExec(path.join(bin, 'race.py'), [
      'import json, os',
      "here = os.environ['STUB_STATE']; p = os.path.join(here, 'state.json'); s = json.load(open(p))",
      "b = os.path.join(here, 'blobs', 'raced'); open(b, 'w').write('someone else')",
      "s['objects']['news/item.html'].append({'v': 'v99', 'etag': '\"other\"', 'blob': b, 'ct': 'text/html'})",
      "json.dump(s, open(p, 'w'))",
    ].join('\n') + '\n');
    writeExec(path.join(bin, 'aws'), [
      '#!/usr/bin/env bash',
      `if [[ "$2" == put-object && ! -e "${raced}" ]]; then touch "${raced}"; python3 "${path.join(bin, 'race.py')}"; fi`,
      `exec "${real}" "$@"`,
    ].join('\n') + '\n');
    const res = staging();
    expect(res.status).toBe(1);
    expect(bucketBody('news/item.html')).toBe('someone else');
    // Defect caught: members' pages left on the machine by a publish that wrote nothing.
    expect(files()).toEqual([]);
  });

  it('keeps the undo record when nobody can tell whether the write landed', () => {
    // Defect caught: a page changed on the site and the only record that undoes it deleted.
    const res = staging({ FAKE_LOSE_ANSWER: 's3api put-object news/item.html', FAKE_HEAD_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
    expect(reports()).toHaveLength(1);
    const back = undo(reports()[0]);
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
  });

  it.skipIf(!HAS_PTY_DRIVER)('says on production whether staging had this exact file, and does not count one that was undone', () => {
    // Defect caught: an untried or rejected page going live while the person
    // believes it was tried.
    expect(production('no\n').out).toContain(UNTRIED);
    expect(staging().status).toBe(0);
    const report = reports()[0];
    seed('news/item.html', PAGE('item'));
    expect(production('no\n').out).toContain(TRIED);
    fs.writeFileSync(mine(), PAGE('a different correction'));
    expect(production('no\n').out).toContain(UNTRIED);

    fs.writeFileSync(mine(), PAGE('item, corrected'));
    seed('news/item.html', PAGE('item, corrected'));
    const s = readState();
    s.objects['news/item.html'].at(-1).etag = md5(PAGE('item, corrected'));
    writeState(s);
    expect(undo(report).status).toBe(0);
    expect(production('no\n').out).toContain(UNTRIED);
  });

  it.skipIf(!HAS_PTY_DRIVER)('does not call a file tried on staging when only production ever had it', () => {
    // Defect caught: a page never tried on staging going live again as a tried one.
    expect(production('APPLY\n').status).toBe(0);
    seed('news/item.html', PAGE('item'));
    const res = production('no\n');
    expect(res.out).toContain(UNTRIED);
    expect(res.out).not.toContain(TRIED);
  });

  it('names a command that finishes a publish whose proof failed, and that command clears up', () => {
    // Defect caught: the old page still served and no way to finish but a fresh edit.
    const res = staging({ FAKE_EDGE_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('The site now serves this page');
    const name = res.out.match(/bash scripts\/archive-edit\.sh push --target staging --edit (publish-[a-z0-9-]+)/)![1];
    const again = run(['push', '--target', 'staging', '--edit', name], E());
    expect(again.status, again.out).toBe(0);
    expect(callsOf('s3api put-object')).toHaveLength(1);
    expect(files()).toHaveLength(1);
    expect(files()).toEqual(reports());
  });

  it.each([
    ['its refresh failed', { FAKE_INVALIDATION_FAIL: '1' }],
    ['the machine stopped as the page was written', { FAKE_KILL: 's3api put-object news/item.html' }],
  ] as Array<[string, Record<string, string>]>)('refreshes and proves the page when the same publish is run again after %s', (_why, broken) => {
    // Defect caught: a repeat that says all is done while the site serves the old page for a year.
    expect(staging(broken).status).not.toBe(0);
    const again = staging();
    expect(again.status, again.out).toBe(0);
    expect(expectedPages()).toEqual({ 'news/item.html': md5(PAGE('item, corrected')) });
    expect(callsOf('s3api put-object')).toHaveLength(1);
    expect(files()).toEqual(reports());
    // The undo it prints is the first run's, and it works.
    const report = again.out.match(/To undo: bash scripts\/archive-edit\.sh rollback --target staging --report (\S+)/)![1];
    expect(undo(report).status).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
  });

  it('does not call the page served when the refresh of an already published file fails', () => {
    // Defect caught: a repeat that claims the site is right without having read it.
    fs.writeFileSync(mine(), PAGE('item'));
    const res = staging({ FAKE_EDGE_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('The site now serves this page');

    // The same for a page whose fingerprint is its content's, which a proof can vouch for.
    fs.writeFileSync(mine(), PAGE('item, corrected'));
    expect(staging().out).toContain('The site now serves this page');
    const again = staging({ FAKE_EDGE_FAIL: '1' });
    expect(again.status).toBe(1);
    expect(again.out).not.toContain('The site now serves this page');
  });

  it.each([['FAKE_KILL'], ['FAKE_LOSE_ANSWER']])('finishes an undo whose restored copy S3 gave a new fingerprint (%s)', (how) => {
    // Defect caught: a large file, uploaded in parts, whose undo refuses to
    // finish because it takes its own restored copy for someone else's change.
    writeExec(path.join(bin, 'aws'), STUB_AWS.replace("src['ct'], src['etag'])", "src['ct'], None)"));
    expect(staging().status).toBe(0);
    const first = run(['rollback', '--target', 'staging', '--report', reports()[0]], E({ [how]: 's3api copy-object news/item.html' }));
    // A restore whose answer was lost is recognised in the same run.
    if (how === 'FAKE_LOSE_ANSWER') expect(first.status, first.out).toBe(0);
    const again = undo(reports()[0]);
    expect(again.status, again.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(expectedPages()).toEqual({ 'news/item.html': md5(PAGE('item')) });
  });

  it.each([
    ['is undone', () => undo(reports()[0])],
    ['is replaced by a newer publish', () => { fs.writeFileSync(mine(), PAGE('third')); return staging(); }],
  ] as Array<[string, () => { status: number | null; out: string }]>)('deletes the pages of an unproved publish once it %s', (_how, next) => {
    // Defect caught: old members' pages left on the machine with nothing left to delete them.
    expect(staging({ FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    const res = next();
    expect(res.status, res.out).toBe(0);
    expect(files().filter((f) => f.includes('/tree/'))).toEqual([]);
    expect(reports().length).toBeGreaterThan(0);
  });

  it('refuses before any write when the distribution to refresh cannot be found', () => {
    // Defect caught: a page live in the archive with no way to refresh or prove it.
    const tf = path.join(bin, 'terraform');
    writeExec(tf, fs.readFileSync(tf, 'utf8').replace('archive_distribution_id) echo EDISTSTUB', 'archive_distribution_id) exit 1'));
    expect(staging().status).toBe(1);
    expect(callsOf('s3api put-object')).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['its proof on staging failed', () => { staging({ FAKE_EDGE_FAIL: '1' }); seed('news/item.html', PAGE('item')); }],
    ['its proof on staging failed and another version was then published over it', () => {
      staging({ FAKE_EDGE_FAIL: '1' });
      fs.writeFileSync(mine(), PAGE('third'));
      staging();
      seed('news/item.html', PAGE('item'));
      fs.writeFileSync(mine(), PAGE('item, corrected'));
    }],
    ['its undo on staging stopped part way', () => {
      staging();
      run(['rollback', '--target', 'staging', '--report', reports()[0]], E({ FAKE_KILL: 's3api copy-object news/item.html' }));
    }],
  ] as Array<[string, () => void]>)('does not call a file tried on staging when %s', (_why, before) => {
    // Defect caught: a page nobody saw on staging going live as a tried one.
    before();
    expect(production('no\n').out).toContain(UNTRIED);
  });

  it('repeats the flags it was given in the commands it prints', () => {
    // Defect caught: a finishing or undo command that is refused for want of the key.
    const pem = path.join(work, 'mine.pem');
    fs.writeFileSync(pem, 'x');
    const res = typing([...args(), '--signing-key', pem], { FAKE_EDGE_FAIL: '1' });
    expect(res.out).toMatch(new RegExp(`push --target staging --edit \\S+ --signing-key ${pem}`));
    expect(res.out).toMatch(new RegExp(`rollback --target staging --report \\S+ --signing-key ${pem}`));
    const again = typing([...args(), '--signing-key', pem]);
    expect(again.out).toMatch(new RegExp(`To undo: .* --report \\S+ --signing-key ${pem}`));
    fs.writeFileSync(mine(), PAGE('as an operator'));
    const named = typing([...args(), '--profile', 'footbag-operator']);
    expect(named.out).toMatch(/To undo: .* --report \S+ --profile footbag-operator/);
  });

  it('refuses an undo and a push before any write when the distribution to refresh cannot be found', () => {
    // Defect caught: a page changed in the archive while members go on being served the other one.
    expect(staging().status).toBe(0);
    const d = path.join(work, 'named');
    expect(run(['pull', '--target', 'staging', '--prefix', 'news/index.html', '--dest', d]).status).toBe(0);
    fs.writeFileSync(path.join(d, 'tree', 'news', 'index.html'), PAGE('index, corrected'));
    expect(run(['check', '--dest', d]).status).toBe(0);
    const tf = path.join(bin, 'terraform');
    writeExec(tf, fs.readFileSync(tf, 'utf8').replace('archive_distribution_id) echo EDISTSTUB', 'archive_distribution_id) exit 1'));
    expect(undo(reports()[0]).status).toBe(1);
    expect(callsOf('s3api copy-object')).toEqual([]);
    expect(run(['push', '--target', 'staging', '--dest', d]).status).toBe(1);
    expect(callsOf('s3api put-object')).toHaveLength(1);
  });

  it('leaves alone a publish of the same page that has not reached its write', () => {
    // Defect caught: a second publish losing its files under it when the first one finishes.
    const other = path.join(edits(), 'publish-20261101t000000z-1', 'staging');
    fs.mkdirSync(path.join(other, 'tree', 'news'), { recursive: true });
    fs.mkdirSync(path.join(other, 'state'));
    fs.writeFileSync(path.join(other, 'tree', 'news', 'item.html'), PAGE('theirs'));
    const res = staging();
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(path.join(other, 'tree', 'news', 'item.html'))).toBe(true);
  });

  it('does not offer an undo that was already used', () => {
    // Defect caught: the command that puts the old page back naming a record that no longer does.
    expect(staging({ FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    run(['rollback', '--target', 'staging', '--report', reports()[0]], E({ FAKE_EDGE_FAIL: '1' }));
    // Another computer publishes the same page meanwhile.
    fs.mkdirSync(path.join(work, 'elsewhere'));
    expect(staging({ HOME: path.join(work, 'elsewhere') }).status).toBe(0);
    const res = staging();
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('The site now serves this page');
    expect(res.out).not.toContain('To undo:');
  });

  it('shows the changed lines whatever the case of the extension, and changes the eye cannot see', () => {
    // Defect caught: a change published with nothing on the screen to read.
    seed('news/Page.Html', PAGE('old text'));
    fs.writeFileSync(mine(), PAGE('new text'));
    expect(typing(args('staging', 'news/Page.Html')).out).toContain('new text</body>');

    seed('news/item.html', PAGE('it\x07em'));
    fs.writeFileSync(mine(), PAGE('item'));
    expect(staging().out).toContain('it?em</body>');

    seed('news/item.html', `${PAGE('a').replace('\n', '\r\n')}<p>b</p>\n`);
    fs.writeFileSync(mine(), `${PAGE('a')}<p>b</p>\r\n`);
    expect(staging().out).toMatch(/line endings/i);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('archive-edit.sh publish: everything changed in the copy of the archive', () => {
  const home = () => path.join(work, 'home');
  const priv = (...parts: string[]) => path.join(home(), 'footbag-project-dev', 'private', ...parts);
  const crawl = () => path.join(work, 'crawl');
  const E = (extra: Record<string, string> = {}) => ({ HOME: home(), ...extra });
  /** The person writes this file in their copy. */
  const put = (key: string, body: string | Buffer) => {
    fs.mkdirSync(path.dirname(priv('archive-copy', key)), { recursive: true });
    fs.writeFileSync(priv('archive-copy', key), body);
  };
  const inCopy = (key: string) => fs.readFileSync(priv('archive-copy', key), 'utf8');
  const RECORD = ['archive-copy', '.footbag-copy', 'record.jsonl'];
  /** The copy as a finished download of these pages leaves it: each page and the line that records it. */
  const downloaded = (pages: Array<{ key: string; body: string | Buffer; etag: string }>) => {
    fs.mkdirSync(path.dirname(priv(...RECORD)), { recursive: true });
    fs.writeFileSync(priv(...RECORD), pages.map(({ key, body, etag }) => {
      put(key, body);
      const s = fs.statSync(priv('archive-copy', key), { bigint: true });
      const sum = createHash('md5').update(body).digest('hex');
      return `{"key": "${key}", "etag": ${etag}, "md5": "${sum}", "stat": [${s.size}, ${s.mtimeNs}, ${s.ctimeNs}]}\n`;
    }).join(''));
  };
  const typing = (target: string, typed: string, extra: Record<string, string> = {}) => {
    const res = runAtTerminal(['publish', '--target', target], typed, E(extra));
    return { ...res, out: res.out.replace(/\r/g, '') };
  };
  const publish = (target = 'staging', extra: Record<string, string> = {}) => typing(target, 'APPLY\n', extra);
  const onProduction = (typed: string, extra: Record<string, string> = {}) => typing('production', typed, extra);
  const under = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }) : [])
    .filter((f) => !f.isDirectory()).map((f) => path.relative(dir, path.join(f.parentPath, f.name))).sort();
  /** What still counts as changed in the copy and not published, as the script reads it. */
  const waiting = () => {
    const r = spawnSync('python3', [path.join(REPO_ROOT, 'scripts/lib/archive_copy_state.py'), 'edits', '--copy', priv('archive-copy')], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.split('\0').filter((l) => /^[ENL]/.test(l)).map((l) => l.split('\t')[2]).sort();
  };
  const kept = () => under(priv('archive-edits'));
  /** The undo commands a run ends with, in the order it gives them. */
  const undos = (out: string) => [...out.matchAll(/To undo: bash scripts\/archive-edit\.sh rollback --target (\S+) --report (\S+)/g)]
    .map((m) => ['rollback', '--target', m[1], '--report', m[2]]);
  const FRONT = PAGE('<a href="news/">news</a>');
  const NEWS = PAGE('<a href="old.html">old</a><a href="item.html">item</a>');
  /** Two changed pages, a new one, and one whose change the archive already holds. */
  const editPages = () => {
    put('news/item.html', PAGE('item, corrected'));
    put('news/old.html', PAGE('old, corrected'));
    put('news/2027/new.html', PAGE('<a href="../item.html">item</a>'));
    put('index.html', FRONT);
  };
  const ALL = ['index.html', 'news/2027/new.html', 'news/item.html', 'news/old.html'];
  const expectOriginal = () => {
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(bucketBody('news/old.html')).toBe(PAGE('old'));
    expect(bucketBody('news/2027/new.html')).toBeNull();
    expect(bucketBody('index.html')).toBe(FRONT);
  };

  beforeEach(() => {
    for (const [key, body] of [['index.html', FRONT], ['news/index.html', NEWS], ['news/item.html', PAGE('item')], ['news/old.html', PAGE('old')]]) {
      fs.mkdirSync(path.dirname(path.join(crawl(), key)), { recursive: true });
      fs.writeFileSync(path.join(crawl(), key), body);
    }
    const etag = (key: string) => readState().objects[key].at(-1).etag as string;
    downloaded([
      // The front page as it was before the archive's present one.
      { key: 'index.html', body: PAGE('older front page'), etag: '"older"' },
      { key: 'news/index.html', body: NEWS, etag: etag('news/index.html') },
      { key: 'news/item.html', body: PAGE('item'), etag: etag('news/item.html') },
      { key: 'news/old.html', body: PAGE('old'), etag: etag('news/old.html') },
      { key: 'news/photo.jpg', body: JPEG, etag: etag('news/photo.jpg') },
    ]);
  });

  it('writes only what differs, proves the whole set, and one command undoes all of it', () => {
    // Defect caught: a changed page left unpublished, or a set that cannot be undone.
    editPages();
    const res = publish();
    expect(res.status, res.out).toBe(0);
    expect(callsOf('s3api put-object').map((c) => c[c.indexOf('--key') + 1]).sort())
      .toEqual(['news/2027/new.html', 'news/item.html', 'news/old.html']);
    expect(Object.keys(expectedPages()).sort()).toEqual(ALL);
    expect(expectedPages()['news/2027/new.html']).toBe(md5(PAGE('<a href="../item.html">item</a>')));
    expect(res.out).toMatch(/NEW +news\/2027\/new\.html/);
    expect(res.out).not.toMatch(/NEW +news\/item\.html/);
    expect(res.out).toMatch(/already live +index\.html/);
    expect(res.out).toContain('+<html><head><meta charset="utf-8"></head><body>old, corrected</body></html>');
    // Defect caught: a page tried on staging counted as published, so production
    // never gets it, or members' pages left behind.
    expect(waiting()).toEqual(ALL);
    expect(kept()).toHaveLength(1);
    expect(kept()[0]).toMatch(/push-[^/]*Z\.tsv$/);

    expect(undos(res.out)).toHaveLength(1);
    const back = run(undos(res.out)[0], E());
    expect(back.status, back.out).toBe(0);
    expectOriginal();
  });

  it('publishes a set that holds nothing but new files', () => {
    put('news/2027/new.html', PAGE('new'));
    const res = publish();
    expect(res.status, res.out).toBe(0);
    expect(bucketBody('news/2027/new.html')).toBe(PAGE('new'));
  });

  it('finds an edit that leaves a page the same length, and not a page only saved again', () => {
    // Defect caught: a corrected digit never published, or a page opened and saved listed as changed.
    put('news/item.html', PAGE('itym'));
    put('news/old.html', PAGE('old'));
    const res = publish();
    expect(res.status, res.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('itym'));
    expect(res.out).not.toContain('news/old.html');
  });

  it('asks once on production, then counts the pages as published and keeps them in the copy and beside the undo report', () => {
    // Defect caught: a published page still taken for an edit, later replacing a newer correction.
    editPages();
    put('.notes.txt', 'mine');
    for (const key of ['.trash/old.html', 'news/item.html.bak', 'news/item.html~', 'news/item.swp']) put(key, PAGE('an editor backup'));
    // Emacs marks a page it has open with a link that leads nowhere.
    fs.symlinkSync('me@host.123', priv('archive-copy', 'news', '.#item.html'));
    const res = onProduction('APPLY\n');
    expect(res.status, res.out).toBe(0);
    expect(res.out.match(/Type (APPLY|yes)/g)).toHaveLength(1);
    const before = res.out.slice(0, res.out.indexOf('Type APPLY'));
    expect(before).toContain('item, corrected</body>');
    expect(before).toMatch(/NEW +news\/2027\/new\.html/);
    // Defect caught: an editor's own files published, or left out with nothing said.
    expect(before).toMatch(/Left out.*\n {2}\.notes\.txt\n {2}\.trash\/old\.html\n {2}news\/\.#item\.html\n {2}news\/item\.html\.bak\n {2}news\/item\.html~\n {2}news\/item\.swp\n/);
    expect(waiting()).toEqual([]);
    expect(inCopy('news/item.html')).toBe(PAGE('item, corrected'));
    expect(inCopy('.notes.txt')).toBe('mine');
    const published = path.join(path.dirname(path.dirname(undos(res.out)[0][4])), 'published');
    expect(under(published)).toEqual(ALL);
    expect(fs.readFileSync(path.join(published, 'news/item.html'), 'utf8')).toBe(PAGE('item, corrected'));
    expect(kept()).toHaveLength(ALL.length + 1);
  });

  it.each(['staging', 'production'])('shows every change on %s before it asks, and writes nothing without a typed APPLY', (target) => {
    // Defect caught: a set live on either site before anyone has read what it changes.
    editPages();
    const long = Array.from({ length: 300 }, (_, n) => `line ${n + 1} of the correction`);
    put('news/old.html', PAGE(`${long.join('\n')}\nold, corrected`));
    const refused = typing(target, 'no\n');
    expect(refused.status, refused.out).toBe(1);
    const before = refused.out.slice(0, refused.out.indexOf('Type APPLY'));
    for (const shown of ['-<html><head><meta charset="utf-8"></head><body>old</body></html>', 'old, corrected</body>', 'item, corrected</body>', 'New file news/2027/new.html']) {
      expect(before).toContain(shown);
    }
    expect(long.filter((line) => !before.includes(line))).toEqual([]);
    const nobody = run(['publish', '--target', target], E());
    expect(nobody.status, nobody.out).toBe(1);
    expect(callsOf('s3api put-object')).toEqual([]);
    expect(callsOf('cloudfront create-invalidation')).toEqual([]);
    expect(waiting()).toEqual(ALL);
    expect(kept()).toEqual([]);
  });

  it('never moves a file named with --file', () => {
    // Defect caught: the person's own working copy taken away from where they keep it.
    const mine = path.join(work, 'mine.html');
    fs.writeFileSync(mine, PAGE('item, corrected'));
    const res = runAtTerminal(['publish', '--target', 'production', '--key', 'news/item.html', '--file', mine], 'APPLY\n', E());
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(mine)).toBe(true);
  });

  it.each([
    ['news/bad.html', () => put('news/bad.html', PAGE('<script>alert(1)</script>'))],
    ['news/notes.docx', () => put('news/notes.docx', 'x')],
    ['_gate/denied.html', () => put('_gate/denied.html', PAGE('denied'))],
    ['news/linked.html', () => fs.symlinkSync(path.join(work, 'elsewhere.html'), priv('archive-copy', 'news', 'linked.html'))],
  ] as Array<[string, () => void]>)('publishes nothing of the set when one file is bad, and names it (%s)', (bad, plant) => {
    // Defect caught: half a set live, or a refusal that does not say which file to fix.
    fs.writeFileSync(path.join(work, 'elsewhere.html'), PAGE('private'));
    editPages();
    plant();
    const res = publish();
    expect(res.status, res.out).toBe(1);
    const errors = res.out.slice(res.out.search(/ERROR/));
    expect(errors).toContain(bad);
    expect(errors).not.toContain('news/old.html');
    expect(callsOf('s3api put-object')).toEqual([]);
    expect(callsOf('cloudfront create-invalidation')).toEqual([]);
    expect(kept()).toEqual([]);
    expect(waiting()).toContain('news/item.html');
  });

  it('says nothing is changed, and reaches nothing, when no page is edited or one is only missing', () => {
    // Defect caught: a page deleted from the copy withdrawn from the archive, or
    // success reported as if something had been published.
    fs.rmSync(priv('archive-copy', 'news/old.html'));
    put('.DS_Store', 'x');
    const res = publish();
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('Nothing to publish');
    expect(res.out).toContain('1 page(s) are missing from your copy. That withdraws nothing');
    expect(calls()).toEqual([]);
  });

  it('refuses, naming the download, when there is no copy or nothing records what was downloaded into it', () => {
    // Defect caught: a hundred thousand unrecorded pages all taken for new ones.
    editPages();
    fs.rmSync(priv(...RECORD));
    for (const prepare of [() => {}, () => fs.rmSync(priv('archive-copy'), { recursive: true })]) {
      prepare();
      const res = publish();
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain('bash scripts/fetch-archive-copy.sh');
    }
    expect(calls()).toEqual([]);
  });

  it('refuses a copy that is a link', () => {
    // Defect caught: whatever a link points at published to the archive.
    editPages();
    fs.renameSync(priv('archive-copy'), path.join(work, 'shared'));
    fs.symlinkSync(path.join(work, 'shared'), priv('archive-copy'));
    const res = publish();
    expect(res.status).toBe(1);
    expect(res.out).toContain('is a link');
    expect(calls()).toEqual([]);
  });

  it('does not overwrite a page changed during the run, and undoes what it had written', () => {
    // Defect caught: someone else's correction lost to a set that landed on top of it.
    editPages();
    const real = path.join(bin, 'aws-real');
    fs.renameSync(path.join(bin, 'aws'), real);
    writeExec(path.join(bin, 'race.py'), [
      'import json, os',
      "here = os.environ['STUB_STATE']; p = os.path.join(here, 'state.json'); s = json.load(open(p))",
      "b = os.path.join(here, 'blobs', 'raced'); open(b, 'w').write('someone else')",
      "s['objects']['news/old.html'].append({'v': 'v99', 'etag': '\"other\"', 'blob': b, 'ct': 'text/html'})",
      "json.dump(s, open(p, 'w'))",
    ].join('\n') + '\n');
    writeExec(path.join(bin, 'aws'), [
      '#!/usr/bin/env bash',
      `if [[ "$2" == put-object && "$*" == *news/old.html* ]]; then python3 "${path.join(bin, 'race.py')}"; fi`,
      `exec "${real}" "$@"`,
    ].join('\n') + '\n');
    const res = publish();
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/news\/old\.html: not written/);
    expect(res.out).not.toContain('The site now serves this page');
    expect(bucketBody('news/old.html')).toBe('someone else');
    const report = kept().find((f) => /push-[^/]*Z\.tsv$/.test(f))!;
    const back = run(['rollback', '--target', 'staging', '--report', priv('archive-edits', report)], E());
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(bucketBody('news/2027/new.html')).toBeNull();
    expect(bucketBody('news/old.html')).toBe('someone else');
  });

  it('finishes a publish that stopped part way, and its undo commands put everything back', () => {
    // Defect caught: pages written before the stop never refreshed, or left out of the undo.
    editPages();
    expect(publish('staging', { FAKE_KILL: 's3api put-object news/item.html' }).status).not.toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
    expect(bucketBody('news/old.html')).toBe(PAGE('old'));
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(callsOf('s3api put-object')).toHaveLength(3);
    expect(Object.keys(expectedPages()).sort()).toEqual(ALL);
    expect(kept().filter((f) => f.includes('/tree/'))).toEqual([]);
    expect(undos(again.out)).toHaveLength(2);
    for (const undo of undos(again.out)) {
      const back = run(undo, E());
      expect(back.status, back.out).toBe(0);
    }
    expectOriginal();
  });

  it('counts nothing as published until production is proved, then the same command does', () => {
    // Defect caught: a page dropped from the set while the site still serves the old one.
    editPages();
    const failed = onProduction('APPLY\n', { FAKE_EDGE_FAIL: '1' });
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('running the same command again: bash scripts/archive-edit.sh publish --target production');
    expect(waiting()).toEqual(ALL);
    const again = onProduction('APPLY\n');
    expect(again.status, again.out).toBe(0);
    expect(callsOf('s3api put-object')).toHaveLength(3);
    expect(waiting()).toEqual([]);
    expect(undos(again.out)).toHaveLength(1);
    expect(under(path.join(path.dirname(path.dirname(undos(again.out)[0][4])), 'published'))).toEqual(ALL);
    expect(kept().filter((f) => f.includes('/tree/'))).toEqual([]);
  });

  it('repeats the flags it was given in the command that finishes an unproved publish', () => {
    // Defect caught: a finishing command that is refused for want of the key.
    const pem = path.join(work, 'mine.pem');
    fs.writeFileSync(pem, 'x');
    put('news/item.html', PAGE('item, corrected'));
    for (const already of [false, true]) {
      const res = runAtTerminal(['publish', '--target', 'staging', '--signing-key', pem], 'APPLY\n', E({ FAKE_EDGE_FAIL: '1' }));
      expect(res.status, res.out).toBe(1);
      expect(callsOf('s3api put-object')).toHaveLength(1);
      expect(res.out, `already live: ${already}`).toContain(`bash scripts/archive-edit.sh publish --target staging --signing-key ${pem}`);
    }
  });

  it('counts pages production already held as published, and leaves nothing behind but the copy', () => {
    // Defect caught: a page someone else published kept as an edit for ever, or
    // dropped from the set while the site still serves the old one.
    put('index.html', FRONT);
    expect(onProduction('APPLY\n', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    expect(waiting()).toEqual(['index.html']);
    const res = onProduction('APPLY\n');
    expect(res.status, res.out).toBe(0);
    expect(waiting()).toEqual([]);
    expect(inCopy('index.html')).toBe(FRONT);
    expect(kept()).toEqual([]);
  });

  it('still counts as an edit a page edited again while the publish ran', () => {
    // Defect caught: a newer correction taken as published when it never was, then
    // lost to the next download.
    editPages();
    const edge = path.join(bin, 'edge');
    writeExec(edge, `${fs.readFileSync(edge, 'utf8').trimEnd()} && echo newer > ${JSON.stringify(priv('archive-copy', 'news/item.html'))}\n`);
    const res = onProduction('APPLY\n');
    expect(waiting()).toEqual(['news/item.html']);
    expect(inCopy('news/item.html')).toBe('newer\n');
    expect(res.out).toMatch(/news\/item\.html changed in .* while this ran/);
    // Defect caught: the unpublished newer text kept as the record of what went live.
    const published = path.join(path.dirname(path.dirname(undos(res.out)[0][4])), 'published');
    expect(fs.readFileSync(path.join(published, 'news/item.html'), 'utf8')).toBe(PAGE('item, corrected'));
  });

  it('keeps in the copy the picture that went live, which is encoded again on its way out', () => {
    // Defect caught: every published picture looking edited for ever.
    put('news/photo.jpg', Buffer.concat([JPEG, Buffer.from('new')]));
    const res = onProduction('APPLY\n');
    expect(res.status, res.out).toBe(0);
    expect(waiting()).toEqual([]);
    expect(inCopy('news/photo.jpg')).toBe(bucketBody('news/photo.jpg'));
    expect(inCopy('news/photo.jpg')).toMatch(/ENCODED$/);
  });

  it('refreshes the pages of an unproved publish even after a download took them as production\'s', () => {
    // Defect caught: a page right in the archive and served the old way for a year,
    // because nothing counts it as an edit any more.
    put('news/item.html', PAGE('item, corrected'));
    expect(onProduction('APPLY\n', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    downloaded([{ key: 'news/item.html', body: PAGE('item, corrected'), etag: md5(PAGE('item, corrected')) }]);
    for (const key of ['index.html', 'news/index.html', 'news/old.html', 'news/photo.jpg']) fs.rmSync(priv('archive-copy', key));
    expect(waiting()).toEqual([]);
    const again = onProduction('APPLY\n');
    expect(again.status, again.out).toBe(0);
    expect(expectedPages()).toEqual({ 'news/item.html': md5(PAGE('item, corrected')) });
    expect(kept().some((f) => f.endsWith('invalidation-pending.txt'))).toBe(false);
    expect(onProduction('').out).toContain('Nothing to publish');
  });

  it('leaves an unproved publish alone once its page is no longer changed in the copy', () => {
    // Defect caught: a page the person put back, or took out of the copy, published
    // or refused because an earlier run once wrote it.
    put('news/item.html', PAGE('item, corrected'));
    put('news/old.html', PAGE('old, corrected'));
    expect(publish('staging', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    const wrote = callsOf('s3api put-object').length;
    put('news/item.html', PAGE('item'));
    fs.rmSync(priv('archive-copy', 'news/old.html'));
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(callsOf('s3api put-object')).toHaveLength(wrote);
  });

  it('keeps the record of a set not yet proved when only one of its files is published again', () => {
    // Defect caught: the other files of that set never refreshed, with nothing left that says so.
    editPages();
    expect(publish('staging', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    const mine = path.join(work, 'mine.html');
    fs.writeFileSync(mine, PAGE('item, corrected'));
    expect(runAtTerminal(['publish', '--target', 'staging', '--key', 'news/item.html', '--file', mine], 'APPLY\n', E()).status).toBe(0);
    expect(kept().some((f) => f.endsWith('invalidation-pending.txt'))).toBe(true);
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(kept().some((f) => f.endsWith('invalidation-pending.txt'))).toBe(false);
  });

  it('takes a picture it published before as already live, not as changed', () => {
    // Defect caught: a picture, re-encoded on its way out, whose interrupted publish
    // can never be finished because it always looks different.
    put('news/photo.jpg', Buffer.concat([JPEG, Buffer.from('new')]));
    expect(publish('staging', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(callsOf('s3api put-object')).toHaveLength(1);
    expect(Object.keys(expectedPages())).toEqual(['news/photo.jpg']);
    expect(undos(again.out)).toHaveLength(1);
  });

  /** Puts back what a page first held, as the other site's archive would hold it. */
  const asDownloaded = (key: string) => {
    const s = readState();
    s.objects[key].push({ ...s.objects[key][0], v: `v${++s.counter}` });
    writeState(s);
  };

  it('names a page this computer published to production after it was downloaded, when the edit is of the older one', () => {
    // Defect caught: the person's own later correction, sent with --file, put back
    // to the old text without a word because it was theirs.
    const mine = path.join(work, 'mine.html');
    fs.writeFileSync(mine, PAGE('item, details removed'));
    expect(runAtTerminal(['publish', '--target', 'production', '--key', 'news/item.html', '--file', mine], 'APPLY\n', E()).status).toBe(0);
    put('news/item.html', PAGE('item, corrected'));
    expect(onProduction('no\n').out).toMatch(/This is so for:\n {2}news\/item\.html\n/);
  });

  it('says nothing of a page tried on staging twice', () => {
    // Defect caught: a warning on every second try, which teaches the reader to skip it.
    put('news/item.html', PAGE('item, corrected'));
    expect(publish().out).not.toContain('This is so for');
    put('news/item.html', PAGE('item, corrected again'));
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(again.out).not.toContain('This is so for');
  });

  it('names the pages that changed since they were downloaded, and says of each whether staging had it', () => {
    // Defect caught: one stale or untried page hidden among many good ones.
    put('news/item.html', PAGE('item, corrected'));
    expect(publish().status).toBe(0);
    asDownloaded('news/item.html');
    seed('news/old.html', PAGE('details removed'));
    put('news/old.html', PAGE('old, corrected'));
    const out = onProduction('no\n').out;
    expect(out).toMatch(/changed after you last downloaded it.*This is so for:\n {2}news\/old\.html\n(?! )/);
    // Defect caught: the warning printed after the lines it asks the reader to take care over.
    expect(out.slice(0, out.indexOf('details removed</body>'))).toMatch(/This is so for:\n {2}news\/old\.html\n/);
    expect(out).toContain('This exact file was published to staging from this computer: news/item.html');
    expect(out).toContain('This file was not published to staging from this computer: news/old.html');
  });

  it('refreshes every file of the set at the edge, those already live included', () => {
    // Defect caught: a page an interrupted run wrote, still served the old way for a year.
    editPages();
    const res = publish();
    expect(res.status, res.out).toBe(0);
    const asked = callsOf('cloudfront create-invalidation').flat();
    for (const key of ALL) expect(asked).toContain(`/${key}`);
  });

  it('asks on production before it refreshes files already live, and does nothing without APPLY', () => {
    // Defect caught: the live site refreshed and the edit counted as published on any answer.
    put('index.html', FRONT);
    const res = onProduction('no\n');
    expect(res.status, res.out).toBe(1);
    expect(callsOf('cloudfront create-invalidation')).toEqual([]);
    expect(waiting()).toEqual(['index.html']);
    expect(kept()).toEqual([]);
  });

  // Root reads a folder whatever its mode, so the case cannot be set up as root.
  if (process.getuid?.() === 0 && process.env.CI) {
    throw new Error('this suite must not run as root in CI: the unreadable-folder case would be skipped');
  }
  it.skipIf(process.getuid?.() === 0)('publishes nothing when part of the copy cannot be read', () => {
    // Defect caught: a file left out of the set with the run reported as a success.
    editPages();
    fs.chmodSync(priv('archive-copy', 'news'), 0o000);
    try {
      const res = publish();
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain('news');
      expect(calls()).toEqual([]);
    } finally {
      fs.chmodSync(priv('archive-copy', 'news'), 0o700);
    }
  });

  it('carries an edit from the download through staging and production, and back by one undo', () => {
    // Two archives behind the stand-in: staging's calls go to a store of their own.
    // Defect caught: a step that leaves the copy in a state the next one misreads.
    fs.rmSync(priv('archive-copy'), { recursive: true });
    const PROD = 'footbag-production-archive';
    const stagingStore = path.join(work, 'stub-staging');
    fs.cpSync(stubState, stagingStore, { recursive: true });
    fs.renameSync(path.join(bin, 'aws'), path.join(bin, 'aws-real'));
    writeExec(path.join(bin, 'aws'), `#!/usr/bin/env bash\nif [[ " $* " == *" ${BUCKET} "* ]]; then export STUB_STATE=${JSON.stringify(stagingStore)}; fi\nexec "${path.join(bin, 'aws-real')}" "$@"\n`);
    writeExec(path.join(bin, 'terraform'), `#!/usr/bin/env bash\ncase "\${*: -1}" in\n  archive_bucket_name) [[ "$*" == *terraform/production* ]] && echo ${PROD} || echo ${BUCKET} ;;\n  archive_distribution_id) echo EDISTSTUB ;;\n  *) exit 1 ;;\nesac\n`);
    const onStaging = (key: string) => fs.readFileSync(JSON.parse(fs.readFileSync(path.join(stagingStore, 'state.json'), 'utf8')).objects[key].at(-1).blob, 'utf8');
    const download = (typed: string) => {
      const r = spawnAtTerminal(`bash ${JSON.stringify(path.join(REPO_ROOT, 'scripts/fetch-archive-copy.sh'))} </dev/null; echo "EXIT=$?"`,
        { cwd: work, env: env(E({ FETCH_ARCHIVE_CAPTURE_DIR: crawl() })), typed });
      expect(r.stdout).toContain('EXIT=0');
      return r.stdout;
    };

    download('yes\n');
    expect(waiting()).toEqual([]);
    put('news/item.html', PAGE('item, corrected'));

    const tried = publish('staging');
    expect(tried.status, tried.out).toBe(0);
    expect(onStaging('news/item.html')).toBe(PAGE('item, corrected'));
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    expect(download('')).toContain('waiting to publish: 1');

    const live = publish('production');
    expect(live.status, live.out).toBe(0);
    expect(live.out).toContain('This exact file was published to staging from this computer: news/item.html');
    expect(bucketBody('news/item.html')).toBe(PAGE('item, corrected'));
    expect(download('')).toContain('Nothing to move');
    expect(publish('production').out).toContain('Nothing to publish');

    expect(undos(live.out)).toHaveLength(1);
    const back = runAtTerminal(undos(live.out)[0], 'APPLY\n', E());
    expect(back.status, back.out).toBe(0);
    expect(bucketBody('news/item.html')).toBe(PAGE('item'));
    download('');
    expect(inCopy('news/item.html')).toBe(PAGE('item'));
    expect(waiting()).toEqual([]);
  });

  /** Runs every undo command a publish printed, in order, and expects the archive as it began. */
  const undoesAll = (out: string) => {
    for (const undo of undos(out)) {
      const back = run(undo, E());
      expect(back.status, back.out).toBe(0);
    }
    expectOriginal();
  };

  it.each([
    ['one page both runs wrote', 's3api put-object news/item.html'],
    ['the page the stop came at', 's3api put-object news/2027/new.html'],
  ])('undoes the whole way back when a file was edited again after a stop: %s', (_which, stop) => {
    // Defect caught: an undo that stops at the half-done version, or commands
    // refused because they are printed in the wrong order.
    editPages();
    expect(publish('staging', { FAKE_KILL: stop }).status).not.toBe(0);
    put('news/2027/new.html', PAGE('corrected again'));
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(undos(again.out)).toHaveLength(2);
    undoesAll(again.out);
  });

  it('undoes the whole way back after two stops, each run\'s undo before the one it built on', () => {
    // Defect caught: undo commands refused because the oldest is printed first.
    editPages();
    expect(publish('staging', { FAKE_KILL: 's3api put-object news/item.html' }).status).not.toBe(0);
    put('news/2027/new.html', PAGE('corrected again'));
    expect(publish('staging', { FAKE_KILL: 's3api put-object news/2027/new.html' }).status).not.toBe(0);
    const again = publish();
    expect(again.status, again.out).toBe(0);
    expect(undos(again.out)).toHaveLength(3);
    undoesAll(again.out);
  });

  it('undoes the whole way back when one page was corrected again after each unproved publish', () => {
    // Defect caught: the page left at the first correction by commands said to undo all of it.
    for (const text of ['first', 'second']) {
      put('news/item.html', PAGE(text));
      expect(onProduction('APPLY\n', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    }
    put('news/item.html', PAGE('third'));
    const again = onProduction('APPLY\n');
    expect(again.status, again.out).toBe(0);
    expect(undos(again.out)).toHaveLength(3);
    for (const undo of undos(again.out)) {
      const back = runAtTerminal(undo, 'APPLY\n', E());
      expect(back.status, back.out).toBe(0);
    }
    expectOriginal();
  });

  it('says so before asking when production withdrew a page the person edited', () => {
    // Defect caught: a page removed at someone's request put back as if it were new.
    const s = readState();
    s.objects['news/old.html'].push({ v: `v${++s.counter}`, etag: null, blob: null, ct: null });
    writeState(s);
    put('news/old.html', PAGE('old, corrected'));
    put('news/2027/new.html', PAGE('new'));
    const out = onProduction('no\n').out;
    expect(out.slice(0, out.indexOf('Type APPLY'))).toMatch(/publishing puts back something that was removed\. This is so for:\n {2}news\/old\.html\n(?! )/);
  });

  it('undoes the whole way back when an undo was itself stopped and the set published again', () => {
    // Defect caught: a page left changed because the first run's report was dropped.
    editPages();
    expect(publish('staging', { FAKE_EDGE_FAIL: '1' }).status).toBe(1);
    const report = priv('archive-edits', kept().find((f) => /push-[^/]*Z\.tsv$/.test(f))!);
    run(['rollback', '--target', 'staging', '--report', report], E({ FAKE_KILL: 's3api copy-object news/item.html' }));
    const again = publish();
    expect(again.status, again.out).toBe(0);
    undoesAll(again.out);
  });

  it('gives a stopped run\'s undo even when another program now has its process id', () => {
    // Defect caught: after a restart, half the undo silently missing.
    editPages();
    expect(publish('staging', { FAKE_KILL: 's3api put-object news/item.html' }).status).not.toBe(0);
    const [name] = fs.readdirSync(priv('archive-edits'));
    const other = spawn('sleep', ['300']);
    try {
      fs.renameSync(priv('archive-edits', name), priv('archive-edits', name.replace(/\d+$/, String(other.pid))));
      const again = publish();
      expect(again.status, again.out).toBe(0);
      undoesAll(again.out);
    } finally {
      other.kill();
    }
  });

  it('names no undo when the first write was refused, because nothing was written', () => {
    // Defect caught: an undo command naming a report the run then deletes.
    put('news/item.html', PAGE('item, corrected'));
    writeExec(path.join(bin, 'aws'), STUB_AWS.replace("conditions(key, 'PutObject')", "fail('PreconditionFailed', 'PutObject', 'x')"));
    const res = publish();
    expect(res.status).toBe(1);
    expect(res.out).toContain('news/item.html: not written');
    expect(res.out).not.toContain('rollback --target');
    expect(kept()).toEqual([]);
  });
});

describe('archive-edit.sh rollback of a push that stopped before one of its writes', () => {
  /** Two pages pushed; the machine stops as the second write is about to go out, or just after it landed. */
  function stopped(landed: boolean, undoing: Record<string, string> = {}) {
    const d = path.join(work, 'mixed');
    expect(run(['pull', '--target', 'staging', '--prefix', 'news/', '--dest', d]).status).toBe(0);
    fs.writeFileSync(path.join(d, 'tree', 'news', 'index.html'), PAGE('index, corrected'));
    fs.writeFileSync(path.join(d, 'tree', 'news', 'item.html'), PAGE('item, corrected'));
    expect(run(['check', '--dest', d]).status).toBe(0);
    writeExec(path.join(bin, 'aws'), STUB_AWS.replace(
      "elif cmd == 's3api put-object':\n",
      "elif cmd == 's3api put-object':\n    if os.environ.get('KILL_BEFORE') == key:\n        for pid in reversed(script_pids()):\n            os.kill(pid, 9)\n        os._exit(137)\n",
    ));
    run(['push', '--target', 'staging', '--dest', d], landed ? { FAKE_KILL: 's3api put-object news/item.html' } : { KILL_BEFORE: 'news/item.html' });
    expect(bucketBody('news/index.html')).toBe(PAGE('index, corrected'));
    expect(bucketBody('news/item.html')).toBe(PAGE(landed ? 'item, corrected' : 'item'));
    seed('news/item.html', PAGE('someone else'));
    const report = fs.readdirSync(path.join(d, 'state')).find((f) => /^push-.*Z\.tsv$/.test(f))!;
    return run(['rollback', '--target', 'staging', '--report', path.join(d, 'state', report)], undoing);
  }

  it.each([
    ['leaves the page alone when the delete was never sent', false],
    ['refuses the whole undo when the delete landed and someone put a page back', true],
  ])('for a page the push was withdrawing, %s', (_what, landed) => {
    // Defect caught: a live mistake that cannot be undone because of a delete that
    // never happened, or a page someone put back treated as if this push never touched it.
    const d = path.join(work, 'withdraw');
    expect(run(['pull', '--target', 'staging', '--prefix', 'news/', '--dest', d]).status).toBe(0);
    fs.writeFileSync(path.join(d, 'tree', 'news', 'index.html'), PAGE('index, corrected'));
    fs.rmSync(path.join(d, 'tree', 'news', 'old.html'));
    const list = path.join(work, 'withdraw.txt');
    fs.writeFileSync(list, 'news/old.html\n');
    const c = run(['check', '--dest', d, '--delete-list', list]);
    expect(c.status, c.out).toBe(0);
    writeExec(path.join(bin, 'aws'), STUB_AWS.replace(
      "elif cmd == 's3api delete-object':\n",
      "elif cmd == 's3api delete-object':\n    if os.environ.get('KILL_BEFORE') == key:\n        for pid in reversed(script_pids()):\n            os.kill(pid, 9)\n        os._exit(137)\n",
    ));
    run(['push', '--target', 'staging', '--dest', d, '--delete-list', list],
      landed ? { FAKE_KILL: 's3api delete-object news/old.html' } : { KILL_BEFORE: 'news/old.html' });
    expect(bucketBody('news/index.html')).toBe(PAGE('index, corrected'));
    seed('news/old.html', PAGE('someone else'));
    const report = fs.readdirSync(path.join(d, 'state')).find((f) => /^push-.*Z\.tsv$/.test(f))!;
    const res = run(['rollback', '--target', 'staging', '--report', path.join(d, 'state', report)]);
    expect(res.status, res.out).toBe(landed ? 1 : 0);
    expect(bucketBody('news/index.html') === PAGE('index, corrected')).toBe(landed);
    expect(bucketBody('news/old.html')).toBe(PAGE('someone else'));
  });

  it('refuses the whole undo when the page history cannot be read', () => {
    // Defect caught: a failed read taken for proof that this push never wrote the page.
    const res = stopped(true, { FAKE_HISTORY_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(bucketBody('news/index.html')).toBe(PAGE('index, corrected'));
    expect(bucketBody('news/item.html')).toBe(PAGE('someone else'));
  });

  it('undoes what the push wrote and leaves alone the page it never wrote', () => {
    // Defect caught: a live mistake that cannot be undone because of a page this push never touched.
    const res = stopped(false);
    expect(res.status, res.out).toBe(0);
    expect(bucketBody('news/index.html')).not.toBe(PAGE('index, corrected'));
    expect(bucketBody('news/item.html')).toBe(PAGE('someone else'));
  });

  it('refuses the whole undo when the page was written and then changed by someone else', () => {
    // Defect caught: a later correction by someone else treated as if there were nothing to weigh.
    const res = stopped(true);
    expect(res.status).toBe(1);
    expect(bucketBody('news/index.html')).toBe(PAGE('index, corrected'));
    expect(bucketBody('news/item.html')).toBe(PAGE('someone else'));
  });
});

describe('archive-edit.sh push reports', () => {
  it('never writes one push report over another', () => {
    // Defect caught: two pushes in one second, and the first one's undo record gone.
    fs.writeFileSync(path.join(work, 'pathbin', 'date'), '#!/usr/bin/env bash\n[[ "$*" == *%dT%H* ]] && { echo 20261101T000000Z; exit 0; }\nexec /usr/bin/date "$@"\n', { mode: 0o755 });
    const d = path.join(work, 'twice');
    expect(run(['pull', '--target', 'staging', '--prefix', 'news/item.html', '--dest', d]).status).toBe(0);
    const edit = (body: string) => {
      fs.writeFileSync(path.join(d, 'tree', 'news', 'item.html'), body);
      expect(run(['check', '--dest', d]).status).toBe(0);
      return run(['push', '--target', 'staging', '--dest', d]);
    };
    expect(edit(PAGE('one')).status).toBe(0);
    const report = path.join(d, 'state', 'push-20261101T000000Z.tsv');
    const kept = fs.readFileSync(report, 'utf8');
    expect(edit(PAGE('two')).status).toBe(1);
    expect(fs.readFileSync(report, 'utf8')).toBe(kept);
    expect(bucketBody('news/item.html')).toBe(PAGE('one'));
  });
});
