/**
 * Payment page routes: history, success, and cancel, plus the webhook body
 * guard. These are the production payment surfaces (the stub-only checkout
 * pass-through is exercised elsewhere). Each is owner-scoped and returns 404 on
 * a slug or member mismatch (anti-enumeration), and the success and cancel
 * pages resolve their payment by checkout-session id.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedPersona } from '../../src/testkit/personaFactory';
import { insertPayment, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3420');

const OWNER = 'pay_owner';
const OTHER = 'pay_other';
const OWNER_ID = `member_persona_${OWNER}`;
const OTHER_ID = `member_persona_${OTHER}`;
const OWNER_SESSION = 'cs_test_owner_session';
const OTHER_SESSION = 'cs_test_other_session';
const OPEN_SESSION = 'cs_test_open_session';
const REFUNDED_SESSION = 'cs_test_refunded_session';
const CANCELED_SESSION = 'cs_test_canceled_session';
const TS = '2024-01-01T00:00:00.000Z';

let createApp: Awaited<ReturnType<typeof importApp>>;

function cookie(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ttlSeconds: 24 * 60 * 60 })}`;
}

function insertPaymentWithSession(
  db: BetterSqlite3.Database,
  o: {
    id: string;
    memberId: string;
    sessionId: string;
    status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
  },
): void {
  insertPayment(db, {
    id: o.id,
    created_at: TS,
    member_id: o.memberId,
    payment_type: 'membership',
    amount_cents: 1000,
    currency: 'USD',
    status: o.status,
    descriptor: 'Membership: Tier 1 IFPA Member',
    purchased_tier_status: 'tier1',
    stripe_checkout_session_id: o.sessionId,
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedPersona(db, { slug: OWNER, displayName: 'Pay Owner', tier: 'tier1', testingUsage: 'Payment route fixture.', coverageNotes: ['payment routes owner'] });
  seedPersona(db, { slug: OTHER, displayName: 'Pay Other', tier: 'tier1', testingUsage: 'Payment route fixture.', coverageNotes: ['payment routes other'] });
  // History rows (resolved by member, not session).
  insertPayment(db, { id: 'pay-hist-1', member_id: OWNER_ID, status: 'succeeded' });
  insertPayment(db, {
    id: 'pay-hist-2', member_id: OWNER_ID, status: 'succeeded', payment_type: 'donation',
    descriptor: 'Donation: HoF Fund', donation_note: 'HoF Fund',
  });
  // Session-backed rows for the success and cancel pages.
  insertPaymentWithSession(db, { id: 'pay-ok', memberId: OWNER_ID, sessionId: OWNER_SESSION, status: 'succeeded' });
  insertPaymentWithSession(db, { id: 'pay-other', memberId: OTHER_ID, sessionId: OTHER_SESSION, status: 'failed' });
  insertPaymentWithSession(db, { id: 'pay-open', memberId: OWNER_ID, sessionId: OPEN_SESSION, status: 'pending' });
  insertPaymentWithSession(db, { id: 'pay-refunded', memberId: OWNER_ID, sessionId: REFUNDED_SESSION, status: 'refunded' });
  insertPaymentWithSession(db, { id: 'pay-canceled', memberId: OWNER_ID, sessionId: CANCELED_SESSION, status: 'canceled' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /members/:memberKey/payments (owner-only history)', () => {
  it('serves the owner their own history', async () => {
    const res = await request(createApp()).get(`/members/${OWNER}/payments`).set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
  });
  it('shows the payment type and the donation note as their own columns', async () => {
    const res = await request(createApp()).get(`/members/${OWNER}/payments`).set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain('<th>Type</th>');
    expect(res.text).toContain('<th>Note</th>');
    expect(res.text).toContain('<td>Donation</td>');
    expect(res.text).toContain('<td>HoF Fund</td>');
  });
  it('404s a member viewing another member history', async () => {
    const res = await request(createApp()).get(`/members/${OTHER}/payments`).set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(404);
  });
  it('redirects the unauthenticated to login', async () => {
    const res = await request(createApp()).get(`/members/${OWNER}/payments`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });
});

describe('GET /payments/success', () => {
  it('renders the success page for the owning member', async () => {
    const res = await request(createApp()).get(`/payments/success?session_id=${OWNER_SESSION}`).set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
  });
  it('a returnTo carrying a tab never becomes the Continue link, which would open an outside site', async () => {
    const res = await request(createApp())
      .get(`/payments/success?session_id=${OWNER_SESSION}&returnTo=%2F%09%2Fevil.com`)
      .set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
    const hrefs = [...res.text.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs.filter((h) => /evil\.com/.test(h))).toEqual([]);
    expect(hrefs).toContain(`/members/${OWNER}`);
  });

  it('a clean same-origin returnTo becomes the Continue link', async () => {
    const res = await request(createApp())
      .get(`/payments/success?session_id=${OWNER_SESSION}&returnTo=%2Fclubs`)
      .set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<a href="\/clubs" class="btn btn-primary">/);
  });

  it('names where the leaving control goes: the profile by default, else the page the member came from', async () => {
    // A control labelled for the profile that opens another page, or the
    // reverse, misleads the member about where it takes them.
    const label = (html: string) => /class="btn btn-primary">([^<]*)</.exec(html)?.[1];
    const toProfile = await request(createApp())
      .get(`/payments/success?session_id=${OWNER_SESSION}`).set('Cookie', cookie(OWNER_ID));
    const toClubs = await request(createApp())
      .get(`/payments/success?session_id=${OWNER_SESSION}&returnTo=%2Fclubs`).set('Cookie', cookie(OWNER_ID));
    expect(label(toProfile.text)).toBe('Continue to Your Profile');
    expect(label(toClubs.text)).toBe('Return to the Previous Page');
  });

  it('404s an unknown session id', async () => {
    const res = await request(createApp()).get('/payments/success?session_id=cs_nope').set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(404);
  });
  it('404s when the session belongs to another member', async () => {
    const res = await request(createApp()).get(`/payments/success?session_id=${OTHER_SESSION}`).set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(404);
  });
});

describe('GET /payments/cancel', () => {
  it('renders the cancel page with no session id', async () => {
    const res = await request(createApp()).get('/payments/cancel').set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
  });
  it('renders the cancel page for the owning member with a session id', async () => {
    const res = await request(createApp()).get(`/payments/cancel?session_id=${OTHER_SESSION}`).set('Cookie', cookie(OTHER_ID));
    expect(res.status).toBe(200);
  });
  it('404s when the session belongs to another member', async () => {
    const res = await request(createApp()).get(`/payments/cancel?session_id=${OTHER_SESSION}`).set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(404);
  });

  // Defect caught: a member whose payment went through is told it was not
  // completed and that they were not charged.
  it('sends the owner of a payment that went through to its confirmation page', async () => {
    for (const sessionId of [OWNER_SESSION, REFUNDED_SESSION]) {
      const res = await request(createApp())
        .get(`/payments/cancel?session_id=${sessionId}&returnTo=%2Fclubs`)
        .set('Cookie', cookie(OWNER_ID));
      expect(res.status, sessionId).toBe(303);
      expect(res.headers.location, sessionId)
        .toBe(`/payments/success?session_id=${sessionId}&returnTo=%2Fclubs`);
    }
  });

  it('keeps the not-completed page for a canceled payment', async () => {
    const res = await request(createApp())
      .get(`/payments/cancel?session_id=${CANCELED_SESSION}`)
      .set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Payment Not Completed');
  });

  it('only reads: the still-open payment stays pending and nothing is written', async () => {
    const rowCounts = () => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      const status = (db.prepare('SELECT status FROM payments WHERE stripe_checkout_session_id = ?').get(OPEN_SESSION) as { status: string }).status;
      const audit = (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;
      db.close();
      return { status, audit };
    };
    const before = rowCounts();
    const res = await request(createApp())
      .get(`/payments/cancel?session_id=${OPEN_SESSION}`)
      .set('Cookie', cookie(OWNER_ID));
    expect(res.status).toBe(200);
    expect(rowCounts()).toEqual(before);
    expect(before.status).toBe('pending');
  });
});

describe('POST /payments/webhook (body guard)', () => {
  it('400s on an empty body', async () => {
    const res = await request(createApp()).post('/payments/webhook');
    expect(res.status).toBe(400);
  });
});
