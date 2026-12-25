/**
 * Admin payments routes: the All Payments list and its filters, the payment
 * detail with its read-only donor note, the Reconciliation Issues queue with its
 * status filter, and the resolve action.
 *
 * These sit behind the admin gate, so a non-admin is refused and an anonymous
 * visitor is sent to login. Route ordering matters here: the literal
 * reconciliation paths must win over the payment-id path, or the queue would be
 * looked up as a payment.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('4035');
process.env.PAYMENT_ADAPTER = 'stub';

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import plainRequest from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import {
  insertMember, insertPayment, insertEvent, insertRegistration, insertTag,
  insertAuditEntry, insertReconciliationIssue, insertSystemJobRun,
  createTestSessionJwt,
} from '../fixtures/factories';
import { Browser, decode, formsOn, type Page } from '../fixtures/formBrowser';

const ADMIN = 'adminpay-admin';
const MEMBER = 'adminpay-member';
const NOW = new Date('2026-07-20T03:00:00.000Z');
const IN_WINDOW = '2026-07-18T12:00:00.000Z';

let createApp: Awaited<ReturnType<typeof importApp>>;

function cookie(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ttlSeconds: 24 * 60 * 60 })}`;
}

function openDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'adminpay_admin', display_name: 'Admin Pay', login_email: 'ap@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER, slug: 'adminpay_member', display_name: 'Member Pay', login_email: 'mp@example.com' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// The page's clock stands at NOW, the instant the seeded payments are recent
// to, so its default window (the month to date) holds them as it would hold
// real recent payments.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  const { resetPaymentAdapterForTests } = await import('../../src/adapters/paymentAdapter');
  resetPaymentAdapterForTests();
  const db = openDb();
  try {
    db.prepare('DELETE FROM reconciliation_issues').run();
    db.prepare('DELETE FROM work_queue_items').run();
    // Before the payments: a registration fee is reached from its registration,
    // and that reference is what a payment's event resolves through.
    db.prepare('DELETE FROM registrations').run();
    db.prepare('DELETE FROM payments').run();
  } finally {
    db.close();
  }
});

function seedPayments(): void {
  const db = openDb();
  try {
    insertPayment(db, {
      id: 'pay-don', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
      status: 'succeeded', amount_cents: 2500, descriptor: 'Donation: HoF Fund',
      donation_note: 'In memory of a friend', stripe_payment_intent_id: 'pi_don',
    });
    insertPayment(db, {
      id: 'pay-mem', member_id: MEMBER, payment_type: 'membership', created_at: IN_WINDOW,
      status: 'pending', amount_cents: 1000, descriptor: 'IFPA Tier 1 Membership',
      stripe_payment_intent_id: 'pi_mem',
    });
  } finally {
    db.close();
  }
}

async function seedOneIssue(): Promise<string> {
  const db = openDb();
  try {
    insertPayment(db, {
      id: 'pay-iss', member_id: MEMBER, created_at: IN_WINDOW,
      status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_iss',
    });
  } finally {
    db.close();
  }
  const { paymentReconciliationService } = await import('../../src/services/paymentReconciliationService');
  // The seeded row is live money, so the comparison runs under a live
  // credential; a test-mode credential would set the row aside rather than
  // compare it.
  const { getPaymentAdapter, getStubPaymentAdapterForTests } = await import('../../src/adapters/paymentAdapter');
  getPaymentAdapter();
  getStubPaymentAdapterForTests()!.setLoadedCredentialModeForTests('live');
  await paymentReconciliationService.runReconciliation({ now: NOW });
  const read = openDb();
  try {
    return (read.prepare('SELECT id FROM reconciliation_issues LIMIT 1').get() as { id: string }).id;
  } finally {
    read.close();
  }
}

describe('GET /admin/payments', () => {
  it('redirects the unauthenticated to login and refuses an authenticated non-admin', async () => {
    const anon = await plainRequest(createApp()).get('/admin/payments');
    expect(anon.status).toBe(302);
    const member = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(MEMBER));
    expect(member.status).toBe(403);
  });

  it('renders an empty state for an admin when nothing matches', async () => {
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('No payments match your search.');
  });

  it('lists every payment type by default', async () => {
    seedPayments();
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('pi_don');
    expect(res.text).toContain('pi_mem');
  });

  it('filters by type', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?type=donation').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('pi_don');
    expect(res.text).not.toContain('pi_mem');
  });

  it('filters by status', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?status=pending').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('pi_mem');
    expect(res.text).not.toContain('pi_don');
  });

  it('filters by date range', async () => {
    seedPayments();
    const outside = await plainRequest(createApp())
      .get('/admin/payments?from=2027-01-01').set('Cookie', cookie(ADMIN));
    expect(outside.text).toContain('No payments match your search.');
    const inside = await plainRequest(createApp())
      .get('/admin/payments?from=2026-07-01&to=2026-08-01').set('Cookie', cookie(ADMIN));
    expect(inside.text).toContain('pi_don');
  });

  it('includes a payment dated on the To day, so a same-day search is not empty', async () => {
    seedPayments(); // pay-don is dated 2026-07-18
    const sameDay = await plainRequest(createApp())
      .get('/admin/payments?from=2026-07-18&to=2026-07-18').set('Cookie', cookie(ADMIN));
    expect(sameDay.text).toContain('pi_don');
  });

  it('finds a payment by its provider reference as well as its own id', async () => {
    seedPayments();
    const byIntent = await plainRequest(createApp())
      .get('/admin/payments?reference=pi_don').set('Cookie', cookie(ADMIN));
    expect(byIntent.text).toContain('pi_don');
    expect(byIntent.text).not.toContain('pi_mem');
    const byId = await plainRequest(createApp())
      .get('/admin/payments?reference=pay-mem').set('Cookie', cookie(ADMIN));
    expect(byId.text).toContain('pi_mem');
  });

  it('filters by member', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?member=nobody').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('No payments match your search.');
  });

  // Defect caught: the list names the payer by profile handle or links to the
  // public profile, so an administrator reconciling payments cannot tell who
  // paid or reach the record they act on.
  it('names the payer and links to their administrator record', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain(`<a href="/admin/members/${MEMBER}">Member Pay</a>`);
    expect(res.text).not.toContain('<a href="/members/adminpay_member">');
  });

  it("finds a member's payments by display name, login email, or profile handle", async () => {
    seedPayments();
    // A pasted profile address may carry capitals the stored one does not.
    for (const handle of ['Member', 'mp@example.com', 'adminpay_member', 'AdminPay_Member']) {
      const res = await plainRequest(createApp())
        .get(`/admin/payments?member=${encodeURIComponent(handle)}`).set('Cookie', cookie(ADMIN));
      expect(res.text, `member handle: ${handle}`).toContain('pi_don');
    }
  });

  // Defect caught: an administrator pastes the address of a member's profile, as
  // copied from the browser, and is told the member has no payments.
  it("finds a member's payments by the pasted address of their profile, and nobody else's", async () => {
    seedPayments();
    for (const [pasted, found] of [
      ['https://footbag.org/members/adminpay_member', true],
      ['/members/AdminPay_Member?tab=media#top', true],
      ['https://footbag.org/members/adminpay_admin', false],
      ['https://footbag.org/clubs/adminpay_member', false],
    ] as const) {
      const res = await plainRequest(createApp())
        .get(`/admin/payments?member=${encodeURIComponent(pasted)}`).set('Cookie', cookie(ADMIN));
      expect(res.text.includes('pi_don'), pasted).toBe(found);
    }
  });

  it('finds a payment by its invoice id through the reference filter', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-inv', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_invoice_id: 'in_search',
      });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp())
      .get('/admin/payments?reference=in_search').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('pay-inv');
  });
});

describe('GET /admin/payments/:paymentId', () => {
  it('shows the donor note as a read-only record, with no control to change it', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments/pay-don').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('In memory of a friend');
    expect(res.text).not.toContain('name="donationNote"');
  });

  // Defect caught: an administrator answering a member charged in euros sees only
  // dollars; or the list, which is the books, stops reading in dollars.
  it('shows the amount charged in the buyer\'s currency beside the price, and lists the price', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-eur', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        amount_cents: 2500, charged_amount: 2341, charged_currency: 'EUR',
      });
    } finally {
      db.close();
    }
    const detail = await plainRequest(createApp()).get('/admin/payments/pay-eur').set('Cookie', cookie(ADMIN));
    expect(detail.text).toContain('23.41 EUR (25.00 USD)');
    const list = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(list.text).toContain('25.00 USD');
    expect(list.text).not.toContain('EUR');
  });

  it('shows no donor-note block for a payment that carries none', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments/pay-mem').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Donor Note');
  });

  it('resolves by payment id, not by a provider reference that happens to collide', async () => {
    // Defect caught: the detail page reusing the multi-column reference filter
    // with a single-row limit, so a payment whose id matches another row's
    // provider id resolves to the wrong row and answers 404 for one that exists.
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-collide', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 500, descriptor: 'Collides by id',
      });
      insertPayment(db, {
        id: 'pay-decoy', member_id: MEMBER, created_at: '2026-07-19T12:00:00.000Z',
        status: 'succeeded', amount_cents: 700, descriptor: 'Decoy',
        stripe_payment_intent_id: 'pay-collide',
      });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp())
      .get('/admin/payments/pay-collide').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Collides by id');
    expect(res.text).not.toContain('Decoy');
  });

  it('404s an unknown payment id', async () => {
    const res = await plainRequest(createApp())
      .get('/admin/payments/pay-nope').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(404);
  });

  it('refuses an authenticated non-admin', async () => {
    seedPayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments/pay-don').set('Cookie', cookie(MEMBER));
    expect(res.status).toBe(403);
  });
});

describe('GET /admin/payments/reconciliation', () => {
  it('resolves to the queue rather than being read as a payment id', async () => {
    const res = await plainRequest(createApp())
      .get('/admin/payments/reconciliation').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
  });

  it('redirects the unauthenticated and refuses a non-admin', async () => {
    const anon = await plainRequest(createApp()).get('/admin/payments/reconciliation');
    expect(anon.status).toBe(302);
    const member = await plainRequest(createApp())
      .get('/admin/payments/reconciliation').set('Cookie', cookie(MEMBER));
    expect(member.status).toBe(403);
  });

  it('shows outstanding issues by default and hides resolved ones', async () => {
    const issueId = await seedOneIssue();
    const before = await plainRequest(createApp())
      .get('/admin/payments/reconciliation').set('Cookie', cookie(ADMIN));
    expect(before.text).toContain(issueId);

    await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'Checked and cleared.' });

    const after = await plainRequest(createApp())
      .get('/admin/payments/reconciliation').set('Cookie', cookie(ADMIN));
    expect(after.text).not.toContain(issueId);
  });

  it('gives the administrator their note back when the resolve is rejected', async () => {
    // The note is prose about what someone checked and concluded, and the
    // length check rejects a long one. Re-rendering without it makes them write
    // it again from memory, which is the page failing the person using it.
    const issueId = await seedOneIssue();
    const tooLong = 'I checked the provider ledger and concluded this was a duplicate. '.repeat(40);

    const res = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: tooLong });

    expect(res.status).toBe(422);
    // The words come back, in the box they were typed into.
    expect(res.text).toContain('I checked the provider ledger');
  });

  // Defect caught: a note posted twice reaches the service as something other
  // than one string, or is refused without saying which box to fix.
  it('refuses a note posted twice beside the note box, keeping the issue open', async () => {
    const issueId = await seedOneIssue();
    const res = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send('notes=first&notes=second');

    expect(res.status).toBe(422);
    const at = res.text.indexOf(`id="notes-${issueId}"`);
    expect(at).toBeGreaterThan(-1);
    expect(res.text.slice(at, res.text.indexOf('</div>', at))).toContain('class="form-field-error"');
    const after = await plainRequest(createApp())
      .get('/admin/payments/reconciliation').set('Cookie', cookie(ADMIN));
    expect(after.text).toContain(issueId);
  });

  it('prints an amount with its currency code and no invented symbol', async () => {
    // A dollar sign in front of a euro total is a false statement about money,
    // and this figure is read by whoever reconciles the books. Latent while
    // every payment settles in one currency, which is why it needs pinning
    // rather than leaving to be noticed.
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-currency-fmt', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, currency: 'EUR',
      });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp())
      .get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.text).toMatch(/25\.00\s+EUR/);
    expect(res.text).not.toMatch(/\$25\.00/);
  });

  it('renders the provider ids on an issue so an administrator can cross-reference in Stripe', async () => {
    await seedOneIssue(); // the issue carries stripe_payment_intent_id 'pi_iss'
    const res = await plainRequest(createApp())
      .get('/admin/payments/reconciliation').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('Payment Intent: pi_iss');
  });

  it('shows a resolved issue with its resolver and note under the resolved and all filters', async () => {
    const issueId = await seedOneIssue();
    await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'A duplicate test charge.' });

    for (const status of ['resolved', 'all']) {
      const res = await plainRequest(createApp())
        .get(`/admin/payments/reconciliation?status=${status}`).set('Cookie', cookie(ADMIN));
      expect(res.text).toContain(issueId);
      expect(res.text).toContain('A duplicate test charge.');
      expect(res.text).toContain('adminpay_admin');
    }
  });

  it('falls back to outstanding for an unrecognised status filter', async () => {
    const issueId = await seedOneIssue();
    const res = await plainRequest(createApp())
      .get('/admin/payments/reconciliation?status=bogus').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain(issueId);
  });
});

describe('POST /admin/payments/reconciliation/:issueId/resolve', () => {
  it('resolves the issue and returns to the queue with a confirmation', async () => {
    const issueId = await seedOneIssue();
    const res = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'Confirmed against the provider console.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/payments/reconciliation');

    const db = openDb();
    try {
      const row = db.prepare('SELECT status, resolution_notes FROM reconciliation_issues WHERE id = ?')
        .get(issueId) as { status: string; resolution_notes: string };
      expect(row.status).toBe('resolved');
      expect(row.resolution_notes).toBe('Confirmed against the provider console.');
    } finally {
      db.close();
    }
  });

  it('re-renders the queue at 422 with the reason when the note is missing', async () => {
    const issueId = await seedOneIssue();
    const res = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: '   ' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Explain what you did');

    const db = openDb();
    try {
      const row = db.prepare('SELECT status FROM reconciliation_issues WHERE id = ?')
        .get(issueId) as { status: string };
      expect(row.status).toBe('outstanding');
    } finally {
      db.close();
    }
  });

  // Defect caught: the resolution note carries markup, control characters or
  // stacked blank lines onto the issue and into the permanent ledger as typed.
  it('records the resolution note cleaned on the issue and in the ledger', async () => {
    const issueId = await seedOneIssue();
    const res = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'First <i>para</i>\u009b Café\r\n\r\n\r\n\r\n\r\nSecond para' });
    expect(res.status).toBe(303);

    const cleaned = 'First para Café\n\nSecond para';
    const db = openDb();
    try {
      const row = db.prepare('SELECT resolution_notes FROM reconciliation_issues WHERE id = ?')
        .get(issueId) as { resolution_notes: string };
      expect(row.resolution_notes).toBe(cleaned);
      const ledger = db.prepare(
        `SELECT reason_text FROM audit_entries
          WHERE action_type = 'payment.reconciliation_issue_resolved' AND entity_id = ?`,
      ).all(issueId) as Array<{ reason_text: string }>;
      expect(ledger).toEqual([{ reason_text: cleaned }]);
    } finally {
      db.close();
    }
  });

  // Defect caught: a note of markup alone passes the required check on its raw
  // length and closes a money discrepancy with no explanation.
  it('refuses a resolution note that is only markup, and the issue stays outstanding', async () => {
    const issueId = await seedOneIssue();
    const res = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: '<p> </p>\r\n<br>' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Explain what you did');
    const db = openDb();
    try {
      const row = db.prepare('SELECT status FROM reconciliation_issues WHERE id = ?')
        .get(issueId) as { status: string };
      expect(row.status).toBe('outstanding');
    } finally {
      db.close();
    }
  });

  it('404s an unknown issue id', async () => {
    const res = await request(createApp())
      .post('/admin/payments/reconciliation/rec_nope/resolve')
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'x' });
    expect(res.status).toBe(404);
  });

  it('refuses a non-admin and redirects the unauthenticated', async () => {
    const issueId = await seedOneIssue();
    const member = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(MEMBER))
      .type('form')
      .send({ notes: 'x' });
    expect(member.status).toBe(403);

    const anon = await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .type('form')
      .send({ notes: 'x' });
    expect(anon.status).toBe(302);
  });

  it('rejects a resolve carrying no matching origin', async () => {
    const issueId = await seedOneIssue();
    const res = await plainRequest(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'x' });
    expect(res.status).toBe(403);
  });
});

// ── Provider mode ─────────────────────────────────────────────────────────────
//
// A test-mode rehearsal and a real charge are otherwise indistinguishable on the
// admin surfaces: same amount, type, status, member and day, and the reference
// column shows a payment intent, which carries no mode marker of its own. The
// contract is that the two states an administrator must not read as real money
// are labelled, and live money is left unlabelled so a missing value can never
// pass for it.

function seedModedPayments(): void {
  const db = openDb();
  try {
    insertPayment(db, {
      id: 'pay-live', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
      status: 'succeeded', amount_cents: 1000, descriptor: 'Donation: live',
      stripe_payment_intent_id: 'pi_live', provider_livemode: 1,
    });
    insertPayment(db, {
      id: 'pay-test', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
      status: 'succeeded', amount_cents: 1000, descriptor: 'Donation: test',
      stripe_payment_intent_id: 'pi_test', provider_livemode: 0,
    });
    insertPayment(db, {
      id: 'pay-unknown', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
      status: 'succeeded', amount_cents: 1000, descriptor: 'Donation: unknown',
      stripe_payment_intent_id: 'pi_unknown', provider_livemode: null,
    });
  } finally {
    db.close();
  }
}

describe('All Payments provider-mode badge', () => {
  it('badges a test-mode payment and a row written before the mode was recorded', async () => {
    seedModedPayments();
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Test mode');
    expect(res.text).toContain('Unknown mode');
  });

  it('leaves a live payment unbadged, so the absence of a badge means real money', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-live-only', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 1000, descriptor: 'Donation: live',
        stripe_payment_intent_id: 'pi_live_only', provider_livemode: 1,
      });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('pi_live_only');
    expect(res.text).not.toContain('Test mode');
    expect(res.text).not.toContain('Unknown mode');
  });

  it('badges the payment detail page the same way', async () => {
    seedModedPayments();
    const test = await plainRequest(createApp())
      .get('/admin/payments/pay-test').set('Cookie', cookie(ADMIN));
    expect(test.status).toBe(200);
    expect(test.text).toContain('Test mode');

    const unknown = await plainRequest(createApp())
      .get('/admin/payments/pay-unknown').set('Cookie', cookie(ADMIN));
    expect(unknown.text).toContain('Unknown mode');

    const live = await plainRequest(createApp())
      .get('/admin/payments/pay-live').set('Cookie', cookie(ADMIN));
    expect(live.text).not.toContain('Test mode');
    expect(live.text).not.toContain('Unknown mode');
  });
});

// ── Sorting and the event join ────────────────────────────────────────────────

function seedSortablePayments(): void {
  const db = openDb();
  try {
    insertPayment(db, {
      id: 'pay-cheap', member_id: MEMBER, payment_type: 'donation',
      created_at: '2026-07-10T12:00:00.000Z', status: 'succeeded', amount_cents: 500,
      descriptor: 'Donation: small', stripe_payment_intent_id: 'pi_cheap',
    });
    insertPayment(db, {
      id: 'pay-dear', member_id: MEMBER, payment_type: 'donation',
      created_at: '2026-07-12T12:00:00.000Z', status: 'succeeded', amount_cents: 9000,
      descriptor: 'Donation: large', stripe_payment_intent_id: 'pi_dear',
    });
  } finally {
    db.close();
  }
}

// Events and their hashtags outlive the per-test payment cleanup, and a hashtag
// is globally unique, so each seeding takes its own. Counted rather than
// randomised so a failure reproduces exactly.
let eventSeq = 0;

/** Seeds a registration fee wired to its event, plus an unrelated donation, and
 *  returns the event's id and the public key its page is served under. */
