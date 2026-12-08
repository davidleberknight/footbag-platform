/**
 * The deploy's own readings of the backup and the container monitor, in both
 * remote halves (the code-only deploy and the rebuild).
 *
 * After it brings a release up, a deploy runs one backup and one container
 * monitor reading, so a release that broke either fails the deploy that
 * shipped it. Each reading is judged on two things together: that systemd
 * started the unit, and that the run it started ended in success. The unit's
 * Result property alone is not enough, because it is the outcome of the unit's
 * last run: a start systemd refused leaves the previous run's "success" in
 * place, so a reading that never ran would pass.
 *
 * The blocks are lifted out of each half and run against a stand-in systemctl
 * and stand-in reporting functions, since the rest of each half needs a host.
 * Nothing real is reached.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const HALVES = ['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'] as const;

/** The backup block: from the timer test to its closing fi at column 0. */
function backupBlock(half: string): string {
  const src = readFileSync(join(process.cwd(), half), 'utf8');
  const m = src.match(/^if systemctl is-enabled --quiet footbag-backup\.timer 2>\/dev\/null; then\n[\s\S]*?^fi$/m);
  expect(m, `${half}: backup block`).not.toBeNull();
  return m![0];
}

/** The container monitor's first reading: the timer test through the reading's own verdict. */
function monitorBlock(half: string): string {
  const src = readFileSync(join(process.cwd(), half), 'utf8');
  const m = src.match(/^if systemctl is-enabled --quiet footbag-container-monitor\.timer; then\n[\s\S]*?^ {2}fi$/m);
  expect(m, `${half}: monitor block`).not.toBeNull();
  return `${m![0]}\nfi`;
}

interface Unit { timerEnabled: boolean; startRc: number; result: string }

/** Runs a block with a systemctl that answers for `unit`, returning the errors it reported. */
function run(block: string, unit: Unit): string[] {
  const dir = createScratchDir('deploy-unit-readings');
  const envPath = join(dir, 'env');
  writeFileSync(envPath, 'BACKUP_S3_BUCKET=footbag-example-backups\n');
  const script = join(dir, 'block.sh');
  writeFileSync(script, [
    'set -euo pipefail',
    `ENV_PATH=${JSON.stringify(envPath)}`,
    'FIRST_INSTALL=0',
    'crr_error() { printf "ERROR %s\\n" "$*"; }',
    'crr_warn() { printf "WARN %s\\n" "$*"; }',
    'systemctl() {',
    '  case "$1" in',
    `    is-enabled) return ${unit.timerEnabled ? 0 : 1} ;;`,
    `    start) [[ "$2" == *.service ]] && { echo "Job for $2 failed." >&2; return ${unit.startRc}; }; return 0 ;;`,
    `    show) echo ${JSON.stringify(unit.result)}; return 0 ;;`,
    '    *) return 0 ;;',
    '  esac',
    '}',
    block,
  ].join('\n') + '\n');
  const r = spawnSync('bash', [script], { encoding: 'utf8', ...SPAWN_GUARD });
  removeScratch(dir);
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split('\n').filter((l) => l.startsWith('ERROR '));
}

describe.each(HALVES)('%s', (half) => {
  // Defect caught: the backup that proves a release still backs up reads as
  // passed when systemd refused to start it, because the unit's last result
  // was success from an earlier run; the deploy reports a backup that never ran.
  it('fails the post-deploy backup when its start fails, whatever its last result says', () => {
    const refused = run(backupBlock(half), { timerEnabled: true, startRc: 1, result: 'success' });
    expect(refused).toEqual([expect.stringMatching(/^ERROR the backup after this deploy ended 'success' \(start exited 1\), not success/)]);
    expect(run(backupBlock(half), { timerEnabled: true, startRc: 0, result: 'success' })).toEqual([]);
    expect(run(backupBlock(half), { timerEnabled: true, startRc: 0, result: 'exit-code' })).toHaveLength(1);
  });

  // The same defect on a host whose backup timer the deploy enables: its first
  // backup read as taken when it never started.
  it('fails the first backup after enabling the timer when its start fails', () => {
    const refused = run(backupBlock(half), { timerEnabled: false, startRc: 1, result: 'success' });
    expect(refused).toEqual([expect.stringMatching(/^ERROR the first backup ended 'success' \(start exited 1\), not success/)]);
    expect(run(backupBlock(half), { timerEnabled: false, startRc: 0, result: 'success' })).toEqual([]);
  });

  // Defect caught: a container monitor the release broke reads as working
  // because its start was refused and its previous run's success still shows,
  // so nothing watches the containers until the heartbeat alarm fires.
  it('fails the container monitor\'s first reading when its start fails, whatever its last result says', () => {
    const refused = run(monitorBlock(half), { timerEnabled: true, startRc: 1, result: 'success' });
    expect(refused).toEqual([expect.stringMatching(/^ERROR the container monitor's first reading ended 'success' \(start exited 1\), not success/)]);
    expect(run(monitorBlock(half), { timerEnabled: true, startRc: 0, result: 'success' })).toEqual([]);
  });
});
