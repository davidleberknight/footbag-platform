/**
 * scripts/activate-notification-feeds.sh -- bringing the bounce, complaint and
 * alarm queues up on one environment.
 *
 * A real run applies Terraform, writes a deployed host and deploys to it, none
 * of which CI can exercise. What is pinned here is everything that decides
 * whether the run is safe before any of that happens: the argument refusals, the
 * order the plan states, the refusal to write a values file git can pick up, the
 * surgical rewrite of a single flag, and the appending of that flag to an
 * environment that has never carried it.
 *
 * The last of those is the one worth stating plainly. This flag is new to an
 * environment the first time the feeds are brought up on it, so a script that
 * errored on a missing line would send the operator back to hand-editing the
 * values file, which is the manual step it exists to remove.
 *
 * Synthetic mode rewrites a local file and stops before Terraform, the host
 * write and the deploy.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPT = join(process.cwd(), 'scripts/activate-notification-feeds.sh');

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], input = ''): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input,
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

let tmpDir: string;
let fileCounter = 0;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'footbag-test-feeds-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeTfvars(lines: string[]): string {
  fileCounter += 1;
  const p = join(tmpDir, `vars-${fileCounter}.tfvars`);
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

const OFF_TFVARS = [
  'environment        = "staging"',
  'operator_cidrs     = ["203.0.113.7/32"]',
  'enable_feed_queues = false',
];

const PROD_TFVARS = [
  'environment        = "production"',
  'operator_cidrs     = ["203.0.113.7/32"]',
  'enable_feed_queues = false',
];

/** A values file from an environment that has never carried the flag. */
const ABSENT_TFVARS = [
  'environment    = "staging"',
  'operator_cidrs = ["203.0.113.7/32"]',
];

function dryRun(args: string[], tfvarsLines: string[] = OFF_TFVARS): RunResult {
  return run([...args, '--tfvars', writeTfvars(tfvarsLines), '--dry-run']);
}

