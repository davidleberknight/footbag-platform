/**
 * Recurring donations at the edges of settlement: the orderings, identities and
 * side-effect failures that sit between a provider event and the local mirror.
 *
 * The contract these assert: a gift the provider is billing always ends up with
 * a local row its renewals can settle against, even when its checkout was
 * closed out first; the row's own member, never the event's metadata, owns what
 * the event writes; a failure for an invoice already paid never moves the gift
 * or mails the member; a notice sent after an event committed never turns the
 * settled event into an error; and a checkout refused while an earlier one is
 * still confirming spends none of the member's attempts.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('4033');
process.env.PAYMENT_ADAPTER = 'stub';

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { insertMember } from '../fixtures/factories';
import { armWriteFault } from '../fixtures/faultInjection';
import { expectLoggedError } from '../setup-env';

const M_REOPENED = 'edge-reopened';
const M_OWNER = 'edge-owner';
const M_STRANGER = 'edge-stranger';
const M_SAME_SECOND = 'edge-same-second';
const M_SAME_SECOND_REFUNDED = 'edge-same-second-refunded';
const M_UNPAID_START = 'edge-unpaid-start';
const M_PAID_START = 'edge-paid-start';
const M_INVOICE_RACE = 'edge-invoice-race';
const M_OTHER_UNIQUE = 'edge-other-unique';
const M_RECEIPT = 'edge-receipt';
const M_NOTICE = 'edge-notice';
const M_ADMIN_ALERT = 'edge-admin-alert';
const M_DONATE_LIMIT = 'edge-donate-limit';
const M_WINNER_LIMIT = 'edge-winner-limit';
const M_MEMBERSHIP_LIMIT = 'edge-membership-limit';
const M_RECEIPT_ATOMIC = 'edge-receipt-atomic';
const M_SKIP_GONE = 'edge-skip-gone';
const M_SKIP_NO_EMAIL = 'edge-skip-no-email';
const M_NOTED = 'edge-noted';
const M_NEVER_STARTED = 'edge-never-started';
const M_DECIMALS = 'edge-decimals';
const ALL_MEMBERS = [
  M_RECEIPT_ATOMIC, M_SKIP_GONE, M_SKIP_NO_EMAIL, M_NOTED, M_NEVER_STARTED, M_DECIMALS,
  M_REOPENED, M_OWNER, M_STRANGER, M_SAME_SECOND, M_SAME_SECOND_REFUNDED, M_UNPAID_START, M_PAID_START,
  M_INVOICE_RACE, M_OTHER_UNIQUE, M_RECEIPT, M_NOTICE, M_ADMIN_ALERT,
  M_DONATE_LIMIT, M_WINNER_LIMIT, M_MEMBERSHIP_LIMIT,
];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  ALL_MEMBERS.forEach((id, i) => {
    insertMember(db, {
      id,
      slug: `edge_${i}`,
      display_name: `Edge ${i}`,
      login_email: `edge${i}@example.com`,
    });
  });
  db.close();
  await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(async () => {
  const { resetPaymentAdapterForTests } = await import('../../src/adapters/paymentAdapter');
  resetPaymentAdapterForTests();
  (await import('../../src/services/rateLimitService')).resetRateLimitForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function openDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

async function svc() {
  return (await import('../../src/services/paymentService')).paymentService;
}

async function stubAdapter() {
  const mod = await import('../../src/adapters/paymentAdapter');
  mod.getPaymentAdapter();
  return mod.getStubPaymentAdapterForTests()!;
}

function row(sql: string, ...params: unknown[]): Record<string, unknown> | undefined {
  const db = openDb();
  try {
    return db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function count(sql: string, ...params: unknown[]): number {
  return (row(sql, ...params) as { c: number }).c;
}

/** A provider subscription.created event this test states in full, for the
 *  shapes the stub's own checkout completion never produces. */
