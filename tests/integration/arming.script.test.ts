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
  existsSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { PRODUCTION_PROMPT } from '../fixtures/productionPasswordHandoff';

const ARMING = join(process.cwd(), 'scripts/arming.sh');
const MARKER = join(process.cwd(), 'scripts/production-live-marker.sh');

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function run(script: string, args: string[], input = '', env?: NodeJS.ProcessEnv): RunResult {
  const result = spawnSync('bash', [script, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input,
    ...(env ? { env } : {}),
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** The production host sudo password a case types at the terminal; a stand-in. */
const PROD_PW = 'arming-test-production-password';

/**
 * Error lines an `aws` stand-in prints on stderr, in the CLI's
 * "An error occurred (<code>) when calling the <operation> operation" shape.
 * Only the error code is matched on: the not-found code is the one failure the
 * script may read as "absent", and every other code must reach the operator.
 */
const AWS_NOT_FOUND = 'An error occurred (ParameterNotFound) when calling the GetParameter operation: stand-in';
const AWS_EXPIRED = 'An error occurred (ExpiredTokenException) when calling the GetParameter operation: The security token included in the request is expired';
const AWS_DENIED = 'An error occurred (AccessDeniedException) when calling the GetAccount operation: stand-in';

/**
 * Run arming at a pseudo-terminal, as an operator does on production, where the
 * host sudo password is typed and never filed. `password` is typed at the
 * first question (the password prompt, which comes before any APPLY because the
 * first host read is step 1's already-there check); each line of `input` then
 * answers one question after it. The terminal shows both streams as one, so
 * both fields carry everything.
 */
function atTerminal(argv: string[], input: string, env: NodeJS.ProcessEnv, password?: string): RunResult {
  const lines = input.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const typed = [...(password === undefined ? [] : [password]), ...lines].map((l) => `${l}\n`);
  const command = ['bash', ARMING, ...argv].map((a) => JSON.stringify(a)).join(' ');
  const r = spawnAtTerminal(command, { typed, env: env as Record<string, string>, cwd: process.cwd() });
  const shown = r.stdout.replace(/\r\n/g, '\n');
  return { exitCode: r.status ?? 1, stdout: shown, stderr: `${shown}${r.stderr}` };
}

/** Run arming with no terminal at all, so nothing can prompt on the developer's own. */
function detached(argv: string[], input: string, env: NodeJS.ProcessEnv): RunResult {
  const r = spawnSync('setsid', ['--wait', 'bash', ARMING, ...argv], {
    cwd: process.cwd(), encoding: 'utf-8', input, env, ...SPAWN_GUARD,
  });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'footbag-test-arming-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

let fileCounter = 0;

/**
 * What a payments disarm reads before it changes anything: the stored Stripe
 * key's prefix through an `aws` stand-in, and Stripe's view of the endpoint
 * through a stand-in for the endpoint read that ends with `checkExit` (0 when
 * Stripe lists it disabled). Returns the environment and the profile flag the
 * reads need. The endpoint read itself has its own suite.
 */
function endpointReadStandIns(checkExit = 0, storedKey = 'rk_test_standin'): { env: NodeJS.ProcessEnv; profile: string[] } {
  fileCounter += 1;
  const bin = join(tmpDir, `endpoint-read-${fileCounter}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    'name=""; prev=""',
    'for a in "$@"; do [[ "$prev" == "--name" ]] && name="$a"; prev="$a"; done',
    'case "$name" in',
    `  */secrets/stripe_secret_key) echo ${JSON.stringify(storedKey)} ;;`,
    '  */app/production_live) echo false ;;',
    '  *) echo unread ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  const check = join(bin, 'endpoint-check.sh');
  writeFileSync(check, `#!/usr/bin/env bash\necho "ENDPOINT-READ $*"\nexit ${checkExit}\n`, { mode: 0o755 });
  return {
    env: {
      ...process.env,
      ...awsIdentityStubEnv(bin),
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      ARMING_ENDPOINT_CHECK_BIN: check,
    },
    profile: ['--profile', 'stand-in-profile'],
  };
}

/**
 * The same stand-ins as endpointReadStandIns, with every Parameter Store read
 * of a name matching `nameGlob` failing with `errorLine` on stderr, as the CLI
 * fails a read.
 */
function failingParameterRead(nameGlob: string, errorLine: string): { env: NodeJS.ProcessEnv; profile: string[] } {
  const reads = endpointReadStandIns(0);
  const bin = (reads.env.PATH ?? '').split(':')[0];
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    'name=""; prev=""',
    'for a in "$@"; do [[ "$prev" == "--name" ]] && name="$a"; prev="$a"; done',
    'case "$name" in',
    `  ${nameGlob}) echo ${JSON.stringify(errorLine)} >&2; exit 254 ;;`,
    '  */secrets/stripe_secret_key) echo rk_test_standin ;;',
    '  */app/production_live) echo false ;;',
    '  *) echo unread ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  return reads;
}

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
    const endpointStep = res.stdout.indexOf("webhook endpoint is DISABLED");
    const tfvarsStep = res.stdout.indexOf('Rewrite payments_armed');
    const applyStep = res.stdout.indexOf('scripts/terraform-apply.sh --target production');
    const deployStep = res.stdout.indexOf('deploy_to_aws.sh');
    expect(endpointStep).toBeGreaterThan(-1);
    expect(endpointStep).toBeLessThan(tfvarsStep);
    expect(tfvarsStep).toBeLessThan(applyStep);
    expect(applyStep).toBeLessThan(deployStep);
  });

  it('arming skips the endpoint-disable step, which applies only to going dark', () => {
    const res = dryRun(['--target', 'production', '--state', 'armed', '--profile', 'stand-in-profile']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toMatch(/webhook endpoint is DISABLED/);
  });

  // Arming has its own precondition, and it is not the endpoint. An armed
  // production refuses to boot without the Stripe credentials, so arming ahead
  // of activation takes the site down rather than turning payments on, so this
  // direction must not state that it has no precondition at all.
  it('arming states the credential precondition and does not claim there is none', () => {
    const res = dryRun(['--target', 'production', '--state', 'armed', '--profile', 'stand-in-profile']);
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
    expect(res.stdout).not.toMatch(/--from-csv/);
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
    // A resume still takes step 1's reads, so the Stripe ones get stand-ins.
    const reads = endpointReadStandIns(0);
    const result = spawnSync(
      'bash',
      [ARMING, '--target', 'production', '--state', state, '--from-step', '4',
        '--tfvars', writeTfvars(BASE_TFVARS), ...reads.profile],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input: '',
        env: { ...process.env, ...reads.env, ARMING_DEPLOY_CMD: recorder },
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
      expect(args).not.toContain('--all-data');
      expect(args).not.toContain('-r');
    }
  });
});

describe('arming.sh — the apply goes through the shared wrapper', () => {
  // Step 3 publishes the switch. Through scripts/terraform-apply.sh the operator
  // reviews the plan that is applied and the instance-delete refusal holds; a
  // bare `terraform apply` skips both. Its failure must stop the run before the
  // deploy, or the host would be redeployed against a switch never published.
  function runApplyStep(applyExit: number): { applyArgs: string[]; deployRan: boolean; res: RunResult } {
    fileCounter += 1;
    const applyArgsFile = join(tmpDir, `apply-args-${fileCounter}.txt`);
    const deployMark = join(tmpDir, `deploy-ran-${fileCounter}`);
    const applyCmd = join(tmpDir, `apply-${fileCounter}.sh`);
    const deployCmd = join(tmpDir, `deploy-${fileCounter}.sh`);
    writeFileSync(applyCmd, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${applyArgsFile}\nexit ${applyExit}\n`);
    writeFileSync(deployCmd, `#!/usr/bin/env bash\n: > ${deployMark}\nexit 0\n`);
    chmodSync(applyCmd, 0o755);
    chmodSync(deployCmd, 0o755);
    const result = spawnSync(
      'bash',
      [ARMING, '--target', 'staging', '--switch', 'email', '--state', 'dark', '--from-step', '3',
        '--tfvars', writeTfvars(BASE_TFVARS)],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input: '',
        env: {
          ...process.env,
          ...awsIdentityStubEnv(tmpDir),
          ARMING_TERRAFORM_APPLY: applyCmd,
          ARMING_DEPLOY_CMD: deployCmd,
        },
        ...SPAWN_GUARD,
      },
    );
    let applyArgs: string[] = [];
    try {
      applyArgs = readFileSync(applyArgsFile, 'utf-8').split('\n').filter((l) => l.length > 0);
    } catch {
      applyArgs = [];
    }
    return {
      applyArgs,
      deployRan: existsSync(deployMark),
      res: { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' },
    };
  }

  it('hands the apply to terraform-apply.sh for the same environment, then deploys', () => {
    const { applyArgs, deployRan, res } = runApplyStep(0);
    expect(applyArgs).toEqual(['--target', 'staging']);
    expect(deployRan).toBe(true);
    expect(res.stderr).toMatch(/SYNTHETIC: terraform apply command=/);
  });

  it('stops before the deploy when the apply fails, naming the step to resume from', () => {
    const { deployRan, res } = runApplyStep(1);
    expect(res.exitCode).not.toBe(0);
    expect(deployRan).toBe(false);
    expect(res.stderr).toMatch(/Resume with --from-step 3/);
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
      '--profile',
      'stand-in-profile',
    ]);
    // The dry run resolves the path but performs no write, so the refusal has
    // to fire on resolution rather than at the point of writing.
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/inside this repository/);
  });
});

