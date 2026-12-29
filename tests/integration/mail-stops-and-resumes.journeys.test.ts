/**
 * Mailing-list mail that stops for one member, and what brings it back
 * (M_Manage_Email_Subscriptions, M_Unsubscribe_One_Click, M_Reset_Password,
 * A_Override_Member_Data, A_Send_Mailing_List_Email).
 *
 * Four members lose their list mail in four ways: their address bounces, they
 * report a message as spam, they are locked out with a bounced address, or they
 * leave one list from their mail program. Each journey starts from a message
 * that was delivered and ends at the next ones, read from what the mail provider
 * was handed, with a second subscriber on the same lists throughout. An
 * administrator composes every message and sends it from the check page.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { Browser, decode, formsOn, theForm, type Form, type Page } from '../fixtures/formBrowser';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { sesFeedbackEnvelope } from '../fixtures/snsEnvelopes';

const { dbPath } = setTestEnv('7771');

// Read once when the config module loads, so it is set before any application
// import; every import of the application below is dynamic for the same reason.
const FEEDBACK_QUEUE = 'https://sqs.us-east-1.amazonaws.com/000/footbag-test-ses-feedback-feed';
process.env.SES_FEEDBACK_QUEUE_URL = FEEDBACK_QUEUE;

const NEWS = 'newsletter';
const TECH = 'technical-updates';
const EVENTS = 'event-notifications';
/** Every member is on this one until they say otherwise. */
const REMINDERS = 'active-player-reminders';

interface Person { id: string; slug: string; email: string }

let db: BetterSqlite3.Database;
let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
let admin: Browser;
let adminId: string;
let drain: () => Promise<void>;
let report: (kind: 'Bounce' | 'Complaint', aboutMessage: string, email: string) => Promise<void>;
let restoreFeed: (() => void) | undefined;

beforeAll(async () => {
  db = createTestDb(dbPath);
  adminId = insertMember(db, { slug: 'list_admin', login_email: 'list-admin@example.com', is_admin: 1 });
  app = (await importApp())();
  const sesModule = await import('../../src/adapters/sesAdapter');
  sesModule.getSesAdapter();
  ses = sesModule.getStubSesAdapterForTests()!;
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  // The worker's own pass, repeated as it polls, until nothing is left to send.
  drain = async () => {
    for (let pass = 0; pass < 20; pass += 1) {
      const done = await operationsPlatformService.runEmailWorker();
      if (done.claimed + done.suppressed === 0) return;
    }
    throw new Error('the outbox never emptied');
  };
  const feedModule = await import('../../src/adapters/notificationFeedAdapter');
  const feed = feedModule.createStubNotificationFeedAdapter();
  feedModule.setNotificationFeedAdapterForTests(feed);
  restoreFeed = feedModule.resetNotificationFeedAdapterForTests;
  report = async (kind, aboutMessage, email) => {
    const recipients = [{ emailAddress: email }];
    feed.publishForTests(FEEDBACK_QUEUE, sesFeedbackEnvelope({
      notificationType: kind,
      mail: { messageId: aboutMessage },
      ...(kind === 'Bounce'
        ? { bounce: { bounceType: 'Permanent', bouncedRecipients: recipients } }
        : { complaint: { complaintFeedbackType: 'abuse', complainedRecipients: recipients } }),
    }, { messageId: `sns-${kind}-${aboutMessage}` }));
    expect((await operationsPlatformService.runNotificationFeeds()).handled).toBe(1);
  };
  admin = new Browser(app).signedInAs({ id: adminId }, 'admin');
});

// The lists are the platform's own, so each journey starts with nobody on them,
// and with no mail a failed journey left waiting.
beforeEach(async () => {
  await drain();
  db.prepare('DELETE FROM mailing_list_subscriptions').run();
  ses.clear();
});

afterAll(() => {
  restoreFeed?.();
  db.close();
  cleanupTestDb(dbPath);
});

