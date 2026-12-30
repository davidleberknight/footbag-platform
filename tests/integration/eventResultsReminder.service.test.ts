/**
 * The results reminder job. Every event that ran owes its results. Each
 * current organizer of a sanctioned event whose divisions do not all have
 * results is reminded once from the configured days before the 20-day deadline
 * through the deadline, and once more from the day after it. Each organizer of
 * an unsanctioned event with no results and no "Event Not Held" is asked once
 * in the same window, and never after the deadline. The mail is transactional
 * and links to the event's results-upload page.
 *
 * Isolation: the sent ledger is append-only, so each case seeds its own events
 * in a calendar year of its own and passes an injected `now` in that year, and
 * every assertion is scoped to the case's own organizers.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { expectLoggedError } from '../setup-env';
import {
  insertMember,
  insertEvent,
  insertEventOrganizer,
  insertDiscipline,
  insertResultsUpload,
  insertResultEntry,
  insertEventResultsReminderSent,
  insertEventResultsException,
  insertSystemConfig,
} from '../fixtures/factories';
import { rowPin, snapshotIds, oneRowAddedSince } from '../fixtures/rowPinning';
import { isoDaysAgo } from '../fixtures/clock';

const { dbPath } = setTestEnv('4991');

/* eslint-disable @typescript-eslint/consistent-type-imports */
let reminders: typeof import('../../src/services/eventResultsReminderService');
let registry: typeof import('../../src/testkit/runRegistryJob');
/* eslint-enable @typescript-eslint/consistent-type-imports */

beforeAll(async () => {
  createTestDb(dbPath).close();
  reminders = await import('../../src/services/eventResultsReminderService');
  registry = await import('../../src/testkit/runRegistryJob');
});

afterAll(() => cleanupTestDb(dbPath));

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

let year = 2070;
let seq = 0;

function organizer(o: { deceased?: boolean } = {}): string {
  seq += 1;
  return withDb((db) => insertMember(db, {
    id: `ersr-member-${seq}`,
    slug: `ersr_member_${seq}`,
    login_email: `ersr-member-${seq}@example.test`,
    is_deceased: o.deceased ? 1 : 0,
  }));
}

interface Seeded { eventId: string; tag: string; divisions: string[] }

interface SeedOpts {
  endDate: string;
  organizers: string[];
  sanctioned?: boolean;
  status?: 'draft' | 'pending_approval' | 'reg_open' | 'closed' | 'completed' | 'canceled';
  /** How many of the event's two divisions have results. */
  divisionsWithResults?: 0 | 1 | 2;
  notHeld?: boolean;
  timeZone?: string;
}

function seed(opts: SeedOpts): Seeded {
  seq += 1;
  return withDb((db) => {
    const eventId = insertEvent(db, {
      title: `Results Due ${seq}`,
      start_date: opts.endDate,
      end_date: opts.endDate,
      status: opts.status ?? 'closed',
      sanction_status: opts.sanctioned ? 'approved' : 'none',
      ...(opts.timeZone ? { time_zone: opts.timeZone } : {}),
      ...(opts.notHeld ? { not_held_at: `${opts.endDate}T20:00:00.000Z`, not_held_by_member_id: opts.organizers[0] } : {}),
    });
    for (const m of opts.organizers) insertEventOrganizer(db, eventId, m);
    const divisions = [
      insertDiscipline(db, eventId, { name: `Open Singles ${seq}` }),
      insertDiscipline(db, eventId, { name: `Open Doubles ${seq}` }),
    ];
    const withResults = opts.divisionsWithResults ?? 0;
    if (withResults > 0) {
      const up = insertResultsUpload(db, eventId, opts.organizers[0]);
      for (const d of divisions.slice(0, withResults)) insertResultEntry(db, eventId, up, d);
    }
    const tag = (db.prepare('SELECT t.tag_normalized AS t FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?')
      .get(eventId) as { t: string }).t;
    return { eventId, tag, divisions };
  });
}

