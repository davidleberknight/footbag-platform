/**
 * PaymentReconciliationService -- nightly comparison of the platform's payment
 * records against the payment provider's ledger, plus the administrator-facing
 * views that work the resulting discrepancies.
 *
 * Owns:
 *   - `reconciliation_issues` row writes (raise, resolve) and reads
 *   - The nightly comparison passes (one-time payments, subscriptions,
 *     invoices, duplicates, stranded checkouts) and the report each run
 *     returns, which the job-run record retains as that day's account of the
 *     money
 *   - The periodic reconciliation digest to the treasurer contact address
 *   - Admin-facing view-model shaping for the All Payments list, the payment
 *     detail, the Reconciliation Issues list, and the Financial Reports list
 *     and detail
 *
 * Does not own:
 *   - Any `payments` or subscription row write. Reconciliation reports
 *     disagreement; it never silently "corrects" either side. An administrator
 *     decides what a discrepancy means and records that decision as the
 *     resolution note.
 *   - The Stripe SDK calls (delegated to PaymentAdapter's ledger reads and
 *     its read of one subscription by id)
 *   - Job-run bookkeeping (the operations platform service wraps each pass in
 *     recordJobRun)
 *
 * Required patterns:
 *   - Re-running a pass is idempotent. An outstanding issue with the same type
 *     and the same provider references is not raised twice, so a nightly pass
 *     over an unresolved discrepancy does not accumulate duplicates. The invoice
 *     is part of those references: several missed renewals on one subscription
 *     are separate discrepancies and each gets its own issue.
 *   - A raised issue, its audit row and its work-queue item commit together, one
 *     issue at a time, so a run cut short leaves no issue without its item.
 *   - A resolved discrepancy found again with its figures unchanged (amounts,
 *     currencies and statuses as recorded on the resolved issue) is a
 *     carried-forward reconciling item, not a new issue: the run lists it on its
 *     report, and the treasurer's summary repeats it, with the resolution note,
 *     who resolved it and when. Changed figures raise a new issue. One the run
 *     no longer finds has cleared and is not listed.
 *   - A resolved issue is kept for `reconciliation_expiry_days` from its
 *     resolution, and that period starts again each time a run carries it
 *     forward, so an explanation is never deleted while the mismatch it explains
 *     is still found. An outstanding issue is never deleted.
 *   - Resolving is safe to submit twice. An issue already resolved writes
 *     nothing: the same administrator's same note is their own repeat, and
 *     anything else is answered with who resolved it and when.
 *   - A canceled or failed one-time payment with no provider intent is a
 *     checkout that ended without the buyer paying, and is terminal: nothing
 *     is compared. A settled row with no intent, and a pending one long past
 *     its session, are still reported.
 *   - A provider subscription younger than the grace period is left for a later
 *     run, as every other record is. Ended provider subscriptions are listed
 *     too, so their customers still mark a renewal settlement as the invoice
 *     pass's to judge.
 *   - A local subscription absent from the provider's list is read back by its
 *     id before it is reported missing, because the list leaves out every
 *     subscription attached to a test clock. Only the provider's "no such
 *     subscription" answer makes it missing; one the read finds is compared as
 *     a listed one is; any other failed read fails the run, as a failed list
 *     does, rather than guessing either way. Only the absent ones are read.
 *   - Two settled charges for two different invoices of the same recurring
 *     donation are successive billing periods, never a possible double
 *     payment, however close together they were billed, and neither are two
 *     registration fees for two different events. Charges on two different
 *     subscriptions, and other one-time payments, are still asked about.
 *   - A donation ended here that the provider still holds live is a status that
 *     disagrees, not a subscription with no local record.
 *   - A record is left alone until it is older than the delivery grace period.
 *     A webhook and a ledger read do not land at the same instant, so judging a
 *     record seconds old reports two systems catching up as a disagreement.
 *     An unfinished checkout gets a longer allowance than that, because the
 *     provider's session outlives the grace window by hours; past that
 *     allowance it is reported, since a checkout nobody completed and a
 *     settlement whose delivery was lost look identical from here and only one
 *     of them is free to ignore.
 *   - A local row carrying no provider intent id is not evidence the money never
 *     moved. The provider mints the intent when the buyer pays and its id
 *     reaches the row only on the settlement event, so a lost delivery leaves a
 *     settled intent beside a row still reading pending, joined only by the
 *     correlation key this platform stamped on the intent. Finding the row by
 *     that key is not the same as the payment being recorded, and the two
 *     statuses are compared rather than assumed to agree. That comparison is the
 *     one issue a lost settlement raises; the row's missing intent is not
 *     reported beside it.
 *   - A locally refunded payment whose provider intent still reads settled is
 *     agreement, not a mismatch: the provider records a reversal separately and
 *     never moves the original intent off succeeded.
 *   - An amount comparison compares currency as well as value. Two records
 *     agreeing on 2500 but disagreeing on USD versus EUR are a discrepancy, not
 *     a match.
 *   - Reads are windowed. Subscriptions are compared as current state, because a
 *     subscription created years ago is still live; intents and invoices are
 *     compared over a bounded window so the pass does not re-walk the whole
 *     ledger nightly. The window reaches back to the last successful run when
 *     that is older than the configured span, so an outage longer than the span
 *     does not leave a period that no later run ever examines again; reaching
 *     back that way it starts the longer of the grace period and the unfinished
 *     checkout's allowance before the last run, whose youngest records that run
 *     left for later. Invoices reach back further, because the provider collects
 *     a retried renewal on the original invoice, and the payment each one should
 *     have is looked up by the invoice's id rather than in the window. Refunds
 *     are windowed by when they were issued, so a refund in the window whose
 *     payment was made before it looks that one payment up directly, under the
 *     same filters the windowed read applies.
 *   - Every raised issue also enters the admin work queue in the `payments`
 *     category, so a discrepancy reaches the dashboard rather than waiting for
 *     someone to open the reconciliation page. The item names the kind of
 *     discrepancy, or what must be done where the caller says so.
 *   - Resolving an issue closes its open work-queue twin in the same
 *     transaction as the issue update and the audit row. The reconciliation
 *     page is the resolution surface for a discrepancy; the queue card is only a
 *     pointer to it and is never resolved on its own.
 *   - The administrator's resolution note is cleaned with the shared write-time
 *     sanitizer before validation.
 *   - A payment reaches its event through the registration that references it,
 *     never through a column on the payment. Only a registration fee has one, so
 *     the join is optional and a donation or membership shows no event.
 *   - The provider-mode badge marks a test-mode payment and a payment whose mode
 *     was never recorded. Live money is deliberately left unmarked, so an absent
 *     value can never render as a real charge.
 *   - The All Payments order comes from a fixed set of sort keys. An order
 *     cannot be parameterised into a prepared statement, so an unrecognised key
 *     falls back to the default rather than reaching the SQL.
 *   - Whether a provider payment intent is ours is decided by the correlation
 *     key the platform stamps into its metadata, never by an invoice reference
 *     on the intent: PaymentIntent carries no invoice linkage at the pinned API
 *     version, so reading one silently matched nothing and would have reported
 *     every renewal as money settled with no local record.
 *   - "Not ours" is not the same as "not worth reporting", and the reverse pass
 *     keeps that distinction. A renewal's own settlement intent carries no
 *     correlation key and belongs to a customer the provider is billing on a
 *     subscription, so the invoice pass owns it and this pass skips it. A charge
 *     created straight in the provider's console carries no key either, and it
 *     is exactly what this pass exists to report: money settled with no local
 *     record. Treating both alike in either direction is wrong — one way floods
 *     the queue with a renewal a night, the other hides unrecorded money.
 *   - The invoice pass asks whether a subscription is mirrored at all, which
 *     includes the canceled ones. The platform deliberately books a charge that
 *     settles after a donation ended, so an invoice against a canceled
 *     subscription is one it should hold a payment row for; reading only the
 *     active view made that money invisible to both passes.
 *   - A discrepancy with no provider identifier keys on the local row instead.
 *     An unresolved recurring checkout has no subscription, intent or invoice
 *     id by definition, so without the local id every one of them collapsed
 *     onto a single slot in the outstanding-dedup index and a webhook outage
 *     that stranded several members surfaced as one issue naming one of them.
 *
 *   - Every pass compares only local rows of the provider mode the loaded
 *     credential is in. A live key cannot list test-mode objects and the
 *     reverse, so a rehearsal row compared against a live ledger reads as
 *     missing money for the length of the window. Rows of the other mode are
 *     set aside and counted on the run's report rather than raised; a row whose
 *     mode was never recorded is compared, and a credential whose mode is
 *     unknown compares everything.
 *   - The run's report is the record. Each nightly pass returns what it
 *     compared, what it set aside, what it raised, what was resolved since the
 *     previous pass and by whom, and the gross totals for its window; the
 *     job-run record keeps that result, and the Financial Reports view reads
 *     it back, so the account of a given day exists whether or not anyone read
 *     an email about it.
 *   - The periodic summary is a copy of the newest report: its gross totals by
 *     category and currency (live rows only) and its carried-forward items. It
 *     also lists every live donation paid in the period carrying a donor comment,
 *     with its date, amount, donor and comment, naming the donor only while
 *     their account stands. Text someone else wrote (a donor comment, a
 *     resolution note) is folded onto one line, so it cannot pass for a line of
 *     the report.
 *   - All Payments opens on the month to date and marks those dates as its own.
 *     A lookup by reference or member ignores a date still carrying its mark
 *     and keeps any date the administrator chose, so it reaches the whole record.
 *   - The All Payments totals apply the page's filters as well as its period,
 *     and count by the one definition every money figure uses: succeeded and
 *     refunded live rows, refunds netted unless the bank rejected them, disputes
 *     not.
 *   - The periodic summary is sent on its cadence whether or not there is
 *     anything in it. Silence on a clean period is safe for an operator, who
 *     has a scheduled-job health surface telling them the job still runs, and
 *     unsafe for the reader this report is written for, who has no such surface
 *     and cannot tell a quiet quarter from a job that died. The nil report is
 *     the liveness signal, so it is dated by the nightly run it reports and does
 *     not say everything matched when that run is overdue or none has completed.
 *     It covers everything since the last summary that went out. One that cannot
 *     be queued fails its run, which is tried again; one held back because the
 *     address refuses mail succeeds and is recorded as not sent. It goes to the treasurer contact address, a fixed
 *     platform address with no application write path, so the person answerable
 *     for the money receives it whether or not they hold any platform account.
 *   - Fees, payouts and net proceeds are the provider's to report. The platform
 *     records what was charged and to whom, gross and dated by charge; every
 *     surface that shows a total says so, because a gross figure summed against
 *     a bank deposit will not reconcile and is not meant to.
 *
 * Persistence:
 *   Writes: reconciliation_issues, work_queue_items, audit_entries.
 *   Deletes on the daily pass: expired resolved reconciliation_issues, and the
 *     stripe_webhook_failures counters that age out on the same key.
 *   Reads for the admin views: payments, members, registrations, events, tags,
 *     system_job_runs (the retained reports and the digest's send record).
 *   Reads for the digest: reconciliation_issues (open, and resolved within the
 *     period, joined to members for the resolver's name), system_job_runs
 *     (the last pass's report: when it ran, what it compared, its totals and its
 *     carried-forward items; and when a digest last went out), payments joined
 *     to members and payment_status_transitions (the commented donations paid in
 *     the period and their donors).
 *   Reads for the passes: payments, registrations (the event a fee is for),
 *     recurring_donation_subscriptions, reconciliation_issues (the latest
 *     resolved issue under a finding's dedup key, for carrying it forward).
 *
 * Side effects:
 *   - audit_entries append (issue raised, issue resolved)
 *   - work_queue_items insert in the `payments` category per raised issue;
 *     close of the discrepancy's queue twin on resolve
 *   - outbox_emails enqueue (the periodic digest, classified confidential
 *     because it names donors beside their comments, one copy to the treasurer
 *     contact address, which is deliberately not the admin alert stream: the
 *     person answerable for the money should not have to take the flagged-media
 *     and security traffic to get it)
 */
import { randomUUID } from 'node:crypto';
import {
  payments as paymentsDb,
  recurringDonationSubscriptions as subsDb,
  reconciliationIssues as issuesDb,
  stripeWebhookFailures as webhookFailuresDb,
  paymentMoneyHistory,
  queryPeriodGrossByType,
  queryPeriodRefundFacts,
  queryPeriodExcludedFromTotals,
  type PeriodTotalFilters,
  account,
  workQueue,
  systemJobRuns,
  queryAdminPayments,
  countAdminPayments,
  findAdminPaymentById,
  queryReconciliationIssues,
  oldestOutstandingReconciliationIssueAt,
  countReconciliationIssues,
  transaction,
  type AdminPaymentFilters,
  listAdminPaymentEventOptions,
  isAdminPaymentSort,
  ADMIN_PAYMENT_DEFAULT_SORT,
} from '../db/db';
import type { PageViewModel } from '../types/page';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import { logger } from '../config/logger';
import { isJobOverdue } from '../lib/jobSchedule';
import { config } from '../config/env';
import { appendAuditEntry } from './auditService';
import { readIntConfig } from './configReader';
import { PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES } from './eventVisibility';
import { NotFoundError, ValidationError } from './serviceErrors';
import { cleanUserText } from '../lib/textSanitizer';
import { describeCharge } from '../lib/money';
import { emailService } from './emailService';
import { workQueueService } from './workQueueService';
import { runSqliteRead } from './sqliteRetry';
import {
  getPaymentAdapter,
  type LedgerWindow,
  type StripeInvoiceSummary,
  type StripeRefundSummary,
  type StripePaymentIntentSummary,
  type StripeSubscriptionSummary,
} from '../adapters/paymentAdapter';

// ── Types ────────────────────────────────────────────────────────────────────

/** The discrepancy classes the passes can raise. Each names what disagrees, in
 *  the direction it disagrees, so an administrator reading the queue knows which
 *  side to investigate first. */
export type ReconciliationIssueType =
  | 'payment_missing_at_provider'
  | 'provider_payment_missing_locally'
  | 'payment_amount_mismatch'
  | 'payment_status_mismatch'
  | 'subscription_missing_at_provider'
  | 'provider_subscription_missing_locally'
  | 'subscription_status_mismatch'
  | 'invoice_charge_missing_locally'
  | 'invoice_charge_amount_mismatch'
  | 'duplicate_provider_charge'
  | 'subscription_checkout_unresolved'
  | 'refund_missing_locally';

/** One discrepancy as the run's report names it: enough to read without the
 *  issue-type vocabulary and to reach the issue and the payment it concerns. */
export interface ReconciliationReportIssue {
  id: string;
  issueType: string;
  label: string;
  amountPhrase: string | null;
  paymentId: string | null;
}

export interface ReconciliationReportResolvedIssue extends ReconciliationReportIssue {
  resolvedAt: string | null;
  resolvedBySlug: string | null;
}

/** A discrepancy the run found again, unchanged, after an administrator had
 *  resolved it: a reconciling item carried forward under its explanation. The
 *  id is the resolved issue's. */
export interface ReconciliationCarriedForwardItem extends ReconciliationReportResolvedIssue {
  resolutionNotes: string | null;
}

/**
 * What one nightly pass compared, set aside, found and left standing. Returned
 * by the run and kept verbatim on its job-run record, so this shape is read
 * back by the Financial Reports view and the digest long after the run; a
 * field added here is absent on older records and is read as such.
 */
export interface ReconciliationRunResult {
  windowStart: string;
  windowEnd: string;
  /** The mode of the credential the pass compared under. */
  modeCompared: 'live' | 'test' | 'unknown';
  /** Local rows of the other mode, left out of the comparison and counted. */
  rowsSetAside: { payments: number; subscriptions: number };
  localPaymentsCompared: number;
  providerIntentsCompared: number;
  localSubscriptionsCompared: number;
  providerSubscriptionsCompared: number;
  providerInvoicesCompared: number;
  issuesRaised: number;
  duplicatesSkipped: number;
  outstandingAfterRun: number;
  raised: ReconciliationReportIssue[];
  /** Resolved discrepancies this run found again with unchanged figures. One
   *  the run no longer finds has cleared and is not listed. */
  carriedForward: ReconciliationCarriedForwardItem[];
  /** When the previous successful pass finished, or null for the first. */
  previousRunAt: string | null;
  resolvedSincePreviousRun: ReconciliationReportResolvedIssue[];
  /** Gross, returned and net for the window, live rows only. */
  totals: PeriodTotalRow[];
  totalsExclusionLine: string | null;
}

