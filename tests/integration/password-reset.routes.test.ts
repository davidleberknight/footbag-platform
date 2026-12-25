/**
 * Integration tests for the password-reset flow + confirmation emails.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { expectLoggedError } from '../setup-env';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt, insertSystemConfig, insertOutboxEmail, insertAccountToken, insertMailingListSubscription } from '../fixtures/factories';
import { rowPin, snapshotIds, oneRowAddedSince, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('3070');

let createApp: Awaited<ReturnType<typeof importApp>>;

const MEMBER_ID       = 'pwreset-member-001';
const MEMBER_SLUG     = 'pwreset_member';
const MEMBER_EMAIL    = 'pwreset-member@example.com';
const ORIGINAL_PASSWORD = 'OrigPass!1';
const NEW_PASSWORD    = 'BrandNew!2';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const hash = await hashTestPassword(ORIGINAL_PASSWORD);
  insertMember(db, {
    id: MEMBER_ID,
    slug: MEMBER_SLUG,
    login_email: MEMBER_EMAIL,
    display_name: 'Pw Reset Member',
    password_hash: hash,
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(async () => {
  // Rewind per-test: password restored, password_version=1, outbox empty,
  // account_tokens empty. Keeps each test hermetic.
  const db = new BetterSqlite3(dbPath);
  const hash = await hashTestPassword(ORIGINAL_PASSWORD);
  db.prepare('UPDATE members SET password_hash=?, password_version=1 WHERE id=?').run(hash, MEMBER_ID);
  db.prepare('DELETE FROM outbox_emails').run();
  db.prepare('DELETE FROM account_tokens').run();
  db.close();
  // The stub adapter's captured mail outlives each test, and the dev card sorts it by wall-clock
  // time; clearing it leaves only this test's reset link on the page, whatever the clock does.
  (await import('../../src/adapters/sesAdapter')).getStubSesAdapterForTests()?.clear();
});

/**
 * Extracts the just-sent reset token from the rendered sent page. On a dev or
 * staging host (stub adapter) the sent page renders the reset link in the
 * simulated-email card, scoped to the submitted address, so the page itself is
 * the source of the token URL. The enqueued outbox row's body is scrubbed once
 * the drain sends it, so the DB row is no longer the authoritative source.
 */
