/**
 * Seeds the local rows the golden payloads refer to, before their sequence
 * groups replay. Synthetic ids never repeat across captures, so one seeding of
 * the whole set gives every group exactly the rows its own events name.
 *
 * A captured event names rows this platform wrote before the provider ever saw
 * the payment: the pending payment a one-time checkout opened, the opening row
 * of a recurring donation, and the member behind both. On production those rows
 * existed when the event arrived; in a fresh test database they do not, and a
 * handler that finds nothing to settle reports the event as someone else's. So
 * the set is replayed against exactly the rows its events point at, read
 * from the correlation metadata the platform stamps on every checkout and the
 * provider carries onto every later object:
 *
 *   - every `memberId` becomes a member;
 *   - every platform payment id (`paymentId` beginning `pay_`) becomes a pending
 *     payment for that member, for the amount and currency the provider reports,
 *     a membership when the metadata names a tier and a donation otherwise, tied
 *     to its checkout session when the group carries that session;
 *   - every `subscriptionRecordId` becomes the opening row a recurring checkout
 *     writes, awaiting confirmation, for the amount the metadata carries.
 *
 * A sequence can be captured without the event that moved its row first: a
 * refund of a payment settled earlier, or a Dashboard edit to a subscription
 * created earlier. On production that event had already run, so its row is
 * seeded as that event left it, read from the captured objects themselves:
 *
 *   - a payment whose `payment_intent.succeeded` the set does not carry, named
 *     by a charge the provider reports as succeeded, is seeded succeeded and
 *     linked to that charge's payment intent;
 *   - a subscription whose `customer.subscription.created` the set does not
 *     carry is seeded mirrored: linked to its provider subscription and
 *     customer, in the status and cancellation flag the first captured event
 *     says it held before that event, when that status is one the mirror holds.
 *
 * A row whose opening event the set does carry is left for that event to move,
 * so the handler's own transition is what the replay exercises.
 *
 * Every row is seeded as rehearsal money (provider mode test), as the captured
 * events are. Nothing else is invented: a group whose events need some other
 * row fails its replay, which is the replay doing its job.
 */
import type BetterSqlite3 from 'better-sqlite3';

import { insertMember, insertPayment, insertRecurringDonationSubscription } from './factories';

interface Found {
  metadata: Record<string, unknown>;
  holder: Record<string, unknown>;
  /** The type of the event the holder arrived in. */
  eventType: string;
  /** The event's `previous_attributes` when the holder is its top-level object. */
  previous: Record<string, unknown> | null;
}