interface LocalPaymentRow {
  id: string;
  member_id: string;
  payment_type: string;
  amount_cents: number;
  currency: string;
  status: string;
  stripe_payment_intent_id: string | null;
  stripe_subscription_id: string | null;
  stripe_invoice_id: string | null;
  recurring_subscription_id: string | null;
  created_at: string;
  provider_livemode: number | null;
  /** The event whose registration this payment settles. Read by the windowed
   *  listing only. */
  event_id?: string | null;
}

interface LocalSubscriptionRow {
  id: string;
  member_id: string;
  /** Null on an unresolved checkout row, which has no provider subscription
   *  behind it yet. Every row the comparison passes see is confirmed, so only
   *  the unresolved-checkout sweep encounters the null. */
  stripe_subscription_id: string | null;
  checkout_session_id: string | null;
  created_at: string;
  status: string;
  amount_cents: number;
  currency: string;
  provider_livemode: number | null;
}

/** The job name the nightly pass runs under, for reading its own past runs. */
const RECONCILIATION_JOB_NAME = 'SYS_Reconcile_Payments_Nightly';
const DIGEST_JOB_NAME = 'SYS_Reconciliation_Digest';

/**
 * Where the digest goes: the IFPA treasurer contact, one of the platform's
 * fixed set of role addresses. Not a setting and not a mailing list, because the
 * person answerable for the money must receive it whether or not they hold any
 * platform account, and nothing an administrator can do in the application
 * should be able to redirect a financial report.
 */
export const TREASURER_CONTACT_EMAIL = 'ifpa-treasurer@footbag.org';

/** The digest's outbox key: one per UTC day, so a second send the same day is
 *  refused by the outbox and the Treasurer is never mailed more often. */
export function reconciliationDigestIdempotencyKey(now: Date): string {
  return `reconciliation-digest:${now.toISOString().slice(0, 10)}`;
}

/** Said on every surface that shows a total, because a gross figure summed
 *  against a bank deposit will not reconcile and is not meant to. */
export const PROVIDER_BOOK_OF_RECORD_LINE =
  'Processing fees, payouts and net proceeds are read at the payment provider, which is '
  + 'the book of record for money movement; these figures are gross, dated by charge, and '
  + 'are not expected to match a bank deposit.';

interface IssueDraft {
  issueType: ReconciliationIssueType;
  paymentId: string | null;
  stripePaymentIntentId: string | null;
  stripeSubscriptionId: string | null;
  stripeInvoiceId: string | null;
  /** The local recurring-donation row, for the one discrepancy class that has
   *  no provider identifier of its own. Part of the issue's identity, so two
   *  stranded checkouts are two issues rather than one. */
  subscriptionRecordId?: string | null;
  /** What the queue item says instead of naming the kind of discrepancy, where
   *  the caller already knows what an administrator must do. It never carries a
   *  person's name or an amount: those belong to the issue and its details. */
  workItemText?: string;
  details: Record<string, unknown>;
}

/** What a resolve submit did. `own_repeat` is the same administrator's same
 *  note arriving again, answered as the first submit was; `already_held` is an
 *  issue someone resolved first, named with who and when. Neither writes. */
export type ResolveIssueResult =
  | { status: 'resolved' }
  | { status: 'own_repeat' }
  | { status: 'already_held'; resolvedBySlug: string | null; resolvedAt: string | null };

interface ResolvedIssueRow {
  id: string;
  status: string;
  resolved_at: string | null;
  resolved_by_member_id: string | null;
  resolution_notes: string | null;
  resolved_by_slug: string | null;
}

/** A repeat is the actor's own only when every submitted field matches what
 *  the first submit stored; a changed note is not a repeat. */
function repeatOutcome(issue: ResolvedIssueRow, adminMemberId: string, notes: string): ResolveIssueResult {
  if (issue.resolved_by_member_id === adminMemberId && issue.resolution_notes === notes) {
    return { status: 'own_repeat' };
  }
  return { status: 'already_held', resolvedBySlug: issue.resolved_by_slug, resolvedAt: issue.resolved_at };
}

/** The message a resolve submit lands on, with its tone. The actor's own
 *  repeat shows the first submit's success, because they did cause it; an issue
 *  someone else resolved first changed nothing and says so informationally. */
export function resolveIssueNotice(result: ResolveIssueResult): OutcomeNoticeView {
  if (result.status !== 'already_held') {
    return { tone: 'ok', text: 'Issue resolved. Your note is recorded against it.' };
  }
  const who = result.resolvedBySlug ?? 'an administrator whose account has since been removed';
  const when = result.resolvedAt ? ` on ${result.resolvedAt.slice(0, 10)}` : '';
  return { tone: 'info', text: `Nothing changed: ${who} already resolved this issue${when}.` };
}

// ── Constants ────────────────────────────────────────────────────────────────

const RECONCILIATION_WINDOW_DEFAULT_DAYS = 7;
/** How long a record is left alone before the comparison judges it. A webhook
 *  and a ledger read do not land at the same instant, so a payment seconds old
 *  legitimately exists on one side only; classifying it immediately reports the
 *  gap between two systems catching up as a discrepancy. */
const RECONCILIATION_GRACE_DEFAULT_MINUTES = 30;
/** How long after creation an unfinished checkout stops reading as in flight.
 *  The provider's session expires an hour after it is minted, so a row still
 *  unresolved well past that is not a member deciding: it is a settlement or an
 *  expiry that never arrived. Deliberately not the grace window above, which is
 *  minutes and exists only to let an in-flight event land before anything is
 *  compared. Using the grace window here instead reported every checkout a
 *  member walked away from half an hour ago, which is ordinary behaviour. */
const STALE_CHECKOUT_MINUTES = 120;
/** How far back invoices are listed. The provider retries a failed renewal for
 *  up to two months and collects on the original invoice, so one paid today can
 *  have been issued long before the ordinary window. */
const INVOICE_WINDOW_DAYS = 62;
const RECONCILIATION_EXPIRY_DEFAULT_DAYS = 90;
const DIGEST_INTERVAL_DEFAULT_DAYS = 30;
const RESOLUTION_NOTE_MAX_CHARS = 2000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** How close together two identical settled charges to one member have to be
 *  before the pass asks about them. An hour is well outside any plausible
 *  double-submit and well inside "the member meant to give twice", which is the
 *  balance a question rather than an accusation wants. */
const DUPLICATE_CHARGE_WINDOW_MINUTES = 60;
/** How many discrepancies the digest names before it says how many it left out.
 *  A summary long enough to scroll stops being read. */
const DIGEST_MAX_LINES = 20;
/** Provider intent statuses that mean money actually moved. Anything else is a
 *  checkout the buyer never completed, which is not expected to have a settled
 *  local counterpart. */
const PROVIDER_SETTLED_INTENT_STATUSES = new Set(['succeeded']);
/** Local statuses a checkout ends in when the buyer never paid. */
const TERMINAL_UNPAID_STATUSES = new Set(['canceled', 'failed']);

// ── Helpers ──────────────────────────────────────────────────────────────────

/** The details fields that carry a discrepancy's figures: its amounts, their
 *  currencies and the statuses on either side. Two findings under one dedup key
 *  whose figures agree are the same discrepancy; any difference is a new one. */
const FIGURE_KEYS = [
  'amount_cents', 'currency',
  'local_amount_cents', 'local_currency',
  'provider_amount_cents', 'provider_currency',
  'local_status', 'provider_status',
  'refunded_cents',
] as const;

function figuresOf(details: Record<string, unknown>): string {
  return JSON.stringify(FIGURE_KEYS.map((key) => {
    const value = details[key];
    return typeof value === 'string' ? value.toUpperCase() : value ?? null;
  }));
}

/** When an issue raised, resolved or carried forward at the given time expires. */
function issueExpiryFrom(from: Date): string {
  const expiryDays = readIntConfig(
    'reconciliation_expiry_days',
    RECONCILIATION_EXPIRY_DEFAULT_DAYS,
  );
  return new Date(from.getTime() + expiryDays * DAY_MS).toISOString();
}

type RaiseOutcome =
  | { kind: 'raised'; id: string }
  | { kind: 'duplicate' }
  | { kind: 'carried_forward'; item: ReconciliationCarriedForwardItem };

/**
 * Records one discrepancy, unless it is already outstanding or is a reconciling
 * item an administrator already explained.
 *
 * A finding whose dedup key matches a resolved issue and whose figures are
 * unchanged is carried forward under that resolution rather than raised: the
 * books still differ, by an amount someone has looked at and explained, and
 * the run's report and the treasurer's summary list it with that explanation.
 * Raising it again would put a question already answered back in the queue
 * every night. Changed figures are a new discrepancy and are raised as one.
 *
 * Carrying an issue forward restarts its retention, so the explanation outlives
 * the mismatch it explains. It writes no audit row: nothing was decided, and
 * the run's report already lists the item.
 */
function raiseIssueRow(draft: IssueDraft, now: Date): RaiseOutcome {
  const resolved = issuesDb.findLatestResolvedByDedupKey.get(
    draft.issueType,
    draft.paymentId,
    draft.stripePaymentIntentId,
    draft.stripeSubscriptionId,
    draft.stripeInvoiceId,
    draft.subscriptionRecordId ?? null,
  ) as {
    id: string; issue_type: string; payment_id: string | null; details_json: string;
    resolved_at: string | null; resolution_notes: string | null; resolved_by_slug: string | null;
  } | undefined;
  const nowIso = now.toISOString();
  const expiresAt = issueExpiryFrom(now);
  if (resolved && figuresOf(parseDetails(resolved.details_json)) === figuresOf(draft.details)) {
    issuesDb.restartResolvedExpiry.run(expiresAt, nowIso, 'reconciliation', resolved.id);
    return {
      kind: 'carried_forward',
      item: {
        id: resolved.id,
        issueType: draft.issueType,
        label: ISSUE_TYPE_LABELS[draft.issueType] ?? draft.issueType,
        amountPhrase: issueAmountPhrase(draft.details),
        paymentId: draft.paymentId,
        resolutionNotes: resolved.resolution_notes,
        resolvedAt: resolved.resolved_at,
        resolvedBySlug: resolved.resolved_by_slug,
      },
    };
  }

  const id = newIssueId();

  // The insert is the idempotency check. A check-then-insert in application
  // code cannot make this pass idempotent on its own, because two overlapping
  // runs both read "not present" before either commits; the partial unique
  // index on the outstanding discrepancy keys is what actually enforces it.
  const inserted = issuesDb.insertIssueIfAbsent.run(
    id,
    nowIso, 'reconciliation', nowIso, 'reconciliation',
    draft.issueType,
    draft.paymentId,
    draft.stripePaymentIntentId,
    draft.stripeSubscriptionId,
    draft.stripeInvoiceId,
    draft.subscriptionRecordId ?? null,
    JSON.stringify(draft.details),
    expiresAt,
  );
  if (inserted.changes === 0) return { kind: 'duplicate' };

  appendAuditEntry({
    actionType: 'payment.reconciliation_issue_raised',
    actorType: 'system',
    actorMemberId: null,
    entityType: 'reconciliation_issue',
    entityId: id,
    reasonText: null,
    metadata: {
      issue_type: draft.issueType,
      payment_id: draft.paymentId,
      stripe_payment_intent_id: draft.stripePaymentIntentId,
      stripe_subscription_id: draft.stripeSubscriptionId,
      stripe_invoice_id: draft.stripeInvoiceId,
    },
  });

  // Surfaced on the admin dashboard rather than only on the reconciliation
  // page, so a discrepancy is noticed without anyone going looking.
  workQueueService.enqueue({
    actorId: 'system',
    taskType: 'reconciliation_discrepancy',
    entityType: 'reconciliation_issue',
    entityId: id,
    reasonText: draft.workItemText
      ?? `Payment reconciliation found a discrepancy: ${draft.issueType}.`,
    detailText: null,
  });

  return { kind: 'raised', id };
}

