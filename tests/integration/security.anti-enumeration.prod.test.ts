/**
 * Anti-enumeration under the live SES adapter (production transport).
 *
 * The password-reset and verify-resend sent pages render no simulated-email
 * card under the live adapter, so their responses are byte-identical whether or
 * not the submitted address matches an account. This is the production
 * anti-enumeration guarantee; the dev/staging stub adapter intentionally shows
 * the card (and therefore differs), so that property is verified here, with the
 * card's adapter gate off, rather than in the stub-mode suites.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';
import { normalizeAntiEnumerationBody } from '../fixtures/normalizeAntiEnumerationBody';

const { dbPath } = setTestEnv('3089');

process.env.SES_ADAPTER       = 'live';
process.env.SES_FROM_IDENTITY = 'noreply@test.example.com';
process.env.AWS_REGION        = 'us-east-1';

let createApp: Awaited<ReturnType<typeof importApp>>;

const KNOWN_EMAIL      = 'known-prod@example.com';
const UNKNOWN_EMAIL    = 'nobody-prod@example.com';
const UNVERIFIED_EMAIL = 'unverified-prod@example.com';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const hash = await hashTestPassword('KnownPass1!');
  insertMember(db, {
    id: 'anti-enum-prod-known', slug: 'known_prod', login_email: KNOWN_EMAIL,
    display_name: 'Known Prod', password_hash: hash,
  });
  insertMember(db, {
    id: 'anti-enum-prod-unverified', slug: 'unverified_prod', login_email: UNVERIFIED_EMAIL,
    display_name: 'Unverified Prod', password_hash: hash, email_verified_at: null,
  });
  db.close();
  createApp = await importApp();
  // SES_ADAPTER=live is what turns the simulated-email card off, but the
  // accessor refuses to construct the real live sender under the test runner
  // (no test may send real mail), so install a double that fulfils sends
  // without any provider. Dynamic import: a static one would hoist above the
  // env assignments and freeze config before SES_ADAPTER=live lands.
  const { setSesAdapterForTests } = await import('../../src/adapters/sesAdapter');
  setSesAdapterForTests({
    sendEmail: async () => ({
      messageId: 'anti-enum-double-message',
      deliveredAt: '2026-01-01T00:00:00.000Z',
    }),
    liftSuppression: async () => {},
    captureCurrentMessageIndex: () => null,
  });
});

afterAll(() => cleanupTestDb(dbPath));

const normalize = normalizeAntiEnumerationBody;

describe('POST /password/forgot — production byte-identity for exists vs not-exists', () => {
  it('known and unknown addresses produce an identical normalized body', async () => {
    const app = createApp();
    const known = await request(app).post('/password/forgot').type('form').send({ email: KNOWN_EMAIL });
    const unknown = await request(app).post('/password/forgot').type('form').send({ email: UNKNOWN_EMAIL });
    // An account whose email is not verified yet is sent a reset link too, so
    // its page must match the other two as well.
    const unverified = await request(app).post('/password/forgot').type('form').send({ email: UNVERIFIED_EMAIL });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(unverified.status).toBe(200);
    // The sent page echoes the visitor's own typed address, which is input,
    // not a lookup result, so it is the one thing allowed to differ.
    const submitted = [KNOWN_EMAIL, UNKNOWN_EMAIL, UNVERIFIED_EMAIL];
    expect(normalize(known.text, submitted)).toBe(normalize(unknown.text, submitted));
    expect(normalize(unverified.text, submitted)).toBe(normalize(unknown.text, submitted));
    // No reset link ever reaches a live visitor.
    expect(known.text).not.toMatch(/\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+/);
  });
});

describe('POST /register — production identity for a new and a registered address', () => {
  // Defect caught: the answer, the cookie it sets (signed, but readable) or the
  // page it leads to tells a visitor which addresses already hold an account.
  it('gives the same answer, the same cookie and the same page, whose address is only the one typed', async () => {
    const app = createApp();
    const submit = async (email: string, familyName: string) => {
      const res = await request(app).post('/register').type('form').send({
        email, givenNames: 'Live', familyName,
        password: 'LivePass1!', confirmPassword: 'LivePass1!', bylaws_agreed: '1',
      });
      const flash = (res.get('Set-Cookie') ?? []).find((c) => c.startsWith('footbag_flash='))!.split(';')[0]!;
      const page = await request(app).get('/register/check-email').set('Cookie', flash);
      // The value without its signature, which follows the last dot.
      const value = decodeURIComponent(flash).replace(/\.[^.]*$/, '').split(email).join('ADDRESS');
      return { status: res.status, location: res.headers.location, value, page };
    };
    const fresh = await submit('fresh-prod@example.com', 'Newcomer');
    const known = await submit(KNOWN_EMAIL, 'Returner');

    expect(fresh.status).toBe(303);
    expect({ status: known.status, location: known.location, value: known.value })
      .toEqual({ status: fresh.status, location: fresh.location, value: fresh.value });
    const typed = ['fresh-prod@example.com', KNOWN_EMAIL];
    expect(fresh.page.text).toContain('fresh-prod@example.com');
    expect(normalize(known.page.text, typed)).toBe(normalize(fresh.page.text, typed));
  });
});

describe('POST /verify/resend — production byte-identity for unverified/verified/unknown', () => {
  it('all three cases produce an identical normalized body', async () => {
    const app = createApp();
    const unverified = await request(app).post('/verify/resend').type('form').send({ email: UNVERIFIED_EMAIL });
    const verified = await request(app).post('/verify/resend').type('form').send({ email: KNOWN_EMAIL });
    const unknown = await request(app).post('/verify/resend').type('form').send({ email: UNKNOWN_EMAIL });
    expect(unverified.status).toBe(200);
    expect(normalize(unverified.text)).toBe(normalize(verified.text));
    expect(normalize(unverified.text)).toBe(normalize(unknown.text));
    expect(unverified.text).not.toMatch(/\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]+/);
  });
});
