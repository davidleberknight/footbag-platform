/**
 * scripts/force-dlq-alarms.sh: the real trigger for the two notification-feed
 * dead-letter alarms. A marker message on each dead-letter queue fires its
 * alarm; the run must then delete exactly its own markers, never a real failed
 * message, and on every way out, or the alarm sits in ALARM for the fourteen
 * days the queue keeps a message. Each refusal sits beside a run the same guard
 * lets through.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/force-dlq-alarms.sh');
const SES = 'footbag-production-ses-feedback-feed-dlq';
const FEED = 'footbag-production-alarm-feed-dlq';

let work: string;
let bin: string;
let st: string;

const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
const calls = () => read(join(st, 'calls.log')).split('\n').filter(Boolean);
const sends = () => calls().filter((c) => c.startsWith('sqs send-message'));
const deletes = () => calls().filter((c) => c.startsWith('sqs delete-message'));

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

/** describe-alarms text answers: both alarms in one state. */
const both = (s: string) => `${SES}\\t${s}\\n${FEED}\\t${s}\\n`;

beforeEach(() => {
  work = createScratchDir('force-dlq-alarms');
  bin = join(work, 'bin');
  st = join(work, 'state');
  mkdirSync(bin);
  mkdirSync(st);
  // Each queue is a file of "handle<TAB>body" lines. send-message appends,
  // receive-message lists the file (and the REAL message on the feedback
  // queue, when set), delete-message removes the line with that handle.
  // ALARMS: successive describe-alarms answers split on "~", the last repeating.
  exe(join(bin, 'aws'), [
    `S=${JSON.stringify(st)}`,
    'args=("$@")',
    'arg() { local i; for (( i = 0; i < ${#args[@]}; i++ )); do [[ "${args[$i]}" == "$1" ]] && { printf "%s" "${args[$((i + 1))]}"; return; }; done; }',
    'echo "$*" >> "$S/calls.log"',
    'case "$1 $2" in',
    '  "sqs get-queue-url") printf "https://sqs.us-east-1.amazonaws.com/111111111111/%s\\n" "$(arg --queue-name)" ;;',
    '  "sqs get-queue-attributes")',
    '    q="$(basename "$(arg --queue-url)")"',
    '    if [[ "$q" == "${DEEP_QUEUE:-}" ]]; then printf "%s\\n" "${DEEP_DEPTH}"; else printf "0\\t0\\t0\\n"; fi ;;',
    '  "cloudwatch describe-alarms")',
    '    [[ -n "${ALARMS_FAIL:-}" ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '    n="$(cat "$S/alarm-calls" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$S/alarm-calls"',
    '    IFS="~" read -r -a answers <<<"${ALARMS-}"',
    '    if (( ${#answers[@]} )); then printf "%b" "${answers[$n]:-${answers[-1]}}"; fi ;;',
    '  "sqs send-message")',
    '    q="$(basename "$(arg --queue-url)")"',
    '    [[ "$q" == "${SEND_FAIL_QUEUE:-}" ]] && { echo "An error occurred (AccessDenied)" >&2; exit 254; }',
    '    printf "h-%s-%s\\t%s\\n" "$q" "$RANDOM" "$(arg --message-body)" >> "$S/$q"',
    // The message lands but its answer is lost, as on a dropped connection.
    '    [[ "$q" == "${SEND_LOST_QUEUE:-}" ]] && { echo "Read timeout on endpoint URL" >&2; exit 255; }',
    '    : ;;',
    '  "sqs receive-message")',
    '    q="$(basename "$(arg --queue-url)")"',
    '    [[ "$q" == "${RECEIVE_FAIL_QUEUE:-}" ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '    { [[ -n "${REAL:-}" && "$q" == *ses-feedback* ]] && printf "h-real\\t%s\\n" "$REAL"; cat "$S/$q" 2>/dev/null; } \\',
    '      | jq -R -s \'{Messages: [split("\\n")[] | select(length > 0) | split("\\t") | {ReceiptHandle: .[0], Body: .[1]}]}\' ;;',
    '  "sqs delete-message")',
    '    q="$(basename "$(arg --queue-url)")"; h="$(arg --receipt-handle)"',
    '    [[ "$q" == "${DELETE_FAIL_QUEUE:-}" ]] && { echo "An error occurred (AccessDenied)" >&2; exit 254; }',
    '    grep -v "^${h}	" "$S/$q" > "$S/$q.new" || [[ $? == 1 ]]; mv "$S/$q.new" "$S/$q" ;;',
    '  "sqs change-message-visibility") : ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
});

afterEach(() => removeScratch(work));

function env(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...awsIdentityStubEnv(work),
    FORCE_DLQ_ALARMS_AWS_BIN: join(bin, 'aws'),
    FORCE_DLQ_ALARMS_POLL_SECS: '0',
    FORCE_DLQ_ALARMS_WAIT_MINUTES: '1',
    ALARMS: `${both('OK')}~${both('ALARM')}~${both('OK')}`,
    ...extra,
  };
}

/** A run with no terminal: anything it does before the confirmation. */
function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', input: '', env: env(extra), ...SPAWN_GUARD });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

/** A run at a terminal, typing each answer when asked. */
function runAtTerminal(typed: string[], extra: NodeJS.ProcessEnv = {}) {
  rmSync(join(st, 'alarm-calls'), { force: true });
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target production </dev/null; echo "EXIT=$?"`, {
    typed: typed.map((x) => `${x}\n`),
    env: env(extra),
  });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

describe('refusals before anything is sent', () => {
  it('takes no default target', () => {
    const res = run([]);
    expect(res.status).toBe(2);
    expect(sends()).toEqual([]);
  });

  it('refuses an identity other than the directly authenticated operator', () => {
    // Defect caught: a run under a role the queues' writes are not granted to,
    // refused half way with a marker already sent.
    const res = run(['--target', 'production'], awsIdentityStubEnv(work, { arn: 'arn:aws:sts::111111111111:assumed-role/FootbagDevTester/s' }));
    expect(res.status).toBe(1);
    expect(sends()).toEqual([]);
  });

  it.each([
    ['visible', '1\t0\t0'],
    ['in flight', '0\t2\t0'],
    ['delayed', '0\t0\t1'],
  ])('refuses a dead-letter queue already holding a message (%s)', (_label, depth) => {
    // Defect caught: a proof run over real failed messages, whose alarm was
    // already telling someone to look.
    const res = run(['--target', 'production'], { DEEP_QUEUE: FEED, DEEP_DEPTH: depth });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${FEED} already holds messages`));
    expect(sends()).toEqual([]);
  });

  it.each([
    ['missing', `${SES}\\tOK\\n`, new RegExp(`the alarm ${FEED} does not exist`)],
    ['already in ALARM', `${SES}\\tOK\\n${FEED}\\tALARM\\n`, new RegExp(`the alarm ${FEED} reads ALARM, not OK, before the run`)],
  ])('refuses an alarm %s before the run', (_label, answer, said) => {
    // Defect caught: a proof that cannot show its alarm change, read as a pass.
    const res = run(['--target', 'production'], { ALARMS: answer });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(said);
    expect(sends()).toEqual([]);
  });

  it('asks on a terminal, and sends nothing without one', () => {
    // Defect caught: markers sent with nobody having confirmed.
    const res = run(['--target', 'production']);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/no terminal to confirm on/);
    expect(sends()).toEqual([]);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('the proof, at a terminal', () => {
  it('sends nothing on any answer but APPLY', () => {
    const res = runAtTerminal(['apply']);
    expect(res.status).toBe(1);
    expect(sends()).toEqual([]);
  });

  it('fires both alarms, deletes only its own markers, and sees them clear', () => {
    // Defect caught: a real failed message deleted along with the marker, or
    // hidden by the search for it; or a marker left behind holding its alarm.
    const res = runAtTerminal(['APPLY'], { REAL: '{"real":"failure"}' });
    expect(res.status, res.out).toBe(0);
    expect(sends().map((c) => c.match(/queue-url \S+\/(\S+)/)?.[1])).toEqual([SES, FEED]);
    expect(read(join(st, SES))).toBe('');
    expect(read(join(st, FEED))).toBe('');
    expect(deletes()).toHaveLength(2);
    expect(deletes().some((c) => c.includes('h-real'))).toBe(false);
    expect(calls().filter((c) => c.startsWith('sqs change-message-visibility') && c.includes('h-real')).length).toBeGreaterThan(0);
    expect(res.out).toMatch(/both production dead-letter alarms fired on a real message/);
    expect(res.out).toMatch(/both production dead-letter alarms cleared once the markers were gone/);
  });

  it('fails when the alarms never fire, still deleting the markers', () => {
    // Defect caught: an alarm watching the wrong queue passing the proof.
    const res = runAtTerminal(['APPLY'], { ALARMS: both('OK'), FORCE_DLQ_ALARMS_WAIT_MINUTES: '0' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/did not both reach ALARM/);
    expect(read(join(st, SES))).toBe('');
    expect(read(join(st, FEED))).toBe('');
  });

  it('deletes a marker already sent when the run stops part way', () => {
    // Defect caught: a run refused on its second send leaving the first marker,
    // which holds that alarm in ALARM for fourteen days.
    const res = runAtTerminal(['APPLY'], { SEND_FAIL_QUEUE: FEED });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`could not put the marker on ${FEED}`));
    expect(sends()).toHaveLength(2);
    expect(read(join(st, SES))).toBe('');
    expect(deletes()).toHaveLength(1);
  });

  it('says a marker whose send failed only may be on the queue', () => {
    // Defect caught: the operator sent to delete a message that was never
    // sent, told as fact that it holds the alarm in ALARM.
    const res = runAtTerminal(['APPLY'], { SEND_FAIL_QUEUE: SES });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`marker may be on ${SES}`));
    expect(res.out).not.toMatch(/marker is not proved off/);
  });

  it('deletes a marker that landed though its send reported a failure', () => {
    // Defect caught: a failed send taken to mean nothing was sent, leaving a
    // marker that holds the alarm in ALARM for fourteen days.
    const res = runAtTerminal(['APPLY'], { SEND_LOST_QUEUE: SES });
    expect(res.status).toBe(1);
    expect(read(join(st, SES))).toBe('');
    expect(deletes()).toHaveLength(1);
    expect(res.out).not.toMatch(/marker (is not proved off|may be on)/);
  });

  it('says a marker it sent and could not delete is not proved off the queue, and gives advice that works', () => {
    // Defect caught: the operator told to run the script again while the
    // marker is on the queue, which this script refuses.
    const res = runAtTerminal(['APPLY'], { RECEIVE_FAIL_QUEUE: SES });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`marker is not proved off ${SES} \\(.*Throttling`));
    expect(res.out).toMatch(/Delete the message whose body is 'footbag-dlq-alarm-proof /);
    expect(res.out).not.toMatch(/once the queue holds only the marker/);
  });

  it('says a marker it received but could not delete is not proved off the queue, though its send was not confirmed', () => {
    // Defect caught: a marker the run has seen on the queue reported as one
    // that only may be there, so nobody removes what holds the alarm.
    const res = runAtTerminal(['APPLY'], { SEND_LOST_QUEUE: SES, DELETE_FAIL_QUEUE: SES });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`marker is not proved off ${SES} \\(.*AccessDenied`));
    expect(res.out).not.toMatch(/marker may be on/);
  });
});
