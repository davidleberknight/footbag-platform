/**
 * SYS_Send_Event_Results_Reminders daily worker service.
 *
 * Owns: the results reminders to every current organizer of an event whose
 * results are still owed, as the shared results test (resultsObligationMet)
 * decides, the same test the organizers' badge and dashboard item read. Every
 * event that ran owes its results, but for an unsanctioned one that lists no
 * competitions, which owes none:
 *   - a sanctioned event's organizers are reminded once from
 *     `event_results_reminder_days` (default 5) days before its 20-day deadline
 *     through the deadline itself, and once more from the day after it;
 *   - an unsanctioned event's organizers are asked once, in the same window
 *     before day 20, and never after it.
 * Days are counted by the date where the event is, or the UTC date when it
 * names no time zone. A draft, an event awaiting sanction and a canceled event
 * are never reminded.
 *
 * Does not own: the results and the "Event Not Held" statement (the event
 * service), the deadline and the completeness test (eventResultsObligation),
 * or the run row (OperationsPlatformService).
 *
 * Idempotency: an (event, organizer, reminder) row in
 * event_results_reminder_sent is written in the same transaction as the outbox
 * enqueue, so a failed enqueue rolls the row back and the next pass retries, a
 * pass that missed a day still sends while the reminder is due, and a repeat
 * pass sends nothing and counts what was already sent.
 *
 * Email: transactional, with no mailing list. The reminder is part of the
 * organizer's obligation to the event, so no subscription governs it; the
 * outbox still suppresses an address that bounced or complained. A reminder
 * held back that way is not recorded as sent, so it goes out once the address
 * is good again, while it is still due.
 *
 * Deceased members: the platform sends nothing to an organizer it has marked
 * deceased; they are counted in the run record and skipped.
 *
 * Persistence: reads events, tags, event_organizers_current,
 * members_onboarded, event_disciplines, event_result_entries and
 * system_config; appends event_results_reminder_sent.
 *
 * Side effects: outbox enqueue. No audit row: the job's trail is its run row.
 * One candidate that throws is counted as failed and logged at error, and the
 * pass continues.
 */

import { randomUUID } from 'node:crypto';
import {
  eventResultsReminders,
  transaction,
  type EventResultsReminderCandidateRow,
} from '../db/db';
import { emailService } from './emailService';
import { readIntConfig } from './configReader';
import { eventDatesPhrase } from './eventRegistrationSettlement';
import {
  RESULTS_DEADLINE_DAYS, addDaysIso, resultsDeadline, resultsObligationMet,
} from './eventResultsObligation';
import { formatDateRange } from '../lib/handlebarsHelpers';
import { dateInZone } from '../lib/placeTime';
import { config } from '../config/env';
import { logger } from '../config/logger';

const DEFAULT_REMINDER_DAYS = 5;
const MIN_REMINDER_DAYS = 1;
const MAX_REMINDER_DAYS = RESULTS_DEADLINE_DAYS - 1;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type ResultsReminderKind = 'due' | 'overdue';

export interface RunDailyPassResult {
  /** Distinct events among the candidates. */
  events_scanned:        number;
  reminders_enqueued:    number;
  skipped_already_sent:  number;
  skipped_deceased:      number;
  skipped_missing_email: number;
  /** Candidates whose processing threw; each is logged at error by event and member id. */
  failed:                number;
}

export interface RunOpts {
  /** Override "now" for tests; defaults to current wall-clock time. */
  now?: Date;
}

function windowIsValid(days: number): boolean {
  return Number.isInteger(days) && days >= MIN_REMINDER_DAYS && days <= MAX_REMINDER_DAYS;
}

/**
 * Which reminder, if any, is due today for an event that ended on `endDate`
 * and still owes its results. The first is due from `days` days before the
 * 20-day deadline through the deadline itself; a sanctioned event's second is
 * due from the day after the deadline, and an unsanctioned event has none. A
 * window outside one to nineteen days opens nothing early.
 */
