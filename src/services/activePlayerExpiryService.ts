/**
 * SYS_Check_Active_Player_Expiry daily worker service.
 *
 * Scans Tier 0 members whose latest Active Player grant carries a still-active
 * `new_active_player_expires_at`, enqueues a reminder email once each
 * administrator-configured pre-expiry offset (default 30 and 7 days) has opened,
 * on the first pass inside its window and only the most urgent one when several
 * have opened, and
 * writes the `expire` ledger row for any grant whose expiry has lapsed and has
 * none yet, in one transaction with its day-of notice, so a failed send rolls
 * the expiry back and the next pass tries both again. One candidate that
 * throws is counted as failed and logged at error, and the pass continues.
 *
 * Day-of notice: the built-in message confirming the status has ended carries
 * no lead time, unlike the configured pre-expiry reminders, and is enqueued by
 * the same pass that writes the `expire` ledger row. Following the transition
 * rather than the calendar date is what lets it speak in the past tense, and it
 * is what makes it reach every member: an expiry timestamp earlier in the day
 * than the run's clock time takes the expiry branch, which no date-keyed
 * reminder check could see. It therefore inherits the same dispatch latency as
 * the ledger row, landing on the expiry date when the run follows the timestamp
 * and on the next run when it does not; the member's own surfaces do not wait
 * for either, because the current-status view compares the stored timestamp to
 * the clock on every read. A grant whose expire row was written on an earlier
 * pass sends nothing, so enabling this can never produce a retrospective send.
 *
 * Idempotency: a per-(member, expires_at, offset) row in
 * active_player_reminder_sent prevents duplicate sends when the worker runs
 * multiple times in a single day or across days within the same offset window.
 * The dedup-row insert and the outbox enqueue run in one transaction(), so an
 * enqueue failure rolls back the dedup row and the reminder is retried on the
 * next pass.
 * A renewal writes a fresh AP grant with a later expires_at, which generates
 * a fresh reminder cycle because the dedup key has not been used yet.
 *
 * Tier reminders: tier1+ members never receive AP reminders. The candidate
 * query filters on tier_status='tier0'; a re-check after offset resolution
 * catches a mid-window upgrade (tier change after the candidate snapshot).
 *
 * Email gating: the worker honors mailing_list_subscriptions for the Active
 * Player reminder list (these reminders are on until the member turns them off,
 * so absence counts as subscribed; explicit
 * 'unsubscribed'/'bounced'/'complained'/'suppressed' blocks send) and skips
 * members whose login_email is null or whose email_status is not 'ok'.
 *
 * Subscription on first send: a member mailed while holding no row on the list
 * is given a 'subscribed' one in the same transaction as the dedup row and the
 * outbox row. The message's one-click unsubscribe, and the bounce and complaint
 * feedback about it, all move an existing row, so without one the member's
 * withdrawal would change nothing and the next reminder would still go.
 *
 * Deceased members: the platform sends nothing to a member it has marked
 * deceased, so neither a reminder nor the ending notice reaches them. They
 * remain candidates, because the expire ledger row is written from the same
 * loop and Active Player status is derived from that ledger; dropping them
 * from the query would leave them an Active Player indefinitely.
 */

import { randomUUID } from 'node:crypto';
import {
  activePlayerExpiry,
  mailingListSubscriptions,
  transaction,
  type ActivePlayerExpiryCandidateRow,
} from '../db/db';
import { applyExpiryInTx } from './activePlayerService';
import { getTierStatus } from './membershipTieringService';
import { emailService } from './emailService';
import { readIntConfig } from './configReader';
import { logger } from '../config/logger';
import { formatDateDisplay } from './dateFormat';
import { ACTIVE_PLAYER_REMINDERS_LIST_SLUG } from '../lib/mailingListSlugs';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type OffsetLabel = 'days_1' | 'days_2' | 'day_of';

export interface OffsetSpec {
  label: OffsetLabel;
  days: number;
}

export interface RunDailyPassResult {
  candidates_scanned:        number;
  reminders_enqueued:        number;
  expiry_rows_applied:       number;
  skipped_outside_window:    number;
  skipped_non_tier0:         number;
  skipped_unsubscribed:      number;
  skipped_email_suppressed:  number;
  skipped_already_sent:      number;
  skipped_missing_email:     number;
  skipped_deceased:          number;
  /** Candidates whose processing threw; each is logged at error by member id. */
  failed:                    number;
}

export interface RunOpts {
  /** Override "now" for tests; defaults to current wall-clock time. */
  now?: Date;
}

/**
 * Pure date math: full calendar-days between two UTC dates, computed on the
 * date floor (so 23:59 today and 00:01 tomorrow are 1 day apart, not 0).
 * Returns a positive integer when expires is in the future, 0 when it falls
 * on the same UTC day, and a negative integer when it has passed.
 */