describe('activate-notification-feeds.sh — argument validation', () => {
  it('names no default environment, because which one is exactly the decision to make', () => {
    const res = run(['--status']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--target is required/);
  });

  it('rejects an environment that is neither staging nor production', () => {
    const res = run(['--target', 'dev', '--status']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--target must be 'staging' or 'production'/);
  });

  it('requires either a status read or a state to move to', () => {
    const res = run(['--target', 'staging']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/one of --status or --state/);
  });

  it('rejects a state that is neither on nor off', () => {
    const res = run(['--target', 'staging', '--state', 'maybe']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--state takes 'on' or 'off'/);
  });

  it('rejects a resume point outside the step range', () => {
    const res = run(['--target', 'staging', '--state', 'on', '--from-step', '9']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--from-step takes a step number from 1 to 5/);
  });

  it('refuses --yes on production, so a production run always has a person at the terminal', () => {
    // Defect caught: an agent, CI job or scheduled run pipes the production
    // credential with --yes and changes production with nobody at the keyboard.
    const tfvars = writeTfvars(PROD_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = run(['--target', 'production', '--state', 'on', '--tfvars', tfvars, '--yes']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--yes does not carry a production change/);
    expect(readFileSync(tfvars, 'utf-8')).toBe(before);
    // The same production run without --yes is not refused by that guard.
    const plain = dryRun(['--target', 'production', '--state', 'on'], PROD_TFVARS);
    expect(plain.stderr).not.toMatch(/--yes does not carry a production change/);
    expect(plain.exitCode).toBe(0);
  });

  it('rejects an unknown argument rather than ignoring it', () => {
    const res = run(['--target', 'staging', '--status', '--bogus']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/unknown argument/);
  });
});

describe('activate-notification-feeds.sh — the plan states the safe order', () => {
  it('puts the apply before the deploy that syncs the URLs, and the deploy before the verify', () => {
    // The apply creates the queues and publishes their URLs; the deploy syncs
    // those URLs onto the host and restarts the worker that polls them. Any
    // other order leaves a step that silently does nothing. No separate host
    // write is named, because a second writer of a published value is a
    // second owner.
    const res = dryRun(['--target', 'staging', '--state', 'on']);
    expect(res.exitCode).toBe(0);
    const applyStep = res.stdout.indexOf('scripts/terraform-apply.sh --target staging');
    const deployStep = res.stdout.indexOf('deploy_to_aws.sh');
    const verifyStep = res.stdout.indexOf('verify-host-env.sh');
    expect(applyStep).toBeGreaterThan(-1);
    expect(applyStep).toBeLessThan(deployStep);
    expect(deployStep).toBeLessThan(verifyStep);
    expect(res.stdout).toMatch(/syncs the URLs/);
    expect(res.stdout).not.toMatch(/set-host-env\.sh/);
  });

  it('says the deploy is code-only, so activation can never replace a database', () => {
    const res = dryRun(['--target', 'staging', '--state', 'on']);
    expect(res.stdout).toMatch(/code-only; never --all-data/);
    expect(res.stdout).not.toMatch(/--from-csv/);
  });

  it('warns that the gap between applying and deploying is a gap, and that nothing is lost in it', () => {
    const res = dryRun(['--target', 'staging', '--state', 'on']);
    expect(res.stdout).toMatch(/collect/i);
    expect(res.stdout).toMatch(/None are lost|nothing is lost/i);
  });

  it('warns that turning the feeds off destroys whatever is still queued', () => {
    const res = dryRun(['--target', 'staging', '--state', 'off']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/REMOVES/);
    expect(res.stdout).toMatch(/destroyed|goes with it/i);
  });
});

describe('activate-notification-feeds.sh — the values file', () => {
  it('rewrites only the feed flag, leaving every other value untouched', () => {
    const tfvars = writeTfvars(OFF_TFVARS);
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tfvars, '--yes']);
    expect(res.exitCode).toBe(0);
    const after = readFileSync(tfvars, 'utf-8');
    expect(after).toMatch(/^enable_feed_queues\s+= true$/m);
    expect(after).toMatch(/^environment\s+= "staging"$/m);
    expect(after).toMatch(/operator_cidrs\s+= \["203\.0\.113\.7\/32"\]/);
  });

  it('adds the flag to an environment that has never carried it', () => {
    // Erroring here would hand the operator back the hand-edit this script
    // exists to replace.
    const tfvars = writeTfvars(ABSENT_TFVARS);
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tfvars, '--yes']);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/^enable_feed_queues = true$/m);
  });

  it('writes nothing when the flag already reads the requested value', () => {
    const tfvars = writeTfvars([...ABSENT_TFVARS, 'enable_feed_queues = true']);
    const before = readFileSync(tfvars, 'utf-8');
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tfvars]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/already true; leaving the file alone/);
    expect(readFileSync(tfvars, 'utf-8')).toBe(before);
  });

  it('leaves the file alone when the rewrite cannot be confirmed', () => {
    // Confirmations are read from the terminal, never from stdin, because stdin
    // carries the operator's credential file. With no terminal and no --yes
    // there is no way to confirm, and the safe answer to that is to change
    // nothing.
    const tfvars = writeTfvars(OFF_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tfvars]);
    expect(res.exitCode).toBe(1);
    expect(readFileSync(tfvars, 'utf-8')).toBe(before);
  });

  it('never lets the credential pipe answer a prompt', () => {
    // The first line of a redirected credential file looks exactly like a typed
    // confirmation would, if a prompt read stdin. It must not be taken as one.
    const tfvars = writeTfvars(OFF_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tfvars], 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(readFileSync(tfvars, 'utf-8')).toBe(before);
  });

  it('turns the feeds back off by the same single-scalar rewrite', () => {
    const tfvars = writeTfvars([...ABSENT_TFVARS, 'enable_feed_queues = true']);
    const res = run(['--target', 'staging', '--state', 'off', '--tfvars', tfvars, '--yes']);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/^enable_feed_queues = false$/m);
  });

  it('refuses a values file this repository does not ignore', () => {
    // The values file carries operator address ranges. Writing one where git can
    // pick it up is how those reach a commit.
    const tracked = join(process.cwd(), 'package.json');
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tracked]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/git does not ignore it/);
  });

  it('refuses a values file that is not there rather than inventing one', () => {
    const res = run([
      '--target', 'staging', '--state', 'on',
      '--tfvars', join(tmpDir, 'no-such-file.tfvars'),
    ]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/does not exist/);
  });
});

