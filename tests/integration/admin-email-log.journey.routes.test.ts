/**
 * Mail that never arrived, found and settled by one administrator and read by a
 * second (A_View_System_Health, A_View_Audit_Logs).
 *
 * A member asks for a password reset and the mail provider refuses the message.
 * An administrator goes from the dashboard to the message and records what they
 * did; that ends its claim on the dashboard, while the figures, the message's
 * own status and the audit trail still say what happened.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { MessageRejected } from '@aws-sdk/client-ses';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertSystemConfig } from '../fixtures/factories';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { isoHoursAgo } from '../fixtures/clock';
import { expectLoggedError } from '../setup-env';

const { dbPath } = setTestEnv('7622');

const REFUSED = { id: 'mail_refused', slug: 'mail_refused', email: 'refused@example.com' };
const REACHED = { id: 'mail_reached', slug: 'mail_reached', email: 'reached@example.com' };
const NOTE = 'Rang them; the address had a typing mistake.';

let db: BetterSqlite3.Database;
let visitor: () => Browser;
let anna: Browser;
let ben: Browser;

beforeAll(async () => {
  db = createTestDb(dbPath);
  for (const m of [REFUSED, REACHED]) {
    insertMember(db, { id: m.id, slug: m.slug, login_email: m.email });
  }
  const annaId = insertMember(db, { slug: 'anna_mail', display_name: 'Anna Mail', login_email: 'anna@example.com', is_admin: 1 });
  const benId = insertMember(db, { slug: 'ben_mail', display_name: 'Ben Mail', login_email: 'ben@example.com', is_admin: 1 });
  const app = (await importApp())();
  visitor = () => new Browser(app);
  anna = new Browser(app).signedInAs({ id: annaId }, 'admin');
  ben = new Browser(app).signedInAs({ id: benId }, 'admin');
});

afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const mailTo = (email: string) => theOnlyRow<{ id: string; status: string; body_text: string | null }>(
  db, rowPin('outbox_emails', 'recipient_email = ?', [email]));

async function askForReset(email: string): Promise<void> {
  const browser = visitor();
  const sent = await browser.submit(theForm(await browser.visit('/password/forgot'), '/password/forgot'), { email });
  expect(sent.status).toBe(200);
}

/** The secret in the message's link, whatever shape the link takes. */
function secretIn(body: string | null): string {
  const link = /https?:\/\/\S+/.exec(body ?? '')?.[0] ?? '';
  const secret = /[A-Za-z0-9_-]{20,}$/.exec(link)?.[0];
  expect(secret, 'the queued message carries a link ending in a token').toBeDefined();
  return secret!;
}

/** The dashboard's one coloured flag. */
const flagged = (page: Page): boolean => {
  expect(page.status).toBe(200);
  return page.html.includes('badge-warn');
};

/** The one address on a page that a pattern matches, however many times it is linked. */
function linkOn(page: Page, anchor: RegExp): string {
  const found = new Set([...page.html.matchAll(anchor)].map((m) => decode(m[1])));
  expect([...found], `links on ${page.path}`).toHaveLength(1);
  return [...found].join('');
}
// The health page writes the dead-lettered count as the link to those messages.
const ONE_DEAD_LETTERED = /<a href="([^"]*dead_letter[^"]*)"[^>]*>1<\/a>/g;

/** The cards on a page that hold this text. */
const cardsHolding = (page: Page, text: string): string[] =>
  page.html.split('<div class="card mb-2">').slice(1).filter((c) => c.includes(text));

describe('mail the provider refused', () => {
  // Defect caught: undelivered account mail goes unseen, or shows a live reset
  // token to whoever reads the log; a settled message keeps the dashboard
  // flagged until people ignore it, or drops out of the figures; or the record
  // of who settled it is missing, or carries the member's address for good.
  it('is flagged, found and settled, and still counted afterwards', async () => {
    const { getStubSesAdapterForTests } = await import('../../src/adapters/sesAdapter');
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');

    await askForReset(REACHED.email);
    expect(mailTo(REACHED.email).status).toBe('sent');
    expect(flagged(await anna.visit('/admin'))).toBe(false);

    // Sending is paused for a moment, so the message can be read as queued: its
    // body is erased once the provider has answered.
    insertSystemConfig(db, { config_key: 'email_outbox_paused', value_json: '1', created_at: isoHoursAgo(1) });
    await askForReset(REFUSED.email);
    const token = secretIn(mailTo(REFUSED.email).body_text);
    // While it waits, the live link is still stored; the log must not show it,
    // nor may the message when it is opened.
    const queued = await anna.visit('/admin/email-log');
    expect(cardsHolding(queued, `/members/${REFUSED.slug}`)).toHaveLength(1);
    expect(queued.html).not.toContain(token);
    const opened = await anna.submit(theForm(queued, `/admin/email-log/${mailTo(REFUSED.email).id}/open`));
    expect(opened.status).toBe(200);
    expect(opened.html).toContain('/password/reset/');
    expect(opened.html).not.toContain(token);
    insertSystemConfig(db, { config_key: 'email_outbox_paused', value_json: '0' });
    expectLoggedError('outbox dead-letter');
    getStubSesAdapterForTests()!.failNext(
      new MessageRejected({ message: 'Email address is not verified.', $metadata: {} }),
    );
    expect((await operationsPlatformService.runEmailWorker()).deadLettered).toBe(1);
    const messageId = mailTo(REFUSED.email).id;

    // The first administrator goes from the flag to the message.
    const dashboard = await anna.visit('/admin');
    expect(flagged(dashboard)).toBe(true);
    const health = await anna.visit(linkOn(dashboard, /<a href="(\/admin\/system-health)"/g));
    const log = await anna.visit(linkOn(health, ONE_DEAD_LETTERED));
    expect(cardsHolding(log, `/members/${REACHED.slug}`)).toHaveLength(0);
    const [message, ...rest] = cardsHolding(log, `/members/${REFUSED.slug}`);
    expect(rest).toEqual([]);
    expect(message).toContain('<span class="badge">dead letter</span>');
    expect(log.html).not.toContain(token);

    const forms = formsOn(message).filter((f) => f.action.endsWith('/review'));
    expect(forms, 'one review form').toHaveLength(1);
    const [review] = forms;
    expect(review.fields.find((f) => f.name === 'note')?.required).toBe(false);
    expect((await anna.submit(review, { note: NOTE })).status).toBe(200);

    // The second administrator meets a quiet dashboard and the same figures.
    const after = await ben.visit('/admin');
    expect(flagged(after)).toBe(false);
    const healthAfter = await ben.visit(linkOn(after, /<a href="(\/admin\/system-health)"/g));
    const logAfter = await ben.visit(linkOn(healthAfter, ONE_DEAD_LETTERED));
    const settled = cardsHolding(logAfter, `/members/${REFUSED.slug}`);
    expect(settled).toHaveLength(1);
    expect(settled.join('')).toContain('<span class="badge">dead letter</span>');
    expect(logAfter.html).not.toContain(token);

    const audit = await ben.visit('/admin/audit-log');
    // The opening and the review are each on record.
    expect(cardsHolding(audit, messageId)).toHaveLength(2);
    const entries = cardsHolding(audit, messageId).filter((c) => c.includes(NOTE));
    expect(entries).toHaveLength(1);
    for (const fact of ['href="/members/anna_mail"', NOTE, REFUSED.id]) expect(entries.join('')).toContain(fact);
    expect(audit.html).not.toContain(REFUSED.email);
  });
});