function seedEventPayment(): { eventId: string; eventKey: string } {
  const db = openDb();
  eventSeq += 1;
  const eventKey = `event_2026_admin_open_${eventSeq}`;
  try {
    const tagId = insertTag(db, { tag_normalized: `#${eventKey}` });
    const eventId = insertEvent(db, {
      hashtag_tag_id: tagId, title: `Admin Open 2026 #${eventSeq}`, start_date: '2026-07-01',
    });
    insertPayment(db, {
      id: 'pay-reg', member_id: MEMBER, payment_type: 'event_registration',
      created_at: IN_WINDOW, status: 'succeeded', amount_cents: 4000,
      descriptor: 'Registration: Admin Open', stripe_payment_intent_id: 'pi_reg',
    });
    insertRegistration(db, eventId, MEMBER, { payment_id: 'pay-reg' });
    insertPayment(db, {
      id: 'pay-plain', member_id: MEMBER, payment_type: 'donation',
      created_at: IN_WINDOW, status: 'succeeded', amount_cents: 1500,
      descriptor: 'Donation: unrelated', stripe_payment_intent_id: 'pi_plain',
    });
    return { eventId, eventKey };
  } finally {
    db.close();
  }
}

describe('All Payments sorting', () => {
  it('lists newest first by default', async () => {
    seedSortablePayments();
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.text.indexOf('pi_dear')).toBeLessThan(res.text.indexOf('pi_cheap'));
  });

  it('reorders by amount in both directions', async () => {
    seedSortablePayments();
    const asc = await plainRequest(createApp())
      .get('/admin/payments?sort=amount_asc').set('Cookie', cookie(ADMIN));
    expect(asc.text.indexOf('pi_cheap')).toBeLessThan(asc.text.indexOf('pi_dear'));

    const desc = await plainRequest(createApp())
      .get('/admin/payments?sort=amount_desc').set('Cookie', cookie(ADMIN));
    expect(desc.text.indexOf('pi_dear')).toBeLessThan(desc.text.indexOf('pi_cheap'));
  });

  it('reorders by date ascending', async () => {
    seedSortablePayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?sort=date_asc').set('Cookie', cookie(ADMIN));
    expect(res.text.indexOf('pi_cheap')).toBeLessThan(res.text.indexOf('pi_dear'));
  });

  it('sorts a payment carrying no member last, whichever direction is chosen', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-nomember', member_id: null, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 700, descriptor: 'Donation: anonymous',
        stripe_payment_intent_id: 'pi_nomember',
      });
      insertPayment(db, {
        id: 'pay-withmember', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 700, descriptor: 'Donation: named',
        stripe_payment_intent_id: 'pi_withmember',
      });
    } finally {
      db.close();
    }
    const asc = await plainRequest(createApp())
      .get('/admin/payments?sort=member_asc').set('Cookie', cookie(ADMIN));
    expect(asc.text.indexOf('pi_withmember')).toBeLessThan(asc.text.indexOf('pi_nomember'));

    const desc = await plainRequest(createApp())
      .get('/admin/payments?sort=member_desc').set('Cookie', cookie(ADMIN));
    expect(desc.text.indexOf('pi_withmember')).toBeLessThan(desc.text.indexOf('pi_nomember'));
  });

  it('reorders by the reference the column actually shows', async () => {
    seedSortablePayments();
    const asc = await plainRequest(createApp())
      .get('/admin/payments?sort=reference_asc').set('Cookie', cookie(ADMIN));
    // pi_cheap precedes pi_dear alphabetically, the opposite of their date
    // order, so this cannot pass on the default ordering by accident.
    expect(asc.text.indexOf('pi_cheap')).toBeLessThan(asc.text.indexOf('pi_dear'));

    const desc = await plainRequest(createApp())
      .get('/admin/payments?sort=reference_desc').set('Cookie', cookie(ADMIN));
    expect(desc.text.indexOf('pi_dear')).toBeLessThan(desc.text.indexOf('pi_cheap'));
  });

  it('orders a renewal with no payment intent by the value its column shows', async () => {
    const db = openDb();
    try {
      // A subscription charge carries no intent, so ordering on the raw column
      // would file it with every other intent-less row instead of where the
      // reader sees it.
      // Deliberately arranged so the two orderings disagree: the intent-less
      // row sorts LAST by what the column shows, but SQLite puts nulls first,
      // so ordering on the raw intent column would put it first instead.
      insertPayment(db, {
        id: 'pay-sub', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2000, descriptor: 'Renewal',
        stripe_payment_intent_id: null, stripe_subscription_id: 'zzz_sub_last',
      });
      insertPayment(db, {
        id: 'pay-int', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2000, descriptor: 'One-time',
        stripe_payment_intent_id: 'aaa_pi_first',
      });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp())
      .get('/admin/payments?sort=reference_asc').set('Cookie', cookie(ADMIN));
    expect(res.text.indexOf('aaa_pi_first')).toBeLessThan(res.text.indexOf('zzz_sub_last'));
  });

  it('falls back to the default order for an unknown sort key rather than erroring', async () => {
    seedSortablePayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?sort=amount_cents%3B+DROP+TABLE+payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text.indexOf('pi_dear')).toBeLessThan(res.text.indexOf('pi_cheap'));
    const db = openDb();
    try {
      const still = db.prepare('SELECT COUNT(*) AS c FROM payments').get() as { c: number };
      expect(still.c).toBe(2);
    } finally {
      db.close();
    }
  });

  it('carries the chosen order through a filter submit', async () => {
    seedSortablePayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?sort=amount_asc').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('name="sort" value="amount_asc"');
  });

  it('marks the sorted column and offers the reverse on the next click', async () => {
    seedSortablePayments();
    const res = await plainRequest(createApp())
      .get('/admin/payments?sort=amount_asc').set('Cookie', cookie(ADMIN));
    // The active column states its direction to a screen reader as well as
    // through the glyph, and clicking it again reverses rather than re-sorting
    // the same way.
    expect(res.text).toContain('aria-sort="ascending"');
    // Handlebars escapes the `=` inside an href attribute, which the browser
    // decodes again; comparing against the decoded form keeps the assertion
    // about the destination rather than about the escaping.
    // The link keeps the window on screen, the month to date by default.
    expect(res.text.replace(/&#x3D;/g, '=').replace(/&amp;/g, '&'))
      .toContain('/admin/payments?from=2026-07-01&to=2026-07-20&sort=amount_desc');
  });

  // Defect caught: with no dates the totals add up every payment ever made,
  // which reads as current takings, or the window ends before today and
  // misses the latest payment.
  it('defaults the list and its totals to the month to date, and fills the dates in', async () => {
    seedSortablePayments();
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('value="2026-07-01"');
    expect(res.text).toContain('value="2026-07-20"');
    expect(res.text).not.toContain('the whole record');
  });
});