async function signedCreated(o: {
  eventId: string;
  stripeSubscriptionId: string;
  status: string;
  metadata: Record<string, string>;
}): Promise<{ rawBody: string; signature: string }> {
  const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
  const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
  const rawBody = JSON.stringify({
    id: o.eventId,
    type: 'customer.subscription.created',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: o.stripeSubscriptionId,
        customer: `cus_${o.eventId}`,
        status: o.status,
        metadata: o.metadata,
      },
    },
  });
  return { rawBody, signature: signStripeWebhook(rawBody, STUB_WEBHOOK_SECRET) };
}

async function activate(memberId: string): Promise<{
  sessionId: string; subscriptionId: string; stripeSubscriptionId: string;
}> {
  const paymentService = await svc();
  const stub = await stubAdapter();
  const started = await paymentService.startDonation(memberId, 2500, null, true, '/x');
  const created = stub.buildSignedStubWebhookEvent(started.sessionId);
  expect(paymentService.handleWebhook(created.rawBody, created.signature)).toEqual({
    outcome: 'processed',
  });
  return {
    sessionId: started.sessionId,
    subscriptionId: started.reference,
    stripeSubscriptionId: stub.sessions.get(started.sessionId)!.stripeSubscriptionId!,
  };
}

function outboxCount(keyPrefix: string): number {
  return count(
    'SELECT COUNT(*) AS c FROM outbox_emails WHERE idempotency_key LIKE ?',
    `${keyPrefix}%`,
  );
}

describe('a subscription confirmed after its checkout was closed out', () => {
  // Defect caught: the provider bills a gift whose checkout row was already
  // closed by the expiry, the created event is swallowed as a duplicate, and
  // every renewal is refused for redelivery forever, so the money is never
  // booked and the member is never acknowledged.
  it('mirrors the live subscription on a row of its own, and its renewal settles', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const started = await paymentService.startDonation(M_REOPENED, 2500, 'late', true, '/x');

    stub.overrideSessionOutcome(started.sessionId, 'cancel');
    const expired = stub.buildSignedStubWebhookEvent(started.sessionId);
    expect(paymentService.handleWebhook(expired.rawBody, expired.signature))
      .toEqual({ outcome: 'processed' });

    stub.overrideSessionOutcome(started.sessionId, 'success');
    const created = stub.buildSignedStubWebhookEvent(started.sessionId);
    expect(paymentService.handleWebhook(created.rawBody, created.signature))
      .toEqual({ outcome: 'processed' });

    const stripeSubscriptionId = stub.sessions.get(started.sessionId)!.stripeSubscriptionId!;
    const live = row(
      'SELECT * FROM recurring_donation_subscriptions WHERE stripe_subscription_id = ?',
      stripeSubscriptionId,
    )!;
    expect(live.status).toBe('active');
    expect(live.member_id).toBe(M_REOPENED);
    expect(live.donation_note).toBe('late');
    // The closed-out checkout stays as the member's history shows it.
    expect(live.id).not.toBe(started.reference);
    const abandoned = row(
      'SELECT * FROM recurring_donation_subscriptions WHERE id = ?', started.reference,
    )!;
    expect(abandoned.status).toBe('canceled');
    expect(abandoned.stripe_subscription_id).toBeNull();
    expect(count(
      `SELECT COUNT(*) AS c FROM recurring_donation_subscription_transitions
       WHERE recurring_subscription_id = ? AND lifecycle_event_code = 'activated'`,
      live.id,
    )).toBe(1);

    const invoice = stub.buildSignedStubSubscriptionEvent(started.sessionId, 'invoice_paid');
    expect(paymentService.handleWebhook(invoice.rawBody, invoice.signature))
      .toEqual({ outcome: 'processed' });
    expect(count(
      "SELECT COUNT(*) AS c FROM payments WHERE recurring_subscription_id = ? AND status = 'succeeded'",
      live.id,
    )).toBe(1);
  });
});

