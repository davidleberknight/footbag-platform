/**
 * How the administrators hear, by mail, of what members are waiting for: the
 * daily list each of them gets, the one warning about an item left too long,
 * and an area whose items go to an address of its own. Members file the items
 * through the real forms, the scheduled jobs run day by day, and the two
 * administrators act from the links in the mail that was actually sent. Each
 * case checks who is told about which item, and who is not.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import { insertMailingListSubscription, insertMember } from '../fixtures/factories';
import { DAY_MS, HOUR_MS, dateOnly } from '../fixtures/clock';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { sesFeedbackEnvelope } from '../fixtures/snsEnvelopes';

const { dbPath } = setTestEnv('4995');

// Read once when the configuration loads, so it is set before the application
// is imported.
const FEEDBACK_QUEUE = 'https://sqs.us-east-1.amazonaws.com/000/footbag-test-queue-mail-feedback';
process.env.SES_FEEDBACK_QUEUE_URL = FEEDBACK_QUEUE;

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let runRegistryJob: typeof import('../../src/testkit/runRegistryJob').runRegistryJobNow;
let drainMail: () => Promise<void>;
let deliverFeedback: (envelope: string) => Promise<number>;
let restoreFeed: (() => void) | undefined;

const ANNA = { id: 'qm-anna', slug: 'qm_anna', name: 'Anna Halvorsen', email: 'qm-anna@example.com' };
const BEN = { id: 'qm-ben', slug: 'qm_ben', name: 'Ben Castellano', email: 'qm-ben@example.com' };
const MEMBERSHIP_ADDRESS = 'queue-membership@footbag.org';

// Each case has ten days of its own, all of them past, because the
// application's clock can be moved and the database's cannot. Noon keeps a few
// hours either way inside one calendar day.
const noonDaysAgo = (days: number) => Date.parse(`${dateOnly(Date.now() - days * DAY_MS)}T12:00:00.000Z`);
const STARTS = [noonDaysAgo(40), noonDaysAgo(30), noonDaysAgo(20)];

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: STARTS[0] - DAY_MS });
  db = createTestDb(dbPath);
  for (const a of [ANNA, BEN]) {
    insertMember(db, { id: a.id, slug: a.slug, real_name: a.name, login_email: a.email, is_admin: 1 });
    insertMailingListSubscription(db, { list_slug: 'admin-alerts', member_id: a.id });
  }
  const feedModule = await import('../../src/adapters/notificationFeedAdapter');
  const feed = feedModule.createStubNotificationFeedAdapter();
  feedModule.setNotificationFeedAdapterForTests(feed);
  restoreFeed = feedModule.resetNotificationFeedAdapterForTests;
  app = (await importApp())();
  const sesMod = await import('../../src/adapters/sesAdapter');
  sesMod.getSesAdapter();
  ses = sesMod.getStubSesAdapterForTests()!;
  ({ runRegistryJobNow: runRegistryJob } = await import('../../src/testkit/runRegistryJob'));
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  drainMail = async () => {
    while ((await operationsPlatformService.runEmailWorker()).claimed > 0) { /* the next batch */ }
  };
  deliverFeedback = async (envelope) => {
    feed.publishForTests(FEEDBACK_QUEUE, envelope);
    return (await operationsPlatformService.runNotificationFeeds()).handled;
  };
});

// Every administrator is mailed about every open item, so a case starts with
// none left over from another.
beforeEach(() => {
  db.prepare('DELETE FROM member_messages').run();
  db.prepare('DELETE FROM work_queue_items').run();
});

afterAll(() => {
  restoreFeed?.();
  vi.useRealTimers();
  db.close();
  cleanupTestDb(dbPath);
});

// ── People and pages ──────────────────────────────────────────────────────────

interface Person { id: string; slug: string; email: string }

function person(key: string, name: string): Person {
  const p = { id: `qm-${key}`, slug: `qm_${key}`, email: `qm-${key}@example.com` };
  insertMember(db, { id: p.id, slug: p.slug, login_email: p.email, real_name: name });
  return p;
}

// A session lasts a day, so each step logs in at the time it happens.
const as = (who: { id: string }) => new Browser(app).signedInAs(who);
const admin = (who: { id: string }) => new Browser(app).signedInAs(who, 'admin');

const hrefsOn = (page: Page) => [...page.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]));
const textOf = (page: Page) => decode(page.html);
const wasAccepted = (page: Page) => /class="form-success-banner"/.test(page.html);
const offers = (page: Page, action: string) => formsOn(page.html).some((f) => f.action === action);

interface Item {
  id: string; status: string; claimed_by_member_id: string | null; parked_by_member_id: string | null;
}
const itemRow = (id: string) => theOnlyRow<Item>(db, rowPin('work_queue_items', 'id = ?', [id]));

