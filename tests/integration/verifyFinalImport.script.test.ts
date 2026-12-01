/**
 * scripts/verify-final-import.sh: the cutover's row-count reconciliation of a
 * host's member load. The build side's expectation and the host's own counts
 * come from stand-ins, so nothing reaches a host; what is pinned is the
 * comparison: each claim fails the run on its own beside a run where every
 * claim holds, and a reply that is missing or partial is never read as a match.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-final-import.sh');
const SCHEMA_SUM = createHash('sha256').update(readFileSync(join(process.cwd(), 'database/schema.sql'))).digest('hex');
const hex = (c: string) => c.repeat(64);
const COLUMNS = ['legacy_user_id', 'country', 'is_bap', 'legacy_ever_paid_tier2',
  'legacy_ever_paid_tier1_lifetime', 'legacy_tier1_annual_active_at_cutover'];

let dir: string;

function stand(name: string, lines: string[], rc = 0): void {
  const body = lines.map((l) => `printf '%s\\n' ${JSON.stringify(l)}`).join('\n');
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(join(dir, `${name}.args`))}\n${body}\nexit ${rc}\n`);
  chmodSync(join(dir, name), 0o755);
}

const buildSide = (o: { loaded?: string; ids?: string } = {}) => [
  'EXPECT delivered=12',
  'EXPECT merged_away=2',
  'EXPECT excluded=3',
  `EXPECT loaded=${o.loaded ?? '7'}`,
  `EXPECT ids_sha256=${o.ids ?? hex('a')}`,
  ...COLUMNS.map((c) => `EXPECT col ${c}=${hex('b')}`),
];
const hostSide = (o: { loaded?: string; ids?: string; col?: [string, string]; rows?: string; sum?: string } = {}) => [
  '== legacy_members: what the member load left (counts and digests only)',
  `IMPORT loaded=${o.loaded ?? '7'}`,
  'IMPORT other=4',
  'IMPORT claimed=0',
  `IMPORT ids_sha256=${o.ids ?? hex('a')}`,
  ...COLUMNS.map((c) => `IMPORT col ${c}=${o.col && o.col[0] === c ? o.col[1] : hex('b')}`),
  `LEDGER baseline_rows=${o.rows ?? '1'}`,
  `LEDGER baseline_checksum=${o.sum ?? SCHEMA_SUM}`,
];

beforeEach(() => {
  dir = createScratchDir('verify-final-import');
  stand('reconcile', buildSide());
  stand('diag', hostSide());
});
afterEach(() => removeScratch(dir));

function run(args: string[] = ['--target', 'production']) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, VERIFY_IMPORT_RECONCILE_BIN: join(dir, 'reconcile'), VERIFY_IMPORT_DIAG_BIN: join(dir, 'diag') },
    ...SPAWN_GUARD,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const notReconciled = (stdout: string) => stdout.split('\n').filter((l) => l.startsWith('IMPORT NOT RECONCILED: '));

describe('verify-final-import.sh', () => {
  it('passes when the host holds what the build expects, reading the named host', () => {
    // Defect caught: a correct load reads as broken, or the check reads another
    // host than the one named.
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^IMPORT RECONCILED: 7 old accounts loaded on production: 12 delivered, 2 merged away, 3 excluded/m);
    expect(readFileSync(join(dir, 'diag.args'), 'utf-8').trim()).toBe('--target production import-counts');
    expect(r.stderr).toContain('SYNTHETIC');
  });

  it.each([
    ['a different loaded count', { loaded: '6' }, 'production holds 6 loaded accounts; the build expects 7.'],
    ['different ids at the same count', { ids: hex('f') }, 'the loaded account ids on production differ'],
    ['one spot column differing', { col: ['country', hex('e')] as [string, string] }, 'column country on production differs'],
    ['no baseline row', { rows: '0', sum: 'none' }, 'production carries 0 schema baseline rows'],
    ['two baseline rows', { rows: '2' }, 'production carries 2 schema baseline rows'],
    ['a baseline from another schema', { sum: hex('c') }, 'the schema baseline on production is not this checkout'],
  ])('fails on %s, naming it', (_label, host, says) => {
    // Defect caught: a load that lost accounts, holds other accounts, carries
    // other values or was built from another schema passes the cutover check.
    stand('diag', hostSide(host));
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    const lines = notReconciled(r.stdout);
    expect(lines, r.stdout).toHaveLength(1);
    expect(lines[0]).toContain(says);
    expect(r.stdout).not.toContain('IMPORT RECONCILED:');
  });

  it('fails when the host reports a spot column the build does not, or omits one', () => {
    // Defect caught: a column missing from the host reply compares as empty
    // equals empty and passes.
    stand('diag', hostSide().filter((l) => !l.startsWith('IMPORT col is_bap=')));
    const r = run();
    expect(r.status).toBe(1);
    expect(notReconciled(r.stdout).join('\n')).toContain('column is_bap on production differs');
  });

  it('fails when the build side reports no spot column', () => {
    // Defect caught: a reconciler that stopped printing column digests turns
    // the spot check into nothing compared, and the run passes.
    stand('reconcile', buildSide().filter((l) => !l.startsWith('EXPECT col ')));
    const r = run();
    expect(r.status).toBe(1);
    expect(notReconciled(r.stdout).join('\n')).toContain('reported no spot column digest');
  });

  it('fails when the host cannot be read, without comparing anything', () => {
    // Defect caught: an unreachable host or a failed read is taken as an empty
    // match.
    stand('diag', ['ERROR: cannot connect'], 255);
    const r = run();
    expect(r.status).toBe(1);
    expect(notReconciled(r.stdout).join('\n')).toContain("production host's counts could not be read");
  });

  it('fails when the host reply is incomplete', () => {
    // Defect caught: a reply cut short before its counts reads as zero equals
    // zero.
    stand('diag', ['== legacy_members: what the member load left (counts and digests only)']);
    const r = run();
    expect(r.status).toBe(1);
    expect(notReconciled(r.stdout).join('\n')).toContain('did not report its loaded count');
  });

  it("fails with the build side's own reason when the build's files do not reconcile, and never reads the host", () => {
    // Defect caught: an unaccounted drop in the intake is hidden because the
    // host happens to match the bad build.
    stand('reconcile', ['NOT RECONCILED: merge: 4 rows dropped with no named exclusion'], 1);
    const r = run();
    expect(r.status).toBe(1);
    expect(notReconciled(r.stdout)).toEqual(['IMPORT NOT RECONCILED: merge: 4 rows dropped with no named exclusion']);
    expect(() => readFileSync(join(dir, 'diag.args'))).toThrow();
  });

  it.each([
    ['no target', []],
    ['an unknown target', ['--target', 'dev']],
  ])('refuses %s before reading anything', (_label, args) => {
    // Defect caught: a run with no named environment reads whichever host the
    // ambient state points at.
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--target');
    expect(() => readFileSync(join(dir, 'reconcile.args'))).toThrow();
  });

  it('accepts staging as a target, reading the staging host', () => {
    // Defect caught: the check can only ever read production, so it cannot be
    // rehearsed on staging first.
    const r = run(['--target', 'staging']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(dir, 'diag.args'), 'utf-8').trim()).toBe('--target staging import-counts');
  });
});
