/**
 * Money moving outside a payment's own status machine, and settlements that
 * disagree with what was asked for.
 *
 * A dispute at every stage the provider reports, a refund the provider could
 * not complete, a rejected payout, a renewal reported twice by two event types,
 * a renewal invoice that collected nothing, and a settlement whose amount or
 * currency differs from the local record. None of these move the payment row;
 * each leaves an audit row and, where a person must act, a work item, written
 * in the same transaction as the event's idempotency claim so a failure between
 * them cannot lose the only record.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('4103');
process.env.PAYMENT_ADAPTER = 'stub';

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { insertMember } from '../fixtures/factories';

const M_REFUND_FAILED = 'me-refund-failed';
const M_REFUND_PROGRESS = 'me-refund-progress';
const M_INVOICE_PAID = 'me-invoice-paid';
const M_INVOICE_TWICE = 'me-invoice-twice';
const M_INVOICE_RESTATE = 'me-invoice-restate';
const M_INVOICE_ZERO = 'me-invoice-zero';
const M_AMOUNT_MISMATCH = 'me-amount-mismatch';
const M_CURRENCY_MISMATCH = 'me-currency-mismatch';
const M_AMOUNT_MATCH = 'me-amount-match';
const M_AMOUNT_ABSENT = 'me-amount-absent';
const M_RECEIPT_DECEASED = 'me-receipt-deceased';
const M_RECEIPT_DELETED = 'me-receipt-deleted';
const M_RENEWAL_DECEASED = 'me-renewal-deceased';
const M_RENEWAL_DELETED = 'me-renewal-deleted';
const M_RECEIPT_LIVE = 'me-receipt-live';
const M_RECEIPT_BOUNCED = 'me-receipt-bounced';
const M_RECEIPT_ADMIN = 'me-receipt-admin';
const M_RESTRICTED = 'me-restricted';
const M_LOCAL_CURRENCY = 'me-local-currency';
const M_LOCAL_YEARLY = 'me-local-yearly';
const M_TOTALS_REFUND = 'me-totals-refund';
const M_TOTALS_FULL = 'me-totals-full';
const M_TOTALS_RESENT = 'me-totals-resent';
const M_TOTALS_HALVES = 'me-totals-halves';
const M_TOTALS_LATE = 'me-totals-late';
const M_TOTALS_LATE_FIRST = 'me-totals-late-first';
const M_SLOW_GIFT = 'me-slow-gift';

const MEMBERS = [
  M_REFUND_FAILED, M_REFUND_PROGRESS,
  M_INVOICE_PAID, M_INVOICE_TWICE, M_INVOICE_RESTATE, M_INVOICE_ZERO,
  M_AMOUNT_MISMATCH, M_CURRENCY_MISMATCH, M_AMOUNT_MATCH, M_AMOUNT_ABSENT,
  M_RECEIPT_DECEASED, M_RECEIPT_DELETED, M_RENEWAL_DECEASED, M_RENEWAL_DELETED,
  M_RECEIPT_LIVE, M_RESTRICTED, M_LOCAL_CURRENCY, M_LOCAL_YEARLY,
  M_TOTALS_REFUND, M_TOTALS_FULL, M_SLOW_GIFT,
  M_TOTALS_RESENT, M_TOTALS_HALVES, M_TOTALS_LATE, M_TOTALS_LATE_FIRST,
];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  for (const [i, id] of MEMBERS.entries()) {
    insertMember(db, { id, slug: `me_${i}`, display_name: `Me ${i}`, login_email: `me${i}@example.com` });
  }
  insertMember(db, {
    id: M_RECEIPT_BOUNCED, slug: 'me_receipt_bounced', display_name: 'Me Bounced',
    login_email: 'me-bounced@example.com', email_status: 'bounced',
  });
  insertMember(db, {
    id: M_RECEIPT_ADMIN, slug: 'me_receipt_admin', display_name: 'Receipt Admin',
    login_email: 'me-receipt-admin@example.com', is_admin: 1,
  });
  db.close();
  await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(async () => {
  const { resetPaymentAdapterForTests } = await import('../../src/adapters/paymentAdapter');
  resetPaymentAdapterForTests();
});

function openDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

async function services() {
  const { paymentService } = await import('../../src/services/paymentService');
  const mod = await import('../../src/adapters/paymentAdapter');
  mod.getPaymentAdapter();
  return { paymentService, stub: mod.getStubPaymentAdapterForTests()! };
}

function countRows(sql: string, ...args: unknown[]): number {
  const db = openDb();
  try {
    return (db.prepare(sql).get(...args) as { c: number }).c;
  } finally {
    db.close();
  }
}

function countQueueItems(taskType: string, entityId?: string): number {
  return entityId
    ? countRows('SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = ? AND entity_id = ?', taskType, entityId)
    : countRows('SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = ?', taskType);
}

function auditTypesFor(entityId: string): string[] {
  const db = openDb();
  try {
    return (db.prepare(
      'SELECT action_type FROM audit_entries WHERE entity_id = ? ORDER BY action_type',
    ).all(entityId) as Array<{ action_type: string }>).map((r) => r.action_type);
  } finally {
    db.close();
  }
}

function eventIdOf(evt: { rawBody: string }): string {
  return (JSON.parse(evt.rawBody) as { id: string }).id;
}

/** Puts a trigger in front of the work-queue insert so the side effect fails
 *  after the claim would have committed, then removes it. */