export function daysUntilUtcDay(expiresAtIso: string, nowIso: string): number {
  const exp = new Date(expiresAtIso);
  const now = new Date(nowIso);
  if (Number.isNaN(exp.getTime()) || Number.isNaN(now.getTime())) {
    throw new Error(
      `daysUntilUtcDay: invalid ISO date (expires=${expiresAtIso} now=${nowIso})`,
    );
  }
  const expDay = Date.UTC(exp.getUTCFullYear(), exp.getUTCMonth(), exp.getUTCDate());
  const nowDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((expDay - nowDay) / MS_PER_DAY);
}

/**
 * Decide which pre-expiry reminder offset (if any) is due for the given expiry.
 * An offset is due from its day until the expiry, so a pass that did not run on
 * the offset's exact day still sends it on the next one; the sent ledger is what
 * keeps it to once. When several offsets have opened, only the most urgent is
 * due: a member seven days out is told seven days, never thirty as well.
 * Offsets come from system_config and only look forward: an offset at or below
 * zero is ignored, and nothing is due on or after the expiry date, because a
 * reminder then would announce a future expiry that has already happened. The
 * message for that moment is the day-of notice, which the expiry pass sends
 * once the status has actually ended.
 * Returns null when no offset's window has opened.
 */
export function decideReminderDue(
  expiresAtIso: string,
  nowIso: string,
  offsets: OffsetSpec[],
): OffsetSpec | null {
  const days = daysUntilUtcDay(expiresAtIso, nowIso);
  if (days <= 0) return null;
  let due: OffsetSpec | null = null;
  for (const o of offsets) {
    if (o.days > 0 && days <= o.days && (due === null || o.days < due.days)) due = o;
  }
  return due;
}

function readConfiguredOffsets(): OffsetSpec[] {
  const days1 = readIntConfig('active_player_expiry_reminder_days_1', 30);
  const days2 = readIntConfig('active_player_expiry_reminder_days_2', 7);
  return [
    { label: 'days_1', days: days1 },
    { label: 'days_2', days: days2 },
  ];
}

function formatExpiryDate(isoDate: string): string {
  return formatDateDisplay(isoDate, { style: 'long' });
}

function subscriptionStatus(memberId: string): string | undefined {
  const row = mailingListSubscriptions.findStatus.get(ACTIVE_PLAYER_REMINDERS_LIST_SLUG, memberId) as
    | { status: string }
    | undefined;
  return row?.status;
}

function isSubscribed(memberId: string): boolean {
  // These reminders are on until the member turns them off, so no row counts
  // as subscribed.
  return (subscriptionStatus(memberId) ?? 'subscribed') === 'subscribed';
}

function tryRecordReminderSent(
  memberId: string,
  expiresAtIso: string,
  offsetLabel: OffsetLabel,
  nowIso: string,
): boolean {
  try {
    activePlayerExpiry.insertReminderSent.run(
      `apr_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      nowIso,
      memberId,
      expiresAtIso,
      offsetLabel,
      nowIso,
    );
    return true;
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
    ) {
      return false;
    }
    throw err;
  }
}

/**
 * Whether a notice may go to this candidate at all. A refusal lands in exactly
 * one skip bucket, so a caller adds nothing of its own.
 */
function mayNotify(c: ActivePlayerExpiryCandidateRow, result: RunDailyPassResult): boolean {
  // The platform sends nothing to a member it has marked deceased. Checked
  // here rather than in the candidate query, because the expiry branch still
  // has to write their ledger row.
  if (c.is_deceased === 1) {
    result.skipped_deceased += 1;
    return false;
  }
  // Re-confirm tier. The candidate snapshot used tier_status='tier0'; an
  // in-flight upgrade between the query and now must suppress the send.
  const tier = getTierStatus(c.member_id);
  if (tier.tier_status !== 'tier0') {
    result.skipped_non_tier0 += 1;
    return false;
  }
  if (!c.login_email) {
    result.skipped_missing_email += 1;
    return false;
  }
  if (c.email_status !== 'ok') {
    result.skipped_email_suppressed += 1;
    return false;
  }
  if (!isSubscribed(c.member_id)) {
    result.skipped_unsubscribed += 1;
    return false;
  }
  return true;
}

/**
 * Records the notice in the sent ledger and enqueues it, inside the caller's
 * transaction, so a failed enqueue rolls the ledger row back and the next pass
 * is free to retry. A member holding no subscription is given one with it, for
 * the message's unsubscribe control and its feedback to act on. Returns false
 * when the ledger already holds the notice.
 */
function recordAndSendInTx(
  c: ActivePlayerExpiryCandidateRow,
  label: OffsetLabel,
  nowIso: string,
): boolean {
  if (!tryRecordReminderSent(c.member_id, c.expires_at, label, nowIso)) return false;
  if (subscriptionStatus(c.member_id) === undefined) {
    mailingListSubscriptions.insertSubscription.run(
      `mls_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      nowIso, nowIso, ACTIVE_PLAYER_REMINDERS_LIST_SLUG, c.member_id, 'subscribed', nowIso,
    );
  }
  emailService.send({
    template: 'active_player_expiry_reminder',
    params: {
      displayDate: formatExpiryDate(c.expires_at),
      isDayOf: label === 'day_of',
    },
    recipientEmail:    c.login_email!,
    recipientMemberId: c.member_id,
    mailingListId:     ACTIVE_PLAYER_REMINDERS_LIST_SLUG,
    idempotencyKey:    `ap-reminder:${c.member_id}:${c.expires_at}:${label}`,
  });
  return true;
}

