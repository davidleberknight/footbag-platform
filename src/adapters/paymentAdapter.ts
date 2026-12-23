/**
 * PaymentAdapter: interface + implementations + singleton getter for
 * Stripe-backed payment operations. `createLivePaymentAdapter` wraps the
 * Stripe SDK: hosted Checkout sessions (payment and subscription mode),
 * webhook verification through the shared verifier, and subscription
 * cancellation, at the period end or at once. The API key resolves lazily from SecretsAdapter on
 * first use, so construction never performs network I/O and boot stays off
 * AWS; a Stripe authentication failure discards the cached key and client so
 * the next call picks up a rotated one without a restart.
 * `createStubPaymentAdapter` simulates Stripe end-to-end for dev/test
 * with programmable success/failure/cancel outcomes per session. The stub
 * signs and verifies with `config.stripeWebhookSecretStub` when the deployment
 * supplies one, falling back to the committed `STUB_WEBHOOK_SECRET` only where
 * the endpoint is unreachable (development and test).
 *
 * Services call the interface; the getter returns the configured
 * implementation based on `config.paymentAdapter`. Consumers (the webhook
 * handler, the stub checkout pass-through, tests) treat the two
 * implementations identically.
 */
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { config } from '../config/env';
import { verifyStripeWebhook, signStripeWebhook } from './stripeWebhook';
import {
  createDirectoryLedgerStore,
  createMemoryLedgerStore,
  stubPaymentLedgerDirFor,
  tableAsReadonlyMap,
} from './stubPaymentLedgerStore';
import {
  type SecretsAdapter,
  getSecretsAdapter,
  SecretNotConfiguredError,
} from './secretsAdapter';

// ── Method args / results ────────────────────────────────────────────────────

export interface OneTimeCheckoutOpts {
  memberId: string;
  paymentId: string;
  amountCents: number;
  currency: string;
  descriptor: string;
  paymentType: 'membership' | 'event_registration' | 'donation';
  purchasedTierStatus?: 'tier1' | 'tier2';
  successUrl: string;
  cancelUrl: string;
  /** The member's existing Stripe Customer, when they already have one. Passing
   *  it keeps a repeat payer on one Customer record; Checkout mints a fresh one
   *  whenever none is supplied, which would fragment their payment history
   *  across duplicates. */
  stripeCustomerId?: string | null;
  metadata?: Record<string, string>;
}

export interface SubscriptionCheckoutOpts {
  memberId: string;
  paymentId: string;
  amountCents: number;
  currency: string;
  comment: string | null;
  successUrl: string;
  cancelUrl: string;
  /** The member's existing Stripe Customer, when they already have one. Passing
   *  it keeps a repeat donor on one Customer record; Checkout in subscription
   *  mode mints a fresh one whenever none is supplied, which would fragment
   *  their payment history across duplicates. */
  stripeCustomerId?: string | null;
  metadata?: Record<string, string>;
}

export interface CheckoutSessionResult {
  sessionId: string;
  paymentIntentId: string | null;
  redirectUrl: string;
  /**
   * Whether the provider handled this in live mode, taken from its own
   * `livemode` flag rather than inferred from an id prefix. Stripe prefixes
   * test checkout sessions but not payment intents, and a renewal row carries
   * no session id at all, so no id-parsing rule can label every row correctly.
   */
  livemode: boolean;
}

export interface StripeWebhookEvent {
  id: string;
  type: string;
  createdAt: string;
  /** As above. Carried on the event as well as the checkout result because an
   *  invoice-driven renewal is booked from the event alone, with no checkout
   *  session behind it to read the flag from. */
  livemode: boolean;
  data: Record<string, unknown>;
}

// ── Ledger reads (reconciliation) ────────────────────────────────────────────
//
// Reconciliation compares what the platform recorded against what the payment
// provider holds, so it needs to read the provider's ledger rather than wait for
// a webhook. These summaries carry only the fields the comparison uses; nothing
// here is rendered to a member.

export interface LedgerWindow {
  /** Inclusive ISO-8601 UTC lower bound on provider-side creation time. */
  createdAfter: string;
  /** Exclusive ISO-8601 UTC upper bound. */
  createdBefore: string;
}

export interface StripePaymentIntentSummary {
  id: string;
  amountCents: number;
  currency: string;
  /** Stripe's own payment-intent status, mapped by the reconciliation service. */
  status: string;
  createdAt: string;
  /**
   * The payment id this platform stamped into the intent's metadata when it
   * created the checkout session; null for any intent the platform did not
   * originate, which at this provider means a subscription cycle's own
   * settlement intent or an object created directly in the provider's console.
   *
   * This is the discriminator the reconciliation reverse pass uses. An
   * `invoice` field on the intent cannot serve: it does not exist on
   * PaymentIntent at the pinned API version, so the read would always be
   * undefined and every renewal would be reported as money the provider
   * settled with no local record, nightly and unresolvably. The webhook
   * handlers treat absent platform metadata as "not ours" by the same rule.
   */
  platformPaymentId: string | null;
  /**
   * The provider Customer this intent belongs to, or null for an intent raised
   * against no customer at all.
   *
   * Reconciliation needs it to tell the two kinds of un-correlated intent
   * apart. A subscription cycle's own settlement intent carries no platform
   * metadata and belongs to a customer that has a subscription, and the invoice
   * pass owns it. A charge created directly in the provider's console carries
   * no platform metadata either, but it is money settled with no local record,
   * which is precisely what the reverse pass exists to report. Without this
   * field both look identical and one of them has to be dropped.
   */
  customerId: string | null;
}

export interface StripeSubscriptionSummary {
  id: string;
  customerId: string | null;
  status: string;
  amountCents: number | null;
  currency: string | null;
  /** When the provider created it. The comparison leaves a subscription
   *  younger than the delivery grace period for a later run, because the event
   *  that writes its local mirror may still be in flight. */
  createdAt: string;
}

export interface StripeInvoiceSummary {
  id: string;
  subscriptionId: string | null;
  amountPaidCents: number;
  currency: string;
  status: string;
  createdAt: string;
}

/**
 * One refund as the ledger comparison needs it.
 *
 * A refund is the one money movement with no other trace in the provider's
 * ledger: it never moves the payment intent off `succeeded`, so a comparison
 * that reads only intents, subscriptions and invoices sees a refunded payment
 * and an unrefunded one as identical. That is why this list exists at all.
 */
