/**
 * A recurring donation's charge carries the payment intent that settled it, so
 * a refund of that charge can be matched to it.
 *
 * The contract: the payment row booked from a subscription invoice records the
 * intent the provider reports in its invoice-payment event, whichever of the
 * two events arrives first; a redelivery changes nothing; an intent already
 * recorded is never replaced; and a refund of the charge then lands on the row
 * it reverses, moving the member's history to refunded, instead of becoming an
 * unattributable refund an administrator has to chase.
 *
 * The invoice events here are the shape the provider actually delivers at the
 * pinned API version: the invoice's own payments list is an includable field,
 * not returned unless expanded, so a webhook payload never carries it. Tests
 * that fed the handler an invoice WITH that list passed while every live
 * renewal was booked with no intent at all.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('4113');
process.env.PAYMENT_ADAPTER = 'stub';

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { insertMember } from '../fixtures/factories';
import { armWriteFault } from '../fixtures/faultInjection';

const MEMBERS = [
  'ra-renewal', 'ra-duplicate', 'ra-early', 'ra-out-of-band', 'ra-conflict',
  'ra-held-elsewhere', 'ra-refund', 'ra-fault',
];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  MEMBERS.forEach((id, i) => {
    insertMember(db, {
      id,
      slug: `refund_attr_${i}`,
      display_name: `Refund Attr ${i}`,
      login_email: `refundattr${i}@example.com`,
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

type Signed = { rawBody: string; signature: string };

async function svc() {
  return (await import('../../src/services/paymentService')).paymentService;
}

async function stubAdapter() {
  const mod = await import('../../src/adapters/paymentAdapter');
  mod.getPaymentAdapter();
  return mod.getStubPaymentAdapterForTests()!;
}

function row(sql: string, ...params: unknown[]): Record<string, unknown> | undefined {
  const db = new BetterSqlite3(dbPath);
  try {
    return db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function count(sql: string, ...params: unknown[]): number {
  return (row(sql, ...params) as { c: number }).c;
}

function chargeRow(invoiceId: string): Record<string, unknown> {
  const found = row('SELECT * FROM payments WHERE stripe_invoice_id = ?', invoiceId);
  expect(found, `a payment row is booked for invoice ${invoiceId}`).toBeDefined();
  return found!;
}

function eventClaimed(evt: Signed): number {
  const id = (JSON.parse(evt.rawBody) as { id: string }).id;
  return count('SELECT COUNT(*) AS c FROM stripe_events WHERE event_id = ?', id);
}

async function sign(event: Record<string, unknown>): Promise<Signed> {
  const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
  const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
  const rawBody = JSON.stringify(event);
  return { rawBody, signature: signStripeWebhook(rawBody, STUB_WEBHOOK_SECRET) };
}

/** Starts a recurring donation and delivers its subscription.created event. */
async function liveSubscription(memberId: string): Promise<string> {
  const paymentService = await svc();
  const stub = await stubAdapter();
  const started = await paymentService.startDonation(memberId, 2500, null, true, '/x');
  const created = stub.buildSignedStubWebhookEvent(started.sessionId);
  expect(paymentService.handleWebhook(created.rawBody, created.signature)).toEqual({
    outcome: 'processed',
  });
  return started.sessionId;
}

/** The invoice.paid event the provider delivers for one of this platform's
 *  subscriptions: subscription linkage and its metadata on the invoice's parent,
 *  and no payments list, because that field is only present when expanded. */
async function deliveredInvoicePaid(
  sessionId: string,
  invoiceId: string,
  billingReason: 'subscription_create' | 'subscription_cycle',
): Promise<Signed> {
  const stub = await stubAdapter();
  const built = stub.buildSignedStubSubscriptionEvent(sessionId, 'invoice_paid', {
    invoiceId, amountCents: 2500, billingReason,
  });
  const event = JSON.parse(built.rawBody) as { data: { object: Record<string, unknown> } };
  delete event.data.object.payments;
  return sign(event);
}

