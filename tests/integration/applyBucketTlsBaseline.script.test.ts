/**
 * scripts/apply-bucket-tls-baseline.sh — the refusal that protects a live secret.
 *
 * This script applies the bucket TLS-deny baseline across three trees. The part
 * worth covering is not the apply, it is the gate in front of it: the session
 * secret's value is deliberately outside Terraform's ownership, so the only
 * correct diff on that parameter is no diff at all. A value diff means
 * ignore_changes is not taking, and confirming would write the literal
 * placeholder over a live secret and sign every member out on the next deploy.
 *
 * The gate reads the plan as JSON rather than grepping the human rendering,
 * because the human rendering elides a SecureString as (sensitive value), which
 * looks identical whether it is changing or not. That is exactly the property a
 * test can pin and an operator cannot.
 *
 * Terraform is stubbed through the script's own TERRAFORM_APPLY_BIN seam, so
 * these cases need no AWS and no state.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/apply-bucket-tls-baseline.sh');

let stubDir: string;

beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'footbag-test-tlsbaseline-'));
});

afterEach(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

/** A terraform stub: `plan` writes an empty plan file, `show -json` emits the
 *  supplied document, anything else succeeds silently. */
function terraformStub(planJson: string): string {
  const path = join(stubDir, 'terraform-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${join(stubDir, 'terraform-calls.log')}"`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "plan" ]; then',
      '    for a in "$@"; do case "$a" in -out=*) : > "${a#-out=}";; esac; done',
      '    echo "stub plan"; exit 0',
      '  fi',
      '  if [ "$arg" = "show" ]; then',
      `    cat <<'PLANJSON'`,
      planJson,
      'PLANJSON',
      '    exit 0',
      '  fi',
      'done',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

type LogsMode = 'key' | 'newer' | 'none' | 'unreadable';

/**
 * A stand-in AWS CLI on PATH, for the access-log delivery check.
 *
 * The deny and plaintext probes are answered healthily so the only thing a case
 * can put wrong is the listing. `logs` decides what the listing does: a key is a
 * live delivery, `none` is the literal string the CLI prints when the call
 * succeeded and matched nothing, and `unreadable` is the call failing — which is
 * a different answer and must stay one.
 */
function awsStubOnPath(logs: LogsMode): string {
  // `newer` answers each listing with a later key than the one before it, as a
  // bucket does while CloudFront is still delivering.
  const listing =
    logs === 'unreadable'
      ? ['    echo "An error occurred (AccessDenied)" >&2; exit 254 ;;']
      : logs === 'none'
        ? ['    echo "None" ;;']
        : logs === 'newer'
          ? [
              `    n=$(( $(cat "${join(stubDir, 'listings')}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${join(stubDir, 'listings')}"`,
              '    echo "AWSLogs/123456789012/CloudFront/E1EXAMPLE.2026-09-17-${n}.gz" ;;',
            ]
          : ['    echo "AWSLogs/123456789012/CloudFront/E1EXAMPLE.2026-09-17.gz" ;;'];
  const path = join(stubDir, 'aws');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      'case "$*" in',
      '  *list-objects-v2*)',
      ...listing,
      '  *get-bucket-policy*)',
      '    echo \'{"Statement":[{"Sid":"DenyPlaintextAccess"}]}\' ;;',
      '  *head-bucket*)',
      // The deny doing its job: the script requires the refusal to name itself
      // rather than accepting any failure at all.
      '    echo "An error occurred (AccessDenied) when calling HeadBucket" >&2; exit 254 ;;',
      '  *) echo "" ;;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

function run(args: string[], planJson?: string, logs?: LogsMode) {
  // The run settles and proves its identity before it plans or applies.
  const env: NodeJS.ProcessEnv = { ...process.env, ...awsIdentityStubEnv(stubDir) };
  if (planJson !== undefined) env.TERRAFORM_APPLY_BIN = terraformStub(planJson);
  if (logs !== undefined) {
    awsStubOnPath(logs);
    env.PATH = `${stubDir}:${process.env.PATH ?? ''}`;
  }
  // A real run refuses --yes, so a case that drives the change types APPLY at a
  // terminal instead; the terminal shows both streams as one.
  if (args.includes('--yes') && !args.includes('--dry-run')) {
    const word = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const command = ['bash', SCRIPT, ...args.filter((a) => a !== '--yes')].map(word).join(' ');
    const t = spawnAtTerminal(command, { typed: Array(6).fill('APPLY\n'), env, cwd: process.cwd() });
    const out = (t.stdout ?? '').replace(/\r\n/g, '\n');
    return { exitCode: t.status ?? -1, stdout: out, stderr: out };
  }
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env,
    ...SPAWN_GUARD,
  });
  return { exitCode: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const NO_SECRET_CHANGE = JSON.stringify({
  resource_changes: [
    {
      address: 'aws_ssm_parameter.app_session_secret',
      type: 'aws_ssm_parameter',
      name: 'app_session_secret',
      change: { actions: ['no-op'], before: { value: 'live' }, after: { value: 'live' } },
    },
  ],
});

const SECRET_CHANGING = JSON.stringify({
  resource_changes: [
    {
      address: 'aws_ssm_parameter.app_session_secret',
      type: 'aws_ssm_parameter',
      name: 'app_session_secret',
      change: {
        actions: ['update'],
        before: { value: 'the-live-secret' },
        after: { value: 'TODO-set-via-cli-after-apply' },
      },
    },
  ],
});

describe('apply-bucket-tls-baseline.sh — argument handling', () => {
  it('dry run states the sequence and touches nothing', () => {
    const r = run(['--dry-run']);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/Nothing was planned, applied or read/);
    expect(r.stdout).toMatch(/terraform\/shared/);
  });

  it('refuses a step number outside the sequence', () => {
    const r = run(['--from-step', '9']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/--from-step takes a step number from 1 to 4/);
  });

  it('rejects an unknown flag rather than ignoring it', () => {
    const r = run(['--force']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/unknown argument/);
  });
});

describe('apply-bucket-tls-baseline.sh — the session-secret gate', () => {
  // The case the gate exists for. A plan that would rewrite the value must stop
  // the run before the confirmation, not rely on an operator noticing it.
  it('refuses to apply when the plan would change the session secret value', () => {
    const r = run(['--yes'], SECRET_CHANGING);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/REFUSING: the plan would change the value of/);
    expect(r.stderr).toMatch(/aws_ssm_parameter\.app_session_secret/);
    expect(r.stderr).toMatch(/Nothing was applied/);
  });

  // And the case that must not be blocked: the parameter present and unchanged,
  // which is what a correct apply looks like once Terraform stops owning it.
  it('does not refuse when the parameter is present and unchanged', () => {
    const r = run(['--yes'], NO_SECRET_CHANGE);
    expect(r.stderr).not.toMatch(/REFUSING: the plan would change the value of/);
  });

  it('refuses when the plan cannot be parsed, rather than reading it as clean', () => {
    // The third outcome, and the one with no operator-visible symptom. A truncated
    // or unparseable plan once exited zero from the check, which made it
    // indistinguishable from a plan carrying no secret change: the gate reported
    // nothing to worry about because it had failed to look. The check now exits
    // non-zero and the caller refuses rather than assuming the answer it could not
    // compute. Driving it needs only a stub that emits something that is not JSON.
    const r = run(['--yes'], 'this is not JSON, it is a truncated plan');
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/REFUSING: the session-secret check did not complete/);
    expect(r.stderr).toMatch(/Refusing rather than|assuming it would not/);
    // It must not claim to know which way the plan would have gone.
    expect(r.stderr).not.toMatch(/REFUSING: the plan would change the value of/);
  });
});

