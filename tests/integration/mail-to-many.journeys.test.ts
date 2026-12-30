/**
 * One message to many people, from the person who writes it to the people who
 * receive it (EO_Email_Participants, EO_Cancel_Event, M_Send_Announce_Email,
 * A_Manage_Mailing_Lists).
 *
 * An organizer writes to an event's participants and later cancels the event; an
 * organizer-tier member's announcement is sent back, changed and approved for
 * the announce list and the news feed; an administrator creates a mailing list,
 * sends to it and archives it. What anyone received is what the mail provider
 * was handed, and on every send somebody who must not receive it stands beside
 * those who must.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertDiscipline, insertEvent, insertEventOrganizer, insertMember, insertMemberTierGrant,
  insertRegistration, insertRegistrationDisciplineSelection, insertTag,
} from '../fixtures/factories';
import { Browser, decode, formsOn, theForm, type Form, type Page } from '../fixtures/formBrowser';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { DAY_MS, HOUR_MS, MINUTE_MS, dateOnly } from '../fixtures/clock';

const { dbPath } = setTestEnv('7772');

// The application's clock is moved and the database's is not, so every moment
// here is in the real past.
const START = Date.now() - 2 * DAY_MS;

interface Person { id: string; slug: string; email: string }

let db: BetterSqlite3.Database;
let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
let runWorker: () => Promise<{ claimed: number; suppressed: number }>;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  db = createTestDb(dbPath);
  app = (await importApp())();
  const sesModule = await import('../../src/adapters/sesAdapter');
  sesModule.getSesAdapter();
  ses = sesModule.getStubSesAdapterForTests()!;
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  runWorker = () => operationsPlatformService.runEmailWorker();
});
// Mail a failed journey left waiting must not reach the next one.
beforeEach(async () => {
  await drain();
  vi.setSystemTime(START);
  ses.clear();
});
afterAll(() => {
  vi.useRealTimers();
  db.close();
  cleanupTestDb(dbPath);
});

/** The worker's own pass, repeated as it polls, until nothing is left to send. */
async function drain(): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    const done = await runWorker();
    if (done.claimed + done.suppressed === 0) return;
  }
  throw new Error('the outbox never emptied');
}
/** A minute passes, so no two acts share an instant. */
const later = (): unknown => vi.setSystemTime(Date.now() + MINUTE_MS);

function person(slug: string, name: string, more: { is_admin?: 1 } = {}): Person {
  const email = `${slug.replace(/_/g, '-')}@example.com`;
  return { id: insertMember(db, { slug, login_email: email, display_name: name, real_name: name, ...more }), slug, email };
}

/** Follow the one address on a page that a pattern matches. */
async function follow(browser: Browser, page: Page, href: RegExp): Promise<Page> {
  expect(page.status, page.path).toBe(200);
  const found = new Set(linksOn(page).filter((h) => href.test(h)));
  expect([...found], `links matching ${href} on ${page.path}`).toHaveLength(1);
  const next = await browser.visit([...found].join('').split('#')[0]);
  expect(next.status, next.path).toBe(200);
  return next;
}
const linksOn = (page: Page): string[] => [...page.html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => decode(m[1]));

const isSuccess = (page: Page): boolean => page.html.includes('class="form-success-banner"');
const isRefusal = (page: Page): boolean => page.status === 422
  && /class="(form-error-banner|form-field-error)"/.test(page.html);
const headline = (page: Page): string => decode(/<h1[^>]*>([^<]*)<\/h1>/.exec(page.html)?.[1] ?? '');
/** Each message or preview a page shows word for word. */
const verbatim = (page: Page): string[] => [...page.html.matchAll(/<pre class="broadcast-body">([\s\S]*?)<\/pre>/g)].map((m) => decode(m[1]));
/** The label and figure of each row of a two-column table. */
const figures = (page: Page): Record<string, string> => Object.fromEntries(
  [...page.html.matchAll(/<tr><th>([^<]*)<\/th><td[^>]*>([^<]*)<\/td>/g)].map((m) => [decode(m[1]), decode(m[2])]));