interface OutboxRow {
  recipient_email: string;
  mailing_list_id: string | null;
  stream: string;
  template_key: string;
  body_text: string;
}

function outboxFor(memberId: string): OutboxRow[] {
  return withDb((db) => db.prepare(`
    SELECT recipient_email, mailing_list_id, stream, template_key, body_text
    FROM outbox_emails WHERE recipient_member_id = ? AND template_key LIKE 'event_results_reminder_%'
    ORDER BY template_key
  `).all(memberId) as OutboxRow[]);
}

function ledgerFor(eventId: string, memberId: string): string[] {
  return withDb((db) => (db.prepare(`
    SELECT reminder FROM event_results_reminder_sent
    WHERE event_id = ? AND member_id = ? ORDER BY reminder
  `).all(eventId, memberId) as Array<{ reminder: string }>).map((r) => r.reminder));
}

/**
 * A fresh year, the event ending on 1 June, so its deadline is 21 June and
 * the default five-day window opens on 16 June.
 */
function nextYear(): { end: string; at: (monthDay: string) => Date } {
  const y = year++;
  return {
    end: `${y}-06-01`,
    at: (monthDay: string) => new Date(`${y}-${monthDay}T12:00:00.000Z`),
  };
}

/**
 * Takes every event seeded so far out of the job's reach. A sanctioned event
 * whose results never came stays a candidate, so a case that counts what a
 * whole pass met starts from its own events alone.
 */
function retireEarlierEvents(): void {
  withDb((db) => db.prepare("UPDATE events SET status = 'canceled'").run());
}

