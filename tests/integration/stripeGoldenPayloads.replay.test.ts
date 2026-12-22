/**
 * Replays captured Stripe payloads through the real webhook handlers.
 *
 * The stub payment adapter cannot falsify the assumptions it shares with the
 * handlers, and that has cost this platform two real defects: a subscription
 * linkage read from a field the provider retired, and a reconciliation read of a
 * payment-intent field that does not exist at the pinned API version. Both
 * type-checked, both passed the whole suite, and both would have failed against
 * real Stripe.
 *
 * The payload-shape unit test guards the field DECLARATIONS. This guards the
 * VALUES: bodies the provider actually sent, driven through
 * `paymentService.handleWebhook` exactly as a delivery would be, one sequence
 * group at a time and in the order the flow produced them, against the rows the
 * group's own events name.
 *
 * The set must hold at least one real delivery of every event type whose shape
 * a handler depends on for money to land: the recurring signup, a renewal, a
 * failed renewal, a one-time settlement, a partial and a full refund, and a
 * dispute opening and closing. An empty set, or one a re-capture left without
 * one of those, fails here rather than passing on whatever remains.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { GOLDEN_PAYLOADS, type GoldenPayload } from '../fixtures/stripeGoldenPayloads';
import { planGoldenSeed, seedGoldenRows } from '../fixtures/stripeGoldenSeed';
import { findSanitisationViolations } from '../../scripts/lib/stripe-golden-sanitise';

const { dbPath } = setTestEnv('4102');
process.env.PAYMENT_ADAPTER = 'stub';

/** The set split into its sequence groups, each in committed order. */
const GROUPS: Array<[string, GoldenPayload[]]> = [
  ...GOLDEN_PAYLOADS.reduce((acc, p) => {
    acc.set(p.sequenceGroup, [...(acc.get(p.sequenceGroup) ?? []), p]);
    return acc;
  }, new Map<string, GoldenPayload[]>()),
];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedGoldenRows(db, planGoldenSeed(GOLDEN_PAYLOADS.map((p) => p.rawBody)));
  db.close();
  await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the golden payload set itself', () => {
  it('holds a real delivery of every event type the money paths depend on', () => {
    // Each entry is a shape a handler reads to move money or a membership. With
    // one missing, a provider change to that shape passes the whole suite and
    // fails a donor instead: the stub shares the handlers' assumptions.
    const object = (p: GoldenPayload): Record<string, unknown> =>
      JSON.parse(p.rawBody).data.object as Record<string, unknown>;
    const required: Array<[string, (p: GoldenPayload) => boolean]> = [
      ['a recurring signup (customer.subscription.created)',
        (p) => p.eventType === 'customer.subscription.created'],
      ['a renewal charge (invoice.payment_succeeded on a billing cycle)',
        (p) => p.eventType === 'invoice.payment_succeeded' && object(p).billing_reason === 'subscription_cycle'],
      ['a failed renewal (invoice.payment_failed)',
        (p) => p.eventType === 'invoice.payment_failed'],
      ['a one-time settlement (payment_intent.succeeded naming a platform payment)',
        (p) => p.eventType === 'payment_intent.succeeded'
          && typeof (object(p).metadata as Record<string, unknown> | undefined)?.paymentId === 'string'],
      ['a partial refund (charge.refunded for less than the charge)',
        (p) => p.eventType === 'charge.refunded'
          && (object(p).amount_refunded as number) < (object(p).amount as number)],
      ['a full refund (charge.refunded for the whole charge)',
        (p) => p.eventType === 'charge.refunded'
          && (object(p).amount_refunded as number) >= (object(p).amount as number)],
      ['a dispute opening (charge.dispute.created)',
        (p) => p.eventType === 'charge.dispute.created'],
      ['a dispute closing (charge.dispute.closed)',
        (p) => p.eventType === 'charge.dispute.closed'],
    ];
    expect(
      GOLDEN_PAYLOADS.length,
      'The golden payload set is empty. Re-capture it from the production test-mode exercise '
      + 'through the capture script.',
    ).toBeGreaterThan(0);
    for (const [what, matches] of required) {
      expect(
        GOLDEN_PAYLOADS.some(matches),
        `The golden payload set is missing ${what}. Re-capture a group that includes one.`,
      ).toBe(true);
    }
  });

  it('matches the API version the adapter pins, and names each capture', async () => {
    // A golden payload from a superseded version proves the handlers understand
    // a shape the provider no longer sends, which is worse than no evidence,
    // since it reads as evidence.
    const { STRIPE_API_VERSION } = await import('../../src/adapters/paymentAdapter');
    for (const payload of GOLDEN_PAYLOADS) {
      expect(
        payload.capturedApiVersion,
        `The golden payload "${payload.describes}" was captured against API version `
        + `${payload.capturedApiVersion}, and the adapter now pins ${STRIPE_API_VERSION}. `
        + 'Re-capture it against the pinned version rather than relaxing this check: a '
        + 'payload from a superseded version proves the handlers read a shape the provider '
        + 'no longer sends.',
      ).toBe(STRIPE_API_VERSION);
      // Each capture must carry the fields that make a failure diagnosable.
      expect(payload.describes.length).toBeGreaterThan(0);
      expect(payload.eventType).toBe(JSON.parse(payload.rawBody).type);
      expect(payload.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(payload.source.length).toBeGreaterThan(0);
      expect(payload.sequenceGroup.length).toBeGreaterThan(0);
    }
  });

  it('carries no member-identifying material, no live event and no real identifier', () => {
    // The sanitisation rule, enforced rather than trusted, by the same check the
    // capture runs before it writes. These bodies sit in a public repository: a
    // real customer id makes a member's payment history greppable, a donation
    // comment is the member's own words, and a live event is real money.
    for (const payload of GOLDEN_PAYLOADS) {
      expect(
        findSanitisationViolations(payload.rawBody),
        `The golden payload "${payload.describes}" is not clean. Re-capture it through `
        + 'the capture script rather than editing the body by hand.',
      ).toEqual([]);
    }
  });
});