/** The form as a browser that does not hold back a blank or unticked box sends it. */
const unheld = (form: Form): Form => ({ ...form, fields: form.fields.map((f) => ({ ...f, required: false })) });
const valueIn = (form: Form, name: string): string => form.fields.filter((f) => f.name === name).map((f) => f.value).join('|');
const ticked = (form: Form, name: string): boolean => form.fields.some((f) => f.name === name && f.type === 'checkbox' && f.on);

const messages = (subject: string) => ses.sentMessages.filter((m) => m.subject === subject);
const receivers = (subject: string): string[] => messages(subject).map((m) => m.to).sort();
const inboxOf = (who: Person) => ses.sentMessages.filter((m) => m.to === who.email);
const emails = (...people: Person[]): string[] => people.map((p) => p.email).sort();
const auditsOf = (action: string, actor: Person, entity: string) => (db.prepare(
  'SELECT * FROM audit_entries WHERE action_type = ? AND actor_member_id = ? AND entity_id = ?',
).all(action, actor.id, entity) as Array<{ reason_text: string | null; metadata_json: string }>);

/** The administrator opens the record of a past send by its subject. */
async function broadcastRecord(admin: Browser, subject: string): Promise<Page> {
  const index = await follow(admin, await admin.visit('/admin'), /^\/admin\/broadcasts$/);
  const ids = [...index.html.matchAll(/<a href="(\/admin\/broadcasts\/[^"]+)">([^<]*)<\/a>/g)]
    .filter((m) => decode(m[2]) === subject).map((m) => m[1]);
  expect(ids, `records of "${subject}"`).toHaveLength(1);
  return admin.visit(ids.join(''));
}

async function choose(who: Person, list: string, subscribe: '1' | '0'): Promise<void> {
  const browser = new Browser(app).signedInAs(who);
  const at = `/members/${who.slug}/email-preferences`;
  const page = await follow(browser, await browser.visit(`/members/${who.slug}`), /\/email-preferences$/);
  expect(isSuccess(await browser.submit(theForm(page, at, { slug: list, subscribe })))).toBe(true);
}
const turnOn = (who: Person, list: string): Promise<void> => choose(who, list, '1');

