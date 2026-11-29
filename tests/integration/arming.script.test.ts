/**
 * scripts/arming.sh and scripts/production-live-marker.sh — the
 * operator paths that arm and disarm payments and move the go-live marker.
 *
 * A real run applies Terraform, deploys to a host, and writes Parameter Store,
 * none of which CI can exercise. What is pinned here is everything that
 * decides whether the run is safe before any of that happens: the argument
 * refusals, the order the plan states, the refusal to write a values file that
 * resolves inside this repository, the surgical rewrite of a single tfvars
 * scalar, and the confirmation that a disarm cannot proceed without the Stripe
 * endpoint being disabled first.
 *
 * The arming script's synthetic --tfvars mode rewrites a local file and stops
 * before Terraform and the deploy; the marker script's --dry-run prints its
 * plan without reaching AWS.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { requireToolInCI } from '../fixtures/toolAvailability';

const ARMING = join(process.cwd(), 'scripts/arming.sh');
const MARKER = join(process.cwd(), 'scripts/production-live-marker.sh');

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function run(script: string, args: string[], input = ''): RunResult {
  const result = spawnSync('bash', [script, ...args], {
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
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'footbag-test-arming-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

let fileCounter = 0;
function writeTfvars(lines: string[]): string {
  fileCounter += 1;
  const p = join(tmpDir, `vars-${fileCounter}.tfvars`);
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

const BASE_TFVARS = [
  'environment      = "production"',
  'operator_cidrs   = ["203.0.113.7/32"]',
  'payments_armed   = "dark"',
  'email_send_armed = "dark"',
];

// A dry run resolves the values file before it prints anything, and the real
// one is a gitignored symlink into the maintainers' private checkout, so it is
// absent on any machine that does not hold that checkout. Every dry run under
// test therefore supplies a synthetic values file; without one the script exits
// on the missing path and none of the plan text these tests read is produced.
function dryRun(args: string[], tfvarsLines: string[] = BASE_TFVARS): RunResult {
  return run(ARMING, [...args, '--tfvars', writeTfvars(tfvarsLines), '--dry-run']);
}

describe('arming.sh — argument validation', () => {
  it('rejects an unknown argument', () => {
    const res = run(ARMING, ['--bogus']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/unknown argument/);
  });

  it('rejects a target that is neither staging nor production', () => {
    const res = run(ARMING, ['--target', 'dev', '--status']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--target must be 'staging' or 'production'/);
  });

  it('refuses to run without a target, rather than choosing an environment', () => {
    // Defect caught: a default of production, so `--state dark` disarms the
    // environment holding member data having been told no environment at all.
    const res = run(ARMING, ['--switch', 'payments', '--state', 'dark']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--target is required/);
  });

  it('requires either a status read or a state to move to', () => {
    const res = run(ARMING, ['--target', 'production']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/one of --status or --state/);
  });

  it('rejects a state that is neither armed nor dark', () => {
    const res = run(ARMING, ['--target', 'production', '--state', 'on']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--state takes 'armed' or 'dark'/);
  });

  it('rejects a resume point outside the step range', () => {
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--from-step', '9']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--from-step takes a step number from 1 to 5/);
  });
});

describe('arming.sh — the plan states the safe order', () => {
  it('disarming puts the Stripe endpoint first, before anything local changes', () => {
    const res = dryRun(['--target', 'production', '--state', 'dark']);
    expect(res.exitCode).toBe(0);
    const endpointStep = res.stdout.indexOf('DISABLED in the dashboard');
    const tfvarsStep = res.stdout.indexOf('Rewrite payments_armed');
    const applyStep = res.stdout.indexOf('terraform -chdir');
    const deployStep = res.stdout.indexOf('deploy_to_aws.sh');
    expect(endpointStep).toBeGreaterThan(-1);
    expect(endpointStep).toBeLessThan(tfvarsStep);
    expect(tfvarsStep).toBeLessThan(applyStep);
    expect(applyStep).toBeLessThan(deployStep);
  });

  it('arming skips the endpoint-disable step, which applies only to going dark', () => {
    const res = dryRun(['--target', 'production', '--state', 'armed']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toMatch(/DISABLED in the dashboard/);
  });

  // Arming has its own precondition, and it is not the endpoint. An armed
  // production refuses to boot without the Stripe credentials, so arming ahead
  // of activation takes the site down rather than turning payments on, so this
  // direction must not state that it has no precondition at all.
  it('arming states the credential precondition and does not claim there is none', () => {
    const res = dryRun(['--target', 'production', '--state', 'armed']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/REFUSES TO BOOT/);
    expect(res.stdout).toMatch(/Parameter Store/);
    expect(res.stdout).not.toMatch(/no provider-side precondition/);
  });

  // This reads the printed plan only. What the deploy step actually runs is
  // pinned by the executed-invocation suite below; the two are separate claims
  // and only the second one is evidence.
  it('the printed plan says the deploy is code-only', () => {
    const res = dryRun(['--target', 'production', '--state', 'dark']);
    expect(res.stdout).toMatch(/code-only; never --all-data/);
    expect(res.stdout).not.toMatch(/--soup-to-nuts|--from-csv/);
  });

  it('states what reconciliation does after a disarm, not a false issue on every real payment', () => {
    // Defect caught: the operator is told to expect, and to wave away, a
    // "missing at provider" issue against every real payment. The stub reports
    // test mode, so the nightly pass sets live-mode rows aside; an issue it does
    // raise is on a test-mode or unrecorded-mode row, and deserves a look.
    const res = dryRun(['--target', 'production', '--state', 'dark']);
    expect(res.stdout).toMatch(/live-mode payments are set aside/);
    expect(res.stdout).not.toMatch(/against every real payment/);
  });

  it('the plan says a post-launch disarm also pauses payments, before the deploy', () => {
    const res = dryRun(['--target', 'production', '--state', 'dark']);
    const pause = res.stdout.indexOf('also pause payments');
    expect(pause).toBeGreaterThan(-1);
    expect(pause).toBeLessThan(res.stdout.indexOf('deploy_to_aws.sh'));
  });
});

describe('arming.sh — the deploy it actually runs', () => {
  // The printed plan and the executed command are two different things, and only
  // this suite reads the second. A bare wrapper invocation is the single form
  // that offers to replace the deployed database on schema drift, with that
  // prompt defaulting to yes; -k routes the same drift to a prompt defaulting to
  // no. Arming must therefore never invoke the wrapper bare, and no answer at any
  // prompt may turn arming into a data-replacing deploy.
  function runDeployStep(state: string): { args: string[]; res: RunResult } {
    fileCounter += 1;
    const recorder = join(tmpDir, `recorder-${fileCounter}.sh`);
    const argsFile = join(tmpDir, `recorded-args-${fileCounter}.txt`);
    writeFileSync(recorder, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${argsFile}\nexit 0\n`);
    chmodSync(recorder, 0o755);
    const result = spawnSync(
      'bash',
      [ARMING, '--target', 'production', '--state', state, '--from-step', '4',
        '--tfvars', writeTfvars(BASE_TFVARS)],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input: '',
        env: { ...process.env, ...awsIdentityStubEnv(tmpDir), ARMING_DEPLOY_CMD: recorder },
        ...SPAWN_GUARD,
      },
    );
    const res: RunResult = {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
    let args: string[] = [];
    try {
      args = readFileSync(argsFile, 'utf-8').split('\n').filter((l) => l.length > 0);
    } catch {
      args = [];
    }
    return { args, res };
  }

  it('passes the explicit code-only flag, so schema drift cannot escalate to a rebuild', () => {
    const { args, res } = runDeployStep('dark');
    expect(res.exitCode).toBe(0);
    expect(args).toContain('-k');
  });

  it('passes no data-replacing flag on either direction', () => {
    for (const state of ['dark', 'armed']) {
      const { args } = runDeployStep(state);
      expect(args).not.toContain('--from-csv');
      expect(args).not.toContain('--soup-to-nuts');
      expect(args).not.toContain('--all-data');
      expect(args).not.toContain('-r');
    }
  });
});

describe('arming.sh — the values file is never written into this repository', () => {
  it('refuses a values symlink that resolves inside the repository tree', () => {
    const inRepo = join(process.cwd(), 'package.json');
    const link = join(tmpDir, 'in-repo.tfvars');
    symlinkSync(inRepo, link);
    const res = run(ARMING, [
      '--target',
      'production',
      '--state',
      'armed',
      '--tfvars',
      link,
      '--dry-run',
    ]);
    // The dry run resolves the path but performs no write, so the refusal has
    // to fire on resolution rather than at the point of writing.
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/inside this repository/);
  });
});

describe('arming.sh — tfvars rewrite', () => {
  it('changes only the arming scalar and leaves every other line byte-identical', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'armed', '--tfvars', tfvars],
      // Arming's own step-1 attestation, then the tfvars diff confirmation.
      'APPLY\nyes\n',
    );
    expect(res.exitCode).toBe(0);
    const after = readFileSync(tfvars, 'utf-8');
    expect(after).toMatch(/^payments_armed\s+= "armed"$/m);
    expect(after.split('\n').length).toBe(before.split('\n').length);
    expect(after).toMatch(/^operator_cidrs\s+= \["203\.0\.113\.7\/32"\]$/m);
    expect(after).toMatch(/^email_send_armed\s+= "dark"$/m);
  });

  it('stops before terraform and the deploy in synthetic mode', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'armed', '--tfvars', tfvars],
      // Arming's own step-1 attestation, then the tfvars diff confirmation.
      'APPLY\nyes\n',
    );
    expect(res.stdout).toMatch(/stopping before terraform and deploy/);
  });

  it('leaves the file alone when it already declares the wanted state', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars], 'APPLY\n');
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/already "dark"; leaving the file alone/);
  });

  it('refuses a values file that declares no arming scalar rather than inventing one', () => {
    const tfvars = writeTfvars(['environment = "production"']);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'armed', '--tfvars', tfvars],
      // Arming's own step-1 attestation, then the tfvars diff confirmation.
      'APPLY\nyes\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no payments_armed assignment found/);
    expect(readFileSync(tfvars, 'utf-8')).not.toMatch(/payments_armed/);
  });

  it('aborts the rewrite when the shown diff is not confirmed', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nno\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/tfvars not changed/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });
});

describe('arming.sh — disarming cannot proceed past the Stripe endpoint', () => {
  it('aborts, changing nothing, when the endpoint disable is not confirmed', () => {
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'dark', '--tfvars', tfvars],
      'not yet\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/endpoint must be disabled before the host goes dark/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
  });

  it('proceeds to the rewrite once the endpoint is confirmed disabled', () => {
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'dark', '--tfvars', tfvars],
      'APPLY\nyes\n',
    );
    expect(res.exitCode).toBe(0);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });

  it('skips the endpoint confirmation when resuming past it', () => {
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, '--from-step', '2'],
      'yes\n',
    );
    expect(res.exitCode).toBe(0);
    // Keyed on the prompt's own wording, not on the typed word, which is now
    // APPLY everywhere and so cannot tell one prompt from another.
    expect(res.stdout).not.toMatch(/once you have done it/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });
});

describe('arming.sh — the side-effect switches below production', () => {
  // Defect caught: staging asking the operator to attest to a provider step
  // that cannot exist there (disabling a live Stripe webhook, Stripe
  // credentials, the mail sender, queued mail), so the honest answer is a
  // false attestation. Staging keeps its stub adapters whatever these switches
  // say, so the run says so and asks nothing.
  const MOVES: [string, string, string][] = [
    ['payments', 'dark', 'armed'],
    ['payments', 'armed', 'dark'],
    ['email', 'armed', 'dark'],
    ['email', 'dark', 'armed'],
  ];
  it.each(MOVES)('%s to %s on staging asks no provider question and says why', (sw, to, from) => {
    const tfvars = writeTfvars([`payments_armed   = "${sw === 'payments' ? from : 'armed'}"`, `email_send_armed = "${sw === 'email' ? from : 'armed'}"`]);
    const res = run(ARMING, ['--target', 'staging', '--switch', sw, '--state', to, '--tfvars', tfvars], 'yes\n');
    expect(res.stdout, res.stderr).toMatch(new RegExp(`the ${sw} switch is inert on staging`));
    expect(res.stdout).not.toMatch(/once you have done it|only if activation|disarm email anyway|SES readiness/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(new RegExp(`${sw === 'payments' ? 'payments_armed' : 'email_send_armed'}\\s+= "${to}"`));
  });

  it('production still asks before payments goes dark', () => {
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars], 'no\n');
    expect(res.stdout).toMatch(/once you have done it/);
    expect(res.stdout).not.toMatch(/inert on/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
  });
});

describe('arming.sh — the email switch', () => {
  const EMAIL_TFVARS = [
    'environment      = "production"',
    'payments_armed   = "dark"',
    'email_send_armed = "dark"',
  ];

  it('rejects a switch that is none of the four, naming all of them', () => {
    const res = run(ARMING, ['--target', 'production', '--switch', 'sms', '--state', 'dark']);
    expect(res.exitCode).toBe(2);
    // Naming every accepted value matters more than the refusal: an operator who
    // guessed the name wrong needs the list, and a switch added without being
    // named here is one nobody discovers.
    expect(res.stderr).toMatch(/'payments'/);
    expect(res.stderr).toMatch(/'email'/);
    expect(res.stderr).toMatch(/'url_screening'/);
    expect(res.stderr).toMatch(/'reachability'/);
  });

  it('names the missing feedback queue as the reason arming email is gated', () => {
    // Arming email with no queue for bounces and complaints turns mail on while
    // nothing records which addresses died: sending carries on and the
    // platform's view of its own mailboxes silently stops being updated. That
    // is the fact an operator must have before they run this, so the plan has
    // to state it.
    const res = dryRun(
      ['--target', 'production', '--switch', 'email', '--state', 'armed'],
      EMAIL_TFVARS,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/bounce/i);
    expect(res.stdout).toMatch(/queue/i);
  });

  it('warns that arming email withdraws the on-screen verification link', () => {
    const res = dryRun(
      ['--target', 'production', '--switch', 'email', '--state', 'armed'],
      EMAIL_TFVARS,
    );
    expect(res.stdout).toMatch(/verification\s+link on screen/);
  });

  it('aborts, changing nothing, when the SES preconditions are not confirmed', () => {
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'not really\n',
    );
    expect(res.exitCode).toBe(1);
    // The specific refusal matters, not merely that something aborted: without
    // asserting it, the tfvars confirmation prompt swallowing the same input
    // would make this pass with the SES gate removed entirely.
    expect(res.stderr).toMatch(/Email stays dark/);
    expect(res.stdout).not.toMatch(/step 2: tfvars/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "dark"/);
  });

  it('states that disarming email discards queued mail rather than pausing it', () => {
    // The direction that discards mail had no precondition at all and printed
    // "no provider-side precondition", which is true about the provider and
    // silent about the platform: a dark production drains every queued message
    // into the stub, and none of it is delivered later. An operator told the
    // queue is held would disarm expecting the mail to go out on re-arming.
    const res = dryRun(
      ['--target', 'production', '--switch', 'email', '--state', 'dark'],
      EMAIL_TFVARS,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toMatch(/no provider-side precondition/);
    expect(res.stdout).not.toMatch(/holds the outbox/);
    expect(res.stdout).toMatch(/queued mail[\s\S]*never delivered later/);
  });

  it('names the reversible lever, so a pause is not taken as a disarm', () => {
    const res = dryRun(
      ['--target', 'production', '--switch', 'email', '--state', 'dark'],
      EMAIL_TFVARS,
    );
    expect(res.stdout).toMatch(/outbound-mail-pause\.sh/);
  });

  it('aborts a disarm, changing nothing, when the queue consequence is not accepted', () => {
    const tfvars = writeTfvars([
      'environment      = "production"',
      'payments_armed   = "dark"',
      'email_send_armed = "armed"',
    ]);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'email', '--state', 'dark', '--tfvars', tfvars],
      'not really\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/step 2: tfvars/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "armed"/);
  });

  it('rewrites only the email scalar, leaving the payments switch untouched', () => {
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
    );
    expect(res.exitCode).toBe(0);
    const after = readFileSync(tfvars, 'utf-8');
    expect(after).toMatch(/^email_send_armed\s+= "armed"$/m);
    // The two switches are independent; arming one must never move the other.
    expect(after).toMatch(/^payments_armed\s+= "dark"$/m);
  });

  /**
   * Stands in for the host. `-G` answers the alias resolution the library does
   * before it opens anything; otherwise it discards the first stdin line, which
   * is what sudo does with the password, drains the rest, and returns the two
   * sentinel lines the read half would have returned. The wire itself is proven
   * in its own suite; what these cases need is the env file content arriving.
   */
  function writeHostStandIns(envContent: string): { binDir: string; pinFile: string } {
    fileCounter += 1;
    const binDir = join(tmpDir, `bin-${fileCounter}`);
    spawnSync('mkdir', ['-p', binDir], SPAWN_GUARD);
    const payload = Buffer.from(envContent, 'utf-8').toString('base64');
    writeFileSync(
      join(binDir, 'ssh'),
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        hostIdentityAnswer(),
        'if [[ "${1:-}" == "-G" ]]; then',
        '  echo "hostname 198.51.100.9"',
        // The account the alias connects as, which is what selects the
        // credential file. Left to the developer's own ~/.ssh/config it would
        // decide these cases' verdict, and differently on each machine.
        '  printf "user %s\\n" "${FAKE_SSH_USER:-footbag}"',
        '  exit 0',
        'fi',
        'IFS= read -r _password || true',
        'cat > /dev/null',
        'printf "%s\\n" "---FOOTBAG-ENV-B64---"',
        `printf "%s\\n" "${payload}"`,
      ].join('\n') + '\n',
      'utf-8',
    );
    chmodSync(join(binDir, 'ssh'), 0o755);
    const pinFile = join(tmpDir, `pin-${fileCounter}`);
    // Never the operator's own pin: a suite that reads it passes on the one
    // machine that has it installed and fails everywhere else.
    writeFileSync(pinFile, '[198.51.100.9]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n');
    chmodSync(pinFile, 0o600);
    return { binDir, pinFile };
  }

  /**
   * A throwaway home holding the shared account's credential files, or holding
   * none. Both are written, because the rule picks by environment and these
   * cases run against production; a case that supplied only one would pass for
   * the wrong reason if the rule ever picked the other.
   */
  function fakeHomeWithCredential(present: boolean): string {
    fileCounter += 1;
    const home = join(tmpDir, `home-${fileCounter}`);
    mkdirSync(join(home, 'AWS'), { recursive: true });
    if (present) {
      for (const name of ['AWS_OPERATOR.txt', 'AWS_OPERATOR_PRODUCTION.txt']) {
        const path = join(home, 'AWS', name);
        writeFileSync(path, 'host-sudo-password-not-real\n');
        chmodSync(path, 0o600);
      }
    }
    return home;
  }

  function runWithHost(
    args: string[],
    input: string,
    envContent: string | null,
    withCredential = true,
  ): RunResult {
    const { binDir, pinFile } = writeHostStandIns(envContent ?? '');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // The run settles and proves its identity before it reads the state.
      ...awsIdentityStubEnv(tmpDir),
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pinFile,
      // The credential is a file at a fixed place under the operator's home,
      // chosen by the account the alias connects as. Nothing selects it by
      // environment variable any more, so a case that wants one present writes
      // it, and a case that wants it absent writes nothing.
      HOME: fakeHomeWithCredential(withCredential),
    };
    const result = spawnSync('bash', [ARMING, ...args], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input,
      env,
      ...SPAWN_GUARD,
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  }

  it('refuses to arm email when the host env file has no sender identity', () => {
    // The live mail adapter requires SES_FROM_IDENTITY at boot and the compose
    // file interpolates it with no default, so arming without it crash-loops the
    // host: down rather than degraded. The script can read the value, so it
    // refuses instead of asking an operator to confirm it under pressure.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
      'SES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\nLOG_LEVEL=warn\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/REFUSING: SES_FROM_IDENTITY is not set in \/srv\/footbag\/env/);
    expect(res.stdout).not.toMatch(/step 2: tfvars/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "dark"/);
  });

  it('refuses a sender identity present but empty, which boots no better than absent', () => {
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
      'SES_FROM_IDENTITY=\nSES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/REFUSING: SES_FROM_IDENTITY is not set/);
  });

  it('checks both host values off the host, leaving the operator attesting to the rest', () => {
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
      'SES_FROM_IDENTITY=noreply@example.org\nSES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\n',
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/SES_FROM_IDENTITY in \/srv\/footbag\/env \.+ CHECKED, present/);
    expect(res.stdout).toMatch(/SES_FEEDBACK_QUEUE_URL in \/srv\/footbag\/env \.+ CHECKED, present/);
    expect(res.stdout).toMatch(/You are attesting to b-e/);
  });

  it('reports a missing feedback queue without refusing, because boot does not need it', () => {
    // The asymmetry is the point: the sender identity stops the host, the queue
    // does not. Refusing on the queue would block arming for a fault that
    // degrades bounce recording rather than taking the site down.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
      'SES_FROM_IDENTITY=noreply@example.org\n',
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/SES_FEEDBACK_QUEUE_URL in \/srv\/footbag\/env \.+ CHECKED, ABSENT/);
    expect(res.stdout).toMatch(/Nothing will record a bounce/);
  });

  it('says the host values were not read, rather than reporting them absent', () => {
    // Without the credential file the read self-skips. Reporting "absent" for a
    // value nothing looked at would refuse a correctly configured host.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
      null,
      false,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(
      /Host env file NOT read: ~\/AWS\/AWS_OPERATOR_PRODUCTION\.txt is missing or unreadable/,
    );
    expect(res.stdout).toMatch(/Type 'APPLY' only if every one of 0 and a-e is true/);
  });

  it('names no file when the production alias connects as a named account, since none exists there', () => {
    // Same degradation, and no file named. An operator reading this message goes
    // and looks at the file it names, so naming the shared one while connected
    // as a person sends them to write their own password into the wrong place,
    // and naming a personal production file sends them to fill one nothing uses.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const { binDir, pinFile } = writeHostStandIns('');
    const result = spawnSync(
      'bash',
      [
        ARMING,
        '--target',
        'production',
        '--switch',
        'email',
        '--state',
        'armed',
        '--tfvars',
        tfvars,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input: 'APPLY\nyes\n',
        env: {
          ...process.env,
          ...awsIdentityStubEnv(tmpDir),
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          FOOTBAG_KNOWN_HOSTS: pinFile,
          HOME: fakeHomeWithCredential(true),
          FAKE_SSH_USER: 'ada_lovelace',
        },
        ...SPAWN_GUARD,
      },
    );
    const out = result.stdout ?? '';
    expect(out).toMatch(/Host env file NOT read: no credential file could be chosen/);
    expect(out).toMatch(/named account on production, where none exists/);
    expect(out).not.toMatch(/DEV_TESTER_HOST_PRODUCTION\.txt/);
    expect(out).not.toMatch(/AWS_OPERATOR_PRODUCTION\.txt is missing/);
  });

  /**
   * Writes an `aws` stand-in beside the ssh one so the SSM read returns a known
   * value, and runs with `--profile`, which is what makes that read happen at all.
   */
  function runWithHostAndSsm(
    args: string[],
    input: string,
    envContent: string,
    ssmValue: string,
  ): RunResult {
    const { binDir, pinFile } = writeHostStandIns(envContent);
    fileCounter += 1;
    writeFileSync(
      join(binDir, 'aws'),
      ['#!/usr/bin/env bash', `printf '%s\\n' '${ssmValue}'`].join('\n') + '\n',
      'utf-8',
    );
    chmodSync(join(binDir, 'aws'), 0o755);
    const result = spawnSync('bash', [ARMING, ...args, '--profile', 'stand-in-profile'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input,
      env: {
        ...process.env,
        ...awsIdentityStubEnv(tmpDir),
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        FOOTBAG_KNOWN_HOSTS: pinFile,
        HOME: fakeHomeWithCredential(true),
      },
      ...SPAWN_GUARD,
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  }

  const ARMED_TFVARS = [
    'environment         = "production"',
    'payments_armed      = "dark"',
    'email_send_armed    = "armed"',
    'url_screening_armed = "dark"',
    'reachability_armed  = "dark"',
  ];

  it('asks nothing and runs nothing when all three places already read the state', () => {
    // Arming is three places that must agree, and when they do there is no work.
    // Asking an operator to attest to provider-side facts and then authorise an
    // apply and a deploy, having just reported the flag as already set, is asking
    // permission to redo what it said was done: two typed confirmations for a
    // no-op, which is the loudest possible way to break the idempotency invariant.
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = runWithHostAndSsm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      '',
      'EMAIL_SEND_ARMED=armed\nSES_FROM_IDENTITY=noreply@example.org\n',
      'armed',
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/Already armed, in all three places that have to agree/);
    expect(res.stdout).toMatch(/host footbag-production \(\/srv\/footbag\/env\): EMAIL_SEND_ARMED=armed/);
    expect(res.stdout).toMatch(/Nothing to do, so nothing was asked and nothing was run/);
    // The three things it must not have done.
    expect(res.stdout).not.toMatch(/step 1: SES readiness/);
    expect(res.stdout).not.toMatch(/Type 'APPLY'/);
    expect(res.stdout).not.toMatch(/step 2: tfvars/);
  });

  it('still runs when the host has not caught up with the flag', () => {
    // This is the half-applied state the script exists for: the tfvars says armed
    // and the host still derives its adapter from dark. Stopping here because the
    // flag looks right is the one outcome that would make the check harmful.
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = runWithHostAndSsm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
      'EMAIL_SEND_ARMED=dark\nSES_FROM_IDENTITY=noreply@example.org\n',
      'armed',
    );
    expect(res.stdout).not.toMatch(/Already armed, in all three places/);
    expect(res.stdout).toMatch(/finishing a\s+sequence rather than starting one/);
    expect(res.stdout).toMatch(/step 1: SES readiness/);
  });

  it('treats a read it could not take as no answer, never as agreement', () => {
    // Without --profile there is no SSM read and without a credential file no host
    // read, and the sentinel those return must never equal the requested state.
    // Short-circuiting on the flag alone would skip the work on exactly the tree
    // where the flag was written and the apply never ran.
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nyes\n',
    );
    expect(res.stdout).not.toMatch(/Already armed, in all three places/);
    expect(res.stdout).toMatch(/A value shown as not-read is a read this run could not take/);
  });

  it('a resume never short-circuits, whatever the state reads', () => {
    // --from-step is the operator saying which step to start at. A state read that
    // overrides that turns a deliberate resume into a silent no-op.
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = runWithHostAndSsm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed',
       '--tfvars', tfvars, '--from-step', '2'],
      'APPLY\nyes\n',
      'EMAIL_SEND_ARMED=armed\nSES_FROM_IDENTITY=noreply@example.org\n',
      'armed',
    );
    expect(res.stdout).not.toMatch(/Already armed, in all three places/);
    expect(res.stdout).toMatch(/step 2: tfvars/);
  });

  it('does not ask about the Stripe endpoint when the switch is email', () => {
    const res = dryRun(
      ['--target', 'production', '--switch', 'email', '--state', 'dark'],
      EMAIL_TFVARS,
    );
    // Disarming email has a precondition of its own, about the queue it holds.
    // What must not appear is the payments one: the Stripe endpoint has nothing
    // to do with mail, and an operator told to disable it would be acting on the
    // wrong provider entirely.
    expect(res.stdout).not.toMatch(/DISABLED in the dashboard/);
    expect(res.stdout).not.toMatch(/Stripe/);
  });
});