function newIssueId(): string {
  return `rec_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/** Maps a provider intent status onto the platform's payment vocabulary, so the
 *  status comparison is between like and like rather than between two different
 *  providers' spellings of the same idea. */
function mapIntentStatusToLocal(status: string): string | null {
  switch (status) {
    case 'succeeded':
      return 'succeeded';
    case 'canceled':
      return 'canceled';
    case 'requires_payment_method':
    case 'requires_action':
    case 'requires_confirmation':
    case 'processing':
      return 'pending';
    default:
      return null;
  }
}

function mapProviderSubscriptionStatus(status: string): string | null {
  switch (status) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
    case 'paused':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      return null;
  }
}

/**
 * The ledger span this run compares.
 *
 * The configured number of days back, or back to the last successful run when
 * that is older. Without the second clause the window is a fixed span from wall
 * clock, so an outage longer than it leaves a gap no later run ever looks at
 * again: the period is not retried, not reported, and not recoverable except by
 * someone noticing. The provider's own ledger is the only record of what
 * happened in there, which is exactly the situation this service exists to
 * avoid.
 *
 * Reaching back to the last run, it starts earlier still. That run left every
 * record younger than the grace period, and every unfinished checkout younger
 * than its own longer allowance, for a later run to judge, so the window starts
 * the longer of the two before it, or no run would ever examine those records.
 */
export function reconciliationWindow(now: Date, previousRunAt: string | null = null): LedgerWindow {
  const days = readIntConfig('reconciliation_window_days', RECONCILIATION_WINDOW_DEFAULT_DAYS);
  const defaultStart = new Date(now.getTime() - days * DAY_MS).toISOString();
  const leftMinutes = Math.max(readGraceMinutes(), STALE_CHECKOUT_MINUTES);
  const leftSince = previousRunAt === null
    ? defaultStart
    : new Date(Date.parse(previousRunAt) - leftMinutes * MINUTE_MS).toISOString();
  return {
    createdAfter: leftSince < defaultStart ? leftSince : defaultStart,
    createdBefore: now.toISOString(),
  };
}

function readGraceMinutes(): number {
  return readIntConfig('reconciliation_grace_minutes', RECONCILIATION_GRACE_DEFAULT_MINUTES);
}

// ── Service ──────────────────────────────────────────────────────────────────

export const paymentReconciliationService = {
  /**
   * Runs every comparison pass over the reconciliation window and records each
   * disagreement as an outstanding issue.
   *
   * Nothing here writes to `payments` or to a subscription. A mismatch means the
   * two systems disagree and a human must decide which is right; silently
   * rewriting either side would destroy the evidence the discrepancy exists.
   */
  async runReconciliation(opts: { now?: Date } = {}): Promise<ReconciliationRunResult> {
    const now = opts.now ?? new Date();
    const adapter = getPaymentAdapter();

    // Read before this run is recorded as succeeded, so "since the previous
    // pass" means the pass before this one. It also decides how far back the
    // window reaches, so it is read before the window is computed.
    const previous = systemJobRuns.lastSuccessAt.get(RECONCILIATION_JOB_NAME) as
      | { last_success: string | null }
      | undefined;
    const previousRunAt = previous?.last_success ?? null;
    const window = reconciliationWindow(now, previousRunAt);

    // Only rows of the mode the credential is in can be found at the provider;
    // a rehearsal row compared against a live ledger reads as missing money for
    // the length of the window. Rows of the other mode are set aside and
    // counted; a row whose mode was never recorded, and every row when the
    // credential's mode is unknown, is compared. Resolved rather than read: the
    // live adapter loads its key on first use, so before any provider call the
    // plain read answers unknown and a worker's first run would compare every
    // row, test and live mixed.
    const modeCompared = await adapter.resolveCredentialMode();
    const comparable = (mode: number | null): boolean =>
      modeCompared === 'unknown' || mode === null || mode === (modeCompared === 'live' ? 1 : 0);

    const allLocalPayments = paymentsDb.listForReconciliation.all(
      window.createdAfter,
      window.createdBefore,
    ) as LocalPaymentRow[];
    const localPayments = allLocalPayments.filter((p) => comparable(p.provider_livemode));
    const allLocalSubscriptions = subsDb.listActive.all() as LocalSubscriptionRow[];
    const localSubscriptions = allLocalSubscriptions.filter((s) => comparable(s.provider_livemode));
    const rowsSetAside = {
      payments: allLocalPayments.length - localPayments.length,
      subscriptions: allLocalSubscriptions.length - localSubscriptions.length,
    };
    if (rowsSetAside.payments > 0 || rowsSetAside.subscriptions > 0) {
      logger.info('payment reconciliation set aside rows of the other provider mode', {
        modeCompared,
        ...rowsSetAside,
      });
    }
    // Wider than the active view on purpose: see the statement's own note. An
    // invoice that settled against a donation which has since ended still needs
    // a local payment row, and the active view cannot answer whether we know
    // that subscription at all.
    const mirroredStatusById = new Map(
      (subsDb.listAllStripeIds.all() as { stripe_subscription_id: string; status: string }[])
        .map((r) => [r.stripe_subscription_id, r.status]),
    );

    const invoicesFrom = new Date(now.getTime() - INVOICE_WINDOW_DAYS * DAY_MS).toISOString();
    const invoiceWindow: LedgerWindow = {
      ...window,
      createdAfter: invoicesFrom < window.createdAfter ? invoicesFrom : window.createdAfter,
    };

    const [providerIntents, listedSubscriptions, providerInvoices, providerRefunds] =
      await Promise.all([
        adapter.listPaymentIntents(window),
        adapter.listSubscriptions(),
        adapter.listInvoices(invoiceWindow),
        adapter.listRefunds(window),
      ]);

    // The provider's list leaves out every subscription attached to a test
    // clock, so a local subscription absent from it is read back by its id
    // before it is called missing, and one the read finds is compared exactly
    // as a listed one is. Only the absent ones are read, so the cost is one
    // call per gap rather than one per subscription. A read that fails for any
    // reason other than "no such subscription" fails the run, as a failed list
    // does: an outage is evidence of nothing, and reporting the subscription
    // either way would be a guess.
    const listedIds = new Set(listedSubscriptions.map((s) => s.id));
    const retrievedSubscriptions: StripeSubscriptionSummary[] = [];
    for (const sub of localSubscriptions) {
      if (!sub.stripe_subscription_id || listedIds.has(sub.stripe_subscription_id)) continue;
      const found = await adapter.retrieveSubscription(sub.stripe_subscription_id);
      if (found) retrievedSubscriptions.push(found);
    }
    const providerSubscriptions = [...listedSubscriptions, ...retrievedSubscriptions];

    const graceMinutes = readGraceMinutes();
    const graceCutoff = new Date(now.getTime() - graceMinutes * MINUTE_MS).toISOString();
    const staleCheckoutCutoff = new Date(
      now.getTime() - STALE_CHECKOUT_MINUTES * MINUTE_MS,
    ).toISOString();

    // A recurring checkout writes its row before the redirect and something is
    // expected to resolve it: the created event promotes it, or the expiry
    // event closes it out. One that is still unresolved long afterwards means
    // neither arrived, and the benign reading (the member wandered off and the
    // expiry was lost) cannot be told apart from the costly one (the provider
    // has a live subscription charging a card that this platform has no record
    // of). That ambiguity is exactly what a human needs to look at, and it is
    // invisible everywhere else because unresolved rows are filtered out of the
    // active view, the member's history, and the comparison above.
    //
    // Judged against the stale-checkout cutoff rather than the grace window: an
    // abandoned checkout is unresolved for as long as the provider's session
    // lives, so the grace window reported every member who closed the tab that
    // evening, and nothing auto-resolves those rows once they are raised.
    const staleIncomplete = subsDb.listStaleIncomplete.all(
      staleCheckoutCutoff,
    ) as LocalSubscriptionRow[];

    // Every customer the provider is billing on a subscription, taken from the
    // provider's own list rather than from the local mirror, so a subscription
    // created straight in the console counts too and its renewal settlements
    // are not mistaken for unrecorded one-off charges.
    const subscriptionCustomerIds = new Set(
      providerSubscriptions
        .map((s) => s.customerId)
        .filter((id): id is string => id !== null),
    );

    // A provider object can belong to a payment older than the window, so it is
    // looked up on its own, under the same mode filter the windowed read gets.
    const ifComparable = (row: unknown): LocalPaymentRow | undefined => {
      const payment = row as LocalPaymentRow | undefined;
      return payment && comparable(payment.provider_livemode) ? payment : undefined;
    };

    const drafts: IssueDraft[] = [
      ...comparePayments(
        localPayments,
        providerIntents,
        subscriptionCustomerIds,
        graceCutoff,
        staleCheckoutCutoff,
      ),
      ...compareSubscriptions(localSubscriptions, providerSubscriptions, mirroredStatusById, graceCutoff),
      ...compareInvoices(providerInvoices, mirroredStatusById, graceCutoff, (invoiceId) =>
        ifComparable(paymentsDb.findByStripeInvoiceId.get(invoiceId))),
      ...compareRefunds(localPayments, providerRefunds, graceCutoff, (intentId) =>
        ifComparable(paymentsDb.findForReconciliationByIntentId.get(intentId))),
      ...flagDuplicateCharges(localPayments),
      ...flagUnresolvedCheckouts(staleIncomplete),
    ];

    const raised: ReconciliationReportIssue[] = [];
    const carriedForward: ReconciliationCarriedForwardItem[] = [];
    let duplicates = 0;
    for (const draft of drafts) {
      // The issue, its audit row and its queue card land together. An issue left
      // without its card would be skipped as already raised by every later run,
      // so nobody would be told of it.
      const outcome = transaction(() => raiseIssueRow(draft, now));
      if (outcome.kind === 'duplicate') {
        duplicates += 1;
        continue;
      }
      if (outcome.kind === 'carried_forward') {
        carriedForward.push(outcome.item);
        continue;
      }
      raised.push({
        id: outcome.id,
        issueType: draft.issueType,
        label: ISSUE_TYPE_LABELS[draft.issueType] ?? draft.issueType,
        amountPhrase: issueAmountPhrase(draft.details),
        paymentId: draft.paymentId,
      });
    }

    const resolvedRows = issuesDb.listResolvedSince.all(previousRunAt ?? '0000-01-01') as Array<
      IssueRow & { id: string; payment_id: string | null; resolved_at: string | null; resolved_by_slug: string | null }
    >;

    return {
      windowStart: window.createdAfter,
      windowEnd: window.createdBefore,
      modeCompared,
      rowsSetAside,
      localPaymentsCompared: localPayments.length,
      providerIntentsCompared: providerIntents.length,
      localSubscriptionsCompared: localSubscriptions.length,
      providerSubscriptionsCompared: providerSubscriptions.length,
      providerInvoicesCompared: providerInvoices.length,
      issuesRaised: raised.length,
      duplicatesSkipped: duplicates,
      outstandingAfterRun: this.countOutstandingIssues(),
      raised,
      carriedForward,
      previousRunAt,
      resolvedSincePreviousRun: resolvedRows.map((row) => ({
        id: row.id,
        issueType: row.issue_type,
        label: ISSUE_TYPE_LABELS[row.issue_type as ReconciliationIssueType] ?? row.issue_type,
        amountPhrase: issueAmountPhrase(parseDetails(row.details_json)),
        paymentId: row.payment_id,
        resolvedAt: row.resolved_at,
        resolvedBySlug: row.resolved_by_slug,
      })),
      totals: periodTotals(window.createdAfter, window.createdBefore),
      totalsExclusionLine: periodTotalsExclusionLine(window.createdAfter, window.createdBefore),
    };
  },

  /** Records one discrepancy. Returns false when an identical outstanding issue
   *  already exists, so a nightly re-run over an unresolved discrepancy reports
   *  it once rather than once per night, and when it is a resolved discrepancy
   *  carried forward with its figures unchanged. */
  raiseIssue(draft: IssueDraft, now: Date): boolean {
    return raiseIssueRow(draft, now).kind === 'raised';
  },

  /** Marks a discrepancy handled, recording who decided and why. The note is
   *  required: an issue closed with no explanation tells the next administrator
   *  nothing, which defeats the point of a shared queue. */
  //
  // Safe to submit twice. An issue already resolved changes nothing and writes
  // nothing: the same administrator submitting the same note is their own
  // repeat and is answered as the first submit was, and anything else is told
  // who resolved it and when, rather than a bare not-found or an overwrite of
  // the first administrator's note.
  resolveIssue(input: {
    issueId: string;
    adminMemberId: string;
    notes: string;
  }): ResolveIssueResult {
    // Cleaned before the checks, so markup alone is no explanation and the
    // length counts what is stored.
    const notes = cleanUserText(input.notes, 'multi_line', 'notes');
    if (notes === '') {
      throw new ValidationError('Explain what you did, so the next administrator can follow it.');
    }
    // Bounded like every other free-text field the platform stores, rather than
    // relying on the body-parser limit as an accidental backstop.
    if (notes.length > RESOLUTION_NOTE_MAX_CHARS) {
      throw new ValidationError(
        `A resolution note is limited to ${RESOLUTION_NOTE_MAX_CHARS} characters.`,
      );
    }
    const issue = issuesDb.findByIdWithResolver.get(input.issueId) as ResolvedIssueRow | undefined;
    if (!issue) throw new NotFoundError('reconciliation issue not found');
    if (issue.status === 'resolved') return repeatOutcome(issue, input.adminMemberId, notes);

    const now = new Date();
    const nowIso = now.toISOString();
    // The issue row, its queue twin, and the audit row commit together: the
    // queue card is a pointer to the issue, and a resolved issue with a still-open
    // pointer (or the reverse) would send the next administrator in circles. A
    // database held by another writer is answered as try again, not as a fault.
    return runSqliteRead('resolveReconciliationIssue', () => transaction((): ResolveIssueResult => {
      const res = issuesDb.resolveIssue.run(
        nowIso, input.adminMemberId, notes, issueExpiryFrom(now),
        nowIso, input.adminMemberId, input.issueId,
      );
      // Resolved by someone else between the read above and this write: their
      // note stands, and this submit is answered as a repeat.
      if (res.changes === 0) {
        return repeatOutcome(
          issuesDb.findByIdWithResolver.get(input.issueId) as ResolvedIssueRow,
          input.adminMemberId,
          notes,
        );
      }

      // Close the queue twin raised alongside this issue. A missing twin (old or
      // edge-case data) changes nothing and is left as-is: the issue resolution
      // is the primary record.
      workQueue.resolveOpenByEntity.run(
        nowIso,
        input.adminMemberId,
        'closed_with_reconciliation_issue',
        notes,
        nowIso,
        input.adminMemberId,
        'reconciliation_discrepancy',
        'reconciliation_issue',
        input.issueId,
      );

      appendAuditEntry({
        actionType: 'payment.reconciliation_issue_resolved',
        actorType: 'admin',
        actorMemberId: input.adminMemberId,
        entityType: 'reconciliation_issue',
        entityId: input.issueId,
        reasonText: notes,
        metadata: {},
      });
      return { status: 'resolved' };
    }));
  },

  /**
   * The periodic reconciliation summary, on the cadence set by
   * `reconciliation_summary_interval_days`.
   *
   * Sent every cadence regardless of what it contains, including when there is
   * nothing to report: the person answerable for the money has no scheduled-job
   * health surface, so for them silence and "nothing arrived because the job
   * died three months ago" look identical. The nil report IS the liveness
   * signal, and it is one line long. It is dated by the nightly run it reports,
   * and says so in place of "everything matched" when that run is overdue or
   * none has completed, so a dead nightly run never reads as clean books.
   *
   * It covers everything since the last summary that went out, however long ago
   * that was, so nothing falls between two of them; the first covers one
   * interval.
   *
   * Carries recently resolved issues alongside the open ones, naming who
   * resolved each and when. That is what the requirement asks for, and it is
   * also the only place the person answerable for the money can see that
   * questions are being answered and by whom.
   *
   * Written for a non-technical reader: amounts with their currency, plain
   * descriptions rather than issue-type codes, oldest first so the thing that
   * has been waiting longest is at the top, and a clear split between what
   * needs attention and what is merely for the record.
   *
   * Goes to the treasurer contact address rather than to the admin alert stream,
   * so the treasurer receives this and not the flagged-media and security
   * traffic. One that cannot be queued throws, so the run fails and is tried
   * again rather than counting as the period's summary.
   */
  sendReconciliationDigest(opts: { now?: Date } = {}): {
    recipient: string;
    sent: number;
    outstanding: number;
    resolved: number;
  } {
    const now = opts.now ?? new Date();
    const intervalDays = readIntConfig(
      'reconciliation_summary_interval_days',
      DIGEST_INTERVAL_DEFAULT_DAYS,
    );
    const since = lastDigestSentAt()
      ?? new Date(now.getTime() - intervalDays * DAY_MS).toISOString();

    const outstanding = issuesDb.listOutstandingOldestFirst.all() as IssueRow[];
    const resolved = issuesDb.listResolvedSince.all(since) as Array<
      IssueRow & { resolved_at: string | null; resolved_by_slug: string | null }
    >;

    const commentedDonations = paymentsDb.listCommentedDonationsInRange.all(
      since,
      now.toISOString(),
    ) as CommentedDonationRow[];

    const oldest = outstanding[0];
    const lastRun = lastReconciliationRun();
    const report = lastRun?.report ?? null;

    // One copy, to the treasurer contact. A send that is suppressed (the
    // address has bounced) is said at warn and recorded as not sent.
    const result = emailService.send({
      template: 'reconciliation_digest',
      params: {
        outstandingCount: outstanding.length,
        resolvedCount: resolved.length,
        periodDays: Math.max(1, Math.round((now.getTime() - Date.parse(since)) / DAY_MS)),
        oldestOutstandingAgeDays: oldest ? ageInDays(oldest.created_at, now) : null,
        needsAttentionLines: digestLines(outstanding, now),
        forTheRecordLines: resolvedDigestLines(resolved),
        lastRunDate: lastRun?.finishedAt.slice(0, 10) ?? null,
        isRunOverdue: lastRun !== null && isJobOverdue(
          { name: RECONCILIATION_JOB_NAME, cadence: { kind: 'daily' } },
          { lastSuccessAt: lastRun.finishedAt, lastStartedAt: null },
          now,
          null,
        ),
        comparisonLine: comparisonLineFor(report),
        donationCommentLines: donationCommentDigestLines(commentedDonations),
        totalsLines: report === null ? null : totalsDigestLines(report),
        carriedForwardLines: report === null ? '' : carriedForwardDigestLines(report.carriedForward),
        reviewUrl: `${config.publicBaseUrl}/admin/payments/reconciliation`,
        reportsUrl: `${config.publicBaseUrl}/admin/payments/reports`,
      },
      recipientEmail: TREASURER_CONTACT_EMAIL,
      recipientMemberId: null,
      idempotencyKey: reconciliationDigestIdempotencyKey(now),
    });
    if (result.status === 'suppressed') {
      logger.warn('reconciliation digest suppressed: the treasurer address is not deliverable', {
        recipient: TREASURER_CONTACT_EMAIL,
      });
    }
    return {
      recipient: TREASURER_CONTACT_EMAIL,
      sent: result.status === 'suppressed' ? 0 : 1,
      outstanding: outstanding.length,
      resolved: resolved.length,
    };
  },

  /**
   * Clears expired rows from the two tables this daily pass owns.
   *
   * Resolved issues past their retention window go; outstanding issues are
   * never purged, however old, because they still need a decision. The
   * webhook-failure counters age out on the same key and in the same pass: they
   * are operational telemetry an administrator reviews alongside these
   * discrepancies, and the endpoint producing them is public, so leaving them
   * to accumulate would be the one way a bounded counter stops being bounded.
   *
   * `deleted` is the total across both, which is what the job record reports.
   * The two are also returned separately, because one number covering two
   * tables cannot answer which of them actually shrank.
   */
  purgeExpiredResolvedIssues(opts: { now?: Date } = {}): {
    deleted: number;
    issuesDeleted: number;
    failureCountersDeleted: number;
  } {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const issues = issuesDb.deleteExpiredResolved.run(nowIso);
    const failures = webhookFailuresDb.deleteExpired.run(nowIso);
    return {
      deleted: issues.changes + failures.changes,
      issuesDeleted: issues.changes,
      failureCountersDeleted: failures.changes,
    };
  },

  countOutstandingIssues(): number {
    return (issuesDb.countOutstanding.get() as { c: number }).c;
  },

  /** Admin All Payments list: every inbound payment, filterable and paged. */
  getAdminPaymentsPage(requested: AdminPaymentQuery): PageViewModel<AdminPaymentsContent> {
    const q = withMonthToDate(requested, Date.now());
    const page = normalizePage(q.page);
    const memberInput = (q.memberId ?? '').trim();
    const filters: AdminPaymentFilters = {
      paymentType: q.paymentType || undefined,
      status: q.status || undefined,
      // A member handle resolves to the ids it matches; an empty array (matched
      // nobody) is deliberately kept so the filter returns no rows rather than
      // dropping to unfiltered.
      memberIds: memberInput ? resolveMemberIdsForPaymentSearch(memberInput) : undefined,
      reference: q.reference || undefined,
      createdFrom: q.createdFrom || undefined,
      createdTo: inclusiveToBound(q.createdTo),
      eventId: q.eventId || undefined,
    };
    // An unrecognised sort key falls back rather than erroring: it arrives from
    // the query string, where a stale bookmark or a hand-edited URL is ordinary
    // rather than exceptional, and the page is still perfectly answerable.
    const activeSort = q.sort && isAdminPaymentSort(q.sort) ? q.sort : ADMIN_PAYMENT_DEFAULT_SORT;
    const total = countAdminPayments(filters);
    const offset = (page - 1) * ADMIN_PAGE_SIZE;
    const rows = queryAdminPayments(filters, ADMIN_PAGE_SIZE, offset, activeSort);
    const totalPages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));
    const sortedQuery: AdminPaymentQuery = { ...q, sort: activeSort };
    // Totals cover every row the filters select rather than the current page:
    // a page is an arbitrary fifty rows and summing it would answer a question
    // nobody asked. The range defaults to the month to date, so the figures
    // read as current takings; an open bound stays open when the reader asks
    // for one. The other filters apply too, so a total under a filtered list
    // counts that list and nothing beside it.
    const totalsFrom = q.createdFrom || '0000-01-01';
    const totalsTo = inclusiveToBound(q.createdTo) ?? '9999-12-31';
    const totalsFilters: PeriodTotalFilters = {
      paymentType: filters.paymentType,
      status: filters.status,
      memberIds: filters.memberIds,
      reference: filters.reference,
      eventId: filters.eventId,
    };
    const totals = periodTotals(totalsFrom, totalsTo, totalsFilters);
    const exclusionLine = periodTotalsExclusionLine(totalsFrom, totalsTo, totalsFilters);

    return {
      seo: { title: 'All Payments', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_payments', title: 'All Payments',
        instructions: {
          what: 'Lists every payment the platform has recorded: donations, memberships and event registrations.',
          why: 'To look up a payment, or check one against the payment provider.',
          how: 'Filter by type, date, status, member, event or reference, then open a payment for its detail.',
        },
      },
      content: {
        rows: rows.map((r) => ({
          id: String(r.id),
          dateDisplay: dateDisplay(String(r.created_at)),
          typeLabel: PAYMENT_TYPE_LABELS[String(r.payment_type)] ?? String(r.payment_type),
          amountDisplay: formatAmount(Number(r.amount_cents), String(r.currency)),
          statusLabel: String(r.status),
          memberName: r.member_display_name ? String(r.member_display_name) : null,
          memberHref: r.member_display_name ? `/admin/members/${String(r.member_id)}` : null,
          reference: String(r.stripe_payment_intent_id ?? r.stripe_subscription_id ?? r.id),
          providerModeLabel: providerModeLabel(r.provider_livemode),
          hasProviderModeBadge: providerModeLabel(r.provider_livemode) !== null,
          eventTitle: r.event_title ? String(r.event_title) : null,
          eventHref: eventHrefFrom(r.event_tag, r.event_status),
          detailHref: `/admin/payments/${String(r.id)}`,
        })),
        hasRows: rows.length > 0,
        // Totals for the chosen date range, gross and net. A page of rows
        // answers "which payments"; a month-end needs "how much", and the net
        // column is what stops a partially refunded charge being reported at
        // full value forever.
        periodTotals: totals,
        hasPeriodTotals: totals.length > 0,
        periodTotalsExclusionLine: exclusionLine,
        hasPeriodTotalsExclusion: exclusionLine !== null,
        periodLabel: periodLabelFor(q.createdFrom, q.createdTo),
        providerBoundaryLine: PROVIDER_BOOK_OF_RECORD_LINE,
        reportsHref: '/admin/payments/reports',
        resultSummary: summaryLine(total, offset, rows.length, 'payment'),
        prevPageHref: page > 1 ? paymentsHrefFor(sortedQuery, page - 1) : null,
        nextPageHref: page < totalPages ? paymentsHrefFor(sortedQuery, page + 1) : null,
        sortHeaders: paymentSortHeaders(q, activeSort),
        activeSort,
        filters: {
          paymentType: q.paymentType ?? '',
          status: q.status ?? '',
          memberId: q.memberId ?? '',
          reference: q.reference ?? '',
          createdFrom: q.createdFrom ?? '',
          createdTo: q.createdTo ?? '',
          filledFrom: q.filledFrom ?? '',
          filledTo: q.filledTo ?? '',
          eventId: q.eventId ?? '',
          sort: activeSort,
        },
        typeOptions: PAYMENT_TYPE_OPTIONS.map((type) => ({
          value: type,
          label: PAYMENT_TYPE_LABELS[type],
          isSelected: type === q.paymentType,
        })),
        statusOptions: [...PAYMENT_STATUS_OPTIONS],
        eventOptions: listAdminPaymentEventOptions().map((e) => ({
          id: String(e.event_id),
          title: String(e.event_title),
          isSelected: String(e.event_id) === (q.eventId ?? ''),
        })),
        reconciliationHref: '/admin/payments/reconciliation',
        clearHref: '/admin/payments',
      },
    };
  },

  /** Admin payment detail. Returns null for an unknown id so the controller can
   *  answer 404 without the service knowing about HTTP. */
  getAdminPaymentDetailPage(paymentId: string): PageViewModel<AdminPaymentDetailContent> | null {
    const r = findAdminPaymentById(paymentId);
    if (!r) return null;
    const note = r.donation_note ? String(r.donation_note) : null;
    const moneyHistory = paymentMoneyEvents(
      paymentId,
      r.stripe_payment_intent_id ? String(r.stripe_payment_intent_id) : null,
      String(r.currency),
    );
    return {
      seo: { title: 'Payment Detail', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_payment_detail', title: 'Payment Detail',
        instructions: {
          what: 'One payment\'s full record.',
          headsUp: ['A donor\'s comment is shown as written and cannot be edited.'],
        },
      },
      content: {
        id: String(r.id),
        dateDisplay: dateDisplay(String(r.created_at)),
        typeLabel: PAYMENT_TYPE_LABELS[String(r.payment_type)] ?? String(r.payment_type),
        // What the payer was charged, so an administrator can answer them. The
        // list, the totals and the reports stay in the price currency.
        amountDisplay: describeCharge(formatAmount(Number(r.amount_cents), String(r.currency)), {
          chargedAmount: r.charged_amount === null ? null : Number(r.charged_amount),
          chargedCurrency: r.charged_currency === null ? null : String(r.charged_currency),
          isYearlyCharge: r.recurring_subscription_id !== null,
        }),
        statusLabel: String(r.status),
        descriptor: String(r.descriptor),
        donationNote: note,
        hasDonationNote: note !== null,
        memberSlug: r.member_slug ? String(r.member_slug) : null,
        memberHref: r.member_slug ? `/members/${String(r.member_slug)}` : null,
        stripePaymentIntentId: r.stripe_payment_intent_id ? String(r.stripe_payment_intent_id) : null,
        stripeCheckoutSessionId: r.stripe_checkout_session_id ? String(r.stripe_checkout_session_id) : null,
        stripeSubscriptionId: r.stripe_subscription_id ? String(r.stripe_subscription_id) : null,
        recurringSubscriptionId: r.recurring_subscription_id ? String(r.recurring_subscription_id) : null,
        providerModeLabel: providerModeLabel(r.provider_livemode),
        hasProviderModeBadge: providerModeLabel(r.provider_livemode) !== null,
        eventTitle: r.event_title ? String(r.event_title) : null,
        eventHref: eventHrefFrom(r.event_tag, r.event_status),
        hasEvent: Boolean(r.event_title),
        moneyHistory,
        hasMoneyHistory: moneyHistory.length > 0,
        amountIsNotNet: moneyHistory.length > 0 && String(r.status) !== 'refunded',
        backHref: '/admin/payments',
      },
    };
  },

  /**
   * Admin Financial Reports list: one row per nightly reconciliation run,
   * newest first, with the digest's send record above it. The reports are the
   * runs' own retained results; nothing here is computed afresh, so the page
   * shows what each day's pass actually found rather than what the ledger
   * looks like now.
   */
  getAdminReportsPage(q: { page?: number; now?: Date } = {}): PageViewModel<AdminReportsContent> {
    const page = normalizePage(q.page);
    const now = q.now ?? new Date();
    const total = (systemJobRuns.countRunsByJob.get(RECONCILIATION_JOB_NAME) as { c: number }).c;
    const offset = (page - 1) * ADMIN_PAGE_SIZE;
    const runs = systemJobRuns.listRunsByJob.all(
      RECONCILIATION_JOB_NAME, ADMIN_PAGE_SIZE, offset,
    ) as JobRunRow[];
    const totalPages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));

    return {
      seo: { title: 'Financial Reports', noindex: true },
      page: {
        sectionKey: 'admin',
        pageKey: 'admin_payment_reports',
        title: 'Financial Reports',
        instructions: {
          what: 'One report for each nightly comparison of our payment records against the payment provider\'s.',
          why: 'The newest report is the current state of the money, and older ones show what each day found.',
          how: 'Open a report to see what that run found.',
          headsUp: ['Totals are gross. Fees, payouts and net proceeds are read at the payment provider.'],
        },
      },
      content: {
        rows: runs.map((run) => reportRowFrom(run)),
        hasRows: runs.length > 0,
        resultSummary: summaryLine(total, offset, runs.length, 'report'),
        prevPageHref: page > 1 ? `/admin/payments/reports?page=${page - 1}` : null,
        nextPageHref: page < totalPages ? `/admin/payments/reports?page=${page + 1}` : null,
        digest: digestStatusFor(now),
        providerBoundaryLine: PROVIDER_BOOK_OF_RECORD_LINE,
        reconciliationHref: '/admin/payments/reconciliation',
        paymentsHref: '/admin/payments',
        healthHref: '/admin/payments/health',
      },
    };
  },

  /** One retained report. Returns null for an unknown run id, or for a run of
   *  some other job, so the controller answers 404. */
  getAdminReportPage(runId: string): PageViewModel<AdminReportContent> | null {
    const run = systemJobRuns.findRunById.get(runId) as JobRunRow | undefined;
    if (!run || run.job_name !== RECONCILIATION_JOB_NAME) return null;
    const report = run.status === 'succeeded' ? reportFrom(run.details_json) : null;
    const row = reportRowFrom(run);

    return {
      seo: { title: 'Financial Report', noindex: true },
      page: {
        sectionKey: 'admin',
        pageKey: 'admin_payment_report',
        title: `Financial Report for ${row.dateDisplay}`,
        instructions: {
          what: 'What one nightly comparison found, kept as the run left it.',
        },
      },
      content: {
        run: row,
        isFailed: row.isFailed,
        isRunning: run.status === 'running',
        failureText: row.isFailed ? run.last_error ?? 'The run did not finish.' : null,
        report: report === null ? null : {
          windowLabel: `${report.windowStart.slice(0, 10)} to ${report.windowEnd.slice(0, 10)}`,
          modeLabel: modeComparedLabel(report.modeCompared),
          setAsideLine: setAsideLineFor(report),
          counts: [
            { label: 'Local payments compared', value: report.localPaymentsCompared },
            { label: 'Provider payment intents compared', value: report.providerIntentsCompared },
            { label: 'Local recurring donations compared', value: report.localSubscriptionsCompared },
            { label: 'Provider subscriptions compared', value: report.providerSubscriptionsCompared },
            { label: 'Provider invoices compared', value: report.providerInvoicesCompared },
            { label: 'Discrepancies raised by this run', value: report.issuesRaised },
            { label: 'Discrepancies already outstanding, seen again', value: report.duplicatesSkipped },
            { label: 'Outstanding after this run', value: report.outstandingAfterRun },
          ],
          raised: report.raised.map((issue) => reportIssueRowFrom(issue)),
          hasRaised: report.raised.length > 0,
          previousRunDisplay: report.previousRunAt ? dateDisplay(report.previousRunAt) : null,
          resolved: report.resolvedSincePreviousRun.map((issue) => ({
            ...reportIssueRowFrom(issue),
            resolvedDisplay: issue.resolvedAt ? dateDisplay(issue.resolvedAt) : 'an unrecorded date',
            resolvedBySlug: issue.resolvedBySlug ?? 'an administrator whose account has since been removed',
          })),
          hasResolved: report.resolvedSincePreviousRun.length > 0,
          carriedForward: report.carriedForward.map((item) => ({
            ...reportIssueRowFrom(item),
            resolvedDisplay: item.resolvedAt ? dateDisplay(item.resolvedAt) : 'an unrecorded date',
            resolvedBySlug: item.resolvedBySlug ?? 'an administrator whose account has since been removed',
            resolutionNotes: item.resolutionNotes ?? 'No note was recorded.',
          })),
          hasCarriedForward: report.carriedForward.length > 0,
          totals: report.totals,
          hasTotals: report.totals.length > 0,
          totalsExclusionLine: report.totalsExclusionLine,
          hasTotalsExclusion: report.totalsExclusionLine !== null,
        },
        providerBoundaryLine: PROVIDER_BOOK_OF_RECORD_LINE,
        reportsHref: '/admin/payments/reports',
        reconciliationHref: '/admin/payments/reconciliation',
      },
    };
  },

  /** Admin Reconciliation Issues list. Defaults to Outstanding, because the
   *  point of the page is the work still waiting. */
  getAdminReconciliationPage(q: {
    status?: string;
    page?: number;
    /** What the last resolve submit came to, carried across its redirect. */
    outcome?: OutcomeNoticeView | null;
    errorMessage?: string | null;
    /** The issue whose resolve attempt failed, and the note the administrator
     *  had written. Re-rendering without them throws away what was typed: the
     *  note is prose about what someone checked and concluded, so losing a long
     *  one to a length error and making them write it again is the page failing
     *  the person using it. */
    submittedIssueId?: string | null;
    submittedNotes?: string | null;
    /** The refused note's own message, shown beside the note box it names. */
    submittedNotesError?: string | null;
    /** Newest first by default. Oldest first is what the person answerable for
     *  the money wants, because the number that matters on an exceptions queue
     *  is how long the worst one has been waiting. */
    sort?: string;
    now?: Date;
  }): PageViewModel<AdminReconciliationContent> {
    const requested = ISSUE_STATUS_OPTIONS.includes(q.status as never) ? q.status! : 'outstanding';
    const dbStatus = requested === 'all' ? null : (requested as 'outstanding' | 'resolved');
    const page = normalizePage(q.page);
    const oldestFirst = q.sort === 'oldest';
    const total = countReconciliationIssues(dbStatus);
    const offset = (page - 1) * ADMIN_PAGE_SIZE;
    const listed = queryReconciliationIssues(dbStatus, ADMIN_PAGE_SIZE, offset, oldestFirst);
    // A refused note comes back on its own issue, which may sit on another page
    // of the queue: shown first then, beside the page as listed and counted.
    const refused = q.submittedIssueId && !listed.some((r) => r.id === q.submittedIssueId)
      ? (issuesDb.findByIdWithResolver.get(q.submittedIssueId) as Record<string, unknown> | undefined)
      : undefined;
    const rows = refused ? [refused, ...listed] : listed;
    const totalPages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));
    const now = q.now ?? new Date();
    const oldestAt = oldestOutstandingReconciliationIssueAt();
    const oldestDays = oldestAt === null ? null : ageInDays(oldestAt, now);

    return {
      seo: { title: 'Reconciliation Issues', noindex: true },
      page: {
        sectionKey: 'admin',
        pageKey: 'admin_reconciliation',
        title: 'Reconciliation Issues',
        instructions: {
          what: 'Lists where our payment records and the payment provider\'s disagree.',
          why: 'Each disagreement needs a person to find out why and settle it.',
          how: 'Show outstanding, resolved or all issues. Resolve one by saying what you did about it.',
          headsUp: ['Resolving records your name, the time and your note, closes the matching queue item, and changes nothing at the payment provider.'],
        },
      },
      content: {
        rows: rows.map((r) => ({
          id: String(r.id),
          dateDisplay: dateDisplay(String(r.created_at)),
          issueLabel:
            ISSUE_TYPE_LABELS[String(r.issue_type) as ReconciliationIssueType] ??
            String(r.issue_type),
          issueType: String(r.issue_type),
          detailLines: detailLines(String(r.details_json)),
          referenceLines: reconciliationReferenceLines(r),
          paymentHref: r.payment_id ? `/admin/payments/${String(r.payment_id)}` : null,
          isOutstanding: String(r.status) === 'outstanding',
          resolveAction: `/admin/payments/reconciliation/${String(r.id)}/resolve`,
          resolvedAtDisplay: r.resolved_at ? dateDisplay(String(r.resolved_at)) : null,
          resolvedBySlug: r.resolved_by_slug ? String(r.resolved_by_slug) : null,
          resolutionNotes: r.resolution_notes ? String(r.resolution_notes) : null,
          // Only the row that failed carries the submitted text back, so a
          // rejected note reappears in the box it was typed into rather than in
          // every box on the page.
          submittedNotes:
            q.submittedIssueId != null && String(r.id) === q.submittedIssueId
              ? (q.submittedNotes ?? null)
              : null,
          notesError:
            q.submittedIssueId != null && String(r.id) === q.submittedIssueId
              ? (q.submittedNotesError ?? null)
              : null,
        })),
        hasRows: rows.length > 0,
        resultSummary: summaryLine(total, offset, listed.length, 'issue'),
        prevPageHref: page > 1 ? issuesHrefFor(requested, page - 1, q.sort) : null,
        nextPageHref: page < totalPages ? issuesHrefFor(requested, page + 1, q.sort) : null,
        statusFilter: requested,
        statusOptions: [...ISSUE_STATUS_OPTIONS],
        paymentsHref: '/admin/payments',
        outcome: q.outcome ?? null,
        errorMessage: q.errorMessage ?? null,
        activeSort: oldestFirst ? 'oldest' : 'newest',
        toggleSortHref: issuesHrefFor(requested, 1, oldestFirst ? 'newest' : 'oldest'),
        toggleSortLabel: oldestFirst ? 'Show newest first' : 'Show oldest first',
        lastRunLine: comparisonLineFor(lastReconciliationRun()?.report ?? null),
        reportsHref: '/admin/payments/reports',
        // Led with rather than buried, because an issue nobody has answered for
        // months is invisible on a newest-first list: it sits on the last page,
        // and nothing on the page says it is there.
        oldestOutstandingDays: oldestDays,
        oldestOutstandingLine: oldestDays === null
          ? null
          : oldestDays === 0
            ? 'The oldest unresolved question was raised today.'
            : `The oldest unresolved question has been waiting ${oldestDays} day${oldestDays === 1 ? '' : 's'}.`,
      },
    };
  },
};

// ── Admin page shaping ───────────────────────────────────────────────────────

const ADMIN_PAGE_SIZE = 50;

// Upper bound on the member ids a single member-handle search resolves to, so a
// broad name fragment cannot build an unbounded IN list. An administrator who
// hits it narrows the handle.
const MEMBER_SEARCH_RESOLVE_LIMIT = 500;

const PAYMENT_TYPE_OPTIONS = ['donation', 'membership', 'event_registration'] as const;
const PAYMENT_STATUS_OPTIONS = ['pending', 'succeeded', 'failed', 'canceled', 'refunded'] as const;
const ISSUE_STATUS_OPTIONS = ['outstanding', 'resolved', 'all'] as const;
const PAYMENT_TYPE_LABELS: Record<string, string> = {
  donation: 'Donation',
  membership: 'Membership',
  event_registration: 'Event registration',
};

const ISSUE_TYPE_LABELS: Record<ReconciliationIssueType, string> = {
  payment_missing_at_provider: 'Local payment with no provider record',
  provider_payment_missing_locally: 'Provider payment with no local record',
  payment_amount_mismatch: 'Amount or currency disagrees',
  payment_status_mismatch: 'Status disagrees',
  subscription_missing_at_provider: 'Local subscription with no provider record',
  provider_subscription_missing_locally: 'Provider subscription with no local record',
  subscription_status_mismatch: 'Subscription status disagrees',
  invoice_charge_missing_locally: 'Provider renewal charge with no local record',
  invoice_charge_amount_mismatch: 'Renewal amount or currency disagrees',
  duplicate_provider_charge: 'The same member appears charged twice for the same thing',
  subscription_checkout_unresolved: 'Recurring checkout never resolved either way',
  refund_missing_locally: 'Provider refunded a payment this platform still shows as settled',
};

export interface AdminPaymentQuery {
  paymentType?: string;
  status?: string;
  memberId?: string;
  reference?: string;
  createdFrom?: string;
  createdTo?: string;
  /** The dates the page itself filled in when it was drawn. A submitted date
   *  still equal to its own was not chosen by the reader. */
  filledFrom?: string;
  filledTo?: string;
  eventId?: string;
  /** One of the whitelisted keys in `db.ts`; anything else falls back to the
   *  default rather than reaching the statement. */
  sort?: string;
  page?: number;
}

/** One column heading of the All Payments table. A non-sortable column carries a
 *  null href and renders as plain text. */
export interface AdminPaymentSortHeader {
  label: string;
  href: string | null;
  isActive: boolean;
  directionGlyph: string | null;
  ariaSort: string | null;
}

export interface AdminPaymentEventOption {
  id: string;
  title: string;
  isSelected: boolean;
}

export interface AdminPaymentRowViewModel {
  id: string;
  dateDisplay: string;
  typeLabel: string;
  amountDisplay: string;
  statusLabel: string;
  /** The payer by name, linked to their administrator member record. */
  memberName: string | null;
  memberHref: string | null;
  reference: string;
  /** Null for a live payment, which is deliberately unbadged; see
   *  `providerModeLabel`. */
  providerModeLabel: string | null;
  hasProviderModeBadge: boolean;
  /** The event a registration fee was taken for; null for every donation and
   *  membership, which settle no registration. */
  eventTitle: string | null;
  eventHref: string | null;
  detailHref: string;
}

export interface AdminPaymentsContent {
  rows: AdminPaymentRowViewModel[];
  hasRows: boolean;
  /** Gross, refunded and net for the chosen date range, by purpose and
   *  currency. Never summed across currencies: one number covering two of them
   *  is true of neither. */
  periodTotals: PeriodTotalRow[];
  hasPeriodTotals: boolean;
  periodTotalsExclusionLine: string | null;
  hasPeriodTotalsExclusion: boolean;
  periodLabel: string;
  /** Where fees, payouts and net live, said beside every total. */
  providerBoundaryLine: string;
  reportsHref: string;
  resultSummary: string;
  prevPageHref: string | null;
  nextPageHref: string | null;
  sortHeaders: AdminPaymentSortHeader[];
  activeSort: string;
  filters: Required<Omit<AdminPaymentQuery, 'page'>>;
  typeOptions: Array<{ value: string; label: string; isSelected: boolean }>;
  statusOptions: string[];
  eventOptions: AdminPaymentEventOption[];
  reconciliationHref: string;
  clearHref: string;
}

/** One money-affecting event after settlement, shaped for reading rather than
 *  for querying: an administrator looking at a payment wants to know what
 *  happened and how much, not which action-type code recorded it. */
export interface PaymentMoneyEvent {
  whenDisplay: string;
  label: string;
  amountDisplay: string | null;
  detail: string | null;
}

export interface AdminPaymentDetailContent {
  id: string;
  dateDisplay: string;
  typeLabel: string;
  amountDisplay: string;
  statusLabel: string;
  descriptor: string;
  /** Read-only in every admin surface: a donor's words are theirs. */
  donationNote: string | null;
  hasDonationNote: boolean;
  memberSlug: string | null;
  memberHref: string | null;
  stripePaymentIntentId: string | null;
  stripeCheckoutSessionId: string | null;
  stripeSubscriptionId: string | null;
  recurringSubscriptionId: string | null;
  /** Null for a live payment, which is deliberately unbadged; see
   *  `providerModeLabel`. */
  providerModeLabel: string | null;
  hasProviderModeBadge: boolean;
  /** The event a registration fee was taken for; null for every donation and
   *  membership, which settle no registration. */
  eventTitle: string | null;
  eventHref: string | null;
  hasEvent: boolean;
  /** Money that moved after this payment settled: a partial refund, a dispute,
   *  a rejected payout. None of them touches the payment row, by design, so
   *  without this the page shows the full original amount and nothing at all to
   *  say that money went back. */
  moneyHistory: PaymentMoneyEvent[];
  hasMoneyHistory: boolean;
  /** True where something came back or is being contested, so the amount above
   *  is no longer what the organization kept. */
  amountIsNotNet: boolean;
  backHref: string;
}

export interface AdminIssueRowViewModel {
  id: string;
  dateDisplay: string;
  issueLabel: string;
  issueType: string;
  detailLines: string[];
  /** The provider ids on the issue (payment intent, subscription, invoice),
   *  rendered as copyable text so an administrator can cross-reference in the
   *  Stripe dashboard. Only the ids the issue actually carries appear. */
  referenceLines: Array<{ label: string; value: string }>;
  paymentHref: string | null;
  isOutstanding: boolean;
  resolveAction: string;
  resolvedAtDisplay: string | null;
  resolvedBySlug: string | null;
  resolutionNotes: string | null;
  /** What the administrator typed, when their resolve attempt was rejected and
   *  this is the row it was rejected on. Null everywhere else. */
  submittedNotes: string | null;
  /** The refusal naming the note box, on the row it was refused on. */
  notesError: string | null;
}

export interface AdminReconciliationContent {
  rows: AdminIssueRowViewModel[];
  hasRows: boolean;
  resultSummary: string;
  prevPageHref: string | null;
  nextPageHref: string | null;
  statusFilter: string;
  statusOptions: string[];
  paymentsHref: string;
  outcome: OutcomeNoticeView | null;
  errorMessage: string | null;
  activeSort: 'newest' | 'oldest';
  toggleSortHref: string;
  toggleSortLabel: string;
  /** Whole days the longest-waiting unresolved discrepancy has been open, or
   *  null when none is. */
  oldestOutstandingDays: number | null;
  oldestOutstandingLine: string | null;
  /** What the last nightly pass compared and set aside, or null before any
   *  pass has run. */
  lastRunLine: string | null;
  reportsHref: string;
}

/** The amount with its own currency code and no invented symbol. A dollar sign
 *  in front of a euro total is a false statement about money, and this figure is
 *  read by whoever has to reconcile the books. Prices are in US dollars, but an
 *  amount mismatch can be the same number in two currencies, which only the code
 *  tells apart. */
function formatAmount(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

// Labels a row by the provider mode it was taken in. Only the two states an
// administrator must not mistake for real money get a label: a test-mode
// rehearsal, and a row written before the mode was recorded, which cannot be
// back-derived. Live money is deliberately unlabelled, so the absence of a badge
// means "ordinary payment" and a missing value can never be read as one.
// The public event page is keyed on the event's hashtag with the leading marker
// dropped, the same derivation the event service applies. Null whenever the
// payment settles no registration, which is every donation and membership, and
// for an event the public does not see, which has no page to link to.
function eventHrefFrom(tagNormalized: unknown, status: unknown): string | null {
  if (!tagNormalized) return null;
  if (!(PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES as readonly unknown[]).includes(status)) return null;
  const tag = String(tagNormalized);
  return `/events/${tag.startsWith('#') ? tag.slice(1) : tag}`;
}

function providerModeLabel(raw: unknown): string | null {
  if (raw === null || raw === undefined) return 'Unknown mode';
  return Number(raw) === 1 ? null : 'Test mode';
}

// Stored timestamps are UTC; naming the zone stops an admin reconciling against
// a provider dashboard from reading the figure as their own clock.
function dateDisplay(iso: string): string {
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

/** The subset of a reconciliation issue the digest reads. Kept local to this
 *  service: the digest is a rendering concern, not a contract. */
interface IssueRow {
  id: string;
  issue_type: string;
  created_at: string;
  details_json: string;
}

// ── Financial Reports: the retained nightly runs ─────────────────────────────

interface JobRunRow {
  id: string;
  job_name: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  details_json: string;
  last_error: string | null;
}

export interface AdminReportRowViewModel {
  id: string;
  href: string;
  dateDisplay: string;
  statusLabel: string;
  isFailed: boolean;
  modeLabel: string;
  /** The three figures of a run's report, or a dash for a run that left none:
   *  a zero there would read as a run that found nothing. */
  raisedLabel: string;
  outstandingLabel: string;
  setAsideLabel: string;
}

export interface AdminDigestStatusViewModel {
  recipientAddress: string;
  cadenceDays: number;
  hasEverSent: boolean;
  lastSentDisplay: string | null;
  nextDueDisplay: string;
}

export interface AdminReportsContent {
  rows: AdminReportRowViewModel[];
  hasRows: boolean;
  resultSummary: string;
  prevPageHref: string | null;
  nextPageHref: string | null;
  digest: AdminDigestStatusViewModel;
  providerBoundaryLine: string;
  reconciliationHref: string;
  paymentsHref: string;
  healthHref: string;
}

export interface AdminReportIssueViewModel {
  id: string;
  label: string;
  amountPhrase: string | null;
  paymentHref: string | null;
}

export interface AdminReportContent {
  run: AdminReportRowViewModel;
  isFailed: boolean;
  isRunning: boolean;
  failureText: string | null;
  report: {
    windowLabel: string;
    modeLabel: string;
    setAsideLine: string;
    counts: Array<{ label: string; value: number }>;
    raised: AdminReportIssueViewModel[];
    hasRaised: boolean;
    previousRunDisplay: string | null;
    resolved: Array<AdminReportIssueViewModel & { resolvedDisplay: string; resolvedBySlug: string }>;
    hasResolved: boolean;
    /** Explained discrepancies the run found again, unchanged. */
    carriedForward: Array<AdminReportIssueViewModel & {
      resolvedDisplay: string;
      resolvedBySlug: string;
      resolutionNotes: string;
    }>;
    hasCarriedForward: boolean;
    totals: PeriodTotalRow[];
    hasTotals: boolean;
    totalsExclusionLine: string | null;
    hasTotalsExclusion: boolean;
  } | null;
  providerBoundaryLine: string;
  reportsHref: string;
  reconciliationHref: string;
}

/**
 * Reads a run's stored result back into the report shape. Fields a run
 * recorded before they existed are absent from its result and read as empty,
 * so an older report renders what it has rather than failing.
 */
function reportFrom(detailsJson: string): ReconciliationRunResult {
  const raw = parseDetails(detailsJson);
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
  const setAside = (raw.rowsSetAside ?? {}) as Record<string, unknown>;
  const mode = raw.modeCompared;
  return {
    windowStart: str(raw.windowStart, ''),
    windowEnd: str(raw.windowEnd, ''),
    modeCompared: mode === 'live' || mode === 'test' ? mode : 'unknown',
    rowsSetAside: { payments: num(setAside.payments), subscriptions: num(setAside.subscriptions) },
    localPaymentsCompared: num(raw.localPaymentsCompared),
    providerIntentsCompared: num(raw.providerIntentsCompared),
    localSubscriptionsCompared: num(raw.localSubscriptionsCompared),
    providerSubscriptionsCompared: num(raw.providerSubscriptionsCompared),
    providerInvoicesCompared: num(raw.providerInvoicesCompared),
    issuesRaised: num(raw.issuesRaised),
    duplicatesSkipped: num(raw.duplicatesSkipped),
    outstandingAfterRun: num(raw.outstandingAfterRun),
    raised: Array.isArray(raw.raised) ? (raw.raised as ReconciliationReportIssue[]) : [],
    carriedForward: Array.isArray(raw.carriedForward)
      ? (raw.carriedForward as ReconciliationCarriedForwardItem[])
      : [],
    previousRunAt: typeof raw.previousRunAt === 'string' ? raw.previousRunAt : null,
    resolvedSincePreviousRun: Array.isArray(raw.resolvedSincePreviousRun)
      ? (raw.resolvedSincePreviousRun as ReconciliationReportResolvedIssue[])
      : [],
    totals: Array.isArray(raw.totals) ? (raw.totals as PeriodTotalRow[]) : [],
    totalsExclusionLine:
      typeof raw.totalsExclusionLine === 'string' ? raw.totalsExclusionLine : null,
  };
}

function modeComparedLabel(mode: ReconciliationRunResult['modeCompared']): string {
  return mode === 'live'
    ? 'Live money'
    : mode === 'test'
      ? 'Test mode (no real money)'
      : 'Mode not known; every row compared';
}

function setAsideLineFor(report: ReconciliationRunResult): string {
  const { payments, subscriptions } = report.rowsSetAside;
  if (payments === 0 && subscriptions === 0) return 'No rows of the other provider mode were set aside.';
  const parts: string[] = [];
  if (payments > 0) parts.push(`${payments} payment${payments === 1 ? '' : 's'}`);
  if (subscriptions > 0) {
    parts.push(`${subscriptions} recurring donation${subscriptions === 1 ? '' : 's'}`);
  }
  return `Set aside as belonging to the other provider mode: ${parts.join(' and ')}.`;
}

/** One sentence on what the last pass compared, for the digest and the
 *  reconciliation page, or null before any pass has run. */
function comparisonLineFor(report: ReconciliationRunResult | null): string | null {
  if (report === null) return null;
  const mode = report.modeCompared === 'live'
    ? 'live-mode records'
    : report.modeCompared === 'test'
      ? 'test-mode records, which are not real money'
      : 'every record, because the credential mode could not be read';
  const { payments, subscriptions } = report.rowsSetAside;
  const setAside = payments + subscriptions === 0
    ? 'nothing was set aside'
    : `${payments + subscriptions} row${payments + subscriptions === 1 ? ' was' : 's were'} set aside as the other mode`;
  return `The last nightly pass compared ${mode}; ${setAside}.`;
}

function lastReconciliationRun(): { finishedAt: string; report: ReconciliationRunResult } | null {
  const run = systemJobRuns.lastSucceededRun.get(RECONCILIATION_JOB_NAME) as
    | { finished_at: string; details_json: string }
    | undefined;
  return run ? { finishedAt: run.finished_at, report: reportFrom(run.details_json) } : null;
}

/** When the digest last went out, or null when none has. A run that found the
 *  treasurer address refusing mail sent nothing and does not count. */
function lastDigestSentAt(): string | null {
  const run = systemJobRuns.lastSentRun.get(DIGEST_JOB_NAME) as { started_at: string } | undefined;
  return run?.started_at ?? null;
}

function reportRowFrom(run: JobRunRow): AdminReportRowViewModel {
  const report = run.status === 'succeeded' ? reportFrom(run.details_json) : null;
  const setAside = report ? report.rowsSetAside.payments + report.rowsSetAside.subscriptions : 0;
  return {
    id: run.id,
    href: `/admin/payments/reports/${run.id}`,
    dateDisplay: dateDisplay(run.started_at),
    statusLabel: run.status === 'succeeded'
      ? 'Completed'
      : run.status === 'running'
        ? 'Running'
        : 'Failed',
    isFailed: run.status !== 'succeeded' && run.status !== 'running',
    modeLabel: report ? modeComparedLabel(report.modeCompared) : '--',
    raisedLabel: report ? String(report.issuesRaised) : '--',
    outstandingLabel: report ? String(report.outstandingAfterRun) : '--',
    setAsideLabel: report ? String(setAside) : '--',
  };
}

function reportIssueRowFrom(issue: ReconciliationReportIssue): AdminReportIssueViewModel {
  return {
    id: issue.id,
    label: issue.label,
    amountPhrase: issue.amountPhrase,
    paymentHref: issue.paymentId ? `/admin/payments/${issue.paymentId}` : null,
  };
}

/** When the digest last went out and when the next one is due, from the
 *  digest job's own run records and the configured cadence. The next one is
 *  counted from the last run that succeeded, sent or not, as the scheduler
 *  counts it. */
function digestStatusFor(now: Date): AdminDigestStatusViewModel {
  const intervalDays = readIntConfig(
    'reconciliation_summary_interval_days',
    DIGEST_INTERVAL_DEFAULT_DAYS,
  );
  const last = systemJobRuns.lastSuccessAt.get(DIGEST_JOB_NAME) as
    | { last_success: string | null }
    | undefined;
  const lastRan = last?.last_success ?? null;
  const nextDueMs = lastRan === null ? null : Date.parse(lastRan) + intervalDays * DAY_MS;
  const lastSent = lastDigestSentAt();
  return {
    recipientAddress: TREASURER_CONTACT_EMAIL,
    cadenceDays: intervalDays,
    hasEverSent: lastSent !== null,
    lastSentDisplay: lastSent === null ? null : dateDisplay(lastSent),
    nextDueDisplay: nextDueMs === null || nextDueMs <= now.getTime()
      ? 'on the next scheduled run'
      : dateDisplay(new Date(nextDueMs).toISOString()),
  };
}

/** Whole days between a stored timestamp and now, floored, never negative. */
function ageInDays(iso: string, now: Date): number {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 0;
  return Math.max(0, Math.floor((now.getTime() - then) / DAY_MS));
}

/** The money an issue is about, when its details carry any, rendered with its
 *  own currency code. Several discrepancy classes name the two sides
 *  separately, so the provider's figure is preferred: that is the money that
 *  actually moved. */
function issueAmountPhrase(details: Record<string, unknown>): string | null {
  const candidates: Array<[unknown, unknown]> = [
    [details.provider_amount_cents, details.provider_currency],
    [details.amount_cents, details.currency],
    [details.local_amount_cents, details.local_currency],
  ];
  for (const [cents, currency] of candidates) {
    if (typeof cents === 'number' && typeof currency === 'string' && currency !== '') {
      return formatAmount(cents, currency);
    }
  }
  return null;
}

/** One readable line per open discrepancy, oldest first, for a reader who does
 *  not know the issue-type vocabulary and should not have to. */
function digestLines(rows: IssueRow[], now: Date): string {
  if (rows.length === 0) return '';
  const listed = rows.slice(0, DIGEST_MAX_LINES);
  const lines = listed.map((row) => {
    const details = parseDetails(row.details_json);
    const label =
      ISSUE_TYPE_LABELS[row.issue_type as ReconciliationIssueType] ?? row.issue_type;
    const amount = issueAmountPhrase(details);
    const days = ageInDays(row.created_at, now);
    const age = days === 0 ? 'today' : days === 1 ? '1 day old' : `${days} days old`;
    return [
      `${row.created_at.slice(0, 10)} (${age})`,
      label,
      amount,
    ].filter((part) => part !== null).join(' - ');
  });
  // A silent cap reads as "this is all of them". Say what was left out.
  if (rows.length > listed.length) {
    lines.push(
      `... and ${rows.length - listed.length} more, not listed here. See the full queue.`,
    );
  }
  return lines.join('\n');
}

/** The same, for what was settled during the period, naming who settled it.
 *  A resolution with no named resolver is possible only if the member record
 *  has since gone, so it says so rather than printing an empty name. */
function resolvedDigestLines(
  rows: Array<IssueRow & { resolved_at: string | null; resolved_by_slug: string | null }>,
): string {
  if (rows.length === 0) return '';
  const listed = rows.slice(0, DIGEST_MAX_LINES);
  const lines = listed.map((row) => {
    const label =
      ISSUE_TYPE_LABELS[row.issue_type as ReconciliationIssueType] ?? row.issue_type;
    const amount = issueAmountPhrase(parseDetails(row.details_json));
    const who = row.resolved_by_slug ?? 'an administrator whose account has since been removed';
    const when = row.resolved_at ? row.resolved_at.slice(0, 10) : 'an unrecorded date';
    return [label, amount, `resolved by ${who} on ${when}`]
      .filter((part) => part !== null)
      .join(' - ');
  });
  if (rows.length > listed.length) {
    lines.push(`... and ${rows.length - listed.length} more, not listed here.`);
  }
  return lines.join('\n');
}

interface CommentedDonationRow {
  id: string;
  paid_at: string;
  amount_cents: number;
  currency: string;
  donation_note: string;
  donor_name: string | null;
}

/** Free text written by someone else, folded onto one line. The digest is
 *  plain text laid out in lines and sections, so a newline inside a donor's
 *  comment or an administrator's note would otherwise start a line of its own
 *  and could pass for part of the report. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** One line per commented gift paid in the period, oldest first, so a purpose a
 *  donor named reaches the treasurer. A donor whose account no longer stands
 *  is not named; the comment, which is the gift's own meaning, still is. */
function donationCommentDigestLines(rows: CommentedDonationRow[]): string {
  return rows.map((row) => [
    row.paid_at.slice(0, 10),
    formatAmount(row.amount_cents, row.currency),
    row.donor_name ?? 'a donor whose account has since been removed',
    `"${oneLine(row.donation_note)}"`,
  ].join(' - ')).join('\n');
}

/** The newest report's gross totals, one line per category and currency,
 *  followed by what the report set aside, so the email is a copy of it. */
function totalsDigestLines(report: ReconciliationRunResult): string {
  const lines = report.totals.map((row) =>
    `${row.categoryLabel} in ${row.currency}: ${row.count} payment${row.count === 1 ? '' : 's'}, `
    + `${row.grossDisplay} received, ${row.refundedDisplay} returned, ${row.netDisplay} net.`);
  if (lines.length === 0) lines.push('No real money settled in the window it compared.');
  if (report.totalsExclusionLine) lines.push(report.totalsExclusionLine);
  return lines.join('\n');
}

/** The explained differences the newest report found again, with who
 *  explained each, when, and what they said. */
function carriedForwardDigestLines(items: ReconciliationCarriedForwardItem[]): string {
  return items.map((item) => [
    item.label,
    item.amountPhrase,
    `explained by ${item.resolvedBySlug ?? 'an administrator whose account has since been removed'} on `
    + `${item.resolvedAt ? item.resolvedAt.slice(0, 10) : 'an unrecorded date'}: `
    + `"${oneLine(item.resolutionNotes ?? 'No note was recorded.')}"`,
  ].filter((part) => part !== null).join(' - ')).join('\n');
}

/** One line of the period summary: what came in for one purpose in one
 *  currency, what went back out, and what is left. */
export interface PeriodTotalRow {
  categoryLabel: string;
  currency: string;
  count: number;
  grossDisplay: string;
  refundedDisplay: string;
  netDisplay: string;
  hasRefunds: boolean;
}

/**
 * What the organization took in over a range, what came back, and the
 * difference.
 *
 * Gross alone is the figure the platform could always produce, and it is the
 * wrong one to report on its own: a partial refund and a chargeback never touch
 * the payment row, by design, so a payment that was half returned still counts
 * at full value in every total forever. Reporting gross, refunds and net side
 * by side is what makes the number safe to put in front of a board.
 *
 * Refunds are taken per payment rather than summed across audit rows, because
 * the provider reports a cumulative refunded amount per charge: a partial
 * refund followed by a full one describes overlapping money, and adding the two
 * rows would overstate what went back. A full refund returns the whole payment,
 * so it wins over any partial figure recorded earlier. A refund the bank
 * rejected came back to the organization, so it is taken off again, in the order
 * the events happened so that one sent afresh counts as returned; the provider
 * can report one rejection twice, and it is taken off once. A dispute is not netted:
 * contested money may yet come back, and every surface that shows these totals
 * says so.
 *
 * The filters are the All Payments page's own, so a total shown under a
 * filtered list counts exactly the rows that list selects.
 */
export function periodTotals(
  fromIso: string,
  toIso: string,
  filters: PeriodTotalFilters = {},
): PeriodTotalRow[] {
  const gross = queryPeriodGrossByType(fromIso, toIso, filters);
  const refundFacts = queryPeriodRefundFacts(fromIso, toIso, filters);

  const refundedByPayment = new Map<string, { key: string; cents: number }>();
  const rejectedRefundIds = new Set<string>();
  for (const fact of refundFacts) {
    const key = `${fact.payment_type}|${fact.currency.toUpperCase()}`;
    const held = refundedByPayment.get(fact.id)?.cents ?? 0;
    let cents: number;
    if (fact.action_type === 'payment.refund_not_returned') {
      if (fact.rejected_refund_id !== null) {
        if (rejectedRefundIds.has(fact.rejected_refund_id)) continue;
        rejectedRefundIds.add(fact.rejected_refund_id);
      }
      cents = Math.max(0, held - (fact.rejected_amount_cents ?? 0));
    } else {
      cents = Math.max(held, fact.action_type === 'payment.refunded'
        ? fact.amount_cents
        : fact.refunded_amount_cents ?? 0);
    }
    refundedByPayment.set(fact.id, { key, cents });
  }
  const refundedByKey = new Map<string, number>();
  for (const { key, cents } of refundedByPayment.values()) {
    refundedByKey.set(key, (refundedByKey.get(key) ?? 0) + cents);
  }

  return gross.map((row) => {
    const currency = row.currency.toUpperCase();
    const refunded = refundedByKey.get(`${row.payment_type}|${currency}`) ?? 0;
    return {
      categoryLabel: PAYMENT_TYPE_LABELS[row.payment_type] ?? row.payment_type,
      currency,
      count: row.n,
      grossDisplay: formatAmount(row.total_cents, currency),
      refundedDisplay: formatAmount(refunded, currency),
      netDisplay: formatAmount(row.total_cents - refunded, currency),
      hasRefunds: refunded > 0,
    };
  });
}

/**
 * The one-line disclosure that goes with the totals, or null when nothing was
 * set aside. The totals count real money only, so a range containing rehearsal
 * charges produces a figure lower than the row count above it would suggest;
 * saying so is what stops the difference reading as missing money.
 */
export function periodTotalsExclusionLine(
  fromIso: string,
  toIso: string,
  filters: PeriodTotalFilters = {},
): string | null {
  const rows = queryPeriodExcludedFromTotals(fromIso, toIso, filters);
  if (rows.length === 0) return null;
  const testCount = rows.find((r) => r.mode === 'test')?.n ?? 0;
  const unknownCount = rows.find((r) => r.mode === 'unknown')?.n ?? 0;
  const parts: string[] = [];
  if (testCount > 0) {
    parts.push(`${testCount} test-mode payment${testCount === 1 ? '' : 's'}`);
  }
  if (unknownCount > 0) {
    parts.push(
      `${unknownCount} payment${unknownCount === 1 ? '' : 's'} whose provider mode was never recorded`,
    );
  }
  return `These totals count real money only. Set aside: ${parts.join(' and ')}.`;
}

/** What each money-affecting event is called on the page. Plain words, because
 *  the reader is deciding whether money needs chasing, not grepping logs. */
const MONEY_EVENT_LABELS: Record<string, string> = {
  'payment.refunded': 'Refunded in full',
  'payment.partially_refunded': 'Partially refunded',
  'payment.dispute_opened': 'Disputed by the cardholder',
  'payment.dispute_updated': 'Dispute evidence updated',
  'payment.dispute_closed': 'Dispute closed',
  'payment.dispute_funds_withdrawn': 'Disputed funds withdrawn',
  'payment.dispute_funds_reinstated': 'Disputed funds returned to the account',
  'payment.refund_not_returned': 'Refund could not be returned to the card',
};

/**
 * The money that moved on a payment after it settled.
 *
 * Read from the audit ledger because that is the only place it exists: a
 * partial refund, a dispute and a rejected payout all leave the payment row
 * untouched by design, so a page built from that row alone reports the full
 * original amount forever and shows nothing to the contrary.
 */
function paymentMoneyEvents(
  paymentId: string,
  stripePaymentIntentId: string | null,
  paymentCurrency: string,
): PaymentMoneyEvent[] {
  const rows = paymentMoneyHistory.forPayment.all(
    paymentId, stripePaymentIntentId,
  ) as Array<{
    occurred_at: string;
    action_type: string;
    reason_text: string | null;
    metadata_json: string;
  }>;
  return rows.map((row) => {
    const meta = parseDetails(row.metadata_json);
    const cents = typeof meta.refunded_amount_cents === 'number'
      ? meta.refunded_amount_cents
      : typeof meta.amount_cents === 'number' ? meta.amount_cents : null;
    const currency = typeof meta.currency === 'string' && meta.currency !== ''
      ? meta.currency
      : paymentCurrency;
    return {
      whenDisplay: dateDisplay(row.occurred_at),
      label: MONEY_EVENT_LABELS[row.action_type] ?? row.action_type,
      amountDisplay: cents === null ? null : formatAmount(cents, currency),
      detail: row.reason_text,
    };
  });
}

/** Details are written by this service and are always an object, but they are
 *  read back out of a text column, so a row hand-edited into invalid JSON must
 *  not take the whole digest down with it. */
function parseDetails(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// A browse of the payments with no dates chosen covers the current month up to
// today, so its rows and totals are current takings and the latest payment is
// always in it; the dates are filled into the form so the reader sees the
// window. A lookup by reference or member keeps its whole span.
//
// The filled-in dates come back with whatever the reader does next, so the page
// also sends which dates it filled in, and a date still equal to its mark was
// not chosen. A lookup drops such a date and a browse is given the window
// afresh. Comparing with the mark rather than with today's window is what still
// holds when the page was opened before midnight. A changed date is the
// reader's own and is always kept.
function withMonthToDate(q: AdminPaymentQuery, nowMs: number): AdminPaymentQuery {
  const unchosenFrom = q.createdFrom && q.createdFrom === q.filledFrom ? q.createdFrom : undefined;
  const unchosenTo = q.createdTo && q.createdTo === q.filledTo ? q.createdTo : undefined;
  const chosenFrom = unchosenFrom ? undefined : q.createdFrom;
  const chosenTo = unchosenTo ? undefined : q.createdTo;
  if (q.reference || q.memberId) {
    return { ...q, createdFrom: chosenFrom, createdTo: chosenTo, filledFrom: undefined, filledTo: undefined };
  }
  const halfCleared = (unchosenFrom && !q.createdTo) || (unchosenTo && !q.createdFrom);
  if (chosenFrom || chosenTo || halfCleared) {
    return { ...q, filledFrom: unchosenFrom, filledTo: unchosenTo };
  }
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 8)}01`;
  return { ...q, createdFrom: monthStart, createdTo: today, filledFrom: monthStart, filledTo: today };
}

