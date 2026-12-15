/**
 * Contract tests for scripts/verify-prod-email.sh: the production send-path
 * validation, and the one piece of state it reports that nothing else watches.
 *
 * Two families of property are pinned here.
 *
 * The refusals, because this script sends real mail through the production
 * identity. It must refuse without an explicit profile, refuse without the
 * explicit production confirmation, refuse an argument it does not recognise
 * rather than ignoring it, and refuse a profile that does not resolve to a
 * production identity. Each of those is the difference between a verification
 * run and an unintended send.
 *
 * And the custom bounce-domain report, which exists because that setup degrades
 * silently. The failure behaviour is left at its default, so when SES cannot read
 * the bounce record it falls back to its own envelope sender instead of refusing
 * the send. Mail keeps flowing, which is the right failure for this site, but the
 * domain's authentication quietly drops to signature alignment alone and nothing
 * bounces, alarms or logs. A setup stuck pending or failed is therefore invisible
 * everywhere except in this report, so the report has to distinguish healthy from
 * unhealthy from not-yet-configured rather than collapsing them.
 *
 * Hermetic: a fake `aws` on PATH answers every call the script makes, so nothing
 * reaches AWS and no mail is sent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { spawnAtTerminal } from '../fixtures/ptySession';
import {
  HAS_SETSID, HANDED_ON_NOTE, PRODUCTION_PROMPT, detachedRun, handedOnRun,
} from '../fixtures/productionPasswordHandoff';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-prod-email.sh');

let dir: string;
let fakeBin: string;

/** The read principal every run names, and the user ARN it resolves to. */
const READ_PROFILE = 'footbag-operator';
const READ_ARN = 'arn:aws:iam::1:user/footbag-operator';

/**
 * Writes a fake `aws` that answers the calls the script makes. `arn` is the send
 * profile's identity and decides whether the production check passes; the read
 * profile resolves to `opts.readArn`. `mailFrom` is the bounce-domain status SES
 * holds once the mail-day apply has configured `mail.footbag.org` on the
 * identity, and null before it, when no bounce domain is configured at all.
 *
 * Every identity read made through any profile but the read profile is refused,
 * as the production runtime role refuses it: that role may only send.
 */
function writeFakeAws(
  arn: string,
  mailFrom: string | null,
  opts: {
    warn?: boolean;
    sesDenied?: boolean;
    domainOnly?: boolean;
    mailFromUnreadable?: boolean;
    senderUnverified?: boolean;
    readArn?: string;
    /** The domain identity's DKIM status and signing flag, or unreadable. */
    dkim?: [string, string] | 'unreadable';
    /** SES refuses every send, as it refuses an unauthorised principal. */
    sendRefused?: boolean;
    /** The send exits 0 and prints no MessageId. */
    sendEmpty?: boolean;
    /** The send exits 0 and prints None, as the CLI does for a query that matched nothing. */
    sendNone?: boolean;
  } = {},
): void {
  fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const denied = [
    '  echo "An error occurred (AccessDeniedException) when calling the GetEmailIdentity operation: not authorized" >&2',
    '  exit 254',
  ];
  fs.writeFileSync(
    path.join(fakeBin, 'aws'),
    [
      '#!/usr/bin/env bash',
      'args="$*"',
      `printf '%s\\n' "$args" >> ${JSON.stringify(path.join(dir, 'aws-calls.log'))}`,
      // `warn` puts a line on stderr beside every answer, as the CLI prints a
      // deprecation or library notice; an acknowledged fake, since what is
      // asserted is that it is never read as a status. `sesDenied` refuses the
      // identity reads to the read profile too, as a principal without the read
      // permission is refused.
      ...(opts.warn
        ? ['echo "/usr/lib/python3/dist-packages/urllib3/connectionpool.py: InsecureRequestWarning: fixture warning line" >&2']
        : []),
      `if [[ "$args" == *"get-email-identity"* && "$args" != *"--profile ${READ_PROFILE}"* ]]; then`,
      ...denied,
      'fi',
      ...(opts.sesDenied
        ? ['if [[ "$args" == *"get-email-identity"* ]]; then', ...denied, 'fi']
        : []),
      ...(opts.mailFromUnreadable
        ? [
            'if [[ "$args" == *MailFromAttributes* ]]; then',
            '  echo "An error occurred (TooManyRequestsException) when calling the GetEmailIdentity operation: Too many requests" >&2',
            '  exit 254',
            'fi',
          ]
        : []),
      // `domainOnly` is production after the sender cutover: the address has no
      // identity of its own, and SES answers for it through footbag.org.
      ...(opts.domainOnly
        ? [
            'if [[ "$args" == *"get-email-identity --email-identity noreply@"* ]]; then',
            '  echo "An error occurred (NotFoundException) when calling the GetEmailIdentity operation: Email identity <noreply@footbag.org> does not exist." >&2',
            '  exit 254',
            'fi',
          ]
        : []),
      ...(opts.dkim === 'unreadable'
        ? [
            'if [[ "$args" == *DkimAttributes* ]]; then',
            '  echo "An error occurred (TooManyRequestsException) when calling the GetEmailIdentity operation: Too many requests" >&2',
            '  exit 254',
            'fi',
          ]
        : []),
      ...(opts.sendRefused
        ? [
            'if [[ "$args" == *"send-email"* ]]; then',
            '  echo "An error occurred (AccessDenied) when calling the SendEmail operation: not authorized to send" >&2',
            '  exit 254',
            'fi',
          ]
        : []),
      ...(opts.sendEmpty ? ['[[ "$args" == *"send-email"* ]] && exit 0'] : []),
      ...(opts.sendNone ? ['[[ "$args" == *"send-email"* ]] && { echo None; exit 0; }'] : []),
      'case "$args" in',
      `  *"sts get-caller-identity"*"--profile ${READ_PROFILE}"*) echo "${opts.readArn ?? READ_ARN}" ;;`,
      `  *"sts get-caller-identity"*) echo "${arn}" ;;`,
      mailFrom === null
        ? '  *MailFromAttributes*) echo "None" ;;'
        : `  *MailFromAttributes*) printf 'mail.footbag.org\\t%s\\n' "${mailFrom}" ;;`,
      `  *VerifiedForSendingStatus*) echo "${opts.senderUnverified ? 'False' : 'True'}" ;;`,
      `  *DkimAttributes*) printf '%s\\t%s\\n' ${JSON.stringify((opts.dkim !== 'unreadable' && opts.dkim) ? opts.dkim[0] : 'SUCCESS')} ${JSON.stringify((opts.dkim !== 'unreadable' && opts.dkim) ? opts.dkim[1] : 'True')} ;;`,
      // `--query MessageId --output text` prints the id alone; each recipient
      // gets its own, so a case can tell which send a line reports.
      // An id is letters, digits and hyphens, as SES's are, whatever the label.
      '  *"send-email"*) d="${args##*ToAddresses=}"; d="${d%% *}"; d="${d%%@*}"; echo "0100019a-msg-${d//[^A-Za-z0-9-]/-}" ;;',
      '  *) echo "" ;;',
      'esac',
      'exit 0',
    ].join('\n'),
    { mode: 0o755 },
  );
}

