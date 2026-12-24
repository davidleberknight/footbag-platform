/**
 * Getting into an account, and keeping others out of it, followed whole: each
 * case logs in on the login page, opens the links that were actually mailed,
 * submits the forms the pages render, and carries on until the person is where
 * they were trying to be. Along the way it checks what they see, what is saved,
 * mailed and audited, and what somebody else holding an old session, link or
 * password then meets.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import { insertMember } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { armWriteFault } from '../fixtures/faultInjection';
import { HOUR_MS, MINUTE_MS } from '../fixtures/clock';
import { rowPin, theOnlyRow, snapshotIds, rowsAddedSince, oneRowAddedSince } from '../fixtures/rowPinning';
import { expectLoggedError } from '../setup-env';

const { dbPath } = setTestEnv('7551');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
let deliverQueuedMail: () => Promise<void>;

const FIRST_PASSWORD = 'the first pass phrase';
const NEW_PASSWORD = 'an entirely new phrase';
const WRONG_LOGIN = 'Invalid email or password. Please try again.';
const FORGOT = '/password/forgot';

beforeAll(async () => {
  db = createTestDb(dbPath);
  app = (await importApp())();
  const sesMod = await import('../../src/adapters/sesAdapter');
  sesMod.getSesAdapter();
  ses = sesMod.getStubSesAdapterForTests()!;
  const { simulatedEmailService } = await import('../../src/services/simulatedEmailService');
  deliverQueuedMail = () => simulatedEmailService.drainCapturedMail();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

// Only the clock the site reads is moved, and only when a case moves it.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });
const letPass = (ms: number) => vi.setSystemTime(Date.now() + ms);

// ── People and what they do ───────────────────────────────────────────────────

interface Person { id: string; slug: string; email: string }

async function aMember(slug: string, email = `${slug.replace(/_/g, '-')}@example.com`): Promise<Person> {
  const id = insertMember(db, { slug, login_email: email, password_hash: await hashTestPassword(FIRST_PASSWORD) });
  return { id, slug, email };
}

/** The site as reached from another internet connection than the usual one. */
const siteFrom = (address: string) => ((req: IncomingMessage, res: ServerResponse) => {
  Object.defineProperty(req.socket, 'remoteAddress', { value: address, configurable: true });
  (app as unknown as RequestListener)(req, res);
}) as unknown as typeof app;

const profileOf = (p: Person) => `/members/${p.slug}`;
const changePageOf = (p: Person) => `/members/${p.slug}/edit/password`;

async function logIn(browser: Browser, p: Person, password: string): Promise<Page> {
  return browser.submit(theForm(await browser.visit('/login'), '/login'), { email: p.email, password });
}

/** Logged in on their own page, with the confirmation showing there. */
function expectLoggedIn(browser: Browser, page: Page, p: Person): void {
  expect([page.status, page.path]).toEqual([200, profileOf(p)]);
  expect(page.html).toContain('flash-login');
  expect(browser.hasSession()).toBe(true);
}

async function loggedInBrowser(p: Person, password = FIRST_PASSWORD): Promise<Browser> {
  const browser = new Browser(app);
  expectLoggedIn(browser, await logIn(browser, p, password), p);
  return browser;
}

async function expectWrongPassword(p: Person, password: string): Promise<void> {
  const browser = new Browser(app);
  const refused = await logIn(browser, p, password);
  expect([refused.status, refused.path]).toEqual([200, '/login']);
  expect(refused.html).toContain(WRONG_LOGIN);
  expect(browser.hasSession()).toBe(false);
}

/** Opening a member page asks this browser to log in. */
async function expectShutOut(browser: Browser, p: Person): Promise<void> {
  const page = await browser.visit(changePageOf(p));
  expect([page.status, page.path]).toEqual([200, '/login']);
}

async function expectStillIn(browser: Browser, p: Person): Promise<void> {
  const page = await browser.visit(changePageOf(p));
  expect([page.status, page.path]).toEqual([200, changePageOf(p)]);
}

// ── Mail ──────────────────────────────────────────────────────────────────────

const mailTo = (email: string) => ses.sentMessages.filter((m) => m.to.toLowerCase() === email);