describe('looking up a payment from a page that filled in this month', () => {
  /** A year-old payment and this month's by one member, and a stranger's. */
  function seedYears(thisMonthByOthers = 0): void {
    const db = openDb();
    try {
      const gift = (id: string, member_id: string, created_at: string) => insertPayment(db, {
        id, member_id, created_at, payment_type: 'donation', status: 'succeeded', amount_cents: 1500,
      });
      gift('pay-old', MEMBER, '2025-06-10T12:00:00.000Z');
      gift('pay-now', MEMBER, IN_WINDOW);
      gift('pay-other', ADMIN, '2025-06-11T12:00:00.000Z');
      for (let i = 0; i < thisMonthByOthers; i += 1) gift(`pay-many-${i}`, ADMIN, IN_WINDOW);
    } finally {
      db.close();
    }
  }

  const office = () => new Browser(createApp()).signedInAs({ id: ADMIN }, 'admin');
  const searchOn = (page: Page) => formsOn(page.html).find((f) => f.fields.some((x) => x.name === 'reference'))!;
  const datesOn = (page: Page) => ['from', 'to'].map((name) => searchOn(page).fields.find((f) => f.name === name)!.value);
  const paymentsOn = (page: Page) =>
    [...page.html.matchAll(/href="\/admin\/payments\/(pay-[\w-]+)" class="btn/g)].map((m) => m[1]).sort();
  const linkOn = (page: Page, holding: string) =>
    [...page.html.matchAll(/href="(\/admin\/payments\?[^"]*)"/g)].map((m) => decode(m[1])).find((h) => h.includes(holding))!;

  /** Applies the page's search with these answers, every other field as rendered. */
  function search(browser: Browser, page: Page, answers: Record<string, string>): Promise<Page> {
    const sent = searchOn(page).fields.filter((f) => f.on).map((f) => [f.name, answers[f.name] ?? f.value]);
    return browser.visit(`/admin/payments?${new URLSearchParams(sent)}`);
  }

  // Defect caught: an administrator looking up a member or a reference is shown
  // this month's payments only, and concludes the older one does not exist.
  it('searches the whole record for a member or a reference, also after sorting and after midnight', async () => {
    seedYears();
    const browser = office();
    const first = await browser.visit('/admin/payments');
    expect(paymentsOn(first), 'a plain browse is this month').toEqual(['pay-now']);
    expect(datesOn(first)).toEqual(['2026-07-01', '2026-07-20']);

    const byMember = await search(browser, first, { member: 'Member Pay' });
    expect(paymentsOn(byMember)).toEqual(['pay-now', 'pay-old']);
    expect(datesOn(byMember), 'the form no longer claims a window').toEqual(['', '']);
    expect(paymentsOn(await search(browser, first, { reference: 'pay-old' }))).toEqual(['pay-old']);
    expect(paymentsOn(await browser.visit(linkOn(byMember, 'sort=amount_asc'))), 'sorting a lookup keeps its span')
      .toEqual(['pay-now', 'pay-old']);

    // A column heading keeps the filled-in window without making it a choice.
    const sorted = await browser.visit(linkOn(first, 'sort=amount_asc'));
    expect(datesOn(sorted)).toEqual(['2026-07-01', '2026-07-20']);
    expect(paymentsOn(await search(browser, sorted, { reference: 'pay-old' }))).toEqual(['pay-old']);

    // A page opened just before midnight at the month's end and searched after it.
    vi.setSystemTime(new Date('2026-07-31T23:50:00.000Z'));
    const evening = office();
    const late = await evening.visit('/admin/payments');
    expect(datesOn(late)).toEqual(['2026-07-01', '2026-07-31']);
    vi.setSystemTime(new Date('2026-08-01T00:05:00.000Z'));
    expect(paymentsOn(await search(evening, late, { reference: 'pay-old' }))).toEqual(['pay-old']);
    expect(datesOn(await search(evening, late, {})), 'a browse moves on with the calendar').toEqual(['2026-08-01', '2026-08-01']);
  });

  // Defect caught: the page links lose what says the dates were filled in, so a
  // lookup from the second page of a browse misses every older payment.
  it('searches the whole record from the second page of a browse', async () => {
    seedYears(50);
    const browser = office();
    const second = await browser.visit(linkOn(await browser.visit('/admin/payments'), 'page=2'));
    expect(paymentsOn(second)).toHaveLength(1);
    expect(datesOn(second)).toEqual(['2026-07-01', '2026-07-20']);
    expect(paymentsOn(await search(browser, second, { reference: 'pay-old' }))).toEqual(['pay-old']);
  });

  // Defect caught: a date the administrator chose is thrown away with the ones
  // the page filled in, so the answer ignores what they asked for.
  it('keeps a date the administrator chose, whichever of the two it is', async () => {
    seedYears();
    const browser = office();
    const first = await browser.visit('/admin/payments');
    const since = await search(browser, first, { member: 'Member Pay', from: '2026-01-01' });
    expect([paymentsOn(since), datesOn(since)]).toEqual([['pay-now'], ['2026-01-01', '']]);
    const until = await search(browser, first, { member: 'Member Pay', to: '2025-12-31' });
    expect([paymentsOn(until), datesOn(until)]).toEqual([['pay-old'], ['', '2025-12-31']]);

    // A browse from an earlier date still ends today. A member looked up next
    // keeps that earlier date and drops only the end the page filled in.
    const browse = await search(browser, first, { from: '2025-06-11' });
    expect([paymentsOn(browse), datesOn(browse)]).toEqual([['pay-now', 'pay-other'], ['2025-06-11', '2026-07-20']]);
    const then = await search(browser, browse, { member: 'Member Pay' });
    expect([paymentsOn(then), datesOn(then)]).toEqual([['pay-now'], ['2025-06-11', '']]);

    const linked = await browser.visit('/admin/payments?member=Member+Pay&from=2026-07-01&to=2026-07-20');
    expect(paymentsOn(linked), 'dates nobody marked as filled in are a choice').toEqual(['pay-now']);
  });
});

describe('All Payments event column and filter', () => {
  it('resolves a registration fee to its event and links to the event page', async () => {
    const { eventKey } = seedEventPayment();
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Admin Open 2026');
    expect(res.text).toContain(`/events/${eventKey}`);
  });

  it('shows no event for a donation, which settles no registration', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-donation-only', member_id: MEMBER, payment_type: 'donation',
        created_at: IN_WINDOW, status: 'succeeded', amount_cents: 1500,
        descriptor: 'Donation: standalone', stripe_payment_intent_id: 'pi_donation_only',
      });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('pi_donation_only');
    expect(res.text).not.toContain('/events/event_');
  });

  it('narrows the list to one event, and the result count agrees with the rows shown', async () => {
    const { eventId } = seedEventPayment();
    const res = await plainRequest(createApp())
      .get(`/admin/payments?event=${eventId}`).set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('pi_reg');
    expect(res.text).not.toContain('pi_plain');
    // The count is built over its own SQL, so a join present in one and absent
    // from the other would show "2 payments" above a single row.
    expect(res.text).toContain('1 payment');
  });

  it('offers only events that actually have payments against them', async () => {
    seedEventPayment();
    const db = openDb();
    try {
      const tagId = insertTag(db, { tag_normalized: '#event_2026_no_payments' });
      insertEvent(db, { hashtag_tag_id: tagId, title: 'Unpaid Gathering 2026' });
    } finally {
      db.close();
    }
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.text).toContain('Admin Open 2026');
    expect(res.text).not.toContain('Unpaid Gathering 2026');
  });

  it('shows the event on the detail page of a registration fee, and omits it otherwise', async () => {
    seedEventPayment();
    const reg = await plainRequest(createApp())
      .get('/admin/payments/pay-reg').set('Cookie', cookie(ADMIN));
    expect(reg.status).toBe(200);
    expect(reg.text).toContain('Admin Open 2026');

    const plain = await plainRequest(createApp())
      .get('/admin/payments/pay-plain').set('Cookie', cookie(ADMIN));
    expect(plain.text).not.toContain('Admin Open 2026');
  });
});

