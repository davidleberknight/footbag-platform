/**
 * Hard-bounce suppression proof. Runs inside the web container in two
 * invocations, with a real send to the mail provider's bounce simulator
 * between them, and proves the whole path from a permanent bounce to a
 * withheld send against the live stack.
 *
 * setup registers a disposable account on a bounce-simulator address through
 * the same service entries the registration, verification, onboarding wizard
 * and subscription screens call, so the account is a fully onboarded member
 * on at least one list, then confirms its mailbox reads deliverable.
 *
 * check waits for the three writes the bounce feedback path makes: the
 * member's email status reads bounced, every subscription row reads bounced
 * with its detail recorded, and an audit row names the member by id. It then
 * proves the consequence, that a routine send to the member is withheld rather
 * than attempted, and only then deletes the account through the account
 * deletion service. The withheld send is proved before the deletion because a
 * deleted member is withheld for a different reason, which would prove
 * nothing about the bounce.
 *
 * delete removes whatever account holds the address, and passes when there is
 * none or it is already deleted. The operator's script runs it whenever the run
 * stops between setup and a check that deleted the account itself: a refused
 * bounce send, an interrupt, a check session that never ran.
 *
 * The account is deleted on every failure that follows its creation, a throw
 * included, so a run never leaves a live synthetic member behind. The password
 * is random, made in this process, and never printed or logged: nobody signs in
 * to the account.
 *
 * The GATE: lines on stdout are the machine-readable outcome and never carry
 * the address.
 *
 * Usage:
 *   node dist/runSuppressionProof.js setup --address <addr>
 *   node dist/runSuppressionProof.js check --address <addr> [--timeout-seconds 300]
 *   node dist/runSuppressionProof.js delete --address <addr>
 */
import { randomBytes } from 'crypto';
import { account, auditEntries, mailingListSubscriptions, registration } from './db/db';
import { logger } from './config/logger';
import { initDataOrigin } from './services/dataOriginService';
import { identityAccessService } from './services/identityAccessService';
import { accountTokenService } from './services/accountTokenService';
import { memberOnboardingService } from './services/memberOnboardingService';
import { emailSubscriptionService } from './services/emailSubscriptionService';
import { getCommunicationService } from './services/communicationService';
import { getDefaultAccountDeletionService } from './services/accountDeletionService';

/**
 * Only a labelled address on the provider's bounce simulator is accepted. The
 * simulator answers every send with a permanent bounce and never reaches a
 * person, so the proof cannot mail anyone, and the label marks the account as
 * this proof's own.
 */
export const PROOF_ADDRESS_PATTERN =
  /^bounce\+suppression-proof-[a-z0-9-]{6,40}@simulator\.amazonses\.com$/;

/** Registration rate-limits by source; the proof runs from no request, so it
 *  takes a fixed key of its own. */
const OPERATOR_RATE_KEY = 'operator-suppression-proof';

const BOUNCE_AUDIT_ACTION = 'email.bounce_recorded';

export interface SuppressionProofOptions {
  address: string;
  timeoutSeconds?: number;
  pollMs?: number;
  /** Milliseconds clock for the poll deadline. */
  now?: () => number;
}

interface MemberRow { id: string }
interface MailboxRow { id: string; email_status: string }
interface SubscriptionRow { mailing_list_id: string; status: string; bounce_detail: string | null }
interface OfferedListRow { slug: string; subscription_status: string | null }