/** The terraform calls the stub received, one argument list per line. */
function terraformCalls(): string[] {
  try {
    return readFileSync(join(stubDir, 'terraform-calls.log'), 'utf-8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function instancePlan(actions: string[]): string {
  return JSON.stringify({
    resource_changes: [
      ...JSON.parse(NO_SECRET_CHANGE).resource_changes,
      {
        address: 'aws_lightsail_instance.web',
        type: 'aws_lightsail_instance',
        name: 'web',
        change: { actions },
      },
    ],
  });
}

describe('apply-bucket-tls-baseline.sh — the web instance is never replaced by this apply', () => {
  // The instance's disk holds the member database between backups. A baseline
  // plan that also replaces it (a taint, a force-new attribute moved by a
  // provider upgrade) would destroy that disk on the operator's APPLY.
  it('refuses a staging plan that replaces the web instance, before any apply', () => {
    const r = run(['--yes'], instancePlan(['delete', 'create']));
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/REFUSING: this plan would delete and create aws_lightsail_instance\.web/);
    expect(r.stderr).toMatch(/--replace-instance/);
    expect(terraformCalls().some((c) => /(^| )apply( |$)/.test(c))).toBe(false);
  });

  it('refuses a plan that destroys the instance outright', () => {
    const r = run(['--yes'], instancePlan(['delete']));
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/REFUSING: this plan would delete aws_lightsail_instance\.web/);
    expect(terraformCalls().some((c) => /(^| )apply( |$)/.test(c))).toBe(false);
  });

  // The guard must not stop the baseline it guards: an in-place update of the
  // instance (a tag) is no delete, and the staging plan goes on to its apply.
  it('lets a plan through that only updates the instance in place', () => {
    run(['--yes'], instancePlan(['update']));
    expect(terraformCalls().some((c) => /(^| )apply( |$)/.test(c) && /terraform\/staging/.test(c))).toBe(true);
  });
});

