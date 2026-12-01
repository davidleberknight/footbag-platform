/**
 * scripts/rehearse-bulk-send.sh -- rehearsing a staged bulk send against the
 * AWS mailbox simulator, on production only: staging's email is the adapter
 * stub, so a staging target is refused before anything runs.
 *
 * A real run needs AWS credentials, applied Terraform and live SES, none of
 * which CI has. What is pinned here is everything that decides whether the run
 * is safe and correctly aimed before any of that is reached: the argument
 * refusals, the labelled simulator addresses it would use, the pass arithmetic,
 * and the fact that a dry run sends nothing.
 *
 * The addresses are the part most worth pinning. Every recipient must resolve
 * to the simulator, because an address that does not is a real mailbox
 * receiving rehearsal traffic, and the label is what lets one run reach many
 * distinct recipients without inventing one.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/rehearse-bulk-send.sh');

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function run(args: string[]): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('argument refusals', () => {
  it('refuses to run without an environment', () => {
    // Absent and wrong read differently: one shared message would tell an
    // operator who had forgotten the flag that their value was invalid. The
    // shared check separates them and says there is no default.
    const res = run([]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("--target is required ('staging' or 'production')");
    expect(res.stderr).toMatch(/no default/);
  });

  it('refuses an environment it does not know', () => {
    const res = run(['--target', 'preview']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("--target must be 'staging' or 'production'");
  });

  it('refuses staging, whose email is the adapter stub, before anything is read or sent', () => {
    // Staging's runtime role holds no permission to send, so a staging run would
    // prove only an access denial. The refusal lands ahead of the Terraform read
    // and the identity check, and even a dry run is refused, because a plan for
    // an environment that never sends is not a plan for anything.
    for (const extra of [[], ['--dry-run']]) {
      const res = run(['--target', 'staging', ...extra]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('staging sends no real mail');
      expect(res.stderr).toContain('--target production');
      expect(res.stdout).not.toContain('Rehearsal plan');
    }
  });

  it('refuses a scenario that names no simulator mailbox', () => {
    const res = run(['--target', 'production', '--scenario', 'chaos']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('--scenario must be success, bounce, complaint or mixed');
  });

  it('refuses a message count of zero', () => {
    const res = run(['--target', 'production', '--count', '0']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('--count must be a whole number from 1 to 5000');
  });

  it('refuses a message count beyond the upper bound', () => {
    // Simulator mail costs no reputation, but it is billed per message and
    // consumes the account's send rate, so a mistyped count is a real charge
    // rather than a typo that stops at a prompt.
    const res = run(['--target', 'production', '--count', '500000']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('--count must be a whole number from 1 to 5000');
  });

  it('refuses a zero pacing interval', () => {
    // The rehearsal exists to prove the account's send rate tolerates the
    // cadence the worker releases at. Back-to-back passes measure how fast the
    // provider will refuse instead.
    const res = run(['--target', 'production', '--interval', '0']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('--interval must be a whole number of seconds, at least 1');
  });

  it('refuses a non-numeric batch size', () => {
    const res = run(['--target', 'production', '--batch', 'lots']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('--batch must be a positive whole number');
  });

  it('refuses an unknown argument rather than ignoring it', () => {
    const res = run(['--target', 'production', '--send-for-real']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('unknown arg: --send-for-real');
  });
});

describe('the dry run', () => {
  const dry = (args: string[]) => run(['--target', 'production', '--dry-run', ...args]);

  it('sends nothing and says so', () => {
    const res = dry(['--count', '3']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('Nothing was sent.');
  });

  it('addresses every message to the mailbox simulator', () => {
    const res = dry(['--count', '12', '--scenario', 'mixed']);
    const addresses = res.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.endsWith('@simulator.amazonses.com'));
    expect(addresses.length).toBe(12);
    expect(addresses.every((a) => a.endsWith('@simulator.amazonses.com'))).toBe(true);
  });

  it('gives every message its own label so one run reaches many recipients', () => {
    const res = dry(['--count', '8']);
    const addresses = new Set(
      res.stdout.split('\n').map((l) => l.trim())
        .filter((l) => l.endsWith('@simulator.amazonses.com')),
    );
    expect(addresses.size).toBe(8);
    expect(addresses.has('success+0001@simulator.amazonses.com')).toBe(true);
    expect(addresses.has('success+0008@simulator.amazonses.com')).toBe(true);
  });

  it('puts one bounce and one complaint into a mixed run and leaves the rest clean', () => {
    const res = dry(['--count', '10', '--scenario', 'mixed']);
    const addresses = res.stdout.split('\n').map((l) => l.trim()).filter((l) => l.endsWith('@simulator.amazonses.com'));
    expect(addresses.filter((a) => a.startsWith('bounce+')).length).toBe(1);
    expect(addresses.filter((a) => a.startsWith('complaint+')).length).toBe(1);
    expect(addresses.filter((a) => a.startsWith('success+')).length).toBe(8);
  });

  it('sends everything to one mailbox when the scenario names one', () => {
    const res = dry(['--count', '4', '--scenario', 'bounce']);
    const addresses = res.stdout.split('\n').map((l) => l.trim()).filter((l) => l.endsWith('@simulator.amazonses.com'));
    expect(addresses.every((a) => a.startsWith('bounce+'))).toBe(true);
  });

  it('sends nothing on a dry run even when the raw probe is asked for', () => {
    // The raw probe is a different IAM action and a different API call from the
    // rest of the run, so it is the one most tempting to reach for early. A dry
    // run must still touch nothing at all.
    const res = dry(['--count', '2', '--raw-probe']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('Nothing was sent.');
    expect(res.stdout).not.toContain('raw-MIME probe (SendRawEmail');
  });

  it('reports the pass count and the pacing it would use', () => {
    const res = dry(['--count', '12', '--batch', '5', '--interval', '30']);
    expect(res.stdout).toContain('12 in 3 pass(es) of 5, 30s apart');
    // Two gaps between three passes, not three.
    expect(res.stdout).toContain('60s of pacing');
  });

  it('counts a final short pass rather than dropping it', () => {
    const res = dry(['--count', '11', '--batch', '5']);
    expect(res.stdout).toContain('11 in 3 pass(es) of 5');
  });
});

// A real run, driven at a terminal against stand-ins for Terraform and the AWS
// CLI: the sender and configuration set come from the stand-in Terraform, every
// send lands in a call log, and a chosen address can be made to fail as a
// throttle would. Nothing real is reached.
describe('a real run against stand-ins', () => {
  const dir = createScratchDir('rehearse-bulk-send');
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$STUB_CALLS"',
    'case "$*" in',
    '  *"sts get-caller-identity"*) echo "arn:aws:sts::111122223333:assumed-role/footbag-production-runtime/s"; exit 0 ;;',
    'esac',
    'if [[ -n "${STUB_FAIL_TO:-}" && "$*" == *"ToAddresses=${STUB_FAIL_TO}"* ]]; then',
    '  echo "An error occurred (Throttling) when calling the SendEmail operation: Maximum sending rate exceeded." >&2; exit 254',
    'fi',
    'if [[ -n "${STUB_FAIL_RAW:-}" && "$*" == *"send-raw-email"* ]]; then',
    '  echo "An error occurred (AccessDenied) when calling the SendRawEmail operation: not authorized" >&2; exit 254',
    'fi',
    // The CLI prints None for a --query that matched nothing, and exits zero.
    'if [[ -n "${STUB_NO_ID_TO:-}" && "$*" == *"ToAddresses=${STUB_NO_ID_TO}"* ]]; then echo "None"; exit 0; fi',
    'if [[ -n "${STUB_NO_ID_RAW:-}" && "$*" == *"send-raw-email"* ]]; then echo ""; exit 0; fi',
    'echo "0100018f-stub-$RANDOM"',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(join(bin, 'terraform'), [
    '#!/usr/bin/env bash',
    'case "$*" in',
    '  *ses_sender_identity*) echo "interim-sender@example.org" ;;',
    '  *ses_configuration_set_bulk*) echo "footbag-production-bulk" ;;',
    '  *) echo "unexpected terraform call: $*" >&2; exit 1 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });

  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const real = (args: string[], typed: string[], extraEnv: Record<string, string> = {}) => {
    rmSync(calls, { force: true });
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      REHEARSE_BULK_SEND_AWS_BIN: join(bin, 'aws'),
      REHEARSE_BULK_SEND_TERRAFORM_BIN: join(bin, 'terraform'),
      STUB_CALLS: calls,
      ...extraEnv,
    };
    const inner = ['bash', SCRIPT, '--target', 'production', ...args].map(quote).join(' ');
    const res = spawnAtTerminal(inner, { env, cwd: process.cwd(), typed: typed.map((a) => `${a}\n`).join('') });
    const log = existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n').filter(Boolean) : [];
    return {
      status: res.status,
      out: `${res.stdout}${res.stderr}`.replace(/\r/g, ''),
      sends: log.filter((c) => /ses send-(raw-)?email/.test(c)),
    };
  };

  it('fails the run when any send fails, naming the provider error', () => {
    // An operator reading the result with exit 0 after a throttle would take
    // the account's send rate as proved when it was refused.
    const r = real(['--count', '3', '--batch', '5'], ['APPLY'], { STUB_FAIL_TO: 'success+0002@simulator.amazonses.com' });
    expect(r.sends.length, r.out).toBe(3);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/Maximum sending rate exceeded/);
    // The closing report must not tell the operator every send was accepted
    // when one of them was refused.
    expect(r.out).not.toMatch(/SES accepted all/);
  });

  it('fails a send that exits zero without a message id, and claims no acceptance for it', () => {
    // The message id is the proof SES took the message; an exit status alone
    // would count a send that returned None as accepted.
    const r = real(['--count', '3', '--batch', '5'], ['APPLY'], { STUB_NO_ID_TO: 'success+0002@simulator.amazonses.com' });
    expect(r.sends.length, r.out).toBe(3);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/SES returned no message id for the send to success\+0002@simulator\.amazonses\.com/);
    expect(r.out).not.toMatch(/SES accepted all/);
  });

  it('fails the raw probe when it exits zero without a message id', () => {
    // A raw send with no id proves no SendRawEmail grant; passing it would
    // leave the first real broadcast to find the gap.
    const r = real(['--count', '1', '--raw-probe'], ['APPLY'], { STUB_NO_ID_RAW: '1' });
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/SES returned no message id for the raw-MIME probe/);
    expect(r.out).not.toMatch(/SES accepted the raw-MIME probe/);
  });

  it('fails the run when the raw probe fails even though every simple send worked', () => {
    // A missing SendRawEmail grant is what the probe exists to find; a zero
    // exit would leave the first real broadcast to find it instead.
    const r = real(['--count', '2', '--raw-probe'], ['APPLY'], { STUB_FAIL_RAW: '1' });
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/not authorized/);
  });

  it('passes a clean run with every send accepted', () => {
    // Beside the refusals: a run that sent everything ends zero, so the
    // failure cases above fail for their own reason and not for every run.
    const r = real(['--count', '2', '--raw-probe'], ['APPLY']);
    expect(r.status, r.out).toBe(0);
    expect(r.sends.length).toBe(3);
    // The acceptance claim the refusals above withhold is made here.
    expect(r.out).toMatch(/SES accepted all 2 simulator send\(s\)/);
    expect(r.out).toMatch(/SES accepted the raw-MIME probe/);
  });

  it('sends nothing unless the operator types APPLY', () => {
    // Real mail billed to the account would otherwise go out on a mistyped
    // command, with nobody having read the plan.
    const r = real(['--count', '2'], ['no']);
    expect(r.sends, r.out).toEqual([]);
    expect(r.status).not.toBe(0);
  });

  it('points the feedback check at the recorded feedback events, not at audit rows', () => {
    // Simulator addresses match no member, so no audit row is written for
    // them: an operator following an audit query would read a working feed as
    // broken.
    const r = real(['--count', '1', '--scenario', 'bounce'], ['APPLY']);
    expect(r.out).not.toMatch(/FROM audit_entries/);
    expect(r.out).toMatch(/host-diagnostics\.sh --target production/);
    expect(r.out).toMatch(/ses-bounces --since/);
  });

  it('says on stderr when stand-ins replace Terraform and the AWS CLI', () => {
    // A stubbed run proves nothing about the estate; saying so stops its
    // output being read as a real rehearsal.
    const r = real(['--count', '1'], ['APPLY']);
    expect(r.out).toMatch(/REHEARSE_BULK_SEND_AWS_BIN/);
    expect(r.out).toMatch(/REHEARSE_BULK_SEND_TERRAFORM_BIN/);
  });
});