function tokenFromResetPage(html: string): string {
  const match = html.match(/\/password\/reset\?t(?:=|&#x3D;)([A-Za-z0-9_-]+)/);
  if (!match) throw new Error('no reset link rendered in the simulated-email card');
  return match[1];
}

async function issueAndExtractResetToken(app: ReturnType<typeof createApp>, email: string): Promise<string> {
  const res = await request(app).post('/password/forgot').type('form').send({ email });
  expect(res.status).toBe(200);
  return tokenFromResetPage(res.text);
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A completed reset, and a recognised repeat of one, sign nobody in: they send
 * the browser to the login page with no session cookie.
 */
function expectSentToLogin(res: { status: number; headers: Record<string, string>; get(name: string): string[] | undefined }, label = ''): void {
  expect(res.status, label).toBe(303);
  expect(res.headers.location, label).toBe('/login');
  expect(res.get('Set-Cookie')?.some((c) => c.startsWith('__Host-footbag_session=')) ?? false, label).toBe(false);
}

/** The login page the reset redirected to, carrying the one-shot notice cookie it set. */
async function loginPageAfter(app: ReturnType<typeof createApp>, res: { get(name: string): string[] | undefined }): Promise<string> {
  const flash = (res.get('Set-Cookie') ?? []).find((c) => c.startsWith('footbag_flash='));
  const page = await request(app).get('/login').set('Cookie', flash ? flash.split(';')[0] : '');
  expect(page.status).toBe(200);
  return page.text;
}

// The success notice the login page shows after a reset, found by the outcome
// partial's success treatment rather than by its wording.
const SUCCESS_NOTICE = 'class="form-success-banner"';

/**
 * Moves the faked clock just past the span within which a second request is
 * the same request submitted twice (a minute), so the next request is judged
 * as a new one. The rate-limit window is an hour, so this never empties it.
 */
function stepPastRepeatWindow(): void {
  vi.setSystemTime(Date.now() + 61_000);
}

function countResetTokensFor(memberId: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM account_tokens WHERE member_id = ? AND token_type = 'password_reset'`,
  ).get(memberId) as { n: number };
  db.close();
  return row.n;
}

function countOutboxFor(email: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(
    'SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_email = ?',
  ).get(email) as { n: number };
  db.close();
  return row.n;
}

describe('POST /password/forgot', () => {
  it('existing member → enqueues a reset email + renders generic "sent" page', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: MEMBER_EMAIL });
    expect(res.status).toBe(200);
    expect(res.text).toContain('If an account exists');
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
  });

  it('renders the reset link in the dev card scoped to the submitter under the stub adapter', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: MEMBER_EMAIL });
    expect(res.status).toBe(200);
    // On a dev or staging host the sent page shows the reset link so a tester
    // completes the reset on the page itself. The card is scoped to the address
    // the visitor submitted.
    expect(res.text).toContain('Simulated Email (Dev)');
    expect(res.text).toContain(MEMBER_EMAIL);
    expect(res.text).toMatch(/\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</);
  });

  it('renders the reset link in the dev card even when a full send batch of older mail is still queued ahead of it', async () => {
    // A tester on a shared dev or staging host often reaches this form with
    // mail other people queued still waiting, and the stub sender sends the
    // oldest first in batches. If the sent page drained only one batch, the
    // reset mail would sit behind the backlog and the card would show no link.
    const db = new BetterSqlite3(dbPath);
    const { value_json: batchLimit } = db.prepare(
      `SELECT value_json FROM system_config_current WHERE config_key = 'outbox_batch_limit'`,
    ).get() as { value_json: string };
    const olderThanTheReset = new Date(Date.now() - 60_000).toISOString();
    for (let i = 0; i < Number(batchLimit); i++) {
      insertOutboxEmail(db, {
        recipient_email: `queued-${i}@example.com`,
        subject: `Queued ${i}`,
        body_text: `Queued message ${i}.`,
        created_at: olderThanTheReset,
      });
    }
    db.close();

    const res = await request(createApp()).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</);
  });

  it('renders no reset link for an unknown email (nothing was enqueued, so the dev card stays empty)', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: 'nobody@example.com' });
    expect(res.status).toBe(200);
    // Anti-enumeration is visible even in stub mode: no account, no enqueue, no
    // link. In production the whole card is gone (covered in the prod sibling).
    expect(res.text).not.toMatch(/\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</);
  });

  it('unknown email → identical generic response, no outbox row', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: 'nobody@example.com' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('If an account exists');
    expect(countOutboxFor('nobody@example.com')).toBe(0);
  });

  // Defect caught: a link goes to an address the account does not hold, spelled
  // however the visitor typed it, so a mailbox that tells the spellings apart
  // hands somebody else's account to whoever typed it.
  it('mails the address on file however it was typed, and the page still shows only what was typed', async () => {
    const app = createApp();
    const typed = MEMBER_EMAIL.toUpperCase();
    const res = await request(app).post('/password/forgot').type('form').send({ email: ` ${typed} ` });
    expect(res.status).toBe(200);
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
    expect(countOutboxFor(typed)).toBe(0);
    // The stored spelling on the page would tell a stranger the account exists.
    expect(res.text).toMatch(new RegExp(`<strong>\\s*${typed}\\s*</strong>`));
  });

  // Defect caught: a member whose mail was stopped waits for a link that never
  // comes with nobody named to ask; or the way to ask shows only for an address
  // that has an account, which tells a stranger so.
  it('names who can help when no email arrives, whether or not the address has an account', async () => {
    const app = createApp();
    for (const email of [MEMBER_EMAIL, 'nobody-to-help@example.com']) {
      const res = await request(app).post('/password/forgot').type('form').send({ email });
      expect(res.text, email).toMatch(
        /If you have an account and no email arrives, write to\s+<a href="mailto:admin@footbag\.org">admin@footbag\.org<\/a> and an\s+administrator can help you get back in\./,
      );
    }
  });

  it('rate-limits after 5 requests per email per hour', async () => {
    const app = createApp();
    // Each request is a minute apart, so none is the same request submitted
    // twice and each one mails a fresh link.
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 5; i++) {
      await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
      stepPastRepeatWindow();
    }
    const before = countOutboxFor(MEMBER_EMAIL);
    expect(before).toBe(5);
    const blocked = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    // Identical UX — still 200 with the generic "sent" page.
    expect(blocked.status).toBe(200);
    // But no new outbox row.
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(before);
  });

  // Defect caught: a double click or back-button re-post of the forgot form
  // mails a second reset link (two live links, two emails), or the repeat
  // stops counting against the bucket and so becomes a free probe.
  it('a request repeated within seconds issues no second link, yet every request counts against the bucket', async () => {
    const app = createApp();
    vi.useFakeTimers({ toFake: ['Date'] });
    // Ten seconds apart, so the last repeat lands forty seconds after the
    // first request: still the same request, not a new one.
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
      expect(r.status).toBe(200);
      expect(r.text).toContain('If an account exists');
      vi.setSystemTime(Date.now() + 10_000);
    }
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
    expect(countResetTokensFor(MEMBER_ID)).toBe(1);

    // Past the repeat window a request would mail again, but the five above
    // filled the bucket, so this one is refused all the same.
    stepPastRepeatWindow();
    const sixth = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    expect(sixth.status).toBe(200);
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
    expect(countResetTokensFor(MEMBER_ID)).toBe(1);
  });

  // Defect caught: one member's fresh reset email is taken for another
  // member's repeat, so a request from anyone silences everyone else's reset
  // mail for a minute.
  it("another member's request seconds earlier does not stop this member's link", async () => {
    const otherEmail = 'pwreset-neighbour@example.com';
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id: 'pwreset-neighbour-001', slug: 'pwreset_neighbour', login_email: otherEmail, display_name: 'Pw Neighbour' });
    db.close();
    const app = createApp();
    await request(app).post('/password/forgot').type('form').send({ email: otherEmail });
    expect(countOutboxFor(otherEmail)).toBe(1);

    const mine = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    expect(mine.status).toBe(200);
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
  });

  // Defect caught: a link already used to reset the password still counts as
  // the email on its way, so a member asking again straight after a reset is
  // sent nothing.
  it('a request straight after the last link was used mails a fresh one', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const reset = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(reset.status).toBe(303);
    const resetMails = rowPin('outbox_emails', `recipient_email = ? AND idempotency_key LIKE 'pwreset:%'`, [MEMBER_EMAIL]);
    const snapDb = new BetterSqlite3(dbPath, { readonly: true });
    const before = snapshotIds(snapDb, resetMails);
    snapDb.close();

    const again = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    expect(again.status).toBe(200);
    const after = new BetterSqlite3(dbPath, { readonly: true });
    expect(oneRowAddedSince(after, resetMails, before)).toBeDefined();
    after.close();
  });
  it('password-forgot rate limit is tunable via system_config_current', async () => {
    // Lower the bucket to 2 via system_config; the 3rd request should not enqueue.
    const tuneDb = new BetterSqlite3(dbPath);
    insertSystemConfig(tuneDb, {
      config_key: 'password_reset_rate_limit_max_attempts',
      value_json: '2',
      created_at: '2026-05-22T00:00:00.000Z',
    });
    tuneDb.close();
    try {
      // Seed a fresh verified member so the per-email bucket is unused and the
      // success path enqueues an outbox row we can count.
      const TUNE_EMAIL = 'pwreset-tunable@example.com';
      const TUNE_ID = 'pwreset-tunable-001';
      const TUNE_SLUG = 'pwreset_tunable';
      const seedDb = new BetterSqlite3(dbPath);
      const hash = await hashTestPassword(ORIGINAL_PASSWORD);
      insertMember(seedDb, {
        id: TUNE_ID,
        slug: TUNE_SLUG,
        login_email: TUNE_EMAIL,
        display_name: 'Pw Reset Tunable',
        password_hash: hash,
      });
      seedDb.close();
      const app = createApp();
      // 2 requests are allowed under the configured cap; each enqueues a row.
      // They are a minute apart, so neither is a repeat of the other.
      vi.useFakeTimers({ toFake: ['Date'] });
      for (let i = 0; i < 2; i++) {
        const r = await request(app).post('/password/forgot').type('form').send({ email: TUNE_EMAIL });
        expect(r.status).toBe(200);
        stepPastRepeatWindow();
      }
      const before = countOutboxFor(TUNE_EMAIL);
      expect(before).toBe(2);
      // Bucket is at 2 (= configured limit); the 3rd request is blocked
      // (anti-enumeration: response is still 200, but no new outbox row).
      const blocked = await request(app).post('/password/forgot').type('form').send({ email: TUNE_EMAIL });
      expect(blocked.status).toBe(200);
      expect(countOutboxFor(TUNE_EMAIL)).toBe(before);
    } finally {
      // Restore the platform default so later tests see 5/attempt.
      const restoreDb = new BetterSqlite3(dbPath);
      insertSystemConfig(restoreDb, {
        config_key: 'password_reset_rate_limit_max_attempts',
        value_json: '5',
        created_at: '2026-05-22T00:00:01.000Z',
        reason_text: 'Test restore',
      });
      restoreDb.close();
    }
  });
});

describe('POST /password/reset', () => {
  // The audit log holds rows about members only. An account still onboarding
  // can reset its password, and that reset leaves no row; a member's does.
  it('audits a member\'s reset and writes nothing about an unfinished account\'s', async () => {
    const app = createApp();
    const prospectEmail = 'pwreset-prospect@example.com';
    const seed = new BetterSqlite3(dbPath);
    const prospectId = insertMember(seed, {
      id: 'pwreset-prospect-001', slug: 'pwreset_prospect', login_email: prospectEmail, onboarding: 'none',
    });
    const auditedEmail = 'pwreset-audited@example.com';
    const auditedId = insertMember(seed, {
      id: 'pwreset-audited-001', slug: 'pwreset_audited', login_email: auditedEmail,
    });
    seed.close();
    const auditFor = (id: string): number => {
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const n = (ro.prepare(
        "SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ? AND action_type = 'auth.password_reset'",
      ).get(id) as { n: number }).n;
      ro.close();
      return n;
    };

    const prospectToken = await issueAndExtractResetToken(app, prospectEmail);
    const prospectRes = await request(app).post(`/password/reset?t=${prospectToken}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(prospectRes.status).toBe(303);
    expect(auditFor(prospectId)).toBe(0);

    const memberToken = await issueAndExtractResetToken(app, auditedEmail);
    const memberRes = await request(app).post(`/password/reset?t=${memberToken}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(memberRes.status).toBe(303);
    expect(auditFor(auditedId)).toBe(1);
  });

  // A reset signs nobody in (OWASP advises against it): the person lands on the
  // login page, told the password was reset, and logs in with the new one.
  it('valid token + matching passwords → 303 to the login page with no session, the page says so, new password works, password_version bumped', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);

    const res = await request(app)
      .post(`/password/reset?t=${token}`)
      .type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expectSentToLogin(res);
    expect(await loginPageAfter(app, res)).toContain(SUCCESS_NOTICE);
    // A plain visit to the login page carries no such notice.
    expect((await request(app).get('/login')).text).not.toContain(SUCCESS_NOTICE);

    // DB: password_version should be 2.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT password_version FROM members WHERE id=?').get(MEMBER_ID) as
      | { password_version: number }
      | undefined;
    db.close();
    expect(row!.password_version).toBe(2);

    // Confirmation email enqueued.
    expect(countOutboxFor(MEMBER_EMAIL)).toBeGreaterThanOrEqual(2);

    // Log in with NEW_PASSWORD succeeds.
    const login = await request(app).post('/login').type('form').send({
      email: MEMBER_EMAIL, password: NEW_PASSWORD,
    });
    expect(login.status).toBe(303);
    // Log in with ORIGINAL_PASSWORD fails.
    const oldLogin = await request(app).post('/login').type('form').send({
      email: MEMBER_EMAIL, password: ORIGINAL_PASSWORD,
    });
    expect(oldLogin.status).toBe(200);
    expect(oldLogin.text).toContain('Invalid email or password. Please try again.');
  });

  // A registrant who never opened the verification link, and lost it, is
  // refused at login and has no other way back in: the reset must reach them,
  // and completing it must prove the address exactly as verification would.
  it('an account whose email was never verified gets a reset link, and completing it verifies the address and starts onboarding', async () => {
    const app = createApp();
    const email = 'pwreset-unverified@example.com';
    const id = 'pwreset-unverified-001';
    const slug = 'pwreset_unverified';
    const seed = new BetterSqlite3(dbPath);
    insertMember(seed, {
      id, slug, login_email: email,
      password_hash: await hashTestPassword(ORIGINAL_PASSWORD),
      email_verified_at: null, onboarding: 'none',
    });
    seed.close();
    const state = () => {
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const verified = (ro.prepare('SELECT email_verified_at FROM members WHERE id = ?').get(id) as
        { email_verified_at: string | null }).email_verified_at;
      const tasks = (ro.prepare('SELECT COUNT(*) AS n FROM member_onboarding_tasks WHERE member_id = ?').get(id) as
        { n: number }).n;
      ro.close();
      return { verified, tasks };
    };
    expect(state()).toEqual({ verified: null, tasks: 0 });

    const token = await issueAndExtractResetToken(app, email);
    const res = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });

    expectSentToLogin(res);
    const after = state();
    expect(after.verified).not.toBeNull();
    expect(after.tasks).toBe(3);
    // Logging in with the new password now works, and a pending account
    // resumes onboarding in the wizard.
    const login = await request(app).post('/login').type('form').send({ email, password: NEW_PASSWORD });
    expect(login.status).toBe(303);
    const session = (login.get('Set-Cookie') ?? []).find((c) => c.startsWith('__Host-footbag_session='));
    expect(session).toBeTruthy();
    // Signing in itself routes a registrant to their next onboarding task.
    expect(login.headers.location).toMatch(/^\/register\/wizard\//);
  });

  // The reset lookup reaches unverified accounts, but never a deceased
  // member's: nobody may take over that account by resetting its password.
  it('a deceased member\'s address gets no reset token, while a live unverified one beside it does', async () => {
    const app = createApp();
    const seed = new BetterSqlite3(dbPath);
    insertMember(seed, {
      id: 'pwreset-deceased-001', slug: 'pwreset_deceased', login_email: 'pwreset-deceased@example.com',
      is_deceased: 1,
    });
    insertMember(seed, {
      id: 'pwreset-live-unverified-001', slug: 'pwreset_live_unverified',
      login_email: 'pwreset-live-unverified@example.com', email_verified_at: null, onboarding: 'none',
    });
    seed.close();
    await request(app).post('/password/forgot').type('form').send({ email: 'pwreset-deceased@example.com' });
    await request(app).post('/password/forgot').type('form').send({ email: 'pwreset-live-unverified@example.com' });
    expect(countResetTokensFor('pwreset-deceased-001')).toBe(0);
    expect(countResetTokensFor('pwreset-live-unverified-001')).toBe(1);
  });

  it('a verified account\'s reset leaves its verified time as it was', async () => {
    const app = createApp();
    const read = () => {
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const v = (ro.prepare('SELECT email_verified_at FROM members WHERE id = ?').get(MEMBER_ID) as
        { email_verified_at: string | null }).email_verified_at;
      ro.close();
      return v;
    };
    const before = read();
    expect(before).not.toBeNull();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const res = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(res.status).toBe(303);
    expect(read()).toBe(before);
  });

  // Defect caught: a member who opened a link mailed to the address, which
  // proves it works, still receives none of the mailings its bounce paused; or
  // the reset withdraws a spam report or turns on a list the member left.
  it.each([
    ['bounced', 'ok', 'subscribed'], ['complained', 'complained', 'bounced'],
    ['suppressed', 'suppressed', 'bounced'], ['ok', 'ok', 'bounced'],
  ] as const)('a reset on a %s address leaves it %s', async (before, after, pausedList) => {
    const id = `pwreset-mark-${before}`;
    const email = `${id}@example.com`;
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id, slug: id.replace(/-/g, '_'), login_email: email, email_status: before });
    for (const [list, status] of [['newsletter', 'bounced'], ['technical-updates', 'unsubscribed'], ['all-members', 'complained']] as const) {
      insertMailingListSubscription(db, { member_id: id, list_slug: list, status });
    }
    const { accountTokenService } = await import('../../src/services/accountTokenService');
    const { rawToken } = accountTokenService.issueToken({ memberId: id, tokenType: 'password_reset', ttlHours: 1 });
    const res = await request(createApp()).post(`/password/reset?t=${rawToken}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expectSentToLogin(res, before);
    expect(db.prepare('SELECT email_status FROM members WHERE id = ?').get(id)).toEqual({ email_status: after });
    expect(Object.fromEntries((db.prepare(
      'SELECT mailing_list_id AS list, status FROM mailing_list_subscriptions WHERE member_id = ?',
    ).all(id) as Array<{ list: string; status: string }>).map((r) => [r.list, r.status])))
      .toEqual({ newsletter: pausedList, 'technical-updates': 'unsubscribed', 'all-members': 'complained' });
    expect(db.prepare(
      "SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ? AND action_type = 'email.address_recovered'",
    ).get(id)).toEqual({ n: before === 'bounced' ? 1 : 0 });
    db.close();
  });

  it('token is single-use: a second submit reports the first outcome, changes nothing, and signs nobody in', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const first = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    expect(first.status).toBe(303);
    const versionAfterFirst = (() => {
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const v = (ro.prepare('SELECT password_version FROM members WHERE id=?').get(MEMBER_ID) as { password_version: number }).password_version;
      ro.close();
      return v;
    })();

    const second = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    // The same redirect and notice as the first submit.
    expectSentToLogin(second);
    expect(await loginPageAfter(app, second)).toContain(SUCCESS_NOTICE);

    // The repeat set nothing.
    const ro = new BetterSqlite3(dbPath, { readonly: true });
    const v = (ro.prepare('SELECT password_version FROM members WHERE id=?').get(MEMBER_ID) as { password_version: number }).password_version;
    ro.close();
    expect(v).toBe(versionAfterFirst);
  });

  // Defect caught: a reopened spent link took a different password, said it had
  // been reset, and kept the first one, so the member was told a password works
  // that never did.
  it('a different password on a spent link is not a repeat: the invalid-link answer, and the first password stands', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const first = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    expect(first.status).toBe(303);

    const other = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: 'Another!3', confirmPassword: 'Another!3',
    });
    expect(other.status).toBe(422);
    expect(other.text).toContain('invalid, expired, or already used');
    expect(other.text).not.toContain(SUCCESS_NOTICE);

    const withOther = await request(app).post('/login').type('form').send({ email: MEMBER_EMAIL, password: 'Another!3' });
    expect(withOther.status).toBe(200);   // refused: the login page re-renders
    const withFirst = await request(app).post('/login').type('form').send({ email: MEMBER_EMAIL, password: NEW_PASSWORD });
    expect(withFirst.status).toBe(303);
  });

  // Defect caught: comparing a submitted password with the stored hash makes a
  // spent link an unlimited way to test guesses at the member's current password.
  it('guesses on a spent link are rate-limited: once the limit is spent, even the right password gets the invalid-link answer', async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    expect((await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    })).status).toBe(303);

    const guess = (pw: string) => request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: pw, confirmPassword: pw });

    // The default limit is 10 attempts per window, one per submit. Nine wrong
    // guesses leave the tenth attempt for the right password, which is still
    // recognised; the tenth wrong guess closes the window for it.
    for (let i = 0; i < 9; i += 1) await guess(`Wrong!guess${i}`);
    expectSentToLogin(await guess(NEW_PASSWORD));   // refunded, so the window still has one left
    await guess('Wrong!guess9');
    const right = await guess(NEW_PASSWORD);
    expect(right.status).toBe(422);
    expect(right.text).toContain('invalid, expired, or already used');
    rlMod.resetRateLimitForTests();
  });

  // Defect caught: a recognised repeat that keeps its rate-limit slot turns a
  // member's own re-posts into the invalid-link page once they pass the limit.
  it("a member's own repeats give their rate-limit slot back: more of them than the limit all report the reset", async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const send = () => request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect((await send()).status).toBe(303);
    for (let i = 0; i < 12; i += 1) {
      expectSentToLogin(await send(), `repeat ${i + 1}`);
    }
    rlMod.resetRateLimitForTests();
  });

  // Defect caught: a captcha token is single-use, so a re-post of a reset that
  // already landed carries a spent one; checked first, it shows the captcha
  // error to a member whose password was in fact reset.
  it('a re-post carrying a spent captcha token still reports the first outcome', async () => {
    const { STUB_CAPTCHA_FAIL_TOKEN } = await import('../../src/adapters/captchaAdapter');
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const first = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    expect(first.status).toBe(303);

    const repeat = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
      'cf-turnstile-response': STUB_CAPTCHA_FAIL_TOKEN,
    });
    expectSentToLogin(repeat);
  });

  // Defect caught: two overlapping submits of one reset both pass the
  // already-reset check before either consumes the link; the second then meets
  // the consumed link and is told it is invalid, though its reset landed.
  it('an overlapping double submit reports the reset to both', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const form = { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD };
    const [a, b] = await Promise.all([
      request(app).post(`/password/reset?t=${token}`).type('form').send(form),
      request(app).post(`/password/reset?t=${token}`).type('form').send(form),
    ]);
    expectSentToLogin(a, 'first of the pair');
    expectSentToLogin(b, 'second of the pair');
  });

  it('token issued before the member was marked deceased no longer consumes: 422, password unchanged, no session cookie', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const db = new BetterSqlite3(dbPath);
    db.prepare('UPDATE members SET is_deceased=1 WHERE id=?').run(MEMBER_ID);
    db.close();
    try {
      const res = await request(app).post(`/password/reset?t=${token}`).type('form').send({
        newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
      });
      expect(res.status).toBe(422);
      expect(res.text).toContain('invalid, expired, or already used');
      const cookies = res.get('Set-Cookie');
      expect(cookies?.some((c) => c.startsWith('__Host-footbag_session='))).toBeFalsy();
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const row = ro.prepare('SELECT password_version FROM members WHERE id=?').get(MEMBER_ID) as
        | { password_version: number }
        | undefined;
      ro.close();
      expect(row!.password_version).toBe(1);
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare('UPDATE members SET is_deceased=0 WHERE id=?').run(MEMBER_ID);
      restore.close();
    }
  });

  // Defect caught: a restricted member is mailed a link that can never work, so
  // they are told it expired and never reach the notice of their restriction.
  it('a restricted member resets the password as anyone does, and the restriction shows at login', async () => {
    const app = createApp();
    const db = new BetterSqlite3(dbPath);
    db.prepare("UPDATE members SET restricted_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(MEMBER_ID);
    db.close();
    try {
      const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
      const mailBefore = countOutboxFor(MEMBER_EMAIL);
      const reset = () => request(app).post(`/password/reset?t=${token}`).type('form').send({
        newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
      });
      expectSentToLogin(await reset(), 'the reset');
      expectSentToLogin(await reset(), 'the same reset submitted twice');
      // The one confirmation that the password changed.
      expect(countOutboxFor(MEMBER_EMAIL)).toBe(mailBefore + 1);

      // 403 is the answer to the right password on a restricted account; the
      // old password gets the ordinary refusal, which says nothing about it.
      const login = (password: string) => request(app).post('/login').type('form').send({ email: MEMBER_EMAIL, password });
      const withNew = await login(NEW_PASSWORD);
      expect(withNew.status).toBe(403);
      expect(withNew.text).toMatch(/account is restricted.*email IFPA sent/i);
      expect(withNew.get('Set-Cookie')?.some((c) => c.startsWith('__Host-footbag_session=')) ?? false).toBe(false);
      const withOld = await login(ORIGINAL_PASSWORD);
      expect(withOld.status).toBe(200);
      expect(withOld.text).toContain('Invalid email or password. Please try again.');
      expect(withOld.text).not.toMatch(/restricted/i);
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare('UPDATE members SET restricted_at=NULL WHERE id=?').run(MEMBER_ID);
      restore.close();
    }
  });

  // Defect caught: someone who deleted their account gets back into it through a
  // reset link that was already in their mailbox.
  it('a link issued before the account was deleted changes nothing', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const db = new BetterSqlite3(dbPath);
    db.prepare("UPDATE members SET deleted_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(MEMBER_ID);
    db.close();
    try {
      const res = await request(app).post(`/password/reset?t=${token}`).type('form').send({
        newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
      });
      expect(res.status).toBe(422);
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const row = ro.prepare('SELECT password_version FROM members WHERE id=?').get(MEMBER_ID);
      ro.close();
      expect(row).toEqual({ password_version: 1 });
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare('UPDATE members SET deleted_at=NULL WHERE id=?').run(MEMBER_ID);
      restore.close();
    }
  });

  it('mismatched passwords → 422', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const res = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: 'Different!4',
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Passwords do not match');
  });

  it('GET /password/reset sends Cache-Control: no-store (token must not be cached)', async () => {
    const app = createApp();
    const res = await request(app).get('/password/reset?t=any-token-string');
    expect(res.status).toBe(400);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.headers['cache-control']).toMatch(/private/);
    expect(res.headers['pragma']).toBe('no-cache');
  });

  it('POST /password/reset 422 sends Cache-Control: no-store (token in re-rendered HTML must not be cached)', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const res = await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: 'Different!4',
    });
    expect(res.status).toBe(422);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.headers['pragma']).toBe('no-cache');
  });

  it('stale session cookie (pre-reset passwordVersion) is rejected after reset', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    await request(app).post(`/password/reset?t=${token}`).type('form').send({
      newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
    });
    // A JWT minted against the pre-reset passwordVersion=1 is no longer valid.
    const stale = `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, passwordVersion: 1 })}`;
    const r = await request(app).get(`/members/${MEMBER_SLUG}/edit`).set('Cookie', stale);
    expect(r.status).toBe(302);
    expect(r.headers.location).toContain('/login');
  });
});