const linksMailedTo = (email: string, kind: '/password/reset?t=' | '/verify?t=') => mailTo(email)
  .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^\s/]+(\/[\w/?=-]+)/g)].map((x) => x[1]))
  .filter((link) => link.startsWith(kind));

/** Ask for a reset link on a page that offers it and take the one mailed. */
async function requestResetLink(p: Person, browser = new Browser(app), from?: Page): Promise<string> {
  // A second request within the minute is the first one submitted twice.
  letPass(2 * MINUTE_MS);
  const before = linksMailedTo(p.email, '/password/reset?t=');
  const sent = await browser.submit(theForm(from ?? await browser.visit(FORGOT), FORGOT), { email: p.email });
  expect(sent.status).toBe(200);
  const fresh = linksMailedTo(p.email, '/password/reset?t=').filter((l) => !before.includes(l));
  expect(fresh, `one new reset link mailed to ${p.email}`).toHaveLength(1);
  return fresh[0];
}

const passwordForms = (page: Page) => formsOn(page.html)
  .filter((f) => f.fields.some((x) => x.type === 'password'));

/** A refusal, no password form, and a way to ask for another link. */
function expectDeadLink(page: Page, status: number): void {
  expect(page.status).toBe(status);
  expect(page.html).toContain('form-error-banner');
  expect(page.html).not.toContain('form-success-banner');
  expect(passwordForms(page)).toEqual([]);
  expect([...page.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]))).toContain(FORGOT);
}

async function openLiveLink(link: string, browser = new Browser(app)): Promise<Page> {
  const page = await browser.visit(link);
  expect(page.status).toBe(200);
  expect(passwordForms(page)).toHaveLength(1);
  return page;
}

/** Set a password from the link's page: the login page says so, logged out. */
async function completeReset(browser: Browser, page: Page, password: string): Promise<Page> {
  // The form posts to the page's own address, whose query carries the link's code.
  const [{ action }] = passwordForms(page);
  expect(action).toMatch(/^\/password\/reset\?t=[\w-]+$/);
  const done = await browser.submit(theForm(page, action), { newPassword: password, confirmPassword: password });
  expect([done.status, done.path]).toEqual([200, '/login']);
  expect(done.html).toContain('form-success-banner');
  expect(browser.hasSession()).toBe(false);
  return done;
}

// ── What is on file ───────────────────────────────────────────────────────────

interface Credentials { password_hash: string; password_version: number }
const credentialsOf = (p: Person): Credentials => {
  const { password_hash, password_version } = theOnlyRow<Credentials>(db, rowPin('members', 'id = ?', [p.id]));
  return { password_hash, password_version };
};
const versionOf = (p: Person) => credentialsOf(p).password_version;

const outboxOf = (p: Person) => rowPin('outbox_emails', 'recipient_member_id = ?', [p.id]);
const auditOf = (p: Person) => rowPin('audit_entries', 'entity_id = ? OR actor_member_id = ?', [p.id, p.id]);

interface Records { credentials: Credentials; mail: Set<string>; audit: Set<string> }
const recordsOf = (p: Person): Records => ({
  credentials: credentialsOf(p), mail: snapshotIds(db, outboxOf(p)), audit: snapshotIds(db, auditOf(p)),
});

/** One new version, one confirmation mailed, one audit row, no password in either. */
async function expectPasswordChangeRecorded(p: Person, before: Records, action: string): Promise<void> {
  const now = credentialsOf(p);
  expect(now.password_version).toBe(before.credentials.password_version + 1);
  expect(now.password_hash).not.toBe(before.credentials.password_hash);
  expect(now.password_hash).toMatch(/^\$argon2id\$/);

  const queued = oneRowAddedSince<{ recipient_email: string }>(db, outboxOf(p), before.mail);
  expect(queued.recipient_email).toBe(p.email);
  const deliveredBefore = mailTo(p.email).length;
  await deliverQueuedMail();
  const delivered = mailTo(p.email).slice(deliveredBefore);
  expect(delivered).toHaveLength(1);

  const row = oneRowAddedSince<Record<string, unknown>>(db, auditOf(p), before.audit);
  expect(row).toMatchObject({ action_type: action, entity_id: p.id });
  expect(Number.isNaN(Date.parse(String(row.occurred_at)))).toBe(false);
  for (const secret of [FIRST_PASSWORD, NEW_PASSWORD, now.password_hash, before.credentials.password_hash]) {
    expect(JSON.stringify(row), 'no password in the audit row').not.toContain(secret);
    expect(delivered[0].bodyText, 'no password in the mail').not.toContain(secret);
  }
}