describe('the opened row, not the event metadata, names the member', () => {
  // Defect caught: an event whose metadata names someone else writes that
  // person's id into the ledger and audit trail, and pins the payer's provider
  // customer onto the wrong member's account.
  it('acknowledges an event naming a different member and writes nothing', async () => {
    const paymentService = await svc();
    await stubAdapter();
    const started = await paymentService.startDonation(M_OWNER, 2500, null, true, '/x');
    const evt = await signedCreated({
      eventId: 'evt_edge_wrong_member',
      stripeSubscriptionId: 'sub_edge_wrong_member',
      status: 'active',
      metadata: {
        subscriptionRecordId: started.reference,
        memberId: M_STRANGER,
        amountCents: '2500',
      },
    });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'ignored' });

    expect(row('SELECT status FROM recurring_donation_subscriptions WHERE id = ?', started.reference))
      .toEqual({ status: 'incomplete' });
    expect(row('SELECT stripe_customer_id FROM members WHERE id = ?', M_STRANGER))
      .toEqual({ stripe_customer_id: null });
    expect(count(
      'SELECT COUNT(*) AS c FROM recurring_donation_subscription_transitions WHERE member_id = ?',
      M_STRANGER,
    )).toBe(0);
  });
});

describe('the started notice follows the status the provider reported', () => {
  // Defect caught: a member whose first payment has not settled is told their
  // yearly gift has started, when nothing has been collected.
  it('sends no started notice for a subscription that is not yet collecting', async () => {
    const paymentService = await svc();
    await stubAdapter();
    const started = await paymentService.startDonation(M_UNPAID_START, 2500, null, true, '/x');
    const evt = await signedCreated({
      eventId: 'evt_edge_unpaid_start',
      stripeSubscriptionId: 'sub_edge_unpaid_start',
      status: 'incomplete',
      metadata: {
        subscriptionRecordId: started.reference,
        memberId: M_UNPAID_START,
        amountCents: '2500',
      },
    });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    expect(row('SELECT status FROM recurring_donation_subscriptions WHERE id = ?', started.reference))
      .toEqual({ status: 'past_due' });
    expect(outboxCount(`donation_subscription_started:${started.reference}:`)).toBe(0);
  });

  it('sends the started notice for an active subscription', async () => {
    const { subscriptionId } = await activate(M_PAID_START);
    expect(outboxCount(`donation_subscription_started:${subscriptionId}:`)).toBe(1);
  });
});

describe('a failure and a payment for one invoice in the same second', () => {
  // Defect caught: the provider stamps events to the second, so a failure
  // delivered after the payment that settled the same invoice reads as fresh,
  // moves a paid-up gift to past due and tells the member their charge failed.
  it('keeps the paid gift active and sends no charge-failed notice', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { sessionId, subscriptionId } = await activate(M_SAME_SECOND);
    const createdSeconds = Math.floor(Date.now() / 1000) + 60;
    const invoiceId = 'in_edge_same_second';

    const paid = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', {
      invoiceId, createdSeconds,
    });
    expect(paymentService.handleWebhook(paid.rawBody, paid.signature)).toEqual({ outcome: 'processed' });

    const failed = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_failed', {
      invoiceId, createdSeconds,
    });
    expect(paymentService.handleWebhook(failed.rawBody, failed.signature))
      .toEqual({ outcome: 'duplicate' });

    expect(row('SELECT status, failure_count FROM recurring_donation_subscriptions WHERE id = ?', subscriptionId))
      .toEqual({ status: 'active', failure_count: 0 });
    expect(outboxCount(`donation_subscription_charge_failed:${subscriptionId}:`)).toBe(0);
  });

  // Defect caught: once the paid renewal is refunded, a same-second failure
  // for its invoice is taken as fresh again, and the member whose money came
  // back is told their charge failed and moved to past due.
  it('treats an invoice whose payment was since refunded as paid', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { sessionId, subscriptionId } = await activate(M_SAME_SECOND_REFUNDED);
    const createdSeconds = Math.floor(Date.now() / 1000) + 60;
    const invoiceId = 'in_edge_same_second_refunded';

    const paid = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', {
      invoiceId, createdSeconds,
    });
    expect(paymentService.handleWebhook(paid.rawBody, paid.signature)).toEqual({ outcome: 'processed' });
    const db = openDb();
    try {
      // The refund itself is not what this case is about, only the state it leaves.
      db.prepare("UPDATE payments SET status = 'refunded' WHERE stripe_invoice_id = ?").run(invoiceId);
    } finally {
      db.close();
    }

    const failed = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_failed', {
      invoiceId, createdSeconds,
    });
    expect(paymentService.handleWebhook(failed.rawBody, failed.signature))
      .toEqual({ outcome: 'duplicate' });
    expect(row('SELECT status, failure_count FROM recurring_donation_subscriptions WHERE id = ?', subscriptionId))
      .toEqual({ status: 'active', failure_count: 0 });
    expect(outboxCount(`donation_subscription_charge_failed:${subscriptionId}:`)).toBe(0);
  });
});