describe('apply-bucket-tls-baseline.sh — the access-log delivery precondition', () => {
  // The second reason this script exists. It replaces a bucket policy the AWS
  // log-delivery service wrote for itself, and a wrong delivery statement errors
  // nothing: the logs simply stop arriving and nobody notices until they are
  // wanted. So the run records the newest delivered key before the apply and
  // re-reads it after.
  //
  // The failure that check cannot survive is its own reads failing. Both calls
  // answering "could not read" once compared equal, and equal is the value that
  // means "unchanged, delivery is merely batched" — so the one condition under
  // which the check can see nothing was the one it reported as fine.
  it('refuses when neither side of the comparison could be read', () => {
    const r = run(['--from-step', '1', '--yes'], NO_SECRET_CHANGE, 'unreadable');
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/could not list the staging access-log bucket/);
    expect(r.stderr).toMatch(/a live delivery from one the new policy stopped/);
    // Neither verdict on delivery may be reached on an unreadable pair.
    expect(r.stdout).not.toMatch(/NOT YET PROVED|delivery is proved/);
  });

  it('accepts a listing that succeeded and matched nothing, which is not the same answer', () => {
    // "None" is what the CLI prints for an empty match. A bucket with no logs
    // delivered yet is an ordinary state and must not be refused, or the
    // distinction the fix rests on would just be a stricter check.
    const r = run(['--from-step', '1', '--yes'], NO_SECRET_CHANGE, 'none');
    expect(r.stderr).not.toMatch(/could not list the staging access-log bucket/);
    expect(r.stdout).toMatch(/newest staging access-log key is now None/);
  });

  it('reports the delivered key when the listing is readable', () => {
    const r = run(['--from-step', '1', '--yes'], NO_SECRET_CHANGE, 'key');
    expect(r.stderr).not.toMatch(/could not list the staging access-log bucket/);
    expect(r.stdout).toMatch(/newest staging access-log key is now AWSLogs\//);
  });

  it('ends saying delivery is not yet proved when no newer log arrived, naming the later check', () => {
    // Defect caught: an unchanged newest key, which is also what a policy that
    // stopped delivery looks like, closes as "log delivery was checked", so the
    // operator never comes back and the stopped logs go unnoticed until wanted.
    const r = run(['--from-step', '1', '--yes'], NO_SECRET_CHANGE, 'key');
    expect(r.stdout).toMatch(/NOT YET PROVED for: staging/);
    expect(r.stdout).toMatch(/--verify-only/);
    expect(r.stdout).not.toMatch(/delivery is proved/);
  });

  it('ends saying delivery is proved when a newer log arrived after the apply', () => {
    const r = run(['--from-step', '1', '--yes'], NO_SECRET_CHANGE, 'newer');
    expect(r.exitCode, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/Access-log delivery is proved/);
    expect(r.stdout).not.toMatch(/NOT YET PROVED/);
  });
});

describe('apply-bucket-tls-baseline.sh — the closing claims only what the run did', () => {
  it('says nothing was applied on --verify-only, and claims no full run', () => {
    // Defect caught: a verification-only run closes with the full run's claim,
    // so its log reads as though the deny had just been applied and delivery
    // checked either side of that apply.
    const r = run(['--verify-only'], NO_SECRET_CHANGE, 'key');
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/nothing was applied/);
    expect(r.stdout).not.toMatch(/^Done\. All three/m);
  });

  it('says which steps a resumed run skipped, and claims no full run', () => {
    // Defect caught: a run resumed at the shared tree closes claiming all three
    // trees were applied and verified, though staging and production were not
    // touched or checked on this run.
    const r = run(['--from-step', '3', '--yes'], NO_SECRET_CHANGE, 'key');
    expect(r.stdout).toMatch(/Done from step 3\. Steps before it were neither applied nor/);
    expect(r.stdout).not.toMatch(/^Done\. All three/m);
  });
});

