/**
 * scripts/verify-account-baseline.sh — reading the account-level controls that
 * nothing else re-asserts.
 *
 * Four of these are console steps with no Terraform behind them, so nothing
 * detects one being turned off and nothing notices one that was never turned on;
 * the lockdown checklist is the only record they were meant to exist. The
 * quarterly access review has the mirror problem: it told an operator to read
 * each key's last-used date in a console, so the review happened only if
 * somebody remembered where to look.
 *
 * Everything here is a read, so the whole script is drivable. What is pinned is
 * that each control is genuinely checked rather than assumed, that a partially
 * configured control counts as a failure, and that the script exits non-zero on
 * a finding so it can gate rather than only report.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/verify-account-baseline.sh');

interface Estate {
  publicAccessBlock?: string | null;
  passwordPolicy?: { min: number; reuse: number } | null;
  analyzers?: string | null;
  /** The analyzers listed in us-west-2, where the disaster-recovery buckets live. */
  analyzersWest?: string | null;
  alternateContact?: string | null;
  /** The BILLING contact alone; unset (null) unless a case sets one. */
  billingContact?: string | null;
  rootMfa?: string;
  rootKeys?: string;
  users?: string | null;
  /** Whether the IAM user footbag-operator still holds an active key. */
  superAdminKeyActive?: boolean;
  /** Whether each runtime role's trust policy still names it; null is unreadable. */
  trustsStaging?: boolean | null;
  trustsProduction?: boolean | null;
  /** The dormant Identity Center instance and its store; null is none at all. */
  ssoInstance?: string | null;
  /** How many permission sets the dormant instance carries. */
  ssoPermissionSets?: string;
  /** How many users its directory holds. */
  ssoUsers?: string;
  /**
   * The dormancy read itself does not answer: an access denial, a throttle, an
   * expired credential. Distinct from a count of zero, which is the estate's
   * intended state rather than a fault.
   */
  ssoPermissionSetsReadFails?: boolean;
  /** Whether the shared job role exists at all. */
  devTesterRole?: boolean;
  /** Whether each runtime trust policy names the job role. */
  stagingTrustsDevTester?: boolean;
  productionTrustsDevTester?: boolean;
  /** How many ACTIVE findings the external-access analyzer reports. */
  activeFindings?: string;
  /** The GuardDuty detector id; 'None' is no detector in the region. */
  detectorId?: string;
  /** The detector's Status. */
  detectorStatus?: string;
  /** The GuardDuty detector id in us-west-2, where the disaster-recovery buckets live. */
  detectorIdWest?: string;
  /** The trail's IsLogging and LatestDeliveryError, tab-separated; null is no trail. */
  trailStatus?: string | null;
  /** Whether GuardDuty's usage read answers with no rows, as a fresh account's does. */
  guardDutyUsageEmpty?: boolean;
  /**
   * The reasons SES adds an address to the account's suppression list, as text
   * output prints a list: tab-separated on one line, 'None' when the answer
   * carries no such field.
   */
  suppressedReasons?: string;
  /**
   * Subcommands whose read does not answer at all (an access denial), as
   * distinct from AWS answering that the thing is absent.
   */
  readFails?: string[];
}

/**
 * How the aws CLI reports a failed call on stderr: the API's documented error
 * code in parentheses, then the operation and a message. The script judges
 * absence by the code alone, which is the part the API documents.
 */
function awsError(code: string, operation: string): string {
  return `echo "An error occurred (${code}) when calling the ${operation} operation: stub" >&2; exit 254`;
}

const OPERATOR = 'footbag-operator';
/**
 * The job role's ARN, which unlike the thing that stood here before it is
 * predictable from the account id and the name this project chose. There is no
 * generated suffix to go stale, which is why the checks around it are about
 * the two trust documents rather than about reading the role's name back.
 */
const DEV_TESTER_ROLE_ARN = 'arn:aws:iam::111122223333:role/FootbagDevTester';

function trustDocument(names: boolean, extras: Array<string | null>): string {
  const principals = names
    ? [`arn:aws:iam::111122223333:user/${OPERATOR}`, 'arn:aws:iam::111122223333:user/src']
    : ['arn:aws:iam::111122223333:user/src'];
  const federated = extras.filter((arn): arn is string => arn !== null);
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: [...principals, ...federated] },
        Action: 'sts:AssumeRole',
      },
    ],
  });
}

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-baseline-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** A healthy account, which each case then spoils in exactly one way. */
const HEALTHY: Required<Estate> = {
  publicAccessBlock: 'True\tTrue\tTrue\tTrue',
  passwordPolicy: { min: 14, reuse: 24 },
  analyzers: 'footbag-account-analyzer',
  analyzersWest: 'footbag-account-analyzer',
  alternateContact: 'ops@example.invalid',
  billingContact: null,
  rootMfa: '1',
  rootKeys: '0',
  users: 'footbag-operator',
  superAdminKeyActive: true,
  trustsStaging: true,
  trustsProduction: true,
  // The dormant instance is PRESENT on the healthy sheet, because it is present
  // in the account and being present is not the fault. Empty is the healthy
  // state, and the counts below are what say so.
  ssoInstance: 'arn:aws:sso:::instance/ssoins-abc\td-123456',
  ssoPermissionSets: '0',
  ssoUsers: '0',
  ssoPermissionSetsReadFails: false,
  // The identity tree has not been applied, so there is no job role yet and
  // nothing to compare against either trust document. That is the estate as it
  // stands rather than a finding.
  devTesterRole: false,
  stagingTrustsDevTester: false,
  productionTrustsDevTester: false,
  activeFindings: '0',
  detectorId: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
  detectorStatus: 'ENABLED',
  detectorIdWest: 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3',
  trailStatus: 'True\tNone',
  guardDutyUsageEmpty: false,
  suppressedReasons: 'BOUNCE\tCOMPLAINT',
  readFails: [],
};

