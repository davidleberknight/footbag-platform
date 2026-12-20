/**
 * scripts/bootstrap-shared-state.sh — the shared tree's state bucket, for a new account.
 *
 * The shared Terraform tree creates the bucket its own state lives in, so a new
 * account starts by applying on local state and then moving the state into the
 * bucket. The script reaches AWS, so every case runs it with terraform and the
 * AWS CLI replaced by stand-ins that record what they were asked and simulate the
 * bucket and the state object with marker files. What is pinned is the decision
 * surface:
 *
 *   - an account already bootstrapped is reported and left alone;
 *   - a bucket holding no state, with no local bootstrap state, is refused rather
 *     than re-created;
 *   - --check reports and changes nothing;
 *   - nothing is applied without a confirmation;
 *   - a fresh account gets both steps, in order, and the local state is removed
 *     only after the bucket is proven to hold it;
 *   - a run that stopped after creating the bucket resumes at the migration.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/bootstrap-shared-state.sh');
const OPERATOR_ARN = 'arn:aws:iam::000000000000:user/footbag-operator';

let root: string;
let stubs: string;
let world: string;
let workRoot: string;
let callLog: string;

function stub(name: string, body: string) {
  const path = join(stubs, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/** The account's state, as marker files the stand-ins read and write. */
function bucketExists() { writeFileSync(join(world, 'bucket'), ''); }
function stateInBucket() { writeFileSync(join(world, 'object'), ''); }
function keepLocalState() {
  mkdirSync(join(workRoot, 'shared'), { recursive: true });
  writeFileSync(join(workRoot, 'shared', 'terraform.tfstate'), '{"version":4}');
}

function env() {
  return {
    ...process.env,
    PATH: `${stubs}:${process.env.PATH ?? ''}`,
    AWS_PROFILE_BIN: join(stubs, 'aws'),
    AWS_IDENTITY_BIN: join(stubs, 'aws'),
    BOOTSTRAP_STATE_AWS_BIN: join(stubs, 'aws'),
    BOOTSTRAP_STATE_TF_BIN: join(stubs, 'terraform'),
    BOOTSTRAP_STATE_WORK_ROOT: workRoot,
  };
}

function run(args: string[]) {
  const res = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', input: '', env: env(), ...SPAWN_GUARD });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** A run at a terminal, typing the answer to the prompt; both streams arrive as one. */
function atTerminal(args: string[], typed: string) {
  const inner = `bash ${[SCRIPT, ...args].map((a) => JSON.stringify(a)).join(' ')} </dev/null; echo "EXIT=$?"`;
  const res = spawnAtTerminal(inner, { typed: `${typed}\n`, env: env() });
  const out = res.stdout ?? '';
  return { status: Number(out.match(/EXIT=(\d+)/)?.[1] ?? -1), stdout: out, stderr: out };
}

function calls(): string {
  return existsSync(callLog) ? readFileSync(callLog, 'utf-8') : '';
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'footbag-test-bootstrap-state-'));
  stubs = join(root, 'stubs');
  world = join(root, 'world');
  workRoot = join(root, 'work');
  callLog = join(root, 'calls.log');
  mkdirSync(stubs, { recursive: true });
  mkdirSync(world, { recursive: true });
  // The AWS CLI: the operator identity, and the bucket and state object as markers.
  // An absent one answers as the CLI does for a HEAD request, which carries no
  // error body, so the status code is all it can say: "(404) ... Not Found", and
  // "(403) ... Forbidden" where the identity may not look (the forbidden marker).
  const head = (op: string, marker: string) =>
    `[[ -e ${world}/forbidden ]] && { echo "An error occurred (403) when calling the ${op} operation: Forbidden" >&2; exit 254; }; ` +
    `[[ -e ${world}/${marker} ]] && exit 0; echo "An error occurred (404) when calling the ${op} operation: Not Found" >&2; exit 254`;
  stub(
    'aws',
    [
      'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then echo footbag-operator; exit 0; fi',
      `if [[ "$1" == "sts" ]]; then echo ${OPERATOR_ARN}; exit 0; fi`,
      `if [[ "$1 $2" == "s3api head-bucket" ]]; then ${head('HeadBucket', 'bucket')}; fi`,
      `if [[ "$1 $2" == "s3api head-object" ]]; then ${head('HeadObject', 'object')}; fi`,
      'exit 0',
    ].join('\n'),
  );
  // terraform: records each call; an apply creates the bucket, a migration the object.
  stub(
    'terraform',
    [
      `echo "$*" >> ${callLog}`,
      'dir=""; for a in "$@"; do case "$a" in -chdir=*) dir="${a#-chdir=}" ;; esac; done',
      `if [[ " $* " == *" apply "* ]]; then touch ${world}/bucket; echo '{"version":4}' > "$dir/terraform.tfstate"; fi`,
      `if [[ " $* " == *" -migrate-state "* ]]; then touch ${world}/object; fi`,
      'exit 0',
    ].join('\n'),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('bootstrap-shared-state.sh — where the account stands', () => {
  it('reports an account already bootstrapped and changes nothing', () => {
    bucketExists();
    stateInBucket();
    const r = run([]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Already bootstrapped: the state object is in the bucket.');
    expect(calls()).toBe('');
  });

  it('refuses a bucket that holds no state when no local bootstrap state is kept', () => {
    bucketExists();
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--restore-state');
    expect(calls()).toBe('');
  });

  it('reports what a fresh account needs under --check and changes nothing', () => {
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('No bucket yet: apply the shared tree on local state, then migrate');
    expect(calls()).toBe('');
    expect(existsSync(join(workRoot, 'shared'))).toBe(false);
  });

  it('refuses, rather than creating anything, when the identity may not look in the bucket', () => {
    // A 403 is not an absent bucket; read as one, the run would plan to create it.
    writeFileSync(join(world, 'forbidden'), '');
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not tell whether');
    expect(r.stderr).toContain('(403)');
    expect(r.stdout).not.toContain('No bucket yet');
    expect(calls()).toBe('');
  });

  it('says a stubbed run proves nothing', () => {
    const r = run(['--check']);
    expect(r.stderr).toContain('SYNTHETIC: BOOTSTRAP_STATE_TF_BIN is set');
  });

  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });
});