function person(slug: string, passwordHash?: string): Person {
  const email = `${slug.replace(/_/g, '-')}@example.com`;
  const id = insertMember(db, { slug, login_email: email, ...(passwordHash ? { password_hash: passwordHash } : {}) });
  return { id, slug, email };
}

/** Follow the one address on a page that a pattern matches. */
async function follow(browser: Browser, page: Page, href: RegExp): Promise<Page> {
  expect(page.status, page.path).toBe(200);
  const found = new Set([...page.html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => decode(m[1])).filter((h) => href.test(h)));
  expect([...found], `links matching ${href} on ${page.path}`).toHaveLength(1);
  const next = await browser.visit([...found].join(''));
  expect(next.status, next.path).toBe(200);
  return next;
}

/** The label and figure of each row of a two-column table. */
function figures(page: Page): Record<string, string> {
  return Object.fromEntries([...page.html.matchAll(/<tr><th>([^<]*)<\/th><td[^>]*>([^<]*)<\/td>/g)]
    .map((m) => [decode(m[1]), decode(m[2])]));
}

const isSuccess = (page: Page): boolean => page.html.includes('class="form-success-banner"');
const inboxOf = (email: string) => ses.sentMessages.filter((m) => m.to === email);
/** The subjects delivered to an address, in the order they went. */
const subjectsTo = (email: string): string[] => inboxOf(email).map((m) => m.subject);
function delivered(email: string, subject: string) {
  const found = inboxOf(email).filter((m) => m.subject === subject);
  expect(found, `"${subject}" to ${email}`).toHaveLength(1);
  return found[0];
}

// ── The administrator's side ────────────────────────────────────────────────

const bodyFor = (subject: string): string => `${subject}, in full.\n\nSecond paragraph: "it's here" & <now>.`;

/** From the lists page to the check page, with a message written. */
async function composeUpToCheck(list: string, subject: string): Promise<Page> {
  const lists = await follow(admin, await admin.visit('/admin'), /^\/admin\/mailing-lists$/);
  const compose = await follow(admin, await follow(admin, lists, new RegExp(`^/admin/mailing-lists/${list}$`)), /\/compose$/);
  const check = await admin.submit(theForm(compose, `/admin/mailing-lists/${list}/compose`), { subject, bodyText: bodyFor(subject) });
  expect(check.status, check.path).toBe(200);
  return check;
}
const sendForm = (page: Page, list: string): Form => theForm(page, `/admin/mailing-lists/${list}/compose/send`);
const ALL_CHECKED = { checkedAudience: '1', checkedText: '1', checkedDetails: '1' };
const peopleOn = (check: Page): string | undefined => /data-recipient-count>([^<]*)</.exec(check.html)?.[1];

/** Compose, check and send; the worker has not run yet. */
async function queueToList(list: string, subject: string, people: number): Promise<void> {
  const check = await composeUpToCheck(list, subject);
  expect(peopleOn(check), `people "${subject}" would reach`).toBe(String(people));
  expect(isSuccess(await admin.submit(sendForm(check, list), ALL_CHECKED))).toBe(true);
}
async function sendToList(list: string, subject: string, people: number): Promise<void> {
  await queueToList(list, subject, people);
  await drain();
}

/** The sent, bounced and held-back figures on the record of a past send. */
async function recordOf(subject: string): Promise<{ copies: string; sent: string; bounced: string; heldBack: string }> {
  const index = await follow(admin, await admin.visit('/admin'), /^\/admin\/broadcasts$/);
  const ids = [...index.html.matchAll(/<a href="(\/admin\/broadcasts\/[^"]+)">([^<]*)<\/a>/g)]
    .filter((m) => decode(m[2]) === subject).map((m) => m[1]);
  expect(ids, `records of "${subject}"`).toHaveLength(1);
  const f = figures(await admin.visit(ids.join('')));
  return { copies: f['Copies queued'], sent: f['Copies sent'], bounced: f['Copies bounced'], heldBack: f['Copies held back'] };
}

