/**
 * scripts/ses-sender-cutover.sh — moving production's sender off the interim
 * address identity and onto the footbag.org domain identity.
 *
 * The move destroys the interim identity one-way, and four things must move with
 * it or sending breaks: the values file, the apply, the sender on the host and a
 * deploy. So the cases below run the whole sequence against stand-ins for every
 * command it hands off to, each of which records its call, and judge the run by
 * what was called, in what order, and what was left behind:
 *
 *   - nothing is paused, written or applied while SES does not report the domain
 *     ready to carry the mail;
 *   - a plan carrying anything beyond the retirement is refused before the apply;
 *   - a stop before the apply resumes the outbox, and a stop after it does not,
 *     because resuming then would send as an identity that may already be gone.
 *
 * Confirmations are answered through a pseudo-terminal, the same gate an
 * operator passes, with the production password typed there first as an
 * operator runs it, or handed on down a pipe as the readiness sitting sends it.
 * Nothing real is reached.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';

const HAVE_SQLITE3 = requireToolInCI('sqlite3');

const SCRIPT = join(process.cwd(), 'scripts/ses-sender-cutover.sh');
const INTERIM = 'noreply@footbaghalloffame.net';
const CANONICAL = 'noreply@footbag.org';

let dir: string;
let calls: string;
let tfvars: string;

const TFVARS_BEFORE = [
  'environment = "production"',
  `ses_sender_identity = "${INTERIM}"`,
  '',
  'ses_permitted_from_addresses = [',
  `  "${INTERIM}",`,
  '  "announce@footbag.org",',
  ']',
  '',
  'ses_enable_domain_identity = true',
  'ses_enable_domain_auth     = true',
  'ses_enable_mail_records    = false',
  '',
].join('\n');

interface World {
  verified?: boolean;
  dkim?: string;
  forwarding?: boolean;
  /** Which feedback topics the domain carries. */
  topics?: 'both' | 'none' | 'bounce-only';
  applyFails?: boolean;
  /** Resource changes the plan carries, as [address, action]. */
  plan?: [string, string][];
  /** The ses_sender_identity output Terraform's state holds. */
  stateSender?: string;
  outbox?: 'PAUSED' | 'DRAINING';
  deployFails?: boolean;
  verifyHostFails?: boolean;
  /** The deploy, a script on the closing-report library, warns this and succeeds. */
  deployWarns?: string;
  /** The host check, a script on the closing-report library, reports this error. */
  verifyHostError?: string;
  /** Reading the outbox state fails, with this message on stderr. */
  statusFails?: string;
  /** The operator declines the lever's pause confirmation. */
  pauseDeclined?: boolean;
  /** grep fails (exit 2) where the plan is compared with the retirement. */
  grepFails?: boolean;
  /** chmod fails on the saved plan file: an unchecked command failing under errexit. */
  planChmodFails?: boolean;
  /** The cutover log's "Delegation converged" value; null leaves no log at all. */
  converged?: string | null;
  /** The current time the run sees, in epoch seconds. */
  now?: number;
  /** The firewall check's verdict on this workstation's address; covered by default. */
  egress?: 'covered' | 'uncovered' | 'unknown';
  /** What the public resolver names as footbag.org's nameservers. */
  delegatedNs?: string[];
  /**
   * What the host database answers for queued mail and active mailing lists
   * still naming a sender outside footbag.org; none of either by default.
   */
  offDomain?: { rows: number; lists: number };
  /** The host's database read fails, with this message on stderr. */
  offDomainReadFails?: string;
}

/** The Route 53 zone's own nameservers, as Terraform's output lists them. */
const ZONE_NS = ['ns-1.awsdns-01.org', 'ns-2.awsdns-02.com', 'ns-3.awsdns-03.net', 'ns-4.awsdns-04.co.uk'];
const CONVERGED = '2026-12-15T10:00Z';
const CONVERGED_EPOCH = Date.parse('2026-12-15T10:00:00Z') / 1000;
/** The first second the 25-hour wait after convergence is over. */
const WAIT_OVER = CONVERGED_EPOCH + 90000;

const CLOSING_REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report.sh');
const TERMINAL_LIB = join(process.cwd(), 'scripts/lib/terminal.sh');

/** Stand-in lines for a child script on the closing-report library. */
const onLibrary = (problem: 'cr_warn' | 'cr_error', message: string) =>
  `source ${JSON.stringify(CLOSING_REPORT_LIB)}\n${problem} ${JSON.stringify(message)}\ncr_finish`;

const RETIREMENT: [string, string][] = [
  ['aws_ses_email_identity.sender[0]', 'delete'],
  ['aws_ses_identity_notification_topic.sender_bounce[0]', 'delete'],
  ['aws_ses_identity_notification_topic.sender_complaint[0]', 'delete'],
  ['aws_sesv2_email_identity_feedback_attributes.sender[0]', 'delete'],
  ['aws_iam_role_policy.app_jwt_ses', 'update'],
  ['aws_ssm_parameter.app_ses_sender_identity', 'update'],
];

