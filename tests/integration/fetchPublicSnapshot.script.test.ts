/**
 * Fetching the public snapshot: scripts/fetch-public-snapshot.sh and its
 * root-side body.
 *
 * An operator types APPLY and receives one checked file; the staging host is
 * left holding nothing of the copy of production it read, whether the build
 * worked, was refused or arrived damaged; and a failed run never replaces the
 * file fetched before it.
 *
 * Whole runs, at a pseudo-terminal, against a stand-in ssh that hands the
 * session to the real root-side body on a scratch host root. The stand-in
 * docker runs the real builder on a miniature copy of production, so the file
 * that arrives is one the builder made. The stand-in AWS CLI answers only the
 * three `--query` shapes the body asks for.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, cleanupTestDb } from '../fixtures/testDb';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { PRIVATE_MARK, createSnapshotSource } from '../fixtures/publicSnapshotSource';
import { insertMember } from '../fixtures/factories';

const { dbPath } = setTestEnv('7582');
const REPO = process.cwd();
const SCRIPT = path.join(REPO, 'scripts/fetch-public-snapshot.sh');
const root = createScratchDir('fetch-public-snapshot');
const bin = path.join(root, 'bin');
const srv = path.join(root, 'srv');
const home = path.join(root, 'home');
const objects = path.join(root, 's3');
const work = path.join(srv, 'db', 'public-snapshot');
const calls = path.join(root, 'calls.txt');
const saved = path.join(home, 'footbag-project-dev', 'public-site-data', 'footbag-public.db');

const NEWEST = 'staging-copy/footbag-20260203T000000Z-copy.db.gz';
const OLDER = 'staging-copy/footbag-20260201T000000Z-copy.db.gz';

function exe(name: string, body: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

/** Put a copy of production in the stand-in bucket, as the upload leaves it. */
function store(key: string, change: (db: BetterSqlite3.Database) => void = () => {}): void {
  const file = path.join(root, 'copy.db');
  fs.rmSync(file, { force: true });
  const db = createSnapshotSource(file);
  change(db);
  db.pragma('journal_mode = DELETE');
  db.close();
  const body = gzipSync(fs.readFileSync(file));
  fs.writeFileSync(path.join(objects, path.basename(key)), body);
  fs.writeFileSync(path.join(objects, `${path.basename(key)}.sha256`), createHash('sha256').update(body).digest('hex'));
}

function runEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FOOTBAG_KNOWN_HOSTS: path.join(root, 'known_hosts'),
    SNAPSHOT_SRV_DIR: srv,
    SNAPSHOT_COMPOSE_BIN: path.join(bin, 'docker'),
    SNAPSHOT_AWS_BIN: path.join(bin, 'aws'),
    ...extra,
  };
}

const fetchAtTerminal = (typed: string, extra: Record<string, string> = {}) =>
  spawnAtTerminal(`printf 'sudo-password\\n' | bash ${JSON.stringify(SCRIPT)}`, { typed, env: runEnv(extra), cwd: REPO });

beforeAll(() => {
  for (const dir of [bin, objects, path.join(srv, 'db'), path.join(srv, 'docker'), home]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'known_hosts'), '[203.0.113.10]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIStandIn\n');
  exe('ssh', [
    `if [[ "\${1:-}" == "-G" ]]; then printf 'user footbag\\nhostname 203.0.113.10\\nport 2222\\n'; exit 0; fi`,
    hostIdentityAnswer(),
    // sudo consumes the password line, then bash runs the rest of the stream.
    'IFS= read -r _',
    `echo session >> ${JSON.stringify(calls)}`,
    'if [[ "${SSH_MODE:-}" == cut ]]; then bash | head -c 20000; else bash; fi',
  ].join('\n'));
  exe('aws', `
S=${JSON.stringify(objects)}
case "$1 $2" in
  "s3api list-objects-v2") ls "$S" 2>/dev/null | grep -v sha256 | sed 's|^|staging-copy/|' | paste -s ; [[ -n "$(ls "$S")" ]] || echo None ;;
  "s3api head-object") while (( $# )); do [[ "$1" == --key ]] && key="\${2##*/}"; shift; done
    printf '%s\\t%s\\n' "$(stat -c %s "$S/$key")" "$(cat "$S/$key.sha256")" ;;
  "s3 cp") echo "cp $4" >> ${JSON.stringify(calls)}; cp "$S/\${4##*/}" "$5" ;;
  *) echo "stand-in aws: unexpected call $*" >&2; exit 255 ;;
esac`);
  // Runs the builder on the scratch host root the container would have mounted.
  exe('docker', `
for a in "$@"; do case "$a" in FOOTBAG_DB_PATH=*) export FOOTBAG_DB_PATH="\${a#FOOTBAG_DB_PATH=}" ;; esac; done
export FOOTBAG_DB_PATH="\${FOOTBAG_DB_PATH/#\\/app/${srv.replace(/\//g, '\\/')}}"
source="\${!#}"
cd ${JSON.stringify(REPO)} && exec node_modules/.bin/tsx src/runPublicSnapshot.ts --source "\${source/#\\/app/${srv.replace(/\//g, '\\/')}}"`);
});

beforeEach(() => {
  for (const dir of [objects, work, path.join(home, 'footbag-project-dev')]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(objects);
  fs.rmSync(calls, { force: true });
  fs.writeFileSync(path.join(srv, 'env'), 'FOOTBAG_ENV=staging\nAWS_PROFILE=footbag-staging-runtime\n');
});

afterAll(() => {
  removeScratch(root);
  cleanupTestDb(dbPath);
});

/** The file fetched before this run, which a failed run must leave alone. */
function fetchedBefore(): void {
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, 'fetched before');
}

