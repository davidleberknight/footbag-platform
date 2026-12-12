/**
 * The replay harness's seeding: the rows a captured sequence names are the rows
 * the replay finds.
 *
 * A golden payload refers to rows the platform wrote before the provider saw the
 * payment (the pending payment a checkout opened, the opening row of a recurring
 * donation, the member behind both). If the harness seeds the wrong rows, or
 * none, a real capture replays as "not ours" or as a retry, and the suite pins
 * that wrong verdict as golden. These events are hand-built in the synthetic id
 * pattern the sanitiser writes, carrying only what the handlers correlate on;
 * they test the harness, and are never committed to the golden set.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { planGoldenSeed, seedGoldenRows } from '../fixtures/stripeGoldenSeed';

const { dbPath } = setTestEnv('4103');
process.env.PAYMENT_ADAPTER = 'stub';

const MEMBER = 'member_gold00000000000000000001';
const PAYMENT = 'pay_gold00000000000000000002';
const RECORD = 'rds_gold00000000000000000003';
const SESSION = 'cs_test_gold00000004';
const CUSTOMER = 'cus_gold00000005';

const oneTime = [
  JSON.stringify({
    id: 'evt_gold00000006', object: 'event', type: 'checkout.session.completed', created: 1767225600,
    livemode: false,
    data: { object: {
      id: SESSION, object: 'checkout.session', client_reference_id: PAYMENT, mode: 'payment',
      amount_total: 1500, currency: 'usd', metadata: { paymentId: PAYMENT, memberId: MEMBER },
    } },
  }, null, 2),
  JSON.stringify({
    id: 'evt_gold00000007', object: 'event', type: 'payment_intent.succeeded', created: 1767225601,
    livemode: false,
    data: { object: {
      id: 'pi_gold00000008', object: 'payment_intent', amount: 1500, amount_received: 1500,
      currency: 'usd', metadata: { paymentId: PAYMENT, memberId: MEMBER },
    } },
  }, null, 2),
];

const recurring = [
  JSON.stringify({
    id: 'evt_gold00000009', object: 'event', type: 'customer.subscription.created', created: 1767225700,
    livemode: false,
    data: { object: {
      id: 'sub_gold00000010', object: 'subscription', customer: CUSTOMER, status: 'active',
      metadata: { paymentId: RECORD, subscriptionRecordId: RECORD, memberId: MEMBER, amountCents: '2500' },
    } },
  }, null, 2),
];

// Sequences captured without the event that opened their row on production: a
// refund of a payment whose settlement the set does not carry, and Dashboard
// edits to a subscription whose creation it does not carry. On production the
// earlier event had already run when these arrived.
const SETTLED_ELSEWHERE = 'pay_gold00000012';
const SETTLED_INTENT = 'pi_gold00000013';
const MIRRORED_ELSEWHERE = 'rds_gold00000014';
const MIRRORED_SUB = 'sub_gold00000015';
const MIRRORED_CUSTOMER = 'cus_gold00000016';

const refundOnly = [
  JSON.stringify({
    id: 'evt_gold00000017', object: 'event', type: 'charge.refunded', created: 1767225800,
    livemode: false,
    data: {
      object: {
        id: 'ch_gold00000018', object: 'charge', status: 'succeeded', paid: true,
        payment_intent: SETTLED_INTENT, amount: 5000, amount_refunded: 5000, currency: 'usd',
        refunded: true, metadata: { paymentId: SETTLED_ELSEWHERE, memberId: MEMBER },
      },
      previous_attributes: { amount_refunded: 0, refunded: false },
    },
  }, null, 2),
];

const flagOnly = [
  JSON.stringify({
    id: 'evt_gold00000019', object: 'event', type: 'customer.subscription.updated', created: 1767225900,
    livemode: false,
    data: {
      object: {
        id: MIRRORED_SUB, object: 'subscription', customer: MIRRORED_CUSTOMER, status: 'active',
        cancel_at_period_end: true, pause_collection: null,
        items: { data: [{ price: { unit_amount: 5000 } }] },
        metadata: {
          paymentId: MIRRORED_ELSEWHERE, subscriptionRecordId: MIRRORED_ELSEWHERE,
          memberId: MEMBER, amountCents: '5000',
        },
      },
      previous_attributes: { cancel_at_period_end: false },
    },
  }, null, 2),
];

const plan = planGoldenSeed([...oneTime, ...recurring, ...refundOnly, ...flagOnly]);

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedGoldenRows(db, plan);
  db.close();
  await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

function row(sql: string, ...args: unknown[]): Record<string, unknown> | undefined {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).get(...args) as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

describe('planGoldenSeed', () => {
  it('names each row the events correlate on, once, with the provider\'s amount and session', () => {
    // A member named twice would collide on seeding; a payment seeded for the
    // wrong amount raises an amount-mismatch discrepancy the capture never had.
    expect(plan.members).toEqual([MEMBER]);
    // A row whose opening event the set carries is left for that event to open:
    // seeded already settled or already mirrored, the replayed opening event
    // would answer duplicate and the handler's real transition would go untested.
    expect(plan.payments).toEqual([
      {
        id: PAYMENT, memberId: MEMBER, amountCents: 1500, currency: 'USD', tier: null,
        checkoutSessionId: SESSION, settledIntentId: null,
      },
      {
        id: SETTLED_ELSEWHERE, memberId: MEMBER, amountCents: 5000, currency: 'USD', tier: null,
        checkoutSessionId: null, settledIntentId: SETTLED_INTENT,
      },
    ]);
    expect(plan.subscriptions).toEqual([
      { id: RECORD, memberId: MEMBER, amountCents: 2500, checkoutSessionId: null, mirroredAs: null },
      {
        id: MIRRORED_ELSEWHERE, memberId: MEMBER, amountCents: 5000, checkoutSessionId: null,
        mirroredAs: {
          stripeSubscriptionId: MIRRORED_SUB, stripeCustomerId: MIRRORED_CUSTOMER,
          status: 'active', isCancelAtPeriodEnd: 0,
        },
      },
    ]);
  });

  it('leaves a payment pending when the set carries its settlement beside a later refund', () => {
    // Seeded already settled, the captured settlement would replay as a
    // duplicate and the tier grant and transition it drives would go unexercised.
    const whole = planGoldenSeed([
      JSON.stringify({
        type: 'payment_intent.succeeded',
        data: { object: {
          id: 'pi_gold00000022', object: 'payment_intent', amount: 2000, currency: 'usd',
          metadata: { paymentId: 'pay_gold00000023', memberId: MEMBER },
        } },
      }),
      JSON.stringify({
        type: 'charge.refunded',
        data: { object: {
          id: 'ch_gold00000024', object: 'charge', status: 'succeeded', payment_intent: 'pi_gold00000022',
          amount: 2000, amount_refunded: 2000, currency: 'usd',
          metadata: { paymentId: 'pay_gold00000023', memberId: MEMBER },
        } },
      }),
    ]);
    expect(whole.payments).toEqual([expect.objectContaining({ id: 'pay_gold00000023', settledIntentId: null })]);
  });

  it('leaves a subscription unmirrored when its prior state is one the mirror cannot hold', () => {
    // Inventing a state the provider never reported would replay the sequence
    // against a row production never had; unmirrored, the replay fails instead.
    const odd = planGoldenSeed([JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_gold00000020', object: 'subscription', customer: CUSTOMER, status: 'active',
          metadata: { subscriptionRecordId: 'rds_gold00000021', memberId: MEMBER, amountCents: '2500' },
        },
        previous_attributes: { status: 'trialing' },
      },
    })]);
    expect(odd.subscriptions[0]).toMatchObject({ id: 'rds_gold00000021', mirroredAs: null });
  });

  it('reads a membership purchase as one, carrying its tier', () => {
    // Seeded as a donation, a captured membership purchase would replay without
    // granting the tier, and the replay would pin that as the real behaviour.
    const membership = planGoldenSeed([JSON.stringify({
      data: { object: {
        object: 'payment_intent', amount: 3000, currency: 'usd',
        metadata: { paymentId: 'pay_gold00000011', memberId: MEMBER, tier: 'tier2' },
      } },
    })]);
    expect(membership.payments[0]).toMatchObject({ id: 'pay_gold00000011', tier: 'tier2', amountCents: 3000 });
  });
});

describe('a seeded sequence replayed through the real handlers', () => {
  it('settles the one-time payment the sequence names', async () => {
    const { paymentService } = await import('../../src/services/paymentService');
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
    for (const body of oneTime) {
      paymentService.handleWebhook(body, signStripeWebhook(body, STUB_WEBHOOK_SECRET));
    }
    // Without the seeded pending row the intent would be refused as a retry
    // and the payment would never leave pending.
    expect(row('SELECT status, member_id FROM payments WHERE id = ?', PAYMENT))
      .toEqual({ status: 'succeeded', member_id: MEMBER });
  });

  it('promotes the recurring donation\'s opening row rather than inserting a second', async () => {
    const { paymentService } = await import('../../src/services/paymentService');
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
    const body = recurring[0];
    expect(paymentService.handleWebhook(body, signStripeWebhook(body, STUB_WEBHOOK_SECRET)))
      .toEqual({ outcome: 'processed' });
    // The ordinary production path is a promotion of the row checkout wrote; a
    // harness that seeded nothing would exercise only the fallback insert.
    // The seeded row is the factory's ('system'); a fallback insert would be
    // the handler's own.
    expect(row(
      'SELECT status, stripe_customer_id, created_by FROM recurring_donation_subscriptions WHERE id = ?', RECORD,
    )).toEqual({ status: 'active', stripe_customer_id: CUSTOMER, created_by: 'system' });
    expect(row(
      'SELECT COUNT(*) AS c FROM recurring_donation_subscriptions WHERE member_id = ? AND id != ?',
      MEMBER, MIRRORED_ELSEWHERE,
    )).toEqual({ c: 1 });
  });

  it('refunds a payment whose settlement happened before the captured sequence', async () => {
    const { paymentService } = await import('../../src/services/paymentService');
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
    const body = refundOnly[0];
    // Seeded pending and unlinked, the refund matches no payment intent and is
    // raised as an unattributed refund, so the replay would pin the work-queue
    // path as what production did with a refund of the platform's own payment.
    expect(paymentService.handleWebhook(body, signStripeWebhook(body, STUB_WEBHOOK_SECRET)))
      .toEqual({ outcome: 'processed' });
    expect(row('SELECT status, stripe_payment_intent_id FROM payments WHERE id = ?', SETTLED_ELSEWHERE))
      .toEqual({ status: 'refunded', stripe_payment_intent_id: SETTLED_INTENT });
  });

  it('applies a Dashboard edit to a subscription mirrored before the captured sequence', async () => {
    const { paymentService } = await import('../../src/services/paymentService');
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
    const body = flagOnly[0];
    // Seeded as an unconfirmed checkout row, the edit finds no mirrored
    // subscription and is refused as a retry, which production never did.
    expect(paymentService.handleWebhook(body, signStripeWebhook(body, STUB_WEBHOOK_SECRET)))
      .toEqual({ outcome: 'processed' });
    expect(row(
      'SELECT status, stripe_subscription_id, is_cancel_at_period_end FROM recurring_donation_subscriptions WHERE id = ?',
      MIRRORED_ELSEWHERE,
    )).toEqual({ status: 'active', stripe_subscription_id: MIRRORED_SUB, is_cancel_at_period_end: 1 });
  });
});
