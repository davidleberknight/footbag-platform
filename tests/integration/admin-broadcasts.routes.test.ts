/**
 * Composing a message to a mailing list, and the record of what was sent.
 *
 * Contract verified:
 *   - the compose form and the archive sit behind the admin gate
 *   - the compose form leads to a check page that shows the email as recipients
 *     get it and sends nothing; the send is refused until all three of its
 *     boxes are ticked, and going back to edit keeps the text
 *   - a send hands the audience to the one enqueue path: one outbox row per
 *     deliverable subscriber, carrying the bulk stream and the list's own
 *     from-address, and the composer enumerates nobody itself
 *   - the list's subject prefix is applied once, in front, and the archive
 *     records the subject that actually went out
 *   - a message to a list its members manage ends with the standing text on
 *     changing which emails they receive, one to any other list does not, and
 *     an administrator's message carries no sender name
 *   - the send, its archive row and its audit row land together
 *   - resubmitting the same rendered form sends once: the send token is the
 *     idempotency key, so the second submission collapses onto the first and
 *     writes no second archive row
 *   - an archived list and a group-backed list are both refused before anything
 *     is enqueued, with a message rather than a failure from the resolver
 *   - a list with no deliverable subscriber sends nothing and records nothing
 *   - the archive names no recipient
 *   - each send names its sender, and an event's participant email its event
 *   - an entry counts its own copies sent, bounced and held back, while the
 *     per-recipient copies are kept, and says so once they are not
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMailingList,
  insertMailingListSubscription,
  insertEmailArchive,
  insertOutboxEmail,
  insertSesEvent,
  insertMemberAnnouncement,
  insertWorkQueueItem,
  insertEvent,
  insertEventOrganizer,
  insertRegistration,
  createMemberAtTier,
  completeOnboarding,
  createTestSessionJwt,
} from '../fixtures/factories';
import { isoDaysAgo, isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('3094');

const ADMIN_ID  = 'bc_admin_001';
const SUB_ONE   = 'bc_sub_001';
const SUB_TWO   = 'bc_sub_002';
const BOUNCED   = 'bc_bounced_001';

const SEEDED_LISTS = [
  'admin-alerts', 'all-members', 'newsletter', 'board-announcements',
  'event-notifications', 'technical-updates', 'active-player-reminders',
];

// Typed text carrying every class the write-time cleaner removes or repairs: a
// tag, a C1 control character, a decomposed accent, and (multi-line) CRLF
// paragraph breaks with four blank lines between them.
const DIRTY_SINGLE_LINE = 'Spring <b>news</b>\u009b Café\r\nopen';
const CLEAN_SINGLE_LINE = 'Spring news Café open';
const DIRTY_MULTI_LINE = 'First <i>para</i>\u009b Café\r\n\r\n\r\n\r\n\r\nSecond para';
const CLEAN_MULTI_LINE = 'First <i>para</i> Café\n\nSecond para';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: SUB_ONE })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface OutboxRow {
  recipient_email: string;
  recipient_member_id: string | null;
  mailing_list_id: string | null;
  subject: string;
  body_text: string | null;
  stream: string;
  from_identity: string | null;
}

function outboxRows(): OutboxRow[] {
  return withDb((db) => db.prepare(`
    SELECT recipient_email, recipient_member_id, mailing_list_id, subject, body_text,
           stream, from_identity
    FROM outbox_emails ORDER BY recipient_email
  `).all() as OutboxRow[]);
}

interface ArchiveRow {
  id: string;
  archive_type: string;
  mailing_list_id: string | null;
  sender_member_id: string | null;
  from_identity: string | null;
  subject: string;
  body_text: string;
  recipient_count: number;
}

function archiveRows(): ArchiveRow[] {
  return withDb((db) => db.prepare(`
    SELECT id, archive_type, mailing_list_id, sender_member_id, from_identity,
           subject, body_text, recipient_count
    FROM email_archives ORDER BY sent_at, id
  `).all() as ArchiveRow[]);
}

/** The audit ledger is append-only and survives every case, so a count is only
 *  meaningful when it is scoped to the list the case sent to. */
function sendAuditCount(slug: string): number {
  return withDb((db) => (db.prepare(
    `SELECT COUNT(*) AS c FROM audit_entries
     WHERE action_type = 'mailing_list.broadcast_sent' AND entity_id = ?`,
  ).get(slug) as { c: number }).c);
}

/** The text a message to a list its members manage ends with. */
function footerOf(listName: string): string {
  return `\n\n--\nYou received this because you subscribe to ${listName}. To change which emails you receive, log in to footbag.org and open Email Preferences from your profile.`;
}

/** The check page's three boxes, all ticked. */
const CHECKED = { checkedAudience: '1', checkedText: '1', checkedDetails: '1' };

/** The send token the rendered compose form carries. */
function tokenFrom(html: string): string {
  const m = html.match(/name="sendToken" value="([^"]+)"/);
  if (!m) throw new Error('compose form carried no send token');
  return m[1]!;
}

/** A list with two deliverable subscribers and one whose address bounced. */
function seedListWithSubscribers(slug: string, overrides: Record<string, unknown> = {}): void {
  withDb((db) => {
    insertMailingList(db, { slug, name: slug, ...overrides });
    insertMailingListSubscription(db, { member_id: SUB_ONE, list_slug: slug, status: 'subscribed' });
    insertMailingListSubscription(db, { member_id: SUB_TWO, list_slug: slug, status: 'subscribed' });
    insertMailingListSubscription(db, { member_id: BOUNCED, list_slug: slug, status: 'bounced' });
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'bc_admin', login_email: 'bc-admin@example.com', is_admin: 1 });
  insertMember(db, { id: SUB_ONE,  slug: 'bc_sub_one', login_email: 'bc-one@example.com' });
  insertMember(db, { id: SUB_TWO,  slug: 'bc_sub_two', login_email: 'bc-two@example.com' });
  insertMember(db, { id: BOUNCED,  slug: 'bc_bounced', login_email: 'bc-bounced@example.com' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    db.prepare('DELETE FROM outbox_emails').run();
    db.prepare('DELETE FROM member_announcements').run();
    db.prepare('DELETE FROM email_archives').run();
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    db.prepare(
      `DELETE FROM mailing_lists WHERE slug NOT IN (${SEEDED_LISTS.map(() => '?').join(',')})`,
    ).run(...SEEDED_LISTS);
  });
});