describe('arming.sh — the two protection switches', () => {
  // These withhold a protection rather than a real-world side effect, so dark is
  // the exposed state. They also bite on staging, unlike payments and email.
  const PROTECTION_TFVARS = [
    'environment         = "production"',
    'payments_armed      = "dark"',
    'email_send_armed    = "dark"',
    'url_screening_armed = "dark"',
    'reachability_armed  = "armed"',
  ];

  it('rewrites only its own flag, leaving the other three untouched', () => {
    const tfvars = writeTfvars(PROTECTION_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'reachability', '--state', 'dark', '--tfvars', tfvars],
      'yes\n',
    );
    expect(res.exitCode).toBe(0);
    const after = readFileSync(tfvars, 'utf-8');
    expect(after).toMatch(/^reachability_armed\s+= "dark"$/m);
    // The blast radius is the point: a rewrite that caught a neighbouring
    // assignment would arm or disarm something nobody asked about, and the
    // values file is the only place that would show it.
    expect(after).toMatch(/^payments_armed\s+= "dark"$/m);
    expect(after).toMatch(/^email_send_armed\s+= "dark"$/m);
    expect(after).toMatch(/^url_screening_armed\s+= "dark"$/m);
  });

  it('refuses to arm screening when the key parameter cannot be read', () => {
    // The suite runs with AWS credentials deliberately neutralised, so the
    // parameter classifies as unreadable — which is exactly one of the three
    // states that must abort. Arming on an unreadable key is the outage this
    // gate exists for: every URL-bearing form starts rejecting valid input,
    // because a screening lookup that cannot run is treated as a link that
    // cannot be cleared.
    const tfvars = writeTfvars(PROTECTION_TFVARS);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'url_screening', '--state', 'armed', '--tfvars', tfvars],
      'yes\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/URL-bearing\s+form/);
    expect(res.stderr).toMatch(/provision-url-screening-key\.sh/);
    expect(res.stdout).not.toMatch(/step 2: tfvars/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/url_screening_armed\s+= "dark"/);
  });

  it('gates disarming screening behind a typed phrase, because nothing else shows it', () => {
    const tfvars = writeTfvars([
      'environment         = "production"',
      'url_screening_armed = "armed"',
    ]);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'url_screening', '--state', 'dark', '--tfvars', tfvars],
      'yes\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/Screening stays armed/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/url_screening_armed\s+= "armed"/);
  });

  it('states the exposure when screening goes dark, rather than reporting no precondition', () => {
    const res = dryRun(
      ['--target', 'production', '--switch', 'url_screening', '--state', 'dark'],
      PROTECTION_TFVARS,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toMatch(/no provider-side precondition/);
    expect(res.stdout).toMatch(/silently stops screening/);
  });

  it('names the environment under test rather than assuming production', () => {
    // Unlike payments and email, these two are live on staging, so a staging run
    // is a real change. Messaging that said "production" regardless would tell
    // an operator the opposite of what they are about to do.
    const res = dryRun(
      ['--target', 'staging', '--switch', 'url_screening', '--state', 'dark'],
      PROTECTION_TFVARS,
    );
    expect(res.stdout).toMatch(/staging keeps working/);
  });

  it('reports no precondition for reachability, which genuinely has none', () => {
    const res = dryRun(
      ['--target', 'production', '--switch', 'reachability', '--state', 'dark'],
      PROTECTION_TFVARS,
    );
    expect(res.stdout).toMatch(/no provider-side precondition for reachability/);
  });
});

