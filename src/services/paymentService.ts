/**
 * PaymentService -- Stripe-flow payment processing.
 *
 * Owns:
 *   - `payments` row writes (insert, status transitions)
 *   - `payment_status_transitions` audit ledger writes
 *   - `stripe_events` idempotency writes
 *   - Stripe webhook dispatch and event-type handling
 *   - What a payer was charged when they chose another currency at the
 *     provider's checkout, stored from the settlement event in the transaction
 *     that settles the payment. Yearly donation charges are booked from an
 *     invoice event that does not carry it, so their amount says it may have
 *     been converted.
 *   - `recurring_donation_subscriptions` current-state mirror writes and its
 *     append-only `recurring_donation_subscription_transitions` ledger
 *   - The member-level `members.stripe_customer_id` identity, established by a
 *     member's first recurring donation and passed to every later checkout,
 *     one-time or recurring, so a repeat payer stays on one provider-side
 *     Customer instead of accumulating duplicates that split their history;
 *     and, in test mode only, an operator's link of a test-clock customer to a
 *     member, so the payment rehearsal can produce genuine renewals
 *   - Member-facing payment-history and recurring-donation reads
 *   - The purchasable tiers' configured prices, both as the amount charged and
 *     as the display string every surface that quotes a price to a member reads,
 *     so a quoted price cannot drift from the charged one
 *   - Member-facing payment-page view-model shaping (checkout, success, cancel,
 *     payment-history): the `get<Page>Page()` methods compose the full
 *     PageViewModel including copy, amounts, and hrefs, and the cancel
 *     landing's decision to send a payment that went through to its
 *     confirmation instead. Controllers fetch the
 *     payment row, enforce the ownership/session gate, validate request-derived
 *     redirect targets, then render the returned model without augmenting it.
 *   - The stub-mode stand-in for the provider's hosted checkout: reading the
 *     viewer's simulated session and completing it with the event the provider
 *     would send, so no controller selects the payment adapter or reads its
 *     state.
 *
 * Does not own:
 *   - Tier-grant ledger writes (delegated to
 *     MembershipTieringService.applyPurchaseGrantInTx, called within the
 *     webhook-success transaction so the grant is atomic with the status change)
 *   - The registration a registration fee pays for: its rules and its write are
 *     the event service's, and its settlement is eventRegistrationSettlement's,
 *     each run inside this service's transaction
 *   - The actual Stripe SDK calls (delegated to PaymentAdapter)
 *   - Sending the receipt email (the body is assembled here, then handed to
 *     the communication/outbox path for delivery; no template engine exists)
 *
 * Required patterns:
 *   - The donor's typed note is cleaned with the shared write-time sanitizer
 *     before validation.
 *   - Webhook signature: handleWebhook verifies the signature first
 *     (adapter.constructWebhookEvent), before any row is read or written; a bad
 *     signature throws WebhookSignatureError -> the controller returns 400.
 *   - Webhook mode: a verified event whose live/test flag disagrees with the
 *     mode of the key this process holds is refused as recoverable before any
 *     row is read or written, so a half-applied key or endpoint swap books
 *     nothing in the wrong mode and Stripe retries once it is corrected. The
 *     endpoint enters through receiveWebhook, which loads the key after
 *     verifying the signature; a mode still unknown after that is processed and
 *     logged rather than refused, so webhooks gain no dependency on reading the
 *     key.
 *   - A processing failure after verification carries the event's id and type
 *     (webhookEventOf), so the rejection counter names the delivery.
 *   - Webhook idempotency: a mutating handler CLAIMS the event id
 *     (insertEventOrIgnore) INSIDE the same transaction as the state change it
 *     guards. A failure rolls the claim back so Stripe's retry re-runs cleanly;
 *     a redelivery whose id is already present is a no-op duplicate. No-op
 *     paths (duplicate / ignored event types) record the id for the trail
 *     outside any mutation.
 *   - Monotonic state transitions: enforced both by service code and by
 *     trg_payments_status_monotonicity. Every status change writes a
 *     payment_status_transitions row in the same transaction.
 *   - A failed attempt is not a failed payment. While a checkout session is open
 *     the buyer can try another card, so payment_intent.payment_failed records
 *     the attempt in the transition ledger and leaves the row pending; the
 *     session, not the attempt, is the unit of failure, and
 *     checkout.session.expired is what settles an abandoned checkout. Recording
 *     the attempt as terminal would make the success that follows it
 *     unapplicable under the monotonic machine, charging a member who never
 *     receives what they paid for.
 *   - One open membership checkout per member, held by the purchase request
 *     itself, never by the cancel page (a GET that only reads, and one the
 *     buyer may never reach). A repeat for the same tier returns to the open
 *     checkout; any other purchase asks the provider to close the old session
 *     and, on the provider's confirmation that it expired, closes the pending
 *     row as checkout.session.expired would, so the webhook that follows finds
 *     nothing to do. A session the provider reports completed stands, and the
 *     purchase is refused before any new session opens until its webhook
 *     settles it; so is one the provider could not be asked about.
 *   - A checkout submitted twice is matched before the throttle and again where
 *     the write happens, because the two submits overlap across the provider
 *     call: a membership purchase in the one-pending index's unique failure, a
 *     gift inside the transaction that would record it. The loser closes the
 *     session it opened, gives back its throttle slot, and is sent to the
 *     winner's checkout. A gift whose matching checkout no longer opens is
 *     refused while the provider holds it paid, so one gift is never paid twice.
 *     A refusal because an earlier checkout is still confirming opens nothing,
 *     so it gives its throttle slot back as well.
 *   - A registration fee follows the same open-checkout rule per registration:
 *     the same registration submitted again returns to its open checkout, a
 *     changed one releases it first. A checkout left by a registration that was
 *     withdrawn or canceled as it was paid is asked about too, before another
 *     opens for the same type: one the provider holds expired is released, and
 *     any other refuses the purchase until it settles. The payment records the
 *     event and registration type it is for, so it counts for that type after
 *     the registration links another. The pending payment and the pending
 *     registration it pays for are written in one transaction, the registration
 *     by the event service's writer, and an overlapping submit that wrote the
 *     registration first sends the loser to the winner's checkout. Settlement
 *     confirms the registration, and an expiry or a release cancels it, inside
 *     the payment's own transaction (eventRegistrationSettlement); a refund
 *     changes no registration.
 *   - Payment kill-switch: startMembershipPurchase, startDonation and
 *     startEventRegistrationPayment throw
 *     ServiceUnavailableError when payments_paused=1 (runtime config), before
 *     any eligibility check, rate-limit token, or createCheckoutSession call,
 *     so an admin halts purchases without a redeploy. A provider that does not
 *     answer the checkout request is refused the same way, as a passing outage
 *     with its cause logged; any other provider error surfaces as the fault it is.
 *   - Every member action that reaches the payment provider is throttled before
 *     the provider call: both checkout entry points and the cancellation. The
 *     cancellation reads its guard before an await, so an unthrottled double
 *     submit could otherwise call the provider twice and append two rows to an
 *     append-only ledger that records one row per event. The throttle narrows
 *     that window; the cancel-intent write closes it, refusing to move a row
 *     whose cancellation was already requested, so only the request that
 *     actually moved it may append to the ledger. A gift already ended, here or
 *     at the provider before its deletion event arrives, is the outcome the
 *     member asked for: the cancellation reports it as already held, records
 *     nothing, and gives back its throttle slot. A provider that does not
 *     answer the cancellation is reported as a passing outage, recording nothing
 *     and giving back the slot; any other provider refusal still fails.
 *   - A deceased marking and an account deletion end the gift through the
 *     member's own cancel path. The ledger and the audit row name the reason
 *     and, where an administrator acted, the administrator; the member's
 *     throttle does not apply to an administrator's act. A gift the provider
 *     confirms after the account ended is recorded and then ended the same way,
 *     with the system as the actor, by receiveWebhook once the confirmation has
 *     committed; if the provider cannot end it, the delivery is still
 *     acknowledged and an administrator gets one work item to end it by hand,
 *     whose text says that and names the provider's subscription, never the
 *     giver or the amount.
 *   - Both also close every checkout the member left open, whatever it is for,
 *     so nobody pays for a membership or a place the account can no longer hold,
 *     or gives through an account that has ended. A yearly gift's row is left to
 *     its expiry webhook, as every other change to that row is.
 *   - Recurring donations mirror Stripe, never lead it. Stripe owns the annual
 *     billing cycle, the dunning schedule, and every retry; the local
 *     subscription row moves only in response to a webhook. A cancellation of a
 *     paid-up gift sets cancel_at_period_end at Stripe; one of a gift whose
 *     latest charge failed, or whose account is being deleted, ends it at
 *     Stripe at once, so no later retry charges the card. Either records the
 *     intent locally, and the local status becomes canceled only when
 *     customer.subscription.deleted arrives. A paid-up gift's donor is told at
 *     the request that it will not renew and at its end that it has ended; one
 *     whose gift ends at once is told only that it has ended, once, by whichever
 *     of the request and the provider's event is recorded first. A gift nobody
 *     asked to end sends that notice from the event. No platform-side schedule
 *     exists.
 *     Mirroring runs both ways: the cancel-at-period-end flag and a paused
 *     collection are read off the provider's own update event, because the
 *     Dashboard sets both as readily as this platform does and neither moves the
 *     status or the amount. A change comparison watching only those two dropped
 *     them, which left a gift reading as ending while the provider renewed it,
 *     and a paused gift reading as collecting normally. A flag cleared at the
 *     provider also clears the member's recorded cancellation request, so the
 *     gift reads as going on and can be cancelled afresh; an event no later than
 *     that request does not, because it shows the gift as it was before.
 *   - A subscription charge's payment row records the payment intent that
 *     settled its invoice, taken from invoice_payment.paid: the invoice events
 *     never carry it, since the invoice's payments list is returned only when
 *     expanded. Nothing in the donation flow needs it, but a refund arrives as a
 *     charge carrying only its intent, and the charge has no invoice reference
 *     at the pinned API version: without it no refund of a recurring donation
 *     could ever be attributed to the charge it reversed. The intent is written
 *     once, where the row has none and no other payment holds it; the event
 *     arriving before the invoice's row is booked is answered as recoverable,
 *     since the provider raises both together in no fixed order.
 *   - Locally, canceled is terminal. Events can still arrive against an ended
 *     subscription (a final invoice settling or failing late, a Dashboard edit),
 *     and none of them revives it: the row keeps its canceled status and its
 *     cancellation time, and the event is acknowledged with an audit entry.
 *     A late charge that genuinely collected money still writes its payment row
 *     and receipt, because the money moved even though the donation had ended.
 *   - Stripe's paused status maps to past_due, since a paused subscription is
 *     collecting nothing and the mirror has no paused state. That reading cannot
 *     distinguish a pause from a failed charge, so a pause additionally raises a
 *     work-queue item rather than being left to be inferred from the status.
 *   - A recurring checkout writes its subscription row before the redirect, in
 *     the opening 'incomplete' state, so an abandoned checkout leaves a trace
 *     instead of nothing at all. The row carries the checkout session and no
 *     provider identifiers, because the customer and the subscription are
 *     minted during checkout; customer.subscription.created promotes it to
 *     active and fills them in, and checkout.session.expired closes it out as
 *     canceled. An 'incomplete' row is excluded from the active view, from the
 *     member's history and from reconciliation, so it never reads as a gift
 *     that was made; one that stays 'incomplete' past the staleness cutoff is
 *     raised as a discrepancy, because the case it cannot be distinguished from
 *     is a live subscription whose created-event never arrived.
 *     A subscription the provider confirms after the expiry already closed its
 *     checkout row is still a gift being billed, so it gets a mirror row of its
 *     own under a fresh id; the closed row is never reopened, since a canceled
 *     row absorbs no further update. The row checkout opened, not the event's
 *     metadata, names the member: an event naming someone else is acknowledged
 *     and applied to neither.
 *     The row id also rides back on the success URL, because the confirmation
 *     page resolves a one-time payment by checkout-session id; the reference is
 *     request-derived and is shown only when it belongs to the viewer.
 *   - Only events this platform originated are processed. A one-time checkout
 *     stamps paymentId onto its PaymentIntent and a recurring checkout stamps
 *     subscriptionRecordId onto its Subscription, so an event carrying neither
 *     belongs to something else (a renewal invoice's own intent, or an object
 *     created directly in the Stripe dashboard) and is acknowledged rather than
 *     retried. Retrying it could never succeed, and sustained failures risk the
 *     provider disabling the endpoint for every other event too. An event that
 *     IS ours but whose row is not visible yet stays recoverable, so ordinary
 *     delivery races still redeliver. Invoice events apply the same rule
 *     through the subscription metadata the provider surfaces on the invoice's
 *     parent; if that metadata is ever absent on one of ours the nightly
 *     reconciliation invoice pass is the backstop.
 *   - A no-op path that carries a side effect claims the event id and performs
 *     that side effect in ONE transaction. The trail insert is idempotent, but
 *     appending an immutable audit row or raising an administrator work item is
 *     not, and the provider redelivers whenever it does not see a timely 200 —
 *     including when the 200 was sent and lost. Ungated, one partial refund
 *     became two review items and two ledger rows. Gated but claimed in a
 *     separate statement, a failure between the two lost the audit row and the
 *     work item permanently, because the redelivery then reported a duplicate:
 *     on the refund paths that pair is the entire durable record, since the
 *     payment row itself never moves for a partial refund.
 *   - A created subscription takes the status the provider reports, not an
 *     assumption that creation means collecting. Stripe raises the event for a
 *     subscription whose first payment has not settled, and recording that as
 *     active shows the member a live yearly donation collecting nothing. For
 *     the same reason the started notice goes only to a subscription that is
 *     active.
 *   - A purchase grant that changes nothing is reported, not swallowed. When an
 *     admin tier change lands between checkout and webhook the downgrade guard
 *     keeps the higher tier, but the member has been charged for nothing, and
 *     nothing else notices: the payment reads succeeded and reconciliation
 *     compares clean. The over-charge is raised as a work item like every other
 *     money event needing a human. The confirmation page and the receipt
 *     announce a tier only where the ledger shows this payment granted one, and
 *     otherwise confirm the money alone.
 *   - Out-of-order delivery is expected, not exceptional. Every payment status
 *     change records the provider event's own creation time in
 *     last_stripe_event_created, and an event older than the one already applied
 *     is a no-op duplicate, so a late-arriving success cannot undo a refund.
 *     Subscriptions carry the same stamp for the same reason; a mirror row that
 *     does not exist yet is separately covered by asking for redelivery. This
 *     covers both invoice handlers, in both directions: one billing cycle
 *     raises the declined attempt and the retry that collects, and the provider
 *     guarantees no order between them. Applying a failure a later charge has
 *     overtaken tells a member whose card was charged that it was not, so only
 *     that drops one: a failure merely older than the row (the provider's own
 *     overdue update landed first) is still mailed, counted, audited and raised,
 *     moving neither the status nor the watermark. Applying an older
 *     success afterwards puts a past-due donation back to active on the
 *     strength of stale news. A renewal charge is always booked, because the
 *     money moved either way, but a stale one does not move the subscription.
 *     Event times are whole seconds, so a decline and the retry that collects
 *     can tie; a failure for an invoice already booked as paid is therefore
 *     treated as stale whatever its time, because a paid invoice cannot fail.
 *   - One settlement, two events. The provider raises invoice.paid and
 *     invoice.payment_succeeded for the same renewal, in no fixed order, and
 *     only invoice.paid reports an invoice marked paid out of band. Both are
 *     subscribed and both reach the same handler; the first to arrive books
 *     the charge and a second that agrees with what is booked is a duplicate,
 *     not an amount update. An invoice that collected nothing books no charge
 *     and sends no receipt; its event is acknowledged with no audit row, since
 *     nothing changed.
 *   - The settlement is checked against the row, not trusted for its id alone.
 *     payment_intent.succeeded carries what the provider actually collected;
 *     a disagreement with the local amount or currency still settles and
 *     still grants, because the money moved and nothing here is revoked
 *     automatically, and raises the same amount-mismatch discrepancy the
 *     nightly pass would, inside the settlement transaction, so it is in front
 *     of an administrator the same day.
 *   - Money the platform cannot apply is recorded and raised, atomically. Every
 *     dispute stage the provider reports (opened, evidence updated, closed,
 *     funds withdrawn, funds reinstated), a refund it could not return to the
 *     card or reversed, and a payout the bank refused each write an audit row
 *     and, except for an evidence update, a work item, inside the same
 *     transaction as the event claim. None moves a payment row: a disputed or
 *     refund-failed payment keeps the status it earned.
 *   - A confirmed subscription records the mode the provider confirmed it in,
 *     from the event's own flag, as payments do, so the nightly comparison can
 *     set a rehearsal aside rather than report it as missing at a live ledger.
 *     A charge settling on an already-active subscription, and an update that
 *     changes nothing here, still advance the watermark, since otherwise the
 *     guard has nothing to compare against.
 *   - Only a full refund reaches the terminal refunded state. The status machine
 *     is monotonic and refunded is terminal, so recording a partial refund there
 *     would be unrecoverable, would misreport the payment on the member's own
 *     history, and would make a later full refund look like a duplicate. A
 *     partial refund is audited and queued for an administrator instead, as is a
 *     refund that matches no local payment. A payload that does not state both
 *     amounts is classified partial for the same reason: full is the reading
 *     that cannot be walked back, so it is asserted only when the provider says
 *     so outright.
 *   - A full refund sent again after the bank rejected the first is audited as a
 *     refund of its own, moving no status, because the payment is already
 *     refunded and the totals are read from the audit rows. It is told from a
 *     repeat or late report of the first by the provider's event time falling
 *     after the rejection's; anything else on a refunded payment is a duplicate.
 *     No refund mails the member.
 *   - Disputes and failed payouts are recorded, never acted on. Neither can be
 *     settled from here (a chargeback is decided provider-side, a payout failure
 *     is repaired in the bank details), and a disputed payment intent still reads
 *     succeeded, so nothing else in the system would ever notice. Each one raises
 *     an audit entry and a work-queue item carrying the identifiers and amounts
 *     an administrator needs; no payment status moves.
 *   - The charge that opened a recurring donation is identified by age, not by a
 *     stored marker: the provider bills the first period on creation, so that
 *     charge is an ordinary invoice and the row records nothing distinguishing
 *     it. The member's history therefore reads the oldest charge carrying a
 *     given subscription id as the setup and every later one as a renewal, which
 *     the story requires the member to be able to tell apart. The receipt email
 *     draws its one-time or yearly wording from the same subscription link.
 *   - A per-cycle donation charge is inserted pending and then transitioned to
 *     succeeded inside the same transaction, so it writes a
 *     payment_status_transitions row like every other status change.
 *   - One payment row per provider invoice, keyed on the invoice id the row
 *     carries. The provider raises a payment event per attempt against an
 *     invoice and each states the amount paid so far, so a later event restates
 *     the amount on the existing row rather than inserting a second row that
 *     would book the same money twice. A restatement moves no status, writes no
 *     transition row, and sends no second receipt; it is audited. A unique index
 *     backs the invariant, so a concurrent second delivery is answered as
 *     recoverable and restates on redelivery. Only that collision, proven by
 *     the invoice's row being there on a re-read, is recoverable; any other
 *     unique violation surfaces as an unexpected error.
 *   - Payment row written as 'pending' AFTER adapter.createCheckoutSession, in
 *     one INSERT already carrying stripe_checkout_session_id and, when Stripe
 *     created the PaymentIntent eagerly, stripe_payment_intent_id. Stripe may
 *     defer intent creation until the buyer pays, so payment_intent.* handlers
 *     fall back to the paymentId stamped into the intent's metadata at session
 *     creation and backfill the intent id onto the row (IS NULL-guarded, and
 *     only when the row's member_id matches the event-metadata memberId; a row
 *     bound to a different intent, or owned by a different member, is never
 *     re-pointed). A partial unique index
 *     allows only one pending membership payment per member. A repeated submit
 *     for the same tier returns to the checkout still open at the provider and
 *     writes nothing; a different tier while one is open fails with
 *     ConflictError.
 *   - Because that index makes one unresolved membership checkout block other
 *     tiers, an unfinished checkout is bounded: the session is created with an
 *     expiry of an hour or two rather than the provider's day-long default. The
 *     cancel page only reads. The expiry event resolves the row, as every
 *     other status change here does. The expiry is anchored to the
 *     clock hour rather than the moment of the call because it travels under an
 *     idempotency key, and the provider rejects a reused key whose body changed.
 *   - Checkout offers card-backed methods only. Fulfilment is keyed to the
 *     payment intent's settlement event, and a method that settles days after
 *     the buyer finishes the checkout has no path here: it would leave the row
 *     pending with reconciliation agreeing, since both sides read unsettled.
 *   - Tier grant applied ONLY in the webhook success branch. Membership tier
 *     never changes from controller code; the tier change is keyed to the
 *     Stripe-confirmed event id.
 *   - handleWebhook returns a WebhookOutcome ('processed' | 'duplicate' |
 *     'ignored'); it THROWS WebhookSignatureError or RecoverableWebhookError
 *     for the controller to map to 400.
 *
 * Transaction discipline:
 *   - The webhook-success path claims the event id, transitions
 *     payments.status, writes the payment_status_transitions row, AND applies
 *     the tier grant (applyPurchaseGrantInTx) in ONE transaction. The
 *     db.ts transaction() helper does not nest, so the grant uses the in-tx
 *     variant rather than its own transaction().
 *   - Adapter calls (`createCheckoutSession`) happen OUTSIDE transactions
 *     (they are network calls in live mode).
 *   - A member's write after a provider call (each checkout start and the
 *     recurring cancellation) commits its row and its audit row in one
 *     transaction, so a failed audit write records nothing and the retry
 *     records both exactly once.
 *   - A webhook handler's audit row and any administrator work item are written
 *     inside the same transaction as the event's idempotency claim, so a failed
 *     write rolls the claim back and the redelivery writes them; written after
 *     the commit, the redelivery would return early as a duplicate and the
 *     record would be lost. Only the member and administrator notices (receipt,
 *     lifecycle email, the donation-ended alert) run after the commit, gated on
 *     the processed outcome. The queued receipt and its audit row then share a
 *     transaction of their own, so neither exists without the other and a
 *     failure there leaves the payment settled.
 *
 * Persistence:
 *   payments, payment_status_transitions, stripe_events,
 *   recurring_donation_subscriptions,
 *   recurring_donation_subscription_transitions, members.stripe_customer_id,
 *   audit_entries, and reconciliation_issues through the reconciliation
 *   service's own raise path (the settlement-time amount mismatch and a gift
 *   that could not be ended).
 *   registrations and registration_discipline_selections are written inside
 *   this service's transactions by the event service's writer and by
 *   eventRegistrationSettlement, never by this service's own statements.
 *
 * Side effects:
 *   - audit_entries append (checkout, status transitions, refunds and a refund
 *     the provider could not return, every dispute stage, a rejected payout,
 *     subscription lifecycle)
 *   - outbox_emails enqueue (payment receipt, recurring-donation lifecycle
 *     notices, admin alert when a recurring donation ends; all best-effort
 *     after the commit, the recipient lookup included, so none can turn a
 *     settled event into an error). A payer who is deceased or no longer an active member
 *     is skipped and logged, never failed, because the event has already
 *     applied; and a receipt is recorded as sent once, when it is first queued
 *     for a payment that succeeded, never when suppressed or for a declined attempt.
 *     A settled registration fee also enqueues the registration confirmation,
 *     inside the settlement transaction, because it is part of the act.
 *   - work_queue_items insert in the `payments` category for the money events an
 *     administrator must see: a declined recurring charge, a partially refunded
 *     payment, a refund matching no local record, a refund the provider could
 *     not return to the card, a card dispute at every stage but an evidence
 *     update (including the money coming back when it is won), a failed
 *     payout, a subscription paused at the provider, a membership paid for by
 *     a member who already held that tier, and, raised as reconciliation
 *     discrepancies, a settlement that disagrees with the local amount or
 *     currency and a gift confirmed after its account ended that could not be
 *     ended at the provider
 *
 * Provider contract:
 *   Payload shapes are specific to the pinned Stripe API version (see
 *   STRIPE_API_VERSION in the payment adapter). The subscription linkage on an
 *   invoice is read from the invoice's parent, not a top-level field, because
 *   the provider moved it. tests/unit/stripe-payload-shape.test.ts anchors the
 *   fields these handlers read to the installed SDK's own types, so a version
 *   bump fails the suite instead of reshaping payloads under working code.
 */
import { randomUUID } from 'node:crypto';
import {
  payments as paymentsDb,
  paymentStatusTransitions as pstDb,
  stripeEvents as stripeEventsDb,
  stripeWebhookFailures as webhookFailuresDb,
  memberPaymentObligations,
  recurringDonationSubscriptions as subsDb,
  recurringDonationSubscriptionTransitions as subTransitionsDb,
  memberBilling as memberBillingDb,
  transaction,
} from '../db/db';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { describeError } from '../lib/logRedaction';
import { appendAuditEntry } from './auditService';
import { readIntConfig } from './configReader';
import {
  NotFoundError,
  ValidationError,
  ConflictError,
  ForbiddenError,
  RateLimitedError,
  ServiceUnavailableError,
} from './serviceErrors';
import { cleanUserText } from '../lib/textSanitizer';
import { describeCharge, parseTypedDollars } from '../lib/money';
import { hit as rateLimitHit, refund as rateLimitRefund } from './rateLimitService';
import {
  applyPurchaseGrantInTx,
  getTierStatus,
  paymentGrantedTier,
  type MemberTier,
} from './membershipTieringService';
import {
  getPaymentAdapter,
  type PaymentAdapter,
  PaymentProviderUnreachableError,
  SubscriptionAlreadyEndedError,
  type StripeWebhookEvent,
  type StubPaymentAdapter,
} from '../adapters/paymentAdapter';
import { emailService } from './emailService';
import { formatDateDisplay } from './dateFormat';
import { workQueueService } from './workQueueService';
import { paymentReconciliationService } from './paymentReconciliationService';
import {
  cancelRegistrationForClosedCheckoutInTx,
  confirmPaidRegistrationInTx,
  registrationStatusForPayment,
  type RegistrationType,
} from './eventRegistrationSettlement';
import { isSafePath } from '../lib/safePath';
import type { PageViewModel } from '../types/page';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import {
  MemberActionContext,
  MemberActionItem,
  MemberActionSource,
  navigateTo,
  pendingAction,
  submitTo,
  urgentAction,
} from './memberActionItem';

// ── Types ────────────────────────────────────────────────────────────────────