/**
 * A terraform stand-in answering the production tree's sender output, or failing
 * as an uninitialised tree does when `sender` is null.
 */
let terraformStubs = 0;
function writeFakeTerraform(sender: string | null): string {
  const p = path.join(dir, `terraform-stub-${++terraformStubs}.sh`);
  fs.writeFileSync(p, [
    '#!/usr/bin/env bash',
    sender === null
      ? 'echo "Error: No outputs found" >&2; exit 1'
      : `if [[ "$*" == *"output -raw ses_sender_identity"* ]]; then echo ${JSON.stringify(sender)}; exit 0; fi; exit 1`,
  ].join('\n'), { mode: 0o755 });
  return p;
}

/** Names the read profile, as every caller does, unless the case names its own. */
function withRead(args: string[]): string[] {
  return args.includes('--read-profile') ? args : [...args, '--read-profile', READ_PROFILE];
}

/**
 * The run at a terminal, typing APPLY at each confirmation, with --yes dropped:
 * the inbox and suppression legs refuse --yes. A leg that reaches the host is
 * first asked for the production host sudo password, which `password` types;
 * the terminal shows both streams as one.
 */
function atTerminal(args: string[], env: NodeJS.ProcessEnv, password?: string) {
  const word = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const command = ['bash', SCRIPT, ...args.filter((a) => a !== '--yes')].map(word).join(' ');
  const typed = [...(password !== undefined ? [`${password}\n`] : []), ...Array(4).fill('APPLY\n')];
  const t = spawnAtTerminal(command, { typed, env });
  const out = (t.stdout ?? '').replace(/\r\n/g, '\n');
  return { status: t.status, stdout: out, stderr: out };
}

const refusesYes = (args: string[]) =>
  args.includes('--yes') && (args.includes('--inbox') || args.includes('--suppression-proof'));

function run(
  args: string[],
  extraEnv: Record<string, string> = {},
  opts: { noReadProfile?: boolean } = {},
): ReturnType<typeof spawnSync> {
  if (refusesYes(args)) {
    return atTerminal(opts.noReadProfile ? args : withRead(args), {
      ...process.env,
      ...awsIdentityStubEnv(dir),
      TF_OUTPUT_BIN: writeFakeTerraform('noreply@footbag.org'),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      ...extraEnv,
    }) as unknown as ReturnType<typeof spawnSync>;
  }
  return spawnSync('bash', [SCRIPT, ...(opts.noReadProfile ? args : withRead(args))], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ...awsIdentityStubEnv(dir),
      TF_OUTPUT_BIN: writeFakeTerraform('noreply@footbag.org'),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      ...extraEnv,
    },
    ...SPAWN_GUARD,
  });
}

/** Every `ses send-email` call the fake received, one line each. */
function sends(): string[] {
  const log = path.join(dir, 'aws-calls.log');
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('send-email'));
}

beforeEach(() => {
  dir = createScratchDir('verify-prod-email');
  writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS');
});

afterEach(() => {
  removeScratch(dir);
});