// ── The member's side ───────────────────────────────────────────────────────

const preferencesOf = (m: Person): string => `/members/${m.slug}/email-preferences`;
const openPreferences = async (browser: Browser, m: Person): Promise<Page> =>
  follow(browser, await browser.visit(`/members/${m.slug}`), /\/email-preferences$/);

/** What the preferences page says of one list. */
function stateOf(page: Page, list: string): string {
  const cards = page.html.split('<div class="card mb-2">').filter((c) => c.includes(`name="slug" value="${list}"`));
  expect(cards, `cards for ${list}`).toHaveLength(1);
  return /<p class="card-meta">([^<]*)<\/p>/.exec(cards[0])?.[1] ?? '';
}
const ON = 'Receiving';
const OFF = 'Not receiving';
const BOUNCED = /bounced/i;
const REPORTED = /spam/i;

async function turnOn(browser: Browser, m: Person, list: string): Promise<Page> {
  const done = await browser.submit(theForm(await openPreferences(browser, m), preferencesOf(m), { slug: list, subscribe: '1' }));
  expect(isSuccess(done), `turning ${list} on`).toBe(true);
  return done;
}
const recoverForms = (page: Page, m: Person): Form[] => formsOn(page.html).filter((f) => f.action === `${preferencesOf(m)}/recover`);

/** The one address on the site that a delivered message links to. */
function linkIn(bodyText: string, path: RegExp): string {
  const links = new Set([...bodyText.matchAll(/https?:\/\/[^\s/]+(\/\S+)/g)].map((m) => m[1]).filter((l) => path.test(l)));
  expect([...links], `links in the message matching ${path}`).toHaveLength(1);
  return [...links].join('');
}

/** What a mail program does with a message's unsubscribe control: posts the
 *  address in its header, knowing nothing of the site's cookies or pages. */