export interface StartPurchaseResult {
  redirectUrl: string;
  paymentId: string;
  sessionId: string;
}

export interface PaymentHistoryItem {
  id: string;
  createdAt: string;
  paymentType: 'membership' | 'donation' | 'event_registration';
  amountCents: number;
  currency: string;
  /** What the member was charged in a currency of their own, in its smallest
   *  unit; null when they paid in the price currency and on yearly charges. */
  chargedAmount: number | null;
  chargedCurrency: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
  descriptor: string;
  purchasedTierStatus: 'tier1' | 'tier2' | null;
  /** The member's own note on a donation; null on every other payment type. */
  donationNote: string | null;
  /** The subscription a per-cycle donation charge settles; null on every other
   *  row. Present so the member's history can tell the charge that opened a
   *  recurring donation from the annual renewals that followed it. */
  recurringSubscriptionId: string | null;
}

export interface PaymentRow {
  id: string;
  created_at: string;
  member_id: string;
  payment_type: 'membership' | 'donation' | 'event_registration';
  amount_cents: number;
  currency: string;
  /** What the payer was charged in a currency of their own, in its smallest
   *  unit; null when they paid in the price currency and on yearly charges. */
  charged_amount: number | null;
  charged_currency: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
  descriptor: string;
  stripe_payment_intent_id: string | null;
  stripe_checkout_session_id: string | null;
  /** The provider invoice a per-cycle charge settles; null on every other row.
   *  One payment row per invoice, so this identifies the row a later payment
   *  event against the same invoice restates. */
  stripe_invoice_id: string | null;
  /** The recurring donation a per-cycle charge settles; null on every other row.
   *  It is what tells a receipt whether the gift repeats yearly or was one-off. */
  recurring_subscription_id: string | null;
  /** The donor's own words on a gift; null on every other payment type. The
   *  only place they are held, since the descriptor stays a neutral label. */
  donation_note: string | null;
  purchased_tier_status: 'tier1' | 'tier2' | null;
  /** Creation time of the most recent provider event applied to this row, used
   *  to recognise an out-of-order delivery. Null until the first event lands. */
  last_stripe_event_created: string | null;
}

/** `incomplete` is the opening state: the row exists because checkout was
 *  opened, and the provider has not confirmed a subscription behind it. Every
 *  other state means the provider has. */
export type SubscriptionStatus = 'incomplete' | 'active' | 'past_due' | 'canceled';

/** Local mirror of a Stripe Subscription backing a recurring annual donation.
 *  Stripe owns the billing schedule and the retry policy; every field here is
 *  set from a webhook event, never from a platform-side schedule. The one
 *  exception is the opening row, which checkout writes before the redirect so
 *  an abandoned recurring gift is not invisible; on that row alone the provider
 *  identifiers are still null. */
export interface RecurringSubscriptionRow {
  id: string;
  member_id: string;
  /** Null only while the row is `incomplete`; the provider mints both of these
   *  during checkout. */
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  /** The checkout session that opened the row, and the only handle an abandoned
   *  recurring gift has. Null on a row this platform did not open through
   *  checkout. */
  checkout_session_id: string | null;
  created_at: string;
  status: SubscriptionStatus;
  amount_cents: number;
  currency: string;
  billing_interval: 'yearly';
  started_at: string;
  status_updated_at: string;
  is_cancel_at_period_end: 0 | 1;
  cancel_requested_at: string | null;
  canceled_at: string | null;
  donation_note: string | null;
  failure_count: number;
  last_stripe_event_created: string | null;
}

export interface StartDonationResult {
  redirectUrl: string;
  sessionId: string;
  /** The donation payment id for a one-time gift, or the subscription record id
   *  the created-subscription webhook will bind, for a recurring one. */
  reference: string;
}

// ── Member-facing payment-page view-model content shapes ─────────────────────

export interface CheckoutContent {
  sessionId: string;
  descriptor: string;
  amountDisplay: string;
  amountCents: number;
  currency: string;
  confirmHref: string;
  cancelHref: string;
  declineHref: string;
  tier: 'tier1' | 'tier2' | null;
  /** The stand-in checkout's note on what confirming applies. */
  stubOutcome: string;
}

export interface SuccessContent {
  paymentId: string;
  paymentType: 'membership' | 'donation' | 'event_registration';
  purchasedTierStatus: 'tier1' | 'tier2' | null;
  amountDisplay: string;
  message: string;
  benefits: string;
  continueHref: string;
  continueLabel: string;
}

export interface CancelContent {
  reason: 'canceled' | 'failed' | 'unknown';
  message: string;
  continueHref: string;
  continueLabel: string;
  tryAgain: { action: string; tier: string; returnTo: string } | null;
}

export interface PaymentHistoryRow {
  date: string;
  /** Donation, Membership or Event Registration, so the kind of payment reads
   *  from its own column instead of having to be inferred from the descriptor. */
  typeLabel: string;
  descriptor: string;
  /** The member's own donation note, shown so they can confirm it was recorded;
   *  empty on every payment that carries no note. */
  noteDisplay: string;
  amountDisplay: string;
  /** Plain words for the payment's state, never the stored status code. */
  statusLabel: string;
  /** Stable payment reference (the payment id) so support/admins can
   *  correlate a member's history row with internal reconciliation tools. */
  reference: string;
}

export interface RecurringDonationRow {
  /** Stable reference the member can quote to support; the local record id. */
  reference: string;
  startedDate: string;
  amountDisplay: string;
  statusLabel: string;
  noteDisplay: string;
  /** True while the donation is live and no cancellation has been requested. */
  showCancel: boolean;
  cancelHref: string;
  /** True once cancellation is requested but the gift has not yet ended. */
  isCancelPending: boolean;
}

/** The confirm step before a member stops a recurring donation. */
export interface RecurringCancelConfirmContent {
  amountDisplay: string;
  startedDate: string;
  noteDisplay: string;
  cancelHref: string;
  backHref: string;
}

export interface PaymentHistoryContent {
  memberKey: string;
  rows: PaymentHistoryRow[];
  recurringRows: RecurringDonationRow[];
  hasRecurring: boolean;
  donateHref: string;
  /** True on the redirect that follows a successful cancellation request. */
  cancelConfirmed: boolean;
  /** A cancellation that changed nothing, with its tone, on the redirect that
   *  follows it; null otherwise. */
  outcome: OutcomeNoticeView | null;
}

export interface DonateAmountOption {
  cents: number;
  label: string;
  /** The donor chose this amount on the submit being re-rendered. */
  checked: boolean;
}

/** What the donor typed on a refused submit, so the form comes back as they left it. */
export interface DonateSubmitted {
  amountChoice?: string;
  customAmount?: string;
  note?: string;
  recurring?: string;
}

export interface DonateContent {
  action: string;
  returnTo: string;
  suggestedAmounts: DonateAmountOption[];
  customAmountChecked: boolean;
  customAmountValue: string;
  recurringYearly: boolean;
  noteValue: string;
  minAmountDisplay: string;
  maxAmountDisplay: string;
  noteMaxChars: number;
  hasActiveRecurring: boolean;
  paymentHistoryHref: string;
  formError: string | null;
  /** A refused field's message, keyed by the field's name, shown beside its input. */
  fieldErrors: Record<string, string>;
}

/**
 * Outcome of processing a verified webhook event. All three values are a
 * successful ack (HTTP 200): the event was applied, was a no-op duplicate, or
 * was an event type we deliberately ignore. The controller acks 200 on any of
 * them; it returns a non-2xx only when handleWebhook THROWS.
 */
export type WebhookOutcome = { outcome: 'processed' | 'duplicate' | 'ignored' };

/**
 * Thrown for a recoverable webhook processing failure (no matching payment row
 * yet, or an unexpected source status) where Stripe SHOULD retry. The controller
 * catches this and returns 400 so Stripe re-delivers; nothing is persisted, so
 * the retry re-runs cleanly. Distinct from a bare Error (genuine invariant bug →
 * 500 + alarm) and from WebhookSignatureError (bad signature → 400, no retry
 * value).
 */
export class RecoverableWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoverableWebhookError';
  }
}

// ── Constants ────────────────────────────────────────────────────────────────

const TIER1_PRICE_DEFAULT_CENTS = 1000;
const TIER2_PRICE_DEFAULT_CENTS = 5000;
const CURRENCY = 'USD';

// Donation floor and ceiling. The floor keeps a gift above the point where the
// payment processor's own fee would consume it; the ceiling is a typo guard, so
// a mis-keyed amount is refused at the form rather than charged. Neither is
// administrator-tunable: nothing in the donation flow calls for that.
const DONATION_MIN_CENTS = 100;
const DONATION_MAX_CENTS = 2_000_000;

// Suggested gift amounts offered on the donations page. A custom amount is
// always available alongside them, so this list is a convenience, not a menu of
// the only permitted values.
const DONATION_SUGGESTED_CENTS = [1000, 2500, 5000, 10000] as const;

// ── Helpers ──────────────────────────────────────────────────────────────────

function newPaymentId(): string {
  return `pay_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function newTransitionId(): string {
  return `pst_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function newSubscriptionId(): string {
  return `rds_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function newSubscriptionTransitionId(): string {
  return `rst_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function tierPriceCents(tier: 'tier1' | 'tier2'): number {
  return tier === 'tier1'
    ? readIntConfig('tier1_price_cents', TIER1_PRICE_DEFAULT_CENTS)
    : readIntConfig('tier2_price_cents', TIER2_PRICE_DEFAULT_CENTS);
}

/**
 * The configured price of a purchasable tier, formatted for display.
 *
 * Any surface that quotes a tier price to a member reads it from here, so the
 * quoted price and the charged price cannot disagree: both resolve the same
 * runtime setting. A price a member reads before deciding to buy is a promise,
 * and one written into a template or a content constant keeps its old value
 * silently when an administrator changes the setting.
 *
 * A whole-dollar price drops the decimal part, because that is how a
 * subscription price reads naturally to a buyer; a price configured with cents
 * shows them.
 */
function getTierPriceDisplay(tier: 'tier1' | 'tier2'): string {
  const cents = tierPriceCents(tier);
  const amount = cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
  return `$${amount} ${CURRENCY}`;
}

function tierDescriptor(tier: 'tier1' | 'tier2'): string {
  return tier === 'tier1'
    ? 'Membership: Tier 1 IFPA Member'
    : 'Membership: Tier 2 IFPA Organizer Member';
}

function isPurchasableTier(value: unknown): value is 'tier1' | 'tier2' {
  return value === 'tier1' || value === 'tier2';
}

function validateEligibility(currentTier: MemberTier, target: 'tier1' | 'tier2'): void {
  if (target === 'tier1' && currentTier !== 'tier0') {
    throw new ValidationError(
      'Only Tier 0 members can purchase Tier 1 IFPA Member.',
    );
  }
  if (target === 'tier2' && currentTier !== 'tier0' && currentTier !== 'tier1') {
    throw new ValidationError(
      'Only Tier 0 or Tier 1 members can purchase Tier 2 IFPA Organizer Member.',
    );
  }
}

/**
 * The contact a payment notice goes to, or null when the payer is no longer a
 * member the platform mails: deceased, deleted or erased. A restricted member
 * is still written to, because their card is still charged. Both notice helpers
 * run after their event has committed, so a missing payer is a notice to skip,
 * never a failure that would answer the provider with an error for an event
 * that has already applied.
 */
function lookupMemberContact(
  memberId: string,
): { loginEmail: string | null } | null {
  const row = memberBillingDb.findPayerContact.get(memberId) as { login_email: string | null } | undefined;
  return row ? { loginEmail: row.login_email } : null;
}

interface DonorProfile {
  slug: string;
  loginEmail: string | null;
  realName: string | null;
  stripeCustomerId: string | null;
}

function lookupDonorProfile(memberId: string): DonorProfile {
  const row = memberBillingDb.findDonorProfile.get(memberId) as
    | {
        slug: string;
        login_email: string | null;
        real_name: string | null;
        stripe_customer_id: string | null;
      }
    | undefined;
  if (!row) throw new NotFoundError('member not found');
  return {
    slug: row.slug,
    loginEmail: row.login_email,
    realName: row.real_name,
    stripeCustomerId: row.stripe_customer_id,
  };
}

// A note long enough to be an essay is a paste accident, not a dedication, and
// it also has to survive a round trip through Stripe metadata.
const DONATION_NOTE_MAX_CHARS = 500;

function normalizeDonationNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // Cleaned before the length check and before the repeat-gift lookup compares
  // it, so both judge the note that is stored and sent to the provider.
  const trimmed = cleanUserText(raw, 'single_line', 'note');
  if (trimmed === '') return null;
  if (trimmed.length > DONATION_NOTE_MAX_CHARS) {
    throw new ValidationError(
      `A donation note is limited to ${DONATION_NOTE_MAX_CHARS} characters.`,
    );
  }
  return trimmed;
}

const DONATION_AMOUNT_NOT_A_NUMBER = 'Enter a donation amount as a number, for example 25 or 25.00.';

/** A gift's amount: whole cents, or what the donor typed in the dollar field. */
export type DonationAmountInput = number | string | { typedDollars: string };

/**
 * Turns the member's chosen or typed amount into whole cents.
 *
 * The form says which field the amount came from: a suggested amount posts whole
 * cents, and the typed field is always dollars. The unit is never read from how
 * the text looks, because 150 is a sensible entry in either. Anything finer than
 * a cent is refused rather than rounded: silently taking a different amount from
 * the one a donor typed is the kind of small dishonesty that erodes trust in a
 * donation form, and the donor can always type the amount they meant.
 */
function parseDonationAmount(raw: DonationAmountInput): number {
  if (typeof raw === 'number') return validateDonationAmount(raw);
  if (typeof raw === 'string') {
    // Digits only, so stray text, scientific notation and hex are refused
    // rather than coerced into a number nobody chose.
    if (!/^\d+$/.test(raw)) throw new ValidationError(DONATION_AMOUNT_NOT_A_NUMBER);
    return validateDonationAmount(Number(raw));
  }
  const typed = parseTypedDollars(raw.typedDollars);
  switch (typed.status) {
    case 'ok': return validateDonationAmount(typed.cents);
    case 'empty': throw new ValidationError('Enter a donation amount.');
    // A third decimal is as likely a thousand written as 1.000 as a fraction of
    // a cent, so the donor is told how to write the amount.
    case 'finer_than_a_cent':
    case 'not_a_number': throw new ValidationError(DONATION_AMOUNT_NOT_A_NUMBER);
  }
}

function validateDonationAmount(amountCents: unknown): number {
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents)) {
    throw new ValidationError('Enter a donation amount.');
  }
  if (amountCents < DONATION_MIN_CENTS || amountCents > DONATION_MAX_CENTS) {
    throw new ValidationError(
      `A donation must be between ${formatAmount(DONATION_MIN_CENTS, CURRENCY)} and ${formatAmount(DONATION_MAX_CENTS, CURRENCY)}.`,
    );
  }
  return amountCents;
}

// The descriptor is a neutral label and never carries the donor's note. The note
// has one home, the donation_note column, and is rendered from there on every
// surface that shows it. Composing the two into one string put a member's words
// into a Stripe line-item name and into the subject line of a failed-payment
// email, neither of which is a place this platform can correct them.
function donationDescriptor(recurring: boolean): string {
  return recurring ? 'Recurring Annual Donation' : 'Donation';
}

function safeReturnTo(value: unknown, fallback: string): string {
  return isSafePath(value) ? value : fallback;
}