describe('a registration fee whose event has no public page', () => {
  // Defect caught: an administrator following a payment to its canceled event
  // lands on Page Not Found, or the event's name vanishes with the link.
  it('names the event without a link, on the list and the detail', async () => {
    const { eventId, eventKey } = seedEventPayment();
    const title = `Admin Open 2026 #${eventSeq}`;
    const db = openDb();
    try {
      db.prepare("UPDATE events SET status = 'canceled' WHERE id = ?").run(eventId);
    } finally {
      db.close();
    }
    for (const path of ['/admin/payments', '/admin/payments/pay-reg']) {
      const res = await plainRequest(createApp()).get(path).set('Cookie', cookie(ADMIN));
      expect(res.status, path).toBe(200);
      expect(res.text, path).toMatch(new RegExp(`<td>\\s*${title}\\s*</td>`));
      expect(res.text, path).not.toContain(`/events/${eventKey}`);
    }
  });
});

describe('where fees and payouts live', () => {
  it('is said beside the All Payments totals, with the way to the nightly reports', async () => {
    seedPayments();
    const res = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('book of record for money movement');
    expect(res.text).toContain('/admin/payments/reports');
    // The export is gone; the nightly reports and the provider's own reports
    // are where a treasurer reads the money.
    expect(res.text).not.toContain('Download These Payments');
  });
});