/** Gate and enqueue one pre-expiry reminder in its own transaction. */
function enqueueReminder(
  c: ActivePlayerExpiryCandidateRow,
  label: OffsetLabel,
  nowIso: string,
  result: RunDailyPassResult,
): void {
  if (!mayNotify(c, result)) return;
  const sent = transaction(() => recordAndSendInTx(c, label, nowIso));
  if (sent) {
    result.reminders_enqueued += 1;
  } else {
    result.skipped_already_sent += 1;
  }
}

/**
 * Writes the expire row for a lapsed grant and enqueues the day-of notice in
 * one transaction. A failed send rolls the expire row back with it, so the next
 * pass finds the grant still lapsed and tries both again; committing the expiry
 * alone would lose the notice for good, because a later pass sees the status
 * already ended and sends nothing retrospective.
 */
function expireWithNotice(
  c: ActivePlayerExpiryCandidateRow,
  now: Date,
  nowIso: string,
  result: RunDailyPassResult,
): void {
  const outcome = transaction(() => {
    if (!applyExpiryInTx(c.member_id, now).expired) return 'not_expired' as const;
    if (!mayNotify(c, result)) return 'expired' as const;
    return recordAndSendInTx(c, 'day_of', nowIso) ? 'sent' as const : 'already_sent' as const;
  });
  if (outcome === 'not_expired') return;
  result.expiry_rows_applied += 1;
  if (outcome === 'sent') result.reminders_enqueued += 1;
  else if (outcome === 'already_sent') result.skipped_already_sent += 1;
}

/**
 * Execute one daily pass: applyExpiry plus the day-of notice for lapsed grants,
 * then per-offset reminder enqueue with full dedup. Returns counters for
 * observability.
 */
export function runDailyPass(opts: RunOpts = {}): RunDailyPassResult {
  const now    = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const offsets = readConfiguredOffsets();
  const maxDays = Math.max(...offsets.map((o) => o.days), 0);
  // Pull candidates up to maxDays in the future (plus one day for boundary
  // safety on the T-days_1 window).
  const upperBoundIso = new Date(now.getTime() + (maxDays + 1) * MS_PER_DAY).toISOString();

  const result: RunDailyPassResult = {
    candidates_scanned:       0,
    reminders_enqueued:       0,
    expiry_rows_applied:      0,
    skipped_outside_window:   0,
    skipped_non_tier0:        0,
    skipped_unsubscribed:     0,
    skipped_email_suppressed: 0,
    skipped_already_sent:     0,
    skipped_missing_email:    0,
    skipped_deceased:         0,
    failed:                   0,
  };

  const candidates = activePlayerExpiry.listCandidates.all(upperBoundIso) as
    ActivePlayerExpiryCandidateRow[];
  result.candidates_scanned = candidates.length;

  for (const c of candidates) {
    // One candidate that throws is counted and logged, and the pass moves on:
    // aborting would hold back every member after it until the next attempt,
    // which meets the same candidate first.
    try {
      // Step 1: lapsed grants get an expire ledger row written. The expiry is
      // idempotent (no-op when the latest row is already expire/end). Pass the
      // worker's `now` through so the expiry decision aligns with the run.
      //
      // The day-of notice rides on that transition rather than on the calendar
      // day, so it can say the status has ended and be telling the truth, and so
      // every member gets it. Keying it on the date instead meant the notice
      // reached only the members whose expiry timestamp happened to fall after
      // the run's clock time that day, and never reached the rest: the pass
      // returned here before the reminder check could run. Sending only when
      // the expiry is written in the same transaction keeps a grant expired on
      // an earlier pass from producing a retrospective notice.
      //
      // expiry_rows_applied counts "we wrote an expire row" and
      // skipped_outside_window counts "we did NOT write expiry AND did NOT
      // enqueue a notice", so those two buckets stay disjoint and each remains
      // independently meaningful when ops reads details_json.
      // At or before: the status ends at its expiry instant, which is when the
      // status view stops counting the member as an Active Player.
      if (c.expires_at <= nowIso) {
        expireWithNotice(c, now, nowIso, result);
        continue;
      }

      // Step 2: pre-expiry reminder eligibility.
      const offset = decideReminderDue(c.expires_at, nowIso, offsets);
      if (!offset) {
        result.skipped_outside_window += 1;
        continue;
      }

      enqueueReminder(c, offset.label, nowIso, result);
    } catch (err) {
      result.failed += 1;
      logger.error('SYS_Check_Active_Player_Expiry: candidate failed', {
        memberId: c.member_id,
        errorClass: err instanceof Error ? err.name : typeof err,
      });
    }
  }

  logger.info('SYS_Check_Active_Player_Expiry run', {
    nowIso,
    ...result,
  });

  return result;
}
