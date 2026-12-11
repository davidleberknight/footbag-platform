/**
 * scripts/verify-preflip-write.sh -- the application role may write the
 * cutover's rollback artifact under pre-flip/ in the recovery bucket, and
 * nothing else there.
 *
 * Driven against a stand-in aws CLI: the policy simulator answers each action
 * with the decision the case sets (or nothing, or a failed call), and the
 * bucket-policy read returns the document the case sets. The identity check
 * goes through the shared identity stub. Nothing real is reached.
 *
 * The contract pinned here is that each check fails closed: a write the role
 * cannot make, a write or delete it can make where it must not, a decision IAM
 * did not return, a failed call, and a bucket policy the simulator cannot speak
 * for all end the run non-zero.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'verify-preflip-write.sh');

const ROLE = 'arn:aws:iam::000000000000:role/footbag-production-app-runtime';
const BUCKET_ARN = 'arn:aws:s3:::footbag-production-db-snapshots-dr';

// The policy production's tree declares on the recovery bucket: a denial of
// plaintext access, and one of deleting a stored version by anyone but the
// operator (terraform/production/s3.tf, data "aws_iam_policy_document" "dr").
const DENY_PLAINTEXT = {
  Sid: 'DenyPlaintextAccess',
  Effect: 'Deny',
  Principal: { AWS: '*' },
  Action: 's3:*',
  Resource: [BUCKET_ARN, `${BUCKET_ARN}/*`],
  Condition: { Bool: { 'aws:SecureTransport': 'false' } },
};
const DENY_VERSION_DELETION = {
  Sid: 'DenyBackupVersionDeletion',
  Effect: 'Deny',
  Principal: { AWS: '*' },
  Action: 's3:DeleteObjectVersion',
  Resource: `${BUCKET_ARN}/*`,
  Condition: { ArnNotEquals: { 'aws:PrincipalArn': 'arn:aws:iam::000000000000:user/footbag-operator' } },
};
const policyDoc = (...statements: object[]) =>
  JSON.stringify({ Version: '2012-10-17', Statement: statements });

const dir = createScratchDir('verify-preflip-write');
const bin = join(dir, 'bin');
mkdirSync(bin, { recursive: true });

// The stand-in aws: a simulation prints "<action>\t<decision>" for the case's
// decision on that action and key prefix ("none" prints nothing, "fail" fails
// the call); the bucket-policy read prints the case's document or fails.
writeFileSync(join(bin, 'aws'), [
  '#!/usr/bin/env bash',
  'printf "%s\\n" "$*" >> "$STUB_CALLS"',
  'if [[ "$1 $2" == "iam simulate-principal-policy" ]]; then',
  '  action=""; resource=""',
  '  while (( $# )); do',
  '    case "$1" in',
  '      --action-names) action="$2"; shift 2 ;;',
  '      --resource-arns) resource="$2"; shift 2 ;;',
  '      *) shift ;;',
  '    esac',
  '  done',
  '  case "$action $resource" in',
  '    "s3:PutObject "*"/pre-flip/"*) d="$STUB_PUT_PREFLIP" ;;',
  '    "s3:PutObject "*"/routine/"*) d="$STUB_PUT_ROUTINE" ;;',
  '    "s3:DeleteObject "*"/pre-flip/"*) d="$STUB_DELETE_PREFLIP" ;;',
  '    *) echo "unexpected simulation: $action $resource" >&2; exit 64 ;;',
  '  esac',
  '  case "$d" in',
  '    none) exit 0 ;;',
  '    fail) echo "An error occurred (AccessDenied) when calling the SimulatePrincipalPolicy operation" >&2; exit 254 ;;',
  '    *) printf "%s\\t%s\\n" "${STUB_NAME:-$action}" "$d"; exit 0 ;;',
  '  esac',
  'fi',
  'if [[ "$1 $2" == "s3api get-bucket-policy" ]]; then',
  '  if [[ -n "${STUB_POLICY_FAIL:-}" ]]; then',
  '    echo "An error occurred (NoSuchBucketPolicy) when calling the GetBucketPolicy operation: The bucket policy does not exist" >&2',
  '    exit 254',
  '  fi',
  '  cat "$STUB_POLICY"',
  '  exit 0',
  'fi',
  'echo "unexpected aws call: $*" >&2',
  'exit 64',
].join('\n'), { mode: 0o755 });

interface Opts {
  putPreflip?: string;
  putRoutine?: string;
  deletePreflip?: string;
  policy?: string;
  policyFail?: boolean;
  arn?: string;
  /** Action name every simulation answers under, in place of the one asked. */
  name?: string;
}

function run(args: string[], o: Opts = {}) {
  const calls = join(dir, 'calls.log');
  const policy = join(dir, 'policy.json');
  writeFileSync(calls, '');
  writeFileSync(policy, o.policy ?? policyDoc(DENY_PLAINTEXT, DENY_VERSION_DELETION));
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...awsIdentityStubEnv(dir, o.arn ? { arn: o.arn } : {}),
      VERIFY_PREFLIP_AWS_BIN: join(bin, 'aws'),
      STUB_CALLS: calls,
      STUB_POLICY: policy,
      STUB_PUT_PREFLIP: o.putPreflip ?? 'allowed',
      STUB_PUT_ROUTINE: o.putRoutine ?? 'implicitDeny',
      STUB_DELETE_PREFLIP: o.deletePreflip ?? 'implicitDeny',
      ...(o.policyFail ? { STUB_POLICY_FAIL: '1' } : {}),
      ...(o.name ? { STUB_NAME: o.name } : {}),
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: readFileSync(calls, 'utf-8') };
}