let eventSeq = 0;

/** The invoice_payment.paid event, in the object shape the API reference gives
 *  for an InvoicePayment at the pinned version. */
async function invoicePaymentPaid(o: {
  invoiceId: string;
  paymentIntentId?: string | null;
  type?: 'payment_intent' | 'charge' | 'payment_record';
  amountPaid?: number;
  eventId?: string;
}): Promise<Signed> {
  eventSeq += 1;
  const created = Math.floor(Date.now() / 1000);
  const type = o.type ?? 'payment_intent';
  return sign({
    id: o.eventId ?? `evt_invpay_${eventSeq}`,
    object: 'event',
    type: 'invoice_payment.paid',
    created,
    livemode: false,
    data: {
      object: {
        id: `inpay_${eventSeq}`,
        object: 'invoice_payment',
        amount_paid: o.amountPaid ?? 2500,
        amount_requested: o.amountPaid ?? 2500,
        created,
        currency: 'usd',
        invoice: o.invoiceId,
        is_default: true,
        livemode: false,
        payment: {
          type,
          payment_intent: o.paymentIntentId ?? null,
          charge: type === 'charge' ? `ch_oob_${eventSeq}` : null,
          payment_record: type === 'payment_record' ? `pr_oob_${eventSeq}` : null,
        },
        status: 'paid',
        status_transitions: { canceled_at: null, paid_at: created },
      },
    },
  });
}

function deliver(evt: Signed): unknown {
  // handleWebhook is synchronous; svc() is awaited by each case before this.
  return servicesSync!.handleWebhook(evt.rawBody, evt.signature);
}

let servicesSync: Awaited<ReturnType<typeof svc>> | null = null;

beforeAll(async () => {
  servicesSync = await svc();
});