describe('bootstrap-shared-state.sh — the two steps', () => {
  it('applies nothing without a confirmation, and keeps no plan behind', () => {
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Not confirmed; nothing has been applied.');
    expect(calls()).not.toContain(' apply ');
    expect(existsSync(join(workRoot, 'shared', 'bootstrap.plan'))).toBe(false);
  });

  it('applies on local state, migrates, proves the object, then removes the local copy', () => {
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const lines = calls().trim().split('\n');
    expect(lines[0]).toMatch(/ init -input=false$/);
    expect(lines[1]).toMatch(/ plan -input=false -out=/);
    expect(lines[2]).toMatch(/ apply -input=false /);
    expect(lines[3]).toMatch(/ init -input=false -migrate-state -force-copy$/);
    expect(r.stdout).toContain('Bootstrapped: the shared state is in s3://');
    expect(existsSync(join(workRoot, 'shared'))).toBe(false);
  });

  it('stages the tree without its backend for the local apply', () => {
    stub(
      'terraform',
      [
        'dir=""; for a in "$@"; do case "$a" in -chdir=*) dir="${a#-chdir=}" ;; esac; done',
        `if [[ " $* " == *" plan "* ]]; then ls "$dir" > ${join(root, 'staged.txt')}; fi`,
        'exit 0',
      ].join('\n'),
    );
    run([]);
    const staged = readFileSync(join(root, 'staged.txt'), 'utf-8');
    expect(staged).toContain('s3.tf');
    expect(staged).not.toContain('backend.tf');
  });

  it('resumes at the migration when the bucket exists and the local state is kept', () => {
    bucketExists();
    keepLocalState();
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('resuming at the migration');
    expect(calls()).not.toContain(' apply ');
    expect(calls()).toContain('-migrate-state');
  });

  it('keeps the local state when the bucket does not prove it holds the object', () => {
    bucketExists();
    keepLocalState();
    stub('terraform', 'exit 0');
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the state object is not in the bucket');
    expect(existsSync(join(workRoot, 'shared', 'terraform.tfstate'))).toBe(true);
  });
});