const prod = ['--target', 'production'];

describe('arguments', () => {
  it('refuses no target, staging and an unknown target, and reads nothing', () => {
    // Staging has no pre-flip bucket or grant; a read there would report on
    // a bucket that does not exist as though it were production's.
    for (const args of [[], ['--target', 'staging'], ['--target', 'preview']]) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.calls, args.join(' ')).toBe('');
    }
  });

  it('refuses an identity other than footbag-operator before any read', () => {
    // A read as the job role would report what that role's view allows,
    // not the account's answer.
    const r = run(prod, { arn: 'arn:aws:sts::000000000000:assumed-role/FootbagDevTester/someone' });
    expect(r.status).toBe(1);
    expect(r.calls).toBe('');
  });
});

describe('the pre-flip write', () => {
  it('passes the granted write, the two refusals and the bucket policy the tree declares', () => {
    // The positive case every failure below stands beside.
    const r = run(prod);
    expect(r.status, r.out).toBe(0);
    // The simulated principal is production's application role, and each
    // resource is inside the recovery bucket: a wrong role or bucket would
    // prove the right answer about the wrong thing.
    const sims = r.calls.split('\n').filter((l) => l.startsWith('iam simulate-principal-policy'));
    expect(sims).toHaveLength(3);
    for (const s of sims) {
      expect(s).toContain(`--policy-source-arn ${ROLE}`);
      expect(s).toContain(`--resource-arns ${BUCKET_ARN}/`);
    }
    expect(r.calls).toMatch(/s3api get-bucket-policy --bucket footbag-production-db-snapshots-dr --region us-west-2/);
    expect(r.out).toContain('== NOTE: VERIFY_PREFLIP_AWS_BIN');
  });

  it('fails when the role may not write under pre-flip/', () => {
    // The cutover's snapshot gate would fail with AccessDenied inside the freeze window.
    for (const d of ['implicitDeny', 'explicitDeny']) {
      expect(run(prod, { putPreflip: d }).status, d).toBe(1);
    }
  });

  it('fails when the role may write over the replicated stream or delete under pre-flip/', () => {
    // A write past the prefix can lay an object over a replicated copy; a
    // delete grant reaches the rollback artifact itself.
    expect(run(prod, { putRoutine: 'allowed' }).status).toBe(1);
    expect(run(prod, { deletePreflip: 'allowed' }).status).toBe(1);
  });

  it('fails when IAM returns no decision, or the simulation call fails', () => {
    // A check that hears nothing must not read as either answer.
    expect(run(prod, { putPreflip: 'none' }).status).toBe(1);
    expect(run(prod, { deletePreflip: 'none' }).status).toBe(1);
    expect(run(prod, { putPreflip: 'fail' }).status).toBe(1);
  });

  it('fails on a decision it does not recognise, or one given for another action', () => {
    // Only implicitDeny and explicitDeny are refusals; an empty or "None"
    // decision read as one would pass a check IAM never answered. A decision
    // for another action answers a different question.
    expect(run(prod, { deletePreflip: 'None' }).status).toBe(1);
    expect(run(prod, { putRoutine: 'None' }).status).toBe(1);
    expect(run(prod, { name: 's3:GetObject' }).status).toBe(1);
  });
});

describe('the bucket policy', () => {
  it('fails on any statement but a denial of plaintext access or of deleting a version', () => {
    // The simulator does not evaluate a bucket policy for a role, so a
    // statement of another shape could refuse or widen the write unseen.
    const allow = { Sid: 'AllowSomething', Effect: 'Allow', Principal: { AWS: '*' }, Action: 's3:PutObject', Resource: `${BUCKET_ARN}/*` };
    const denyOther = { ...DENY_PLAINTEXT, Sid: 'DenyOther', Condition: { StringNotEquals: { 'aws:PrincipalAccount': '000000000000' } } };
    const denyAll = { ...DENY_PLAINTEXT, Sid: 'DenyAll', Condition: undefined };
    // Near misses of the version-deletion denial: one that reaches the write
    // too, one that denies everything it does not name, and a grant.
    const denyMore = { ...DENY_VERSION_DELETION, Sid: 'DenyMore', Action: ['s3:DeleteObjectVersion', 's3:PutObject'] };
    const denyRest = { ...DENY_VERSION_DELETION, Sid: 'DenyRest', Action: undefined, NotAction: 's3:DeleteObjectVersion' };
    const allowDeletion = { ...DENY_VERSION_DELETION, Sid: 'AllowDeletion', Effect: 'Allow' };
    for (const [name, stmt] of [['allow', allow], ['deny on another condition', denyOther], ['unconditional deny', denyAll],
      ['deny of the write beside a deletion', denyMore], ['deny of all but a deletion', denyRest], ['grant of a deletion', allowDeletion]] as const) {
      const r = run(prod, { policy: policyDoc(DENY_PLAINTEXT, stmt) });
      expect(r.status, name).toBe(1);
      expect(r.out, name).toContain((stmt as { Sid: string }).Sid);
    }
  });

  it('fails when the policy cannot be read, is not JSON, or holds no statement', () => {
    // The tree declares a policy; its absence is drift, not a pass.
    expect(run(prod, { policyFail: true }).status).toBe(1);
    expect(run(prod, { policy: 'not json' }).status).toBe(1);
    expect(run(prod, { policy: policyDoc() }).status).toBe(1);
  });
});