describe('a unique violation while booking a renewal', () => {
  async function bookedInvoiceEvent(memberId: string, invoiceId: string) {
    const stub = await stubAdapter();
    const { sessionId } = await activate(memberId);
    return stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', { invoiceId });
  }

  // Defect caught: a second delivery for the same invoice that loses the race
  // answers with an error instead of asking for the redelivery that restates it.
  it('asks for redelivery when another delivery booked the same invoice first', async () => {
    const paymentService = await svc();
    const { RecoverableWebhookError } = await import('../../src/services/paymentService');
    const stub = await stubAdapter();
    const { sessionId } = await activate(M_INVOICE_RACE);
    const invoiceId = 'in_edge_race';
    const first = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_succeeded', { invoiceId });
    expect(paymentService.handleWebhook(first.rawBody, first.signature)).toEqual({ outcome: 'processed' });

    // The second delivery's lookup ran before the first committed.
    const dbMod = await import('../../src/db/db');
    const real = dbMod.payments.findByStripeInvoiceId;
    let calls = 0;
    vi.spyOn(dbMod.payments, 'findByStripeInvoiceId', 'get').mockReturnValue({
      get: (...args: unknown[]) => (calls++ === 0 ? undefined : real.get(...args)),
    } as unknown as typeof real);

    const second = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', { invoiceId });
    expect(() => paymentService.handleWebhook(second.rawBody, second.signature))
      .toThrow(RecoverableWebhookError);
  });

  // Defect caught: any unique violation in the booking, not only the invoice
  // one, is answered as a harmless race and retried forever with no alarm.
  it('lets any other unique violation surface as an unexpected error', async () => {
    const paymentService = await svc();
    const { RecoverableWebhookError } = await import('../../src/services/paymentService');
    const evt = await bookedInvoiceEvent(M_OTHER_UNIQUE, 'in_edge_other_unique');

    const dbMod = await import('../../src/db/db');
    const real = dbMod.payments.insertSubscriptionChargePayment;
    vi.spyOn(dbMod.payments, 'insertSubscriptionChargePayment', 'get').mockReturnValue({
      run: () => {
        const err = new Error('UNIQUE constraint failed: payments.id') as Error & { code: string };
        err.code = 'SQLITE_CONSTRAINT_UNIQUE';
        throw err;
      },
    } as unknown as typeof real);

    let thrown: unknown;
    try {
      paymentService.handleWebhook(evt.rawBody, evt.signature);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(RecoverableWebhookError);
    expect((thrown as { code?: string }).code).toBe('SQLITE_CONSTRAINT_UNIQUE');
  });
});

describe('a notice after the commit never fails the settled event', () => {
  async function breakContactLookup(): Promise<void> {
    const dbMod = await import('../../src/db/db');
    const real = dbMod.memberBilling.findPayerContact;
    vi.spyOn(dbMod.memberBilling, 'findPayerContact', 'get').mockReturnValue({
      get: () => { throw new Error('contact lookup unavailable'); },
    } as unknown as typeof real);
  }

  /** Opts into the enqueue alarm and watches it from here on. */
  async function expectAlarm() {
    expectLoggedError('enqueue failed');
    const alarm = vi.spyOn((await import('../../src/config/logger')).logger, 'error');
    alarm.mockClear();
    return alarm;
  }

  // Defect caught: the charge is booked, the receipt lookup throws, and the
  // provider is answered with an error for an event that already applied.
  it('acknowledges a booked renewal whose receipt lookup failed', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { sessionId, subscriptionId } = await activate(M_RECEIPT);
    await breakContactLookup();
    const alarm = await expectAlarm();
    const invoice = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid');
    expect(paymentService.handleWebhook(invoice.rawBody, invoice.signature))
      .toEqual({ outcome: 'processed' });
    expect(count('SELECT COUNT(*) AS c FROM payments WHERE recurring_subscription_id = ?', subscriptionId))
      .toBe(1);
    // Nothing retries a receipt, so the donor is told only if the operator is.
    expect(alarm.mock.calls.map(([msg]) => msg)).toEqual(['payment receipt email enqueue failed']);
  });

  // Defect caught: the subscription is promoted, the notice lookup throws, and
  // the provider is answered with an error for an event that already applied.
  it('acknowledges a confirmed subscription whose notice lookup failed', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const started = await paymentService.startDonation(M_NOTICE, 2500, null, true, '/x');
    await breakContactLookup();
    const alarm = await expectAlarm();
    const created = stub.buildSignedStubWebhookEvent(started.sessionId);
    expect(paymentService.handleWebhook(created.rawBody, created.signature))
      .toEqual({ outcome: 'processed' });
    expect(alarm.mock.calls.map(([msg]) => msg)).toEqual(['recurring donation notice enqueue failed']);
    expect(row('SELECT status FROM recurring_donation_subscriptions WHERE id = ?', started.reference))
      .toEqual({ status: 'active' });
  });

  // Defect caught: the gift is recorded as ended, the administrator alert
  // throws, and the provider is answered with an error for an applied event.
  it('acknowledges an ended subscription whose administrator alert failed', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { sessionId, subscriptionId } = await activate(M_ADMIN_ALERT);
    const { emailService } = await import('../../src/services/emailService');
    vi.spyOn(emailService, 'sendToAdmins').mockImplementation(() => {
      throw new Error('admin alert unavailable');
    });
    const alarm = await expectAlarm();
    const deleted = stub.buildSignedStubSubscriptionEvent(sessionId, 'deleted');
    expect(paymentService.handleWebhook(deleted.rawBody, deleted.signature))
      .toEqual({ outcome: 'processed' });
    expect(alarm.mock.calls.map(([msg]) => msg)).toEqual(['recurring donation ended admin alert enqueue failed']);
    expect(row('SELECT status FROM recurring_donation_subscriptions WHERE id = ?', subscriptionId))
      .toEqual({ status: 'canceled' });
  });

  // Defect caught: a receipt goes out with no lasting record that the gift was
  // acknowledged, the failed record undoes the settled payment, or a
  // redelivery mails the donor a second receipt.
  it('queues a receipt and records it together, and leaves the payment settled when neither can be written', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const receipts = (paymentId: string) => ({
      status: row('SELECT status FROM payments WHERE id = ?', paymentId)!.status,
      queued: outboxCount(`payment_receipt:${paymentId}:`),
      recorded: count(
        "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.receipt_sent' AND entity_id = ?",
        paymentId,
      ),
    });

    const failed = await paymentService.startDonation(M_RECEIPT_ATOMIC, 2500, null, false, '/x');
    const failedEvent = stub.buildSignedStubWebhookEvent(failed.sessionId);
    const alarm = await expectAlarm();
    const fault = armWriteFault(dbPath, {
      table: 'audit_entries', op: 'INSERT', when: "NEW.action_type = 'payment.receipt_sent'",
    });
    try {
      expect(paymentService.handleWebhook(failedEvent.rawBody, failedEvent.signature))
        .toEqual({ outcome: 'processed' });
    } finally {
      fault.disarm();
    }
    expect(alarm.mock.calls.map(([msg]) => msg)).toEqual(['payment receipt email enqueue failed']);
    expect(receipts(failed.reference)).toEqual({ status: 'succeeded', queued: 0, recorded: 0 });

    const sent = await paymentService.startDonation(M_RECEIPT_ATOMIC, 3000, null, false, '/x');
    const sentEvent = stub.buildSignedStubWebhookEvent(sent.sessionId);
    expect(paymentService.handleWebhook(sentEvent.rawBody, sentEvent.signature))
      .toEqual({ outcome: 'processed' });
    expect(paymentService.handleWebhook(sentEvent.rawBody, sentEvent.signature))
      .toEqual({ outcome: 'duplicate' });
    expect(receipts(sent.reference)).toEqual({ status: 'succeeded', queued: 1, recorded: 1 });
  });

  // Defect caught: production warns an operator each time the platform rightly
  // mails nothing to a member who is gone, or stays quiet about a live donor
  // it has no address for.
  it('warns only about a donor it should have been able to mail', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { logger } = await import('../../src/config/logger');
    const dbMod = await import('../../src/db/db');
    const real = dbMod.memberBilling.findPayerContact;
    const levels: Record<string, { info: number; warn: number }> = {};
    for (const [memberId, contact] of [
      [M_SKIP_GONE, undefined],
      [M_SKIP_NO_EMAIL, { login_email: null }],
    ] as const) {
      const { sessionId } = await activate(memberId);
      const lookup = vi.spyOn(dbMod.memberBilling, 'findPayerContact', 'get').mockReturnValue({
        get: () => contact,
      } as unknown as typeof real);
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      info.mockClear();
      warn.mockClear();
      const declined = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_failed', {
        invoiceId: `in_edge_skip_${memberId}`,
      });
      expect(paymentService.handleWebhook(declined.rawBody, declined.signature))
        .toEqual({ outcome: 'processed' });
      const skips = (calls: unknown[][]) =>
        calls.filter(([msg]) => String(msg).startsWith('recurring donation notice skipped')).length;
      levels[memberId] = { info: skips(info.mock.calls), warn: skips(warn.mock.calls) };
      lookup.mockRestore();
    }
    expect(levels).toEqual({
      [M_SKIP_GONE]: { info: 1, warn: 0 },
      [M_SKIP_NO_EMAIL]: { info: 0, warn: 1 },
    });
  });
});