// The reset form, found by its control rather than its wording.
const RESET_FORM_FIELD = 'name="newPassword"';
// The way forward a dead link offers: the forgot form, as the page's primary button.
const NEW_LINK_BUTTON = /<a class="btn btn-primary" href="\/password\/forgot">/;

describe('a dead reset link is refused before the person types a password', () => {
  // Defect caught: an unknown, expired or spent link opens a form that can only
  // fail, so the person types a new password twice before learning the link was
  // dead, and is then offered sign-in rather than a new link.
  it('opening an unknown or spent link answers 400 with no form and a button to request a new link; a live link opens the form', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);

    const live = await request(app).get(`/password/reset?t=${token}`);
    expect(live.status).toBe(200);
    expect(live.text).toContain(`action="/password/reset?t=${token}"`);
    expect(live.text).toContain(RESET_FORM_FIELD);
    expect(live.text).not.toMatch(NEW_LINK_BUTTON);

    // Opening the link spent nothing: it still resets.
    const reset = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expectSentToLogin(reset);

    for (const [label, path] of [['spent', `/password/reset?t=${token}`], ['unknown', '/password/reset?t=never-issued-token']]) {
      const dead = await request(app).get(path);
      expect(dead.status, label).toBe(400);
      expect(dead.text, label).not.toContain(RESET_FORM_FIELD);
      expect(dead.text, label).toContain('class="form-error-banner"');
      expect(dead.text, label).toMatch(NEW_LINK_BUTTON);
      expect(dead.text, label).not.toContain('href="/login" class="btn btn-primary"');
      expect(dead.headers['cache-control'], label).toMatch(/no-store/);
    }
  });

  // Defect caught: an expired link still opens the form, because the check
  // reads only whether the link was used.
  it('opening an expired link answers 400 with no form', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const db = new BetterSqlite3(dbPath);
    db.prepare(`UPDATE account_tokens SET expires_at = ? WHERE member_id = ? AND token_type = 'password_reset'`)
      .run(new Date(Date.now() - 60_000).toISOString(), MEMBER_ID);
    db.close();
    const res = await request(app).get(`/password/reset?t=${token}`);
    expect(res.status).toBe(400);
    expect(res.text).not.toContain(RESET_FORM_FIELD);
    expect(res.text).toMatch(NEW_LINK_BUTTON);
  });

  // Defect caught: a submit the link refuses re-renders the form, inviting the
  // person to try again on a link that can never work; while a password they can
  // correct must keep the form.
  it('a submit the link refuses shows the dead-link page, while a mismatched password keeps the form', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);

    const mismatch = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: 'Different!4' });
    expect(mismatch.status).toBe(422);
    expect(mismatch.text).toContain(`action="/password/reset?t=${token}"`);
    expect(mismatch.text).not.toMatch(NEW_LINK_BUTTON);

    expectSentToLogin(await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }));

    const other = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: 'Another!3', confirmPassword: 'Another!3' });
    expect(other.status).toBe(422);
    expect(other.text).not.toContain(RESET_FORM_FIELD);
    expect(other.text).toMatch(NEW_LINK_BUTTON);
  });
});

