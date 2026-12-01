/**
 * tfvars_replace: how every operator script rewrites a Terraform values file.
 *
 * A values file is a link into the private operations checkout, and it carries
 * the operator's live settings for an environment. Two ways of writing it lose
 * that file. Renaming a new copy onto the link replaces the link with a plain
 * file in this tree, so the private copy silently stops being the one applied.
 * Writing through the link with a redirection truncates the live file before a
 * byte of the new content arrives, so a run stopped mid-write leaves the
 * operator with a values file cut short. The helper writes beside the real file
 * and renames onto it, so afterwards there is either the old file or the whole
 * new one.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const LIB = join(process.cwd(), 'scripts/lib/host-env-remote.sh');
const scratch = createScratchDir('tfvars-replace');
afterAll(() => removeScratch(scratch));

const OLD = 'enable_cutover_notice = true\nalarm_email = "ops@example.test"\n';
const NEW = 'enable_cutover_notice = false\nalarm_email = "ops@example.test"\n';

let privateDir: string;
let real: string;
let link: string;
let n = 0;

beforeEach(() => {
  n += 1;
  privateDir = join(scratch, `private-${n}`);
  const treeDir = join(scratch, `tree-${n}`);
  mkdirSync(privateDir);
  mkdirSync(treeDir);
  real = join(privateDir, 'production.tfvars');
  writeFileSync(real, OLD);
  chmodSync(real, 0o600);
  link = join(treeDir, 'terraform.tfvars');
  symlinkSync(real, link);
});

function replace(content: string, path = link) {
  const r = spawnSync('bash', ['-c', `source "${LIB}"; tfvars_replace "$1"`, '_', path], {
    input: content, encoding: 'utf-8', ...SPAWN_GUARD,
  });
  return { status: r.status, stderr: r.stderr ?? '' };
}

function leftovers(): string[] {
  return readdirSync(privateDir).filter((f) => f !== 'production.tfvars');
}

describe('tfvars_replace: a completed write', () => {
  it('lands the whole new content in the private file and keeps the link', () => {
    // Defect caught: a rename onto the link turns it into a plain file here,
    // so the next apply reads a copy and the private file never changes.
    const r = replace(NEW);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(real, 'utf8')).toBe(NEW);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(real);
    expect(leftovers()).toEqual([]);
  });

  it('keeps the file mode the operator set', () => {
    // Defect caught: the replacement takes mktemp's or the umask's mode, so a
    // file holding operator addresses becomes readable by other accounts.
    chmodSync(real, 0o640);
    expect(replace(NEW).status).toBe(0);
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  it('leaves the old file when the write itself fails part way', () => {
    // Defect caught: a write that failed after some bytes (a full disk, a
    // killed copy) renamed over the values file, cutting the settings short.
    const bin = join(scratch, `failing-cat-${n}`);
    mkdirSync(bin);
    writeFileSync(join(bin, 'cat'), '#!/usr/bin/env bash\nhead -c 5\nexit 1\n', { mode: 0o755 });
    const r = spawnSync('bash', ['-c', `source "${LIB}"; tfvars_replace "$1"`, '_', link], {
      input: NEW, encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the values file is as it was/);
    expect(readFileSync(real, 'utf8')).toBe(OLD);
    expect(leftovers()).toEqual([]);
  });

  it('refuses a link that points at nothing, writing nothing', () => {
    // Defect caught: a dangling link silently creating a fresh values file
    // where the operator's private one should be.
    const dangling = join(scratch, `dangling-${n}`);
    symlinkSync(join(privateDir, 'absent.tfvars'), dangling);
    const r = replace(NEW, dangling);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not resolve to a file/);
    expect(leftovers()).toEqual([]);
  });
});

describe('tfvars_replace: a write stopped part way', () => {
  it('leaves the old content and the link, and no temporary file', async () => {
    // Defect caught: a redirection through the link truncates the live file
    // first, so a run stopped mid-write leaves the operator's values file cut
    // short. The producer sends part of the new content, waits until that part
    // has reached a file (the temporary one, or the live one under the broken
    // form), and then blocks; the whole group is then stopped, as a Ctrl-C
    // stops a run.
    const body = [
      `source "${LIB}"`,
      '{',
      "  printf 'enable_cutover_notice = false\\n'",
      `  until grep -qs cutover_notice\\ =\\ false "$2"/.production.tfvars.* "$3"; do :; done`,
      "  echo 'producer: blocking' >&2",
      '  exec sleep 60',
      '} | tfvars_replace "$1"',
    ].join('\n');
    const child = spawn('bash', ['-c', body, '_', link, privateDir, real], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const blocked = new Promise<void>((resolve) => {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.includes('producer: blocking')) resolve();
      });
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });

    await blocked;
    process.kill(-(child.pid as number), 'SIGTERM');
    await exited;
    // The helper's own cleanup runs in its subshell, which can outlive the
    // shell that started it by a moment; judge the files once the whole group
    // has gone.
    spawnSync('bash', ['-c', 'while kill -0 -- "-$1" 2>/dev/null; do :; done', '_', String(child.pid)], SPAWN_GUARD);

    expect(readFileSync(real, 'utf8')).toBe(OLD);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(real);
    expect(leftovers()).toEqual([]);
  });
});