export interface StripeRefundSummary {
  id: string;
  /** The intent the refunded charge belongs to; null for a charge the provider
   *  did not create from one, which this platform never originates. */
  paymentIntentId: string | null;
  amountCents: number;
  currency: string;
  /** Stripe's own refund status. Only a succeeded refund returned money. */
  status: string;
  createdAt: string;
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * Raised by either subscription cancellation when the subscription has already
 * ended at the provider, or the provider no longer holds it. The cancel the
 * caller asked for is then already true, so this names an outcome rather than
 * an outage: the caller decides what an ended subscription means for its own
 * record instead of reporting a provider failure. Any other refusal passes
 * through unchanged.
 */
export class SubscriptionAlreadyEndedError extends Error {
  readonly stripeSubscriptionId: string;
  constructor(stripeSubscriptionId: string) {
    super(`subscription ${stripeSubscriptionId} has already ended at the payment provider`);
    this.name = 'SubscriptionAlreadyEndedError';
    this.stripeSubscriptionId = stripeSubscriptionId;
  }
}

/**
 * Raised when the provider never answered a checkout request (opening one, or
 * reading one back) or a subscription cancellation within its time limit, as
 * against answering with a refusal. A caller holding a web request open has already spent that limit once, so it
 * should not ask the provider again.
 */
export class PaymentProviderUnreachableError extends Error {
  constructor(options?: ErrorOptions) {
    super('the payment provider did not answer', options);
    this.name = 'PaymentProviderUnreachableError';
  }
}

/** Provider subscription statuses from which nothing can be canceled. */
const ENDED_SUBSCRIPTION_STATUSES = new Set(['canceled', 'incomplete_expired']);

/** Where a simulated subscription seeded without a creation time is dated:
 *  long before any window a test compares, so the grace period never holds it
 *  back unless the test means it to. */
const STUB_LEDGER_LONG_AGO = '2000-01-01T00:00:00.000Z';

// ── Adapter interface ────────────────────────────────────────────────────────

export interface PaymentAdapter {
  /** Both checkout creates, and both subscription cancels below, throw
   *  PaymentProviderUnreachableError when the provider did not answer; any
   *  other refusal passes through unchanged. */
  createCheckoutSession(opts: OneTimeCheckoutOpts): Promise<CheckoutSessionResult>;
  createSubscriptionCheckoutSession(opts: SubscriptionCheckoutOpts): Promise<CheckoutSessionResult>;
  constructWebhookEvent(rawBody: string | Buffer, signature: string): StripeWebhookEvent;
  cancelSubscriptionAtPeriodEnd(stripeSubscriptionId: string): Promise<void>;
  /**
   * End a subscription at once. The provider also stops collecting whatever is
   * still unpaid on it, so a retry of a failed charge never takes the money.
   */
  cancelSubscriptionNow(stripeSubscriptionId: string): Promise<void>;
  /**
   * The address of a checkout session the buyer can still complete, or null
   * once it has expired or been completed. A repeated purchase submit sends the
   * buyer back to the checkout their first submit opened, rather than opening a
   * second one at the provider. Reads only. Throws
   * PaymentProviderUnreachableError when the provider did not answer.
   */
  openCheckoutUrl(sessionId: string): Promise<string | null>;
  /**
   * Close a checkout session the buyer has walked away from, and report
   * whether the provider now holds it expired: true when this call expired it
   * or it had already expired, false when it was completed (the buyer paid).
   * The provider's reply is the confirmation, so a caller may act on true
   * without waiting for the expiry webhook, which then finds nothing to do.
   */
  closeCheckoutSession(sessionId: string): Promise<boolean>;
  /**
   * The mode of the credential this process currently holds, taken from the
   * key's own prefix rather than from configuration: 'live', 'test', or
   * 'unknown' when no credential has been loaded yet because nothing has
   * reached the provider since boot.
   *
   * This is what lets the admin health view show what the running process
   * actually has rather than what the deployment declared, which is the only
   * way a half-applied arming change is visible: the declared value and the
   * running value disagree silently otherwise. Never returns the key, any part
   * of it, or its age.
   */
  loadedCredentialMode(): 'live' | 'test' | 'unknown';
  /**
   * Loads the credential if nothing has yet, then reports its mode as
   * `loadedCredentialMode()` would. A caller that decides something by the
   * mode (which rows reconciliation compares, whether a webhook event's mode
   * matches the key) reads it here, because before the first provider call the
   * synchronous read can only answer 'unknown'. Throws whatever loading the
   * credential throws.
   */
  resolveCredentialMode(): Promise<'live' | 'test' | 'unknown'>;
  /**
   * Permanently deletes the customer record at the provider: its card details
   * go and any active subscription ends at once, while the provider keeps the
   * transaction records the law requires. A customer the provider no longer
   * holds answers `already_gone`, so a repeat after a restore is a success.
   */
  deleteCustomer(stripeCustomerId: string): Promise<{ status: 'deleted' | 'already_gone' }>;
  listPaymentIntents(window: LedgerWindow): Promise<StripePaymentIntentSummary[]>;
  listSubscriptions(): Promise<StripeSubscriptionSummary[]>;
  /**
   * One subscription read by its id, or null when the provider holds no such
   * subscription. The provider's list leaves out every subscription attached
   * to a test clock unless asked for that clock or customer, so a subscription
   * absent from `listSubscriptions()` is not yet evidence that it is gone; this
   * read is what decides. Any refusal other than "no such subscription" is
   * thrown, because an outage says nothing about whether the subscription
   * exists.
   */
  retrieveSubscription(stripeSubscriptionId: string): Promise<StripeSubscriptionSummary | null>;
  listInvoices(window: LedgerWindow): Promise<StripeInvoiceSummary[]>;
  /** Every refund the provider recorded in the window. Read because a refund
   *  leaves no mark on any other object the reconciliation compares. */
  listRefunds(window: LedgerWindow): Promise<StripeRefundSummary[]>;
}

// ── Stub adapter (programmable, used in dev/staging/test) ────────────────────

export type StubOutcome = 'success' | 'failure' | 'cancel';

export interface StubSessionRecord {
  sessionId: string;
  paymentIntentId: string | null;
  paymentType: 'membership' | 'event_registration' | 'donation' | 'subscription';
  memberId: string;
  paymentId: string;
  amountCents: number;
  currency: string;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
  outcome: StubOutcome;
  // Fixed at session creation for a subscription session, so every event
  // synthesized from that session names the same Stripe subscription and
  // customer. A random id per call would make each event look like a different
  // subscription and the lifecycle could never be exercised.
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
}

/** The lifecycle steps a subscription session can be driven through after its
 *  initial customer.subscription.created event. Real Stripe sends these over
 *  the following year; the stub sends them on demand. */
export type StubSubscriptionEventKind =
  | 'invoice_succeeded'
  /** The provider's `invoice.paid`, raised for the same settlement as
   *  `invoice.payment_succeeded` and also for an invoice marked paid out of
   *  band, which the other event never reports. */
  | 'invoice_paid'
  | 'invoice_failed'
  /** The provider's `invoice_payment.paid`, the one event naming the payment
   *  intent that settled an invoice; the invoice events never carry it. */
  | 'invoice_payment_paid'
  | 'updated'
  | 'deleted';

/** How the settlement event for a one-time checkout may disagree with what the
 *  checkout asked for. Real Stripe charges exactly the session amount, so these
 *  exist to exercise the handler's comparison, not to model ordinary traffic. */
export interface StubCheckoutEventOpts {
  /** The amount the settlement reports as received; defaults to the session's. */
  settledAmountCents?: number;
  /** The currency the settlement reports; defaults to the session's. */
  settledCurrency?: string;
  /** Emits the settlement with no amount or currency fields at all. */
  omitSettledAmount?: boolean;
  /** What the buyer was charged when they chose their local currency, in that
   *  currency's smallest unit. The settlement's own amount stays in dollars. */
  presentment?: { amount: number; currency: string };
}

export interface StubSubscriptionEventOpts {
  /** Overrides the charged amount on an invoice event, or the new price on an
   *  updated event; defaults to the session's amount. */
  amountCents?: number;
  /** The Stripe subscription status carried by an updated event. */
  status?: string;
  /** Whether the provider reports the subscription as ending at the period end.
   *  Real Stripe always carries this field on a subscription, in both
   *  directions, because the dashboard can set and clear it as readily as this
   *  platform can; the stub emits it for the same reason. */
  cancelAtPeriodEnd?: boolean;
  /** Whether the provider reports collection as paused. Set on a subscription
   *  whose collection an administrator paused in the dashboard, which leaves the
   *  status reading active while nothing is collected. */
  collectionPaused?: boolean;
  /** Why the provider says a deleted subscription ended: `cancellation_requested`
   *  when somebody asked for it, `payment_failed` when its retries ran out.
   *  Defaults to no stated reason. */
  cancellationReason?: 'cancellation_requested' | 'payment_failed';
  /** The intent an invoice-payment event names as settling the invoice, so a
   *  test can refund that exact charge afterwards. Defaults to a fresh stub id. */
  paymentIntentId?: string;
  /** The invoice's billing reason: `subscription_create` for the first invoice
   *  raised at signup, `subscription_cycle` for a renewal. Defaults to a
   *  renewal, which is the case a test usually means. */
  billingReason?: 'subscription_create' | 'subscription_cycle';
  /** The event's own creation time, in Unix-epoch seconds. Defaults to now.
   *  Delivery order is not guaranteed, and the handlers compare these times to
   *  decide which of two events describes the later state, so exercising that
   *  requires stating them rather than taking whatever the clock reads. */
  createdSeconds?: number;
  /** The invoice the event reports on; defaults to a fresh one. Stating it is
   *  what lets a test send the several payment events the provider raises
   *  against a single invoice. */
  invoiceId?: string;
}

export interface StubRefundEventOpts {
  /** The charge total the refund is measured against; defaults to the session's
   *  amount. */
  amountCents?: number;
  /** How much of it was refunded; defaults to the whole charge. */
  refundedAmountCents?: number;
  /** Emits the charge with no amount fields at all, the shape a refund payload
   *  takes when the provider does not state what was returned. */
  omitAmounts?: boolean;
  /** Emits the charge with no payment-intent reference, as the provider does for
   *  a charge it did not create from one. */
  omitPaymentIntent?: boolean;
  /** The intent the refunded charge belongs to; defaults to the session's own.
   *  A renewal is settled by a different intent from the signup checkout, so
   *  refunding one takes naming it. */
  paymentIntentId?: string;
}

/** The account-level money events that belong to no single checkout session:
 *  a card dispute moving through its stages, a refund the provider could not
 *  complete or reversed, and a failed payout to the bank. */
export type StubAccountEventKind =
  | 'dispute_created'
  | 'dispute_updated'
  | 'dispute_closed'
  | 'dispute_funds_withdrawn'
  | 'dispute_funds_reinstated'
  | 'refund_failed'
  | 'refund_updated'
  | 'payout_failed';

export interface StubAccountEventOpts {
  amountCents?: number;
  currency?: string;
  /** The dispute's reason, the refund's failure reason, or the payout's failure
   *  code. */
  reason?: string;
  /** The dispute's, refund's or payout's own id, so a test can drive the same
   *  object through several stages the way the provider does. */
  objectId?: string;
  /** The charge and payment intent a dispute or refund is raised against. */
  chargeId?: string;
  paymentIntentId?: string;
  /** The refund's status on a refund.updated event; the provider reports
   *  `failed` and `canceled` for a refund that did not return the money, and
   *  `pending` or `succeeded` for ordinary progress. */
  refundStatus?: string;
}

export interface StubPaymentAdapter extends PaymentAdapter {
  readonly sessions: ReadonlyMap<string, StubSessionRecord>;
  setNextOutcome(outcome: StubOutcome): void;
  overrideSessionOutcome(sessionId: string, outcome: StubOutcome): void;
  /** Whether the session was closed or expired, so the simulated checkout page
   *  refuses it as the provider's hosted page does. */
  isSessionClosed(sessionId: string): boolean;
  /** Whether `deleteCustomer` has deleted this customer. */
  isCustomerDeleted(stripeCustomerId: string): boolean;
  /** The next `deleteCustomer` call rejects with this error, as an unreachable
   *  provider would, and the customer stays undeleted. */
  failNextCustomerDelete(err: Error): void;
  /** The next `retrieveSubscription` call rejects with this error, as an
   *  unreachable provider would. */
  failNextSubscriptionRetrieve(err: Error): void;
  /** The mode `loadedCredentialMode()` reports; test mode unless a test says
   *  otherwise. `clear()` restores test mode. */
  setLoadedCredentialModeForTests(mode: 'live' | 'test' | 'unknown'): void;
  // The simulated provider-side ledger the reconciliation passes read. Every
  // event the stub synthesizes is reflected into it, so a normally-driven flow
  // reconciles clean; the setters and removers exist so a test can construct a
  // specific discrepancy (a missing counterpart, a drifted amount or currency)
  // deliberately rather than by accident.
  /** `customerId` may be omitted, defaulting to no customer. That default is
   *  the loud direction: an intent with no customer is never mistaken for a
   *  subscription renewal, so a test that forgets it gets a reported
   *  discrepancy rather than a silent skip. */
  setLedgerPaymentIntent(
    summary: Omit<StripePaymentIntentSummary, 'customerId'>
      & Partial<Pick<StripePaymentIntentSummary, 'customerId'>>,
  ): void;
  removeLedgerPaymentIntent(id: string): void;
  /** `createdAt` defaults to long ago, so a test about something other than
   *  the grace period never has its subscription left for a later run.
   *  `onTestClock` attaches it to a simulated test clock: as at the provider,
   *  the subscription list then leaves it out while a read by its id still
   *  finds it. */
  setLedgerSubscription(
    summary: Omit<StripeSubscriptionSummary, 'createdAt'>
      & Partial<Pick<StripeSubscriptionSummary, 'createdAt'>>,
    opts?: { onTestClock?: boolean },
  ): void;
  removeLedgerSubscription(id: string): void;
  setLedgerInvoice(summary: StripeInvoiceSummary): void;
  removeLedgerInvoice(id: string): void;
  setLedgerRefund(summary: StripeRefundSummary): void;
  removeLedgerRefund(id: string): void;
  buildSignedStubWebhookEvent(
    sessionId: string,
    opts?: StubCheckoutEventOpts,
  ): { rawBody: string; signature: string };
  buildSignedStubSubscriptionEvent(
    sessionId: string,
    kind: StubSubscriptionEventKind,
    opts?: StubSubscriptionEventOpts,
  ): { rawBody: string; signature: string };
  buildSignedStubRefundEvent(
    sessionId: string,
    opts?: StubRefundEventOpts,
  ): { rawBody: string; signature: string };
  buildSignedStubAccountEvent(
    kind: StubAccountEventKind,
    opts?: StubAccountEventOpts,
  ): { rawBody: string; signature: string };
  clear(): void;
}

function newStubId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

// Stripe bounds both the product name shown at Checkout and every metadata
// value, and rejects the whole request when either is exceeded. A donation note
// is member-supplied free text that rides into both, so an over-long note would
// fail the checkout outright rather than degrading. Cap the provider-bound copy
// here, at the one place everything crossing to Stripe passes through; the local
// ledger keeps the member's full text, since only the outbound copy is bounded.
const PRODUCT_NAME_MAX_CHARS = 250;
const METADATA_VALUE_MAX_BYTES = 500;
const HOUR_MS = 3_600_000;
/**
 * The payment methods a checkout may offer.
 *
 * Pinned rather than left to the provider's dashboard, which would otherwise
 * decide it. This platform fulfils on the settlement event for the payment
 * intent and has no handling for a method that settles days after the buyer
 * finishes the checkout: such a payment would sit pending forever, with
 * reconciliation agreeing because both sides read the same unsettled status.
 * `card` also carries the wallet methods that ride on a card, which is what the
 * receipts, the member's payment history, and the failed-renewal notice all
 * already assume they are describing.
 */
const CHECKOUT_PAYMENT_METHOD_TYPES = ['card'] as const;

/** Reads the platform's own correlation key out of a provider object's
 *  metadata. Present on every intent this platform originated (stamped at
 *  checkout-session creation) and absent on everything else, which is what
 *  makes it the "is this ours" discriminator for both the webhook handlers and
 *  the reconciliation reverse pass. Tolerates a missing or oddly-typed
 *  metadata bag rather than throwing: this runs against provider payloads. */
function platformPaymentIdFrom(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const value = (metadata as Record<string, unknown>).paymentId;
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The id of a provider reference that may arrive either as a bare id string or
 *  as an expanded object, which is how every Stripe relation is shaped. */
function stripeIdOrNull(ref: string | { id: string } | null | undefined): string | null {
  if (typeof ref === 'string') return ref;
  return ref?.id ?? null;
}

/** Caps a Checkout product name, never splitting a surrogate pair: half of an
 *  astral character is not a character, and would reach Stripe as a
 *  replacement glyph. */
function truncateProductName(name: string): string {
  if (name.length <= PRODUCT_NAME_MAX_CHARS) return name;
  return Array.from(name).slice(0, PRODUCT_NAME_MAX_CHARS).join('');
}

/** Caps each metadata value at the provider's byte limit. The limit is bytes
 *  and the text is UTF-8, so a value well under the limit in characters can be
 *  well over it in bytes; counting code points as they are appended keeps a
 *  multi-byte character whole instead of cutting one in half. */
function truncateMetadataValues(
  metadata: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (Buffer.byteLength(value, 'utf8') <= METADATA_VALUE_MAX_BYTES) {
      out[key] = value;
      continue;
    }
    let kept = '';
    let bytes = 0;
    for (const char of value) {
      const size = Buffer.byteLength(char, 'utf8');
      if (bytes + size > METADATA_VALUE_MAX_BYTES) break;
      kept += char;
      bytes += size;
    }
    out[key] = kept;
  }
  return out;
}

/**
 * Fallback stub webhook signing secret. Permanent test infrastructure,
 * co-located with the stub adapter that uses it (never in the
 * delete-at-cutover dev-bootstrap subtree). The stub signs the events it
 * synthesizes with the resolved secret and the same verifier production runs
 * validates them against it, so the signature path is exercised by every test.
 *
 * Each deployment supplies its own generated value; the committed constant is
 * for development and test. A deployment whose stub endpoint is reachable
 * supplies it through `config.stripeWebhookSecretStub`, and this constant
 * covers only development and test. It ships in the production image but is
 * refused at boot (env.ts rejects a whsec_stub-prefixed STRIPE_WEBHOOK_SECRET
 * in production), not excluded from it.
 */
export const STUB_WEBHOOK_SECRET = 'whsec_stub_0000000000000000000000000000';

/** Maps a verified Stripe SDK event onto the internal StripeWebhookEvent shape. */
function mapStripeEvent(event: ReturnType<typeof verifyStripeWebhook>): StripeWebhookEvent {
  return {
    id: event.id,
    type: event.type,
    createdAt: new Date(event.created * 1000).toISOString(),
    // Compared against true rather than coerced, so a synthetic stub event that
    // omits the field entirely lands on false. That is the right answer for the
    // stub without special-casing it: nothing it produces is real money.
    livemode: event.livemode === true,
    data: event.data as unknown as Record<string, unknown>,
  };
}

/**
 * Builds the synthetic event for a stub session in Stripe SDK shape
 * (`created` as Unix-epoch seconds, payload under `data.object`) so it
 * round-trips through the real verifier and maps back via mapStripeEvent.
 */
function buildStubEventObject(
  session: StubSessionRecord,
  eventId: string,
  created: number,
  checkoutOpts: StubCheckoutEventOpts = {},
): Record<string, unknown> {
  // The caller's own metadata rides along, because the real Stripe mirrors
  // subscription_data.metadata onto the Subscription and the webhook handlers
  // read their correlation keys from there. Nothing else is added: a key the
  // platform never sets is a key the provider will never send, and a stub that
  // invents one lets a handler come to depend on something that does not exist
  // in production.
  const meta = {
    ...session.metadata,
    paymentId: session.paymentId,
  };

  if (session.paymentType === 'subscription') {
    if (session.outcome === 'success') {
      return {
        id: eventId,
        type: 'customer.subscription.created',
        created,
        data: {
          object: {
            id: session.stripeSubscriptionId,
            customer: session.stripeCustomerId,
            status: 'active',
            metadata: meta,
          },
        },
      };
    }
    // A recurring checkout that was never paid, whether the member walked away
    // or their card was declined, ends by expiring; no subscription is deleted,
    // because the provider never created one. Only the expiry carries the
    // checkout session, which is what the handler matches an unresolved local
    // row on.
    return {
      id: eventId,
      type: 'checkout.session.expired',
      created,
      data: { object: { id: session.sessionId, metadata: meta } },
    };
  }

  const paymentIntentId = session.paymentIntentId!;
  if (session.outcome === 'success') {
    return {
      id: eventId,
      type: 'payment_intent.succeeded',
      created,
      data: {
        object: {
          id: paymentIntentId,
          ...(checkoutOpts.omitSettledAmount
            ? {}
            : {
                amount: checkoutOpts.settledAmountCents ?? session.amountCents,
                amount_received: checkoutOpts.settledAmountCents ?? session.amountCents,
                currency: (checkoutOpts.settledCurrency ?? session.currency).toLowerCase(),
              }),
          ...(checkoutOpts.presentment
            ? {
                presentment_details: {
                  presentment_amount: checkoutOpts.presentment.amount,
                  presentment_currency: checkoutOpts.presentment.currency.toLowerCase(),
                },
              }
            : {}),
          metadata: meta,
        },
      },
    };
  }
  if (session.outcome === 'failure') {
    return {
      id: eventId,
      type: 'payment_intent.payment_failed',
      created,
      data: { object: { id: paymentIntentId, metadata: meta } },
    };
  }
  // cancel: synthesise checkout.session.expired so the webhook handler
  // can transition payments.status pending -> canceled.
  return {
    id: eventId,
    type: 'checkout.session.expired',
    created,
    data: {
      object: { id: session.sessionId, payment_intent: paymentIntentId, metadata: meta },
    },
  };
}

/** Synthesises a post-setup subscription lifecycle event for a subscription
 *  session: the annual invoice charges Stripe sends over the following years,
 *  a Dashboard-side change, or the final cancellation. */
function buildStubSubscriptionEventObject(
  session: StubSessionRecord,
  kind: StubSubscriptionEventKind,
  eventId: string,
  created: number,
  opts: StubSubscriptionEventOpts,
): Record<string, unknown> {
  // Composed exactly as the checkout-completion event composes it, and for the
  // same reason: only the caller's own metadata plus the correlation key the
  // platform actually sets.
  const meta = {
    ...session.metadata,
    paymentId: session.paymentId,
  };
  const amountCents = opts.amountCents ?? session.amountCents;

  if (kind === 'invoice_payment_paid') {
    // One payment against one invoice, as the provider reports it. It names the
    // invoice by id only and carries no subscription linkage or metadata, so a
    // test pairing it with an invoice event states the same invoiceId on both.
    return {
      id: eventId,
      type: 'invoice_payment.paid',
      created,
      data: {
        object: {
          id: newStubId('inpay_stub'),
          object: 'invoice_payment',
          amount_paid: amountCents,
          amount_requested: amountCents,
          created,
          currency: session.currency.toLowerCase(),
          invoice: opts.invoiceId ?? newStubId('in_stub'),
          is_default: true,
          livemode: false,
          payment: {
            type: 'payment_intent',
            payment_intent: opts.paymentIntentId ?? newStubId('pi_stub'),
          },
          status: 'paid',
          status_transitions: { canceled_at: null, paid_at: created },
        },
      },
    };
  }

  if (kind === 'invoice_succeeded' || kind === 'invoice_paid' || kind === 'invoice_failed') {
    const settled = kind !== 'invoice_failed';
    return {
      id: eventId,
      type: kind === 'invoice_succeeded'
        ? 'invoice.payment_succeeded'
        : kind === 'invoice_paid'
          ? 'invoice.paid'
          : 'invoice.payment_failed',
      created,
      data: {
        object: {
          id: opts.invoiceId ?? newStubId('in_stub'),
          // The subscription linkage lives on the invoice's parent, matching the
          // API version this project pins. The old top-level `subscription`
          // field is deliberately NOT emitted: a stub that keeps sending the
          // retired shape would let a handler that reads only the retired shape
          // keep passing its tests while failing against real Stripe.
          parent: {
            type: 'subscription_details',
            subscription_details: {
              subscription: session.stripeSubscriptionId,
              // The subscription's own metadata, which is where the provider
              // surfaces it on an invoice. This is what lets a handler tell an
              // invoice raised against one of this platform's subscriptions
              // from one raised against a subscription created directly in the
              // provider's console.
              metadata: meta,
            },
          },
          billing_reason: opts.billingReason ?? 'subscription_cycle',
          customer: session.stripeCustomerId,
          amount_paid: settled ? amountCents : 0,
          currency: session.currency.toLowerCase(),
          // NO payments list. The provider returns an invoice's payments only
          // when the request expands them, and a webhook payload is never
          // expanded, so no invoice event carries the intent that settled it.
          // A stub that emitted the list let the handlers read the intent from
          // here and pass every test while every real renewal was booked
          // without one; the intent comes from the invoice_payment_paid kind.
          // NO invoice-level metadata. The provider does not copy a
          // subscription's metadata onto its invoices, so emitting it here would
          // be the stub inventing a field production never sends — and a handler
          // reading it would pass every test and find nothing in production. The
          // handlers read the parent above; their invoice-level read is a
          // fallback for an account pinned to an older API version, and it stays
          // unexercised by the stub on purpose.
        },
      },
    };
  }

  if (kind === 'updated') {
    return {
      id: eventId,
      type: 'customer.subscription.updated',
      created,
      data: {
        object: {
          id: session.stripeSubscriptionId,
          customer: session.stripeCustomerId,
          status: opts.status ?? 'active',
          // Both emitted whatever their value, because real Stripe does. A stub
          // that omitted them let a handler which never read them keep passing
          // its tests while the dashboard's pause and un-cancel went unmirrored.
          cancel_at_period_end: opts.cancelAtPeriodEnd ?? false,
          pause_collection: opts.collectionPaused ? { behavior: 'void' } : null,
          items: { data: [{ price: { unit_amount: amountCents } }] },
          metadata: meta,
        },
      },
    };
  }

  return {
    id: eventId,
    type: 'customer.subscription.deleted',
    created,
    data: {
      object: {
        id: session.stripeSubscriptionId,
        customer: session.stripeCustomerId,
        status: 'canceled',
        cancellation_details: { reason: opts.cancellationReason ?? null },
        metadata: meta,
      },
    },
  };
}

/** Synthesises the refund event for a completed one-time checkout. The charge
 *  carries the amounts the handler classifies on, and can be built without them
 *  (or without its payment-intent reference) so the ambiguous payloads real
 *  Stripe can send are exercised against the real dispatcher. */
function buildStubRefundEventObject(
  session: StubSessionRecord,
  eventId: string,
  created: number,
  opts: StubRefundEventOpts,
): Record<string, unknown> {
  const amountCents = opts.amountCents ?? session.amountCents;
  const refunded = opts.refundedAmountCents ?? amountCents;
  return {
    id: eventId,
    type: 'charge.refunded',
    created,
    data: {
      object: {
        id: newStubId('ch_stub'),
        ...(opts.omitPaymentIntent
          ? {}
          : { payment_intent: opts.paymentIntentId ?? session.paymentIntentId }),
        ...(opts.omitAmounts ? {} : { amount: amountCents, amount_refunded: refunded }),
        currency: session.currency.toLowerCase(),
        metadata: { ...session.metadata, paymentId: session.paymentId },
      },
    },
  };
}

/** Synthesises a dispute or payout event. These belong to the Stripe account
 *  rather than to any one checkout, so they are built from options alone. */
function buildStubAccountEventObject(
  kind: StubAccountEventKind,
  eventId: string,
  created: number,
  opts: StubAccountEventOpts,
): Record<string, unknown> {
  const currency = (opts.currency ?? 'USD').toLowerCase();
  const amountCents = opts.amountCents ?? 1000;

  if (kind === 'payout_failed') {
    return {
      id: eventId,
      type: 'payout.failed',
      created,
      data: {
        object: {
          id: opts.objectId ?? newStubId('po_stub'),
          amount: amountCents,
          currency,
          status: 'failed',
          failure_code: opts.reason ?? 'account_closed',
          failure_message: 'The bank account has been closed.',
        },
      },
    };
  }

  if (kind === 'refund_failed' || kind === 'refund_updated') {
    // The provider's Refund object: a failed refund carries a failure reason;
    // an update carries whatever status the refund reached.
    const status =
      kind === 'refund_failed' ? 'failed' : (opts.refundStatus ?? 'succeeded');
    return {
      id: eventId,
      type: kind === 'refund_failed' ? 'refund.failed' : 'refund.updated',
      created,
      data: {
        object: {
          id: opts.objectId ?? newStubId('re_stub'),
          amount: amountCents,
          currency,
          charge: opts.chargeId ?? newStubId('ch_stub'),
          payment_intent: opts.paymentIntentId ?? null,
          status,
          ...(status === 'failed'
            ? { failure_reason: opts.reason ?? 'expired_or_canceled_card' }
            : {}),
        },
      },
    };
  }

  const DISPUTE_TYPES: Record<string, string> = {
    dispute_created: 'charge.dispute.created',
    dispute_updated: 'charge.dispute.updated',
    dispute_closed: 'charge.dispute.closed',
    dispute_funds_withdrawn: 'charge.dispute.funds_withdrawn',
    dispute_funds_reinstated: 'charge.dispute.funds_reinstated',
  };
  const DISPUTE_STATUSES: Record<string, string> = {
    dispute_created: 'needs_response',
    dispute_updated: 'under_review',
    dispute_closed: 'lost',
    dispute_funds_withdrawn: 'needs_response',
    dispute_funds_reinstated: 'won',
  };
  return {
    id: eventId,
    type: DISPUTE_TYPES[kind],
    created,
    data: {
      object: {
        id: opts.objectId ?? newStubId('dp_stub'),
        amount: amountCents,
        currency,
        charge: opts.chargeId ?? newStubId('ch_stub'),
        payment_intent: opts.paymentIntentId ?? null,
        reason: opts.reason ?? 'fraudulent',
        status: DISPUTE_STATUSES[kind],
      },
    },
  };
}

/**
 * The stub's provider records live in one store every process reads, because
 * the provider they stand for is one ledger shared by the web process, the
 * worker and the testkit (see `stubPaymentLedgerStore.ts`). `ledgerDir` names
 * that store's directory; without it the records live in this instance's
 * memory, which is what a test file wants. The test controls below (the next
 * outcome, the next delete failure, the next subscription read failure, the
 * reported mode) are a test's instruments, not provider state, so they stay
 * with the instance.
 */
export function createStubPaymentAdapter(
  opts: { ledgerDir?: string | null } = {},
): StubPaymentAdapter {
  // Resolved once so every signature this adapter produces and every one it
  // verifies use the same secret; a deployment that supplies its own value
  // stops accepting anything signed with the committed constant.
  const stubSecret = config.stripeWebhookSecretStub ?? STUB_WEBHOOK_SECRET;
  const store = opts.ledgerDir ? createDirectoryLedgerStore(opts.ledgerDir) : createMemoryLedgerStore();
  const sessions = store.table<StubSessionRecord>('sessions');
  const sessionsView = tableAsReadonlyMap(sessions);
  const ledgerIntents = store.table<StripePaymentIntentSummary>('intents');
  const ledgerSubscriptions = store.table<StripeSubscriptionSummary>('subscriptions');
  // Subscriptions attached to a simulated test clock. Provider state, so it
  // lives in the shared store beside the subscriptions themselves.
  const testClockSubscriptions = store.table<true>('test_clock_subscriptions');
  const ledgerInvoices = store.table<StripeInvoiceSummary>('invoices');
  const ledgerRefunds = store.table<StripeRefundSummary>('refunds');
  // Sessions a buyer walked away from and the caller closed, or that expired.
  const closedSessions = store.table<true>('closed_sessions');
  // Sessions the buyer paid. The provider holds them complete from that moment,
  // whether or not its webhook has been delivered yet.
  const completedSessions = store.table<true>('completed_sessions');
  const deletedCustomers = store.table<true>('deleted_customers');
  let nextCustomerDeleteError: Error | null = null;
  let nextSubscriptionRetrieveError: Error | null = null;
  let nextOutcome: StubOutcome = 'success';
  let reportedMode: 'live' | 'test' | 'unknown' = 'test';

  function inWindow(createdAt: string, window: LedgerWindow): boolean {
    return createdAt >= window.createdAfter && createdAt < window.createdBefore;
  }

  /** Mirrors a synthesized event into the simulated provider ledger, so the
   *  provider's records and the events it sent agree, exactly as they would at
   *  the real Stripe. */
  function reflectEventIntoLedger(event: Record<string, unknown>): void {
    const type = event.type as string;
    const createdAt = new Date((event.created as number) * 1000).toISOString();
    const obj = (event.data as { object: Record<string, unknown> }).object;
    const id = obj.id as string;

    if (type === 'payment_intent.succeeded' || type === 'payment_intent.payment_failed') {
      ledgerIntents.set(id, {
        id,
        amountCents: typeof obj.amount === 'number' ? obj.amount : 0,
        currency: typeof obj.currency === 'string' ? obj.currency.toUpperCase() : 'USD',
        status: type === 'payment_intent.succeeded' ? 'succeeded' : 'requires_payment_method',
        createdAt,
        platformPaymentId: platformPaymentIdFrom(obj.metadata),
        customerId: typeof obj.customer === 'string' ? obj.customer : null,
      });
      return;
    }
    if (type.startsWith('customer.subscription.')) {
      ledgerSubscriptions.set(id, {
        id,
        customerId: typeof obj.customer === 'string' ? obj.customer : null,
        status: typeof obj.status === 'string' ? obj.status : 'active',
        amountCents: subscriptionAmountFrom(obj),
        currency: 'USD',
        // A subscription is created once; a later lifecycle event moves its
        // status, never its creation time.
        createdAt: ledgerSubscriptions.get(id)?.createdAt
          ?? (typeof obj.created === 'number' ? new Date(obj.created * 1000).toISOString() : createdAt),
      });
      return;
    }
    if (
      type === 'invoice.payment_succeeded'
      || type === 'invoice.paid'
      || type === 'invoice.payment_failed'
    ) {
      const parent = obj.parent as
        | { subscription_details?: { subscription?: unknown } }
        | undefined;
      const linkedSubscription = parent?.subscription_details?.subscription;
      ledgerInvoices.set(id, {
        id,
        subscriptionId: typeof linkedSubscription === 'string' ? linkedSubscription : null,
        amountPaidCents: typeof obj.amount_paid === 'number' ? obj.amount_paid : 0,
        currency: typeof obj.currency === 'string' ? obj.currency.toUpperCase() : 'USD',
        status: type === 'invoice.payment_failed' ? 'open' : 'paid',
        createdAt,
      });
    }
  }

  function subscriptionAmountFrom(obj: Record<string, unknown>): number | null {
    const items = obj.items as { data?: Array<{ price?: { unit_amount?: unknown } }> } | undefined;
    const raw = items?.data?.[0]?.price?.unit_amount;
    if (typeof raw === 'number') return raw;
    const meta = obj.metadata as Record<string, unknown> | undefined;
    const fromMeta = Number(meta?.amountCents);
    return Number.isInteger(fromMeta) && fromMeta > 0 ? fromMeta : null;
  }

  function recordOneTime(opts: OneTimeCheckoutOpts): CheckoutSessionResult {
    const sessionId = newStubId('cs_stub');
    const paymentIntentId = newStubId('pi_stub');
    sessions.set(sessionId, {
      sessionId,
      paymentIntentId,
      paymentType: opts.paymentType,
      memberId: opts.memberId,
      paymentId: opts.paymentId,
      amountCents: opts.amountCents,
      currency: opts.currency,
      successUrl: opts.successUrl,
      cancelUrl: opts.cancelUrl,
      metadata: truncateMetadataValues({ ...(opts.metadata ?? {}) }),
      outcome: nextOutcome,
      stripeSubscriptionId: null,
      stripeCustomerId: opts.stripeCustomerId ?? null,
    });
    nextOutcome = 'success';
    return {
      sessionId,
      paymentIntentId,
      redirectUrl: `/payments/checkout/${sessionId}`,
      livemode: false,
    };
  }

  function recordSubscription(opts: SubscriptionCheckoutOpts): CheckoutSessionResult {
    const sessionId = newStubId('cs_stub');
    sessions.set(sessionId, {
      sessionId,
      paymentIntentId: null,
      paymentType: 'subscription',
      memberId: opts.memberId,
      paymentId: opts.paymentId,
      amountCents: opts.amountCents,
      currency: opts.currency,
      successUrl: opts.successUrl,
      cancelUrl: opts.cancelUrl,
      // Composed exactly as the live adapter composes it, comment included and
      // capped the same way. A stub that assembles metadata differently from
      // the real client lets a handler pass its tests while reading a key
      // production never sends, or a value production would have truncated.
      metadata: truncateMetadataValues({
        ...(opts.metadata ?? {}),
        ...(opts.comment !== null ? { comment: opts.comment } : {}),
      }),
      outcome: nextOutcome,
      stripeSubscriptionId: newStubId('sub_stub'),
      // As at the provider, a given customer is reused and one is created only
      // when the checkout names none.
      stripeCustomerId: opts.stripeCustomerId ?? newStubId('cus_stub'),
    });
    nextOutcome = 'success';
    return {
      sessionId,
      paymentIntentId: null,
      redirectUrl: `/payments/checkout/${sessionId}`,
      livemode: false,
    };
  }

  return {
    get sessions() {
      return sessionsView;
    },
    setNextOutcome(outcome) {
      nextOutcome = outcome;
    },
    overrideSessionOutcome(sessionId, outcome) {
      const s = sessions.get(sessionId);
      if (s) sessions.set(sessionId, { ...s, outcome });
    },
    clear() {
      sessions.clear();
      ledgerIntents.clear();
      ledgerSubscriptions.clear();
      testClockSubscriptions.clear();
      ledgerInvoices.clear();
      ledgerRefunds.clear();
      closedSessions.clear();
      completedSessions.clear();
      deletedCustomers.clear();
      nextCustomerDeleteError = null;
      nextSubscriptionRetrieveError = null;
      nextOutcome = 'success';
      reportedMode = 'test';
    },
    setLedgerPaymentIntent(summary) {
      ledgerIntents.set(summary.id, { customerId: null, ...summary });
    },
    removeLedgerPaymentIntent(id) {
      ledgerIntents.delete(id);
    },
    setLedgerSubscription(summary, opts = {}) {
      ledgerSubscriptions.set(summary.id, {
        ...summary,
        createdAt: summary.createdAt ?? STUB_LEDGER_LONG_AGO,
      });
      if (opts.onTestClock) testClockSubscriptions.set(summary.id, true);
      else testClockSubscriptions.delete(summary.id);
    },
    removeLedgerSubscription(id) {
      ledgerSubscriptions.delete(id);
      testClockSubscriptions.delete(id);
    },
    setLedgerInvoice(summary) {
      ledgerInvoices.set(summary.id, summary);
    },
    removeLedgerInvoice(id) {
      ledgerInvoices.delete(id);
    },
    setLedgerRefund(summary) {
      ledgerRefunds.set(summary.id, summary);
    },
    removeLedgerRefund(id) {
      ledgerRefunds.delete(id);
    },
    async listPaymentIntents(window) {
      return ledgerIntents.values().filter((i) => inWindow(i.createdAt, window));
    },
    async listSubscriptions() {
      // As at the provider, a subscription on a test clock is left out of the
      // unfiltered list.
      return ledgerSubscriptions.values().filter((s) => !testClockSubscriptions.has(s.id));
    },
    async retrieveSubscription(stripeSubscriptionId) {
      if (nextSubscriptionRetrieveError) {
        const err = nextSubscriptionRetrieveError;
        nextSubscriptionRetrieveError = null;
        throw err;
      }
      return ledgerSubscriptions.get(stripeSubscriptionId) ?? null;
    },
    async listInvoices(window) {
      return ledgerInvoices.values().filter((i) => inWindow(i.createdAt, window));
    },
    async listRefunds(window) {
      return ledgerRefunds.values().filter((r) => inWindow(r.createdAt, window));
    },
    async createCheckoutSession(opts) {
      return recordOneTime(opts);
    },
    async createSubscriptionCheckoutSession(opts) {
      return recordSubscription(opts);
    },
    // The stub never holds a live credential and never moves real money, so it
    // reports test mode outright rather than pretending not to know. A test
    // that needs the reconciliation to behave as it would under a live key, or
    // under a credential that could not be read, sets the reported mode.
    loadedCredentialMode() {
      return reportedMode;
    },
    async resolveCredentialMode() {
      return reportedMode;
    },
    setLoadedCredentialModeForTests(mode) {
      reportedMode = mode;
    },
    constructWebhookEvent(rawBody, signature) {
      const event = verifyStripeWebhook(rawBody, signature, stubSecret);
      return mapStripeEvent(event);
    },
    buildSignedStubWebhookEvent(sessionId, opts = {}) {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error(`Stub adapter: unknown session ${sessionId}`);
      }
      const eventId = newStubId('evt_stub');
      const created = Math.floor(Date.now() / 1000);
      const event = buildStubEventObject(session, eventId, created, opts);
      reflectEventIntoLedger(event);
      // The event is what the provider sends once the session has ended, so
      // building it ends the session at the simulated provider, before (and
      // whether or not) the webhook is delivered: paid on success, expired on
      // a walk-away. A declined one-time payment leaves the session open, as it
      // does at the provider, so the buyer can try another card. A declined
      // recurring checkout is reported by its expiry, so it is expired here too.
      const expired = session.outcome === 'cancel'
        || (session.outcome === 'failure' && session.paymentType === 'subscription');
      if (session.outcome === 'success') completedSessions.set(sessionId, true);
      if (expired) closedSessions.set(sessionId, true);
      const rawBody = JSON.stringify(event);
      const signature = signStripeWebhook(rawBody, stubSecret);
      return { rawBody, signature };
    },
    buildSignedStubSubscriptionEvent(sessionId, kind, opts = {}) {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error(`Stub adapter: unknown session ${sessionId}`);
      }
      if (session.paymentType !== 'subscription') {
        throw new Error(`Stub adapter: session ${sessionId} is not a subscription session`);
      }
      const eventId = newStubId('evt_stub');
      const created = opts.createdSeconds ?? Math.floor(Date.now() / 1000);
      const event = buildStubSubscriptionEventObject(session, kind, eventId, created, opts);
      reflectEventIntoLedger(event);
      const rawBody = JSON.stringify(event);
      const signature = signStripeWebhook(rawBody, stubSecret);
      return { rawBody, signature };
    },
    buildSignedStubRefundEvent(sessionId, opts = {}) {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error(`Stub adapter: unknown session ${sessionId}`);
      }
      const eventId = newStubId('evt_stub');
      const created = Math.floor(Date.now() / 1000);
      const event = buildStubRefundEventObject(session, eventId, created, opts);
      // Deliberately not reflected into the ledger: a refunded payment intent
      // keeps reading succeeded at Stripe, and the simulated ledger has to agree
      // or reconciliation would compare against a state the provider never shows.
      const rawBody = JSON.stringify(event);
      const signature = signStripeWebhook(rawBody, stubSecret);
      return { rawBody, signature };
    },
    buildSignedStubAccountEvent(kind, opts = {}) {
      const eventId = newStubId('evt_stub');
      const created = Math.floor(Date.now() / 1000);
      const event = buildStubAccountEventObject(kind, eventId, created, opts);
      const rawBody = JSON.stringify(event);
      const signature = signStripeWebhook(rawBody, stubSecret);
      return { rawBody, signature };
    },
    async cancelSubscriptionAtPeriodEnd(stripeSubscriptionId) {
      // Refuses a subscription the simulated ledger holds as ended, as the
      // provider refuses one; anything else, including a subscription the
      // simulation never held, is accepted without effect.
      const held = ledgerSubscriptions.get(stripeSubscriptionId);
      if (held && ENDED_SUBSCRIPTION_STATUSES.has(held.status)) {
        throw new SubscriptionAlreadyEndedError(stripeSubscriptionId);
      }
    },
    async cancelSubscriptionNow(stripeSubscriptionId) {
      // The same refusal, and the simulated ledger then holds the subscription
      // ended, as the provider does the moment it answers.
      const held = ledgerSubscriptions.get(stripeSubscriptionId);
      if (held && ENDED_SUBSCRIPTION_STATUSES.has(held.status)) {
        throw new SubscriptionAlreadyEndedError(stripeSubscriptionId);
      }
      if (held) ledgerSubscriptions.set(stripeSubscriptionId, { ...held, status: 'canceled' });
    },
    isSessionClosed(sessionId) {
      return closedSessions.has(sessionId);
    },
    async deleteCustomer(stripeCustomerId) {
      if (nextCustomerDeleteError) {
        const err = nextCustomerDeleteError;
        nextCustomerDeleteError = null;
        throw err;
      }
      // A repeat answers as the provider does for a customer it no longer holds.
      if (deletedCustomers.has(stripeCustomerId)) return { status: 'already_gone' as const };
      deletedCustomers.set(stripeCustomerId, true);
      return { status: 'deleted' as const };
    },
    isCustomerDeleted(stripeCustomerId) {
      return deletedCustomers.has(stripeCustomerId);
    },
    failNextCustomerDelete(err) {
      nextCustomerDeleteError = err;
    },
    failNextSubscriptionRetrieve(err) {
      nextSubscriptionRetrieveError = err;
    },
    async openCheckoutUrl(sessionId) {
      // Mirrors the provider: only a session neither paid nor closed can still
      // be completed.
      return sessions.has(sessionId) && !closedSessions.has(sessionId) && !completedSessions.has(sessionId)
        ? `/payments/checkout/${sessionId}`
        : null;
    },
    async closeCheckoutSession(sessionId) {
      // Mirrors the provider: a paid session stands and reports not expired,
      // as does one the simulation never held; any other session is closed
      // here, and closing one already closed reports it closed.
      if (!sessions.has(sessionId) || completedSessions.has(sessionId)) return false;
      closedSessions.set(sessionId, true);
      return true;
    },
  };
}