describe('a receipt that is not sent', () => {
  // Defect caught: production warns an operator each time the platform rightly
  // sends no receipt to a payer who is gone, or stays quiet about a live payer
  // it has no address for.
  it('warns only about a payer it should have been able to mail', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { logger } = await import('../../src/config/logger');
    const dbMod = await import('../../src/db/db');
    const real = dbMod.memberBilling.findPayerContact;
    const levels: Record<string, { info: number; warn: number }> = {};
    for (const [memberId, contact] of [
      [M_SKIP_GONE, undefined],
      [M_SKIP_NO_EMAIL, { login_email: null }],
    ] as const) {
      const { sessionId } = await paymentService.startDonation(memberId, 2500, null, false, '/x');
      const lookup = vi.spyOn(dbMod.memberBilling, 'findPayerContact', 'get').mockReturnValue({
        get: () => contact,
      } as unknown as typeof real);
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      info.mockClear();
      warn.mockClear();
      const paid = stub.buildSignedStubWebhookEvent(sessionId);
      expect(paymentService.handleWebhook(paid.rawBody, paid.signature)).toEqual({ outcome: 'processed' });
      const skips = (calls: unknown[][]) =>
        calls.filter(([msg]) => String(msg).startsWith('payment receipt skipped')).length;
      levels[memberId] = { info: skips(info.mock.calls), warn: skips(warn.mock.calls) };
      lookup.mockRestore();
    }
    expect(levels).toEqual({
      [M_SKIP_GONE]: { info: 1, warn: 0 },
      [M_SKIP_NO_EMAIL]: { info: 0, warn: 1 },
    });
  });
});