describe('bootstrap-shared-state.sh — restoring lost state from a bucket version', () => {
  // The state bucket is versioned, so lost or wrong state is recovered by making
  // an earlier version current again, not by importing every resource by hand.
  // These pin which version is chosen, that it is verified before it is made
  // current, that nothing changes without a confirmation, and that the outcome
  // is proved by reading the bucket back and planning the tree.

  const STATE = (serial: number) =>
    JSON.stringify({ version: 4, serial, lineage: 'lineage-1', resources: [{ type: 'aws_s3_bucket' }] });

  /** Versions as [id, LastModified, body]; the stand-in serves and copies them. */
  function versioned(
    versions: Array<[string, string, string]>,
    opts: { planExit?: number; badReadBack?: boolean } = {},
  ) {
    bucketExists();
    const rows = versions.map(([id, date]) => `${id}\t${date}`).join('\n');
    writeFileSync(join(world, 'versions'), rows ? `${rows}\n` : '');
    for (const [id, , body] of versions) writeFileSync(join(world, `v_${id}`), body);
    stub(
      'aws',
      [
        `echo "aws $*" >> ${callLog}`,
        'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then echo footbag-operator; exit 0; fi',
        `if [[ "$1" == "sts" ]]; then echo ${OPERATOR_ARN}; exit 0; fi`,
        'vid=""; src=""; body=""; prev=""; last=""',
        'for a in "$@"; do case "$prev" in --version-id) vid="$a" ;; --copy-source) src="$a" ;; --body) body="$a" ;; esac; prev="$a"; last="$a"; done',
        'case "$1 $2" in',
        '  "s3api head-bucket") exit 0 ;;',
        // The current version's id, the lock Terraform creates only when nobody
        // holds it (kept with the body it was written with), and the delete
        // marker. lockterm stops the run while its lock write is in flight;
        // race moves the state on while an earlier version is downloaded;
        // lockswap replaces the lock with somebody else's during the copy.
        `  "s3api put-object") [[ -e ${world}/lock ]] && { echo "An error occurred (PreconditionFailed) when calling the PutObject operation" >&2; exit 254; }`,
        `    cp "$body" ${world}/lock; [[ -e ${world}/lockterm ]] && kill -TERM "$PPID"; exit 0 ;;`,
        '  "s3api delete-object")',
        `    if [[ "$*" == *.tflock* ]]; then [[ -e ${world}/lockstuck ]] && exit 1; rm -f ${world}/lock; exit 0; fi`,
        `    if [[ -n "$vid" ]]; then [[ "$vid" == marker-1 ]] && touch ${world}/object; exit 0; fi`,
        `    [[ -e ${world}/markernone ]] && { echo None; exit 0; }`,
        `    rm -f ${world}/object; echo marker-1; exit 0 ;;`,
        `  "s3api head-object") [[ -e ${world}/object ]] && { head -1 ${world}/current_id 2>/dev/null; exit 0; }; echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254 ;;`,
        `  "s3api list-object-versions") cat ${world}/versions; exit 0 ;;`,
        '  "s3api get-object")',
        '    if [[ "$*" == *.tflock* ]]; then',
        `      [[ -e ${world}/lockunread ]] && { echo "An error occurred (AccessDenied) when calling the GetObject operation: Access Denied" >&2; exit 254; }`,
        `      [[ -e ${world}/lock ]] || { echo "An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist." >&2; exit 254; }`,
        `      cp ${world}/lock "$last"; exit 0`,
        '    fi',
        `    [[ -n "$vid" && -e ${world}/race ]] && { echo v-newer > ${world}/current_id; touch ${world}/object; }`,
        `    if [[ -n "$vid" ]]; then cp ${world}/v_"$vid" "$last"; else ${opts.badReadBack ? 'echo tampered > "$last"' : `cp ${world}/current "$last"`}; fi; exit 0 ;;`,
        `  "s3api copy-object") [[ -e ${world}/copyfail ]] && exit 254; [[ -e ${world}/copyterm ]] && { kill -TERM "$PPID"; exit 254; }`,
        `    [[ -e ${world}/lockswap ]] && cp ${world}/lockswap ${world}/lock`,
        `    cp ${world}/v_"\${src##*versionId=}" ${world}/current; touch ${world}/object; exit 0 ;;`,
        'esac',
        'exit 0',
      ].join('\n'),
    );
    stub(
      'terraform',
      [`echo "$*" >> ${callLog}`, `if [[ " $* " == *" plan "* ]]; then exit ${opts.planExit ?? 0}; fi`, 'exit 0'].join('\n'),
    );
  }

  it('makes the newest earlier version current, then proves it by reading it back and planning clean', () => {
    // The state object was deleted: the versions remain, and the newest wins.
    versioned([
      ['v-old', '2026-09-01T00:00:00+00:00', STATE(7)],
      ['v-new', '2026-10-01T00:00:00+00:00', STATE(9)],
    ]);
    const r = run(['--restore-state', '--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('serial:    9');
    expect(calls()).toContain('versionId=v-new');
    expect(calls()).toMatch(/plan -input=false -detailed-exitcode/);
    expect(r.stdout).toContain('plans with no changes');
  });

  it('restores another tree\'s state from its own key, and proves it with that tree\'s plan', () => {
    // Defect caught: a lost production, staging or identity state with no
    // scripted recovery, so the rebuild the state exists for is done by hand;
    // or the shared key restored, and the shared tree planned, under another
    // tree's name. The key is read from the tree's own backend file, as the
    // script reads it.
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(4)]]);
    // Production and identity take the typed APPLY at a terminal; staging may
    // be confirmed with --yes.
    const trees: string[] = HAS_PTY_DRIVER ? ['identity', 'staging', 'production'] : ['staging'];
    for (const tree of trees) {
      // Each tree's object starts lost; the stand-in's one bucket would
      // otherwise hold the previous tree's restore as current.
      rmSync(join(world, 'object'), { force: true });
      writeFileSync(callLog, '');
      const backend = readFileSync(join(__dirname, `../../terraform/${tree}/backend.tf`), 'utf-8');
      const key = backend.match(/^\s*key\s*=\s*"([^"]+)"/m)![1];
      const r =
        tree === 'staging'
          ? run(['--restore-state', '--tree', tree, '--yes'])
          : atTerminal(['--restore-state', '--tree', tree], 'APPLY');
      expect(r.status, `${tree}: ${r.stderr}`).toBe(0);
      expect(calls(), tree).toContain(`--copy-source footbag-terraform-state-a1b2c3d4e5/${key}?versionId=v-1`);
      expect(calls(), tree).not.toContain('shared/terraform.tfstate');
      expect(calls(), tree).toContain(`-chdir=terraform/${tree} plan`);
      expect(r.stdout, tree).toContain(`current state of the ${tree} tree and it plans with no changes`);
    }
  });

  it('refuses --yes for a production or identity rollback, beside staging where it carries', () => {
    // Defect caught: production's or the identity roster's state rolled back
    // to an older version with nothing typed by anyone, because a flag passed
    // in advance answered the confirmation an apply of those trees never lets
    // a flag answer.
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(4)]]);
    for (const tree of ['production', 'identity']) {
      const r = run(['--restore-state', '--tree', tree, '--yes']);
      expect(r.status, tree).toBe(2);
      expect(r.stderr, tree).toContain(`--yes does not carry restoring the ${tree} tree's state`);
      expect(r.stderr, tree).toContain('typed APPLY');
    }
    expect(calls()).not.toContain('copy-object');
    const staging = run(['--restore-state', '--tree', 'staging', '--yes']);
    expect(staging.status, staging.stderr).toBe(0);
    expect(calls()).toContain('copy-object');
  });

  it('refuses a tree it does not know, and --tree outside a restore', () => {
    // Defect caught: a typo restoring nothing while reporting a tree, or a
    // bootstrap run that silently ignores the tree it was given.
    const bad = run(['--restore-state', '--tree', 'prod', '--yes']);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('--tree must be shared, identity, staging or production');
    const outside = run(['--tree', 'production']);
    expect(outside.status).toBe(2);
    expect(outside.stderr).toContain('--tree is for --restore-state');
    expect(calls()).not.toContain('copy-object');
  });

  it('changes nothing without a confirmation', () => {
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(1)]]);
    const r = run(['--restore-state']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nothing was restored');
    expect(calls()).not.toContain('copy-object');
  });

  it('refuses a version that is not Terraform state, before copying anything', () => {
    // Defect caught: restoring a truncated or foreign object as the shared
    // state would leave every later plan of the tree reading garbage.
    // Not JSON, and JSON missing the version, lineage or resources a plan reads.
    for (const body of [
      'not json at all',
      JSON.stringify({ lineage: 'lineage-1', resources: [] }),
      JSON.stringify({ version: 4, resources: [] }),
      JSON.stringify({ version: 4, lineage: 'lineage-1' }),
    ]) {
      versioned([['v-bad', '2026-10-01T00:00:00+00:00', body]]);
      const r = run(['--restore-state', '--yes']);
      expect(r.status, body).toBe(1);
      expect(r.stderr, body).toContain('not readable Terraform state');
    }
    expect(calls()).not.toContain('copy-object');
  });

  it('refuses when there is no earlier version to restore from', () => {
    versioned([]);
    const r = run(['--restore-state', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no earlier version');
    expect(calls()).not.toContain('copy-object');
  });

  it('refuses to guess a rollback while a current state object exists', () => {
    // With a current object, the newest version is the one already in place;
    // restoring "the newest" would change nothing and report a recovery.
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(1)]]);
    stateInBucket();
    const r = run(['--restore-state', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--version-id');
    expect(calls()).not.toContain('copy-object');
  });

  it('restores the named version when a current object exists and one is named', () => {
    versioned([
      ['v-good', '2026-09-01T00:00:00+00:00', STATE(4)],
      ['v-wrong', '2026-10-01T00:00:00+00:00', STATE(5)],
    ]);
    stateInBucket();
    const r = run(['--restore-state', '--version-id', 'v-good', '--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(calls()).toContain('versionId=v-good');
  });

  it('refuses a version id the key does not have', () => {
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(1)]]);
    const r = run(['--restore-state', '--version-id', 'v-elsewhere', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not a version of');
    expect(calls()).not.toContain('copy-object');
  });

  it('fails when the bucket does not read back the version that was verified', () => {
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(1)]], { badReadBack: true });
    const r = run(['--restore-state', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not the version restored');
  });

  it('fails, saying what to do, when the tree plans changes against the restored state', () => {
    // A version older than the last apply is a valid restore and a stale one;
    // reporting it as a clean recovery would hide the drift until the next apply.
    versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(1)]], { planExit: 2 });
    const r = run(['--restore-state', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('plans changes against it');
  });

  describe('under Terraform\'s lock', () => {
    const LOCK = 'shared/terraform.tfstate.tflock';
    const FOREIGN = '{"ID":"somebody-elses-lock","Operation":"OperationTypeApply"}';
    const at = (re: RegExp) => calls().split('\n').findIndex((l) => re.test(l));

    it('holds the lock over the copy, and gives it back before the plan that proves it', () => {
      // Defect caught: an apply started during the restore writes its state
      // over the restored one; or the restore's own lock refuses its own plan.
      versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(4)]]);
      const r = run(['--restore-state', '--yes']);
      expect(r.status, r.stderr).toBe(0);
      const order = [
        at(new RegExp(`s3api put-object .*--key ${LOCK} .*--if-none-match \\*`)),
        at(/s3api copy-object /),
        at(new RegExp(`s3api delete-object .*--key ${LOCK}`)),
        at(/ plan -input=false -detailed-exitcode/),
      ];
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(existsSync(join(world, 'lock'))).toBe(false);
    });

    it('refuses while somebody else holds the lock, and leaves their lock alone', () => {
      // Defect caught: the state replaced under a running apply, or that
      // apply's lock removed by the refused restore.
      versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(4)]]);
      writeFileSync(join(world, 'lock'), FOREIGN);
      const r = run(['--restore-state', '--yes']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('the lock on the shared state could not be taken');
      expect(calls()).not.toContain('copy-object');
      expect(readFileSync(join(world, 'lock'), 'utf-8')).toBe(FOREIGN);
    });

    it('refuses when the state changed between reading it and taking the lock', () => {
      // Defect caught: an apply that finished while the version was being
      // checked has its new state rolled back by a restore nobody re-decided.
      versioned([
        ['v-good', '2026-09-01T00:00:00+00:00', STATE(4)],
        ['v-wrong', '2026-10-01T00:00:00+00:00', STATE(5)],
      ]);
      stateInBucket();
      writeFileSync(join(world, 'current_id'), 'v-wrong\n');
      writeFileSync(join(world, 'race'), '');
      const r = run(['--restore-state', '--version-id', 'v-good', '--yes']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('state changed while this run was checking it');
      expect(calls()).not.toContain('copy-object');
      expect(existsSync(join(world, 'lock')), 'its own lock was left behind').toBe(false);
    });

    it('fails, naming the lock, when its own lock cannot be read back to remove it', () => {
      // Defect caught: a lock left on the state, refusing every later plan,
      // with nothing saying so; or a lock deleted without knowing whose it is.
      versioned([['v-1', '2026-10-01T00:00:00+00:00', STATE(4)]]);
      writeFileSync(join(world, 'lockunread'), '');
      const r = run(['--restore-state', '--yes']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(LOCK);
      expect(r.stderr).toContain('AccessDenied');
      expect(existsSync(join(world, 'lock'))).toBe(true);
    });
  });

  describe('the drill', () => {
    const DRILL = ['--restore-state', '--tree', 'staging', '--drill'];
    const LOCK = 'staging/terraform.tfstate.tflock';

    /** Staging's state in the bucket, its newest version current. */
    function healthy(opts: { planExit?: number } = {}) {
      versioned(
        [
          ['v-old', '2026-09-01T00:00:00+00:00', STATE(7)],
          ['v-new', '2026-10-01T00:00:00+00:00', STATE(9)],
        ],
        opts,
      );
      stateInBucket();
      writeFileSync(join(world, 'current_id'), 'v-new\n');
    }
    const at = (re: RegExp) => calls().split('\n').findIndex((l) => re.test(l));
    const DELETED = /s3api delete-object .*--key staging\/terraform\.tfstate (?!.*--version-id)/;

    it.skipIf(!HAS_PTY_DRIVER)('loses the state and recovers the version it lost, under the lock', () => {
      // Defect caught: a drill that restores without ever losing the state, or
      // brings back an older version; or one that leaves the state missing with
      // no lock, where a plan started meanwhile would recreate every resource.
      healthy();
      const r = atTerminal(DRILL, 'APPLY');
      expect(r.status, r.stdout).toBe(0);
      const order = [
        at(/ plan -input=false -detailed-exitcode/),
        at(new RegExp(`s3api put-object .*--key ${LOCK} .*--if-none-match \\*`)),
        at(DELETED),
        at(/s3api copy-object .*versionId=v-new$/),
        at(new RegExp(`s3api delete-object .*--key ${LOCK}`)),
      ];
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // The recovered tree is planned once more, after the lock is released.
      expect(calls().lastIndexOf(' plan -input=false')).toBeGreaterThan(calls().lastIndexOf(LOCK));
      expect(r.stdout).toContain('current state of the staging tree and it plans with no changes');
      expect(existsSync(join(world, 'object'))).toBe(true);
      // No version, and not the marker the restore superseded, is ever deleted.
      expect(calls()).not.toMatch(/delete-object .*--version-id/);
    });

    it('refuses every other tree and every flag that skips the question, before reading anything', () => {
      // Defect caught: production's or the identity roster's state lost on
      // purpose by a drill, or a flag standing in for the typed APPLY. Refused
      // ahead of the settings that find the account, so it cannot reach it.
      healthy();
      for (const args of [
        ['--restore-state', '--tree', 'production', '--drill'],
        ['--restore-state', '--tree', 'identity', '--drill'],
        ['--restore-state', '--tree', 'shared', '--drill'],
        ['--restore-state', '--drill'],
        ['--drill'],
        [...DRILL, '--yes'],
        [...DRILL, '--version-id', 'v-old'],
      ]) {
        const r = run(args);
        expect(r.status, args.join(' ')).toBe(2);
        expect(r.stderr, args.join(' ')).toContain('--drill');
      }
      expect(calls()).toBe('');
    });

    it.skipIf(!HAS_PTY_DRIVER)('deletes nothing when it must not start', () => {
      // Defect caught: the state lost while somebody is applying the tree, over
      // a tree whose drift would make the recovery unreadable, over a state
      // already missing, or on a word that is not consent.
      const cases: Array<[string, () => void, string]> = [
        ['the lock is held', () => { healthy(); writeFileSync(join(world, 'lock'), ''); }, 'APPLY'],
        ['the tree plans changes', () => healthy({ planExit: 2 }), 'APPLY'],
        ['the plan fails', () => healthy({ planExit: 1 }), 'APPLY'],
        ['the state is already missing', () => { healthy(); rmSync(join(world, 'object')); }, 'APPLY'],
        ['the state has no version id', () => { healthy(); writeFileSync(join(world, 'current_id'), 'null\n'); }, 'APPLY'],
        ['the word is not APPLY', () => healthy(), 'apply'],
      ];
      for (const [label, arrange, word] of cases) {
        for (const f of ['lock', 'object']) rmSync(join(world, f), { force: true });
        writeFileSync(callLog, '');
        arrange();
        const r = atTerminal(DRILL, word);
        expect(r.status, label).toBe(1);
        expect(at(DELETED), label).toBe(-1);
        expect(calls(), label).not.toContain('copy-object');
      }
      // A lock this run took is given back; one it found is never removed.
      expect(existsSync(join(world, 'lock'))).toBe(false);
      writeFileSync(join(world, 'lock'), '');
      writeFileSync(callLog, '');
      atTerminal(DRILL, 'APPLY');
      expect(existsSync(join(world, 'lock'))).toBe(true);
    });

    it.skipIf(!HAS_PTY_DRIVER)('refuses a state that changed between the plan and the lock', () => {
      // Defect caught: an apply that landed while the drill was planning has
      // its state lost and the one before it brought back as the recovery.
      healthy();
      stub('terraform', [`echo "$*" >> ${callLog}`, `[[ " $* " == *" plan "* ]] && echo v-newer > ${world}/current_id`, 'exit 0'].join('\n'));
      const r = atTerminal(DRILL, 'APPLY');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('changed while this run was checking');
      expect(at(DELETED)).toBe(-1);
      expect(existsSync(join(world, 'lock'))).toBe(false);
    });

    it.skipIf(!HAS_PTY_DRIVER)('puts the state back when it is stopped before the restore', () => {
      // Defect caught: a drill that fails or is interrupted leaves staging with
      // no state and a lock on it; or removes anything but its own marker.
      for (const stop of ['copyfail', 'copyterm']) {
        healthy();
        writeFileSync(callLog, '');
        writeFileSync(join(world, stop), '');
        const r = atTerminal(DRILL, 'APPLY');
        rmSync(join(world, stop));
        expect(r.status, stop).not.toBe(0);
        expect(at(DELETED), stop).toBeGreaterThan(-1);
        expect(existsSync(join(world, 'object')), stop).toBe(true);
        expect(existsSync(join(world, 'lock')), stop).toBe(false);
        expect(calls().match(/--version-id (\S+) --region \S+$/gm)?.filter((l) => !l.includes('v-new')), stop)
          .toEqual(['--version-id marker-1 --region us-east-1']);
      }
    });

    it.skipIf(!HAS_PTY_DRIVER)('fails, naming the lock, when its lock cannot be removed', () => {
      // Defect caught: a drill that reads as clean while every later plan of
      // the tree is refused by the lock it left.
      healthy();
      writeFileSync(join(world, 'lockstuck'), '');
      const r = atTerminal(DRILL, 'APPLY');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain(`${LOCK} could not be removed`);
      expect(existsSync(join(world, 'object'))).toBe(true);
    });

    it('leaves no lock when it is stopped while taking it', () => {
      // Defect caught: an interrupt landing as the lock is written leaves it
      // on staging's state, refusing every plan and apply from then on.
      healthy();
      writeFileSync(join(world, 'lockterm'), '');
      const r = run(DRILL);
      expect(r.status).toBe(143);
      expect(at(new RegExp(`s3api put-object .*--key ${LOCK}`))).toBeGreaterThan(-1);
      expect(existsSync(join(world, 'lock'))).toBe(false);
      expect(at(DELETED)).toBe(-1);
    });

    it.skipIf(!HAS_PTY_DRIVER)('never removes a lock that is no longer its own', () => {
      // Defect caught: a lock somebody broke and retook during the run deleted
      // by it, letting a second apply start beside theirs.
      healthy();
      const foreign = '{"ID":"somebody-elses-lock"}';
      writeFileSync(join(world, 'lockswap'), foreign);
      atTerminal(DRILL, 'APPLY');
      expect(at(/s3api copy-object /)).toBeGreaterThan(-1);
      expect(existsSync(join(world, 'lock')) && readFileSync(join(world, 'lock'), 'utf-8')).toBe(foreign);
    });

    it.skipIf(!HAS_PTY_DRIVER)('names the recovery when its deletion cannot be undone', () => {
      // Defect caught: a deletion AWS never named a marker for is reported as
      // undone, and staging is left with no state and nobody told.
      healthy();
      writeFileSync(join(world, 'markernone'), '');
      const r = atTerminal(DRILL, 'APPLY');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('bash scripts/bootstrap-shared-state.sh --restore-state --tree staging');
      expect(r.stdout).not.toContain('its delete marker is removed');
    });
  });
});