describe('production-live-marker.sh — refusals and plan', () => {
  it('rejects a direction that is neither live nor pre-live', () => {
    const res = run(MARKER, ['--set', 'maybe']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--set takes 'live' or 'pre-live'/);
  });

  it('requires either a status read or a direction', () => {
    const res = run(MARKER, []);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/one of --status or --set/);
  });

  it('requires an AWS profile for any real read or write', () => {
    const res = run(MARKER, ['--status']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toMatch(/--profile is required/);
  });

  it('states that going live forbids the database-replacing deploy permanently', () => {
    const res = run(MARKER, ['--set', 'live', '--dry-run']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/--value true/);
    expect(res.stdout).toMatch(/forbids the database-replacing deploy permanently/);
  });

  it('states that returning to pre-live re-arms the destructive deploy paths', () => {
    const res = run(MARKER, ['--set', 'pre-live', '--dry-run']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/--value false/);
    expect(res.stdout).toMatch(/re-arms the database-replacing deploy paths/);
  });

  it('writes the marker as a plain String parameter, never encrypted', () => {
    // The marker is a state flag the deploy guards read with the host's own
    // runtime profile, not a secret; declaring it SecureString here would
    // diverge from the resource Terraform owns.
    const res = run(MARKER, ['--set', 'live', '--dry-run']);
    expect(res.stdout).toMatch(/--type String/);
    expect(res.stdout).not.toMatch(/SecureString/);
  });
});