describe('activate-notification-feeds.sh — synthetic mode stops before real infrastructure', () => {
  it('runs the values-file rewrite and nothing beyond it', () => {
    const tfvars = writeTfvars(OFF_TFVARS);
    const res = run(['--target', 'staging', '--state', 'on', '--tfvars', tfvars, '--yes']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/stopping before terraform, host-env and deploy/);
    // The steps it would have taken are named, so the preview and the real
    // sequence cannot drift apart unnoticed.
    expect(res.stdout).toMatch(/scripts\/terraform-apply\.sh --target staging/);
    expect(res.stdout).toMatch(/deploy_to_aws\.sh.*syncs the queue URLs/);
    expect(res.stdout).toMatch(/verify-host-env\.sh/);
  });
});

describe('activate-notification-feeds.sh — the apply goes through the shared wrapper', () => {
  // Step 2 creates or removes the queues. Through scripts/terraform-apply.sh the
  // reviewed plan is the applied plan and the instance-delete refusal holds; a
  // bare apply skips both. A failed apply must stop the run with the step to
  // resume from, before the deploy syncs URLs that were never published.
  function runApply(applyExit: number): { args: string[]; res: RunResult } {
    fileCounter += 1;
    const argsFile = join(tmpDir, `apply-args-${fileCounter}.txt`);
    const applyCmd = join(tmpDir, `apply-${fileCounter}.sh`);
    writeFileSync(applyCmd, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${argsFile}\nexit ${applyExit}\n`, { mode: 0o755 });
    const result = spawnSync(
      'bash',
      [SCRIPT, '--target', 'staging', '--state', 'on', '--tfvars', writeTfvars(OFF_TFVARS), '--yes'],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input: '',
        env: { ...process.env, FEEDS_TERRAFORM_APPLY: applyCmd },
        ...SPAWN_GUARD,
      },
    );
    const args = existsSync(argsFile)
      ? readFileSync(argsFile, 'utf-8').split('\n').filter((l) => l.length > 0)
      : [];
    return { args, res: { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' } };
  }

  it('hands the apply to terraform-apply.sh for the same environment', () => {
    const { args, res } = runApply(0);
    expect(res.exitCode).toBe(0);
    expect(args).toEqual(['--target', 'staging']);
    expect(res.stderr).toMatch(/SYNTHETIC: terraform apply command=/);
  });

  it('fails the run, naming the step to resume from, when the apply fails', () => {
    const { res } = runApply(1);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toMatch(/Resume with --from-step 2/);
  });
});

/**
 * What the deploy step does with the firewall check's answer, run rather than
 * read.
 *
 * The judgement itself belongs to the shared helper and is proved against a
 * stubbed firewall in its own suite. What belongs here is the half this script
 * owns: printing the helper's report and refusing, before the deploy, anything
 * short of a clear yes from the firewall.
 *
 * Synthetic mode stops before the deploy, so the block is sliced out of the
 * script and executed on its own against a stubbed helper. That is the only way
 * to see what it does with a verdict it could not get, and an unknown verdict is
 * the case that matters: the run with the least information about the address
 * must not be the one that proceeds most freely.
 */
function runEgressCheck(
  verdict: 'covered' | 'uncovered' | 'unknown',
  answer: 'yes' | 'no',
): RunResult {
  const script = readFileSync(SCRIPT, 'utf-8');
  const start = script.indexOf('  egress_allowlist_check "$TARGET" "$SSH_ALIAS"');
  const end = script.indexOf('  echo "  Running a CODE-ONLY deploy.');
  expect(start, 'the firewall check was not found in the script').toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);

  fileCounter += 1;
  const harness = join(tmpDir, `egress-${fileCounter}.sh`);
  writeFileSync(
    harness,
    [
      'set -euo pipefail',
      'TARGET=staging',
      'SSH_ALIAS=footbag-staging',
      'egress_allowlist_check() {',
      `  EGRESS_VERDICT=${verdict}`,
      '  EGRESS_DETAIL="the helper said its piece"',
      '}',
      'confirm_from_tty() {',
      '  echo "ASKED"',
      `  [ "${answer}" = "yes" ]`,
      '}',
      script.slice(start, end),
      'echo REACHED_THE_DEPLOY',
    ].join('\n') + '\n',
  );

  const r = spawnSync('bash', [harness], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('activate-notification-feeds.sh — the operator-address check before the deploy', () => {
  it('refuses on an unknown verdict, whatever the operator would type', () => {
    // A run that cannot read the firewall knows less than one that can, and an
    // operator's word is not a firewall read: a deploy that then cannot connect
    // strands the run part-way through its remote half.
    const res = runEgressCheck('unknown', 'yes');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/ASKED/);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
    expect(res.stderr).toMatch(/could not be read/);
    expect(res.stderr).toMatch(/authorize-operator-address\.sh/);
  });

  it('refuses when the firewall does not admit the address, whatever the operator would type', () => {
    const res = runEgressCheck('uncovered', 'yes');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/ASKED/);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
    expect(res.stderr).toMatch(/not on the allow-list/);
    expect(res.stderr).toMatch(/authorize-operator-address\.sh/);
  });

  it('asks nothing when the firewall admits the address', () => {
    // The check must stay quiet on the ordinary case, or the question stops
    // carrying information and the operator learns to type through it.
    const res = runEgressCheck('covered', 'no');
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toMatch(/ASKED/);
    expect(res.stdout).toMatch(/REACHED_THE_DEPLOY/);
  });

  it('prints what the check found, whatever the verdict', () => {
    // An operator refused for an address needs to see what was read, to know
    // which range to add.
    for (const verdict of ['covered', 'uncovered', 'unknown'] as const) {
      expect(runEgressCheck(verdict, 'yes').stdout).toMatch(/the helper said its piece/);
    }
  });
});

/**
 * The verification step, run rather than read, with the closing-report library
 * the script uses. Synthetic mode stops before it, so the step is sliced out of
 * the script and run against a stand-in repository whose host env check prints
 * the rows the test chooses and exits as the test says, and against an `aws`
 * stand-in answering the account's side: the parameters the apply publishes and
 * each topic's subscriptions.
 *
 * The stand-in answers on contracted shapes only: a `--query` scalar for a
 * parameter, the subscription ARN list the script's own filter asks for, and
 * the not-found error code for a parameter the account does not hold. A topic
 * lists a subscription only when it is asked in the topic's own region and
 * filtered on the queue ARN Terraform subscribes, so a read in the wrong region
 * or against the wrong queue reads as no subscription.
 */
const ACCOUNT = '123456789012';
const SES_TOPIC = `arn:aws:sns:us-east-1:${ACCOUNT}:footbag-staging-ses-feedback`;
const ALARM_TOPIC = `arn:aws:sns:us-east-1:${ACCOUNT}:footbag-staging-alarms`;
const ALARM_USW2_TOPIC = `arn:aws:sns:us-west-2:${ACCOUNT}:footbag-staging-alarms-usw2`;
const SES_QUEUE_URL = `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/footbag-staging-ses-feedback-feed`;
const ALARM_QUEUE_URL = `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/footbag-staging-alarm-feed`;
const SES_QUEUE_ARN = `arn:aws:sqs:us-east-1:${ACCOUNT}:footbag-staging-ses-feedback-feed`;
const ALARM_QUEUE_ARN = `arn:aws:sqs:us-east-1:${ACCOUNT}:footbag-staging-alarm-feed`;
const ALL_TOPICS = [SES_TOPIC, ALARM_TOPIC, ALARM_USW2_TOPIC];

interface FeedAccount {
  /** Whether the queue URL parameters exist, as they do only while the feeds are on. */
  queueParams: boolean;
  /** Topics listing their feed queue as a confirmed sqs subscriber. */
  subscribed: string[];
  /** Topics whose subscription listing is refused. */
  denied?: string[];
  /**
   * Production's interim sender as SES reports it: forwarding on or off, no
   * identity of its own (the sender has moved onto the domain identity), or a
   * refused read. Absent, the account holds no sender parameter at all.
   */
  sender?: 'forwarding-off' | 'forwarding-on' | 'no-identity' | 'denied';
}

const SENDER = 'noreply@interim.example';

const FEEDS_ON: FeedAccount = { queueParams: true, subscribed: ALL_TOPICS };

function writeFeedAws(dir: string, account: FeedAccount, target = 'staging'): string {
  // The names are written for staging and moved onto the target the run names,
  // so a production run reads production's own topics and parameters.
  const t = (s: string) =>
    s.replaceAll('footbag-staging', `footbag-${target}`).replaceAll('/footbag/staging/', `/footbag/${target}/`);
  const queueFor: Record<string, string> = {
    [SES_TOPIC]: SES_QUEUE_ARN,
    [ALARM_TOPIC]: ALARM_QUEUE_ARN,
    [ALARM_USW2_TOPIC]: ALARM_QUEUE_ARN,
  };
  const notFound = (name: string) =>
    `echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter /footbag/staging/app/${name} not found." >&2; exit 254`;
  const queueParam = (name: string, url: string) =>
    account.queueParams ? `echo ${url}` : notFound(name);
  const lines = [
    '#!/usr/bin/env bash',
    'args=" $* "',
    'case "$1 $2" in',
    '  "ssm get-parameter")',
    '    case "$args" in',
    `      *" --name /footbag/staging/app/ses_feedback_topic_arn "*) echo ${SES_TOPIC} ;;`,
    `      *" --name /footbag/staging/app/ses_feedback_queue_url "*) ${queueParam('ses_feedback_queue_url', SES_QUEUE_URL)} ;;`,
    `      *" --name /footbag/staging/app/alarm_queue_url "*) ${queueParam('alarm_queue_url', ALARM_QUEUE_URL)} ;;`,
    ...(account.sender ? [`      *" --name /footbag/staging/app/ses_sender_identity "*) echo ${SENDER} ;;`] : []),
    '      *) echo "unexpected parameter: $args" >&2; exit 2 ;;',
    '    esac',
    '    exit 0 ;;',
    '  "sns list-subscriptions-by-topic")',
  ];
  for (const topic of account.denied ?? []) {
    lines.push(
      `    if [[ "$args" == *" --topic-arn ${topic} "* ]]; then`,
      '      echo "An error occurred (AuthorizationError) when calling the ListSubscriptionsByTopic operation: stub denial" >&2',
      '      exit 254',
      '    fi',
    );
  }
  for (const topic of account.subscribed) {
    const region = topic.split(':')[3];
    lines.push(
      `    if [[ "$args" == *" --topic-arn ${topic} "* && "$args" == *" --region ${region} "* \\`,
      `          && "$args" == *"Endpoint=='${queueFor[topic]}'"* ]]; then`,
      `      echo ${topic}:0b1c2d3e`,
      '      exit 0',
      '    fi',
    );
  }
  lines.push('    exit 0 ;;');
  // The identity read answers only for the sender address, in the region the
  // sender sends from; any other identity or region is an unexpected call.
  const senderAnswer: Record<NonNullable<FeedAccount['sender']>, string> = {
    'forwarding-off': `echo '{"IdentityType":"EMAIL_ADDRESS","FeedbackForwardingStatus":false,"VerifiedForSendingStatus":true}'`,
    'forwarding-on': `echo '{"IdentityType":"EMAIL_ADDRESS","FeedbackForwardingStatus":true,"VerifiedForSendingStatus":true}'`,
    'no-identity': `echo "An error occurred (NotFoundException) when calling the GetEmailIdentity operation: Email identity ${SENDER} does not exist." >&2; exit 254`,
    denied: 'echo "An error occurred (AccessDeniedException) when calling the GetEmailIdentity operation: stub denial" >&2; exit 254',
  };
  if (account.sender) {
    lines.push(
      '  "sesv2 get-email-identity")',
      `    if [[ "$args" == *" --email-identity ${SENDER} "* && "$args" == *" --region us-east-1 "* ]]; then`,
      `      ${senderAnswer[account.sender]}`,
      '      exit 0',
      '    fi',
      '    echo "unexpected identity read: $args" >&2; exit 2 ;;',
    );
  }
  lines.push('esac', 'echo "unexpected aws call: $args" >&2', 'exit 2');
  const bin = join(dir, 'aws');
  writeFileSync(bin, lines.map(t).join('\n') + '\n', { mode: 0o755 });
  return bin;
}

/**
 * One section of the closing report: from its heading up to whichever later
 * heading comes first. A section with nothing in it is not printed, so the
 * next heading present is not always the same one.
 */
const REPORT_HEADINGS = ['Errors (', 'Warnings (', 'No errors or warnings.', 'Proven:', 'Not proven:', '## VERDICT'];
function reportSection(stderr: string, heading: string): string {
  const report = stderr.slice(stderr.indexOf('==== Closing report'));
  const from = report.indexOf(heading);
  if (from < 0) return '';
  const ends = REPORT_HEADINGS.map((h) => report.indexOf(h, from + heading.length)).filter((i) => i > from);
  return ends.length ? report.slice(from, Math.min(...ends)) : report.slice(from);
}

function runVerifyStep(
  rows: string[],
  exitCode: number,
  account: FeedAccount = FEEDS_ON,
  state: 'on' | 'off' = 'on',
  target: 'staging' | 'production' = 'staging',
): RunResult & { stdinSeen: string } {
  const script = readFileSync(SCRIPT, 'utf-8');
  const start = script.indexOf('# ── Step 5: prove it');
  expect(start, 'the verification step was not found in the script').toBeGreaterThan(-1);

  fileCounter += 1;
  const fakeRoot = join(tmpDir, `root-${fileCounter}`);
  mkdirSync(join(fakeRoot, 'scripts'), { recursive: true });
  const stdinSeen = join(fakeRoot, 'stdin-seen');
  writeFileSync(
    join(fakeRoot, 'scripts', 'verify-host-env.sh'),
    [
      'IFS= read -r line',
      // A production password handed on arrives marked, and only by a pipe.
      'how=""; [[ "${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" == 1 ]] && { [[ -p /dev/stdin ]] && how=" (handed on)" || how=" (marked, not a pipe)"; }',
      `printf '%s%s\\n' "$line" "$how" > ${JSON.stringify(stdinSeen)}`,
      ...rows.map((r) => `echo ${JSON.stringify(r)}`),
      `exit ${exitCode}`,
    ].join('\n') + '\n',
  );
  const awsBin = writeFeedAws(fakeRoot, account, target);
  const harness = join(tmpDir, `verify-${fileCounter}.sh`);
  writeFileSync(
    harness,
    [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/feed-subscriptions.sh'))}`,
      `TARGET=${target}`,
      `STATE=${state}`,
      'SUDO_PASS=stub-sudo-pass',
      'AWS_PROFILE_ARG=""',
      `AWS_IDENTITY_ARN=arn:aws:iam::${ACCOUNT}:user/footbag-operator`,
      `REPO_ROOT=${JSON.stringify(fakeRoot)}`,
      script.slice(start),
    ].join('\n') + '\n',
  );
  const r = spawnSync('bash', [harness], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: { ...process.env, FOOTBAG_CR_REPORT_TO: '', FEED_SUBS_AWS_BIN: awsBin },
    ...SPAWN_GUARD,
  });
  const seen = existsSync(stdinSeen) ? readFileSync(stdinSeen, 'utf-8') : '';
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', stdinSeen: seen };
}

describe('activate-notification-feeds.sh — the status read of the live queues', () => {
  it('lists a queue listing that failed as a warning carrying the account\'s own reason', () => {
    // Defect caught: a denied or failed listing printed only "<unreadable>" and
    // was dropped, so the operator could not tell a missing permission from
    // queues that do not exist.
    fileCounter += 1;
    const bin = join(tmpDir, `aws-bin-${fileCounter}`);
    mkdirSync(bin);
    const reason = 'An error occurred (AccessDenied) when calling the ListQueues operation: stub';
    writeFileSync(join(bin, 'aws'), `#!/usr/bin/env bash\necho ${JSON.stringify(reason)} >&2\nexit 254\n`, { mode: 0o755 });
    const r = spawnSync(
      'bash',
      [SCRIPT, '--target', 'staging', '--status', '--profile', 'stub', '--tfvars', writeTfvars(OFF_TFVARS)],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, FOOTBAG_CR_REPORT_TO: '' },
        ...SPAWN_GUARD,
      },
    );
    expect(r.status, r.stderr).toBe(0);
    const report = (r.stderr ?? '').slice((r.stderr ?? '').indexOf('==== Closing report'));
    expect(report).toMatch(/Warnings \(1\):/);
    expect(report).toContain('AccessDenied');
  });
});