function withBlockedWorkQueue(run: () => void): void {
  const inject = openDb();
  try {
    inject.exec(
      `CREATE TRIGGER tmp_block_work_queue BEFORE INSERT ON work_queue_items
       BEGIN SELECT RAISE(ABORT, 'injected work-queue failure'); END;`,
    );
  } finally {
    inject.close();
  }
  try {
    run();
  } finally {
    const clear = openDb();
    try {
      clear.exec('DROP TRIGGER tmp_block_work_queue;');
    } finally {
      clear.close();
    }
  }
}

/** Drives a membership purchase to a settled payment and returns its ids. */
async function settleMembership(
  memberId: string,
): Promise<{ paymentId: string; sessionId: string; intentId: string }> {
  const { paymentService, stub } = await services();
  const started = await paymentService.startMembershipPurchase(memberId, 'tier1', '/members/x');
  const evt = stub.buildSignedStubWebhookEvent(started.sessionId);
  expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
  return {
    paymentId: started.paymentId,
    sessionId: started.sessionId,
    intentId: stub.sessions.get(started.sessionId)!.paymentIntentId!,
  };
}

/** Opens a recurring donation and confirms it, returning the session the
 *  renewal events are built from and the local subscription row id. */
async function liveSubscription(memberId: string): Promise<{ sessionId: string; subId: string }> {
  const { paymentService, stub } = await services();
  const started = await paymentService.startDonation(memberId, 2500, null, true, '/x');
  const created = stub.buildSignedStubWebhookEvent(started.sessionId);
  expect(paymentService.handleWebhook(created.rawBody, created.signature))
    .toEqual({ outcome: 'processed' });
  const stripeSubscriptionId = stub.sessions.get(started.sessionId)!.stripeSubscriptionId!;
  const db = openDb();
  try {
    const row = db
      .prepare('SELECT id FROM recurring_donation_subscriptions WHERE stripe_subscription_id = ?')
      .get(stripeSubscriptionId) as { id: string };
    return { sessionId: started.sessionId, subId: row.id };
  } finally {
    db.close();
  }
}

function chargeRows(invoiceId: string): Array<{ amount_cents: number; status: string }> {
  const db = openDb();
  try {
    return db
      .prepare('SELECT amount_cents, status FROM payments WHERE stripe_invoice_id = ?')
      .all(invoiceId) as Array<{ amount_cents: number; status: string }>;
  } finally {
    db.close();
  }
}

function tierOf(memberId: string): string {
  const db = openDb();
  try {
    return (db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?')
      .get(memberId) as { tier_status: string }).tier_status;
  } finally {
    db.close();
  }
}

function mismatchIssuesFor(paymentId: string): Array<{ details_json: string }> {
  const db = openDb();
  try {
    return db.prepare(
      "SELECT details_json FROM reconciliation_issues WHERE issue_type = 'payment_amount_mismatch' AND payment_id = ?",
    ).all(paymentId) as Array<{ details_json: string }>;
  } finally {
    db.close();
  }
}

describe('a card dispute through every stage the provider reports', () => {
  it('records each stage and puts every stage except an evidence update in front of an administrator', async () => {
    const { paymentService, stub } = await services();
    const disputeId = 'dp_money_events_1';
    const stages = [
      'dispute_created', 'dispute_updated', 'dispute_funds_withdrawn',
      'dispute_closed', 'dispute_funds_reinstated',
    ] as const;
    for (const kind of stages) {
      const evt = stub.buildSignedStubAccountEvent(kind, {
        objectId: disputeId, amountCents: 2500, chargeId: 'ch_me_1', paymentIntentId: 'pi_me_1',
      });
      expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    }

    expect(auditTypesFor(disputeId)).toEqual([
      'payment.dispute_closed',
      'payment.dispute_funds_reinstated',
      'payment.dispute_funds_withdrawn',
      'payment.dispute_opened',
      'payment.dispute_updated',
    ]);
    // Four items: the evidence update raises none, because the case is already
    // in front of someone.
    expect(countQueueItems('charge_dispute_review', disputeId)).toBe(4);

    const db = openDb();
    try {
      const reinstated = db.prepare(
        `SELECT reason_text, detail_text FROM work_queue_items
         WHERE entity_id = ? AND reason_text LIKE '%returned to the account%'`,
      ).get(disputeId) as { reason_text: string; detail_text: string } | undefined;
      expect(reinstated).toBeDefined();
      expect(reinstated!.detail_text).toContain('status won');
      expect(reinstated!.detail_text).toContain('$25.00');
    } finally {
      db.close();
    }
  });

  it('records a won dispute once however often the provider redelivers it', async () => {
    const { paymentService, stub } = await services();
    const evt = stub.buildSignedStubAccountEvent('dispute_funds_reinstated', { objectId: 'dp_money_events_2' });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'duplicate' });
    expect(countQueueItems('charge_dispute_review', 'dp_money_events_2')).toBe(1);
    expect(auditTypesFor('dp_money_events_2')).toEqual(['payment.dispute_funds_reinstated']);
  });

  it('loses neither the audit row nor the work item when the raise fails part-way through', async () => {
    const { paymentService, stub } = await services();
    const disputeId = 'dp_money_events_3';
    const evt = stub.buildSignedStubAccountEvent('dispute_created', { objectId: disputeId });

    withBlockedWorkQueue(() => {
      expect(() => paymentService.handleWebhook(evt.rawBody, evt.signature)).toThrow();
      // The claim rolled back with the failed raise, and so did the audit row
      // written before it: the delivery left no half-record behind.
      expect(countRows('SELECT COUNT(*) AS c FROM stripe_events WHERE event_id = ?', eventIdOf(evt))).toBe(0);
      expect(auditTypesFor(disputeId)).toEqual([]);
    });

    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    expect(auditTypesFor(disputeId)).toEqual(['payment.dispute_opened']);
    expect(countQueueItems('charge_dispute_review', disputeId)).toBe(1);
  });
});

