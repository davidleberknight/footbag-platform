/**
 * A rebuild deploy replaces the live database only with backups out of the way.
 *
 * The backup timer fires every five minutes on its own. A backup that copied
 * the old database before the replace and read the replacement marker after it
 * would store the old data as the new history and spend the marker, and every
 * later backup of the new database would then refuse. So the host half stops
 * the timer and lets a running backup finish before it stops the site, and
 * starts the timer again however the run ends.
 *
 * The shipped lines are lifted out of the host half, the cleanup traps and the
 * stretch from the backup pause to the service stop, and run against a stand-in
 * systemctl, since the rest of the half needs a host. Nothing real is reached.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REMOTE_HALF = join(process.cwd(), 'scripts/internal/deploy-rebuild-remote.sh');

let scratch: string;
beforeEach(() => { scratch = createScratchDir('rebuild-backup-pause'); });
afterEach(() => { removeScratch(scratch); });

/** The text from `from` up to `to`, both of which must be there. */
function stretch(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  expect(start, `not found: ${from}`).toBeGreaterThan(-1);
  const end = text.indexOf(to, start);
  expect(end, `not found after it: ${to}`).toBeGreaterThan(start);
  return text.slice(start, end);
}

interface Host {
  /** Whether the backup timer is running when the deploy arrives. */
  timerActive?: boolean;
  /** What the backup service reads as, one entry per look; the last one repeats. */
  backupStates?: string[];
  timerStopFails?: boolean;
  timerStartFails?: boolean;
  /** Runs in place of each wait between looks. */
  onSleep?: string;
}

/** Runs the shipped lines and returns the unit changes in order, with the errors reported. */
function run(host: Host): { status: number | null; changes: string[]; errors: string[]; stderr: string } {
  const text = readFileSync(REMOTE_HALF, 'utf-8');
  const calls = join(scratch, 'calls');
  const states = join(scratch, 'states');
  writeFileSync(states, `${(host.backupStates ?? ['inactive']).join('\n')}\n`);
  const script = join(scratch, 'run.sh');
  writeFileSync(script, [
    'set -euo pipefail',
    `NEW_DB=${JSON.stringify(join(scratch, 'uploaded.db'))}`,
    `CALLS=${JSON.stringify(calls)}`,
    `STATES=${JSON.stringify(states)}`,
    'crr_error() { printf "ERROR %s\\n" "$*"; }',
    'crr_warn() { printf "WARN %s\\n" "$*"; }',
    // Time passes only as fast as the script asks to wait.
    `sleep() { ${host.onSleep ?? ':'}; SECONDS=$(( SECONDS + $1 )); }`,
    'systemctl() {',
    '  case "$*" in',
    `    "is-active --quiet footbag-backup.timer") return ${host.timerActive === false ? 3 : 0} ;;`,
    '    "show -p ActiveState --value footbag-backup.service")',
    '      head -n 1 "$STATES"',
    '      if (( $(wc -l < "$STATES") > 1 )); then tail -n +2 "$STATES" > "$STATES.next"; mv "$STATES.next" "$STATES"; fi',
    '      return 0 ;;',
    '  esac',
    '  printf "%s\\n" "$*" >> "$CALLS"',
    `  if [[ "$*" == "stop footbag-backup.timer" ]]; then ${host.timerStopFails ? 'echo "Failed to stop footbag-backup.timer" >&2; return 1' : 'return 0'}; fi`,
    `  if [[ "$*" == "start footbag-backup.timer" ]]; then return ${host.timerStartFails ? 1 : 0}; fi`,
    '  return 0',
    '}',
    stretch(text, 'cleanup_env_tempfiles() {', '# One database operation at a time on the host'),
    stretch(text, '# Backups are paused before the database is replaced', 'echo "    Ensuring compose stack is fully down..."'),
  ].join('\n'));
  const r = spawnSync('bash', [script], { encoding: 'utf-8', ...SPAWN_GUARD });
  return {
    status: r.status,
    changes: existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : [],
    errors: r.stdout.split('\n').filter((l) => l.startsWith('ERROR ')),
    stderr: r.stderr,
  };
}

describe('the rebuild host half pauses backups before it replaces the database', () => {
  // Defect caught: the site is stopped and the database replaced with the
  // timer still firing, so a backup can store the old data as the new history.
  it('stops the timer before the site, and starts it again when the run ends', () => {
    const r = run({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.changes).toEqual(['stop footbag-backup.timer', 'stop footbag', 'start footbag-backup.timer']);
    expect(r.errors).toEqual([]);
  });

  // Defect caught: stopping the timer does not stop a backup it already
  // started, so the replace could still land in the middle of one.
  it('lets a running backup finish before it stops the site', () => {
    const r = run({
      backupStates: ['activating', 'activating', 'inactive'],
      onSleep: 'echo waited >> "$CALLS"',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.changes).toEqual([
      'stop footbag-backup.timer', 'waited', 'waited', 'stop footbag', 'start footbag-backup.timer',
    ]);
  });

  // Defect caught: a slow backup still inside its own limit makes the deploy
  // refuse. The backup unit allows itself 240 seconds, which is 48 waits of 5.
  it('waits as long as a backup is allowed to run', () => {
    const r = run({ backupStates: [...Array<string>(48).fill('activating'), 'inactive'] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.errors).toEqual([]);
    expect(r.changes).toContain('stop footbag');
  });

  // The other side: a last backup that failed is over, and must not block a
  // deploy that may be the way to fix it.
  it('goes ahead when the last backup failed', () => {
    const r = run({ backupStates: ['failed'] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.changes).toContain('stop footbag');
  });

  // Defect caught: a deploy that cannot get backups out of the way takes the
  // site down anyway, or leaves the host with its backups stopped.
  it.each([
    ['a backup never ends', { backupStates: ['activating'] }],
    ['the timer does not stop', { timerStopFails: true }],
  ] as Array<[string, Host]>)('refuses with the site still up when %s', (_name, host) => {
    const r = run(host);
    expect(r.status).toBe(1);
    expect(r.errors).toHaveLength(1);
    expect(r.changes).not.toContain('stop footbag');
    expect(r.changes.at(-1)).toBe('start footbag-backup.timer');
  });

  // Defect caught: an answer that does not say whether a backup is running is
  // read as none running, or waited on as though it were one.
  it('refuses at once when the backup state cannot be judged', () => {
    const r = run({ backupStates: [''], onSleep: 'echo waited >> "$CALLS"' });
    expect(r.status).toBe(1);
    expect(r.errors).toHaveLength(1);
    expect(r.changes).toEqual(['stop footbag-backup.timer', 'start footbag-backup.timer']);
  });

  // Defect caught: backups stay stopped after the deploy and nothing says so.
  it('reports a timer that would not start again', () => {
    const r = run({ timerStartFails: true });
    expect(r.errors).toHaveLength(1);
  });

  // Defect caught: a dropped session during the wait leaves backups stopped
  // until the staleness alarm.
  it('starts the timer again when the run is interrupted', () => {
    const r = run({ backupStates: ['activating'], onSleep: 'kill -HUP $$' });
    expect(r.status).toBe(129);
    expect(r.changes).toEqual(['stop footbag-backup.timer', 'start footbag-backup.timer']);
  });

  // Defect caught: a host whose backups are not set up yet, or were stopped on
  // purpose, has them started by a deploy that never stopped them.
  it('leaves a timer that was not running alone', () => {
    const r = run({ timerActive: false });
    expect(r.status, r.stderr).toBe(0);
    expect(r.changes).toEqual(['stop footbag']);
  });
});