describe('activate-notification-feeds.sh — the verification decides the run', () => {
  it('fails the run when the host env check fails, listing the failed row', () => {
    // Defect caught: the check's failure was swallowed, so an activation whose
    // host never received the queue URLs ended green and told the operator the
    // feeds were live.
    const failRow = '  FAIL  FEED_SES_QUEUE_URL is not set on the host';
    const res = runVerifyStep([failRow], 1);
    expect(res.exitCode, res.stderr).toBe(1);
    const report = res.stderr.slice(res.stderr.indexOf('==== Closing report'));
    expect(report).toContain(failRow.trim());
    expect(report).toMatch(/exit 1/);
  });

  it('passes a run whose check passes, listing its warning rows rather than dropping them', () => {
    // Defect caught: a warning the check printed scrolled past and the run
    // ended without it, so the operator never learned the host carried it. The
    // check is fed the one password line, as it expects.
    const warnRow = '  WARN  FEED_ALARM_QUEUE_URL differs from Parameter Store';
    const res = runVerifyStep(['  PASS  FEED_SES_QUEUE_URL', warnRow], 0);
    expect(res.exitCode, res.stderr).toBe(0);
    const report = res.stderr.slice(res.stderr.indexOf('==== Closing report'));
    expect(report).toMatch(/Warnings \(1\):/);
    expect(report).toContain(warnRow.trim());
    expect(report).not.toMatch(/Errors \(/);
    expect(res.stdinSeen).toBe('stub-sudo-pass\n');
  });

  it('hands the production password on to the host check, marked, so it does not ask again', () => {
    // Defect caught: on production, where the password is typed once at the
    // terminal, the check given it unmarked and so asking at the terminal a
    // second time in the same run. Staging's check above gets it unmarked.
    const res = runVerifyStep(['  PASS  FEED_SES_QUEUE_URL'], 0, FEEDS_ON, 'on', 'production');
    expect(res.stdinSeen).toBe('stub-sudo-pass (handed on)\n');
  });

  it('fails the run, naming the topic, when the host check passes but a feed queue is not subscribed', () => {
    // Defect caught: the verification read only the host, so a run whose
    // us-west-2 alarm subscription never came up ended green and the backup
    // copy of every AWS Health alarm went nowhere the worker reads.
    const res = runVerifyStep(['  PASS  FEED_ALARM_QUEUE_URL'], 0, {
      queueParams: true,
      subscribed: [SES_TOPIC, ALARM_TOPIC],
    });
    expect(res.exitCode, res.stderr).toBe(1);
    const errors = reportSection(res.stderr, 'Errors (');
    expect(errors).toMatch(/Errors \(1\):/);
    expect(errors).toContain(ALARM_USW2_TOPIC);
    expect(errors).not.toContain(`${ALARM_TOPIC} `);
  });

  it('passes a turned-on run only with a proved line for each of the three live subscriptions', () => {
    // Defect caught: a subscription the run never read (a region skipped, a
    // topic misnamed) was claimed as live; each must be read back and proved.
    const res = runVerifyStep(['  PASS  FEED_SES_QUEUE_URL'], 0);
    expect(res.exitCode, res.stderr).toBe(0);
    const proven = reportSection(res.stderr, 'Proven:');
    for (const topic of ALL_TOPICS) {
      expect(proven, `no proved subscription for ${topic}`).toContain(`${topic} delivers to the queue`);
    }
    expect(res.stderr).not.toMatch(/Errors \(/);
  });

  it('fails a turned-off run when a topic still delivers to a feed queue', () => {
    // Defect caught: turning the feeds off left an alarm subscription standing,
    // so the topic kept delivering to a queue being torn down, and the run
    // still reported the feeds off.
    const res = runVerifyStep(['  PASS  host env'], 0, {
      queueParams: true,
      subscribed: [ALARM_TOPIC],
    }, 'off');
    expect(res.exitCode, res.stderr).toBe(1);
    const errors = reportSection(res.stderr, 'Errors (');
    expect(errors).toMatch(/Errors \(1\):/);
    expect(errors).toContain(ALARM_TOPIC);
  });

  it('passes a turned-off run whose queue parameters are gone and no topic delivers to a feed queue', () => {
    // Defect caught: a turned-off check that refused everything, the parameter
    // the account no longer holds included, would fail every clean teardown.
    const res = runVerifyStep(['  PASS  host env'], 0, { queueParams: false, subscribed: [] }, 'off');
    expect(res.exitCode, res.stderr).toBe(0);
    const proven = reportSection(res.stderr, 'Proven:');
    for (const topic of ALL_TOPICS) {
      expect(proven, `no proved absence for ${topic}`).toContain(`${topic} delivers to no feed queue`);
    }
  });

  it('fails a turned-off run whose subscription listing is refused, carrying the account\'s reason', () => {
    // Defect caught: a denied listing read as "no subscription", so a teardown
    // nothing had checked was reported as proved.
    const res = runVerifyStep(['  PASS  host env'], 0, {
      queueParams: true,
      subscribed: [],
      denied: [SES_TOPIC],
    }, 'off');
    expect(res.exitCode, res.stderr).toBe(1);
    const errors = reportSection(res.stderr, 'Errors (');
    expect(errors).toContain(SES_TOPIC);
    expect(errors).toContain('AuthorizationError');
  });
});

describe('activate-notification-feeds.sh — production reads back the interim sender\'s feedback forwarding', () => {
  const prodTopic = (topic: string) => topic.replace('footbag-staging', 'footbag-production');

  it('passes a turned-on run whose sender no longer forwards bounces by mail', () => {
    // Defect caught: a check that refused every answer would fail each correct
    // activation, teaching the operator to ignore the verification.
    const res = runVerifyStep(['  PASS  host env'], 0, { ...FEEDS_ON, sender: 'forwarding-off' }, 'on', 'production');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(reportSection(res.stderr, 'Proven:')).toContain(`${SENDER} no longer forwards`);
    // The production run read production's own subscriptions, not staging's.
    expect(reportSection(res.stderr, 'Proven:')).toContain(`${prodTopic(ALARM_TOPIC)} delivers to the queue`);
  });

  it('fails a turned-on run whose sender still forwards bounces by mail, naming the apply that corrects it', () => {
    // Defect caught: an apply that left forwarding on was reported as a
    // finished activation, so every bounce arrived twice, once as mail to an
    // address nobody reads.
    const res = runVerifyStep(['  PASS  host env'], 0, { ...FEEDS_ON, sender: 'forwarding-on' }, 'on', 'production');
    expect(res.exitCode, res.stderr).toBe(1);
    const errors = reportSection(res.stderr, 'Errors (');
    expect(errors).toMatch(/Errors \(1\):/);
    expect(errors).toContain(SENDER);
    expect(errors).toContain('scripts/terraform-apply.sh --target production');
  });

  it('passes a turned-off run only when the sender forwards bounces by mail again', () => {
    // Defect caught: turning the feeds off left forwarding off, so with no
    // queue subscribed a bounce was recorded nowhere, and the run said so
    // only when the expectation is held the right way round.
    const off = { queueParams: false, subscribed: [] };
    const good = runVerifyStep(['  PASS  host env'], 0, { ...off, sender: 'forwarding-on' }, 'off', 'production');
    expect(good.exitCode, good.stderr).toBe(0);
    expect(reportSection(good.stderr, 'Proven:')).toContain(`${SENDER} forwards bounces and complaints by mail`);
    const bad = runVerifyStep(['  PASS  host env'], 0, { ...off, sender: 'forwarding-off' }, 'off', 'production');
    expect(bad.exitCode, bad.stderr).toBe(1);
    expect(reportSection(bad.stderr, 'Errors (')).toContain(SENDER);
  });

  it('fails the run, carrying the account\'s reason, when the identity cannot be read', () => {
    // Defect caught: a refused read taken as "forwarding off", so an
    // activation nothing had checked was reported as proved.
    const res = runVerifyStep(['  PASS  host env'], 0, { ...FEEDS_ON, sender: 'denied' }, 'on', 'production');
    expect(res.exitCode, res.stderr).toBe(1);
    expect(reportSection(res.stderr, 'Errors (')).toContain('AccessDeniedException');
  });

  it('treats a sender with no identity of its own as moved onto the domain identity, not as a failure', () => {
    // Defect caught: after the sender cutover every activation failed on an
    // identity that no longer exists, though the domain identity's forwarding
    // is held off by Terraform and checked by the cutover.
    const res = runVerifyStep(['  PASS  host env'], 0, { ...FEEDS_ON, sender: 'no-identity' }, 'on', 'production');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(reportSection(res.stderr, 'Proven:')).toContain(`${SENDER} has no identity of its own`);
  });

  it('fails the run when the published sender address cannot be read', () => {
    // Defect caught: a missing sender parameter skipped the check silently,
    // so a run that read nothing about forwarding still passed.
    const res = runVerifyStep(['  PASS  host env'], 0, FEEDS_ON, 'on', 'production');
    expect(res.exitCode, res.stderr).toBe(1);
    expect(reportSection(res.stderr, 'Errors (')).toContain('ses_sender_identity');
  });
});