// A payment's created_at is a full timestamp, so an admin's `to=YYYY-MM-DD` must
// compare against the start of the NEXT day for the chosen day to be included;
// the SQL bound stays exclusive. Non-date input passes through unchanged.
function inclusiveToBound(to: string | undefined): string | undefined {
  if (!to) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(to);
  if (!m) return to;
  const next = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return next.toISOString().slice(0, 10);
}

// Resolves what an administrator would say about a donor (an id, a slug, a login
// email, or part of a display name) to the member ids the payments filter reads.
// A cap bounds the id list a very broad name fragment can produce; beyond it the
// administrator narrows the search.
function resolveMemberIdsForPaymentSearch(input: string): string[] {
  const normalized = input.toLowerCase();
  const escaped = normalized
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
  // A profile address is stored lowercase, so a pasted one is compared lowercased,
  // as the member lookup compares it.
  const rows = account.findMemberIdsForAdminSearch.all(
    input,
    normalized,
    normalized,
    escaped,
    MEMBER_SEARCH_RESOLVE_LIMIT,
  ) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

function paymentFilterParams(q: AdminPaymentQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.paymentType) p.set('type', q.paymentType);
  if (q.status) p.set('status', q.status);
  if (q.memberId) p.set('member', q.memberId);
  if (q.reference) p.set('reference', q.reference);
  if (q.createdFrom) p.set('from', q.createdFrom);
  if (q.createdTo) p.set('to', q.createdTo);
  if (q.eventId) p.set('event', q.eventId);
  return p;
}

