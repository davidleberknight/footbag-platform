/**
 * scripts/ci/check_terraform_offline.sh, run on its own.
 *
 * What terraform is handed (the broken credentials, the files git would commit,
 * one entry per tree, every failure named) is proved through the test runner's
 * gate in terraformGate.script.test.ts, which is this script. This suite pins
 * what a direct run adds: the only subcommands it ever runs, its exit statuses,
 * the warnings it reports, and what it leaves behind.
 *
 * Every case runs in a throwaway repository against a stub terraform, so no
 * terraform binary, provider or network is needed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT_REL = 'scripts/ci/check_terraform_offline.sh';
const TREES = ['identity', 'production', 'shared', 'staging'];

/**
 * What `terraform validate -no-color` printed on 2026-12-23 (Terraform v1.14.7)
 * for a configuration naming an ignore_changes entry in quotes, which is valid
 * and exits 0.
 */
const VALIDATE_WARNING = [
  '',
  'Warning: Quoted references are deprecated',
  '',
  '  on main.tf line 4, in resource "terraform_data" "a":',
  '   4:     ignore_changes = ["input"]',
  '',
  'In this context, references are expected literally rather than in quotes.',
  'Terraform 0.11 and earlier required quotes, but quoted references are now',
  'deprecated and will be removed in a future version of Terraform. Remove the',
  'quotes surrounding this reference to silence this warning.',
  'Success! The configuration is valid, but there were some validation warnings',
  'as shown above.',
  '',
].join('\n');

let scratch: string;
let repo: string;
let stubDir: string;
let toolsOnly: string;
let runs = 0;

beforeAll(() => {
  scratch = createScratchDir('terraform-offline');
  repo = join(scratch, 'repo');
  for (const rel of ['scripts/ci/check_terraform_offline.sh', 'scripts/lib']) {
    cpSync(join(process.cwd(), rel), join(repo, rel), { recursive: true });
  }
  for (const tree of TREES) {
    mkdirSync(join(repo, 'terraform', tree), { recursive: true });
    writeFileSync(join(repo, 'terraform', tree, 'main.tf'), '');
  }
  const git = spawnSync('git', ['-C', repo, 'init', '-q'], { encoding: 'utf8', ...SPAWN_GUARD });
  expect(git.status, git.stderr).toBe(0);

  // Records each call's arguments and data directory, creates that directory as
  // the real init does, and prints a warning where a case asks for one.
  stubDir = join(scratch, 'bin');
  mkdirSync(stubDir);
  writeFileSync(join(scratch, 'warning.txt'), VALIDATE_WARNING);
  writeFileSync(join(stubDir, 'terraform'), [
    '#!/usr/bin/env bash',
    'printf \'%s|%s\\n\' "${TF_DATA_DIR:-}" "$*" >> "$TF_STUB_RECORD"',
    'if [[ "$1" == init ]]; then mkdir -p "$TF_DATA_DIR/providers"; fi',
    'if [[ "$1" == validate && "$PWD" == */"${TF_STUB_WARN:-none}" ]]; then',
    `  cat ${JSON.stringify(join(scratch, 'warning.txt'))}`,
    'fi',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });

  // A PATH holding what the script needs before it looks for terraform, and no
  // terraform, whatever this machine has installed.
  toolsOnly = join(scratch, 'tools');
  mkdirSync(toolsOnly);
  for (const tool of ['bash', 'env', 'dirname']) {
    const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8', ...SPAWN_GUARD });
    symlinkSync(realpathSync(found.stdout.trim()), join(toolsOnly, tool));
  }
});

afterAll(() => removeScratch(scratch));

function run(args: string[] = [], env: Record<string, string> = {}) {
  runs += 1;
  const record = join(scratch, `record-${runs}`);
  const res = spawnSync('bash', [SCRIPT_REL, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      HOME: scratch,
      TMPDIR: scratch,
      TF_STUB_RECORD: record,
      ...env,
    },
    ...SPAWN_GUARD,
  });
  const calls = existsSync(record)
    ? readFileSync(record, 'utf8').trim().split('\n').map((line) => {
        const at = line.indexOf('|');
        return { dataDir: line.slice(0, at), argv: line.slice(at + 1).split(' ') };
      })
    : [];
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', calls };
}

describe('check_terraform_offline.sh', () => {
  // Defect caught: a run that needs no approval plans, applies or reads state,
  // or rewrites a tracked lock file.
  it('runs only fmt, init and validate, with no backend and a read-only lock file', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('VERDICT: DONE ');
    expect([...new Set(r.calls.map((c) => c.argv[0]))].sort()).toEqual(['fmt', 'init', 'validate']);
    const inits = r.calls.filter((c) => c.argv[0] === 'init');
    expect(inits).toHaveLength(TREES.length);
    for (const init of inits) {
      expect(init.argv).toContain('-backend=false');
      expect(init.argv).toContain('-lockfile=readonly');
    }
  });

  // Defect caught: two trees share one data directory, so one validates against
  // the other's providers, or each run leaves hundreds of megabytes behind.
  it('gives each tree a data directory of its own and removes them all', () => {
    const r = run();
    const dirs = new Set(r.calls.filter((c) => c.argv[0] === 'init').map((c) => c.dataDir));
    expect(dirs.size).toBe(TREES.length);
    for (const dir of dirs) {
      expect(dir.startsWith(scratch), dir).toBe(true);
      expect(dir.startsWith(repo), dir).toBe(false);
      expect(existsSync(dir), `${dir} was left behind`).toBe(false);
    }
  });

  // Defect caught: a tree that validates with a warning reads as clean, so a
  // deprecation is met only when the Terraform release that removes it lands.
  it('passes but lists a warning terraform printed, naming its tree', () => {
    const r = run([], { TF_STUB_WARN: 'shared' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('DONE WITH WARNINGS');
    expect(r.stderr).toContain('- terraform validate in shared: Warning: Quoted references are deprecated');
    expect(r.stderr).toContain('on main.tf line 4');
  });

  // Defect caught: a machine without terraform reports a pass for checks that
  // never ran, or the runner's summary shows a skip with no reason.
  it('exits 77 with the reason as its last line when terraform is not installed', () => {
    const r = run([], { PATH: toolsOnly });
    expect(r.status, r.stderr).toBe(77);
    expect(r.stdout.trim().split('\n').at(-1)).toContain('terraform CLI absent');
  });

  // Defect caught: an argument such as `apply`, or one tree's name, is ignored
  // and the caller believes it was honoured.
  it('refuses an argument before running anything', () => {
    const r = run(['staging']);
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });
});