describe('arming.sh — tfvars rewrite', () => {
  // Arming production payments reads its step-1 preconditions with --profile,
  // so each run here gets stand-ins that read them met; the one answer typed is
  // the tfvars diff confirmation.
  function armPayments(tfvars: string, input: string): RunResult {
    const reads = endpointReadStandIns(0);
    return run(ARMING, ['--target', 'production', '--state', 'armed', '--tfvars', tfvars, ...reads.profile], input, reads.env);
  }

  it('changes only the arming scalar and leaves every other line byte-identical', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = armPayments(tfvars, 'APPLY\n');
    expect(res.exitCode).toBe(0);
    const after = readFileSync(tfvars, 'utf-8');
    expect(after).toMatch(/^payments_armed\s+= "armed"$/m);
    expect(after.split('\n').length).toBe(before.split('\n').length);
    expect(after).toMatch(/^operator_cidrs\s+= \["203\.0\.113\.7\/32"\]$/m);
    expect(after).toMatch(/^email_send_armed\s+= "dark"$/m);
  });

  it('stops before terraform and the deploy in synthetic mode', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const res = armPayments(tfvars, 'APPLY\n');
    expect(res.stdout).toMatch(/stopping before terraform and deploy/);
  });

  it('takes only APPLY at the values-file confirmation, so a yes leaves the file as it was', () => {
    // Defect caught: a second confirmation word for the same act, which teaches
    // the operator to answer yes to the prompt that arms production payments.
    const tfvars = writeTfvars(BASE_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = armPayments(tfvars, 'yes\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/Aborted: tfvars not changed/);
    expect(readFileSync(tfvars, 'utf-8')).toBe(before);
  });

  it('leaves the file alone when it already declares the wanted state', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const { env, profile } = endpointReadStandIns();
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, ...profile], '\n', env);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/already "dark"; leaving the file alone/);
  });

  it('refuses a values file that declares no arming scalar rather than inventing one', () => {
    const tfvars = writeTfvars(['environment = "production"']);
    const res = armPayments(tfvars, 'APPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no payments_armed assignment found/);
    expect(readFileSync(tfvars, 'utf-8')).not.toMatch(/payments_armed/);
  });

  it('aborts the rewrite when the shown diff is not confirmed', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const res = armPayments(tfvars, 'no\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/tfvars not changed/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });
});

describe('arming.sh — disarming cannot proceed past the Stripe endpoint', () => {
  it('aborts, changing nothing, when Stripe does not read the endpoint disabled', () => {
    // Defect caught: a host taken dark while Stripe still delivers to it, so
    // every delivery fails until Stripe disables the endpoint itself.
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const { env, profile } = endpointReadStandIns(1);
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, ...profile], '\nAPPLY\n', env);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/Stripe did not read this environment's test endpoint as disabled/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
  });

  it('reads the endpoint of the stored key\'s mode, and proceeds once Stripe reads it disabled', () => {
    // Defect caught: a test-mode stage told to disable the live endpoint, or
    // the disable taken on the operator's word rather than read.
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const { env, profile } = endpointReadStandIns(0, 'rk_test_standin');
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, ...profile], '\nAPPLY\n', env);
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/Disable this environment's test webhook endpoint/);
    expect(res.stdout).toMatch(/ENDPOINT-READ --target production --mode test --verify --expect-disabled/);
    expect(res.stdout).not.toMatch(/once you have done it/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
    const live = endpointReadStandIns(0, 'sk_live_standin');
    const tfvars2 = writeTfvars(['payments_armed   = "armed"']);
    const r2 = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars2, ...live.profile], '\nAPPLY\n', live.env);
    expect(r2.stdout).toMatch(/--mode live --verify --expect-disabled/);
  });

  it('refuses, changing nothing, when the stored key\'s mode cannot be read', () => {
    // Defect caught: an endpoint read of a guessed mode passing on the other
    // mode's endpoint, or the disable taken on trust with no --profile.
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars], '\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/mode of this environment's Stripe key could not be read \(no --profile\)/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
  });

  it('names the tool\'s own error when the stored key cannot be read, rather than a missing prefix', () => {
    // Defect caught: a failed key read was dropped and reported as a key with
    // no live or test prefix, so an expired session sent the operator to
    // inspect a secret that was fine.
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const { env, profile } = failingParameterRead('*/secrets/stripe_secret_key', AWS_EXPIRED);
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, ...profile], '\nAPPLY\n', env);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/REFUSING:[^\n]*ExpiredTokenException/);
    expect(res.stdout).not.toMatch(/ENDPOINT-READ/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
  });

  it('skips the endpoint prompt when resuming past it, and still reads the endpoint from Stripe', () => {
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const { env, profile } = endpointReadStandIns(0);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, '--from-step', '2', ...profile],
      'APPLY\n',
      env,
    );
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    // Keyed on the prompt's own wording, not on the typed word, which is now
    // APPLY everywhere and so cannot tell one prompt from another.
    expect(res.stdout).not.toMatch(/Press Enter once it is disabled/);
    expect(res.stdout).toMatch(/ENDPOINT-READ --target production --mode test --verify --expect-disabled/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });

  it('refuses a resume past step 1, applying nothing, when Stripe does not read the endpoint disabled', () => {
    // Defect caught: --from-step 2 skipping the read-only endpoint check, so a
    // resume takes the host dark while Stripe still delivers to it.
    fileCounter += 1;
    const applyMark = join(tmpDir, `apply-ran-${fileCounter}`);
    const applyCmd = join(tmpDir, `apply-${fileCounter}.sh`);
    writeFileSync(applyCmd, `#!/usr/bin/env bash\n: > ${applyMark}\nexit 0\n`, { mode: 0o755 });
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const { env, profile } = endpointReadStandIns(1);
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, '--from-step', '2', ...profile],
      'APPLY\n',
      { ...env, ARMING_TERRAFORM_APPLY: applyCmd },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(/ENDPOINT-READ --target production --mode test --verify --expect-disabled/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
    expect(existsSync(applyMark)).toBe(false);
  });
});