function paymentsHrefFor(q: AdminPaymentQuery, page: number): string {
  const p = paymentFilterParams(q);
  if (q.sort && q.sort !== ADMIN_PAYMENT_DEFAULT_SORT) p.set('sort', q.sort);
  if (page > 1) p.set('page', String(page));
  // Which dates the page filled in goes with every link, so sorting or paging a
  // browse does not turn them into dates the reader chose.
  if (q.filledFrom) p.set('filled_from', q.filledFrom);
  if (q.filledTo) p.set('filled_to', q.filledTo);
  const qs = p.toString();
  return qs ? `/admin/payments?${qs}` : '/admin/payments';
}

/** Plain words for the range the totals cover, because "1 July to 31 July" is
 *  what a reader needs to know they are looking at the right month. */
function periodLabelFor(from: string | undefined, to: string | undefined): string {
  if (from && to) return `${from} to ${to}`;
  if (from) return `${from} onwards`;
  if (to) return `everything up to ${to}`;
  return 'the whole record';
}

/** The sortable and non-sortable column headings of the All Payments table, in
 *  render order. The service fixes each heading's destination so the template
 *  renders a display-and-href pair and never assembles a query string itself. */
function paymentSortHeaders(q: AdminPaymentQuery, activeSort: string): AdminPaymentSortHeader[] {
  const columns: Array<{ label: string; key: string | null }> = [
    { label: 'Date', key: 'date' },
    { label: 'Type', key: 'type' },
    { label: 'Amount', key: 'amount' },
    { label: 'Status', key: 'status' },
    { label: 'Member', key: 'member' },
    { label: 'Event', key: 'event' },
    { label: 'Reference', key: 'reference' },
    { label: '', key: null },
  ];
  return columns.map(({ label, key }) => {
    if (key === null) {
      return { label, href: null, isActive: false, directionGlyph: null, ariaSort: null };
    }
    const isActive = activeSort === `${key}_asc` || activeSort === `${key}_desc`;
    const ascending = activeSort === `${key}_asc`;
    // Clicking the active column reverses it; clicking any other starts it
    // ascending, which is what a reader expects of a column they have not
    // sorted by yet. Date is the exception: newest-first is the useful default
    // for a payment ledger, so its first click keeps descending.
    const nextSort = isActive
      ? `${key}_${ascending ? 'desc' : 'asc'}`
      : `${key}_${key === 'date' ? 'desc' : 'asc'}`;
    return {
      label,
      href: paymentsHrefFor({ ...q, sort: nextSort }, 1),
      isActive,
      // The direction marker states which way the column is ordered, so it is
      // content rather than decoration and is paired with aria-sort for a
      // reader who never sees the glyph.
      directionGlyph: isActive ? (ascending ? '↑' : '↓') : null,
      ariaSort: isActive ? (ascending ? 'ascending' : 'descending') : null,
    };
  });
}