// ── Live adapter (Stripe SDK) ─────────────────────────────────────────────────

/**
 * The Stripe API version every payload shape in this codebase is written
 * against, pinned explicitly rather than inherited from whatever the SDK
 * happens to ship.
 *
 * Object shapes move between versions: the subscription linkage on an invoice
 * moved to the invoice's parent, and the invoice's payment-intent and charge
 * fields were removed outright, when invoices gained multiple partial payments.
 * Inheriting the version silently means an unrelated dependency bump can reshape
 * webhook payloads under working code. `tests/unit/stripe-payload-shape.test.ts`
 * asserts the installed SDK still pins this same version, so a bump fails the
 * suite and forces the shapes to be re-read rather than discovering it in
 * production.
 *
 * The webhook endpoint's own API version is configured at Stripe and must be
 * kept equal to this.
 *
 * A Stripe account offers only versions from around its own creation date, so a
 * newly created account will not accept a pin older than itself and the version
 * has to move forward to meet it rather than the endpoint moving back. When it
 * does, the package upgrade leads and this constant follows in the same change,
 * because the SDK pins its own version and the payload-shape test asserts the
 * two agree. The activation script carries the same string so the endpoint
 * requirements it prints cannot drift from what the adapter speaks.
 */
export const STRIPE_API_VERSION = '2026-07-29.dahlia';