describe('apply-bucket-tls-baseline.sh — Terraform can still reach its own state', () => {
  // The last proof the run makes, and the one a lockout shows up in: the deny
  // goes onto the bucket holding Terraform's own state, so a refresh-only plan
  // that cannot reach the backend must fail the run, never be printed past. The
  // error is relayed because only its text tells a lockout from an unrelated
  // fault, and the recovery command it offers removes the protection.
  it('fails the run, relaying terraform\'s error, when the refresh-only plan cannot reach the backend', () => {
    const tfLog = join(stubDir, 'terraform-calls.log');
    const tf = join(stubDir, 'terraform-refresh-fails.sh');
    writeFileSync(
      tf,
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> ${JSON.stringify(tfLog)}`,
        'case "$*" in',
        '  *-refresh-only*)',
        '    echo "Error: stub backend refused: AccessDenied on the state object" >&2; exit 1 ;;',
        'esac',
        'exit 0',
      ].join('\n'),
      'utf-8',
    );
    chmodSync(tf, 0o755);
    awsStubOnPath('key');
    const r = spawnSync('bash', [SCRIPT, '--verify-only'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      env: {
        ...process.env,
        ...awsIdentityStubEnv(stubDir),
        TERRAFORM_APPLY_BIN: tf,
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      },
      ...SPAWN_GUARD,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refresh-only plan against terraform\/production did not succeed/);
    expect(r.stderr).toMatch(/stub backend refused: AccessDenied on the state object/);
    expect(r.stdout).not.toMatch(/Terraform still reads its own state/);
    expect(r.stdout).not.toMatch(/^Done\./m);
    // A verification run reaches the backend read and nothing that writes.
    const calls = readFileSync(tfLog, 'utf8');
    expect(calls).toMatch(/plan -refresh-only/);
    expect(calls).not.toMatch(/\bapply\b/);
  });
});

describe('apply-bucket-tls-baseline.sh — a named --profile is the identity the whole run acts as', () => {
  it('proves the named profile and runs terraform as it, not as the ambient identity', () => {
    // Defect caught: --profile reaches only the flagged aws calls, while the
    // identity proof and terraform's production and shared applies run as
    // whatever the shell carries, so the run proves one principal and changes
    // the estate as another.
    const seen = join(stubDir, 'profiles-seen.log');
    const identity = join(stubDir, 'aws-identity-records.sh');
    writeFileSync(
      identity,
      [
        '#!/usr/bin/env bash',
        'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then echo footbag-operator; exit 0; fi',
        `if [[ "$1" == "sts" ]]; then printf 'sts %s\\n' "\${AWS_PROFILE:-}" >> ${JSON.stringify(seen)}; echo arn:aws:iam::000000000000:user/footbag-operator; exit 0; fi`,
        'exit 64',
      ].join('\n'),
      'utf-8',
    );
    chmodSync(identity, 0o755);
    const tf = join(stubDir, 'terraform-records.sh');
    writeFileSync(
      tf,
      ['#!/usr/bin/env bash', `printf 'terraform %s\\n' "\${AWS_PROFILE:-}" >> ${JSON.stringify(seen)}`, 'exit 0'].join('\n'),
      'utf-8',
    );
    chmodSync(tf, 0o755);
    awsStubOnPath('key');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AWS_PROFILE_BIN: identity,
      AWS_IDENTITY_BIN: identity,
      TERRAFORM_APPLY_BIN: tf,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
    };
    delete env.AWS_PROFILE;
    const r = spawnSync('bash', [SCRIPT, '--verify-only', '--profile', 'named-for-this-run'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      env,
      ...SPAWN_GUARD,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const lines = readFileSync(seen, 'utf8').split('\n').filter(Boolean);
    expect(lines).toContain('sts named-for-this-run');
    expect(lines.filter((l) => l.startsWith('terraform '))).not.toHaveLength(0);
    for (const l of lines) expect(l, 'a call ran as an identity the run did not prove').toMatch(/ named-for-this-run$/);
  });
});