describe('the admin gate on the compose and archive surfaces', () => {
  it('sends an unauthenticated visitor to sign in', async () => {
    const res = await request(createApp()).get('/admin/broadcasts');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('refuses a signed-in non-admin', async () => {
    const res = await request(createApp()).get('/admin/broadcasts').set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });
});

describe('the compose form', () => {
  it('states the list, its sender and how many are subscribed', async () => {
    seedListWithSubscribers('news-list', { name: 'News List', from_identity: 'news@footbag.org' });

    const res = await request(createApp())
      .get('/admin/mailing-lists/news-list/compose').set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('News List');
    expect(res.text).toContain('news@footbag.org');
    expect(res.text).toMatch(/2 members are subscribed/);
  });

  it('warns when the list has nobody on it', async () => {
    withDb((db) => insertMailingList(db, { slug: 'nobody-list', name: 'Nobody List' }));

    const res = await request(createApp())
      .get('/admin/mailing-lists/nobody-list/compose').set('Cookie', adminCookie());

    expect(res.text).toMatch(/Nobody is subscribed/);
  });

  it('says where the subject prefix will appear', async () => {
    withDb((db) => insertMailingList(db, { slug: 'prefixed', name: 'Prefixed', subject_prefix: 'IFPA' }));

    const res = await request(createApp())
      .get('/admin/mailing-lists/prefixed/compose').set('Cookie', adminCookie());

    expect(res.text).toContain('[IFPA]');
  });

  it('404s an unknown list', async () => {
    const res = await request(createApp())
      .get('/admin/mailing-lists/no-such-list/compose').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });
});

/** The values a form on the page would post, read from its hidden inputs. */
function hiddenFieldsOf(html: string, action: string): Record<string, string> {
  const form = html.split('<form').find((f) => f.includes(`action="${action}"`));
  if (!form) throw new Error(`no form posts to ${action}`);
  const decode = (s: string) => s
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const fields: Record<string, string> = {};
  for (const m of form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
    fields[m[1]!] = decode(m[2]!);
  }
  return fields;
}

describe('checking the email before it is sent', () => {
  const compose = (slug: string, fields: Record<string, string>, step = '') => request(createApp())
    .post(`/admin/mailing-lists/${slug}/compose${step}`)
    .set('Cookie', adminCookie()).type('form').send(fields);

  function nothingSent(slug: string): void {
    expect(outboxRows()).toHaveLength(0);
    expect(archiveRows()).toHaveLength(0);
    expect(sendAuditCount(slug)).toBe(0);
  }

  // Defect caught: pressing the compose button still mails the whole list with
  // nothing shown back, or the check page shows something other than what
  // recipients get (no prefix, no footer, lines run together, a count that
  // includes a subscriber the send leaves out).
  it('shows the email as recipients will get it, and sends nothing', async () => {
    seedListWithSubscribers('check-list', {
      name: 'Check List', from_identity: 'news@footbag.org', subject_prefix: 'IFPA',
    });
    // Subscribed, but the send leaves out an address nobody has verified.
    withDb((db) => {
      insertMember(db, {
        id: 'bc_unverified', slug: 'bc_unverified', login_email: 'bc-unverified@example.com', email_verified_at: null,
      });
      insertMailingListSubscription(db, { member_id: 'bc_unverified', list_slug: 'check-list', status: 'subscribed' });
    });

    const res = await compose('check-list', {
      subject: 'Spring news', bodyText: 'Friday: warm-up\nSaturday: finals <script>', sendToken: 'tok-check',
    });

    expect(res.status).toBe(200);
    expect(res.text).toContain('Check List');
    expect(res.text).toContain('news@footbag.org');
    expect(res.text).toContain('<dd>[IFPA] Spring news</dd>');
    expect(res.text).toContain('Friday: warm-up\nSaturday: finals &lt;script&gt;');
    expect(res.text).toContain('You received this because you subscribe to Check List.');
    expect(res.text).toMatch(/data-recipient-count>2</);
    for (const box of Object.keys(CHECKED)) {
      expect(res.text, box).toMatch(new RegExp(`type="checkbox" name="${box}" value="1"`));
    }
    nothingSent('check-list');
  });

  // Defect caught: an unticked box is only a browser hint, so a send goes out
  // to everyone with the email unread.
  it('refuses the send until every box is ticked, keeping the ticks, then sends the page as rendered', async () => {
    seedListWithSubscribers('tick-list', { name: 'Tick List' });
    const action = '/admin/mailing-lists/tick-list/compose/send';
    const page = await compose('tick-list', {
      subject: 'Tick "it"', bodyText: 'Line one\nLine two & more', sendToken: 'tok-tick',
    });
    const fields = hiddenFieldsOf(page.text, action);

    expect((await compose('tick-list', fields, '/send')).status).toBe(422);
    for (const missing of Object.keys(CHECKED)) {
      const ticks: Record<string, string> = { ...CHECKED };
      delete ticks[missing];
      const refused = await compose('tick-list', { ...fields, ...ticks }, '/send');
      expect(refused.status, missing).toBe(422);
      expect(refused.text, missing).toContain('Tick every box to confirm');
      for (const box of Object.keys(CHECKED)) {
        const checked = new RegExp(`name="${box}" value="1"[^>]* checked`).test(refused.text);
        expect(checked, `${box} with ${missing} missing`).toBe(box !== missing);
      }
    }
    nothingSent('tick-list');

    const sent = await compose('tick-list', { ...fields, ...CHECKED }, '/send');
    expect(sent.status).toBe(303);
    expect(outboxRows().map((r) => [r.subject, r.body_text])).toEqual(
      [1, 2].map(() => ['Tick "it"', `Line one\nLine two & more${footerOf('Tick List')}`]),
    );
    expect(archiveRows()).toHaveLength(1);
  });

  // Defect caught: spotting a mistake on the check page costs the administrator
  // the whole message, or the corrected one is refused as already sent.
  it('goes back to the compose form with the text and token kept, and sends nothing', async () => {
    seedListWithSubscribers('edit-list', { name: 'Edit List' });
    const page = await compose('edit-list', { subject: 'Wrnog', bodyText: 'Kept text', sendToken: 'tok-edit' });
    const back = await compose(
      'edit-list', hiddenFieldsOf(page.text, '/admin/mailing-lists/edit-list/compose/edit'), '/edit',
    );

    expect(back.status).toBe(200);
    expect(back.text).toContain('value="Wrnog"');
    expect(back.text).toContain('>Kept text</textarea>');
    expect(tokenFrom(back.text)).toBe('tok-edit');
    nothingSent('edit-list');
  });

  // Defect caught: text whose cleaning exposes something more to clean is cleaned
  // again on the way out, so members get other words than the ones ticked off.
  it('sends the very words the page showed, whatever the typed text cleans to', async () => {
    seedListWithSubscribers('same-list', { name: 'Same List' });
    const page = await compose('same-list', {
      subject: 'Rock &am&lt;p; roll', bodyText: 'Doors open at nine', sendToken: 'tok-same',
    });
    expect(page.status).toBe(200);
    const shown = (html: string, pattern: RegExp) => html.match(pattern)![1]!
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const subject = shown(page.text, /<dt>Subject<\/dt><dd>([^<]*)<\/dd>/);
    const message = shown(page.text, /<pre class="broadcast-body">([^<]*)<\/pre>/);

    const fields = hiddenFieldsOf(page.text, '/admin/mailing-lists/same-list/compose/send');
    expect((await compose('same-list', { ...fields, ...CHECKED }, '/send')).status).toBe(303);
    expect(outboxRows().map((r) => [r.subject, r.body_text])).toEqual([1, 2].map(() => [subject, message]));
  });

  // Defect caught: a form that already sent one email offers another to
  // proofread and tick off, and only then says it cannot go out.
  it('refuses a changed email on a form already sent, before it is proofread', async () => {
    seedListWithSubscribers('spent-list', { name: 'Spent List' });
    const first = { subject: 'First', bodyText: 'As sent', sendToken: 'tok-spent' };
    expect((await compose('spent-list', { ...first, ...CHECKED }, '/send')).status).toBe(303);

    const changed = await compose('spent-list', { ...first, bodyText: 'Changed afterwards' });
    expect(changed.status).toBe(422);
    expect(changed.text).toContain('>Changed afterwards</textarea>');
    expect((await compose('spent-list', first)).status).toBe(200);
    expect(outboxRows()).toHaveLength(2);

    // The form as it came back is a way forward: checked again, it is a new email.
    const again = await compose('spent-list', {
      subject: 'First', bodyText: 'Changed afterwards', sendToken: tokenFrom(changed.text),
    });
    expect(again.status).toBe(200);
    const fields = hiddenFieldsOf(again.text, '/admin/mailing-lists/spent-list/compose/send');
    expect((await compose('spent-list', { ...fields, ...CHECKED }, '/send')).status).toBe(303);
    expect(outboxRows()).toHaveLength(4);
  });

  // Defect caught: the administrator reads and ticks off an email that can
  // reach nobody, or one with no subject.
  it('stays on the compose form when the email could not be sent', async () => {
    withDb((db) => insertMailingList(db, { slug: 'void-list', name: 'Void List' }));
    seedListWithSubscribers('blank-list', { name: 'Blank List' });
    seedListWithSubscribers('gone-list', { name: 'Gone List', status: 'archived' });

    for (const [slug, subject] of [['void-list', 'Hello'], ['blank-list', ''], ['gone-list', 'Hello']]) {
      const res = await compose(slug!, { subject: subject!, bodyText: 'Kept text', sendToken: `tok-${slug}` });
      expect(res.status, slug).toBe(422);
      expect(res.text, slug).toContain('>Kept text</textarea>');
      expect(res.text, slug).toContain('role="alert"');
      nothingSent(slug!);
    }
    expect((await compose('no-such-list', { subject: 'a', bodyText: 'b', sendToken: 't' })).status).toBe(404);
    expect((await compose('no-such-list', { subject: 'a', bodyText: 'b', sendToken: 't' }, '/edit')).status).toBe(404);
  });

  // The form states 20,000 characters, and a browser sends each Japanese one as
  // nine bytes, so these posts are about 180 KB.
  // Defect caught: a message within the stated length is refused on a bare page
  // because of the script it is written in, and the administrator loses it.
  it('takes a message of the full stated length in a script that posts nine bytes a character', async () => {
    seedListWithSubscribers('long-list', { name: 'Long List' });
    const bodyText = 'あ'.repeat(20_000);

    const res = await compose('long-list', { subject: '大会', bodyText, sendToken: 'tok-long' });

    expect(res.status).toBe(200);
    expect(hiddenFieldsOf(res.text, '/admin/mailing-lists/long-list/compose/send').bodyText === bodyText).toBe(true);
    nothingSent('long-list');
  });

  // Defect caught: a message one character too long costs the administrator the
  // whole text, with nothing saying which field to shorten.
  it('refuses one character more on the form itself, with the text kept', async () => {
    seedListWithSubscribers('over-list', { name: 'Over List' });
    const bodyText = 'あ'.repeat(20_001);

    const res = await compose('over-list', { subject: '大会', bodyText, sendToken: 'tok-over' });

    expect(res.status).toBe(422);
    expect(res.text).toContain('Message: at most 20000 characters.');
    expect(res.text.includes(`>${bodyText}</textarea>`)).toBe(true);
    nothingSent('over-list');
  });
});

describe('sending to a list', () => {
  it('queues one message per deliverable subscriber and records the send', async () => {
    seedListWithSubscribers('send-list', { name: 'Send List', from_identity: 'news@footbag.org' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/send-list/compose').set('Cookie', adminCookie());

    const res = await request(createApp())
      .post('/admin/mailing-lists/send-list/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Spring news', bodyText: 'The season opens.', sendToken: tokenFrom(form.text) });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/send-list');
    expect(flashValueOf(res)).toBe('mailing_list_result:sent:2');

    // Defect caught: the sender is told only that "the message was queued" and
    // never how many copies went out, so a send that reached a fraction of the
    // list reads the same as one that reached everyone. The bounced subscriber
    // is not counted among those queued.
    const page = await request(createApp())
      .get(res.headers.location).set('Cookie', `${adminCookie()}; ${flashCookieOf(res)}`);
    expect(page.text).toMatch(
      /class="form-success-banner" role="status">Message queued for 2 subscribers\. Anyone whose address cannot take mail was left out\./,
    );

    // The bounced subscriber is left out: the audience resolver applies the
    // deliverability filter, and the composer never enumerates anyone itself.
    const rows = outboxRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.recipient_member_id).sort()).toEqual([SUB_ONE, SUB_TWO]);
    expect(rows[0]!.mailing_list_id).toBe('send-list');
    expect(rows[0]!.from_identity).toBe('news@footbag.org');
    expect(rows[0]!.body_text).toBe(`The season opens.${footerOf('Send List')}`);

    const archives = archiveRows();
    expect(archives).toHaveLength(1);
    expect(archives[0]!.body_text).toBe(`The season opens.${footerOf('Send List')}`);
    expect(archives[0]!.archive_type).toBe('mailing_list');
    expect(archives[0]!.mailing_list_id).toBe('send-list');
    expect(archives[0]!.sender_member_id).toBe(ADMIN_ID);
    expect(archives[0]!.subject).toBe('Spring news');
    expect(archives[0]!.recipient_count).toBe(2);
    expect(sendAuditCount('send-list')).toBe(1);
  });

  // Defect caught: an alert to administrators tells them to change it in Email
  // Preferences, where a list members cannot manage is not offered.
  it('adds nothing to a message to a list members cannot manage', async () => {
    seedListWithSubscribers('alert-list', { name: 'Alert List', is_member_manageable: 0 });
    const form = await request(createApp())
      .get('/admin/mailing-lists/alert-list/compose').set('Cookie', adminCookie());

    await request(createApp())
      .post('/admin/mailing-lists/alert-list/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject: 'Alert', bodyText: 'Look at the queue.', sendToken: tokenFrom(form.text) });

    expect(outboxRows().map((r) => r.body_text)).toEqual(['Look at the queue.', 'Look at the queue.']);
    expect(archiveRows().map((r) => r.body_text)).toEqual(['Look at the queue.']);
  });

  // Defect caught: an administrator's own message to the announcements list is
  // shown to subscribers as one member's, rather than as IFPA's.
  it('names nobody in the sender of an administrator\'s message to the announcements list', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'announce', name: 'Announcements', from_identity: 'announce@footbag.org' });
      insertMailingListSubscription(db, { member_id: SUB_ONE, list_slug: 'announce', status: 'subscribed' });
    });
    const form = await request(createApp())
      .get('/admin/mailing-lists/announce/compose').set('Cookie', adminCookie());

    const res = await request(createApp())
      .post('/admin/mailing-lists/announce/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject: 'From IFPA', bodyText: 'Body', sendToken: tokenFrom(form.text) });

    expect(res.status).toBe(303);
    expect(outboxRows().map((r) => r.from_identity)).toEqual(['announce@footbag.org']);
  });

  it('charges the send to the bulk stream on a list members may leave', async () => {
    seedListWithSubscribers('bulk-list', { name: 'Bulk List', is_member_manageable: 1 });
    const form = await request(createApp())
      .get('/admin/mailing-lists/bulk-list/compose').set('Cookie', adminCookie());

    await request(createApp())
      .post('/admin/mailing-lists/bulk-list/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Bulk', bodyText: 'Body', sendToken: tokenFrom(form.text) });

    expect(outboxRows()[0]!.stream).toBe('bulk');
  });

  it('puts the list\'s prefix in front of the subject that goes out and is recorded', async () => {
    seedListWithSubscribers('pref-send', { name: 'Pref Send', subject_prefix: 'IFPA' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/pref-send/compose').set('Cookie', adminCookie());

    await request(createApp())
      .post('/admin/mailing-lists/pref-send/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Board notes', bodyText: 'Body', sendToken: tokenFrom(form.text) });

    expect(outboxRows()[0]!.subject).toBe('[IFPA] Board notes');
    expect(archiveRows()[0]!.subject).toBe('[IFPA] Board notes');
  });

  it('sends once when the same form is submitted twice', async () => {
    seedListWithSubscribers('twice-list', { name: 'Twice List' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/twice-list/compose').set('Cookie', adminCookie());
    const token = tokenFrom(form.text);
    const body = { ...CHECKED, subject: 'Once only', bodyText: 'Body', sendToken: token };

    const first = await request(createApp())
      .post('/admin/mailing-lists/twice-list/compose/send')
      .set('Cookie', adminCookie()).type('form').send(body);
    const second = await request(createApp())
      .post('/admin/mailing-lists/twice-list/compose/send')
      .set('Cookie', adminCookie()).type('form').send(body);

    expect(second.headers.location).toBe(first.headers.location);
    expect(second.headers.location).toBe('/admin/mailing-lists/twice-list');
    expect(flashValueOf(first)).toBe('mailing_list_result:sent:2');
    expect(flashValueOf(second)).toBe('mailing_list_result:sent');
    expect(outboxRows()).toHaveLength(2);
    expect(archiveRows()).toHaveLength(1);
    expect(sendAuditCount('twice-list')).toBe(1);

    // Defect caught: the repeat claims a fresh count of copies queued when it
    // queued none; it reports the first send's success in plain words instead.
    const page = await request(createApp())
      .get(second.headers.location).set('Cookie', `${adminCookie()}; ${flashCookieOf(second)}`);
    expect(page.text).toMatch(/class="form-success-banner" role="status">Message queued for the list\./);
  });

  // Defect caught: a send flash that does not parse (a cookie from an older
  // deploy, a truncated value) leaves the sender with no word that the send
  // happened at all.
  it('falls back to the plain send notice when the send count does not parse', async () => {
    withDb((db) => insertMailingList(db, { slug: 'fallback-list', name: 'Fallback List' }));
    const { mailingListService } = await import('../../src/services/mailingListService');

    const vm = mailingListService.getMailingListDetailPage('fallback-list', { notice: 'sent:not-a-number' });

    expect(vm!.content.savedNotice).toBe(
      'Message queued for the list. It goes out in paced batches, and it is recorded under Broadcasts.',
    );
    expect(vm!.content.savedNoticeTone).toBe('ok');
  });

  // Defect caught: an administrator edits a sent message and submits the same
  // form again; the edit is reported as already sent while nothing went out.
  it('refuses the same form resubmitted with an edited message, and sends nothing more', async () => {
    seedListWithSubscribers('edited-list', { name: 'Edited List' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/edited-list/compose').set('Cookie', adminCookie());
    const token = tokenFrom(form.text);
    const post = (bodyText: string) => request(createApp())
      .post('/admin/mailing-lists/edited-list/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject: 'Edited', bodyText, sendToken: token });

    expect((await post('Before the edit')).status).toBe(303);
    const edited = await post('After the edit');
    expect(edited.status).toBe(422);
    expect(edited.text).toContain('This announcement was already sent, so your changes were not sent.');
    expect(outboxRows()).toHaveLength(2);
    expect(archiveRows()).toHaveLength(1);
    expect(sendAuditCount('edited-list')).toBe(1);
  });

  // Defect caught: a control character, stacked blank lines or a decomposed
  // accent go out to every subscriber and into the archive as typed, or words
  // the administrator typed in angle brackets are dropped from the message.
  it('queues and archives the subject and message cleaned', async () => {
    seedListWithSubscribers('clean-list', { name: 'Clean List' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/clean-list/compose').set('Cookie', adminCookie());

    const res = await request(createApp())
      .post('/admin/mailing-lists/clean-list/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: DIRTY_SINGLE_LINE, bodyText: DIRTY_MULTI_LINE, sendToken: tokenFrom(form.text) });

    expect(res.status).toBe(303);
    const rows = outboxRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.subject, row.recipient_email).toBe(CLEAN_SINGLE_LINE);
      expect(row.body_text, row.recipient_email).toBe(`${CLEAN_MULTI_LINE}${footerOf('Clean List')}`);
    }
    const archives = archiveRows();
    expect(archives).toHaveLength(1);
    expect(archives[0]!.subject).toBe(CLEAN_SINGLE_LINE);
    expect(archives[0]!.body_text).toBe(`${CLEAN_MULTI_LINE}${footerOf('Clean List')}`);
  });

  // Defect caught: a subject of markup alone, or a message of blank lines alone,
  // passes the required check on its raw length and mails the list an empty
  // subject or body.
  it('refuses a subject that is only markup or a message that is only blank lines, and queues nothing', async () => {
    seedListWithSubscribers('markup-list', { name: 'Markup List' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/markup-list/compose').set('Cookie', adminCookie());
    const token = tokenFrom(form.text);
    const post = (subject: string, bodyText: string) => request(createApp())
      .post('/admin/mailing-lists/markup-list/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject, bodyText, sendToken: token });

    const noSubject = await post('<b> </b>', 'Body');
    expect(noSubject.status).toBe(422);
    expect(noSubject.text).toMatch(/Subject: required/);
    const noBody = await post('Subject', ' \t\r\n\r\n \u009b');
    expect(noBody.status).toBe(422);
    expect(noBody.text).toMatch(/Message: required/);
    expect(outboxRows()).toHaveLength(0);
    expect(archiveRows()).toHaveLength(0);
    expect(sendAuditCount('markup-list')).toBe(0);
  });

  // Defect caught: text that arrived with broken encoding (the replacement
  // character the body parser leaves for invalid bytes) is refused with a
  // misleading "required" message, so the administrator cannot tell what to fix.
  it('refuses a subject or message with broken encoding, naming the encoding, and queues nothing', async () => {
    seedListWithSubscribers('encoding-list', { name: 'Encoding List' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/encoding-list/compose').set('Cookie', adminCookie());
    const token = tokenFrom(form.text);
    const post = (subject: string, bodyText: string) => request(createApp())
      .post('/admin/mailing-lists/encoding-list/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject, bodyText, sendToken: token });

    for (const [subject, bodyText] of [['Bad � subject', 'Body'], ['Subject', 'Bad � body']]) {
      const res = await post(subject!, bodyText!);
      expect(res.status, `${subject} / ${bodyText}`).toBe(422);
      expect(res.text).toContain('could not be read');
    }
    expect(outboxRows()).toHaveLength(0);
    expect(archiveRows()).toHaveLength(0);
  });

  // Defect caught: the send fingerprint is taken over the raw text, so a
  // re-post that differs only in what the cleaner removes is refused as an
  // edited message, telling the administrator their send was not sent.
  it('recognises a re-post whose text cleans to the same words as the same send', async () => {
    seedListWithSubscribers('reclean-list', { name: 'Reclean List' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/reclean-list/compose').set('Cookie', adminCookie());
    const token = tokenFrom(form.text);
    const post = (subject: string, bodyText: string) => request(createApp())
      .post('/admin/mailing-lists/reclean-list/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject, bodyText, sendToken: token });

    const first = await post(DIRTY_SINGLE_LINE, DIRTY_MULTI_LINE);
    expect(first.status).toBe(303);
    const second = await post(
      DIRTY_SINGLE_LINE.replace('<b>', '<em>'),
      DIRTY_MULTI_LINE.replace('\r\n\r\n\r\n\r\n\r\n', '\n\n\n'),
    );
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(flashValueOf(second)).toBe('mailing_list_result:sent');
    expect(outboxRows()).toHaveLength(2);
    expect(archiveRows()).toHaveLength(1);
    expect(sendAuditCount('reclean-list')).toBe(1);
  });

  it('sends nothing and records nothing when the list resolves to nobody', async () => {
    withDb((db) => insertMailingList(db, { slug: 'empty-send', name: 'Empty Send' }));
    const form = await request(createApp())
      .get('/admin/mailing-lists/empty-send/compose').set('Cookie', adminCookie());

    const res = await request(createApp())
      .post('/admin/mailing-lists/empty-send/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Into the void', bodyText: 'Body', sendToken: tokenFrom(form.text) });

    expect(res.headers.location).toBe('/admin/mailing-lists/empty-send');
    expect(flashValueOf(res)).toBe('mailing_list_result:no_recipients');
    expect(outboxRows()).toHaveLength(0);
    expect(archiveRows()).toHaveLength(0);
    expect(sendAuditCount('empty-send')).toBe(0);
  });

  it('re-renders the form with the text and the same token when the subject is missing', async () => {
    seedListWithSubscribers('needs-subject', { name: 'Needs Subject' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/needs-subject/compose').set('Cookie', adminCookie());
    const token = tokenFrom(form.text);

    const res = await request(createApp())
      .post('/admin/mailing-lists/needs-subject/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: '', bodyText: 'Kept across the failure', sendToken: token });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/Subject: required/);
    expect(res.text).toContain('Kept across the failure');
    expect(tokenFrom(res.text)).toBe(token);
    expect(outboxRows()).toHaveLength(0);
  });

  it('refuses a send with no message', async () => {
    seedListWithSubscribers('needs-body', { name: 'Needs Body' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/needs-body/compose').set('Cookie', adminCookie());

    const res = await request(createApp())
      .post('/admin/mailing-lists/needs-body/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'No body', bodyText: '   ', sendToken: tokenFrom(form.text) });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/Message: required/);
    expect(outboxRows()).toHaveLength(0);
  });

  it('refuses a send carrying no token, which would mail the list twice on a retry', async () => {
    seedListWithSubscribers('no-token', { name: 'No Token' });

    const res = await request(createApp())
      .post('/admin/mailing-lists/no-token/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Untokened', bodyText: 'Body' });

    expect(res.status).toBe(422);
    expect(outboxRows()).toHaveLength(0);
  });

  it('refuses to send to an archived list', async () => {
    seedListWithSubscribers('closed-list', { name: 'Closed List', status: 'archived' });

    const res = await request(createApp())
      .post('/admin/mailing-lists/closed-list/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Too late', bodyText: 'Body', sendToken: 'tok-archived' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/archived/);
    expect(outboxRows()).toHaveLength(0);
  });

  it('refuses to send to a group-backed list rather than failing in the resolver', async () => {
    withDb((db) => insertMailingList(db, {
      slug: 'committee-send', name: 'Committee Send',
      recipient_source: 'group', source_group_id: 'group_1',
    }));

    const res = await request(createApp())
      .post('/admin/mailing-lists/committee-send/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'To the group', bodyText: 'Body', sendToken: 'tok-group' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/group roster/);
    expect(outboxRows()).toHaveLength(0);
  });

  it('404s an unknown list', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/no-such-list/compose/send')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ ...CHECKED, subject: 'Nowhere', bodyText: 'Body', sendToken: 'tok-missing' });
    expect(res.status).toBe(404);
  });

  it('offers no compose control on an archived list', async () => {
    withDb((db) => insertMailingList(db, { slug: 'shut-list', name: 'Shut List', status: 'archived' }));

    const res = await request(createApp())
      .get('/admin/mailing-lists/shut-list').set('Cookie', adminCookie());

    expect(res.text).not.toContain('Compose a Message');
  });
});

describe('the broadcast archive', () => {
  // Defect caught: the archive stops at a fixed count of the newest sends and
  // everything older can no longer be reached from any page.
  it('pages the whole history, newest first, so the oldest send is still reachable', async () => {
    const now = Date.now();
    withDb((db) => {
      const seed = db.transaction(() => {
        for (let i = 0; i < 101; i += 1) {
          insertEmailArchive(db, {
            subject: `Paged send ${String(i).padStart(3, '0')}`,
            sent_at: new Date(now - (i + 1) * 3_600_000).toISOString(),
          });
        }
      });
      seed();
    });
    const first = await request(createApp()).get('/admin/broadcasts').set('Cookie', adminCookie());
    expect(first.text).toContain('Paged send 000');
    expect(first.text).not.toContain('Paged send 100');
    expect(first.text.replace(/&#x3D;/g, '=')).toContain('href="/admin/broadcasts?page=2"');

    const second = await request(createApp()).get('/admin/broadcasts?page=2').set('Cookie', adminCookie());
    expect(second.text).toContain('Paged send 100');
  });

  it('lists a send and links to it, naming no recipient', async () => {
    seedListWithSubscribers('archived-send', { name: 'Archived Send' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/archived-send/compose').set('Cookie', adminCookie());
    await request(createApp())
      .post('/admin/mailing-lists/archived-send/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject: 'Listed subject', bodyText: 'Body', sendToken: tokenFrom(form.text) });

    const res = await request(createApp()).get('/admin/broadcasts').set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('Listed subject');
    expect(res.text).toContain('Archived Send');
    expect(res.text).not.toContain('bc-one@example.com');
    expect(res.text).not.toContain('bc-two@example.com');
  });

  it('shows the message exactly as it was sent', async () => {
    seedListWithSubscribers('detail-send', { name: 'Detail Send' });
    const form = await request(createApp())
      .get('/admin/mailing-lists/detail-send/compose').set('Cookie', adminCookie());
    await request(createApp())
      .post('/admin/mailing-lists/detail-send/compose/send')
      .set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject: 'Detail subject', bodyText: 'First line.\nSecond line.', sendToken: tokenFrom(form.text) });

    const id = archiveRows()[0]!.id;
    const res = await request(createApp()).get(`/admin/broadcasts/${id}`).set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('Detail subject');
    expect(res.text).toContain('First line.\nSecond line.');
    expect(res.text).not.toContain('bc-one@example.com');
  });

  it('says so when nothing has been sent', async () => {
    const res = await request(createApp()).get('/admin/broadcasts').set('Cookie', adminCookie());
    expect(res.text).toMatch(/Nothing has been sent yet/);
  });

  it('404s an unknown send', async () => {
    const res = await request(createApp()).get('/admin/broadcasts/no-such-id').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });
});

describe('who sent a message, for which event, and how delivery went', () => {
  const AUTHOR    = 'bc_author_001';
  const ORGANIZER = 'bc_organizer_001';
  const READER    = 'bc_reader_001';
  const KEEN      = 'bc_keen_001';
  const GONE      = 'bc_gone_001';
  const GONE_TOO  = 'bc_gone_002';

  beforeAll(() => {
    withDb((db) => {
      for (const [id, name] of [[AUTHOR, 'Annie Author'], [ORGANIZER, 'Olive Organizer']] as const) {
        createMemberAtTier(db, {
          id, slug: id, tier: 'tier2',
          memberOverrides: { display_name: name, real_name: name, login_email: `${id}@example.com` },
        });
        completeOnboarding(db, id);
      }
      for (const id of [READER, KEEN, GONE, GONE_TOO]) {
        insertMember(db, { id, slug: id, login_email: `${id}@example.com` });
      }
    });
  });

  /** The entry's label and value pairs, in the order the page shows them. */
  async function detailRows(id: string): Promise<string[][]> {
    const res = await request(createApp()).get(`/admin/broadcasts/${id}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    return [...res.text.matchAll(/<tr><th>([^<]*)<\/th><td[^>]*>([^<]*)<\/td><\/tr>/g)].map((m) => [m[1]!, m[2]!]);
  }

  async function detailValue(id: string, label: string): Promise<string | undefined> {
    return (await detailRows(id)).find(([l]) => l === label)?.[1];
  }

  /** The cells of one send's row on the list, the subject's link text first. */
  async function listCells(subject: string): Promise<string[]> {
    const res = await request(createApp()).get('/admin/broadcasts').set('Cookie', adminCookie());
    const row = [...res.text.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]!).find((r) => r.includes(`>${subject}</a>`));
    if (!row) throw new Error(`no row for ${subject}`);
    return [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, '').trim());
  }

  function archiveOf(subject: string): { id: string; send_key: string | null } {
    return withDb((db) => {
      const rows = db.prepare('SELECT id, send_key FROM email_archives WHERE subject = ?')
        .all(subject) as Array<{ id: string; send_key: string | null }>;
      expect(rows).toHaveLength(1);
      return rows[0]!;
    });
  }

  function keysOf(subject: string): string[] {
    return withDb((db) => (db.prepare(
      'SELECT idempotency_key FROM outbox_emails WHERE subject = ?',
    ).all(subject) as Array<{ idempotency_key: string }>).map((r) => r.idempotency_key));
  }

  function outboxIdOf(subject: string, memberId: string): string {
    return withDb((db) => (db.prepare(
      'SELECT id FROM outbox_emails WHERE subject = ? AND recipient_member_id = ?',
    ).get(subject, memberId) as { id: string }).id);
  }

  async function sendToNewList(subject: string, subscribers: string[]): Promise<void> {
    withDb((db) => {
      insertMailingList(db, { slug: 'outcome-list', name: 'Outcome List', from_identity: 'news@footbag.org' });
      for (const id of subscribers) insertMailingListSubscription(db, { member_id: id, list_slug: 'outcome-list', status: 'subscribed' });
    });
    const form = await request(createApp())
      .get('/admin/mailing-lists/outcome-list/compose').set('Cookie', adminCookie());
    const res = await request(createApp())
      .post('/admin/mailing-lists/outcome-list/compose/send').set('Cookie', adminCookie()).type('form')
      .send({ ...CHECKED, subject, bodyText: 'Body', sendToken: tokenFrom(form.text) });
    expect(res.status).toBe(303);
  }

  async function approveAnnouncement(subject: string, subscribers: string[]): Promise<void> {
    const itemId = withDb((db) => {
      insertMailingList(db, { slug: 'announce', name: 'Announcements', from_identity: 'announce@footbag.org' });
      for (const id of subscribers) insertMailingListSubscription(db, { member_id: id, list_slug: 'announce', status: 'subscribed' });
      const annId = insertMemberAnnouncement(db, { member_id: AUTHOR, subject, publish_to: 'list' });
      return insertWorkQueueItem(db, {
        task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: annId, created_by: AUTHOR,
      });
    });
    const page = await request(createApp()).get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    const seen = page.text.match(/name="seen_version" value="(\d+)"/);
    const res = await request(createApp())
      .post(`/admin/work-queue/${itemId}/announcement/approve`).set('Cookie', adminCookie()).type('form')
      .send({ allow_extra: '0', seen_version: seen![1]! });
    expect(res.status).toBe(303);
  }

  async function emailParticipants(subject: string, title: string, participants: string[]): Promise<void> {
    const base = withDb((db) => {
      const start = isoDaysFromNow(30).slice(0, 10);
      const id = insertEvent(db, { title, status: 'reg_open', start_date: start, end_date: start });
      insertEventOrganizer(db, id, ORGANIZER);
      for (const m of participants) insertRegistration(db, id, m, { status: 'confirmed' });
      const { tag } = db.prepare(
        'SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
      ).get(id) as { tag: string };
      return `/events/${tag.slice(1)}`;
    });
    const res = await request(createApp()).post(`${base}/email`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: ORGANIZER })}`).type('form')
      .send({ ...CHECKED, subject, body_text: 'Body', send_token: 'tok-outcome-event', step: 'send' });
    expect(res.status).toBe(303);
  }

  // Defect caught: the record leaves an administrator unable to say who wrote
  // to the community or which event a message was for; or its figures miss
  // copies, count another send's, count one bounced copy twice, or count a
  // copy that failed for another reason as held back.
  it('names the sender and the event, and counts each send\'s own copies only', async () => {
    await sendToNewList('List outcome', [READER, KEEN, GONE]);
    await approveAnnouncement('Announce outcome', [READER, GONE]);
    await emailParticipants('Event outcome', 'Outcome Open', [READER, KEEN, AUTHOR, GONE, GONE_TOO]);

    // Two mailboxes stop accepting mail between the queueing and the sending.
    withDb((db) => db.prepare("UPDATE members SET email_status = 'bounced' WHERE id IN (?, ?)").run(GONE, GONE_TOO));
    const { getCommunicationService } = await import('../../src/services/communicationService');
    await getCommunicationService().processSendQueue({ limit: 50, bulkLimit: 50 });

    const list = archiveOf('List outcome');
    const announce = archiveOf('Announce outcome');
    const event = archiveOf('Event outcome');
    withDb((db) => {
      const listCopy = outboxIdOf('List outcome', READER);
      insertSesEvent(db, { event_type: 'bounce', outbox_email_id: listCopy });
      insertSesEvent(db, { event_type: 'bounce', outbox_email_id: listCopy });
      insertSesEvent(db, { event_type: 'complaint', outbox_email_id: outboxIdOf('List outcome', KEEN) });
      insertSesEvent(db, { event_type: 'bounce', outbox_email_id: outboxIdOf('Event outcome', READER) });
      insertSesEvent(db, { event_type: 'bounce', outbox_email_id: outboxIdOf('Event outcome', KEEN) });
      // A copy of the list send that failed at the provider, and a stranger's
      // copy whose key only begins with the same characters.
      insertOutboxEmail(db, { status: 'dead_letter', last_error: 'provider refused', idempotency_key: `${list.send_key}:failed` });
      insertOutboxEmail(db, { status: 'sent', idempotency_key: `${list.send_key}0:other` });
    });

    const rows = await detailRows(list.id);
    expect(rows.map(([label]) => label)).toEqual([
      'Sender', 'From address', 'Audience', 'Copies queued', 'Sent', 'Copies sent', 'Copies bounced', 'Copies held back',
    ]);
    const shown = async (id: string) => {
      const r = Object.fromEntries(await detailRows(id)) as Record<string, string>;
      return [r.Sender, r.Audience, r['Copies queued'], r['Copies sent'], r['Copies bounced'], r['Copies held back']];
    };
    const adminName = withDb((db) => (db.prepare('SELECT display_name AS n FROM members WHERE id = ?').get(ADMIN_ID) as { n: string }).n);
    expect(await shown(list.id)).toEqual([adminName, 'Outcome List', '3', '2', '1', '1']);
    expect(await shown(announce.id)).toEqual(['Annie Author', 'Community announcements', '2', '1', '0', '1']);
    expect(await shown(event.id)).toEqual(['Olive Organizer', 'Participants of Outcome Open', '5', '3', '2', '2']);

    expect((await listCells('List outcome')).slice(0, 4)).toEqual(['List outcome', adminName, 'Outcome List', '3']);
    expect((await listCells('Announce outcome')).slice(0, 4)).toEqual(['Announce outcome', 'Annie Author', 'Community announcements', '2']);
    expect((await listCells('Event outcome')).slice(0, 4)).toEqual(['Event outcome', 'Olive Organizer', 'Participants of Outcome Open', '5']);
  });

  // Defect caught: a send path records no key, or one its copies do not carry,
  // so its entry can never show how delivery went.
  it('records the key the copies carry on every kind of send', async () => {
    await sendToNewList('List key', [READER, KEEN]);
    await approveAnnouncement('Announce key', [READER]);
    await emailParticipants('Event key', 'Key Open', [READER, KEEN]);
    for (const [subject, members] of [
      ['List key', [READER, KEEN]], ['Announce key', [READER]], ['Event key', [READER, KEEN]],
    ] as const) {
      const { send_key } = archiveOf(subject);
      expect(keysOf(subject).sort(), subject).toEqual(members.map((m) => `${send_key}:${m}`).sort());
    }
  });

  // Defect caught: a send whose copies have been deleted, or that recorded no
  // key, reads as though nothing was delivered.
  it('says the figures are no longer kept past the retention window or without a key', async () => {
    const seed = (send_key: string | null, sent_at: string) => withDb((db) => {
      if (send_key) insertOutboxEmail(db, { status: 'sent', idempotency_key: `${send_key}:one` });
      return insertEmailArchive(db, { send_key, sent_at });
    });
    const labels = ['Copies sent', 'Copies bounced', 'Copies held back'];
    for (const id of [seed(null, isoDaysAgo(1)), seed('broadcast:old:key', isoDaysAgo(91))]) {
      const rows = await detailRows(id);
      expect(rows.filter(([l]) => labels.includes(l!))).toEqual(labels.map((l) => [l, 'No longer kept']));
    }
    const kept = await detailRows(seed('broadcast:kept:key', isoDaysAgo(89)));
    expect(kept.filter(([l]) => labels.includes(l!)).map(([, v]) => v)).toEqual(['1', '0', '0']);
  });

  // Defect caught: a message whose sender's account was erased shows a blank
  // where the name was, as though the record were broken.
  it('says an erased sender is no longer on record', async () => {
    const id = withDb((db) => insertEmailArchive(db, { subject: 'From an erased member', sender_member_id: null }));
    expect(await detailValue(id, 'Sender')).toBe('No longer on record');
    expect((await listCells('From an erased member'))[1]).toBe('No longer on record');
  });
});
