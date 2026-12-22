/**
 * scripts/prove-audit-alarms.sh: proving that each audit alarm fires on a
 * deliberate trigger and clears, and that every probe it made is removed.
 *
 * Driven through its aws seam against a stub that records every call. Pinned:
 * the refusals before any change (identity, an unexpected retention, a missing
 * alarm, an alarm not reading OK, no typed confirmation), that each alarm is
 * judged from its own history, a firing and then a clear in that order, so one
 * that never fires or is still firing fails the run, and that the probes are
 * removed on a failed run as on a clean one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';


const SCRIPT = join(process.cwd(), 'scripts/prove-audit-alarms.sh');
const ALARMS = [
  'footbag-production-audit-trail-tampered',
  'footbag-production-iam-write',
  'footbag-production-alerting-disabled',
  'footbag-production-kms-key-disabled',
  'footbag-production-backup-protection-changed',
  'footbag-production-backup-access-changed',
];
const WEST_QUEUE_URL = 'https://sqs.us-west-2.amazonaws.com/111122223333/probe';
const WEST_QUEUE_ARN = 'arn:aws:sqs:us-west-2:111122223333:probe';
const WEST_ANALYZER = 'arn:aws:access-analyzer:us-west-2:111122223333:analyzer/w';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'footbag-test-auditalarms-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const log = () => join(dir, 'aws-calls.log');
const calls = () => (existsSync(log()) ? readFileSync(log(), 'utf8') : '');

interface Account {
  retention?: string;
  /** Alarms whose history shows ALARM then OK after the run began. */
  clears?: string[];
  /** Alarms whose history shows ALARM only. */
  firesOnly?: string[];
  /** An alarm's state changes since the run began, oldest first, by alarm name; replaces the two lists above for that alarm. */
  histories?: Record<string, string[]>;
  /** The state an alarm reads, by alarm name; OK when unnamed. */
  alarmStates?: Record<string, string>;
  /** The alarm whose state read is refused. */
  stateReadRefused?: string;
  /** How many of an alarm's first history reads are refused, by alarm name. */
  historyRefusals?: Record<string, number>;
  /** State changes, oldest first, made at a time that a read starting later does not return. */
  earlier?: { at: string; changes: Record<string, string[]> };
  missingAlarm?: string;
  /** Alarms whose actions lack the keyless topic. */
  keylessMissing?: string[];
  analyzerFinds?: boolean;
  /** Whether the us-west-2 analyzer reports the us-west-2 queue. */
  westAnalyzerFinds?: boolean;
  /** The us-west-2 analyzer reports the queue only from this poll onward. */
  westFindsOnPoll?: number;
  /** No active account analyzer in us-west-2. */
  noWestAnalyzer?: boolean;
  /** The media backup bucket's versioning status. */
  versioning?: string;
  /** The media backup bucket's public access block, as the CLI's text output lists it. */
  blocks?: string;
  mfaMatches?: string;
  /**
   * Each alarm topic's email subscriptions, by topic name: 'confirmed' or
   * 'pending'. Every topic also carries a queue subscription, which the
   * script must not count as a mailbox.
   */
  emails?: Record<string, ('confirmed' | 'pending')[]>;
  /** A finding rule's Invocations and FailedInvocations sums, by rule name. */
  invocations?: Record<string, number>;
  failedInvocations?: Record<string, number>;
  /** A topic's NumberOfNotificationsFailed sum, by topic name. */
  topicFailed?: Record<string, number>;
  /** No GuardDuty detector in us-west-2. */
  noWestDetector?: boolean;
  /** The probe key's alias fails, so the run ends with the key created but not yet disabled. */
  kmsAliasFails?: boolean;
  /** Cleanup's disable and schedule-deletion calls fail. */
  kmsCleanupFails?: boolean;
  /** Cleanup's delete of the probe key's alias fails. */
  kmsDeleteAliasFails?: boolean;
  /** The probe key's state as describe-key reads it. */
  keyState?: string;
  /** What the backup-protection pattern answers for an object-lock change. */
  lockMatches?: string;
  /** What the host-snapshot pattern answers for a Lightsail DeleteInstanceSnapshot. */
  hostSnapshotMatches?: string;
}

const FINDING_RULES = ['staging', 'production'].flatMap((env) => [
  `footbag-${env}-guardduty-findings`,
  `footbag-${env}-access-analyzer-findings`,
  `footbag-${env}-access-analyzer-findings-usw2`,
  `footbag-${env}-guardduty-findings-usw2`,
]);
const TOPICS = ['staging', 'production'].flatMap((env) => [`footbag-${env}-alarms`, `footbag-${env}-alarms-usw2`]);

// The summaries CloudWatch records for a state change, as captured in
// alarmHistorySamples.ts; the insufficient-data ones are SYNTHETIC, made from
// those by changing only the state named.
const OK_TO_ALARM = 'Alarm updated from OK to ALARM';
const ALARM_TO_OK = 'Alarm updated from ALARM to OK';
const ALARM_TO_INSUFFICIENT = 'Alarm updated from ALARM to INSUFFICIENT_DATA';
const INSUFFICIENT_TO_OK = 'Alarm updated from INSUFFICIENT_DATA to OK';