/**
 * Options every Stripe client is built with.
 *
 * Without a limit the SDK waits 80 seconds per attempt and retries twice, so a
 * silent Stripe holds a member's checkout request long after the reverse proxy
 * in front of the app has given up on it at 30 seconds. Each attempt is bounded
 * at 10 seconds with one retry, so the worst case ends inside that window. The
 * SDK sends the same idempotency key on its retry, so a retried create cannot
 * charge twice.
 */
export const STRIPE_CLIENT_OPTIONS = {
  apiVersion: STRIPE_API_VERSION,
  timeout: 10_000,
  maxNetworkRetries: 1,
} as const;

const STRIPE_SECRET_KEY_NAME = 'stripe_secret_key';

type AppEnvironment = 'staging' | 'production' | 'development' | undefined;

/**
 * Refuses a Stripe key whose mode disagrees with the deployment environment.
 *
 * Both directions are mistakes, and both are quiet ones. A live key outside
 * production means a rehearsal charges real cards. A test key in production
 * means donations appear to succeed while no money is ever collected, which
 * looks healthy from every dashboard the platform has.
 *
 * One deliberate exception: pre-cutover production runs its Stripe test-mode
 * exercise before real members arrive, so a test key is tolerated in
 * production exactly while the production-live marker reads pre-live
 * (productionPreLive=true, established by the caller from the SSM marker).
 * The default is false, so every path that does not prove pre-live keeps the
 * strict refusal. From the go-live flip onward test keys are refused
 * permanently.
 *
 * FOOTBAG_ENV is the discriminator, never NODE_ENV. That follows the standing
 * rule that security posture is not derived from NODE_ENV, and it matters here
 * concretely: non-production deployments pin NODE_ENV=production for hardening
 * parity, so a guard keyed on it would read staging as production and pass a
 * live key straight through. The config layer's SES guard makes the same
 * distinction to keep real email out of non-production.
 *
 * Restricted keys (`rk_`) are checked alongside secret keys (`sk_`), since
 * least-privilege restricted keys are the better credential for this service and
 * a guard that only knew `sk_` would silently stop covering it.
 */
