/**
 * scripts/mute-expected-alarms.sh: one heavy step's expected alarms muted for
 * a bounded window, and only once the account's alerting-disabled alarm counts
 * mute rules, so no mute goes unseen. Every way a mute could fail leaves the
 * run unmuted with a warning rather than blocked, and each refusal sits beside
 * a run the same guard lets through.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/mute-expected-alarms.sh');
const FILTER_WITH_MUTES = '{ ($.eventSource = "monitoring.amazonaws.com" && ($.eventName = "DeleteAlarms" || $.eventName = "DisableAlarmActions" || $.eventName = "PutAlarmMuteRule")) }';
const FILTER_WITHOUT = '{ ($.eventSource = "monitoring.amazonaws.com" && ($.eventName = "DeleteAlarms" || $.eventName = "DisableAlarmActions")) }';
const ALARMS = [
  'footbag-staging-cloudfront-5xx', 'footbag-staging-high-cpu', 'footbag-staging-high-memory',
  'footbag-staging-db-backup-stale', 'footbag-staging-container-unhealthy-web',
  'footbag-staging-container-crash-worker', 'footbag-staging-container-monitor-heartbeat',
  'footbag-staging-origin-latency', 'footbag-staging-site-unavailable',
].join('\t');

let work: string;
let bin: string;
let st: string;

const calls = () => (existsSync(join(st, 'calls.log')) ? readFileSync(join(st, 'calls.log'), 'utf8') : '').split('\n').filter(Boolean);
const putCall = () => calls().find((c) => c.includes('put-alarm-mute-rule'));

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

beforeEach(() => {
  work = createScratchDir('mute-expected-alarms');
  bin = join(work, 'bin');
  st = join(work, 'state');
  mkdirSync(bin);
  mkdirSync(st);
  exe(join(bin, 'aws'), [
    `S=${JSON.stringify(st)}`,
    'echo "aws $*" >> "$S/calls.log"',
    'case "$1 $2" in',
    '  "logs describe-metric-filters")',
    '    [[ -n "${FILTER_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }',
    '    printf "%s\\n" "${FILTER-}" ;;',
    // A read asking for each alarm's state answers from states.<n>, the n-th
    // such read, or the last one written, so a case can script alarms that
    // clear between reads. Each line is a name and its state, tab-separated,
    // as --output text prints a two-field query.
    '  "cloudwatch describe-alarms")',
    '    if [[ " $* " == *StateValue* ]]; then',
    '      n=$(( $(cat "$S/state-reads" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$S/state-reads"',
    '      [[ -n "${STATES_FAIL:-}" ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '      f="$S/states.$n"; [[ -f "$f" ]] || f="$(ls "$S"/states.* 2>/dev/null | sort -t. -k2 -n | tail -n 1)"',
    '      [[ -n "$f" ]] && cat "$f"',
    '      exit 0',
    '    fi',
    '    printf "%s\\n" "${ALARMS-}" ;;',
    '  "cloudwatch put-alarm-mute-rule")',
    '    [[ -n "${PUT_FAIL:-}" ]] && { echo "An error occurred (ValidationException): bad schedule" >&2; exit 254; }',
    '    exit 0 ;;',
    // The CloudWatch API reference: GetAlarmMuteRule answers a missing rule
    // with ResourceNotFoundException, and DeleteAlarmMuteRule is idempotent,
    // succeeding on a rule that does not exist.
    '  "cloudwatch get-alarm-mute-rule")',
    '    [[ -n "${NO_RULE:-}" ]] && { echo "An error occurred (ResourceNotFoundException) when calling the GetAlarmMuteRule operation: The named resource does not exist." >&2; exit 254; }',
    '    [[ -n "${GET_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }',
    // Status is SCHEDULED, ACTIVE or EXPIRED, per the same reference.
    '    if [[ " $* " == *" --query Status "* ]]; then echo "${RULE_STATUS:-ACTIVE}"; else echo "{\\"Name\\": \\"rule\\", \\"Status\\": \\"${RULE_STATUS:-ACTIVE}\\"}"; fi ;;',
    '  "cloudwatch delete-alarm-mute-rule")',
    '    [[ -n "${DELETE_FAIL:-}" ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '    exit 0 ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
  exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
});

afterEach(() => removeScratch(work));

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      MUTE_ALARMS_AWS_BIN: join(bin, 'aws'),
      MUTE_ALARMS_NOW: '2026-11-24T16:05',
      AWS_PROFILE: 'stub-profile',
      AWS_IDENTITY_BIN: join(bin, 'identity'),
      AWS_PROFILE_BIN: join(bin, 'identity'),
      FILTER: FILTER_WITH_MUTES,
      ALARMS,
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

describe('muting', () => {
  // Defect caught: a heavy step's expected 5xx, CPU and container alarms
  // mailing a dozen times and burying the one that matters; or a real alarm
  // (memory, disk, backups) silenced along with them.
  it('mutes only the expected kinds of the target\'s alarms, for the window asked, starting now', () => {
    const res = run(['--target', 'staging', '--minutes', '120']);
    expect(res.status, res.out).toBe(0);
    const put = putCall()!;
    expect(put).toContain('--name footbag-staging-heavy-step');
    expect(put).toContain('--rule Schedule={Expression=at(2026-11-24T16:05),Duration=PT120M}');
    const muted = /AlarmNames=(\S+)/.exec(put)![1].split(',');
    expect(muted.sort()).toEqual([
      'footbag-staging-cloudfront-5xx', 'footbag-staging-container-crash-worker',
      'footbag-staging-container-monitor-heartbeat', 'footbag-staging-container-unhealthy-web',
      'footbag-staging-high-cpu', 'footbag-staging-origin-latency', 'footbag-staging-site-unavailable',
    ]);
  });

  // Defect caught: a mute nobody can see. Until the alerting-disabled alarm
  // counts mute rules, muting would silence alarms with no trace.
  it('mutes nothing, with a warning, until the alerting-disabled filter counts mute rules', () => {
    const res = run(['--target', 'staging', '--minutes', '120'], { FILTER: FILTER_WITHOUT });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(/nothing was muted: the applied alerting-disabled filter does not yet count mute rules/);
    expect(putCall()).toBeUndefined();
  });

  it.each([
    ['the filter cannot be read', { FILTER_FAIL: '1' }, /nothing was muted: the alerting-disabled filter could not be read/],
    ['the mute is refused', { PUT_FAIL: '1' }, /nothing was muted: the mute rule was refused: An error occurred \(ValidationException\)/],
    ['no expected alarm exists', { ALARMS: 'footbag-staging-high-memory' }, /nothing was muted: no staging alarm of the expected kinds exists/],
  ])('warns and lets the run go on unmuted when %s', (_label, env, said) => {
    // Defect caught: a heavy step blocked by its own mute.
    const res = run(['--target', 'staging', '--minutes', '120'], env);
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(said);
  });

  it('reads the filter on the account trail the production tree owns', () => {
    run(['--target', 'staging', '--minutes', '120']);
    const read = calls().find((c) => c.includes('describe-metric-filters'))!;
    expect(read).toContain('--log-group-name /footbag/production/cloudtrail');
    expect(read).toContain('--filter-name-prefix footbag-production-alerting-disabled');
  });
});

describe('with no AWS identity', () => {
  it('fails a lift, which leaves the alarms muted, and only warns on a mute, which leaves them live', () => {
    // Defect caught: a mute that was never lifted reported as a clean run, so
    // the alarms stay silent past the step with nobody told.
    exe(join(bin, 'identity'), ['echo "Unable to locate credentials" >&2', 'exit 255']);
    const lift = run(['--target', 'staging', '--clear']);
    expect(lift.status, lift.out).toBe(1);
    expect(lift.out).toMatch(/the mute footbag-staging-heavy-step was not lifted/);
    const mute = run(['--target', 'staging', '--minutes', '120']);
    expect(mute.status, mute.out).toBe(0);
    expect(mute.out).toMatch(/no AWS identity is available, so nothing was muted/);
    expect(calls()).toEqual([]);
  });
});

describe('lifting the mute', () => {
  // Defect caught: the operator told a mute was lifted when none was in place,
  // because the delete succeeds either way; or a mute in place left standing.
  it('deletes a rule in place, and says so only then; a rule already gone is no mute, not a lift', () => {
    const res = run(['--target', 'staging', '--clear']);
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(/Lifted the mute footbag-staging-heavy-step/);
    expect(calls().find((c) => c.includes('delete-alarm-mute-rule'))).toContain('--alarm-mute-rule-name footbag-staging-heavy-step');
    writeFileSync(join(st, 'calls.log'), '');
    const gone = run(['--target', 'staging', '--clear'], { NO_RULE: '1' });
    expect(gone.status, gone.out).toBe(0);
    expect(gone.out).toMatch(/No mute footbag-staging-heavy-step was in place/);
    expect(gone.out).not.toMatch(/Lifted/);
    expect(calls().find((c) => c.includes('delete-alarm-mute-rule'))).toBeUndefined();
  });

  it('still removes the rule, warning with the cause, when whether a mute is in place cannot be read', () => {
    // Defect caught: a failed read taken for no mute, or ending the run before
    // the delete, either of which leaves the alarms muted after the heavy step.
    const res = run(['--target', 'staging', '--clear'], { GET_FAIL: '1' });
    expect(res.status, res.out).toBe(0);
    expect(calls().find((c) => c.includes('delete-alarm-mute-rule'))).toContain('--alarm-mute-rule-name footbag-staging-heavy-step');
    expect(res.out).toMatch(/could not read the mute footbag-staging-heavy-step.*AccessDeniedException/);
    expect(res.out).not.toMatch(/Lifted/);
  });

  it('reports a rule whose window already ran out as expired, not lifted, and removes it', () => {
    // Defect caught: the operator told the clear lifted a mute when the alarms
    // had already been live again since the window ended, so a fault in that
    // gap is read as having been muted.
    const res = run(['--target', 'staging', '--clear'], { RULE_STATUS: 'EXPIRED' });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(/footbag-staging-heavy-step had already expired/);
    expect(res.out).not.toMatch(/Lifted/);
    expect(calls().find((c) => c.includes('delete-alarm-mute-rule'))).toContain('--alarm-mute-rule-name footbag-staging-heavy-step');
  });

  // The states each read returns, in order: one string per read, lines of
  // "<name>\t<state>".
  function states(...reads: string[][]): void {
    reads.forEach((lines, i) => writeFileSync(join(st, `states.${i + 1}`), lines.join('\n') + '\n'));
  }
  const deleteIndex = () => calls().findIndex((c) => c.includes('delete-alarm-mute-rule'));
  const stateReadIndexes = () => calls().flatMap((c, i) => (c.includes('describe-alarms') && c.includes('StateValue') ? [i] : []));

  // Defect caught: the mute deleted while a muted alarm still reads ALARM.
  // CloudWatch then compares the alarm's state with the one it had when the
  // mute began and, finding them different, runs its alarm actions, so the
  // heavy step's own expected alarm mails everyone after all.
  it('waits for every muted alarm to read OK before deleting the rule', () => {
    states(
      ['footbag-staging-origin-latency\tALARM', 'footbag-staging-cloudfront-5xx\tOK'],
      ['footbag-staging-origin-latency\tOK', 'footbag-staging-cloudfront-5xx\tOK'],
    );
    const res = run(['--target', 'staging', '--clear', '--wait-minutes', '15'], { MUTE_ALARMS_POLL_SECS: '0' });
    expect(res.status, res.out).toBe(0);
    const reads = stateReadIndexes();
    expect(reads.length, res.out).toBe(2);
    expect(deleteIndex()).toBeGreaterThan(reads[1]);
    expect(res.out).toMatch(/Lifted the mute footbag-staging-heavy-step/);
    expect(res.out).not.toMatch(/still/);
  });

  // Defect caught: an alarm outside the muted kinds holding the mute in place,
  // so a real fault keeps every expected alarm muted for the whole wait.
  it('waits only on the muted kinds: an unmuted alarm in ALARM does not hold the rule', () => {
    states(['footbag-staging-high-memory\tALARM', 'footbag-staging-origin-latency\tOK']);
    const res = run(['--target', 'staging', '--clear', '--wait-minutes', '15'], { MUTE_ALARMS_POLL_SECS: '0' });
    expect(res.status, res.out).toBe(0);
    expect(stateReadIndexes().length).toBe(1);
    expect(deleteIndex()).toBeGreaterThan(-1);
  });

  // Defect caught: alarms left muted for hours because one never cleared.
  // Once the wait is over the rule goes anyway; the alarm still in ALARM then
  // mails, which is a true signal, and the run names it.
  it('deletes the rule once the wait is over, warning by name about each muted alarm still not OK', () => {
    states(['footbag-staging-origin-latency\tALARM', 'footbag-staging-container-unhealthy-web\tINSUFFICIENT_DATA', 'footbag-staging-high-cpu\tOK']);
    const res = run(['--target', 'staging', '--clear', '--wait-minutes', '0'], { MUTE_ALARMS_POLL_SECS: '0' });
    expect(res.status, res.out).toBe(0);
    expect(deleteIndex()).toBeGreaterThan(-1);
    expect(res.out).toMatch(/still not OK.*footbag-staging-origin-latency \(ALARM\)/);
    expect(res.out).toMatch(/footbag-staging-container-unhealthy-web \(INSUFFICIENT_DATA\)/);
    expect(res.out).not.toMatch(/footbag-staging-high-cpu \(/);
  });

  // Defect caught: a failed state read taken for every alarm clear, or ending
  // the run with the rule still in place.
  it('still deletes the rule, warning with the cause, when the alarm states cannot be read', () => {
    const res = run(['--target', 'staging', '--clear', '--wait-minutes', '15'], { MUTE_ALARMS_POLL_SECS: '0', STATES_FAIL: '1' });
    expect(res.status, res.out).toBe(0);
    expect(deleteIndex()).toBeGreaterThan(-1);
    expect(res.out).toMatch(/could not read the muted alarms' states.*Throttling/);
  });

  // Defect caught: waiting on alarms when no mute is in place, or when its
  // window already ran out, which delays the run for nothing.
  it('reads no states when no rule is in place or its window has ended', () => {
    states(['footbag-staging-origin-latency\tALARM']);
    run(['--target', 'staging', '--clear', '--wait-minutes', '15'], { MUTE_ALARMS_POLL_SECS: '0', NO_RULE: '1' });
    run(['--target', 'staging', '--clear', '--wait-minutes', '15'], { MUTE_ALARMS_POLL_SECS: '0', RULE_STATUS: 'EXPIRED' });
    expect(stateReadIndexes()).toEqual([]);
  });

  it('lifts at once, reading no states, when no wait is asked for', () => {
    // Defect caught: an interrupted run held open waiting on alarms.
    states(['footbag-staging-origin-latency\tALARM']);
    const res = run(['--target', 'staging', '--clear']);
    expect(res.status, res.out).toBe(0);
    expect(stateReadIndexes()).toEqual([]);
    expect(deleteIndex()).toBeGreaterThan(-1);
  });

  it('fails, naming the cause, when the rule cannot be deleted', () => {
    // Defect caught: alarms left muted with the run reporting them lifted.
    const res = run(['--target', 'staging', '--clear'], { DELETE_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/could not lift the mute footbag-staging-heavy-step, so its alarms stay muted until it expires: An error occurred \(Throttling\)/);
  });
});

describe('refusals', () => {
  it.each([
    [[], /target/i],
    [['--target', 'staging'], /--minutes must be a whole number from 1 to 600/],
    [['--target', 'staging', '--minutes', '601'], /--minutes must be a whole number from 1 to 600/],
    [['--target', 'staging', '--minutes', '10', '--clear'], /exclusive/],
    [['--target', 'staging', '--clear', '--wait-minutes', 'soon'], /--wait-minutes must be a whole number from 0 to 60/],
    [['--target', 'staging', '--clear', '--wait-minutes', '61'], /--wait-minutes must be a whole number from 0 to 60/],
    [['--target', 'staging', '--minutes', '10', '--wait-minutes', '5'], /--wait-minutes goes with --clear/],
  ])('refuses %j before reaching AWS', (args, said) => {
    const res = run(args as string[]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(said);
    expect(calls()).toEqual([]);
  });

  it('refuses a poll interval that is not a whole number before reaching AWS', () => {
    // Defect caught: a mistyped tunable reads as a failed mute (exit 1).
    const res = run(['--target', 'staging', '--clear', '--wait-minutes', '15'], { MUTE_ALARMS_POLL_SECS: 'soon' });
    expect(res.status).toBe(2);
    expect(res.out).toMatch(/the poll interval must be a whole number of seconds/);
    expect(calls()).toEqual([]);
  });
});
