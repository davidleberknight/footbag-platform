/**
 * Integration tests for scripts/fetch-archive-copy.sh and the state helper behind it.
 *
 * The copy of production's Legacy Archive is where a person edits its pages, so
 * the script brings it up to date without ever taking an edit for an old page. It
 * may land only outside the checkout, and is first made only after a typed yes. A
 * computer that holds the old site's own copy has its files moved, and those may be
 * the only ones, so no way a run can end may lose one. The suite drives whole runs
 * against a stand-in AWS CLI that serves a bucket kept as JSON, so what the script
 * decides comes from a real folder and real fingerprints. Each case has its own
 * home directory, so the copy is the case's.
 *
 * The stand-in gives a file the ETag S3 documents: the MD5 of an object written in
 * one piece, and for one written in parts the MD5 of the parts' MD5s with the
 * number of parts.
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
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'fetch-archive-copy.sh');
const STATE = path.join(REPO_ROOT, 'scripts', 'lib', 'archive_copy_state.py');

const ROLE_ARN = 'arn:aws:sts::000000000000:assumed-role/FootbagDevTester/jane_doe';
const OPERATOR_ARN = 'arn:aws:iam::000000000000:user/footbag-operator';
const BUCKET = 'footbag-production-archive';
const MB = 1024 * 1024;

/** What production holds unless a case says otherwise. */
const PRODUCTION: Record<string, string> = {
  'index.html': 'front page',
  'newsletters/1999.html': 'the 1999 letter',
  'newsletters/2000.html': 'the 2000 letter',
  'events/worlds.html': 'worlds',
};
const FILE_KEYS = Object.keys(PRODUCTION).sort();

let root: string;
let caseCount = 0;

beforeAll(() => {
  root = createScratchDir('fetch-archive-copy');
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const md5 = (body: Buffer | string) => createHash('md5').update(body).digest();
/** The ETag of an object written in parts of this size. */
function partsEtag(body: Buffer, partSize: number): string {
  const digests: Buffer[] = [];
  for (let at = 0; at < body.length; at += partSize) digests.push(md5(body.subarray(at, at + partSize)));
  return `${md5(Buffer.concat(digests)).toString('hex')}-${digests.length}`;
}

/**
 * The stand-in AWS CLI. bucket/ holds each object's body and etags.json the ETag of
 * any object that is not its content's MD5. config.json holds what to do wrong.
 */
const STUB_AWS = String.raw`#!/usr/bin/env python3
import fnmatch, hashlib, json, os, shutil, signal, sys, time
here = os.path.dirname(os.path.abspath(__file__))
cfg = json.load(open(os.path.join(here, 'config.json')))
etags = json.load(open(os.path.join(here, 'etags.json')))
args = sys.argv[1:]
with open(os.path.join(here, 'aws-calls.log'), 'a') as log:
    log.write(json.dumps(args) + '\n')
def opt(name):
    return args[args.index(name) + 1] if name in args else ''
def fail(text, status=254):
    sys.stderr.write(text + '\n')
    sys.exit(status)
bucket = os.path.join(here, 'bucket')
def objects():
    for folder, _, names in os.walk(bucket):
        for name in names:
            path = os.path.join(folder, name)
            yield os.path.relpath(path, bucket), path
def etag(key, path):
    return '"%s"' % (etags.get(key) or hashlib.md5(open(path, 'rb').read()).hexdigest())
op = ' '.join(args[:2])
if op == 's3api list-objects-v2':
    if cfg.get('listFails'):
        fail(cfg['listFails'])
    if opt('--bucket') != cfg['name'] or opt('--query') != 'Contents[].[Key,Size,ETag]' or opt('--output') != 'json':
        fail('unexpected listing shape', 64)
    rows = sorted([k, os.path.getsize(p), etag(k, p)] for k, p in objects() if k.startswith(opt('--prefix')))
    # A folder made in the console is an empty object whose key ends in a slash.
    if not opt('--prefix'):
        rows.append(['newsletters/', 0, '"d41d8cd98f00b204e9800998ecf8427e"'])
    print(json.dumps(rows or None, indent=4))
elif op == 's3api get-object':
    key, out = opt('--key'), args[-1]
    if key in cfg.get('refuse', []):
        fail('An error occurred (AccessDenied) when calling the GetObject operation: Access Denied')
    path = os.path.join(bucket, key)
    if not os.path.isfile(path):
        fail('An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist.')
    if opt('--if-match') != etag(key, path):
        fail('An error occurred (PreconditionFailed) when calling the GetObject operation: At least one of the pre-conditions you specified did not hold')
    if key == cfg.get('killAt'):
        # The run dies as it would when the machine loses power: half a file down.
        open(out, 'wb').write(open(path, 'rb').read()[:3])
        os.kill(os.getppid(), signal.SIGKILL)
        time.sleep(0.01)
        sys.exit(137)
    if key == cfg.get('editDuring'):
        edited = os.path.join(cfg['copy'], key)
        os.makedirs(os.path.dirname(edited), exist_ok=True)
        open(edited, 'w').write('typed while it ran')
    if key == cfg.get('editElsewhere'):
        open(os.path.join(cfg['copy'], 'index.html'), 'w').write('typed while it ran')
    shutil.copyfile(path, out)
    if key == cfg.get('corrupt'):
        open(out, 'ab').write(b'x')
    print('{}')
elif op == 's3 sync':
    source, dest = args[2], args[3]
    prefix = source[len('s3://' + cfg['name'] + '/'):]
    for key, path in objects():
        if not key.startswith(prefix):
            continue
        if key == cfg.get('syncLoses'):
            sys.stderr.write('download failed: s3://%s/%s Connection reset by peer\n' % (cfg['name'], key))
            continue
        if '--include' in args and not fnmatch.fnmatchcase(key[len(prefix):], opt('--include')):
            continue
        out = os.path.join(dest, key[len(prefix):])
        # The CLI's default: a file of the same size is passed over unless the local
        # one is newer than S3's.
        if os.path.isfile(out) and os.path.getsize(out) == os.path.getsize(path) and os.path.getmtime(out) <= os.path.getmtime(path):
            continue
        os.makedirs(os.path.dirname(out), exist_ok=True)
        shutil.copyfile(path, out)
        with open(os.path.join(here, 'synced.log'), 'a') as log:
            log.write(key + '\n')
        if key == cfg.get('editElsewhere'):
            open(os.path.join(cfg['copy'], 'index.html'), 'w').write('typed while it ran')
    sys.exit(1 if cfg.get('syncLoses') else 0)
else:
    fail('unexpected aws invocation: ' + ' '.join(args), 64)
`;

interface Config {
  /** The listing fails with this message. */
  listFails?: string;
  /** Downloading these keys is refused. */
  refuse?: string[];
  /** The run is killed while this key downloads. */
  killAt?: string;
  /** The person edits this page while it downloads. */
  editDuring?: string;
  /** The person edits the front page while this other page downloads. */
  editElsewhere?: string;
  /** This key arrives with a byte too many. */
  corrupt?: string;
  /** The bulk download leaves this key out. */
  syncLoses?: string;
}

class Case {
  dir = path.join(root, `case-${++caseCount}`);
  home: string;
  copyRoot: string;
  capture =path.join(this.dir, 'capture');
  bucket = path.join(this.dir, 'bucket');

  /** A fresh home directory. */
  constructor(opts: { home?: string } = {}) {
    this.home = opts.home ?? path.join(this.dir, 'home');
    for (const d of [this.home, this.bucket]) fs.mkdirSync(d, { recursive: true });
    this.copyRoot = path.join(this.home, 'footbag-project-dev', 'private', 'archive-copy');
    fs.writeFileSync(path.join(this.dir, 'aws'), STUB_AWS, { mode: 0o755 });
    fs.writeFileSync(path.join(this.dir, 'etags.json'), '{}');
    for (const [key, body] of Object.entries(PRODUCTION)) this.produce(key, body);
  }

  /** Production now holds this at the address; with a part size, uploaded in parts. */
  produce(key: string, body: string | Buffer, partSize?: number) {
    this.put(path.join(this.bucket, key), body);
    const file = path.join(this.dir, 'etags.json');
    const etags = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete etags[key];
    if (partSize) etags[key] = partsEtag(Buffer.from(body), partSize);
    fs.writeFileSync(file, JSON.stringify(etags));
  }
  withdraw(key: string) {
    fs.rmSync(path.join(this.bucket, key));
  }
  put(file: string, body: string | Buffer) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  /** The person writes a file in their copy. */
  edit(key: string, body: string) {
    this.put(path.join(this.copyRoot, key), body);
  }
  read(key: string): string | null {
    const file = path.join(this.copyRoot, key);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  }

  env(arn: string): Record<string, string> {
    return {
      ...(process.env as Record<string, string>),
      ...awsIdentityStubEnv(this.dir, { arn, profile: 'FootbagDevTester' }),
      HOME: this.home,
      AWS_PROFILE: 'FootbagDevTester',
      FOOTBAG_AWS_BIN: path.join(this.dir, 'aws'),
      FETCH_ARCHIVE_CAPTURE_DIR: this.capture,
      FOOTBAG_CR_REPORT_TO: '',
    };
  }

  /** One run, at a terminal typing `typed` when it is given. */
  run(args: string[] = [], opts: Config & { typed?: string; arn?: string; script?: string; bin?: string } = {}) {
    const { typed, arn = OPERATOR_ARN, script = SCRIPT, bin, ...config } = opts;
    const env = this.env(arn);
    // A folder of stand-in tools, found before the machine's own.
    if (bin) env.PATH = `${bin}:${env.PATH}`;
    fs.writeFileSync(path.join(this.dir, 'config.json'), JSON.stringify({ ...config, name: BUCKET, copy: this.copyRoot }));
    const synced = path.join(this.dir, 'synced.log');
    for (const f of [path.join(this.dir, 'aws-calls.log'), synced]) fs.rmSync(f, { force: true });
    let status: number | null;
    let out: string;
    if (typed !== undefined) {
      const inner = ['bash', JSON.stringify(script), ...args.map((a) => JSON.stringify(a)), '</dev/null'].join(' ');
      const r = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, { typed, env });
      out = r.stdout ?? '';
      status = Number(out.match(/EXIT=(\d+)/)?.[1] ?? -1);
    } else {
      const r = spawnSync('bash', [script, ...args], { encoding: 'utf-8', input: '', env, ...SPAWN_GUARD });
      status = r.status;
      out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    }
    const log = path.join(this.dir, 'aws-calls.log');
    const calls: string[][] = fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return {
      status,
      out,
      calls,
      /** The keys fetched one at a time. */
      downloaded: calls.filter((c) => c[1] === 'get-object').map((c) => c[c.indexOf('--key') + 1]).sort(),
      bulk: calls.filter((c) => c[0] === 's3' && c[1] === 'sync').length,
      /** The keys the bulk download brought. */
      synced: fs.existsSync(synced) ? fs.readFileSync(synced, 'utf8').split('\n').filter(Boolean).sort() : [],
    };
  }

  /** A copy as a finished first run leaves it. */
  made(): this {
    const res = this.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    return this;
  }

  /** Every file of the copy but the script's own record, sorted. */
  files(): string[] {
    if (!fs.existsSync(this.copyRoot)) return [];
    return (fs.readdirSync(this.copyRoot, { recursive: true, withFileTypes: true }))
      .filter((e) => !e.isDirectory())
      .map((e) => path.relative(this.copyRoot, path.join(e.parentPath, e.name)))
      .filter((f) => !f.startsWith('.footbag-copy/'))
      .sort();
  }
}

const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);

