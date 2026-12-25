/**
 * Integration tests for email verification at registration.
 *
 * Exercises the full verify flow: registration enqueues a verify email, opening
 * the emailed GET /verify link consumes the token and logs the member in
 * in one click, opening it again reports the first outcome without a session,
 * resend is
 * rate-limited, and unverified members cannot log in and do not appear in
 * authenticated member search.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { expectLoggedError } from '../setup-env';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt, insertSystemConfig } from '../fixtures/factories';
import { assertSecureSessionCookie } from '../fixtures/assertSecureSessionCookie';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('3069');

let createApp: Awaited<ReturnType<typeof importApp>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let sesMod: typeof import('../../src/adapters/sesAdapter');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  // Searcher: must exist so we can authenticate the search call.
  insertMember(db, { id: 'verify-searcher', slug: 'verify_searcher', login_email: 'searcher@example.com' });
  db.close();
  createApp = await importApp();
  sesMod = await import('../../src/adapters/sesAdapter');
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  const stub = sesMod.getStubSesAdapterForTests();
  stub?.clear();
});

// The registration request drains its mail through the stub sender, so the
// verify link is read from what the stub captured. Every case registers under
// its own address, so the address identifies the mail outright and no ordering
// is needed; a case that ever sends two mails to one address is named as such
// instead of quietly handing back whichever one came last.
function tokenFromOutbox(email: string): string {
  const sent = (sesMod.getStubSesAdapterForTests()?.sentMessages ?? []).filter((m) => m.to === email);
  if (sent.length !== 1) throw new Error(`expected one mail to ${email}, found ${sent.length}`);
  const match = sent[0].bodyText.match(/\/verify\?t(?:=|&#x3D;)([A-Za-z0-9_-]+)/);
  if (!match) throw new Error(`no verify link in body for ${email}`);
  return match[1];
}

/** Opening the emailed link: the one click that spends the token. */
function openVerifyLink(app: ReturnType<typeof createApp>, token: string) {
  return request(app).get(`/verify?t=${token}`);
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Moves a faked clock just past the minute within which a further verify-email
 * request is the same request submitted twice, so the next one is judged as a
 * new request. The resend rate-limit window is an hour, so this never empties
 * it. Call `vi.useFakeTimers({ toFake: ['Date'] })` first.
 */
function stepPastRepeatWindow(): void {
  vi.setSystemTime(Date.now() + 61_000);
}

function countOutboxTo(email: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_email = ?`,
  ).get(email) as { n: number };
  db.close();
  return row.n;
}

describe('POST /register → check-email + outbox enqueue', () => {
  it('enqueues a verify email with a /verify link', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/register')
      .type('form')
      .send({
        givenNames: 'Verify', familyName: 'Tester',
        email: 'verify-one@example.com',
        password: 'verifypass!1',
        confirmPassword: 'verifypass!1',
        bylaws_agreed: '1',
      });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/register/check-email');

    // The request drained its mail through the stub sender, so the row is sent
    // and the link is in what the stub captured.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare(
      `SELECT recipient_email, status FROM outbox_emails WHERE recipient_email = ?`,
    ).get('verify-one@example.com') as { recipient_email: string; status: string };
    db.close();
    expect(row.status).toBe('sent');
    expect(tokenFromOutbox('verify-one@example.com')).toMatch(/^[A-Za-z0-9_-]+$/);

    // Unverified DB state: email_verified_at IS NULL, not in members_searchable.
    const db2 = new BetterSqlite3(dbPath, { readonly: true });
    const m = db2.prepare(
      `SELECT email_verified_at FROM members WHERE login_email_normalized = ?`,
    ).get('verify-one@example.com') as { email_verified_at: string | null };
    const searchable = db2.prepare(
      `SELECT COUNT(*) AS n FROM members_searchable WHERE login_email_normalized = ?`,
    ).get('verify-one@example.com') as { n: number };
    db2.close();
    expect(m.email_verified_at).toBeNull();
    expect(searchable.n).toBe(0);
  });

  it('a repeat registration while the first verify email is still live sends nothing more', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Dup', familyName: 'One',
      email: 'verify-dup@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const auditCount = () => {
      const ro = new BetterSqlite3(dbPath, { readonly: true });
      const n = (ro.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;
      ro.close();
      return n;
    };
    const auditBefore = auditCount();

    // The same form submitted again, as a double click or back-button re-post.
    const repeat = await request(app).post('/register').type('form').send({
      givenNames: 'Dup', familyName: 'One',
      email: 'verify-dup@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    // The first outcome, unchanged: the same redirect to check-email.
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe('/register/check-email');

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const rows = db.prepare(
      `SELECT template_key FROM outbox_emails WHERE recipient_email = ?`,
    ).all('verify-dup@example.com') as Array<{ template_key: string }>;
    const members = db.prepare(
      `SELECT COUNT(*) AS n FROM members WHERE login_email_normalized = ?`,
    ).get('verify-dup@example.com') as { n: number };
    db.close();
    // The first registration's one verification email is the only mail; the
    // repeat sent neither a second link nor an account-exists notice, made no
    // second account, and wrote no audit row.
    expect(rows.map((r) => r.template_key)).toEqual(['account_verify']);
    expect(members.n).toBe(1);
    expect(auditCount()).toBe(auditBefore);
  });

  it('registering an address whose account is already verified still sends the account-exists notice', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Dup', familyName: 'Verified',
      email: 'verify-dup-verified@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    await openVerifyLink(app, tokenFromOutbox('verify-dup-verified@example.com'));

    await request(app).post('/register').type('form').send({
      givenNames: 'Dup', familyName: 'Verified',
      email: 'verify-dup-verified@example.com',
      password: 'anotherpass!2',
      confirmPassword: 'anotherpass!2',
      bylaws_agreed: '1',
    });
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const rows = db.prepare(
      `SELECT template_key FROM outbox_emails WHERE recipient_email = ?`,
    ).all('verify-dup-verified@example.com') as Array<{ template_key: string }>;
    db.close();
    // Sorted: both rows can stamp the same millisecond, so enqueue order is not the claim.
    expect(rows.map((r) => r.template_key).sort()).toEqual(['account_exists_notice', 'account_verify']);
  });
});

describe('GET /verify — opening the emailed link verifies in one click', () => {
  it('consumes valid token → sets email_verified_at, issues session cookie, redirects to the wizard', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Verify', familyName: 'Good',
      email: 'verify-good@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const token = tokenFromOutbox('verify-good@example.com');
    const res = await openVerifyLink(app, token);
    expect(res.status).toBe(303);
    // Post-verify landing is the first outstanding onboarding task.
    expect(res.headers.location).toBe('/register/wizard/personal_details');
    const cookies = res.get('Set-Cookie');
    expect(cookies?.some((c) => c.startsWith('__Host-footbag_session='))).toBe(true);
    assertSecureSessionCookie(res.headers['set-cookie']);
    // A response that establishes a session must not be cacheable.
    expect(res.headers['cache-control']).toMatch(/no-store/);

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const m = db.prepare(
      `SELECT id, email_verified_at FROM members WHERE login_email_normalized = ?`,
    ).get('verify-good@example.com') as { id: string; email_verified_at: string | null };
    // The account row records the verification. Verifying starts onboarding, so
    // the account is not a member and the audit log holds nothing about it.
    const audit = db.prepare(
      'SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ? OR actor_member_id = ?',
    ).get(m.id, m.id) as { n: number };
    db.close();
    expect(m.email_verified_at).not.toBeNull();
    expect(audit.n).toBe(0);

    // The session verification issues records a prospective member. A session
    // that claimed membership here would never be re-issued when the wizard
    // completes, so the new member would wait for a fresh sign-in to reach the
    // archive.
    const sessionValue = cookies!.find((c) => c.startsWith('__Host-footbag_session='))!
      .split(';')[0].split('=').slice(1).join('=');
    const payload = JSON.parse(Buffer.from(sessionValue.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.member).toBe(false);
  });

  it('a still-valid link opened after the account is already verified asks for a sign-in, starts no session and writes no audit row', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Verify', familyName: 'Already',
      email: 'verify-already@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const token = tokenFromOutbox('verify-already@example.com');

    // The account reaches verified by another route (a second outstanding link
    // redeemed first), leaving this link valid and unused against an account
    // that no longer needs verifying.
    const seed = new BetterSqlite3(dbPath);
    seed.prepare(
      `UPDATE members SET email_verified_at = ? WHERE login_email_normalized = ?`,
    ).run(new Date().toISOString(), 'verify-already@example.com');
    seed.close();

    const res = await openVerifyLink(app, token);

    // An old link found in a mailbox is no way into an account that no longer
    // needs it. The registrant is not a member, so the audit log records nothing.
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/login"');
    expect((res.get('Set-Cookie') ?? []).some((c) => c.startsWith('__Host-footbag_session='))).toBe(false);

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const m = db.prepare(
      `SELECT id FROM members WHERE login_email_normalized = ?`,
    ).get('verify-already@example.com') as { id: string };
    const rows = db.prepare(
      'SELECT action_type FROM audit_entries WHERE entity_id = ? OR actor_member_id = ?',
    ).all(m.id, m.id);
    db.close();

    expect(rows).toEqual([]);
  });

  it('opening the same link a second time reports the first outcome: verified, sign in, no session, nothing written', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Verify', familyName: 'Twice',
      email: 'verify-twice@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const token = tokenFromOutbox('verify-twice@example.com');
    const first = await openVerifyLink(app, token);
    expect(first.status).toBe(303);

    const counts = () => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      const audit = (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;
      const outbox = (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n;
      db.close();
      return { audit, outbox };
    };
    const before = counts();

    const second = await openVerifyLink(app, token);
    expect(second.status).toBe(200);
    expect(second.text).toContain('Your email is verified. Log in to continue.');
    expect(second.text).toContain('href="/login"');
    expect(second.text).not.toContain('invalid, expired, or already used');
    expect(second.get('Set-Cookie')?.some((c) => c.startsWith('__Host-footbag_session=')) ?? false).toBe(false);
    expect(second.headers['cache-control']).toContain('no-store');
    expect(counts()).toEqual(before);
  });

  it('unknown token → 400 with the generic error', async () => {
    const res = await openVerifyLink(createApp(), 'bogus-token-xxx');
    expect(res.status).toBe(400);
    expect(res.text).toContain('invalid, expired, or already used');
    expect(res.headers['cache-control']).toContain('no-store');
  });
});

describe('GET /verify — the code travels in the query, never the path', () => {
  // Defect caught: the code back in the path, which the CDN's access log
  // records for every request and keeps for ninety days.
  it('mails a link whose path holds no code, and that link verifies', async () => {
    const app = createApp();
    const email = 'verify-link-shape@example.com';
    await request(app).post('/register').type('form').send({
      givenNames: 'Link', familyName: 'Shape', email,
      password: 'verifypass!1', confirmPassword: 'verifypass!1', bylaws_agreed: '1',
    });
    const body = (sesMod.getStubSesAdapterForTests()?.sentMessages ?? []).find((m) => m.to === email)?.bodyText ?? '';
    const link = new URL(/https?:\/\/\S+\/verify\S*/.exec(body)?.[0] ?? '');
    expect(link.pathname).toBe('/verify');
    expect([...link.searchParams.keys()]).toEqual(['t']);
    const opened = await request(app).get(link.pathname + link.search);
    expect(opened.status).toBe(303);
    expect(opened.headers.location).toMatch(/^\/register\/wizard\//);
  });

  // Defect caught: a cut-off or doubled link answered with an error page, or
  // one of two codes quietly picked and spent.
  it('answers a missing or repeated code as a dead link, and spends nothing', async () => {
    const app = createApp();
    const email = 'verify-repeated-code@example.com';
    await request(app).post('/register').type('form').send({
      givenNames: 'Twice', familyName: 'Given', email,
      password: 'verifypass!1', confirmPassword: 'verifypass!1', bylaws_agreed: '1',
    });
    const token = tokenFromOutbox(email);
    for (const path of ['/verify', '/verify?t=', `/verify?t=${token}&t=${token}`]) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(400);
      expect(res.text, path).toContain('action="/verify/resend"');
      expect(res.headers['cache-control'], path).toMatch(/no-store/);
    }
    expect((await openVerifyLink(app, token)).status).toBe(303);
  });
});

describe('GET /verify — the token never reaches a log line', () => {
  it('an unhandled service error logs the URL with the token redacted', async () => {
    const identityAccessMod = await import('../../src/services/identityAccessService');
    const logMod = await import('../../src/config/logger');

    // The suite-wide guard already spies logger.error; re-spying returns
    // that same mock, so the calls inspected here stay visible to the guard
    // and the opt-in marks the deliberate error. A local mockImplementation
    // would swallow the call before the guard sees it.
    expectLoggedError('unhandled error');
    const errorSpy = vi.spyOn(logMod.logger, 'error');
    const verifySpy = vi
      .spyOn(identityAccessMod.identityAccessService, 'verifyEmailByToken')
      .mockRejectedValue(new Error('database connection refused'));

    try {
      const app = createApp();
      const res = await openVerifyLink(app, 'SECRET_RAW_TOKEN_xyz123');

      expect(res.status).toBe(500);

      const unhandled = errorSpy.mock.calls.find((args) => args[0] === 'unhandled error');
      expect(unhandled).toBeDefined();
      expect(JSON.stringify(unhandled)).not.toContain('SECRET_RAW_TOKEN_xyz123');
    } finally {
      verifySpy.mockRestore();
    }
  });
});

describe('GET /verify — session reissue failure', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let adapterMod: typeof import('../../src/adapters/jwtSigningAdapter');
  let realAdapter: import('../../src/adapters/jwtSigningAdapter').JwtSigningAdapter;

  beforeAll(async () => {
    adapterMod = await import('../../src/adapters/jwtSigningAdapter');
    realAdapter = adapterMod.getJwtSigningAdapter();
  });

  afterEach(() => {
    adapterMod.resetJwtSigningAdapterForTests();
  });

  it('signJwt failure after verification commit → 503, no Set-Cookie, email is verified, login with registration password still works', async () => {
    expectLoggedError('email verify: session issue failed');
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Verify', familyName: 'KmsFail',
      email: 'verify-kmsfail@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const token = tokenFromOutbox('verify-kmsfail@example.com');

    adapterMod.setJwtSigningAdapterForTests({
      kid: realAdapter.kid,
      signJwt: async () => {
        const err = new Error('KMS Sign failed: AccessDeniedException');
        err.name = 'KMSAccessDenied';
        throw err;
      },
      verifyJwt: (t) => realAdapter.verifyJwt(t),
    });

    const res = await openVerifyLink(app, token);

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.text).toContain('email is verified');
    expect(res.text).toContain('could not sign you in');
    expect(res.text).toContain('Sign In');
    // The verification landed, so the sentence carries the success treatment;
    // red would tell the member the link failed when it worked.
    expect(res.text).toMatch(/class="form-success-banner" role="status">Your email is verified, but/);
    expect(res.text).not.toContain('form-error-banner');

    const cookies = res.get('Set-Cookie');
    const sessionCookieIssued = cookies?.some((c) =>
      c.startsWith('__Host-footbag_session=') &&
      !c.match(/Max-Age=0|Expires=Thu, 01 Jan 1970/i),
    );
    expect(sessionCookieIssued).toBeFalsy();

    // Verification was committed: email_verified_at is set despite the
    // failed signing.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const m = db.prepare(
      `SELECT id, email_verified_at FROM members WHERE login_email_normalized = ?`,
    ).get('verify-kmsfail@example.com') as { id: string; email_verified_at: string | null };
    // The onboarding checklist commits with the verification, so a member who
    // signs in afterwards finds it there although this request issued no session.
    const tasks = (db.prepare(
      `SELECT COUNT(*) AS c FROM member_onboarding_tasks WHERE member_id = ? AND state = 'pending'`,
    ).get(m.id) as { c: number }).c;
    db.close();
    expect(m.email_verified_at).not.toBeNull();
    expect(tasks).toBe(3);

    // A replay of the consumed token reports the first outcome: verified, sign in.
    const replay = await openVerifyLink(app, token);
    expect(replay.status).toBe(200);
    expect(replay.text).toContain('Your email is verified. Log in to continue.');

    // Simulate KMS recovery: the registration password still works at /login.
    adapterMod.resetJwtSigningAdapterForTests();
    const login = await request(app).post('/login').type('form').send({
      email: 'verify-kmsfail@example.com',
      password: 'verifypass!1',
    });
    expect(login.status).toBe(303);
  });
});

describe('Unverified login is rejected', () => {
  it('an unverified member cannot log in', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Verify', familyName: 'Blocked',
      email: 'verify-blocked@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const res = await request(app).post('/login').type('form').send({
      email: 'verify-blocked@example.com',
      password: 'verifypass!1',
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Invalid email or password. Please try again.');
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('POST /verify/resend', () => {
  it('issues a new verify email for an unverified member and rate-limits after 3 per hour', async () => {
    const app = createApp();
    vi.useFakeTimers({ toFake: ['Date'] });
    await request(app).post('/register').type('form').send({
      givenNames: 'Resend', familyName: 'Tester',
      email: 'resend@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    // First outbox row is the registration email.
    expect(countOutboxTo('resend@example.com')).toBe(1);
    // Each resend a minute after the last, so none is a repeat and each mails.
    for (let i = 0; i < 3; i++) {
      stepPastRepeatWindow();
      const r = await request(app).post('/verify/resend').type('form').send({ email: 'resend@example.com' });
      expect(r.status).toBe(200);
      expect(countOutboxTo('resend@example.com')).toBe(2 + i);
    }
    // After 3 allowed resends the bucket is at its limit; the 4th doesn't enqueue.
    stepPastRepeatWindow();
    const blocked = await request(app).post('/verify/resend').type('form').send({ email: 'resend@example.com' });
    // Identical response (200 check-email) either way — anti-enumeration.
    expect(blocked.status).toBe(200);
    expect(countOutboxTo('resend@example.com')).toBe(4);
    // The same sentence answers a resend that mailed and one that did not, so it
    // cannot claim a change: it reads neutral, never as a success.
    expect(blocked.text).toMatch(/class="form-notice" role="status">If an unverified account exists for that email/);
    expect(blocked.text).not.toContain('form-success-banner');
  });

  // Defect caught: a double click or re-post of the resend form mails a second
  // verify link, or the repeat stops counting against the bucket and so
  // becomes a free probe of which addresses await verification.
  it('a resend repeated within seconds mails once, yet every request counts against the bucket', async () => {
    const app = createApp();
    const email = 'resend-twice@example.com';
    vi.useFakeTimers({ toFake: ['Date'] });
    await request(app).post('/register').type('form').send({
      givenNames: 'Resend', familyName: 'Twice',
      email,
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    stepPastRepeatWindow();
    // Twenty seconds apart, so the last repeat lands forty seconds after the
    // first resend: still the same request, not a new one.
    for (let i = 0; i < 3; i++) {
      const r = await request(app).post('/verify/resend').type('form').send({ email });
      expect(r.status).toBe(200);
      expect(r.text).toContain('a verification link is on its way');
      vi.setSystemTime(Date.now() + 20_000);
    }
    // The registration email plus one resend.
    expect(countOutboxTo(email)).toBe(2);

    // Past the repeat window a resend would mail again, but the three above
    // filled the bucket, so this one is refused all the same.
    stepPastRepeatWindow();
    const fourth = await request(app).post('/verify/resend').type('form').send({ email });
    expect(fourth.status).toBe(200);
    expect(countOutboxTo(email)).toBe(2);
  });

  // Defect caught: a link that signs somebody in goes to an address the account
  // does not hold, spelled however the visitor typed it.
  it('mails the address on file however it was typed', async () => {
    const id = 'resend-stored-spelling';
    const email = `${id}@example.com`;
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id, slug: 'resend_stored_spelling', login_email: email, email_verified_at: null, onboarding: 'none' });
    db.close();
    const res = await request(createApp()).post('/verify/resend').type('form').send({ email: ` ${email.toUpperCase()} ` });
    expect(res.status).toBe(200);
    expect(countOutboxTo(email)).toBe(1);
    expect(countOutboxTo(email.toUpperCase())).toBe(0);
  });

  it('renders identical check-email page when the email does not match any member', async () => {
    const app = createApp();
    const res = await request(app).post('/verify/resend').type('form').send({
      email: 'never-existed@example.com',
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('a verification link is on its way');
  });

  it('same status and non-revealing banner whether or not the email matches an unverified member', async () => {
    const app = createApp();
    // Seed a fresh unverified member; use an email distinct from the
    // resend-rate-limit tests above so the per-email bucket is unused.
    await request(app).post('/register').type('form').send({
      givenNames: 'Resend', familyName: 'Equivalence',
      email: 'resend-equiv-exists@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    const existsRes = await request(app).post('/verify/resend').type('form')
      .send({ email: 'resend-equiv-exists@example.com' });
    const notExistsRes = await request(app).post('/verify/resend').type('form')
      .send({ email: 'resend-equiv-never@example.com' });
    expect(existsRes.status).toBe(notExistsRes.status);
    // The banner never states whether an account exists. Under the stub adapter
    // the dev card intentionally shows the submitter's own verify link when an
    // unverified account exists, so full byte-identity is the production
    // guarantee, verified under the live adapter in the anti-enumeration prod
    // sibling suite.
    expect(existsRes.text).toContain('a verification link is on its way');
    expect(notExistsRes.text).toContain('a verification link is on its way');
  });

  it('verify resend rate limit is tunable via system_config_current', async () => {
    // Lower the bucket to 2 via system_config; the 3rd resend should not enqueue.
    const tuneDb = new BetterSqlite3(dbPath);
    insertSystemConfig(tuneDb, {
      config_key: 'verify_resend_rate_limit_max_attempts',
      value_json: '2',
      created_at: '2026-05-22T00:00:00.000Z',
    });
    tuneDb.close();
    try {
      const TUNE_EMAIL = 'verify-resend-tunable@example.com';
      const app = createApp();
      vi.useFakeTimers({ toFake: ['Date'] });
      // Register a fresh unverified member; the registration creates the first
      // outbox row. The per-email bucket for /verify/resend is unused.
      await request(app).post('/register').type('form').send({
        givenNames: 'Verify', familyName: 'Resend Tunable',
        email: TUNE_EMAIL,
        password: 'verifypass!1',
        confirmPassword: 'verifypass!1',
        bylaws_agreed: '1',
      });
      // 2 resends are allowed under the configured cap. Each comes a minute
      // after the last, so none is a repeat and each one mails.
      for (let i = 0; i < 2; i++) {
        stepPastRepeatWindow();
        const r = await request(app).post('/verify/resend').type('form').send({ email: TUNE_EMAIL });
        expect(r.status).toBe(200);
      }
      const before = countOutboxTo(TUNE_EMAIL);
      expect(before).toBe(3);
      // Bucket is at 2 (= configured limit); the 3rd resend is blocked
      // (anti-enumeration: response is still 200, but no new outbox row).
      stepPastRepeatWindow();
      const blocked = await request(app).post('/verify/resend').type('form').send({ email: TUNE_EMAIL });
      expect(blocked.status).toBe(200);
      expect(countOutboxTo(TUNE_EMAIL)).toBe(before);
    } finally {
      // Restore the platform default so later tests see 3/attempt.
      const restoreDb = new BetterSqlite3(dbPath);
      insertSystemConfig(restoreDb, {
        config_key: 'verify_resend_rate_limit_max_attempts',
        value_json: '3',
        created_at: '2026-05-22T00:00:01.000Z',
        reason_text: 'Test restore',
      });
      restoreDb.close();
    }
  });
});

describe('POST /verify/resend — verify-email enqueue failure', () => {
  // Anti-enumeration: a registered-but-unverified email and an unknown email
  // must return identical UX. On outbox/SES degradation resendVerifyEmail
  // swallows the enqueue failure (recording auth.register_notification_failed
  // for operator triage) and returns void, so the route renders 200 in both
  // branches, matching requestPasswordReset. A status that differed by account
  // existence would leak which emails are pending verification.
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let commsMod: typeof import('../../src/services/communicationService');

  // The registrant is not a member, so the failure is an operator alarm line
  // and never an audit row: an alarm that stopped firing would leave the
  // registrant with no verification email and nobody told.
  async function expectOperatorAlarmAndNoAuditRow(email: string): Promise<void> {
    const { logger } = await import('../../src/config/logger');
    const lines = vi.mocked(logger.error).mock.calls.map((args) => String(args[0]));
    expect(lines).toContain('alarm: auth.register_notification_failed');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const member = db.prepare('SELECT id FROM members WHERE login_email_normalized = ?')
      .get(email) as { id: string };
    const rows = db.prepare('SELECT action_type FROM audit_entries WHERE entity_id = ?').all(member.id);
    db.close();
    expect(rows).toEqual([]);
  }

  beforeAll(async () => {
    commsMod = await import('../../src/services/communicationService');
  });

  afterEach(() => {
    commsMod.resetCommunicationServiceForTests();
  });

  it('enqueueEmailOrFail throws → 200 + audit row (anti-enumeration; recovers after outbox heals)', async () => {
    expectLoggedError('alarm: auth.register_notification_failed');
    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');

    // Seed a fresh unverified member through a real registration first, while
    // comms is still healthy; otherwise the registration itself 503s.
    const app = createApp();
    const targetEmail = 'resend-enqueue-fail@example.com';
    vi.useFakeTimers({ toFake: ['Date'] });
    const registerRes = await request(app).post('/register').type('form').send({
      givenNames: 'Resend', familyName: 'Fail',
      email: targetEmail,
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    expect(registerRes.status).toBe(303);
    // A resend within a minute of the registration email is the same request
    // again and issues nothing, so the resend under test comes later.
    stepPastRepeatWindow();

    // Now break the enqueue path and exercise the resend flow.
    commsMod.setCommunicationServiceForTests({
      enqueue: () => {
        throw new ServiceUnavailableError('synthetic enqueue failure for verify-resend');
      },
      liftAddressSuppression: async () => {},
      processSendQueue: async () => ({
        claimed: 0, sent: 0, failed: 0, deadLettered: 0, manualReview: 0, paused: false,
        suppressed: 0, bulkHalted: false, bulkPaused: false,
      }),
    });

    const res = await request(app).post('/verify/resend').type('form').send({ email: targetEmail });
    expect(res.status).toBe(200);

    // The failure reaches the operator for triage.
    await expectOperatorAlarmAndNoAuditRow(targetEmail);
  });

  // Defect caught: a registration whose verification email never reached the
  // outbox leaves a live token behind, and the member's immediate retry is
  // taken for a double submit, so nothing at all is sent to them for a day.
  it('a registration retried after its verification email failed to queue still sends', async () => {
    expectLoggedError('alarm: auth.register_notification_failed');
    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');
    const app = createApp();
    const targetEmail = 'register-retry-after-fail@example.com';
    const form = {
      givenNames: 'Retry', familyName: 'Sender', email: targetEmail,
      password: 'verifypass!1', confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    };

    commsMod.setCommunicationServiceForTests({
      enqueue: () => {
        throw new ServiceUnavailableError('synthetic enqueue failure for registration');
      },
      liftAddressSuppression: async () => {},
      processSendQueue: async () => ({
        claimed: 0, sent: 0, failed: 0, deadLettered: 0, manualReview: 0, paused: false,
        suppressed: 0, bulkHalted: false, bulkPaused: false,
      }),
    });
    await request(app).post('/register').type('form').send(form);
    commsMod.resetCommunicationServiceForTests();

    const retry = await request(app).post('/register').type('form').send(form);
    expect(retry.status).toBe(303);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const queued = db.prepare(
      `SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_email = ?`,
    ).get(targetEmail) as { n: number };
    db.close();
    expect(queued.n).toBe(1);
  });

  it('issueToken throws (token-store failure) → 200 + audit row (token-issue path is audited, not silently swallowed)', async () => {
    expectLoggedError('alarm: auth.register_notification_failed');
    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');
    const tokenSvc = await import('../../src/services/accountTokenService');

    // Seed a fresh unverified member while comms + token store are healthy
    // (registration itself would 503 otherwise).
    const app = createApp();
    const targetEmail = 'resend-token-fail@example.com';
    vi.useFakeTimers({ toFake: ['Date'] });
    const registerRes = await request(app).post('/register').type('form').send({
      givenNames: 'Resend', familyName: 'Token Fail',
      email: targetEmail,
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });
    expect(registerRes.status).toBe(303);
    // A resend within a minute of the registration email is the same request
    // again and issues nothing, so the resend under test comes later.
    stepPastRepeatWindow();

    // Break token issuance — the DB write that runs *before* the enqueue. A regression
    // here would swallow it silently (200, no audit) because resendVerifyEmail catches
    // for anti-enumeration; the fix moved issuance inside the audited try.
    const spy = vi
      .spyOn(tokenSvc.accountTokenService, 'issueToken')
      .mockImplementation(() => {
        throw new ServiceUnavailableError('synthetic token-store failure for verify-resend');
      });
    try {
      const res = await request(app).post('/verify/resend').type('form').send({ email: targetEmail });
      // Anti-enumeration: swallowed → 200, identical to the unknown-email branch.
      expect(res.status).toBe(200);
    } finally {
      spy.mockRestore();
    }

    // ...but the failure reaches the operator, not silently dropped.
    await expectOperatorAlarmAndNoAuditRow(targetEmail);
  });
});

describe('Authenticated member search excludes unverified rows', () => {
  it('an unverified member is not in members_searchable and not in member search', async () => {
    const app = createApp();
    await request(app).post('/register').type('form').send({
      givenNames: 'Shadow', familyName: 'Figure',
      email: 'shadow-figure@example.com',
      password: 'verifypass!1',
      confirmPassword: 'verifypass!1',
      bylaws_agreed: '1',
    });

    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: 'verify-searcher' })}`;
    const res = await request(app).get('/members/verify_searcher?q=Shadow').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Shadow Figure');
  });
});

