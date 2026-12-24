/**
 * An alarm seen, answered and raised again, across two administrators
 * (A_Acknowledge_Alarm).
 *
 * The notice arrives on the queue the worker polls; one administrator, working
 * elsewhere in the console, follows the banner and records what they did; a
 * second one reads that record; and a recurrence after the return to normal
 * asks for attention again without touching the first record.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember, insertSystemJobRun } from '../fixtures/factories';
import { Browser, decode, formsOn, type Form, type Page } from '../fixtures/formBrowser';
import { alarmEnvelope, alarmStateChange } from '../fixtures/snsEnvelopes';
import { HOUR_MS, MINUTE_MS } from '../fixtures/clock';

const { dbPath } = setTestEnv('7621');

// Read once when the config module loads, so it is set before any application
// import; every import of the application below is dynamic for the same reason.
const ALARM_QUEUE = 'https://sqs.us-east-1.amazonaws.com/000/footbag-test-alarm-feed';
process.env.ALARM_QUEUE_URL = ALARM_QUEUE;

const ALARM = 'footbag-test-origin-down';
const FIRST_REASON = 'Origin refused 7 probes';
const SECOND_REASON = 'Origin refused 9 probes';
const NOTE = 'Restarted the web container.';

// Every moment sits in the last hour, because the application's clock is moved
// and the database's is not.
const START = Date.now() - HOUR_MS;
const RAISED = START - 5 * MINUTE_MS;
const ACKNOWLEDGED = START;
const CLEARED = START + 10 * MINUTE_MS;
const RAISED_AGAIN = START + 20 * MINUTE_MS;

/** A moment as a page writes it. */
const shown = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

let db: BetterSqlite3.Database;
let anna: Browser;
let ben: Browser;
let notify: (messageId: string, state: 'ALARM' | 'OK', at: number, reason: string) => Promise<void>;
let restoreFeed: () => void;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  db = createTestDb(dbPath);
  const annaId = insertMember(db, { slug: 'anna_alarm', display_name: 'Anna Alarm', login_email: 'anna@example.com', is_admin: 1 });
  const benId = insertMember(db, { slug: 'ben_alarm', display_name: 'Ben Alarm', login_email: 'ben@example.com', is_admin: 1 });

  const { listHighFrequencyJobNames } = await import('../../src/services/jobRegistry');
  // A worker that is running, so the banner speaks of alarms alone.
  for (const job of listHighFrequencyJobNames()) {
    insertSystemJobRun(db, { job_name: job, started_at: new Date(START).toISOString() });
  }

  const feedModule = await import('../../src/adapters/notificationFeedAdapter');
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  const feed = feedModule.createStubNotificationFeedAdapter();
  feedModule.setNotificationFeedAdapterForTests(feed);
  restoreFeed = feedModule.resetNotificationFeedAdapterForTests;
  notify = async (messageId, state, at, reason) => {
    feed.publishForTests(ALARM_QUEUE, alarmEnvelope(
      alarmStateChange(ALARM, state, { reason, stateChangeTime: new Date(at).toISOString().replace('Z', '+0000') }),
      { messageId },
    ));
    expect((await operationsPlatformService.runNotificationFeeds()).handled).toBe(1);
  };

  const { createApp } = await import('../../src/app');
  const app = createApp();
  anna = new Browser(app).signedInAs({ id: annaId }, 'admin');
  ben = new Browser(app).signedInAs({ id: benId }, 'admin');
});

afterAll(() => {
  restoreFeed();
  vi.useRealTimers();
  db.close();
  cleanupTestDb(dbPath);
});

function banner(page: Page): { count: number; href: string } | null {
  expect(page.status, page.path).toBe(200);
  const inside = /id="admin-alarm-banner">([\s\S]*?)<\/div>/.exec(page.html)?.[1];
  if (inside === undefined) return null;
  return {
    count: Number(/\d+/.exec(inside)?.[0]),
    href: decode(/href="([^"]+)"/.exec(inside)?.[1] ?? ''),
  };
}

/** The one card on a page that holds this text. */
function card(page: Page, holding: string): string {
  const found = page.html.split('<div class="card mb-2">').slice(1).filter((c) => c.includes(holding));
  expect(found.length, `cards holding "${holding}" on ${page.path}`).toBe(1);
  return found[0];
}

const acknowledgeForms = (html: string): Form[] => formsOn(html).filter((f) => f.action.endsWith('/acknowledge'));

describe('an alarm from the queue to the console', () => {
  // Defect caught: an administrator elsewhere in the console never learns the
  // site is failing; a colleague cannot tell who has it or what was done; or an
  // old acknowledgement hides the same failure when it comes back.
  it('asks every administrator until one answers, keeps that answer, and asks again when it recurs', async () => {
    expect(banner(await anna.visit('/admin/members'))).toBeNull();

    await notify('sns-raised', 'ALARM', RAISED, FIRST_REASON);

    const raised = banner(await anna.visit('/admin/members'));
    expect(raised?.count).toBe(1);
    expect(banner(await ben.visit('/admin/system-health'))?.count).toBe(1);
    const alarms = await anna.visit(raised!.href);
    expect(card(alarms, FIRST_REASON)).toContain(shown(RAISED));
    const forms = acknowledgeForms(card(alarms, FIRST_REASON));
    expect(forms, 'one acknowledge form').toHaveLength(1);
    const [form] = forms;
    await anna.submit(form, { note: NOTE });

    // The second administrator reads who has it, since when, and what they did.
    expect(banner(await ben.visit('/admin/system-health'))).toBeNull();
    const answered = card(await ben.visit('/admin/alarms'), FIRST_REASON);
    for (const fact of ['Anna Alarm', shown(ACKNOWLEDGED), NOTE]) expect(answered).toContain(fact);
    expect(answered).not.toContain(shown(CLEARED));

    const alarmId = form.action.split('/').at(-2)!;
    const entry = card(await ben.visit('/admin/audit-log'), alarmId);
    expect(entry).toContain('href="/members/anna_alarm"');
    expect(entry).toContain(NOTE);
    expect(entry).toContain(shown(ACKNOWLEDGED));

    vi.setSystemTime(CLEARED);
    await notify('sns-cleared', 'OK', CLEARED, 'Origin answered');
    const cleared = card(await ben.visit('/admin/alarms'), FIRST_REASON);
    for (const fact of [shown(CLEARED), 'Anna Alarm', shown(ACKNOWLEDGED), NOTE]) expect(cleared).toContain(fact);
    // Its state says it is over, so nobody keeps working on it.
    expect(cleared).toContain('<span class="badge">Cleared</span>');

    vi.setSystemTime(RAISED_AGAIN);
    await notify('sns-raised-again', 'ALARM', RAISED_AGAIN, SECOND_REASON);
    expect(banner(await anna.visit('/admin/members'))?.count).toBe(1);
    const recurred = await ben.visit('/admin/alarms');
    const fresh = card(recurred, SECOND_REASON);
    expect(fresh).toContain(shown(RAISED_AGAIN));
    expect(fresh).not.toContain('Anna Alarm');
    expect(acknowledgeForms(fresh)).toHaveLength(1);
    expect(card(recurred, FIRST_REASON)).toBe(cleared);
  });
});
