/**
 * scripts/verify-terraform-parity.sh -- the two trees at parity, and each
 * environment's applied state matching its tree.
 *
 * Driven against stand-ins: the parity gate exits as the case sets, and the
 * apply-all --check exits per target as the case sets (0 nothing pending, 3
 * changes pending, 1 a plan failed). Nothing real is reached.
 *
 * The contract pinned here is that parity in the code is not parity in the
 * account: the run fails when the gate fails, and when either environment has
 * anything pending or cannot be planned, whatever the gate said.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'verify-terraform-parity.sh');

const dir = createScratchDir('verify-terraform-parity');
const bin = join(dir, 'bin');
mkdirSync(bin, { recursive: true });

writeFileSync(join(bin, 'gate'), [
  '#!/usr/bin/env bash',
  'echo "gate" >> "$STUB_CALLS"',
  'exit "$STUB_GATE_RC"',
].join('\n'), { mode: 0o755 });

writeFileSync(join(bin, 'apply-all'), [
  '#!/usr/bin/env bash',
  'printf "apply-all %s\\n" "$*" >> "$STUB_CALLS"',
  'case "$*" in',
  '  "--target staging --check") exit "$STUB_STAGING_RC" ;;',
  '  "--target production --check") exit "$STUB_PRODUCTION_RC" ;;',
  '  *) echo "unexpected: $*" >&2; exit 64 ;;',
  'esac',
].join('\n'), { mode: 0o755 });

function run(o: { gate?: number; staging?: number; production?: number; args?: string[] } = {}) {
  const calls = join(dir, 'calls.log');
  writeFileSync(calls, '');
  const res = spawnSync('bash', [SCRIPT, ...(o.args ?? [])], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      VERIFY_PARITY_GATE: join(bin, 'gate'),
      VERIFY_PARITY_APPLY_ALL: join(bin, 'apply-all'),
      STUB_CALLS: calls,
      STUB_GATE_RC: String(o.gate ?? 0),
      STUB_STAGING_RC: String(o.staging ?? 0),
      STUB_PRODUCTION_RC: String(o.production ?? 0),
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: readFileSync(calls, 'utf-8') };
}

describe('verify-terraform-parity', () => {
  it('passes when the gate passes and both environments plan empty, reading every tree read-only', () => {
    // The positive case every failure below stands beside.
    const r = run();
    expect(r.status, r.out).toBe(0);
    // Both environments are planned, and only with --check: an apply here
    // would change the account it is meant to read.
    expect(r.calls.split('\n').filter(Boolean)).toEqual([
      'gate',
      'apply-all --target staging --check',
      'apply-all --target production --check',
    ]);
    expect(r.out).toContain('== NOTE: VERIFY_PARITY_APPLY_ALL');
  });

  it('fails when the gate fails, and still reads both environments', () => {
    // An unasserted divergence is a failure; the plans still run so the
    // operator sees the whole state in one pass.
    const r = run({ gate: 1 });
    expect(r.status).toBe(1);
    expect(r.calls).toContain('apply-all --target production --check');
  });

  it('fails when either environment has a change pending or cannot be planned', () => {
    // Parity in the code is not parity in the account: drift or an unapplied
    // change leaves the trees at parity and the estate not.
    for (const [name, o] of [
      ['staging pending', { staging: 3 }],
      ['production pending', { production: 3 }],
      ['production plan failed', { production: 1 }],
    ] as const) {
      expect(run(o).status, name).toBe(1);
    }
  });

  it('refuses any argument', () => {
    // It reads both environments by design; a target flag would suggest it reads one.
    const r = run({ args: ['--target', 'production'] });
    expect(r.status).toBe(2);
    expect(r.calls).toBe('');
  });
});