describe('recording the payment intent that settled a subscription invoice', () => {
  it('records the intent on the renewal row booked from the invoice', async () => {
    // Defect caught: the renewal row keeps a null intent, because the invoice
    // event never carries one, so nothing can ever match a refund to it.
    const sessionId = await liveSubscription('ra-renewal');
    const invoiceId = 'in_ra_renewal';
    expect(deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_cycle')))
      .toEqual({ outcome: 'processed' });
    const before = chargeRow(invoiceId);
    expect(before.stripe_payment_intent_id).toBeNull();

    expect(deliver(await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_renewal' })))
      .toEqual({ outcome: 'processed' });

    const after = chargeRow(invoiceId);
    expect(after.stripe_payment_intent_id).toBe('pi_ra_renewal');
    // Stamped like every other write to the row, so the change is traceable.
    expect(after.version).toBe((before.version as number) + 1);
    expect(after.updated_by).toBe('payment_service');
    expect(after.updated_at).not.toBe(before.updated_at);
    // The money did not move again: no status change, no second transition row.
    expect(after.status).toBe('succeeded');
    expect(count(
      'SELECT COUNT(*) AS c FROM payment_status_transitions WHERE payment_id = ?', after.id,
    )).toBe(1);
  });

  it('changes nothing on a redelivery, or on a second event naming the same intent', async () => {
    // Defect caught: a redelivered event writing again (a version bump with no
    // change), or a second event for the same settlement being processed as new.
    const sessionId = await liveSubscription('ra-duplicate');
    const invoiceId = 'in_ra_duplicate';
    deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_cycle'));
    const first = await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_duplicate' });
    expect(deliver(first)).toEqual({ outcome: 'processed' });
    const settled = chargeRow(invoiceId);

    expect(deliver(first)).toEqual({ outcome: 'duplicate' });
    const second = await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_duplicate' });
    expect(deliver(second)).toEqual({ outcome: 'duplicate' });

    const after = chargeRow(invoiceId);
    expect(after.stripe_payment_intent_id).toBe('pi_ra_duplicate');
    expect(after.version).toBe(settled.version);
    expect(eventClaimed(first)).toBe(1);
    expect(eventClaimed(second)).toBe(1);
  });

  it('asks for redelivery when the invoice-payment event beats the invoice it settles', async () => {
    // Defect caught: an early event acknowledged and dropped, which loses the
    // intent for good because the provider never sends it again. Delivery order
    // is not guaranteed and the two events are raised together.
    const sessionId = await liveSubscription('ra-early');
    const invoiceId = 'in_ra_early';
    const early = await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_early' });
    const { RecoverableWebhookError } = await import('../../src/services/paymentService');

    expect(() => deliver(early)).toThrow(RecoverableWebhookError);
    expect(() => deliver(early)).toThrow(/in_ra_early/);
    // Nothing was claimed, so the provider's redelivery runs the whole handler.
    expect(eventClaimed(early)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM payments WHERE stripe_invoice_id = ?', invoiceId)).toBe(0);

    expect(deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_cycle')))
      .toEqual({ outcome: 'processed' });
    expect(deliver(early)).toEqual({ outcome: 'processed' });
    expect(chargeRow(invoiceId).stripe_payment_intent_id).toBe('pi_ra_early');
  });

  it('acknowledges an invoice payment that carries no intent, or moved no money, without retrying', async () => {
    // Defect caught: an event that no redelivery could ever apply answered as
    // recoverable, so the provider retries it for days. An invoice paid out of
    // band reports a charge or a payment record, not an intent; an invoice that
    // collected nothing books no payment row to record anything on.
    const sessionId = await liveSubscription('ra-out-of-band');
    const bookedInvoice = 'in_ra_out_of_band';
    deliver(await deliveredInvoicePaid(sessionId, bookedInvoice, 'subscription_cycle'));
    const before = chargeRow(bookedInvoice);

    // The type decides, not whether an intent field happens to be present.
    const viaCharge = await invoicePaymentPaid({
      invoiceId: bookedInvoice, type: 'charge', paymentIntentId: 'pi_ra_out_of_band',
    });
    expect(deliver(viaCharge)).toEqual({ outcome: 'ignored' });
    expect(eventClaimed(viaCharge)).toBe(1);
    const viaRecord = await invoicePaymentPaid({ invoiceId: 'in_ra_unbooked', type: 'payment_record' });
    expect(deliver(viaRecord)).toEqual({ outcome: 'ignored' });
    expect(eventClaimed(viaRecord)).toBe(1);

    const nothingCollected = await invoicePaymentPaid({
      invoiceId: 'in_ra_zero', paymentIntentId: 'pi_ra_zero', amountPaid: 0,
    });
    expect(deliver(nothingCollected)).toEqual({ outcome: 'ignored' });
    expect(eventClaimed(nothingCollected)).toBe(1);

    const after = chargeRow(bookedInvoice);
    expect(after.stripe_payment_intent_id).toBeNull();
    expect(after.version).toBe(before.version);
  });

  it('never replaces an intent already recorded on the row', async () => {
    // Defect caught: a later event re-pointing a charge at another intent, so a
    // refund of the money actually collected stops matching the row it reverses.
    const sessionId = await liveSubscription('ra-conflict');
    const invoiceId = 'in_ra_conflict';
    deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_cycle'));
    expect(deliver(await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_first' })))
      .toEqual({ outcome: 'processed' });
    const recorded = chargeRow(invoiceId);

    const other = await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_other' });
    expect(deliver(other)).toEqual({ outcome: 'ignored' });
    // Claimed, so a redelivery is a duplicate rather than a retry that can
    // never succeed.
    expect(eventClaimed(other)).toBe(1);
    expect(deliver(other)).toEqual({ outcome: 'duplicate' });

    const after = chargeRow(invoiceId);
    expect(after.stripe_payment_intent_id).toBe('pi_ra_first');
    expect(after.version).toBe(recorded.version);
  });

  it('leaves the row alone when the intent already belongs to another payment', async () => {
    // Defect caught: the write colliding with the one-row-per-intent index and
    // answering every delivery with a server error, or the intent being moved
    // off the payment it really settled.
    const paymentService = await svc();
    const stub = await stubAdapter();
    const oneTime = await paymentService.startDonation('ra-held-elsewhere', 1500, null, false, '/x');
    const settled = stub.buildSignedStubWebhookEvent(oneTime.sessionId);
    expect(deliver(settled)).toEqual({ outcome: 'processed' });
    const heldIntent = stub.sessions.get(oneTime.sessionId)!.paymentIntentId as string;
    expect(count(
      'SELECT COUNT(*) AS c FROM payments WHERE stripe_payment_intent_id = ?', heldIntent,
    )).toBe(1);

    const sessionId = await liveSubscription('ra-held-elsewhere');
    const invoiceId = 'in_ra_held_elsewhere';
    deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_cycle'));

    const clash = await invoicePaymentPaid({ invoiceId, paymentIntentId: heldIntent });
    expect(deliver(clash)).toEqual({ outcome: 'ignored' });
    expect(eventClaimed(clash)).toBe(1);
    expect(chargeRow(invoiceId).stripe_payment_intent_id).toBeNull();
    const holder = row('SELECT id FROM payments WHERE stripe_payment_intent_id = ?', heldIntent);
    expect(holder!.id).toBe(oneTime.reference);
  });

  it('records nothing and claims nothing when the write fails, so the redelivery records it', async () => {
    // Defect caught: the event claimed in a statement of its own, so a failed
    // write is reported as a duplicate on redelivery and the intent is lost.
    const sessionId = await liveSubscription('ra-fault');
    const invoiceId = 'in_ra_fault';
    deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_cycle'));
    const evt = await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_fault' });

    const fault = armWriteFault(dbPath, {
      table: 'payments', op: 'UPDATE', when: "NEW.stripe_payment_intent_id = 'pi_ra_fault'",
    });
    try {
      expect(() => deliver(evt)).toThrow(/injected UPDATE fault/);
    } finally {
      fault.disarm();
    }
    expect(eventClaimed(evt)).toBe(0);
    expect(chargeRow(invoiceId).stripe_payment_intent_id).toBeNull();

    expect(deliver(evt)).toEqual({ outcome: 'processed' });
    expect(chargeRow(invoiceId).stripe_payment_intent_id).toBe('pi_ra_fault');
  });
});

describe('a refund of a recurring-donation charge', () => {
  it('lands on the row the charge booked, for the signup charge as for a renewal', async () => {
    // Defect caught: the refund matched to nothing, so the member's history
    // keeps showing the gift as settled and an administrator is handed an
    // unattributable refund instead. The charge that opened the donation is an
    // ordinary invoice too, so it is the case covered end to end here.
    const stub = await stubAdapter();
    const sessionId = await liveSubscription('ra-refund');
    const invoiceId = 'in_ra_signup';
    expect(deliver(await deliveredInvoicePaid(sessionId, invoiceId, 'subscription_create')))
      .toEqual({ outcome: 'processed' });
    expect(deliver(await invoicePaymentPaid({ invoiceId, paymentIntentId: 'pi_ra_signup' })))
      .toEqual({ outcome: 'processed' });

    const refund = stub.buildSignedStubRefundEvent(sessionId, {
      amountCents: 2500, refundedAmountCents: 2500, paymentIntentId: 'pi_ra_signup',
    });
    expect(deliver(refund)).toEqual({ outcome: 'processed' });

    const charge = chargeRow(invoiceId);
    expect(charge.status).toBe('refunded');
    expect(count(
      "SELECT COUNT(*) AS c FROM payment_status_transitions WHERE payment_id = ? AND to_status = 'refunded'",
      charge.id,
    )).toBe(1);
    expect(count(
      "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.refunded' AND entity_id = ?",
      charge.id,
    )).toBe(1);
    expect(count(
      "SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = 'unattributed_refund' AND entity_id = ?",
      'pi_ra_signup',
    )).toBe(0);
  });
});
