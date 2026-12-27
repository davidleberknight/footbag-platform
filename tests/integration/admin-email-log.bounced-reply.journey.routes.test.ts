/**
 * A reply that bounced, traced and read by an administrator, with the reading
 * on record (A_View_System_Health, A_View_Audit_Logs).
 *
 * Two members write to the administrators and each is answered by email; the
 * mail provider then reports that one answer never arrived. A second
 * administrator, told "I never got your answer", goes from the health figures to
 * the message, sees when it bounced and reads what it said; the first one reads
 * in the audit log who opened it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';
import { Browser, decode, theForm, type Page } from '../fixtures/formBrowser';
import { rowPin, snapshotIds, theOnlyRow } from '../fixtures/rowPinning';
import { sesFeedbackEnvelope } from '../fixtures/snsEnvelopes';
import { HOUR_MS, MINUTE_MS } from '../fixtures/clock';

const { dbPath } = setTestEnv('7623');

// Read once when the config module loads, so it is set before any application
// import; every import of the application below is dynamic for the same reason.
const FEEDBACK_QUEUE = 'https://sqs.us-east-1.amazonaws.com/000/footbag-test-ses-feedback-feed';
process.env.SES_FEEDBACK_QUEUE_URL = FEEDBACK_QUEUE;

// The notes hold characters a page has to escape, and a line break.
const LOST = {
  id: 'reply_lost', slug: 'reply_lost', email: 'lost@example.com',
  request: 'My name is misspelled.', note: 'Now spelled "O\'Neil" & checked.\nWrite again if it is still wrong.',
};
const ARRIVED = {
  id: 'reply_arrived', slug: 'reply_arrived', email: 'arrived@example.com',
  request: 'My club link is dead.', note: 'The club page has moved.',
};
const REASON = 'She says no answer came.';

// Every moment sits in the last hour, because the application's clock is moved
// and the database's is not.
const ANSWERED = Date.now() - HOUR_MS;
const BOUNCED = ANSWERED + 10 * MINUTE_MS;
const OPENED = ANSWERED + 20 * MINUTE_MS;
const OPENED_AGAIN = ANSWERED + 30 * MINUTE_MS;

/** A moment as a page writes it. */
const shown = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

let db: BetterSqlite3.Database;
let as: (who: { id: string }, role?: 'admin') => Browser;
let anna: Browser;
let ben: Browser;
let reportBounce: (providerMessageId: string, email: string) => Promise<void>;
let restoreFeed: (() => void) | undefined;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: ANSWERED });
  db = createTestDb(dbPath);
  for (const m of [LOST, ARRIVED]) insertMember(db, { id: m.id, slug: m.slug, login_email: m.email });
  const annaId = insertMember(db, { slug: 'anna_reply', display_name: 'Anna Reply', login_email: 'anna@example.com', is_admin: 1 });
  const benId = insertMember(db, { slug: 'ben_reply', display_name: 'Ben Reply', login_email: 'ben@example.com', is_admin: 1 });

  const feedModule = await import('../../src/adapters/notificationFeedAdapter');
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  const feed = feedModule.createStubNotificationFeedAdapter();
  feedModule.setNotificationFeedAdapterForTests(feed);
  restoreFeed = feedModule.resetNotificationFeedAdapterForTests;
  reportBounce = async (providerMessageId, email) => {
    feed.publishForTests(FEEDBACK_QUEUE, sesFeedbackEnvelope({
      notificationType: 'Bounce',
      mail: { messageId: providerMessageId },
      bounce: {
        bounceType: 'Permanent',
        timestamp: new Date(BOUNCED).toISOString(),
        bouncedRecipients: [{ emailAddress: email }],
      },
    }, { messageId: 'sns-reply-bounced' }));
    expect((await operationsPlatformService.runNotificationFeeds()).handled).toBe(1);
  };

  const { createApp } = await import('../../src/app');
  const app = createApp();
  as = (who, role) => new Browser(app).signedInAs(who, role);
  anna = as({ id: annaId }, 'admin');
  ben = as({ id: benId }, 'admin');
});