describe('verify-prod-email.sh proves each send by the MessageId SES returns', () => {
  // Defect caught: a send listed as proved with nothing tying it to a message
  // SES accepted, so the report cannot be matched to SES's own records.
  it('names the MessageId of the simulator send', () => {
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(report(r)).toContain('to the mailbox simulator was accepted as MessageId 0100019a-msg-success');
  });

  // Defect caught: a refused send (here, a principal not allowed to send)
  // listed as accepted, because the failure inside the printed line was never
  // seen; the run must fail and claim nothing.
  it('fails, claiming no send, when SES refuses it', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { sendRefused: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toContain('not authorized to send');
    expect(report(r)).not.toContain('was accepted');
  });

  // Defect caught: a send that returned no MessageId counted as proved, when
  // the id is the proof.
  it('fails, claiming no send, when SES returns no MessageId', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { sendEmpty: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toContain('SES refused the send to the mailbox simulator');
    expect(report(r)).not.toContain('was accepted');
  });

  // Defect caught: the CLI's "None" (exit 0, a query that matched nothing)
  // taken for a MessageId, so a send with no id reads as proved; for the
  // suppression proof, a bounce that never went out.
  it('fails, claiming no send, when SES answers None', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { sendNone: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toContain('SES refused the send to the mailbox simulator');
    expect(report(r)).not.toContain('was accepted');
  });

  // Defect caught: a send to a named address asking the operator to find it in
  // a mailbox, rather than being proved like every other send. The named
  // address stays for the work-queue groups after the mail move.
  it('proves a send to --inbox by its MessageId and asks nothing about arrival', () => {
    const r = run(['--profile', 'footbag-production', '--yes', '--inbox', 'queue-platform@example.invalid']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(sends().some((s) => s.includes('ToAddresses=queue-platform@example.invalid'))).toBe(true);
    expect(report(r)).toContain('a send to queue-platform@example.invalid was accepted as MessageId 0100019a-msg-queue-platform');
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/arriv|Show original/i);
  });

  // Defect caught: the readiness step still asking for an inbox at the
  // terminal; the flag is gone, and a command still naming it fails loudly.
  it('refuses --inbox-from-tty as an unknown flag and sends nothing', () => {
    const r = run(['--profile', 'footbag-production', '--yes', '--inbox-from-tty']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown arg: --inbox-from-tty/);
    expect(sends()).toEqual([]);
  });
});

/**
 * Whether mail is signed is read from the identity's DKIM status, not from a
 * person reading a message's headers. Before the sender cutover production
 * sends under its own address identity, which SES signs for amazonses.com;
 * after it, the domain identity must read SUCCESS with signing on.
 */
describe('verify-prod-email.sh DKIM signing report', () => {
  // Defect caught: a domain sender proved without its signing being read.
  it('proves the domain signs every message when DKIM reads SUCCESS with signing on', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true });
    const r = run(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toContain('DKIM signing: footbag.org signs every message (Easy DKIM SUCCESS, signing on)');
    const reads = fs.readFileSync(path.join(dir, 'aws-calls.log'), 'utf8').split('\n').filter((l) => l.includes('DkimAttributes'));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('--email-identity footbag.org');
  });

  // Defect caught: a domain whose keys SES has not found, or whose signing is
  // off, passing while its mail goes out unsigned for the domain.
  it.each([
    ['DKIM not yet found', ['PENDING', 'True']],
    ['signing switched off', ['SUCCESS', 'False']],
  ] as const)('fails on %s, and still sends', (_label, dkim) => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true, dkim: [...dkim] });
    const r = run(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(new RegExp(`DKIM on identity 'footbag\\.org' reads ${dkim[0]}, signing ${dkim[1] === 'True' ? 'on' : 'off'}`));
    expect(sends().length).toBeGreaterThan(0);
  });

  // Defect caught: an unreadable DKIM status taken as signing on.
  it('fails when the DKIM status cannot be read', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true, dkim: 'unreadable' });
    const r = run(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/DKIM[^\n]*TooManyRequestsException/);
  });

  // Defect caught: the interim address sender failing a domain check it cannot
  // pass before the sender cutover.
  it('reports SES signing for amazonses.com while the sender is its own address identity', () => {
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toContain('DKIM signing: SES signs for amazonses.com until the sender moves onto the domain identity');
    // Defect caught: signing listed as proved when nothing was read to prove
    // it; until the cutover there is no domain signing to read.
    expect(report(r).split('Not proven:')[0]).not.toContain('amazonses.com');
    expect(report(r)).toMatch(/Not proven:[^]*signing for footbag\.org/);
  });
});

/**
 * The bounce probe proves the feed by reading the feed's own record of the
 * probe, by its MessageId, for up to five minutes, rather than printing a
 * command for the operator to run later.
 */