describe('a payout the bank refused', () => {
  it('loses neither the audit row nor the work item when the raise fails part-way through', async () => {
    const { paymentService, stub } = await services();
    const payoutId = 'po_money_events_1';
    const evt = stub.buildSignedStubAccountEvent('payout_failed', { objectId: payoutId, amountCents: 120000 });

    withBlockedWorkQueue(() => {
      expect(() => paymentService.handleWebhook(evt.rawBody, evt.signature)).toThrow();
      expect(countRows('SELECT COUNT(*) AS c FROM stripe_events WHERE event_id = ?', eventIdOf(evt))).toBe(0);
      expect(auditTypesFor(payoutId)).toEqual([]);
    });

    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'duplicate' });
    expect(auditTypesFor(payoutId)).toEqual(['payment.payout_rejected']);
    expect(countQueueItems('payout_failed', payoutId)).toBe(1);
  });
});

describe('a refund the provider could not return to the card', () => {
  it('records the failure against the refunded payment and raises it, once', async () => {
    const { paymentService, stub } = await services();
    const { paymentId, sessionId, intentId } = await settleMembership(M_REFUND_FAILED);
    const refunded = stub.buildSignedStubRefundEvent(sessionId);
    expect(paymentService.handleWebhook(refunded.rawBody, refunded.signature)).toEqual({ outcome: 'processed' });

    const failed = stub.buildSignedStubAccountEvent('refund_failed', {
      objectId: 're_money_events_1', paymentIntentId: intentId, amountCents: 1000, reason: 'expired_or_canceled_card',
    });
    expect(paymentService.handleWebhook(failed.rawBody, failed.signature)).toEqual({ outcome: 'processed' });
    expect(paymentService.handleWebhook(failed.rawBody, failed.signature)).toEqual({ outcome: 'duplicate' });

    // The payment row stays refunded: the status machine has nowhere to go
    // back to, and the failure lives beside it instead.
    const db = openDb();
    try {
      const row = db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId) as { status: string };
      expect(row.status).toBe('refunded');
      const audit = db.prepare(
        "SELECT metadata_json FROM audit_entries WHERE action_type = 'payment.refund_not_returned' AND entity_type = 'payment' AND entity_id = ?",
      ).all(paymentId) as Array<{ metadata_json: string }>;
      expect(audit).toHaveLength(1);
      const meta = JSON.parse(audit[0].metadata_json) as Record<string, unknown>;
      expect(meta.failure_reason).toBe('expired_or_canceled_card');
      expect(meta.stripe_refund_id).toBe('re_money_events_1');
      expect(meta.amount_cents).toBe(1000);
      const item = db.prepare(
        "SELECT detail_text FROM work_queue_items WHERE task_type = 'refund_failed_review' AND entity_id = ?",
      ).all('re_money_events_1') as Array<{ detail_text: string }>;
      expect(item).toHaveLength(1);
      expect(item[0].detail_text).toContain(`payment ${paymentId}`);
    } finally {
      db.close();
    }
  });

  it('acknowledges ordinary refund progress and records nothing', async () => {
    const { paymentService, stub } = await services();
    const { intentId } = await settleMembership(M_REFUND_PROGRESS);
    const progress = stub.buildSignedStubAccountEvent('refund_updated', {
      objectId: 're_money_events_2', paymentIntentId: intentId, refundStatus: 'succeeded',
    });
    expect(paymentService.handleWebhook(progress.rawBody, progress.signature)).toEqual({ outcome: 'ignored' });
    expect(countQueueItems('refund_failed_review', 're_money_events_2')).toBe(0);
    expect(countRows(
      "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.refund_not_returned' AND json_extract(metadata_json, '$.stripe_refund_id') = ?",
      're_money_events_2',
    )).toBe(0);
  });

  it('records a reversed refund it cannot attribute against the refund itself', async () => {
    const { paymentService, stub } = await services();
    const reversed = stub.buildSignedStubAccountEvent('refund_updated', {
      objectId: 're_money_events_3', paymentIntentId: 'pi_nobody_knows', refundStatus: 'canceled',
    });
    expect(paymentService.handleWebhook(reversed.rawBody, reversed.signature)).toEqual({ outcome: 'processed' });
    expect(auditTypesFor('re_money_events_3')).toEqual(['payment.refund_not_returned']);
    expect(countQueueItems('refund_failed_review', 're_money_events_3')).toBe(1);
  });
});