export function resultsReminderDue(
  endDate: string, today: string, days: number, isSanctioned: boolean,
): ResultsReminderKind | null {
  const deadline = resultsDeadline(endDate);
  if (today > deadline) return isSanctioned ? 'overdue' : null;
  if (!windowIsValid(days)) return null;
  const daysLeft = Math.round(
    (Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / MS_PER_DAY,
  );
  return daysLeft >= 0 && daysLeft <= days ? 'due' : null;
}

/**
 * Enqueues the reminder and records it in one transaction, unless the ledger
 * already holds it. One the outbox holds back, for an address that bounced or a
 * template switched off, reached nobody, so it is not recorded and is tried
 * again on the next pass.
 */
function remind(
  c: EventResultsReminderCandidateRow, kind: ResultsReminderKind, isSanctioned: boolean, nowIso: string,
): 'enqueued' | 'already_sent' | 'held_back' {
  return transaction(() => {
    if (eventResultsReminders.findSent.get(c.event_id, c.member_id, kind)) return 'already_sent';
    const sent = emailService.send({
      template: 'event_results_reminder',
      params: {
        eventTitle:   c.title,
        eventDates:   eventDatesPhrase(c.start_date, c.end_date),
        deadlineDate: formatDateRange(resultsDeadline(c.end_date)),
        resultsUrl:   `${config.publicBaseUrl.replace(/\/+$/, '')}/events/${encodeURIComponent(c.tag_normalized.slice(1))}/results`,
        kind:         isSanctioned ? kind : 'unsanctioned',
      },
      recipientEmail:    c.login_email!,
      recipientMemberId: c.member_id,
      idempotencyKey:    `event-results-reminder:${c.event_id}:${c.member_id}:${kind}`,
    });
    if (sent.status === 'suppressed') return 'held_back';
    eventResultsReminders.insertSent.run(
      `ersr_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      nowIso,
      c.event_id,
      c.member_id,
      kind,
      nowIso,
    );
    return 'enqueued';
  });
}

/** Execute one daily pass. Returns counters for the run row. */
export function runDailyPass(opts: RunOpts = {}): RunDailyPassResult {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const days = readIntConfig('event_results_reminder_days', DEFAULT_REMINDER_DAYS);

  const result: RunDailyPassResult = {
    events_scanned:        0,
    reminders_enqueued:    0,
    skipped_already_sent:  0,
    skipped_deceased:      0,
    skipped_missing_email: 0,
    failed:                0,
  };

  // The latest last day whose window has opened on a date, and the earliest an
  // unsanctioned event can have to be asked on it. With no valid window, only a
  // sanctioned event past its deadline can be due.
  const latestEnd = (today: string): string =>
    addDaysIso(today, -(RESULTS_DEADLINE_DAYS - (windowIsValid(days) ? days : -1)));
  const earliestUnsanctionedEnd = (today: string): string => addDaysIso(today, -RESULTS_DEADLINE_DAYS);
  // Read a day wide of UTC at each end, since it may be yesterday or tomorrow
  // where an event is, then keep those whose own date is in the window.
  const utcToday = dateInZone(now, null);
  const latest = addDaysIso(latestEnd(utcToday), 1);
  const candidates = (eventResultsReminders.listCandidates.all(
    latest, addDaysIso(earliestUnsanctionedEnd(utcToday), -1), latest,
  ) as EventResultsReminderCandidateRow[])
    .map((c) => ({ ...c, today: dateInZone(now, c.time_zone) }))
    .filter((c) => c.end_date <= latestEnd(c.today)
      && (c.sanction_status === 'approved' || c.end_date >= earliestUnsanctionedEnd(c.today)));
  result.events_scanned = new Set(candidates.map((c) => c.event_id)).size;

  for (const c of candidates) {
    try {
      const isSanctioned = c.sanction_status === 'approved';
      const done = resultsObligationMet(isSanctioned, {
        hasResults: c.has_results === 1,
        missingDivisionCount: c.missing_divisions,
        excusedDivisionCount: c.excused_divisions,
        notHeld: c.not_held === 1,
      });
      if (done) continue;
      const kind = resultsReminderDue(c.end_date, c.today, days, isSanctioned);
      if (!kind) continue;
      if (c.is_deceased === 1) {
        result.skipped_deceased += 1;
        continue;
      }
      if (!c.login_email) {
        result.skipped_missing_email += 1;
        continue;
      }
      const outcome = remind(c, kind, isSanctioned, nowIso);
      if (outcome === 'enqueued') result.reminders_enqueued += 1;
      if (outcome === 'already_sent') result.skipped_already_sent += 1;
    } catch (err) {
      result.failed += 1;
      logger.error('SYS_Send_Event_Results_Reminders: candidate failed', {
        eventId: c.event_id,
        memberId: c.member_id,
        errorClass: err instanceof Error ? err.name : typeof err,
      });
    }
  }

  logger.info('SYS_Send_Event_Results_Reminders run', { nowIso, ...result });
  return result;
}