describe('GET /admin/payments/reports', () => {
  async function runNightly(now: Date): Promise<void> {
    const { getPaymentAdapter, getStubPaymentAdapterForTests } = await import('../../src/adapters/paymentAdapter');
    getPaymentAdapter();
    getStubPaymentAdapterForTests()!.setLoadedCredentialModeForTests('live');
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    await operationsPlatformService.runPaymentReconciliation(now);
  }

  it('shows the treasurer digest record and an empty state before any run, admin only', async () => {
    const res = await plainRequest(createApp()).get('/admin/payments/reports').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('ifpa-treasurer@footbag.org');
    expect(res.text).toContain('No nightly comparison has run yet');
    expect(res.text).toContain('book of record for money movement');

    const denied = await plainRequest(createApp()).get('/admin/payments/reports').set('Cookie', cookie(MEMBER));
    expect(denied.status).toBe(403);
  });

  it('lists each run and opens the report it left, and the reconciliation page says what the last pass compared', async () => {
    seedPayments();
    await runNightly(NOW);

    const list = await plainRequest(createApp()).get('/admin/payments/reports').set('Cookie', cookie(ADMIN));
    expect(list.status).toBe(200);
    expect(list.text).toContain('Completed');
    expect(list.text).toContain('Live money');
    const href = /href="(\/admin\/payments\/reports\/jr_[a-z0-9]+)"/.exec(list.text);
    expect(href).not.toBeNull();

    const detail = await plainRequest(createApp()).get(href![1]).set('Cookie', cookie(ADMIN));
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('Local payment with no provider record');

    const denied = await plainRequest(createApp()).get(href![1]).set('Cookie', cookie(MEMBER));
    expect(denied.status).toBe(403);

    const recon = await plainRequest(createApp()).get('/admin/payments/reconciliation').set('Cookie', cookie(ADMIN));
    expect(recon.text).toContain('The last nightly pass compared live-mode records');
  });

  it('404s an unknown report and is not read as a payment id', async () => {
    const res = await plainRequest(createApp()).get('/admin/payments/reports/jr_nope').set('Cookie', cookie(ADMIN));
    expect(res.status).toBe(404);
  });

  // Defect caught: a discrepancy an administrator explained, still present on a
  // later run, vanishes from that run's report, so the report reads as if the
  // books agreed when they still differ by a known amount.
  it('lists a carried-forward reconciling item with its explanation, who gave it and when', async () => {
    const issueId = await seedOneIssue();
    await request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(ADMIN))
      .type('form')
      .send({ notes: 'A charge booked by hand.' });
    await runNightly(new Date(NOW.getTime() + 86_400_000));
    const list = await plainRequest(createApp()).get('/admin/payments/reports').set('Cookie', cookie(ADMIN));
    const href = /href="(\/admin\/payments\/reports\/jr_[a-z0-9]+)"/.exec(list.text);
    const detail = await plainRequest(createApp()).get(href![1]).set('Cookie', cookie(ADMIN));
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('Carried Forward');
    expect(detail.text).toContain('A charge booked by hand.');
    expect(detail.text).toContain('adminpay_admin');
  });
});