describe('the mode a recurring donation was confirmed in', () => {
  it('is recorded from the provider event, so a rehearsal never reconciles against live money', async () => {
    const { paymentService, stub } = await services();
    const started = await paymentService.startDonation(M_INVOICE_PAID, 2500, null, true, '/x');
    const opened = countRows(
      'SELECT COUNT(*) AS c FROM recurring_donation_subscriptions WHERE checkout_session_id = ? AND provider_livemode IS NULL',
      started.sessionId,
    );
    // The opening row has not been seen by the provider, so its mode is unknown.
    expect(opened).toBe(1);
    const created = stub.buildSignedStubWebhookEvent(started.sessionId);
    expect(paymentService.handleWebhook(created.rawBody, created.signature)).toEqual({ outcome: 'processed' });
    const db = openDb();
    try {
      const row = db.prepare(
        'SELECT provider_livemode FROM recurring_donation_subscriptions WHERE stripe_subscription_id = ?',
      ).get(stub.sessions.get(started.sessionId)!.stripeSubscriptionId!) as { provider_livemode: number };
      // The stub never carries a live flag, so the row records a rehearsal.
      expect(row.provider_livemode).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('a renewal the provider reports as paid', () => {
  it('books the charge from invoice.paid alone', async () => {
    const { paymentService, stub } = await services();
    const { sessionId } = await liveSubscription(M_INVOICE_PAID);
    const paid = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', { invoiceId: 'in_me_paid' });
    expect(paymentService.handleWebhook(paid.rawBody, paid.signature)).toEqual({ outcome: 'processed' });
    const rows = chargeRows('in_me_paid');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ amount_cents: 2500, status: 'succeeded' });
  });

  it('books one settlement once when both invoice events arrive for it', async () => {
    const { paymentService, stub } = await services();
    const { sessionId } = await liveSubscription(M_INVOICE_TWICE);
    const paid = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', { invoiceId: 'in_me_twice' });
    const succeeded = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_succeeded', { invoiceId: 'in_me_twice' });
    expect(paymentService.handleWebhook(paid.rawBody, paid.signature)).toEqual({ outcome: 'processed' });
    expect(paymentService.handleWebhook(succeeded.rawBody, succeeded.signature)).toEqual({ outcome: 'duplicate' });

    expect(chargeRows('in_me_twice')).toHaveLength(1);
    // Agreeing with what is booked is not a change, so no amount update is
    // written to the ledger for it.
    expect(countRows(
      "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.recurring_charge_amount_updated' AND json_extract(metadata_json, '$.stripe_invoice_id') = ?",
      'in_me_twice',
    )).toBe(0);
    // Both deliveries are on the received-event trail.
    expect(countRows('SELECT COUNT(*) AS c FROM stripe_events WHERE event_id IN (?, ?)', eventIdOf(paid), eventIdOf(succeeded))).toBe(2);
  });

  it('still restates a later event that reports a different amount for the same invoice', async () => {
    const { paymentService, stub } = await services();
    const { sessionId } = await liveSubscription(M_INVOICE_RESTATE);
    const first = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', {
      invoiceId: 'in_me_restate', amountCents: 2000, createdSeconds: 1000000000,
    });
    const later = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_succeeded', {
      invoiceId: 'in_me_restate', amountCents: 2500, createdSeconds: 1000000100,
    });
    expect(paymentService.handleWebhook(first.rawBody, first.signature)).toEqual({ outcome: 'processed' });
    expect(paymentService.handleWebhook(later.rawBody, later.signature)).toEqual({ outcome: 'processed' });
    const rows = chargeRows('in_me_restate');
    expect(rows).toHaveLength(1);
    expect(rows[0].amount_cents).toBe(2500);
  });

  it('books nothing and sends no receipt for an invoice that collected nothing', async () => {
    const { paymentService, stub } = await services();
    const { sessionId, subId } = await liveSubscription(M_INVOICE_ZERO);
    // The signup confirmation is already in the outbox; nothing may join it.
    const outboxBefore = countRows(
      'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ?', M_INVOICE_ZERO,
    );
    const zero = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_succeeded', {
      invoiceId: 'in_me_zero', amountCents: 0,
    });
    expect(paymentService.handleWebhook(zero.rawBody, zero.signature)).toEqual({ outcome: 'ignored' });
    expect(paymentService.handleWebhook(zero.rawBody, zero.signature)).toEqual({ outcome: 'duplicate' });

    expect(chargeRows('in_me_zero')).toHaveLength(0);
    // Nothing moved, so nothing is audited.
    expect(countRows(
      "SELECT COUNT(*) AS c FROM audit_entries WHERE entity_id = ? AND action_type LIKE 'payment.recurring_charge%'",
      subId,
    )).toBe(0);
    expect(countRows(
      'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ?',
      M_INVOICE_ZERO,
    )).toBe(outboxBefore);
  });
});

