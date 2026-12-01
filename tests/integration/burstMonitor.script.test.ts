/**
 * scripts/burst-monitor.sh: the host's CPU burst capacity, read from Lightsail
 * and published as a CloudWatch metric for the burst-capacity alarm, driven end
 * to end against a stand-in aws CLI that records every call.
 *
 * Lightsail publishes the reading only through its own API, so this script is
 * the alarm's only source: a wrong figure is an alarm that never fires while
 * the host runs at baseline CPU, and a figure sent after a failed read is an
 * alarm watching an invented number.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/burst-monitor.sh');
// 2027-01-15T08:00:00Z: the run's clock, so the read window is known.
const NOW = 1_800_000_000;

let dir: string;
let calls: string;

// The stand-in answers the three calls the script makes. The SSM read answers
// with --query Parameter.Value --output text, a contracted scalar; the
// Lightsail read with --query 'metricData[].[timestamp,average]' --output text,
// one tab-separated datapoint per line in whatever order POINTS gives.
const AWS_STUB = `#!/usr/bin/env bash
printf '%s\\n' "aws $*" >> "$CALLS"
case "$1 $2" in
  "ssm get-parameter")
    [[ -n "\${SSM_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254; }
    printf '%s\\n' "\${INSTANCE:-footbag-production-web}" ;;
  "lightsail get-instance-metric-data")
    [[ -n "\${LIGHTSAIL_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the GetInstanceMetricData operation" >&2; exit 254; }
    printf '%b' "\${POINTS-}" ;;
  "cloudwatch put-metric-data")
    [[ -n "\${PUT_FAIL:-}" ]] && { echo "An error occurred (Throttling) when calling the PutMetricData operation" >&2; exit 254; }
    : ;;
  *) echo "unexpected aws $*" >&2; exit 2 ;;
esac
`;

function run(env: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CALLS: calls,
      FOOTBAG_ENV: 'production',
      AWS_REGION: 'us-east-1',
      FOOTBAG_BURST_AWS_BIN: join(dir, 'aws'),
      FOOTBAG_BURST_NOW: String(NOW),
      ...env,
    },
    ...SPAWN_GUARD,
  });
  const log = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [];
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', log };
}

const puts = (log: string[]) => log.filter((l) => l.startsWith('aws cloudwatch put-metric-data'));

beforeEach(() => {
  dir = createScratchDir('burst-monitor');
  calls = join(dir, 'calls.log');
  writeFileSync(join(dir, 'aws'), AWS_STUB);
  chmodSync(join(dir, 'aws'), 0o755);
});

afterEach(() => removeScratch(dir));

describe('burst-monitor.sh', () => {
  it('publishes the newest reading of its own instance, not the first one Lightsail lists', () => {
    // Defect caught: the alarm judges a stale reading (the first line of an
    // unordered listing) while the host's burst is draining, or the reading of
    // an instance a restore has since replaced.
    const r = run({
      INSTANCE: 'footbag-production-web-r202611300101',
      POINTS: '2027-01-15T07:55:00+00:00\t12.5\n2027-01-15T07:35:00+00:00\t80\n2027-01-15T07:45:00+00:00\t40\n',
    });
    expect(r.status, r.stderr).toBe(0);
    const ssm = r.log.find((l) => l.startsWith('aws ssm get-parameter'));
    expect(ssm).toContain('--name /footbag/production/app/lightsail_instance_name');
    const read = r.log.find((l) => l.startsWith('aws lightsail get-instance-metric-data'));
    expect(read).toContain('--instance-name footbag-production-web-r202611300101');
    expect(read).toContain('--metric-name BurstCapacityPercentage');
    expect(read).toContain('--period 300');
    // The window ends at the run's clock and reaches back half an hour.
    expect(read).toContain('--start-time 2027-01-15T07:30:00Z');
    expect(read).toContain('--end-time 2027-01-15T08:00:00Z');
    const put = puts(r.log);
    expect(put).toHaveLength(1);
    expect(put[0]).toContain('--namespace Footbag/production');
    expect(put[0]).toContain('--metric-name BurstCapacityPercentage');
    expect(put[0]).toContain('--value 12.5');
    expect(put[0]).toContain('--unit Percent');
  });

  it('publishes the newest point that carries a reading, past a newer one that carries none', () => {
    // Defect caught: Lightsail lists a still-filling period with no average
    // (the CLI prints None), and the monitor gives up on the whole run, so the
    // alarm sees missing data while an earlier valid reading was in hand.
    const r = run({ POINTS: '2027-01-15T07:50:00+00:00\t33\n2027-01-15T07:55:00+00:00\tNone\n' });
    expect(r.status, r.stderr).toBe(0);
    const put = puts(r.log);
    expect(put).toHaveLength(1);
    expect(put[0]).toContain('--value 33');
  });

  it('publishes under the environment the host records', () => {
    // Defect caught: staging's reading lands in production's namespace, so
    // production's alarm watches the wrong host.
    const r = run({ FOOTBAG_ENV: 'staging', POINTS: '2027-01-15T07:55:00+00:00\t90\n' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.log.find((l) => l.startsWith('aws ssm'))).toContain('/footbag/staging/app/lightsail_instance_name');
    expect(puts(r.log)[0]).toContain('--namespace Footbag/staging');
  });

  it('publishes nothing when the instance name cannot be read, and says why', () => {
    // Defect caught: a figure sent for a guessed instance, or a failed run
    // that exits clean so nothing on the host shows the metric stopped.
    const r = run({ SSM_FAIL: '1', POINTS: '2027-01-15T07:55:00+00:00\t50\n' });
    expect(r.status).toBe(1);
    expect(puts(r.log)).toHaveLength(0);
    expect(r.log.some((l) => l.startsWith('aws lightsail'))).toBe(false);
    expect(r.stderr).toContain('AccessDeniedException');
  });

  it('publishes nothing when Lightsail refuses the read', () => {
    // Defect caught: a refused read turned into a zero, which fires the alarm
    // on a host with its burst in hand.
    const r = run({ LIGHTSAIL_FAIL: '1' });
    expect(r.status).toBe(1);
    expect(puts(r.log)).toHaveLength(0);
    expect(r.stderr).toContain('GetInstanceMetricData');
  });

  it('publishes nothing when Lightsail has no reading in the window', () => {
    // Defect caught: an empty answer sent as a value; missing data is what
    // the alarm is built to treat as unknown.
    const r = run({ POINTS: '' });
    expect(r.status).toBe(1);
    expect(puts(r.log)).toHaveLength(0);
  });

  it('fails the run when the publish is refused', () => {
    // Defect caught: a refused publish that exits clean, so the timer's unit
    // reads healthy while the alarm has nothing to watch.
    const r = run({ PUT_FAIL: '1', POINTS: '2027-01-15T07:55:00+00:00\t50\n' });
    expect(r.status).toBe(1);
    expect(puts(r.log)).toHaveLength(1);
    expect(r.stderr).toContain('Throttling');
  });

  it('refuses a host that records no environment, calling nothing', () => {
    // Defect caught: a reading published under "Footbag/", a namespace no
    // alarm watches.
    const r = run({ FOOTBAG_ENV: '' });
    expect(r.status).toBe(1);
    expect(r.log).toHaveLength(0);
  });

  it('says on stderr when the aws CLI is a stand-in', () => {
    // Defect caught: a stubbed run's report read as proof about a real host.
    const r = run({ POINTS: '2027-01-15T07:55:00+00:00\t50\n' });
    expect(r.stderr).toMatch(/FOOTBAG_BURST_AWS_BIN/);
  });
});