describe('the reset code travels in the query, never the path', () => {
  // Defect caught: the code back in the path, which the CDN's access log
  // records for every request and keeps for ninety days, in the mailed link or
  // in the address the form posts to.
  it('mails a link, and renders a form action, whose path holds no code', async () => {
    const app = createApp();
    await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    const sent = (await import('../../src/adapters/sesAdapter')).getStubSesAdapterForTests()?.sentMessages ?? [];
    const body = sent.find((m) => m.to === MEMBER_EMAIL)?.bodyText ?? '';
    const link = new URL(/https?:\/\/\S+\/password\/reset\S*/.exec(body)?.[0] ?? '');
    expect(link.pathname).toBe('/password/reset');
    expect([...link.searchParams.keys()]).toEqual(['t']);
    const page = await request(app).get(link.pathname + link.search);
    expect(page.status).toBe(200);
    const token = link.searchParams.get('t')!;
    expect(page.text).toContain(`action="/password/reset?t=${token}"`);
    // Nor does the page head name it: the canonical address is the page alone.
    const head = page.text.split('</head>')[0];
    expect(head).toMatch(/<link rel="canonical" href="[^"?]*\/password\/reset"/);
    expect(head).not.toContain(token);
  });

  // Defect caught: a cut-off or doubled link answered with an error page, or
  // one of two codes quietly picked and the password changed with it.
  it('answers a missing or repeated code as a dead link, on opening and on submit, and spends nothing', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    for (const path of ['/password/reset', '/password/reset?t=', `/password/reset?t=${token}&t=${token}`]) {
      const opened = await request(app).get(path);
      expect(opened.status, path).toBe(400);
      expect(opened.text, path).not.toContain(RESET_FORM_FIELD);
      expect(opened.text, path).toMatch(NEW_LINK_BUTTON);
      const submitted = await request(app).post(path).type('form')
        .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
      expect(submitted.status, path).toBe(422);
      // Its address still carries the code, so no shared cache may keep it.
      expect(submitted.headers['cache-control'], path).toMatch(/no-store/);
      expect(submitted.text, path).toMatch(NEW_LINK_BUTTON);
    }
    expectSentToLogin(await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }));
  });
});

