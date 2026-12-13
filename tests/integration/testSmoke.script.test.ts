/**
 * scripts/test-smoke.sh: the runner for the live smoke suites refuses a command
 * line it cannot act on with exit 2, before it reads any profile, Terraform
 * output or live environment, and lets a well-formed one through to its first
 * real precondition.
 *
 * The suites themselves reach a deployed environment and are not run here; every
 * case stops before the runner's AWS profile check, or at it, on a home
 * directory the test isolation leaves without that profile.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPT = join(process.cwd(), 'scripts/test-smoke.sh');

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  if (!('SMOKE_TARGET_ENV' in extraEnv)) delete env.SMOKE_TARGET_ENV;
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', env, ...SPAWN_GUARD });
  return { status: r.status, stderr: r.stderr ?? '' };
}

describe('test-smoke.sh refuses a command line it cannot act on', () => {
  it.each([
    // Defect caught: an environment exported in the shell silently decides
    // which deployed site the suites probe, instead of the named --target.
    ['an exported SMOKE_TARGET_ENV', ['--target', 'staging'], { SMOKE_TARGET_ENV: 'production' }, /SMOKE_TARGET_ENV is set in this shell/],
    // Defect caught: a run with no environment named defaults to one.
    ['no --target', [], {}, /--target is required/],
    ['--target with no value', ['--target'], {}, /--target requires an argument|--target is required/],
    ['a --target that is not a deployed environment', ['--target', 'prod'], {}, /--target must be 'staging' or 'production' \(got 'prod'\)/],
    // Defect caught: a filter that widens the run to files outside tests/smoke/.
    ['a suite filter that is not a bare name', ['--target', 'staging', '../integration/x'], {}, /suite filter must be a bare suite name/],
  ])('%s exits 2', (_label, args, env, says) => {
    const r = run(args as string[], env as Record<string, string>);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(says);
    expect(r.stderr).not.toMatch(/AWS profile is not configured/);
  });

  it('refuses a suite filter matching no suite, after looking for it', () => {
    // Defect caught: a mistyped suite name running the whole directory, which
    // against production reaches every live check instead of the one named.
    // The suite directory is read to decide it, so it is a refusal after
    // looking (exit 1), not a malformed command line.
    const r = run(['--target', 'staging', 'no-such-suite-anywhere']);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/no smoke suite matches/);
    expect(r.stderr).not.toMatch(/AWS profile is not configured/);
  });

  it('lets a well-formed command line through to its first real precondition', () => {
    // Defect caught: a guard that refuses every command line, which the cases
    // above alone would read as working.
    const r = run(['--target', 'staging', 'captcha']);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/AWS profile is not configured on this machine/);
  });
});