// A payer can die, delete their account or start bouncing between paying and
// the provider reporting it. The payment still has to be booked and the event
// acknowledged, but no receipt may be queued, and the ledger must not claim one
// was sent. Defect caught: a thrown lookup here answers 500 after the payment
// has committed, waking the operator alarm for an event that in fact applied.
describe('the receipt for a payer the platform may no longer mail', () => {
  async function makeUnmailable(memberId: string, state: 'deceased' | 'softDeleted'): Promise<void> {
    if (state === 'deceased') {
      const { deceasedMarkingService } = await import('../../src/services/deceasedMarkingService');
      await deceasedMarkingService.markDeceased(M_RECEIPT_ADMIN, memberId);
    } else {
      const { getDefaultAccountDeletionService } = await import('../../src/services/accountDeletionService');
      const result = await getDefaultAccountDeletionService().requestAccountDeletion({ memberId });
      expect(result.status).toBe('deleted');
    }
  }

  function receiptRecord(memberId: string, paymentId: string): { outbox: number; audited: number } {
    return {
      outbox: countRows(
        "SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ? AND template_key LIKE 'payment_receipt%'",
        memberId,
      ),
      audited: countRows(
        "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.receipt_sent' AND entity_id = ?",
        paymentId,
      ),
    };
  }

  it('books a one-time gift from a deceased or deleted payer with no receipt', async () => {
    for (const [memberId, state] of [
      [M_RECEIPT_DECEASED, 'deceased'],
      [M_RECEIPT_DELETED, 'softDeleted'],
    ] as const) {
      const { paymentService, stub } = await services();
      const started = await paymentService.startDonation(memberId, 2500, null, false, '/x');
      await makeUnmailable(memberId, state);
      const evt = stub.buildSignedStubWebhookEvent(started.sessionId);
      expect(paymentService.handleWebhook(evt.rawBody, evt.signature), state)
        .toEqual({ outcome: 'processed' });

      const db = openDb();
      try {
        const payment = db.prepare('SELECT id, status FROM payments WHERE stripe_checkout_session_id = ?')
          .get(started.sessionId) as { id: string; status: string };
        expect(payment.status, state).toBe('succeeded');
        expect(receiptRecord(memberId, payment.id), state).toEqual({ outbox: 0, audited: 0 });
      } finally {
        db.close();
      }
    }
  });

  it('books a renewal from a deceased or deleted donor with no receipt', async () => {
    for (const [memberId, state, invoiceId] of [
      [M_RENEWAL_DECEASED, 'deceased', 'in_me_renewal_deceased'],
      [M_RENEWAL_DELETED, 'softDeleted', 'in_me_renewal_deleted'],
    ] as const) {
      const { paymentService, stub } = await services();
      const { sessionId } = await liveSubscription(memberId);
      await makeUnmailable(memberId, state);
      const paid = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', { invoiceId });
      expect(paymentService.handleWebhook(paid.rawBody, paid.signature), state)
        .toEqual({ outcome: 'processed' });

      const db = openDb();
      try {
        const charge = db.prepare('SELECT id, status FROM payments WHERE stripe_invoice_id = ?')
          .get(invoiceId) as { id: string; status: string };
        expect(charge.status, state).toBe('succeeded');
        expect(receiptRecord(memberId, charge.id), state).toEqual({ outbox: 0, audited: 0 });
      } finally {
        db.close();
      }
    }
  });

  // Defect caught: a restricted member goes on being charged each year, and is
  // neither sent a receipt nor told when their card is declined.
  it('still mails a restricted member the receipt and the declined-charge notice', async () => {
    const { paymentService, stub } = await services();
    const { sessionId } = await liveSubscription(M_RESTRICTED);
    const { memberDisciplineService } = await import('../../src/services/memberDisciplineService');
    expect(memberDisciplineService.restrict(M_RECEIPT_ADMIN, M_RESTRICTED, 'conduct'))
      .toEqual({ status: 'restricted' });
    const paid = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', { invoiceId: 'in_me_restricted_1' });
    expect(paymentService.handleWebhook(paid.rawBody, paid.signature)).toEqual({ outcome: 'processed' });
    const declined = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_failed', { invoiceId: 'in_me_restricted_2' });
    expect(paymentService.handleWebhook(declined.rawBody, declined.signature)).toEqual({ outcome: 'processed' });

    const mails = (template: string): number => countRows(
      'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ? AND template_key LIKE ?',
      M_RESTRICTED, template,
    );
    expect(mails('payment_receipt%')).toBe(1);
    expect(mails('donation_subscription_charge_failed')).toBe(1);
  });

  it('records a receipt as sent only when one was queued', async () => {
    const { paymentService, stub } = await services();
    const outcomes: Record<string, { outbox: number; audited: number }> = {};
    for (const memberId of [M_RECEIPT_LIVE, M_RECEIPT_BOUNCED]) {
      const started = await paymentService.startDonation(memberId, 2500, null, false, '/x');
      const evt = stub.buildSignedStubWebhookEvent(started.sessionId);
      expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
      const db = openDb();
      try {
        const { id } = db.prepare('SELECT id FROM payments WHERE stripe_checkout_session_id = ?')
          .get(started.sessionId) as { id: string };
        outcomes[memberId] = receiptRecord(memberId, id);
      } finally {
        db.close();
      }
    }
    // The live payer proves the receipt path runs at all; the bounced mailbox
    // is suppressed at the outbox, so the ledger must not say it went out.
    expect(outcomes).toEqual({
      [M_RECEIPT_LIVE]: { outbox: 1, audited: 1 },
      [M_RECEIPT_BOUNCED]: { outbox: 0, audited: 0 },
    });
  });
});