describe('the reset link lifetime the pages state', () => {
  // Defect caught: the sent page and the dead-link page state a lifetime the
  // link does not have, or read "1 hours".
  it('states the configured lifetime on the sent page and the dead-link page, matching the link it issues', async () => {
    const app = createApp();
    const oneHourSent = await request(app).post('/password/forgot').type('form').send({ email: 'nobody-lifetime@example.com' });
    expect(oneHourSent.text).toContain('expires after 1 hour.');
    expect((await request(app).get('/password/reset?t=never-issued-token')).text).toContain('expires after 1 hour.');

    const wdb = new BetterSqlite3(dbPath);
    insertSystemConfig(wdb, {
      config_key: 'password_reset_expiry_hours',
      value_json: '3',
      created_at: '2026-05-23T00:00:00.000Z',
      reason_text: 'Lifetime test tunable',
    });
    wdb.close();
    try {
      const sent = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
      expect(sent.status).toBe(200);
      expect(sent.text).toContain('expires after 3 hours.');
      const rdb = new BetterSqlite3(dbPath, { readonly: true });
      const tok = theOnlyRow<{ issued_at: string; expires_at: string }>(
        rdb,
        rowPin('account_tokens', `member_id = ? AND token_type = 'password_reset'`, [MEMBER_ID]),
      );
      rdb.close();
      const hours = (new Date(tok.expires_at).getTime() - new Date(tok.issued_at).getTime()) / 3_600_000;
      expect(Math.round(hours)).toBe(3);
      expect((await request(app).get('/password/reset?t=never-issued-token')).text).toContain('expires after 3 hours.');
    } finally {
      // system_config is append-only, so restore the one-hour default by
      // appending a later-effective row.
      const cdb = new BetterSqlite3(dbPath);
      insertSystemConfig(cdb, {
        config_key: 'password_reset_expiry_hours',
        value_json: '1',
        created_at: '2026-05-23T00:00:01.000Z',
        reason_text: 'Lifetime test restore',
      });
      cdb.close();
    }
  });
});

