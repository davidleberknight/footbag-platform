/**
 * Adversarial tests: oversized payloads, unicode mischief, race conditions.
 *
 * Covers:
 *   - oversized payloads (1 MB form body, oversized bio, oversized name fields)
 *   - unicode mischief (RTL override, zero-width joiners, homoglyphs)
 *   - race conditions (simultaneous registration with same email, concurrent
 *     token consumption)
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3084');

let createApp: Awaited<ReturnType<typeof importApp>>;

const MEMBER_ID       = 'edge-member-001';
const MEMBER_SLUG     = 'edge_member';
const MEMBER_EMAIL    = 'edge@example.com';
const MEMBER_PASSWORD = 'OrigPass!1';

function ownCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, {
    id: MEMBER_ID,
    slug: MEMBER_SLUG,
    login_email: MEMBER_EMAIL,
    display_name: 'Edge Member',
    password_hash: await hashTestPassword(MEMBER_PASSWORD),
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  // Clear any per-test state that accumulates (outbox, tokens, accrued bios).
  const db = new BetterSqlite3(dbPath);
  db.prepare('DELETE FROM outbox_emails').run();
  db.prepare('DELETE FROM account_tokens').run();
  db.prepare('UPDATE members SET bio = ? WHERE id = ?').run('', MEMBER_ID);
  db.close();
});

// ── Oversized payloads ────────────────────────────────────────────────────────

describe('Oversized payloads', () => {
  it('bio >1000 chars is rejected (validation ceiling)', async () => {
    const oversized = 'x'.repeat(1001);
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: oversized, firstCompetitionYear: '', showCompetitiveResults: 'on' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it('bio =1000 chars is accepted (exact ceiling)', async () => {
    const atMax = 'x'.repeat(1000);
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: atMax, city: 'Portland', region: 'OR', country: 'USA', birthDay: '14', birthMonth: '3', birthYear: '1978', firstCompetitionYear: '', showCompetitiveResults: 'on' });
    expect(res.status).toBeLessThan(400);
  });

  it('display name far over 70 chars is refused by the display-name length rule', async () => {
    // Mixed case, ending in the family name, so every other name rule accepts
    // it and only the length rule can refuse it. A length rule that stopped
    // firing would store a 10,000-character public name.
    const oversized = 'A' + 'b'.repeat(10000) + ' User';
    const res = await request(createApp())
      .post('/register')
      .type('form')
      .send({
        email: 'oversize-display@example.com',
        givenNames: 'Valid', familyName: 'User',
        displayName: oversized,
        password: 'ValidPass1!',
        confirmPassword: 'ValidPass1!',
        bylaws_agreed: '1',
      });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Display name must be 70 characters or fewer');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT 1 FROM members WHERE login_email_normalized = ?').get('oversize-display@example.com');
    db.close();
    expect(row).toBeUndefined();
  });

  it('given names far over 35 chars are refused by the given-names length rule', async () => {
    // Mixed case, so it is kept as typed. Without the given-names rule the
    // assembled-name rule would still refuse it, with a different message,
    // which is why the message is what this asserts.
    const oversized = 'C' + 'c'.repeat(10000);
    const res = await request(createApp())
      .post('/register')
      .type('form')
      .send({
        email: 'oversize-real@example.com',
        givenNames: oversized,
        familyName: 'Toolong',
        displayName: 'Cara Toolong',
        password: 'ValidPass1!',
        confirmPassword: 'ValidPass1!',
        bylaws_agreed: '1',
      });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Given names must be 35 characters or fewer');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT 1 FROM members WHERE login_email_normalized = ?').get('oversize-real@example.com');
    db.close();
    expect(row).toBeUndefined();
  });

  it('oversized request body is rejected with 413; server stays responsive afterward', async () => {
    const app = createApp();
    // The site reads a form of up to 500 KB, which holds its longest form filled in.
    const formOf = (bytes: number) => `bio=${'x'.repeat(bytes - 'bio='.length)}`;
    const post = (bytes: number) => request(app)
      .post(`/members/${MEMBER_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send(formOf(bytes));
    // At the limit the form is read, and refused on its own page for its long bio.
    expect((await post(500 * 1024)).status).toBe(422);
    const res = await post(500 * 1024 + 1);
    // An oversized body is a client-input condition: the canonical 413 Payload
    // Too Large, not a 500 server fault. A 500 here would also raise a spurious
    // unhandled-error alarm, so the absence of a logged error is part of the
    // contract (the global spy fails the test on any unexpected logger.error).
    expect(res.status).toBe(413);

    // Process stayed up: a subsequent request succeeds.
    const followup = await request(app)
      .get(`/members/${MEMBER_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(followup.status).toBe(200);
  });
});

// ── Unparseable requests ──────────────────────────────────────────────────────
//
// A request the framework cannot parse is the client's fault, answered with
// the parser's own 4xx. Falling through to the catch-all instead would answer
// 500 and write an error-level log line, which pages the operator; anyone on
// the internet can send such a request, so that is an alarm flood. The global
// logger.error spy fails each case if the error line comes back.

describe('Unparseable requests', () => {
  it('malformed JSON body answers 400, not the 500 page', async () => {
    const res = await request(createApp())
      .post('/ipc/job-events')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(res.status).toBe(400);
  });

  it('a body in an encoding the parser cannot read answers 415', async () => {
    const res = await request(createApp())
      .post('/login')
      .type('form')
      .set('Content-Encoding', 'x-unknown')
      .send('email=x');
    expect(res.status).toBe(415);
  });

  it('a broken percent-escape in a route parameter answers 400', async () => {
    const res = await request(createApp()).get('/members/%E0%A4%A');
    expect(res.status).toBe(400);
  });
});

// ── Unicode mischief ──────────────────────────────────────────────────────────

describe('Unicode adversarial input', () => {
  // U+202E RIGHT-TO-LEFT OVERRIDE — reverses subsequent char rendering
  // U+200D ZERO-WIDTH JOINER — invisible, can hide chars
  // Cyrillic 'а' (U+0430) visually identical to Latin 'a' (homoglyph)
  const PAYLOADS: { name: string; bio: string }[] = [
    { name: 'RTL override',        bio: 'Hello\u202E reversed text' },
    { name: 'zero-width joiner',   bio: 'Hel\u200Dlo invisible chars' },
    { name: 'homoglyph (cyrillic)', bio: 'Cyrillic \u0430\u0440\u043C ≈ Latin arm' },
    { name: 'mixed LTR/RTL marks', bio: '\u202E\u202D\u200F\u200E marks' },
  ];

  for (const p of PAYLOADS) {
    it(`bio with ${p.name} stores and renders without crashing`, async () => {
      const app = createApp();
      const saveRes = await request(app)
        .post(`/members/${MEMBER_SLUG}/edit`)
        .set('Cookie', ownCookie())
        .type('form')
        .send({ bio: p.bio, city: 'Portland', region: 'OR', country: 'USA', birthDay: '14', birthMonth: '3', birthYear: '1978', firstCompetitionYear: '', showCompetitiveResults: 'on' });
      expect(saveRes.status).toBeLessThan(500);

      // Fetch profile edit form; the server must render without error.
      const viewRes = await request(app)
        .get(`/members/${MEMBER_SLUG}/edit`)
        .set('Cookie', ownCookie());
      expect(viewRes.status).toBe(200);
    });
  }
});

// ── Race conditions ───────────────────────────────────────────────────────────

describe('Race conditions', () => {
  it('two simultaneous registrations with the same email → at most one member row', async () => {
    const email = 'race-same@example.com';
    const app = createApp();

    // Fire two registrations concurrently. Whichever wins, DB should have at
    // most one row (the silent-duplicate branch does not insert; the winning
    // branch does). The other path must not insert a second row.
    await Promise.all([
      request(app).post('/register').type('form').send({
        email, givenNames: 'Race', familyName: 'One', displayName: 'Race One',
        password: 'ValidPass1!', confirmPassword: 'ValidPass1!',
        bylaws_agreed: '1',
      }),
      request(app).post('/register').type('form').send({
        email, givenNames: 'Race', familyName: 'Two', displayName: 'Race Two',
        password: 'ValidPass1!', confirmPassword: 'ValidPass1!',
        bylaws_agreed: '1',
      }),
    ]);

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare(
      'SELECT COUNT(*) AS n FROM members WHERE login_email_normalized = ?',
    ).get(email) as { n: number };
    db.close();
    // Exactly one member exists for this email; the other request either
    // silent-duplicated or lost the race cleanly.
    expect(row.n).toBeLessThanOrEqual(1);
  });

  it('concurrent consumption of the same reset token → only one succeeds', async () => {
    const app = createApp();

    // Mint a fresh reset token. On a dev or staging host the forgot-sent page
    // renders the reset link in the simulated-email card, so read the token from
    // the response HTML (the enqueued outbox body is scrubbed by the card drain).
    const forgot = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: MEMBER_EMAIL });
    expect(forgot.status).toBe(200);
    const match = forgot.text.match(/\/password\/reset\?t(?:=|&#x3D;)([A-Za-z0-9_-]+)/);
    if (!match) throw new Error('no reset link rendered in the simulated-email card');
    const token = match[1];

    // Two concurrent requests with the same token — exactly one should redirect,
    // the other should render a "invalid/expired" error. Never both succeed.
    const [a, b] = await Promise.all([
      request(app).post(`/password/reset?t=${token}`).type('form').send({
        newPassword: 'RacePass1!', confirmPassword: 'RacePass1!',
      }),
      request(app).post(`/password/reset?t=${token}`).type('form').send({
        newPassword: 'RacePass2!', confirmPassword: 'RacePass2!',
      }),
    ]);
    const successes = [a, b].filter(r => r.status === 303).length;
    expect(successes).toBe(1);
  });
});

describe('Query string parsing', () => {
  // Express defaults its query parser to 'extended', which routes every request
  // through the `qs` library with allowPrototypes: true. Nothing here needs what
  // that adds: every query parameter the application reads is a flat scalar, and
  // no route, view or link uses bracket notation. The app sets 'simple' instead,
  // which is Node's own parser and the same choice request bodies already make
  // with express.urlencoded({ extended: false }).
  //
  // Asserted against the parser Express actually compiled and will run, rather
  // than against a response status. No route exposes the shape of req.query, so
  // a request-level check would pass under either parser and prove nothing.
  // 'query parser fn' is the compiled function the query middleware calls.
  const queryParser = (): ((s: string) => Record<string, unknown>) =>
    createApp().get('query parser fn');

  it('does not expand bracket notation into nested objects', () => {
    // Under 'extended' this yields { a: { b: 'c' } }. Under 'simple' the
    // bracketed name stays a literal key, which is what proves qs is not on the
    // request path.
    const parsed = queryParser()('a[b]=c');
    expect(parsed).toEqual({ 'a[b]': 'c' });
    expect(parsed['a']).toBeUndefined();
  });

  it('does not let a query key reach constructor or prototype names', () => {
    // allowPrototypes: true is what lets attacker-supplied keys reach these
    // names, and it is the stated precondition of more than one advisory
    // against qs. Node's parser has no such option, so the shape stays inert:
    // one literal key, and no traversal into the prototype chain.
    const parsed = queryParser()('x[constructor][isBuffer]=y');
    expect(parsed).toEqual({ 'x[constructor][isBuffer]': 'y' });
    expect(Object.keys(parsed)).toHaveLength(1);
  });

  it('still gives repeated keys as an array, the one multi-value shape in use', () => {
    // The behaviour that must survive the switch. Had it not, a filter that
    // accepts a repeated parameter would silently collapse to a single value.
    expect(queryParser()('q=a&q=b')).toEqual({ q: ['a', 'b'] });
  });
});
