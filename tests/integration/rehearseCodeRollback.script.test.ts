/**
 * The staging code-rollback rehearsal as one run: which commit it rolls back to,
 * what it refuses, and that the host is proved to be back where it started.
 *
 * The commits are real, in a throwaway repository, so the choice of an earlier
 * one is git's own answer. Each commit carries a stand-in deploy script that
 * logs the commit it was run from and writes the stand-in host's deploy record,
 * so the run is judged on what the host then says, as the real one is. The ssh
 * client, terraform and AWS are stand-ins.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/rehearse-code-rollback.sh');

let dir: string;
let repo: string;
let bin: string;
let tmp: string;
let record: string;
let deploys: string;

function git(...args: string[]): string {
  const r = spawnSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', ...args], {
    encoding: 'utf-8', ...SPAWN_GUARD,
  });
  expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
  return (r.stdout ?? '').trim();
}

/** One commit changing the named file; its short id. */
function commit(file: string, body: string): string {
  mkdirSync(join(repo, file, '..'), { recursive: true });
  writeFileSync(join(repo, file), body);
  git('add', '-A');
  git('commit', '-q', '-m', `change ${file}`);
  return git('rev-parse', '--short', 'HEAD');
}

function hostRuns(sha: string, dirty = '0') {
  writeFileSync(record, `deployed_at=2026-11-01T00:00:00Z\ncommit=${sha} dirty=${dirty} paths=none actor=footbag\n`);
}