describe('arming.sh — arming payments reads the Stripe endpoint enabled first', () => {
  it('refuses, changing nothing, when Stripe does not read exactly one enabled, correct endpoint', () => {
    // Defect caught: payments armed while the endpoint is still disabled from
    // the last disarm, so every payout and refund event is lost while checkout
    // takes money.
    const tfvars = writeTfvars(BASE_TFVARS);
    const { env, profile } = endpointReadStandIns(1);
    const res = run(ARMING, ['--target', 'production', '--state', 'armed', '--tfvars', tfvars, ...profile], 'APPLY\n', env);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(/ENDPOINT-READ --target production --mode test --verify$/m);
    expect(res.stdout).not.toMatch(/--expect-disabled/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });

  it('arms once Stripe reads the endpoint enabled, reading the endpoint of the stored key\'s mode', () => {
    const tfvars = writeTfvars(BASE_TFVARS);
    const { env, profile } = endpointReadStandIns(0, 'sk_live_standin');
    const res = run(ARMING, ['--target', 'production', '--state', 'armed', '--tfvars', tfvars, ...profile], 'APPLY\n', env);
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/ENDPOINT-READ --target production --mode live --verify$/m);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "armed"/);
  });

  it('still reads the credentials and the endpoint on a resume past step 1', () => {
    // Defect caught: --from-step 2 skipping the read-only checks, so a resume
    // arms payments on a placeholder secret and the host refuses to boot.
    const tfvars = writeTfvars(BASE_TFVARS);
    const { env, profile } = endpointReadStandIns(0, 'TODO-placeholder');
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'armed', '--tfvars', tfvars, '--from-step', '2', ...profile],
      'APPLY\n',
      env,
    );
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(/Stripe API key parameter:\s+placeholder/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/payments_armed\s+= "dark"/);
  });

  it.each([
    ['a full run', []],
    ['a resume at the apply', ['--from-step', '3']],
    ['a dry run', ['--dry-run']],
  ])('refuses %s without --profile on production, before anything is changed', (_label, extra) => {
    // Defect caught: without --profile the credentials and the endpoint were
    // taken on a typed promise (or, on a resume past step 1, not checked at
    // all), the run rewrote the values file, applied and deployed, and then its
    // own verification could never pass on a correctly armed host.
    fileCounter += 1;
    const applyMark = join(tmpDir, `apply-ran-${fileCounter}`);
    const deployMark = join(tmpDir, `deploy-ran-${fileCounter}`);
    const applyCmd = join(tmpDir, `apply-${fileCounter}.sh`);
    const deployCmd = join(tmpDir, `deploy-${fileCounter}.sh`);
    writeFileSync(applyCmd, `#!/usr/bin/env bash\n: > ${applyMark}\nexit 0\n`, { mode: 0o755 });
    writeFileSync(deployCmd, `#!/usr/bin/env bash\n: > ${deployMark}\nexit 0\n`, { mode: 0o755 });
    const tfvars = writeTfvars(BASE_TFVARS);
    const before = readFileSync(tfvars, 'utf-8');
    const res = run(
      ARMING,
      ['--target', 'production', '--state', 'armed', '--tfvars', tfvars, ...extra],
      'APPLY\nAPPLY\n',
      { ...process.env, ARMING_TERRAFORM_APPLY: applyCmd, ARMING_DEPLOY_CMD: deployCmd },
    );
    expect(res.exitCode, res.stdout + res.stderr).toBe(2);
    expect(res.stderr).toMatch(/--profile/);
    expect(res.stdout).not.toMatch(/Type 'APPLY'/);
    expect(readFileSync(tfvars, 'utf-8')).toBe(before);
    expect(existsSync(applyMark)).toBe(false);
    expect(existsSync(deployMark)).toBe(false);
  });

  it.each([
    ['fails for a reason other than its absence', AWS_EXPIRED, /Stripe webhook secret parameter:\s+unreadable/, /ExpiredTokenException/],
    ['does not exist', AWS_NOT_FOUND, /Stripe webhook secret parameter:\s+absent/, /activate-payments\.sh/],
  ])('reports a credential read that %s as what it is, changing nothing', (_label, errorLine, shown, why) => {
    // Defect caught: every failed read reported as one undifferentiated
    // "unreadable" with the tool's own error dropped, so an expired session sent
    // the operator to fix KMS access, and a missing secret read as a fault.
    const tfvars = writeTfvars(BASE_TFVARS);
    const { env, profile } = failingParameterRead('*/secrets/stripe_webhook_secret', errorLine);
    const res = run(ARMING, ['--target', 'production', '--state', 'armed', '--tfvars', tfvars, ...profile], 'APPLY\n', env);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(shown);
    expect(res.stderr).toMatch(why);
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
    const res = run(ARMING, ['--target', 'staging', '--switch', sw, '--state', to, '--tfvars', tfvars], 'APPLY\n');
    expect(res.stdout, res.stderr).toMatch(new RegExp(`the ${sw} switch is inert on staging`));
    expect(res.stdout).not.toMatch(/once you have done it|only if activation|disarm email anyway|SES readiness/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(new RegExp(`${sw === 'payments' ? 'payments_armed' : 'email_send_armed'}\\s+= "${to}"`));
  });

  it('production still reads the endpoint before payments goes dark', () => {
    const tfvars = writeTfvars(['payments_armed   = "armed"']);
    const { env, profile } = endpointReadStandIns(1);
    const res = run(ARMING, ['--target', 'production', '--state', 'dark', '--tfvars', tfvars, ...profile], '\n', env);
    expect(res.stdout).toMatch(/this run then reads it from Stripe/);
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

  it('after an email disarm, the closing words say queued mail is lost, run through the shipped block', () => {
    // Defect caught: the words printed after a real disarm told the operator
    // the outbox was held and would send on re-arming, while a dark host
    // drains it into the stub sender, so mail they expected to go out later was
    // silently discarded. Only a real run reaches this block, so it is lifted
    // from the script whole and run as the script would run it.
    const source = readFileSync(ARMING, 'utf-8');
    // Anchored at a line start: the same condition also opens an `elif` in the
    // plan printed before anything runs, which is not this block.
    const opener = '\nif [[ "$SWITCH" == "email" && "$STATE" == "dark" ]]; then\n';
    const start = source.indexOf(opener);
    expect(start, 'the email-disarm closing block is no longer in arming.sh').toBeGreaterThan(-1);
    expect(source.indexOf(opener, start + 1), 'two blocks open on the same condition').toBe(-1);
    const end = source.indexOf('\nfi\n', start + 1);
    const block = source.slice(start + 1, end + 4);
    const res = spawnSync('bash', ['-c', `SWITCH=email STATE=dark\n${block}`], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).not.toMatch(/held rather than drained/);
    expect(res.stdout).toMatch(/drains into the stub sender[\s\S]*never goes out/);
    expect(res.stdout).toMatch(/outbound-mail-pause\.sh/);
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
   * A throwaway home holding staging's shared-account credential file, or
   * holding none. Never production's: its password is typed at the terminal,
   * never filed.
   */
  function fakeHomeWithCredential(present: boolean): string {
    fileCounter += 1;
    const home = join(tmpDir, `home-${fileCounter}`);
    mkdirSync(join(home, 'AWS'), { recursive: true });
    if (present) {
      const path = join(home, 'AWS', 'AWS_OPERATOR.txt');
      writeFileSync(path, 'host-sudo-password-not-real\n');
      chmodSync(path, 0o600);
    }
    return home;
  }

  /**
   * Against production the password is typed at a terminal when `withCredential`
   * holds, and with it withheld the run has no terminal at all, so nothing can
   * be typed and the host read goes without.
   */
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
      // Staging's credential is a file at a fixed place under the operator's
      // home, chosen by the account the alias connects as, so a case that
      // wants one present writes it, and a case that wants it absent writes
      // nothing.
      HOME: fakeHomeWithCredential(withCredential),
    };
    if (!args.includes('production')) return run(ARMING, args, input, env);
    return withCredential ? atTerminal(args, input, env, PROD_PW) : detached(args, input, env);
  }

  interface SendFacts {
    subscribed?: boolean;
    verified?: string;
    dkim?: string;
    /** `stderr`: the lookup fails with its cause on stderr alone. */
    dmarc?: boolean | 'timeout' | 'stderr';
    /** The queue Terraform publishes; absent while the feeds are off, and
     *  `expired` when the read fails for a reason other than its absence. */
    queue?: boolean | 'expired';
    /** Whether the account's sandbox state can be read. */
    account?: 'readable' | 'denied' | 'silent';
    /** The bounce domain SES holds for the domain: None before mail day, and
     *  `unreadable` when SES refuses the read. */
    mailFrom?: string;
    /** What SES says of the sender's own address: an identity, none (it sends
     *  through its domain's), or a refused read. */
    address?: 'identity' | 'not-found' | 'denied';
    /** What the email arming parameter reads; unread unless a case says. */
    armedParam?: string;
  }
  /**
   * The host stand-ins, plus an `aws` answering every read arming email takes
   * (the sandbox, the feedback topic and queue, the subscription, the sender
   * and its domain) and a `dig` answering the DMARC record, each as `facts`
   * says. Runs with --profile, which every one of those reads needs.
   */
  function runEmailArm(args: string[], input: string, envContent: string, facts: SendFacts = {}): RunResult {
    const { binDir, pinFile } = writeHostStandIns(envContent);
    const f = { subscribed: true, verified: 'True', dkim: 'SUCCESS', dmarc: true, queue: true, mailFrom: 'None', address: 'identity', ...facts };
    const queueArn = 'arn:aws:sqs:us-east-1:123456789012:footbag-production-ses-feedback';
    writeFileSync(join(binDir, 'aws'), [
      '#!/usr/bin/env bash',
      'name=""; id=""; prev=""',
      'for a in "$@"; do [[ "$prev" == "--name" ]] && name="$a"; [[ "$prev" == "--email-identity" ]] && id="$a"; prev="$a"; done',
      'case "$1 $2" in',
      f.account === 'denied'
        ? `  "sesv2 get-account") echo "${AWS_DENIED}" >&2; exit 254 ;;`
        : f.account === 'silent'
          ? '  "sesv2 get-account") exit 254 ;;'
          : '  "sesv2 get-account") echo True ;;',
      '  "ssm get-parameter")',
      '    case "$name" in',
      '      */app/ses_feedback_topic_arn) echo arn:aws:sns:us-east-1:123456789012:footbag-production-ses-feedback ;;',
      '      */app/ses_sender_identity) echo noreply@example.org ;;',
      f.queue === 'expired'
        ? `      */app/ses_feedback_queue_url) echo "${AWS_EXPIRED}" >&2; exit 254 ;;`
        : f.queue
          ? '      */app/ses_feedback_queue_url) echo https://sqs.us-east-1.amazonaws.com/123456789012/footbag-production-ses-feedback ;;'
          : `      */app/ses_feedback_queue_url) echo "${AWS_NOT_FOUND}" >&2; exit 254 ;;`,
      '      */app/production_live) echo false ;;',
      `      */app/email_send_armed) echo ${JSON.stringify(f.armedParam ?? 'unread')} ;;`,
      '      *) echo unread ;;',
      '    esac ;;',
      '  "sns list-subscriptions-by-topic")',
      `    [[ "$*" == *"Endpoint=='${queueArn}'"* ]] || { echo "unexpected query: $*" >&2; exit 255; }`,
      f.subscribed ? '    echo arn:aws:sns:us-east-1:123456789012:footbag-production-ses-feedback:0b1c' : '    echo PendingConfirmation',
      '    ;;',
      '  "sesv2 get-email-identity")',
      f.address === 'not-found'
        ? '    [[ "$id" == noreply@example.org ]] && { echo "An error occurred (NotFoundException) when calling the GetEmailIdentity operation: Email identity $id does not exist." >&2; exit 254; }'
        : f.address === 'denied'
          ? '    [[ "$id" == noreply@example.org ]] && { echo "An error occurred (AccessDeniedException) when calling the GetEmailIdentity operation: stand-in" >&2; exit 254; }'
          : '    :',
      '    case "$id $*" in',
      `      *VerifiedForSendingStatus*) echo ${JSON.stringify(f.verified)} ;;`,
      `      "example.org "*DkimAttributes.Status*) echo ${JSON.stringify(f.dkim)} ;;`,
      f.mailFrom === 'unreadable'
        ? '      "example.org "*MailFromDomain*) echo "stand-in refusal" >&2; exit 254 ;;'
        : `      "example.org "*MailFromDomain*) echo ${JSON.stringify(f.mailFrom)} ;;`,
      '      *) echo unread ;;',
      '    esac ;;',
      '  *) echo unread ;;',
      'esac',
    ].join('\n') + '\n', { mode: 0o755 });
    writeFileSync(join(binDir, 'dig'), [
      '#!/usr/bin/env bash',
      '[[ "$*" == *"TXT _dmarc.example.org @8.8.8.8"* ]] || exit 9',
      // dig +short reports an unreachable server on stdout and exits 9.
      f.dmarc === 'timeout' ? 'echo ";; connection timed out; no servers could be reached"; exit 9' : ':',
      f.dmarc === 'stderr' ? 'echo ";; communications error to 8.8.8.8#53: stand-in" >&2; exit 9' : ':',
      f.dmarc === true ?'echo \'"v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@example.org"\'' : ':',
    ].join('\n') + '\n', { mode: 0o755 });
    return atTerminal([...args, '--profile', 'stand-in-profile'], input, {
      ...process.env,
      ...awsIdentityStubEnv(tmpDir),
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pinFile,
      HOME: fakeHomeWithCredential(true),
    }, PROD_PW);
  }
  const EMAIL_ARGS = (tfvars: string) => ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars];
  const HOST_ENV = 'SES_FROM_IDENTITY=noreply@example.org\nSES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\n';

  it('reads every item before arming email, and asks only for the APPLY that arms it', () => {
    // Defect caught: email armed on the operator's word that the queue is
    // subscribed, the sender verified and the domain signed, which this run
    // can read for itself.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV);
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/b\. Feedback queue subscribed to the topic \.+ CHECKED, confirmed \(aws\)/);
    expect(res.stdout).toMatch(/c\. Sender identity noreply@example\.org \.+ CHECKED, verified \(aws\)/);
    expect(res.stdout).toMatch(/e\. DKIM signing for example\.org \.+ CHECKED, SUCCESS \(aws\)/);
    expect(res.stdout).toMatch(/DMARC record at _dmarc\.example\.org \.+ CHECKED, present \(dns\)/);
    expect(res.stdout).toMatch(/Type 'APPLY' to arm email:/);
    expect(res.stdout).not.toMatch(/attesting/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/^email_send_armed\s+= "armed"$/m);
    // The two switches are independent; arming one must never move the other.
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/^payments_armed\s+= "dark"$/m);
  });

  it.each([
    ['the queue is not a confirmed subscriber', { subscribed: false }, /bounce and complaint queue is not a confirmed subscriber/],
    ['the feeds are off, so there is no queue', { queue: false }, /bounce and complaint queue is not a confirmed subscriber/],
    ['the sender is not verified', { verified: 'False' }, /sender identity noreply@example\.org is not verified for sending with AWS \(it reads False\)/],
    ['the sender\'s verification reads as nothing', { verified: 'None' }, /is not verified for sending with AWS \(it reads None\)/],
    ['DKIM is still pending', { dkim: 'PENDING' }, /DKIM signing for example\.org reads PENDING, not SUCCESS/],
    ['mail day has come and the domain serves no DMARC record', { dmarc: false, mailFrom: 'mail.example.org' }, /_dmarc\.example\.org serves no DMARC record/],
    ['whether mail day has come cannot be read', { dmarc: false, mailFrom: 'unreadable' }, /could not be read/],
    ['the sender has no identity of its own and its domain is not verified', { address: 'not-found', verified: 'False' }, /sender identity noreply@example\.org is not verified/],
    ['the sender could not be read, which is not having no identity', { address: 'denied' }, /could not be read/],
    // Defect caught: a DNS lookup that failed was reported with its cause
    // dropped, so the operator could not tell a timeout from anything else.
    ['the DMARC lookup fails', { dmarc: 'timeout' }, /_dmarc\.example\.org could not be read at 8\.8\.8\.8: ;; connection timed out/],
    // Defect caught: a lookup whose cause dig printed only on stderr was
    // reported with nothing after the colon.
    ['the DMARC lookup fails with its cause on stderr', { dmarc: 'stderr' }, /_dmarc\.example\.org could not be read at 8\.8\.8\.8: ;; communications error to 8\.8\.8\.8#53/],
    // Defect caught: an AWS read that failed without a word left the operator
    // a refusal with no cause at all.
    ['the account read fails without a message', { account: 'silent' }, /the account could not be read from SES: aws exited 254 with no message/],
  ])('refuses, changing nothing, when %s', (_label, facts, why) => {
    // Defect caught: mail turned on while bounces go unrecorded, while SES
    // still refuses the sender, or while every message lands in spam.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV, facts as SendFacts);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(why);
    expect(res.stderr).toMatch(/Email stays dark, which is the safe state/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "dark"/);
  });

  it('lists the queue and the sender as they were read, never confirmed or verified when they are not', () => {
    // Defect caught: the readiness list printed the queue confirmed and the
    // sender verified whatever AWS answered, so the checklist the operator reads
    // contradicted the refusal printed under it.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV, { subscribed: false, verified: 'Pending' });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/b\. Feedback queue[^\n]*CHECKED, confirmed/);
    expect(res.stdout).not.toMatch(/c\. Sender identity[^\n]*CHECKED, verified/);
    expect(res.stdout).toMatch(/b\. Feedback queue subscribed to the topic \.+ CHECKED, NOT CONFIRMED \(aws\)/);
    expect(res.stdout).toMatch(/c\. Sender identity noreply@example\.org \.+ CHECKED, NOT VERIFIED, reads Pending \(aws\)/);
  });

  it.each([
    ['the queue parameter read fails for a reason other than its absence', { queue: 'expired' }, /ExpiredTokenException/],
    ['the sender identity read is refused', { address: 'denied' }, /AccessDeniedException/],
    ['the account sandbox read is refused', { account: 'denied' }, /AccessDeniedException/],
  ])('names the tool\'s own error when %s, rather than another cause', (_label, facts, toolError) => {
    // Defect caught: a failed AWS read discarded its error, so an expired session
    // or a missing permission was reported as no queue, an unverified sender or a
    // sandboxed account, and the operator went after the wrong cause.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV, facts as SendFacts);
    expect(res.exitCode).toBe(1);
    const refusal = res.stderr.slice(res.stderr.indexOf('REFUSING:'));
    expect(refusal).toMatch(/could not be read/);
    expect(refusal).toMatch(toolError);
    expect(refusal).not.toMatch(/not a confirmed subscriber/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "dark"/);
  });

  it('arms before mail day with no DMARC record yet, saying it is absent', () => {
    // Defect caught: email cannot be armed ahead of cutover at all, because the
    // record it waits for is published only by the mail-day apply.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV, { dmarc: false });
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/DMARC record at _dmarc\.example\.org \.+ CHECKED, ABSENT/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/^email_send_armed\s+= "armed"$/m);
  });

  it('arms a sender with no identity of its own, verified through its domain', () => {
    // Defect caught: a sender at a verified domain read as missing and refused.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV, { address: 'not-found' });
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/c\. Sender identity noreply@example\.org \.+ CHECKED, verified \(aws\)/);
  });

  it('refuses to arm email when the host env file has no sender identity', () => {
    // The live mail adapter requires SES_FROM_IDENTITY at boot and the compose
    // file interpolates it with no default, so arming without it crash-loops the
    // host: down rather than degraded. The script can read the value, so it
    // refuses instead of asking an operator to confirm it under pressure.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nAPPLY\n',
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
      'APPLY\nAPPLY\n',
      'SES_FROM_IDENTITY=\nSES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/REFUSING: SES_FROM_IDENTITY is not set/);
  });

  it('checks both host values off the host', () => {
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', HOST_ENV);
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/SES_FROM_IDENTITY in \/srv\/footbag\/env \.+ CHECKED, present/);
    expect(res.stdout).toMatch(/SES_FEEDBACK_QUEUE_URL in \/srv\/footbag\/env \.+ CHECKED, present/);
  });

  it('reports the host lacking the feedback queue without refusing, because boot does not need it', () => {
    // The asymmetry is the point: the sender identity stops the host, the queue
    // does not. The host picks the queue up at the next deploy, and the
    // subscription itself is read from the account.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(EMAIL_ARGS(tfvars), 'APPLY\nAPPLY\n', 'SES_FROM_IDENTITY=noreply@example.org\n');
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/SES_FEEDBACK_QUEUE_URL in \/srv\/footbag\/env \.+ CHECKED, ABSENT/);
    expect(res.stdout).toMatch(/Nothing will record a bounce/);
  });

  it('says the host values were not read, rather than reporting them absent', () => {
    // Without the production password (no terminal to type it at) the read
    // self-skips. Reporting "absent" for a value nothing looked at would refuse
    // a correctly configured host.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runWithHost(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nAPPLY\n',
      null,
      false,
    );
    expect(res.stdout).toMatch(
      /Host env file NOT read: the production host sudo password was not given at the terminal/,
    );
    // Asked once, however many reads went without it.
    expect(res.stderr.split('typed at the terminal, and this').length).toBe(2);
    // Defect caught: email armed on an attestation of what this run did not read.
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/REFUSING: 0 a b c d e could not be read on this run \(no --profile\); email is never armed on an attestation/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "dark"/);
  });

  it('names no file and asks for no password when the production alias connects as a named account', () => {
    // Same degradation, and no file named and nothing asked. An operator reading
    // a message naming a file goes and looks at it, so naming one sends them to
    // write a password where nothing reads it; and a prompt here would take a
    // person's own password for an account production is never reached as.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const { binDir, pinFile } = writeHostStandIns('');
    const res = atTerminal(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nAPPLY\n',
      {
        ...process.env,
        ...awsIdentityStubEnv(tmpDir),
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        FOOTBAG_KNOWN_HOSTS: pinFile,
        HOME: fakeHomeWithCredential(true),
        FAKE_SSH_USER: 'ada_lovelace',
      },
    );
    const out = res.stdout;
    expect(out).toMatch(/Host env file NOT read: no host sudo password can be asked for/);
    expect(out).toMatch(/named account on production/);
    expect(out).not.toContain(PRODUCTION_PROMPT);
    expect(out).not.toMatch(/_PRODUCTION\.txt/);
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
    extraEnv: Record<string, string> = {},
  ): RunResult {
    const { binDir, pinFile } = writeHostStandIns(envContent);
    fileCounter += 1;
    writeFileSync(
      join(binDir, 'aws'),
      ['#!/usr/bin/env bash', `printf '%s\\n' '${ssmValue}'`].join('\n') + '\n',
      'utf-8',
    );
    chmodSync(join(binDir, 'aws'), 0o755);
    const argv = [...args, '--profile', 'stand-in-profile'];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...awsIdentityStubEnv(tmpDir),
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pinFile,
      HOME: fakeHomeWithCredential(true),
      ...extraEnv,
    };
    return args.includes('production') ? atTerminal(argv, input, env, PROD_PW) : run(ARMING, argv, input, env);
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

  it('leaves no copy of the host env file behind after reading whether the three places agree', () => {
    // Defect caught: the host env file, which carries the session signing key and
    // the worker channel secret, left in the operator's temp directory after every
    // state run, because the read that fetched it ran in a command substitution and
    // its cleanup registration died with that subshell.
    const scratch = join(tmpDir, `tmpdir-${fileCounter}`);
    mkdirSync(scratch);
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = runWithHostAndSsm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      '',
      'EMAIL_SEND_ARMED=armed\nSES_FROM_IDENTITY=noreply@example.org\n',
      'armed',
      { TMPDIR: scratch },
    );
    // The host value was read from the fetched copy, so the copy was made here.
    expect(res.stdout, res.stderr).toMatch(/host footbag-production \(\/srv\/footbag\/env\): EMAIL_SEND_ARMED=armed/);
    const left = readdirSync(scratch).filter((f) => f.startsWith('footbag-arming-env.'));
    expect(left, 'host env copies left in the temp directory').toEqual([]);
  });

  it('still runs when the host has not caught up with the flag', () => {
    // This is the half-applied state the script exists for: the tfvars says armed
    // and the host still derives its adapter from dark. Stopping here because the
    // flag looks right is the one outcome that would make the check harmful.
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = runWithHostAndSsm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars],
      'APPLY\nAPPLY\n',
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
      'APPLY\nAPPLY\n',
    );
    expect(res.stdout).not.toMatch(/Already armed, in all three places/);
    expect(res.stdout).toMatch(/A value shown as not-read is a read this run could not take/);
  });

  it('a resume never short-circuits, whatever the state reads', () => {
    // --from-step is the operator saying which step to start at. A state read that
    // overrides that turns a deliberate resume into a silent no-op.
    const tfvars = writeTfvars(ARMED_TFVARS);
    const res = runEmailArm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed',
       '--tfvars', tfvars, '--from-step', '2'],
      'APPLY\n',
      'EMAIL_SEND_ARMED=armed\nSES_FROM_IDENTITY=noreply@example.org\nSES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\n',
      { armedParam: 'armed' },
    );
    expect(res.stdout, res.stderr).not.toMatch(/Already armed, in all three places/);
    expect(res.stdout).toMatch(/step 2: tfvars/);
  });

  it('a resume still reads SES readiness and refuses on an unmet item, changing nothing', () => {
    // Defect caught: --from-step 2 skipping the read-only SES checks, so a
    // resume arms email while DKIM is unsigned and mail lands in spam.
    const tfvars = writeTfvars(EMAIL_TFVARS);
    const res = runEmailArm(
      ['--target', 'production', '--switch', 'email', '--state', 'armed', '--tfvars', tfvars, '--from-step', '2'],
      'APPLY\n',
      'SES_FROM_IDENTITY=noreply@example.org\nSES_FEEDBACK_QUEUE_URL=https://sqs.example/queue\n',
      { dkim: 'PENDING' },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/DKIM signing for example\.org reads PENDING, not SUCCESS/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/email_send_armed\s+= "dark"/);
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
    expect(res.stdout).not.toMatch(/webhook endpoint is DISABLED/);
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
      'APPLY\n',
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
      'APPLY\n',
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/URL-bearing\s+form/);
    expect(res.stderr).toMatch(/provision-url-screening-key\.sh/);
    expect(res.stdout).not.toMatch(/step 2: tfvars/);
    expect(readFileSync(tfvars, 'utf-8')).toMatch(/url_screening_armed\s+= "dark"/);
  });

  it.each([
    ['fails for a reason other than its absence', AWS_EXPIRED, /Safe Browsing key parameter:\s+unreadable/, /ExpiredTokenException/],
    ['does not exist', AWS_NOT_FOUND, /Safe Browsing key parameter:\s+absent/, /provision-url-screening-key\.sh/],
  ])('reports a key read that %s as what it is, and still refuses', (_label, errorLine, shown, why) => {
    // Defect caught: the key read's own error was dropped, so an expired session
    // and a key never stored both read "unreadable" and sent the operator to fix
    // KMS access.
    const tfvars = writeTfvars(PROTECTION_TFVARS);
    const { env, profile } = failingParameterRead('*/secrets/safe_browsing_api_key', errorLine);
    const res = run(
      ARMING,
      ['--target', 'production', '--switch', 'url_screening', '--state', 'armed', '--tfvars', tfvars, ...profile],
      'APPLY\n',
      env,
    );
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(shown);
    expect(res.stderr).toMatch(why);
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

  it('states that going live forbids the database-replacing deploy while the marker reads live', () => {
    const res = run(MARKER, ['--set', 'live', '--dry-run']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/--value true/);
    expect(res.stdout).toMatch(/forbids the database-replacing deploy while the marker reads live/);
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
  const CONFIRM_READ = /^\s*read -r (TYPED|CONFIRM)$/;
  const PROMPT_LINE = /^\s*(printf |echo |if |else$|fi$)/;

  it.each([
    { file: ARMING, expected: 5 },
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
 * address lets the run that knows least about it proceed most freely.
 *
 * An answer is fed on stdin to show that nothing typed moves the run past a
 * refusal.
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
  it('refuses on an unknown verdict, whatever is typed, rather than carrying on to the deploy', () => {
    // Defect caught: a typed answer standing in for a firewall the run could not
    // read, so a deploy that cannot connect strands the run part-way through.
    const res = runEgressCheck('unknown', 'yes');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/Is this address covered/);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
    expect(res.stderr).toMatch(/could not be read/);
    // The instruction matters as much as the refusal. Replacing the list by
    // hand is how the standing ranges get lost, so it names the command that
    // cannot replace it.
    expect(res.stderr).toMatch(/authorize-operator-address\.sh/);
    expect(res.stderr).toMatch(/appends rather than replacing/);
  });

  it('refuses when the firewall does not admit the address, whatever is typed', () => {
    const res = runEgressCheck('uncovered', 'yes');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toMatch(/Is this address covered/);
    expect(res.stdout).not.toMatch(/REACHED_THE_DEPLOY/);
    expect(res.stderr).toMatch(/not on the allow-list/);
    expect(res.stderr).toMatch(/authorize-operator-address\.sh/);
  });

  it('asks nothing and deploys when the firewall admits the address', () => {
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
    /** What the status view was handed, one line per run of it. */
    statusHanded: string;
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
    /**
     * Payments already read dark in the parameter and on the host as well as in
     * the values file, so the run reaches the already-there stop.
     */
    alreadyDark?: boolean;
  }): Stage {
    fileCounter += 1;
    const dir = join(tmpDir, `payments-e2e-${fileCounter}`);
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, 'AWS'), { recursive: true });
    // Staging's file only; production's password is typed at the terminal.
    writeFileSync(join(home, 'AWS', 'AWS_OPERATOR.txt'), 'stand-in-sudo-password\n', { mode: 0o600 });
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
      // Every pause-switch session's action, one line each, so a case can count them.
      `grep '^ACTION=' ${JSON.stringify(stream)} >> ${JSON.stringify(join(dir, 'actions.log'))} || [[ $? == 1 ]]`,
      // The host env-file read, answered only where the host is meant to read dark.
      opts.alreadyDark
        ? `grep -q '^CONFIG_KEY=' ${JSON.stringify(stream)} || { echo "---FOOTBAG-ENV-B64---"; echo ${Buffer.from('PAYMENTS_ARMED=dark\n').toString('base64')}; exit 0; }`
        : `grep -q '^CONFIG_KEY=' ${JSON.stringify(stream)} || exit 1`,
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
      opts.alreadyDark ? '  */app/payments_armed) echo dark ;;' : '',
      '  */secrets/stripe_secret_key) echo "rk_live_standin" ;;',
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
    const statusHanded = join(dir, 'status-handed.txt');
    // Records what the status view was handed: the marker, and the first line of
    // its stdin when that is not the terminal (a read there would itself ask).
    writeFileSync(status, opts.statusFails
      ? '#!/usr/bin/env bash\necho "status view broke" >&2\nexit 3\n'
      : [
        '#!/usr/bin/env bash',
        'pw="(terminal)"; [[ -t 0 ]] || { IFS= read -r pw || true; }',
        `printf 'marker=%s pw=%s\\n' "\${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" "$pw" >> ${JSON.stringify(statusHanded)}`,
        `exec bash ${JSON.stringify(join(process.cwd(), 'scripts/bringup-status.sh'))} --target production --probe-file ${JSON.stringify(probe)}`,
      ].join('\n') + '\n',
    { mode: 0o755 });

    const pin = join(dir, 'pin');
    writeFileSync(pin, '[198.51.100.9]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o600 });
    // Stripe reads the endpoint disabled; the read itself has its own suite.
    const endpointCheck = join(dir, 'endpoint-check.sh');
    writeFileSync(endpointCheck, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

    const tfvars = writeTfvars([
      'environment    = "production"',
      `payments_armed = "${opts.tfvarsState}"`,
    ]);
    return {
      dir,
      db,
      deployLog,
      tfvars,
      statusHanded,
      env: {
        ...process.env,
        ...awsIdentityStubEnv(dir),
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FOOTBAG_HOST_SSH_BIN: join(bin, 'ssh'),
        FOOTBAG_KNOWN_HOSTS: pin,
        HOME: home,
        ARMING_DEPLOY_CMD: deploy,
        ARMING_STATUS_CMD: status,
        ARMING_ENDPOINT_CHECK_BIN: endpointCheck,
        ...(opts.sessionPrints ? { TMPDIR: dir } : {}),
      },
    };
  }

  function go(s: Stage, state: 'armed' | 'dark', input: string): RunResult {
    return atTerminal(['--target', 'production', '--state', state,
      '--tfvars', s.tfvars, '--profile', 'stand-in-profile'], input, s.env, PROD_PW);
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
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    const prompt = res.stdout.indexOf('Press Enter once it is disabled');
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

  it('asks for the production password once and hands it to every host read and the status view', () => {
    // Defect caught: a run that asks again at each host read, or whose status
    // view prompts a second time (or skips the host because nothing was handed
    // on), so the operator types the production password over and over or step
    // 5 verifies nothing.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout.split(PRODUCTION_PROMPT).length).toBe(2);
    expect(res.stdout).not.toContain(PROD_PW);
    expect(readFileSync(join(s.dir, 'stream.txt'), 'utf-8').split('\n')[0]).toBe(PROD_PW);
    expect(readFileSync(s.statusHanded, 'utf-8')).toBe(`marker=1 pw=${PROD_PW}\n`);
  });

  it('before launch, a disarm leaves the pause alone', () => {
    // The positive control: the pause is tied to the marker, so a pre-launch
    // disarm (the test-mode exercise) refuses nothing.
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).not.toMatch(/also be PAUSED/);
    expect(readFileSync(s.deployLog, 'utf-8').trim()).toBe('0');
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('after launch, a disarm that finds payments already dark sets the pause on APPLY, deploying nothing', () => {
    // Defect caught: the already-dark stop ends the run before the go-live
    // marker is read, so a launched site left dark with the pause resumed keeps
    // the stub checkout open and any member takes a tier without paying.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'dark', alreadyDark: true });
    const res = go(s, 'dark', 'APPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/Already dark, in all three places/);
    const rows = pausedRows(s);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_text).toMatch(/arming\.sh/);
    expect(res.stdout).toMatch(/payments on production: PAUSED \(read back from the host\)/);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
    expect(existsSync(s.deployLog)).toBe(false);
  });

  it('after launch, an already-dark disarm with the pause already set asks nothing and writes nothing', () => {
    // Defect caught: a re-run asking for APPLY, or appending another pause row,
    // for a pause that already holds, breaking the re-run-does-no-harm rule.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'dark', alreadyDark: true });
    expect(go(s, 'dark', 'APPLY\n').exitCode).toBe(0);
    expect(pausedRows(s)).toHaveLength(1);
    const again = go(s, 'dark', '');
    expect(again.exitCode, again.stderr).toBe(0);
    expect(again.stdout).not.toMatch(/Type 'APPLY'/);
    expect(again.stdout).toMatch(/payments pause on production: PAUSED/);
    expect(pausedRows(s)).toHaveLength(1);
  });

  it('after launch, an already-dark disarm not confirmed with APPLY changes nothing and fails', () => {
    // Defect caught: production's pause written without a person typing APPLY,
    // or a refusal that reports success while purchases are still accepted.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'dark', alreadyDark: true });
    const res = go(s, 'dark', 'no\n');
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(/Type 'APPLY' to pause payments on production/);
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('before launch, an already-dark disarm stops at once and leaves the pause alone', () => {
    // The positive control: before launch the already-there stop asks nothing.
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'dark', alreadyDark: true });
    const res = go(s, 'dark', '');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/Nothing to do, so nothing was asked and nothing was run/);
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('refuses an already-dark disarm when the go-live marker cannot be read, changing nothing', () => {
    // Defect caught: the already-dark stop reporting success on a site whose
    // launch state, and so whose need for the pause, nobody could read.
    const s = stage({ marker: null, probe: DARK_PROBE, tfvarsState: 'dark', alreadyDark: true });
    const res = go(s, 'dark', 'APPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/could not read \/footbag\/production\/app\/production_live/);
    expect(res.stdout).not.toMatch(/Already dark, in all three places/);
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('refuses before changing anything when the go-live marker cannot be read', () => {
    // A read the run could not take is never agreement: an unread marker could
    // hide the post-launch state where the stub grants tiers for free.
    const s = stage({ marker: null, probe: DARK_PROBE, tfvarsState: 'armed' });
    const before = readFileSync(s.tfvars, 'utf-8');
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/\/footbag\/production\/app\/production_live/);
    expect(res.stderr).toMatch(/Nothing has been changed/);
    expect(readFileSync(s.tfvars, 'utf-8')).toEqual(before);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('names the tool\'s own error when the go-live marker cannot be read', () => {
    // Defect caught: the marker read's error was dropped, so the refusal said
    // only that the parameter could not be read and the operator had to guess
    // whether the session, the permission or the parameter was at fault.
    const s = stage({ marker: null, probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/REFUSING: could not read \/footbag\/production\/app\/production_live[^\n]*AccessDenied/);
  });

  /**
   * Puts a recorder in place of the step-3 apply that notes what the pause
   * switch read at the moment the dark flag would have been published.
   */
  function recordApply(s: Stage): string {
    const applyLog = join(s.dir, 'apply.log');
    const apply = join(s.dir, 'apply.sh');
    writeFileSync(apply, [
      '#!/usr/bin/env bash',
      'echo RECORDER-APPLY-RAN',
      `sqlite3 ${JSON.stringify(s.db)} "SELECT COALESCE((SELECT value_json FROM system_config_current WHERE config_key='payments_paused'),'0');" > ${JSON.stringify(applyLog)}`,
    ].join('\n'), { mode: 0o755 });
    s.env = { ...s.env, ARMING_TERRAFORM_APPLY: apply };
    return applyLog;
  }

  it('after launch, a disarm sets and reads back the pause before it publishes the dark flag', () => {
    // Defect caught: the dark flag was published first, so a pause that then
    // failed left the flag reading dark with payments unpaused, and any ordinary
    // deploy would put the stub checkout on a launched site.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed' });
    const applyLog = recordApply(s);
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(readFileSync(applyLog, 'utf-8').trim()).toBe('1');
    expect(res.stdout.indexOf('payments on production: PAUSED')).toBeLessThan(res.stdout.indexOf('RECORDER-APPLY-RAN'));
    // Set once, not again at the deploy: the switch already read back set, so
    // a second privileged session on the production host is a write nobody needed.
    expect(pausedRows(s)).toHaveLength(1);
    const actions = readFileSync(join(s.dir, 'actions.log'), 'utf-8').trim().split('\n');
    expect(actions.filter((a) => a === 'ACTION=pause')).toHaveLength(1);
    expect(readFileSync(s.deployLog, 'utf-8').trim()).toBe('1');
  });

  it('after launch, a pause that does not take stops the run before the dark flag is published', () => {
    // Defect caught: the flag already read dark when the pause failed, while the
    // run said nothing had been deployed and to resume past the apply.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', pauseReadsBack: false });
    const applyLog = recordApply(s);
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/pause did not take/);
    expect(res.stdout).not.toMatch(/RECORDER-APPLY-RAN/);
    expect(existsSync(applyLog)).toBe(false);
    expect(res.stderr).toMatch(/--from-step 3/);
    expect(res.stderr).not.toMatch(/--from-step 4/);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('after launch, a resume at the deploy still pauses before it', () => {
    // Defect caught: a resume past the apply skipping the pause, so the deploy
    // puts the stub checkout on a launched site unpaused.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'dark' });
    const applyLog = recordApply(s);
    const res = atTerminal(['--target', 'production', '--state', 'dark', '--from-step', '4',
      '--tfvars', s.tfvars, '--profile', 'stand-in-profile'], '', s.env, PROD_PW);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(existsSync(applyLog)).toBe(false);
    expect(readFileSync(s.deployLog, 'utf-8').trim()).toBe('1');
    expect(pausedRows(s)).toHaveLength(1);
  });

  it('does not deploy when the pause does not read back as set', () => {
    // Defect caught: a pause invoked but never confirmed, then a deploy that
    // opens the stub checkout on a launched site.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', pauseReadsBack: false });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/pause did not take/);
    expect(res.stdout).not.toMatch(/RECORDER-DEPLOY-RAN/);
  });

  it('after launch, verification fails when the pause no longer reads as set', () => {
    // Defect caught: verification judged dark from the status view alone, whose
    // Payments row says nothing about the pause, so a pause lost after step 4
    // (or skipped by a resumed run) reported success with the stub checkout open.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', pauseLostBeforeVerify: true });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode, `${res.stdout}\n${res.stderr}`).toBe(1);
    expect(res.stderr).toMatch(/payments pause reads '0', not 1/);
    expect(res.stderr).toMatch(/--from-step 4/);
  });

  it('re-arming leaves the pause in place and names the lever that clears it', () => {
    const s = stage({ marker: 'true', probe: ARMED_PROBE, tfvarsState: 'dark' });
    const res = go(s, 'armed', 'APPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/scripts\/payments-pause\.sh --target production --resume/);
    expect(pausedRows(s)).toHaveLength(0);
  });

  it('fails the run when the host reports the other state, saying what it read', () => {
    // Defect caught: verification read the status view and exited 0 whatever it
    // said, so a deploy that left the host dark reported a successful arm.
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'dark' });
    const res = go(s, 'armed', 'APPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/does not read payments armed and live/);
    expect(res.stderr).toMatch(/payments dark \(stub adapter/);
  });

  it('before launch, arming with a test-mode key verifies once the host reads armed on the live adapter', () => {
    // Defect caught: verification accepted only a live key, so the pre-launch
    // test-mode exercise, which arms production on a test key by design, failed
    // its own arming step with production correctly armed.
    const testKeyProbe = ['ENV_FETCHED=yes', 'ENV_PAYMENTS_ARMED=armed', 'ENV_PAYMENT_ADAPTER=live',
      'ENV_WEBHOOK_SECRET=set', 'SSM_STRIPE_KEY=test', 'SSM_PRODUCTION_LIVE=false'];
    const s = stage({ marker: 'false', probe: testKeyProbe, tfvarsState: 'dark' });
    const res = go(s, 'armed', 'APPLY\n');
    expect(res.exitCode, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toMatch(/VERIFIED: production reads payments armed/);
  });

  it('after launch, arming on a test-mode key still fails verification', () => {
    // The other side: once the go-live marker reads live, a test key takes no
    // real money, so an armed host on one is not a successful arm.
    const testKeyLiveProbe = ['ENV_FETCHED=yes', 'ENV_PAYMENTS_ARMED=armed', 'ENV_PAYMENT_ADAPTER=live',
      'ENV_WEBHOOK_SECRET=set', 'SSM_STRIPE_KEY=test', 'SSM_PRODUCTION_LIVE=true'];
    const s = stage({ marker: 'true', probe: testKeyLiveProbe, tfvarsState: 'dark' });
    const res = go(s, 'armed', 'APPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/does not read payments armed and live/);
  });

  it('fails a disarm whose host still reads armed and live', () => {
    // The other side of the same verdict: a disarm deploy that left the live
    // adapter running must not report success.
    const s = stage({ marker: 'false', probe: ARMED_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/does not read payments dark on the stub/);
    expect(res.stderr).toMatch(/armed: SSM key live, PAYMENT_ADAPTER=live/);
  });

  it('fails the run when the status cannot be read at all', () => {
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'armed', statusFails: true });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/could not read the status/);
  });

  it('lists why the pause failed on the host, and deploys nothing', () => {
    // Defect caught: the host half's reason for failing stayed on the session's
    // stream, so the run reported only that the pause step failed, and the
    // operator had to reach the host to learn why.
    const s = stage({ marker: 'true', probe: DARK_PROBE, tfvarsState: 'armed', hostDbBroken: true });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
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
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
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
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
    expect(res.exitCode, res.stderr).toBe(0);
    const onDisk = readFileSync(join(s.dir, 'pause-on-disk.txt'), 'utf-8').trim().split('\n');
    expect(onDisk).toEqual(['SWITCH_PAUSED=1']);
    expect(res.stderr).toMatch(/SESSION-ONLY-LINE from the host/);
  });

  it('announces the status stand-in, because a stubbed verification proves nothing', () => {
    const s = stage({ marker: 'false', probe: DARK_PROBE, tfvarsState: 'armed' });
    const res = go(s, 'dark', 'APPLY\nAPPLY\n');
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
      input: 'APPLY\n',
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