/** Send one request through the contact form and return the item it opened. */
async function ask(p: Person, category: string, message: string): Promise<string> {
  const path = `/members/${p.slug}/contact-admin`;
  const browser = as(p);
  const sent = await browser.submit(theForm(await browser.visit(path), path), { category, message });
  expect([sent.status, wasAccepted(sent)]).toEqual([200, true]);
  return theOnlyRow<Item>(db, rowPin('work_queue_items', 'entity_id = ?', [p.id])).id;
}

// ── Mail ──────────────────────────────────────────────────────────────────────

type Mail = (typeof ses)['sentMessages'][number];

/** Every message a step puts in the post. */
async function mailFrom(step: () => Promise<unknown>): Promise<Mail[]> {
  await drainMail();
  const before = new Set(ses.sentMessages);
  await step();
  await drainMail();
  return ses.sentMessages.filter((m) => !before.has(m));
}

/** The items a message links to. */
const listedIn = (m: Mail) => [...m.bodyText.matchAll(/\/admin\/work-queue\/(wq_[0-9a-z]+)/g)].map((x) => x[1]).sort();

/** Which items each address was sent, with one message at most for each. */
function itemsByAddress(mails: Mail[]): Record<string, string[]> {
  expect(new Set(mails.map((m) => m.to)).size, 'one message to an address').toBe(mails.length);
  return Object.fromEntries(mails.map((m) => [m.to, listedIn(m)]));
}

async function runJob(name: string): Promise<void> {
  const now = new Date();
  expect(await runRegistryJob(name, { now }), name).toMatchObject({ status: 'ran' });
}
const digest = () => mailFrom(() => runJob('SYS_Admin_Queue_Digest'));
const escalation = () => mailFrom(() => runJob('SYS_Admin_Queue_Escalation'));

/** Follow the one link in a message whose path begins this way. */
async function openFromMail(browser: Browser, mails: Mail[], to: string, path: string): Promise<Page> {
  const links = mails.filter((m) => m.to === to)
    .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^/\s]+(\/[^\s]*)/g)])
    .map((x) => x[1].replace(/\.$/, ''));
  expect(links, `the mail to ${to} links to ${path}`).toContain(path);
  const page = await browser.visit(path);
  expect([page.status, page.path]).toEqual([200, path.split('?')[0]]);
  return page;
}

const item = (id: string) => `/admin/work-queue/${id}`;

/** Claim an item from its own page. */
async function claim(browser: Browser, page: Page, id: string): Promise<void> {
  const done = await browser.submit(theForm(page, `${item(id)}/claim`));
  expect([done.status, wasAccepted(done)]).toEqual([200, true]);
}

const sorted = (...ids: string[]) => [...ids].sort();