function executable(path: string, lines: string[]) {
  writeFileSync(path, ['#!/usr/bin/env bash', ...lines].join('\n'));
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = createScratchDir('rehearse-rollback');
  repo = join(dir, 'repo');
  bin = join(dir, 'bin');
  tmp = join(dir, 'tmp');
  record = join(dir, 'deployed-from');
  deploys = join(dir, 'deploys.log');
  for (const d of [repo, bin, tmp]) mkdirSync(d);

  git('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'terraform/staging'), { recursive: true });
  writeFileSync(join(repo, 'terraform/staging/main.tf'), '# tree\n');
  // Each commit's own deploy: refused unless terraform was initialized in that
  // tree; FAIL_DEPLOY names the deploy that fails ("1" or "2"), and IGNORE_DEPLOY
  // the one that reports success and leaves the host as it was.
  executable(join(repo, 'deploy_to_aws.sh'), [
    'tree="$(cd "$(dirname "$0")" && pwd)"',
    `echo "$(git -C "$tree" rev-parse --short HEAD) $*" >> ${JSON.stringify(deploys)}`,
    `n=$(wc -l < ${JSON.stringify(deploys)} | tr -d ' ')`,
    '[ -e "$tree/terraform/staging/initialized" ] || { echo "not initialized" >&2; exit 1; }',
    '[ "${FAIL_DEPLOY:-}" = "$n" ] && exit 1',
    '[ "${IGNORE_DEPLOY:-}" = "$n" ] && exit 0',
    `printf 'deployed_at=x\\ncommit=%s dirty=%s paths=none actor=footbag\\n' "$(git -C "$tree" rev-parse --short HEAD)" "\${DEPLOY_DIRTY:-0}" > ${JSON.stringify(record)}`,
  ]);
  commit('database/schema.sql', 'CREATE TABLE a (id);\n');

  executable(join(bin, 'ssh'), [
    'for a in "$@"; do',
    '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.30\\nuser footbag\\n"; exit 0; fi',
    'done',
    `case "$*" in *"cat /srv/footbag/deployed-from") cat ${JSON.stringify(record)} ;; *) exit 64 ;; esac`,
  ]);
  executable(join(bin, 'terraform'), [
    'for a in "$@"; do case "$a" in -chdir=*) touch "${a#-chdir=}/initialized" ;; esac; done',
  ]);
  // The host's CPU allowance: enough, unless HEALTH_EXIT says otherwise.
  executable(join(bin, 'health'), [
    `echo "$*" >> ${JSON.stringify(join(dir, 'health.log'))}`,
    'exit "${HEALTH_EXIT:-0}"',
  ]);
  writeFileSync(join(dir, 'pin'), '[203.0.113.30]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
});

afterEach(() => {
  removeScratch(dir);
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...awsIdentityStubEnv(dir),
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TMPDIR: tmp,
    FOOTBAG_KNOWN_HOSTS: join(dir, 'pin'),
    FOOTBAG_HOST_SSH_BIN: join(bin, 'ssh'),
    REHEARSE_ROLLBACK_REPO: repo,
    REHEARSE_ROLLBACK_TF_BIN: join(bin, 'terraform'),
    REHEARSE_ROLLBACK_HEALTH_BIN: join(bin, 'health'),
    ...extra,
  };
}

function rehearse(typed: string, extra: Record<string, string> = {}, args = '--target staging') {
  const inner = `bash ${JSON.stringify(SCRIPT)} ${args} </dev/null; echo "EXIT=$?"`;
  const r = spawnAtTerminal(inner, { typed: `${typed}\n`, env: env(extra) });
  const out = r.stdout ?? '';
  return { status: Number(out.match(/EXIT=(\d+)/)?.[1] ?? -1), out };
}

/** The deploys made, in order: "<commit> <arguments>". */
const made = () => (existsSync(deploys) ? readFileSync(deploys, 'utf-8').split('\n').filter(Boolean) : []);

describe.skipIf(!HAS_PTY_DRIVER)('a full rehearsal', () => {
  // Defect caught: the rollback or the return skipped or deploying the wrong
  // commit, a deploy that would touch the database, or worktrees left behind.
  it('deploys the commit before, then the one it started from, and proves both', () => {
    const earlier = commit('src/app.ts', 'one\n');
    const original = commit('src/app.ts', 'two\n');
    hostRuns(original);
    const r = rehearse('APPLY');
    expect(r.status, r.out).toBe(0);
    expect(made()).toEqual([`${earlier} --target staging -k`, `${original} --target staging -k`]);
    expect(readFileSync(record, 'utf-8')).toContain(`commit=${original} `);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(readdirSync(tmp)).toEqual([]);
  });

  // Defect caught: two deploys started on a host with no CPU left to bring the
  // site back up, leaving staging down. An allowance that cannot be read is no
  // better than a spent one.
  it('deploys nothing to a host short of CPU, or whose CPU allowance it cannot read', () => {
    commit('src/app.ts', 'one\n');
    hostRuns(commit('src/app.ts', 'two\n'));
    for (const code of ['4', '1']) {
      const r = rehearse('APPLY', { HEALTH_EXIT: code });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(/nothing was deployed/);
      expect(made()).toEqual([]);
    }
    expect(readFileSync(join(dir, 'health.log'), 'utf-8')).toContain('--target staging --burst-only --min-burst 50');
  });

  // Defect caught: code put on a database or host it was not written for,
  // because a commit on the other side of a migration, a schema change or a
  // host-tool change was taken as a rollback target.
  it('passes over every commit a code-only deploy cannot reach', () => {
    for (const held of ['database/migrations/0002_x.sql', 'database/schema.sql', 'ops/tool-versions.env']) {
      commit('src/app.ts', `before ${held}\n`);
      commit(held, `changed for ${held}\n`);
      const reachable = git('rev-parse', '--short', 'HEAD');
      const original = commit('src/app.ts', `after ${held}\n`);
      hostRuns(original);
      rmSync(deploys, { force: true });
      expect(rehearse('APPLY').status, held).toBe(0);
      expect(made()[0], held).toBe(`${reachable} --target staging -k`);

      // Deployed at the change itself, every commit before it is unreachable.
      hostRuns(reachable);
      rmSync(deploys, { force: true });
      const r = rehearse('APPLY');
      expect(r.status, held).toBe(1);
      expect(r.out, held).toContain('cannot roll back to any of them');
      expect(made(), held).toEqual([]);
    }
  });

  // Defect caught: a rollback that lands on a commit which came in through a
  // merge and never ran on the host.
  it('follows the line the host deploys from, not a merged branch', () => {
    const base = commit('src/app.ts', 'base\n');
    git('checkout', '-q', '-b', 'side');
    commit('src/side.ts', 'side\n');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
    hostRuns(git('rev-parse', '--short', 'HEAD'));
    expect(rehearse('APPLY').status).toBe(0);
    expect(made()[0]).toBe(`${base} --target staging -k`);
  });

  // Defect caught: a deploy that exits 0 and changes nothing, or ships files no
  // commit holds, is reported as a rollback that worked.
  it.each([
    ['the rollback', '1'],
    ['the return', '2'],
  ])('fails when %s left the host as it was', (_label, n) => {
    commit('src/app.ts', 'one\n');
    const original = commit('src/app.ts', 'two\n');
    hostRuns(original);
    const r = rehearse('APPLY', { IGNORE_DEPLOY: n });
    expect(r.status).toBe(1);
    expect(made()).toHaveLength(2);
  });

  it('fails when the host records uncommitted files in what it was sent', () => {
    commit('src/app.ts', 'one\n');
    hostRuns(commit('src/app.ts', 'two\n'));
    expect(rehearse('APPLY', { DEPLOY_DIRTY: '3' }).status).toBe(1);
  });

  // Defect caught: a failed rollback leaves staging on a half-deployed older
  // commit because the run stopped without deploying the original again.
  it('still returns to the original when the rollback deploy fails', () => {
    commit('src/app.ts', 'one\n');
    const original = commit('src/app.ts', 'two\n');
    hostRuns(original);
    const r = rehearse('APPLY', { FAIL_DEPLOY: '1' });
    expect(r.status).toBe(1);
    expect(made()[1]).toBe(`${original} --target staging -k`);
    expect(r.out).not.toContain('Put it right');
  });

  // Defect caught: staging left on the older commit with nobody told, or told
  // nothing they can act on.
  it('names the commit and the command when the return fails', () => {
    commit('src/app.ts', 'one\n');
    const original = commit('src/app.ts', 'two\n');
    hostRuns(original);
    const r = rehearse('APPLY', { FAIL_DEPLOY: '2' });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`Put it right from a checkout of ${original}: bash deploy_to_aws.sh --target staging -k`);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('refusals, with nothing deployed', () => {
  // Defect caught: production's release replaced for practice, or its host read
  // at all. The host record is absent, so any read of it would say so.
  it('refuses production before reading any host', () => {
    const r = rehearse('APPLY', {}, '--target production');
    expect(r.status).toBe(1);
    expect(r.out).toContain('staging only');
    expect(r.out).not.toContain('could not read');
    expect(made()).toEqual([]);
  });

  it('refuses no target at all', () => {
    expect(rehearse('APPLY', {}, '').status).toBe(2);
    expect(made()).toEqual([]);
  });

  // Defect caught: a host no commit describes is rolled back, and cannot be put
  // back as it was.
  it('refuses a host whose record cannot be returned to', () => {
    commit('src/app.ts', 'one\n');
    const original = commit('src/app.ts', 'two\n');
    const cases: Array<[string, () => void]> = [
      ['uncommitted files', () => hostRuns(original, '2')],
      ['no dirty count', () => writeFileSync(record, `commit=${original}\n`)],
      ['no commit', () => hostRuns('unknown')],
      ['a commit this checkout lacks', () => hostRuns('0123456789ab')],
      ['no record', () => rmSync(record)],
    ];
    for (const [label, arrange] of cases) {
      arrange();
      expect(rehearse('APPLY').status, label).toBe(1);
      expect(made(), label).toEqual([]);
    }
    hostRuns(original);
    expect(rehearse('APPLY').status).toBe(0);
  });

  // Defect caught: a stray word taken as consent to replace the release.
  it('deploys nothing on any word but APPLY', () => {
    commit('src/app.ts', 'one\n');
    hostRuns(commit('src/app.ts', 'two\n'));
    expect(rehearse('apply').status).toBe(1);
    expect(made()).toEqual([]);
  });

  // Defect caught: an unattended caller replaces staging's release.
  it('refuses with no terminal', () => {
    commit('src/app.ts', 'one\n');
    hostRuns(commit('src/app.ts', 'two\n'));
    const r = spawnSync('setsid', ['bash', SCRIPT, '--target', 'staging'], { encoding: 'utf-8', input: '', env: { ...process.env, ...env() }, ...SPAWN_GUARD });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no terminal');
    expect(made()).toEqual([]);
  });
});
