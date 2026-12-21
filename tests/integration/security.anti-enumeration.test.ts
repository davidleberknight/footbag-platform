/**
 * Adversarial tests: anti-enumeration assertions.
 *
 * Timing attacks against anti-enumeration endpoints (login, password reset,
 * claim lookup). Endpoints that could leak existence (login, password reset,
 * email verify, claim lookup) must return identical UX for 'exists' vs
 * 'does not exist' cases.
 *
 * This suite asserts the long-term contract that the identity-probing
 * endpoints are response-shape-identical for positive and negative inputs.
 * Strict timing comparisons are omitted because they flake under CI jitter;
 * shape equality is the durable assertion. Services enforce the actual
 * behavior at `src/services/identityAccessService.ts`; these tests pin
 * against regression.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import BetterSqlite3 from 'better-sqlite3';
import { insertBarredEmailHash, insertMember } from '../fixtures/factories';
import { normalizeAntiEnumerationBody } from '../fixtures/normalizeAntiEnumerationBody';

const { dbPath } = setTestEnv('3082');

let createApp: Awaited<ReturnType<typeof importApp>>;

const KNOWN_EMAIL         = 'known@example.com';
const UNKNOWN_EMAIL       = 'nobody@example.com';
const UNVERIFIED_EMAIL    = 'unverified@example.com';
const KNOWN_PASSWORD      = 'KnownPass1!';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const hash = await hashTestPassword(KNOWN_PASSWORD);
  insertMember(db, {
    id: 'anti-enum-known-001',
    slug: 'known_user',
    login_email: KNOWN_EMAIL,
    display_name: 'Known User',
    password_hash: hash,
  });
  insertMember(db, {
    id: 'anti-enum-unverified-001',
    slug: 'unverified_user',
    login_email: UNVERIFIED_EMAIL,
    display_name: 'Unverified User',
    password_hash: hash,
    email_verified_at: null,
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ── POST /login ───────────────────────────────────────────────────────────────

describe('POST /login — response shape identical for exists vs not-exists', () => {
  it('identical status and body shape', async () => {
    const app = createApp();

    const knownWrongPw = await request(app)
      .post('/login')
      .type('form')
      .send({ email: KNOWN_EMAIL, password: 'WrongPass1!' });

    const unknownEmail = await request(app)
      .post('/login')
      .type('form')
      .send({ email: UNKNOWN_EMAIL, password: 'WrongPass1!' });

    expect(knownWrongPw.status).toBe(unknownEmail.status);
    // Whole-body identity, not a length comparison: two pages of the same size
    // can still differ in the words that leak, so a tolerance band cannot tell
    // a non-revealing refusal from a revealing one.
    expect(normalizeAntiEnumerationBody(knownWrongPw.text))
      .toBe(normalizeAntiEnumerationBody(unknownEmail.text));
    // Both must use the same user-facing error phrase.
    expect(knownWrongPw.text).toContain('Invalid email or password. Please try again.');
    expect(unknownEmail.text).toContain('Invalid email or password. Please try again.');
  });

  it('unverified member login matches wrong-password response shape', async () => {
    const app = createApp();
    const knownWrongPw = await request(app)
      .post('/login')
      .type('form')
      .send({ email: KNOWN_EMAIL, password: 'WrongPass1!' });
    const unverified = await request(app)
      .post('/login')
      .type('form')
      .send({ email: UNVERIFIED_EMAIL, password: 'WrongPass1!' });
    expect(unverified.status).toBe(knownWrongPw.status);
    expect(normalizeAntiEnumerationBody(unverified.text))
      .toBe(normalizeAntiEnumerationBody(knownWrongPw.text));
    expect(unverified.text).toContain('Invalid email or password. Please try again.');
  });
});

// ── POST /password/forgot ─────────────────────────────────────────────────────

describe('POST /password/forgot — non-revealing sent page for exists vs not-exists', () => {
  it('identical status and the same non-revealing banner for both', async () => {
    const app = createApp();

    const known = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: KNOWN_EMAIL });

    const unknown = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: UNKNOWN_EMAIL });

    expect(known.status).toBe(unknown.status);
    expect(known.status).toBe(200);
    // The banner never states whether an account exists. Under the stub adapter
    // the dev card intentionally differs (it shows the submitter's own reset link
    // when an account exists), so full byte-identity is the production guarantee,
    // verified under the live adapter in the prod sibling suite.
    expect(known.text).toContain('If an account exists');
    expect(unknown.text).toContain('If an account exists');
  });
});

// ── POST /verify/resend ───────────────────────────────────────────────────────

describe('POST /verify/resend — non-revealing page for exists/unverified/unknown', () => {
  it('identical status and the same non-revealing banner across all three cases', async () => {
    const app = createApp();

    const unverified = await request(app)
      .post('/verify/resend')
      .type('form')
      .send({ email: UNVERIFIED_EMAIL });

    const alreadyVerified = await request(app)
      .post('/verify/resend')
      .type('form')
      .send({ email: KNOWN_EMAIL });

    const unknown = await request(app)
      .post('/verify/resend')
      .type('form')
      .send({ email: UNKNOWN_EMAIL });

    expect(unverified.status).toBe(alreadyVerified.status);
    expect(unverified.status).toBe(unknown.status);
    expect(unverified.status).toBe(200);

    // The banner never states whether an account exists. Under the stub adapter
    // the dev card intentionally differs (it shows the submitter's own verify
    // link when an unverified account exists), so full byte-identity is the
    // production guarantee, verified under the live adapter in the prod sibling.
    expect(unverified.text).toContain('a verification link is on its way');
    expect(alreadyVerified.text).toContain('a verification link is on its way');
    expect(unknown.text).toContain('a verification link is on its way');
  });
});

// ── POST /register (duplicate email) ──────────────────────────────────────────

describe('POST /register — duplicate email is indistinguishable from a fresh registration', () => {
  it('fresh registration and duplicate email both return the identical 303, no existence leak', async () => {
    const app = createApp();

    const fresh = await request(app)
      .post('/register')
      .type('form')
      .send({
        email: 'fresh@example.com',
        givenNames: 'Fresh', familyName: 'User',
        displayName: 'Fresh User',
        password: 'FreshPass1!',
        confirmPassword: 'FreshPass1!',
        bylaws_agreed: '1',
      });
    expect(fresh.status).toBe(303);
    expect(fresh.headers.location).toBe('/register/check-email');

    const duplicate = await request(app)
      .post('/register')
      .type('form')
      .send({
        email: KNOWN_EMAIL,
        givenNames: 'Another', familyName: 'User',
        displayName: 'Another User',
        password: 'AnotherPass1!',
        confirmPassword: 'AnotherPass1!',
        bylaws_agreed: '1',
      });
    // Same status and redirect as the fresh registration; the response must
    // never reveal that the email is already registered.
    expect(duplicate.status).toBe(fresh.status);
    expect(duplicate.headers.location).toBe(fresh.headers.location);
    expect(duplicate.text).not.toContain('already exists');
  });
});

// ── POST /register (typed profile URL already taken) ─────────────────────────

describe('POST /register — a taken typed profile URL answers alike for a new, a registered and a barred address', () => {
  // Defect caught: one submission using someone else's profile URL tells a visitor
  // whether an address already holds an account, or was barred by an expulsion,
  // because those two return "check your email" before the URL is ever checked.
  it('identical status and body for all three addresses', async () => {
    const BARRED_EMAIL = 'barred-taken-url@example.com';
    const db = new BetterSqlite3(dbPath);
    const { barredEmailHash } = await import('../../src/lib/barredEmailHash');
    insertBarredEmailHash(db, barredEmailHash(BARRED_EMAIL));
    db.close();
    const app = createApp();
    const submit = (email: string) => request(app)
      .post('/register')
      .type('form')
      .send({
        email,
        givenNames: 'Probing', familyName: 'User',
        password: 'ProbePass1!',
        confirmPassword: 'ProbePass1!',
        bylaws_agreed: '1',
        // The seeded known member's own profile URL; it carries the family name, so only its being taken refuses it.
        slug: 'known_user',
      });

    const fresh = await submit('never-registered-url@example.com');
    const known = await submit(KNOWN_EMAIL);
    const barred = await submit(BARRED_EMAIL);

    expect(fresh.status).toBe(422);
    for (const [label, res, address] of [['registered', known, KNOWN_EMAIL], ['barred', barred, BARRED_EMAIL]] as const) {
      expect(res.status, `${label} address answered differently from a new one`).toBe(fresh.status);
      expect(normalizeAntiEnumerationBody(res.text, [address]), `${label} address page differs from a new one`)
        .toBe(normalizeAntiEnumerationBody(fresh.text, ['never-registered-url@example.com']));
    }
  });

  // Defect caught: an expelled person's address, still on their old account,
  // answers as a live one: their own password shows "check your email", and
  // mail tells them the account is there.
  it('a barred address with an old account answers as an unknown one, even with its password, and gets no mail', async () => {
    const email = 'barred-with-account@example.com';
    const db = new BetterSqlite3(dbPath);
    const { barredEmailHash } = await import('../../src/lib/barredEmailHash');
    insertMember(db, {
      id: 'anti-enum-barred-001', slug: 'barred_user', login_email: email,
      display_name: 'Barred User', password_hash: await hashTestPassword(KNOWN_PASSWORD),
    });
    insertBarredEmailHash(db, barredEmailHash(email));
    const res = await request(createApp()).post('/register').type('form').send({
      email, givenNames: 'Barred', familyName: 'User', password: KNOWN_PASSWORD,
      confirmPassword: KNOWN_PASSWORD, bylaws_agreed: '1', slug: 'known_user',
    });
    expect(res.status).toBe(422);
    expect(db.prepare('SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_email = ? OR recipient_member_id = ?')
      .get(email, 'anti-enum-barred-001')).toEqual({ n: 0 });
    db.close();
  });

  // Defect caught: guessing a member's password through the sign-up form, from
  // many addresses so the per-visitor limit never bites, until one is told
  // "check your email".
  it('stops answering to the right password once an address has had its share of guesses', async () => {
    const { identityAccessService } = await import('../../src/services/identityAccessService');
    const ceiling = 10; // login_rate_limit_max_attempts, as seeded
    const guess = (password: string, i: number) => identityAccessService.registerMember(
      KNOWN_EMAIL, password, password, 'Known', 'User', 'Known User', `198.51.100.${i}`, true, 'known_user');
    await expect(guess(KNOWN_PASSWORD, 1)).resolves.toMatchObject({ created: false });
    for (let i = 0; i < ceiling; i += 1) await expect(guess('WrongPass1!', 10 + i)).rejects.toThrow();
    await expect(guess(KNOWN_PASSWORD, 99)).rejects.toThrow(/taken/i);
  });
});