describe('typed-ahead input never answers an arming or marker confirmation', () => {
  // Defect caught: a line typed while the script was still reading AWS or the
  // host, or pasted together with the command, answers APPLY (or yes) to a
  // switch, disarm or go-live prompt before the operator has read it. These
  // prompts are asked only at a real terminal, which a test cannot attach, so
  // the discard is read from the shipped file: every confirmation read is
  // preceded, across its own prompt lines, by the shared discard.
  const CONFIRM_READ = /^\s*read -r (TYPED|CONFIRM|COVERED)$/;
  const PROMPT_LINE = /^\s*(printf |echo |if |else$|fi$)/;

  it.each([
    { file: ARMING, expected: 8 },
    { file: MARKER, expected: 1 },
  ])('$file discards pending input before each of its $expected confirmations', ({ file, expected }) => {
    const lines = readFileSync(file, 'utf8').split('\n');
    const reads = lines.flatMap((l, i) => (CONFIRM_READ.test(l) ? [i] : []));
    expect(reads.length, 'every confirmation read is found').toBe(expected);
    for (const at of reads) {
      let i = at - 1;
      while (i >= 0 && PROMPT_LINE.test(lines[i])) i -= 1;
      expect(lines[i], `${file}:${at + 1}: the discard sits directly above this prompt`).toMatch(/^\s*tty_discard_pending$/);
    }
  });

  it('both scripts load the shared discard helper before using it', () => {
    const arming = readFileSync(ARMING, 'utf8');
    const hostEnv = readFileSync(join(process.cwd(), 'scripts/lib/host-env-remote.sh'), 'utf8');
    expect(arming).toMatch(/^source "\$\{REPO_ROOT\}\/scripts\/lib\/host-env-remote\.sh"$/m);
    expect(hostEnv).toMatch(/^source "\$\{HOST_ENV_LIB_DIR\}\/terminal\.sh"$/m);
    const marker = readFileSync(MARKER, 'utf8').split('\n');
    const loadedAt = marker.findIndex((l) => /^source "\$SCRIPT_DIR\/lib\/terminal\.sh"$/.test(l));
    const usedAt = marker.findIndex((l) => /^\s*tty_discard_pending$/.test(l));
    expect(loadedAt, 'the marker script loads the shared terminal helpers').toBeGreaterThan(-1);
    expect(loadedAt).toBeLessThan(usedAt);
  });
});