describe('All Payments totals follow the filters', () => {
  // Defect caught: the totals ignore the type, status, member, event and
  // reference filters while the heading names only the period, so a filtered
  // list sits above a total for every payment in the month.
  it('counts only the payment type the list is filtered to', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-tot-don', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500,
      });
      insertPayment(db, {
        id: 'pay-tot-mem', member_id: MEMBER, payment_type: 'membership', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 7700,
      });
    } finally {
      db.close();
    }
    const all = await plainRequest(createApp()).get('/admin/payments').set('Cookie', cookie(ADMIN));
    expect(all.text).toContain('77.00 USD');
    const filtered = await plainRequest(createApp())
      .get('/admin/payments?type=donation')
      .set('Cookie', cookie(ADMIN));
    expect(filtered.status).toBe(200);
    expect(filtered.text).toContain('25.00 USD');
    expect(filtered.text).not.toContain('77.00 USD');
  });

  it('counts only the status and the payment reference the list is filtered to', async () => {
    const db = openDb();
    try {
      insertPayment(db, {
        id: 'pay-tot-kept', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 4100, stripe_payment_intent_id: 'pi_tot_kept',
      });
      insertPayment(db, {
        id: 'pay-tot-refunded', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'refunded', amount_cents: 6300, stripe_payment_intent_id: 'pi_tot_refunded',
      });
    } finally {
      db.close();
    }
    for (const [query, kept, dropped] of [
      ['status=refunded', '63.00 USD', '41.00 USD'],
      ['reference=pi_tot_kept', '41.00 USD', '63.00 USD'],
    ] as const) {
      const res = await plainRequest(createApp())
        .get(`/admin/payments?type=donation&${query}`)
        .set('Cookie', cookie(ADMIN));
      expect(res.status, query).toBe(200);
      expect(res.text, query).toContain(kept);
      expect(res.text, query).not.toContain(dropped);
      // The total of both payments together: present only if the totals
      // ignore the filter while the rows above them obey it.
      expect(res.text, query).not.toContain('104.00 USD');
    }
  });
});

