/**
 * The bound on a test's child processes: a child killed at it fails the test as a
 * killed child, never as an answer the child gave.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const NEVER_ENDS = 'setInterval(() => {}, 1e9)';

describe('a guarded spawn', () => {
  it('throws, naming the command, when the child is killed at the bound', () => {
    // Defect caught: a killed script returning empty output, which a suite
    // reports as the script choosing nothing.
    expect(() => spawnSync(process.execPath, ['-e', NEVER_ENDS], { encoding: 'utf8', ...SPAWN_GUARD, timeout: 500 }))
      .toThrow(/killed after 0\.5s without finishing: .*-e setInterval/);
  });

  it('throws the same way when the command is given without an argument list', () => {
    // Defect caught: the options read from the wrong position, so this call
    // shape keeps returning a killed child as an answer.
    expect(() => spawnSync('exec sleep infinity', { shell: true, encoding: 'utf8', ...SPAWN_GUARD, timeout: 500 }))
      .toThrow(/killed after 0\.5s without finishing: exec sleep infinity/);
  });

  it('returns the result of a child that ends by itself, failure and signal included', () => {
    // Defect caught: every non-zero or signalled child reported as a hang, so
    // no suite could test a script's own refusal.
    const failed = spawnSync(process.execPath, ['-e', "console.log('OUT'); process.exit(3)"], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(failed.status).toBe(3);
    expect(failed.stdout).toBe('OUT\n');
    const signalled = spawnSync(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(signalled.signal).toBe('SIGKILL');
  });
});