/**
 * What the deploy step does with the firewall check's answer, run rather than
 * read.
 *
 * SSH to the host is restricted to the operator source ranges the firewall
 * carries, and an address that rotated since the apply strands the deploy
 * part-way through its remote half. The judgement is the shared helper's and is
 * proved against a stubbed firewall in its own suite; what belongs here is what
 * this script does with the answer.
 *
 * Synthetic mode returns before step 4, so no run of the script can reach this
 * block at all; it is sliced out and executed on its own against a stubbed
 * helper. The unknown-verdict case is the one that matters most: a script that
 * warns and carries straight on to the deploy when it cannot resolve the
 * address lets the run that knows least about it ask nothing at all.
 *
 * The confirmation is read from stdin here rather than from the terminal device,
 * which is this script's own idiom and the reason the shared helper does not
 * prompt for either caller.
 */
function runEgressCheck(
  verdict: 'covered' | 'uncovered' | 'unknown',
  answer: string,
): RunResult {
  const script = readFileSync(ARMING, 'utf-8');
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
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/terminal.sh'))}`,
      'TARGET=production',
      'SSH_ALIAS=footbag-production',
      'egress_allowlist_check() {',
      `  EGRESS_VERDICT=${verdict}`,
      '  EGRESS_DETAIL="the helper said its piece"',
      '}',
      script.slice(start, end),
      'echo REACHED_THE_DEPLOY',
    ].join('\n') + '\n',
  );

  const r = spawnSync('bash', [harness], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: `${answer}\n`,
    ...SPAWN_GUARD,
  });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('arming.sh — the operator-address check before the deploy', () => {
  it('asks on an unknown verdict rather than carrying on to the deploy', () => {
    const res = runEgressCheck('unknown', 'yes');
    expect(res.stdout).toMatch(/Is this address covered/);
    expect(res.stdout).toMatch(/REACHED_THE_DEPLOY/);
  });

  it('aborts before the deploy when an unknown verdict is not vouched for', () => {
    const res = runEgressCheck('unknown', 'no');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
    expect(res.stderr).toMatch(/Aborted before the deploy/);
    // The instruction matters as much as the refusal. Replacing the list by
    // hand is how the standing ranges get lost, so it names the command that
    // cannot replace it.
    expect(res.stderr).toMatch(/authorize-operator-address\.sh/);
    expect(res.stderr).toMatch(/appends rather than replacing/);
  });

  it('asks when the firewall does not admit the address', () => {
    const res = runEgressCheck('uncovered', 'yes');
    expect(res.stdout).toMatch(/Is this address covered/);
    expect(res.stdout).toMatch(/REACHED_THE_DEPLOY/);
  });

  it('aborts before the deploy when an uncovered address is not vouched for', () => {
    const res = runEgressCheck('uncovered', 'no');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
  });

  it('takes only the word yes, not any other answer', () => {
    const res = runEgressCheck('uncovered', 'y');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
  });

  it('asks nothing when the firewall admits the address', () => {
    const res = runEgressCheck('covered', 'no');
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toMatch(/Is this address covered/);
    expect(res.stdout).toMatch(/REACHED_THE_DEPLOY/);
  });

  it('prints what the check found, whatever the verdict', () => {
    for (const verdict of ['covered', 'uncovered', 'unknown'] as const) {
      expect(runEgressCheck(verdict, 'yes').stdout).toMatch(/the helper said its piece/);
    }
  });
});