describe('fetch-archive-copy.sh: arguments and identity', () => {
  it.each([['/abs/'], ['../escape'], ['news*'], ['a b']])('refuses the prefix %j before reaching AWS', (prefix) => {
    // Defect caught: a prefix with .. or a leading slash writes outside the copy.
    const res = new Case().run(['--prefix', prefix]);
    expect(res.status).toBe(2);
    expect(res.out).toContain('--prefix must be');
    expect(res.calls).toEqual([]);
  });

  it.each([
    ['another user', 'arn:aws:iam::000000000000:user/someone-else'],
    ['a user whose name only begins with the operator\'s', 'arn:aws:iam::000000000000:user/footbag-operator-old'],
    ['a session of another role', 'arn:aws:sts::000000000000:assumed-role/SomeOtherRole/jane_doe'],
  ])('refuses any identity but the operator and the job role: %s', (_who, arn) => {
    // Defect caught: members' details fetched by an identity nobody can name.
    const c = new Case();
    const res = c.run([], { arn });
    expect(res.status).toBe(1);
    expect(res.out).toContain('fetched as footbag-operator, or as the FootbagDevTester role');
    expect(res.calls).toEqual([]);
    expect(fs.existsSync(c.copyRoot)).toBe(false);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('fetch-archive-copy.sh: the first run', () => {
  it.each([['the operator', OPERATOR_ARN], ['an invited developer', ROLE_ARN]])('makes the whole copy for %s, private and outside the checkout', (_who, arn) => {
    const c = new Case();
    const res = c.run([], { typed: 'yes\n', arn });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('NOTE: using a stand-in for the AWS CLI');
    expect(c.files()).toEqual(FILE_KEYS);
    for (const key of FILE_KEYS) expect(c.read(key), key).toBe(PRODUCTION[key]);
    expect(mode(c.copyRoot)).toBe('700');
    expect(mode(path.dirname(c.copyRoot))).toBe('700');
    // Defect caught: old members' contact details readable by other accounts.
    expect(mode(path.join(c.copyRoot, 'index.html'))).toBe('600');
    // Defect caught: a script keeping files in a folder nobody agreed to.
    expect(fs.readdirSync(c.home)).toEqual(['footbag-project-dev']);
  });

  it('takes from the old site\'s copy what is proved to be production\'s, downloads the rest, and leaves there what is not', () => {
    // Defect caught: 72 GB downloaded that the computer already holds, or an old
    // page of the same size taken for production's.
    const c = new Case();
    const film = Buffer.alloc(20 * MB, 'film');
    c.produce('video/a.mp4', film, 8 * MB);
    // Uploaded by a tool with parts of another size than the usual one.
    c.produce('video/b.mp4', film, 16 * MB);
    // In parts of a size no tool uses, so equality cannot be proved.
    c.produce('video/c.mp4', film, 7 * MB);
    for (const v of ['a', 'b', 'c']) c.put(path.join(c.capture, 'video', `${v}.mp4`), film);
    c.put(path.join(c.capture, 'index.html'), PRODUCTION['index.html']);
    c.put(path.join(c.capture, 'events/worlds.html'), 'WORLDS');
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(['events/worlds.html', 'newsletters/1999.html', 'newsletters/2000.html', 'video/c.mp4']);
    expect(c.read('events/worlds.html')).toBe('worlds');
    expect(fs.readFileSync(path.join(c.copyRoot, 'video/a.mp4')).equals(film)).toBe(true);
    // Defect caught: an old page that is on no other computer deleted for not being production's.
    expect(fs.readFileSync(path.join(c.capture, 'events/worlds.html'), 'utf8')).toBe('WORLDS');
    expect(fs.readFileSync(path.join(c.capture, 'video/c.mp4')).equals(film)).toBe(true);
    // What was moved counts as downloaded: the next run has nothing to do.
    expect(c.run().downloaded).toEqual([]);
  });

  it('downloads in one go where nearly everything is missing, and fetches singly what that left out', () => {
    // Defect caught: hours of one-at-a-time downloads on a new computer, or a file
    // the bulk download dropped never fetched and never named.
    const c = new Case();
    for (let n = 0; n < 500; n++) c.produce(`many/${n}.html`, `page ${n}`);
    const res = c.run([], { typed: 'yes\n', syncLoses: 'many/7.html' });
    expect(res.status, res.out).toBe(0);
    expect(res.bulk).toBe(1);
    expect(res.downloaded).toEqual(['many/7.html']);
    expect(c.files()).toHaveLength(504);
    expect(c.read('many/499.html')).toBe('page 499');
  });

  it('brings only what is needed when it downloads in one go, and keeps no stand-in for the rest', () => {
    // Defect caught: tens of gigabytes fetched again because some hundreds of pages
    // changed, or an empty file left where a page should be.
    const c = new Case();
    const film = Buffer.alloc(9 * MB, 'film');
    c.produce('video/a.mp4', film, 8 * MB);
    c.put(path.join(c.capture, 'video/a.mp4'), film);
    for (let n = 0; n < 600; n++) {
      c.produce(`many/${n}.html`, `page ${n}`);
      if (n < 90) c.put(path.join(c.capture, `many/${n}.html`), `page ${n}`);
    }
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.bulk).toBe(1);
    expect(res.synced).toHaveLength(514);
    expect(res.synced).not.toContain('many/89.html');
    expect(c.read('many/89.html')).toBe('page 89');
    expect(fs.readFileSync(path.join(c.copyRoot, 'video/a.mp4')).equals(film)).toBe(true);
    expect(c.files()).toHaveLength(605);
  });

  it('never keeps an empty stand-in a stopped run left for a film that is needed now', () => {
    // Defect caught: a film of nothing but zeros taken for the real one by its length.
    const c = new Case().made();
    const film = Buffer.alloc(9 * MB, 'film');
    c.produce('video/a.mp4', film, 7 * MB);
    for (let n = 0; n < 500; n++) c.produce(`many/${n}.html`, `page ${n}`);
    c.put(path.join(c.copyRoot, '.footbag-copy/incoming/bulk/video/a.mp4'), Buffer.alloc(9 * MB));
    fs.utimesSync(path.join(c.copyRoot, '.footbag-copy/incoming/bulk/video/a.mp4'), 1, 1);
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(fs.readFileSync(path.join(c.copyRoot, 'video/a.mp4')).equals(film)).toBe(true);
  });

  it.each([
    ['a file where production now has a folder', 'results'],
    ['a folder where production now has a file', 'index.html/old.html'],
  ])('is not blocked for ever by what a stopped run left, %s', (_what, left) => {
    // Defect caught: every later run failing the same way, with nothing to do but delete the copy.
    const c = new Case();
    c.produce('results/2026.html', 'results');
    c.made();
    for (let n = 0; n < 500; n++) c.produce(`many/${n}.html`, `page ${n}`);
    c.put(path.join(c.copyRoot, '.footbag-copy/incoming/bulk', left), 'left over');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.synced).toHaveLength(500);
    expect(c.files()).toHaveLength(505);
  });

  it('brings only what the prefix names when it downloads in one go, though it names no folder', () => {
    // Defect caught: the whole archive fetched for a person who asked for a part of it.
    const c = new Case();
    for (let n = 0; n < 500; n++) c.produce(`many/${n}.html`, `page ${n}`);
    const res = c.run(['--prefix', 'ma'], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.bulk).toBe(1);
    expect(res.synced).toHaveLength(500);
    expect(c.read('many/499.html')).toBe('page 499');
    expect(c.read('index.html')).toBeNull();
  });

  it('finishes, naming the page, when the person edits another one meanwhile', () => {
    // Defect caught: a run that did its work reported as failed because someone was working.
    const c = new Case().made();
    c.produce('events/worlds.html', 'next');
    const res = c.run([], { editElsewhere: 'events/worlds.html' });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(/WARNING: .*changed on this computer during the run.*index\.html/);
    // Defect caught: the closing line counting the edited page among production's.
    expect(res.out).toContain("3 of production's 4 file(s)");
    expect(c.read('index.html')).toBe('typed while it ran');
    expect(c.read('events/worlds.html')).toBe('next');
  });

  it('marks the copy as brought up to date only by a run that did all of it', () => {
    // Defect caught: a copy nobody has managed to refresh for months shown as new.
    const c = new Case();
    const mark = path.join(c.copyRoot, '.footbag-copy', 'updated');
    expect(c.run(['--prefix', 'events/'], { typed: 'yes\n' }).status).toBe(0);
    expect(fs.existsSync(mark)).toBe(false);
    expect(c.run([], { refuse: ['index.html'] }).status).toBe(1);
    expect(fs.existsSync(mark)).toBe(false);
    expect(c.run().status).toBe(0);
    fs.utimesSync(mark, 1000, 1000);
    c.produce('index.html', 'next');
    expect(c.run([], { refuse: ['index.html'] }).status).toBe(1);
    expect(fs.statSync(mark).mtimeMs).toBe(1_000_000);
    expect(c.run().status).toBe(0);
    expect(fs.statSync(mark).mtimeMs).toBeGreaterThan(1_000_000);
  });

  it('says how much, from where and to where, and any answer but yes fetches nothing', () => {
    // Defect caught: real people's details written to a disk for a person who said no.
    const c = new Case();
    c.produce('video/a.mp4', Buffer.alloc(2 * MB, 'film'));
    c.put(path.join(c.capture, 'video/a.mp4'), Buffer.alloc(2 * MB, 'film'));
    for (const key of ['index.html', 'events/worlds.html']) c.put(path.join(c.capture, key), 'a page of another size');
    const res = c.run([], { typed: 'no\n' });
    expect(res.status).toBe(1);
    // Defect caught: a person agreeing to a download whose size, or the part this
    // computer already holds, was never said or was said wrongly.
    expect(res.out).toContain(`${FILE_KEYS.length + 1} file(s), 2.1 MB`);
    expect(res.out).toMatch(/\b1 of them \(2\.1 MB\)/);
    expect(res.out).toContain(c.capture);
    expect(fs.existsSync(path.join(c.capture, 'video/a.mp4'))).toBe(true);
    expect(res.out).toMatch(/From: +the production archive/);
    expect(res.out).toContain(`Saved to: ${c.copyRoot}`);
    expect(c.files()).toEqual([]);
    expect(res.downloaded).toEqual([]);
  });

  it('refuses when a folder on the way is a link, and touches nothing behind it', () => {
    // Defect caught: the copy landing in a shared or synced folder.
    const c = new Case();
    const shared = path.join(c.dir, 'shared');
    c.put(path.join(shared, 'archive-copy', 'mine.txt'), 'keep');
    fs.mkdirSync(path.join(c.home, 'footbag-project-dev'));
    fs.symlinkSync(shared, path.join(c.home, 'footbag-project-dev', 'private'));
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('is a link');
    expect(fs.readdirSync(path.join(shared, 'archive-copy'))).toEqual(['mine.txt']);
    expect(res.calls).toEqual([]);
  });

  it('keeps every file of a copy made before edits were tracked, and brings the rest up to date', () => {
    // Defect caught: an unrecorded file overwritten, which may be the only copy of someone's work.
    const c = new Case();
    c.edit('index.html', PRODUCTION['index.html']);
    c.edit('events/worlds.html', 'my worlds');
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(['newsletters/1999.html', 'newsletters/2000.html']);
    expect(c.read('events/worlds.html')).toBe('my worlds');
    expect(res.out).toMatch(/WARNING: .*events\/worlds\.html/);
  });
});

describe('fetch-archive-copy.sh: refusals before anything is fetched', () => {
  it('refuses with no terminal to ask at, and creates no folder', () => {
    // Defect caught: a scheduled job or an agent session downloading what nobody agreed to.
    const c = new Case();
    const res = c.run();
    expect(res.status).toBe(1);
    expect(res.out).toContain('no terminal to confirm on');
    expect(res.downloaded).toEqual([]);
    expect(fs.existsSync(path.join(c.home, 'footbag-project-dev'))).toBe(false);
  });

  it('refuses a destination inside the repository checkout', () => {
    // A copy of the script in a scratch layout whose own checkout holds the
    // home directory, so the copy's fixed path lands inside that checkout.
    const layout = path.join(root, `layout-${++caseCount}`);
    fs.mkdirSync(path.join(layout, 'scripts'), { recursive: true });
    const script = path.join(layout, 'scripts', 'fetch-archive-copy.sh');
    fs.copyFileSync(SCRIPT, script);
    fs.cpSync(path.join(REPO_ROOT, 'scripts', 'lib'), path.join(layout, 'scripts', 'lib'), { recursive: true });
    const c = new Case({ home: path.join(layout, 'home') });
    const res = c.run([], { script });
    expect(res.status).toBe(1);
    expect(res.out).toContain('inside the repository checkout');
    expect(res.calls).toEqual([]);
    // Defect caught: a refused run still creating the copy's folders inside the
    // checkout, where a later careless add could commit whatever lands there.
    expect(fs.existsSync(path.dirname(c.copyRoot)), 'the copy parent was created').toBe(false);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('fetch-archive-copy.sh: bringing the copy up to date', () => {
  it('moves nothing and asks nothing when nothing changed', () => {
    const c = new Case().made();
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('Nothing to move');
    expect(res.downloaded).toEqual([]);
    expect(res.bulk).toBe(0);
  });

  it('brings only the page that changed, even to the same size, and the page that is new', () => {
    // Defect caught: a same-size correction on production never reaching the laptop,
    // so the next edit is made on the old page.
    const c = new Case().made();
    c.produce('index.html', 'FRONT PAGE');
    c.produce('events/new.html', 'new event');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(['events/new.html', 'index.html']);
    expect(c.read('index.html')).toBe('FRONT PAGE');
    expect(c.read('events/new.html')).toBe('new event');
  });

  it('downloads nothing for a film uploaded again unchanged in other parts, and still brings its next version', () => {
    // Defect caught: gigabytes fetched again because production's fingerprint of the same
    // film changed, or the film then taken for current when it really changes.
    const c = new Case();
    const film = Buffer.alloc(9 * MB, 'film');
    c.produce('video/a.mp4', film);
    c.made();
    c.produce('video/a.mp4', film, 8 * MB);
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual([]);
    const next = Buffer.alloc(9 * MB, 'next');
    c.produce('video/a.mp4', next, 8 * MB);
    expect(c.run().downloaded).toEqual(['video/a.mp4']);
    expect(fs.readFileSync(path.join(c.copyRoot, 'video/a.mp4')).equals(next)).toBe(true);
  });

  it('refuses a later run too when the disk has no room for what is new', () => {
    // Defect caught: a disk filled by a run that follows a small first one, because only
    // the first looked at the room left.
    const c = new Case();
    // More than the disk has free, and already in the copy, so it is not new.
    c.produce('video/held.mp4', Buffer.alloc(3 * MB, 'held'));
    c.made();
    c.produce('video/a.mp4', Buffer.alloc(3 * MB, 'film'));
    const bin = path.join(c.dir, 'bin');
    c.put(path.join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "x 9 9 2048 9% /"\n');
    fs.chmodSync(path.join(bin, 'df'), 0o755);
    const res = c.run([], { bin });
    expect(res.status).toBe(1);
    expect(res.out).toContain('less than that free');
    expect(res.downloaded).toEqual([]);
    // The same disk lets through a run that brings little.
    c.withdraw('video/a.mp4');
    c.produce('index.html', 'next');
    const small = c.run([], { bin });
    expect(small.status, small.out).toBe(0);
    expect(c.read('index.html')).toBe('next');
  });

  it('keeps an edited page and a new page, and lists both as waiting to publish', () => {
    const c = new Case().made();
    // The same size as the page it replaces.
    c.edit('index.html', 'FRONT PAGE');
    c.edit('events/mine.html', 'my event');
    c.edit('events/worlds.html~', 'an editor\'s backup');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual([]);
    expect(c.read('index.html')).toBe('FRONT PAGE');
    expect(c.read('events/mine.html')).toBe('my event');
    expect(res.out).toMatch(/waiting to publish: 2\r?\n {2}events\/mine\.html\r?\n {2}index\.html/);
    // Defect caught: a warning on every run while an edit waits, which teaches the reader to skip warnings.
    expect(res.out).not.toContain('WARNING');
  });

  it('keeps an edited page that production changed too, and names it', () => {
    const c = new Case().made();
    c.edit('index.html', 'my front page');
    c.produce('index.html', 'their front page');
    for (let run = 0; run < 2; run++) {
      const res = c.run();
      expect(res.status, res.out).toBe(0);
      expect(res.downloaded).toEqual([]);
      expect(c.read('index.html')).toBe('my front page');
      expect(res.out).toMatch(/WARNING: .*index\.html/);
    }
  });

  it('removes a page production withdrew, but not one edited here', () => {
    const c = new Case().made();
    c.edit('newsletters/1999.html', 'my 1999');
    for (const key of ['newsletters/1999.html', 'events/worlds.html']) c.withdraw(key);
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.files()).toEqual(['index.html', 'newsletters/1999.html', 'newsletters/2000.html']);
    expect(fs.existsSync(path.join(c.copyRoot, 'events'))).toBe(false);
    expect(c.read('newsletters/1999.html')).toBe('my 1999');
    expect(res.out).toMatch(/WARNING: .*newsletters\/1999\.html/);
  });

  it('puts a folder where production held a file', () => {
    // Defect caught: a page that became a folder blocking every later download.
    const c = new Case();
    c.produce('results', 'one page');
    c.made();
    c.withdraw('results');
    c.produce('results/2026.html', 'many pages');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('results/2026.html')).toBe('many pages');
  });

  it('gives the page back when an edit is deleted', () => {
    const c = new Case().made();
    fs.rmSync(path.join(c.copyRoot, 'index.html'));
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(['index.html']);
    expect(c.read('index.html')).toBe('front page');
  });

  it('takes a page that was only saved again unchanged as unedited', () => {
    // Defect caught: a touched page kept as an edit for ever, and published over newer ones.
    const c = new Case().made();
    c.edit('index.html', PRODUCTION['index.html']);
    c.produce('index.html', 'next front page');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('index.html')).toBe('next front page');
  });

  it('takes an edit that production now holds as production\'s', () => {
    // Defect caught: a page published from another computer kept as an edit for ever.
    const c = new Case().made();
    c.edit('index.html', 'agreed');
    c.produce('index.html', 'agreed');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain('waiting to publish');
    c.produce('index.html', 'later');
    c.run();
    expect(c.read('index.html')).toBe('later');
  });

  it('with a prefix, brings only that part up to date and removes nothing outside it', () => {
    const c = new Case().made();
    c.produce('newsletters/1999.html', 'corrected');
    c.produce('index.html', 'changed');
    c.withdraw('events/worlds.html');
    c.withdraw('newsletters/2000.html');
    const res = c.run(['--prefix', 'newsletters/']);
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(['newsletters/1999.html']);
    expect(c.files()).toEqual(['events/worlds.html', 'index.html', 'newsletters/1999.html']);
    expect(c.read('index.html')).toBe('front page');
  });

  it.each([
    ['the listing fails', { listFails: 'An error occurred (AccessDenied) when calling the ListObjectsV2 operation: stub' }, [], 'AccessDenied'],
    ['the prefix matches nothing', {}, ['--prefix', 'no-such/'], "begins with 'no-such/'"],
  ] as Array<[string, Config, string[], string]>)('changes nothing when %s', (_what, config, args, said) => {
    // Defect caught: a refused listing read as an empty archive, which would empty the copy.
    const c = new Case().made();
    const res = c.run(args, config);
    expect(res.status).toBe(1);
    expect(res.out).toContain(said);
    expect(c.files()).toEqual(FILE_KEYS);
  });

  it('changes nothing when the listing of the whole archive has no front page', () => {
    // Defect caught: a listing cut short emptying most of the copy.
    const c = new Case().made();
    for (const key of ['index.html', 'events/worlds.html']) c.withdraw(key);
    const res = c.run();
    expect(res.status).toBe(1);
    expect(res.out).toContain('no front page');
    expect(c.files()).toEqual(FILE_KEYS);
  });

  it.each([
    ['is refused', { refuse: ['index.html'] }],
    ['arrives damaged', { corrupt: 'index.html' }],
  ] as Array<[string, Config]>)('fails, keeping the old page, when a download %s, and the next run finishes it', (_how, config) => {
    // Defect caught: half a page put in place of a whole one, or a run that says
    // the copy is up to date when a page never came.
    const c = new Case().made();
    c.produce('index.html', 'next');
    c.produce('events/worlds.html', 'next worlds');
    const res = c.run([], config);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/ERROR: .*index\.html/);
    expect(c.read('index.html')).toBe('front page');
    expect(c.read('events/worlds.html')).toBe('next worlds');
    const again = c.run();
    expect(again.status, again.out).toBe(0);
    expect(again.downloaded).toEqual(['index.html']);
    expect(c.read('index.html')).toBe('next');
  });

  it('is finished by the same command after it was killed part way, edits still kept', () => {
    // Defect caught: a power cut leaving half a page that is then taken for an edit, or an edit lost.
    const c = new Case().made();
    c.edit('events/worlds.html', 'mine');
    c.produce('index.html', 'next');
    const dead = c.run([], { killAt: 'index.html' });
    expect(dead.status).not.toBe(0);
    expect(c.read('index.html')).toBe('front page');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('index.html')).toBe('next');
    expect(c.read('events/worlds.html')).toBe('mine');
    // Nothing half-downloaded stays behind.
    expect(fs.readdirSync(path.join(c.copyRoot, '.footbag-copy', 'incoming'))).toEqual([]);
  });

  it('never overwrites a page edited while it was being downloaded', () => {
    const c = new Case().made();
    c.produce('index.html', 'next');
    const res = c.run([], { editDuring: 'index.html' });
    expect(res.status, res.out).toBe(0);
    expect(c.read('index.html')).toBe('typed while it ran');
    expect(res.out).toMatch(/WARNING: .*index\.html/);
  });

  it('writes nothing through a link inside the copy, and says which file it left', () => {
    // Defect caught: a page written into whatever folder the link points at.
    const c = new Case().made();
    const outside = path.join(c.dir, 'outside');
    fs.mkdirSync(outside);
    fs.rmSync(path.join(c.copyRoot, 'events'), { recursive: true });
    fs.symlinkSync(outside, path.join(c.copyRoot, 'events'));
    const res = c.run();
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/ERROR: .*events\/worlds\.html/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('changes nothing when the record of what was downloaded is damaged', () => {
    // Defect caught: a damaged record read as an empty one, so every edit looks
    // like a page nobody touched.
    const c = new Case().made();
    c.edit('index.html', 'mine');
    const record = path.join(c.copyRoot, '.footbag-copy', 'record.jsonl');
    fs.writeFileSync(record, `{broken\n${fs.readFileSync(record, 'utf8')}`);
    c.produce('events/worlds.html', 'next');
    const res = c.run();
    expect(res.status).toBe(1);
    expect(res.out).toContain('cannot be read');
    expect(c.read('index.html')).toBe('mine');
    expect(c.read('events/worlds.html')).toBe('worlds');
  });

  it('reads a record whose last line a stopped run cut short', () => {
    const c = new Case().made();
    c.edit('index.html', 'mine');
    fs.appendFileSync(path.join(c.copyRoot, '.footbag-copy', 'record.jsonl'), '{"key": "events/wor');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('index.html')).toBe('mine');
    expect(res.downloaded).toEqual([]);
  });

  it('is still finished by the same command when the run after a cut-short line is stopped too', () => {
    // Defect caught: the next line joined to the cut one, so the record reads as
    // damaged and no run can ever bring the copy up to date again.
    const c = new Case().made();
    fs.appendFileSync(path.join(c.copyRoot, '.footbag-copy', 'record.jsonl'), '{"key": "events/wor');
    // Saved again unchanged, which the second run records before it downloads.
    c.edit('index.html', PRODUCTION['index.html']);
    c.produce('events/worlds.html', 'next');
    expect(c.run([], { killAt: 'events/worlds.html' }).status).not.toBe(0);
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('events/worlds.html')).toBe('next');
  });
});

/** Runs the state helper on argv[4:], the person saving the page argv[3] the moment it is put in place. */
const SAVED_ONCE_LANDED = `
import os, sys
sys.path.insert(0, sys.argv[1])
import archive_copy_state
landed, replace = os.path.join(sys.argv[2], sys.argv[3]), os.replace
def replace_and_save(source, target):
    replace(source, target)
    if target == landed:
        with open(target, 'w') as page:
            page.write('my own')
        # A later second than the download's, however coarse the disk's clock.
        later = os.stat(target).st_mtime + 1
        os.utime(target, (later, later))
os.replace = replace_and_save
sys.argv = ['archive_copy_state.py', *sys.argv[4:]]
sys.exit(archive_copy_state.main())
`;

/** Runs the state helper on argv[4:], dying the moment the page argv[3] is put in place. */
const DIE_ONCE_LANDED = `
import os, signal, sys
sys.path.insert(0, sys.argv[1])
import archive_copy_state
landed, replace = os.path.join(sys.argv[2], sys.argv[3]), os.replace
def replace_and_die(source, target):
    replace(source, target)
    if target == landed:
        os.kill(os.getpid(), signal.SIGKILL)
os.replace = replace_and_die
sys.argv = ['archive_copy_state.py', *sys.argv[4:]]
sys.exit(archive_copy_state.main())
`;

describe.skipIf(!HAS_PTY_DRIVER)('archive_copy_state.py: a page landed by a run that died before recording it', () => {
  const LANDED = 'newsletters/1999.html';
  /** Brings the page's second version, with something happening the moment it is in place. */
  function refreshWith(program: string, c: Case) {
    c.produce(LANDED, 'second');
    const listing = path.join(c.dir, 'listing.json');
    const rows = Object.entries({ ...PRODUCTION, [LANDED]: 'second' }).map(([key, body]) => [key, body.length, `"${md5(body).toString('hex')}"`]);
    fs.writeFileSync(listing, JSON.stringify(rows));
    return spawnSync('python3', ['-B', '-c', program, path.dirname(STATE), c.copyRoot, LANDED,
      'refresh', '--copy', c.copyRoot, '--listing', listing, '--capture', c.capture, '--bucket', BUCKET,
      '--aws', path.join(c.dir, 'aws')], { encoding: 'utf-8', ...SPAWN_GUARD });
  }

  it('keeps an edit saved in the instant after the page was put in place', () => {
    // Defect caught: the edit recorded as the downloaded page, then overwritten in silence.
    // It is as long as the page it replaces, so its size does not give it away.
    const c = new Case().made();
    const res = refreshWith(SAVED_ONCE_LANDED, c);
    expect(res.status, res.stderr).toBe(0);
    expect(edits(c)).toMatch(/^E\t[^\t]*\tnewsletters\/1999\.html\0$/);
    c.produce(LANDED, 'third');
    expect(c.run().status).toBe(0);
    expect(c.read(LANDED)).toBe('my own');
  });

  /** A copy whose last run died between putting the page's second version in place and recording it. */
  function diedOnceLanded(): Case {
    const c = new Case().made();
    const died = refreshWith(DIE_ONCE_LANDED, c);
    expect(died.signal, died.stderr).toBe('SIGKILL');
    expect(c.read(LANDED)).toBe('second');
    return c;
  }
  const edits = (c: Case) => spawnSync('python3', [STATE, 'edits', '--copy', c.copyRoot], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;

  it('is not taken for the person\'s edit when the run really died there', () => {
    // Defect caught: the coming page never written down, so after a power cut a
    // page nobody touched stays behind production for ever.
    const c = diedOnceLanded();
    expect(edits(c)).toBe('');
    c.produce(LANDED, 'third');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read(LANDED)).toBe('third');
  });

  it.each([
    ['production changed it again', (c: Case) => c.produce(LANDED, 'third')],
    ['production withdrew it', (c: Case) => c.withdraw(LANDED)],
  ] as Array<[string, (c: Case) => void]>)('keeps and names an edit the person then made to it, when %s', (_what, then) => {
    // Defect caught: a correction typed after a stopped run overwritten or deleted
    // by the run that finishes it.
    const c = diedOnceLanded();
    c.edit(LANDED, 'mine');
    expect(edits(c)).toMatch(/^E\t[^\t]*\tnewsletters\/1999\.html\0$/);
    then(c);
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read(LANDED)).toBe('mine');
    expect(res.out).toMatch(/WARNING: .*newsletters\/1999\.html/);
  });

  it('is known as downloaded, so the next change on production still arrives', () => {
    // Defect caught: a page nobody edited reported for ever as the person's edit.
    const c = new Case().made();
    c.produce('index.html', 'second');
    c.run();
    // The record as it stands between the file landing and the line saying so.
    const record = path.join(c.copyRoot, '.footbag-copy', 'record.jsonl');
    const old = { key: 'index.html', etag: md5('front page').toString('hex'), md5: md5('front page').toString('hex'), stat: [1, 1, 1], coming: md5('second').toString('hex') };
    fs.appendFileSync(record, `${JSON.stringify(old)}\n`);
    c.produce('index.html', 'third');
    const edits = spawnSync('python3', [STATE, 'edits', '--copy', c.copyRoot], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(edits.stdout, edits.stderr).toBe('');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('index.html')).toBe('third');
  });
});

/** Runs the state helper on argv[4:], with argv[3] happening as a file is taken from the capture argv[2]. */
const WHILE_TAKING = `
import errno, os, signal, subprocess, sys, threading
sys.path.insert(0, sys.argv[1])
import archive_copy_state as state
capture, what, args = sys.argv[2], sys.argv[3], sys.argv[4:]
copy = args[args.index('--copy') + 1]
replace, fingerprint, stat = os.replace, state.fingerprint, os.stat
once = threading.Lock()
def taking(source):
    return str(source).startswith(capture + os.sep)
def replace_or_not(source, target):
    if taking(source) and what == 'a second run' and once.acquire(blocking=False):
        second = subprocess.run([sys.executable, '-B', state.__file__, *args], capture_output=True, text=True)
        print('SECOND:', second.returncode, second.stderr)
    if taking(source) and what in ('another disk', 'a disk found to be another only on moving'):
        raise OSError(errno.EXDEV, 'Invalid cross-device link', source)
    if taking(source) and what == 'killed before':
        os.kill(os.getpid(), signal.SIGKILL)
    replace(source, target)
    if taking(source) and what == 'killed after':
        os.kill(os.getpid(), signal.SIGKILL)
def fingerprint_then(path, *rest, **more):
    if taking(path) and what == 'capture edited as it is copied' and more.get('copy_to'):
        with open(path, 'w') as page:
            page.write('WORLDS')
    found = fingerprint(path, *rest, **more)
    if taking(path) and what == 'copy edited':
        with open(os.path.join(copy, os.path.relpath(path, capture)), 'w') as page:
            page.write('typed while it ran')
    if taking(path) and what == 'capture edited':
        with open(path, 'w') as page:
            page.write('FRONT PAGE')
    return found
os.replace, state.fingerprint = replace_or_not, fingerprint_then
note = state.Copy.note
def note_then(self, key, row):
    note(self, key, row)
    source = os.path.join(capture, key)
    if not (row and row.get('coming') and os.path.exists(source) and what.endswith('once proved') and once.acquire(blocking=False)):
        return
    if what == 'capture edited once proved':
        with open(source, 'w') as page:
            page.write('FRONT PAGE')
    else:
        os.link(source, source + ' too')
state.Copy.note = note_then
def stat_of_a_second_drive(path, *rest, **more):
    found = stat(path, *rest, **more)
    return os.stat_result((*found[:2], found.st_dev + 1, *found[3:])) if str(path) == capture else found
if what == 'another disk':
    os.stat = stat_of_a_second_drive
sys.argv = ['archive_copy_state.py', *args]
sys.exit(state.main())
`;

describe.skipIf(!HAS_PTY_DRIVER)('fetch-archive-copy.sh: moving files out of the old site\'s copy', () => {
  const MARK = '.moved-to-archive-copy';
  const inCapture = (c: Case, key: string) => (fs.existsSync(path.join(c.capture, key)) ? fs.readFileSync(path.join(c.capture, key), 'utf8') : null);
  /** What this computer holds of a page, in the old site's copy and then in the new one. */
  const held = (c: Case, key: string) => [inCapture(c, key), c.read(key)].filter((body) => body !== null);
  /** An old site's copy that holds every page production does. */
  function captured(): Case {
    const c = new Case();
    for (const [key, body] of Object.entries(PRODUCTION)) c.put(path.join(c.capture, key), body);
    return c;
  }
  function takeWhile(c: Case, what: string, command: 'refresh' | 'need' = 'refresh') {
    const listing = path.join(c.dir, 'listing.json');
    fs.writeFileSync(listing, JSON.stringify(Object.entries(PRODUCTION).map(([key, body]) => [key, body.length, `"${md5(body).toString('hex')}"`])));
    fs.writeFileSync(path.join(c.dir, 'config.json'), JSON.stringify({ name: BUCKET, copy: c.copyRoot }));
    fs.mkdirSync(c.copyRoot, { recursive: true, mode: 0o700 });
    return spawnSync('python3', ['-B', '-c', WHILE_TAKING, path.dirname(STATE), c.capture, what,
      command, '--copy', c.copyRoot, '--listing', listing, '--capture', c.capture,
      ...(command === 'refresh' ? ['--bucket', BUCKET, '--aws', path.join(c.dir, 'aws')] : [])], { encoding: 'utf-8', ...SPAWN_GUARD });
  }

  it('holds nothing twice, downloads nothing that is here, marks the old copy, and has nothing to do next time', () => {
    // Defect caught: 72 GB held twice, or fetched though it is here, or a later backup
    // of the emptied folder taken for the whole old site.
    const c = captured();
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual([]);
    for (const key of FILE_KEYS) {
      expect(inCapture(c, key), key).toBeNull();
      expect(c.read(key), key).toBe(PRODUCTION[key]);
    }
    expect(fs.existsSync(path.join(c.capture, MARK))).toBe(true);
    expect(mode(path.join(c.copyRoot, 'index.html'))).toBe('600');
    const next = c.run();
    expect(next.status, next.out).toBe(0);
    expect(next.out).toContain('Nothing to move');
  });

  it('copies two pages that are one file on the disk, so an edit to one leaves the other', () => {
    // Defect caught: a correction to one page silently changing another.
    const c = new Case();
    c.produce('events/same.html', 'worlds');
    c.put(path.join(c.capture, 'events/worlds.html'), 'worlds');
    fs.linkSync(path.join(c.capture, 'events/worlds.html'), path.join(c.capture, 'events/same.html'));
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(['index.html', 'newsletters/1999.html', 'newsletters/2000.html']);
    c.edit('events/same.html', 'mine');
    expect(c.read('events/worlds.html')).toBe('worlds');
    expect(inCapture(c, 'events/worlds.html')).toBe('worlds');
  });

  it('takes nothing through a link', () => {
    // Defect caught: a file moved out of a folder that is not the old site's copy, or a
    // link put in the copy, through which an edit lands somewhere else.
    const c = new Case();
    const outside = path.join(c.dir, 'outside');
    for (const [key, body] of Object.entries(PRODUCTION)) c.put(path.join(outside, key), body);
    fs.mkdirSync(c.capture);
    fs.symlinkSync(path.join(outside, 'index.html'), path.join(c.capture, 'index.html'));
    fs.symlinkSync(path.join(outside, 'newsletters'), path.join(c.capture, 'newsletters'));
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual(FILE_KEYS);
    for (const key of FILE_KEYS) expect(fs.readFileSync(path.join(outside, key), 'utf8')).toBe(PRODUCTION[key]);
    expect(fs.lstatSync(path.join(c.copyRoot, 'index.html')).isFile()).toBe(true);
  });

  it.each([
    ['another disk', false],
    ['a disk found to be another only on moving', true],
  ])('copies from %s, leaving the old site\'s copy whole', (what, marked) => {
    // Defect caught: a run that cannot finish where the old copy is on a second drive,
    // or a whole old copy marked as emptied, so its backup is refused.
    const c = captured();
    const res = takeWhile(c, what);
    expect(res.status, res.stderr).toBe(0);
    for (const key of FILE_KEYS) expect(held(c, key), key).toEqual([PRODUCTION[key], PRODUCTION[key]]);
    expect(fs.existsSync(path.join(c.dir, 'aws-calls.log'))).toBe(false);
    expect(fs.existsSync(path.join(c.capture, MARK))).toBe(marked);
  });

  it.each(['killed before', 'killed after'])('loses no page to a run %s a move, and the next run finishes it', (when) => {
    // Defect caught: a page that is in neither folder after a power cut, or that is
    // then taken for the person's edit.
    const c = captured();
    expect(takeWhile(c, when).signal).toBe('SIGKILL');
    for (const key of FILE_KEYS) expect(held(c, key), key).toEqual([PRODUCTION[key]]);
    expect(fs.existsSync(path.join(c.capture, MARK))).toBe(true);
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(res.downloaded).toEqual([]);
    expect(res.out).not.toContain('waiting to publish');
    for (const key of FILE_KEYS) {
      expect(held(c, key), key).toEqual([PRODUCTION[key]]);
      // Defect caught: old members' contact details left as open as the old site's copy was.
      expect(mode(path.join(c.copyRoot, key)), key).toBe('600');
    }
    expect(c.run().out).toContain('Nothing to move');
  });

  it('keeps both the person\'s page and the old site\'s when one is typed into the copy meanwhile', () => {
    // Defect caught: the original deleted because its place was taken.
    const c = captured();
    for (const folder of ['events', 'newsletters']) fs.mkdirSync(path.join(c.copyRoot, folder), { recursive: true });
    const res = takeWhile(c, 'copy edited');
    expect(res.status, res.stderr).toBe(0);
    for (const key of FILE_KEYS) expect(held(c, key), key).toEqual([PRODUCTION[key], 'typed while it ran']);
  });

  it.each(['capture edited', 'capture edited once proved'])('does not take a page that changed after it was proved: %s', (when) => {
    // Defect caught: a page that is not production's recorded as if it were, and lost
    // to the next download. It is as long as the one proved, so its size does not
    // give it away.
    const c = new Case();
    c.put(path.join(c.capture, 'index.html'), PRODUCTION['index.html']);
    const res = takeWhile(c, when);
    expect(res.status, res.stderr).toBe(0);
    expect(held(c, 'index.html')).toEqual(['FRONT PAGE', 'front page']);
  });

  it('does not move a page that was given a second name after it was proved', () => {
    // Defect caught: an edit in the copy changing the old site's page under its other name.
    const c = new Case();
    c.put(path.join(c.capture, 'index.html'), PRODUCTION['index.html']);
    const res = takeWhile(c, 'capture linked once proved');
    expect(res.status, res.stderr).toBe(0);
    c.edit('index.html', 'mine');
    expect(inCapture(c, 'index.html too')).toBe(PRODUCTION['index.html']);
  });

  it('stops rather than download many megabytes that this computer already holds', () => {
    // Defect caught: tens of gigabytes downloaded again because the files here could not be proved.
    const c = captured();
    const film = Buffer.alloc(52 * 1024 * 1024, 'film');
    // In parts of a size no tool uses, so equality cannot be proved.
    c.produce('video/a.mp4', film, 7 * 1024 * 1024);
    c.put(path.join(c.capture, 'video/a.mp4'), film);
    const res = c.run([], { typed: 'yes\n' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('nothing was downloaded');
    expect(res.out).toContain('video/a.mp4');
    expect(res.downloaded).toEqual([]);
    expect(res.bulk).toBe(0);
    // What was proved is in place, the rest is where it was, and a second run stops too.
    for (const key of FILE_KEYS) expect(held(c, key), key).toEqual([PRODUCTION[key]]);
    expect(fs.statSync(path.join(c.capture, 'video/a.mp4')).size).toBe(film.length);
    expect(c.run().downloaded).toEqual([]);
    // Once it can be proved, the same command finishes.
    c.produce('video/a.mp4', film, 8 * 1024 * 1024);
    const done = c.run();
    expect(done.status, done.out).toBe(0);
    expect(done.downloaded).toEqual([]);
    expect(fs.existsSync(path.join(c.capture, 'video/a.mp4'))).toBe(false);
  });

  it('does not call a page it removed the person\'s own', () => {
    // Defect caught: a person told to publish a page that production withdrew.
    const c = captured();
    expect(c.run([], { typed: 'yes\n' }).status).toBe(0);
    c.withdraw('events/worlds.html');
    const res = c.run();
    expect(res.status, res.out).toBe(0);
    expect(c.read('events/worlds.html')).toBeNull();
    expect(res.out).not.toContain('waiting to publish');
  });

  it('downloads what sits in a folder of the old copy that cannot be read', () => {
    // Defect caught: one closed folder stopping every download, blamed on production's listing.
    const c = captured();
    fs.chmodSync(path.join(c.capture, 'newsletters'), 0o000);
    try {
      const res = c.run([], { typed: 'yes\n' });
      expect(res.status, res.out).toBe(0);
      expect(res.downloaded).toEqual(['newsletters/1999.html', 'newsletters/2000.html']);
    } finally {
      fs.chmodSync(path.join(c.capture, 'newsletters'), 0o700);
    }
  });

  it('does not take a page that changed while it was being copied', () => {
    // Defect caught: a page that must be copied is read a second time, and what that
    // brings recorded as production's though it is not.
    const c = new Case();
    c.put(path.join(c.capture, 'events/worlds.html'), 'worlds');
    fs.linkSync(path.join(c.capture, 'events/worlds.html'), path.join(c.capture, 'events/other name.html'));
    const res = takeWhile(c, 'capture edited as it is copied');
    expect(res.status, res.stderr).toBe(0);
    expect(held(c, 'events/worlds.html')).toEqual(['WORLDS', 'worlds']);
  });

  it('refuses a second run while one is moving files, and the first still moves them all', () => {
    // Defect caught: two runs moving and recording the same files at once.
    const c = captured();
    const res = takeWhile(c, 'a second run');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/SECOND: 1 ERROR: another run is changing this copy/);
    for (const key of FILE_KEYS) {
      expect(inCapture(c, key), key).toBeNull();
      expect(c.read(key), key).toBe(PRODUCTION[key]);
    }
  });

  it('fails, naming the file and losing none, when one cannot be moved, and the next run finishes', () => {
    // Defect caught: a refused move turning into the second copy the person was told
    // would not be made, or a file lost to it.
    const c = captured();
    fs.chmodSync(path.join(c.capture, 'newsletters/1999.html'), 0o640);
    fs.chmodSync(path.join(c.capture, 'newsletters'), 0o500);
    try {
      const res = c.run([], { typed: 'yes\n' });
      expect(res.status).toBe(1);
      expect(res.out).toMatch(/ERROR: .*newsletters/);
      expect(res.downloaded).toEqual([]);
      for (const key of FILE_KEYS) expect(held(c, key), key).toEqual([PRODUCTION[key]]);
      // Defect caught: a file that stayed where it was, changed all the same.
      expect(mode(path.join(c.capture, 'newsletters/1999.html'))).toBe('640');
    } finally {
      fs.chmodSync(path.join(c.capture, 'newsletters'), 0o700);
    }
    const again = c.run();
    expect(again.status, again.out).toBe(0);
    for (const key of FILE_KEYS) expect(c.read(key), key).toBe(PRODUCTION[key]);
  });

  it('asks the disk for room only for what is new to it', () => {
    // Defect caught: a person refused for want of room the run does not need, or let
    // through to fill the disk.
    const film = Buffer.alloc(3 * MB, 'film');
    const almostFull = (c: Case) => {
      const bin = path.join(c.dir, 'bin');
      c.put(path.join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "x 9 9 2048 9% /"\n');
      fs.chmodSync(path.join(bin, 'df'), 0o755);
      return bin;
    };
    const has = new Case();
    has.produce('video/a.mp4', film);
    has.put(path.join(has.capture, 'video/a.mp4'), film);
    const moved = has.run([], { typed: 'yes\n', bin: almostFull(has) });
    expect(moved.status, moved.out).toBe(0);
    const lacks = new Case();
    lacks.produce('video/a.mp4', film);
    const refused = lacks.run([], { typed: 'yes\n', bin: almostFull(lacks) });
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('less than that free');
    expect(refused.downloaded).toEqual([]);
    // The film is already in a copy whose record is gone.
    const there = new Case();
    there.produce('video/a.mp4', film);
    there.put(path.join(there.copyRoot, 'video/a.mp4'), film);
    const kept = there.run([], { typed: 'yes\n', bin: almostFull(there) });
    expect(kept.status, kept.out).toBe(0);
    // A film with a second name on the disk is copied, so it takes its size again.
    const linked = new Case();
    linked.produce('video/a.mp4', film);
    linked.put(path.join(linked.capture, 'video/a.mp4'), film);
    fs.linkSync(path.join(linked.capture, 'video/a.mp4'), path.join(linked.capture, 'video/b.mp4'));
    const second = linked.run([], { typed: 'yes\n', bin: almostFull(linked) });
    expect(second.status).toBe(1);
    expect(second.out).toContain('less than that free');
  });

  it.each([
    ['this disk', '4 46 4 46 0 move'],
    ['another disk', '4 46 4 46 46 copy'],
  ])('counts what a first copy takes when the old site\'s copy is on %s', (what, counted) => {
    // Defect caught: a person whose old copy is on a second drive told its files take
    // no room, and the disk filled. The four pages hold 46 bytes.
    const res = takeWhile(captured(), what, 'need');
    expect(res.stdout.trim(), res.stderr).toBe(counted);
  });
});