function gate(label: string, verdict: 'PASS' | 'FAIL', text: string): void {
  process.stdout.write(`GATE: ${label} ${verdict}: ${text}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

function findAccountId(address: string): string | null {
  const row = registration.findForDuplicateNotice.get(address) as MemberRow | undefined;
  return row?.id ?? null;
}

/** Deletes the account through the service the account screen uses. Never
 *  throws: the caller reports the outcome on its GATE line. */
async function deleteAccount(memberId: string): Promise<{ ok: boolean; status: string }> {
  try {
    const result = await getDefaultAccountDeletionService().requestAccountDeletion({
      memberId,
      recurringDonationChoice: 'keep',
    });
    return {
      ok: result.status === 'deleted' || result.status === 'already_deleted',
      status: result.status,
    };
  } catch (err) {
    logger.warn('suppression proof: account deletion threw', { memberId, error: errorClass(err) });
    return { ok: false, status: `threw ${errorClass(err)}` };
  }
}

function deletionClause(memberId: string, deletion: { ok: boolean; status: string }): string {
  return deletion.ok
    ? `account ${memberId} deleted`
    : `deleting account ${memberId} also failed (${deletion.status}); delete it from the admin member screen`;
}

function refuseAddress(label: string, address: string): number {
  if (PROOF_ADDRESS_PATTERN.test(address)) return 0;
  gate(label, 'FAIL', 'the address is not a labelled suppression-proof address on the bounce simulator');
  return 2;
}

/** Thrown inside setup to stop at the first step that did not take. */
class SetupStepFailed extends Error {}

function requireAdvance(step: string, result: { kind: string; message?: string }): void {
  if (result.kind !== 'advance') {
    throw new SetupStepFailed(`the ${step} step answered ${result.kind}${result.message ? ` (${result.message})` : ''}`);
  }
}

export async function runSuppressionSetup(opts: SuppressionProofOptions): Promise<number> {
  const label = 'SUPPRESSION-SETUP';
  const refused = refuseAddress(label, opts.address);
  if (refused !== 0) return refused;
  await initDataOrigin();

  if (findAccountId(opts.address) !== null) {
    gate(label, 'FAIL', 'an account already holds this address; run again with a fresh label');
    return 1;
  }
  // Checked before anything is created: with no list a member can join there
  // is no subscription row for the bounce to move, and the proof would pass
  // over an empty set.
  const offeredBefore = mailingListSubscriptions.listMemberManageableForMember.all('') as OfferedListRow[];
  if (offeredBefore.length === 0) {
    gate(label, 'FAIL', 'no mailing list is offered to members, so there is no subscription to prove');
    return 1;
  }

  const password = randomBytes(24).toString('base64url');
  let registeredStatus: string;
  try {
    const registered = await identityAccessService.registerMember(
      opts.address, password, password, 'Suppression', 'Proof', 'Suppression Proof', OPERATOR_RATE_KEY,
      true,
    );
    registeredStatus = registered.status;
  } catch (err) {
    registeredStatus = `threw ${errorClass(err)}`;
  }
  const memberId = findAccountId(opts.address);
  if (memberId === null) {
    gate(label, 'FAIL', `registration answered ${registeredStatus} and created no account`);
    return 1;
  }

  try {
    if (registeredStatus !== 'registered') {
      throw new SetupStepFailed(`registration answered ${registeredStatus}`);
    }
    // The verification link's token, minted the way the registration mail's
    // link is and spent through the entry the link reaches.
    const token = accountTokenService.issueToken({ memberId, tokenType: 'email_verify', ttlHours: 1 });
    const verified = await identityAccessService.verifyEmailByToken(token.rawToken);
    if (!verified || verified.memberId !== memberId) {
      throw new SetupStepFailed('the verification token did not verify the account');
    }

    requireAdvance('personal details', memberOnboardingService.processPersonalDetailsSubmit(
      memberId, 'Testville', 'US-OR', 'United States',
      { day: '1', month: '1', year: '2000' }, 'undisclosed', '', false,
    ));
    requireAdvance('old-account', memberOnboardingService.processContinueWithoutLinking(memberId, 'never_had_one'));
    requireAdvance('club', memberOnboardingService.processNoClubsAnswer(memberId));
    // The bounce is audited only for a member, so an account still onboarding
    // would prove the status writes and never the audit row.
    if (!memberOnboardingService.isOnboardingComplete(memberId)) {
      throw new SetupStepFailed('onboarding did not complete');
    }

    const offered = mailingListSubscriptions.listMemberManageableForMember.all(memberId) as OfferedListRow[];
    const toJoin = offered.find((l) => l.subscription_status !== 'subscribed' && l.subscription_status !== 'suppressed');
    if (toJoin) {
      await emailSubscriptionService.setOwnSubscription(memberId, toJoin.slug, true);
    }

    const mailbox = account.emailRecoveryStateById.get(memberId) as MailboxRow | undefined;
    if (mailbox?.email_status !== 'ok') {
      throw new SetupStepFailed(`the mailbox reads ${mailbox?.email_status ?? 'missing'} before any bounce was sent`);
    }
    const subscribed = (mailingListSubscriptions.listStatusDetailForMember.all(memberId) as SubscriptionRow[])
      .filter((r) => r.status === 'subscribed').length;
    if (subscribed === 0) {
      throw new SetupStepFailed('the account holds no subscribed list row');
    }
    gate(label, 'PASS', `member ${memberId} on ${subscribed} list(s)`);
    return 0;
  } catch (err) {
    const reason = err instanceof SetupStepFailed ? err.message : `setup threw ${errorClass(err)}`;
    logger.warn('suppression proof: setup failed', { memberId, reason });
    const deletion = await deleteAccount(memberId);
    gate(label, 'FAIL', `${reason}; ${deletionClause(memberId, deletion)}`);
    return 1;
  }
}

interface WritesObserved {
  memberBounced: boolean;
  bouncedRows: number;
  subscriptionsBounced: boolean;
  audited: boolean;
}

function observeWrites(memberId: string): WritesObserved {
  const mailbox = account.emailRecoveryStateById.get(memberId) as MailboxRow | undefined;
  const rows = mailingListSubscriptions.listStatusDetailForMember.all(memberId) as SubscriptionRow[];
  const audit = auditEntries.findLatestForEntity.get('member', memberId, BOUNCE_AUDIT_ACTION, BOUNCE_AUDIT_ACTION);
  return {
    memberBounced: mailbox?.email_status === 'bounced',
    bouncedRows: rows.length,
    // Every row, and at least one: an account with no rows would otherwise
    // pass this over an empty set.
    subscriptionsBounced: rows.length > 0
      && rows.every((r) => r.status === 'bounced' && (r.bounce_detail ?? '').trim() !== ''),
    audited: audit !== undefined,
  };
}

export async function runSuppressionCheck(opts: SuppressionProofOptions): Promise<number> {
  const label = 'SUPPRESSION-PROOF';
  const refused = refuseAddress(label, opts.address);
  if (refused !== 0) return refused;
  const timeoutSeconds = opts.timeoutSeconds ?? 300;
  const pollMs = opts.pollMs ?? 5000;
  const now = opts.now ?? Date.now;

  const memberId = findAccountId(opts.address);
  if (memberId === null) {
    gate(label, 'FAIL', 'no account holds this address; run setup first');
    return 1;
  }
  if (account.emailRecoveryStateById.get(memberId) === undefined) {
    gate(label, 'FAIL', `account ${memberId} is no longer active; run setup again with a fresh label`);
    return 1;
  }

  // Every step from here runs with the account in place, so a throw in any of
  // them still deletes it and says so, rather than ending the process with the
  // member left live.
  try {
    return await checkFoundAccount(label, memberId, timeoutSeconds, pollMs, now);
  } catch (err) {
    logger.warn('suppression proof: check threw', { memberId, error: errorClass(err) });
    const deletion = await deleteAccount(memberId);
    gate(label, 'FAIL', `check threw ${errorClass(err)}; ${deletionClause(memberId, deletion)}`);
    return 1;
  }
}

async function checkFoundAccount(
  label: string,
  memberId: string,
  timeoutSeconds: number,
  pollMs: number,
  now: () => number,
): Promise<number> {
  await initDataOrigin();
  const startedAt = now();
  let seen = observeWrites(memberId);
  while (!(seen.memberBounced && seen.subscriptionsBounced && seen.audited)
    && now() - startedAt < timeoutSeconds * 1000) {
    await sleep(pollMs);
    seen = observeWrites(memberId);
  }

  if (seen.memberBounced) gate('SUPPRESSION-MEMBER-STATUS', 'PASS', `member ${memberId} email status reads bounced`);
  if (seen.subscriptionsBounced) {
    gate('SUPPRESSION-SUBSCRIPTIONS', 'PASS', `${seen.bouncedRows} list row(s) read bounced with the detail recorded`);
  }
  if (seen.audited) gate('SUPPRESSION-AUDIT', 'PASS', `${BOUNCE_AUDIT_ACTION} names member ${memberId}`);

  const missing = [
    seen.memberBounced ? null : 'member email status not bounced',
    seen.subscriptionsBounced ? null : 'subscription rows not all bounced with detail',
    seen.audited ? null : `no ${BOUNCE_AUDIT_ACTION} audit row for the member`,
  ].filter((m): m is string => m !== null);
  if (missing.length > 0) {
    logger.warn('suppression proof: bounce writes missing', { memberId, missing });
    const deletion = await deleteAccount(memberId);
    gate(label, 'FAIL', `after ${timeoutSeconds}s still missing: ${missing.join('; ')}; ${deletionClause(memberId, deletion)}`);
    return 1;
  }

  // The consequence: a routine send to the bounced member is withheld at
  // enqueue and nothing is written for the worker to attempt.
  const outcome = getCommunicationService().enqueue({
    audience: { kind: 'member', memberId },
    subject: 'footbag suppression proof',
    bodyText: 'Suppression proof send. It should be withheld and never delivered.',
    idempotencyKey: `suppression-proof-${memberId}-${now()}`,
  });
  if (outcome.recipients !== 1 || outcome.enqueued !== 0 || outcome.suppressed !== 1) {
    const deletion = await deleteAccount(memberId);
    gate(label, 'FAIL',
      `a send to the bounced member was not withheld (recipients=${outcome.recipients}, ` +
      `enqueued=${outcome.enqueued}, suppressed=${outcome.suppressed}); ${deletionClause(memberId, deletion)}`);
    return 1;
  }
  gate('SUPPRESSION-WITHHELD', 'PASS', `a send to member ${memberId} was withheld, none enqueued`);

  const deletion = await deleteAccount(memberId);
  if (!deletion.ok) {
    gate(label, 'FAIL', `the bounce writes and the withheld send held, but ${deletionClause(memberId, deletion)}`);
    return 1;
  }
  gate('SUPPRESSION-CLEANUP', 'PASS', `account ${memberId} deleted`);
  gate(label, 'PASS', `member ${memberId}: bounce writes, withheld send and cleanup proved`);
  return 0;
}

/**
 * Deletes whatever account holds the proof's address. The operator's script
 * runs it whenever a run stops between setup and a check that deleted the
 * account itself, so it is safe to run at any point: no account, or one
 * already deleted, is a pass.
 */
export async function runSuppressionDelete(opts: SuppressionProofOptions): Promise<number> {
  const label = 'SUPPRESSION-DELETE';
  const refused = refuseAddress(label, opts.address);
  if (refused !== 0) return refused;
  await initDataOrigin();

  const memberId = findAccountId(opts.address);
  if (memberId === null) {
    gate(label, 'PASS', 'nothing to delete, no account holds this address');
    return 0;
  }
  const deletion = await deleteAccount(memberId);
  if (!deletion.ok) {
    gate(label, 'FAIL', `deleting account ${memberId} failed (${deletion.status}); delete it from the admin member screen`);
    return 1;
  }
  gate(label, 'PASS', deletion.status === 'already_deleted'
    ? `account ${memberId} already deleted`
    : `account ${memberId} deleted`);
  return 0;
}

const USAGE =
  'Usage: runSuppressionProof setup --address <addr>\n' +
  '       runSuppressionProof check --address <addr> [--timeout-seconds 300]\n' +
  '       runSuppressionProof delete --address <addr>\n';

const PHASES = {
  setup: runSuppressionSetup,
  check: runSuppressionCheck,
  delete: runSuppressionDelete,
} as const;

if (require.main === module) {
  const [phase, ...args] = process.argv.slice(2);
  let address = '';
  let timeoutSeconds: number | undefined;
  let bad = phase !== 'setup' && phase !== 'check' && phase !== 'delete';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--address') {
      address = args[i + 1] ?? '';
      i += 1;
    } else if (args[i] === '--timeout-seconds' && phase === 'check') {
      timeoutSeconds = Number(args[i + 1]);
      i += 1;
    } else {
      process.stderr.write(`unknown arg: ${args[i]}\n`);
      bad = true;
    }
  }
  if (bad || !address || (timeoutSeconds !== undefined && !(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0))) {
    process.stderr.write(USAGE);
    process.exit(2);
  }
  PHASES[phase as keyof typeof PHASES]({ address, timeoutSeconds })
    .then((code) => process.exit(code))
    .catch((err) => {
      logger.error('suppression proof failed', { phase, error: errorClass(err) });
      process.exit(1);
    });
}
