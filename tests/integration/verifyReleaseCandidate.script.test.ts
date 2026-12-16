/**
 * scripts/verify-release-candidate.sh: the read of gate OR26 the final
 * readiness pass takes in place of a question. The tree is one tagged commit,
 * named with its tag in the cutover log, through the production release gate,
 * and deployed to staging clean.
 *
 * The tree is a throwaway git repository the case builds; the release gate and
 * the staging deploy record come from stand-ins, so nothing reaches GitHub or
 * a host.
 *
 * What these pin: each claim fails the run on its own, beside the run where
 * all hold; and --baseline-only checks the schema baseline claim alone, with
 * no tag, log, release gate or staging record to read.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const HAS_SQLITE = requireToolInCI('sqlite3');

const SCRIPT = join(process.cwd(), 'scripts/verify-release-candidate.sh');

let dir: string;
let tree: string;
let head: string;

function git(...args: string[]): string {
  const r = spawnSync('git', ['-C', tree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf-8', ...SPAWN_GUARD });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}
function writeLog(text: string): void {
  writeFileSync(join(tree, 'footbag_private_repo', 'cutover', 'CUTOVER_LOG.md'), `# Cutover log\n\n${text}\n`);
}
function stand(name: string, out: string, rc: number): void {
  // %b, so a record of several lines prints as several lines.
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\nprintf '%b\\n' ${JSON.stringify(out)}\nexit ${rc}\n`);
  chmodSync(join(dir, name), 0o755);
}

beforeEach(() => {
  dir = createScratchDir('verify-release-candidate');
  tree = join(dir, 'tree');
  mkdirSync(join(tree, 'footbag_private_repo', 'cutover'), { recursive: true });
  spawnSync('git', ['init', '-q', tree], SPAWN_GUARD);
  writeFileSync(join(tree, 'README'), 'x\n');
  mkdirSync(join(tree, 'database'));
  writeFileSync(join(tree, 'database', 'schema.sql'), 'CREATE TABLE t (id TEXT);\n');
  writeFileSync(join(tree, 'database', 'baseline-schema.sql'), 'CREATE TABLE t (id TEXT);\n');
  git('add', 'README', 'database');
  git('commit', '-qm', 'candidate');
  git('tag', '-a', 'rc-1', '-m', 'release candidate');
  head = git('rev-parse', 'HEAD');
  writeLog(`| T-0 | release candidate rc-1 at ${head} |`);
  stand('gate', 'PASS: this tree may ship to production.', 0);
  stand('diag', `deployed_at=2026-11-30T00:00:00Z\ncommit=${head.slice(0, 9)} dirty=0 paths=none actor=footbag`, 0);
});
afterEach(() => removeScratch(dir));

function run(args: string[] = []) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, VERIFY_RC_ROOT: tree, VERIFY_RC_GATE_BIN: join(dir, 'gate'), VERIFY_RC_DIAG_BIN: join(dir, 'diag') },
    ...SPAWN_GUARD,
  });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

describe('the frozen release candidate', () => {
  it('passes when HEAD is tagged, logged with its tag and SHA, through the gate and on staging clean', () => {
    // Defect caught: the final pass refused on the very candidate it should accept.
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`RELEASE CANDIDATE OK: rc-1 at ${head}`);
  });
  it('holds the candidate to finished CI', () => {
    // Defect caught: a candidate frozen while CI was still running on it,
    // because the release gate only warns about that before go-live.
    writeFileSync(join(dir, 'gate'), '#!/usr/bin/env bash\n[[ " $* " == *" --ci-green "* ]]\n');
    const r = run();
    expect(r.status, r.out).toBe(0);
  });
  it('passes when HEAD carries several tags and the log names any one of them', () => {
    // Defect caught: an arbitrary tag of several taken as the candidate's,
    // so a correctly logged candidate is refused.
    git('tag', 'aaa-earlier-name');
    expect(run().status).toBe(0);
  });
  it.each([
    ['no tag points at HEAD', () => { git('tag', '-d', 'rc-1'); }],
    ['the log names the tag with another commit', () => writeLog(`| T-0 | release candidate rc-1 at ${'0'.repeat(40)} |`)],
    ['the log names the SHA without the tag', () => writeLog(`| T-0 | release candidate at ${head} |`)],
    ['the release gate refuses', () => stand('gate', 'REFUSED', 1)],
    ['staging runs another commit', () => stand('diag', 'commit=0123456789 dirty=0 paths=none', 0)],
    ['staging runs HEAD with uncommitted paths', () => stand('diag', `commit=${head.slice(0, 9)} dirty=2 paths=a,b`, 0)],
    ['staging has no deploy record', () => stand('diag', '(no deploy record)', 0)],
    ['staging cannot be read', () => stand('diag', '', 1)],
  ])('fails when %s', (_label, make) => {
    // Defect caught: the final pass runs on a commit that is not the frozen,
    // recorded, gated candidate staging proved.
    make();
    expect(run().status).toBe(1);
  });

  /** Replaces HEAD's commit with one whose database files are as given, re-tagged and re-logged. */
  function recommit(files: Record<string, string | null>): void {
    for (const [name, text] of Object.entries(files)) {
      if (text === null) git('rm', '-q', join('database', name));
      else {
        mkdirSync(join(tree, 'database', name, '..'), { recursive: true });
        writeFileSync(join(tree, 'database', name), text);
        git('add', join('database', name));
      }
    }
    git('commit', '-q', '--amend', '-m', 'candidate');
    git('tag', '-f', '-a', 'rc-1', '-m', 'release candidate');
    head = git('rev-parse', 'HEAD');
    writeLog(`| T-0 | release candidate rc-1 at ${head} |`);
    stand('diag', `commit=${head.slice(0, 9)} dirty=0 paths=none`, 0);
  }

  // Defect caught: the release that goes live carries no frozen schema, so
  // nothing after go-live can tell a schema change that skipped its migration.
  it.each([
    ['the tag carries no baseline', { 'baseline-schema.sql': null }, /HEAD has no database\/baseline-schema\.sql/],
    ['the baseline differs from schema.sql', { 'schema.sql': 'CREATE TABLE t (id TEXT, x TEXT);\n' }, /differs from database\/schema\.sql at HEAD/],
  ])('fails when %s', (_label, files, said) => {
    recommit(files);
    const r = run();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(said);
  });

  // Defect caught: once production is live a fix that came as a migration can
  // never be certified, so the launch cannot ship it; or a schema change with
  // no migration is certified because a migration of another kind is present.
  it.skipIf(!HAS_SQLITE)('with a migration, holds the baseline plus migrations to schema.sql', () => {
    const MIGRATION = { 'migrations/0001_add_x.sql': 'ALTER TABLE t ADD COLUMN x TEXT;\n' };
    recommit({ ...MIGRATION, 'schema.sql': 'CREATE TABLE t (id TEXT, x TEXT);\n' });
    const ok = run();
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/the baseline with HEAD's migrations builds database\/schema\.sql/);

    recommit({ 'schema.sql': 'CREATE TABLE t (id TEXT, x TEXT, y TEXT);\n' });
    const drift = run();
    expect(drift.status, drift.out).toBe(1);
    expect(drift.out).toMatch(/does not build database\/schema\.sql/);
  });

  // Defect caught: the claim reads the working tree, so a baseline made but
  // never committed passes on a tag that does not carry it.
  it('reads the baseline from the commit, not the working tree', () => {
    recommit({ 'baseline-schema.sql': null });
    writeFileSync(join(tree, 'database', 'baseline-schema.sql'), 'CREATE TABLE t (id TEXT);\n');
    expect(run().status).toBe(1);
  });

  describe('--baseline-only, the early read the sitting takes before the long steps', () => {
    // Defect caught: a commit with no frozen baseline, or one that drifted
    // from schema.sql, passes the early read, so the sitting deploys staging
    // and runs the full gate before the release-candidate check refuses it.
    it.each([
      ['the commit carries no baseline', { 'baseline-schema.sql': null }, /HEAD has no database\/baseline-schema\.sql/],
      ['the baseline differs from schema.sql', { 'schema.sql': 'CREATE TABLE t (id TEXT, x TEXT);\n' }, /differs from database\/schema\.sql at HEAD/],
    ])('refuses when %s', (_label, files, said) => {
      recommit(files);
      const r = run(['--baseline-only']);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(said);
    });

    // Defect caught: the early read refuses a commit whose baseline is
    // frozen correctly, stopping the sitting for nothing.
    it('passes when the commit carries a baseline identical to schema.sql', () => {
      const r = run(['--baseline-only']);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`SCHEMA BASELINE OK at ${head}`);
    });

    // Defect caught: the early read still needs the tag, the cutover log, the
    // release gate or staging, so it fails before any of them exists (the
    // tag and the staging deploy come later in the pass) or reaches AWS.
    it('reads nothing but the commit: no tag, log, release gate or staging record', () => {
      git('tag', '-d', 'rc-1');
      rmSync(join(tree, 'footbag_private_repo'), { recursive: true });
      const touched = join(dir, 'touched');
      for (const name of ['gate', 'diag']) {
        writeFileSync(join(dir, name), `#!/usr/bin/env bash\necho ${name} >> ${JSON.stringify(touched)}\nexit 1\n`);
      }
      const r = run(['--baseline-only']);
      expect(r.status, r.out).toBe(0);
      expect(existsSync(touched)).toBe(false);
    });

    // Defect caught: a mistyped invocation runs some other check and its
    // verdict is read as the baseline's.
    it.each([
      ['an unknown flag', ['--baseline']],
      ['a second argument', ['--baseline-only', '--baseline-only']],
    ])('refuses %s as a usage error', (_label, args) => {
      const r = run(args);
      expect(r.status, r.out).toBe(2);
      expect(r.out).not.toContain('Release candidate:');
    });
  });
});