describe('an organizer and the event\'s participants', () => {
  // Defect caught: a spectator, or someone who left the event mailings, is left
  // out, or somebody who is not confirmed is written to; a participant can write
  // to all the others; the message offers an unsubscribe control that cannot work; the
  // sender or an administrator cannot read what was sent; or after the event is
  // canceled its registrants are not told why, or can still be mailed.
  it('writes to everyone confirmed, then cancels, and the cancellation is the last they hear', async () => {
    const olga = person('olga_organizer', 'Olga Organizer');
    const cora = person('cora_competitor', 'Cora Competitor');
    const seth = person('seth_spectator', 'Seth Spectator');
    const petra = person('petra_pending', 'Petra Pending');
    const walt = person('walt_withdrawn', 'Walt Withdrawn');
    const alma = person('alma_admin', 'Alma Admin', { is_admin: 1 });
    const firstDay = dateOnly(START + 60 * DAY_MS);
    const key = `event_${firstDay.slice(0, 4)}_lakeside_open`;
    const title = 'Lakeside Open';
    const eventId = insertEvent(db, {
      title, start_date: firstDay, end_date: dateOnly(START + 61 * DAY_MS),
      hashtag_tag_id: insertTag(db, { tag_normalized: `#${key}` }), is_attendee_registration_open: 1,
    });
    insertEventOrganizer(db, eventId, olga.id);
    const singles = insertDiscipline(db, eventId, { name: 'Open Singles Net', discipline_category: 'net' });
    insertRegistrationDisciplineSelection(db, insertRegistration(db, eventId, cora.id), singles);
    insertRegistration(db, eventId, seth.id, { registration_type: 'attendee_supporter' });
    insertRegistrationDisciplineSelection(db, insertRegistration(db, eventId, petra.id, { status: 'pending' }), singles);
    insertRegistrationDisciplineSelection(db, insertRegistration(db, eventId, walt.id, {
      status: 'canceled', cancel_reason: 'Withdrawn by the member', canceled_at: new Date().toISOString(),
    }), singles);

    let organizer = new Browser(app).signedInAs(olga);
    const emailAt = `/events/${key}/email`;
    const openEmail = async (): Promise<Page> => {
      const manage = await follow(organizer, await organizer.visit(`/members/${olga.slug}`), new RegExp(`^/events/${key}/manage$`));
      return follow(organizer, manage, new RegExp(`^${emailAt}$`));
    };
    const form = (page: Page): Form => theForm(page, emailAt);
    const canSend = (page: Page): boolean => form(page).fields.some((f) => f.name === 'step');

    // The spectator has left every event mailing, which has no say over mail
    // about an event he entered.
    await turnOn(seth, 'event-notifications');
    await choose(seth, 'event-notifications', '0');

    // She previews two messages, in two tabs, and sends the first.
    const words = 'Doors open at 9:00.\n\n<b>Bring</b> your own bag & "shoes".';
    const preview = await organizer.submit(form(await openEmail()), { subject: 'Travel details', body_text: words, step: 'preview' });
    expect(preview.status).toBe(200);
    const [previewed] = verbatim(preview);
    expect(previewed.startsWith(words)).toBe(true);
    const secondTab = await organizer.submit(form(await openEmail()), { subject: 'More details', body_text: 'Lunch is at noon.', step: 'preview' });
    await drain();
    expect(ses.sentMessages, 'a preview sends nothing').toEqual([]);

    // Entering the event gives nobody the right to write to the others.
    expect(isSuccess(await new Browser(app).signedInAs(cora).submit(form(preview), { step: 'send' }))).toBe(false);
    await drain();
    expect(ses.sentMessages, 'only an organizer may send').toEqual([]);

    later();
    const sent = await organizer.submit(form(preview), { step: 'send' });
    expect(isSuccess(sent)).toBe(true);
    expect(sent.html).toContain('Email sent to 2 participants');
    await drain();
    expect(receivers('Travel details')).toEqual(emails(cora, seth));
    for (const m of messages('Travel details')) {
      expect(m.bodyText).toBe(previewed);
      expect(Object.keys(m.headers ?? {}), 'no unsubscribe control').toEqual([]);
    }

    // One email a day: the other tab is refused.
    later();
    expect(isRefusal(await organizer.submit(form(secondTab), { step: 'send' }))).toBe(true);
    await drain();
    expect(ses.sentMessages).toHaveLength(2);

    // The record, as she reads it and as an administrator does.
    const own = await openEmail();
    expect(verbatim(own)).toEqual([previewed]);
    expect(canSend(own)).toBe(false);
    expect(decode(/<summary>([\s\S]*?)<\/summary>/.exec(own.html)?.[1] ?? '')).toMatch(/Travel details[\s\S]*Olga Organizer[\s\S]*\b2\b/);
    const admin = new Browser(app).signedInAs(alma, 'admin');
    const record = await broadcastRecord(admin, 'Travel details');
    expect(verbatim(record)).toEqual([previewed]);
    expect(figures(record)).toMatchObject({ Sender: 'Olga Organizer', 'Copies queued': '2' });
    const { id: archiveId } = theOnlyRow<{ id: string }>(db, rowPin('email_archives', 'event_id = ?', [eventId]));
    const emailed = auditsOf('event.participants_emailed', olga, eventId);
    expect(emailed).toHaveLength(1);
    expect(JSON.parse(emailed[0].metadata_json)).toMatchObject({ archive_id: archiveId, recipients: 2 });

    // The next day she may write again, and has a message ready when the event
    // falls through.
    vi.setSystemTime(START + 26 * HOUR_MS);
    organizer = new Browser(app).signedInAs(olga);
    const nextDay = await organizer.submit(form(await openEmail()), { subject: 'Day two', body_text: 'See you there.', step: 'preview' });
    expect(canSend(nextDay)).toBe(true);
    const visitor = new Browser(app);
    const publicPage = `/events/${key}`;
    expect((await visitor.visit(publicPage)).status).toBe(200);
    expect(linksOn(await visitor.visit('/events'))).toContain(publicPage);

    ses.clear();
    const cancelAt = `/events/${key}/cancel`;
    const manage = await follow(organizer, await organizer.visit(`/members/${olga.slug}`), new RegExp(`^/events/${key}/manage$`));
    const confirm = await organizer.submit(theForm(manage, cancelAt));
    const caution = decode(/<p class="notice notice-warn"[^>]*>([^<]*)</.exec(confirm.html)?.[1] ?? '');
    expect(caution).toContain(title);
    expect(isRefusal(await organizer.submit(unheld(theForm(confirm, cancelAt))))).toBe(true);
    await drain();
    expect(ses.sentMessages, 'no reason, no cancellation').toEqual([]);
    expect((await visitor.visit(publicPage)).status).toBe(200);

    later();
    const reason = 'The hall flooded & "cannot" be repaired in time.';
    const canceledPage = await organizer.submit(theForm(confirm, cancelAt), { reason });
    expect(isSuccess(canceledPage)).toBe(true);
    await drain();
    // Everyone registered hears of it, the one still to pay included.
    const told = [cora, seth, petra];
    for (const p of told) {
      expect(inboxOf(p)).toHaveLength(1);
      expect(inboxOf(p)[0].bodyText).toContain(title);
      expect(inboxOf(p)[0].bodyText).toContain(reason);
    }
    expect(inboxOf(walt), 'withdrawn earlier').toEqual([]);
    expect(caution, 'the number warned of is the number told').toMatch(new RegExp(`\\b${told.length} registered participants`));
    const canceled = auditsOf('event.canceled', olga, eventId);
    expect(canceled.map((a) => a.reason_text)).toEqual([reason]);
    expect(JSON.parse(canceled[0].metadata_json)).toMatchObject({ registrants: told.length });

    // It is gone from the public pages, and nobody can be written to again.
    expect((await visitor.visit(publicPage)).status).toBe(404);
    expect(linksOn(await visitor.visit('/events'))).not.toContain(publicPage);
    const soFar = ses.sentMessages.length;
    expect(isRefusal(await organizer.submit(form(nextDay), { step: 'send' }))).toBe(true);
    const closed = await follow(organizer, canceledPage, new RegExp(`^${emailAt}(#|$)`));
    expect(closed.html, 'no form to write in').not.toContain(`action="${emailAt}"`);
    expect(verbatim(closed), 'the earlier email is still on record').toEqual([previewed]);
    await drain();
    expect(ses.sentMessages).toHaveLength(soFar);
    expect(receivers('Day two')).toEqual([]);
  });
});