describe('the reminder pass', () => {
  it('reminds every organizer of a sanctioned event once when the configured days remain, as transactional mail linking to its results page', () => {
    const y = nextYear();
    const a = organizer();
    const b = organizer();
    const s = seed({ endDate: y.end, organizers: [a, b], sanctioned: true });

    const first = reminders.runDailyPass({ now: y.at('06-16') });

    // An organizer left out, or sent mail with no way to the upload page, misses the sanctioning deadline.
    for (const m of [a, b]) {
      const rows = outboxFor(m);
      expect(rows.map((r) => r.template_key), m).toEqual(['event_results_reminder_due']);
      expect(rows[0].body_text).toContain(`Results Due ${seq}`);
      expect(rows[0].body_text).toContain(`/events/${s.tag.slice(1)}/results`);
      // Mail on a mailing list would be silenced by an unrelated unsubscribe.
      expect(rows[0].mailing_list_id).toBeNull();
      expect(rows[0].stream).toBe('transactional');
      expect(ledgerFor(s.eventId, m)).toEqual(['due']);
    }
    expect(first).toMatchObject({ reminders_enqueued: 2, failed: 0 });

    // A second pass the same day or later in the window would remind them twice.
    reminders.runDailyPass({ now: y.at('06-16') });
    reminders.runDailyPass({ now: y.at('06-20') });
    expect(outboxFor(a)).toHaveLength(1);
  });

  it('sends nothing before the window opens, still sends after a missed day, and never sends the first reminder after the deadline', () => {
    const early = nextYear();
    const a = organizer();
    const s = seed({ endDate: early.end, organizers: [a], sanctioned: true });
    // Six days before the deadline with the default five: an early reminder arrives before the setting says.
    reminders.runDailyPass({ now: early.at('06-15') });
    expect(outboxFor(a)).toHaveLength(0);
    // On the deadline itself, the first pass to run in the window still reminds.
    reminders.runDailyPass({ now: early.at('06-21') });
    expect(ledgerFor(s.eventId, a)).toEqual(['due']);

    const late = nextYear();
    const b = organizer();
    const t = seed({ endDate: late.end, organizers: [b], sanctioned: true });
    // First seen after the deadline: a "due by" mail would be false, so only the overdue one goes.
    reminders.runDailyPass({ now: late.at('06-25') });
    expect(outboxFor(b).map((r) => r.template_key)).toEqual(['event_results_reminder_overdue']);
    expect(ledgerFor(t.eventId, b)).toEqual(['overdue']);
  });

  // Defect caught: a California organizer is reminded, or told they are overdue,
  // a day early; a New Zealand one a day late; or an unsanctioned event is asked
  // after its deadline has passed where it is.
  it.each([
    ['America/Los_Angeles', true, '06-16T05:00', null, '06-16T12:00', 'due'],
    ['America/Los_Angeles', true, '06-22T05:00', 'due', '06-22T12:00', 'overdue'],
    ['Pacific/Auckland', true, '06-15T11:00', null, '06-15T14:00', 'due'],
    ['Pacific/Auckland', true, '06-21T11:00', 'due', '06-21T14:00', 'overdue'],
    ['America/Los_Angeles', false, '06-16T05:00', null, '06-22T05:00', 'due'],
    ['Pacific/Auckland', false, '06-21T14:00', null, '06-21T11:00', 'due'],
  ] as const)('counts the days in %s, sanctioned %s: at %s it sends %s, at %s %s', (timeZone, sanctioned, first, firstSent, then, thenSent) => {
    const y = nextYear();
    const at = (monthDayTime: string) => new Date(`${y.end.slice(0, 4)}-${monthDayTime}:00.000Z`);
    const a = organizer();
    // The pass is counted beside one at the same moment without this event, after
    // one that sends what earlier cases' events still have to come.
    reminders.runDailyPass({ now: at(first) });
    const scannedBefore = reminders.runDailyPass({ now: at(first) }).events_scanned;
    const s = seed({ endDate: y.end, organizers: [a], sanctioned, timeZone });
    const firstPass = reminders.runDailyPass({ now: at(first) });
    expect(firstPass.events_scanned - scannedBefore).toBe(firstSent === null ? 0 : 1);
    expect(ledgerFor(s.eventId, a)).toEqual(firstSent === null ? [] : [firstSent]);
    reminders.runDailyPass({ now: at(then) });
    expect(ledgerFor(s.eventId, a)).toEqual([...(firstSent === null ? [] : [firstSent]), thenSent].sort());
  });

  it('sends the overdue reminder from the day after the deadline, once to each organizer', () => {
    const y = nextYear();
    const a = organizer();
    const s = seed({ endDate: y.end, organizers: [a], sanctioned: true });
    reminders.runDailyPass({ now: y.at('06-17') });
    reminders.runDailyPass({ now: y.at('06-21') });
    // Overdue a day early would tell an organizer they missed a deadline they still have.
    expect(ledgerFor(s.eventId, a)).toEqual(['due']);
    reminders.runDailyPass({ now: y.at('06-22') });
    reminders.runDailyPass({ now: y.at('07-30') });
    expect(outboxFor(a).map((r) => r.template_key)).toEqual(['event_results_reminder_due', 'event_results_reminder_overdue']);
    expect(ledgerFor(s.eventId, a)).toEqual(['due', 'overdue']);
  });

  it('still asks an unsanctioned event\'s organizer first seen on the deadline itself', () => {
    // A pass that skipped the last day of the window would never ask at all.
    const y = nextYear();
    const a = organizer();
    const s = seed({ endDate: y.end, organizers: [a] });
    reminders.runDailyPass({ now: y.at('06-21') });
    expect(ledgerFor(s.eventId, a)).toEqual(['due']);
  });

  it('names the control that reports an unsanctioned event as not held, and where it is', () => {
    // An organizer sent to a page without the control cannot say the event did not happen.
    const y = nextYear();
    const a = organizer();
    seed({ endDate: y.end, organizers: [a] });
    reminders.runDailyPass({ now: y.at('06-18') });
    expect(outboxFor(a).map((r) => r.body_text)).toEqual([expect.stringMatching(/Event Not Held under Waiting on You/)]);
  });

  it('asks the organizers of an unsanctioned event once, and sends no overdue reminder', () => {
    const y = nextYear();
    const a = organizer();
    const b = organizer();
    const s = seed({ endDate: y.end, organizers: [a, b] });
    reminders.runDailyPass({ now: y.at('06-18') });
    reminders.runDailyPass({ now: y.at('06-25') });
    reminders.runDailyPass({ now: y.at('08-01') });
    // An unsanctioned event's organizer chased past day 20, or not asked at all, gets the wrong obligation.
    for (const m of [a, b]) {
      expect(outboxFor(m).map((r) => r.template_key), m).toEqual(['event_results_reminder_unsanctioned']);
      expect(outboxFor(m)[0].body_text).toContain(`/events/${s.tag.slice(1)}/results`);
      expect(ledgerFor(s.eventId, m)).toEqual(['due']);
    }
  });

  it('sends nothing once results are complete, nor for a canceled, draft or awaiting-sanction event, an unsanctioned event with results or marked not held, nor to a deceased organizer, while a live co-organizer is reminded', () => {
    const y = nextYear();
    const live = organizer();
    const dead = organizer({ deceased: true });
    const owed = seed({ endDate: y.end, organizers: [live, dead], sanctioned: true });
    const partial = organizer();
    const partialEvent = seed({ endDate: y.end, organizers: [partial], sanctioned: true, divisionsWithResults: 1, status: 'completed' });
    const silent: Record<string, string> = {
      complete: organizer(),
      canceled: organizer(),
      draft: organizer(),
      pending: organizer(),
      unsanctionedWithResults: organizer(),
      notHeld: organizer(),
    };
    seed({ endDate: y.end, organizers: [silent.complete], sanctioned: true, divisionsWithResults: 2, status: 'completed' });
    seed({ endDate: y.end, organizers: [silent.canceled], sanctioned: true, status: 'canceled' });
    seed({ endDate: y.end, organizers: [silent.draft], status: 'draft' });
    seed({ endDate: y.end, organizers: [silent.pending], status: 'pending_approval' });
    seed({ endDate: y.end, organizers: [silent.unsanctionedWithResults], divisionsWithResults: 1, status: 'completed' });
    seed({ endDate: y.end, organizers: [silent.notHeld], notHeld: true });

    const result = reminders.runDailyPass({ now: y.at('06-18') });

    // The positive controls: a live organizer of an owed event, and of one with a division still missing.
    expect(ledgerFor(owed.eventId, live)).toEqual(['due']);
    expect(ledgerFor(partialEvent.eventId, partial)).toEqual(['due']);
    // Each of these would be mail about results already in, or an event that never ran.
    for (const [label, m] of Object.entries(silent)) expect(outboxFor(m), label).toHaveLength(0);
    expect(outboxFor(dead)).toHaveLength(0);
    expect(ledgerFor(owed.eventId, dead)).toEqual([]);
    expect(result.skipped_deceased).toBe(1);
  });

  it('counts a granted exception as that division\'s results, and a waiting or declined one as still owed', () => {
    // An excused division still chasing its organizers would mail them about results IFPA waived.
    const y = nextYear();
    const excused = organizer();
    const waiting = organizer();
    const declined = organizer();
    // Every division excused and none uploaded: nothing is left to ask for.
    const allExcused = organizer();
    const a = seed({ endDate: y.end, organizers: [excused], sanctioned: true, divisionsWithResults: 1, status: 'completed' });
    const b = seed({ endDate: y.end, organizers: [waiting], sanctioned: true, divisionsWithResults: 1, status: 'completed' });
    const c = seed({ endDate: y.end, organizers: [declined], sanctioned: true, divisionsWithResults: 1, status: 'completed' });
    const d = seed({ endDate: y.end, organizers: [allExcused], sanctioned: true, divisionsWithResults: 0, status: 'closed' });
    withDb((db) => {
      insertEventResultsException(db, d.eventId, d.divisions[0], allExcused, { status: 'granted' });
      insertEventResultsException(db, d.eventId, d.divisions[1], allExcused, { status: 'granted' });
      insertEventResultsException(db, a.eventId, a.divisions[1], excused, { status: 'granted' });
      insertEventResultsException(db, b.eventId, b.divisions[1], waiting);
      insertEventResultsException(db, c.eventId, c.divisions[1], declined, { status: 'declined' });
    });
    reminders.runDailyPass({ now: y.at('06-18') });
    expect(outboxFor(excused)).toHaveLength(0);
    expect(outboxFor(allExcused)).toHaveLength(0);
    expect(ledgerFor(b.eventId, waiting)).toEqual(['due']);
    expect(ledgerFor(c.eventId, declined)).toEqual(['due']);
  });

  it('does not send twice when the ledger already holds the reminder', () => {
    retireEarlierEvents();
    const y = nextYear();
    const a = organizer();
    const s = seed({ endDate: y.end, organizers: [a], sanctioned: true });
    withDb((db) => insertEventResultsReminderSent(db, s.eventId, a, { reminder: 'due' }));

    // A reminder recorded on an earlier pass and sent again would reach the organizer twice.
    const result = reminders.runDailyPass({ now: y.at('06-18') });
    expect(outboxFor(a)).toHaveLength(0);
    expect(result.skipped_already_sent).toBe(1);
  });

  it('holds a reminder back from a bounced address without recording it, sends it once the address is good, and counts it as sent after', () => {
    retireEarlierEvents();
    const y = nextYear();
    const a = organizer();
    const s = seed({ endDate: y.end, organizers: [a], sanctioned: true });
    const setEmail = (status: string) => withDb((db) => db.prepare('UPDATE members SET email_status = ? WHERE id = ?').run(status, a));

    // A held-back reminder recorded as sent leaves the organizer to miss the deadline unwarned.
    setEmail('bounced');
    expect(reminders.runDailyPass({ now: y.at('06-22') }))
      .toMatchObject({ events_scanned: 1, reminders_enqueued: 0, skipped_already_sent: 0, failed: 0 });
    expect(outboxFor(a)).toHaveLength(0);
    expect(ledgerFor(s.eventId, a)).toEqual([]);

    setEmail('ok');
    expect(reminders.runDailyPass({ now: y.at('06-23') })).toMatchObject({ reminders_enqueued: 1 });
    expect(ledgerFor(s.eventId, a)).toEqual(['overdue']);

    // The run record tells "all already sent" from "nobody was due".
    expect(reminders.runDailyPass({ now: y.at('06-24') }))
      .toMatchObject({ events_scanned: 1, reminders_enqueued: 0, skipped_already_sent: 1 });
    expect(outboxFor(a)).toHaveLength(1);
  });

  it('rolls back a failed send so the next pass retries it, and serves the other organizers meanwhile', async () => {
    expectLoggedError('SYS_Send_Event_Results_Reminders: candidate failed');
    const { emailService } = await import('../../src/services/emailService');
    const y = nextYear();
    const failing = organizer();
    const other = organizer();
    const s = seed({ endDate: y.end, organizers: [failing, other], sanctioned: true });
    const realSend = emailService.send.bind(emailService);
    const spy = vi.spyOn(emailService, 'send').mockImplementation((input) => {
      if (input.recipientMemberId === failing) throw new Error('outbox unavailable');
      return realSend(input);
    });
    let first: ReturnType<typeof reminders.runDailyPass>;
    try {
      first = reminders.runDailyPass({ now: y.at('06-18') });
    } finally {
      spy.mockRestore();
    }

    // A ledger row left behind by a failed send would mark the reminder sent when it never was.
    expect(first.failed).toBe(1);
    expect(ledgerFor(s.eventId, failing)).toEqual([]);
    // One failure aborting the pass would leave the other organizers unreminded.
    expect(outboxFor(other)).toHaveLength(1);

    reminders.runDailyPass({ now: y.at('06-19') });
    expect(outboxFor(failing)).toHaveLength(1);
  });
});