/** Runs a seeding step against the suite's database and closes it. */
function seed(fn: (db: BetterSqlite3.Database) => void): void {
  const db = openDb();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

const get = (path: string) => plainRequest(createApp()).get(path).set('Cookie', cookie(ADMIN));

describe('what an administrator reads on the payments pages', () => {
  // Defect caught: the filter offers the stored codes, so the reader is asked
  // to pick between words the rest of the page never uses.
  it('offers the payment types by name and still submits and keeps the stored value', async () => {
    const res = await get('/admin/payments?type=event_registration');
    const select = /<select id="type"[\s\S]*?<\/select>/.exec(res.text)![0];
    const options = [...select.matchAll(/<option value="([^"]+)"( selected)?>([^<]+)<\/option>/g)]
      .map(([, value, selected, label]) => [value, label, selected !== undefined]);
    expect(options).toEqual([
      ['donation', 'Donation', false],
      ['membership', 'Membership', false],
      ['event_registration', 'Event registration', true],
    ]);
  });

  // Defect caught: a checkout nobody paid is shown as money that came back.
  it('shows no returned money for a canceled checkout, and does for a refunded payment', async () => {
    seed((db) => {
      insertPayment(db, { id: 'pay-canceled', member_id: MEMBER, created_at: IN_WINDOW, status: 'canceled', amount_cents: 1000 });
      insertAuditEntry(db, { action_type: 'payment.canceled', entity_type: 'payment', entity_id: 'pay-canceled' });
      insertPayment(db, { id: 'pay-part-back', member_id: MEMBER, created_at: IN_WINDOW, status: 'succeeded', amount_cents: 1000 });
      insertAuditEntry(db, {
        action_type: 'payment.partially_refunded', entity_type: 'payment', entity_id: 'pay-part-back',
        metadata: { refunded_amount_cents: 400, currency: 'USD' },
      });
    });
    const returned = 'aria-label="Money returned or contested"';
    expect((await get('/admin/payments/pay-part-back')).text).toContain(returned);
    expect((await get('/admin/payments/pay-canceled')).text).not.toContain(returned);
  });

  // Defect caught: with only rehearsal payments in the period there is no
  // totals table, and the lines saying why, and where the reports are, go too.
  it('says what the totals leave out when nothing is left to total', async () => {
    seed((db) => insertPayment(db, {
      id: 'pay-rehearsal-only', member_id: MEMBER, created_at: IN_WINDOW,
      status: 'succeeded', amount_cents: 1000, provider_livemode: 0,
    }));
    const { PROVIDER_BOOK_OF_RECORD_LINE } = await import('../../src/services/paymentReconciliationService');
    const res = await get('/admin/payments');
    expect(res.text).not.toContain('aria-label="Payment totals"');
    expect(res.text).toContain('Set aside: 1 test-mode payment.');
    expect(res.text).toContain(PROVIDER_BOOK_OF_RECORD_LINE);
    expect(res.text).toContain('href="/admin/payments/reports"');
  });

  // Defect caught: an issue states money in cents with no currency beside it,
  // so fifteen dollars reads as fifteen hundred.
  it('states an issue\'s money as amounts in their own currency', async () => {
    seed((db) => {
      insertReconciliationIssue(db, {
        issue_type: 'payment_amount_mismatch',
        details_json: JSON.stringify({
          local_amount_cents: 1500, local_currency: 'USD', provider_amount_cents: 1500, provider_currency: 'EUR',
        }),
      });
      insertReconciliationIssue(db, {
        issue_type: 'refund_missing_locally',
        details_json: JSON.stringify({
          local_status: 'succeeded', amount_cents: 2500, currency: 'USD', refunded_cents: 2600,
        }),
      });
    });
    const res = await get('/admin/payments/reconciliation');
    const lines = [...res.text.matchAll(/<li>([^<]*)<\/li>/g)].map(([, text]) => text);
    for (const line of [
      'local amount: 15.00 USD', 'provider amount: 15.00 EUR',
      'local status: succeeded', 'amount: 25.00 USD', 'refunded: 26.00 USD',
    ]) expect(lines, line).toContain(line);
    expect(lines.filter((line) => /cents|currency/.test(line))).toEqual([]);
  });

  // Defect caught: a note refused on an issue past the first page comes back on
  // a page that does not hold the issue, so what was typed is lost.
  it('gives a refused note back on its own issue wherever in the queue that issue is', async () => {
    seed((db) => {
      insertReconciliationIssue(db, { id: 'rec-oldest', created_at: '2026-01-01T00:00:00.000Z' });
      for (let i = 0; i < 50; i += 1) {
        insertReconciliationIssue(db, { id: `rec-newer-${i}`, stripe_invoice_id: `in_newer_${i}`, created_at: '2026-07-01T00:00:00.000Z' });
      }
    });
    const typed = 'I checked the provider ledger. '.repeat(80);
    const res = await request(createApp())
      .post('/admin/payments/reconciliation/rec-oldest/resolve')
      .set('Cookie', cookie(ADMIN)).type('form').send({ notes: typed });
    expect(res.status).toBe(422);
    const box = /<textarea id="notes-rec-oldest"[^>]*>([^<]*)<\/textarea>/.exec(res.text);
    expect(box?.[1]).toBe(typed);
    expect(res.text).toContain('Showing 1 to 50 of 51 issues.');
  });

  // Defect caught: the database being busy for a moment is answered as a broken
  // site, and raises a fault, where trying again would have worked.
  it('answers a resolve met by a busy database as try again later', async () => {
    seed((db) => insertReconciliationIssue(db, { id: 'rec-busy' }));
    const { db: appDb } = await import('../../src/db/db');
    const configuredWait = appDb.pragma('busy_timeout', { simple: true }) as number;
    const holder = openDb();
    // Refused at once instead of after the usual wait.
    appDb.pragma('busy_timeout = 0');
    holder.exec('BEGIN IMMEDIATE');
    try {
      const res = await request(createApp())
        .post('/admin/payments/reconciliation/rec-busy/resolve')
        .set('Cookie', cookie(ADMIN)).type('form').send({ notes: 'Checked.' });
      expect(res.status).toBe(503);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
      appDb.pragma(`busy_timeout = ${configuredWait}`);
    }
  });
});

describe('a nightly run with no report', () => {
  const NIGHTLY_JOB = 'SYS_Reconcile_Payments_Nightly';

  // Defect caught: a run still going is reported as one that did not complete,
  // and a run that recorded nothing is listed as having found nothing.
  it('is told apart by whether it is still going or failed, and lists no figures', async () => {
    seed((db) => {
      insertSystemJobRun(db, { id: 'jr_stillgoing', job_name: NIGHTLY_JOB, status: 'running', started_at: '2026-07-20T02:59:00.000Z' });
      insertSystemJobRun(db, {
        id: 'jr_broken', job_name: NIGHTLY_JOB, status: 'failed', last_error: 'provider unreachable',
        started_at: '2026-07-20T01:00:00.000Z',
      });
    });
    const running = await get('/admin/payments/reports/jr_stillgoing');
    expect(running.text).toContain('This run is still going. Its report appears here when it finishes.');
    expect(running.text).not.toContain('This run did not complete');

    const failed = await get('/admin/payments/reports/jr_broken');
    expect(failed.text).toContain('This run did not complete: provider unreachable');
    expect(failed.text).toContain(
      'A failed run is tried again about an hour after it started, and each later run leaves its own report.',
    );
    expect(failed.text).not.toContain('This run is still going');

    const list = (await get('/admin/payments/reports')).text;
    for (const id of ['jr_stillgoing', 'jr_broken']) {
      const row = list.slice(list.indexOf(`/reports/${id}"`)).split('</tr>')[0];
      const cells = [...row.matchAll(/<td>([^<]*)<\/td>/g)].map(([, text]) => text.trim());
      expect(cells.slice(-4), id).toEqual(['--', '--', '--', '--']);
    }
  });

  // Defect caught: a report's six-column totals run off a phone's screen, with
  // no way to reach the net figure.
  it('differs from a finished one, whose totals scroll inside a named box', async () => {
    seed((db) => insertSystemJobRun(db, {
      id: 'jr_totals', job_name: NIGHTLY_JOB, started_at: '2026-07-19T03:00:00.000Z',
      details_json: JSON.stringify({ totals: [{
        categoryLabel: 'Donation', currency: 'USD', count: 1, grossDisplay: '12.00 USD',
        refundedDisplay: '0.00 USD', netDisplay: '12.00 USD', hasRefunds: false,
      }] }),
    }));
    const res = await get('/admin/payments/reports/jr_totals');
    const box = /<div class="records-table-wrap" tabindex="0" role="region" aria-labelledby="([^"]+)">([\s\S]*?)<\/div>/.exec(res.text);
    expect(box?.[2]).toContain('12.00 USD');
    expect(res.text).toContain(`<h2 id="${box![1]}">`);
  });
});