function awsStub(estate: Estate): string {
  const e = { ...HEALTHY, ...estate };
  const path = join(workDir, 'aws-stub.sh');
  const pwPolicy =
    e.passwordPolicy === null
      ? `    ${awsError('NoSuchEntity', 'GetAccountPasswordPolicy')}`
      : `    printf '%s' ${JSON.stringify(
          JSON.stringify({
            PasswordPolicy: {
              MinimumPasswordLength: e.passwordPolicy.min,
              PasswordReusePrevention: e.passwordPolicy.reuse,
            },
          }),
        )}`;
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      ...e.readFails.map(
        (sub) => `[[ "$2" == ${JSON.stringify(sub)} ]] && { ${awsError('AccessDeniedException', 'Stub')}; }`,
      ),
      'case "$2" in',
      '  get-caller-identity) echo 111122223333 ;;',
      `  get-public-access-block) ${
        e.publicAccessBlock === null ? awsError('NoSuchPublicAccessBlockConfiguration', 'GetPublicAccessBlock') :`printf '%s\\n' ${JSON.stringify(e.publicAccessBlock)}`
      } ;;`,
      '  get-account-password-policy)',
      pwPolicy,
      '    ;;',
      // Each region answers with its own analyzers, as AWS's regional
      // analyzers do.
      `  list-analyzers) if [[ " $* " == *" --region us-west-2 "* ]]; then ${
        e.analyzersWest === null ? 'exit 1' : `printf '%s\\n' ${JSON.stringify(e.analyzersWest)}`
      }; else ${
        e.analyzers === null ? 'exit 1' : `printf '%s\\n' ${JSON.stringify(e.analyzers)}`
      }; fi ;;`,
      '  get-alternate-contact)',
      `    if [[ " $* " == *" BILLING "* ]]; then ${
        e.billingContact == null ? awsError('ResourceNotFoundException', 'GetAlternateContact') : `printf '%s\\n' ${JSON.stringify(e.billingContact)}`
      }; else ${
        e.alternateContact === null ? awsError('ResourceNotFoundException', 'GetAlternateContact') : `printf '%s\\n' ${JSON.stringify(e.alternateContact)}`
      }; fi ;;`,
      '  get-account-summary)',
      `    printf '%s' ${JSON.stringify(
        JSON.stringify({
          SummaryMap: { AccountMFAEnabled: Number(e.rootMfa), AccountAccessKeysPresent: Number(e.rootKeys) },
        }),
      )}`,
      '    ;;',
      // Two services answer to this subcommand, and they are different
      // questions: `iam list-users` is the account's IAM user inventory, and
      // `identitystore list-users` is the dormancy check on the directory. A
      // stub keyed on the subcommand alone would answer one with the other.
      '  list-users)',
      '    if [[ "$1" == "identitystore" ]]; then',
      `      printf '%s\\n' ${JSON.stringify(e.ssoUsers)}`,
      '    else',
      `      ${e.users === null ? 'exit 1' : `printf '%s\\n' ${JSON.stringify(e.users)}`}`,
      '    fi',
      '    ;;',
      // Two different calls land on this arm. The per-user inventory asks for
      // every key with its dates; the footbag-operator check asks only for the Active
      // ones, and is told apart by `Active` appearing in its query.
      '  list-access-keys)',
      '    if [[ "$*" == *Active* ]]; then',
      `      ${e.superAdminKeyActive === false ? "printf ''" : "printf 'AKIAEXAMPLE\\n'"}`,
      '    else',
      "      printf 'AKIAEXAMPLE\\tActive\\t2026-03-13T00:00:00Z\\n'",
      '    fi',
      '    ;;',
      '  get-access-key-last-used) printf \'2026-09-16T00:00:00Z\\n\' ;;',
      '  get-role)',
      // The job role itself, asked for by name. A non-zero exit is how the
      // script learns it does not exist, which is the pre-apply state.
      `    if [[ "$*" == *FootbagDevTester* ]]; then ${
        e.devTesterRole ? "printf '{}\\n'" : awsError('NoSuchEntity', 'GetRole')
      }; fi`,
      `    if [[ "$*" == *footbag-staging-app-runtime* ]]; then ${
        e.trustsStaging === null
          ? 'exit 1'
          : `printf '%s' ${JSON.stringify(
              trustDocument(e.trustsStaging !== false, [
                e.stagingTrustsDevTester ? DEV_TESTER_ROLE_ARN : null,
              ]),
            )}`
      }; fi`,
      `    if [[ "$*" == *footbag-production-app-runtime* ]]; then ${
        e.trustsProduction === null
          ? 'exit 1'
          : `printf '%s' ${JSON.stringify(
              trustDocument(e.trustsProduction !== false, [
                e.productionTrustsDevTester ? DEV_TESTER_ROLE_ARN : null,
              ]),
            )}`
      }; fi`,
      '    ;;',
      // The dormant instance and the two counts that say it is still dormant.
      // A real `--output text` pair is tab-separated on one line, and the tab
      // has to be a real one: printf interprets escapes in its format string,
      // never in a %s argument, so joining in JavaScript would emit a literal
      // backslash-t and the instance ARN and store id would arrive as one word,
      // which is the difference between the store being read and being skipped.
      `  list-instances) ${
        e.ssoInstance === null
          ? "printf ''"
          : `printf '%s\\t%s\\n' ${e.ssoInstance
              .split('\t')
              .map((v) => JSON.stringify(v))
              .join(' ')}`
      } ;;`,
      `  list-permission-sets) ${
        e.ssoPermissionSetsReadFails ? 'exit 254' : `printf '%s\\n' ${JSON.stringify(e.ssoPermissionSets)}`
      } ;;`,
      `  list-findings) printf '%s\\n' ${JSON.stringify(e.activeFindings)} ;;`,
      // Each region answers with its own detector, as GuardDuty's regional
      // detectors do.
      `  list-detectors) if [[ " $* " == *" --region us-west-2 "* ]]; then printf '%s\\n' ${JSON.stringify(
        e.detectorIdWest,
      )}; else printf '%s\\n' ${JSON.stringify(e.detectorId)}; fi ;;`,
      `  get-detector) printf '%s\\n' ${JSON.stringify(e.detectorStatus)} ;;`,
      `  get-usage-statistics) ${
        e.guardDutyUsageEmpty ? "printf ''" : "printf 'S3_DATA_EVENTS\\t0.42\\tUSD\\nCLOUD_TRAIL\\t0.03\\tUSD\\n'"
      } ;;`,
      // The list belongs to one region, so a read of any region but the one mail
      // is sent from answers with nothing on it. %b turns the escaped tab back
      // into the real one the CLI prints.
      `  get-account) if [[ "$1" == "sesv2" && " $* " == *" --region us-east-1 "* ]]; then printf '%b\\n' ${JSON.stringify(
        e.suppressedReasons,
      )}; else echo None; fi ;;`,
      // A real `--output text` pair is tab-separated, and the tab must be a real
      // one, for the reason the Identity Center arm below gives.
      `  get-trail-status) ${
        e.trailStatus === null
          ? awsError('TrailNotFoundException', 'GetTrailStatus')
          : `printf '%s\\t%s\\n' ${e.trailStatus
              .split('\t')
              .map((v) => JSON.stringify(v))
              .join(' ')}`
      } ;;`,
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/** Both detectors, as the shared tree's state lists them once applied. */
const DETECTOR_ADDRESSES = ['aws_guardduty_detector.account[0]', 'aws_guardduty_detector.account_us_west_2[0]'];

/** Both alternate contacts, as the shared tree's state lists them once applied. */
const CONTACT_ADDRESSES = ['aws_account_alternate_contact.operations[0]', 'aws_account_alternate_contact.security[0]'];

/**
 * The shared tree as the run reads it to explain an absent detector or an
 * unset contact: the enable_guardduty switch and the
 * enable_account_alternate_contacts switch in its values file, and the
 * addresses its state lists. Defaults to the GuardDuty switch on, the contacts
 * switch absent, and both detectors applied.
 */
interface SharedTree {
  switchOn?: boolean;
  contactsOn?: boolean;
  inState?: string[];
  stateReadFails?: boolean;
}
let sharedTreeCount = 0;
function sharedTreeEnv(tree: SharedTree = {}): NodeJS.ProcessEnv {
  // Files of its own per call, so the run's default never overwrites a case's.
  const n = ++sharedTreeCount;
  const tfvars = join(workDir, `shared-${n}.tfvars`);
  writeFileSync(
    tfvars,
    `enable_guardduty = ${tree.switchOn === false ? 'false' : 'true'}\n` +
      (tree.contactsOn === undefined ? '' : `enable_account_alternate_contacts = ${tree.contactsOn}\n`),
  );
  const listing = join(workDir, `shared-state-${n}.txt`);
  writeFileSync(listing, (tree.inState ?? DETECTOR_ADDRESSES).map((a) => `${a}\n`).join(''));
  const tf = join(workDir, `terraform-shared-${n}`);
  writeFileSync(tf, [
    '#!/usr/bin/env bash',
    tree.stateReadFails
      ? 'echo "Error: Backend initialization required, please run \\"terraform init\\"" >&2; exit 1'
      : `cat ${JSON.stringify(listing)}`,
  ].join('\n') + '\n');
  chmodSync(tf, 0o755);
  return { ACCOUNT_BASELINE_TFVARS: tfvars, ACCOUNT_BASELINE_TERRAFORM_BIN: tf };
}

function run(estate: Estate = {}, args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: '',
    env: {
      ...process.env,
      ...NO_AWS_CREDENTIALS,
      // The run settles and proves its identity before reading the account.
      ...awsIdentityStubEnv(workDir),
      ACCOUNT_BASELINE_AWS_BIN: awsStub(estate),
      ...sharedTreeEnv(),
      ...extraEnv,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('verify-account-baseline.sh — a healthy account', () => {
  it('passes with no findings', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/No findings/);
  });

  it('reports every key with its age and last use, which is the review evidence', () => {
    const r = run();
    expect(r.stdout).toMatch(/AKIAEXAMPLE/);
    expect(r.stdout).toMatch(/age \d+d/);
    expect(r.stdout).toMatch(/last 2026-09-16/);
  });

  it('reports rather than judges whether a key should be rotated', () => {
    // The rotation rule is evidence-driven and the trigger is a human's call. A
    // script that failed on key age would be reintroducing the calendar rule
    // the project deliberately does not use.
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/rotation triggers/);
  });
});