/**
 * The payments switch driven through the deploy and the verification, against
 * stand-ins: a recorder in place of the deploy, the real status view reading a
 * probe file in place of the host, an `aws` that answers the go-live marker, and
 * an ssh that is a host holding a database built from the real schema. The
 * pause body that crosses the wire is the real one, run against that database,
 * so the switch a run reports is read back from a real write.
 */
const sqliteAvailable = requireToolInCI('sqlite3', '-version');
describe.skipIf(!sqliteAvailable)('arming.sh — payments, judged from what the host reports', () => {
  interface Stage {
    dir: string;
    db: string;
    env: NodeJS.ProcessEnv;
    deployLog: string;
    tfvars: string;
  }

  /**
   * `marker` is what the go-live parameter reads, or null for a read that fails.
   * `probe` is the host state the status view is handed after the deploy.
   * `pauseReadsBack` false makes the host answer the pause without writing it.
   */
  function stage(opts: {
    marker: string | null;
    probe: string[];
    tfvarsState: 'armed' | 'dark';
    pauseReadsBack?: boolean;
    /** The pause takes at step 4 but reads clear at step 5, as if cleared in between. */
    pauseLostBeforeVerify?: boolean;
    statusFails?: boolean;
    /** The pause body is pointed at an empty database, so its read fails. */
    hostDbBroken?: boolean;
    /**
     * The pause session prints a line of its own on stdout, and the deploy
     * recorder copies the pause's temp file, so a case can read what reached disk.
     */
    sessionPrints?: boolean;
    /** The pause session reports the switch set, then ends as a dropped connection does. */
    sessionFailsAfter?: boolean;
  }): Stage {
    fileCounter += 1;
    const dir = join(tmpDir, `payments-e2e-${fileCounter}`);
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, 'AWS'), { recursive: true });
    for (const name of ['AWS_OPERATOR.txt', 'AWS_OPERATOR_PRODUCTION.txt']) {
      writeFileSync(join(home, 'AWS', name), 'stand-in-sudo-password\n', { mode: 0o600 });
    }
    const db = join(dir, 'footbag.db');
    const handle = new BetterSqlite3(db);
    handle.pragma('synchronous = OFF');
    handle.exec(readFileSync(join(process.cwd(), 'database', 'schema.sql'), 'utf-8'));
    handle.close();

    // Runs only the runtime-pause body, with the host's database path mapped to
    // the scratch one; any other session (the env-file read) gets nothing back.
    const stream = join(dir, 'stream.txt');
    const hostDb = opts.hostDbBroken ? join(dir, 'empty.db') : db;
    if (opts.hostDbBroken) writeFileSync(hostDb, '');
    writeFileSync(join(bin, 'ssh'), [
      '#!/usr/bin/env bash',
      hostIdentityAnswer(),
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then echo "hostname 198.51.100.9"; echo "user footbag"; exit 0; fi',
      'done',
      `cat > ${JSON.stringify(stream)}`,
      `grep -q '^CONFIG_KEY=' ${JSON.stringify(stream)} || exit 1`,
      opts.sessionPrints ? 'echo "SESSION-ONLY-LINE from the host"' : ':',
      opts.pauseReadsBack === false
        ? 'echo SWITCH_PAUSED=0; exit 0'
        : opts.pauseLostBeforeVerify
          ? `grep -q "^ACTION=status" ${JSON.stringify(stream)} && { echo SWITCH_PAUSED=0; exit 0; }; tail -n +2 ${JSON.stringify(stream)} | sed 's|^DB_FILE=.*|DB_FILE=${db}|' | bash`
          : `tail -n +2 ${JSON.stringify(stream)} | sed 's|^DB_FILE=.*|DB_FILE=${hostDb}|' | bash`,
      opts.sessionFailsAfter ? 'exit 255' : ':',
    ].join('\n'), { mode: 0o755 });

    writeFileSync(join(bin, 'aws'), [
      '#!/usr/bin/env bash',
      'name=""; prev=""',
      'for a in "$@"; do [[ "$prev" == "--name" ]] && name="$a"; prev="$a"; done',
      'case "$name" in',
      opts.marker === null
        ? '  */app/production_live) echo "AccessDenied" >&2; exit 255 ;;'
        : `  */app/production_live) echo ${JSON.stringify(opts.marker)} ;;`,
      '  */secrets/*) echo "a-real-looking-value" ;;',
      '  *) echo "unread" ;;',
      'esac',
    ].join('\n'), { mode: 0o755 });

    const deployLog = join(dir, 'deploy.log');
    const deploy = join(dir, 'deploy.sh');
    // Records what the pause switch read at the moment the deploy started.
    writeFileSync(deploy, [
      '#!/usr/bin/env bash',
      'echo RECORDER-DEPLOY-RAN',
      `sqlite3 ${JSON.stringify(db)} "SELECT COALESCE((SELECT value_json FROM system_config_current WHERE config_key='payments_paused'),'0');" > ${JSON.stringify(deployLog)}`,
      opts.sessionPrints ? `cat "$TMPDIR"/footbag-arming-pause.* > ${JSON.stringify(join(dir, 'pause-on-disk.txt'))}` : ':',
    ].join('\n'), { mode: 0o755 });

    const probe = join(dir, 'probe.txt');
    writeFileSync(probe, opts.probe.join('\n') + '\n');
    const status = join(dir, 'status.sh');
    writeFileSync(status, opts.statusFails
      ? '#!/usr/bin/env bash\necho "status view broke" >&2\nexit 3\n'
      : `#!/usr/bin/env bash\nexec bash ${JSON.stringify(join(process.cwd(), 'scripts/bringup-status.sh'))} --target production --probe-file ${JSON.stringify(probe)}\n`,
    { mode: 0o755 });

    const pin = join(dir, 'pin');
    writeFileSync(pin, '[198.51.100.9]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o600 });

    const tfvars = writeTfvars([
      'environment    = "production"',
      `payments_armed = "${opts.tfvarsState}"`,
    ]);
    return {
      dir,
      db,
      deployLog,
      tfvars,
      env: {
        ...process.env,
        ...awsIdentityStubEnv(dir),
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FOOTBAG_HOST_SSH_BIN: join(bin, 'ssh'),
        FOOTBAG_KNOWN_HOSTS: pin,
        HOME: home,
        ARMING_DEPLOY_CMD: deploy,
        ARMING_STATUS_CMD: status,
        ...(opts.sessionPrints ? { TMPDIR: dir } : {}),
      },
    };
  }

  function go(s: Stage, state: 'armed' | 'dark', input: string): RunResult {
    const r = spawnSync('bash', [ARMING, '--target', 'production', '--state', state,
      '--tfvars', s.tfvars, '--profile', 'stand-in-profile'], {
      cwd: process.cwd(), encoding: 'utf-8', input, env: s.env, ...SPAWN_GUARD,
    });
    return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  function pausedRows(s: Stage): { value_json: string; reason_text: string }[] {
    const h = new BetterSqlite3(s.db, { readonly: true });
    try {
      return h.prepare("SELECT value_json, reason_text FROM system_config WHERE config_key = 'payments_paused' AND value_json = '1'")
        .all() as { value_json: string; reason_text: string }[];
    } finally {
      h.close();
    }
  }

  const DARK_PROBE = ['ENV_FETCHED=yes', 'ENV_PAYMENTS_ARMED=dark', 'ENV_PAYMENT_ADAPTER=stub', 'SSM_STRIPE_KEY=live'];
  const ARMED_PROBE = ['ENV_FETCHED=yes', 'ENV_PAYMENTS_ARMED=armed', 'ENV_PAYMENT_ADAPTER=live',
    'ENV_WEBHOOK_SECRET=set', 'SSM_STRIPE_KEY=live'];

  it('after launch, a disarm pauses payments before the deploy and says so before APPLY', () => {
    // Defect caught: a post-launch disarm leaves the stub checkout open, so any
    // member could take a tier without paying from the moment the deploy lands.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode, res.stderr).toBe(0);
    const prompt = res.stdout.indexOf("Type 'APPLY' once you have done it");
    const warned = res.stdout.indexOf('payments will also be PAUSED');
    expect(warned).toBeGreaterThan(-1);
    expect(warned).toBeLessThan(prompt);
    // The switch read paused when the deploy started, and the run said so.
    expect(readFileSync(s.deployLog, 'utf-8').trim()).toBe('1');
    expect(res.stdout.indexOf('payments on production: PAUSED')).toBeLessThan(res.stdout.indexOf('RECORDER-DEPLOY-RAN'));
    const rows = pausedRows(s);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_text).toMatch(/arming\.sh/);
  });

  it('before launch, a disarm leaves the pause alone', () => {
    // The positive control: the pause is tied to the marker, so a pre-launch
    // disarm (the test-mode exercise) refuses nothing.
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).not.toMatch(/also be PAUSED/);
    expect(readFileSync(s.deployLog, 'utf-8').trim()).toBe('0');
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('refuses before changing anything when the go-live marker cannot be read', () => {
    // A read the run could not take is never agreement: an unread marker could
    // hide the post-launch state where the stub grants tiers for free.
    const s = stage({ marker: null, probe: DARK_PROBE, tfvarsState: 'armed' });
    const before = readFileSync(s.tfvars, 'utf-8');
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/\/footbag\/production\/app\/production_live/);
    expect(res.stderr).toMatch(/Nothing has been changed/);
    expect(readFileSync(s.tfvars, 'utf-8')).toEqual(before);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('does not deploy when the pause does not read back as set', () => {
    // Defect caught: a pause invoked but never confirmed, then a deploy that
    // opens the stub checkout on a launched site.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', pauseReadsBack: false });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/pause did not take/);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('after launch, verification fails when the pause no longer reads as set', () => {
    // Defect caught: verification judged dark from the status view alone, whose
    // Payments row says nothing about the pause, so a pause lost after step 4
    // (or skipped by a resumed run) reported success with the stub checkout open.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', pauseLostBeforeVerify: true });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode, `${res.stdout}\n${res.stderr}`).toBe(1);
    expect(res.stderr).toMatch(/payments pause reads '0', not 1/);
    expect(res.stderr).toMatch(/--from-step 4/);
  });

  it('re-arming leaves the pause in place and names the lever that clears it', () => {
    const s = stage({ marker: 'true', probe: ARMED_PROBE, tfvarsState: 'dark' });
    const res = go(s, 'armed', 'yes\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/scripts\/payments-pause\.sh --target production --resume/);
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('fails the run when the host reports the other state, saying what it read', () => {
    // Defect caught: verification read the status view and exited 0 whatever it
    // said, so a deploy that left the host dark reported a successful arm.
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'dark' });
    const res = go(s, 'armed', 'yes\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/does not read payments armed and live/);
    expect(res.stderr).toMatch(/payments dark \(stub adapter/);
  });

  it('fails a disarm whose host still reads armed and live', () => {
    // The other side of the same verdict: a disarm deploy that left the live
    // adapter running must not report success.
    const s = stage({ marker: 'false', probe: ARMED_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/does not read payments dark on the stub/);
    expect(res.stderr).toMatch(/armed: SSM key live, PAYMENT_ADAPTER=live/);
  });

  it('fails the run when the status cannot be read at all', () => {
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'armed', statusFails: true });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/could not read the status/);
  });

  it('lists why the pause failed on the host, and deploys nothing', () => {
    // Defect caught: the host half's reason for failing stayed on the session's
    // stream, so the run reported only that the pause step failed, and the
    // operator had to reach the host to learn why.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', hostDbBroken: true });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode).toBe(1);
    const report = res.stderr.slice(res.stderr.indexOf('==== Closing report'));
    // Listed as the half's own entry, under the step that met it, not only as
    // the session's last line.
    expect(report).toMatch(/- payments pause \(pause\) on [^:\n]+: could not read payments_paused [^\n]*no such table/);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('fails the run and deploys nothing when the pause session fails after reporting the switch', () => {
    // Defect caught: a privileged session that ended in failure, with nothing
    // marked, judged by the switch line alone, so the run deployed and its
    // closing report never named the failed session.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', sessionFailsAfter: true });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode).toBe(1);
    const report = res.stderr.slice(res.stderr.indexOf('==== Closing report'));
    expect(report).toMatch(/- payments pause \(pause\) on [^:\n]+: exit 255/);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('writes only the switch line of the pause session to disk, and shows the rest', () => {
    // Defect caught: the privileged pause session's own output, which can carry
    // anything the stream held, kept in a temp file for the rest of the run
    // instead of shown to the operator and dropped.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', sessionPrints: true });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.exitCode, res.stderr).toBe(0);
    const onDisk = readFileSync(join(s.dir, 'pause-on-disk.txt'), 'utf-8').trim().split('\n');
    expect(onDisk).toEqual(['SWITCH_PAUSED=1']);
    expect(res.stderr).toMatch(/SESSION-ONLY-LINE from the host/);
  });

  it('announces the status stand-in, because a stubbed verification proves nothing', () => {
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nyes\n');
    expect(res.stderr).toMatch(/SYNTHETIC: status command=/);
  });
});

/**
 * Where the status view's rows are the operator's to judge (any switch off
 * production payments), a status view that exited non-zero is a warning in the
 * closing report, not a line in the scroll. Driven through the synthetic deploy
 * and status seams.
 */
describe('arming.sh — a failing status view is listed where the operator judges the rows', () => {
  function runWithStatus(statusExit: number): RunResult & { report: string } {
    fileCounter += 1;
    const dir = join(tmpDir, `status-warn-${fileCounter}`);
    mkdirSync(dir, { recursive: true });
    const deploy = join(dir, 'deploy.sh');
    writeFileSync(deploy, '#!/usr/bin/env bash\necho RECORDER-DEPLOY-RAN\n', { mode: 0o755 });
    const status = join(dir, 'status.sh');
    writeFileSync(status, `#!/usr/bin/env bash\necho "status view row"\necho "status view stopped part-way" >&2\nexit ${statusExit}\n`, { mode: 0o755 });
    const tfvars = writeTfvars(['environment    = "staging"', 'payments_armed = "armed"']);
    const r = spawnSync('bash', [ARMING, '--target', 'staging', '--state', 'dark', '--tfvars', tfvars, '--from-step', '2'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: 'yes\n',
      env: { ...process.env, ARMING_DEPLOY_CMD: deploy, ARMING_STATUS_CMD: status, FOOTBAG_CR_REPORT_TO: '' },
      ...SPAWN_GUARD,
    });
    const stderr = r.stderr ?? '';
    return {
      exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr,
      report: stderr.slice(stderr.indexOf('==== Closing report')),
    };
  }

  it('lists the status view\'s failure, with its last line, and still exits 0', () => {
    // Defect caught: the warning printed mid-stream and the run ended on its
    // closing advice, so the operator judged rows from a view that had failed.
    const r = runWithStatus(3);
    expect(r.stdout).toMatch(/RECORDER-DEPLOY-RAN/);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.report).toMatch(/Warnings \(1\):[\s\S]*exited 3[\s\S]*stopped part-way/);
  });

  it('lists nothing when the status view succeeds', () => {
    const r = runWithStatus(0);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.report).not.toMatch(/Warnings \(/);
  });
});