describe.skipIf(!HAS_PTY_DRIVER)('fetching the public snapshot', () => {
  // Defect caught: the operator receives an old copy's content, a damaged or
  // half-public file, or leaves members' data lying on the staging host.
  it('saves a checked snapshot of the newest copy and leaves nothing on the host', () => {
    store(OLDER, (db) => { insertMember(db, { id: 'member_persona_old', slug: 'old' }); });
    store(NEWEST);
    fetchedBefore();
    const res = fetchAtTerminal('APPLY\n');
    expect(res.status, res.stdout).toBe(0);
    const db = new BetterSqlite3(saved, { readonly: true });
    expect(db.prepare('SELECT title FROM events ORDER BY id').pluck().all()).toEqual(['Snapshot Jam', 'Unsanctioned Jam']);
    expect(db.prepare('SELECT COUNT(*) FROM members').pluck().get()).toBe(1);
    db.close();
    expect(fs.readFileSync(saved).includes(Buffer.from(PRIVATE_MARK))).toBe(false);
    expect(fs.readFileSync(calls, 'utf8')).toContain(`cp s3://footbag-production-db-snapshots/${NEWEST}`);
    expect(fs.readdirSync(work)).toEqual([]);
    expect(fs.readdirSync(path.dirname(saved))).toEqual(['footbag-public.db']);
  });

  // Defect caught: a refused build still delivers a file, or its refusal leaves
  // the source, which holds every member's details, on the host.
  it('saves nothing when the builder refuses, says why, and still clears the host', () => {
    store(NEWEST, (db) => { insertMember(db, { id: 'member_persona_tester', slug: 'tester' }); });
    fetchedBefore();
    const res = fetchAtTerminal('APPLY\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/already holds test personas/);
    expect(fs.readFileSync(saved, 'utf8')).toBe('fetched before');
    expect(fs.readdirSync(work)).toEqual([]);
  });

  // Defect caught: a dropped connection's half a file is saved as the snapshot.
  it('refuses a file cut short on the way', () => {
    store(NEWEST);
    fetchedBefore();
    const res = fetchAtTerminal('APPLY\n', { SSH_MODE: 'cut' });
    expect(res.status).toBe(1);
    expect(fs.readFileSync(saved, 'utf8')).toBe('fetched before');
    expect(fs.readdirSync(path.dirname(saved))).toEqual(['footbag-public.db']);
  });

  // Defect caught: a download damaged between the bucket and the host is built
  // from as though it were the copy production made.
  it('refuses a copy whose digest is not the one uploaded, and an empty bucket', () => {
    store(NEWEST);
    fs.writeFileSync(path.join(objects, `${path.basename(NEWEST)}.sha256`), '0'.repeat(64));
    expect(fetchAtTerminal('APPLY\n').stdout).toMatch(/SHA-256 differs/);
    fs.rmSync(objects, { recursive: true });
    fs.mkdirSync(objects);
    const none = fetchAtTerminal('APPLY\n');
    expect(none.status).toBe(1);
    expect(none.stdout).toMatch(/holds no copy of production/);
    expect(fs.existsSync(saved)).toBe(false);
  });

  // Defect caught: the build starts on the host although the operator said no.
  it('reaches no build session without the typed APPLY', () => {
    store(NEWEST);
    const res = fetchAtTerminal('no\n');
    expect(res.status).toBe(1);
    expect(fs.existsSync(calls)).toBe(false);
  });

  // Defect caught: a linked folder sends the download into a shared or synced
  // place, or back into the checkout where it could be committed.
  it('refuses a download folder that is a link', () => {
    fs.mkdirSync(path.join(home, 'footbag-project-dev'));
    fs.symlinkSync(root, path.dirname(saved));
    const res = fetchAtTerminal('APPLY\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/is a link/);
    expect(fs.existsSync(calls)).toBe(false);
  });
});

describe('the root-side body', () => {
  const runBody = (env: Record<string, string> = {}) => spawnSync('bash', [], {
    input: ['scripts/lib/closing-report-remote.sh', 'scripts/internal/build-public-snapshot-remote.sh']
      .map((f) => fs.readFileSync(path.join(REPO, f), 'utf8')).join('\n'),
    env: { ...process.env, ...runEnv(env) }, ...SPAWN_GUARD, maxBuffer: 64 * 1024 * 1024,
  });

  // Defect caught: the build runs on production, beside the live database.
  it('refuses any host but staging before it downloads anything', () => {
    store(NEWEST);
    fs.writeFileSync(path.join(srv, 'env'), 'FOOTBAG_ENV=production\n');
    const res = runBody();
    expect(res.status).toBe(1);
    expect(res.stderr.toString()).toMatch(/not staging/);
    expect(res.stdout).toHaveLength(0);
    expect(fs.existsSync(calls)).toBe(false);
  });

  // Defect caught: a second operator's run destroys the files the first is
  // still building from; and a run killed outright leaves its files for good.
  it('refuses while another run holds the folder, and clears what a killed run left', () => {
    store(NEWEST);
    fs.mkdirSync(work, { recursive: true });
    const left = path.join(work, 'source.db');
    fs.writeFileSync(left, 'members');
    const held = spawnSync('flock', ['-n', work, 'bash', '-c', 'cat "$0" "$1" | bash',
      path.join(REPO, 'scripts/lib/closing-report-remote.sh'), path.join(REPO, 'scripts/internal/build-public-snapshot-remote.sh')],
    { env: { ...process.env, ...runEnv() }, ...SPAWN_GUARD });
    expect(held.status).toBe(1);
    expect(held.stderr.toString()).toMatch(/another run is building/);
    expect(fs.existsSync(left)).toBe(true);
    const res = runBody();
    expect(res.status, res.stderr.toString()).toBe(0);
    expect(fs.readdirSync(work)).toEqual([]);
  });
});