export function assertKeyMatchesEnvironment(
  apiKey: string,
  env: AppEnvironment = config.footbagEnv,
  productionPreLive = false,
): void {
  const isLiveKey = apiKey.startsWith('sk_live_') || apiKey.startsWith('rk_live_');
  const isTestKey = apiKey.startsWith('sk_test_') || apiKey.startsWith('rk_test_');

  if (isLiveKey && env !== 'production') {
    throw new Error(
      `A live-mode Stripe key was supplied to FOOTBAG_ENV=${env ?? 'unset'}. `
        + 'Only production may hold a live key; every other environment uses a test-mode key. '
        + 'Replace the value in this environment\'s stripe_secret_key parameter with a test key.',
    );
  }
  if (isTestKey && env === 'production' && !productionPreLive) {
    throw new Error(
      'A test-mode Stripe key was supplied to FOOTBAG_ENV=production. Donations would appear '
        + 'to succeed while collecting no money. A test key is tolerated only while the '
        + 'production-live marker reads pre-live (the pre-cutover test-mode exercise); '
        + 'otherwise replace the value in the production stripe_secret_key parameter with '
        + 'the live key.',
    );
  }
}
const TODO_PLACEHOLDER_PREFIX = 'TODO-';

// Narrow structural view of the Stripe client so tests can inject a fake
// call path without mocking the SDK package itself. The default factory
// constructs the real SDK client, whose API is a superset of these shapes.
interface StripeCheckoutSessionLike {
  id: string;
  url: string | null;
  /** 'open' while the buyer can still complete it; 'complete' or 'expired' after. */
  status?: string | null;
  payment_intent?: string | { id: string } | null;
  /** The provider's own live/test flag, recorded on the payment row so an
   *  administrator can tell a rehearsal from real money. */
  livemode: boolean;
}