afterAll(() => {
  restoreFeed?.();
  vi.useRealTimers();
  db.close();
  cleanupTestDb(dbPath);
});

/** The one address on a page that a pattern matches, however many times it is linked. */
function linkOn(page: Page, anchor: RegExp): string {
  expect(page.status, page.path).toBe(200);
  const found = new Set([...decode(page.html).matchAll(anchor)].map((m) => m[1]));
  expect([...found], `links on ${page.path}`).toHaveLength(1);
  return [...found].join('');
}
const HEALTH_LINK = /<a href="(\/admin\/system-health)"/g;
const SENT_MAIL_LINK = /<a href="(\/admin\/email-log\?status=sent[^"]*)"/g;
const AUDIT_LINK = /<a href="(\/admin\/audit-log)"/g;
const BACK_LINK = /class="page-back-link"><a href="([^"]+)"/g;

/** The count and share the health page gives for hard bounces. */
function hardBounces(page: Page): { count: number; percent: number } {
  const rows = [...page.html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
    .map((r) => [...r[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((c) => c[1].trim()))
    .filter(([label]) => /bounce/i.test(label ?? ''));
  expect(rows, 'one hard-bounce row').toHaveLength(1);
  const [[, count, share]] = rows;
  expect(share).toMatch(/^[\d.]+%$/);
  return { count: Number(count), percent: parseFloat(share) };
}

/** The cards on a page that hold this text. */
const cardsHolding = (page: Page, text: string): string[] =>
  page.html.split('<div class="card mb-2">').slice(1).map(decode).filter((c) => c.includes(text));

/** The text of an opened message, as a reader sees it. */
function messageText(page: Page): string {
  expect(page.status, page.path).toBe(200);
  const found = [...page.html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)];
  expect(found, 'one message text').toHaveLength(1);
  return decode(found[0][1]);
}

/** Press Apply on the log's filter form, sending every box as the page filled it. */
function lookUp(browser: Browser, log: Page, recipient: string): Promise<Page> {
  const form = theForm(log, '/admin/email-log');
  expect(form.fields.map((f) => f.name)).toContain('recipient');
  const sent = form.fields.filter((f) => f.on).map((f) => [f.name, f.name === 'recipient' ? recipient : f.value]);
  return browser.visit(`${form.action}?${new URLSearchParams(sent)}`);
}

const mailTo = (email: string) => theOnlyRow<{ id: string; status: string; body_text: string | null }>(
  db, rowPin('outbox_emails', 'recipient_email = ?', [email]));

async function askAndAnswer(m: typeof LOST): Promise<void> {
  const member = as(m);
  const contact = `/members/${m.slug}/contact-admin`;
  expect((await member.submit(theForm(await member.visit(contact), contact), { category: 'other', message: m.request })).status).toBe(200);

  const { id } = theOnlyRow<{ id: string }>(db, rowPin('work_queue_items', 'entity_id = ?', [m.id]));
  const queue = await anna.visit('/admin/work-queue');
  const item = await anna.visit(linkOn(queue, new RegExp(`<a href="(/admin/work-queue/${id}[^"]*)"`, 'g')));
  expect(decode(item.html)).toContain(m.request);
  const answer = theForm(item, `/admin/work-queue/${id}/resolve`);
  expect((await anna.submit(answer, { decision_label: 'corrected', resolution_note: m.note })).status).toBe(200);
}

describe('a reply the member never got', () => {
  // Defect caught: an administrator cannot tell which message bounced or when,
  // blames the wrong one, or reads something other than what was sent; the
  // health page hides or misstates the bounce; private mail is read with no
  // record of who read it, or the permanent record keeps the address or the
  // text; or reading a message changes it or sends it again.
  it('is counted, found, read as it was sent, and its readings are on record', async () => {
    const { getStubSesAdapterForTests } = await import('../../src/adapters/sesAdapter');
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');

    await askAndAnswer(LOST);
    await askAndAnswer(ARRIVED);
    await operationsPlatformService.runEmailWorker();
    const provider = getStubSesAdapterForTests()!;
    // One reply each, and no other mail: the two that every share below is of.
    expect(provider.sentMessages.map((s) => s.to).sort()).toEqual([ARRIVED.email, LOST.email]);
    const handedOver = provider.sentMessages.find((s) => s.to === LOST.email)!;

    expect(hardBounces(await anna.visit('/admin/system-health'))).toEqual({ count: 0, percent: 0 });

    vi.setSystemTime(BOUNCED);
    await reportBounce(handedOver.messageId, LOST.email);

    // The second administrator goes from the dashboard to the figures. One
    // bounce of the two messages sent is half.
    vi.setSystemTime(OPENED);
    const health = await ben.visit(linkOn(await ben.visit('/admin'), HEALTH_LINK));
    expect(hardBounces(health)).toEqual({ count: 1, percent: 50 });

    const log = await ben.visit(linkOn(health, SENT_MAIL_LINK));
    const other = cardsHolding(log, `/members/${ARRIVED.slug}`);
    expect(other).toHaveLength(1);
    expect(other.join('')).toContain('<span class="badge">sent</span>');
    expect(other.join('')).not.toMatch(/bounced/i);

    const found = await lookUp(ben, log, LOST.email);
    expect(cardsHolding(found, '/open"')).toHaveLength(1);
    const [row] = cardsHolding(found, `/members/${LOST.slug}`);
    expect(row).toContain('<span class="badge">sent</span>');
    expect(row).toMatch(new RegExp(`<span class="badge">Bounced[^<]*${shown(BOUNCED)}</span>`));

    const before = [mailTo(LOST.email), mailTo(ARRIVED.email)];
    const [{ id: messageId }] = before;
    const open = `/admin/email-log/${messageId}/open`;
    const opened = await ben.submit(theForm(found, open), { reason: REASON });
    expect(messageText(opened)).toBe(handedOver.bodyText);
    expect(messageText(opened)).toContain(LOST.note);
    expect(messageText(opened)).not.toContain(ARRIVED.note);

    // Back on the listing he came from, he opens it again and gives no reason.
    vi.setSystemTime(OPENED_AGAIN);
    const back = await ben.visit(linkOn(opened, BACK_LINK));
    expect(cardsHolding(back, '/open"')).toHaveLength(1);
    expect(messageText(await ben.submit(theForm(back, open)))).toBe(handedOver.bodyText);

    // The first administrator reads who opened it, when and why.
    const audit = await anna.visit(linkOn(await anna.visit('/admin'), AUDIT_LINK));
    const readings = cardsHolding(audit, messageId).filter((c) => c.includes('href="/members/ben_reply"'));
    expect(readings).toHaveLength(2);
    const at = (ms: number) => readings.filter((c) => c.includes(shown(ms))).map((c) => c.includes(REASON));
    expect(at(OPENED), 'the opening with a reason').toEqual([true]);
    expect(at(OPENED_AGAIN), 'the opening without one').toEqual([false]);
    // Nor is a reason put in his mouth where he gave none.
    expect(theOnlyRow<{ reason_text: string | null }>(db, rowPin(
      'audit_entries', 'entity_id = ? AND occurred_at = ?', [messageId, new Date(OPENED_AGAIN).toISOString()],
    )).reason_text).toBeNull();
    const auditText = decode(audit.html);
    expect(auditText).not.toContain(LOST.email);
    for (const line of LOST.note.split('\n')) expect(auditText).not.toContain(line);
    // Not even the opening lines of the message, which come before the note.
    for (const line of handedOver.bodyText.split('\n').filter(Boolean)) expect(readings.join('')).not.toContain(line);

    // Reading it changed nothing and sent nothing, on the worker's next pass too.
    expect([mailTo(LOST.email), mailTo(ARRIVED.email)]).toEqual(before);
    await operationsPlatformService.runEmailWorker();
    expect(snapshotIds(db, rowPin('outbox_emails', '1 = 1')).size).toBe(2);
    expect(provider.sentMessages).toHaveLength(2);
  });
});