describe('a member\'s announcement', () => {
  // Defect caught: it goes out before anyone read it, or the text that was sent
  // back does; the member never hears why or loses their text; the approved one
  // misses a place, goes to people not on the list, or carries somebody else's
  // name; or the member is not led to their post.
  it('is sent back, changed and approved, and reaches the subscribers and the News page', async () => {
    const tess = person('tess_announces', 'Tess Teller');
    insertMemberTierGrant(db, {
      member_id: tess.id, new_tier_status: 'tier2', new_underlying_tier_status: 'tier2', reason_code: 'purchase.tier2',
    });
    const [una, vic, noel] = [person('una_subscriber', 'Una Sub'), person('vic_subscriber', 'Vic Sub'), person('noel_not_subscribed', 'Noel Not')];
    for (const s of [una, vic]) await turnOn(s, 'announce');
    const [first, second] = [person('first_reviewer', 'First Reviewer', { is_admin: 1 }), person('second_reviewer', 'Second Reviewer', { is_admin: 1 })];
    const member = new Browser(app).signedInAs(tess);
    const formAt = `/members/${tess.slug}/announce`;
    const openForm = async (): Promise<Page> => follow(member, await member.visit(`/members/${tess.slug}`), new RegExp(`^${formAt}$`));
    const visitor = new Browser(app);
    const newsLinks = async (title: string): Promise<string[]> => [...(await visitor.visit('/news')).html
      .matchAll(/<a class="card-link" href="([^"]+)">([^<]*)<\/a>/g)].filter((m) => decode(m[2]) === title).map((m) => decode(m[1]));

    const DRAFT = { subject: 'Autumn jam in Prague', bodyText: 'We meet on **Saturday**.' };
    const both = { publishList: '1', publishFeed: '1' };
    const preview = await member.submit(theForm(await openForm(), formAt), { ...DRAFT, ...both, step: 'preview' });
    expect([...preview.html.matchAll(/data-announce-preview="(\w+)"/g)].map((m) => m[1]).sort()).toEqual(['feed', 'list']);
    expect(verbatim(preview).map((t) => t.startsWith(DRAFT.bodyText))).toEqual([true]);
    expect(preview.html).toContain('<strong>Saturday</strong>');

    // Without the Community Standards tick it is refused, and the text is kept.
    const refused = await member.submit(theForm(preview, formAt));
    expect(refused.status).toBe(422);
    const kept = theForm(refused, formAt);
    expect([valueIn(kept, 'subject'), valueIn(kept, 'bodyText'), ticked(kept, 'publishList'), ticked(kept, 'publishFeed')])
      .toEqual([DRAFT.subject, DRAFT.bodyText, true, true]);
    expect(db.prepare('SELECT id FROM member_announcements WHERE member_id = ?').all(tess.id)).toEqual([]);

    later();
    expect(isSuccess(await member.submit(kept, { agree: '1' }))).toBe(true);
    await drain();
    expect(ses.sentMessages, 'held until it is approved').toEqual([]);
    expect(await newsLinks(DRAFT.subject)).toEqual([]);

    const waiting = (): { id: string; topic: string } => {
      const { id: announcementId } = theOnlyRow<{ id: string }>(db, rowPin('member_announcements', "member_id = ? AND status = 'pending'", [tess.id]));
      return theOnlyRow<{ id: string; topic: string }>(db, rowPin('work_queue_items', "entity_id = ? AND status = 'open'", [announcementId]));
    };
    const review = async (admin: Browser, itemId: string): Promise<Page> => {
      const queue = await follow(admin, await admin.visit('/admin/work-queue?kind=waiting&topic=moderation'), new RegExp(`^/admin/work-queue/${itemId}(\\?|$)`));
      return queue;
    };

    // The first administrator reads it, and sends it back with a note.
    later();
    const firstItem = waiting();
    const reviewer = new Browser(app).signedInAs(first, 'admin');
    const item = await review(reviewer, firstItem.id);
    expect(decode(item.html)).toContain(DRAFT.bodyText);
    const places = decode(/<p data-announcement-places>([^<]*)</.exec(item.html)?.[1] ?? '');
    expect(places).toMatch(/announcements list/i);
    expect(places).toMatch(/news feed/i);
    const sendBackAt = `/admin/work-queue/${firstItem.id}/announcement/send-back`;
    const note = 'Please add the date & the "venue".';
    expect((await reviewer.submit(unheld(theForm(item, sendBackAt)))).status, 'no comment').toBe(422);
    expect(waiting().id).toBe(firstItem.id);
    expect((await reviewer.submit(theForm(item, sendBackAt), { comment: note })).status).toBe(200);
    await drain();
    expect(ses.sentMessages.map((m) => m.to)).toEqual([tess.email]);
    expect(ses.sentMessages[0].bodyText).toContain(note);
    expect(ses.sentMessages[0].bodyText).toContain(DRAFT.subject);

    // It opens in her form as she left it; she changes it and submits again.
    later();
    const reopened = theForm(await openForm(), formAt);
    expect([valueIn(reopened, 'subject'), valueIn(reopened, 'bodyText'), ticked(reopened, 'publishList'), ticked(reopened, 'publishFeed'), ticked(reopened, 'publishBlog')])
      .toEqual([DRAFT.subject, DRAFT.bodyText, true, true, false]);
    const FINAL = { subject: 'Autumn jam in Prague, 12 September', bodyText: 'We meet on **12 September** at the Letna park.\n\nBring a bag.' };
    expect(isSuccess(await member.submit(reopened, { ...FINAL, agree: '1' }))).toBe(true);

    later();
    ses.clear();
    const secondItem = waiting();
    expect(secondItem.id).not.toBe(firstItem.id);
    const approver = new Browser(app).signedInAs(second, 'admin');
    const approve = theForm(await review(approver, secondItem.id), `/admin/work-queue/${secondItem.id}/announcement/approve`);
    expect((await approver.submit(approve)).status).toBe(200);
    await drain();

    expect(receivers(FINAL.subject)).toEqual(emails(una, vic));
    expect(inboxOf(noel)).toEqual([]);
    for (const m of messages(FINAL.subject)) {
      expect(m.from).toMatch(/^Tess Teller\b.* <announce@footbag\.org>$/);
      expect(m.bodyText.startsWith(FINAL.bodyText)).toBe(true);
    }
    const archive = theOnlyRow<{ id: string; sender_member_id: string; mailing_list_id: string; recipient_count: number }>(
      db, rowPin('email_archives', 'subject = ?', [FINAL.subject]));
    expect(archive).toMatchObject({ sender_member_id: tess.id, mailing_list_id: 'announce', recipient_count: 2 });
    const sends = auditsOf('mailing_list.broadcast_sent', second, 'announce');
    expect(sends.map((a) => JSON.parse(a.metadata_json) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ archiveId: archive.id, recipients: 2 }),
    ]);

    // A visitor finds the post on News, and only the approved one.
    const [address, ...more] = await newsLinks(FINAL.subject);
    expect(more).toEqual([]);
    expect(await newsLinks(DRAFT.subject)).toEqual([]);
    const post = await visitor.visit(address);
    expect([post.status, headline(post)]).toEqual([200, FINAL.subject]);
    expect(post.html).toMatch(/<span class="badge badge-muted">Community<\/span>/);
    expect(post.html).toContain('<strong>12 September</strong>');

    // Her own email says where it went and leads to the post.
    const [approval, ...others] = inboxOf(tess);
    expect(others).toEqual([]);
    expect(approval.bodyText).toContain(FINAL.subject);
    expect(approval.bodyText).toMatch(/announcements list/i);
    expect(approval.bodyText).toMatch(/news feed/i);
    const linked = [...approval.bodyText.matchAll(/https?:\/\/[^\s/]+(\/news\/\S+)/g)].map((m) => m[1]);
    expect(linked).toEqual([address]);
  });
});