describe('the scheduled run', () => {
  const jobRuns = rowPin('system_job_runs', `job_name = 'SYS_Send_Event_Results_Reminders'`);

  it('runs through its registry entry and records the counts on its run row', async () => {
    retireEarlierEvents();
    const y = nextYear();
    const a = organizer();
    const b = organizer();
    seed({ endDate: y.end, organizers: [a, b] });
    // The worker has already run today on a stack that holds an earlier run.
    await registry.runRegistryJobNow('SYS_Send_Event_Results_Reminders', { now: y.at('06-17') });
    const before = withDb((db) => snapshotIds(db, jobRuns));

    const outcome = await registry.runRegistryJobNow('SYS_Send_Event_Results_Reminders', { now: y.at('06-18') });

    // A job missing from the registry would never run on the worker at all.
    expect(outcome.status).toBe('ran');
    const run = withDb((db) => oneRowAddedSince<{ status: string; details_json: string }>(db, jobRuns, before));
    expect(run.status).toBe('succeeded');
    // An operator reading the run row could not tell a quiet day from a broken one without the counts.
    expect(JSON.parse(run.details_json)).toMatchObject({ reminders_enqueued: 0, skipped_already_sent: 2, failed: 0 });
    for (const m of [a, b]) expect(outboxFor(m), m).toHaveLength(1);
  });

  it('leaves every organizer of an unsanctioned event the dashboard item after its reminder, and past day 20', async () => {
    // The dashboard reads the real clock, so these events end relative to today.
    const { eventActionSource } = await import('../../src/services/eventService');
    const day = (n: number) => isoDaysAgo(n).slice(0, 10);
    const a = organizer();
    const b = organizer();
    const inWindow = seed({ endDate: day(17), organizers: [a, b] });
    const pastDeadline = seed({ endDate: day(25), organizers: [a, b] });
    withDb((db) => {
      insertEventResultsReminderSent(db, pastDeadline.eventId, a, { reminder: 'due' });
      insertEventResultsReminderSent(db, pastDeadline.eventId, b, { reminder: 'due' });
    });

    await registry.runRegistryJobNow('SYS_Send_Event_Results_Reminders');

    // The positive control: the reminder went to both organizers of the event in its window.
    for (const m of [a, b]) expect(ledgerFor(inWindow.eventId, m), m).toEqual(['due']);
    // A reminder that cleared the item would leave an unsanctioned event's results unasked for.
    for (const m of [a, b]) {
      const owed = eventActionSource.itemsFor({ memberId: m, slug: m.replace(/-/g, '_') })
        .flatMap((i) => i.options.map((o) => o.href));
      expect(owed, m).toEqual(expect.arrayContaining([
        `/events/${inWindow.tag.slice(1)}/results`,
        `/events/${pastDeadline.tag.slice(1)}/results`,
      ]));
    }
  });

  it('reads the administrator setting for the length of the window', () => {
    // Runs last in the file: the setting it writes applies to every later pass.
    const y = nextYear();
    const a = organizer();
    seed({ endDate: y.end, organizers: [a], sanctioned: true });
    withDb((db) => insertSystemConfig(db, { config_key: 'event_results_reminder_days', value_json: '2' }));

    // An administrator's shorter setting ignored would remind organizers earlier than IFPA chose.
    reminders.runDailyPass({ now: y.at('06-18') });
    expect(outboxFor(a)).toHaveLength(0);
    reminders.runDailyPass({ now: y.at('06-19') });
    expect(outboxFor(a)).toHaveLength(1);
  });
});