describe('a member changes the password while logged in', () => {
  // Defect caught: somebody the member meant to shut out stays in through an
  // open session, an older reset link or the old password; or the member is
  // logged out by their own change, or is never told of it.
  it('shuts out whoever else is in the account and keeps this browser logged in', async () => {
    const p = await aMember('intruder_member');
    const own = await loggedInBrowser(p);
    const other = await loggedInBrowser(p);
    const links = [await requestResetLink(p), await requestResetLink(p)];
    // Somebody already has each link open, its form ready to submit.
    const visitor = new Browser(app);
    const openForms = [await openLiveLink(links[0], visitor), await openLiveLink(links[1], visitor)];
    await expectStillIn(other, p);

    const before = recordsOf(p);
    const changed = await own.submit(theForm(await own.visit(changePageOf(p)), changePageOf(p)), {
      oldPassword: FIRST_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    expect([changed.status, changed.path]).toEqual([200, changePageOf(p)]);
    expect(changed.html).toContain('form-success-banner');
    await expectPasswordChangeRecorded(p, before, 'auth.password_change');
    const after = recordsOf(p);

    await expectStillIn(own, p);
    await expectShutOut(other, p);

    for (const [i, link] of links.entries()) {
      expectDeadLink(await visitor.visit(link), 400);
      for (const password of ['somebody elses phrase', NEW_PASSWORD]) {
        const refused = await visitor.submit(theForm(openForms[i], link), {
          newPassword: password, confirmPassword: password,
        });
        expectDeadLink(refused, 422);
      }
    }
    expect(recordsOf(p)).toEqual(after);

    await expectWrongPassword(p, FIRST_PASSWORD);
    await loggedInBrowser(p, NEW_PASSWORD);
    await expectStillIn(own, p);
  });

  // Defect caught: the change fails after the reset links were cancelled, so the
  // password is unchanged and the member's other way back in is silently dead.
  it('leaves everything as it was, reset links included, when the confirmation cannot be queued', async () => {
    const p = await aMember('unqueued_member');
    const own = await loggedInBrowser(p);
    const links = [await requestResetLink(p), await requestResetLink(p)];
    const before = recordsOf(p);

    const form = theForm(await own.visit(changePageOf(p)), changePageOf(p));
    expectLoggedError('strict send: outbox enqueue failed');
    const fault = armWriteFault(dbPath, {
      table: 'outbox_emails', op: 'INSERT', when: `NEW.recipient_member_id = '${p.id}'`,
    });
    let failed: Page;
    try {
      failed = await own.submit(form, {
        oldPassword: FIRST_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
      });
    } finally {
      fault.disarm();
    }
    expect([failed.status, failed.path]).toEqual([503, changePageOf(p)]);
    expect(failed.html).toContain('form-error-banner');
    expect(failed.html).not.toContain('form-success-banner');
    expect(recordsOf(p)).toEqual(before);
    await expectStillIn(own, p);

    const phone = new Browser(app);
    await openLiveLink(links[0], phone);
    await completeReset(phone, await openLiveLink(links[1], phone), NEW_PASSWORD);
    expect(versionOf(p)).toBe(before.credentials.password_version + 1);
    expectLoggedIn(phone, await logIn(phone, p, NEW_PASSWORD), p);
    expectDeadLink(await phone.visit(links[0]), 400);
  });

  // Defect caught: a refused change is taken for a done one, alters something on
  // the way, or hands back a form that can no longer succeed.
  it('names each refusal, changes nothing, and succeeds from the form the last one showed', async () => {
    const p = await aMember('refused_member');
    const browser = await loggedInBrowser(p);
    const before = recordsOf(p);
    let page = await browser.visit(changePageOf(p));
    expect(passwordForms(page).map((f) => f.fields.filter((x) => x.type === 'password').map((x) => x.name)))
      .toEqual([['oldPassword', 'newPassword', 'confirmPassword']]);

    const attempts = [
      { typed: ['not my password', NEW_PASSWORD, NEW_PASSWORD], says: /Current password is incorrect/ },
      { typed: [FIRST_PASSWORD, 'short7!', 'short7!'], says: /New password does not meet requirements: [^<]*\b8\b/ },
      { typed: [FIRST_PASSWORD, NEW_PASSWORD, 'a different new phrase'], says: /Passwords do not match/ },
      // The member is told the new one must differ from the current one.
      { typed: [FIRST_PASSWORD, FIRST_PASSWORD, FIRST_PASSWORD], says: /different from your current password/ },
    ];
    for (const { typed: [oldPassword, newPassword, confirmPassword], says } of attempts) {
      page = await browser.submit(theForm(page, changePageOf(p)), { oldPassword, newPassword, confirmPassword });
      expect(page.status, String(says)).toBe(422);
      expect(page.html).toMatch(says);
      expect(page.html).toContain('form-error-banner');
      expect(page.html).not.toContain('form-success-banner');
      expect(recordsOf(p), String(says)).toEqual(before);
    }
    await expectStillIn(browser, p);

    const done = await browser.submit(theForm(page, changePageOf(p)), {
      oldPassword: FIRST_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    expect([done.status, done.path]).toEqual([200, changePageOf(p)]);
    expect(done.html).toContain('form-success-banner');
    await expectPasswordChangeRecorded(p, before, 'auth.password_change');

    await browser.submit(theForm(done, '/logout'));
    expect(browser.hasSession()).toBe(false);
    await expectWrongPassword(p, FIRST_PASSWORD);
    expectLoggedIn(browser, await logIn(browser, p, NEW_PASSWORD), p);
  });
});

describe('a member resets the password from a mailed link', () => {
  // Defect caught: resetting to the password the account already had is refused,
  // or is taken for a repeat of an earlier reset and leaves other sessions and
  // links alive.
  it('accepts the password the account already had, as a reset like any other', async () => {
    const p = await aMember('same_password_member');
    const elsewhere = await loggedInBrowser(p);
    const links = [await requestResetLink(p), await requestResetLink(p)];
    const before = recordsOf(p);
    await expectStillIn(elsewhere, p);

    const browser = new Browser(app);
    const loginPage = await completeReset(browser, await openLiveLink(links[1], browser), FIRST_PASSWORD);
    await expectPasswordChangeRecorded(p, before, 'auth.password_reset');

    await expectShutOut(elsewhere, p);
    expectDeadLink(await new Browser(app).visit(links[0]), 400);
    expectLoggedIn(browser, await browser.submit(theForm(loginPage, '/login'), {
      email: p.email, password: FIRST_PASSWORD,
    }), p);
  });

  // Defect caught: a person who opens the mail too late is stuck at the refusal,
  // because the way it offers leads nowhere or mails nothing that works.
  it('takes someone whose link ran out from the refusal to a new link and into the account', async () => {
    const p = await aMember('late_reader');
    const browser = new Browser(app);
    const expired = await requestResetLink(p, browser);
    letPass(HOUR_MS - MINUTE_MS);
    await openLiveLink(expired, browser);
    letPass(2 * MINUTE_MS);
    const refused = await browser.visit(expired);
    expectDeadLink(refused, 400);

    const fresh = await requestResetLink(p, browser, await browser.visit(FORGOT));
    const loginPage = await completeReset(browser, await openLiveLink(fresh, browser), NEW_PASSWORD);
    expect(versionOf(p)).toBe(2);
    expectLoggedIn(browser, await browser.submit(theForm(loginPage, '/login'), {
      email: p.email, password: NEW_PASSWORD,
    }), p);
    expectDeadLink(await browser.visit(expired), 400);
  });
});

describe('a member keeps mistyping the password at login', () => {
  // Defect caught: the wait can be walked past with the right password, ends
  // with the shorter counting window, never ends, or locks out somebody else.
  it('refuses even the right password until the wait is over, then lets them in', async () => {
    const p = await aMember('mistyping_member');
    const bystander = await aMember('bystander_member');
    const browser = new Browser(app);
    let page = await browser.visit('/login');
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      page = await browser.submit(theForm(page, '/login'), { email: p.email, password: 'mistyped again' });
      expect(page.status, `attempt ${attempt}`).toBe(200);
      expect(page.html, `attempt ${attempt}`).toContain(WRONG_LOGIN);
    }

    const tryRightPassword = async () => {
      page = await browser.submit(theForm(page, '/login'), { email: p.email, password: FIRST_PASSWORD });
      return page;
    };
    const expectHeldOff = async () => {
      const held = await tryRightPassword();
      expect(held.status).toBe(429);
      expect(held.html).toContain('form-error-banner');
      expect(Number(held.first.headers['retry-after'])).toBeGreaterThan(0);
      expect(browser.hasSession()).toBe(false);
    };
    await expectHeldOff();
    await loggedInBrowser(bystander);

    // The fifteen minutes the attempts are counted over have gone by; the
    // thirty-minute wait has not.
    letPass(16 * MINUTE_MS);
    await expectHeldOff();
    letPass(13 * MINUTE_MS);
    await expectHeldOff();

    letPass(2 * MINUTE_MS);
    expectLoggedIn(browser, await tryRightPassword(), p);
    await expectStillIn(browser, p);
  });

  // Defect caught: the site says to log in with the new password and then
  // refuses it, because the wait for the old one is still running, here or on
  // another connection; or asking for a link, a refused reset, or the reset of
  // somebody else, even one whose address begins the same way, ends a wait.
  it('lets them in with a new password at once when they reset it during the wait', async () => {
    const p = await aMember('resetting_member');
    const other = await aMember('still_waiting_member');
    const neighbour = await aMember('neighbour_member', `${p.email}.au`);
    const busyNeighbour = await aMember('busy_neighbour_member', `${p.email}.uk`);
    const phone = new Browser(siteFrom('203.0.113.9'));
    const browser = new Browser(app);
    const attempt = (who: Person, password: string) => logIn(browser, who, password);
    // Enough tries to start the wait on this connection and to use up the
    // thirty an hour allowed on one account from everywhere.
    for (let i = 1; i <= 30; i += 1) await attempt(p, 'mistyped again');
    for (let i = 1; i <= 30; i += 1) await attempt(busyNeighbour, 'mistyped again');
    for (let i = 1; i <= 10; i += 1) {
      await attempt(other, 'mistyped again');
      await attempt(neighbour, 'mistyped again');
      await logIn(phone, p, 'mistyped again');
    }
    expect((await attempt(p, FIRST_PASSWORD)).status).toBe(429);
    expect((await attempt(other, FIRST_PASSWORD)).status).toBe(429);

    const link = await requestResetLink(p, browser);
    expect((await attempt(p, FIRST_PASSWORD)).status).toBe(429);

    const linkPage = await openLiveLink(link, browser);
    const mismatched = await browser.submit(theForm(linkPage, link), {
      newPassword: NEW_PASSWORD, confirmPassword: 'a different new phrase',
    });
    expect(mismatched.status).toBe(422);
    expect((await attempt(p, FIRST_PASSWORD)).status, 'after a mismatched reset').toBe(429);

    const loginPage = await completeReset(browser, mismatched, NEW_PASSWORD);
    expectLoggedIn(browser, await browser.submit(theForm(loginPage, '/login'), {
      email: p.email, password: NEW_PASSWORD,
    }), p);
    expectLoggedIn(phone, await logIn(phone, p, NEW_PASSWORD), p);
    for (const waiting of [other, neighbour]) {
      expect((await logIn(new Browser(app), waiting, FIRST_PASSWORD)).status, waiting.email).toBe(429);
    }
    // A connection never used before is refused only by the account's own limit.
    const unused = new Browser(siteFrom('203.0.113.10'));
    expect((await logIn(unused, busyNeighbour, FIRST_PASSWORD)).status, busyNeighbour.email).toBe(429);

    // The spent link, tried again during a later wait, ends nothing.
    const later = new Browser(app);
    for (let i = 1; i <= 10; i += 1) await logIn(later, p, 'mistyped again');
    expectDeadLink(await later.submit(theForm(linkPage, link), {
      newPassword: 'somebody elses phrase', confirmPassword: 'somebody elses phrase',
    }), 422);
    expect((await logIn(later, p, NEW_PASSWORD)).status, 'after a dead link').toBe(429);
  });

  // Defect caught: a reset made before any wait began leaves the old mistakes
  // counted, so one more slip with the new password starts a wait.
  it('counts attempts afresh after a reset made before any wait began', async () => {
    const p = await aMember('nearly_waiting_member');
    const browser = new Browser(app);
    const mistypeNineTimes = async () => {
      for (let i = 1; i <= 9; i += 1) {
        expect((await logIn(browser, p, 'mistyped again')).status, `attempt ${i}`).toBe(200);
      }
    };
    await mistypeNineTimes();
    await completeReset(browser, await openLiveLink(await requestResetLink(p, browser), browser), NEW_PASSWORD);
    await mistypeNineTimes();
    expectLoggedIn(browser, await logIn(browser, p, NEW_PASSWORD), p);
  });
});

describe('a prospective member stops part way through signing up', () => {
  const FIRST_TASK = '/register/wizard/personal_details';
  const NEXT_TASK = '/register/wizard/legacy_claim';

  // Defect caught: somebody still signing up cannot log out of a shared
  // computer, or loses their place when they come back.
  it('logs out of the wizard, and logging in again resumes at the first unanswered task', async () => {
    const email = 'pausing-registrant@example.com';
    const browser = new Browser(app);
    await browser.submit(theForm(await browser.visit('/register'), '/register'), {
      givenNames: 'Tuulikki', familyName: 'Haavisto', email,
      password: FIRST_PASSWORD, confirmPassword: FIRST_PASSWORD, bylaws_agreed: '1',
    });
    const [link] = linksMailedTo(email, '/verify?t=');
    const start = await browser.visit(link);
    expect([start.status, start.path]).toEqual([200, FIRST_TASK]);
    const { id, slug } = theOnlyRow<{ id: string; slug: string }>(
      db, rowPin('members', 'login_email_normalized = ?', [email]),
    );
    const p = { id, slug, email };

    const answered = await browser.submit(theForm(start, `${FIRST_TASK}/submit`), {
      city: 'Oulu', country: 'Finland', birthDay: '4', birthMonth: '6', birthYear: '1984',
    });
    expect([answered.status, answered.path]).toEqual([200, NEXT_TASK]);

    const home = await browser.submit(theForm(answered, '/logout'));
    expect([home.status, home.path]).toEqual([200, '/']);
    expect(home.html).toContain('flash-logout');
    expect(browser.hasSession()).toBe(false);

    // Opening the answered task asks for a login; the login goes on from there
    // to the next one, never back to the answered one.
    const gate = await browser.visit(FIRST_TASK);
    expect([gate.status, gate.path]).toEqual([200, '/login']);
    const resumed = await browser.submit(theForm(gate, '/login'), { email, password: FIRST_PASSWORD });
    expect([resumed.status, resumed.path]).toEqual([200, NEXT_TASK]);
    expect(resumed.html).toContain('flash-login');
    expect(browser.hasSession()).toBe(true);

    // Logging in made them no more than a prospective member.
    expect((await browser.visit(profileOf(p))).path).toBe(NEXT_TASK);
    const states = db.prepare('SELECT task_type, state FROM member_onboarding_tasks WHERE member_id = ?').all(id) as
      Array<{ task_type: string; state: string }>;
    expect(Object.fromEntries(states.map((t) => [t.task_type, t.state]))).toEqual({
      personal_details: 'completed', legacy_claim: 'pending', club_affiliations: 'pending',
    });
    expect(rowsAddedSince(db, auditOf(p), new Set())).toEqual([]);
  });
});