function issuesHrefFor(status: string, page: number, sort?: string): string {
  const p = new URLSearchParams();
  if (status && status !== 'outstanding') p.set('status', status);
  if (page > 1) p.set('page', String(page));
  // Only the non-default order is carried, so the ordinary link stays clean and
  // a chosen order survives paging.
  if (sort === 'oldest') p.set('sort', 'oldest');
  const qs = p.toString();
  return qs ? `/admin/payments/reconciliation?${qs}` : '/admin/payments/reconciliation';
}

/** The currency field each stored amount is stated in. */
const DETAIL_AMOUNT_CURRENCY: Record<string, string> = {
  amount_cents: 'currency',
  refunded_cents: 'currency',
  local_amount_cents: 'local_currency',
  provider_amount_cents: 'provider_currency',
};

/** Renders the stored discrepancy detail as plain readable lines, so an
 *  administrator sees what disagrees without decoding raw JSON. An amount is
 *  stated once, with its currency; the stored figures are untouched. */
function detailLines(detailsJson: string): string[] {
  try {
    const parsed = JSON.parse(detailsJson) as Record<string, unknown>;
    const stated = new Set<string>();
    const lines = Object.entries(parsed).map(([key, value]) => {
      const currencyKey = DETAIL_AMOUNT_CURRENCY[key];
      const currency = currencyKey ? parsed[currencyKey] : undefined;
      if (typeof value === 'number' && typeof currency === 'string' && currency !== '') {
        stated.add(currencyKey);
        return { key, line: `${key.replace(/_cents$/, '').replace(/_/g, ' ')}: ${formatAmount(value, currency)}` };
      }
      return { key, line: `${key.replace(/_/g, ' ')}: ${value === null ? 'none' : String(value)}` };
    });
    return lines.filter(({ key }) => !stated.has(key)).map(({ line }) => line);
  } catch {
    return ['The stored detail for this issue could not be read.'];
  }
}