describe('a settlement paid in the buyer\'s own currency', () => {
  function chargedOf(paymentId: string): { charged_amount: number | null; charged_currency: string | null; status: string } {
    const db = openDb();
    try {
      return db.prepare('SELECT charged_amount, charged_currency, status FROM payments WHERE id = ?')
        .get(paymentId) as ReturnType<typeof chargedOf>;
    } finally {
      db.close();
    }
  }

  function receiptOf(paymentId: string): string {
    const db = openDb();
    try {
      return (db.prepare('SELECT body_text FROM outbox_emails WHERE idempotency_key = ?')
        .get(`payment_receipt:${paymentId}:succeeded`) as { body_text: string }).body_text;
    } finally {
      db.close();
    }
  }

  // Defect caught: a buyer charged in euros is told by the receipt that dollars
  // were taken, or the conversion is raised as an amount mismatch.
  it('stores the amount charged, shows it on the receipt, and raises no mismatch', async () => {
    const { paymentService, stub } = await services();
    const started = await paymentService.startDonation(M_LOCAL_CURRENCY, 2500, null, false, '/x');
    const evt = stub.buildSignedStubWebhookEvent(started.sessionId, { presentment: { amount: 2341, currency: 'EUR' } });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });

    const stored = { charged_amount: 2341, charged_currency: 'EUR', status: 'succeeded' };
    expect(chargedOf(started.reference)).toEqual(stored);
    expect(receiptOf(started.reference)).toContain('23.41 EUR ($25.00 USD)');
    expect(mismatchIssuesFor(started.reference)).toHaveLength(0);
    const db = openDb();
    try {
      const audit = db.prepare("SELECT metadata_json FROM audit_entries WHERE action_type = 'payment.succeeded' AND entity_id = ?")
        .get(started.reference) as { metadata_json: string };
      expect(JSON.parse(audit.metadata_json)).toMatchObject({
        amount_cents: 2500, currency: 'USD', charged_amount: 2341, charged_currency: 'EUR',
      });
    } finally {
      db.close();
    }

    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'duplicate' });
    expect(chargedOf(started.reference)).toEqual(stored);
    expect(countRows('SELECT COUNT(*) AS c FROM outbox_emails WHERE idempotency_key LIKE ?', `payment_receipt:${started.reference}:%`)).toBe(1);
  });

  // Defect caught: a dollar payment claims a conversion, or a payload the
  // provider sends half-filled fails the settlement of a buyer who has paid.
  it('stores nothing for a dollar payment or an unusable figure, and still settles', async () => {
    const { paymentService, stub } = await services();
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
    for (const details of [
      undefined,
      null,
      'eur',
      { presentment_currency: 'eur' },
      { presentment_amount: 2341 },
      { presentment_amount: 23.41, presentment_currency: 'eur' },
      { presentment_amount: 0, presentment_currency: 'eur' },
      { presentment_amount: 2341, presentment_currency: '' },
      { presentment_amount: 2500, presentment_currency: 'usd' },
    ]) {
      const label = JSON.stringify(details) ?? 'none';
      const started = await paymentService.startDonation(M_LOCAL_CURRENCY, 2500, null, false, '/x');
      const event = JSON.parse(stub.buildSignedStubWebhookEvent(started.sessionId).rawBody) as {
        data: { object: Record<string, unknown> };
      };
      event.data.object.presentment_details = details;
      const rawBody = JSON.stringify(event);
      expect(paymentService.handleWebhook(rawBody, signStripeWebhook(rawBody, STUB_WEBHOOK_SECRET)), label)
        .toEqual({ outcome: 'processed' });
      expect(chargedOf(started.reference), label)
        .toEqual({ charged_amount: null, charged_currency: null, status: 'succeeded' });
      expect(receiptOf(started.reference), label).toMatch(/\$25\.00 USD(?! \()/);
    }
  });

  // Defect caught: a yearly donor charged in euros gets a receipt saying
  // dollars were taken.
  it('says on a yearly charge that it may have been converted', async () => {
    const { paymentService, stub } = await services();
    const { sessionId, subId } = await liveSubscription(M_LOCAL_YEARLY);
    const invoice = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid');
    expect(paymentService.handleWebhook(invoice.rawBody, invoice.signature)).toEqual({ outcome: 'processed' });
    const db = openDb();
    let paymentId: string;
    try {
      paymentId = (db.prepare('SELECT id FROM payments WHERE recurring_subscription_id = ?').get(subId) as { id: string }).id;
    } finally {
      db.close();
    }
    expect(receiptOf(paymentId)).toContain('$25.00 USD (converted if another currency was chosen at checkout)');

    // Defect caught: an administrator looking into a yearly gift finds its
    // audit history without the charges it has collected.
    const { auditLogService } = await import('../../src/services/auditLogService');
    const history = auditLogService
      .getAuditLogPage({ entityType: 'recurring_donation_subscription', entityId: subId }).content.entries;
    expect(history.map((e) => e.entityLabel)).toContain(`payment:${paymentId}`);
  });
});

describe('a settlement that disagrees with the local record', () => {
  it('settles and grants, and raises the amount disagreement at once with both figures', async () => {
    const { paymentService, stub } = await services();
    const started = await paymentService.startMembershipPurchase(M_AMOUNT_MISMATCH, 'tier1', '/members/x');
    const evt = stub.buildSignedStubWebhookEvent(started.sessionId, { settledAmountCents: 100 });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });

    expect(tierOf(M_AMOUNT_MISMATCH)).toBe('tier1');
    const issues = mismatchIssuesFor(started.paymentId);
    expect(issues).toHaveLength(1);
    const details = JSON.parse(issues[0].details_json) as Record<string, unknown>;
    expect(details.local_amount_cents).toBe(1000);
    expect(details.provider_amount_cents).toBe(100);
    expect(details.local_currency).toBe('USD');
    expect(details.provider_currency).toBe('USD');
    expect(countQueueItems('reconciliation_discrepancy')).toBeGreaterThanOrEqual(1);

    // A redelivery is a duplicate at the claim, so it raises nothing twice.
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'duplicate' });
    expect(mismatchIssuesFor(started.paymentId)).toHaveLength(1);
  });

  it('treats a different currency as a disagreement even when the number matches', async () => {
    const { paymentService, stub } = await services();
    const started = await paymentService.startMembershipPurchase(M_CURRENCY_MISMATCH, 'tier1', '/members/x');
    const evt = stub.buildSignedStubWebhookEvent(started.sessionId, { settledCurrency: 'EUR' });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    const issues = mismatchIssuesFor(started.paymentId);
    expect(issues).toHaveLength(1);
    expect((JSON.parse(issues[0].details_json) as Record<string, unknown>).provider_currency).toBe('EUR');
  });

  it('raises nothing when the settlement matches', async () => {
    const { paymentId } = await settleMembership(M_AMOUNT_MATCH);
    expect(mismatchIssuesFor(paymentId)).toHaveLength(0);
  });

  it('raises nothing when the settlement states no amount to compare', async () => {
    const { paymentService, stub } = await services();
    const started = await paymentService.startMembershipPurchase(M_AMOUNT_ABSENT, 'tier1', '/members/x');
    const evt = stub.buildSignedStubWebhookEvent(started.sessionId, { omitSettledAmount: true });
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    expect(tierOf(M_AMOUNT_ABSENT)).toBe('tier1');
    expect(mismatchIssuesFor(started.paymentId)).toHaveLength(0);
  });
});