function stub(name: string, body: string): string {
  const path = join(dir, 'bin', name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const log = (label: string) => `printf '%s\\n' "${label} $*" >> ${JSON.stringify(calls)}`;

/** The production host sudo password, typed once at the terminal or handed on by the sitting. */
const PROD_PW = 'host-sudo-password-not-real';
const PROD_PROMPT = 'Host sudo password for footbag-production: ';
/**
 * Records the password line a sibling was given and whether it came handed
 * on: marked, and by a pipe. A sibling given it unmarked would ask at the
 * terminal again; one given the marker over anything but a pipe would refuse.
 */
const handoff = (label: string) => [
  'how="unmarked"; [[ "${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" == 1 ]] && { [[ -p /dev/stdin ]] && how="handed on" || how="marked, not a pipe"; }',
  `printf '%s\\n' "${label} [$_password] $how" >> ${JSON.stringify(join(dir, 'handoffs'))}`,
].join('\n');
const handoffs = () => (existsSync(join(dir, 'handoffs')) ? readFileSync(join(dir, 'handoffs'), 'utf-8').trim().split('\n') : []);

function world(w: World): NodeJS.ProcessEnv {
  const state = join(dir, 'state');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'outbox'), w.outbox ?? 'DRAINING');
  writeFileSync(join(state, 'sender'), w.stateSender ?? INTERIM);
  writeFileSync(
    join(state, 'identity.json'),
    JSON.stringify({
      VerifiedForSendingStatus: w.verified ?? true,
      DkimAttributes: { Status: w.dkim ?? 'SUCCESS' },
      FeedbackForwardingStatus: w.forwarding ?? false,
    }),
  );
  const topicAttrs = {
    both: { BounceTopic: 'arn:topic', ComplaintTopic: 'arn:topic' },
    none: {},
    'bounce-only': { BounceTopic: 'arn:topic' },
  }[w.topics ?? 'both'];
  writeFileSync(join(state, 'topics.json'), JSON.stringify({ NotificationAttributes: { 'footbag.org': topicAttrs } }));
  writeFileSync(
    join(state, 'plan.json'),
    JSON.stringify({
      resource_changes: (w.plan ?? RETIREMENT).map(([address, action]) => ({ address, change: { actions: [action] } })),
    }),
  );

  // The account the alias connects as is what picks the credential file. Any
  // other call is the run's one privileged session, the off-domain sender
  // count: it takes the password line as sudo would, drains the rest, and
  // answers from the world.
  const off = w.offDomain ?? { rows: 0, lists: 0 };
  stub('ssh', [
    hostIdentityAnswer(),
    'if [[ "${1:-}" == "-G" ]]; then echo "hostname 198.51.100.9"; echo "user footbag"; exit 0; fi',
    'IFS= read -r _password || true',
    'cat > /dev/null',
    log('ssh-off-domain-count'),
    w.offDomainReadFails !== undefined
      ? `echo ${JSON.stringify(w.offDomainReadFails)} >&2; exit 1`
      : `printf 'OFF_DOMAIN_ROWS=%s\\nOFF_DOMAIN_LISTS=%s\\n' ${off.rows} ${off.lists}`,
  ].join('\n'));
  const pin = join(dir, 'known_hosts');
  writeFileSync(pin, '[198.51.100.9]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n');
  chmodSync(pin, 0o600);
  const aws = stub(
    'aws',
    [
      log('aws'),
      `case "$1 $2" in`,
      `  "sesv2 get-email-identity") cat ${JSON.stringify(join(state, 'identity.json'))} ;;`,
      `  "ses get-identity-notification-attributes") cat ${JSON.stringify(join(state, 'topics.json'))} ;;`,
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'),
  );
  const tf = stub(
    'terraform',
    [
      log('terraform'),
      'shift',
      'case "$1" in',
      '  plan) exit 0 ;;',
      `  show) cat ${JSON.stringify(join(state, 'plan.json'))} ;;`,
      w.applyFails
        ? '  apply) exit 1 ;;'
        : `  apply) printf '%s' ${JSON.stringify(CANONICAL)} > ${JSON.stringify(join(state, 'sender'))} ;;`,
      `  output) if [[ " $* " == *" route53_name_servers "* ]]; then echo '${JSON.stringify(ZONE_NS)}'; else cat ${JSON.stringify(join(state, 'sender'))}; fi ;;`,
      'esac',
    ].join('\n'),
  );
  const pause = stub(
    'pause',
    [
      'IFS= read -r _password || true',
      log('pause'),
      handoff('pause'),
      `f=${JSON.stringify(join(state, 'outbox'))}`,
      ...(w.statusFails
        ? [`if [[ " $* " == *" --status "* ]]; then echo ${JSON.stringify(w.statusFails)} >&2; exit 1; fi`]
        : []),
      // The real lever confirms a pause or resume through the shared helper,
      // which refuses unless its output and errors are a terminal: a caller
      // capturing them leaves the operator no prompt to answer.
      `source ${JSON.stringify(TERMINAL_LIB)}`,
      'if [[ " $* " != *" --status "* ]] && ! terminal_present; then',
      '  echo "outbound-mail-pause: not confirmed; nothing was changed" >&2; exit 1',
      'fi',
      ...(w.pauseDeclined
        ? ['if [[ " $* " == *" --pause "* ]]; then echo "outbound-mail-pause: not confirmed; nothing was changed" >&2; exit 1; fi']
        : []),
      'case " $* " in',
      '  *" --pause "*) echo PAUSED > "$f" ;;',
      '  *" --resume "*) echo DRAINING > "$f" ;;',
      'esac',
      'echo "outbound mail on production: $(cat "$f")"',
    ].join('\n'),
  );
  // The real entry point refuses a production deploy unless stdin, stdout and
  // stderr are all terminals, and reads its own typed word and host password
  // there, so it must be handed the terminal and never the credential.
  const deploy = stub(
    'deploy',
    [
      'if ! { [[ -t 0 ]] && [[ -t 1 ]] && [[ -t 2 ]]; }; then',
      '  echo "a production deploy requires interactive confirmation, but stdin/stdout/stderr are not all TTYs." >&2; exit 1',
      'fi',
      log('deploy'),
      w.deployWarns ? onLibrary('cr_warn', w.deployWarns) : w.deployFails ? 'exit 1' : 'exit 0',
    ].join('\n'),
  );
  const verifyHost = stub(
    'verify-host-env',
    `IFS= read -r _password || true\n${log('verify-host-env')}\n${handoff('verify-host-env')}\n${
      w.verifyHostError ? onLibrary('cr_error', w.verifyHostError) : w.verifyHostFails ? 'exit 1' : 'exit 0'
    }`,
  );
  let pathFront = join(dir, 'bin');
  if (w.grepFails) {
    const grepBin = join(dir, 'grep-bin');
    mkdirSync(grepBin, { recursive: true });
    const realGrep = ['/usr/bin/grep', '/bin/grep'].find((p) => existsSync(p))!;
    const grep = join(grepBin, 'grep');
    writeFileSync(
      grep,
      [
        '#!/usr/bin/env bash',
        'if [[ " $* " == *" -vxF "* ]]; then echo "grep: stub read error" >&2; exit 2; fi',
        `exec ${realGrep} "$@"`,
      ].join('\n'),
    );
    chmodSync(grep, 0o755);
    pathFront = `${grepBin}:${pathFront}`;
  }
  if (w.planChmodFails) {
    const chmodBin = join(dir, 'chmod-bin');
    mkdirSync(chmodBin, { recursive: true });
    const realChmod = ['/usr/bin/chmod', '/bin/chmod'].find((p) => existsSync(p))!;
    const chmodStub = join(chmodBin, 'chmod');
    writeFileSync(
      chmodStub,
      [
        '#!/usr/bin/env bash',
        'if [[ " $* " == *sender-cutover-plan* ]]; then echo "chmod: stub failure" >&2; exit 1; fi',
        `exec ${realChmod} "$@"`,
      ].join('\n'),
    );
    chmodSync(chmodStub, 0o755);
    pathFront = `${chmodBin}:${pathFront}`;
  }
  // The real send check confirms through the shared helper, which needs the
  // terminal as its stdout and stderr; it reads no credential.
  const verifyEmail = stub('verify-email', [
    `source ${JSON.stringify(TERMINAL_LIB)}`,
    'terminal_present || { echo "no terminal to confirm on" >&2; exit 1; }',
    log('verify-email'),
  ].join('\n'));
  // A public resolver's answer for footbag.org's nameservers: the Route 53
  // zone's own once the delegation has moved, the legacy pair before.
  const dig = stub(
    'dig',
    `printf '%s.\\n' ${(w.delegatedNs ?? ZONE_NS).map((n) => JSON.stringify(n)).join(' ')}`,
  );
  const cutoverLog = join(dir, 'CUTOVER_LOG.md');
  rmSync(cutoverLog, { force: true });
  if (w.converged !== null) {
    writeFileSync(
      cutoverLog,
      [
        '### 4a. The zone move',
        '',
        '| Step | Value | By | Notes |',
        '|---|---|---|---|',
        `| Delegation converged | ${w.converged ?? CONVERGED} | | |`,
        '',
      ].join('\n'),
    );
  }

  // No production credential file: production's password is typed, never
  // filed.
  const home = join(dir, 'home');
  mkdirSync(join(home, 'AWS'), { recursive: true });

  return {
    ...process.env,
    ...awsIdentityStubEnv(dir),
    PATH: `${pathFront}:${process.env.PATH ?? ''}`,
    HOME: home,
    FOOTBAG_KNOWN_HOSTS: join(dir, 'known_hosts'),
    SENDER_CUTOVER_AWS_BIN: aws,
    SENDER_CUTOVER_TF_BIN: tf,
    SENDER_CUTOVER_PAUSE_CMD: pause,
    SENDER_CUTOVER_DEPLOY_CMD: deploy,
    SENDER_CUTOVER_VERIFY_HOST_ENV_CMD: verifyHost,
    SENDER_CUTOVER_VERIFY_EMAIL_CMD: verifyEmail,
    SENDER_CUTOVER_EGRESS_CHECK: w.egress ?? 'covered',
    SENDER_CUTOVER_TFVARS: tfvars,
    SENDER_CUTOVER_DIG_BIN: dig,
    SENDER_CUTOVER_LOG: cutoverLog,
    SENDER_CUTOVER_NOW: String(w.now ?? WAIT_OVER),
  };
}

/**
 * Runs the script at a pseudo-terminal, typing `answers` at it. 'typed' is how
 * an operator runs it: bare, the production password the first thing typed.
 * 'pipe' is how the readiness sitting launches a credential row: the password
 * handed on, marked, on a pipe, the terminal on stdout and stderr.
 */
function run(w: World, args: string[] = [], answers: string[] = ['APPLY', 'APPLY'], wiring: 'typed' | 'pipe' = 'typed') {
  const env = world(w);
  const inner = ['bash', SCRIPT, '--target', 'production', ...args].map((a) => JSON.stringify(a)).join(' ');
  const feed = wiring === 'pipe' ? `printf '%s\\n' ${JSON.stringify(PROD_PW)} | FOOTBAG_HOST_PASSWORD_HANDOFF=1 ${inner}` : inner;
  const typed = [...(wiring === 'typed' ? [PROD_PW] : []), ...answers].map((a) => `${a}\n`).join('');
  const res = spawnAtTerminal(feed, { env, typed });
  return {
    status: res.status,
    // The pseudo-terminal ends lines with CR LF.
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`.replace(/\r/g, ''),
    calls: existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : [],
    tfvars: readFileSync(tfvars, 'utf-8'),
    outbox: readFileSync(join(dir, 'state', 'outbox'), 'utf-8').trim(),
  };
}

/** Each call reduced to the command and, for the pause lever, its action. */
function sequence(calls: string[]): string[] {
  return calls
    .map((c) => {
      const [cmd, ...rest] = c.split(' ');
      if (cmd === 'pause') return `pause ${rest.find((a) => /^--(pause|resume|status)$/.test(a))}`;
      if (cmd === 'terraform') return `terraform ${rest[1]}`;
      // The code-only flag is what keeps a deploy from offering a database replace.
      if (cmd === 'deploy') return `deploy ${rest.slice(2).join(' ')}`.trim();
      return cmd;
    })
    .filter((c) => c !== 'aws' && c !== 'terraform output');
}

beforeEach(() => {
  dir = createScratchDir('ses-sender-cutover');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  calls = join(dir, 'calls');
  tfvars = join(dir, 'production.tfvars');
  writeFileSync(tfvars, TFVARS_BEFORE);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ses-sender-cutover.sh: a full move', () => {
  // Defect caught: a step runs out of order, so the host holds the new sender
  // before the identity exists, or sends resume before the deploy lands; or a
  // separate host write comes back as a second owner of the published sender.
  it('pauses, writes, applies, deploys (which moves the host sender), verifies and resumes, in that order', () => {
    const r = run({});
    expect(r.status, r.out).toBe(0);
    expect(sequence(r.calls)).toEqual([
      'pause --status',
      'pause --pause',
      'pause --status',
      'terraform plan',
      'terraform show',
      'terraform apply',
      'deploy -k',
      'verify-host-env',
      'verify-email',
      'ssh-off-domain-count',
      'pause --resume',
      'pause --status',
    ]);
    expect(r.outbox).toBe('DRAINING');
    // Defect caught: the run hands the production outbox lever --yes, which it
    // refuses, so the pause or the resume fails mid-cutover. The lever confirms
    // at the operator's terminal itself.
    for (const c of r.calls.filter((call) => call.startsWith('pause '))) {
      expect(c.split(' '), c).not.toContain('--yes');
    }
    // The send check refuses any principal but the runtime role, and a send as
    // that role is what proves the rewritten From-address condition.
    expect(r.calls.find((c) => c.startsWith('verify-email'))).toContain('--profile footbag-production-runtime');
    // Defect caught: the check started with no principal that can read the
    // identity, which it refuses, so step 5 fails after every good cutover. The
    // reads go through the identity this run applies with.
    const applyingAs = process.env.AWS_PROFILE ?? 'footbag-operator';
    expect(r.calls.find((c) => c.startsWith('verify-email'))).toContain(`--read-profile ${applyingAs}`);
    // Defect caught: the outbox lever or the host check given the typed
    // password without the handoff marker, so the operator is asked for it
    // again at every pause, resume and check of one cutover.
    expect(r.out.split(PROD_PROMPT).length - 1, r.out).toBe(1);
    expect(r.out).toContain('credential: typed at the terminal');
    expect(handoffs().length).toBeGreaterThan(0);
    for (const h of handoffs()) expect(h, handoffs().join('\n')).toMatch(new RegExp(`^\\S+ \\[${PROD_PW}\\] handed on$`));
    expect(handoffs().some((h) => h.startsWith('verify-host-env '))).toBe(true);
  });

  // Defect caught: launched by the readiness sitting, whose credential arrives
  // on a pipe, the deploy inherits that pipe as its stdin, refuses because its
  // stdin is not a terminal, and the move stops after the one-way apply with
  // mail paused.
  it('finishes the whole move when the credential arrives on a pipe, as the sitting sends it', () => {
    const r = run({}, [], ['APPLY', 'APPLY'], 'pipe');
    expect(r.status, r.out).toBe(0);
    // Defect caught: a run handed the password by the sitting asking for it
    // at the terminal anyway, or not passing it on to its own siblings.
    expect(r.out).not.toContain(PROD_PROMPT);
    expect(r.out).toContain('credential: handed on by the calling run');
    for (const h of handoffs()) expect(h, handoffs().join('\n')).toMatch(new RegExp(`^\\S+ \\[${PROD_PW}\\] handed on$`));
    expect(sequence(r.calls)).toContain('deploy -k');
    expect(sequence(r.calls)).toContain('verify-email');
    expect(r.outbox).toBe('DRAINING');
  });

  // Defect caught: a list written on one line is rewritten as a pattern match,
  // so the file no longer parses or keeps the interim address it should drop.
  it('rewrites a permitted list written on one line, with or without the canonical address in it', () => {
    for (const [list, want] of [
      [`["${INTERIM}", "announce@footbag.org"]`, `["${CANONICAL}", "announce@footbag.org"]`],
      [`["${INTERIM}", "${CANONICAL}", "announce@footbag.org"]`, `["${CANONICAL}", "announce@footbag.org"]`],
    ]) {
      const before = TFVARS_BEFORE.replace(/ses_permitted_from_addresses = \[[^\]]*\]/, `ses_permitted_from_addresses = ${list}`);
      writeFileSync(tfvars, before);
      const r = run({});
      expect(r.status, r.out).toBe(0);
      expect(r.tfvars).toContain(`ses_permitted_from_addresses = ${want}\n`);
      rmSync(calls, { force: true });
    }
  });

  // Defect caught: the rewrite drops the announce address, keeps the interim one
  // the role may still send as, or never sets the flag that retires it.
  it('moves the sender and the permitted list, keeps every other entry, and adds the retire flag', () => {
    const r = run({});
    expect(r.status, r.out).toBe(0);
    expect(r.tfvars).toMatch(new RegExp(`^ses_sender_identity = "${CANONICAL}"$`, 'm'));
    expect(r.tfvars).not.toContain(INTERIM);
    expect(r.tfvars).toContain(`  "${CANONICAL}",\n  "announce@footbag.org",\n]`);
    expect(r.tfvars).toMatch(/^ses_sender_on_domain_identity = true$/m);
    expect(r.tfvars).toMatch(/^environment = "production"$/m);
  });
});

describe('ses-sender-cutover.sh: refused before anything changes', () => {
  // Defect caught: the sender moves while resolvers still read the legacy zone,
  // so SES reads the domain's records from the wrong nameservers and can abandon
  // it after the interim identity is already gone; or the wait is miscounted.
  it('waits 90000 seconds from the recorded convergence, and on the delegation itself', () => {
    const cases: [string, World, RegExp][] = [
      ['one second early', { now: WAIT_OVER - 1 }, /89999 seconds ago; the sender move waits 90000 seconds/],
      ['no time recorded', { converged: '' }, /reads '<empty>'/],
      ['a time not in UTC', { converged: '2026-12-15 10:00' }, /not a UTC time/],
      ['a time in the future', { converged: '2026-12-30T10:00Z' }, /in the future/],
      ['no cutover log', { converged: null }, /no cutover log/],
      ['not delegated', { delegatedNs: ['dns1.llic.net', 'dns2.llic.net'] }, /not delegated to the Route 53 zone/],
    ];
    for (const [name, w, why] of cases) {
      const r = run(w);
      expect(r.status, name).not.toBe(0);
      expect(r.out, name).toMatch(why);
      expect(sequence(r.calls), name).toEqual([]);
      expect(r.tfvars, name).toBe(TFVARS_BEFORE);
      expect(r.outbox, name).toBe('DRAINING');
    }
    const exact = run({ now: WAIT_OVER });
    expect(exact.status, exact.out).toBe(0);
    expect(exact.out).toMatch(/delegation converged: 2026-12-15T10:00Z, 90000 seconds ago/);
    expect(exact.out).toContain('footbag.org is delegated to the Route 53 zone');
  });

  // Defect caught: the interim identity is retired while the domain cannot yet
  // send, leaving production with no identity that authorises its mail.
  it('refuses while SES does not report the domain verified for sending', () => {
    for (const w of [{ verified: false }, { dkim: 'PENDING' }] as World[]) {
      const r = run(w);
      expect(r.status, JSON.stringify(w)).not.toBe(0);
      expect(r.out).toContain('REFUSING: SES reports footbag.org');
      expect(sequence(r.calls)).toEqual([]);
      expect(r.tfvars).toBe(TFVARS_BEFORE);
    }
  });

  // Defect caught: mail moves under an identity whose bounces go nowhere, or are
  // mailed to the unread sender address as well as to the feed.
  it('refuses while the domain has no feedback topics or still forwards feedback', () => {
    for (const [w, words] of [
      [{ topics: 'none' }, 'no bounce or complaint topic'],
      [{ topics: 'bounce-only' }, 'no bounce or complaint topic'],
      [{ forwarding: true }, 'feedback forwarding is still on'],
    ] as [World, string][]) {
      const r = run(w);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(words);
      expect(sequence(r.calls)).toEqual([]);
    }
  });

  // Defect caught: the run proceeds on a values file that would plan the domain
  // identity away in the same apply as the retirement.
  it('refuses a values file without the domain identity or domain-auth flag on', () => {
    for (const flag of ['ses_enable_domain_identity = ', 'ses_enable_domain_auth     = ']) {
      writeFileSync(tfvars, TFVARS_BEFORE.replace(`${flag}true`, `${flag}false`));
      const r = run({});
      expect(r.status, flag).not.toBe(0);
      expect(r.out).toContain('ses_enable_domain_auth set to true');
      expect(sequence(r.calls)).toEqual([]);
    }
  });

  // Defect caught: the outbox is paused or the values file written without the
  // operator choosing to, and left that way.
  it('changes nothing when the change is not confirmed', () => {
    const r = run({}, [], ['no']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('Aborted: nothing changed');
    expect(sequence(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(TFVARS_BEFORE);
  });
});

describe('ses-sender-cutover.sh: the plan, and where a stop leaves the outbox', () => {
  // Defect caught: a resource production's Terraform keys on the sender missing
  // from the change the script accepts, so it refuses its own plan on the day.
  // The other cases hold the script to this list.
  it('plans every resource production\'s Terraform keys on the sender', () => {
    const tree = join(process.cwd(), 'terraform', 'production');
    const moved = /var\.ses_sender_identity|var\.ses_sender_on_domain_identity|local\.ses_from_addresses/;
    const keyed: string[] = [];
    for (const name of readdirSync(tree).filter((n) => n.endsWith('.tf'))) {
      const text = readFileSync(join(tree, name), 'utf-8');
      for (const [, type, label, body] of text.matchAll(/^resource "([^"]+)" "([^"]+)" \{\n([\s\S]*?)^\}/gm)) {
        if (!moved.test(body)) continue;
        const gated = /^\s*count\s*=.*var\.ses_sender_on_domain_identity/m.test(body);
        keyed.push(gated ? `${type}.${label}[0] delete` : `${type}.${label} update`);
      }
    }
    expect(keyed.sort()).toEqual(RETIREMENT.map((c) => c.join(' ')).sort());
  });

  // Defect caught: unrelated pending changes are applied under cover of the
  // sender move, or a plan that never retires the identity is applied as if it
  // did, and the host is then pointed at a sender nothing authorises.
  it('refuses a plan beyond the retirement, or short of it, and resumes the outbox it paused', () => {
    for (const plan of [
      [...RETIREMENT, ['aws_lightsail_instance.web', 'update']],
      RETIREMENT.slice(1),
      // A replace is not a retirement: it recreates an identity nobody can verify.
      [['aws_ses_email_identity.sender[0]', 'delete,create'], ...RETIREMENT.slice(1)],
    ] as [string, string][][]) {
      const r = run({ plan });
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/REFUSING: the plan (carries changes beyond|does not retire)/);
      expect(sequence(r.calls)).toEqual([
        'pause --status', 'pause --pause', 'pause --status', 'terraform plan', 'terraform show', 'pause --resume', 'pause --status',
      ]);
      expect(r.outbox).toBe('DRAINING');
      // A values file left holding the cutover would retire the interim
      // identity on the next routine apply while the host still sends as it.
      expect(r.tfvars).toBe(TFVARS_BEFORE);
      expect(r.out).toContain('--from-step 1');
      rmSync(calls, { force: true });
    }
  });

  // Defect caught: an operator who paused the outbox on purpose before the move
  // has it resumed by a stop before the apply, and queued mail drains while
  // they believe it held; only a pause this run made is this run's to undo.
  it('leaves an outbox the operator had already paused paused when it stops before the apply', () => {
    const r = run({ outbox: 'PAUSED', plan: [...RETIREMENT, ['aws_lightsail_instance.web', 'update']] });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/REFUSING: the plan carries changes beyond/);
    expect(sequence(r.calls)).toEqual(['pause --status', 'terraform plan', 'terraform show']);
    expect(r.outbox).toBe('PAUSED');
    expect(r.tfvars).toBe(TFVARS_BEFORE);
  });

  // Defect caught: a failure after the identity was destroyed resumes the
  // outbox, and every queued message is refused at the drain as the old sender.
  // Defect caught: the resume let queued mail and lists still stamped with the
  // retired interim sender drain, and every one failed at send, because only
  // the domain identity exists after the retirement.
  it('keeps the outbox paused while queued mail or a list still names a sender outside the domain', () => {
    for (const offDomain of [{ rows: 3, lists: 0 }, { rows: 0, lists: 1 }]) {
      rmSync(calls, { force: true });
      writeFileSync(tfvars, TFVARS_BEFORE);
      const r = run({ offDomain });
      expect(r.status, r.out).not.toBe(0);
      expect(sequence(r.calls)).not.toContain('pause --resume');
      expect(r.outbox).toBe('PAUSED');
      expect(r.out).toContain(`${offDomain.rows} queued messages and ${offDomain.lists} mailing lists still name the retired sender`);
      expect(r.out).toContain('--from-step 6');
    }
  });

  // Defect caught: a host read that failed was taken as "nothing pending".
  it('keeps the outbox paused when the host database cannot be read', () => {
    const r = run({ offDomainReadFails: 'sqlite3: unable to open database file' });
    expect(r.status, r.out).not.toBe(0);
    expect(r.outbox).toBe('PAUSED');
    expect(r.out).toContain('unable to open database file');
  });

  it('leaves the outbox paused when a step after the apply fails, and names the resume point', () => {
    const r = run({ deployFails: true });
    expect(r.status).not.toBe(0);
    expect(sequence(r.calls)).toEqual([
      'pause --status', 'pause --pause', 'pause --status', 'terraform plan', 'terraform show', 'terraform apply', 'deploy -k',
    ]);
    expect(r.outbox).toBe('PAUSED');
    expect(r.out).toContain('LEFT PAUSED');
    expect(r.out).toContain('--from-step 4');

    // The apply itself failing part-way is the same: the identity may be gone.
    rmSync(calls, { force: true });
    writeFileSync(tfvars, TFVARS_BEFORE);
    const partial = run({ applyFails: true });
    expect(partial.status).not.toBe(0);
    expect(partial.outbox).toBe('PAUSED');
    expect(partial.tfvars).not.toBe(TFVARS_BEFORE);
    expect(partial.out).toContain('LEFT PAUSED');
  });

  // Defect caught: a typed APPLY standing in for a firewall that does not admit
  // this workstation, or that the run could not read, so the deploy cannot
  // connect and strands the run part-way through its remote half.
  it('refuses the deploy, whatever is typed, unless the firewall admits this address', () => {
    for (const egress of ['uncovered', 'unknown'] as const) {
      const r = run({ egress }, [], ['APPLY', 'APPLY', 'APPLY']);
      expect(r.status, r.out).not.toBe(0);
      expect(sequence(r.calls)).not.toContain('deploy -k');
      expect(r.out).toMatch(egress === 'unknown' ? /could not be read/ : /not on the allow-list/);
      expect(r.out).toContain('authorize-operator-address.sh');
      expect(r.out).not.toMatch(/if this address is covered/);
      expect(r.out).toContain('--from-step 4');
      rmSync(calls, { force: true });
      writeFileSync(tfvars, TFVARS_BEFORE);
    }
  });

  // Defect caught: a resumed run trusts an earlier run's pause, or redoes the
  // one-way apply instead of carrying on from where it stopped.
  it('resumes from a later step, re-checking the pause and never re-applying', () => {
    writeFileSync(tfvars, TFVARS_BEFORE.replace(`ses_sender_identity = "${INTERIM}"`, `ses_sender_identity = "${CANONICAL}"`)
      .replace(`  "${INTERIM}",`, `  "${CANONICAL}",`) + 'ses_sender_on_domain_identity = true\n');
    const r = run({ outbox: 'PAUSED', stateSender: CANONICAL }, ['--from-step', '4'], []);
    expect(r.status, r.out).toBe(0);
    expect(sequence(r.calls)).toEqual([
      'pause --status', 'deploy -k', 'verify-host-env', 'verify-email', 'ssh-off-domain-count', 'pause --resume', 'pause --status',
    ]);

    // The same resume finding the outbox draining pauses it before deploying.
    rmSync(calls, { force: true });
    const drained = run({ outbox: 'DRAINING', stateSender: CANONICAL }, ['--from-step', '4'], []);
    expect(drained.status, drained.out).toBe(0);
    expect(sequence(drained.calls).slice(0, 4)).toEqual(['pause --status', 'pause --pause', 'pause --status', 'deploy -k']);
  });

  // Defect caught: a run stopped just after its apply landed names step 2 as
  // the resume point, and the resumed run then refuses the empty plan and names
  // step 2 again, so the move can only be finished by guessing a later step;
  // or an empty plan with the retirement not applied is waved through.
  it('resumes at step 2 after the apply landed, carrying on without re-applying', () => {
    writeFileSync(tfvars, TFVARS_BEFORE.replace(`ses_sender_identity = "${INTERIM}"`, `ses_sender_identity = "${CANONICAL}"`)
      .replace(`  "${INTERIM}",`, `  "${CANONICAL}",`) + 'ses_sender_on_domain_identity = true\n');
    const r = run({ outbox: 'PAUSED', stateSender: CANONICAL, plan: [] }, ['--from-step', '2'], []);
    expect(r.status, r.out).toBe(0);
    expect(sequence(r.calls)).toEqual([
      'pause --status', 'terraform plan', 'terraform show', 'deploy -k', 'verify-host-env', 'verify-email',
      'ssh-off-domain-count', 'pause --resume', 'pause --status',
    ]);
    expect(r.out).toContain('the retirement was already applied');

    rmSync(calls, { force: true });
    const notApplied = run({ outbox: 'PAUSED', stateSender: INTERIM, plan: [] }, ['--from-step', '2'], []);
    expect(notApplied.status).not.toBe(0);
    expect(notApplied.out).toMatch(/REFUSING: the plan does not retire the interim identity/);
    expect(sequence(notApplied.calls)).not.toContain('terraform apply');
    expect(sequence(notApplied.calls)).not.toContain('deploy -k');
  });

  // Defect caught: a finished cutover is run again and pauses live mail, or a
  // half-finished one is reported finished.
  it('reports a finished cutover as done and changes nothing', () => {
    writeFileSync(tfvars, TFVARS_BEFORE.replace(`ses_sender_identity = "${INTERIM}"`, `ses_sender_identity = "${CANONICAL}"`)
      .replace(`  "${INTERIM}",`, `  "${CANONICAL}",`) + 'ses_sender_on_domain_identity = true\n');
    const done = run({ stateSender: CANONICAL });
    expect(done.status, done.out).toBe(0);
    expect(done.out).toContain('Already done');
    expect(sequence(done.calls)).toEqual(['verify-host-env', 'pause --status']);

    rmSync(calls, { force: true });
    const half = run({ stateSender: CANONICAL, verifyHostFails: true });
    expect(half.status).not.toBe(0);
    expect(half.out).toContain('Finish with --from-step 3');
    expect(sequence(half.calls)).toEqual(['verify-host-env']);

    // A run that stopped before resuming the outbox is not finished either.
    rmSync(calls, { force: true });
    const stillPaused = run({ stateSender: CANONICAL, outbox: 'PAUSED' });
    expect(stillPaused.status).not.toBe(0);
    expect(stillPaused.out).not.toContain('Already done');
    expect(stillPaused.out).toContain('Finish with --from-step 3');

    // Nor is a values file that was written but never applied: the run carries
    // on to the apply rather than calling it done.
    rmSync(calls, { force: true });
    const unapplied = run({ stateSender: INTERIM });
    expect(unapplied.out).not.toContain('Already done');
    expect(sequence(unapplied.calls).slice(0, 4)).toEqual(['pause --status', 'pause --pause', 'pause --status', 'terraform plan']);
  });
});

/**
 * This run's own closing report's list of errors or warnings. Scoped to this
 * script's report, so a child that printed a report of its own cannot stand in
 * for it.
 */
function listed(out: string, heading: 'Errors' | 'Warnings' | 'Proven'): string {
  const header = out.lastIndexOf('==== Closing report: ses-sender-cutover.sh ====');
  if (header === -1) return '';
  const report = out.slice(header);
  const at = report.search(heading === 'Proven' ? /^Proven:$/m : new RegExp(`^${heading} \\(\\d+\\):$`, 'm'));
  if (at === -1) return '';
  const rest = report.slice(at);
  const end = rest.slice(1).search(/^(Errors|Warnings|Proven:|Not proven:|No errors)/m);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

const FINISHED_TFVARS = () =>
  TFVARS_BEFORE.replace(`ses_sender_identity = "${INTERIM}"`, `ses_sender_identity = "${CANONICAL}"`)
    .replace(`  "${INTERIM}",`, `  "${CANONICAL}",`) + 'ses_sender_on_domain_identity = true\n';

describe('ses-sender-cutover.sh: every problem the run met is in its closing report', () => {
  // Defect caught: the deploy's warnings stream past in the middle of a long run
  // that ends on "Production now sends as", so the operator never reads them.
  it("lists the deploy's warnings and still finishes the move", () => {
    const r = run({ deployWarns: 'stub-deploy-disk-warning' });
    expect(r.status, r.out).toBe(0);
    expect(r.outbox).toBe('DRAINING');
    expect(listed(r.out, 'Warnings')).toContain('stub-deploy-disk-warning');
  });

  // Defect caught: the host check's reason for refusing is printed in its own
  // report mid-stream, and the end of the run says only that a step failed.
  it("lists the host check's error, leaves the outbox paused and names the resume point", () => {
    const r = run({ verifyHostError: 'stub-host-sender-mismatch' });
    expect(r.status).not.toBe(0);
    expect(listed(r.out, 'Errors')).toContain('stub-host-sender-mismatch');
    expect(r.outbox).toBe('PAUSED');
    expect(r.out).toContain('--from-step 3');
  });

  // Defect caught: the already-done check discards what the host check said, so
  // the operator is told the host disagrees without being told how.
  it('lists why the host check failed when deciding whether the move is already done', () => {
    writeFileSync(tfvars, FINISHED_TFVARS());
    const r = run({ stateSender: CANONICAL, verifyHostError: 'stub-host-sender-mismatch' });
    expect(r.status).not.toBe(0);
    expect(listed(r.out, 'Errors')).toContain('stub-host-sender-mismatch');
    expect(r.out).toContain('Finish with --from-step 3');
    expect(sequence(r.calls)).toEqual(['verify-host-env']);
  });

  // Defect caught: an outbox whose state could not be read is taken for one that
  // is merely not draining, and the reason it could not be read is thrown away.
  it('lists a failed read of the outbox state with the tool message', () => {
    writeFileSync(tfvars, FINISHED_TFVARS());
    const r = run({ stateSender: CANONICAL, statusFails: 'stub-outbox-unreachable' });
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain('Already done');
    expect(listed(r.out, 'Errors')).toContain('stub-outbox-unreachable');
  });

  // Defect caught: a grep that could not compare the plan with the retirement
  // reads as finding no difference, so a plan carrying unchecked changes is
  // applied, one-way, under cover of the sender move.
  it('refuses the apply when the plan could not be compared with the retirement', () => {
    const r = run({ grepFails: true });
    expect(r.status).not.toBe(0);
    expect(sequence(r.calls)).toEqual([
      'pause --status', 'pause --pause', 'pause --status', 'terraform plan', 'terraform show', 'pause --resume', 'pause --status',
    ]);
    expect(r.outbox).toBe('DRAINING');
    expect(r.tfvars).toBe(TFVARS_BEFORE);
    expect(listed(r.out, 'Errors')).toMatch(/plan/);
  });

  // Defect caught: a command the script does not check fails after the outbox
  // was paused and before the apply, and the run ends with live mail paused and
  // the values file holding a cutover nothing applied, saying neither.
  it('resumes the outbox and restores the values file when an unchecked command fails before the apply', () => {
    const r = run({ planChmodFails: true });
    expect(r.status).not.toBe(0);
    expect(sequence(r.calls)).toEqual(['pause --status', 'pause --pause', 'pause --status', 'pause --resume', 'pause --status']);
    expect(r.outbox).toBe('DRAINING');
    expect(r.tfvars).toBe(TFVARS_BEFORE);
    expect(listed(r.out, 'Errors')).not.toBe('');
    expect(listed(r.out, 'Proven'), r.out).toMatch(/outbox/);
  });

  // Defect caught: a pause the operator declined, which changed nothing, is
  // followed by a resume prompt for a pause that never happened, and the run
  // reports live mail as still paused when it is draining.
  it('reports a declined pause as nothing changed, without resuming or claiming the outbox paused', () => {
    const r = run({ pauseDeclined: true });
    expect(r.status).not.toBe(0);
    expect(sequence(r.calls)).toEqual(['pause --status', 'pause --pause', 'pause --status']);
    expect(r.outbox).toBe('DRAINING');
    expect(r.tfvars).toBe(TFVARS_BEFORE);
    expect(listed(r.out, 'Errors')).toMatch(/could not be paused/);
    expect(r.out).not.toMatch(/still paused/);
  });
});

describe('ses-sender-cutover.sh: arguments', () => {
  // Defect caught: the move runs against staging, which has no domain identity,
  // or with no environment named at all.
  it('takes production only, named explicitly', () => {
    for (const args of [[], ['--target', 'staging']]) {
      const res = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(res.status, args.join(' ')).toBe(2);
      expect(res.stderr).toMatch(/--target/);
    }
  });

  // Defect caught: a dry run pauses mail, writes the values file or reaches AWS.
  it('changes and calls nothing on a dry run', () => {
    const env = world({});
    const res = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { env, encoding: 'utf-8', ...SPAWN_GUARD });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(calls)).toBe(false);
    expect(readFileSync(tfvars, 'utf-8')).toBe(TFVARS_BEFORE);
  });
});

describe('ses-sender-cutover.sh: the host count of mail by sender, run through the shipped half', () => {
  // Defect caught: the count missed rows that fail at send (an off-domain
  // sender in another case, or one on a look-alike domain), or counted rows
  // that send fine (an address on the domain, the default sender, mail
  // already sent, an archived list), so the resume was refused for nothing or
  // let failing mail through.
  it.skipIf(!HAVE_SQLITE3)('counts only pending mail and active lists naming a sender outside the domain', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const open = "cat <<'OFF_DOMAIN_HALF'\n";
    const start = text.indexOf(open);
    const end = text.indexOf('\nOFF_DOMAIN_HALF\n', start);
    expect(start, 'the shipped half was not found').toBeGreaterThan(-1);
    const half = text.slice(start + open.length, end + 1);
    const db = join(dir, 'host.db');
    // The two tables the half reads, with only the columns it reads.
    const made = spawnSync('sqlite3', [db, [
      'CREATE TABLE outbox_emails (status TEXT, from_identity TEXT);',
      'CREATE TABLE mailing_lists (status TEXT, from_identity TEXT);',
      "INSERT INTO outbox_emails VALUES ('pending', 'noreply@footbaghalloffame.net'),",
      "  ('pending', 'NoReply@FootbagHallOfFame.net'), ('pending', 'x@footbag.org.invalid'),",
      "  ('pending', 'x@notfootbag.org'),",
      "  ('pending', 'noreply@footbag.org'), ('pending', 'Announce@Footbag.org'), ('pending', NULL),",
      "  ('pending', 'A Member via IFPA Announcements <announce@footbag.org>'),",
      "  ('pending', 'someone@footbag.org <noreply@footbaghalloffame.net>'),",
      "  ('sent', 'noreply@footbaghalloffame.net'), ('failed', 'noreply@footbaghalloffame.net');",
      "INSERT INTO mailing_lists VALUES ('active', 'noreply@footbaghalloffame.net'),",
      "  ('active', 'announce@footbag.org'), ('active', NULL), ('archived', 'old@example.net');",
    ].join('\n')], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(made.status, made.stderr).toBe(0);
    const r = spawnSync('bash', ['-c', `DB_FILE=${JSON.stringify(db)}\nDOMAIN=footbag.org\n${half}`], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    // Five pending rows send as something other than footbag.org: the interim
    // address, the same in another case, a look-alike domain that begins with
    // footbag.org but is not it, one that ends in footbag.org but is not it, and
    // the interim address behind a name that reads like one on the domain. A
    // name before an address on the domain does not make it another sender.
    expect(r.stdout).toContain('OFF_DOMAIN_ROWS=5\n');
    expect(r.stdout).toContain('OFF_DOMAIN_LISTS=1\n');
  });
});