/** The provider ids the issue carries, labelled for display. Only present ids
 *  appear, so an issue about a one-time payment shows no subscription line. */
function reconciliationReferenceLines(
  r: Record<string, unknown>,
): Array<{ label: string; value: string }> {
  const lines: Array<{ label: string; value: string }> = [];
  if (r.stripe_payment_intent_id) lines.push({ label: 'Payment Intent', value: String(r.stripe_payment_intent_id) });
  if (r.stripe_subscription_id) lines.push({ label: 'Subscription', value: String(r.stripe_subscription_id) });
  if (r.stripe_invoice_id) lines.push({ label: 'Invoice', value: String(r.stripe_invoice_id) });
  return lines;
}

function normalizePage(page: number | undefined): number {
  return page && Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
}

function summaryLine(total: number, offset: number, shown: number, noun: string): string {
  if (total === 0) return `No matching ${noun}s.`;
  return `Showing ${offset + 1} to ${offset + shown} of ${total} ${noun}${total === 1 ? '' : 's'}.`;
}

// ── Comparison passes ────────────────────────────────────────────────────────

/** Pass 1: one-time payments against provider payment intents. Records created
 *  after `graceCutoff` are matched but never judged, so normal delivery lag at
 *  the edge of the run does not read as a discrepancy. */
function comparePayments(
  local: LocalPaymentRow[],
  provider: StripePaymentIntentSummary[],
  /** Every customer the provider is billing on a subscription. An intent with
   *  no platform correlation key that belongs to one of these is a renewal's
   *  own settlement vehicle, which the invoice pass owns. */
  subscriptionCustomerIds: Set<string>,
  graceCutoff: string,
  /** When an unfinished checkout stops reading as in flight. Longer than the
   *  grace window, because the provider's session outlives it. */
  staleCheckoutCutoff: string,
): IssueDraft[] {
  const drafts: IssueDraft[] = [];
  const providerById = new Map(provider.map((p) => [p.id, p]));
  const matchedProviderIds = new Set<string>();
  const settledPlatformIds = new Set(
    provider
      .filter((p) => PROVIDER_SETTLED_INTENT_STATUSES.has(p.status))
      .map((p) => p.platformPaymentId),
  );

  // Subscription charges are settled by invoice, not by a checkout intent, so
  // they are compared in the invoice pass instead of here.
  const oneTime = local.filter((p) => p.recurring_subscription_id === null);

  for (const payment of oneTime) {
    const intentId = payment.stripe_payment_intent_id;
    const withinGrace = payment.created_at >= graceCutoff;
    // A pending row with no intent id yet is a checkout in flight, not a
    // discrepancy: the provider legitimately defers intent creation.
    //
    // It stops being in flight, though. In live mode the intent is minted when
    // the buyer pays and its id reaches the row only on the settlement event,
    // so a row still in this state long after the provider's session expired is
    // one of two things: a checkout nobody completed, or a payment that settled
    // and whose delivery was lost. The reverse pass below reports the settled
    // case, truthfully, whenever the intent is inside the window, so a row whose
    // settled intent is there is left to it: one lost delivery is one issue.
    // With no such intent the two are indistinguishable from here and the second
    // one is money, so the pass says so rather than choosing.
    if (!intentId) {
      // A canceled or failed row with no intent is a checkout that ended
      // without the buyer paying, the ordinary end of an expired or released
      // session: the provider never minted an intent because no money moved.
      // It is terminal and there is nothing to compare.
      if (TERMINAL_UNPAID_STATUSES.has(payment.status)) continue;
      if (payment.status === 'pending' && settledPlatformIds.has(payment.id)) continue;
      const staleUnresolved =
        payment.status === 'pending' && payment.created_at < staleCheckoutCutoff;
      if ((payment.status !== 'pending' || staleUnresolved) && !withinGrace) {
        drafts.push({
          issueType: 'payment_missing_at_provider',
          paymentId: payment.id,
          stripePaymentIntentId: null,
          stripeSubscriptionId: null,
          stripeInvoiceId: null,
          details: {
            reason: staleUnresolved
              ? 'checkout never resolved: no provider payment intent long after the session expired'
              : 'settled payment carries no provider payment intent',
            local_status: payment.status,
            amount_cents: payment.amount_cents,
            currency: payment.currency,
          },
        });
      }
      continue;
    }

    const intent = providerById.get(intentId);
    if (!intent) {
      if (withinGrace) continue;
      drafts.push({
        issueType: 'payment_missing_at_provider',
        paymentId: payment.id,
        stripePaymentIntentId: intentId,
        stripeSubscriptionId: null,
        stripeInvoiceId: null,
        details: {
          reason: 'no provider payment intent matches this payment',
          local_status: payment.status,
          amount_cents: payment.amount_cents,
          currency: payment.currency,
        },
      });
      continue;
    }
    // Matched before the grace check so the reverse pass does not report this
    // intent as having no local record.
    matchedProviderIds.add(intentId);
    if (withinGrace) continue;

    // Currency is part of the amount, not a label beside it: equal numbers in
    // different currencies are different money.
    if (
      intent.amountCents !== payment.amount_cents ||
      intent.currency !== payment.currency.toUpperCase()
    ) {
      drafts.push({
        issueType: 'payment_amount_mismatch',
        paymentId: payment.id,
        stripePaymentIntentId: intentId,
        stripeSubscriptionId: null,
        stripeInvoiceId: null,
        details: {
          local_amount_cents: payment.amount_cents,
          local_currency: payment.currency.toUpperCase(),
          provider_amount_cents: intent.amountCents,
          provider_currency: intent.currency,
        },
      });
    }

    // A refund does not move the provider intent off `succeeded`: the charge did
    // succeed, and the reversal is a separate provider record. The refund is
    // already recorded locally, so the two sides agree despite the different
    // words, and reporting it would raise the same issue on every nightly pass.
    const mapped = mapIntentStatusToLocal(intent.status);
    const refundedLocally = payment.status === 'refunded' && mapped === 'succeeded';
    if (mapped !== null && mapped !== payment.status && !refundedLocally) {
      drafts.push({
        issueType: 'payment_status_mismatch',
        paymentId: payment.id,
        stripePaymentIntentId: intentId,
        stripeSubscriptionId: null,
        stripeInvoiceId: null,
        details: {
          local_status: payment.status,
          provider_status: intent.status,
          provider_status_as_local: mapped,
        },
      });
    }
  }

  // The other direction: money the provider settled that never reached a local
  // record, which is the missed-webhook case reconciliation exists to catch.
  for (const intent of provider) {
    if (matchedProviderIds.has(intent.id)) continue;
    if (intent.platformPaymentId !== null) {
      // Ours by the key this platform stamped on the intent. Looked up by id
      // rather than against the windowed set, because the provider may defer
      // creating the intent until the buyer actually pays, so a checkout opened
      // just before the window can settle just inside it and its row would
      // otherwise read as absent.
      //
      // Finding the row is not the same as the money being recorded. The intent
      // id reaches the row only when the settlement event arrives, so a lost
      // delivery leaves a settled intent beside a row still reading pending,
      // with this correlation key as the only thread between them. Treating the
      // row's mere existence as "already recorded" is what let a paid donation
      // sit unrecorded forever: the tier ungranted, the receipt unsent, and the
      // nightly digest reporting clean.
      const row = paymentsDb.findById.get(intent.platformPaymentId) as
        | LocalPaymentRow
        | undefined;
      if (row) {
        const mapped = mapIntentStatusToLocal(intent.status);
        // A refund leaves the intent on `succeeded` while the row reads
        // `refunded`; the two agree despite the different words, as in the
        // forward pass.
        const refundedLocally = row.status === 'refunded' && mapped === 'succeeded';
        if (
          mapped !== null &&
          mapped !== row.status &&
          !refundedLocally &&
          intent.createdAt < graceCutoff
        ) {
          drafts.push({
            issueType: 'payment_status_mismatch',
            paymentId: row.id,
            stripePaymentIntentId: intent.id,
            stripeSubscriptionId: null,
            stripeInvoiceId: null,
            details: {
              reason: 'the provider settled a payment whose local row never left pending',
              local_status: row.status,
              provider_status: intent.status,
              provider_status_as_local: mapped,
              amount_cents: intent.amountCents,
              currency: intent.currency,
            },
          });
        }
        continue;
      }
    } else if (subscriptionCustomerIds.has(intent.customerId ?? '')) {
      // Not ours by metadata, and it belongs to a customer the provider is
      // billing on a subscription: this is a subscription cycle's own
      // settlement intent. The invoice pass owns that comparison, and flagging
      // it here would raise one unresolvable issue per renewal, forever.
      //
      // A console-created charge against one of those same customers is
      // therefore also skipped. That is the deliberate cost of having no
      // invoice reference on an intent at this API version: the alternative,
      // skipping every un-correlated intent, hid genuine unrecorded money.
      continue;
    }
    if (!PROVIDER_SETTLED_INTENT_STATUSES.has(intent.status)) continue;
    // A charge the provider settled moments ago may still be in flight to the
    // webhook that records it locally.
    if (intent.createdAt >= graceCutoff) continue;
    drafts.push({
      issueType: 'provider_payment_missing_locally',
      paymentId: null,
      stripePaymentIntentId: intent.id,
      stripeSubscriptionId: null,
      stripeInvoiceId: null,
      details: {
        reason: intent.platformPaymentId !== null
          ? 'provider settled a payment with no local record'
          : 'provider settled a payment this platform did not originate',
        provider_status: intent.status,
        amount_cents: intent.amountCents,
        currency: intent.currency,
        created_at: intent.createdAt,
        // The correlation key this platform stamped on the intent. It names the
        // payment row that should exist and does not, which is where an
        // administrator starts looking. Absent on a charge the platform never
        // created, where the customer reference is the only lead there is.
        platform_payment_id: intent.platformPaymentId,
        stripe_customer_id: intent.customerId,
      },
    });
  }

  return drafts;
}