describe('what a donor is shown of their own gift', () => {
  // Defect caught: the admin-only note a donor left is printed in a mail that
  // acknowledges the gift or reports on it.
  it('puts the note in none of the donation mails', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const note = 'Zqxnote for my coach';
    const deliver = (evt: { rawBody: string; signature: string }) =>
      expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });

    const once = await paymentService.startDonation(M_NOTED, 2500, note, false, '/x');
    deliver(stub.buildSignedStubWebhookEvent(once.sessionId));
    const yearly = await paymentService.startDonation(M_NOTED, 2500, note, true, '/x');
    deliver(stub.buildSignedStubWebhookEvent(yearly.sessionId));
    // Cancelled while paid up, because only then is the donor told it will not renew.
    await paymentService.cancelRecurringDonation(
      M_NOTED, stub.sessions.get(yearly.sessionId)!.stripeSubscriptionId!,
    );
    deliver(stub.buildSignedStubSubscriptionEvent(yearly.sessionId, 'invoice_failed', { invoiceId: 'in_edge_noted' }));
    deliver(stub.buildSignedStubSubscriptionEvent(yearly.sessionId, 'deleted'));

    const db = openDb();
    try {
      const mails = db.prepare(
        'SELECT template_key, subject, body_text FROM outbox_emails WHERE recipient_member_id = ? ORDER BY template_key',
      ).all(M_NOTED) as Array<{ template_key: string; subject: string; body_text: string }>;
      expect(mails.map((m) => m.template_key)).toEqual([
        'donation_subscription_cancel_requested',
        'donation_subscription_canceled',
        'donation_subscription_charge_failed',
        'donation_subscription_started',
        'payment_receipt_succeeded_donation',
      ]);
      expect(mails.filter((m) => `${m.subject} ${m.body_text}`.includes(note)).map((m) => m.template_key))
        .toEqual([]);
      // A token no shaper fills is left literal, so none may remain either.
      expect(mails.filter((m) => /\{[a-zA-Z]+\}/.test(m.body_text)).map((m) => m.template_key)).toEqual([]);
    } finally {
      db.close();
    }
    // The note was given, and the donor's own page still shows it.
    const shown = paymentService.getPaymentHistoryPage(M_NOTED, 'edge_noted').content;
    expect(shown.rows.map((r) => r.noteDisplay)).toEqual([note]);
  });

  // Defect caught: a donor who left the checkout is told their gift ran and
  // then ended, though nothing was ever charged.
  it('shows a yearly gift that never started as not completed, and one that ran as ended', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const ran = await activate(M_NEVER_STARTED);
    const deleted = stub.buildSignedStubSubscriptionEvent(ran.sessionId, 'deleted');
    expect(paymentService.handleWebhook(deleted.rawBody, deleted.signature)).toEqual({ outcome: 'processed' });

    const left = await paymentService.startDonation(M_NEVER_STARTED, 4000, null, true, '/x');
    stub.overrideSessionOutcome(left.sessionId, 'cancel');
    const expired = stub.buildSignedStubWebhookEvent(left.sessionId);
    expect(paymentService.handleWebhook(expired.rawBody, expired.signature)).toEqual({ outcome: 'processed' });

    const { recurringRows } = paymentService.getPaymentHistoryPage(M_NEVER_STARTED, 'edge_never').content;
    expect(Object.fromEntries(recurringRows.map((r) => [r.reference, r.statusLabel]))).toEqual({
      [ran.subscriptionId]: 'Ended',
      [left.reference]: 'Not completed',
    });
  });

  // Defect caught: a donor who writes one thousand as 1.000 is told the gift is
  // smaller than a cent, instead of how to write the amount.
  it('answers an amount with a third decimal as one it cannot read', async () => {
    const paymentService = await svc();
    await stubAdapter();
    const refusal = async (typedDollars: string): Promise<string> => {
      try {
        await paymentService.startDonation(M_DECIMALS, { typedDollars }, null, false, '/x');
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error(`${typedDollars} was accepted`);
    };
    const unreadable = await refusal('ten');
    expect(await refusal('1.000')).toBe(unreadable);
    expect(await refusal('10.005')).toBe(unreadable);
  });
});

