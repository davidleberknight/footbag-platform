/**
 * Contract tests for scripts/verify-alarm-mail.sh and the library it shares,
 * scripts/lib/alarm-notice.sh: proving from AWS's own records that alarm
 * notices went out, and that no alarm fired outside a run that explains it.
 *
 * What carries the risk: a notice for an earlier change, or a failed publish,
 * passing as this run's delivered notice; a composite alarm read as having no
 * history; a topic's failure count read as zero when nothing was counted; a
 * pending subscription passing; and an alarm change just outside a run's window
 * passing as explained. Each would tell the operator mail reached people when
 * nothing shows it did.
 *
 * Hermetic: a stand-in AWS CLI, named through the library's test seam, answers
 * from files this suite writes, built from history captured from production;
 * a stand-in replaces the subscription status script; the shared identity stub
 * settles the profile.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import {
  CAPTURED_ACTIONS, SAMPLE_ALARM, SAMPLE_TOPIC, SAMPLE_RAISE_MS, SAMPLE_CLEAR_MS,
  actionItem, stateItem, history,
} from '../fixtures/alarmHistorySamples';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-alarm-mail.sh');

// The run being judged began a few seconds before the captured raise.
const SINCE = '2026-11-26T04:29:00Z';
const SINCE_MS = Date.parse(SINCE);

let dir: string;
let fakeAws: string;
let reconfirm: string;

function put(name: string, body: string): void {
  fs.writeFileSync(path.join(dir, name), body);
}
function metricAlarm(name: string, o: { period?: number; evals?: number; namespace?: string; alarmTopics?: string[]; okTopics?: string[] } = {}): void {
  put(`alarm-${name}.json`, JSON.stringify({
    MetricAlarms: [{
      AlarmName: name, Period: o.period ?? 300, EvaluationPeriods: o.evals ?? 1,
      Namespace: o.namespace ?? 'AWS/Lightsail',
      AlarmActions: o.alarmTopics ?? [SAMPLE_TOPIC], OKActions: o.okTopics ?? [SAMPLE_TOPIC],
    }],
    CompositeAlarms: [],
  }));
}
function actions(name: string, body: string, type = 'MetricAlarm'): void {
  put(`history-${name}-${type}-Action.json`, body);
}

function run(args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, ...awsIdentityStubEnv(dir),
      ALARM_NOTICE_AWS_BIN: fakeAws, VERIFY_ALARM_MAIL_RECONFIRM: reconfirm, FAKE_DIR: dir,
      // No wait for SNS's count unless a case expects one.
      VERIFY_ALARM_MAIL_POLL_SECONDS: '0', VERIFY_ALARM_MAIL_WAIT_SECONDS: '0', ...env,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
}
const awsCalls = (): string[] => fs.readFileSync(path.join(dir, 'aws.log'), 'utf8').split('\n').filter(Boolean);
const cycle = (env: Record<string, string> = {}) =>
  run(['--target', 'production', '--since', SINCE, '--cycle', SAMPLE_ALARM], env);

beforeEach(() => {
  dir = createScratchDir('verify-alarm-mail');
  put('aws.log', '');
  fakeAws = path.join(dir, 'aws');
  fs.writeFileSync(fakeAws, [
    '#!/usr/bin/env bash',
    'printf \'%s\\n\' "$*" >> "$FAKE_DIR/aws.log"',
    'arg() { local want="$1"; shift; while [[ $# -gt 0 ]]; do [[ "$1" == "$want" ]] && { printf "%s" "$2"; return; }; shift; done; }',
    'if [[ -n "${FAKE_FAIL:-}" && "$*" == *"$FAKE_FAIL"* ]]; then echo "An error occurred (AccessDenied)" >&2; exit 254; fi',
    'case "$2" in',
    '  describe-alarms)',
    '    p="$(arg --alarm-name-prefix "$@")"',
    '    if [[ -n "$p" ]]; then cat "$FAKE_DIR/prefix-$p.txt" 2>/dev/null || echo None; exit 0; fi',
    '    n="$(arg --alarm-names "$@")"',
    '    cat "$FAKE_DIR/alarm-$n.json" 2>/dev/null || echo \'{"MetricAlarms":[],"CompositeAlarms":[]}\'; exit 0 ;;',
    // Without a type AWS answers for metric alarms only, so the stand-in does too.
    '  describe-alarm-history)',
    '    n="$(arg --alarm-name "$@")"; k="$(arg --history-item-type "$@")"; t="$(arg --alarm-types "$@")"',
    '    cat "$FAKE_DIR/history-$n-${t:-MetricAlarm}-$k.json" 2>/dev/null || echo \'{"AlarmHistoryItems":[]}\'; exit 0 ;;',
    // A metric answers per topic where the case wrote one, else for every topic.
    // While the sns-lag file counts above zero, a failure read and the
    // published read after it answer empty, as SNS does before it has counted
    // a publish; each failure read takes one off the count.
    '  get-metric-statistics)',
    '    m="$(arg --metric-name "$@")"; t="$(arg --dimensions "$@")"; t="${t##*Value=}"',
    '    lag="$(cat "$FAKE_DIR/sns-lag" 2>/dev/null || echo 0)"',
    '    if [[ "$m" == NumberOfNotificationsFailed ]] && (( lag > 0 )); then',
    '      echo $(( lag - 1 )) > "$FAKE_DIR/sns-lag"; : > "$FAKE_DIR/sns-lagging"; echo \'{"Datapoints":[]}\'; exit 0',
    '    fi',
    '    if [[ "$m" == NumberOfMessagesPublished && -f "$FAKE_DIR/sns-lagging" ]]; then',
    '      rm -f "$FAKE_DIR/sns-lagging"; echo \'{"Datapoints":[]}\'; exit 0',
    '    fi',
    '    if [[ -f "$FAKE_DIR/metric-$m-$t.json" ]]; then cat "$FAKE_DIR/metric-$m-$t.json"',
    '    elif [[ -f "$FAKE_DIR/metric-$m.json" ]]; then cat "$FAKE_DIR/metric-$m.json"',
    '    elif [[ "$m" == NumberOfNotificationsFailed ]]; then echo \'{"Datapoints":[{"Sum":0.0},{"Sum":0.0}]}\'',
    '    else echo \'{"Datapoints":[{"Sum":2.0}]}\'; fi; exit 0 ;;',
    // A topic's subscriptions, where the case wrote them; else one mailbox.
    '  list-subscriptions-by-topic)',
    '    t="$(arg --topic-arn "$@")"; t="${t##*:}"',
    '    cat "$FAKE_DIR/subs-$t.json" 2>/dev/null || echo \'{"Subscriptions":[{"Protocol":"email"}]}\'; exit 0 ;;',
    'esac',
    'echo "unexpected aws call: $*" >&2; exit 64',
    '',
  ].join('\n'), { mode: 0o755 });
  reconfirm = path.join(dir, 'reconfirm');
  fs.writeFileSync(reconfirm, [
    '#!/usr/bin/env bash',
    'printf \'%s\\n\' "$*" >> "$FAKE_DIR/reconfirm.log"',
    'exit "${FAKE_RECONFIRM_RC:-0}"',
    '',
  ].join('\n'), { mode: 0o755 });
  metricAlarm(SAMPLE_ALARM);
});
afterEach(() => removeScratch(dir));

describe('--cycle proves an alarm raise and return reached its topics', () => {
  // Defect caught: a parser that matches nothing in AWS's real history shape
  // (HistoryData and publishedMessage are nested JSON strings) failing every
  // real drill, or one comparing the local-offset item time as text, which
  // sorts the captured raise before the run began.
  it('passes on the history captured from production', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    const r = cycle();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`AWS delivered the ALARM and the OK notice for ${SAMPLE_ALARM} to ${SAMPLE_TOPIC}`);
    expect(r.out).toContain(`${SAMPLE_TOPIC} reports no failed notification since ${SINCE}`);
    expect(fs.readFileSync(path.join(dir, 'reconfirm.log'), 'utf8')).toBe('--target production --status\n');
  });

  // Defect caught: an earlier change's notice, published after the run began
  // (an action delayed past a mute window), passing as this run's raise.
  it('refuses a notice whose change came before the run began', () => {
    const early = { ...actionItem({ state: 'ALARM', ms: SINCE_MS - 60_000 }), Timestamp: new Date(SINCE_MS + 5_000).toISOString() };
    actions(SAMPLE_ALARM, history([early, actionItem({ state: 'OK', ms: SAMPLE_CLEAR_MS })]));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`AWS records no delivered ALARM notice for ${SAMPLE_ALARM} to ${SAMPLE_TOPIC} since ${SINCE}`);
  });

  // Defect caught: a publish CloudWatch could not make reading as delivered.
  it('refuses a failed publish, even beside a succeeded one', () => {
    actions(SAMPLE_ALARM, history([
      actionItem({ state: 'ALARM', ms: SAMPLE_RAISE_MS, actionState: 'Failed' }),
      actionItem({ state: 'ALARM', ms: SAMPLE_RAISE_MS + 1 }),
      actionItem({ state: 'OK', ms: SAMPLE_CLEAR_MS }),
    ]));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${SAMPLE_ALARM} failed to publish a notice to ${SAMPLE_TOPIC} (action Failed)`);
  });

  // Defect caught: a return to OK that came before the raise (an earlier
  // cycle's OK) standing in for the raise's own return.
  it('needs the OK after the raise it ends', () => {
    actions(SAMPLE_ALARM, history([
      actionItem({ state: 'OK', ms: SINCE_MS + 1_000 }),
      actionItem({ state: 'ALARM', ms: SINCE_MS + 2_000 }),
    ]));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`AWS records no delivered OK notice for ${SAMPLE_ALARM}`);
  });

  // Defect caught: a topic in the alarm's actions that was never published to
  // (the critical topic the watch group reads) passing because another was.
  it('needs every topic the alarm names', () => {
    const critical = SAMPLE_TOPIC.replace('footbag-production-alarms', 'footbag-production-alarms-critical');
    metricAlarm(SAMPLE_ALARM, { alarmTopics: [SAMPLE_TOPIC, critical] });
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`no delivered ALARM notice for ${SAMPLE_ALARM} to ${critical}`);
  });

  // Defect caught: a composite alarm read without its type, which AWS answers
  // with metric-alarm history only, so its real notices are never seen.
  it('reads a composite alarm under its own type', () => {
    const name = 'footbag-production-site-composite';
    put(`alarm-${name}.json`, JSON.stringify({
      MetricAlarms: [], CompositeAlarms: [{ AlarmName: name, AlarmActions: [SAMPLE_TOPIC], OKActions: [SAMPLE_TOPIC] }],
    }));
    actions(name, history([
      actionItem({ alarm: name, type: 'CompositeAlarm', state: 'ALARM', ms: SAMPLE_RAISE_MS }),
      actionItem({ alarm: name, type: 'CompositeAlarm', state: 'OK', ms: SAMPLE_CLEAR_MS }),
    ]), 'CompositeAlarm');
    const r = run(['--target', 'production', '--since', SINCE, '--cycle', name]);
    expect(r.status, r.out).toBe(0);
    expect(awsCalls().filter((c) => c.includes('describe-alarm-history')).every((c) => c.includes('--alarm-types CompositeAlarm'))).toBe(true);
  });

  // Defect caught: a topic's failed deliveries, email included, passing.
  it('refuses a topic that counted a failed notification', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    put('metric-NumberOfNotificationsFailed.json', JSON.stringify({ Datapoints: [{ Sum: 0 }, { Sum: 1 }] }));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${SAMPLE_TOPIC} reports 1 failed notification(s) since ${SINCE}`);
  });

  // Defect caught: an empty failure read after a publish passing as zero
  // failures, when SNS simply has not counted yet or the read missed the topic.
  it('refuses an empty failure count after a publish', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    put('metric-NumberOfNotificationsFailed.json', JSON.stringify({ Datapoints: [] }));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('SNS reports no failure count for it, so its deliveries cannot be judged');

    put('metric-NumberOfMessagesPublished.json', JSON.stringify({ Datapoints: [] }));
    const later = cycle();
    expect(later.status, later.out).toBe(1);
    expect(later.out).toContain(`SNS has not yet counted the notices on ${SAMPLE_TOPIC}`);
  });

  describe('an alarm that also notifies a topic nobody is subscribed to yet', () => {
    // SNS writes no failure count for a topic with no subscriber, as read on
    // staging's critical topic on 2026-12-10.
    const EMPTY = SAMPLE_TOPIC.replace('footbag-production-alarms', 'footbag-production-alarms-critical');
    const both = [SAMPLE_TOPIC, EMPTY];
    const subscribers = (topic: string, body: string) => put(`subs-${topic.split(':').pop()}.json`, body);
    beforeEach(() => {
      metricAlarm(SAMPLE_ALARM, { alarmTopics: both, okTopics: both });
      actions(SAMPLE_ALARM, history(both.flatMap((topic) => [
        actionItem({ state: 'ALARM', ms: SAMPLE_RAISE_MS, topic }),
        actionItem({ state: 'OK', ms: SAMPLE_CLEAR_MS, topic }),
      ])));
      put('metric-NumberOfNotificationsFailed-footbag-production-alarms-critical.json', JSON.stringify({ Datapoints: [] }));
    });

    // Defect caught: every critical alarm's proof failing until the watch
    // group is subscribed, though the account mailbox received each notice.
    it('passes on the topic that has a subscriber, and says the other had none', () => {
      subscribers(EMPTY, '{"Subscriptions":[]}');
      const r = cycle();
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`${SAMPLE_TOPIC} reports no failed notification since ${SINCE}`);
      expect(r.out).toContain(`${EMPTY} has no subscriber`);
      expect(r.out).not.toContain(`${EMPTY} reports no failed notification`);
    });

    // Defect caught: notices that reached nobody at all reported as delivered.
    it('refuses an alarm none of whose topics has a subscriber', () => {
      put('metric-NumberOfNotificationsFailed.json', JSON.stringify({ Datapoints: [] }));
      for (const t of both) subscribers(t, '{"Subscriptions":[]}');
      const r = cycle();
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(`no topic ${SAMPLE_ALARM} publishes to has a subscriber`);
    });

    // Defect caught: subscriptions that could not be read taken for none, so
    // an uncounted topic passes.
    it.each([
      ['a failed read', () => ({ FAKE_FAIL: 'list-subscriptions-by-topic' })],
      ['an answer that lists none of them', () => { subscribers(EMPTY, '{}'); return {}; }],
    ])('refuses %s of the subscriptions', (_label, prepare) => {
      const r = cycle(prepare());
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(`the subscriptions of ${EMPTY} could not be read`);
    });
  });

  // Defect caught: a run straight after a test raise failing because SNS
  // had not yet counted the publish, a false error the operator can only
  // clear by waiting and running it again by hand.
  it('reads a topic SNS has not yet counted again until it is counted', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    put('sns-lag', '2\n');
    // Well above the few milliseconds the reads take, and under the spawn bound.
    const r = cycle({ VERIFY_ALARM_MAIL_WAIT_SECONDS: '15' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`${SAMPLE_TOPIC} reports no failed notification since ${SINCE}`);
    const failedReads = awsCalls().filter((c) => c.includes('--metric-name NumberOfNotificationsFailed'));
    expect(failedReads).toHaveLength(3);
  });

  // Defect caught: a counted failure read again as though SNS were still
  // counting, so a real failed delivery holds the run for ten minutes.
  it('does not wait on a topic that counted a failure', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    put('metric-NumberOfNotificationsFailed.json', JSON.stringify({ Datapoints: [{ Sum: 1 }] }));
    const r = cycle({ VERIFY_ALARM_MAIL_WAIT_SECONDS: '15' });
    expect(r.status, r.out).toBe(1);
    expect(awsCalls().filter((c) => c.includes('--metric-name NumberOfNotificationsFailed'))).toHaveLength(1);
  });

  // Defect caught: a failed read standing in for a clean one.
  it('reports a failed history read as an error', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    const r = cycle({ FAKE_FAIL: 'describe-alarm-history' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`the history of ${SAMPLE_ALARM} could not be read`);
  });

  // Defect caught: a pending subscription, whose address received nothing,
  // passing; or a clicked one, which still receives mail, failing.
  it('needs every subscription confirmed, and counts a clicked one', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    const pending = cycle({ FAKE_RECONFIRM_RC: '3' });
    expect(pending.status, pending.out).toBe(1);
    expect(pending.out).toContain('still pending confirmation');
    const clicked = cycle({ FAKE_RECONFIRM_RC: '4' });
    expect(clicked.status, clicked.out).toBe(0);
    const unread = cycle({ FAKE_RECONFIRM_RC: '1' });
    expect(unread.status, unread.out).toBe(1);
    expect(unread.out).toContain('could not be read (exit 1)');
  });

  // Defect caught: a prefix proving nothing because it matched no alarm, or
  // an alarm under it going unchecked.
  it('expands a prefix into every alarm it names', () => {
    put('prefix-footbag-production-container-.txt', 'footbag-production-container-web\tfootbag-production-container-worker\n');
    for (const name of ['footbag-production-container-web', 'footbag-production-container-worker']) {
      metricAlarm(name);
      actions(name, history([
        actionItem({ alarm: name, state: 'ALARM', ms: SAMPLE_RAISE_MS }),
        actionItem({ alarm: name, state: 'OK', ms: SAMPLE_CLEAR_MS }),
      ]));
    }
    actions('footbag-production-container-worker', history([actionItem({ alarm: 'footbag-production-container-worker', state: 'ALARM', ms: SAMPLE_RAISE_MS })]));
    const r = run(['--target', 'production', '--since', SINCE, '--cycle-prefix', 'footbag-production-container-']);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('AWS delivered the ALARM and the OK notice for footbag-production-container-web');
    expect(r.out).toContain('no delivered OK notice for footbag-production-container-worker');

    const none = run(['--target', 'production', '--since', SINCE, '--cycle-prefix', 'footbag-production-nothing-']);
    expect(none.status, none.out).toBe(1);
    expect(none.out).toContain('has no alarm in us-east-1 whose name starts with footbag-production-nothing-');
  });

  describe('an alarm whose return to OK also notifies a second topic', () => {
    const OK_ONLY = SAMPLE_TOPIC.replace('footbag-production-alarms', 'footbag-production-alarms-critical');
    beforeEach(() => metricAlarm(SAMPLE_ALARM, { alarmTopics: [SAMPLE_TOPIC], okTopics: [SAMPLE_TOPIC, OK_ONLY] }));

    // Defect caught: the return to OK judged against the raise's topics, so a
    // topic only the OK notifies is never checked.
    it('needs the OK delivered to that topic too', () => {
      actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
      const r = cycle();
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(`no delivered OK notice for ${SAMPLE_ALARM} to ${OK_ONLY}`);
    });

    // Defect caught: that topic's failed deliveries never read.
    it('reads that topic\'s failed count', () => {
      actions(SAMPLE_ALARM, history([
        actionItem({ state: 'ALARM', ms: SAMPLE_RAISE_MS }),
        actionItem({ state: 'OK', ms: SAMPLE_CLEAR_MS }),
        actionItem({ state: 'OK', ms: SAMPLE_CLEAR_MS, topic: OK_ONLY }),
      ]));
      put('metric-NumberOfNotificationsFailed-footbag-production-alarms-critical.json', JSON.stringify({ Datapoints: [{ Sum: 1 }] }));
      const r = cycle();
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(`${OK_ONLY} reports 1 failed notification(s) since ${SINCE}`);
    });
  });

  // Defect caught: a topic added to the alarm after an earlier cycle passing
  // on that cycle's OK, which came before this topic's own raise.
  it('needs the OK after the raise reached every topic', () => {
    const second = SAMPLE_TOPIC.replace('footbag-production-alarms', 'footbag-production-alarms-critical');
    metricAlarm(SAMPLE_ALARM, { alarmTopics: [SAMPLE_TOPIC, second], okTopics: [SAMPLE_TOPIC, second] });
    actions(SAMPLE_ALARM, history([
      actionItem({ state: 'ALARM', ms: SINCE_MS + 1_000 }),
      actionItem({ state: 'OK', ms: SINCE_MS + 2_000 }),
      actionItem({ state: 'OK', ms: SINCE_MS + 2_000, topic: second }),
      actionItem({ state: 'ALARM', ms: SINCE_MS + 3_000 }),
      actionItem({ state: 'ALARM', ms: SINCE_MS + 3_000, topic: second }),
    ]));
    const r = cycle();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`AWS records no delivered OK notice for ${SAMPLE_ALARM}`);
  });

  // Defect caught: a window longer than four days read in five-minute
  // periods, past the 1440 datapoints CloudWatch returns, so the read fails;
  // or a short one read hourly, taking in failures from before the run.
  it('reads the failed count hourly beyond four days, and in five minutes within them', () => {
    const at = (msAgo: number) => new Date(Date.now() - msAgo);
    const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const periods = (since: Date) => {
      put('aws.log', '');
      const ms = since.getTime() + 60_000;
      actions(SAMPLE_ALARM, history([actionItem({ state: 'ALARM', ms }), actionItem({ state: 'OK', ms: ms + 1_000 })]));
      const r = run(['--target', 'production', '--since', iso(since), '--cycle', SAMPLE_ALARM]);
      expect(r.status, r.out).toBe(0);
      return awsCalls().filter((c) => c.includes('get-metric-statistics')).map((c) => /--period (\d+)/.exec(c)?.[1]);
    };
    expect(periods(at(6 * 86_400_000))).toEqual(['3600']);
    expect(periods(at(3_600_000))).toEqual(['300']);
  });

  it('reads a backup-region alarm in that region', () => {
    actions(SAMPLE_ALARM, JSON.stringify(CAPTURED_ACTIONS));
    const r = run(['--target', 'production', '--since', SINCE, '--cycle', `${SAMPLE_ALARM}@us-west-2`]);
    expect(r.status, r.out).toBe(0);
    // Defect caught: the backup region's alarms read in us-east-1, where they
    // do not exist.
    expect(awsCalls().filter((c) => c.includes(SAMPLE_ALARM)).every((c) => c.includes('--region us-west-2'))).toBe(true);
  });
});

describe('--unexplained judges each change to ALARM against the run windows', () => {
  const ALARM = 'footbag-production-iam-write';
  const START = '2026-12-10T10:00:00Z';
  const FINISH = '2026-12-10T10:20:00Z';
  function judge(changeAts: string[], period = 300, evals = 1, namespace?: string) {
    metricAlarm(ALARM, { period, evals, namespace });
    put(`history-${ALARM}-MetricAlarm-StateUpdate.json`, history([
      ...changeAts.map((at) => stateItem({ alarm: ALARM, state: 'ALARM', at })),
      stateItem({ alarm: ALARM, state: 'OK', at: '2026-12-10T09:00:00.000000-08:00' }),
    ]));
    put('windows', `${START} ${FINISH} p90f\n`);
    return run(['--target', 'production', '--since', '2026-12-10T09:59:00Z',
      '--windows-file', path.join(dir, 'windows'), '--unexplained', ALARM]);
  }

  // Each change is written with the local offset AWS uses, as captured.
  it('passes a change inside a run, and one inside the alarm period after it finished', () => {
    const r = judge(['2026-12-10T02:05:00.120000-08:00', '2026-12-10T02:25:00.000000-08:00']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`${ALARM} went to ALARM at 2026-12-10T10:05:00Z, during p90f`);
    expect(r.out).toContain(`every change of ${ALARM} to ALARM since 2026-12-10T09:59:00Z falls inside a logged run`);
  });

  // Defect caught: a change seconds before the run started (someone else's
  // act) passing as the run's.
  it('refuses a change a second before the run started', () => {
    const r = judge(['2026-12-10T01:59:59.500000-08:00']);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${ALARM} went to ALARM at 2026-12-10T09:59:59Z, outside every run`);
  });

  // Defect caught: the slack after the finish ignored, or applied without
  // bound, so a later unrelated change passes.
  it('closes the window at the finish plus period times evaluation periods', () => {
    expect(judge(['2026-12-10T02:30:00.000000-08:00'], 300, 2).status).toBe(0);
    const late = judge(['2026-12-10T02:30:01.000000-08:00'], 300, 2);
    expect(late.status, late.out).toBe(1);
    expect(late.out).toContain('outside every run');
  });

  // Defect caught: an alarm a logged run tripped reported as unexplained
  // because CloudTrail took minutes to deliver the call to the log group the
  // alarm counts, an error no re-run clears; or the allowance for that left
  // without a bound, so a later unrelated change passes.
  it('allows ten minutes more for an alarm fed by the audit trail, and no longer', () => {
    const trail = 'Footbag/production/Audit';
    const late = judge(['2026-12-10T02:35:00.000000-08:00'], 300, 1, trail);
    expect(late.status, late.out).toBe(0);
    const past = judge(['2026-12-10T02:35:01.000000-08:00'], 300, 1, trail);
    expect(past.status, past.out).toBe(1);
    expect(past.out).toContain(`${ALARM} went to ALARM at 2026-12-10T10:35:01Z, outside every run`);
    // An alarm on any other metric waits for no trail delivery.
    expect(judge(['2026-12-10T02:35:00.000000-08:00'], 300, 1, 'Footbag/production/App').status).toBe(1);
  });

  // Defect caught: a composite alarm's history read as a metric alarm's,
  // which AWS answers with nothing, so its unexplained change reads as quiet.
  it('reads a composite alarm\'s changes under its own type', () => {
    const name = 'footbag-production-audit-composite';
    put(`alarm-${name}.json`, JSON.stringify({ MetricAlarms: [], CompositeAlarms: [{ AlarmName: name }] }));
    put(`history-${name}-CompositeAlarm-StateUpdate.json`, history([stateItem({ alarm: name, state: 'ALARM', at: '2026-12-10T03:00:00.000000-08:00' })]));
    put('windows', `${START} ${FINISH} p90f\n`);
    const r = run(['--target', 'production', '--since', '2026-12-10T09:59:00Z',
      '--windows-file', path.join(dir, 'windows'), '--unexplained', name]);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${name} went to ALARM at 2026-12-10T11:00:00Z, outside every run`);
  });

  it('passes an alarm that never went to ALARM', () => {
    const r = judge([]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`${ALARM} has not gone to ALARM since 2026-12-10T09:59:00Z`);
  });

  it('refuses a windows line that is not two UTC times and a label', () => {
    put('windows', 'p90f 2026-12-10 10:00\n');
    const r = run(['--target', 'production', '--since', SINCE, '--windows-file', path.join(dir, 'windows'), '--unexplained', ALARM]);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain("is not '<start> <finish> <label>' in UTC times");
  });
});

describe('the account-wide alarms the production tree declares', () => {
  const ACCOUNT_WIDE = [
    'footbag-production-iam-write',
    'footbag-production-alerting-disabled',
    'footbag-production-break-glass-host-access',
  ];
  const unexplainedOnStaging = (names: string[]) => {
    put('windows', '2026-12-10T10:00:00Z 2026-12-10T10:20:00Z drill\n');
    return run(['--target', 'staging', '--since', '2026-12-10T09:59:00Z',
      '--windows-file', path.join(dir, 'windows'), '--unexplained', ...names]);
  };

  // Defect caught: a staging drill that trips an alarm watching the whole
  // account refused as another environment's alarm, so what tripped it can
  // never be judged on the staging run that caused it.
  it('judges each of them under staging --unexplained', () => {
    for (const name of ACCOUNT_WIDE) metricAlarm(name);
    const r = unexplainedOnStaging(ACCOUNT_WIDE);
    expect(r.status, r.out).toBe(0);
    for (const name of ACCOUNT_WIDE) {
      expect(r.out, name).toContain(`${name} has not gone to ALARM since 2026-12-10T09:59:00Z`);
    }
  });

  // Defect caught: the exception widened to every production alarm, so a
  // staging run judges production's own alarms.
  it('still refuses any other production alarm under staging --unexplained', () => {
    metricAlarm('footbag-production-5xx-rate');
    const r = unexplainedOnStaging(['footbag-production-iam-write', 'footbag-production-5xx-rate']);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain("'footbag-production-5xx-rate' is not one of staging's alarms");
    expect(awsCalls()).toEqual([]);
  });

  // Defect caught: the exception reaching --cycle, so a staging test raise
  // could be proved against a production alarm.
  it('refuses them under staging --cycle', () => {
    const r = run(['--target', 'staging', '--since', SINCE, '--cycle', 'footbag-production-iam-write']);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain("'footbag-production-iam-write' is not one of staging's alarms");
    expect(awsCalls()).toEqual([]);
  });
});

describe('usage refusals, before anything is read', () => {
  it.each([
    ['another environment\'s alarm', ['--target', 'production', '--since', SINCE, '--cycle', 'footbag-staging-high-cpu']],
    ['a --since that is not UTC', ['--target', 'production', '--since', '2026-11-26 04:29', '--cycle', SAMPLE_ALARM]],
    ['--unexplained without windows', ['--target', 'production', '--since', SINCE, '--unexplained', SAMPLE_ALARM]],
    ['nothing to prove', ['--target', 'production', '--since', SINCE]],
    ['no target', ['--since', SINCE, '--cycle', SAMPLE_ALARM]],
  ])('refuses %s', (_label, args) => {
    // Defect caught: a run aimed at one environment reading the other's
    // alarms, or a malformed time read as the epoch.
    const r = run(args);
    expect(r.status, r.out).toBe(2);
    expect(awsCalls()).toEqual([]);
  });
});