function awsStub(a: Account): string {
  const clears = a.clears ?? ALARMS;
  const firesOnly = a.firesOnly ?? [];
  const histories: Record<string, string[]> = {
    ...Object.fromEntries(firesOnly.map((n) => [n, [OK_TO_ALARM]])),
    ...Object.fromEntries(clears.map((n) => [n, [OK_TO_ALARM, ALARM_TO_OK]])),
    ...a.histories,
  };
  // One line of tab-separated summaries, as the CLI's text output lists them:
  // newest first unless oldest first is asked for, the order AWS's own example
  // and the captured sample show.
  const answer = (changes: string[]) => [
    `if [[ "$*" == *"--scan-by TimestampAscending"* ]]; then echo "${changes.join('\t')}";`,
    `else echo "${[...changes].reverse().join('\t')}"; fi; exit 0`,
  ].join(' ');
  // Each topic's subscriptions as AWS lists them, a queue beside the mailbox.
  for (const topic of TOPICS) {
    const region = topic.endsWith('-usw2') ? 'us-west-2' : 'us-east-1';
    const arn = `arn:aws:sns:${region}:111122223333:${topic}`;
    const subs = [
      { TopicArn: arn, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:111122223333:feed', SubscriptionArn: `${arn}:feed` },
      ...(a.emails?.[topic] ?? ['confirmed']).map((s, i) => ({
        TopicArn: arn, Protocol: 'email', Endpoint: `alarms${i}@example.test`,
        SubscriptionArn: s === 'pending' ? 'PendingConfirmation' : `${arn}:mail${i}`,
      })),
    ];
    writeFileSync(join(dir, `subs-${topic}.json`), JSON.stringify(subs));
  }
  const sum = (n: number) => JSON.stringify(JSON.stringify({ Datapoints: [{ Sum: 0 }, { Sum: n }] }));
  const metricCases = [
    ...FINDING_RULES.map((r) => `    [[ "$m $d" == "Invocations Name=RuleName,Value=${r}" ]] && { echo ${sum(a.invocations?.[r] ?? 1)}; exit 0; }`),
    ...FINDING_RULES.map((r) => `    [[ "$m $d" == "FailedInvocations Name=RuleName,Value=${r}" ]] && { echo ${sum(a.failedInvocations?.[r] ?? 0)}; exit 0; }`),
    ...TOPICS.map((t) => `    [[ "$m $d" == "NumberOfNotificationsFailed Name=TopicName,Value=${t}" ]] && { echo ${sum(a.topicFailed?.[t] ?? 0)}; exit 0; }`),
  ];
  const path = join(dir, 'aws-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(log())}`,
      'name=""; prev=""; west=0',
      'for x in "$@"; do [[ "$prev" == "--alarm-name" || "$prev" == "--alarm-names" ]] && name="$x"; [[ "$prev" == "--region" && "$x" == "us-west-2" ]] && west=1; prev="$x"; done',
      'case "$1 $2" in',
      `  "logs describe-log-groups") echo ${JSON.stringify(a.retention ?? '90')} ;;`,
      `  "s3api get-bucket-versioning") echo ${JSON.stringify(a.versioning ?? 'Enabled')} ;;`,
      `  "s3api get-public-access-block") printf '%b\\n' ${JSON.stringify(a.blocks ?? 'True\tTrue\tTrue\tTrue')} ;;`,
      '  "cloudwatch describe-alarms")',
      // The keyless-topic read asks for the alarm's actions; the state read for
      // its state; the presence read for a count.
      '    if [[ " $* " == *StateValue* ]]; then',
      `      touch ${JSON.stringify(join(dir, 'states-read'))}`,
      `      [[ "$name" == ${JSON.stringify(a.stateReadRefused ?? '')} ]] && { echo "An error occurred (AccessDenied) when calling the DescribeAlarms operation" >&2; exit 254; }`,
      ...Object.entries(a.alarmStates ?? {}).map(([n, s]) => `      [[ "$name" == ${JSON.stringify(n)} ]] && { echo ${s}; exit 0; }`),
      '      echo OK; exit 0; fi',
      '    if [[ " $* " == *AlarmActions* ]]; then',
      '      printf "arn:aws:sns:us-east-1:111122223333:footbag-production-alarms-critical"',
      `      [[ " ${(a.keylessMissing ?? []).join(' ')} " == *" $name "* ]] || printf "\\tarn:aws:sns:us-east-1:111122223333:footbag-production-alarms-keyless"`,
      '      printf "\\n"',
      `    else [[ "$name" == ${JSON.stringify(a.missingAlarm ?? '')} ]] && echo 0 || echo 1; fi ;;`,
      '  "logs describe-metric-filters")',
      '    [[ "$*" == *footbag-production-backup-protection-changed* ]] && { echo "{ ($.eventName = \\"PutBucketObjectLockConfiguration\\") }"; exit 0; }',
      '    [[ "$*" == *footbag-production-host-snapshot-removed* ]] && { echo "{ ($.eventSource = \\"lightsail.amazonaws.com\\") }"; exit 0; }',
      '    echo "{ ($.eventName = \\"ConsoleLogin\\") }" ;;',
      '  "logs test-metric-filter")',
      `    [[ "$*" == *PutBucketObjectLockConfiguration* ]] && { echo ${JSON.stringify(a.lockMatches ?? '1')}; exit 0; }`,
      `    [[ "$*" == *DeleteInstanceSnapshot* ]] && { echo ${JSON.stringify(a.hostSnapshotMatches ?? '1')}; exit 0; }`,
      '    [[ "$*" == *lightsail.amazonaws.com* ]] && { echo 1; exit 0; }',
      `    echo ${JSON.stringify(a.mfaMatches ?? '1')} ;;`,
      '  "iam create-policy") echo arn:aws:iam::111122223333:policy/probe ;;',
      '  "kms create-key") echo 1234abcd-key ;;',
      ...(a.kmsAliasFails
        ? ['  "kms create-alias") echo "An error occurred (LimitExceededException) when calling the CreateAlias operation" >&2; exit 254 ;;']
        : []),
      ...(a.kmsCleanupFails
        ? ['  "kms disable-key"|"kms schedule-key-deletion") echo "An error occurred (AccessDeniedException) when calling the $2 operation" >&2; exit 254 ;;']
        : []),
      ...(a.kmsDeleteAliasFails
        ? ['  "kms delete-alias") echo "An error occurred (AccessDeniedException) when calling the DeleteAlias operation" >&2; exit 254 ;;']
        : []),
      `  "kms describe-key") echo ${JSON.stringify(a.keyState ?? 'PendingDeletion')} ;;`,
      `  "sqs create-queue") (( west )) && echo ${WEST_QUEUE_URL} || echo https://sqs.us-east-1.amazonaws.com/111122223333/probe ;;`,
      // The ARN is answered only for the queue the region holds, so a us-west-2
      // queue read without its region is refused as AWS would refuse it.
      '  "sqs get-queue-attributes")',
      `    [[ "$*" == *${WEST_QUEUE_URL}* ]] && { (( west )) && echo ${WEST_QUEUE_ARN} || exit 254; exit 0; }`,
      '    echo arn:aws:sqs:us-east-1:111122223333:probe ;;',
      `  "guardduty list-detectors") (( west )) && echo ${a.noWestDetector ? 'None' : 'dw456'} || echo d0123 ;;`,
      `  "accessanalyzer list-analyzers") (( west )) && echo ${a.noWestAnalyzer ? 'None' : WEST_ANALYZER} || echo arn:aws:access-analyzer:us-east-1:111122223333:analyzer/a ;;`,
      '  "accessanalyzer list-findings")',
      ...(a.westFindsOnPoll
        ? [
          `    polls=${JSON.stringify(join(dir, 'west-polls'))}`,
          '    if (( west )); then n=$(( $(cat "$polls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$polls";',
          `      (( n >= ${a.westFindsOnPoll} )) && echo 1 || echo 0; exit 0; fi`,
        ]
        : []),
      `    if (( west )); then [[ "$*" == *${WEST_ANALYZER}* && "$*" == *${WEST_QUEUE_ARN}* ]] && echo ${a.westAnalyzerFinds === false ? 0 : 1} || echo 0; exit 0; fi`,
      `    echo ${a.analyzerFinds === false ? 0 : 1} ;;`,
      // A topic's subscriptions are answered only in its own region, as AWS
      // answers them.
      '  "sns list-subscriptions")',
      `    for t in ${TOPICS.join(' ')}; do`,
      `      if [[ "$*" == *":$t'"* ]]; then`,
      '        if [[ "$t" == *-usw2 ]] && (( ! west )); then echo "[]"; exit 0; fi',
      '        if [[ "$t" != *-usw2 ]] && (( west )); then echo "[]"; exit 0; fi',
      `        cat ${JSON.stringify(dir)}/subs-$t.json; exit 0`,
      '      fi',
      '    done',
      '    echo "[]" ;;',
      '  "cloudwatch get-metric-statistics")',
      '    m=""; d=""; prev=""; for x in "$@"; do [[ "$prev" == --metric-name ]] && m="$x"; [[ "$prev" == --dimensions ]] && d="$x"; prev="$x"; done',
      '    [[ "$d" == *-usw2 ]] && (( ! west )) && { echo \'{"Datapoints":[]}\'; exit 0; }',
      ...metricCases,
      '    echo \'{"Datapoints":[]}\' ;;',
      '  "cloudwatch describe-alarm-history")',
      '    since=""; prev=""; for x in "$@"; do [[ "$prev" == --start-date ]] && since="$x"; prev="$x"; done',
      ...Object.entries(a.historyRefusals ?? {}).map(([n, times]) => [
        `    if [[ "$name" == ${JSON.stringify(n)} ]]; then reads=${JSON.stringify(join(dir, 'history-reads'))};`,
        'n=$(( $(cat "$reads" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$reads";',
        `(( n <= ${times} )) && { echo "An error occurred (Throttling) when calling the DescribeAlarmHistory operation" >&2; exit 254; }; fi`,
      ].join(' ')),
      ...Object.entries(a.earlier?.changes ?? {}).map(([n, c]) => `    [[ "$name" == ${JSON.stringify(n)} && ! "$since" > ${JSON.stringify(a.earlier?.at)} ]] && { ${answer(c)}; }`),
      ...Object.entries(histories).map(([n, c]) => `    [[ "$name" == ${JSON.stringify(n)} ]] && { ${answer(c)}; }`),
      '    echo "" ;;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

function run(args: string[], a: Account = {}, arn?: string, waitMinutes = '0', extraEnv: NodeJS.ProcessEnv = {}) {
  const env = {
    ...process.env,
    ...extraEnv,
    ...awsIdentityStubEnv(dir, arn ? { arn } : {}),
    PROVE_AUDIT_ALARMS_AWS_BIN: awsStub(a),
    PROVE_AUDIT_ALARMS_POLL_SECONDS: '0',
    PROVE_AUDIT_ALARMS_WAIT_MINUTES: waitMinutes,
  };
  // A real run refuses --yes, so a case that drives the change types APPLY at a
  // terminal instead; the terminal shows both streams as one.
  if (args.includes('--yes') && !args.includes('--dry-run')) {
    const word = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const command = ['bash', SCRIPT, ...args.filter((x) => x !== '--yes')].map(word).join(' ');
    const t = spawnAtTerminal(command, { typed: ['APPLY\n'], env });
    const out = (t.stdout ?? '').replace(/\r\n/g, '\n');
    return { status: t.status ?? -1, stdout: out, stderr: out };
  }
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    input: '',
    env,
    ...SPAWN_GUARD,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** At a terminal, typing APPLY (unless --yes is given) and then each answer in turn; an answer of two lines leaves its second waiting ahead of the next question. */
function runAtTerminal(answers: string[], a: Account = {}, args: string[] = []) {
  const inner = `bash ${JSON.stringify(SCRIPT)} ${args.join(' ')} </dev/null; echo "EXIT=$?"`;
  const typed = args.includes('--yes') ? answers : ['APPLY', ...answers];
  const r = spawnAtTerminal(inner, {
    typed: typed.map((x) => `${x}\n`),
    env: {
      ...process.env,
      ...awsIdentityStubEnv(dir),
      PROVE_AUDIT_ALARMS_AWS_BIN: awsStub(a),
      PROVE_AUDIT_ALARMS_POLL_SECONDS: '0',
      PROVE_AUDIT_ALARMS_WAIT_MINUTES: '0',
    },
  });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  // Matched rather than split on lines: the terminal echoes the typed answers,
  // so several prompts can land on one line of the transcript.
  const questions = [...out.matchAll(/Did an email for [^?]*? reach the [^?]*?\? \(yes\/no\):/g)].map((m) => m[0]);
  return { status: m ? Number(m[1]) : -1, out, questions };
}

/** Every mutating call the run made, so a refusal can be shown to have changed nothing. */
const mutations = () =>
  calls()
    .split('\n')
    .filter((l) => /^(logs put-|iam create|iam delete|cloudwatch put|cloudwatch delete|kms |sqs create|sqs set|sqs delete|guardduty create|s3api put)/.test(l));

describe('prove-audit-alarms.sh: refusals before any change', () => {
  it('a dry run reads and changes nothing', () => {
    // A dry run that reached the account would be a probe nobody confirmed.
    const r = run(['--dry-run']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Nothing was read, changed or created/);
    expect(calls()).toBe('');
  });

  it('refuses an identity that is not the directly authenticated operator', () => {
    // A run under the job role would be refused partway by IAM, leaving probes.
    const r = run(['--yes'], {}, 'arn:aws:sts::111122223333:assumed-role/FootbagDevTester/s');
    expect(r.status).not.toBe(0);
    expect(mutations()).toEqual([]);
  });

  it('refuses to re-set a trail retention it did not expect, changing nothing', () => {
    // Re-setting to 90 a log group that holds another value would shorten or
    // lengthen the audit record; the run only re-sets the value already there.
    const r = run(['--yes'], { retention: '30' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/reads '30', not 90/);
    expect(mutations()).toEqual([]);
  });

  it('refuses to re-set backup versioning it did not find Enabled, changing nothing', () => {
    // Writing Enabled over a suspended bucket would be a real change to a
    // backup bucket, not a harmless trigger; the run only re-sets what is there.
    const r = run(['--yes'], { versioning: 'Suspended' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/footbag-production-media-dr's versioning reads 'Suspended', not Enabled/);
    expect(mutations()).toEqual([]);
    expect(calls()).toMatch(/s3api get-bucket-versioning --bucket footbag-production-media-dr --region us-west-2/);
  });

  it('refuses to re-set a backup public access block it did not find fully on, changing nothing', () => {
    // Writing all four blocks over a bucket that reads one off would close a
    // gap someone opened, a real change rather than a harmless trigger.
    const r = run(['--yes'], { blocks: 'True\tTrue\tFalse\tTrue' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/footbag-production-media-dr's public access block reads 'True True False True', not all four on/);
    expect(mutations()).toEqual([]);
    expect(calls()).toMatch(/s3api get-public-access-block --bucket footbag-production-media-dr --region us-west-2/);
  });

  it('refuses before any change when an audit alarm has not been applied', () => {
    const r = run(['--yes'], { missingAlarm: 'footbag-production-iam-write' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/footbag-production-iam-write does not exist/);
    expect(mutations()).toEqual([]);
  });

  // Defect caught: the key-disabled or alerting-disabled alarm notifying only
  // topics the application key encrypts, so disabling the key silences the
  // alarm that reports it, and a proof run passing over it.
  it('refuses before any change when the key-disabled or alerting-disabled alarm lacks the keyless topic', () => {
    for (const alarm of ['footbag-production-kms-key-disabled', 'footbag-production-alerting-disabled']) {
      const r = run(['--yes'], { keylessMissing: [alarm] });
      expect(r.status, alarm).not.toBe(0);
      expect(r.stderr, alarm).toMatch(new RegExp(`${alarm} does not also notify footbag-production-alarms-keyless`));
      expect(mutations(), alarm).toEqual([]);
    }
  });

  it('refuses before any change while an audit alarm does not read OK', () => {
    // Defect caught: an alarm already firing, as one is after an apply or an
    // earlier run, triggered anyway, so nothing the run sees afterwards shows
    // that the trigger raised it. The last alarm is the one not at rest, so a
    // check that stops short of the whole list shows.
    const alarm = 'footbag-production-backup-access-changed';
    for (const state of ['ALARM', 'INSUFFICIENT_DATA']) {
      const r = run(['--yes'], { alarmStates: { [alarm]: state } });
      expect(r.status, state).toBe(1);
      expect(r.stderr, state).toContain(`${alarm} reads '${state}', not OK`);
      expect(mutations(), state).toEqual([]);
    }
  });

  it('refuses before any change when an audit alarm\'s state cannot be read, with the tool\'s message', () => {
    // Defect caught: a refused read passing for an alarm at rest, or reported
    // as a state the alarm is in.
    const alarm = 'footbag-production-iam-write';
    const r = run(['--yes'], { stateReadRefused: alarm });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`could not read alarm ${alarm}'s state: [^\\n]*AccessDenied`));
    expect(mutations()).toEqual([]);
  });

  it('makes no change without a typed confirmation and no terminal', () => {
    // A probe run started by a script or an agent with nobody watching must stop.
    const r = run([]);
    expect(r.status).not.toBe(0);
    expect(mutations()).toEqual([]);
  });
});

describe('prove-audit-alarms.sh: judging the outcome', () => {
  it('proves every alarm that fired and cleared, and removes every probe', () => {
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    for (const a of ALARMS) expect(r.stdout + r.stderr).toContain(`${a} fired on its trigger and cleared`);
    // Delivery is read from AWS, so nothing is left unproved for want of a
    // person to ask.
    expect(r.stdout + r.stderr).not.toMatch(/not asked|Not proven/);
    const c = calls();
    expect(c).toMatch(/iam delete-policy/);
    expect(c).toMatch(/sqs delete-queue/);
    expect(c).toMatch(/kms schedule-key-deletion --key-id 1234abcd-key --pending-window-in-days 7/);
    expect(c).toMatch(/logs put-retention-policy --log-group-name \/footbag\/production\/cloudtrail --retention-in-days 90/);
    // The backup-protection trigger re-sets the value it read, in the bucket's own region.
    expect(c).toMatch(/s3api put-bucket-versioning --bucket footbag-production-media-dr --region us-west-2 --versioning-configuration Status=Enabled/);
    // The backup-access trigger re-sets the four blocks it read, in the same region.
    expect(c).toMatch(/s3api put-public-access-block --bucket footbag-production-media-dr --region us-west-2 --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true/);
  });

  it('raises and removes a public queue in us-west-2, judged by that region\'s analyzer', () => {
    // The us-west-2 analyzer sees only its own region and publishes only to
    // its event bus there, so a run probing us-east-1 alone proves nothing
    // about the backup region's finding route. Both queues must go afterwards.
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain('the us-west-2 Access Analyzer reported the public probe queue there');
    const c = calls();
    expect(c).toMatch(/sqs create-queue --queue-name footbag-staging-probe-\d+ --region us-west-2/);
    expect(c).toContain(`sqs set-queue-attributes --queue-url ${WEST_QUEUE_URL} --region us-west-2`);
    expect(c).toContain(`sqs delete-queue --queue-url ${WEST_QUEUE_URL} --region us-west-2`);
    expect(c).toMatch(/sqs delete-queue --queue-url https:\/\/sqs\.us-east-1\./);
  });

  it('fails when the us-west-2 analyzer never reports its queue, though us-east-1\'s does', () => {
    // A finding route in one region must not stand in for the other's.
    const r = run(['--yes'], { westAnalyzerFinds: false });
    expect(r.status).not.toBe(0);
    const out = r.stdout + r.stderr;
    expect(out).toMatch(/the us-west-2 Access Analyzer did not report the public probe queue there/);
    expect(out).toContain('Access Analyzer reported the public probe queue');
    expect(calls()).toContain(`sqs delete-queue --queue-url ${WEST_QUEUE_URL} --region us-west-2`);
  });

  it('keeps waiting for a us-west-2 finding that arrives after the rest', () => {
    // Defect caught: the wait ending once us-east-1's outcomes are in, which
    // fails a healthy backup-region route whose finding is a poll behind.
    // The wait is a minute, well above the second poll this needs, so the
    // run's own clock never decides the verdict.
    const r = run(['--yes'], { westFindsOnPoll: 2 }, undefined, '1');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain('the us-west-2 Access Analyzer reported the public probe queue there');
  });

  it('fails when us-west-2 has no active analyzer to report anything', () => {
    // Without the analyzer the backup region's buckets are never analysed.
    const r = run(['--yes'], { noWestAnalyzer: true });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/no active account analyzer in us-west-2/);
  });

  it('fails a run where an alarm never fired or never cleared, and still removes the probes', () => {
    // An alarm that never fires is the defect this run exists to find; the
    // probes must still go, or the failed proof leaves a public queue behind.
    const r = run(['--yes'], {
      clears: ALARMS.slice(2),
      firesOnly: ['footbag-production-iam-write'],
    });
    expect(r.status).not.toBe(0);
    const out = r.stdout + r.stderr;
    expect(out).toMatch(/footbag-production-audit-trail-tampered did not fire/);
    expect(out).toMatch(/footbag-production-iam-write fired but did not clear/);
    expect(calls()).toMatch(/sqs delete-queue/);
  });

  it('fails an alarm whose only clear came before its firing, as still firing', () => {
    // Defect caught: a clear left over from an earlier firing counted as this
    // one's, so an alarm still firing is reported as fired and cleared.
    const r = run(['--yes'], {
      histories: Object.fromEntries(ALARMS.map((n) => [n, [ALARM_TO_OK, OK_TO_ALARM]])),
    });
    expect(r.status).toBe(1);
    const out = r.stdout + r.stderr;
    for (const a of ALARMS) {
      expect(out).toContain(`${a} fired but did not clear`);
      expect(out).not.toContain(`${a} fired on its trigger and cleared`);
    }
  });

  it('proves an alarm that cleared after firing, by way of insufficient data or before a second firing', () => {
    // Defect caught: a healthy alarm failed because it returned to OK through
    // insufficient data, or because it fired again after its clear.
    const r = run(['--yes'], {
      histories: {
        [ALARMS[0]]: [OK_TO_ALARM, ALARM_TO_INSUFFICIENT, INSUFFICIENT_TO_OK],
        [ALARMS[1]]: [OK_TO_ALARM, ALARM_TO_OK, OK_TO_ALARM],
      },
    });
    expect(r.status, r.stderr).toBe(0);
    for (const a of ALARMS) expect(r.stdout + r.stderr).toContain(`${a} fired on its trigger and cleared`);
  });

  it('does not count insufficient data after a firing as the clear', () => {
    // Defect caught: an alarm that lost its data after firing reported as
    // cleared, though it never read OK again.
    const r = run(['--yes'], { histories: { [ALARMS[0]]: [OK_TO_ALARM, ALARM_TO_INSUFFICIENT] } });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(`${ALARMS[0]} fired but did not clear`);
  });

  it('does not count a firing that came and went before the first trigger', () => {
    // Defect caught: an alarm something else raised while the confirmation
    // waited for its answer, clear again by the time it was typed, counted as
    // raised by the trigger. The clock reads an hour ago until the alarms'
    // states are read, and the real time after.
    const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
    const now = Date.now();
    const bin = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(
      join(bin, 'date'),
      [
        '#!/usr/bin/env bash',
        `[[ "$*" == "-u +%Y-%m-%dT%H:%M:%SZ" && ! -e ${JSON.stringify(join(dir, 'states-read'))} ]] && { echo ${iso(now - 3_600_000)}; exit 0; }`,
        'PATH=/usr/bin:/bin exec date "$@"',
      ].join('\n'),
    );
    chmodSync(join(bin, 'date'), 0o755);
    const r = run(
      ['--yes'],
      {
        clears: ALARMS.slice(1),
        earlier: { at: iso(now - 1_800_000), changes: { [ALARMS[0]]: [OK_TO_ALARM, ALARM_TO_OK] } },
      },
      undefined,
      '0',
      { PATH: `${bin}:${process.env.PATH}` },
    );
    expect(r.status).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toContain(`${ALARMS[0]} did not fire`);
    expect(out).toContain(`${ALARMS[1]} fired on its trigger and cleared`);
  });

  it('reports a history it could not read as unread, with the tool\'s message, never as an alarm that did not fire', () => {
    // Defect caught: a refused read sending the operator after a broken alarm.
    const r = run(['--yes'], { historyRefusals: { [ALARMS[0]]: 1_000_000 } });
    expect(r.status).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toMatch(new RegExp(`could not read alarm ${ALARMS[0]}'s history: [^\\n]*Throttling`));
    expect(out).not.toContain(`${ALARMS[0]} did not fire`);
  });

  it('proves an alarm whose history read was refused once and then answered', () => {
    // Defect caught: one throttled read in a long wait failing a healthy run.
    // The wait is a minute, well above the second poll this needs, so the
    // run's own clock never decides the verdict.
    const r = run(['--yes'], { historyRefusals: { [ALARMS[0]]: 1 } }, undefined, '1');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain(`${ALARMS[0]} fired on its trigger and cleared`);
  });

  it('fails when Access Analyzer never reports the public queue', () => {
    const r = run(['--yes'], { analyzerFinds: false });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/Access Analyzer did not report the public probe queue/);
  });

  // Both environments' alarm topics carry the finding rules, so each finding
  // must reach both; a run that reads only staging's route can pass while
  // production's delivers nothing.
  it('proves every finding rule delivered to its topic in both environments and both regions', () => {
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const out = r.stdout + r.stderr;
    for (const rule of FINDING_RULES) {
      expect(out).toContain(`${rule} delivered 1 finding(s) to its topic since the run began, none failed`);
    }
    // Defect caught: the us-west-2 rule's metrics read in us-east-1, where the
    // rule does not exist and reads as nothing.
    const westReads = calls().split('\n').filter((l) => l.includes('get-metric-statistics') && l.includes('-usw2'));
    expect(westReads.length).toBeGreaterThan(0);
    for (const l of westReads) expect(l).toContain('--region us-west-2');
  });

  // Defect caught: a rule that matched no finding, or whose delivery to the
  // topic failed, passing because the alarms themselves cleared.
  it('fails a rule that delivered nothing, or whose delivery failed', () => {
    const none = run(['--yes'], { invocations: { 'footbag-production-access-analyzer-findings-usw2': 0 } });
    expect(none.status).not.toBe(0);
    expect(none.stdout + none.stderr).toContain('footbag-production-access-analyzer-findings-usw2 delivered no finding since the run began');
    const failed = run(['--yes'], { failedInvocations: { 'footbag-staging-guardduty-findings': 2 } });
    expect(failed.status).not.toBe(0);
    expect(failed.stdout + failed.stderr).toContain('footbag-staging-guardduty-findings reports 2 failed invocation(s) since the run began');
  });

  // Defect caught: a topic that failed to deliver a notice, email included,
  // passing because the rule handed it the finding.
  it('fails a topic that counted a failed notification', () => {
    const r = run(['--yes'], { topicFailed: { 'footbag-production-alarms': 1 } });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('footbag-production-alarms reports 1 failed notification(s) since the run began');
  });

  // Defect caught: a mailbox whose subscription was never confirmed, which
  // received none of these notices, passing; or a topic with no mailbox at
  // all, whose notices reach no one.
  it('fails a topic whose email subscription is pending, or that has none', () => {
    const pending = run(['--yes'], { emails: { 'footbag-staging-alarms-usw2': ['confirmed', 'pending'] } });
    expect(pending.status).not.toBe(0);
    expect(pending.stdout + pending.stderr).toContain('footbag-staging-alarms-usw2 has an email subscription still pending confirmation');
    const none = run(['--yes'], { emails: { 'footbag-production-alarms': [] } });
    expect(none.status).not.toBe(0);
    expect(none.stdout + none.stderr).toMatch(/footbag-production-alarms has no email subscription/);
  });

  it('fails when the MFA pattern does not match a sign-in without MFA', () => {
    // A pattern that matches nothing reads exactly like a quiet account.
    const r = run(['--yes'], { mfaMatches: '0' });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/matched 0 of one captured sign-in without MFA/);
  });

  it('asks the us-west-2 GuardDuty detector for its own sample finding and judges that route', () => {
    // Defect caught: the backup region's GuardDuty route never exercised, so
    // a us-west-2 finding rule that delivers nothing passes the proof.
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const samples = calls().split('\n').filter((l) => l.startsWith('guardduty create-sample-findings'));
    expect(samples.some((l) => l.includes('--detector-id dw456') && l.includes('--region us-west-2'))).toBe(true);
    expect(samples.some((l) => l.includes('--detector-id d0123') && !l.includes('--region'))).toBe(true);
    expect(r.stdout + r.stderr).toContain('footbag-production-guardduty-findings-usw2 delivered 1 finding(s) to its topic');
  });

  it('fails when us-west-2 has no GuardDuty detector, and still removes the probes', () => {
    // Defect caught: a missing backup-region detector read as a quiet region.
    const r = run(['--yes'], { noWestDetector: true });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/no GuardDuty detector in us-west-2/);
    expect(calls()).toContain(`sqs delete-queue --queue-url ${WEST_QUEUE_URL} --region us-west-2`);
  });

  it('names a probe key left enabled for removal by hand, rather than claiming it is pending deletion', () => {
    // Defect caught: the closing report saying the probe key is disabled and
    // pending deletion when cleanup could not do either, so an enabled probe
    // key is left in the account with nobody told.
    const r = run(['--yes'], { kmsAliasFails: true, kmsCleanupFails: true, keyState: 'Enabled' });
    expect(r.status).not.toBe(0);
    const out = r.stdout + r.stderr;
    expect(out).not.toMatch(/1234abcd-key is disabled and pending deletion/);
    expect(out).toMatch(/1234abcd-key reads 'Enabled'[^\n]*by hand/);
    expect(out).toContain('AccessDeniedException');
    expect(calls()).toMatch(/kms describe-key --key-id 1234abcd-key/);
  });

  it('reports a probe key that reads pending deletion as left for AWS to remove', () => {
    // Defect caught: the key-state read judging a healthy cleanup as failed.
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/1234abcd-key is disabled and pending deletion/);
  });

  it('deletes the probe key alias it created, and names one it could not delete with the tool\'s message', () => {
    // Defect caught: the probe key's alias staying in the account after every
    // run, pointing at a key pending deletion, though the run claims to leave
    // no probe behind; or a failed delete of it passing unreported.
    const ok = run(['--yes']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(calls()).toMatch(/^kms delete-alias --alias-name alias\/footbag-staging-probe-\d+$/m);
    const failed = run(['--yes'], { kmsDeleteAliasFails: true });
    expect(failed.status).not.toBe(0);
    const out = failed.stdout + failed.stderr;
    expect(out).toMatch(/alias\/footbag-staging-probe-\d+[^\n]*AccessDeniedException[^\n]*by hand/);
  });

  it('deletes no alias when the run never created one', () => {
    // Defect caught: cleanup deleting an alias of the same name this run did
    // not make, so a failed alias step removes something it does not own.
    const r = run(['--yes'], { kmsAliasFails: true });
    expect(r.status).not.toBe(0);
    expect(calls()).toMatch(/^kms create-alias /m);
    expect(calls()).not.toMatch(/^kms delete-alias /m);
  });

  it('tests the backup-protection pattern against an object-lock change, read-only, and fails a miss', () => {
    // Defect caught: an object-lock change on a backup bucket matching nothing
    // in the alarm's pattern, so removing the lock that keeps the history
    // fires no alarm while every other trigger proves green.
    const ok = run(['--yes']);
    expect(ok.status, ok.stderr).toBe(0);
    const lockTests = calls().split('\n').filter((l) => l.startsWith('logs test-metric-filter') && l.includes('PutBucketObjectLockConfiguration'));
    expect(lockTests).toHaveLength(1);
    expect(lockTests[0]).toContain('s3.amazonaws.com');
    expect(calls()).toMatch(/logs describe-metric-filters --log-group-name \/footbag\/production\/cloudtrail --filter-name-prefix footbag-production-backup-protection-changed/);
    const miss = run(['--yes'], { lockMatches: '0' });
    expect(miss.status).not.toBe(0);
    expect(miss.stdout + miss.stderr).toMatch(/backup-protection pattern matched 0 of one captured object-lock change/);
  });

  it('tests the host-snapshot pattern against each Lightsail call it watches, read-only, and fails a miss', () => {
    // Defect caught: a host's snapshots switched off or deleted matching
    // nothing in the alarm's pattern, so a recovery path disappears with no
    // alarm while every other proof reads green.
    const ok = run(['--yes']);
    expect(ok.status, ok.stderr).toBe(0);
    const tests = calls().split('\n').filter((l) => l.startsWith('logs test-metric-filter') && l.includes('lightsail.amazonaws.com'));
    for (const name of ['DisableAddOn', 'DeleteAutoSnapshot', 'DeleteInstanceSnapshot', 'DeleteInstance']) {
      expect(tests.filter((l) => l.includes(`"eventName":"${name}"`)), name).toHaveLength(1);
    }
    expect(calls()).toMatch(/logs describe-metric-filters --log-group-name \/footbag\/production\/cloudtrail --filter-name-prefix footbag-production-host-snapshot-removed/);
    // Nothing in Lightsail is called: the proof never removes a snapshot.
    expect(calls()).not.toMatch(/^lightsail /m);
    const miss = run(['--yes'], { hostSnapshotMatches: '0' });
    expect(miss.status).not.toBe(0);
    expect(miss.stdout + miss.stderr).toMatch(/host-snapshot pattern matched 0 of one Lightsail DeleteInstanceSnapshot call/);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('prove-audit-alarms.sh: delivery is read, never asked', () => {
  it('asks nothing after the typed APPLY, even at a terminal, and prints no mailbox', () => {
    // Defect caught: the run still stopping for the operator to judge mail;
    // and the mailbox, which is vault-governed, reaching the terminal log.
    const r = runAtTerminal([]);
    expect(r.status, r.out).toBe(0);
    expect(r.questions).toHaveLength(0);
    expect(r.out).not.toMatch(/\(yes\/no\)|@example\.test/);
  });
});