function collectMetadata(value: unknown, into: Array<Omit<Found, 'eventType' | 'previous'>>): void {
  if (Array.isArray(value)) {
    for (const v of value) collectMetadata(v, into);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  const meta = obj.metadata;
  if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
    into.push({ metadata: meta as Record<string, unknown>, holder: obj });
  }
  for (const v of Object.values(obj)) collectMetadata(v, into);
}

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The mirror's statuses, taken only when the provider reports one verbatim. */
const MIRRORED_STATUSES = new Set(['active', 'past_due', 'canceled']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function cents(holder: Record<string, unknown>): number | null {
  for (const key of ['amount', 'amount_total', 'amount_paid', 'amount_due']) {
    const v = holder[key];
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v;
  }
  return null;
}

/** What the events point at, before any row is written. */
export interface GoldenSeedPlan {
  members: string[];
  payments: Array<{
    id: string; memberId: string; amountCents: number; currency: string;
    tier: 'tier1' | 'tier2' | null; checkoutSessionId: string | null;
    /** Set when the payment settled before the captured sequence: the intent it settled through. */
    settledIntentId: string | null;
  }>;
  subscriptions: Array<{
    id: string; memberId: string; amountCents: number; checkoutSessionId: string | null;
    /** Set when the subscription was created before the captured sequence. */
    mirroredAs: {
      stripeSubscriptionId: string; stripeCustomerId: string;
      status: 'active' | 'past_due' | 'canceled'; isCancelAtPeriodEnd: 0 | 1;
    } | null;
  }>;
}

/** Reads the bodies and names every row they refer to. */
export function planGoldenSeed(rawBodies: string[]): GoldenSeedPlan {
  const found: Found[] = [];
  const sessions: Record<string, unknown>[] = [];
  for (const body of rawBodies) {
    const event = JSON.parse(body) as Record<string, unknown>;
    const data = record(event.data);
    const top = record(data?.object);
    const previous = record(data?.previous_attributes);
    const here: Array<Omit<Found, 'eventType' | 'previous'>> = [];
    collectMetadata(event, here);
    for (const f of here) {
      found.push({
        ...f, eventType: String(event.type ?? ''), previous: f.holder === top ? previous : null,
      });
      if (f.holder.object === 'checkout.session') sessions.push(f.holder);
    }
  }
  const sessionFor = (ref: string): string | null =>
    str(sessions.find((s) => s.client_reference_id === ref)?.id);

  const members = new Set<string>();
  const payments = new Map<string, GoldenSeedPlan['payments'][number]>();
  const subscriptions = new Map<string, GoldenSeedPlan['subscriptions'][number]>();

  for (const { metadata, holder } of found) {
    const memberId = str(metadata.memberId);
    if (!memberId) continue;
    members.add(memberId);
    const recordId = str(metadata.subscriptionRecordId);
    const paymentId = str(metadata.paymentId);
    if (recordId && !subscriptions.has(recordId)) {
      const amountCents = Number(metadata.amountCents);
      if (Number.isInteger(amountCents) && amountCents > 0) {
        subscriptions.set(recordId, {
          id: recordId, memberId, amountCents, checkoutSessionId: sessionFor(recordId),
          mirroredAs: mirroredBefore(found, recordId),
        });
      }
    } else if (paymentId?.startsWith('pay_') && !payments.has(paymentId)) {
      const amountCents = cents(holder);
      if (amountCents === null) continue;
      const tier = metadata.tier === 'tier1' || metadata.tier === 'tier2' ? metadata.tier : null;
      payments.set(paymentId, {
        id: paymentId, memberId, amountCents,
        currency: (str(holder.currency) ?? 'usd').toUpperCase(),
        tier, checkoutSessionId: sessionFor(paymentId),
        settledIntentId: settledBefore(found, paymentId),
      });
    }
  }
  return { members: [...members], payments: [...payments.values()], subscriptions: [...subscriptions.values()] };
}

/**
 * The payment intent a payment settled through before the sequence, or null
 * when the set carries its settlement or no succeeded charge names it.
 */
function settledBefore(found: Found[], paymentId: string): string | null {
  const names = (f: Found): boolean => f.metadata.paymentId === paymentId;
  if (found.some((f) => names(f) && f.eventType === 'payment_intent.succeeded')) return null;
  const charge = found.find((f) => names(f) && f.holder.object === 'charge' && f.holder.status === 'succeeded');
  return charge ? str(charge.holder.payment_intent) : null;
}

/**
 * How a subscription stood before the sequence, or null when the set carries
 * its creation, or its first captured state is not one the mirror holds.
 */
function mirroredBefore(found: Found[], recordId: string): GoldenSeedPlan['subscriptions'][number]['mirroredAs'] {
  const own = found.filter((f) => f.metadata.subscriptionRecordId === recordId && f.holder.object === 'subscription');
  if (own.length === 0 || own.some((f) => f.eventType === 'customer.subscription.created')) return null;
  const first = own[0];
  const stripeSubscriptionId = str(first.holder.id);
  const stripeCustomerId = str(first.holder.customer);
  const before = (key: string): unknown =>
    first.previous && key in first.previous ? first.previous[key] : first.holder[key];
  const status = before('status');
  const flag = before('cancel_at_period_end');
  if (!stripeSubscriptionId || !stripeCustomerId || typeof status !== 'string' || !MIRRORED_STATUSES.has(status)) {
    return null;
  }
  return {
    stripeSubscriptionId, stripeCustomerId,
    status: status as 'active' | 'past_due' | 'canceled',
    isCancelAtPeriodEnd: flag === true ? 1 : 0,
  };
}

/** Writes the rows a plan names. Each member gets a slug and address derived from its id. */
export function seedGoldenRows(db: BetterSqlite3.Database, plan: GoldenSeedPlan): void {
  for (const id of plan.members) {
    const key = id.replace(/[^a-z0-9]/gi, '').toLowerCase();
    insertMember(db, { id, slug: `golden_${key}`, login_email: `${key}@example.invalid` });
  }
  for (const p of plan.payments) {
    insertPayment(db, {
      id: p.id, member_id: p.memberId, status: p.settledIntentId ? 'succeeded' : 'pending',
      stripe_payment_intent_id: p.settledIntentId,
      payment_type: p.tier ? 'membership' : 'donation',
      purchased_tier_status: p.tier,
      amount_cents: p.amountCents, currency: p.currency,
      stripe_checkout_session_id: p.checkoutSessionId,
      provider_livemode: 0,
    });
  }
  for (const s of plan.subscriptions) {
    insertRecurringDonationSubscription(db, {
      id: s.id, member_id: s.memberId,
      amount_cents: s.amountCents,
      ...(s.mirroredAs
        ? {
          status: s.mirroredAs.status,
          stripe_subscription_id: s.mirroredAs.stripeSubscriptionId,
          stripe_customer_id: s.mirroredAs.stripeCustomerId,
          is_cancel_at_period_end: s.mirroredAs.isCancelAtPeriodEnd,
        }
        : { status: 'incomplete' as const }),
      ...(s.checkoutSessionId ? { checkout_session_id: s.checkoutSessionId } : {}),
      provider_livemode: 0,
    });
  }
}