describe('POST /password/forgot — outbox failure does not leak via 500', () => {
  it('enqueue throws → uniform 200 sent page, audit row written, anti-enumeration preserved', async () => {
    expectLoggedError('audit: auth.password_reset_notification_failed');
    const commsMod = await import('../../src/services/communicationService');
    const commService = commsMod.getCommunicationService();
    const enqueueSpy = vi
      .spyOn(commService, 'enqueue')
      .mockImplementation(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });

    try {
      const app = createApp();
      const res = await request(app)
        .post('/password/forgot')
        .type('form')
        .send({ email: MEMBER_EMAIL });

      // Anti-enumeration contract: identical UX to the not-exists branch.
      expect(res.status).toBe(200);
      expect(res.text).toContain('If an account exists');

      // A high-priority audit row records the failure for operator review.
      const db = new BetterSqlite3(dbPath, { readonly: true });
      // This is the first case in the file to record that failure, so the action
      // type identifies the row. Asserting it names a second writer rather than
      // silently choosing between two.
      const row = theOnlyRow<{
        action_type: string; category: string; entity_type: string; entity_id: string; metadata_json: string;
      }>(
        db,
        rowPin('audit_entries', `action_type = 'auth.password_reset_notification_failed'`),
      );
      db.close();
      expect(row).toBeDefined();
      expect(row!.category).toBe('auth');
      expect(row!.entity_type).toBe('member');
      expect(row!.entity_id).toBe(MEMBER_ID);
      // The row says what kind of failure it was, never the error's message,
      // which can quote data from the row that failed and would outlive erasure.
      expect(JSON.parse(row!.metadata_json).error_class).toBe('Error');
      expect(row!.metadata_json).not.toContain('database is locked');
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('unknown email + enqueue throws → still 200 sent page, no audit row, no orphan token', async () => {
    const commsMod = await import('../../src/services/communicationService');
    const commService = commsMod.getCommunicationService();
    // The unknown-email branch returns before reaching enqueue, so this spy
    // should not be invoked; the assertion is symmetric with the exists path
    // to prove the anti-enum contract holds end-to-end.
    const enqueueSpy = vi
      .spyOn(commService, 'enqueue')
      .mockImplementation(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });

    try {
      const app = createApp();
      const res = await request(app)
        .post('/password/forgot')
        .type('form')
        .send({ email: 'nobody-here@example.com' });

      expect(res.status).toBe(200);
      expect(res.text).toContain('If an account exists');
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  // Defect caught: the operator chasing a reset email that was never sent
  // cannot tell which live link was left behind with nobody holding it.
  it('names the link left behind when its email could not be queued', async () => {
    const email = 'reset-orphan-link@example.com';
    const writer = new BetterSqlite3(dbPath);
    const id = insertMember(writer, { slug: 'reset_orphan_link', login_email: email });
    writer.close();
    expectLoggedError('audit: auth.password_reset_notification_failed');
    const { getCommunicationService } = await import('../../src/services/communicationService');
    const spy = vi.spyOn(getCommunicationService(), 'enqueue').mockImplementation(() => {
      throw new Error('synthetic outbox failure');
    });
    try {
      expect((await request(createApp()).post('/password/forgot').type('form').send({ email })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const token = theOnlyRow<{ id: string }>(db, rowPin('account_tokens', 'member_id = ?', [id]));
    const failure = theOnlyRow<{ metadata_json: string }>(
      db, rowPin('audit_entries', "action_type = 'auth.password_reset_notification_failed' AND entity_id = ?", [id]),
    );
    db.close();
    expect(JSON.parse(failure.metadata_json).tokenRowId).toBe(token.id);
  });

  // Defect caught: a request whose email never queued is taken for a repeat,
  // so the member who tries again straight away is sent nothing at all.
  it('a retry straight after a failed enqueue mails the link', async () => {
    expectLoggedError('audit: auth.password_reset_notification_failed');
    const commsMod = await import('../../src/services/communicationService');
    const commService = commsMod.getCommunicationService();
    const enqueueSpy = vi
      .spyOn(commService, 'enqueue')
      .mockImplementation(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });
    const app = createApp();
    try {
      const failed = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
      expect(failed.status).toBe(200);
    } finally {
      enqueueSpy.mockRestore();
    }
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(0);
    expect(countResetTokensFor(MEMBER_ID)).toBe(1);

    const retry = await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL });
    expect(retry.status).toBe(200);
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
  });
});

describe('/password/reset — referrer', () => {
  // Defect caught: the reset page's address carries the single-use token, and
  // the page loads the captcha script from another origin; the referrer it
  // sends must be the bare origin, never the address. `no-referrer` is not used
  // because a browser then sends `Origin: null` on the form post, which the
  // origin pin refuses; the reset browser test covers that half.
  it('the reset page sends only its origin as referrer on GET and POST, while other pages keep the site-wide policy', async () => {
    const app = createApp();
    const get = await request(app).get('/password/reset?t=some-token');
    expect(get.headers['referrer-policy']).toBe('strict-origin');
    const post = await request(app).post('/password/reset?t=some-token').type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(post.headers['referrer-policy']).toBe('strict-origin');
    const login = await request(app).get('/login');
    expect(login.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });
});

describe('POST /password/reset — signs no session', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let adapterMod: typeof import('../../src/adapters/jwtSigningAdapter');
  let realAdapter: import('../../src/adapters/jwtSigningAdapter').JwtSigningAdapter;

  beforeAll(async () => {
    adapterMod = await import('../../src/adapters/jwtSigningAdapter');
    // Capture the real adapter before injection so verifyJwt continues to
    // work for any other request that runs in parallel; only signJwt fails.
    realAdapter = adapterMod.getJwtSigningAdapter();
  });

  afterEach(() => {
    adapterMod.resetJwtSigningAdapterForTests();
  });

  // Defect caught: a reset that signs a session again, which the OWASP
  // guidance advises against, and which would fail the completed reset
  // whenever the signer is down. With the signer failing, the reset still
  // lands and sends the person to log in.
  it('completes with the session signer failing: 303 to the login page, no session, password changed', async () => {
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);

    adapterMod.setJwtSigningAdapterForTests({
      kid: realAdapter.kid,
      signJwt: async () => {
        // Mirrors a real KMS Sign rejection wire shape (the AWS SDK throws an
        // Error subclass with name='AccessDeniedException' on IAM regression).
        const err = new Error('KMS Sign failed: AccessDeniedException');
        err.name = 'KMSAccessDenied';
        throw err;
      },
      verifyJwt: (t) => realAdapter.verifyJwt(t),
    });

    const res = await request(app)
      .post(`/password/reset?t=${token}`)
      .type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });

    expectSentToLogin(res);

    // password_version was 1 at the start of the test (beforeEach restores
    // it); the committed reset lands it at 2.
    const dbCheck = new BetterSqlite3(dbPath, { readonly: true });
    const row = dbCheck.prepare('SELECT password_version FROM members WHERE id=?')
      .get(MEMBER_ID) as { password_version: number };
    dbCheck.close();
    expect(row.password_version).toBe(2);

    // Once the signer works again, logging in with the new password works.
    adapterMod.resetJwtSigningAdapterForTests();
    const login = await request(app).post('/login').type('form').send({
      email: MEMBER_EMAIL, password: NEW_PASSWORD,
    });
    expect(login.status).toBe(303);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Confirmation-email enqueue failure on reset completion.
// The reset itself committed; a degraded outbox must leave an operator signal
// (operational-error audit row) rather than a silent swallow. Unlike the
// in-profile password change, the failure is NOT surfaced as a 503: the reset
// token is single-use and already consumed, so the success path must complete.
// ─────────────────────────────────────────────────────────────────────────

describe('POST /password/reset — confirmation-email enqueue failure', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let commsMod: typeof import('../../src/services/communicationService');

  beforeAll(async () => {
    commsMod = await import('../../src/services/communicationService');
  });

  afterEach(() => {
    commsMod.resetCommunicationServiceForTests();
  });

  it('enqueueEmailOrFail throws → reset still succeeds (303) + operational-error audit row', async () => {
    expectLoggedError('audit: auth.password_reset_notification_failed');
    const app = createApp();
    // Issue the token with the REAL comms so the reset link is delivered.
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);

    // Now degrade the outbox so the reset-completion confirmation enqueue fails.
    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');
    commsMod.setCommunicationServiceForTests({
      enqueue: () => {
        throw new ServiceUnavailableError(
          'synthetic enqueue failure for password-reset confirmation',
        );
      },
      liftAddressSuppression: async () => {},
      processSendQueue: async () => ({
        claimed: 0, sent: 0, failed: 0, deadLettered: 0, manualReview: 0, paused: false,
        suppressed: 0, bulkHalted: false, bulkPaused: false,
      }),
    });

    // An earlier case in this file records the same failure for the same member,
    // and the ledger is append-only so the per-test cleanup cannot remove it.
    // Pin the row this reset adds rather than reading the most recent one.
    const notifyFailedAudit = rowPin(
      'audit_entries',
      `entity_id = ? AND action_type = 'auth.password_reset_notification_failed'`,
      [MEMBER_ID],
    );
    const snapDb = new BetterSqlite3(dbPath, { readonly: true });
    const beforeFailure = snapshotIds(snapDb, notifyFailedAudit);
    snapDb.close();

    const res = await request(app)
      .post(`/password/reset?t=${token}`)
      .type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });

    // The reset succeeds despite the failed confirmation enqueue.
    expectSentToLogin(res);

    // The password actually rotated (version bumped).
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const verRow = db.prepare('SELECT password_version FROM members WHERE id=?')
      .get(MEMBER_ID) as { password_version: number };
    // The operator signal was recorded.
    const auditRow = oneRowAddedSince<{ action_type: string; category: string; actor_type: string }>(
      db,
      notifyFailedAudit,
      beforeFailure,
    );
    db.close();

    expect(verRow.password_version).toBe(2);
    expect(auditRow).toBeDefined();
    expect(auditRow!.category).toBe('auth');
    expect(auditRow!.actor_type).toBe('system');
  });

  // Defect caught: a mail failure on an unfinished account's reset either goes
  // unreported to the operator or lands an audit row about someone who is not
  // a member. Both the request and the confirmation send are covered.
  it('an unfinished account\'s mail failures reach the operator and write no audit row', async () => {
    expectLoggedError('alarm: auth.password_reset_notification_failed');
    const app = createApp();
    const email = 'pwreset-prospect-mailfail@example.com';
    const seed = new BetterSqlite3(dbPath);
    const prospectId = insertMember(seed, {
      id: 'pwreset-prospect-mailfail', slug: 'pwreset_prospect_mailfail', login_email: email, onboarding: 'none',
    });
    seed.close();
    const { logger } = await import('../../src/config/logger');
    const alarmLines = (): number => vi.mocked(logger.error).mock.calls
      .filter((args) => String(args[0]) === 'alarm: auth.password_reset_notification_failed').length;
    const auditAbout = (): unknown[] => {
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const rows = ro.prepare('SELECT action_type FROM audit_entries WHERE entity_id = ?').all(prospectId);
      ro.close();
      return rows;
    };

    const token = await issueAndExtractResetToken(app, email);
    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');
    commsMod.setCommunicationServiceForTests({
      enqueue: () => { throw new ServiceUnavailableError('synthetic enqueue failure'); },
      liftAddressSuppression: async () => {},
      processSendQueue: async () => ({
        claimed: 0, sent: 0, failed: 0, deadLettered: 0, manualReview: 0, paused: false,
        suppressed: 0, bulkHalted: false, bulkPaused: false,
      }),
    });

    const reset = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(reset.status).toBe(303);
    expect(alarmLines()).toBe(1);
    expect(auditAbout()).toEqual([]);

    const forgot = await request(app).post('/password/forgot').type('form').send({ email });
    expect(forgot.status).toBe(200);
    expect(alarmLines()).toBe(2);
    expect(auditAbout()).toEqual([]);
  });

  // Defect caught: an administrator switches the confirmation email off, and
  // from then on passwords are reset with neither the member nor an operator told.
  it('a switched-off confirmation email leaves the operator alert, and the reset still lands', async () => {
    expectLoggedError('audit: auth.password_reset_notification_failed');
    const app = createApp();
    const token = await issueAndExtractResetToken(app, MEMBER_EMAIL);
    const failures = rowPin(
      'audit_entries',
      `entity_id = ? AND action_type = 'auth.password_reset_notification_failed'`,
      [MEMBER_ID],
    );
    const setTemplate = (enabled: 0 | 1): void => {
      const db = new BetterSqlite3(dbPath);
      db.prepare(`UPDATE email_templates SET is_enabled = ? WHERE template_key = 'password_reset_confirm'`).run(enabled);
      db.close();
    };
    const snapDb = new BetterSqlite3(dbPath, { readonly: true });
    const before = snapshotIds(snapDb, failures);
    snapDb.close();

    setTemplate(0);
    try {
      expectSentToLogin(await request(app).post(`/password/reset?t=${token}`).type('form')
        .send({ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }));
    } finally {
      setTemplate(1);
    }

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const alert = oneRowAddedSince<{ actor_type: string }>(db, failures, before);
    db.close();
    expect(alert.actor_type).toBe('system');
  });
});

describe('POST /password/forgot while another process holds the database', () => {
  // Defect caught: a registered address answers with an error page while an
  // unknown one gets the usual page, so the reply says who has an account.
  it('answers a registered and an unknown address alike, and the operator is alerted', async () => {
    expectLoggedError('alarm: auth.password_reset_notification_failed');
    const app = createApp();
    const { db: appDb } = await import('../../src/db/db');
    const { logger } = await import('../../src/config/logger');
    const configuredWait = appDb.pragma('busy_timeout', { simple: true }) as number;
    const holder = new BetterSqlite3(dbPath);
    // Every write is refused at once instead of after the usual wait.
    appDb.pragma('busy_timeout = 0');
    holder.exec('BEGIN IMMEDIATE');
    try {
      const ask = (email: string) => request(app).post('/password/forgot').type('form').send({ email });
      const unknown = await ask('nobody-holds-this@example.com');
      const registered = await ask(MEMBER_EMAIL);
      expect(unknown.status).toBe(200);
      expect(registered.status).toBe(200);
      const page = (html: string, email: string): string => html.replaceAll(email, 'ADDRESS');
      expect(page(registered.text, MEMBER_EMAIL)).toBe(page(unknown.text, 'nobody-holds-this@example.com'));
      const alarms = vi.mocked(logger.error).mock.calls
        .filter((args) => String(args[0]) === 'alarm: auth.password_reset_notification_failed');
      expect(alarms).toHaveLength(1);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
      appDb.pragma(`busy_timeout = ${configuredWait}`);
    }
    expect(countResetTokensFor(MEMBER_ID)).toBe(0);

    // The database is free again, so trying again mails the link.
    expect((await request(app).post('/password/forgot').type('form').send({ email: MEMBER_EMAIL })).status).toBe(200);
    expect(countOutboxFor(MEMBER_EMAIL)).toBe(1);
  });
});

describe("a completed reset or change cancels the member's other reset links", () => {
  const NEIGHBOUR_EMAIL = 'pwlinks-neighbour@example.com';

  async function seedMember(id: string, email: string): Promise<void> {
    const hash = await hashTestPassword(ORIGINAL_PASSWORD);
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id, slug: id.replace(/-/g, '_'), login_email: email, display_name: 'Pw Links', password_hash: hash });
    db.close();
  }

  function passwordVersionOf(id: string): number {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT password_version FROM members WHERE id = ?').get(id) as { password_version: number };
    db.close();
    return row.password_version;
  }

  // Defect caught: a member who sets a new password because someone reads their
  // mail stays open to it, since an earlier or later link in that mailbox still
  // sets a password; or the cancelling reaches another member's link, or a
  // token of another kind.
  it('whichever link was used, or none, and leaves everything else alone', async () => {
    const app = createApp();
    vi.useFakeTimers({ toFake: ['Date'] });
    await seedMember('pwlinks-neighbour', NEIGHBOUR_EMAIL);
    const neighbourLink = await issueAndExtractResetToken(app, NEIGHBOUR_EMAIL);

    const post = (token: string, password: string) => request(app)
      .post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: password, confirmPassword: password });

    for (const used of ['older', 'newer', 'change'] as const) {
      const id = `pwlinks-${used}`;
      const email = `${id}@example.com`;
      await seedMember(id, email);
      const older = await issueAndExtractResetToken(app, email);
      stepPastRepeatWindow();
      const newer = await issueAndExtractResetToken(app, email);
      expect(newer, used).not.toBe(older);
      const db = new BetterSqlite3(dbPath);
      const verifyToken = insertAccountToken(db, id, { token_type: 'email_verify' });
      const tokenRow = () => db.prepare('SELECT used_at, expires_at, version FROM account_tokens WHERE id = ?').get(verifyToken);
      const verifyBefore = tokenRow();

      const done = used === 'change'
        ? await request(app).post(`/members/${id.replace(/-/g, '_')}/edit/password`)
          .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id, passwordVersion: 1 })}`)
          .type('form')
          .send({ oldPassword: ORIGINAL_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD })
        : await post(used === 'older' ? older : newer, NEW_PASSWORD);
      expect(done.status, used).toBe(303);
      expect(passwordVersionOf(id), used).toBe(2);

      const others = used === 'older' ? [newer] : used === 'newer' ? [older] : [older, newer];
      for (const link of others) {
        expect((await request(app).get(`/password/reset?t=${link}`)).status, used).toBe(400);
        expect((await post(link, 'Attacker!Pass3')).status, used).toBe(422);
        // The cancelled link set no password, so it reports no success either.
        expect((await post(link, NEW_PASSWORD)).status, used).toBe(422);
      }
      expect(passwordVersionOf(id), used).toBe(2);

      expect(tokenRow(), used).toEqual(verifyBefore);
      db.close();
      expect((await request(app).get(`/password/reset?t=${neighbourLink}`)).status, used).toBe(200);
    }
  });

  // Defect caught: anyone who tries a wrong current password on an open browser
  // kills the reset link the member is about to use.
  it('a refused change cancels nothing', async () => {
    const app = createApp();
    const id = 'pwlinks-refused';
    await seedMember(id, `${id}@example.com`);
    const link = await issueAndExtractResetToken(app, `${id}@example.com`);
    const refused = await request(app).post('/members/pwlinks_refused/edit/password')
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id, passwordVersion: 1 })}`)
      .type('form')
      .send({ oldPassword: 'Wrong!Pass9', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect(refused.status).toBe(422);
    expect((await request(app).get(`/password/reset?t=${link}`)).status).toBe(200);
  });
});

describe('Confirmation email for in-profile password change', () => {
  it('POST /members/:slug/edit/password enqueues a confirmation email', async () => {
    const app = createApp();
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, passwordVersion: 1 })}`;
    // This address has been mailed earlier in the file, so take the mail this
    // change enqueues rather than the newest one: the outbox stamp ties to the
    // millisecond and the outbox id is random.
    const memberMail = rowPin('outbox_emails', 'recipient_email = ?', [MEMBER_EMAIL]);
    const snapDb = new BetterSqlite3(dbPath, { readonly: true });
    const beforeMail = snapshotIds(snapDb, memberMail);
    snapDb.close();
    const res = await request(app)
      .post(`/members/${MEMBER_SLUG}/edit/password`)
      .set('Cookie', cookie)
      .type('form')
      .send({
        oldPassword: ORIGINAL_PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmPassword: NEW_PASSWORD,
      });
    expect(res.status).toBe(303);
    expect(countOutboxFor(MEMBER_EMAIL)).toBeGreaterThanOrEqual(1);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = oneRowAddedSince<{ subject: string }>(db, memberMail, beforeMail);
    db.close();
    expect(row.subject).toMatch(/password was changed/i);
  });
});