function formatAmount(cents: number, currency: string): string {
  return `$${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

/** A payment's amount as its payer is told it: the charge in their own currency
 *  beside the price, where they chose one. */
function paymentAmountDisplay(payment: PaymentRow): string {
  return describeCharge(formatAmount(payment.amount_cents, payment.currency), {
    chargedAmount: payment.charged_amount,
    chargedCurrency: payment.charged_currency,
    isYearlyCharge: payment.recurring_subscription_id !== null,
  });
}

/** The tier this payment granted, or null where it granted none: the member
 *  already held that tier or a higher one, or nothing has settled. */
function tierGrantedBy(payment: PaymentRow): 'tier1' | 'tier2' | null {
  return payment.purchased_tier_status !== null && paymentGrantedTier(payment.id)
    ? payment.purchased_tier_status
    : null;
}

function membershipSuccessMessage(
  tier: 'tier1' | 'tier2' | null,
): { message: string; benefits: string } {
  if (tier === 'tier1') {
    return {
      message: 'Tier 1 IFPA Member activated!',
      benefits:
        'You can now share photos and videos, create a club, and create free events on footbag.org.',
    };
  }
  if (tier === 'tier2') {
    return {
      message: 'Tier 2 IFPA Organizer Member activated!',
      benefits:
        'You can now access organizer features, including applying for event sanctioning, vouching for Active Players, sending community announcements to announce@footbag.org, and accessing organizer-only areas of footbag.org.',
    };
  }
  return { message: 'Payment received.', benefits: '' };
}

/**
 * @param subscriptionRef  Set for a recurring donation. A recurring checkout
 *   writes no payments row, so the success page has nothing to resolve by
 *   checkout-session id; this carries our own subscription record id back to us
 *   so the member gets a confirmation instead of a not-found page. It is
 *   request-derived on the way back and therefore treated as untrusted: the
 *   success page shows a subscription only when it belongs to the viewer.
 */
function buildSuccessUrl(returnTo: string, subscriptionRef?: string): string {
  const base = config.publicBaseUrl.replace(/\/$/, '');
  const ret = encodeURIComponent(returnTo);
  const ref = subscriptionRef ? `&ref=${encodeURIComponent(subscriptionRef)}` : '';
  // `{CHECKOUT_SESSION_ID}` is Stripe's literal placeholder. The live adapter
  // hands this through to Stripe Checkout's `success_url`; Stripe substitutes
  // the real session id at redirect time. The stub adapter just forwards the
  // string unchanged (the stub checkout controller knows the session id from
  // the URL path and ignores the placeholder).
  return `${base}/payments/success?session_id={CHECKOUT_SESSION_ID}&returnTo=${ret}${ref}`;
}

function buildCancelUrl(returnTo: string): string {
  const base = config.publicBaseUrl.replace(/\/$/, '');
  const ret = encodeURIComponent(returnTo);
  return `${base}/payments/cancel?session_id={CHECKOUT_SESSION_ID}&returnTo=${ret}`;
}

/**
 * Close a pending checkout the provider has just confirmed expired, writing
 * what the expiry webhook writes: the canceled status, its transition and its
 * audit row, in one transaction. Guarded on pending, so a webhook that settled
 * the row first wins and nothing is written twice. The member is the actor,
 * because their new purchase is what released it.
 */
function releaseClosedCheckout(payment: PaymentRow, memberId: string): void {
  transaction(() => releaseClosedCheckoutInTx(payment, memberId));
}

/**
 * The release itself, for a caller already inside a transaction. A registration
 * fee's pending registration is canceled with its payment, as the expiry webhook
 * cancels it, unless the caller has already moved it.
 */
function releaseClosedCheckoutInTx(
  payment: PaymentRow,
  memberId: string,
  reason = 'released by a new purchase',
  actorType: 'member' | 'admin' = 'member',
): void {
  const now = new Date().toISOString();
  const changed = paymentsDb.cancelPendingReleased.run(now, 'payment_service', payment.id).changes;
  if (changed === 0) return;
  if (payment.payment_type === 'event_registration') {
    cancelRegistrationForClosedCheckoutInTx(payment.id, now);
  }
  recordTransition({
    paymentId: payment.id,
    fromStatus: 'pending',
    toStatus: 'canceled',
    stripeEventId: null,
    eventType: 'checkout.session.expired',
    reasonText: reason,
  });
  appendAuditEntry({
    actionType: 'payment.canceled',
    actorType,
    actorMemberId: memberId,
    entityType: 'payment',
    entityId: payment.id,
    reasonText: reason,
    metadata: {
      member_id: payment.member_id,
      stripe_checkout_session_id: payment.stripe_checkout_session_id,
      ...heldIntentId(payment),
    },
  });
}

/** The payment intent a closed checkout's audit row names. The provider may not
 *  create one until the buyer pays, so the row can hold none. */
function heldIntentId(payment: PaymentRow): { stripe_payment_intent_id?: string } {
  return payment.stripe_payment_intent_id === null
    ? {}
    : { stripe_payment_intent_id: payment.stripe_payment_intent_id };
}

function recordTransition(args: {
  paymentId: string;
  fromStatus: PaymentRow['status'];
  toStatus: PaymentRow['status'];
  stripeEventId: string | null;
  eventType: string;
  reasonText: string | null;
}): void {
  const now = new Date().toISOString();
  pstDb.insertTransition.run(
    newTransitionId(),
    now,
    'payment_service',
    args.paymentId,
    args.stripeEventId,
    args.eventType,
    args.fromStatus,
    args.toStatus,
    now,
    args.reasonText,
  );
}

type SubscriptionLifecycleCode =
  | 'activated'
  | 'charge_succeeded'
  | 'charge_failed'
  | 'cancel_requested'
  | 'canceled'
  | 'updated';

function recordSubscriptionTransition(args: {
  subscriptionId: string;
  memberId: string;
  stripeSubscriptionId: string;
  stripeEventId: string | null;
  stripeInvoiceId: string | null;
  eventType: string;
  lifecycleEventCode: SubscriptionLifecycleCode;
  oldStatus: SubscriptionStatus | null;
  newStatus: SubscriptionStatus | null;
  reasonText: string | null;
}): void {
  const now = new Date().toISOString();
  subTransitionsDb.insertTransition.run(
    newSubscriptionTransitionId(),
    now,
    'payment_service',
    args.subscriptionId,
    args.memberId,
    args.stripeEventId,
    args.stripeSubscriptionId,
    args.stripeInvoiceId,
    args.eventType,
    args.lifecycleEventCode,
    args.oldStatus,
    args.newStatus,
    now,
    args.reasonText,
  );
}

/**
 * The address of a checkout the buyer can still complete, or null when the
 * provider holds it paid or closed. A provider error is treated as null and
 * logged, so a repeat whose checkout cannot be reached falls through to the
 * ordinary path rather than failing the request.
 *
 * The exception is a provider that did not answer at all, where the caller
 * passes the refusal to give. The ordinary path would ask it to close the same
 * checkout and wait out a second time limit, by when the proxy in front of the
 * app has given up and the buyer sees its error page instead of the refusal.
 */
async function reopenCheckout(sessionId: string, refusalWhenSilent?: string): Promise<string | null> {
  try {
    return await getPaymentAdapter().openCheckoutUrl(sessionId);
  } catch (err) {
    logger.warn('could not reopen an open checkout session', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (refusalWhenSilent && err instanceof PaymentProviderUnreachableError) {
      throw new ConflictError(refusalWhenSilent);
    }
    return null;
  }
}

/**
 * Opens a checkout at the provider. A provider that never answered is an outage
 * the buyer can retry, so it is reported as one, with the cause logged here
 * because the refusal carries none; anything else is a fault and surfaces as
 * it is.
 */
async function openNewCheckout<T>(memberId: string, open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (err) {
    if (!(err instanceof PaymentProviderUnreachableError)) throw err;
    logger.warn('payment provider did not answer a checkout request', {
      memberId, ...describeError(err.cause ?? err),
    });
    throw new ServiceUnavailableError(PROVIDER_NOT_ANSWERING);
  }
}

const PROVIDER_NOT_ANSWERING = 'The payment provider is not answering. Please try again later.';

/**
 * Ask the provider to close a checkout the buyer is not going back to, and
 * report whether it now holds the session expired. False when the buyer paid
 * for it, and when the provider could not be asked, since then its state is
 * unknown and it must be treated as possibly paid.
 */
async function closeCheckout(sessionId: string, paymentId: string | null): Promise<boolean> {
  try {
    return await getPaymentAdapter().closeCheckoutSession(sessionId);
  } catch (err) {
    logger.warn('could not close an abandoned checkout session', {
      paymentId,
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

const MEMBERSHIP_CHECKOUT_UNSETTLED =
  'We are still confirming your last membership checkout. Please try again in a few minutes.';
const DONATION_CHECKOUT_UNSETTLED =
  'We are still confirming your last donation checkout. Please try again in a few minutes.';
const RECURRING_DONATION_ALREADY_ENDED = 'That recurring donation has already ended.';

// ── Public API ───────────────────────────────────────────────────────────────

async function startMembershipPurchase(
  memberId: string,
  tier: unknown,
  returnTo: unknown,
): Promise<StartPurchaseResult> {
  // Platform payment kill-switch: an admin halts all membership purchases
  // without a redeploy by setting payments_paused=1 in runtime config. Checked
  // before eligibility, the throttle bucket, or the checkout-session call, so a
  // paused platform opens no Stripe session and reveals no eligibility state.
  if (readIntConfig('payments_paused', 0) === 1) {
    throw new ServiceUnavailableError(
      'Membership purchases are temporarily unavailable. Please try again later.',
    );
  }
  if (!isPurchasableTier(tier)) {
    throw new ValidationError("tier must be 'tier1' or 'tier2'");
  }
  const current = getTierStatus(memberId);
  validateEligibility(current.tier_status, tier);

  // A repeated submit for the same tier (a double click, a back-button
  // re-post, a second tab, the cancel page's try-again) goes back to the
  // checkout the first submit opened while the buyer can still complete it,
  // rather than opening a second session at the provider. Checked before the
  // throttle, because a repeat spends nothing; writes nothing.
  const open = paymentsDb.findPendingMembershipByMember.get(memberId) as PaymentRow | undefined;
  if (open && open.purchased_tier_status === tier && open.stripe_checkout_session_id) {
    const redirectUrl = await reopenCheckout(open.stripe_checkout_session_id, MEMBERSHIP_CHECKOUT_UNSETTLED);
    if (redirectUrl) {
      return { redirectUrl, paymentId: open.id, sessionId: open.stripe_checkout_session_id };
    }
  }

  // Throttle before the checkout-session call: every attempt creates a
  // session at the payment provider (a real Stripe session in live mode),
  // so an unthrottled burst piles up orphaned sessions.
  const rlMax = readIntConfig('purchase_tier_rate_limit_per_hour', 20);
  const rl = rateLimitHit(`purchase-tier:${memberId}`, rlMax, 60);
  if (!rl.allowed) {
    throw new RateLimitedError(
      'Too many purchase attempts. Please try again later.',
      rl.retryAfterSeconds,
    );
  }

  // A pending checkout the member is not going back to (another tier, or one
  // whose session has closed) is released here, so a member who cancelled at
  // the provider and chose differently is never blocked by it. The provider is
  // asked to close it, and its reply is the confirmation: once it holds the
  // session expired, the row closes as the expiry webhook would close it, and
  // the webhook that follows finds nothing to do. A session the provider says
  // was completed was paid for, so it stands, and the purchase is refused here,
  // before a new session is opened, until its webhook settles it; so is one the
  // provider could not be asked about, whose state is unknown.
  if (open?.stripe_checkout_session_id) {
    if (!await closeCheckout(open.stripe_checkout_session_id, open.id)) {
      // Refused before any session opened, so the attempt is given back: a
      // member waiting on a confirmation must not be throttled out of the
      // purchase it will allow.
      rateLimitRefund(`purchase-tier:${memberId}`);
      throw new ConflictError(MEMBERSHIP_CHECKOUT_UNSETTLED);
    }
    releaseClosedCheckout(open, memberId);
  }

  // The donor profile rather than the slug alone, because the checkout call
  // below reuses the member's Stripe Customer when they already have one.
  const profile = lookupDonorProfile(memberId);
  const safeReturn = safeReturnTo(returnTo, `/members/${profile.slug}`);

  const amountCents = tierPriceCents(tier);
  const descriptor = tierDescriptor(tier);
  const paymentId = newPaymentId();
  const now = new Date().toISOString();

  // Create the Stripe checkout session FIRST (external I/O before any DB write),
  // then insert the 'pending' row already populated with the session and
  // payment-intent ids. This guarantees no pending row can exist without the
  // stripe keys every webhook lookup needs (findBySessionId / findByPaymentIntentId);
  // if the insert fails, the abandoned Stripe session is acked as ignored on its
  // checkout.session.expired and the member can retry immediately, with no orphan.
  // A partial unique index (one pending membership payment per member) makes a
  // concurrent double-submit fail at the insert rather than risk a double tier grant.
  const adapter = getPaymentAdapter();
  const result = await openNewCheckout(memberId, () => adapter.createCheckoutSession({
    memberId,
    paymentId,
    amountCents,
    currency: CURRENCY,
    descriptor,
    paymentType: 'membership',
    purchasedTierStatus: tier,
    successUrl: buildSuccessUrl(safeReturn),
    cancelUrl: buildCancelUrl(safeReturn),
    stripeCustomerId: profile.stripeCustomerId,
    metadata: { paymentId, memberId, tier },
  }));

  // The row and its audit row commit together: a failed audit write leaves no
  // pending row behind, so the retry opens a fresh checkout and records both.
  try {
    transaction(() => {
      paymentsDb.insertPayment.run(
        paymentId,
        now, memberId, now, memberId,
        memberId,
        'membership',
        amountCents, CURRENCY,
        'pending',
        descriptor,
        tier,
        '{}',
        result.sessionId,
        result.paymentIntentId,
        result.livemode ? 1 : 0,
      );

      appendAuditEntry({
        actionType: 'payment.checkout_started',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'payment',
        entityId: paymentId,
        reasonText: null,
        metadata: {
          payment_type: 'membership',
          tier,
          amount_cents: amountCents,
          currency: CURRENCY,
          session_id: result.sessionId,
          payment_intent_id: result.paymentIntentId,
        },
      });
    });
  } catch (err) {
    if (err instanceof Error && (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      // An overlapping submit of this same purchase inserted first. The session
      // this request opened is closed rather than left open at the provider,
      // and the member is sent to the checkout the other submit opened.
      await closeCheckout(result.sessionId, null);
      const winner = paymentsDb.findPendingMembershipByMember.get(memberId) as PaymentRow | undefined;
      if (winner?.purchased_tier_status === tier && winner.stripe_checkout_session_id) {
        const redirectUrl = await reopenCheckout(winner.stripe_checkout_session_id);
        if (redirectUrl) {
          rateLimitRefund(`purchase-tier:${memberId}`);
          return { redirectUrl, paymentId: winner.id, sessionId: winner.stripe_checkout_session_id };
        }
      }
      throw new ConflictError(
        'A membership purchase is already in progress. Complete or cancel it before starting another.',
      );
    }
    throw err;
  }

  return { redirectUrl: result.redirectUrl, paymentId, sessionId: result.sessionId };
}

// The event a post-verification failure belongs to, keyed by the thrown error
// so the existing error classes, and every instanceof check on them, stay as
// they are.
const failedWebhookEvents = new WeakMap<object, { eventType: string; eventId: string }>();

/**
 * The id and type of the verified event whose handling threw `err`, or null
 * when the error came before verification (a signature rejection names no
 * event, because nothing an unauthenticated caller sent may be recorded).
 */
function webhookEventOf(err: unknown): { eventType: string; eventId: string } | null {
  return err !== null && typeof err === 'object' ? failedWebhookEvents.get(err) ?? null : null;
}

/**
 * The webhook endpoint's entry: verifies the signature, loads the provider key
 * so the mode check compares against the key this process actually holds, then
 * handles the event exactly as handleWebhook does.
 *
 * The live adapter reads its key lazily and reports its mode as unknown until
 * it has. Loading it only after verification means an unsigned request can
 * never cause a key read. Best-effort: a key that cannot be read must not fail
 * a delivery the platform could otherwise settle, so the failure is logged and
 * the event is handled with the mode unknown.
 */
async function receiveWebhook(rawBody: string | Buffer, signature: string): Promise<WebhookOutcome> {
  const adapter = getPaymentAdapter();
  const event = adapter.constructWebhookEvent(rawBody, signature);
  try {
    await adapter.resolveCredentialMode();
  } catch (err) {
    logger.warn('webhook.credential_mode_unresolved', {
      provider: 'stripe',
      err: err instanceof Error ? err.message : String(err),
    });
  }
  const outcome = handleVerifiedEvent(adapter, event);
  if (event.type === 'customer.subscription.created') {
    await endGiftOfEndedAccount(subscriptionEventSubscriptionId(event));
  }
  return outcome;
}

/**
 * Ends a yearly gift the provider confirmed after its giver's account had ended.
 *
 * The deletion and the deceased marking end every gift the member holds, but
 * one still at checkout had no provider subscription to end. The gift is ended
 * on the same terms they use. It is judged on the stored row, never on the
 * event's outcome, so a delivery interrupted before this point is made good by
 * its redelivery and one that already ended the gift does nothing. The
 * confirmation is recorded by now, so a provider failure is never answered as a
 * failed delivery: it becomes one work item to end the gift by hand.
 */
async function endGiftOfEndedAccount(stripeSubscriptionId: string | null): Promise<void> {
  if (!stripeSubscriptionId) return;
  const sub = subsDb.findByStripeSubscriptionId.get(stripeSubscriptionId) as
    | RecurringSubscriptionRow
    | undefined;
  if (!sub || sub.status === 'canceled' || sub.cancel_requested_at !== null) return;
  const account = memberBillingDb.findAccountEnd.get(sub.member_id) as
    | { is_deceased: number; deleted_at: string | null; deleted_by: string | null }
    | undefined;
  if (!account) return;

  let reason: RecurringDonationEndCause['reason'];
  if (account.deleted_at !== null) {
    reason = account.deleted_by === null || account.deleted_by === sub.member_id
      ? 'account_deleted'
      : 'account_deleted_by_admin';
  } else if (account.is_deceased === 1) {
    reason = 'member_deceased';
  } else {
    return;
  }

  try {
    await cancelRecurringDonation(sub.member_id, stripeSubscriptionId, { reason, bySystem: true });
  } catch (err) {
    logger.warn('recurring donation confirmed after its account ended could not be cancelled', {
      memberId: sub.member_id, subscriptionId: sub.id, ...describeError(err),
    });
    const action = `gift must be ended by hand in Stripe ${CANCEL_CAUSE_TEXT[reason]}; `
      + 'the platform could not end it';
    transaction(() => paymentReconciliationService.raiseIssue({
      issueType: 'subscription_status_mismatch',
      paymentId: null,
      stripePaymentIntentId: null,
      stripeSubscriptionId,
      stripeInvoiceId: null,
      workItemText: `This ${action}. Stripe subscription ${stripeSubscriptionId}.`,
      details: {
        reason: `this ${action}`,
        local_status: sub.status,
        amount_cents: sub.amount_cents,
        currency: sub.currency,
      },
    }, new Date()));
  }
}

function handleWebhook(rawBody: string | Buffer, signature: string): WebhookOutcome {
  const adapter = getPaymentAdapter();
  // Signature verification first: a bad, expired, or missing signature throws
  // WebhookSignatureError before any row is read or written (controller -> 400).
  const event = adapter.constructWebhookEvent(rawBody, signature);
  return handleVerifiedEvent(adapter, event);
}

function handleVerifiedEvent(adapter: PaymentAdapter, event: StripeWebhookEvent): WebhookOutcome {
  try {
    // A test event reaching a host holding a live key, or the reverse, means
    // the key and the endpoint's signing secret come from different modes: a
    // half-applied arming or a pasted secret. Booking it would record money
    // that does not exist, or miss money that does, in the mode of the wrong
    // ledger. Refused as recoverable, so Stripe retries once the configuration
    // agrees; the delivery-failure alarm meanwhile tells an operator.
    const keyMode = adapter.loadedCredentialMode();
    const eventMode = event.livemode ? 'live' : 'test';
    if (keyMode === 'unknown') {
      logger.warn('webhook.mode_unchecked', { provider: 'stripe', eventMode });
    } else if (keyMode !== eventMode) {
      throw new RecoverableWebhookError(
        `webhook event is ${eventMode}-mode but the loaded key is ${keyMode}-mode`,
      );
    }
    return dispatchEvent(event);
  } catch (err) {
    if (err !== null && typeof err === 'object') {
      failedWebhookEvents.set(err, { eventType: event.type, eventId: event.id });
    }
    throw err;
  }
}

/**
 * The event types the Stripe endpoint must be subscribed to.
 *
 * The provider decides which events it sends, and an endpoint configured with a
 * narrower list silently drops the rest: money moves and nothing here ever runs.
 * Because that failure is invisible from inside the application, this list is
 * the single place the required set is written down, so endpoint setup and the
 * dispatcher below cannot drift apart unnoticed.
 */
export const REQUIRED_WEBHOOK_EVENTS = [
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
  'refund.failed',
  'refund.updated',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
  'payout.failed',
  'checkout.session.expired',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  // Both fire for one settled renewal. The provider recommends invoice.paid,
  // which also covers an invoice marked paid out of band, and this endpoint was
  // first registered on invoice.payment_succeeded; listening to both keeps a
  // renewal booked whichever one the endpoint carries, and the second delivery
  // for the same invoice books nothing.
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  // The only event that names the payment intent settling a subscription
  // invoice: the invoice events never carry it, so without this a refund of a
  // recurring donation matches no payment row.
  'invoice_payment.paid',
] as const;

function dispatchEvent(event: StripeWebhookEvent): WebhookOutcome {
  switch (event.type) {
    case 'payment_intent.succeeded':
      return handlePaymentIntentSucceeded(event);
    case 'payment_intent.payment_failed':
      return handlePaymentIntentFailed(event);
    case 'charge.refunded':
      return handleChargeRefunded(event);
    case 'refund.failed':
    case 'refund.updated':
      return handleRefundOutcome(event);
    case 'charge.dispute.created':
    case 'charge.dispute.updated':
    case 'charge.dispute.closed':
    case 'charge.dispute.funds_withdrawn':
    case 'charge.dispute.funds_reinstated':
      return handleChargeDispute(event);
    case 'payout.failed':
      return handlePayoutFailed(event);
    case 'checkout.session.expired':
      return handleCheckoutExpired(event);
    case 'customer.subscription.created':
      return handleSubscriptionCreated(event);
    case 'customer.subscription.updated':
      return handleSubscriptionUpdated(event);
    case 'customer.subscription.deleted':
      return handleSubscriptionDeleted(event);
    case 'invoice.paid':
    case 'invoice.payment_succeeded':
      return handleInvoicePaymentSucceeded(event);
    case 'invoice.payment_failed':
      return handleInvoicePaymentFailed(event);
    case 'invoice_payment.paid':
      return handleInvoicePaymentPaid(event);
    default:
      // Every other type Stripe sends that we do not subscribe to is
      // acknowledged so Stripe stops retrying. Record the id for the
      // received-event trail; there is no state to mutate.
      logger.info('stripe event ignored (no handler)', { eventId: event.id, type: event.type });
      return recordIdempotentNoop(event, 'ignored');
  }
}

// Records an event id for the received-event trail on a no-op path (duplicate
// or ignored), where there is no state change to guard and nothing to lose if
// this delivery is not the first. INSERT OR IGNORE is idempotent on replay, and
// a single statement is its own transaction, so no wrapper is needed here. A
// no-op path that DOES carry a side effect uses `runNoopSideEffectOnce`.
function recordIdempotentNoop(
  event: StripeWebhookEvent,
  outcome: 'duplicate' | 'ignored',
): WebhookOutcome {
  claimEvent(event);
  return { outcome };
}

/** Why a delivery was rejected. Mirrors the CHECK constraint on the counter
 *  table and the `reason` field on the structured log line the controller
 *  emits, so the database counter and the monitoring metric describe the same
 *  three cases in the same words. */
export type WebhookRejectionReason = 'signature' | 'recoverable' | 'error';

const FAILURE_BUCKET_MINUTES = 5;

/** The five-minute bucket an instant falls in, as ISO-8601 UTC. */
function failureBucketStart(nowMs: number): string {
  const bucketMs = FAILURE_BUCKET_MINUTES * 60_000;
  return new Date(Math.floor(nowMs / bucketMs) * bucketMs).toISOString();
}

/**
 * Counts a rejected webhook delivery.
 *
 * The webhook table cannot hold these: a rejected signature yields no event id
 * to key on, and a failed handler rolls its claim back by design. Both user
 * stories still require the admin payments health view to show failure counts,
 * so they are counted in five-minute buckets, incremented in place. The
 * endpoint is public and unauthenticated by design, so per-delivery rows would
 * let anything on the internet inflate the database holding the money records;
 * buckets size by the clock instead.
 *
 * Never stores a payload, a signature, or a header. The event type and id are
 * recorded only where the payload parsed far enough to state them, which is
 * never true of a signature rejection.
 *
 * Best-effort: a failure to count must not turn a 400 into a 500, because the
 * status is what tells the provider whether to retry.
 */
export function recordWebhookRejection(
  reason: WebhookRejectionReason,
  details: { eventType?: string | null; eventId?: string | null } = {},
): void {
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const retentionDays = readIntConfig('reconciliation_expiry_days', 90);
    const expiresAt = new Date(nowMs + retentionDays * 86_400_000).toISOString();
    webhookFailuresDb.recordFailure.run(
      failureBucketStart(nowMs),
      reason,
      nowIso,
      nowIso,
      details.eventType ?? null,
      details.eventId ?? null,
      expiresAt,
    );
  } catch (err) {
    logger.warn('webhook.failure_count_not_recorded', {
      reason,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Runs a no-op path that nonetheless carries a side effect, exactly once.
 *
 * The trail insert is idempotent on replay, but the side effects some no-op
 * paths carry are not: a partial refund, a refund matching no local payment, a
 * charge failing on an ended donation, and a dashboard edit to an ended
 * subscription each append an immutable audit row and, for two of them, raise
 * an administrator work item. The provider redelivers whenever it does not see
 * a timely 200, including when the 200 was sent and lost, so a path that
 * appended unconditionally gave an administrator two work items for one refund
 * and double-counted the money under review in a ledger that cannot be edited.
 *
 * Gating on the claim alone is not enough, and that is the whole reason this is
 * a transaction rather than two statements. The claim commits first; if the
 * side effect then throws, the delivery answers 500, the provider redelivers,
 * the claim now loses, and the handler reports a duplicate — so the audit row
 * and the work item are lost permanently and silently, on the two paths where
 * that pair IS the entire durable record that anything happened. Claiming
 * inside the same transaction as the side effect makes the throw roll the claim
 * back, which is the rule the rest of this file already follows.
 *
 * Returns true when this delivery did the work, false when an earlier one did.
 * Callers that merely acknowledge, with nothing to lose, use
 * `recordIdempotentNoop` instead.
 */
function runNoopSideEffectOnce(event: StripeWebhookEvent, sideEffect: () => void): boolean {
  return transaction(() => {
    if (!claimEvent(event)) return false;
    sideEffect();
    return true;
  });
}

// Claims an event id INSIDE the caller's transaction. Returns true if this call
// won the insert (proceed with the mutation), false if the id was already
// present (another delivery won; treat as duplicate). Because the insert shares
// the mutation's transaction, any later throw rolls the claim back, so Stripe's
// retry re-runs the whole unit cleanly.
function claimEvent(event: StripeWebhookEvent): boolean {
  const now = new Date().toISOString();
  const res = stripeEventsDb.insertEventOrIgnore.run(
    event.id,
    now,
    event.type,
    event.createdAt,
    now,
  );
  return res.changes === 1;
}

/** The amount and currency a settlement event says were collected, or null when
 *  the payload states neither usably. `amount_received` is what actually
 *  settled; `amount` is what was asked for, and stands in when the received
 *  figure is absent. */
function settledAmountFrom(
  event: StripeWebhookEvent,
): { amountCents: number; currency: string } | null {
  const obj = event.data?.object as
    | { amount_received?: unknown; amount?: unknown; currency?: unknown }
    | undefined;
  const amountCents =
    typeof obj?.amount_received === 'number'
      ? obj.amount_received
      : typeof obj?.amount === 'number'
        ? obj.amount
        : null;
  if (amountCents === null || typeof obj?.currency !== 'string' || obj.currency === '') {
    return null;
  }
  return { amountCents, currency: obj.currency.toUpperCase() };
}

/** What the buyer was charged when they chose another currency at the
 *  provider's checkout, or null when they paid in the settled currency or the
 *  payload states it unusably. It is only ever shown, so an unusable figure
 *  never stops the settlement. */
function chargedAmountFrom(event: StripeWebhookEvent): { amount: number; currency: string } | null {
  const obj = event.data?.object as
    | {
        currency?: unknown;
        presentment_details?: { presentment_amount?: unknown; presentment_currency?: unknown } | null;
      }
    | undefined;
  const amount = obj?.presentment_details?.presentment_amount;
  const currency = obj?.presentment_details?.presentment_currency;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return null;
  if (typeof currency !== 'string' || currency === '') return null;
  const code = currency.toUpperCase();
  if (typeof obj?.currency === 'string' && obj.currency.toUpperCase() === code) return null;
  return { amount, currency: code };
}

function extractPaymentIntentId(event: StripeWebhookEvent): string {
  const obj = event.data?.object as { id?: string } | undefined;
  if (!obj?.id || typeof obj.id !== 'string') {
    throw new Error(`stripe event ${event.id} is missing data.object.id`);
  }
  return obj.id;
}

// Resolves the local payment row for a payment_intent.* event. Primary key
// is the intent id; the fallback covers rows inserted while Stripe had not
// yet created the PaymentIntent (Stripe may defer intent creation until the
// buyer pays, so the pending row carries NULL). Checkout-session creation
// stamps paymentId into the intent's metadata, so the event carries it; a
// fallback hit backfills the intent id onto the row (IS NULL-guarded, so a
// row already bound to a different intent is never re-pointed).
/**
 * Whether a payment_intent event describes a payment this platform started
 * through one-time Checkout.
 *
 * Session creation stamps `paymentId` into the intent's metadata, so every
 * intent we originate carries it. A recurring donation's per-cycle invoice has
 * its own PaymentIntent that we never stamp, and Stripe emits payment_intent
 * events for it exactly as it does for ours. Without this distinction those
 * events find no local row and are answered as recoverable, so Stripe retries a
 * lookup that can never succeed, for days, on every single renewal.
 */
/**
 * Whether this event predates the last one already applied to the payment.
 *
 * The provider does not guarantee delivery order, so a `payment_intent.succeeded`
 * can arrive after the `charge.refunded` that followed it. Without this check
 * the older event would be applied on top of the newer one and quietly undo it.
 * Ties are treated as not-stale, so two events sharing a timestamp both run and
 * the monotonic status machine decides which transitions are legal.
 */
function eventIsStaleForPayment(payment: PaymentRow, event: StripeWebhookEvent): boolean {
  return (
    payment.last_stripe_event_created !== null
    && event.createdAt < payment.last_stripe_event_created
  );
}

/**
 * Whether this event predates the last one already applied to the subscription.
 *
 * The mirror carries the same out-of-order hazard as a payment: two Dashboard
 * edits in quick succession can arrive inverted, and without this check the
 * older amount or status would be written last and stay. Redelivery alone
 * cannot cover it, because both events find the row present and both apply.
 * Ties are treated as not-stale, so neither event is silently dropped.
 */
function eventIsStaleForSubscription(
  sub: RecurringSubscriptionRow,
  event: StripeWebhookEvent,
): boolean {
  return (
    sub.last_stripe_event_created !== null
    && event.createdAt < sub.last_stripe_event_created
  );
}

function intentEventCarriesPlatformMetadata(event: StripeWebhookEvent): boolean {
  const meta = (event.data?.object as { metadata?: Record<string, unknown> } | undefined)
    ?.metadata;
  return typeof meta?.paymentId === 'string';
}

function findPaymentForIntentEvent(
  event: StripeWebhookEvent,
  paymentIntentId: string,
): PaymentRow | undefined {
  const byIntent = paymentsDb.findByPaymentIntentId.get(paymentIntentId) as
    | PaymentRow
    | undefined;
  if (byIntent) return byIntent;

  const meta = (event.data?.object as { metadata?: Record<string, unknown> } | undefined)
    ?.metadata;
  const paymentId = typeof meta?.paymentId === 'string' ? meta.paymentId : null;
  if (!paymentId) return undefined;

  const byId = paymentsDb.findById.get(paymentId) as PaymentRow | undefined;
  if (!byId) return undefined;
  if (byId.stripe_payment_intent_id !== null) {
    // Metadata points at a row already bound to a different intent; do not
    // trust it (a crafted or stale event must not redirect transitions).
    return undefined;
  }
  const metaMemberId = typeof meta?.memberId === 'string' ? meta.memberId : null;
  if (byId.member_id !== metaMemberId) {
    // Metadata names a different member than the row it points at; a crafted
    // or stale event must not bind this intent onto another member's payment.
    return undefined;
  }
  const now = new Date().toISOString();
  paymentsDb.setPaymentIntentIdIfNull.run(paymentIntentId, now, 'payment_service', paymentId);
  return { ...byId, stripe_payment_intent_id: paymentIntentId };
}

function handlePaymentIntentSucceeded(event: StripeWebhookEvent): WebhookOutcome {
  const paymentIntentId = extractPaymentIntentId(event);
  const payment = findPaymentForIntentEvent(event, paymentIntentId);
  if (!payment) {
    if (!intentEventCarriesPlatformMetadata(event)) {
      return recordIdempotentNoop(event, 'ignored');
    }
    // Recoverable: the pending row may not be visible yet (live-mode glare).
    // 400 -> Stripe retries; nothing was claimed, so the retry re-runs cleanly.
    throw new RecoverableWebhookError(
      `no payment row found for stripe_payment_intent_id=${paymentIntentId} (event ${event.id})`,
    );
  }

  if (eventIsStaleForPayment(payment, event)) return recordIdempotentNoop(event, 'duplicate');
  if (payment.status === 'succeeded') {
    // Another event id already drove the transition. Idempotent no-op.
    return recordIdempotentNoop(event, 'duplicate');
  }
  if (payment.status !== 'pending') {
    // Settled another way first: the provider cancels the payment intent when
    // its checkout session expires, so a buyer paying at that moment produces a
    // success against a canceled payment. No redelivery could ever apply it, so
    // it is acknowledged rather than retried, and the nightly reconciliation
    // raises the disagreement for an administrator. Only the first delivery
    // warns; a redelivery finds the event claimed and is a duplicate.
    if (!claimEvent(event)) return { outcome: 'duplicate' };
    logger.warn('payment success reported against a settled payment; acknowledged', {
      paymentId: payment.id,
      status: payment.status,
      eventId: event.id,
    });
    return { outcome: 'ignored' };
  }

  // One transaction: claim the event id, transition pending -> succeeded, write
  // the transition row, AND apply the tier grant. A throw anywhere rolls back
  // all of it, so a charged member is never left without the tier and the
  // un-claimed event is redelivered by Stripe.
  // The over-charge work item is raised INSIDE this transaction rather than
  // after it. It is a plain row insert, so it belongs with the writes it
  // describes: raised afterwards it would get exactly one attempt, and a
  // failure there would answer 500, let the redelivery return early as a
  // duplicate, and leave the over-charge invisible to everyone including the
  // member who paid for it.
  const charged = chargedAmountFrom(event);
  const claimed = transaction((): boolean => {
    if (!claimEvent(event)) return false;
    const now = new Date().toISOString();
    paymentsDb.updateStatusWithEventTime.run(
      'succeeded', event.createdAt, now, 'payment_service', payment.id,
    );
    if (charged) {
      paymentsDb.recordChargedAmount.run(
        charged.amount, charged.currency, now, 'payment_service', payment.id,
      );
    }
    recordTransition({
      paymentId: payment.id,
      fromStatus: 'pending',
      toStatus: 'succeeded',
      stripeEventId: event.id,
      eventType: event.type,
      reasonText: null,
    });
    if (payment.payment_type === 'membership' && payment.purchased_tier_status) {
      const grant = applyPurchaseGrantInTx(
        payment.member_id,
        payment.member_id,
        payment.id,
        payment.purchased_tier_status,
      );
      // The member paid and received nothing, because an admin grant landed
      // between starting the checkout and this webhook. The downgrade guard is
      // right to keep their higher tier, but the over-charge is real money that
      // nothing else in the system would ever notice: the payment reads
      // succeeded and reconciliation compares clean against the provider. Raised on the same work-queue path
      // as every other money event needing a human.
      if (grant.status === 'noop') {
        workQueueService.enqueue({
          actorId: 'system',
          taskType: 'membership_overcharge_review',
          entityType: 'payment',
          entityId: payment.id,
          reasonText:
            'A member paid for a membership tier they already held, so the payment '
            + 'settled and no tier was granted. A refund or credit decision is needed.',
          detailText: [
            `Payment ${payment.id}`,
            `paid for ${payment.purchased_tier_status}`,
            `member already at ${grant.currentTier}`,
            `charged ${formatAmount(payment.amount_cents, payment.currency)}`,
          ].join('; '),
        });
      }
    }
    // A registration fee confirms the registration it pays for, in this same
    // transaction, so a charged member is never left pending. One the member
    // withdrew while paying stays withdrawn; the payment still settles.
    if (payment.payment_type === 'event_registration') {
      confirmPaidRegistrationInTx(payment.id, now);
    }
    // The event says what the provider actually collected; the row says what
    // the checkout asked for. The platform fixes the amount at checkout and the
    // provider charges exactly that, so a disagreement is a defect or a
    // provider-side edit, never a member choosing to pay less. The settlement
    // and the grant stand either way, because the money moved and nothing here
    // is ever revoked automatically; the disagreement is raised now, as the
    // same discrepancy the nightly pass would find a day later, carrying both
    // figures so an administrator can decide.
    const settled = settledAmountFrom(event);
    if (
      settled !== null
      && (settled.amountCents !== payment.amount_cents
        || settled.currency !== payment.currency.toUpperCase())
    ) {
      paymentReconciliationService.raiseIssue({
        issueType: 'payment_amount_mismatch',
        paymentId: payment.id,
        stripePaymentIntentId: paymentIntentId,
        stripeSubscriptionId: null,
        stripeInvoiceId: null,
        details: {
          reason: 'the settlement event reported a different amount or currency than the local record',
          local_amount_cents: payment.amount_cents,
          local_currency: payment.currency.toUpperCase(),
          provider_amount_cents: settled.amountCents,
          provider_currency: settled.currency,
          stripe_event_id: event.id,
        },
      }, new Date());
    }
    appendAuditEntry({
      actionType: 'payment.succeeded',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'payment',
      entityId: payment.id,
      reasonText: null,
      metadata: {
        member_id: payment.member_id,
        payment_type: payment.payment_type,
        purchased_tier_status: payment.purchased_tier_status,
        stripe_event_id: event.id,
        stripe_payment_intent_id: paymentIntentId,
        // The story requires the settled amount and its currency on this row.
        // The audit ledger is retained for seven years and is read on its own,
        // long after anyone would think to join it back to the payment row.
        amount_cents: payment.amount_cents,
        currency: payment.currency,
        ...(charged ? { charged_amount: charged.amount, charged_currency: charged.currency } : {}),
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  // Best-effort receipt email. Failure does not roll back the tier grant;
  // the payment is recorded, the tier is granted, and the member can see
  // the row on the payment-history page even without the email.
  enqueueReceiptEmail(
    { ...payment, charged_amount: charged?.amount ?? null, charged_currency: charged?.currency ?? null },
    'succeeded',
  );
  return { outcome: 'processed' };
}

function handlePaymentIntentFailed(event: StripeWebhookEvent): WebhookOutcome {
  const paymentIntentId = extractPaymentIntentId(event);
  const payment = findPaymentForIntentEvent(event, paymentIntentId);
  if (!payment) {
    if (!intentEventCarriesPlatformMetadata(event)) {
      return recordIdempotentNoop(event, 'ignored');
    }
    throw new RecoverableWebhookError(
      `no payment row found for stripe_payment_intent_id=${paymentIntentId} (event ${event.id})`,
    );
  }
  if (eventIsStaleForPayment(payment, event)) return recordIdempotentNoop(event, 'duplicate');
  if (payment.status !== 'pending') {
    // The payment already reached a settled state. A declined attempt reported
    // afterwards describes an earlier moment in the same checkout and changes
    // nothing; it must not be retried, because no redelivery could make it apply.
    return recordIdempotentNoop(event, 'duplicate');
  }

  // A declined attempt is not the end of the payment. The buyer stays on the
  // Stripe-hosted page and may try another card, so the payment is still open
  // and a later attempt on the same checkout session can succeed. Recording
  // 'failed' here would be terminal under the monotonic status machine: the
  // success that follows could never be applied, the member would be charged
  // with no tier granted, and the event would be retried for days. The attempt
  // is therefore written to the transition ledger and the row left pending;
  // checkout.session.expired is what settles an abandoned checkout.
  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    recordTransition({
      paymentId: payment.id,
      fromStatus: 'pending',
      toStatus: 'pending',
      stripeEventId: event.id,
      eventType: event.type,
      reasonText: 'payment attempt declined; the checkout session remains open',
    });
    appendAuditEntry({
      // Named "declined" rather than "failed": a card the bank refused is an
      // ordinary donor-side event, not a platform fault for an operator to act on,
      // so it must not travel the operational-error path that raises the alarm.
      actionType: 'payment.attempt_declined',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'payment',
      entityId: payment.id,
      reasonText: null,
      metadata: {
        member_id: payment.member_id,
        payment_type: payment.payment_type,
        stripe_event_id: event.id,
        stripe_payment_intent_id: paymentIntentId,
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  enqueueReceiptEmail(payment, 'failed');
  return { outcome: 'processed' };
}

// The platform issues no refunds. This records one issued at the provider
// anyway, from the Stripe Dashboard, so the local books match what Stripe holds.
function handleChargeRefunded(event: StripeWebhookEvent): WebhookOutcome {
  const obj = event.data?.object as
    | { id?: string; payment_intent?: unknown; amount?: unknown; amount_refunded?: unknown; currency?: unknown }
    | undefined;
  const chargeId = typeof obj?.id === 'string' ? obj.id : null;
  const paymentIntentId = stripeIdFrom(obj?.payment_intent);
  const chargeAmount = typeof obj?.amount === 'number' ? obj.amount : null;
  const refundedAmount = typeof obj?.amount_refunded === 'number' ? obj.amount_refunded : null;
  // The unattributed case has no local payment to read a currency from, so the
  // charge's own currency is used, falling back to the platform default.
  const refundCurrency = typeof obj?.currency === 'string' ? obj.currency : CURRENCY;
  const refundedOn = event.createdAt.slice(0, 10);

  // A refund the platform cannot attribute to one of its own payment rows: a
  // charge made outside the platform, or a subscription charge whose
  // invoice-payment event has not recorded its intent. A charge with no
  // payment intent at all reaches the same place: the provider leaves that
  // reference empty for charges it did not create from one. Retrying would never
  // resolve either, so this is acknowledged and put in front of an administrator
  // instead of becoming a multi-day retry storm that risks the provider
  // disabling the endpoint for every other event too.
  const raiseUnattributedRefund = (
    entityType: 'stripe_payment_intent' | 'stripe_charge',
    entityId: string,
    reasonText: string,
  ): WebhookOutcome => {
    logger.warn('refund could not be attributed to a local payment', {
      stripePaymentIntentId: paymentIntentId,
      stripeChargeId: chargeId,
      eventId: event.id,
    });
    // Only the first delivery raises the work item, and the claim shares the
    // enqueue's transaction: a redelivery whose 200 was lost would otherwise put
    // a second copy of the same refund in front of an administrator, while a
    // claim that committed ahead of a failed enqueue would lose the only record
    // this path produces.
    const raised = runNoopSideEffectOnce(event, () => {
      workQueueService.enqueue({
        actorId: 'system',
        taskType: 'unattributed_refund',
        entityType,
        entityId,
        reasonText,
        detailText: [
          chargeId === null ? null : `Charge ${chargeId}`,
          paymentIntentId === null ? null : `payment intent ${paymentIntentId}`,
          refundedAmount === null
            ? null
            : `refunded ${formatAmount(refundedAmount, refundCurrency)}`,
          chargeAmount === null ? null : `of ${formatAmount(chargeAmount, refundCurrency)} charged`,
          `on ${refundedOn}`,
        ]
          .filter((part) => part !== null)
          .join('; ') || null,
      });
    });
    return { outcome: raised ? 'ignored' : 'duplicate' };
  };

  if (!paymentIntentId) {
    if (!chargeId) {
      // Neither identifier is present, so there is nothing an administrator
      // could look up and nothing a redelivery would add.
      logger.warn('charge.refunded event carries no charge or payment intent id', {
        eventId: event.id,
      });
      return recordIdempotentNoop(event, 'ignored');
    }
    return raiseUnattributedRefund(
      'stripe_charge',
      chargeId,
      'A refund was processed on a charge that carries no payment-intent reference, so it matches no local payment record.',
    );
  }

  const payment = paymentsDb.findByPaymentIntentId.get(paymentIntentId) as
    | PaymentRow
    | undefined;
  if (!payment) {
    return raiseUnattributedRefund(
      'stripe_payment_intent',
      paymentIntentId,
      'A refund was processed that does not match any local payment record.',
    );
  }

  // Staleness is judged before the refund is classified, so a refund event that
  // has already been overtaken is dropped as the duplicate it is rather than
  // raising a queue item an administrator would have to dismiss.
  if (eventIsStaleForPayment(payment, event)) return recordIdempotentNoop(event, 'duplicate');

  // A partial refund is not the terminal refunded state. Marking it so would be
  // a lie the schema cannot walk back (the status machine is monotonic and
  // refunded is terminal), it would misreport the donation on the member's own
  // history, and it would make a later full refund look like a duplicate and be
  // silently dropped. Record it and raise it for a human instead.
  //
  // Amounts that are missing or not numeric therefore classify as partial. Full
  // is the irreversible reading, so it is asserted only when the payload states
  // both amounts and they say so; anything less keeps the payment in a state an
  // administrator can still resolve either way.
  const isFullRefund =
    chargeAmount !== null && refundedAmount !== null && refundedAmount >= chargeAmount;
  if (!isFullRefund) {
    // Gated on the first delivery, and claimed in the same transaction as both
    // writes: the audit ledger is append-only and the work item is money under
    // review, so replaying either on a redelivery would double-count one refund
    // and show an administrator two cases for it — while a claim committed
    // ahead of a failed write would erase the only record a partial refund
    // leaves anywhere, since the payment row itself never moves for one.
    const recorded = runNoopSideEffectOnce(event, () => {
      appendAuditEntry({
        actionType: 'payment.partially_refunded',
        actorType: 'system',
        actorMemberId: null,
        entityType: 'payment',
        entityId: payment.id,
        reasonText: null,
        metadata: {
          member_id: payment.member_id,
          stripe_event_id: event.id,
          stripe_payment_intent_id: paymentIntentId,
          charge_amount_cents: chargeAmount,
          refunded_amount_cents: refundedAmount,
          currency: payment.currency,
          stripe_charge_id: chargeId,
        },
      });
      workQueueService.enqueue({
        actorId: 'system',
        taskType: 'partial_refund_review',
        entityType: 'payment',
        entityId: payment.id,
        reasonText:
          chargeAmount === null || refundedAmount === null
            ? 'A refund was processed but its amount could not be read, so it was not recorded as a full refund.'
            : 'A payment was partially refunded; the platform records only full refunds.',
        detailText: [
          `Payment ${payment.id}`,
          chargeAmount === null
            ? 'charge amount not reported'
            : `charged ${formatAmount(chargeAmount, payment.currency)}`,
          refundedAmount === null
            ? 'refunded amount not reported'
            : `refunded ${formatAmount(refundedAmount, payment.currency)}`,
          chargeId === null ? null : `charge ${chargeId}`,
          `payment intent ${paymentIntentId}`,
          `on ${refundedOn}`,
        ]
          .filter((part) => part !== null)
          .join('; '),
      });
    });
    return { outcome: recorded ? 'ignored' : 'duplicate' };
  }

  const auditFullRefund = (): void => {
    appendAuditEntry({
      actionType: 'payment.refunded',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'payment',
      entityId: payment.id,
      reasonText: null,
      metadata: {
        member_id: payment.member_id,
        stripe_event_id: event.id,
        stripe_payment_intent_id: paymentIntentId,
        // The story names the charge id, the amount returned and its currency.
        // A refund dispute is worked from this row, and without the amount it
        // cannot say how much went back.
        stripe_charge_id: chargeId,
        refunded_amount_cents: refundedAmount,
        currency: payment.currency,
      },
    });
  };

  if (payment.status === 'refunded') {
    // The payment has nowhere further to move, but a refund the bank rejected
    // can be sent again, and without its own entry the totals would report the
    // money as kept. Only a refund made after the rejection is a new one: the
    // charge names no refund, so its event time is what tells it from a late
    // report of the rejected one, and a tie is read as the late report.
    const latest = paymentsDb.latestRefundFact.get(payment.id) as
      | { action_type: string; happened_at: string }
      | undefined;
    const sentAgain = latest !== undefined
      && latest.action_type !== 'payment.refunded'
      && event.createdAt > latest.happened_at;
    if (!sentAgain) return recordIdempotentNoop(event, 'duplicate');
    return { outcome: runNoopSideEffectOnce(event, auditFullRefund) ? 'processed' : 'duplicate' };
  }
  if (payment.status === 'canceled' || payment.status === 'failed') {
    // A settled payment that never succeeded cannot become refunded, and no
    // redelivery would change that, so the event is acknowledged and left to the
    // nightly reconciliation. A pending payment still throws below: there the
    // refund may simply have arrived before the success it follows.
    if (!claimEvent(event)) return { outcome: 'duplicate' };
    logger.warn('refund reported against a payment that never succeeded; acknowledged', {
      paymentId: payment.id,
      status: payment.status,
      eventId: event.id,
    });
    return { outcome: 'ignored' };
  }
  if (payment.status !== 'succeeded') {
    throw new RecoverableWebhookError(
      `payment ${payment.id} cannot transition to refunded from status=${payment.status}`,
    );
  }

  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    const now = new Date().toISOString();
    paymentsDb.updateStatusWithEventTime.run(
      'refunded', event.createdAt, now, 'payment_service', payment.id,
    );
    recordTransition({
      paymentId: payment.id,
      fromStatus: 'succeeded',
      toStatus: 'refunded',
      stripeEventId: event.id,
      eventType: event.type,
      reasonText: 'charge.refunded',
    });
    auditFullRefund();
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  // A refund changes no tier or registration automatically: a completed
  // payment is never retroactively altered, and any access change is an
  // administrator's decision via A_Override_Member_Data.
  return { outcome: 'processed' };
}

/**
 * Records a card dispute (chargeback) for an administrator to work in Stripe.
 *
 * A dispute is money leaving the account, and the platform cannot settle one:
 * evidence is submitted and the outcome decided provider-side. So the local
 * payment keeps the status it earned, and the durable record is an audit entry
 * plus a queue item carrying every identifier an administrator needs to find the
 * dispute. Without it a chargeback is invisible here: the payment intent still
 * reads succeeded, so the nightly reconciliation pass compares clean.
 */
function handleChargeDispute(event: StripeWebhookEvent): WebhookOutcome {
  const obj = event.data?.object as
    | {
        id?: string;
        amount?: number;
        currency?: string;
        charge?: unknown;
        payment_intent?: unknown;
        reason?: string;
        status?: string;
      }
    | undefined;
  const disputeId = typeof obj?.id === 'string' ? obj.id : null;
  if (!disputeId) {
    // Nothing identifies the dispute, so there is no actionable item to raise
    // and retrying cannot improve the payload. Acknowledge it loudly instead of
    // failing forever.
    logger.warn('stripe dispute event carries no dispute id', {
      eventId: event.id,
      type: event.type,
    });
    return recordIdempotentNoop(event, 'ignored');
  }

  const chargeId = stripeIdFrom(obj?.charge);
  const paymentIntentId = stripeIdFrom(obj?.payment_intent);
  const amountCents = typeof obj?.amount === 'number' ? obj.amount : null;
  const currency = typeof obj?.currency === 'string' ? obj.currency.toUpperCase() : CURRENCY;
  const reason = typeof obj?.reason === 'string' ? obj.reason : null;
  const status = typeof obj?.status === 'string' ? obj.status : null;

  const stage = DISPUTE_STAGES[event.type];
  if (!stage) {
    // The dispatcher routes only the stages listed; anything else here is a
    // wiring error, acknowledged rather than retried because no redelivery
    // could change it.
    logger.warn('stripe dispute event of an unrouted type', { eventId: event.id, type: event.type });
    return recordIdempotentNoop(event, 'ignored');
  }

  logger.warn('stripe reported a payment dispute', {
    eventId: event.id,
    type: event.type,
    disputeId,
    chargeId,
  });

  // The audit row and the work item are the whole durable record of a dispute
  // stage, and they are written in the same transaction as the event claim: a
  // claim committed ahead of a failed write would lose them for good, because
  // the redelivery would then report a duplicate. Same rule as the refund paths.
  const recorded = runNoopSideEffectOnce(event, () => {
    appendAuditEntry({
      actionType: stage.actionType,
      actorType: 'system',
      actorMemberId: null,
      entityType: 'stripe_dispute',
      entityId: disputeId,
      reasonText: null,
      metadata: {
        stripe_event_id: event.id,
        stripe_event_type: event.type,
        stripe_dispute_id: disputeId,
        stripe_charge_id: chargeId,
        stripe_payment_intent_id: paymentIntentId,
        amount_cents: amountCents,
        currency,
        dispute_reason: reason,
        dispute_status: status,
      },
    });
    // An evidence update is progress on a case an administrator already holds;
    // every other stage is money moving or a decision landing, which needs a
    // person to look.
    if (stage.workItemReason !== null) {
      workQueueService.enqueue({
        actorId: 'system',
        taskType: 'charge_dispute_review',
        entityType: 'stripe_dispute',
        entityId: disputeId,
        reasonText: stage.workItemReason,
        detailText: [
          `Dispute ${disputeId}`,
          amountCents === null ? null : `amount ${formatAmount(amountCents, currency)}`,
          reason === null ? null : `reason ${reason}`,
          status === null ? null : `status ${status}`,
          chargeId === null ? null : `charge ${chargeId}`,
          paymentIntentId === null ? null : `payment intent ${paymentIntentId}`,
        ]
          .filter((part) => part !== null)
          .join('; '),
      });
    }
  });
  return { outcome: recorded ? 'processed' : 'duplicate' };
}

/** What each dispute stage the provider reports is called on the ledger, and
 *  what the work item raised for it tells the administrator. An evidence update
 *  carries no work item: the case is already in front of someone. */
const DISPUTE_STAGES: Record<string, { actionType: string; workItemReason: string | null }> = {
  'charge.dispute.created': {
    actionType: 'payment.dispute_opened',
    workItemReason:
      'A card dispute was raised against a payment; it must be worked in the Stripe dashboard.',
  },
  'charge.dispute.updated': {
    actionType: 'payment.dispute_updated',
    workItemReason: null,
  },
  'charge.dispute.closed': {
    actionType: 'payment.dispute_closed',
    workItemReason:
      'A card dispute was closed at Stripe; the outcome is on the record and nothing further is collected or returned automatically.',
  },
  'charge.dispute.funds_withdrawn': {
    actionType: 'payment.dispute_funds_withdrawn',
    workItemReason:
      'The disputed amount was withdrawn from the account pending the dispute outcome.',
  },
  'charge.dispute.funds_reinstated': {
    actionType: 'payment.dispute_funds_reinstated',
    workItemReason:
      'The amount withdrawn for a card dispute was returned to the account: the dispute was won or withdrawn. Close the matching dispute item.',
  },
};

/**
 * Records a refund the provider could not complete, or one it reversed.
 *
 * A refund is issued at the provider and the platform learns of it from
 * charge.refunded, which moves the payment to refunded, a terminal state. The
 * provider can then fail to return the money (a closed card, a bank that
 * declines the credit) or reverse the refund, reported as refund.failed or as a
 * refund.updated carrying a failed or canceled status. The payment row cannot
 * move back, so the failure is recorded beside it, on the same money-history
 * list a dispute lands on, and put in front of an administrator who arranges
 * another way to return the money at the provider. Any other refund.updated is
 * progress the platform holds no state for, and is acknowledged.
 */
function handleRefundOutcome(event: StripeWebhookEvent): WebhookOutcome {
  const obj = event.data?.object as
    | {
        id?: string;
        status?: string;
        charge?: unknown;
        payment_intent?: unknown;
        amount?: number;
        currency?: string;
        failure_reason?: string;
      }
    | undefined;
  const refundId = typeof obj?.id === 'string' ? obj.id : null;
  if (!refundId) {
    logger.warn('stripe refund event carries no refund id', { eventId: event.id, type: event.type });
    return recordIdempotentNoop(event, 'ignored');
  }
  const status = typeof obj?.status === 'string' ? obj.status : null;
  const failed = event.type === 'refund.failed' || status === 'failed' || status === 'canceled';
  if (!failed) return recordIdempotentNoop(event, 'ignored');

  const chargeId = stripeIdFrom(obj?.charge);
  const paymentIntentId = stripeIdFrom(obj?.payment_intent);
  const amountCents = typeof obj?.amount === 'number' ? obj.amount : null;
  const currency = typeof obj?.currency === 'string' ? obj.currency.toUpperCase() : CURRENCY;
  const failureReason = typeof obj?.failure_reason === 'string' ? obj.failure_reason : null;
  const payment = paymentIntentId
    ? (paymentsDb.findByPaymentIntentId.get(paymentIntentId) as PaymentRow | undefined)
    : undefined;

  logger.warn('stripe reported a refund that did not complete', {
    eventId: event.id,
    type: event.type,
    refundId,
    chargeId,
    failureReason,
  });

  // Claimed with its side effects, for the same reason a dispute is: the audit
  // row and the work item are the only record this leaves anywhere.
  const recorded = runNoopSideEffectOnce(event, () => {
    appendAuditEntry({
      actionType: 'payment.refund_not_returned',
      actorType: 'system',
      actorMemberId: null,
      // Attributed to the payment when one is known, so the failure shows on
      // that payment's own money history; otherwise to the refund itself.
      entityType: payment ? 'payment' : 'stripe_refund',
      entityId: payment ? payment.id : refundId,
      reasonText: null,
      metadata: {
        member_id: payment?.member_id ?? null,
        stripe_event_id: event.id,
        stripe_event_type: event.type,
        stripe_refund_id: refundId,
        stripe_charge_id: chargeId,
        stripe_payment_intent_id: paymentIntentId,
        amount_cents: amountCents,
        currency,
        refund_status: status,
        failure_reason: failureReason,
      },
    });
    workQueueService.enqueue({
      actorId: 'system',
      taskType: 'refund_failed_review',
      entityType: 'stripe_refund',
      entityId: refundId,
      reasonText:
        'A refund could not be returned to the card at Stripe, so the money is still in the account and another way to return it is needed.',
      detailText: [
        `Refund ${refundId}`,
        payment ? `payment ${payment.id}` : 'no matching local payment',
        amountCents === null ? null : `amount ${formatAmount(amountCents, currency)}`,
        status === null ? null : `status ${status}`,
        failureReason === null ? null : `reason ${failureReason}`,
        chargeId === null ? null : `charge ${chargeId}`,
        paymentIntentId === null ? null : `payment intent ${paymentIntentId}`,
      ]
        .filter((part) => part !== null)
        .join('; '),
    });
  });
  return { outcome: recorded ? 'processed' : 'duplicate' };
}

/**
 * Records a failed payout for an administrator to work in Stripe.
 *
 * A payout failure means collected money never reached the organization's bank
 * account, and it is repaired provider-side (bank details, account state), so
 * this raises it rather than acting on it. Nothing in the payment ledger changes:
 * the donations themselves succeeded.
 */
function handlePayoutFailed(event: StripeWebhookEvent): WebhookOutcome {
  const obj = event.data?.object as
    | {
        id?: string;
        amount?: number;
        currency?: string;
        failure_code?: string;
        failure_message?: string;
      }
    | undefined;
  const payoutId = typeof obj?.id === 'string' ? obj.id : null;
  if (!payoutId) {
    logger.warn('stripe payout event carries no payout id', { eventId: event.id });
    return recordIdempotentNoop(event, 'ignored');
  }

  const amountCents = typeof obj?.amount === 'number' ? obj.amount : null;
  const currency = typeof obj?.currency === 'string' ? obj.currency.toUpperCase() : CURRENCY;
  const failureCode = typeof obj?.failure_code === 'string' ? obj.failure_code : null;
  const failureMessage = typeof obj?.failure_message === 'string' ? obj.failure_message : null;

  logger.warn('stripe reported a failed payout', {
    eventId: event.id,
    payoutId,
    failureCode,
  });

  // Claimed in the same transaction as the two writes that are its only record;
  // see the dispute handler for why a separate claim loses them.
  const recorded = runNoopSideEffectOnce(event, () => {
    appendAuditEntry({
      // Named "rejected" rather than "failed": the receiving bank refused the
      // transfer, which an administrator repairs in the account details, and it
      // must not travel the operational-error path that raises the alarm.
      actionType: 'payment.payout_rejected',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'stripe_payout',
      entityId: payoutId,
      reasonText: null,
      metadata: {
        stripe_event_id: event.id,
        stripe_payout_id: payoutId,
        amount_cents: amountCents,
        currency,
        failure_code: failureCode,
      },
    });
    workQueueService.enqueue({
      actorId: 'system',
      taskType: 'payout_failed',
      entityType: 'stripe_payout',
      entityId: payoutId,
      reasonText: 'A payout to the organization bank account failed at Stripe.',
      detailText: [
        `Payout ${payoutId}`,
        amountCents === null ? null : `amount ${formatAmount(amountCents, currency)}`,
        failureCode === null ? null : `failure ${failureCode}`,
        failureMessage,
      ]
        .filter((part) => part !== null)
        .join('; '),
    });
  });
  return { outcome: recorded ? 'processed' : 'duplicate' };
}

/**
 * An abandoned recurring checkout: the session expired before the provider
 * confirmed a subscription behind it.
 *
 * The row closes to canceled rather than being deleted. It is the evidence that
 * the member tried, which is the whole reason the row is written before the
 * redirect, and the transitions ledger is append-only in any case.
 */
function handleRecurringCheckoutExpired(
  event: StripeWebhookEvent,
  subscription: RecurringSubscriptionRow,
): WebhookOutcome {
  if (subscription.status !== 'incomplete') {
    // The provider confirmed it after all, or it has since been canceled.
    // Either way the expiry is stale and must not move a live subscription.
    return recordIdempotentNoop(event, 'duplicate');
  }

  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    const now = new Date().toISOString();
    subsDb.markIncompleteAbandoned.run(
      now, now, event.id, now, 'payment_service', subscription.id,
    );
    recordSubscriptionTransition({
      subscriptionId: subscription.id,
      memberId: subscription.member_id,
      // The provider never minted one, so there is no id to record here.
      stripeSubscriptionId: '',
      stripeEventId: event.id,
      stripeInvoiceId: null,
      eventType: event.type,
      lifecycleEventCode: 'canceled',
      oldStatus: 'incomplete',
      newStatus: 'canceled',
      reasonText: 'checkout.session.expired',
    });
    appendAuditEntry({
      actionType: 'payment.recurring_donation_checkout_abandoned',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'recurring_donation_subscription',
      entityId: subscription.id,
      reasonText: 'checkout.session.expired',
      metadata: {
        member_id: subscription.member_id,
        stripe_event_id: event.id,
        amount_cents: subscription.amount_cents,
        currency: subscription.currency,
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };
  return { outcome: 'processed' };
}

function handleCheckoutExpired(event: StripeWebhookEvent): WebhookOutcome {
  const obj = event.data?.object as { id?: string; payment_intent?: string } | undefined;
  const sessionId = typeof obj?.id === 'string' ? obj.id : null;
  if (!sessionId) {
    // Acknowledged, not thrown. A bare throw becomes a 500, the provider
    // retries, and every redelivery carries the identical unusable payload — so
    // it retries for days, trips the operator error alarm on each attempt, and
    // can never succeed. The dispute and payout handlers already take this
    // shape for the same reason: retrying cannot improve a payload.
    //
    // Nothing is lost by acknowledging. An expiry that cannot name its session
    // matches no local row, and an abandoned checkout that never gets its expiry
    // is separately raised by the staleness sweep.
    logger.warn('checkout.session.expired event carries no session id', {
      eventId: event.id,
    });
    return recordIdempotentNoop(event, 'ignored');
  }
  // A recurring checkout writes a subscription row, not a payment row, so an
  // expiry has to be matched against both. Without this the abandoned
  // subscription would sit 'incomplete' until the staleness sweep raised it as
  // a discrepancy, which is the wrong signal: the member simply walked away.
  const openedSubscription = subsDb.findByCheckoutSessionId.get(sessionId) as
    | RecurringSubscriptionRow
    | undefined;
  if (openedSubscription) {
    return handleRecurringCheckoutExpired(event, openedSubscription);
  }

  const payment = paymentsDb.findBySessionId.get(sessionId) as PaymentRow | undefined;
  if (!payment) {
    // Session issued for a payment row we never wrote (live-mode glare). Ack so
    // Stripe stops retrying; record the id for the received-event trail.
    logger.info('checkout.session.expired for unknown payment row', { eventId: event.id, sessionId });
    return recordIdempotentNoop(event, 'ignored');
  }
  if (payment.status !== 'pending') {
    // Already moved past pending (succeeded, failed, etc.). Idempotent no-op.
    return recordIdempotentNoop(event, 'duplicate');
  }

  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    const now = new Date().toISOString();
    paymentsDb.updateStatusWithEventTime.run(
      'canceled', event.createdAt, now, 'payment_service', payment.id,
    );
    recordTransition({
      paymentId: payment.id,
      fromStatus: 'pending',
      toStatus: 'canceled',
      stripeEventId: event.id,
      eventType: event.type,
      reasonText: 'checkout.session.expired',
    });
    // The pending registration an abandoned checkout was for is canceled with it.
    if (payment.payment_type === 'event_registration') {
      cancelRegistrationForClosedCheckoutInTx(payment.id, now);
    }
    appendAuditEntry({
      actionType: 'payment.canceled',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'payment',
      entityId: payment.id,
      reasonText: null,
      metadata: {
        member_id: payment.member_id,
        stripe_event_id: event.id,
        stripe_checkout_session_id: sessionId,
        ...heldIntentId(payment),
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };
  return { outcome: 'processed' };
}

function enqueueReceiptEmail(payment: PaymentRow, outcome: 'succeeded' | 'failed'): void {
  // The whole notice, the payer lookup included, is best-effort: it runs after
  // the event committed, so anything it throws would answer the provider with
  // an error for an event that already applied.
  try {
    const contact = lookupMemberContact(payment.member_id);
    if (!contact) {
      logger.info(
        'payment receipt skipped: payer is deceased or no longer an active member',
        { paymentId: payment.id, memberId: payment.member_id },
      );
      return;
    }
    if (!contact.loginEmail) {
      logger.warn(
        'payment receipt skipped: member has no login_email',
        { paymentId: payment.id, memberId: payment.member_id },
      );
      return;
    }

    const recipientEmail = contact.loginEmail;
    // The queued receipt and its audit row commit together, so no receipt goes
    // out unrecorded. This transaction is its own, after the settlement's, so a
    // failure here leaves the payment settled.
    transaction(() => {
      const sent = emailService.send({
        template: 'payment_receipt',
        params: {
          descriptor: payment.descriptor,
          amountDisplay: paymentAmountDisplay(payment),
          paymentDate: formatDateDisplay(payment.created_at, { style: 'long' }),
          // A charge carrying a subscription is one cycle of a yearly gift; every
          // other payment on this platform is charged once.
          intervalPhrase: payment.recurring_subscription_id
            ? 'Yearly recurring donation'
            : 'One-time payment',
          outcome,
          isMembership: payment.payment_type === 'membership',
          isDonation: payment.payment_type === 'donation',
          isEventRegistration: payment.payment_type === 'event_registration',
          // The receipt says a tier is active, so it names one only where this
          // payment granted it; otherwise it receipts the money alone.
          purchasedTier: tierGrantedBy(payment),
          referenceId: payment.id,
        },
        recipientEmail,
        recipientMemberId: payment.member_id,
        idempotencyKey: `payment_receipt:${payment.id}:${outcome}`,
      });
      // A receipt the outbox refused, because the mailbox bounced or the payer
      // can no longer be mailed, did not go out, and one already queued is
      // already recorded. A declined attempt took no money, so its notice is no
      // receipt; the declined attempt has its own row.
      if (sent.status !== 'enqueued' || outcome !== 'succeeded') return;
      // That a receipt went out is part of the record, not just a queue entry.
      // The outbox row is deleted once it ages past the outbound-copy retention
      // window, so without this there is no durable evidence anywhere that a
      // donation was ever acknowledged — and "was this gift acknowledged" is
      // exactly the question a board or a funder asks about a gift from a year or
      // two ago. The audit ledger already keeps its rows for seven years. It
      // carries no address and no body, only that the platform sent one.
      appendAuditEntry({
        actionType: 'payment.receipt_sent',
        actorType: 'system',
        actorMemberId: null,
        entityType: 'payment',
        entityId: payment.id,
        reasonText: null,
        metadata: {
          member_id: payment.member_id,
          payment_type: payment.payment_type,
          amount_cents: payment.amount_cents,
          currency: payment.currency,
        },
      });
    });
  } catch (err) {
    // Best-effort: log but never block on receipt-email failure.
    logger.error(
      'payment receipt email enqueue failed',
      { ...describeError(err), paymentId: payment.id, outcome },
    );
  }
}

// ── Subscription and invoice webhook handling ────────────────────────────────
//
// Stripe owns the annual billing cycle and every retry; these handlers only
// mirror what Stripe reports onto local state. Each one claims the event id
// inside the same transaction as the state change it guards, so a mid-processing
// failure rolls the claim back and Stripe's redelivery re-runs the whole unit.

/** Stripe expands some references and leaves others as bare ids; both spellings
 *  reach the webhook depending on the account's expansion settings. */
function stripeIdFrom(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    return (value as { id: string }).id;
  }
  return null;
}

function eventObject(event: StripeWebhookEvent): Record<string, unknown> {
  return (event.data?.object as Record<string, unknown> | undefined) ?? {};
}

function eventMetadata(event: StripeWebhookEvent): Record<string, unknown> {
  const meta = eventObject(event).metadata;
  return (meta as Record<string, unknown> | undefined) ?? {};
}

/** Maps Stripe's subscription status vocabulary onto the three states the
 *  platform mirrors. Stripe's pre-payment states are not yet a live donation, so
 *  they are reported as past_due rather than active. A paused subscription is
 *  collecting nothing either, and the platform has no paused state of its own, so
 *  it reads as past_due as well; because that reading loses the distinction
 *  between a pause and a failed charge, the update handler also raises the pause
 *  for an administrator rather than leaving it to be inferred. */
function mapStripeSubscriptionStatus(raw: unknown): SubscriptionStatus | null {
  switch (raw) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
    case 'paused':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      return null;
  }
}

/**
 * Resolves the Stripe subscription id an INVOICE event refers to.
 *
 * The invoice carries this on its parent, not at the top level: Stripe's 2025
 * restructuring moved the subscription linkage to
 * `invoice.parent.subscription_details.subscription` when it made an invoice
 * capable of holding several partial payments. The legacy top-level field is
 * still read as a fallback, because a Stripe account pinned to an older API
 * version keeps sending the old shape and both must work.
 */
function invoiceSubscriptionId(event: StripeWebhookEvent): string | null {
  const obj = eventObject(event);
  const parent = obj.parent as { subscription_details?: { subscription?: unknown } } | undefined;
  return (
    stripeIdFrom(parent?.subscription_details?.subscription) ?? stripeIdFrom(obj.subscription)
  );
}

/** The subscription id a `customer.subscription.*` event refers to is the event
 *  object's own id, since the object IS the subscription. */
function subscriptionEventSubscriptionId(event: StripeWebhookEvent): string | null {
  const id = eventObject(event).id;
  return typeof id === 'string' ? id : null;
}

/**
 * Whether a subscription event describes a subscription this platform opened.
 *
 * Checkout stamps `subscriptionRecordId` into the Stripe Subscription's
 * metadata, so ours always carry it and one created straight in the Stripe
 * Dashboard never does. The distinction decides what "no local row" means: for
 * one of ours it means the created event has not landed yet and the event must
 * be redelivered, and for anything else it means the event is not ours to
 * process and should be acknowledged.
 */
function subscriptionEventIsOurs(event: StripeWebhookEvent): boolean {
  return typeof eventMetadata(event).subscriptionRecordId === 'string';
}

/**
 * The subscription metadata carried on an invoice event.
 *
 * The provider surfaces the subscription's own metadata under the invoice's
 * parent, alongside the subscription id that `invoiceSubscriptionId` reads from
 * the same place. The invoice's own metadata is read as a fallback, for an
 * account pinned to an older API version, exactly as the subscription id is.
 */
function invoiceSubscriptionMetadata(event: StripeWebhookEvent): Record<string, unknown> {
  const obj = eventObject(event);
  const parent = obj.parent as { subscription_details?: { metadata?: unknown } } | undefined;
  const fromParent = parent?.subscription_details?.metadata;
  if (typeof fromParent === 'object' && fromParent !== null) {
    return fromParent as Record<string, unknown>;
  }
  const own = obj.metadata;
  return typeof own === 'object' && own !== null ? (own as Record<string, unknown>) : {};
}

/**
 * Whether an invoice event settles a subscription this platform opened.
 *
 * Same rule as `subscriptionEventIsOurs`, and it decides the same thing: what
 * "no local row" means. For one of ours it means the created event has not
 * landed yet, so the delivery is refused and the provider redelivers. For
 * anything else — a one-off invoice with no subscription at all, or a
 * subscription created straight in the provider's console — retrying could
 * never succeed, and a permanent per-cycle retry storm risks the provider
 * disabling the endpoint for every other event too.
 *
 * If the provider ever stops surfacing the metadata on one of ours, this
 * acknowledges a renewal it should have retried. The nightly reconciliation
 * invoice pass is the backstop: an invoice settled at the provider with no
 * local payment row is exactly what it reports.
 */
function invoiceEventIsOurs(event: StripeWebhookEvent): boolean {
  return typeof invoiceSubscriptionMetadata(event).subscriptionRecordId === 'string';
}

function loadSubscription(
  stripeSubscriptionId: string | null,
): { row: RecurringSubscriptionRow; stripeSubscriptionId: string } | null {
  if (!stripeSubscriptionId) return null;
  const row = subsDb.findByStripeSubscriptionId.get(stripeSubscriptionId) as
    | RecurringSubscriptionRow
    | undefined;
  return row ? { row, stripeSubscriptionId } : null;
}

function handleSubscriptionCreated(event: StripeWebhookEvent): WebhookOutcome {
  const obj = eventObject(event);
  const meta = eventMetadata(event);
  const stripeSubscriptionId = typeof obj.id === 'string' ? obj.id : null;
  const correlatedRecordId =
    typeof meta.subscriptionRecordId === 'string' ? meta.subscriptionRecordId : null;
  const metadataMemberId = typeof meta.memberId === 'string' ? meta.memberId : null;
  const stripeCustomerId = stripeIdFrom(obj.customer);

  // A subscription created straight in the Stripe Dashboard carries none of our
  // correlation metadata. It is not a platform donation, so it is acknowledged
  // and left alone rather than treated as an error; the nightly reconciliation
  // pass is what surfaces a Stripe subscription with no local counterpart.
  if (!stripeSubscriptionId || !correlatedRecordId || !metadataMemberId || !stripeCustomerId) {
    logger.warn('stripe subscription created without platform correlation metadata', {
      eventId: event.id,
      stripeSubscriptionId,
    });
    return recordIdempotentNoop(event, 'ignored');
  }

  const existing = subsDb.findByStripeSubscriptionId.get(stripeSubscriptionId) as
    | RecurringSubscriptionRow
    | undefined;
  if (existing) return recordIdempotentNoop(event, 'duplicate');

  const amountCents = Number(meta.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new RecoverableWebhookError(
      `subscription ${stripeSubscriptionId} carries no usable amount (event ${event.id})`,
    );
  }
  const donationNote = typeof meta.comment === 'string' ? meta.comment : null;
  const now = new Date().toISOString();

  // The state the provider actually reports, not an assumption that a created
  // subscription is a collecting one. Stripe raises this event for a
  // subscription whose first payment has not settled (an authentication step
  // still outstanding, or an asynchronous payment method), and recording that
  // as active would show the member a live yearly donation that is collecting
  // nothing and would count it in the admin surfaces as real. Absent or
  // unrecognised, it stays active: that is the ordinary card checkout, and it
  // is what the local row already assumed.
  const initialStatus = mapStripeSubscriptionStatus(obj.status) ?? 'active';

  // Checkout writes the row before the redirect, so the ordinary case here is a
  // promotion of a row that already exists rather than an insert. The insert
  // stays as the fallback for the row that is somehow absent: a checkout opened
  // before this became true, or a local write that was lost. Losing the gift
  // because its opening row went missing would be the worse failure.
  const opened = subsDb.findById.get(correlatedRecordId) as
    | RecurringSubscriptionRow
    | undefined;

  // The row checkout opened says whose gift this is. The event's metadata is
  // only a correlation key, so an event naming a different member than the row
  // it points at is not applied to either of them: it is acknowledged and left
  // for a human, the same way an event that is not ours is.
  if (opened && opened.member_id !== metadataMemberId) {
    logger.warn('stripe subscription created naming a different member than its checkout row', {
      eventId: event.id,
      stripeSubscriptionId,
      subscriptionRecordId: correlatedRecordId,
    });
    return recordIdempotentNoop(event, 'ignored');
  }
  const memberId = opened ? opened.member_id : metadataMemberId;

  // A checkout row the expiry closed out before the provider confirmed the
  // subscription behind it: canceled, and never given a provider id. The
  // provider is billing a live gift all the same, so it gets a mirror row of its
  // own under a fresh id. The closed row stays as it is, because a canceled row
  // absorbs no further update and the member's history shows the abandoned
  // attempt as canceled; without a row of its own every renewal of the live gift
  // would find nothing to settle against and be refused forever.
  const abandonedCheckout =
    opened !== undefined && opened.status === 'canceled' && opened.stripe_subscription_id === null;

  // Any other row that is no longer 'incomplete' has already been resolved by
  // something, such as a redelivery that promoted it. The insert fallback below
  // would then collide on the primary key, which surfaces as an unhandled 500,
  // retries identically forever, and loses the gift, so it is answered here
  // rather than left to the database.
  if (opened && opened.status !== 'incomplete' && !abandonedCheckout) {
    logger.warn('subscription created for a record that is no longer awaiting confirmation', {
      eventId: event.id,
      subscriptionRecordId: correlatedRecordId,
      status: opened.status,
    });
    return recordIdempotentNoop(event, 'duplicate');
  }
  const promotes = opened !== undefined && opened.status === 'incomplete';
  const subscriptionRecordId = abandonedCheckout ? newSubscriptionId() : correlatedRecordId;
  const donationNoteForRow = abandonedCheckout ? opened.donation_note : donationNote;

  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    if (promotes) {
      subsDb.promoteFromCheckout.run(
        stripeSubscriptionId,
        stripeCustomerId,
        event.id,
        // The mode the provider confirmed it in, from the event's own flag,
        // so a test-mode rehearsal never reconciles against a live ledger.
        event.livemode ? 1 : 0,
        now,
        now,
        now, 'payment_service',
        subscriptionRecordId,
      );
    } else {
      subsDb.insertSubscription.run(
        subscriptionRecordId,
        now, 'payment_service', now, 'payment_service',
        memberId,
        stripeCustomerId,
        stripeSubscriptionId,
        event.id,
        amountCents,
        CURRENCY,
        now,
        now,
        donationNoteForRow,
        event.livemode ? 1 : 0,
      );
    }
    recordSubscriptionTransition({
      subscriptionId: subscriptionRecordId,
      memberId,
      stripeSubscriptionId,
      stripeEventId: event.id,
      stripeInvoiceId: null,
      eventType: event.type,
      lifecycleEventCode: 'activated',
      // The ledger records where the row actually came from: 'incomplete' when
      // checkout opened it, null when this event created it outright.
      oldStatus: promotes ? 'incomplete' : null,
      newStatus: initialStatus,
      reasonText: abandonedCheckout
        ? 'the provider confirmed a subscription after its checkout had been closed out'
        : null,
    });
    // Both writers above land the row as active, which is right for the
    // ordinary checkout. When the provider reports otherwise, correct it in the
    // same transaction so the row never reads as collecting when it is not.
    if (initialStatus !== 'active') {
      subsDb.updateStatus.run(
        initialStatus, now, event.id, event.createdAt, now, 'payment_service', subscriptionRecordId,
      );
    }
    // The member's canonical Stripe Customer identity, established by their
    // first recurring donation and never re-pointed afterwards.
    memberBillingDb.setStripeCustomerIdIfNull.run(
      stripeCustomerId, now, 'payment_service', memberId,
    );
    appendAuditEntry({
      actionType: 'payment.recurring_donation_activated',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'recurring_donation_subscription',
      entityId: subscriptionRecordId,
      reasonText: null,
      metadata: {
        member_id: memberId,
        stripe_event_id: event.id,
        stripe_subscription_id: stripeSubscriptionId,
        amount_cents: amountCents,
        currency: CURRENCY,
        ...(abandonedCheckout ? { abandoned_record_id: correlatedRecordId } : {}),
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  // The started notice tells the member their yearly gift is collecting, so it
  // goes only to a subscription that is. One whose first payment has not
  // settled reads past_due and has nothing to announce yet.
  const inserted = subsDb.findById.get(subscriptionRecordId) as RecurringSubscriptionRow;
  if (inserted.status === 'active') {
    enqueueSubscriptionEmail(inserted, 'donation_subscription_started');
  }
  return { outcome: 'processed' };
}

/**
 * A payment event against an invoice whose charge is already recorded.
 *
 * The provider emits one such event per payment attempt and each restates the
 * amount paid on that invoice so far, so the recorded amount moves to the
 * restated figure. No status transition is written: the money already settled
 * and the transition ledger records status changes only. No receipt is sent
 * either, because the member was sent one when the charge was first recorded and
 * a restated total is bookkeeping rather than a new donation.
 */
function restateRecordedInvoiceCharge(
  event: StripeWebhookEvent,
  payment: PaymentRow,
  charge: {
    amountCents: number;
    invoiceId: string;
    stripeSubscriptionId: string;
    subscriptionId: string;
    memberId: string;
    currency: string;
  },
): WebhookOutcome {
  if (eventIsStaleForPayment(payment, event)) return recordIdempotentNoop(event, 'duplicate');

  // One settlement arrives as two events (the provider raises invoice.paid and
  // invoice.payment_succeeded for the same invoice), and either may come first.
  // A second delivery that agrees with what is already booked restates
  // nothing: recording it as an amount update would put a change on the ledger
  // that never happened.
  if (
    payment.amount_cents === charge.amountCents
    && payment.currency.toUpperCase() === charge.currency.toUpperCase()
  ) {
    return recordIdempotentNoop(event, 'duplicate');
  }

  const now = new Date().toISOString();
  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    paymentsDb.updateChargeAmountWithEventTime.run(
      charge.amountCents, event.createdAt, now, 'payment_service', payment.id,
    );
    appendAuditEntry({
      actionType: 'payment.recurring_charge_amount_updated',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'payment',
      entityId: payment.id,
      reasonText: null,
      metadata: {
        member_id: charge.memberId,
        recurring_subscription_id: charge.subscriptionId,
        stripe_event_id: event.id,
        stripe_invoice_id: charge.invoiceId,
        stripe_subscription_id: charge.stripeSubscriptionId,
        previous_amount_cents: payment.amount_cents,
        amount_cents: charge.amountCents,
        currency: charge.currency,
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  return { outcome: 'processed' };
}

function handleInvoicePaymentSucceeded(event: StripeWebhookEvent): WebhookOutcome {
  const found = loadSubscription(invoiceSubscriptionId(event));
  // The invoice can beat customer.subscription.created through the queue, so a
  // missing local row for one of ours is recoverable: 400 makes Stripe
  // redeliver, and nothing was claimed, so the retry re-runs cleanly. An
  // invoice that is not ours is acknowledged instead, because no redelivery
  // could ever find a row.
  if (!found) {
    if (invoiceEventIsOurs(event)) {
      throw new RecoverableWebhookError(
        `no local subscription for invoice event ${event.id}`,
      );
    }
    return recordIdempotentNoop(event, 'ignored');
  }
  const { row: sub, stripeSubscriptionId } = found;
  const obj = eventObject(event);
  const invoiceId = typeof obj.id === 'string' ? obj.id : null;

  // An invoice that collected nothing moved no money, so there is no charge to
  // book, no receipt to send and nothing to audit. The event is claimed rather
  // than retried, because the payload cannot improve, and not booked, because a
  // zero-value payment row with a receipt would tell the member they gave when
  // they did not. The subscription itself is left where the provider's status
  // events put it.
  if (typeof obj.amount_paid === 'number' && obj.amount_paid <= 0) {
    const claimed = transaction(() => claimEvent(event));
    return { outcome: claimed ? 'ignored' : 'duplicate' };
  }

  const amountCents =
    typeof obj.amount_paid === 'number' ? obj.amount_paid : sub.amount_cents;
  // The invoice's own currency, not the subscription's stored copy. They agree
  // in the ordinary case, and when they do not it is the invoice that says what
  // was actually collected — so booking the stored one records a charge in a
  // currency the money never moved in, and reconciliation then compares the
  // platform's own guess against the provider rather than comparing the two
  // records of one event. Falls back to the subscription only when the payload
  // omits it.
  const currency =
    typeof obj.currency === 'string' && obj.currency !== ''
      ? obj.currency.toUpperCase()
      : sub.currency;

  // The provider sends one of these per payment attempt on an invoice, each
  // carrying the amount paid so far rather than the amount of that attempt, so a
  // second row for an invoice already recorded would book the same money twice.
  if (invoiceId !== null) {
    const recorded = paymentsDb.findByStripeInvoiceId.get(invoiceId) as PaymentRow | undefined;
    if (recorded) {
      return restateRecordedInvoiceCharge(event, recorded, {
        amountCents,
        invoiceId,
        stripeSubscriptionId,
        subscriptionId: sub.id,
        memberId: sub.member_id,
        currency,
      });
    }
  }

  const paymentId = newPaymentId();
  const now = new Date().toISOString();
  const descriptor = donationDescriptor(true);

  let claimed: boolean;
  try {
    claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    // Inserted pending and then transitioned, rather than inserted succeeded, so
    // this charge writes a payment_status_transitions row like every other
    // status change in the system.
    paymentsDb.insertSubscriptionChargePayment.run(
      paymentId,
      now, 'payment_service', now, 'payment_service',
      sub.member_id,
      amountCents, currency,
      descriptor,
      sub.donation_note,
      sub.stripe_customer_id,
      stripeSubscriptionId,
      invoiceId,
      // The invoice event never names the settling intent; invoice_payment.paid
      // records it on this row.
      null,
      sub.id,
      // Read off the invoice event itself: a renewal is booked with no checkout
      // session behind it, so the event is the only place the mode is carried.
      event.livemode ? 1 : 0,
    );
    // Stamped with the event's own creation time so a later payment event on
    // this invoice can tell whether it is newer than what is already recorded.
    paymentsDb.updateStatusWithEventTime.run(
      'succeeded', event.createdAt, now, 'payment_service', paymentId,
    );
    pstDb.insertSubscriptionTransition.run(
      newTransitionId(),
      now,
      'payment_service',
      paymentId,
      event.id,
      invoiceId,
      stripeSubscriptionId,
      event.type,
      'pending',
      'succeeded',
      now,
      null,
    );
    // A successful charge clears a past_due subscription without waiting for a
    // separate customer.subscription.updated event. Two cases are excluded.
    //
    // An ended donation is not revived: cancellation is final locally, and a
    // charge that settles afterwards (a last invoice paying late) is money that
    // genuinely moved, so it is recorded as the charge it is while the donation
    // stays ended.
    //
    // A stale event does not move the status either. The money is still booked,
    // because the charge really happened, but `updateStatus` is keyed on the row
    // id alone with no watermark comparison of its own, so applying an event
    // older than the one already recorded would revive a past_due donation to
    // active AND drag the watermark backwards — which then lets an intermediate
    // event replayed later pass a staleness check it should fail. The sibling
    // failure handler guards this; without the guard here the same disorder
    // simply arrives from the other direction.
    const stale = eventIsStaleForSubscription(sub, event);
    const movesStatus = !stale && sub.status !== 'active' && sub.status !== 'canceled';
    recordSubscriptionTransition({
      subscriptionId: sub.id,
      memberId: sub.member_id,
      stripeSubscriptionId,
      stripeEventId: event.id,
      stripeInvoiceId: invoiceId,
      eventType: event.type,
      lifecycleEventCode: 'charge_succeeded',
      oldStatus: sub.status,
      // The ledger records where the row actually lands, never where an
      // unapplied event would have put it.
      newStatus: movesStatus ? 'active' : sub.status,
      reasonText:
        sub.status === 'canceled'
          ? 'a charge settled after the donation had already ended'
          : stale
            ? 'the charge was reported out of order, so it was booked without moving the donation'
            : null,
    });
    if (movesStatus) {
      subsDb.updateStatus.run(
        'active', now, event.id, event.createdAt, now, 'payment_service', sub.id,
      );
    } else {
      // Nothing moved, but the watermark must still advance. A billing cycle
      // that fails and then succeeds produces both events, and the provider
      // does not guarantee their order; leaving the watermark behind lets the
      // older failure read as fresh and flip a paid-up donation to past_due,
      // emailing the member that a charge which actually succeeded had failed.
      // The statement compares before it writes, so a stale event lands here and
      // correctly changes nothing.
      subsDb.advanceEventWatermark.run(
        event.id, event.createdAt, now, 'payment_service', sub.id, event.createdAt,
      );
    }
    appendAuditEntry({
      actionType: 'payment.recurring_charge_succeeded',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'payment',
      entityId: paymentId,
      reasonText: null,
      metadata: {
        member_id: sub.member_id,
        recurring_subscription_id: sub.id,
        stripe_event_id: event.id,
        stripe_invoice_id: invoiceId,
        stripe_subscription_id: stripeSubscriptionId,
        amount_cents: amountCents,
        currency,
      },
    });
    return true;
    });
  } catch (err) {
    // Another delivery for this same invoice inserted the row between the
    // lookup above and this insert. Nothing committed, so answering recoverable
    // lets the redelivery find the row and restate the amount on it instead.
    // Only that collision is recoverable, proven by the row now being there; any
    // other unique violation is a defect, and answering it as a race would
    // retry it forever without ever raising the alarm.
    if (
      err instanceof Error
      && (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
      && invoiceId !== null
      && paymentsDb.findByStripeInvoiceId.get(invoiceId) !== undefined
    ) {
      throw new RecoverableWebhookError(
        `invoice charge for event ${event.id} was recorded by a concurrent delivery`,
      );
    }
    throw err;
  }
  if (!claimed) return { outcome: 'duplicate' };

  const payment = paymentsDb.findById.get(paymentId) as PaymentRow;
  enqueueReceiptEmail(payment, 'succeeded');
  return { outcome: 'processed' };
}

function handleInvoicePaymentFailed(event: StripeWebhookEvent): WebhookOutcome {
  const found = loadSubscription(invoiceSubscriptionId(event));
  // Same rule as the success handler: ours and not yet mirrored is a
  // redelivery, anything else is acknowledged rather than retried forever.
  if (!found) {
    if (invoiceEventIsOurs(event)) {
      throw new RecoverableWebhookError(
        `no local subscription for invoice event ${event.id}`,
      );
    }
    return recordIdempotentNoop(event, 'ignored');
  }
  const { row: sub, stripeSubscriptionId } = found;

  // Out-of-order delivery is expected, not exceptional. A failed attempt and
  // the retry that settles it are two events on one billing cycle, and the
  // provider does not guarantee the order they arrive in. Applying a failure
  // that a later charge has already overtaken would move a paid-up donation to
  // past_due, send the member a charge-failed notice for money that was
  // collected, raise an administrator work item, and leave the row wrong until
  // the next event, which on an annual donation is a year away.
  //
  // Only a later success settles it. The row's watermark does not: the
  // provider's own overdue update follows the failure, and when it lands first
  // the failure is older than the row yet nobody has been told of it.
  if (subTransitionsDb.findChargeSucceededAfter.get(sub.id, event.createdAt) !== undefined) {
    return recordIdempotentNoop(event, 'duplicate');
  }

  const invoiceId = (() => {
    const id = eventObject(event).id;
    return typeof id === 'string' ? id : null;
  })();

  // An invoice already booked as paid cannot fail afterwards, so a failure for
  // it is the earlier attempt arriving late. The watermark cannot always tell:
  // the provider stamps events to the second, and a decline and the retry that
  // collects can share one. Without this the paid invoice wins or loses on
  // delivery order alone.
  if (invoiceId !== null) {
    const booked = paymentsDb.findByStripeInvoiceId.get(invoiceId) as PaymentRow | undefined;
    if (booked && (booked.status === 'succeeded' || booked.status === 'refunded')) {
      return recordIdempotentNoop(event, 'duplicate');
    }
  }

  // An ended donation stays ended. Stripe can report a failed collection after
  // the subscription is already gone (the last dunning attempt on a final
  // invoice), and moving a canceled row back to past_due would both contradict
  // the cancellation and violate the rule that only a canceled row may carry a
  // cancellation time. Nothing is owed and no member action would help, so this
  // is recorded and acknowledged rather than acted on.
  if (sub.status === 'canceled') {
    // First delivery only, claimed in the same transaction as the row it
    // writes: the audit ledger is append-only, so a redelivery would record the
    // same late failure twice, and a claim committed ahead of a failed append
    // would lose the record of it altogether.
    const recorded = runNoopSideEffectOnce(event, () => {
      appendAuditEntry({
        actionType: 'payment.recurring_charge_declined',
        actorType: 'system',
        actorMemberId: null,
        entityType: 'recurring_donation_subscription',
        entityId: sub.id,
        reasonText: 'the donation had already ended when the failed charge was reported',
        metadata: {
          member_id: sub.member_id,
          stripe_event_id: event.id,
          stripe_invoice_id: invoiceId,
          stripe_subscription_id: stripeSubscriptionId,
        },
      });
    });
    return { outcome: recorded ? 'ignored' : 'duplicate' };
  }

  const now = new Date().toISOString();
  // Older than what the row already reflects: the failure is reported and
  // counted, and the row keeps the provider's later status and watermark.
  const stale = eventIsStaleForSubscription(sub, event);

  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    if (stale) {
      subsDb.countLateFailure.run(now, 'payment_service', sub.id);
    } else {
      subsDb.markPastDue.run(now, event.id, event.createdAt, now, 'payment_service', sub.id);
    }
    recordSubscriptionTransition({
      subscriptionId: sub.id,
      memberId: sub.member_id,
      stripeSubscriptionId,
      stripeEventId: event.id,
      stripeInvoiceId: invoiceId,
      eventType: event.type,
      lifecycleEventCode: 'charge_failed',
      oldStatus: sub.status,
      newStatus: stale ? sub.status : 'past_due',
      // The platform runs no retry of its own; the dunning schedule configured
      // in the Stripe Dashboard governs every further attempt.
      reasonText: 'stripe reported a failed renewal charge',
    });
    appendAuditEntry({
      // Named "declined" rather than "failed": a renewal charge Stripe could not
      // collect is an ordinary donor-side event (an expired card, usually), not a
      // platform fault for an operator to act on, so it must not travel the
      // operational-error path that raises the error alarm.
      actionType: 'payment.recurring_charge_declined',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'recurring_donation_subscription',
      entityId: sub.id,
      reasonText: null,
      metadata: {
        member_id: sub.member_id,
        stripe_event_id: event.id,
        stripe_invoice_id: invoiceId,
        stripe_subscription_id: stripeSubscriptionId,
        failure_count: sub.failure_count + 1,
      },
    });
    // Surfaced on the admin dashboard as a payments work-queue item. Raised
    // inside the claim, beside the status change it reports: raised after the
    // commit, a failed insert would let the redelivery return early as a
    // duplicate and the declined charge would reach no administrator.
    workQueueService.enqueue({
      actorId: 'system',
      taskType: 'recurring_donation_charge_declined',
      entityType: 'recurring_donation_subscription',
      entityId: sub.id,
      reasonText: 'A recurring donation renewal charge failed at Stripe.',
      detailText: [
        `Subscription ${stripeSubscriptionId}`,
        `amount ${formatAmount(sub.amount_cents, sub.currency)}`,
        invoiceId === null ? null : `invoice ${invoiceId}`,
        `charge failed on ${event.createdAt.slice(0, 10)}`,
      ]
        .filter((part) => part !== null)
        .join('; '),
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  const updated = subsDb.findById.get(sub.id) as RecurringSubscriptionRow;
  // Keyed on the event: a late failure leaves the row's status time where it
  // was, and two of them would otherwise share one notice.
  enqueueSubscriptionEmail(updated, 'donation_subscription_charge_failed', event.id);
  return { outcome: 'processed' };
}

function handleSubscriptionDeleted(event: StripeWebhookEvent): WebhookOutcome {
  const found = loadSubscription(subscriptionEventSubscriptionId(event));
  if (!found) {
    // Stripe does not guarantee delivery order, so a cancellation can arrive
    // before the creation it follows. Acknowledging one of ours here would
    // claim the event id and lose the cancellation permanently, leaving a dead
    // subscription looking live; asking for redelivery costs nothing.
    if (subscriptionEventIsOurs(event)) {
      throw new RecoverableWebhookError(
        `subscription ${subscriptionEventSubscriptionId(event)} is not mirrored yet (event ${event.id})`,
      );
    }
    return recordIdempotentNoop(event, 'ignored');
  }
  const { row: sub, stripeSubscriptionId } = found;
  if (sub.status === 'canceled') return recordIdempotentNoop(event, 'duplicate');

  // Stripe ends a subscription both when somebody asked for it and when dunning
  // is exhausted. The recorded intent tells the two apart, and so does the
  // provider's own reason, which covers an end whose event arrives before this
  // platform has recorded the request behind it.
  const details = eventObject(event).cancellation_details as { reason?: unknown } | null | undefined;
  const requested = sub.is_cancel_at_period_end === 1 || details?.reason === 'cancellation_requested';
  const now = new Date().toISOString();
  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    subsDb.markCanceled.run(now, now, event.id, event.createdAt, now, 'payment_service', sub.id);
    recordSubscriptionTransition({
      subscriptionId: sub.id,
      memberId: sub.member_id,
      stripeSubscriptionId,
      stripeEventId: event.id,
      stripeInvoiceId: null,
      eventType: event.type,
      lifecycleEventCode: 'canceled',
      oldStatus: sub.status,
      newStatus: 'canceled',
      reasonText: requested
        ? 'the requested cancellation took effect'
        : 'stripe ended the subscription after exhausting retries',
    });
    appendAuditEntry({
      actionType: 'payment.recurring_donation_canceled',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'recurring_donation_subscription',
      entityId: sub.id,
      reasonText: null,
      metadata: {
        member_id: sub.member_id,
        stripe_event_id: event.id,
        stripe_subscription_id: stripeSubscriptionId,
        member_requested: requested,
      },
    });
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };

  const canceled = subsDb.findById.get(sub.id) as RecurringSubscriptionRow;
  enqueueSubscriptionEmail(canceled, 'donation_subscription_canceled', GIFT_ENDED_OCCURRENCE);
  // Best-effort like every other notice after the commit: the cancellation is
  // already recorded, so a failed alert is logged, never answered as an error.
  try {
    emailService.sendToAdmins({
      template: 'admin_recurring_donation_ended',
      params: {
        referenceId: sub.id,
        amountDisplay: formatAmount(sub.amount_cents, sub.currency),
        cancelRequested: requested,
      },
      idempotencyKeyPrefix: `recurring-donation-ended:${sub.id}`,
    });
  } catch (err) {
    logger.error('recurring donation ended admin alert enqueue failed', {
      ...describeError(err),
      subscriptionId: sub.id,
    });
  }
  return { outcome: 'processed' };
}

/**
 * Records the payment intent that settled a subscription invoice on the
 * payment row booked from that invoice.
 *
 * A subscription charge is booked from the invoice, so its row needs the intent
 * id as well as the invoice id. That matters at refund time: a refund arrives as
 * a charge carrying its payment intent and nothing else, and the charge has no
 * invoice reference at the API version this codebase pins. With no intent on
 * the row there is nothing to match on, so every refund of a recurring donation
 * would land in the unattributable pile and the member's history would go on
 * showing the charge as settled. The invoice events cannot supply it: the
 * invoice carries no top-level intent at this version, and its payments list
 * is returned only when expanded, which a webhook payload never is. This event
 * is the provider's own record of one payment against one invoice, and it
 * names the intent.
 *
 * The row is the invoice's single payment row, and the intent is written only
 * where none is recorded yet. A row already carrying another intent keeps it,
 * as does an intent already recorded on a different payment: re-pointing either
 * would detach a later refund from the money it actually reverses, and no
 * redelivery could change the answer, so the event is acknowledged with a
 * warning rather than retried. The provider raises this event and the invoice
 * events together, in no fixed order, so an invoice with no row yet is asked
 * for again: its invoice event may simply not have been booked. Nothing in this
 * payload says whose invoice it is, so that rule cannot tell this platform's
 * invoices from any other; an event that could never apply is acknowledged
 * instead, namely one naming no intent (an invoice paid out of band, which
 * reports a charge or a payment record) or one that moved no money, for which
 * no row is ever booked.
 */
function handleInvoicePaymentPaid(event: StripeWebhookEvent): WebhookOutcome {
  const obj = eventObject(event);
  const invoiceId = stripeIdFrom(obj.invoice);
  const payment = obj.payment as { type?: unknown; payment_intent?: unknown } | undefined;
  const paymentIntentId =
    payment?.type === 'payment_intent' ? stripeIdFrom(payment.payment_intent) : null;
  if (invoiceId === null || paymentIntentId === null) {
    return recordIdempotentNoop(event, 'ignored');
  }

  const recorded = paymentsDb.findByStripeInvoiceId.get(invoiceId) as PaymentRow | undefined;
  if (!recorded) {
    if (typeof obj.amount_paid === 'number' && obj.amount_paid <= 0) {
      return recordIdempotentNoop(event, 'ignored');
    }
    throw new RecoverableWebhookError(
      `no payment row booked yet for invoice ${invoiceId} (event ${event.id})`,
    );
  }
  if (recorded.stripe_payment_intent_id === paymentIntentId) {
    return recordIdempotentNoop(event, 'duplicate');
  }

  const holder = paymentsDb.findByPaymentIntentId.get(paymentIntentId) as PaymentRow | undefined;
  if (recorded.stripe_payment_intent_id !== null || holder !== undefined) {
    if (!claimEvent(event)) return { outcome: 'duplicate' };
    logger.warn('invoice payment names an intent that cannot be recorded on its row; acknowledged', {
      paymentId: recorded.id,
      stripeInvoiceId: invoiceId,
      eventId: event.id,
      reason: recorded.stripe_payment_intent_id !== null
        ? 'row already records another intent'
        : 'intent already recorded on another payment',
    });
    return { outcome: 'ignored' };
  }

  const claimed = transaction((): boolean => {
    if (!claimEvent(event)) return false;
    paymentsDb.setPaymentIntentIdIfNull.run(
      paymentIntentId, new Date().toISOString(), 'payment_service', recorded.id,
    );
    return true;
  });
  return { outcome: claimed ? 'processed' : 'duplicate' };
}

function handleSubscriptionUpdated(event: StripeWebhookEvent): WebhookOutcome {
  const found = loadSubscription(subscriptionEventSubscriptionId(event));
  if (!found) {
    // Same ordering hazard as the cancellation path above.
    if (subscriptionEventIsOurs(event)) {
      throw new RecoverableWebhookError(
        `subscription ${subscriptionEventSubscriptionId(event)} is not mirrored yet (event ${event.id})`,
      );
    }
    return recordIdempotentNoop(event, 'ignored');
  }
  const { row: sub, stripeSubscriptionId } = found;

  // An ended donation stays ended. A change reported against a subscription the
  // platform has already recorded as canceled cannot be applied without
  // contradicting the cancellation, and the row would then carry a cancellation
  // time while claiming to be live.
  if (sub.status === 'canceled') {
    // First delivery only, claimed in the same transaction, for the same reason
    // as the declined-charge path.
    const recorded = runNoopSideEffectOnce(event, () => {
      appendAuditEntry({
        actionType: 'payment.recurring_donation_updated',
        actorType: 'system',
        actorMemberId: null,
        entityType: 'recurring_donation_subscription',
        entityId: sub.id,
        reasonText: 'the donation had already ended when the change was reported',
        metadata: {
          member_id: sub.member_id,
          stripe_event_id: event.id,
          stripe_subscription_id: stripeSubscriptionId,
        },
      });
    });
    return { outcome: recorded ? 'ignored' : 'duplicate' };
  }
  if (eventIsStaleForSubscription(sub, event)) return recordIdempotentNoop(event, 'duplicate');

  const obj = eventObject(event);
  const rawStatus = obj.status;
  const nextStatus = mapStripeSubscriptionStatus(rawStatus) ?? sub.status;
  const items = (obj.items as { data?: Array<{ price?: { unit_amount?: unknown } }> } | undefined)
    ?.data;
  const rawAmount = items?.[0]?.price?.unit_amount;
  const nextAmount =
    typeof rawAmount === 'number' && Number.isInteger(rawAmount) && rawAmount > 0
      ? rawAmount
      : sub.amount_cents;

  // The provider's dashboard can set or clear this as readily as the member can
  // on their own page, and neither direction moves the status or the amount. A
  // change comparison that looked only at those two swallowed it: an
  // administrator un-cancelling left the row reading "ending after this period"
  // while the provider went on renewing and charging, and one setting it left
  // the flag clear, so the eventual deletion was reported to administrators as
  // the provider exhausting its retries rather than as the cancellation it was.
  //
  // An event the provider raised no later than this platform's own recorded
  // request still shows the gift as it was before, so its clear flag undoes
  // nothing; only a later one means somebody kept the gift going.
  const rawCancelAtPeriodEnd = obj.cancel_at_period_end;
  const predatesCancelRequest =
    sub.cancel_requested_at !== null && event.createdAt <= sub.cancel_requested_at;
  const nextCancelAtPeriodEnd =
    typeof rawCancelAtPeriodEnd === 'boolean' && !(predatesCancelRequest && !rawCancelAtPeriodEnd)
      ? (rawCancelAtPeriodEnd ? 1 : 0)
      : sub.is_cancel_at_period_end;

  // Collection paused at the provider is not one of the statuses it reports: the
  // subscription keeps reading active while collecting nothing. The `paused`
  // status exists for a different situation entirely, a trial ending with no
  // payment method, which this platform never creates, so watching only for that
  // meant the pause an administrator actually performs was invisible.
  const collectionPaused = obj.pause_collection !== null && obj.pause_collection !== undefined;

  if (
    nextStatus === sub.status &&
    nextAmount === sub.amount_cents &&
    nextCancelAtPeriodEnd === sub.is_cancel_at_period_end &&
    !collectionPaused
  ) {
    // Nothing moved, but the watermark must still advance, or an older change
    // delivered after this one reads as fresh and overwrites the row.
    transaction(() => {
      if (!claimEvent(event)) return;
      subsDb.advanceEventWatermark.run(
        event.id, event.createdAt, new Date().toISOString(), 'payment_service', sub.id, event.createdAt,
      );
    });
    return { outcome: 'duplicate' };
  }
  // A Dashboard edit that ends the subscription is recorded by the deleted
  // handler, which owns canceled_at; this one never writes that state.
  if (nextStatus === 'canceled') return recordIdempotentNoop(event, 'ignored');

  const now = new Date().toISOString();
  const claimed = transaction(() => {
    if (!claimEvent(event)) return false;
    subsDb.updateMirroredState.run(
      nextAmount, nextStatus, nextCancelAtPeriodEnd, nextCancelAtPeriodEnd, now,
      event.id, event.createdAt, now, 'payment_service', sub.id,
    );
    recordSubscriptionTransition({
      subscriptionId: sub.id,
      memberId: sub.member_id,
      stripeSubscriptionId,
      stripeEventId: event.id,
      stripeInvoiceId: null,
      eventType: event.type,
      lifecycleEventCode: 'updated',
      oldStatus: sub.status,
      newStatus: nextStatus,
      reasonText: 'stripe reported a subscription change',
    });
    appendAuditEntry({
      actionType: 'payment.recurring_donation_updated',
      actorType: 'system',
      actorMemberId: null,
      entityType: 'recurring_donation_subscription',
      entityId: sub.id,
      reasonText: null,
      metadata: {
        member_id: sub.member_id,
        stripe_event_id: event.id,
        stripe_subscription_id: stripeSubscriptionId,
        old_status: sub.status,
        new_status: nextStatus,
        old_amount_cents: sub.amount_cents,
        new_amount_cents: nextAmount,
        stripe_status: typeof rawStatus === 'string' ? rawStatus : null,
        old_cancel_at_period_end: sub.is_cancel_at_period_end,
        new_cancel_at_period_end: nextCancelAtPeriodEnd,
        collection_paused: collectionPaused,
      },
    });
    // A pause collects nothing but is not a failed charge, and the mirror has no
    // state that tells the two apart. Raising it keeps a donation that has quietly
    // stopped paying from reading as an ordinary dunning problem that Stripe will
    // resolve on its own.
    //
    // Both shapes reach here. The provider's `paused` status covers a trial that
    // ended without a payment method; `pause_collection` is what an administrator
    // pausing collection in the dashboard actually sets, and it leaves the status
    // reading active.
    if (rawStatus === 'paused' || collectionPaused) {
      workQueueService.enqueue({
        actorId: 'system',
        taskType: 'recurring_donation_paused',
        entityType: 'recurring_donation_subscription',
        entityId: sub.id,
        reasonText: 'A recurring donation was paused at Stripe and is no longer collecting.',
        detailText: [
          `Subscription ${stripeSubscriptionId}`,
          `amount ${formatAmount(nextAmount, sub.currency)}`,
        ].join('; '),
      });
    }
    return true;
  });
  if (!claimed) return { outcome: 'duplicate' };
  return { outcome: 'processed' };
}

type SubscriptionEmailTemplate =
  | 'donation_subscription_started'
  | 'donation_subscription_cancel_requested'
  | 'donation_subscription_charge_failed'
  | 'donation_subscription_canceled';

/** A gift ends once, so its notice is keyed on the gift alone: the at-once
 *  cancellation and the provider's own event both send it, in either order, and
 *  the donor gets one. */
const GIFT_ENDED_OCCURRENCE = 'ended';

/** Best-effort notification about a subscription lifecycle step. Delivery never
 *  blocks or reverses the state change it reports: the member can always see the
 *  current state on their payment-history page. */
function enqueueSubscriptionEmail(
  sub: RecurringSubscriptionRow,
  template: SubscriptionEmailTemplate,
  occurrence: string = sub.status_updated_at,
): void {
  // Best-effort as a whole, the donor lookup included, for the reason the
  // receipt gives: the event has already committed.
  try {
    const contact = lookupMemberContact(sub.member_id);
    if (!contact) {
      // Mailing nothing to a member who is gone is the intended outcome, so it
      // is not a warning; a live donor with no address, below, is.
      logger.info('recurring donation notice skipped: donor is deceased or no longer an active member', {
        subscriptionId: sub.id,
        memberId: sub.member_id,
        template,
      });
      return;
    }
    if (!contact.loginEmail) {
      logger.warn('recurring donation notice skipped: member has no login_email', {
        subscriptionId: sub.id,
        memberId: sub.member_id,
        template,
      });
      return;
    }
    emailService.send({
      template,
      params: {
        amountDisplay: formatAmount(sub.amount_cents, sub.currency),
        referenceId: sub.id,
        // Rendered by the setup confirmation only. The date the gift was set
        // up, not the date of this notice, so a later lifecycle notice cannot
        // restate it as something that happened today.
        startedDate: formatDateDisplay(sub.created_at, { style: 'long' }),
      },
      recipientEmail: contact.loginEmail,
      recipientMemberId: sub.member_id,
      idempotencyKey: `${template}:${sub.id}:${occurrence}`,
    });
  } catch (err) {
    logger.error('recurring donation notice enqueue failed', {
      ...describeError(err),
      subscriptionId: sub.id,
      template,
    });
  }
}

function listRecurringDonationsForMember(memberId: string): RecurringSubscriptionRow[] {
  return subsDb.listByMember.all(memberId) as RecurringSubscriptionRow[];
}

function getPaymentHistoryForMember(memberId: string): PaymentHistoryItem[] {
  const rows = paymentsDb.listByMember.all(memberId) as Array<{
    id: string;
    created_at: string;
    payment_type: 'membership' | 'donation' | 'event_registration';
    amount_cents: number;
    currency: string;
    charged_amount: number | null;
    charged_currency: string | null;
    status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
    descriptor: string;
    purchased_tier_status: 'tier1' | 'tier2' | null;
    donation_note: string | null;
    recurring_subscription_id: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    paymentType: r.payment_type,
    amountCents: r.amount_cents,
    currency: r.currency,
    chargedAmount: r.charged_amount,
    chargedCurrency: r.charged_currency,
    status: r.status,
    descriptor: r.descriptor,
    purchasedTierStatus: r.purchased_tier_status,
    donationNote: r.donation_note,
    recurringSubscriptionId: r.recurring_subscription_id,
  }));
}

function getPaymentBySessionId(sessionId: string): PaymentRow | null {
  const row = paymentsDb.findBySessionId.get(sessionId) as PaymentRow | undefined;
  return row ?? null;
}

// ── Member-facing payment-page shaping ───────────────────────────────────────
//
// These compose the full PageViewModel for each payment page. The controller
// fetches the payment row (getPaymentBySessionId), enforces the ownership /
// session gate, and validates request-derived redirect targets (safe-path);
// it then passes the row plus the already-validated continueHref here and
// renders the result without augmenting it.

/**
 * Stub-mode confirm page for a recurring donation.
 *
 * The one-time page below resolves its amounts from the pending payments row. A
 * recurring checkout has no such row by design, so this shapes the same page
 * from the checkout session itself. Without it the whole recurring flow is
 * unreachable outside live mode, because the page would 404 before the member
 * ever reaches the confirm button.
 */
function getSubscriptionCheckoutPage(session: {
  sessionId: string;
  amountCents: number;
  currency: string;
}): PageViewModel<CheckoutContent> {
  return {
    seo:  { title: 'Confirm Donation' },
    page: { sectionKey: '', pageKey: 'payment_checkout', title: 'Confirm Donation' },
    content: {
      sessionId: session.sessionId,
      descriptor: 'Recurring Annual Donation',
      amountDisplay: `${formatAmount(session.amountCents, session.currency)} each year`,
      amountCents: session.amountCents,
      currency: session.currency,
      confirmHref: `/payments/checkout/${session.sessionId}/confirm`,
      cancelHref: `/payments/checkout/${session.sessionId}/cancel`,
      declineHref: `/payments/checkout/${session.sessionId}/decline`,
      tier: null,
      stubOutcome: 'Confirming here records a successful payment.',
    },
  };
}

function getCheckoutPage(payment: PaymentRow): PageViewModel<CheckoutContent> {
  return {
    seo:  { title: 'Confirm Payment' },
    page: { sectionKey: '', pageKey: 'payment_checkout', title: 'Confirm Payment' },
    content: {
      sessionId: payment.stripe_checkout_session_id ?? '',
      descriptor: payment.descriptor,
      amountCents: payment.amount_cents,
      currency: payment.currency,
      amountDisplay: paymentAmountDisplay(payment),
      confirmHref: `/payments/checkout/${payment.stripe_checkout_session_id}/confirm`,
      cancelHref: `/payments/checkout/${payment.stripe_checkout_session_id}/cancel`,
      declineHref: `/payments/checkout/${payment.stripe_checkout_session_id}/decline`,
      tier: payment.purchased_tier_status,
      // What confirming applies depends on what the checkout pays for.
      stubOutcome: payment.payment_type === 'membership'
        ? 'Confirming here records a successful payment and applies the membership tier change.'
        : payment.payment_type === 'event_registration'
          ? 'Confirming here records a successful payment and confirms the event registration.'
          : 'Confirming here records a successful payment.',
    },
  };
}

/** What the payment page says of a registration that no longer holds a place. */
const REGISTRATION_ENDED: Record<string, string> = {
  canceled: 'Your registration was canceled.',
  event_canceled: 'This event was canceled.',
};

/** What a payment that closed unpaid did not do. Says "this payment", because a
 *  later one may since have bought the membership or the place. */
const UNPAID_EFFECT: Record<PaymentRow['payment_type'], string> = {
  membership: 'It did not change your membership.',
  event_registration: 'It did not confirm your registration.',
  donation: '',
};

/** What a settled registration fee did. The member may have withdrawn, or been
 *  withdrawn, since, or the event may have been canceled; a place registered
 *  again under a later payment is not this payment's to describe. */
function registrationEffect(paymentId: string): string {
  const status = registrationStatusForPayment(paymentId);
  if (status === 'confirmed') return 'Your registration is confirmed.';
  return REGISTRATION_ENDED[status ?? ''] ?? '';
}

function getPaymentSuccessPage(
  payment: PaymentRow,
  continueHref: string,
): PageViewModel<SuccessContent> {
  // A member can open this page again long after paying, or for a payment that
  // never went through, so it says what the payment did rather than assuming it
  // stood.
  if (payment.status === 'canceled' || payment.status === 'failed' || payment.status === 'refunded') {
    const refunded = payment.status === 'refunded';
    const title = refunded ? 'Payment Refunded' : 'Payment Not Completed';
    return {
      seo:  { title },
      page: { sectionKey: '', pageKey: 'payment_success', title },
      content: {
        paymentId: payment.id,
        paymentType: payment.payment_type,
        purchasedTierStatus: payment.purchased_tier_status,
        amountDisplay: paymentAmountDisplay(payment),
        message: refunded ? 'This payment was refunded.' : 'This payment was not completed.',
        benefits: refunded ? '' : UNPAID_EFFECT[payment.payment_type],
        continueHref,
        continueLabel: paymentContinueLabel(continueHref),
      },
    };
  }
  // The browser can reach the success URL before the provider webhook lands
  // (live mode), so the row may still be 'pending' with the tier ungranted.
  // The page must not claim activation yet; the webhook stays the only
  // state mutator, this is display shaping only.
  if (payment.status === 'pending') {
    return {
      seo:  { title: 'Payment Processing' },
      page: { sectionKey: '', pageKey: 'payment_success', title: 'Payment Processing' },
      content: {
        paymentId: payment.id,
        paymentType: payment.payment_type,
        purchasedTierStatus: payment.purchased_tier_status,
        amountDisplay: paymentAmountDisplay(payment),
        message: 'Your payment is processing.',
        benefits: payment.payment_type === 'membership'
          ? "We'll activate your membership as soon as your payment is confirmed. You can refresh this page to check for updates."
          : payment.payment_type === 'event_registration'
            ? REGISTRATION_ENDED[registrationStatusForPayment(payment.id) ?? '']
              ?? "We'll confirm your registration as soon as your payment is confirmed. You can refresh this page to check for updates."
            : 'You can refresh this page to check for updates.',
        continueHref,
        continueLabel: paymentContinueLabel(continueHref),
      },
    };
  }
  const { message, benefits } = payment.payment_type === 'membership'
    ? membershipSuccessMessage(tierGrantedBy(payment))
    : payment.payment_type === 'event_registration'
      ? { message: 'Payment received.', benefits: registrationEffect(payment.id) }
      : { message: 'Payment received.', benefits: '' };
  return {
    seo:  { title: 'Payment Confirmed' },
    page: { sectionKey: '', pageKey: 'payment_success', title: 'Payment Confirmed' },
    content: {
      paymentId: payment.id,
      paymentType: payment.payment_type,
      purchasedTierStatus: payment.purchased_tier_status,
      amountDisplay: paymentAmountDisplay(payment),
      message,
      benefits,
      continueHref,
      continueLabel: paymentContinueLabel(continueHref),
    },
  };
}

/**
 * Where the cancel landing sends a member whose payment actually went through,
 * or null to show the cancel page.
 *
 * The provider sends the browser to the cancel URL from a checkout page the
 * member left, but a member can also arrive there for a session they paid (a
 * back button, a second tab), and the cancel page would then tell them they
 * were not charged. A payment the provider settled, or later refunded, goes to
 * its confirmation instead. A pending row stays on the cancel page: that is the
 * ordinary state of a checkout the member walked away from, which stays open
 * until its own expiry, and the confirmation page would tell them it is
 * processing. A yearly gift has no payment row under its session, so the
 * member's own subscription answers for it, by the same rule. Display routing
 * only; nothing is written.
 */
function getPaymentCancelRedirect(
  payment: PaymentRow | null,
  opts: { sessionId: string; memberId: string; continueHref: string },
): string | null {
  const returnTo = `&returnTo=${encodeURIComponent(opts.continueHref)}`;
  if (!payment) {
    const gift = opts.sessionId
      ? subsDb.findByCheckoutSessionId.get(opts.sessionId) as RecurringSubscriptionRow | undefined
      : undefined;
    // The provider's own id is what tells a gift that went through from a
    // checkout still open or closed unpaid, neither of which ever gets one.
    if (!gift || gift.member_id !== opts.memberId || gift.stripe_subscription_id === null) return null;
    return `/payments/success?ref=${encodeURIComponent(gift.id)}${returnTo}`;
  }
  if (!payment.stripe_checkout_session_id) return null;
  if (payment.status !== 'succeeded' && payment.status !== 'refunded') return null;
  return `/payments/success?session_id=${encodeURIComponent(payment.stripe_checkout_session_id)}${returnTo}`;
}

/**
 * The label of the control leaving a payment result page, naming where it
 * goes: the member's profile, the usual return, or else the page the member
 * set out from.
 */
export function paymentContinueLabel(continueHref: string): string {
  return /^\/members\/[^/?#]+$/.test(continueHref)
    ? 'Continue to Your Profile'
    : 'Return to the Previous Page';
}

function getPaymentCancelPage(
  payment: PaymentRow | null,
  opts: { continueHref: string; slug: string },
): PageViewModel<CancelContent> {
  // The retry affordance posts to the POST-only purchase-tier route, so it is
  // shaped as form fields (action + hidden inputs), not a GET href.
  const tryAgain =
    payment && payment.payment_type === 'membership' && payment.purchased_tier_status
      ? {
          action: `/members/${opts.slug}/purchase-tier`,
          tier: payment.purchased_tier_status,
          returnTo: opts.continueHref,
        }
      : null;
  const reason: CancelContent['reason'] =
    payment?.status === 'failed' ? 'failed' :
    payment?.status === 'canceled' ? 'canceled' : 'unknown';
  // The reassurance has to match what the member was actually buying. A donor
  // who abandons checkout is told nothing about a membership tier, because they
  // were not changing one; saying so reads as a reply to someone else's question
  // and leaves them unsure whether they were charged.
  const reassurance = payment?.payment_type === 'membership'
    ? 'Your membership tier has not changed.'
    : 'You have not been charged.';
  const message = reason === 'failed'
    ? `Your payment could not be completed. ${reassurance}`
    : `Your payment was not completed. ${reassurance}`;
  return {
    seo:  { title: 'Payment Not Completed' },
    page: { sectionKey: '', pageKey: 'payment_cancel', title: 'Payment Not Completed' },
    content: {
      reason, message, continueHref: opts.continueHref,
      continueLabel: paymentContinueLabel(opts.continueHref), tryAgain,
    },
  };
}

/** A yearly gift whose checkout closed unpaid: canceled without the provider
 *  ever confirming a subscription behind it. */
function neverStarted(sub: RecurringSubscriptionRow): boolean {
  return sub.status === 'canceled' && sub.stripe_subscription_id === null;
}

const SUBSCRIPTION_STATUS_LABELS: Record<SubscriptionStatus, string> = {
  // A row still unconfirmed never reaches the member's page: the history
  // statement filters it out. The label is what a gift that never started
  // reads as once its checkout has closed.
  incomplete: 'Not completed',
  active: 'Active',
  past_due: 'Payment overdue',
  canceled: 'Ended',
};

function shapeRecurringRow(
  sub: RecurringSubscriptionRow,
  memberKey: string,
): RecurringDonationRow {
  const isLive = sub.status !== 'canceled';
  const isCancelPending = isLive && sub.is_cancel_at_period_end === 1;
  return {
    reference: sub.id,
    startedDate: sub.started_at.slice(0, 10),
    amountDisplay: formatAmount(sub.amount_cents, sub.currency),
    // An overdue gift ends at once, with no paid period left to run, so it keeps
    // its own status until the provider reports the end.
    // A closed checkout the provider never confirmed is a gift that never ran,
    // so it reads as not completed rather than as one that ended.
    statusLabel: isCancelPending && sub.status !== 'past_due'
      ? 'Ending after this period'
      : SUBSCRIPTION_STATUS_LABELS[neverStarted(sub) ? 'incomplete' : sub.status],
    noteDisplay: sub.donation_note ?? '',
    showCancel: isLive && !isCancelPending,
    cancelHref: `/members/${memberKey}/recurring-donations/${sub.stripe_subscription_id}/cancel`,
    isCancelPending,
  };
}

/**
 * Confirmation page for a recurring donation, which has no payments row to
 * resolve by checkout-session id until its first invoice arrives.
 *
 * The browser redirect from checkout races Stripe's webhook: once the provider
 * has confirmed the subscription the member sees it confirmed; before then they
 * see their amount and a truthful "being set up" message rather than a
 * not-found page after having just paid. Presence of the row is not the test,
 * because checkout writes it before the redirect and it is therefore always
 * there by the time this page renders; the test is whether the provider has
 * confirmed it. The address can be reopened long afterwards, so a gift that is
 * ending or has ended says so instead of promising a renewal, and a checkout
 * that closed unpaid says what the cancel page says. A reference naming another member's subscription is
 * indistinguishable from an unknown one: both show the generic being-set-up
 * page, so the parameter reveals nothing about who owns a subscription.
 */
function getDonationSuccessPage(
  memberId: string,
  subscriptionRef: string,
  continueHref: string,
): PageViewModel<SuccessContent> | null {
  if (!subscriptionRef.startsWith('rds_')) return null;
  const sub = subsDb.findById.get(subscriptionRef) as RecurringSubscriptionRow | undefined;

  // Confirmed only for the owner's own mirrored subscription; the owner sees
  // their amount before that too. A missing row and a row owned by someone else
  // both fall through to the same generic page with no amount, so the reference
  // cannot be used to probe another member's subscription.
  const own = sub !== undefined && sub.member_id === memberId ? sub : undefined;
  const abandoned = own !== undefined && neverStarted(own);
  const { message, benefits } = donationSuccessText(own, abandoned);
  const title = abandoned ? 'Payment Not Completed' : 'Thank You';
  return {
    seo: { title },
    page: { sectionKey: '', pageKey: 'payment_success', title },
    content: {
      paymentId: subscriptionRef,
      paymentType: 'donation',
      purchasedTierStatus: null,
      amountDisplay: own
        ? describeCharge(formatAmount(own.amount_cents, own.currency), {
            chargedAmount: null, chargedCurrency: null, isYearlyCharge: true,
          })
        : '',
      message,
      benefits,
      continueHref,
      continueLabel: paymentContinueLabel(continueHref),
    },
  };
}

/** What the confirmation page says of a yearly gift, by the state it is in now. */
function donationSuccessText(
  own: RecurringSubscriptionRow | undefined,
  abandoned: boolean,
): Pick<SuccessContent, 'message' | 'benefits'> {
  if (!own || own.status === 'incomplete') {
    return {
      message: 'Thank you. Your recurring annual donation is being set up.',
      benefits: 'It will appear on your Payment History shortly. You can cancel it at any time from there.',
    };
  }
  if (abandoned) {
    return { message: 'Your payment was not completed. You have not been charged.', benefits: '' };
  }
  if (own.status === 'canceled' || own.is_cancel_at_period_end === 1) {
    return {
      message: own.status === 'canceled'
        ? RECURRING_DONATION_ALREADY_ENDED
        : 'Your recurring donation has been cancelled.',
      benefits: 'You will not be charged again, and any period you have already given still counts.',
    };
  }
  return {
    message: 'Your recurring annual donation is set up.',
    benefits: 'It renews each year until you cancel it, and you can cancel at any time from your Payment History.',
  };
}

const PAYMENT_TYPE_LABEL = {
  donation: 'Donation',
  membership: 'Membership',
  event_registration: 'Event Registration',
} as const;

/** What each stored payment status is called on the member's own history. A
 *  pending row is a checkout still open at the provider; canceled is one the
 *  member walked away from or that expired. */
const PAYMENT_STATUS_LABEL = {
  pending: 'Awaiting payment',
  succeeded: 'Paid',
  failed: 'Failed',
  canceled: 'Not completed',
  refunded: 'Refunded',
} as const;

/**
 * The ids of the charges that opened a recurring donation, one per subscription.
 *
 * Stripe bills the first period on subscription creation, so the opening charge
 * is an ordinary invoice indistinguishable from a renewal in the row itself.
 * The history arrives newest-first, so the last row seen for a subscription is
 * its oldest charge, and that is the one the member set the donation up with.
 */
function openingChargeIds(items: PaymentHistoryItem[]): Set<string> {
  const oldestBySubscription = new Map<string, string>();
  for (const p of items) {
    if (p.recurringSubscriptionId) oldestBySubscription.set(p.recurringSubscriptionId, p.id);
  }
  return new Set(oldestBySubscription.values());
}

/**
 * What the item cell says. A donation's stored descriptor is the same neutral
 * label for the opening charge and every renewal, so the cycle is spelled out
 * here, where the row knows which of the two it is. The note is a column of its
 * own and renders in its own cell.
 */
function historyItemText(p: PaymentHistoryItem, isOpeningCharge: boolean): string {
  if (p.paymentType !== 'donation') return p.descriptor;
  if (!p.recurringSubscriptionId) return 'Donation';
  return isOpeningCharge
    ? 'Recurring Annual Donation (first payment)'
    : 'Recurring Annual Donation (annual renewal)';
}

function getPaymentHistoryPage(
  memberId: string,
  memberKey: string,
  opts: { cancelConfirmed?: boolean; outcome?: OutcomeNoticeView | null } = {},
): PageViewModel<PaymentHistoryContent> {
  const items = getPaymentHistoryForMember(memberId);
  const opening = openingChargeIds(items);
  const rows: PaymentHistoryRow[] = items.map((p) => ({
    date: p.createdAt.slice(0, 10),
    typeLabel: PAYMENT_TYPE_LABEL[p.paymentType],
    statusLabel: PAYMENT_STATUS_LABEL[p.status],
    descriptor: historyItemText(p, opening.has(p.id)),
    noteDisplay: p.donationNote ?? '',
    amountDisplay: describeCharge(formatAmount(p.amountCents, p.currency), {
      chargedAmount: p.chargedAmount,
      chargedCurrency: p.chargedCurrency,
      isYearlyCharge: p.recurringSubscriptionId !== null,
    }),
    reference: p.id,
  }));
  const recurringRows = listRecurringDonationsForMember(memberId).map((s) =>
    shapeRecurringRow(s, memberKey),
  );
  return {
    seo:  { title: 'Payment History' },
    page: { sectionKey: 'members', pageKey: 'member_payment_history', title: 'Payment History' },
    navigation: { contextLinks: [{ label: 'Back to My Profile', href: `/members/${memberKey}` }] },
    content: {
      memberKey,
      rows,
      recurringRows,
      hasRecurring: recurringRows.length > 0,
      donateHref: '/donate',
      cancelConfirmed: opts.cancelConfirmed ?? false,
      outcome: opts.outcome ?? null,
    },
  };
}

/**
 * The confirm page shown before a member cancels one of their own recurring
 * donations. Cancelling stops money, so the history page's control opens this
 * page and only its button posts. Returns null when the subscription is not the
 * member's, is unknown, or can no longer be cancelled (already ended or already
 * ending), so the controller answers 404 the same way in each case.
 */
function getRecurringCancelConfirmPage(
  memberId: string,
  memberKey: string,
  stripeSubscriptionId: string,
): PageViewModel<RecurringCancelConfirmContent> | null {
  const sub = listRecurringDonationsForMember(memberId)
    .find((s) => s.stripe_subscription_id === stripeSubscriptionId);
  if (!sub) return null;
  const row = shapeRecurringRow(sub, memberKey);
  if (!row.showCancel) return null;
  return {
    seo:  { title: 'Cancel Recurring Donation', noindex: true },
    page: { sectionKey: 'members', pageKey: 'member_recurring_cancel_confirm', title: 'Cancel Recurring Donation' },
    content: {
      amountDisplay: row.amountDisplay,
      startedDate: row.startedDate,
      noteDisplay: row.noteDisplay,
      cancelHref: row.cancelHref,
      backHref: `/members/${memberKey}/payments`,
    },
  };
}

function getDonatePage(
  memberId: string,
  opts: {
    returnTo?: unknown;
    formError?: string | null;
    submitted?: DonateSubmitted;
    fieldErrors?: Record<string, string>;
  } = {},
): PageViewModel<DonateContent> {
  const submitted = opts.submitted ?? {};
  const profile = lookupDonorProfile(memberId);
  const hasActiveRecurring = listRecurringDonationsForMember(memberId).some(
    (s) => s.status !== 'canceled',
  );
  return {
    seo: {
      title: 'Donate',
      description: 'Support the International Footbag Players Association with a one-time or recurring annual donation.',
      noindex: true,
    },
    page: {
      sectionKey: 'members',
      pageKey: 'member_donate',
      title: 'Donate to IFPA',
      intro: 'Your donation supports IFPA and the events, records, and history work the association looks after.',
    },
    content: {
      action: '/donate',
      returnTo: safeReturnTo(opts.returnTo, `/members/${profile.slug}`),
      suggestedAmounts: DONATION_SUGGESTED_CENTS.map((cents) => ({
        cents,
        label: formatAmount(cents, CURRENCY),
        checked: submitted.amountChoice === String(cents),
      })),
      customAmountChecked: submitted.amountChoice === 'custom',
      customAmountValue: submitted.customAmount ?? '',
      recurringYearly: submitted.recurring === 'yes',
      noteValue: submitted.note ?? '',
      minAmountDisplay: formatAmount(DONATION_MIN_CENTS, CURRENCY),
      maxAmountDisplay: formatAmount(DONATION_MAX_CENTS, CURRENCY),
      noteMaxChars: DONATION_NOTE_MAX_CHARS,
      hasActiveRecurring,
      paymentHistoryHref: `/members/${profile.slug}/payments`,
      formError: opts.formError ?? null,
      fieldErrors: opts.fieldErrors ?? {},
    },
  };
}

// ── Donations ────────────────────────────────────────────────────────────────

/**
 * Opens checkout for a one-time or recurring annual donation.
 *
 * A one-time gift writes its `pending` payments row immediately and is carried
 * to a terminal status by the same `payment_intent.*` handlers that serve
 * membership purchases. A recurring gift writes its subscription row here too,
 * in the opening `incomplete` state, carrying the checkout session and the
 * correlation id that is also stamped into the Stripe Subscription's metadata.
 * `customer.subscription.created` promotes that row; `checkout.session.expired`
 * closes it out. Both paths therefore leave a local trace from the moment
 * checkout opens, and neither depends on the member coming back.
 */
async function startDonation(
  memberId: string,
  rawAmount: DonationAmountInput,
  comment: unknown,
  recurring: boolean,
  returnTo: unknown,
): Promise<StartDonationResult> {
  // Same kill-switch, checked in the same position, as a membership purchase: a
  // paused platform opens no Stripe session and does no member lookup.
  if (readIntConfig('payments_paused', 0) === 1) {
    throw new ServiceUnavailableError(
      'Donations are temporarily unavailable. Please try again later.',
    );
  }

  const amount = parseDonationAmount(rawAmount);
  const profile = lookupDonorProfile(memberId);
  const note = normalizeDonationNote(comment);

  // A repeated submit of the same gift (a double click, a back-button re-post,
  // a second tab) goes back to the checkout the first submit opened while the
  // donor can still complete it, rather than opening a second session at the
  // provider. Checked before the throttle, because a repeat spends nothing;
  // writes nothing. A checkout that has closed falls through to a new one.
  const findOpen = () => (recurring ? subsDb.findIncompleteForMember : paymentsDb.findPendingDonationForMember)
    .get(memberId, amount, note) as { id: string; session_id: string | null } | undefined;
  const open = findOpen();
  if (open?.session_id) {
    const redirectUrl = await reopenCheckout(open.session_id, DONATION_CHECKOUT_UNSETTLED);
    if (redirectUrl) {
      return { redirectUrl, sessionId: open.session_id, reference: open.id };
    }
  }

  // Throttle before the checkout-session call, because every attempt creates a
  // real session at Stripe in live mode and an unthrottled burst leaves orphans.
  const rateLimitKey = `donate:${memberId}`;
  const rlMax = readIntConfig('donation_rate_limit_per_hour', 20);
  const rl = rateLimitHit(rateLimitKey, rlMax, 60);
  if (!rl.allowed) {
    throw new RateLimitedError(
      'Too many donation attempts. Please try again later.',
      rl.retryAfterSeconds,
    );
  }

  // The same gift whose checkout no longer opens may have been paid at the
  // provider while its confirmation is still on the way. Opening another would
  // let the donor pay the one gift twice, so the provider is asked: a session it
  // holds expired falls through to a new checkout, and one it holds paid, or
  // could not be asked about, is refused until its confirmation settles it.
  if (open?.session_id && !await closeCheckout(open.session_id, null)) {
    // Refused before any session opened, so the attempt is given back.
    rateLimitRefund(rateLimitKey);
    throw new ConflictError(DONATION_CHECKOUT_UNSETTLED);
  }

  // Inside the transaction that would record this gift: an overlapping submit
  // of the same gift may have recorded it while this one waited on the
  // provider. Then the session this request opened is closed rather than left
  // open, and the donor goes to the other submit's checkout. The lookup is
  // newest first, so the row this request already found expired above is not
  // mistaken for one.
  const findNewerOpen = () => {
    const found = findOpen();
    return found && found.id !== open?.id ? found : undefined;
  };
  const sendToWinner = async (
    winner: { id: string; session_id: string | null },
    ownSessionId: string,
  ): Promise<StartDonationResult> => {
    await closeCheckout(ownSessionId, null);
    // The session this request opened is closed again either way, so it spent
    // nothing the throttle exists to bound, whether or not the winner reopens.
    rateLimitRefund(rateLimitKey);
    const redirectUrl = winner.session_id ? await reopenCheckout(winner.session_id) : null;
    if (!redirectUrl || !winner.session_id) throw new ConflictError(DONATION_CHECKOUT_UNSETTLED);
    return { redirectUrl, sessionId: winner.session_id, reference: winner.id };
  };

  const safeReturn = safeReturnTo(returnTo, `/members/${profile.slug}`);
  const descriptor = donationDescriptor(recurring);
  const adapter = getPaymentAdapter();

  if (recurring) {
    const subscriptionRecordId = newSubscriptionId();
    const openedAt = new Date().toISOString();
    const result = await openNewCheckout(memberId, () => adapter.createSubscriptionCheckoutSession({
      memberId,
      paymentId: subscriptionRecordId,
      amountCents: amount,
      currency: CURRENCY,
      comment: note,
      // Keeps a repeat donor on the one Stripe Customer their first recurring
      // donation established, rather than minting a duplicate per donation.
      stripeCustomerId: profile.stripeCustomerId,
      successUrl: buildSuccessUrl(safeReturn, subscriptionRecordId),
      cancelUrl: buildCancelUrl(safeReturn),
      // Mirrored onto the Stripe Subscription, so customer.subscription.created
      // carries everything the handler needs to insert the local row without a
      // placeholder row existing beforehand.
      // The note is not repeated here: the adapter already carries it once, as
      // `comment`, which is the key the created-subscription handler reads.
      metadata: {
        subscriptionRecordId,
        memberId,
        amountCents: String(amount),
      },
    }));

    // Written after the provider call and before the redirect, exactly as the
    // one-time path below orders its own insert. The row opens 'incomplete'
    // and carries no provider identifiers yet: the customer and the
    // subscription are minted during checkout, and the session id is the only
    // handle this gift has until customer.subscription.created promotes it.
    const recurringWinner = transaction(() => {
      const winner = findNewerOpen();
      if (winner) return winner;
      subsDb.insertPendingSubscription.run(
        subscriptionRecordId,
        openedAt, memberId, openedAt, memberId,
        memberId,
        profile.stripeCustomerId,
        result.sessionId,
        amount, CURRENCY,
        openedAt, openedAt,
        note,
      );

      appendAuditEntry({
        actionType: 'payment.donation_checkout_started',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'recurring_donation_subscription',
        entityId: subscriptionRecordId,
        reasonText: null,
        metadata: {
          recurring: true,
          amount_cents: amount,
          currency: CURRENCY,
          session_id: result.sessionId,
        },
      });
      return null;
    });
    if (recurringWinner) return sendToWinner(recurringWinner, result.sessionId);

    return {
      redirectUrl: result.redirectUrl,
      sessionId: result.sessionId,
      reference: subscriptionRecordId,
    };
  }

  const paymentId = newPaymentId();
  const now = new Date().toISOString();
  const result = await openNewCheckout(memberId, () => adapter.createCheckoutSession({
    memberId,
    paymentId,
    amountCents: amount,
    currency: CURRENCY,
    descriptor,
    paymentType: 'donation',
    successUrl: buildSuccessUrl(safeReturn),
    cancelUrl: buildCancelUrl(safeReturn),
    stripeCustomerId: profile.stripeCustomerId,
    metadata: { paymentId, memberId },
  }));

  const oneTimeWinner = transaction(() => {
    const winner = findNewerOpen();
    if (winner) return winner;
    paymentsDb.insertDonationPayment.run(
      paymentId,
      now, memberId, now, memberId,
      memberId,
      amount, CURRENCY,
      descriptor,
      note,
      result.sessionId,
      result.paymentIntentId,
      result.livemode ? 1 : 0,
    );

    appendAuditEntry({
      actionType: 'payment.donation_checkout_started',
      actorType: 'member',
      actorMemberId: memberId,
      entityType: 'payment',
      entityId: paymentId,
      reasonText: null,
      metadata: {
        recurring: false,
        amount_cents: amount,
        currency: CURRENCY,
        session_id: result.sessionId,
        payment_intent_id: result.paymentIntentId,
      },
    });
    return null;
  });
  if (oneTimeWinner) return sendToWinner(oneTimeWinner, result.sessionId);

  return {
    redirectUrl: result.redirectUrl,
    sessionId: result.sessionId,
    reference: paymentId,
  };
}

/** What ended a gift when it was not the member cancelling it on its own page. */
type RecurringDonationEndCause =
  | { reason: 'account_deleted' }
  | { reason: 'member_deceased' | 'account_deleted_by_admin'; adminMemberId: string }
  // The account had already ended when the provider confirmed the gift, so no
  // person asked for this cancellation.
  | { reason: 'account_deleted' | 'member_deceased' | 'account_deleted_by_admin'; bySystem: true };

const CANCEL_CAUSE_TEXT: Record<RecurringDonationEndCause['reason'], string> = {
  account_deleted: 'because the member deleted the account',
  member_deceased: 'because the member was marked deceased',
  account_deleted_by_admin: 'because an administrator deleted the account',
};

/**
 * Requests cancellation of a member's recurring donation.
 *
 * A paid-up gift ends at its period end, so the donor keeps the period they
 * already paid for and no further charge occurs. A gift whose latest charge
 * failed ends at once: the provider would otherwise go on retrying that charge
 * and take the money after the donor was told they would not be charged again. A
 * gift whose account is being deleted ends at once whatever its state, even
 * where its period end was already asked for. The local status stays put either
 * way: only `customer.subscription.deleted` moves it to canceled, which is what
 * keeps local state a mirror of Stripe rather than a second opinion.
 *
 * Marking the member deceased and deleting the account end the gift through
 * this same path, passing `cause`. An administrator's act is recorded in the
 * ledger and the audit row under their own name and reason, and the system's
 * under the system's, so the trail never reads as the member's own request, and
 * the member's per-person throttle does not apply because the act that triggers
 * it commits once.
 */
async function cancelRecurringDonation(
  memberId: string,
  stripeSubscriptionId: string,
  cause?: RecurringDonationEndCause,
): Promise<
  | { status: 'cancel_requested' | 'already_requested' }
  | { status: 'already_held'; message: string }
> {
  const sub = subsDb.findByStripeSubscriptionId.get(stripeSubscriptionId) as
    | RecurringSubscriptionRow
    | undefined;
  // A subscription belonging to someone else is reported exactly as a missing
  // one, so the route cannot be used to probe for other members' donations.
  if (!sub || sub.member_id !== memberId) {
    throw new NotFoundError('recurring donation not found');
  }
  // A gift that has already ended is the outcome the member asked for, held
  // from another act, so it is reported as such rather than refused.
  if (sub.status === 'canceled') {
    return { status: 'already_held', message: RECURRING_DONATION_ALREADY_ENDED };
  }
  const adminMemberId = cause && 'adminMemberId' in cause ? cause.adminMemberId : null;
  const bySystem = cause !== undefined && 'bySystem' in cause;
  const byMember = adminMemberId === null && !bySystem;
  const accountDeleted = cause !== undefined && cause.reason !== 'member_deceased';
  // Judged on the recorded request, never on the period-end flag: the provider's
  // own event sets that flag too, and can land before the reply to the request
  // that caused it, which would leave the member's request unrecorded.
  if (sub.cancel_requested_at !== null && !accountDeleted) {
    return { status: 'already_requested' };
  }
  const endsNow = accountDeleted || sub.status === 'past_due';

  // Throttle before the provider call, the same way the two checkout entry
  // points do. This path is the one member-facing action that reaches Stripe on
  // every request, and its guard above is read before an await, so a rapid
  // double submit could otherwise call Stripe twice and append two rows to an
  // append-only ledger that documents one row per event.
  if (byMember) {
    const rlMax = readIntConfig('donation_rate_limit_per_hour', 20);
    const rl = rateLimitHit(`cancel-recurring:${memberId}`, rlMax, 60);
    if (!rl.allowed) {
      throw new RateLimitedError(
        'Too many cancellation attempts. Please try again later.',
        rl.retryAfterSeconds,
      );
    }
  }

  // Network call before the transaction: a Stripe failure must leave local state
  // untouched, so the member can retry against an unchanged row.
  const adapter = getPaymentAdapter();
  try {
    if (endsNow) await adapter.cancelSubscriptionNow(stripeSubscriptionId);
    else await adapter.cancelSubscriptionAtPeriodEnd(stripeSubscriptionId);
  } catch (err) {
    // The provider already ended the gift, or no longer holds it, and its
    // deletion event has not reached the mirror yet. What the member asked for
    // already holds, so nothing is recorded and the attempt is given back; the
    // local status still moves only when the deletion event arrives.
    if (err instanceof SubscriptionAlreadyEndedError) {
      if (byMember) rateLimitRefund(`cancel-recurring:${memberId}`);
      return { status: 'already_held', message: RECURRING_DONATION_ALREADY_ENDED };
    }
    // An outage the member can retry, so it costs them no attempt.
    if (err instanceof PaymentProviderUnreachableError) {
      if (byMember) rateLimitRefund(`cancel-recurring:${memberId}`);
      logger.warn('payment provider did not answer a recurring donation cancellation', {
        memberId, subscriptionId: sub.id, ...describeError(err.cause ?? err),
      });
      throw new ServiceUnavailableError(PROVIDER_NOT_ANSWERING);
    }
    throw err;
  }

  // The guard above was read before the provider call, so two simultaneous
  // submits can both reach here. The UPDATE refuses to move a row whose
  // cancellation was already requested, and only the request that actually moved
  // it may append to the ledger: the ledger documents one row per action, and the
  // member asked once. The audit row commits with the request, so a failed
  // audit write leaves the row unmoved and the member's retry records both;
  // asking the provider again to cancel at the period end changes nothing there.
  // A deletion event that beat this reply has already moved the row to canceled;
  // the request is still recorded, because it is why the gift ended.
  const now = new Date().toISOString();
  const recorded = transaction(() => {
    const res = subsDb.markCancelRequested.run(now, now, 'payment_service', sub.id);
    if (res.changes === 0) return false;
    recordSubscriptionTransition({
      subscriptionId: sub.id,
      memberId,
      stripeSubscriptionId,
      stripeEventId: null,
      stripeInvoiceId: null,
      eventType: 'platform.cancel_requested',
      lifecycleEventCode: 'cancel_requested',
      oldStatus: sub.status,
      newStatus: sub.status,
      reasonText: cause
        ? `cancelled ${endsNow ? 'at once' : 'at period end'} ${CANCEL_CAUSE_TEXT[cause.reason]}`
        : `member requested cancellation ${endsNow ? 'at once' : 'at period end'}`,
    });
    appendAuditEntry({
      actionType: 'payment.recurring_cancel_requested',
      actorType: byMember ? 'member' : bySystem ? 'system' : 'admin',
      actorMemberId: byMember ? memberId : adminMemberId,
      entityType: 'recurring_donation_subscription',
      entityId: sub.id,
      reasonText: cause ? cause.reason : null,
      metadata: {
        stripe_subscription_id: stripeSubscriptionId,
        amount_cents: sub.amount_cents,
        currency: sub.currency,
        ...(byMember ? {} : { member_id: memberId }),
      },
    });
    return true;
  });
  if (!recorded) return { status: 'already_requested' };

  // A gift that ended at once has no period left to run, so its donor is told
  // it has ended rather than that it will not renew.
  if (endsNow) enqueueSubscriptionEmail(sub, 'donation_subscription_canceled', GIFT_ENDED_OCCURRENCE);
  else enqueueSubscriptionEmail(sub, 'donation_subscription_cancel_requested');
  return { status: 'cancel_requested' };
}

const EVENT_CHECKOUT_UNSETTLED =
  'We are still confirming your last registration payment. Please try again in a few minutes.';

export interface StartEventRegistrationPaymentArgs {
  memberId: string;
  /** What the fee is for, recorded on the payment: the registration links only
   *  its latest payment, and an earlier one must still count for its type. */
  eventId: string;
  registrationType: RegistrationType;
  /** Payments for the same type at the same event that the member's
   *  registration no longer waits on and that have not settled. */
  leftPaymentIds: string[];
  amountCents: number;
  currency: string;
  descriptor: string;
  /** The event page, where the success and cancel pages lead back to. */
  returnTo: string;
  /** The pending payment the member's registration waits on now, if any. */
  openPaymentId: string | null;
  /** Whether this submit asks for exactly what that open checkout is for. */
  samePurchase: boolean;
  /**
   * Writes the pending registration and its entries, linked to the new payment,
   * inside the payment's own transaction. Returns false when another submit
   * already holds the registration, which rolls this one back.
   */
  writeRegistration: (paymentId: string, now: string) => boolean;
  /** The pending payment the registration waits on, read after an overlap. */
  findOpenPaymentId: () => string | null;
}

class CheckoutOverlap extends Error {}

/**
 * Start the checkout for a registration fee, writing the pending payment and
 * the pending registration it pays for together. The event service owns the
 * registration's rules and hands in the write; this owns the money: the pause
 * switch, the throttle, the provider session, and the release of a checkout
 * the member is not going back to.
 */
async function startEventRegistrationPayment(
  args: StartEventRegistrationPaymentArgs,
): Promise<StartPurchaseResult> {
  const { memberId } = args;
  // Checked before the throttle or the provider call, as every purchase is.
  if (readIntConfig('payments_paused', 0) === 1) {
    throw new ServiceUnavailableError(
      'Event registration payments are temporarily unavailable. Please try again later.',
    );
  }

  const open = args.openPaymentId
    ? paymentsDb.findById.get(args.openPaymentId) as PaymentRow | undefined
    : undefined;
  const openCheckout = open && open.status === 'pending' && open.member_id === memberId
    && open.payment_type === 'event_registration' && open.stripe_checkout_session_id
    ? open
    : undefined;

  // The same registration submitted again goes back to the checkout the first
  // submit opened, while the buyer can still complete it. Spends nothing.
  if (openCheckout && args.samePurchase) {
    const redirectUrl = await reopenCheckout(openCheckout.stripe_checkout_session_id!, EVENT_CHECKOUT_UNSETTLED);
    if (redirectUrl) {
      return { redirectUrl, paymentId: openCheckout.id, sessionId: openCheckout.stripe_checkout_session_id! };
    }
  }

  const rateLimitKey = `event-registration:${memberId}`;
  const rl = rateLimitHit(rateLimitKey, readIntConfig('event_registration_rate_limit_per_hour', 20), 60);
  if (!rl.allowed) {
    throw new RateLimitedError('Too many registration attempts. Please try again later.', rl.retryAfterSeconds);
  }

  // A checkout the member left without its closing being confirmed may have
  // been paid, and paying again would charge the same fee twice. One the
  // provider now holds closed was not, and its payment is released; until the
  // provider says so, or the payment settles, no second checkout opens.
  for (const paymentId of args.leftPaymentIds) {
    if (!await closeEventRegistrationCheckout(paymentId)) {
      rateLimitRefund(rateLimitKey);
      throw new ConflictError(EVENT_CHECKOUT_UNSETTLED);
    }
    transaction(() => releaseEventRegistrationCheckoutInTx(paymentId, memberId, 'released by a new purchase'));
  }

  // A changed registration releases the checkout the old one waited on: the
  // provider is asked to close it, and once it holds the session expired the
  // payment and its registration close as the expiry webhook would close them.
  // A session the provider says was paid for stands, so the change is refused
  // until its webhook settles it; so is one it could not be asked about.
  if (openCheckout) {
    if (!await closeCheckout(openCheckout.stripe_checkout_session_id!, openCheckout.id)) {
      rateLimitRefund(rateLimitKey);
      throw new ConflictError(EVENT_CHECKOUT_UNSETTLED);
    }
    releaseClosedCheckout(openCheckout, memberId);
  }

  const profile = lookupDonorProfile(memberId);
  const paymentId = newPaymentId();
  const currency = args.currency.toUpperCase();
  const result = await openNewCheckout(memberId, () => getPaymentAdapter().createCheckoutSession({
    memberId,
    paymentId,
    amountCents: args.amountCents,
    currency,
    descriptor: args.descriptor,
    paymentType: 'event_registration',
    successUrl: buildSuccessUrl(args.returnTo),
    cancelUrl: buildCancelUrl(args.returnTo),
    stripeCustomerId: profile.stripeCustomerId,
    metadata: { paymentId, memberId },
  }));

  try {
    transaction(() => {
      const now = new Date().toISOString();
      paymentsDb.insertPayment.run(
        paymentId,
        now, memberId, now, memberId,
        memberId,
        'event_registration',
        args.amountCents, currency,
        'pending',
        args.descriptor,
        null,
        JSON.stringify({ event_id: args.eventId, registration_type: args.registrationType }),
        result.sessionId,
        result.paymentIntentId,
        result.livemode ? 1 : 0,
      );
      if (!args.writeRegistration(paymentId, now)) throw new CheckoutOverlap();
      appendAuditEntry({
        actionType: 'payment.checkout_started',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'payment',
        entityId: paymentId,
        reasonText: null,
        metadata: {
          payment_type: 'event_registration',
          amount_cents: args.amountCents,
          currency,
          session_id: result.sessionId,
          payment_intent_id: result.paymentIntentId,
        },
      });
    });
  } catch (err) {
    const overlap = err instanceof CheckoutOverlap
      || (err instanceof Error && (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE');
    if (!overlap) throw err;
    // An overlapping submit wrote the registration first. This request's
    // session is closed rather than left open, and the member is sent to the
    // checkout the other submit opened.
    await closeCheckout(result.sessionId, null);
    const winnerId = args.findOpenPaymentId();
    const winner = winnerId ? paymentsDb.findById.get(winnerId) as PaymentRow | undefined : undefined;
    if (winner?.stripe_checkout_session_id) {
      const redirectUrl = await reopenCheckout(winner.stripe_checkout_session_id);
      if (redirectUrl) {
        rateLimitRefund(rateLimitKey);
        return { redirectUrl, paymentId: winner.id, sessionId: winner.stripe_checkout_session_id };
      }
    }
    throw new ConflictError(EVENT_CHECKOUT_UNSETTLED);
  }

  return { redirectUrl: result.redirectUrl, paymentId, sessionId: result.sessionId };
}

/**
 * Close the open checkout of a registration that is ending or has ended. Returns
 * true once the provider holds the session expired, so the caller can release
 * the payment inside its own transaction; false when it was paid for or the
 * provider could not be asked, and the payment then settles by its webhook.
 */
async function closeEventRegistrationCheckout(paymentId: string): Promise<boolean> {
  const payment = paymentsDb.findById.get(paymentId) as PaymentRow | undefined;
  if (!payment || payment.status !== 'pending' || !payment.stripe_checkout_session_id) return false;
  return closeCheckout(payment.stripe_checkout_session_id, payment.id);
}

/**
 * Close every checkout a member whose account is ending still has open, so a
 * payment page left open cannot take money the account can no longer use.
 * Returns the payments the provider holds closed, for the caller to release
 * inside its own transaction; one that was paid meanwhile settles by its
 * webhook. A yearly gift is closed at the provider only: its row moves by the
 * expiry webhook that follows. Asked all at once, so a provider that is not
 * answering costs the request one time limit, not one per page.
 */
async function closeCheckoutsOfEndingAccount(memberId: string): Promise<string[]> {
  type OpenCheckout = { id: string; session_id: string };
  const payments = paymentsDb.listOpenCheckoutsForMember.all(memberId) as OpenCheckout[];
  const gifts = subsDb.listOpenCheckoutsForMember.all(memberId) as OpenCheckout[];
  const [closed] = await Promise.all([
    Promise.all(payments.map((p) => closeCheckout(p.session_id, p.id))),
    Promise.all(gifts.map((g) => closeCheckout(g.session_id, null))),
  ]);
  return payments.filter((_, i) => closed[i]).map((p) => p.id);
}

/** Cancel a payment of an ending account whose checkout the provider closed. */
function releaseEndedAccountCheckoutInTx(
  paymentId: string,
  actorMemberId: string,
  reason: string,
  actorType: 'member' | 'admin',
): void {
  const payment = paymentsDb.findById.get(paymentId) as PaymentRow | undefined;
  if (payment) releaseClosedCheckoutInTx(payment, actorMemberId, reason, actorType);
}

/**
 * Cancel the payment of a registration whose checkout the provider closed:
 * by default the member's own withdrawal, or an organizer's or
 * administrator's cancellation, which names itself in `reason`.
 */
function releaseEventRegistrationCheckoutInTx(
  paymentId: string,
  actorMemberId: string,
  reason = 'released by the member withdrawing the registration',
  actorType: 'member' | 'admin' = 'member',
): void {
  const payment = paymentsDb.findById.get(paymentId) as PaymentRow | undefined;
  if (!payment || payment.payment_type !== 'event_registration') return;
  releaseClosedCheckoutInTx(payment, actorMemberId, reason, actorType);
}

// ── Member obligations ───────────────────────────────────────────────────────

/**
 * A membership purchase whose card was declined and whose checkout then closed
 * unpaid, with no later purchase that went through.
 *
 * Returns the tier they were buying, so the way back is one click on the right
 * tier rather than a hunt through a price list. Null when the member has since
 * come to hold that tier or a higher one, because the purchase would be refused.
 */
function outstandingFailedMembershipPurchase(
  memberId: string,
): { tier: 'tier1' | 'tier2'; amountDisplay: string } | null {
  const row = memberPaymentObligations.lastFailedMembershipPurchase.get(memberId) as
    | { purchased_tier_status: string; amount_cents: number; currency: string }
    | undefined;
  if (!row) return null;
  const tier = row.purchased_tier_status;
  if (tier !== 'tier1' && tier !== 'tier2') return null;
  // The tier codes sort in tier order.
  if (getTierStatus(memberId).tier_status >= tier) return null;
  return { tier, amountDisplay: formatAmount(row.amount_cents, row.currency) };
}

/** A recurring donation whose charge the provider could not collect. */
function pastDueRecurringDonation(
  memberId: string,
): { amountDisplay: string } | null {
  const row = memberPaymentObligations.pastDueRecurringDonation.get(memberId) as
    | { amount_cents: number; currency: string }
    | undefined;
  return row ? { amountDisplay: formatAmount(row.amount_cents, row.currency) } : null;
}

// ── Test-clock customer link ─────────────────────────────────────────────────

const STRIPE_CUSTOMER_ID = /^cus_[A-Za-z0-9]+$/;

export type LinkTestClockCustomerResult =
  | { status: 'would_link'; memberId: string }
  | { status: 'linked'; memberId: string; stripeCustomerId: string }
  | { status: 'already_held'; memberId: string; stripeCustomerId: string };

/**
 * Links a test-mode Stripe customer to a member, so the member's next recurring
 * donation runs on that customer.
 *
 * A Stripe test clock, the only way to produce a genuine renewal, dunning run
 * and end-of-dunning cancellation, attaches to a customer only when the customer
 * is created, and the platform otherwise creates its customer inside checkout.
 * So the rehearsal on pre-cutover production creates a clock-attached customer
 * first and names it here; the recurring checkout already reuses a member's
 * stored customer, which is all the rest of the flow needs.
 *
 * Test mode only, decided by the key this process actually holds: production
 * admits a test key only while the production-live marker reads false, so a
 * refusal outside test mode also refuses after go-live. The first link wins and
 * is never re-pointed, as the first recurring donation's is; naming the same
 * customer again reports it as already held. With `check`, every refusal runs and
 * nothing is written. No audit row: the rehearsal's database is rebuilt
 * afterwards, which removes the link with it, and the operator script that calls
 * this records the change it made.
 */
async function linkTestClockCustomer(opts: {
  memberSlug: string;
  stripeCustomerId: string | null;
  check: boolean;
}): Promise<LinkTestClockCustomerResult> {
  if (!opts.check && (opts.stripeCustomerId === null || !STRIPE_CUSTOMER_ID.test(opts.stripeCustomerId))) {
    throw new ValidationError('the customer must be a Stripe customer id (cus_...)');
  }
  const mode = await getPaymentAdapter().resolveCredentialMode();
  if (mode !== 'test') {
    throw new ForbiddenError(
      `the payment key this host holds reads as ${mode}, not test; a test-clock customer is linked only in test mode`,
    );
  }
  return transaction(() => {
    const row = memberBillingDb.findStripeIdentityBySlug.get(opts.memberSlug) as
      | { id: string; stripe_customer_id: string | null }
      | undefined;
    if (!row) throw new NotFoundError(`no active member has the slug ${opts.memberSlug}`);
    if (row.stripe_customer_id !== null && row.stripe_customer_id === opts.stripeCustomerId) {
      return { status: 'already_held' as const, memberId: row.id, stripeCustomerId: row.stripe_customer_id };
    }
    if (row.stripe_customer_id !== null) {
      throw new ConflictError(
        'this member already holds a Stripe customer; name a member with no recurring donation yet',
      );
    }
    if (opts.check) return { status: 'would_link' as const, memberId: row.id };
    const customerId = opts.stripeCustomerId as string;
    const now = new Date().toISOString();
    memberBillingDb.setStripeCustomerIdIfNull.run(customerId, now, 'operator', row.id);
    return { status: 'linked' as const, memberId: row.id, stripeCustomerId: customerId };
  });
}

/**
 * The two payment obligations that otherwise reach a member only by email.
 *
 * Ordinary member mail carries no links, so neither message could point
 * anywhere: a member whose membership payment failed, or
 * whose donation could not be collected, had no way to find the problem on the
 * site and nothing to act on. Both are derived when the page is drawn, like
 * every other obligation, and both clear when the record behind them changes.
 *
 * The failed purchase needs attention now, because the member tried to pay for
 * something and holds nothing, and it offers the one thing that fixes it. The
 * failed donation charge is pending, because the provider is still retrying on
 * its own schedule. Its one option opens the gift's record, where a donor whose
 * card expired or changed cancels it, which ends an overdue gift at once, and
 * sets up a new one. It never sends them to a link in the provider's mail,
 * because members are taught not to trust links in email.
 */
export const paymentActionSource: MemberActionSource = {
  sourceKey: 'payment',

  itemsFor(ctx: MemberActionContext): MemberActionItem[] {
    const items: MemberActionItem[] = [];

    const failed = outstandingFailedMembershipPurchase(ctx.memberId);
    if (failed) {
      items.push(urgentAction({
        kind: 'membership_purchase_failed',
        headline: 'Your membership payment did not go through',
        detail: `The ${failed.amountDisplay} payment was not completed, so the membership was not applied.`,
        options: [submitTo('Try Again', `/members/${ctx.slug}/purchase-tier`, [
          { name: 'tier', value: failed.tier },
        ])],
      }));
    }

    const pastDue = pastDueRecurringDonation(ctx.memberId);
    if (pastDue) {
      items.push(pendingAction({
        kind: 'recurring_donation_past_due',
        headline: 'A payment on your recurring donation could not be collected',
        detail:
          `The card on your ${pastDue.amountDisplay} yearly donation was declined. `
          + 'Stripe, our payment provider, will try again on its own schedule. If your card has '
          + 'expired or changed, cancel this donation, which ends it at once, then set up a new one with your new card.',
        options: [navigateTo('View Your Recurring Donation', `/members/${ctx.slug}/payments`)],
      }));
    }

    return items;
  },
};

// ── Exports ──────────────────────────────────────────────────────────────────

// ── Stub-mode hosted checkout ────────────────────────────────────────────────
//
// In stub mode the platform serves its own stand-in for the provider's hosted
// checkout page, so a tester can pay, cancel or decline without Stripe. These
// read and drive the stub adapter's simulated sessions, which keeps adapter
// selection and adapter state inside the service layer: the controller only
// learns whether the session is the viewer's and where to send them next.

function stubCheckoutSessionFor(sessionId: string, memberId: string | undefined) {
  const adapter = getPaymentAdapter();
  if (!('sessions' in adapter)) return null;
  const stub = adapter as StubPaymentAdapter;
  const session = stub.sessions.get(sessionId);
  // Another member's session answers exactly as a missing one, so the page
  // cannot be used to probe for other members' checkouts. A closed or expired
  // session can no longer be paid, as at the provider, so a checkout released
  // by a later purchase is never paid afterwards.
  if (!session || session.memberId !== memberId || stub.isSessionClosed(sessionId)) return null;
  return { stub, session };
}

/** The stub checkout session the viewer may act on, or null for one that does
 *  not exist or is not theirs. */
function getStubCheckoutSession(
  sessionId: string,
  memberId: string | undefined,
): { paymentType: string; amountCents: number; currency: string } | null {
  const found = stubCheckoutSessionFor(sessionId, memberId);
  if (!found) return null;
  const { paymentType, amountCents, currency } = found.session;
  return { paymentType, amountCents, currency };
}

/**
 * Completes a stub checkout the way the provider would: records the chosen
 * outcome, feeds the signed event it would send through the same verifier and
 * handler a real delivery uses, and returns where the member lands next. Null
 * when the session does not exist or is not the viewer's.
 */
function completeStubCheckout(
  sessionId: string,
  memberId: string | undefined,
  action: 'confirm' | 'cancel' | 'decline',
): string | null {
  const found = stubCheckoutSessionFor(sessionId, memberId);
  if (!found) return null;
  const { stub, session } = found;
  if (action === 'cancel') stub.overrideSessionOutcome(sessionId, 'cancel');
  if (action === 'decline') stub.overrideSessionOutcome(sessionId, 'failure');
  const { rawBody, signature } = stub.buildSignedStubWebhookEvent(sessionId);
  handleWebhook(rawBody, signature);
  const target = action === 'confirm' && session.outcome === 'success'
    ? session.successUrl
    : session.cancelUrl;
  // The provider expands this placeholder itself when it redirects; the stub
  // expands it here so the member lands on the page for their own session.
  return target.replace(/\{CHECKOUT_SESSION_ID\}/g, sessionId);
}

export const paymentService = {
  getStubCheckoutSession,
  completeStubCheckout,
  startMembershipPurchase,
  receiveWebhook,
  handleWebhook,
  webhookEventOf,
  recordWebhookRejection,
  getPaymentHistoryForMember,
  getPaymentBySessionId,
  getPaymentCancelRedirect,
  getTierPriceDisplay,
  getCheckoutPage,
  getPaymentSuccessPage,
  getPaymentCancelPage,
  getPaymentHistoryPage,
  getRecurringCancelConfirmPage,
  getDonationSuccessPage,
  getSubscriptionCheckoutPage,
  getDonatePage,
  startDonation,
  startEventRegistrationPayment,
  closeEventRegistrationCheckout,
  closeCheckoutsOfEndingAccount,
  releaseEndedAccountCheckoutInTx,
  releaseEventRegistrationCheckoutInTx,
  cancelRecurringDonation,
  listRecurringDonationsForMember,
  linkTestClockCustomer,
};