/**
 * Pass 2b: recurring checkouts that never resolved.
 *
 * Not a comparison against the provider ledger, because there is nothing to
 * compare with: the row carries no subscription id. It is a check that the
 * local state machine finished. A row still unresolved past the grace cutoff
 * either lost its expiry event (harmless) or lost its created event (a live
 * subscription this platform cannot see), and only a human can tell which by
 * looking the session up in the dashboard.
 */
function flagUnresolvedCheckouts(stale: LocalSubscriptionRow[]): IssueDraft[] {
  return stale.map((sub) => ({
    issueType: 'subscription_checkout_unresolved' as const,
    paymentId: null,
    stripePaymentIntentId: null,
    stripeSubscriptionId: null,
    stripeInvoiceId: null,
    // The row itself is the identity here: there is no provider identifier to
    // key on, which is precisely what the discrepancy says. Each stranded
    // checkout is its own live-subscription-we-cannot-see risk and needs its
    // own slot in front of an administrator.
    subscriptionRecordId: sub.id,
    details: {
      reason: 'a recurring checkout was opened and neither confirmed nor expired',
      subscription_record_id: sub.id,
      checkout_session_id: sub.checkout_session_id,
      opened_at: sub.created_at,
      amount_cents: sub.amount_cents,
      currency: sub.currency,
    },
  }));
}

/**
 * Refunds the provider recorded against payments this platform still shows as
 * settled.
 *
 * This pass exists because a refund leaves no mark anywhere else in the
 * provider's ledger. It never moves the payment intent off `succeeded`, so to
 * every other comparison here a refunded payment and an unrefunded one are the
 * same record. A refund issued in the provider's dashboard whose event was lost
 * was therefore invisible for good: both sides read settled, the money was gone,
 * and the books said otherwise with nothing raised.
 *
 * Totals are compared rather than presence, because the payment row deliberately
 * does not move for a partial refund: that case is audited and queued for an
 * administrator instead, and reporting it here would raise a discrepancy on
 * every partial refund the platform handled correctly. Only a refunded total
 * that has reached the whole charge should have left the row `refunded`.
 *
 * Refunds are listed by when they were issued, payments by when they were made,
 * so a refund inside the window can belong to a payment made before it. Such a
 * payment is looked up on its own through `findOutsideWindow`, which applies the
 * same anonymised-row and provider-mode filters the windowed read does, so a
 * refund of an old payment whose event was lost is still reported. The limit:
 * partial refunds are summed only within the window, so two partials either
 * side of its edge that together return the whole charge are not reported.
 */
function compareRefunds(
  local: LocalPaymentRow[],
  refunds: StripeRefundSummary[],
  graceCutoff: string,
  findOutsideWindow: (intentId: string) => LocalPaymentRow | undefined,
): IssueDraft[] {
  const drafts: IssueDraft[] = [];
  const localByIntentId = new Map(
    local
      .filter((p) => p.stripe_payment_intent_id !== null)
      .map((p) => [p.stripe_payment_intent_id as string, p]),
  );

  // Summed per intent: two partial refunds that together return the whole charge
  // are a full refund, and the row should have reached `refunded` just as it
  // would from one.
  const returnedByIntent = new Map<string, { cents: number; latestAt: string; ids: string[] }>();
  for (const refund of refunds) {
    if (refund.paymentIntentId === null) continue;
    // Only a succeeded refund returned money. A pending or failed one moving the
    // row would be the reverse of the bug this pass exists for.
    if (refund.status !== 'succeeded') continue;
    const entry = returnedByIntent.get(refund.paymentIntentId)
      ?? { cents: 0, latestAt: refund.createdAt, ids: [] };
    entry.cents += refund.amountCents;
    if (refund.createdAt > entry.latestAt) entry.latestAt = refund.createdAt;
    entry.ids.push(refund.id);
    returnedByIntent.set(refund.paymentIntentId, entry);
  }

  for (const [intentId, returned] of returnedByIntent) {
    const payment = localByIntentId.get(intentId) ?? findOutsideWindow(intentId);
    // A refund against a payment this platform has no row for at all is the
    // payments pass's finding, not this one's: raising it here would report one
    // gap twice. A row of the other provider mode, or one already anonymised,
    // is set aside exactly as the windowed read sets it aside.
    if (!payment) continue;
    if (payment.status === 'refunded') continue;
    if (returned.cents < payment.amount_cents) continue;
    if (returned.latestAt >= graceCutoff) continue;
    drafts.push({
      issueType: 'refund_missing_locally',
      paymentId: payment.id,
      stripePaymentIntentId: intentId,
      stripeSubscriptionId: null,
      stripeInvoiceId: null,
      details: {
        reason: 'the provider returned the full charge and the local payment still reads settled',
        local_status: payment.status,
        amount_cents: payment.amount_cents,
        currency: payment.currency,
        refunded_cents: returned.cents,
        provider_refund_ids: returned.ids,
      },
    });
  }

  return drafts;
}

/** Pass 2a: live local subscriptions against provider subscriptions. */
function compareSubscriptions(
  local: LocalSubscriptionRow[],
  provider: StripeSubscriptionSummary[],
  /** The local status of every subscription ever mirrored, ended ones too. */
  mirroredStatusById: Map<string, string>,
  graceCutoff: string,
): IssueDraft[] {
  const drafts: IssueDraft[] = [];
  const providerById = new Map(provider.map((s) => [s.id, s]));
  const localByStripeId = new Map(local.map((s) => [s.stripe_subscription_id, s]));

  for (const sub of local) {
    // The active view excludes unresolved checkouts, so every row here carries
    // a subscription id. Skipping the null rather than asserting keeps this
    // pass correct if that view ever widens: an unresolved row has its own
    // sweep and must not be reported as missing at the provider.
    if (!sub.stripe_subscription_id) continue;
    const remote = providerById.get(sub.stripe_subscription_id);
    if (!remote) {
      drafts.push({
        issueType: 'subscription_missing_at_provider',
        paymentId: null,
        stripePaymentIntentId: null,
        stripeSubscriptionId: sub.stripe_subscription_id,
        stripeInvoiceId: null,
        details: {
          reason: 'a live local subscription has no provider counterpart',
          local_status: sub.status,
          amount_cents: sub.amount_cents,
          currency: sub.currency,
        },
      });
      continue;
    }
    const mapped = remote.status ? mapProviderSubscriptionStatus(remote.status) : null;
    if (mapped !== null && mapped !== sub.status) {
      drafts.push({
        issueType: 'subscription_status_mismatch',
        paymentId: null,
        stripePaymentIntentId: null,
        stripeSubscriptionId: sub.stripe_subscription_id,
        stripeInvoiceId: null,
        details: {
          local_status: sub.status,
          provider_status: remote.status,
          provider_status_as_local: mapped,
        },
      });
    }
  }

  for (const remote of provider) {
    if (localByStripeId.has(remote.id)) continue;
    // Only a live provider subscription is expected to have a local mirror; one
    // the provider has already ended is history, not a gap.
    const mapped = mapProviderSubscriptionStatus(remote.status);
    if (mapped === 'canceled') continue;
    // One created moments ago may still be waiting on the event that writes
    // its local mirror.
    if (remote.createdAt >= graceCutoff) continue;
    // Held here but ended: the two sides disagree about whether it is over,
    // and the provider is still billing the donor.
    const endedStatus = mirroredStatusById.get(remote.id);
    if (endedStatus === 'canceled') {
      drafts.push({
        issueType: 'subscription_status_mismatch',
        paymentId: null,
        stripePaymentIntentId: null,
        stripeSubscriptionId: remote.id,
        stripeInvoiceId: null,
        details: {
          local_status: endedStatus,
          provider_status: remote.status,
          provider_status_as_local: mapped,
        },
      });
      continue;
    }
    drafts.push({
      issueType: 'provider_subscription_missing_locally',
      paymentId: null,
      stripePaymentIntentId: null,
      stripeSubscriptionId: remote.id,
      stripeInvoiceId: null,
      details: {
        reason: 'the provider holds a live subscription with no local record',
        provider_status: remote.status,
        amount_cents: remote.amountCents,
        currency: remote.currency,
      },
    });
  }

  return drafts;
}

/** Pass 2b: provider invoices against the local per-cycle charge rows. Invoices
 *  newer than `graceCutoff` are left for a later run, since the webhook that
 *  records the charge may still be in flight. The charge is looked up by its
 *  invoice through `findRecorded`, because invoices are listed further back than
 *  the local payments the run loads. */
function compareInvoices(
  providerInvoices: StripeInvoiceSummary[],
  mirroredStatusById: Map<string, string>,
  graceCutoff: string,
  findRecorded: (invoiceId: string) => LocalPaymentRow | undefined,
): IssueDraft[] {
  const drafts: IssueDraft[] = [];

  for (const invoice of providerInvoices) {
    if (invoice.status !== 'paid') continue;
    const recorded = findRecorded(invoice.id);
    // The requirement makes amount AND currency a discrepancy for one-time
    // payments, and a renewal is money in exactly the same sense; checking only
    // that a row exists would pass a renewal booked for the wrong sum, or in a
    // currency the money never moved in, as reconciled.
    if (recorded) {
      if (invoice.createdAt >= graceCutoff) continue;
      const amountDiffers = recorded.amount_cents !== invoice.amountPaidCents;
      const currencyDiffers =
        recorded.currency.toUpperCase() !== invoice.currency.toUpperCase();
      if (amountDiffers || currencyDiffers) {
        drafts.push({
          issueType: 'invoice_charge_amount_mismatch',
          paymentId: recorded.id,
          stripePaymentIntentId: null,
          stripeSubscriptionId: invoice.subscriptionId,
          stripeInvoiceId: invoice.id,
          details: {
            reason: currencyDiffers && amountDiffers
              ? 'the renewal was booked with a different amount and currency than the provider collected'
              : currencyDiffers
                ? 'the renewal was booked in a different currency than the provider collected'
                : 'the renewal was booked for a different amount than the provider collected',
            local_amount_cents: recorded.amount_cents,
            local_currency: recorded.currency.toUpperCase(),
            provider_amount_cents: invoice.amountPaidCents,
            provider_currency: invoice.currency.toUpperCase(),
            created_at: invoice.createdAt,
          },
        });
      }
      continue;
    }
    if (invoice.createdAt >= graceCutoff) continue;
    // An invoice against a subscription the platform never mirrored is already
    // reported by the subscription pass; reporting it again here would put two
    // issues in front of an administrator for one underlying problem.
    if (invoice.subscriptionId && !mirroredStatusById.has(invoice.subscriptionId)) continue;
    drafts.push({
      issueType: 'invoice_charge_missing_locally',
      paymentId: null,
      stripePaymentIntentId: null,
      stripeSubscriptionId: invoice.subscriptionId,
      stripeInvoiceId: invoice.id,
      details: {
        reason: 'the provider charged a renewal with no local payment record',
        stripe_invoice_id: invoice.id,
        amount_cents: invoice.amountPaidCents,
        currency: invoice.currency,
        created_at: invoice.createdAt,
      },
    });
  }

  return drafts;
}

/**
 * Pass 3: the same member charged twice for the same thing, close together.
 *
 * The requirement names unexpected duplicates as a discrepancy the nightly job
 * records, and nothing looked. The reason it is worth a pass of its own is that
 * this platform's own guarantees are what hide it: each attempt mints its own
 * payment id and its own checkout session, so a member who pays twice produces
 * two rows that each match a provider settlement exactly. Both compare clean in
 * every other pass, and the member finds out before the organization does.
 *
 * Deliberately compared on the local rows rather than against the provider. A
 * settlement with no local row is already the reverse pass's finding, so every
 * duplicate that matters is a pair of rows here, and looking again at the
 * provider would only raise the same pair twice.
 *
 * This reports a question, not a fault. A second gift from a generous member
 * minutes after the first is perfectly legitimate, which is why the wording
 * asks rather than accuses, and why nothing is reversed automatically.
 */
function flagDuplicateCharges(local: LocalPaymentRow[]): IssueDraft[] {
  const drafts: IssueDraft[] = [];
  const settled = local
    .filter((p) => p.status === 'succeeded')
    .slice()
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  for (let i = 0; i < settled.length; i += 1) {
    const earlier = settled[i];
    for (let j = i + 1; j < settled.length; j += 1) {
      const later = settled[j];
      if (later.member_id !== earlier.member_id) continue;
      if (later.payment_type !== earlier.payment_type) continue;
      if (later.amount_cents !== earlier.amount_cents) continue;
      if (later.currency.toUpperCase() !== earlier.currency.toUpperCase()) continue;
      // Two charges for two invoices of one recurring donation are successive
      // billing periods, not the same purpose paid twice, however close
      // together the provider billed them (a test clock puts a signup and its
      // first renewal minutes apart). Charges on two different subscriptions,
      // or two one-time gifts, are still asked about.
      if (
        earlier.recurring_subscription_id !== null
        && later.recurring_subscription_id === earlier.recurring_subscription_id
        && earlier.stripe_invoice_id !== null
        && later.stripe_invoice_id !== null
        && later.stripe_invoice_id !== earlier.stripe_invoice_id
      ) continue;
      // Fees for two different events are two purposes.
      if (earlier.event_id && later.event_id && earlier.event_id !== later.event_id) continue;
      const apartMs = Date.parse(later.created_at) - Date.parse(earlier.created_at);
      if (Number.isNaN(apartMs) || apartMs > DUPLICATE_CHARGE_WINDOW_MINUTES * MINUTE_MS) continue;
      drafts.push({
        issueType: 'duplicate_provider_charge',
        // Keyed on the later payment, so one pair is one issue however many
        // times the pass runs, and resolving it frees exactly that slot.
        paymentId: later.id,
        stripePaymentIntentId: later.stripe_payment_intent_id,
        stripeSubscriptionId: null,
        stripeInvoiceId: null,
        details: {
          reason:
            'the same member was charged the same amount for the same thing twice in quick '
            + 'succession, which may be a genuine repeat or may be a double payment',
          member_id: later.member_id,
          payment_type: later.payment_type,
          amount_cents: later.amount_cents,
          currency: later.currency.toUpperCase(),
          first_payment_id: earlier.id,
          first_created_at: earlier.created_at,
          second_payment_id: later.id,
          second_created_at: later.created_at,
          minutes_apart: Math.round(apartMs / MINUTE_MS),
        },
      });
      // One partner per payment is enough to put the pair in front of someone.
      break;
    }
  }

  return drafts;
}

/** The digest cadence used when the administrator-configurable key is unset.
 *  Exported so the scheduled job reads the same figure this service does: two
 *  copies of a default drift the moment one of them is tuned, and the symptom
 *  would be a digest arriving on a cadence nobody chose. */
export const RECONCILIATION_DIGEST_INTERVAL_DEFAULT_DAYS = DIGEST_INTERVAL_DEFAULT_DAYS;