describe('the mail that tells administrators what is waiting', () => {
  // Defect caught: two administrators are both sent an item one of them is
  // already doing, or an item nobody is doing any more is sent to neither.
  it('lists each open item to both, then only to whoever claimed it, until the claim lapses', async () => {
    const start = STARTS[0];
    vi.setSystemTime(start);
    const waiting = await ask(person('waiting', 'Mirela Dragan'), 'tier_status_question', 'What tier am I, says the osprey');
    const linking = await ask(person('linking', 'Jorma Kettunen'), 'identity_link_issue', 'I had an account with an ibis');
    const other = await ask(person('other', 'Noor Haddad'), 'other', 'A question about the lynx');

    vi.setSystemTime(start + HOUR_MS);
    const first = await digest();
    expect(itemsByAddress(first)).toEqual({
      [ANNA.email]: sorted(waiting, linking, other), [BEN.email]: sorted(waiting, linking, other),
    });
    for (const mail of first) expect(`${mail.subject}\n${mail.bodyText}`).not.toMatch(/osprey|ibis|lynx/);
    expect(await digest(), 'one list a day').toEqual([]);

    // Anna opens her mail's link to one item and claims it.
    vi.setSystemTime(start + 2 * HOUR_MS);
    const anna = admin(ANNA);
    await claim(anna, await openFromMail(anna, first, ANNA.email, item(waiting)), waiting);
    expect(itemRow(waiting).claimed_by_member_id).toBe(ANNA.id);

    // Ben finds it taken, and sets aside the link request. Only that kind of
    // item can be set aside.
    const ben = admin(BEN);
    const queue = await openFromMail(ben, first, BEN.email, '/admin/work-queue');
    expect(hrefsOn(queue).some((h) => h.startsWith(item(waiting)))).toBe(true);
    const taken = await openFromMail(ben, first, BEN.email, item(waiting));
    expect(textOf(taken)).toContain(ANNA.name);
    expect(offers(taken, `${item(waiting)}/claim`)).toBe(false);
    expect(offers(taken, `${item(waiting)}/park`)).toBe(false);
    const asideNote = 'Waiting for the heron archive';
    const aside = await ben.submit(
      theForm(await openFromMail(ben, first, BEN.email, item(linking)), `${item(linking)}/park`), { note: asideNote },
    );
    expect([aside.status, wasAccepted(aside)]).toEqual([200, true]);
    const working = await ben.visit('/admin/work-queue?kind=waiting');
    expect(hrefsOn(working).some((h) => h.startsWith(item(linking)))).toBe(false);
    const parked = await ben.visit(hrefsOn(working).find((h) => h.startsWith('/admin/work-queue/parked'))!);
    expect(hrefsOn(parked).some((h) => h.startsWith(item(linking)))).toBe(true);
    expect(textOf(parked)).toContain(asideNote);
    expect(textOf(parked)).toContain(BEN.name);

    vi.setSystemTime(start + DAY_MS);
    const second = await digest();
    expect(itemsByAddress(second)).toEqual({ [ANNA.email]: sorted(waiting, other), [BEN.email]: [other] });

    // Anna takes the last one too, so Ben has nothing left to be told.
    vi.setSystemTime(start + DAY_MS + HOUR_MS);
    const annaAgain = admin(ANNA);
    await claim(annaAgain, await openFromMail(annaAgain, second, ANNA.email, item(other)), other);
    vi.setSystemTime(start + 2 * DAY_MS);
    expect(itemsByAddress(await digest())).toEqual({ [ANNA.email]: sorted(waiting, other) });

    // Three days after the first claim it no longer holds, and the second does.
    vi.setSystemTime(start + 3 * DAY_MS + 3 * HOUR_MS);
    const lapsed = await digest();
    expect(itemsByAddress(lapsed)).toEqual({ [ANNA.email]: sorted(waiting, other), [BEN.email]: [waiting] });
    const benAgain = admin(BEN);
    const free = await openFromMail(benAgain, lapsed, BEN.email, item(waiting));
    expect(textOf(free), 'it still says who had it').toContain(ANNA.name);
    await claim(benAgain, free, waiting);
    expect(itemRow(waiting).claimed_by_member_id).toBe(BEN.id);
    vi.setSystemTime(start + 4 * DAY_MS);
    expect(itemsByAddress(await digest())).toEqual({ [ANNA.email]: [other], [BEN.email]: [waiting] });
  });

  // Defect caught: an item nobody takes up is never pointed out, or the
  // administrators are sent the same warning every day until they ignore it.
  it('points out an item left too long once, and not one waiting on the member', async () => {
    const start = STARTS[1];
    vi.setSystemTime(start);
    const neglected = await ask(person('neglected', 'Tariq Osman'), 'other', 'Is anyone there, asks the marten');
    const asker = person('asker', 'Ingrid Solberg');
    const questioned = await ask(asker, 'identity_link_issue', 'I am the stoat of old');
    const heldPerson = person('held', 'Pavel Novotny');
    const held = await ask(heldPerson, 'other', 'About the badger');
    const setAside = await ask(person('aside', 'Oskar Lindgren'), 'identity_link_issue', 'I was a pine otter');

    // One item is put to its member, one is set aside and so never pointed
    // out below, and another is claimed the next day.
    const anna = admin(ANNA);
    const parked = await anna.submit(theForm(await anna.visit(item(setAside)), `${item(setAside)}/park`));
    expect([parked.status, wasAccepted(parked)]).toEqual([200, true]);
    expect(itemRow(setAside)).toMatchObject({ status: 'open', parked_by_member_id: ANNA.id });
    const asked = await anna.submit(theForm(await anna.visit(item(questioned)), `${item(questioned)}/ask-member`), {
      expectedAnswerKind: 'acknowledge', subject: 'Your account', body: 'Which year did you join?',
    });
    expect(asked.status).toBe(200);
    vi.setSystemTime(start + DAY_MS);
    const annaNext = admin(ANNA);
    await claim(annaNext, await annaNext.visit(item(held)), held);

    vi.setSystemTime(start + 3 * DAY_MS - HOUR_MS);
    expect(await escalation(), 'not yet three days').toEqual([]);

    vi.setSystemTime(start + 3 * DAY_MS + HOUR_MS);
    const warned = await escalation();
    expect(itemsByAddress(warned)).toEqual({ [ANNA.email]: [neglected], [BEN.email]: [neglected] });
    expect(await escalation(), 'once').toEqual([]);

    // The dashboard counts what has waited that long with nobody on it.
    const ben = admin(BEN);
    expect(textOf(await ben.visit('/admin'))).toMatch(/3 open, oldest 3 days; 2 unclaimed past 3 days/);
    const recent = await ask(person('recent', 'Yusra Karim'), 'other', 'And the polecat?');

    // The claim lapses a day later and that item is pointed out in its turn;
    // the first is not named again.
    vi.setSystemTime(start + 4 * DAY_MS + HOUR_MS);
    expect(itemsByAddress(await escalation())).toEqual({ [ANNA.email]: [held], [BEN.email]: [held] });
    vi.setSystemTime(start + 5 * DAY_MS + HOUR_MS);
    expect(await escalation(), 'nothing new, no mail').toEqual([]);

    // Once the member has answered, their item is waiting on the
    // administrators again; it goes in one mail with the newest.
    const askerBrowser = as(asker);
    const answerPath = `/members/${asker.slug}/questions`;
    const questions = await askerBrowser.visit(answerPath);
    const answerForm = formsOn(questions.html).find((f) => f.action.startsWith(`${answerPath}/`))!;
    const answered = await askerBrowser.submit(theForm(questions, answerForm.action), { note: 'In 1998' });
    expect([answered.status, wasAccepted(answered)]).toEqual([200, true]);
    vi.setSystemTime(start + 7 * DAY_MS);
    expect(itemsByAddress(await escalation())).toEqual({
      [ANNA.email]: sorted(questioned, recent), [BEN.email]: sorted(questioned, recent),
    });
    vi.setSystemTime(start + 8 * DAY_MS);
    expect(await escalation()).toEqual([]);
  });

  // Defect caught: an area's items are mailed both to its own address and to
  // every administrator, or, once that address stops working, to nobody.
  it('sends an area\'s items to its own address while that is on, and back to everyone after a bounce', async () => {
    const start = STARTS[2];
    const PARAMETERS = '/admin/system-parameters';
    const SWITCH = 'work_queue_topic_route_membership';
    const switchOn = (page: Page) => theForm(page, PARAMETERS).fields.find((f) => f.name === SWITCH)?.value;
    vi.setSystemTime(start);
    const membership = await ask(person('area', 'Lucia Ferrante'), 'other', 'My tier, asks the wombat');
    const moderation = await ask(person('report', 'Emre Yildiz'), 'community_standards', 'A rude word near the quokka');

    vi.setSystemTime(start + HOUR_MS);
    const everything = { [ANNA.email]: sorted(membership, moderation), [BEN.email]: sorted(membership, moderation) };
    expect(itemsByAddress(await digest()), 'off until someone turns it on').toEqual(everything);

    // Anna claims a further item of that area, so the area need not hear of it.
    const anna = admin(ANNA);
    const taken = await ask(person('taken', 'Ines Moreau'), 'other', 'My profile, asks the vole');
    await claim(anna, await anna.visit(item(taken)), taken);

    // She turns the area's switch on, on the settings page.
    const settings = await anna.visit(PARAMETERS);
    expect(switchOn(settings)).toBe('0');
    const saved = await anna.submit(theForm(settings, PARAMETERS), { [SWITCH]: '1', reason: 'The group is ready.' });
    expect([saved.status, switchOn(saved)]).toEqual([200, '1']);

    vi.setSystemTime(start + DAY_MS);
    const routed = await digest();
    expect(itemsByAddress(routed)).toEqual({
      [MEMBERSHIP_ADDRESS]: [membership], [ANNA.email]: [moderation], [BEN.email]: [moderation],
    });
    const ben = admin(BEN);
    const list = await openFromMail(ben, routed, MEMBERSHIP_ADDRESS, '/admin/work-queue?topic=membership');
    expect(hrefsOn(list).some((h) => h.startsWith(item(membership)))).toBe(true);
    expect(hrefsOn(list).some((h) => h.startsWith(item(moderation)))).toBe(false);

    // The provider reports that the address does not take mail, and says so twice.
    vi.setSystemTime(start + DAY_MS + HOUR_MS);
    const bounced = routed.find((m) => m.to === MEMBERSHIP_ADDRESS)!;
    const bounce = sesFeedbackEnvelope({
      notificationType: 'Bounce',
      mail: { messageId: bounced.messageId },
      bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: MEMBERSHIP_ADDRESS }] },
    }, { messageId: 'sns-area-bounced' });
    const alerts = await mailFrom(async () => {
      expect(await deliverFeedback(bounce)).toBe(1);
      expect(await deliverFeedback(bounce)).toBe(1);
    });
    expect(alerts.map((m) => m.to).sort(), 'one alert each').toEqual([ANNA.email, BEN.email]);
    for (const alert of alerts) expect(`${alert.subject} ${alert.bodyText}`).toMatch(/membership/i);
    expect(switchOn(await admin(BEN).visit(PARAMETERS))).toBe('0');

    vi.setSystemTime(start + 2 * DAY_MS);
    expect(itemsByAddress(await digest()), 'back in the administrators\' lists').toEqual({
      ...everything, [ANNA.email]: sorted(membership, moderation, taken),
    });
  });
});
