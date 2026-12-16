/**
 * Integration tests for scripts/publish-archive.sh.
 *
 * The archive bucket is the archive's only copy that changes, through the
 * archive editor, and a publish from a workstation tree would overwrite and
 * delete every edit made there. The publisher therefore refuses every run. The
 * suite drives it with a stand-in AWS CLI and a stand-in Terraform that log
 * every call, so a refusal that still reached the account would show.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = 'scripts/publish-archive.sh';

let root: string;
let callLog: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  root = createScratchDir('publish-archive');
  callLog = path.join(root, 'calls.log');
  for (const tool of ['aws', 'terraform']) {
    fs.writeFileSync(
      path.join(root, tool),
      `#!/usr/bin/env bash\necho "${tool} $*" >> "${callLog}"\n`,
      { mode: 0o755 },
    );
  }
  env = {
    ...process.env,
    FOOTBAG_AWS_BIN: path.join(root, 'aws'),
    FOOTBAG_TERRAFORM_BIN: path.join(root, 'terraform'),
    PATH: `${root}:${process.env.PATH ?? ''}`,
  };
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function run(args: string[]) {
  fs.rmSync(callLog, { force: true });
  return spawnSync('bash', [SCRIPT, ...args], { cwd: REPO_ROOT, env, encoding: 'utf-8', ...SPAWN_GUARD });
}

describe('publish-archive.sh refuses every run', () => {
  it.each([
    [['--target', 'production']],
    [['--target', 'staging', '--dry-run']],
    [[]],
  ])('refuses %j and reaches neither AWS nor Terraform', (args) => {
    // A publish that ran would sync a workstation tree over the bucket and
    // delete every correction made there since the cutover.
    const res = run(args);
    expect(res.status).toBe(1);
    expect(fs.existsSync(callLog)).toBe(false);
    // The operator is sent to the one tool that may change the archive.
    const out = res.stderr + res.stdout;
    expect(out).toContain('scripts/archive-edit.sh');
    expect(out).toMatch(/VERDICT: FAILED/);
  });
});