function pressUnsubscribe(headers: Record<string, string> | undefined) {
  expect(headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  const address = /^<(https?:\/\/[^>]+)>$/.exec(headers?.['List-Unsubscribe'] ?? '')?.[1];
  expect(address).toBeDefined();
  return postUnsubscribe(new URL(address!));
}
function postUnsubscribe(url: URL) {
  return request(app).post(url.pathname + url.search).type('form').send('List-Unsubscribe=One-Click');
}

const auditsOf = (action: string, actor: string, entity: string) => db.prepare(
  'SELECT * FROM audit_entries WHERE action_type = ? AND actor_member_id = ? AND entity_id = ?',
).all(action, actor, entity) as Array<Record<string, unknown>>;

describe('list mail that stopped', () => {
  // Defect caught: a member whose address bounced is still mailed, or is never
  // told why the mail stopped, or proves the address works and still receives
  // nothing, or is put back on a list they left meanwhile; the sender is told
  // every copy arrived; or a message goes out before it was checked.
  it('a bounced member proves the address works, and the next newsletter arrives but not the list they left', async () => {
    const [mia, omar] = [person('mia_bounced'), person('omar_steady')];
    const miaAtHome = new Browser(app).signedInAs(mia);
    const omarAtHome = new Browser(app).signedInAs(omar);
    for (const list of [NEWS, TECH]) {
      await turnOn(miaAtHome, mia, list);
      await turnOn(omarAtHome, omar, list);
    }
    await turnOn(omarAtHome, omar, EVENTS);
    expect(auditsOf('mailing_list.subscribed', mia.id, NEWS)).toHaveLength(1);

    // The check page shows the message as it will arrive, and sends nothing
    // until every one of the three things is confirmed.
    const first = 'Newsletter one';
    let check = await composeUpToCheck(NEWS, first);
    expect(peopleOn(check)).toBe('2');
    expect(check.html).toContain(`<dd>${first}</dd>`);
    const shown = decode(/<pre class="broadcast-body">([\s\S]*?)<\/pre>/.exec(check.html)?.[1] ?? '');
    for (const left of Object.keys(ALL_CHECKED)) {
      const form = sendForm(check, NEWS);
      // Sent as a browser that does not hold back an unticked box would.
      const unheld: Form = {
        ...form,
        fields: form.fields.map((f) => ({ ...f, required: false, on: f.name in ALL_CHECKED ? f.name !== left : f.on })),
      };
      check = await admin.submit(unheld);
      expect(check.status, `sent without ${left}`).toBe(422);
    }
    const edit = await admin.submit(theForm(check, `/admin/mailing-lists/${NEWS}/compose/edit`));
    const kept = theForm(edit, `/admin/mailing-lists/${NEWS}/compose`);
    expect(kept.fields.filter((f) => f.name !== 'sendToken').map((f) => [f.name, f.value]))
      .toEqual([['subject', first], ['bodyText', bodyFor(first)]]);
    await drain();
    expect(ses.sentMessages, 'nothing goes before it is confirmed').toEqual([]);
    expect(isSuccess(await admin.submit(sendForm(await admin.submit(kept), NEWS), ALL_CHECKED))).toBe(true);
    await sendToList(TECH, 'Technical one', 2);
    for (const who of [mia, omar]) expect(subjectsTo(who.email)).toEqual([first, 'Technical one']);
    const received = delivered(mia.email, first);
    expect(received.bodyText).toBe(shown);
    expect(received.bodyText.startsWith(bodyFor(first))).toBe(true);

    // The send is archived with who sent it, and audited.
    const archive = theOnlyRow<{ id: string; mailing_list_id: string; sender_member_id: string; recipient_count: number; body_text: string }>(
      db, rowPin('email_archives', 'subject = ?', [first]));
    expect(archive).toMatchObject({ mailing_list_id: NEWS, sender_member_id: adminId, recipient_count: 2, body_text: shown });
    const sendAudits = auditsOf('mailing_list.broadcast_sent', adminId, NEWS)
      .map((a) => JSON.parse(String(a.metadata_json)) as { archiveId: string; recipients: number })
      .filter((a) => a.archiveId === archive.id);
    expect(sendAudits.map((a) => a.recipients)).toEqual([2]);
    expect(await recordOf(first)).toEqual({ copies: '2', sent: '2', bounced: '0', heldBack: '0' });

    // The second newsletter is already waiting to go when the bounce is read.
    await queueToList(NEWS, 'Newsletter two', 2);
    await report('Bounce', received.messageId, mia.email);
    await drain();
    expect((await recordOf(first)).bounced).toBe('1');
    expect(await recordOf('Technical one')).toMatchObject({ bounced: '0' });
    expect(await recordOf('Newsletter two')).toMatchObject({ sent: '1', bounced: '0', heldBack: '1' });
    expect(figures(await admin.visit(`/admin/mailing-lists/${NEWS}`))).toMatchObject({ Subscribed: '1', Bounced: '1', Complained: '0' });

    // Her page says why, and turning on another list brings nothing.
    const paused = await openPreferences(miaAtHome, mia);
    expect(recoverForms(paused, mia)).toHaveLength(1);
    const why = paused.html.split('<div class="card mb-2">').filter((c) => c.includes(`${preferencesOf(mia)}/recover`)).join('');
    expect(/<p>([^<]{20,})<\/p>/.exec(why), 'the reason beside the button').not.toBeNull();
    for (const list of [NEWS, TECH]) expect(stateOf(paused, list)).toMatch(BOUNCED);
    expect(recoverForms(await openPreferences(omarAtHome, omar), omar)).toEqual([]);
    expect(stateOf(await turnOn(miaAtHome, mia, EVENTS), EVENTS)).toMatch(BOUNCED);

    // Meanwhile she leaves one list from the message she received before.
    expect((await pressUnsubscribe(delivered(mia.email, 'Technical one').headers)).status).toBe(200);
    const left = await openPreferences(miaAtHome, mia);
    expect(stateOf(left, TECH)).toBe(OFF);
    expect(recoverForms(left, mia), 'the bounce itself stays').toHaveLength(1);
    await sendToList(NEWS, 'Newsletter three', 1);
    await sendToList(EVENTS, 'Events one', 1);
    expect(subjectsTo(mia.email)).toEqual([first, 'Technical one']);
    expect(subjectsTo(omar.email)).toEqual([first, 'Technical one', 'Newsletter two', 'Newsletter three', 'Events one']);

    // She asks, and opens the link on whatever device the mail reached.
    expect(isSuccess(await miaAtHome.submit(recoverForms(await openPreferences(miaAtHome, mia), mia)[0]))).toBe(true);
    // The provider drops mail to an address it holds blocked, this link too.
    expect(ses.liftedAddresses).toEqual([mia.email]);
    expect(auditsOf('email.recovery_requested', mia.id, mia.id)).toHaveLength(1);
    expect(auditsOf('email.address_recovered', mia.id, mia.id)).toHaveLength(0);
    await drain();
    const sinceAsking = inboxOf(mia.email).slice(2);
    expect(sinceAsking).toHaveLength(1);
    expect(stateOf(await openPreferences(miaAtHome, mia), NEWS), 'asking proves nothing').toMatch(BOUNCED);
    const back = await new Browser(app).visit(linkIn(sinceAsking[0].bodyText, /^\/verify\?/));
    expect([back.path, isSuccess(back)]).toEqual([preferencesOf(mia), true]);
    expect(auditsOf('email.address_recovered', mia.id, mia.id)).toHaveLength(1);

    const resumed = await openPreferences(miaAtHome, mia);
    expect([NEWS, EVENTS, TECH].map((l) => stateOf(resumed, l))).toEqual([ON, ON, OFF]);
    expect(recoverForms(resumed, mia)).toEqual([]);

    ses.clear();
    await sendToList(NEWS, 'Newsletter four', 2);
    await sendToList(EVENTS, 'Events two', 2);
    await sendToList(TECH, 'Technical two', 1);
    expect(subjectsTo(mia.email)).toEqual(['Newsletter four', 'Events two']);
    expect(subjectsTo(omar.email)).toEqual(['Newsletter four', 'Events two', 'Technical two']);
  });

  // Defect caught: a member who reported spam goes on being mailed; or can
  // never get a mailing back; or takes one back and is mailed by every list
  // they had reported.
  it('a member who reported spam takes back one list, and only that one resumes', async () => {
    const [sam, ivy] = [person('sam_reported'), person('ivy_steady')];
    const samAtHome = new Browser(app).signedInAs(sam);
    const ivyAtHome = new Browser(app).signedInAs(ivy);
    for (const list of [NEWS, TECH]) {
      await turnOn(samAtHome, sam, list);
      await turnOn(ivyAtHome, ivy, list);
    }
    const states = async (): Promise<string[]> => {
      const page = await openPreferences(samAtHome, sam);
      return [NEWS, TECH, REMINDERS].map((l) => stateOf(page, l));
    };
    await sendToList(NEWS, 'Spring newsletter', 2);
    expect(await states()).toEqual([ON, ON, ON]);
    await report('Complaint', delivered(sam.email, 'Spring newsletter').messageId, sam.email);

    await sendToList(NEWS, 'Summer newsletter', 1);
    await sendToList(TECH, 'Summer changes', 1);
    expect(subjectsTo(sam.email)).toEqual(['Spring newsletter']);
    expect(subjectsTo(ivy.email)).toEqual(['Spring newsletter', 'Summer newsletter', 'Summer changes']);
    for (const state of await states()) expect(state).toMatch(REPORTED);
    expect(figures(await admin.visit(`/admin/mailing-lists/${NEWS}`))).toMatchObject({ Subscribed: '1', Bounced: '0', Complained: '1' });

    expect(ses.liftedAddresses).toEqual([]);
    await turnOn(samAtHome, sam, NEWS);
    expect(ses.liftedAddresses).toEqual([sam.email]);
    expect(auditsOf('email.complaint_withdrawn', sam.id, sam.id)).toHaveLength(1);
    const [news, ...others] = await states();
    expect(news).toBe(ON);
    for (const other of others) expect(other).toMatch(REPORTED);

    ses.clear();
    await sendToList(NEWS, 'Autumn newsletter', 2);
    await sendToList(TECH, 'Autumn changes', 1);
    expect(subjectsTo(sam.email)).toEqual(['Autumn newsletter']);
    expect(subjectsTo(ivy.email)).toEqual(['Autumn newsletter', 'Autumn changes']);

    // The other list was waiting for its own choice, not lost.
    await turnOn(samAtHome, sam, TECH);
    await sendToList(TECH, 'Winter changes', 2);
    expect(subjectsTo(sam.email)).toEqual(['Autumn newsletter', 'Winter changes']);
    expect(auditsOf('email.complaint_withdrawn', sam.id, sam.id), 'one report, withdrawn once').toHaveLength(1);
  });

  // Defect caught: a member who has lost both their password and their mail has
  // no way back in, or gets in and is still sent nothing; or an administrator's
  // help alone restarts mail to an address nobody has shown to work.
  it('a locked-out bounced member gets in by the link an administrator sends, and the next newsletter arrives', async () => {
    const FORGOTTEN = 'the phrase nobody remembers';
    const CHOSEN = 'an entirely new phrase';
    const lou = person('lou_locked_out', await hashTestPassword(FORGOTTEN));
    const kai = person('kai_steady');
    await turnOn(new Browser(app).signedInAs(lou), lou, NEWS);
    await turnOn(new Browser(app).signedInAs(kai), kai, NEWS);
    await sendToList(NEWS, 'March newsletter', 2);
    await report('Bounce', delivered(lou.email, 'March newsletter').messageId, lou.email);
    ses.clear();

    // The administrator finds the member and sends the link from their record.
    const lookup = theForm(await admin.visit('/admin/members'), '/admin/members');
    expect(lookup.fields.map((f) => f.name)).toEqual(['q']);
    const found = await admin.visit(`${lookup.action}?${new URLSearchParams({ q: lou.email })}`);
    const record = await follow(admin, found, new RegExp(`^/admin/members/${lou.id}$`));
    expect(isSuccess(await admin.submit(theForm(record, `/admin/members/${lou.id}/reset-link`)))).toBe(true);
    expect(ses.liftedAddresses).toEqual([lou.email]);
    expect(auditsOf('auth.reset_link_sent', adminId, lou.id)).toHaveLength(1);
    await drain();
    const mail = inboxOf(lou.email);
    expect(mail).toHaveLength(1);
    // Security mail offers nothing to leave.
    expect(Object.keys(mail[0].headers ?? {})).toEqual([]);

    // Sending it proves nothing, so the list still passes the member by.
    await sendToList(NEWS, 'April newsletter', 1);
    expect(inboxOf(lou.email)).toHaveLength(1);
    expect(subjectsTo(kai.email)).toEqual(['April newsletter']);

    const browser = new Browser(app);
    const link = linkIn(mail[0].bodyText, /^\/password\/reset\?/);
    const after = await browser.submit(theForm(await browser.visit(link), link), { newPassword: CHOSEN, confirmPassword: CHOSEN });
    expect([after.path, isSuccess(after), browser.hasSession()]).toEqual(['/login', true, false]);
    expect(auditsOf('email.address_recovered', lou.id, lou.id)).toHaveLength(1);
    await browser.submit(theForm(after, '/login'), { email: lou.email, password: FORGOTTEN });
    expect(browser.hasSession(), 'the old password').toBe(false);
    await browser.submit(theForm(await browser.visit('/login'), '/login'), { email: lou.email, password: CHOSEN });
    expect(browser.hasSession(), 'the new password').toBe(true);
    const page = await openPreferences(browser, lou);
    expect(stateOf(page, NEWS)).toBe(ON);
    expect(recoverForms(page, lou)).toEqual([]);

    await drain();
    expect(inboxOf(lou.email), 'told the password changed').toHaveLength(2);
    await sendToList(NEWS, 'May newsletter', 2);
    expect(subjectsTo(lou.email).slice(2)).toEqual(['May newsletter']);
    expect(subjectsTo(kai.email)).toEqual(['April newsletter', 'May newsletter']);
  });

  // Defect caught: the mail program's unsubscribe control is refused, does
  // nothing, or takes the member off more than the one list; someone else is
  // taken off with them; its answer or a session tells a stranger something; or
  // a second press writes a second record.
  it('a member leaves one list from the mail program, and the next message on that list does not come', async () => {
    const [ana, bo] = [person('ana_leaving'), person('bo_steady')];
    const anaAtHome = new Browser(app).signedInAs(ana);
    const boAtHome = new Browser(app).signedInAs(bo);
    for (const list of [NEWS, TECH]) {
      await turnOn(anaAtHome, ana, list);
      await turnOn(boAtHome, bo, list);
    }
    await sendToList(NEWS, 'Before leaving', 2);
    const { headers } = delivered(ana.email, 'Before leaving');
    const oneClick = () => pressUnsubscribe(headers);
    const url = new URL(headers!['List-Unsubscribe'].slice(1, -1));
    expect(headers!['List-Unsubscribe']).not.toBe(delivered(bo.email, 'Before leaving').headers!['List-Unsubscribe']);

    // An address somebody altered is answered like any other, and leaves
    // nothing: rewritten to name another of her lists, or another member on the
    // same list, under the signature it came with, or with no token at all.
    const [named, signature] = url.searchParams.get('t')!.split('.');
    const rewritten = (from: string, to: string): URL => {
      const names = Buffer.from(named, 'base64url').toString('utf8');
      expect(names).toContain(from);
      const altered = new URL(url);
      altered.searchParams.set('t', `${Buffer.from(names.replace(from, to), 'utf8').toString('base64url')}.${signature}`);
      return altered;
    };
    const answers = [
      await postUnsubscribe(rewritten(NEWS, TECH)),
      await postUnsubscribe(rewritten(ana.id, bo.id)),
      await postUnsubscribe(new URL(url.pathname, url.origin)),
    ];
    for (const [browser, who] of [[anaAtHome, ana], [boAtHome, bo]] as const) {
      const before = await openPreferences(browser, who);
      expect([NEWS, TECH].map((l) => stateOf(before, l)), `${who.slug} after an altered address`).toEqual([ON, ON]);
    }
    expect(auditsOf('email.unsubscribed_one_click', ana.id, NEWS)).toHaveLength(0);

    // The mail program fires the control twice.
    answers.push(await oneClick(), await oneClick());
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(answers.map((a) => a.text)).size, 'one answer for every request').toBe(1);
    for (const a of answers) {
      expect(a.headers['set-cookie']).toBeUndefined();
      expect(a.headers['content-type'], 'the mail program shows its own confirmation, not a page').not.toMatch(/html/);
    }
    expect(auditsOf('email.unsubscribed_one_click', ana.id, NEWS)).toHaveLength(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'email.unsubscribed_one_click' AND actor_member_id IN (?, ?)")
      .get(ana.id, bo.id) as { n: number }).n, 'no other list or member').toBe(1);

    const after = await openPreferences(anaAtHome, ana);
    expect([NEWS, TECH].map((l) => stateOf(after, l))).toEqual([OFF, ON]);
    const others = await openPreferences(boAtHome, bo);
    expect([NEWS, TECH].map((l) => stateOf(others, l))).toEqual([ON, ON]);

    ses.clear();
    await sendToList(NEWS, 'After leaving', 1);
    await sendToList(TECH, 'Another list', 2);
    expect(subjectsTo(ana.email)).toEqual(['Another list']);
    expect(subjectsTo(bo.email)).toEqual(['After leaving', 'Another list']);
  });
});