export interface StripeCheckoutSessionCreateParams {
  mode: 'payment' | 'subscription';
  client_reference_id: string;
  customer?: string;
  /** Pinned so the provider's dashboard cannot widen what a checkout offers to a
   *  method that settles days later, which this platform has no path for. */
  payment_method_types?: string[];
  /** Offers the buyer their local currency beside the dollar price. */
  adaptive_pricing?: { enabled: boolean };
  /** Unix seconds. Bounds how long an unfinished checkout holds its pending row,
   *  which for a membership is what blocks the member from buying again. */
  expires_at?: number;
  line_items: Array<{
    quantity: number;
    price_data: {
      currency: string;
      unit_amount: number;
      recurring?: { interval: 'year' };
      product_data: { name: string };
    };
  }>;
  success_url: string;
  cancel_url: string;
  metadata: Record<string, string>;
  payment_intent_data?: { metadata: Record<string, string> };
  subscription_data?: { metadata: Record<string, string> };
}

/** Stripe list responses are uniform: a page of objects plus a has_more flag,
 *  paged by passing the last id as starting_after. */
/** Per-request options. The idempotency key makes a retried create return the
 *  original result instead of producing a second checkout session or
 *  subscription. */
export interface StripeRequestOptions {
  idempotencyKey?: string;
}

export interface StripeListPage<T> {
  data: T[];
  has_more: boolean;
}

export interface StripeListParams {
  limit: number;
  starting_after?: string;
  created?: { gte: number; lt: number };
  /** Subscriptions only. The provider lists only those not yet ended unless
   *  asked for all of them. */
  status?: 'all';
}

export interface StripePaymentIntentLike {
  id: string;
  amount: number;
  currency: string;
  status: string;
  created: number;
  /** The metadata this platform stamped on the intent at checkout-session
   *  creation. `paymentId` is the correlation key; an intent carrying none is
   *  not ours. Deliberately NOT an `invoice` field: PaymentIntent carries no
   *  invoice linkage at the pinned API version, and declaring one here made a
   *  read that is always undefined type-check cleanly. */
  metadata?: Record<string, unknown> | null;
  /** The provider Customer the intent belongs to. Expanded or not, depending on
   *  the request, so both shapes are read. */
  customer?: string | { id: string } | null;
}

export interface StripeSubscriptionLike {
  id: string;
  customer?: string | { id: string } | null;
  status: string;
  created: number;
  items?: { data?: Array<{ price?: { unit_amount?: number | null; currency?: string } }> };
}

export interface StripeInvoiceLike {
  id: string;
  // The subscription an invoice belongs to hangs off its parent; an invoice can
  // also be parented by a quote or by nothing at all, so every level is optional.
  parent?: {
    subscription_details?: { subscription?: string | { id: string } | null } | null;
  } | null;
  amount_paid: number;
  currency: string;
  status: string;
  created: number;
}

/** A refund as the ledger list returns it. The provider declares `status` as
 *  nullable, so a refund whose status cannot be read is carried as unknown
 *  rather than assumed to have returned money. */
export interface StripeRefundLike {
  id: string;
  payment_intent?: string | { id: string } | null;
  amount: number;
  currency: string;
  status?: string | null;
  created: number;
}

export interface StripeClientLike {
  checkout: {
    sessions: {
      create(
        params: StripeCheckoutSessionCreateParams,
        options?: StripeRequestOptions,
      ): Promise<StripeCheckoutSessionLike>;
      retrieve(id: string): Promise<StripeCheckoutSessionLike>;
      expire(id: string): Promise<StripeCheckoutSessionLike>;
    };
  };
  subscriptions: {
    update(id: string, params: { cancel_at_period_end: boolean }): Promise<unknown>;
    cancel(id: string): Promise<unknown>;
    retrieve(id: string): Promise<StripeSubscriptionLike>;
    list(params: StripeListParams): Promise<StripeListPage<StripeSubscriptionLike>>;
  };
  paymentIntents: {
    list(params: StripeListParams): Promise<StripeListPage<StripePaymentIntentLike>>;
  };
  invoices: {
    list(params: StripeListParams): Promise<StripeListPage<StripeInvoiceLike>>;
  };
  refunds: {
    list(params: StripeListParams): Promise<StripeListPage<StripeRefundLike>>;
  };
  customers: {
    del(id: string): Promise<{ id: string; deleted: boolean }>;
  };
}

export interface LivePaymentAdapterDeps {
  secrets?: SecretsAdapter;
  secretKey?: string;
  stripeFactory?: (apiKey: string) => StripeClientLike;
}