describe('a checkout refused while an earlier one is still confirming', () => {
  /** Whether the bucket has a free attempt left under a ceiling of one: true
   *  only if the refused request gave back the attempt it took. */
  async function attemptStillFree(key: string): Promise<boolean> {
    const rl = await import('../../src/services/rateLimitService');
    return rl.hit(key, 1, 60).allowed;
  }

  // Defect caught: each refusal spends one of the member's hourly attempts,
  // so a member waiting on a confirmation is locked out of a genuine gift.
  it('gives the donation attempt back', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { ConflictError } = await import('../../src/services/serviceErrors');
    const first = await paymentService.startDonation(M_DONATE_LIMIT, 2500, 'once', false, '/x');
    // Paid at the provider, confirmation not yet delivered.
    stub.buildSignedStubWebhookEvent(first.sessionId);
    (await import('../../src/services/rateLimitService')).resetRateLimitForTests();

    await expect(paymentService.startDonation(M_DONATE_LIMIT, 2500, 'once', false, '/x'))
      .rejects.toBeInstanceOf(ConflictError);
    expect(await attemptStillFree(`donate:${M_DONATE_LIMIT}`)).toBe(true);
  });

  // Defect caught: a submit that loses the race to a checkout that no longer
  // opens spends an attempt for a checkout it closed again.
  it('gives the attempt back when the overlapping checkout cannot be reopened', async () => {
    const paymentService = await svc();
    await stubAdapter();
    const { ConflictError } = await import('../../src/services/serviceErrors');
    const dbMod = await import('../../src/db/db');
    const real = dbMod.payments.findPendingDonationForMember;
    let calls = 0;
    vi.spyOn(dbMod.payments, 'findPendingDonationForMember', 'get').mockReturnValue({
      // Nothing open when the request starts; an overlapping submit's row,
      // whose session the provider no longer holds, by the time it records.
      get: () => (calls++ === 0 ? undefined : { id: 'pay_edge_winner', session_id: 'cs_edge_gone' }),
    } as unknown as typeof real);

    await expect(paymentService.startDonation(M_WINNER_LIMIT, 2500, 'race', false, '/x'))
      .rejects.toBeInstanceOf(ConflictError);
    expect(await attemptStillFree(`donate:${M_WINNER_LIMIT}`)).toBe(true);
  });

  it('gives the membership attempt back', async () => {
    const paymentService = await svc();
    const stub = await stubAdapter();
    const { ConflictError } = await import('../../src/services/serviceErrors');
    const first = await paymentService.startMembershipPurchase(M_MEMBERSHIP_LIMIT, 'tier1', '/x');
    stub.buildSignedStubWebhookEvent(first.sessionId);
    (await import('../../src/services/rateLimitService')).resetRateLimitForTests();

    await expect(paymentService.startMembershipPurchase(M_MEMBERSHIP_LIMIT, 'tier1', '/x'))
      .rejects.toBeInstanceOf(ConflictError);
    expect(await attemptStillFree(`purchase-tier:${M_MEMBERSHIP_LIMIT}`)).toBe(true);
  });
});
