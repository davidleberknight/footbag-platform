/**
 * The e2e gate fails when the browser suite fails, not only when the
 * rendered-style check after it fails.
 *
 * `run_gate` calls every gate with errexit off, so a gate that runs two
 * commands reports the status of the last one unless it collects each step's
 * status itself. Defect caught: a failing browser test is printed, then the
 * rendered-style check passes, the row reads PASS and the whole run ends GREEN
 * with a broken browser journey in it.
 *
 * The real `gate_e2e` and `reclaim_port` are lifted out of run_all_tests.sh and
 * run against a stub `npm` that records each script it is asked to run and fails
 * the one a case names, so the code under test is the shipped code.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = join(REPO_ROOT, 'run_all_tests.sh');
const workdirs: string[] = [];

afterAll(() => {
  for (const dir of workdirs) rmSync(dir, { recursive: true, force: true });
});

function lift(name: string): string {
  return spawnSync('sed', ['-n', `/^${name}()/,/^}/p`, RUNNER], {
    encoding: 'utf8',
    ...SPAWN_GUARD,
  }).stdout;
}

/** Run the shipped gate with errexit off, as run_gate does; `fail` names the npm script that fails. */
function runGate(fail: string): { status: number | null; ran: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'footbag-test-e2e-gate-'));
  workdirs.push(dir);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const record = join(dir, 'ran.txt');
  writeFileSync(
    join(bin, 'npm'),
    '#!/usr/bin/env bash\n'
      + 'echo "$2" >> "$NPM_STUB_RECORD"\n'
      + '[[ "$2" == "$NPM_STUB_FAIL" ]] && exit 1\n'
      + 'exit 0\n',
    { mode: 0o755 },
  );
  // No port holder to reclaim: neither lookup tool reports a process.
  writeFileSync(join(bin, 'lsof'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  const driver = join(dir, 'driver.sh');
  writeFileSync(
    driver,
    'set -euo pipefail\n'
      + lift('reclaim_port')
      + lift('gate_e2e')
      + 'set +e\n'
      + 'gate_e2e\n'
      + 'exit $?\n',
  );
  const res = spawnSync('bash', [driver], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH ?? ''}`, NPM_STUB_RECORD: record, NPM_STUB_FAIL: fail },
    ...SPAWN_GUARD,
  });
  const ran = existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean) : [];
  return { status: res.status, ran };
}

describe('gate_e2e', () => {
  it('fails when the browser suite fails, and still runs the rendered-style check', () => {
    const run = runGate('test:e2e');
    expect(run.status).not.toBe(0);
    expect(run.ran).toEqual(['test:e2e', 'test:rendered-style']);
  });

  it('fails when only the rendered-style check fails', () => {
    expect(runGate('test:rendered-style').status).not.toBe(0);
  });

  it('passes when both pass', () => {
    const run = runGate('');
    expect(run.status).toBe(0);
    expect(run.ran).toEqual(['test:e2e', 'test:rendered-style']);
  });
});