describe('replaying captured provider payloads through the real handlers', () => {
  it.each(GROUPS)('replays the %s sequence in order', async (_group, payloads) => {
    const { paymentService } = await import('../../src/services/paymentService');
    const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');

    for (const payload of payloads) {
      // Re-signed with the stub secret: the real signature cannot survive
      // sanitisation, and the signature path has its own suite against the real
      // verifier. What this proves is that the handlers understand the shape.
      const signature = signStripeWebhook(payload.rawBody, STUB_WEBHOOK_SECRET);
      expect(
        paymentService.handleWebhook(payload.rawBody, signature),
        `Replaying the captured ${payload.eventType} ("${payload.describes}") did not produce `
        + 'the recorded outcome. Either the provider changed the shape, or a handler changed '
        + 'what it reads.',
      ).toEqual({ outcome: payload.expectedOutcome });
    }
  });

  // Defect caught: a buyer who paid in New Zealand dollars is recorded, and told,
  // that they paid in US dollars, or the difference is raised as a mismatch.
  it('records what the buyer was charged in their own currency beside the dollar price', () => {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      expect(db.prepare(
        'SELECT amount_cents, currency, charged_amount, charged_currency FROM payments WHERE id = ?',
      ).get('pay_gold00000000000000000092')).toEqual({
        amount_cents: 5000, currency: 'USD', charged_amount: 9662, charged_currency: 'NZD',
      });
      expect(db.prepare(
        "SELECT COUNT(*) AS c FROM reconciliation_issues WHERE issue_type = 'payment_amount_mismatch'",
      ).get()).toEqual({ c: 0 });
    } finally {
      db.close();
    }
  });
});