describe('an absurd page number', () => {
  // Defect caught: a page number past the safe-integer range reaches the
  // offset arithmetic and the database as a value SQLite refuses, and the page
  // answers a server error instead of rendering.
  it('renders the first page of each paged admin payments view', async () => {
    for (const path of [
      '/admin/payments?page=1e30',
      '/admin/payments/reconciliation?page=1e30',
      '/admin/payments/reports?page=1e30',
    ]) {
      const res = await plainRequest(createApp()).get(path).set('Cookie', cookie(ADMIN));
      expect(res.status, path).toBe(200);
    }
  });
});

describe('resolving an issue that is already resolved', () => {
  const OTHER_ADMIN = 'adminpay-admin-two';

  function flashFrom(res: { headers: Record<string, unknown> }): string {
    const flash = ((res.headers['set-cookie'] as string[] | undefined) ?? [])
      .find((c) => c.startsWith('footbag_flash='))?.split(';')[0];
    expect(flash).toBeDefined();
    return flash!;
  }

  function state(issueId: string) {
    const db = openDb();
    try {
      return {
        audit: (db.prepare(
          "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.reconciliation_issue_resolved' AND entity_id = ?",
        ).get(issueId) as { c: number }).c,
        row: db.prepare(
          'SELECT status, resolved_by_member_id, resolution_notes, version FROM reconciliation_issues WHERE id = ?',
        ).get(issueId),
      };
    } finally {
      db.close();
    }
  }

  async function resolveAs(memberId: string, issueId: string, notes: string) {
    return request(createApp())
      .post(`/admin/payments/reconciliation/${issueId}/resolve`)
      .set('Cookie', cookie(memberId))
      .type('form')
      .send({ notes });
  }

  it('answers the same administrator submitting twice with the first confirmation, changing nothing', async () => {
    const issueId = await seedOneIssue();
    const first = await resolveAs(ADMIN, issueId, 'Confirmed at the provider.');
    const afterFirst = state(issueId);
    const second = await resolveAs(ADMIN, issueId, 'Confirmed at the provider.');
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(state(issueId)).toEqual(afterFirst);
    const landed = await plainRequest(createApp())
      .get(second.headers.location)
      .set('Cookie', [cookie(ADMIN), flashFrom(second)].join('; '));
    expect(landed.text).toContain(
      '<div class="form-success-banner" role="status">Issue resolved. Your note is recorded against it.</div>',
    );
  });

  it('tells another administrator who resolved it and when, informationally, changing nothing', async () => {
    const db = openDb();
    try {
      if (!db.prepare('SELECT 1 FROM members WHERE id = ?').get(OTHER_ADMIN)) {
        insertMember(db, {
          id: OTHER_ADMIN, slug: 'adminpay_admin_two', display_name: 'Admin Two',
          login_email: 'ap2@example.com', is_admin: 1,
        });
      }
    } finally {
      db.close();
    }
    const issueId = await seedOneIssue();
    await resolveAs(ADMIN, issueId, 'Confirmed at the provider.');
    const afterFirst = state(issueId);
    const second = await resolveAs(OTHER_ADMIN, issueId, 'I checked too.');
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe('/admin/payments/reconciliation');
    expect(state(issueId)).toEqual(afterFirst);
    const landed = await plainRequest(createApp())
      .get(second.headers.location)
      .set('Cookie', [cookie(OTHER_ADMIN), flashFrom(second)].join('; '));
    expect(landed.text).toContain('<p class="form-notice" role="status">Nothing changed: adminpay_admin already resolved this issue on 2026-07-20.</p>');
    expect(landed.text).not.toContain('form-success-banner');
  });
});