describe('verify-account-baseline.sh — each control is genuinely checked', () => {
  it('fails when the account public-access block is absent', () => {
    const r = run({ publicAccessBlock: null });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/public access block is not configured/);
  });

  it('fails when the public-access block is only partly on', () => {
    // Three of four is not a backstop. A bucket created later inherits
    // whatever this says, which is the case the control exists for.
    const r = run({ publicAccessBlock: 'True\tTrue\tFalse\tTrue' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/settings switched off/);
  });

  it('fails when there is no password policy at all', () => {
    const r = run({ passwordPolicy: null });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no IAM account password policy/);
  });

  it('fails a password policy that is set but too weak', () => {
    const r = run({ passwordPolicy: { min: 8, reuse: 0 } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/minimum length is 8/);
    expect(r.stderr).toMatch(/does not prevent password reuse/);
  });

  // Defect caught: a policy remembering fewer previous passwords than the
  // shared tree sets passes the verifier, so a console change that weakens it
  // goes unnoticed. The healthy account remembers exactly 24 and passes.
  it('fails reuse prevention one short of the shared tree\'s 24', () => {
    const r = run({ passwordPolicy: { min: 14, reuse: 23 } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/reuse prevention is 23; 24 or more/);
    const healthy = run({});
    expect(healthy.status, healthy.stderr).toBe(0);
  });

  it('fails when no Access Analyzer is active', () => {
    const r = run({ analyzers: '' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no active IAM Access Analyzer/);
  });

  it('fails when the backup region has no analyzer, though the account region does', () => {
    // Defect caught: an analyzer sees only its own region, so the policies on
    // the disaster-recovery buckets in us-west-2 go unwatched while the run
    // reports the control in place.
    const r = run({ analyzersWest: '' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no active IAM Access Analyzer of an external-access type \(us-west-2\)/);
    expect(r.stdout + r.stderr).toMatch(/Access Analyzer active for external access \(account region\)/);
  });

  it('fails while the analyzer reports an active finding', () => {
    // An active finding is a resource policy granting an outsider access now;
    // passing on the analyzer merely existing would hide the exposure it found.
    const r = run({ activeFindings: '2' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/2 active finding/);
  });

  it('fails when there is no GuardDuty detector', () => {
    // Without the detector, S3 object-level activity and a stopped trail go
    // unreported, and the run would claim the account is watched.
    const r = run({ detectorId: 'None' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no GuardDuty detector/);
  });

  it('fails when the backup region has no GuardDuty detector, though the account region does', () => {
    // Defect caught: a detector watches only its own region, so the
    // disaster-recovery buckets in us-west-2 go unwatched while the run
    // reports threat detection in place.
    const r = run({ detectorIdWest: 'None' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no GuardDuty detector \(us-west-2\)/);
    expect(r.stdout + r.stderr).toMatch(/GuardDuty detector enabled \(account region\)/);
  });

  // Defect caught: a detector the shared tree declares and switches on, absent
  // only because the tree has not been applied yet, reads as a failed account
  // and sends the operator to the switch-on script, which changes nothing.
  it('reads a declared, switched-on detector the shared tree has not applied yet as pending, naming the apply', () => {
    const r = run({ detectorIdWest: 'None' }, [], sharedTreeEnv({ inState: [DETECTOR_ADDRESSES[0]] }));
    expect(r.status, r.stderr).toBe(3);
    expect(listed(r.stderr, 'Errors')).toBe('');
    expect(listed(r.stderr, 'Not proven')).toMatch(
      /NOT APPLIED GuardDuty detector \(us-west-2\): .*bash scripts\/terraform-apply-all\.sh --target production creates it/,
    );
    expect(r.stdout + r.stderr).not.toMatch(/apply-account-baseline\.sh --enable-guardduty/);
  });

  // Defect caught: an absent detector whose switch is off reads as merely
  // pending, so the account goes unwatched with nothing failing.
  it('fails an absent detector whose switch is off, naming the switch-on script', () => {
    const r = run({ detectorIdWest: 'None' }, [], sharedTreeEnv({ switchOn: false, inState: [] }));
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(/no GuardDuty detector \(us-west-2\): enable_guardduty is off/);
    expect(r.stdout + r.stderr).toMatch(/apply-account-baseline\.sh --enable-guardduty/);
  });

  // Defect caught: a detector deleted outside Terraform, which the state still
  // lists, reads as never applied, so a removal of threat detection is waved
  // through as routine pending work.
  it('fails a detector the shared state holds but AWS does not, as deleted outside Terraform', () => {
    const r = run({ detectorIdWest: 'None' });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(/no GuardDuty detector \(us-west-2\), though the shared tree's state holds one/);
  });

  // Defect caught: an unreadable state taken as "not applied", which would
  // excuse a deletion the run simply could not see.
  it('fails, with terraform\'s own words, when the shared state cannot be read to explain an absent detector', () => {
    const r = run({ detectorIdWest: 'None' }, [], sharedTreeEnv({ stateReadFails: true }));
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(/state could not be read to say why: Error: Backend initialization required/);
  });

  it('reports GuardDuty cost by feature for the usage review', () => {
    // Defect caught: without the line, the review after the free trial
    // depends on someone remembering a console page; S3 protection is the
    // part that scales with traffic and must be visible here.
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/GuardDuty cost, last 30 days, by feature \(account region\):/);
    expect(r.stdout).toMatch(/GuardDuty cost, last 30 days, by feature \(us-west-2\):/);
    expect(r.stdout).toMatch(/S3_DATA_EVENTS 0\.42 USD/);
  });

  // Defect caught: a usage read with no rows yet, as a fresh account's is,
  // ends the run part way, so every check after GuardDuty goes unread and the
  // baseline gate can never pass.
  it('reads on past a GuardDuty usage answer with no rows, through to the closing report', () => {
    const r = run({ guardDutyUsageEmpty: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/PASS {2}root has MFA enabled/);
    expect(r.stdout).toContain('No findings.');
    expect(r.stderr).toMatch(/0 error\(s\), 0 warning\(s\)/);
  });

  it('fails a detector that exists but is suspended', () => {
    // A suspended detector reads as present and watches nothing.
    const r = run({ detectorStatus: 'DISABLED' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is DISABLED, not ENABLED/);
  });

  it('fails when the audit trail is missing, stopped, or not delivering', () => {
    // Each of these keeps no record while the trail still reads as configured.
    for (const [trailStatus, message] of [
      [null, /no audit trail named footbag-production-trail/],
      ['False\tNone', /is not logging/],
      ['True\tAccessDenied', /delivery error: AccessDenied/],
    ] as const) {
      const r = run({ trailStatus });
      expect(r.status, `trail status ${String(trailStatus)}`).toBe(1);
      expect(r.stderr, `trail status ${String(trailStatus)}`).toMatch(message);
    }
  });

  it('fails when the SES suppression list does not cover both bounces and complaints, naming which', () => {
    // Defect caught: a reason turned off in the console and nothing noticing,
    // so sends to a dead or complaining mailbox count against the sending
    // reputation, which the mail design relies on their not doing.
    for (const held of ['BOUNCE\tCOMPLAINT', 'COMPLAINT\tBOUNCE']) {
      const ok = run({ suppressedReasons: held });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toMatch(/PASS {2}SES account suppression list covers BOUNCE and COMPLAINT/);
    }
    for (const { held, missing, kept } of [
      { held: 'COMPLAINT', missing: ['BOUNCE'], kept: ['COMPLAINT'] },
      { held: 'BOUNCE', missing: ['COMPLAINT'], kept: ['BOUNCE'] },
      { held: '', missing: ['BOUNCE', 'COMPLAINT'], kept: [] },
      { held: 'None', missing: ['BOUNCE', 'COMPLAINT'], kept: [] },
    ]) {
      const r = run({ suppressedReasons: held });
      expect(r.status, held).toBe(1);
      for (const reason of missing) expect(r.stderr, held).toMatch(new RegExp(`ERROR: .*suppression list does not cover ${reason}`));
      for (const reason of kept) expect(r.stderr, held).not.toMatch(new RegExp(`does not cover ${reason}`));
      expect(r.stdout, held).not.toMatch(/suppression list covers/);
    }
  });

  it('filters on analyzer type, not just on status', () => {
    // The console offers two kinds and only one answers this question. An
    // unused-access analyzer reports unused roles and permissions, which is
    // useful and is not external access; passing on it would report the
    // control as in place while the mistake it exists to catch went unwatched.
    const script = readFileSync(join(process.cwd(), 'scripts/verify-account-baseline.sh'), 'utf-8');
    expect(script).toMatch(/type==`ACCOUNT`/);
    expect(script).toMatch(/type==`ORGANIZATION`/);
    expect(script).not.toMatch(/analyzers\[\?status==`ACTIVE`\]\.name/);
  });

  it('reports each unset operations and security contact separately, and as gated', () => {
    // Unset means a notice of that kind reaches only the root mailbox, and
    // nobody is told if it goes unread. It is still not a fault: the two sit
    // behind a flag that stays off until their values are set, so the
    // declared state and the actual state agree.
    const r = run({ alternateContact: 'None' });
    expect(r.stderr).toMatch(/GATED.*alternate contact OPERATIONS is unset/);
    expect(r.stderr).toMatch(/GATED.*alternate contact SECURITY is unset/);
    expect(r.stderr).not.toMatch(/GATED.*BILLING/);
  });

  // Defect caught: a contact the shared tree switched on and applied, then
  // removed by hand or lost to a failed apply, reads as gated, so the account's
  // operations and security notices reach only the root mailbox while the
  // baseline still passes.
  it('fails an unset contact whose switch is on and whose state holds it', () => {
    const tree = sharedTreeEnv({ contactsOn: true, inState: [...DETECTOR_ADDRESSES, ...CONTACT_ADDRESSES] });
    const r = run({ alternateContact: 'None' }, [], tree);
    expect(r.status, r.stderr).toBe(1);
    const errors = listed(r.stderr, 'Errors');
    for (const kind of ['OPERATIONS', 'SECURITY']) {
      expect(errors, kind).toMatch(new RegExp(`alternate contact ${kind} is unset, though the shared tree's state holds it`));
    }
    expect(r.stderr).not.toMatch(/GATED/);
    // The same switch and state with both contacts set is a clean pass, so a
    // check that fails whenever the switch is on cannot pass this case.
    const ok = run({}, [], tree);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/PASS {2}alternate contact SECURITY is set/);
  });

  // Defect caught: contacts switched on but not applied yet read as a failed
  // account, or as gated, rather than as the pending apply they are.
  it('reads an unset contact whose switch is on but which the shared tree has not applied as pending', () => {
    const r = run({ alternateContact: 'None' }, [], sharedTreeEnv({ contactsOn: true }));
    expect(r.status, r.stderr).toBe(3);
    expect(listed(r.stderr, 'Errors')).toBe('');
    const unproved = listed(r.stderr, 'Not proven');
    for (const kind of ['OPERATIONS', 'SECURITY']) {
      expect(unproved, kind).toMatch(new RegExp(`NOT APPLIED alternate contact ${kind}: declared in the shared tree and switched on`));
    }
    expect(r.stderr).not.toMatch(/GATED/);
  });

  it('still reads an unset contact as gated while its switch is explicitly off', () => {
    const r = run({ alternateContact: 'None' }, [], sharedTreeEnv({ contactsOn: false }));
    expect(r.status, r.stderr).toBe(0);
    expect(listed(r.stderr, 'Not proven')).toMatch(/GATED alternate contact OPERATIONS is unset/);
  });

  it('passes an unset billing contact, because billing notices stay with the root mailbox', () => {
    const r = run({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/PASS {2}no BILLING alternate contact: billing notices stay with the root mailbox/);
  });

  // Defect caught: a billing contact set by hand in the console sends billing
  // notices away from the shared mailbox with no tree recording it.
  it('fails a billing contact that is set, since no tree declares one', () => {
    const r = run({ billingContact: 'someone@example.invalid' });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(/a BILLING alternate contact is set/);
  });

  it('does not let a gated control decide the run', () => {
    // Defect caught: counting them makes the exit status non-zero before an
    // apply and non-zero after a completely successful one, so it cannot tell
    // an operator which has happened and the walk asks them to count failure
    // lines by eye instead.
    const r = run({ alternateContact: 'None' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('No findings.');
  });

  it('says how many are deliberately off, so silence does not read as passing', () => {
    const r = run({ alternateContact: 'None' });
    expect(r.stderr).toMatch(/2 control\(s\) not yet on/);
    expect(r.stderr).toMatch(/enable_account_alternate_contacts/);
    expect(r.stderr).toMatch(/do not decide this run/);
  });

  it('still fails a real control while a gated one is outstanding', () => {
    // The two counts are independent. A genuine fault must not be masked by
    // the gate, which is the mirror of the defect above.
    const r = run({ alternateContact: 'None', rootMfa: '0' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/GATED.*alternate contact OPERATIONS/);
    expect(r.stderr).toMatch(/1 finding\(s\)/);
  });

  it('fails when root has no MFA', () => {
    const r = run({ rootMfa: '0' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/root has NO MFA/);
  });

  it('fails when root holds an access key', () => {
    // Root holds no access keys; one present fails the baseline.
    const r = run({ rootKeys: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/root holds 1 access key/);
  });
});

/** The closing report's list of errors, warnings or unproven outcomes, so a case asserts what it lists. */
function listed(stderr: string, heading: 'Errors' | 'Warnings' | 'Not proven'): string {
  const title = heading === 'Not proven' ? '^Not proven:$' : `^${heading} \\(\\d+\\):$`;
  const at = stderr.search(new RegExp(title, 'm'));
  if (at === -1) return '';
  const rest = stderr.slice(at);
  const end = rest.slice(1).search(/^(Errors|Warnings|Proven:|Not proven:|No errors)/m);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

describe('verify-account-baseline.sh — a read that does not answer is never absence', () => {
  // Defect caught: an access denial or a throttle on a read is taken as AWS
  // saying the control is absent (or, for the dormant instance and the job
  // role, as the healthy pre-apply state), so the operator is sent to fix a
  // control that may be fine, or the gate passes having checked nothing.
  it.each([
    ['the public access block', 'get-public-access-block', /could not read the account-level public access block: .*AccessDenied/, /not configured/],
    ['the password policy', 'get-account-password-policy', /could not read the IAM account password policy: .*AccessDenied/, /no IAM account password policy/],
    ['an alternate contact', 'get-alternate-contact', /could not read the OPERATIONS alternate contact: .*AccessDenied/, /GATED/],
    ['the SES suppression list', 'get-account', /could not read the SES account suppression list: .*AccessDenied/, /suppression list does not cover/],
    ['the Identity Center instances', 'list-instances', /could not read the Identity Center instances: .*AccessDenied/, /no Identity Center instance/],
    ['the job role', 'get-role', /could not read the FootbagDevTester role: .*AccessDenied/, /no FootbagDevTester role yet/],
  ])('lists a failed read of %s as an error with the AWS message, not as absence', (_label, sub, error, absence) => {
    const r = run({ readFails: [sub] });
    expect(r.status, r.stderr).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(error);
    expect(r.stdout + r.stderr).not.toMatch(absence);
  });

  // The same reading lets AWS's own answer of absence through as absence.
  it('still reads an absence AWS names by its error code as absence', () => {
    const r = run({ publicAccessBlock: null, devTesterRole: false, ssoInstance: null });
    expect(r.status).toBe(1);
    expect(listed(r.stderr, 'Errors')).toMatch(/public access block is not configured/);
    expect(r.stdout).toMatch(/no FootbagDevTester role yet/);
    expect(r.stdout).toMatch(/no Identity Center instance in this account/);
    expect(r.stderr).not.toMatch(/could not read/);
  });

  // Defect caught: the controls deliberately off are printed mid-stream and the
  // closing report reads as though everything was in place; or they are listed
  // as warnings, so a clean run of a healthy account reads DONE WITH WARNINGS
  // and teaches the operator to ignore the warnings list.
  it('lists each control deliberately off as not proven, never as a warning, and still passes', () => {
    const r = run({ alternateContact: null });
    expect(r.status, r.stderr).toBe(0);
    const unproved = listed(r.stderr, 'Not proven');
    for (const kind of ['OPERATIONS', 'SECURITY']) {
      expect(unproved, kind).toMatch(new RegExp(`GATED alternate contact ${kind} is unset`));
    }
    expect(r.stderr).not.toMatch(/^Warnings \(\d+\):$/m);
    expect(r.stderr).toMatch(/0 error\(s\), 0 warning\(s\)/);
  });
});

describe('verify-account-baseline.sh — how it behaves', () => {
  it('refuses when no identity resolves, rather than reporting everything absent', () => {
    // Otherwise a dead credential produces a full sheet of failures and sends
    // the operator to fix controls that are perfectly fine.
    const stub = join(workDir, 'dead.sh');
    writeFileSync(stub, '#!/usr/bin/env bash\nexit 1\n', 'utf-8');
    chmodSync(stub, 0o755);
    const res = spawnSync('bash', [SCRIPT], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        ...awsIdentityStubEnv(workDir),
        ACCOUNT_BASELINE_AWS_BIN: stub,
      },
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/could not resolve an identity/);
  });

  it('names the file the four controls are declared in, and who may apply it', () => {
    // A findings report that says a control is missing without saying where it
    // is declared sends the reader to the console, which is the second writer
    // this file exists to keep out. All four are Terraform now; what separates
    // them is that the contacts carry values and so sit behind a gate.
    const r = run({ rootMfa: '0' });
    expect(r.stderr).toMatch(/terraform\/shared\/account-baseline\.tf/);
    // And the part an operator gets wrong at the keyboard: the job role cannot
    // read the shared tree's state, so this apply is footbag-operator's.
    expect(r.stderr).toMatch(/directly authenticated identity/);
  });

  it('prints only failures under --quiet', () => {
    const r = run({ rootMfa: '0' }, ['--quiet']);
    expect(r.stdout).not.toMatch(/PASS/);
    expect(r.stderr).toMatch(/ERROR: root has NO MFA/);
  });

  it('announces the stub, because stubbed evidence is worth nothing', () => {
    expect(run().stderr).toMatch(/SYNTHETIC:.*proves nothing about the account/);
  });

  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run({}, ['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });
});

/**
 * The IAM user footbag-operator, and the two trust policies the current operator
 * path runs through.
 *
 * These read the opposite way round from every check above: what is asserted is
 * that something is still THERE. The IAM user is retained permanently as the
 * directly authenticated identity, reached without assuming anything so that whatever
 * breaks the shared job role cannot take the normal route and the way back in
 * down with it, and every named dev-and-tester's path is added beside it rather than
 * in place of it. So its absence is the finding.
 *
 * The trust policies are the pair that strands everyone. Both name that user by
 * literal ARN and the chained runtime profiles resolve through them, and a
 * recreated user is a different principal, so removing an entry is not undone by
 * putting the user back. Nothing else in this tree reads them, which is why they
 * are checked here rather than left to surface as a deploy failing weeks later.
 */
describe('verify-account-baseline.sh — the directly authenticated IAM user footbag-operator', () => {
  it('passes when the key is active and both policies still name it', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/footbag-operator holds an active access key/);
    expect(r.stdout).toMatch(/footbag-staging-app-runtime still trusts/);
    expect(r.stdout).toMatch(/footbag-production-app-runtime still trusts/);
  });

  it('fails when the IAM user footbag-operator holds no active key', () => {
    // A deactivated key is not a way back in, and it reads as present to
    // anything that only counts rows.
    const r = run({ superAdminKeyActive: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/holds no active access key/);
  });

  it('fails when the staging runtime role no longer names it', () => {
    const r = run({ trustsStaging: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-staging-app-runtime no longer names/);
  });

  it('fails when the production runtime role no longer names it', () => {
    // Checked separately from staging: the operator path runs through both, and
    // one of them passing says nothing about the other.
    const r = run({ trustsProduction: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-production-app-runtime no longer names/);
  });

  it('fails when a trust policy cannot be read at all, rather than assuming it', () => {
    const r = run({ trustsProduction: null });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read the trust policy/);
  });

  it('says a recreated user does not restore a removed trust entry', () => {
    // The fact that decides whether this is a five-minute fix or an outage, and
    // the one a reader is most likely to get wrong under pressure.
    const r = run({ trustsStaging: false });
    expect(r.stdout + r.stderr).toMatch(/recreated\s*\n?\s*user is a different principal/);
  });
});

/**
 * The shared job role every named dev-and-tester assumes, checked against the
 * same two runtime trust policies for opposite answers.
 *
 * Staging must name it, because the reads a deploy makes are that job.
 * Production must not, and nothing else in the estate would ever say so:
 * production's tree declares no variable that could put it there, so a plan of
 * that tree shows nothing, and an ARN sitting in that trust document grants
 * the one thing the boundary between the two environments exists to prevent.
 */
describe('verify-account-baseline.sh — the dev-and-tester job role', () => {
  it('reports the role once it exists, with the ARN it actually has', () => {
    const r = run({ devTesterRole: true, stagingTrustsDevTester: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/FootbagDevTester: arn:aws:iam::111122223333:role\/FootbagDevTester/);
  });

  it('says nothing is owed before the identity tree has been applied', () => {
    // An absent role is the state of the estate rather than a finding. Failing
    // on it would leave a standing gate permanently red for something nobody
    // has done yet, which is how a gate stops being read.
    const r = run({ devTesterRole: false });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/no FootbagDevTester role yet/);
    expect(r.stdout + r.stderr).not.toMatch(/does not name arn:aws:iam/);
  });

  it('passes when staging names it and production does not', () => {
    const r = run({ devTesterRole: true, stagingTrustsDevTester: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/footbag-staging-app-runtime trusts FootbagDevTester/);
    expect(r.stdout).toMatch(/footbag-production-app-runtime does not name FootbagDevTester/);
  });

  it('fails when production trusts it, which no apply of that tree can produce', () => {
    // The finding this whole section exists for. The grant reaches the
    // production runtime role, the tree that owns production carries no
    // variable that could have written it, and nothing else looks at it.
    const r = run({
      devTesterRole: true,
      stagingTrustsDevTester: true,
      productionTrustsDevTester: true,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-production-app-runtime names FootbagDevTester/);
    expect(r.stdout + r.stderr).toMatch(/added by hand/);
  });

  it('fails when staging does not name it, and says which value sets it', () => {
    // A named dev-and-tester can then authenticate and reach nothing a deploy needs,
    // which reads as a broken account rather than as a missing principal.
    const r = run({ devTesterRole: true, stagingTrustsDevTester: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-staging-app-runtime does not name arn:aws:iam/);
    expect(r.stdout + r.stderr).toMatch(/dev_tester_role_arn/);
  });

  it('fails rather than passes when a trust policy cannot be read', () => {
    // An unreadable trust policy is not evidence that the role is named in it.
    const r = run({ devTesterRole: true, trustsProduction: null });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read the trust policy to check the job role is absent/);
  });

  it('keeps the directly authenticated identity a separate assertion', () => {
    // The two checks answer different questions and one passing says nothing
    // about the other: the job role being trusted does not make the way back in
    // present, and that route is what the design turns on.
    const r = run({ devTesterRole: true, stagingTrustsDevTester: true, trustsStaging: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-staging-app-runtime no longer names footbag-operator/);
  });
});

/**
 * The dormant Identity Center instance, and the standing assertion that it
 * stays dormant.
 *
 * An instance and an organization exist in this account. They were created by
 * hand while a federated operator model was being evaluated, Terraform was
 * never applied against them, and the model was abandoned. They are kept
 * rather than deleted: both are inert, both are free, both are prerequisites
 * if federation is revisited, and the organization is the prerequisite for the
 * separate emergency-access account AWS break-glass guidance recommends.
 *
 * Kept is not unwatched. An instance that grows a permission set or a
 * directory user is a second way into this account that no Terraform plan
 * shows a diff for and no operator has reason to check.
 */
describe('verify-account-baseline.sh — Identity Center dormancy', () => {
  it('reports the dormant instance as expected rather than as a finding', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/the dormant instance is present, which is expected/);
    expect(r.stdout).toMatch(/it carries no permission sets/);
    expect(r.stdout).toMatch(/its directory holds no users/);
  });

  it('passes when the account has no instance at all', () => {
    const r = run({ ssoInstance: null });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/no Identity Center instance in this account/);
  });

  it('fails when the dormant instance has grown a permission set', () => {
    // Nothing in this repository creates one, so it was made by hand, and it
    // is a way into the account that no other check here looks at.
    const r = run({ ssoPermissionSets: '2' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the dormant instance carries 2 permission set\(s\)/);
    expect(r.stdout + r.stderr).toMatch(/no Terraform plan shows/);
  });

  it('fails when the dormant directory has grown a user', () => {
    const r = run({ ssoUsers: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the dormant directory holds 1 user\(s\)/);
  });

  it('fails when the dormancy read itself does not answer', () => {
    // An access denial, a throttle and an expired credential all come back the
    // same way an empty instance does. Reporting the first as the second lets
    // this gate exit green having checked nothing, which is the one outcome a
    // standing check must never produce.
    const r = run({ ssoPermissionSetsReadFails: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read the permission sets of the dormant instance/);
    expect(r.stdout + r.stderr).toMatch(/not the same as there being none/);
  });
});

/**
 * The facts a dev-and-tester lifecycle must leave as they were: saved before,
 * compared after. Each case spoils the account in exactly one way between the
 * two runs, and the comparison must name it.
 */
describe('verify-account-baseline.sh --save / --compare', () => {
  interface Facts {
    operatorId?: string;
    operatorKeys?: string;
    attached?: string;
    inline?: string;
    inlineDoc?: string;
    mfa?: string;
    console?: boolean;
    tags?: string;
    davidKey?: string;
    stagingTrust?: object;
    productionTrust?: object;
    tagsUnreadable?: boolean;
    boundary?: string;
    groups?: string;
    sshKeys?: string;
    signingCerts?: string;
    serviceCreds?: string;
  }
  const STAGING_TRUST = {
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: ['arn:aws:iam::111122223333:user/footbag-operator', DEV_TESTER_ROLE_ARN] } }],
  };
  const PRODUCTION_TRUST = {
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: ['arn:aws:iam::111122223333:user/footbag-operator'] } }],
  };
  const BASE: Required<Facts> = {
    operatorId: 'AIDAOPERATORUNIQUEID',
    operatorKeys: 'AKIAEXAMPLE\tActive',
    attached: 'arn:aws:iam::aws:policy/AdministratorAccess',
    inline: '',
    inlineDoc: '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:ListBucket","Resource":"*"}]}',
    mfa: 'arn:aws:iam::111122223333:mfa/footbag-operator-mfa',
    console: true,
    tags: 'Project\tfootbag',
    davidKey: 'AKIADAVIDKEY0001\tActive',
    stagingTrust: STAGING_TRUST,
    productionTrust: PRODUCTION_TRUST,
    tagsUnreadable: false,
    boundary: 'None',
    groups: '',
    sshKeys: '',
    signingCerts: '',
    serviceCreds: '',
  };

  function factsStub(facts: Facts): string {
    const f = { ...BASE, ...facts };
    const path = join(workDir, 'aws-facts-stub.sh');
    // %b, because the CLI's text answers are tab-separated and JSON writes a tab
    // as a backslash escape that only %b turns back into one.
    const out = (v: string) => `printf '%b\\n' ${JSON.stringify(v)}`;
    writeFileSync(
      path,
      [
        '#!/usr/bin/env bash',
        'user=""; prev=""; for a in "$@"; do [[ "$prev" == "--user-name" || "$prev" == "--role-name" ]] && user="$a"; prev="$a"; done',
        'case "$1 $2" in',
        '  "sts get-caller-identity") echo 111122223333 ;;',
        `  "iam get-user") ${out(`${f.operatorId}\tarn:aws:iam::111122223333:user/footbag-operator\t${f.boundary}`)} ;;`,
        `  "iam list-groups-for-user") ${f.groups ? out(f.groups) : "printf ''"} ;;`,
        `  "iam list-ssh-public-keys") ${f.sshKeys ? out(f.sshKeys) : "printf ''"} ;;`,
        `  "iam list-signing-certificates") ${f.signingCerts ? out(f.signingCerts) : "printf ''"} ;;`,
        `  "iam list-service-specific-credentials") ${f.serviceCreds ? out(f.serviceCreds) : "printf ''"} ;;`,
        '  "iam list-access-keys")',
        `    if [[ "$user" == footbag-operator ]]; then ${out(f.operatorKeys)}; else ${out(f.davidKey)}; fi ;;`,
        `  "iam list-attached-user-policies") ${out(f.attached)} ;;`,
        `  "iam list-user-policies") ${f.inline ? out(f.inline) : "printf ''"} ;;`,
        `  "iam get-user-policy") ${out(f.inlineDoc)} ;;`,
        `  "iam list-mfa-devices") ${out(f.mfa)} ;;`,
        `  "iam get-login-profile") ${f.console ? "echo footbag-operator" : 'echo "An error occurred (NoSuchEntity) when calling the GetLoginProfile operation: Login Profile for User footbag-operator cannot be found." >&2; exit 254'} ;;`,
        `  "iam list-user-tags") ${f.tagsUnreadable ? 'exit 254' : out(f.tags)} ;;`,
        `  "iam list-users") ${out('footbag-operator\tdavid_leberknight')} ;;`,
        '  "iam get-role")',
        `    if [[ "$user" == footbag-staging-app-runtime ]]; then ${out(JSON.stringify(f.stagingTrust))}; else ${out(JSON.stringify(f.productionTrust))}; fi ;;`,
        'esac',
        'exit 0',
      ].join('\n'),
      'utf-8',
    );
    chmodSync(path, 0o755);
    return path;
  }

  function runFacts(facts: Facts, args: string[]) {
    const res = spawnSync('bash', [SCRIPT, ...args], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: '',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        ...awsIdentityStubEnv(workDir),
        HOME: workDir,
        // The save directory derives from TMPDIR, so the run writes inside this
        // test's own directory and never into the machine's shared temp.
        TMPDIR: workDir,
        ACCOUNT_BASELINE_AWS_BIN: factsStub(facts),
      },
      ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  function saved(): string {
    const r = runFacts({}, ['--save']);
    expect(r.status, r.stderr).toBe(0);
    const m = r.stdout.match(/to (\S+baseline-\S+\.txt)$/m);
    expect(m, r.stdout).toBeTruthy();
    return m![1];
  }

  it('saves the facts owner-only, in a private temp directory, never over an earlier file', () => {
    const first = saved();
    const second = saved();
    expect(second).not.toBe(first);
    expect(statSync(first).mode & 0o777).toBe(0o600);
    // Working state for one cycle, kept out of the credential directory.
    const saveDir = join(workDir, `footbag-baseline-${process.getuid!()}`);
    expect(first.startsWith(`${saveDir}/`)).toBe(true);
    expect(statSync(saveDir).mode & 0o777).toBe(0o700);
    expect(first).not.toContain('/AWS/');
    const body = readFileSync(first, 'utf-8');
    for (const fact of ['operator.id\tAIDAOPERATORUNIQUEID', 'operator.key\tAKIAEXAMPLE Active', 'operator.console\tpresent', 'operator.mfa\t', 'operator.tag\tProject=footbag', 'trust.footbag-staging-app-runtime\t{']) {
      expect(body, fact).toContain(fact);
    }
  });

  it('refuses to save into a temp directory others can open, which somebody else may have made', () => {
    const saveDir = join(workDir, `footbag-baseline-${process.getuid!()}`);
    mkdirSync(saveDir, { mode: 0o755 });
    chmodSync(saveDir, 0o755);
    const r = runFacts({}, ['--save']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is not a directory of yours at mode 700; nothing was saved/);
  });

  it('reports the same facts as unchanged, and a trust written in another key order as the same', () => {
    const file = saved();
    const reordered = { Statement: STAGING_TRUST.Statement, Version: STAGING_TRUST.Version };
    const r = runFacts({ stagingTrust: reordered }, ['--compare', file]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Unchanged since/);
  });

  // Defect caught: AWS writes a trust's principals back in no fixed order, so an
  // untouched account reads as CHANGED and the onboarding proof stops on a
  // difference that is not one.
  it('reports a trust whose principals come back in another order as the same, against old and new saves alike', () => {
    const principals = STAGING_TRUST.Statement[0].Principal.AWS;
    const reversed = { ...STAGING_TRUST, Statement: [{ ...STAGING_TRUST.Statement[0], Principal: { AWS: [...principals].reverse() } }] };
    const file = saved();
    const fresh = runFacts({ stagingTrust: reversed }, ['--compare', file]);
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.stdout).toMatch(/Unchanged since/);
    // A baseline saved before arrays were sorted holds the order AWS gave then.
    const old = readFileSync(file, 'utf-8').replace(
      /^trust\.footbag-staging-app-runtime\t.*$/m,
      `trust.footbag-staging-app-runtime\t${JSON.stringify(STAGING_TRUST)}`,
    );
    expect(old, 'the saved trust line was rewritten').toContain(JSON.stringify(STAGING_TRUST));
    writeFileSync(file, old, { mode: 0o600 });
    const againstOld = runFacts({ stagingTrust: reversed }, ['--compare', file]);
    expect(againstOld.status, againstOld.stderr).toBe(0);
  });

  it.each([
    ['a new access key on footbag-operator', { operatorKeys: 'AKIAEXAMPLE\tActive\nAKIASECONDKEY\tActive' }, /now: operator\.key\tAKIASECONDKEY Active/],
    ['its key made inactive', { operatorKeys: 'AKIAEXAMPLE\tInactive' }, /now: operator\.key\tAKIAEXAMPLE Inactive/],
    ['a policy attached to it', { attached: 'arn:aws:iam::aws:policy/AdministratorAccess\tarn:aws:iam::aws:policy/Other' }, /now: operator\.attached\tarn:aws:iam::aws:policy\/Other/],
    ['an inline policy added', { inline: 'Sneaky' }, /now: operator\.inline\tSneaky/],
    ['its MFA device removed', { mfa: '' }, /was: operator\.mfa/],
    ['its console sign-in removed', { console: false }, /now: operator\.console\tabsent/],
    ['a tag rewritten', { tags: 'Project\tother' }, /now: operator\.tag\tProject=other/],
    ['the user recreated under the same name', { operatorId: 'AIDARECREATEDUSERID0' }, /now: operator\.id\tAIDARECREATEDUSERID0/],
    ['production trusting the job role', { productionTrust: STAGING_TRUST }, /now: trust\.footbag-production-app-runtime/],
    ['a permissions boundary set on it', { boundary: 'arn:aws:iam::111122223333:policy/Cap' }, /now: operator\.boundary\tarn:aws:iam::111122223333:policy\/Cap/],
    ['a group membership added', { groups: 'Restricted' }, /now: operator\.group\tRestricted/],
    ['an SSH public key added', { sshKeys: 'APKAEXAMPLESSHKEY\tActive' }, /now: operator\.ssh-public-keys\tAPKAEXAMPLESSHKEY Active/],
    ['a signing certificate added', { signingCerts: 'CERTEXAMPLE\tActive' }, /now: operator\.signing-certificates\tCERTEXAMPLE Active/],
    ['a service-specific credential added', { serviceCreds: 'ACCAEXAMPLE\tActive' }, /now: operator\.service-specific-credentials\tACCAEXAMPLE Active/],
  ])('names %s as a change, with its own exit', (_label, change, pattern) => {
    const file = saved();
    const r = runFacts(change as Facts, ['--compare', file]);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/CHANGED since/);
    expect(r.stderr).toMatch(pattern as RegExp);
  });

  it('names an inline policy rewritten under the same name as a change', () => {
    // Comparing names alone passed a footbag-operator whose inline policy had
    // been edited, which is the change the comparison exists to catch.
    const before = runFacts({ inline: 'OperatorExtras' }, ['--save']);
    expect(before.status, before.stderr).toBe(0);
    const file = before.stdout.match(/to (\S+baseline-\S+\.txt)$/m)![1];
    const same = runFacts({ inline: 'OperatorExtras' }, ['--compare', file]);
    expect(same.status, same.stderr).toBe(0);
    const rewritten = runFacts(
      { inline: 'OperatorExtras', inlineDoc: '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}' },
      ['--compare', file],
    );
    expect(rewritten.status).toBe(3);
    expect(rewritten.stderr).toMatch(/now: operator\.inline\tOperatorExtras [0-9a-f]{64}/);
  });

  it('leaves out a named dev-and-tester\'s own key when asked, and nothing else', () => {
    // A self-onboarding replaces exactly that one key; footbag-operator and the
    // trusts are still compared in full.
    const file = saved();
    const ok = runFacts({ davidKey: 'AKIADAVIDKEY0002\tActive' }, ['--compare', file, '--ignore-user', 'david_leberknight']);
    expect(ok.status, ok.stderr).toBe(0);
    const caught = runFacts({ davidKey: 'AKIADAVIDKEY0002\tActive' }, ['--compare', file]);
    expect(caught.status).toBe(3);
    const stillCaught = runFacts(
      { davidKey: 'AKIADAVIDKEY0002\tActive', operatorKeys: 'AKIAEXAMPLE\tInactive' },
      ['--compare', file, '--ignore-user', 'david_leberknight'],
    );
    expect(stillCaught.status).toBe(3);
  });

  it('refuses to leave footbag-operator out of a comparison', () => {
    const file = saved();
    const r = runFacts({}, ['--compare', file, '--ignore-user', 'footbag-operator']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/never left out/);
  });

  it('fails rather than saving when a fact cannot be read', () => {
    const r = runFacts({ tagsUnreadable: true }, ['--save']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read footbag-operator's tags/);
  });

  it('keeps the report and its exit unchanged without the flags', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Account baseline for 111122223333/);
    expect(r.stdout).not.toMatch(/Saved|Unchanged since/);
  });
});