export function createLivePaymentAdapter(deps: LivePaymentAdapterDeps = {}): PaymentAdapter {
  const secrets = deps.secrets ?? getSecretsAdapter();
  const secretKey = deps.secretKey ?? STRIPE_SECRET_KEY_NAME;
  const stripeFactory =
    deps.stripeFactory
    ?? ((apiKey: string) =>
      new Stripe(apiKey, { ...STRIPE_CLIENT_OPTIONS }) as unknown as StripeClientLike);

  // Lazy client: the API key lives in SSM (SecureString) and resolves on the
  // first payment operation, never at construction, so the app boots without
  // AWS reachability and a misconfigured key fails the first checkout loudly.
  //
  // A client built from a TEST-mode key expires after a short interval and
  // re-resolves the key: the go-live arming step swaps the SSM value from the
  // test key to the live key, and a permanently cached test client would keep
  // completing member checkouts against Stripe test mode - appearing to
  // succeed while collecting no money. The live-key path keeps the permanent
  // cache (zero extra secret reads per call); the forced service restart in
  // the arming runbook remains the belt to this suspenders.
  const TEST_MODE_CLIENT_TTL_MS = 60_000;
  let client: StripeClientLike | null = null;
  let clientIsTestMode = false;
  // Whether this process has ever built a client. The client is dropped on the
  // test-mode expiry and on an authentication failure, and a refresh that then
  // fails would otherwise report the mode as unknown at exactly the moment a
  // key swap is half-applied, letting a webhook of the other mode through
  // unchecked. The mode of the last key held stands until a new one is built.
  let modeKnown = false;
  let clientBuiltAtMs = 0;
  async function getClient(): Promise<StripeClientLike> {
    if (client) {
      if (!clientIsTestMode || Date.now() - clientBuiltAtMs < TEST_MODE_CLIENT_TTL_MS) {
        return client;
      }
      // Expire the test-mode client and drop the cached secret so the fresh
      // read sees a swapped key rather than the adapter's cached copy.
      client = null;
      secrets.invalidate(secretKey);
    }
    let apiKey: string;
    try {
      apiKey = await secrets.getRequired(secretKey);
    } catch (err) {
      if (err instanceof SecretNotConfiguredError) {
        throw new Error(
          `Stripe API key not configured. SSM parameter ".../secrets/${secretKey}" is missing. ` +
            `Operator: scripts/terraform-apply.sh --target production, which creates it; ` +
            `then scripts/activate-payments.sh --target production, which stores the key`,
        );
      }
      throw err;
    }
    if (apiKey.startsWith(TODO_PLACEHOLDER_PREFIX)) {
      // Drop the cached copy before throwing. The adapter caches a fetched
      // secret for the life of the process, so without this the operator does
      // exactly what the message says, and every later call still replays the
      // placeholder from cache until the service restarts. A fixable
      // misconfiguration becomes an outage the error message claims is already
      // fixed, which is the worst kind of instruction to give someone.
      secrets.invalidate(secretKey);
      throw new Error(
        `Stripe API key SSM parameter still has the bootstrap placeholder ('${apiKey}'). ` +
          `Operator: scripts/activate-payments.sh --target production`,
      );
    }
    // A test-mode key is tolerated in production only while the platform is
    // pre-live: the marker parameter must read exactly "false". Anything else
    // (a "true" marker, a missing parameter, an unreadable SSM) keeps the
    // strict refusal, so a read failure can never quietly admit a test key
    // into a live production. The normal live-key path never enters this
    // branch, so it costs no SSM read.
    let productionPreLive = false;
    if (
      config.footbagEnv === 'production'
      && (apiKey.startsWith('sk_test_') || apiKey.startsWith('rk_test_'))
    ) {
      try {
        // Trimmed compare: a hand-put parameter value carrying a stray
        // newline must not read as a different state.
        productionPreLive =
          (await secrets.getAbsolute('/footbag/production/app/production_live'))?.trim() === 'false';
      } catch {
        productionPreLive = false;
      }
    }
    // Same reasoning as the placeholder branch above: the refusal below tells
    // the operator to replace the parameter, and a cached copy would make that
    // instruction a lie until the next restart. Invalidated before the check so
    // it happens whether the check passes or throws.
    try {
      assertKeyMatchesEnvironment(apiKey, config.footbagEnv, productionPreLive);
    } catch (err) {
      secrets.invalidate(secretKey);
      throw err;
    }
    client = stripeFactory(apiKey);
    clientIsTestMode = apiKey.startsWith('sk_test_') || apiKey.startsWith('rk_test_');
    modeKnown = true;
    clientBuiltAtMs = Date.now();
    return client;
  }

  // A live-key client and the API key behind it are held for the life of the
  // process (a test-mode client expires on the TTL above), so a key revoked
  // at Stripe would keep being presented until someone restarts the service.
  // An authentication failure is Stripe telling us the held key is dead: drop
  // it and the client built from it, so the next call fetches whatever the
  // operator put in its place. The failed call still fails; recovery is the
  // following one.
  async function withClient<T>(run: (stripe: StripeClientLike) => Promise<T>): Promise<T> {
    const stripe = await getClient();
    try {
      return await run(stripe);
    } catch (err) {
      // A permission refusal counts too: a restricted key whose permissions
      // were narrowed at the provider is refused that way, and the remedy, a
      // replacement key in the parameter store, works only if this one is let go.
      if (
        err instanceof Stripe.errors.StripeAuthenticationError
        || err instanceof Stripe.errors.StripePermissionError
      ) {
        client = null;
        secrets.invalidate(secretKey);
      }
      throw err;
    }
  }

  /**
   * When a checkout session should stop being open, as a Unix timestamp.
   *
   * A session left to the provider's default lives a full day, and while it
   * lives the local row stays pending. For a membership that is not cosmetic:
   * one pending membership row per member is a database constraint, so a member
   * who changes their mind on the payment page cannot buy anything until the
   * session expires, and the message they get names an action they have no way
   * to take.
   *
   * Anchored to the top of the clock hour rather than to the moment of the call,
   * because this value travels under an idempotency key. The key exists so a
   * retried create returns the original session instead of opening a second one,
   * and the provider rejects a reused key whose request body has changed, which
   * a wall-clock expiry would change on every retry. Bucketing makes it stable
   * for every retry inside the same hour. The resulting lifetime is between one
   * and two hours: comfortably above the provider's thirty-minute floor, and far
   * below the day it would otherwise be.
   */
  function checkoutExpiresAt(now: Date): number {
    const topOfHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
    return Math.floor((topOfHour + 2 * HOUR_MS) / 1000);
  }

  function extractPaymentIntentId(session: StripeCheckoutSessionLike): string | null {
    // Stripe may defer PaymentIntent creation until the buyer submits
    // payment, so a fresh session can carry null here. The webhook handler
    // falls back to the paymentId stamped into the intent metadata below.
    if (typeof session.payment_intent === 'string') return session.payment_intent;
    return session.payment_intent?.id ?? null;
  }

  /** Runs one provider request, naming a provider that never answered it.
   *  Stripe's client raises the same error for a timeout and a lost connection. */
  async function answered<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (err) {
      if (err instanceof Stripe.errors.StripeConnectionError) {
        throw new PaymentProviderUnreachableError({ cause: err });
      }
      throw err;
    }
  }

  return {
    async createCheckoutSession(opts) {
      return withClient(async (stripe) => {
        const metadata = truncateMetadataValues({
          ...(opts.metadata ?? {}),
          paymentId: opts.paymentId,
          memberId: opts.memberId,
        });
        const session = await answered(stripe.checkout.sessions.create({
          mode: 'payment',
          client_reference_id: opts.paymentId,
          payment_method_types: [...CHECKOUT_PAYMENT_METHOD_TYPES],
          // Prices are in US dollars; the provider offers the buyer their local
          // currency beside them. Asked for here so it never depends on an
          // account setting.
          adaptive_pricing: { enabled: true },
          expires_at: checkoutExpiresAt(new Date()),
          ...(opts.stripeCustomerId ? { customer: opts.stripeCustomerId } : {}),
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: opts.currency.toLowerCase(),
                unit_amount: opts.amountCents,
                product_data: { name: truncateProductName(opts.descriptor) },
              },
            },
          ],
          success_url: opts.successUrl,
          cancel_url: opts.cancelUrl,
          metadata,
          // Mirrored onto the PaymentIntent so payment_intent.succeeded /
          // payment_failed events carry the correlation keys even when the
          // intent id was unknown at row-insert time.
          payment_intent_data: { metadata },
        }, {
          // Keyed on the platform-side payment id, which is minted before this
          // call and is stable across any retry of it, so a retried create returns
          // the original session instead of opening a second one. It is an
          // internal identifier and carries no personal data.
          idempotencyKey: `checkout:${opts.paymentId}`,
        }));
        if (!session.url) {
          throw new Error(`Stripe checkout session ${session.id} returned no redirect URL`);
        }
        return {
          sessionId: session.id,
          paymentIntentId: extractPaymentIntentId(session),
          redirectUrl: session.url,
          livemode: session.livemode,
        };
      });
    },

    async createSubscriptionCheckoutSession(opts) {
      return withClient(async (stripe) => {
        // The donation comment rides on the Stripe Subscription by design, so it
        // survives across every later billing cycle. It is carried once, under
        // `comment`; the caller does not add a second copy under another key.
        const metadata = truncateMetadataValues({
          ...(opts.metadata ?? {}),
          paymentId: opts.paymentId,
          memberId: opts.memberId,
          ...(opts.comment !== null ? { comment: opts.comment } : {}),
        });
        const session = await answered(stripe.checkout.sessions.create({
          mode: 'subscription',
          client_reference_id: opts.paymentId,
          payment_method_types: [...CHECKOUT_PAYMENT_METHOD_TYPES],
          // Prices are in US dollars; the provider offers the buyer their local
          // currency beside them. Asked for here so it never depends on an
          // account setting.
          adaptive_pricing: { enabled: true },
          expires_at: checkoutExpiresAt(new Date()),
          ...(opts.stripeCustomerId ? { customer: opts.stripeCustomerId } : {}),
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: opts.currency.toLowerCase(),
                unit_amount: opts.amountCents,
                recurring: { interval: 'year' },
                product_data: { name: 'Recurring annual donation' },
              },
            },
          ],
          success_url: opts.successUrl,
          cancel_url: opts.cancelUrl,
          metadata,
          // Mirrored onto the Subscription so customer.subscription.* events
          // carry the correlation keys.
          subscription_data: { metadata },
        }, {
          // Same reasoning as the one-time path, keyed on the subscription record
          // id: a retried create must not leave the member with two subscriptions.
          idempotencyKey: `subscription-checkout:${opts.paymentId}`,
        }));
        if (!session.url) {
          throw new Error(`Stripe checkout session ${session.id} returned no redirect URL`);
        }
        return {
          sessionId: session.id,
          paymentIntentId: null,
          redirectUrl: session.url,
          livemode: session.livemode,
        };
      });
    },

    // Read from the key the process actually built its client with. Unknown
    // until something has reached the provider since boot, which is honest:
    // the deployment's declared mode is a separate figure the health view shows
    // beside this one. After the client is dropped it reports the last key
    // held, for the reason given beside modeKnown.
    loadedCredentialMode() {
      if (!modeKnown) return 'unknown' as const;
      return clientIsTestMode ? ('test' as const) : ('live' as const);
    },

    async resolveCredentialMode() {
      await getClient();
      return clientIsTestMode ? ('test' as const) : ('live' as const);
    },

    constructWebhookEvent(rawBody, signature) {
      const secret = config.stripeWebhookSecret;
      if (!secret) {
        // Configuration invariant: live mode requires STRIPE_WEBHOOK_SECRET
        // at boot, so reaching here means the config layer was bypassed.
        throw new Error('STRIPE_WEBHOOK_SECRET is not configured for the live payment adapter');
      }
      const event = verifyStripeWebhook(
        rawBody, signature, secret, config.stripeWebhookSecretPrevious,
      );
      return mapStripeEvent(event);
    },

    async cancelSubscriptionAtPeriodEnd(stripeSubscriptionId) {
      return withClient(async (stripe) => {
        try {
          await answered(stripe.subscriptions.update(stripeSubscriptionId, {
            cancel_at_period_end: true,
          }));
        } catch (err) {
          if (await isSubscriptionAlreadyEndedRefusal(stripe, stripeSubscriptionId, err)) {
            throw new SubscriptionAlreadyEndedError(stripeSubscriptionId);
          }
          throw err;
        }
      });
    },

    async cancelSubscriptionNow(stripeSubscriptionId) {
      return withClient(async (stripe) => {
        try {
          await answered(stripe.subscriptions.cancel(stripeSubscriptionId));
        } catch (err) {
          if (await isSubscriptionAlreadyEndedRefusal(stripe, stripeSubscriptionId, err)) {
            throw new SubscriptionAlreadyEndedError(stripeSubscriptionId);
          }
          throw err;
        }
      });
    },

    async deleteCustomer(stripeCustomerId) {
      return withClient(async (stripe) => {
        try {
          await stripe.customers.del(stripeCustomerId);
          return { status: 'deleted' as const };
        } catch (err) {
          // The documented answer for a customer the provider no longer holds.
          if (err instanceof Stripe.errors.StripeInvalidRequestError && err.code === 'resource_missing') {
            return { status: 'already_gone' as const };
          }
          throw err;
        }
      });
    },

    async openCheckoutUrl(sessionId) {
      return withClient(async (stripe) => {
        const session = await answered(stripe.checkout.sessions.retrieve(sessionId));
        return session.status === 'open' && session.url ? session.url : null;
      });
    },

    async closeCheckoutSession(sessionId) {
      return withClient(async (stripe) => {
        const session = await stripe.checkout.sessions.retrieve(sessionId);
        // Only an open session can be expired; one already expired is closed
        // already, and one completed was paid for and must stand.
        if (session.status !== 'open') return session.status === 'expired';
        const expired = await stripe.checkout.sessions.expire(sessionId);
        return expired.status === 'expired';
      });
    },

    async listPaymentIntents(window) {
      return withClient(async (stripe) => {
        const raw = await drainList<StripePaymentIntentLike>(
          (params) => stripe.paymentIntents.list(params),
          windowParams(window),
        );
        return raw.map((pi) => ({
          id: pi.id,
          amountCents: pi.amount,
          currency: pi.currency.toUpperCase(),
          status: pi.status,
          createdAt: new Date(pi.created * 1000).toISOString(),
          platformPaymentId: platformPaymentIdFrom(pi.metadata),
          customerId: stripeIdOrNull(pi.customer),
        }));
      });
    },

    async listSubscriptions() {
      return withClient(async (stripe) => {
        // Subscriptions are long-lived, so the reconciliation window that bounds
        // the intent and invoice reads does not apply: a subscription created
        // years ago is still current state to compare against.
        //
        // Every status, because the provider leaves ended subscriptions out by
        // default. An ended one still matters: its customer can carry a final
        // renewal the invoice pass owns, and the comparison reads a local
        // mirror against a provider subscription that has ended as a status
        // disagreement rather than as one missing at the provider.
        const raw = await drainList<StripeSubscriptionLike>(
          (params) => stripe.subscriptions.list(params),
          { status: 'all' },
        );
        return raw.map(toSubscriptionSummary);
      });
    },

    async retrieveSubscription(stripeSubscriptionId) {
      return withClient(async (stripe) => {
        try {
          return toSubscriptionSummary(await stripe.subscriptions.retrieve(stripeSubscriptionId));
        } catch (err) {
          // The documented answer for a subscription the provider does not hold.
          if (err instanceof Stripe.errors.StripeInvalidRequestError && err.code === 'resource_missing') {
            return null;
          }
          throw err;
        }
      });
    },

    async listInvoices(window) {
      return withClient(async (stripe) => {
        const raw = await drainList<StripeInvoiceLike>(
          (params) => stripe.invoices.list(params),
          windowParams(window),
        );
        return raw.map((inv) => {
          const linked = inv.parent?.subscription_details?.subscription;
          return {
            id: inv.id,
            subscriptionId: typeof linked === 'string' ? linked : linked?.id ?? null,
            amountPaidCents: inv.amount_paid,
            currency: inv.currency.toUpperCase(),
            status: inv.status,
            createdAt: new Date(inv.created * 1000).toISOString(),
          };
        });
      });
    },

    async listRefunds(window) {
      return withClient(async (stripe) => {
        const raw = await drainList<StripeRefundLike>(
          (params) => stripe.refunds.list(params),
          windowParams(window),
        );
        return raw.map((refund) => ({
          id: refund.id,
          paymentIntentId: typeof refund.payment_intent === 'string'
            ? refund.payment_intent
            : refund.payment_intent?.id ?? null,
          amountCents: refund.amount,
          currency: refund.currency.toUpperCase(),
          status: refund.status ?? 'unknown',
          createdAt: new Date(refund.created * 1000).toISOString(),
        }));
      });
    },
  };
}