/** Moves the clock the events and their audit rows are stamped from. */
function at(iso: string): void {
  vi.setSystemTime(new Date(iso));
}

describe('a refund the bank rejects, in the totals', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-07-01T12:00:00.000Z');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A settled ten-dollar membership counted as real money. The stub takes only
   *  test-mode money, which the totals leave out. */
  async function liveMembership(memberId: string) {
    const settled = await settleMembership(memberId);
    const db = openDb();
    try {
      db.prepare('UPDATE payments SET provider_livemode = 1 WHERE id = ?').run(settled.paymentId);
    } finally {
      db.close();
    }
    const { paymentService, stub } = await services();
    const { periodTotals } = await import('../../src/services/paymentReconciliationService');
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
    // A partial refund is recorded without moving the payment, which the handler
    // answers as ignored; only a repeat would mean the event was not taken.
    const send = (evt: { rawBody: string; signature: string }) =>
      expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).not.toEqual({ outcome: 'duplicate' });
    return {
      paymentId: settled.paymentId,
      refundEvent: (refundedAmountCents: number) =>
        stub.buildSignedStubRefundEvent(settled.sessionId, { refundedAmountCents }),
      // The provider signs every delivery afresh, however old the event is.
      deliver: (evt: { rawBody: string }) =>
        paymentService.handleWebhook(evt.rawBody, signStripeWebhook(evt.rawBody, STUB_WEBHOOK_SECRET)),
      refund: (refundedAmountCents: number) =>
        send(stub.buildSignedStubRefundEvent(settled.sessionId, { refundedAmountCents })),
      reject: (kind: 'refund_failed' | 'refund_updated', objectId: string, amountCents: number) =>
        send(stub.buildSignedStubAccountEvent(kind, {
          objectId, amountCents, paymentIntentId: settled.intentId, refundStatus: 'failed',
        })),
      totals: () => periodTotals('2026-07-01', '2026-08-01', { reference: settled.paymentId })
        .map((row) => ({ gross: row.grossDisplay, refunded: row.refundedDisplay, net: row.netDisplay })),
    };
  }

  // Defect caught: money the bank handed back is still reported as returned, so
  // the net figure is short for good. The provider reports one rejection as two
  // events, and taking it off twice would hide the refund that is sent again.
  it('counts a rejected partial refund as kept, once, and the refund sent again as returned', async () => {
    const payment = await liveMembership(M_TOTALS_REFUND);
    at('2026-07-02T12:00:00.000Z');
    payment.refund(300);
    at('2026-07-03T12:00:00.000Z');
    payment.refund(700);
    expect(payment.totals()).toEqual([{ gross: '10.00 USD', refunded: '7.00 USD', net: '3.00 USD' }]);

    at('2026-07-04T12:00:00.000Z');
    payment.reject('refund_failed', 're_totals_second', 400);
    payment.reject('refund_updated', 're_totals_second', 400);
    expect(payment.totals()).toEqual([{ gross: '10.00 USD', refunded: '3.00 USD', net: '7.00 USD' }]);

    at('2026-07-05T12:00:00.000Z');
    payment.refund(700);
    expect(payment.totals()).toEqual([{ gross: '10.00 USD', refunded: '7.00 USD', net: '3.00 USD' }]);
  });

  it('counts a rejected full refund as kept', async () => {
    const payment = await liveMembership(M_TOTALS_FULL);
    at('2026-07-02T12:00:00.000Z');
    payment.refund(1000);
    expect(payment.totals()).toEqual([{ gross: '10.00 USD', refunded: '10.00 USD', net: '0.00 USD' }]);
    at('2026-07-04T12:00:00.000Z');
    payment.reject('refund_failed', 're_totals_full', 1000);
    expect(payment.totals()).toEqual([{ gross: '10.00 USD', refunded: '0.00 USD', net: '10.00 USD' }]);
  });

  const returned = [{ gross: '10.00 USD', refunded: '10.00 USD', net: '0.00 USD' }];
  const kept = [{ gross: '10.00 USD', refunded: '0.00 USD', net: '10.00 USD' }];
  const refundEntries = (paymentId: string) =>
    auditTypesFor(paymentId).filter((type) => type === 'payment.refunded').length;

  // Defect caught: the refund sent again is dropped as a repeat, so the totals
  // say the organization kept money it returned; or a mere repeat is recorded as
  // a refund of its own; or the member is mailed about a refund.
  it('counts a full refund sent again after a rejection as returned, and records no repeat', async () => {
    const payment = await liveMembership(M_TOTALS_RESENT);
    const mailBefore = countRows('SELECT COUNT(*) AS c FROM outbox_emails');
    at('2026-07-02T12:00:00.000Z');
    const first = payment.refundEvent(1000);
    expect(payment.deliver(first)).toEqual({ outcome: 'processed' });
    at('2026-07-03T12:00:00.000Z');
    expect(payment.deliver(first)).toEqual({ outcome: 'duplicate' });
    expect(payment.deliver(payment.refundEvent(1000))).toEqual({ outcome: 'duplicate' });
    expect(refundEntries(payment.paymentId)).toBe(1);

    at('2026-07-04T12:00:00.000Z');
    payment.reject('refund_failed', 're_totals_resent', 1000);
    expect(payment.totals()).toEqual(kept);

    at('2026-07-05T12:00:00.000Z');
    const second = payment.refundEvent(1000);
    // The provider's other report of the first rejection lands before the new
    // refund does, and is not a rejection of the new one.
    at('2026-07-06T12:00:00.000Z');
    payment.reject('refund_updated', 're_totals_resent', 1000);
    expect(payment.deliver(second)).toEqual({ outcome: 'processed' });
    expect(payment.totals()).toEqual(returned);

    expect(payment.deliver(second)).toEqual({ outcome: 'duplicate' });
    expect(payment.deliver(payment.refundEvent(1000))).toEqual({ outcome: 'duplicate' });
    expect(refundEntries(payment.paymentId)).toBe(2);
    expect(countRows(
      'SELECT COUNT(*) AS c FROM payments WHERE id = ? AND status = ?', payment.paymentId, 'refunded',
    )).toBe(1);
    expect(countRows('SELECT COUNT(*) AS c FROM outbox_emails')).toBe(mailBefore);
  });

  // Defect caught: the first part sent again hides the rejection, so the part
  // that completes the refund is dropped and half the money reads as kept.
  it('counts a rejected full refund sent again in two parts as returned', async () => {
    const payment = await liveMembership(M_TOTALS_HALVES);
    at('2026-07-02T12:00:00.000Z');
    payment.refund(1000);
    at('2026-07-04T12:00:00.000Z');
    payment.reject('refund_failed', 're_totals_halves', 1000);
    at('2026-07-05T12:00:00.000Z');
    payment.refund(500);
    at('2026-07-06T12:00:00.000Z');
    payment.refund(1000);
    expect(payment.totals()).toEqual(returned);
  });

  // Defect caught: a second report of the original refund, delivered after its
  // rejection, reads as a new refund and the money kept is reported returned.
  it('does not count a late report of the original refund as a new one', async () => {
    const payment = await liveMembership(M_TOTALS_LATE);
    at('2026-07-02T12:00:00.000Z');
    payment.refund(1000);
    const late = payment.refundEvent(1000);
    at('2026-07-04T12:00:00.000Z');
    payment.reject('refund_failed', 're_totals_late', 1000);
    expect(payment.deliver(late)).toEqual({ outcome: 'duplicate' });
    expect(refundEntries(payment.paymentId)).toBe(1);
    expect(payment.totals()).toEqual(kept);
  });

  // Defect caught: the totals follow arrival order, so a refund first heard of
  // after its own rejection is reported as returned.
  it('counts a refund that arrives after its own rejection as kept, until it is sent again', async () => {
    const payment = await liveMembership(M_TOTALS_LATE_FIRST);
    at('2026-07-02T12:00:00.000Z');
    const original = payment.refundEvent(1000);
    at('2026-07-04T12:00:00.000Z');
    payment.reject('refund_failed', 're_totals_late_first', 1000);
    at('2026-07-04T13:00:00.000Z');
    expect(payment.deliver(original)).toEqual({ outcome: 'processed' });
    expect(payment.totals()).toEqual(kept);

    at('2026-07-05T12:00:00.000Z');
    expect(payment.deliver(payment.refundEvent(1000))).toEqual({ outcome: 'processed' });
    expect(payment.totals()).toEqual(returned);
  });
});