describe('verify-prod-email.sh bounce probe', () => {
  function diagnostics(lines: string): string {
    const p = path.join(dir, 'host-diagnostics.sh');
    // Each read records the password it was handed, as the real diagnostics
    // take it, in a log of its own so the call count stays one line per read.
    fs.writeFileSync(p, [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(dir, 'diagnostics.log'))}`,
      'pw="(not handed)"',
      '[[ "${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" == 1 ]] && { IFS= read -r pw || true; }',
      `printf '%s\\n' "$pw" >> ${JSON.stringify(path.join(dir, 'diagnostics-handed.log'))}`,
      `n="$(wc -l < ${JSON.stringify(path.join(dir, 'diagnostics.log'))})"`,
      lines,
    ].join('\n'), { mode: 0o755 });
    return p;
  }
  /**
   * The probe reads the production host, so the run is handed the password as
   * a calling run (the readiness sitting) hands it; `withhold` runs it with no
   * terminal and nothing handed on.
   */
  const probe = (standIn: string, wait = '120', withhold = false) => {
    fs.writeFileSync(path.join(fakeBin, 'ssh'), [
      '#!/usr/bin/env bash',
      'if [[ "$1" == -G ]]; then printf "hostname 203.0.113.10\\nuser footbag\\nport 22\\n"; exit 0; fi',
      'echo "bare ssh refused in this suite: $*" >&2',
      'exit 255',
    ].join('\n'), { mode: 0o755 });
    const args = ['bash', SCRIPT, ...withRead(['--profile', 'footbag-production', '--yes', '--bounce-probe'])];
    const env = {
      ...process.env,
      ...awsIdentityStubEnv(dir),
      TF_OUTPUT_BIN: writeFakeTerraform('noreply@footbag.org'),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      VERIFY_PROD_EMAIL_HOST_DIAGNOSTICS: standIn,
      VERIFY_PROD_EMAIL_BOUNCE_WAIT_SECS: wait,
      VERIFY_PROD_EMAIL_POLL_SECS: '0',
    };
    return withhold ? detachedRun(args, env) : handedOnRun(args, PROBE_PW, env);
  };
  const PROBE_PW = 'fixture-production-sudo-password';

  // Defect caught: each feed read asking the operator for the production
  // password again, refusing because its output is captured, or being handed
  // nothing and failing at sudo on the host as a wrong password.
  it.skipIf(!HAS_SETSID)('hands every feed read the password the run was given', () => {
    const r = probe(diagnostics([
      'if (( n < 2 )); then echo "NO BOUNCE processed after x"; exit 3; fi',
      'echo "BOUNCE 2026-12-10T10:00:05Z evt-1 mail=0100019a-msg-bounce"; exit 0',
    ].join('\n')));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(HANDED_ON_NOTE);
    expect(r.stderr).not.toContain(PRODUCTION_PROMPT);
    expect(fs.readFileSync(path.join(dir, 'diagnostics-handed.log'), 'utf8')).toBe(`${PROBE_PW}\n${PROBE_PW}\n`);
  });

  // Defect caught: a probe that sends real mail and only then finds it has no
  // password to read the feed with, so the send is spent proving nothing.
  it.skipIf(!HAS_SETSID)('sends nothing when it has no production password to read the feed with', () => {
    const r = probe(diagnostics('exit 0'), '120', true);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(sends()).toHaveLength(0);
  });

  // Defect caught: the probe reported as proved on the send alone, with the
  // feed never read.
  it('proves the feed recorded the probe once its MessageId appears', () => {
    const r = probe(diagnostics([
      'if (( n < 2 )); then echo "NO BOUNCE processed after x"; exit 3; fi',
      'echo "BOUNCE 2026-12-10T10:00:05Z evt-1 mail=0100019a-msg-bounce"; exit 0',
    ].join('\n')));
    expect(r.status, String(r.stderr)).toBe(0);
    expect(report(r)).toContain('the bounce feed recorded the probe (MessageId 0100019a-msg-bounce)');
    const calls = fs.readFileSync(path.join(dir, 'diagnostics.log'), 'utf8').split('\n').filter(Boolean);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^--target production ses-bounces --since \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  // Defect caught: an earlier probe's bounce, already in the feed, passing for
  // this one.
  it('fails when the feed holds only other bounces once the wait is over', () => {
    // One of them carries an id that merely begins with the probe's.
    const r = probe(diagnostics([
      'echo "BOUNCE 2026-12-10T09:00:00Z evt-0 mail=0100019a-older"',
      'echo "BOUNCE 2026-12-10T09:00:01Z evt-1 mail=0100019a-msg-bounce-other"; exit 0',
    ].join('\n')), '0');
    expect(r.status).toBe(1);
    expect(report(r)).toContain('the bounce feed recorded no bounce within 5 minutes of the probe');
  });

  // Defect caught: a feed that could not be read waited on as if it were empty.
  it('fails at once when the feed cannot be read', () => {
    const r = probe(diagnostics('echo "ssh: connect refused" >&2; exit 1'));
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/the bounce feed could not be read \(exit 1\)/);
    expect(fs.readFileSync(path.join(dir, 'diagnostics.log'), 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
  });
});

describe('verify-prod-email.sh refusals', () => {
  it('refuses without a profile, rather than picking one up from the environment', () => {
    const r = run(['--yes']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--profile .* is required/);
  });

  it('sends nothing without a typed confirmation on a terminal', () => {
    // An unattended run would send real mail through the production identity
    // with nobody having agreed to it.
    const r = run(['--profile', 'footbag-production']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Not confirmed; nothing was sent/);
    expect(sends()).toEqual([]);
  });

  it('an exported ASSUME_YES does not stand in for the confirmation', () => {
    // A variable left in the operator's shell must not send production mail.
    const r = run(['--profile', 'footbag-production'], { ASSUME_YES: 'yes' });
    expect(r.status).toBe(1);
    expect(sends()).toEqual([]);
  });

  it('refuses an argument it does not recognise rather than ignoring it', () => {
    const r = run(['--profile', 'p', '--yes', '--send-everything']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown arg/);
  });

  // Defect caught: before the sender cutover, the check sends as the canonical
  // address production does not use, so a green run proves nothing about the
  // interim sender that real mail goes out under.
  it('sends as the sender production is configured with, not the canonical address', () => {
    const r = run(['--profile', 'footbag-production', '--yes'], {
      TF_OUTPUT_BIN: writeFakeTerraform('noreply@interim.example'),
    });
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toContain('Sender: noreply@interim.example');
    expect(sends().length).toBeGreaterThan(0);
    expect(sends().every((l) => l.includes('--from noreply@interim.example'))).toBe(true);
  });

  // Defect caught: an unreadable output silently falls back to a guessed sender.
  it('refuses when the configured sender cannot be read, and names --sender', () => {
    const r = run(['--profile', 'footbag-production', '--yes'], { TF_OUTPUT_BIN: writeFakeTerraform(null) });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/could not read the sender production sends as/);
    expect(r.stderr).toMatch(/--sender <address>/);
    expect(sends()).toEqual([]);

    const named = run(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--yes'], {
      TF_OUTPUT_BIN: writeFakeTerraform(null),
    });
    expect(named.status, String(named.stderr)).toBe(0);
  });

  it('refuses a profile that does not resolve to a production identity', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-staging-runtime', 'SUCCESS');
    const r = run(['--profile', 'wrong', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not resolve to a footbag-production identity/);
  });

  // Defect caught: a run with no principal able to read the identity, which as
  // the send-only runtime role can never see the bounce domain, so the check
  // could not tell a healthy mail day from a broken one.
  it('refuses without a read profile and sends nothing', () => {
    const r = run(['--profile', 'footbag-production', '--yes'], {}, { noReadProfile: true });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--read-profile .* is required/);
    expect(sends()).toEqual([]);
  });

  // Defect caught: the identity read in another account, whose healthy bounce
  // domain says nothing about the production identity mail is sent through.
  it('refuses a read profile in another account than the send profile', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', {
      readArn: 'arn:aws:iam::2:user/footbag-operator',
    });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not in the account the send profile is in/);
    expect(sends()).toEqual([]);
  });
});

/**
 * The outbox leg, end to end against stand-ins: it opens a privileged session on
 * the production host, so it must go through the shared library's announced ssh
 * client (the one the host-identity check used), and of the credential file
 * redirected in, only the password line may reach the host, because the remote
 * bash runs every later line as root.
 *
 * This file puts its own `ssh` in front of PATH, visibly: it answers only the
 * configuration lookup the alias and account checks make, with the shared
 * account and a documentation address, and refuses to connect. A leg that
 * reached for the bare client instead of the announced one fails here.
 */
describe('verify-prod-email.sh outbox leg', () => {
  it('runs through the announced ssh client and sends only the password line', () => {
    const sessions = path.join(dir, 'sessions');
    fs.writeFileSync(
      path.join(fakeBin, 'ssh'),
      [
        '#!/usr/bin/env bash',
        'if [[ "$1" == -G ]]; then printf "hostname 203.0.113.10\\nuser footbag\\nport 22\\n"; exit 0; fi',
        'echo "bare ssh refused in this suite: $*" >&2',
        'exit 255',
      ].join('\n'),
      { mode: 0o755 },
    );
    const standIn = path.join(dir, 'ssh-stand-in.sh');
    fs.writeFileSync(
      standIn,
      [
        '#!/usr/bin/env bash',
        `mkdir -p ${JSON.stringify(sessions)}`,
        `f="$(mktemp ${JSON.stringify(path.join(sessions, 'session.XXXXXX'))})"`,
        'cat > "$f"',
        'case "$*" in *footbag-host-identity*)',
        '  printf -- "---FOOTBAG-HOST-ENV---\\nproduction\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n"',
        'esac',
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );
    const knownHosts = path.join(dir, 'known_hosts');
    fs.writeFileSync(knownHosts, 'footbag-production ssh-ed25519 AAAAstub\n', { mode: 0o600 });

    // A named address beside --outbox gets its own direct send; the outbox row
    // still goes to the simulator, which proves the chain with no mailbox.
    const r = atTerminal(withRead(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--outbox', '--inbox', 'queue-platform@example.invalid', '--yes']), {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      FOOTBAG_HOST_SSH_BIN: standIn,
      FOOTBAG_KNOWN_HOSTS: knownHosts,
    }, 'stub-sudo-pass');
    expect(r.status, String(r.stderr)).toBe(0);

    const streams = fs.readdirSync(sessions).map((f) => fs.readFileSync(path.join(sessions, f), 'utf8'));
    // The host's identity, then the outbox smoke itself.
    expect(streams).toHaveLength(2);
    expect(streams.some((s) => s.includes(`SMOKE_TO=success@simulator.amazonses.com`))).toBe(true);
    for (const s of streams) {
      expect(s.split('\n')[0]).toBe('stub-sudo-pass');
    }
    // Defect caught: the production password asked for once per session, or
    // echoed on the terminal as it is typed.
    expect(r.stdout.split(PRODUCTION_PROMPT)).toHaveLength(2);
    expect(r.stdout).not.toContain('stub-sudo-pass');
  });
});

/**
 * The suppression proof: a setup session on the host, then the bounce sent
 * through SES to the address setup used, then a check session. The stand-in
 * host answers each phase with the GATE line the in-container proof prints,
 * and logs each session into the same call log the fake aws writes, so the
 * order of the three steps is read from one record.
 */
describe('verify-prod-email.sh suppression proof', () => {
  function proofRun(
    phaseRc: { setup?: number; check?: number; delete?: number } = {},
    opts: { bounceRefused?: boolean } = {},
  ) {
    const callLog = path.join(dir, 'aws-calls.log');
    if (opts.bounceRefused) {
      // SES refuses the send to the member's address alone, after setup has
      // made the member, while the simulator send before it goes through.
      fs.renameSync(path.join(fakeBin, 'aws'), path.join(fakeBin, 'aws-answering'));
      fs.writeFileSync(
        path.join(fakeBin, 'aws'),
        [
          '#!/usr/bin/env bash',
          'if [[ "$*" == *"send-email"*"ToAddresses=bounce+suppression-proof-"* ]]; then',
          `  printf '%s\\n' "$*" >> ${JSON.stringify(callLog)}`,
          '  echo "An error occurred (Throttling) when calling the SendEmail operation: Maximum sending rate exceeded." >&2',
          '  exit 254',
          'fi',
          `exec ${JSON.stringify(path.join(fakeBin, 'aws-answering'))} "$@"`,
        ].join('\n'),
        { mode: 0o755 },
      );
    }
    fs.writeFileSync(
      path.join(fakeBin, 'ssh'),
      [
        '#!/usr/bin/env bash',
        'if [[ "$1" == -G ]]; then printf "hostname 203.0.113.10\\nuser footbag\\nport 22\\n"; exit 0; fi',
        'echo "bare ssh refused in this suite: $*" >&2',
        'exit 255',
      ].join('\n'),
      { mode: 0o755 },
    );
    const standIn = path.join(dir, 'ssh-stand-in.sh');
    fs.writeFileSync(
      standIn,
      [
        '#!/usr/bin/env bash',
        'stream="$(cat)"',
        'case "$*" in *footbag-host-identity*)',
        '  printf -- "---FOOTBAG-HOST-ENV---\\nproduction\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n"; exit 0',
        'esac',
        'phase="$(sed -n "s/^PROOF_PHASE=//p" <<< "$stream")"',
        'addr="$(sed -n "s/^PROOF_ADDRESS=//p" <<< "$stream")"',
        `printf 'SSH %s %s\\n' "$phase" "$addr" >> ${JSON.stringify(callLog)}`,
        'if [[ "$(head -n1 <<< "$stream")" != "stub-sudo-pass" ]]; then echo "password not first" >&2; exit 9; fi',
        `case "$phase" in`,
        `  setup) echo "GATE: SUPPRESSION-SETUP PASS: member mbr_stub on 1 list(s)"; exit ${phaseRc.setup ?? 0} ;;`,
        `  check) echo "GATE: SUPPRESSION-PROOF PASS"; exit ${phaseRc.check ?? 0} ;;`,
        `  delete) echo "GATE: SUPPRESSION-DELETE PASS: account mbr_stub deleted"; exit ${phaseRc.delete ?? 0} ;;`,
        'esac',
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );
    const knownHosts = path.join(dir, 'known_hosts');
    fs.writeFileSync(knownHosts, 'footbag-production ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const r = atTerminal(withRead(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--suppression-proof', '--yes']), {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      FOOTBAG_HOST_SSH_BIN: standIn,
      FOOTBAG_KNOWN_HOSTS: knownHosts,
    }, 'stub-sudo-pass');
    const log = fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : [];
    return { r, log };
  }

  it('sets up the member, bounces the address setup used, then checks, in that order', () => {
    // The bounce must reach the address the member holds, and only after the
    // member exists: sent first, it bounces an address nobody holds and the
    // check can only time out.
    const { r, log } = proofRun();
    expect(r.status, String(r.stderr)).toBe(0);
    const steps = log.filter((l) => l.startsWith('SSH ') || /ToAddresses=bounce\+suppression-proof-/.test(l));
    expect(steps).toHaveLength(3);
    const addr = steps[0].split(' ')[2];
    expect(addr).toMatch(/^bounce\+suppression-proof-[0-9]{14}-[0-9]{4}@simulator\.amazonses\.com$/);
    expect(steps[0]).toBe(`SSH setup ${addr}`);
    expect(steps[1]).toContain(`ToAddresses=${addr}`);
    expect(steps[2]).toBe(`SSH check ${addr}`);
    // The check deleted the member itself, so a further deletion session would
    // only cost a second privileged login on production.
    expect(log.some((l) => l.startsWith('SSH delete'))).toBe(false);
    expect(report(r)).toMatch(/the next routine send to it was withheld/);
  });

  it('deletes the member when the bounce send is refused after setup, and still fails', () => {
    const { r, log } = proofRun({}, { bounceRefused: true });
    // A refused send is not a proof; passing here would claim suppression
    // nothing exercised.
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/SES refused the send to the disposable member's bounce address/);
    const sessions = log.filter((l) => l.startsWith('SSH '));
    const addr = sessions[0]!.split(' ')[2];
    // Without the deletion the synthetic member would stay live on production,
    // with nothing else that removes it.
    expect(sessions).toEqual([`SSH setup ${addr}`, `SSH delete ${addr}`]);
    // The registered cleanup's text is printed when it fails, so it must never
    // carry the password the sessions stream.
    expect(`${String(r.stdout)}${String(r.stderr)}`).not.toContain('stub-sudo-pass');
  });

  it('fails naming the deletion when the cleanup could not delete the member', () => {
    const { r, log } = proofRun({ check: 1, delete: 1 });
    expect(r.status).toBe(1);
    expect(log.filter((l) => l.startsWith('SSH delete'))).toHaveLength(1);
    // A failed deletion missing from the report would leave the operator
    // unaware that a synthetic member is still live on production.
    expect(report(r)).toMatch(/the disposable member's deletion on footbag-production .*: exit 1/);
  });

  it('sends no bounce when the member could not be set up, and still runs the deletion', () => {
    // A bounce with no member behind it proves nothing and spends a send.
    const { r, log } = proofRun({ setup: 1 });
    expect(r.status).toBe(1);
    expect(log.some((l) => /ToAddresses=bounce\+suppression-proof-/.test(l))).toBe(false);
    expect(log.some((l) => l.startsWith('SSH check'))).toBe(false);
    // A setup cut short (an interrupt mid-session) can leave an account its own
    // failure path never reached; the deletion is what removes it.
    expect(log.filter((l) => l.startsWith('SSH delete'))).toHaveLength(1);
  });

  it('fails when the check does not read every write, and deletes the member', () => {
    // An accepted bounce is not suppression; the check's verdict is the proof.
    const { r, log } = proofRun({ check: 1 });
    expect(r.status).toBe(1);
    expect(report(r)).not.toMatch(/the next routine send to it was withheld/);
    // A check that failed before its own deletion would otherwise leave the
    // member live.
    expect(log.filter((l) => l.startsWith('SSH delete'))).toHaveLength(1);
  });
});

/** The closing report's verdict and the lists above it, all on stderr. */
function report(r: { stderr: string | Buffer | null }): string {
  const err = String(r.stderr);
  const at = err.indexOf('==== Closing report: verify-prod-email.sh ====');
  expect(at, err).toBeGreaterThanOrEqual(0);
  return err.slice(at);
}

/**
 * After the mail-day apply SES holds a bounce domain on the identity, and launch
 * waits on this check proving it aligns; before it there is no bounce domain to
 * judge. Which side a run is on is read from SES itself, never from a flag.
 */
describe('verify-prod-email.sh custom bounce-domain report', () => {
  // Defect caught: a healthy mail day reported as a failure, or proven without
  // being listed, so the operator cannot tell what the run established.
  it('lists a healthy bounce domain as proven and passes', () => {
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/Custom bounce domain: healthy/);
    expect(report(r)).toMatch(/No errors or warnings\.[\s\S]*Proven:[\s\S]*mail\.footbag\.org/);
  });

  // Defect caught: after the mail switch, a failed bounce domain printed and then
  // followed by success, so launch proceeds on mail that does not align.
  it('fails the run on an unhealthy bounce domain after the mail switch, and still sends', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'FAILED');
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/Custom bounce domain: FAILED -- NOT healthy/);
    expect(r.stdout).toMatch(/mail still goes\s+out but cannot align/);
    expect(report(r)).toMatch(/Errors \(1\):\n  - [^\n]*mail\.footbag\.org[^\n]*FAILED/);
    // The send legs still run, so the report also proves sending works.
    expect(sends().length).toBeGreaterThan(0);
  });

  // Defect caught: SES not having found the bounce record yet read as a pass, on
  // the one run launch waits on to prove alignment.
  it('fails the run while SES has not yet found the bounce domain', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'PENDING');
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/Errors \(1\):\n  - [^\n]*PENDING/);
  });

  // Defect caught: an unreadable bounce domain treated as absent, which reads as
  // "before the mail switch" and passes a run that proved nothing.
  it('fails the run when the bounce domain cannot be read', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { mailFromUnreadable: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/Errors \(1\):\n  - [^\n]*TooManyRequestsException/);
  });

  // Defect caught: a read principal that cannot read the identity let through
  // as "sending anyway", so neither the sender nor the bounce domain is checked.
  it('refuses before sending when the read profile cannot read the identity', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { sesDenied: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/AccessDeniedException/);
    expect(sends()).toEqual([]);
  });

  // Defect caught: mail sent as an address SES has not verified, whose refusal
  // then reads like a permissions problem rather than the verification it is.
  it('refuses before sending when the sender is not verified', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { senderUnverified: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/Errors \(\d+\):\n  - [^\n]*not verified for sending[^\n]*status: False/);
    expect(sends()).toEqual([]);
  });

  // Defect caught: the identity read through the send-only runtime role, which is
  // always refused, or a send made through the read principal, which proves
  // nothing about the role production sends as.
  it('reads the identity through the read profile and sends through the send profile', () => {
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    const calls = fs.readFileSync(path.join(dir, 'aws-calls.log'), 'utf8').split('\n');
    const reads = calls.filter((l) => l.includes('get-email-identity'));
    expect(reads.length).toBeGreaterThan(0);
    for (const l of reads) expect(l, l).toContain(`--profile ${READ_PROFILE}`);
    expect(sends().length).toBeGreaterThan(0);
    for (const l of sends()) expect(l, l).toContain('--profile footbag-production');
    for (const l of sends()) expect(l, l).not.toContain(`--profile ${READ_PROFILE}`);
  });

  it('reads the statuses, not a warning the CLI prints beside them', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { warn: true });
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/Sender identity: noreply@\S+ \(verified\)/);
    expect(r.stdout).toMatch(/Custom bounce domain: healthy/);
  });

  // Defect caught: on the day sending moves under the domain identity, the check
  // reports the canonical sender missing and refuses to prove the move worked.
  it('reads a sender with no identity of its own through its domain', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true });
    const r = run(['--profile', 'footbag-production', '--sender', 'noreply@footbag.org', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/Sender identity: noreply@footbag\.org \(verified through the footbag\.org domain identity\)/);
    expect(r.stdout).toMatch(/Custom bounce domain: healthy/);
    const reads = fs.readFileSync(path.join(dir, 'aws-calls.log'), 'utf8').split('\n')
      .filter((l) => l.includes('MailFromAttributes'));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('--email-identity footbag.org');
  });

  // Defect caught: every run before the mail switch failing or warning about a
  // bounce domain nobody has configured yet, which trains the operator to read
  // past the report.
  it('passes cleanly before the mail switch, when no bounce domain is configured', () => {
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', null);
    const r = run(['--profile', 'footbag-production', '--yes']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/Custom bounce domain: not configured/);
    expect(report(r)).toMatch(/No errors or warnings\./);
    // Nothing about a bounce domain is claimed; the healthy case above is the
    // control showing the same report does list it once one is configured.
    expect(report(r)).not.toMatch(/mail\.footbag\.org/);
  });
});

/**
 * The DMARC alignment read: whether mail from the sender passes DMARC, judged
 * from SES and the published policy, sending nothing. A stand-in dig answers
 * the public resolver's read of the policy record.
 */
describe('verify-prod-email.sh DMARC alignment read', () => {
  function fakeDig(answer: string, rc = 0): string {
    const p = path.join(dir, 'dig');
    const answerFile = path.join(dir, 'dig-answer.txt');
    fs.writeFileSync(answerFile, answer === '' ? '' : `${answer}\n`);
    fs.writeFileSync(p, [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(dir, 'dig-calls.log'))}`,
      `cat ${JSON.stringify(answerFile)}`,
      `exit ${rc}`,
    ].join('\n'), { mode: 0o755 });
    return p;
  }
  const align = (dig: string, sender = 'noreply@footbag.org') =>
    run(['--profile', 'footbag-production', '--sender', sender, '--dmarc-alignment'], { FOOTBAG_DIG_BIN: dig });
  const POLICY = '"v=DMARC1; p=none; rua=mailto:dmarc-reports@footbag.org"';

  it('passes a domain sender that signs for its From domain under a published policy, sending nothing', () => {
    // The positive case; and it must send nothing, since nobody confirmed a send.
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true });
    const r = align(fakeDig(POLICY));
    expect(r.status, String(r.stderr)).toBe(0);
    expect(report(r)).toMatch(/carries a DKIM signature for footbag\.org, aligned with its From line/);
    expect(report(r)).toMatch(/publishes one DMARC record with a policy/);
    expect(sends()).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'dig-calls.log'), 'utf8')).toMatch(/@8\.8\.8\.8 _dmarc\.footbag\.org TXT/);
  });

  it('fails while the sender is still its own address identity', () => {
    // Before the cutover SES signs for amazonses.com; reading that as aligned
    // would pass a sender whose mail fails DMARC at every receiver.
    const r = align(fakeDig(POLICY), 'noreply@footbag.org');
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/still its own address identity/);
  });

  it('fails when the domain identity does not sign', () => {
    // Unsigned mail aligns on nothing but SPF; the signature is the route the
    // proof rests on.
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true, dkim: ['SUCCESS', 'False'] });
    const r = align(fakeDig(POLICY));
    expect(r.status).toBe(1);
    expect(report(r)).not.toMatch(/aligned with its From line/);
  });

  it('fails when the public resolver serves no DMARC record, or two', () => {
    // With no record, or more than one, receivers apply no policy at all.
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true });
    const none = align(fakeDig(''));
    expect(none.status).toBe(1);
    expect(report(none)).toMatch(/serves 0 DMARC records/);
    const two = align(fakeDig(`${POLICY}\n"v=DMARC1; p=reject"`));
    expect(two.status).toBe(1);
    expect(report(two)).toMatch(/serves 2 DMARC records/);
  });

  it('fails when the policy record cannot be read, rather than reading it as absent', () => {
    // A resolver timeout is not a missing record; either way nothing is proved.
    writeFakeAws('arn:aws:iam::1:role/footbag-production-runtime', 'SUCCESS', { domainOnly: true });
    const r = align(fakeDig(';; connection timed out; no servers could be reached', 9));
    expect(r.status).toBe(1);
    expect(report(r)).toMatch(/could not be read from 8\.8\.8\.8/);
  });

  it('refuses to combine the read with a sending leg', () => {
    // A run asking for both would send mail nobody confirmed in a mode that
    // promises to send nothing.
    const r = run(['--profile', 'footbag-production', '--dmarc-alignment', '--bounce-probe']);
    expect(r.status).toBe(2);
    expect(sends()).toEqual([]);
  });
});