const STRIPE_LIST_PAGE_SIZE = 100;

/** One provider subscription as the comparison reads it, the same whether it
 *  came from the list or from a read by its id. */
function toSubscriptionSummary(s: StripeSubscriptionLike): StripeSubscriptionSummary {
  const price = s.items?.data?.[0]?.price;
  return {
    id: s.id,
    customerId: typeof s.customer === 'string' ? s.customer : s.customer?.id ?? null,
    status: s.status,
    amountCents: typeof price?.unit_amount === 'number' ? price.unit_amount : null,
    currency: price?.currency ? price.currency.toUpperCase() : null,
    createdAt: new Date(s.created * 1000).toISOString(),
  };
}

function windowParams(window: LedgerWindow): Partial<StripeListParams> {
  return {
    created: {
      gte: Math.floor(Date.parse(window.createdAfter) / 1000),
      lt: Math.floor(Date.parse(window.createdBefore) / 1000),
    },
  };
}

/**
 * Whether a refused subscription update means the subscription has already
 * ended. A subscription the provider no longer holds answers with the
 * documented `resource_missing` code. An update to a canceled subscription is
 * refused without a code of its own and with wording the provider does not
 * publish, so instead of reading the message the subscription is read back and
 * its documented status decides.
 */
async function isSubscriptionAlreadyEndedRefusal(
  stripe: StripeClientLike,
  stripeSubscriptionId: string,
  err: unknown,
): Promise<boolean> {
  if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) return false;
  if (err.code === 'resource_missing') return true;
  // A read-back that fails says nothing about the subscription, so the caller
  // keeps the provider's original refusal rather than an unrelated error.
  try {
    const subscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);
    return subscription.status === 'canceled' || subscription.status === 'incomplete_expired';
  } catch {
    return false;
  }
}

/** Walks every page of a Stripe list endpoint. Reconciliation that silently
 *  stopped at the first page would report a full ledger's worth of records as
 *  missing, so paging to exhaustion is a correctness requirement here, not an
 *  optimisation. */
async function drainList<T extends { id: string }>(
  fetchPage: (params: StripeListParams) => Promise<StripeListPage<T>>,
  base: Partial<StripeListParams>,
): Promise<T[]> {
  const all: T[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await fetchPage({
      ...base,
      limit: STRIPE_LIST_PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    all.push(...page.data);
    if (!page.has_more || page.data.length === 0) return all;
    startingAfter = page.data[page.data.length - 1].id;
  }
}

// ── Singleton getter + test helpers ──────────────────────────────────────────

let singleton: PaymentAdapter | null = null;
let stubSingleton: StubPaymentAdapter | null = null;

export function getPaymentAdapter(): PaymentAdapter {
  if (singleton) return singleton;
  if (config.paymentAdapter === 'live') {
    // The Vitest runner must never resolve the live Stripe adapter through
    // the application path: a test that reached this branch could move real
    // money. Adapter-parity tests exercise the live implementation against
    // an injected fake client via createLivePaymentAdapter directly, so
    // they never pass through this accessor.
    if (config.isTestRunner) {
      throw new Error(
        'getPaymentAdapter() refuses PAYMENT_ADAPTER=live under the Vitest runner; a test must use the stub adapter or inject a double',
      );
    }
    singleton = createLivePaymentAdapter();
  } else {
    stubSingleton = createStubPaymentAdapter({ ledgerDir: stubPaymentLedgerDir() });
    singleton = stubSingleton;
  }
  return singleton;
}

/**
 * The stub provider's shared ledger sits beside the database, in the directory
 * the web and worker containers both mount, so every process of one stack reads
 * the same provider; the test runner and production keep it in memory.
 */
export function stubPaymentLedgerDir(): string | null {
  return stubPaymentLedgerDirFor(config);
}

/** Exposes the in-memory stub for test inspection. Null unless PAYMENT_ADAPTER=stub. */
export function getStubPaymentAdapterForTests(): StubPaymentAdapter | null {
  return stubSingleton;
}

/**
 * Installs a double in place of the resolved adapter.
 *
 * The stub answers every provider call in the same tick, which no real provider
 * call does. A test that needs to hold the application at the point where it is
 * waiting on Stripe -- to prove what two requests do when both are past their
 * eligibility check and neither has written yet -- injects a double that
 * completes when the test says so.
 */
export function setPaymentAdapterForTests(adapter: PaymentAdapter): void {
  singleton = adapter;
}

export function resetPaymentAdapterForTests(): void {
  singleton = null;
  stubSingleton = null;
}