describe('a mailing list an administrator creates', () => {
  // Defect caught: a new list never reaches the members it is for, or mails
  // members who did not choose it; its mail comes without its label, its sender
  // or a way out; or archiving it leaves it open to a send, or loses its
  // subscribers or its past messages.
  it('is offered, chosen, sent to under its prefix, and closed without losing its past', async () => {
    const [ada, gus] = [person('ada_lists', 'Ada Lists', { is_admin: 1 }), person('gus_lists', 'Gus Lists', { is_admin: 1 })];
    const [rita, nils] = [person('rita_joins_list', 'Rita Joins'), person('nils_does_not', 'Nils Not')];
    const [admin, otherAdmin] = [new Browser(app).signedInAs(ada, 'admin'), new Browser(app).signedInAs(gus, 'admin')];
    const lists = async (who: Browser): Promise<Page> => follow(who, await who.visit('/admin'), /^\/admin\/mailing-lists$/);

    const NAME = 'Nordic Meetups';
    const DESCRIPTION = 'Jams & courts across the "Nordic" countries.';
    const create = await follow(admin, await lists(admin), /^\/admin\/mailing-lists\/new$/);
    const created = await admin.submit(theForm(create, '/admin/mailing-lists/new'), {
      name: NAME, description: DESCRIPTION, fromIdentity: 'announce@footbag.org', subjectPrefix: 'Nordic', isMemberManageable: '1',
    });
    expect(isSuccess(created)).toBe(true);
    const listAt = [...(await lists(admin)).html.matchAll(/<a href="(\/admin\/mailing-lists\/[^"]+)">([^<]*)<\/a>/g)]
      .filter((m) => decode(m[2]) === NAME).map((m) => m[1]).join('');
    expect(listAt).toMatch(/^\/admin\/mailing-lists\/[\w-]+$/);
    const slug = listAt.split('/').pop()!;

    // Both members are offered it, off; one turns it on.
    const cardOf = async (who: Person, list: string): Promise<string[]> => {
      const browser = new Browser(app).signedInAs(who);
      const page = await follow(browser, await browser.visit(`/members/${who.slug}`), /\/email-preferences$/);
      return page.html.split('<div class="card mb-2">').filter((c) => c.includes(`name="slug" value="${list}"`)).map(decode);
    };
    const offered = 'name="subscribe" value="1"';
    for (const who of [rita, nils]) {
      const cards = await cardOf(who, slug);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toContain(NAME);
      expect(cards[0]).toContain(DESCRIPTION);
      expect(cards[0]).toContain(offered);
    }
    await turnOn(rita, slug);
    expect((await cardOf(rita, slug))[0]).not.toContain(offered);

    const sendAt = `${listAt}/compose/send`;
    const ALL_CHECKED = { checkedAudience: '1', checkedText: '1', checkedDetails: '1' };
    const check = async (who: Browser, subject: string): Promise<Page> => {
      const compose = await follow(who, await who.visit(listAt), /\/compose$/);
      return who.submit(theForm(compose, `${listAt}/compose`), { subject, bodyText: 'First jam on Sunday.' });
    };
    const ready = await check(admin, 'Oslo jam');
    expect(/data-recipient-count>([^<]*)</.exec(ready.html)?.[1]).toBe('1');
    expect(ready.html).toContain('<dd>announce@footbag.org</dd>');
    expect(decode(ready.html)).toContain('<dd>[Nordic] Oslo jam</dd>');
    expect(isSuccess(await admin.submit(theForm(ready, sendAt), ALL_CHECKED))).toBe(true);
    await drain();
    expect(ses.sentMessages.map((m) => [m.to, m.subject, m.from])).toEqual([[rita.email, '[Nordic] Oslo jam', 'announce@footbag.org']]);
    expect(ses.sentMessages[0].bodyText.startsWith('First jam on Sunday.')).toBe(true);
    expect(Object.keys(ses.sentMessages[0].headers ?? {}).sort()).toEqual(['List-Unsubscribe', 'List-Unsubscribe-Post']);

    // One administrator has a second message checked and ready when the other
    // archives the list.
    later();
    const stale = await check(admin, 'Bergen jam');
    expect(stale.status).toBe(200);
    expect(isSuccess(await otherAdmin.submit(theForm(await otherAdmin.visit(listAt), `${listAt}/archive`)))).toBe(true);
    expect((await admin.submit(theForm(stale, sendAt), ALL_CHECKED)).status).toBe(422);
    const archived = await admin.visit(listAt);
    expect(linksOn(archived)).not.toContain(`${listAt}/compose`);
    await drain();
    expect(ses.sentMessages).toHaveLength(1);
    for (const who of [rita, nils]) {
      expect(await cardOf(who, slug)).toEqual([]);
      expect(await cardOf(who, 'newsletter'), 'the other lists stay').toHaveLength(1);
    }

    // What it sent and who was on it are still there to read.
    expect(figures(archived)).toMatchObject({ Subscribed: '1' });
    const past = await broadcastRecord(admin, '[Nordic] Oslo jam');
    expect(verbatim(past)).toEqual([ses.sentMessages[0].bodyText]);
    expect(figures(past)).toMatchObject({ Sender: 'Ada Lists', Audience: NAME, 'Copies sent': '1' });
    expect(theOnlyRow<{ member_id: string; status: string }>(db, rowPin('mailing_list_subscriptions', 'mailing_list_id = ?', [slug])))
      .toMatchObject({ member_id: rita.id, status: 'subscribed' });
    expect(formsOn(archived.html).map((f) => f.action)).not.toContain(`${listAt}/archive`);
  });
});
