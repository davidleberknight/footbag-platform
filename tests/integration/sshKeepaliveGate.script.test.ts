/**
 * The gate that keeps every operator script's ssh keepalive on the deploys'
 * pair, so a dropped link ends a privileged session within a minute rather than
 * holding it open for several. Every case runs the real gate inside a
 * throwaway repository; the last runs it against this repository.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const GATE = join(process.cwd(), 'scripts/ci/check_ssh_keepalive.sh');

function inFixtureRepo(files: Record<string, string>) {
  const root = createScratchDir('ssh-keepalive-gate');
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    for (const [name, body] of Object.entries(files)) {
      const full = join(root, name);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body);
    }
    const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
    return { exitCode: res.status ?? -1, stderr: res.stderr ?? '' };
  } finally {
    removeScratch(root);
  }
}

const script = (line: string) => `#!/usr/bin/env bash\n${line}\n`;

describe('ssh keepalive gate', () => {
  it('refuses an interval with no count', () => {
    // Defect caught: a script holding a dead privileged session open for
    // minutes because its keepalive gives up only after ssh's default count.
    const res = inFixtureRepo({ 'scripts/a.sh': script('SSH_OPTS=(-o "ConnectTimeout=10" -o "ServerAliveInterval=30")') });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('scripts/a.sh:2:');
    // Defect caught: an interval read from a variable slipping past the gate.
    const variable = inFixtureRepo({ 'scripts/b.sh': script('SSH_OPTS=(-o "ServerAliveInterval=${KEEPALIVE}")') });
    expect(variable.exitCode).toBe(1);
  });

  it.each([
    ['the pair', 'SSH_OPTS=(-o "ServerAliveInterval=15" -o "ServerAliveCountMax=4")'],
    ['a comment naming the option', '# ServerAliveInterval= keeps the pipe alive'],
  ])('accepts %s', (_label, line) => {
    // Defect caught: a gate that refuses the safe form gets switched off.
    expect(inFixtureRepo({ 'scripts/a.sh': script(line) }).exitCode).toBe(0);
  });

  it('fails an empty scope rather than passing it', () => {
    expect(inFixtureRepo({ 'other/a.sh': script('true') }).exitCode).toBe(1);
  });

  it('passes on this repository', () => {
    // Defect caught: an operator script in the tree with the slow keepalive.
    const res = spawnSync('bash', [GATE], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(res.status, res.stderr).toBe(0);
  });
});