describe('a commented gift paid after the summary that covers its checkout', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-08-01T11:55:00.000Z');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Defect caught: the gift is dated by when its checkout was opened, so one
  // still being paid when a summary goes out is unpaid for that summary and too
  // old for the next, and the Treasurer never reads what the donor asked for.
  it('is listed once, in the first summary after it was paid', async () => {
    const { paymentService, stub } = await services();
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    const comment = 'For the travel fund';
    const digestFor = (day: string): string => {
      const db = openDb();
      try {
        return (db.prepare('SELECT body_text FROM outbox_emails WHERE idempotency_key = ?')
          .get(`reconciliation-digest:${day}`) as { body_text: string }).body_text;
      } finally {
        db.close();
      }
    };

    const started = await paymentService.startDonation(M_SLOW_GIFT, 2500, comment, false, '/x');
    at('2026-08-01T12:00:00.000Z');
    await operationsPlatformService.runReconciliationDigest(new Date('2026-08-01T12:00:00.000Z'));
    expect(digestFor('2026-08-01')).not.toContain(comment);

    at('2026-08-01T12:05:00.000Z');
    const evt = stub.buildSignedStubWebhookEvent(started.sessionId);
    expect(paymentService.handleWebhook(evt.rawBody, evt.signature)).toEqual({ outcome: 'processed' });
    const db = openDb();
    try {
      db.prepare('UPDATE payments SET provider_livemode = 1 WHERE stripe_checkout_session_id = ?').run(started.sessionId);
    } finally {
      db.close();
    }

    at('2026-08-31T12:00:00.000Z');
    await operationsPlatformService.runReconciliationDigest(new Date('2026-08-31T12:00:00.000Z'));
    expect(digestFor('2026-08-31')).toContain(comment);

    at('2026-09-30T12:00:00.000Z');
    await operationsPlatformService.runReconciliationDigest(new Date('2026-09-30T12:00:00.000Z'));
    expect(digestFor('2026-09-30')).not.toContain(comment);
  });
});