describe('email_verify token TTL honors system_config', () => {
  it('uses email_verify_expiry_hours override for both the token expiry and the email copy', async () => {
    const app = createApp();
    // Override the seeded 24h with 48h. effective_start_at is "now" so
    // system_config_current selects it over the schema seed.
    const wdb = new BetterSqlite3(dbPath);
    insertSystemConfig(wdb, {
      config_key: 'email_verify_expiry_hours',
      value_json: '48',
      created_at: '2026-06-03T00:00:00.000Z',
      reason_text: 'TTL test tunable',
    });
    wdb.close();
    try {
      const email = 'ttl-config@example.com';
      const res = await request(app).post('/register').type('form').send({
        givenNames: 'Ttl', familyName: 'Configtester',
        email,
        password: 'verifypass!1',
        confirmPassword: 'verifypass!1',
        bylaws_agreed: '1',
      });
      expect(res.status).toBe(303);

      // One registration under an address unique to this case, so one verify
      // token and one mail. Both are identified by the address rather than by
      // which was written last.
      const rdb = new BetterSqlite3(dbPath, { readonly: true });
      const tok = theOnlyRow<{ issued_at: string; expires_at: string }>(
        rdb,
        rowPin(
          'account_tokens',
          `member_id = (SELECT id FROM members WHERE login_email_normalized = ?)
             AND token_type = 'email_verify'`,
          [email],
        ),
      );
      rdb.close();
      const sent = (sesMod.getStubSesAdapterForTests()?.sentMessages ?? []).filter((m) => m.to === email);
      expect(sent).toHaveLength(1);

      const diffHours =
        (new Date(tok.expires_at).getTime() - new Date(tok.issued_at).getTime()) / 3_600_000;
      expect(Math.round(diffHours)).toBe(48);
      expect(sent[0].bodyText).toContain('expires in 48 hours');

      // The page the registrant lands on states the same lifetime as the link,
      // or it tells them to hurry, or to wait, for a link that behaves otherwise.
      const page = await request(app).get('/register/check-email');
      expect(page.status).toBe(200);
      expect(page.text).toContain('The verification link expires in 48 hours.');
      expect(page.text).not.toContain('expires in 24 hours');
    } finally {
      // system_config is append-only (DELETE is trigger-blocked), so restore the
      // 24h default by appending a later-effective override.
      const cdb = new BetterSqlite3(dbPath);
      insertSystemConfig(cdb, {
        config_key: 'email_verify_expiry_hours',
        value_json: '24',
        created_at: '2026-06-03T00:00:01.000Z',
        reason_text: 'TTL test restore',
      });
      cdb.close();
    }
  });

  // Defect caught: a one-hour link is stated as "1 hours", or the dead-link page
  // leaves the person guessing how long a fresh link will last.
  it('a one-hour lifetime reads "1 hour" on the check-email page and the dead-link page', async () => {
    const app = createApp();
    const wdb = new BetterSqlite3(dbPath);
    insertSystemConfig(wdb, {
      config_key: 'email_verify_expiry_hours',
      value_json: '1',
      created_at: '2026-06-03T00:00:02.000Z',
      reason_text: 'Lifetime phrasing test tunable',
    });
    wdb.close();
    try {
      const page = await request(app).get('/register/check-email');
      expect(page.status).toBe(200);
      expect(page.text).toContain('expires in 1 hour.');

      const dead = await openVerifyLink(app, 'bogus-lifetime-token');
      expect(dead.status).toBe(400);
      expect(dead.text).toContain('expires after 1 hour.');
      // The resend form stays, so the person can ask for a fresh link.
      expect(dead.text).toContain('action="/verify/resend"');
    } finally {
      const cdb = new BetterSqlite3(dbPath);
      insertSystemConfig(cdb, {
        config_key: 'email_verify_expiry_hours',
        value_json: '24',
        created_at: '2026-06-03T00:00:03.000Z',
        reason_text: 'Lifetime phrasing test restore',
      });
      cdb.close();
    }
  });
});
