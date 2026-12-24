/**
 * Nightly payment reconciliation: the two comparison passes, the discrepancy
 * classes each raises, and the administrator-facing resolve path.
 *
 * The contract these assert: reconciliation reports disagreement and never
 * corrects either side, because a mismatch is evidence that needs a human
 * decision; a re-run over an unresolved discrepancy reports it once rather than
 * once per night; and an amount comparison compares currency as well as value,
 * so equal numbers in different currencies are a discrepancy rather than a
 * match.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('4034');
process.env.PAYMENT_ADAPTER = 'stub';

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import {
  insertMember,
  insertPayment,
  insertRecurringDonationSubscription,
  insertAuditEntry,
  insertSystemConfig,
  insertSystemJobRun,
  insertReconciliationIssue,
  insertEvent,
  insertRegistration,
  insertStripeWebhookFailure,
  insertTag,
} from '../fixtures/factories';
import { expectLoggedError } from '../setup-env';

const MEMBER = 'recon-member';
const ADMIN = 'recon-admin';

// Inside the default seven-day reconciliation window relative to NOW.
const NOW = new Date('2026-07-20T03:00:00.000Z');
const IN_WINDOW = '2026-07-18T12:00:00.000Z';
const BEFORE_WINDOW = '2026-06-01T12:00:00.000Z';


function openDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

// The digest goes to the fixed treasurer contact address rather than to a
// list or the admin alert stream: the person answerable for the money needs
// this report whether or not they hold any platform account.
const TREASURER_ADDRESS = 'ifpa-treasurer@footbag.org';

// The key the service enqueues one day's digest under. Each case sends for its
// own day, so the key names the copy that case just asked for.
function digestKeyFor(day: Date): string {
  return `reconciliation-digest:${day.toISOString().slice(0, 10)}`;
}

// The digest for one named day, found by that key rather than by taking the
// newest treasurer row. Outbox created_at is a millisecond stamp, so two copies
// enqueued inside the same millisecond tie, and a tie under `ORDER BY
// created_at DESC LIMIT 1` falls back to insertion order: the case is handed
// the FIRST digest the file queued instead of its own, and asserts against an
// earlier case's text. That is a coin toss on how fast the file happens to run,
// which is why it failed only in the full suite.
function digestBodyFor(day: Date): string {
  const db = openDb();
  try {
    const row = db.prepare(
      'SELECT body_text FROM outbox_emails WHERE recipient_email = ? AND idempotency_key = ?',
    ).get(TREASURER_ADDRESS, digestKeyFor(day)) as { body_text: string } | undefined;
    expect(row, `a digest row addressed to the treasurer for ${digestKeyFor(day)}`).toBeDefined();
    return row!.body_text;
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: MEMBER, slug: 'recon_member', display_name: 'Recon Member', login_email: 'recon@example.com' });
  insertMember(db, { id: ADMIN, slug: 'recon_admin', display_name: 'Recon Admin', login_email: 'recon-admin@example.com', is_admin: 1 });
  db.close();
  await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// Each case owns its own local rows and provider ledger, so one case's
// deliberate discrepancy is never another's surprise.
beforeEach(async () => {
  const { resetPaymentAdapterForTests, getPaymentAdapter, getStubPaymentAdapterForTests } =
    await import('../../src/adapters/paymentAdapter');
  resetPaymentAdapterForTests();
  // The rows these cases build are live money by default, so the credential
  // the comparison runs under is live too; the mode-scoping cases set their
  // own mode explicitly.
  getPaymentAdapter();
  getStubPaymentAdapterForTests()!.setLoadedCredentialModeForTests('live');
  const db = openDb();
  try {
    db.prepare('DELETE FROM reconciliation_issues').run();
    db.prepare('DELETE FROM work_queue_items').run();
    db.prepare('DELETE FROM payments').run();
    db.prepare('DELETE FROM recurring_donation_subscriptions').run();
    // A recorded run decides how far back the next window and digest reach.
    db.prepare('DELETE FROM system_job_runs').run();
  } finally {
    db.close();
  }
});

async function svc() {
  return (await import('../../src/services/paymentReconciliationService')).paymentReconciliationService;
}

async function windowFor(now: Date, previousRunAt: string | null) {
  const mod = await import('../../src/services/paymentReconciliationService');
  return mod.reconciliationWindow(now, previousRunAt);
}

async function stub() {
  const mod = await import('../../src/adapters/paymentAdapter');
  mod.getPaymentAdapter();
  return mod.getStubPaymentAdapterForTests()!;
}

function seed(fn: (db: BetterSqlite3.Database) => void): void {
  const db = openDb();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function issueTypes(): string[] {
  const db = openDb();
  try {
    return (db.prepare('SELECT issue_type FROM reconciliation_issues ORDER BY issue_type').all() as
      { issue_type: string }[]).map((r) => r.issue_type);
  } finally {
    db.close();
  }
}

/** The stored issue, or undefined once it has been deleted. */
function storedIssue(issueId: string):
  { status: string; resolution_notes: string | null; resolved_at: string | null } | undefined {
  const db = openDb();
  try {
    return db.prepare('SELECT status, resolution_notes, resolved_at FROM reconciliation_issues WHERE id = ?')
      .get(issueId) as ReturnType<typeof storedIssue>;
  } finally {
    db.close();
  }
}

/** A clock a number of days after the issue's recorded resolution. Resolving
 *  stamps the real time, so a date fixed in a test would drift against it. */
function daysAfterResolution(issueId: string, days: number): Date {
  const resolvedAt = storedIssue(issueId)?.resolved_at;
  expect(resolvedAt, `a recorded resolution time on ${issueId}`).toBeTruthy();
  return new Date(Date.parse(resolvedAt!) + days * 86_400_000);
}

describe('pass 1: one-time payments against the provider ledger', () => {
  it('reports a settled local payment the provider has no record of', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-orphan', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_gone',
      });
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(1);
    expect(issueTypes()).toEqual(['payment_missing_at_provider']);
  });

  it('reports provider-settled money that never reached a local record, which is the missed-webhook case', async () => {
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_unrecorded', amountCents: 5000, currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
      // Ours: the platform stamped this correlation key at checkout. No local
      // row carries it, so the money settled and the webhook never landed.
      platformPaymentId: 'pay-never-recorded',
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(1);
    expect(issueTypes()).toEqual(['provider_payment_missing_locally']);
  });

  it('names the missing local payment id on the issue, so an administrator knows where to look', async () => {
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_unrecorded_named', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: 'pay-never-recorded',
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const row = db.prepare('SELECT details_json FROM reconciliation_issues').get() as { details_json: string };
      expect(JSON.parse(row.details_json).platform_payment_id).toBe('pay-never-recorded');
    } finally {
      db.close();
    }
  });

  it('skips a subscription cycle\'s own settlement intent', async () => {
    // A renewal's settlement intent carries no paymentId, because the platform
    // did not create it. Reporting it would raise one unresolvable issue per
    // renewal, every night, and the invoice pass owns that comparison anyway.
    // It is recognised by its customer being one the provider is billing on a
    // subscription, since a payment intent carries no invoice reference at all
    // at the pinned API version.
    //
    // Defect caught: a skip keyed on an `invoice` field, which does not exist
    // on a payment intent, never fires.
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_renewing', customerId: 'cus_donor', status: 'active',
      amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerPaymentIntent({
      id: 'pi_renewal_cycle', amountCents: 2500, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: null, customerId: 'cus_donor',
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    // The subscription itself is reported as unmirrored, which is a different
    // and correct finding; what must not appear is a payment discrepancy.
    expect(issueTypes()).not.toContain('provider_payment_missing_locally');
  });

  it('reports a charge created straight in the provider console', async () => {
    // Money the provider settled that reached no local record, which is exactly
    // what this pass exists to catch. It carries no platform correlation key,
    // and its customer is billing no subscription, so it is not a renewal.
    //
    // Regression: narrowing the renewal skip to "any intent without our
    // metadata" swallowed this case entirely, leaving unrecorded money
    // invisible to every pass.
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_console_charge', amountCents: 9900, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: null, customerId: 'cus_stranger',
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('provider_payment_missing_locally');
    const db = openDb();
    try {
      const row = db.prepare(
        `SELECT details_json FROM reconciliation_issues
          WHERE stripe_payment_intent_id = 'pi_console_charge'`,
      ).get() as { details_json: string };
      const details = JSON.parse(row.details_json);
      expect(details.platform_payment_id).toBeNull();
      expect(details.stripe_customer_id).toBe('cus_stranger');
      expect(details.reason).toBe('provider settled a payment this platform did not originate');
    } finally {
      db.close();
    }
  });

  it('reports a charge with no customer at all', async () => {
    // The customer reference is optional at the provider, and a null one must
    // not accidentally match the "billed on a subscription" set.
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_other', customerId: 'cus_donor', status: 'active',
      amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerPaymentIntent({
      id: 'pi_no_customer', amountCents: 500, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: null, customerId: null,
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const row = db.prepare(
        `SELECT COUNT(*) AS n FROM reconciliation_issues
          WHERE stripe_payment_intent_id = 'pi_no_customer'`,
      ).get() as { n: number };
      expect(row.n).toBe(1);
    } finally {
      db.close();
    }
  });

  it('skips an intent whose correlation key names a local row, even when the row never got the intent id', async () => {
    // The provider defers intent creation on some checkouts, so a settled row
    // can exist with a null intent id. The money is recorded; reporting it as
    // missing would be a false positive on top of a real row.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-unlinked', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: null,
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_unlinked', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: 'pay-unlinked',
    });
    await (await svc()).runReconciliation({ now: NOW });
    // The forward pass still reports the missing linkage, which is its job.
    // What must not happen is the reverse pass reporting the same money a
    // second time as never recorded at all.
    expect(issueTypes()).toEqual(['payment_missing_at_provider']);
  });

  it('ignores an unsettled provider intent, which is an abandoned checkout rather than a gap', async () => {
    // The platform's own checkout, abandoned at the card form: the intent
    // carries the key of the local row it was opened for, that row is still
    // pending and recent, and no money moved.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-abandoned', member_id: MEMBER, created_at: '2026-07-20T02:00:00.000Z',
        status: 'pending', amount_cents: 5000, stripe_payment_intent_id: null,
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_abandoned', platformPaymentId: 'pay-abandoned', amountCents: 5000, currency: 'USD',
      status: 'requires_payment_method', createdAt: IN_WINDOW,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('reports an amount that disagrees', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-amt', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_amt',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_amt', platformPaymentId: 'pay-amt', amountCents: 9900, currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('payment_amount_mismatch');
  });

  it('reports a matching amount under a different currency, because equal numbers in different currencies are different money', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-cur', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, currency: 'USD',
        stripe_payment_intent_id: 'pi_cur',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_cur', platformPaymentId: 'pay-cur', amountCents: 2500, currency: 'EUR', status: 'succeeded', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('payment_amount_mismatch');
  });

  it('reports a status that disagrees', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-st', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_st',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_st', platformPaymentId: 'pay-st', amountCents: 2500, currency: 'USD', status: 'canceled', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('payment_status_mismatch');
  });

  it('leaves a pending checkout with no provider intent alone while it is still in flight', async () => {
    // An hour old: past the grace window, still inside the provider's session
    // lifetime, so the member may yet be on the payment page.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-inflight', member_id: MEMBER, created_at: '2026-07-20T02:00:00.000Z',
        status: 'pending', amount_cents: 2500, stripe_payment_intent_id: null,
      });
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('reports a pending checkout still carrying no provider intent long after the session expired', async () => {
    // The same row a day and a half later. Either nobody completed the checkout
    // or it settled and the delivery was lost; from here those are the same
    // shape, and the second one is money that moved. Leaving it alone was how a
    // paid donation could sit unrecorded with nothing raised anywhere.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-stranded', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'pending', amount_cents: 2500, stripe_payment_intent_id: null,
      });
      insertPayment(db, {
        id: 'pay-stranded-unpaid', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'pending', amount_cents: 2600, stripe_payment_intent_id: null,
      });
    });
    // An intent the buyer never paid settles nothing, so it does not answer for
    // its row: the checkout is still flagged once its session has expired.
    (await stub()).setLedgerPaymentIntent({
      id: 'pi_stranded_unpaid', platformPaymentId: 'pay-stranded-unpaid', amountCents: 2600, currency: 'USD',
      status: 'requires_payment_method', createdAt: IN_WINDOW,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toEqual(['payment_missing_at_provider', 'payment_missing_at_provider']);
    expect(result.raised.map((issue) => issue.paymentId).sort()).toEqual(['pay-stranded', 'pay-stranded-unpaid']);
  });

  it('reports a provider-settled intent whose local row never left pending', async () => {
    // The lost-webhook case in live mode. The provider mints the intent when the
    // buyer pays, so the row starts with a null intent id and only the
    // settlement event fills it in. Lose that one delivery and the two sides sit
    // here disagreeing, joined only by the correlation key the platform stamped
    // on the intent. Matching on the key alone and calling the row "recorded"
    // reported nothing at all.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-lost-webhook', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'pending', amount_cents: 5000, stripe_payment_intent_id: null,
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_settled', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: 'pay-lost-webhook',
    });
    await (await svc()).runReconciliation({ now: NOW });
    // One lost settlement is one question. The issue that says the provider
    // settled it is the true one; a second saying the provider has no intent for
    // it would be false, and would have to be resolved separately.
    expect(issueTypes()).toEqual(['payment_status_mismatch']);
  });

  it('reports a full refund the provider made that the local payment never recorded', async () => {
    // The blind spot this pass exists for. A refund never moves the payment
    // intent off succeeded, so to every other comparison here a refunded payment
    // and an unrefunded one are identical: both sides read settled, the money is
    // gone, and the books say otherwise with nothing raised.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-refunded-away', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_refunded_away',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_refunded_away', platformPaymentId: 'pay-refunded-away', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_away', paymentIntentId: 'pi_refunded_away', amountCents: 5000,
      currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toEqual(['refund_missing_locally']);
  });

  // Defect caught: a refund issued today against a payment made before the
  // window, whose event was lost, is reported by nobody, because the local
  // payment is looked up only among payments created inside the window.
  it('reports a lost full refund of a payment made before the window', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-old-refunded', member_id: MEMBER, created_at: BEFORE_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_old_refunded',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_old_refunded', platformPaymentId: 'pay-old-refunded', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: BEFORE_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_old', paymentIntentId: 'pi_old_refunded', amountCents: 5000,
      currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toEqual(['refund_missing_locally']);
  });

  // Defect caught: the outside-window lookup skips the filters the windowed
  // read applies, so a rehearsal-mode payment is judged against the live
  // ledger, or an anonymised compliance row is reported against nobody.
  it('stays silent on an old payment of the other provider mode, or one already anonymised', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-old-rehearsal', member_id: MEMBER, created_at: BEFORE_WINDOW, provider_livemode: 0,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_old_rehearsal',
      });
      insertPayment(db, {
        id: 'pay-old-anonymised', member_id: null, created_at: BEFORE_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_old_anonymised',
      });
    });
    const adapter = await stub();
    for (const intent of ['pi_old_rehearsal', 'pi_old_anonymised']) {
      adapter.setLedgerRefund({
        id: `re_${intent}`, paymentIntentId: intent, amountCents: 5000,
        currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
      });
    }
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('stays silent on a partial refund, which deliberately leaves the payment settled', async () => {
    // The row not moving for a partial refund is the documented contract: the
    // status machine is monotonic and refunded is terminal. Reporting it here
    // would raise a discrepancy on every partial refund handled correctly.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-part-refunded', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_part_refunded',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_part_refunded', platformPaymentId: 'pay-part-refunded', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_part', paymentIntentId: 'pi_part_refunded', amountCents: 1500,
      currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('adds partial refunds up, so two that together return the whole charge are reported', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-twice-refunded', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_twice_refunded',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_twice_refunded', platformPaymentId: 'pay-twice-refunded', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_half_1', paymentIntentId: 'pi_twice_refunded', amountCents: 2500,
      currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_half_2', paymentIntentId: 'pi_twice_refunded', amountCents: 2500,
      currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toEqual(['refund_missing_locally']);
  });

  it('ignores a refund that did not succeed, which returned no money', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-failed-refund', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 5000, stripe_payment_intent_id: 'pi_failed_refund',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_failed_refund', platformPaymentId: 'pay-failed-refund', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_failed', paymentIntentId: 'pi_failed_refund', amountCents: 5000,
      currency: 'USD', status: 'failed', createdAt: IN_WINDOW,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('stays silent when the refund is already recorded locally', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-refund-known', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'refunded', amount_cents: 5000, stripe_payment_intent_id: 'pi_refund_known',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_refund_known', platformPaymentId: 'pay-refund-known', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });
    adapter.setLedgerRefund({
      id: 're_known', paymentIntentId: 'pi_refund_known', amountCents: 5000,
      currency: 'USD', status: 'succeeded', createdAt: IN_WINDOW,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('compares only the window, so an older payment is not re-examined every night', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-old', member_id: MEMBER, created_at: BEFORE_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_old',
      });
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.localPaymentsCompared).toBe(0);
    expect(result.issuesRaised).toBe(0);
  });

  it('skips anonymised payments, whose provider references were cleared on purpose at the retention boundary', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-anon', member_id: null, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: null,
      });
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.localPaymentsCompared).toBe(0);
    expect(result.issuesRaised).toBe(0);
  });
});

describe('pass 2: subscriptions and renewal invoices', () => {
  it('reports a live local subscription the provider has no record of', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_gone', status: 'active',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('subscription_missing_at_provider');
  });

  it('reports a recurring checkout that was never confirmed and never expired', async () => {
    // The benign reading is that the member walked away and the expiry event
    // was lost. The costly one is that the provider has a live subscription
    // charging a card that this platform never heard about. Nothing here can
    // tell them apart, which is exactly why it goes to a human.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, status: 'incomplete', created_at: BEFORE_WINDOW,
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('subscription_checkout_unresolved');
  });

  it('returns a rejected resolution note to its own row and no other', async () => {
    // Echoing the submitted note into every textarea on the page would put one
    // administrator's half-written reasoning underneath somebody else's
    // unrelated discrepancy, which is worse than losing it.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        id: 'rds-note-a', member_id: MEMBER, status: 'incomplete', created_at: BEFORE_WINDOW,
      });
      insertRecurringDonationSubscription(db, {
        id: 'rds-note-b', member_id: ADMIN, status: 'incomplete', created_at: BEFORE_WINDOW,
      });
    });
    const svcRef = await svc();
    await svcRef.runReconciliation({ now: NOW });

    const ids = (() => {
      const db = openDb();
      try {
        return (db.prepare('SELECT id FROM reconciliation_issues ORDER BY id').all() as
          { id: string }[]).map((r) => r.id);
      } finally {
        db.close();
      }
    })();
    expect(ids.length).toBeGreaterThanOrEqual(2);

    const page = svcRef.getAdminReconciliationPage({
      status: 'outstanding',
      errorMessage: 'too long',
      submittedIssueId: ids[0],
      submittedNotes: 'what I checked and concluded',
    });

    const carrying = page.content.rows.filter((r) => r.submittedNotes !== null);
    expect(carrying).toHaveLength(1);
    expect(carrying[0].id).toBe(ids[0]);
    expect(carrying[0].submittedNotes).toBe('what I checked and concluded');
  });

  it('raises one issue per stranded checkout, not one for all of them', async () => {
    // A webhook outage strands several members' checkouts at once, and each may
    // be a live subscription charging a card this platform cannot see. Defect
    // caught: collapsed onto a single dedup slot, an administrator sees one
    // issue naming one member and the rest stay invisible.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        id: 'rds-stranded-a', member_id: MEMBER, status: 'incomplete', created_at: BEFORE_WINDOW,
      });
      insertRecurringDonationSubscription(db, {
        id: 'rds-stranded-b', member_id: ADMIN, status: 'incomplete', created_at: BEFORE_WINDOW,
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const rows = db.prepare(
        `SELECT subscription_record_id FROM reconciliation_issues
         WHERE issue_type = 'subscription_checkout_unresolved'
         ORDER BY subscription_record_id`,
      ).all() as { subscription_record_id: string }[];
      expect(rows.map((r) => r.subscription_record_id)).toEqual(['rds-stranded-a', 'rds-stranded-b']);
    } finally {
      db.close();
    }
  });

  it('does not report an unconfirmed checkout as a subscription missing at the provider', async () => {
    // It has no subscription id to be missing. Reporting it under that type
    // would tell an administrator to look for something that never existed.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, status: 'incomplete', created_at: BEFORE_WINDOW,
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).not.toContain('subscription_missing_at_provider');
  });

  it('leaves a checkout opened moments ago alone, the same as every other record', async () => {
    // Inside the grace window the member may still be on the Stripe page.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, status: 'incomplete', created_at: NOW.toISOString(),
      });
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('reports a live provider subscription with no local mirror', async () => {
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_unmirrored', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('provider_subscription_missing_locally');
  });

  it('ignores a provider subscription the provider has already ended, which is history rather than a gap', async () => {
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_done', customerId: 'cus_x', status: 'canceled', amountCents: 2500, currency: 'USD',
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('reports a subscription status that disagrees', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_drift', status: 'active',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_drift', customerId: 'cus_x', status: 'past_due', amountCents: 2500, currency: 'USD',
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('subscription_status_mismatch');
  });

  describe('a subscription the provider list leaves out', () => {
    // The provider's unfiltered subscription list omits every subscription
    // attached to a test clock, so absence from the list is not evidence the
    // subscription is gone. Each local one absent from it is read back by id.

    function issuesBySubscription(type: string): string[] {
      const db = openDb();
      try {
        return (db.prepare(
          'SELECT stripe_subscription_id FROM reconciliation_issues WHERE issue_type = ? ORDER BY stripe_subscription_id',
        ).all(type) as { stripe_subscription_id: string }[]).map((r) => r.stripe_subscription_id);
      } finally {
        db.close();
      }
    }

    // Defect caught: a live recurring donation on a test clock is reported to
    // the treasurer as missing at the provider every night, while the provider
    // is in fact billing it.
    it('does not report a subscription the list leaves out when the provider finds it by id', async () => {
      seed((db) => {
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_clock_ok', status: 'active',
        });
      });
      const adapter = await stub();
      adapter.setLedgerSubscription(
        { id: 'sub_clock_ok', customerId: 'cus_clock', status: 'active', amountCents: 2500, currency: 'USD' },
        { onTestClock: true },
      );
      const result = await (await svc()).runReconciliation({ now: NOW });
      expect(issueTypes()).toEqual([]);
      // Counted as compared, since it was: the report does not understate what
      // the run looked at.
      expect(result.providerSubscriptionsCompared).toBe(1);
    });

    // Defect caught: the read-back only clears the missing report and skips the
    // comparison, so a donation the provider has stopped collecting on reads as
    // healthy locally and nobody is told.
    it('still reports a status disagreement on a subscription found only by id', async () => {
      seed((db) => {
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_clock_drift', status: 'active',
        });
      });
      const adapter = await stub();
      adapter.setLedgerSubscription(
        { id: 'sub_clock_drift', customerId: 'cus_clock', status: 'past_due', amountCents: 2500, currency: 'USD' },
        { onTestClock: true },
      );
      await (await svc()).runReconciliation({ now: NOW });
      expect(issuesBySubscription('subscription_status_mismatch')).toEqual(['sub_clock_drift']);
      expect(issuesBySubscription('subscription_missing_at_provider')).toEqual([]);
    });

    // Defect caught: a subscription the provider answers "no such subscription"
    // for is taken as found, so a donation the member believes is running and
    // the provider no longer holds is never reported.
    it('reports a subscription the provider holds no record of, beside one it found by id', async () => {
      seed((db) => {
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_truly_gone', status: 'active',
        });
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_clock_found', status: 'active',
        });
      });
      const adapter = await stub();
      adapter.setLedgerSubscription(
        { id: 'sub_clock_found', customerId: 'cus_clock', status: 'active', amountCents: 2500, currency: 'USD' },
        { onTestClock: true },
      );
      await (await svc()).runReconciliation({ now: NOW });
      expect(issuesBySubscription('subscription_missing_at_provider')).toEqual(['sub_truly_gone']);
    });

    // Defect caught: a provider outage during the read-back is guessed at,
    // either reporting a running donation missing or passing a missing one as
    // present; the run must fail as a failed list read fails it, recording
    // nothing.
    it('fails the run on a read-back failure other than "no such subscription", raising nothing', async () => {
      seed((db) => {
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_unreadable', status: 'active',
        });
      });
      const adapter = await stub();
      const outage = new Error('provider unreachable');
      adapter.failNextSubscriptionRetrieve(outage);
      await expect((await svc()).runReconciliation({ now: NOW })).rejects.toBe(outage);
      expect(issueTypes()).toEqual([]);
    });

    // Defect caught: every local subscription is read back one call at a time
    // every night, so the run's provider calls grow with the whole donor base
    // rather than with the gaps.
    it('reads back only the subscriptions the list left out', async () => {
      seed((db) => {
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_listed', status: 'active',
        });
        insertRecurringDonationSubscription(db, {
          member_id: MEMBER, stripe_subscription_id: 'sub_unlisted', status: 'active',
        });
      });
      const mod = await import('../../src/adapters/paymentAdapter');
      const base = await stub();
      base.setLedgerSubscription({
        id: 'sub_listed', customerId: 'cus_l', status: 'active', amountCents: 2500, currency: 'USD',
      });
      base.setLedgerSubscription(
        { id: 'sub_unlisted', customerId: 'cus_u', status: 'active', amountCents: 2500, currency: 'USD' },
        { onTestClock: true },
      );
      const retrieved: string[] = [];
      mod.setPaymentAdapterForTests({
        ...base,
        async retrieveSubscription(id: string) {
          retrieved.push(id);
          return base.retrieveSubscription(id);
        },
      });
      await (await svc()).runReconciliation({ now: NOW });
      expect(retrieved).toEqual(['sub_unlisted']);
      expect(issueTypes()).toEqual([]);
    });
  });

  it('reports a paid invoice on a donation that has already ended locally', async () => {
    // The costly gap: the provider collects a final dunning attempt after the
    // subscription is canceled locally, and the webhook recording it is lost.
    // The webhook path books such a charge deliberately, because the money
    // moved, so a missing row is a real discrepancy. Defect caught: both passes
    // skip it — the subscription pass compares only live rows, and an invoice
    // pass that reads the active view to decide whether it knows the
    // subscription at all misses it too — so the money goes unrecorded and
    // unreported, permanently.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_ended', status: 'canceled',
      });
    });
    const adapter = await stub();
    adapter.setLedgerInvoice({
      id: 'in_late_collection', subscriptionId: 'sub_ended', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('invoice_charge_missing_locally');
  });

  it('reports a provider renewal charge with no local payment record', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_live', status: 'active',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_live', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_missing', subscriptionId: 'sub_live', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('invoice_charge_missing_locally');
  });

  it('accepts a renewal charge that was recorded, matching on the stored invoice id', async () => {
    seed((db) => {
      const subId = insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_ok', status: 'active',
      });
      insertPayment(db, {
        id: 'pay-renewal', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500,
        recurring_subscription_id: subId, stripe_subscription_id: 'sub_ok',
        stripe_invoice_id: 'in_ok',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_ok', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_ok', subscriptionId: 'sub_ok', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.issuesRaised).toBe(0);
  });

  it('reports a renewal booked in a different currency than the provider collected', async () => {
    // One-time payments compare amount AND currency, deliberately, because
    // equal numbers in different currencies are a discrepancy rather than a
    // match. A renewal is money in exactly the same sense, and checking only
    // that a row exists passed a charge booked in a currency the money never
    // moved in as reconciled.
    seed((db) => {
      const subId = insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_ccy', status: 'active',
      });
      insertPayment(db, {
        id: 'pay-renewal-ccy', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, currency: 'EUR',
        recurring_subscription_id: subId, stripe_subscription_id: 'sub_ccy',
        stripe_invoice_id: 'in_ccy',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_ccy', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_ccy', subscriptionId: 'sub_ccy', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('invoice_charge_amount_mismatch');

    const db = openDb();
    try {
      const row = db.prepare(
        `SELECT details_json FROM reconciliation_issues
          WHERE issue_type = 'invoice_charge_amount_mismatch'`,
      ).get() as { details_json: string };
      const details = JSON.parse(row.details_json);
      // Both sides named, so an administrator can see which is which without
      // opening the provider dashboard first.
      expect(details.local_currency).toBe('EUR');
      expect(details.provider_currency).toBe('USD');
    } finally {
      db.close();
    }
  });

  it('reports a renewal booked for a different amount than the provider collected', async () => {
    seed((db) => {
      const subId = insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_amt', status: 'active',
      });
      insertPayment(db, {
        id: 'pay-renewal-amt', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500,
        recurring_subscription_id: subId, stripe_subscription_id: 'sub_amt',
        stripe_invoice_id: 'in_amt',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_amt', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_amt', subscriptionId: 'sub_amt', amountPaidCents: 9900,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('invoice_charge_amount_mismatch');
  });

  it('reports every unrecorded renewal on one subscription, not just the first', async () => {
    // Two renewals missed on the same donation are two separate charges of real
    // money. If the discrepancy's identity stopped at the subscription, the
    // second and every later one would be silently folded into the first and an
    // administrator would repair one charge believing the account was square.
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_two', status: 'active',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_two', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_first', subscriptionId: 'sub_two', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    adapter.setLedgerInvoice({
      id: 'in_second', subscriptionId: 'sub_two', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });

    const result = await (await svc()).runReconciliation({ now: NOW });

    expect(result.issuesRaised).toBe(2);
    const db = openDb();
    try {
      const rows = db.prepare(
        `SELECT stripe_invoice_id FROM reconciliation_issues
         WHERE issue_type = 'invoice_charge_missing_locally'
         ORDER BY stripe_invoice_id`,
      ).all() as { stripe_invoice_id: string }[];
      expect(rows.map((r) => r.stripe_invoice_id)).toEqual(['in_first', 'in_second']);
    } finally {
      db.close();
    }
  });

  it('still reports each missed renewal exactly once when the pass runs again', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_rerun', status: 'active',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_rerun', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_rerun_a', subscriptionId: 'sub_rerun', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    adapter.setLedgerInvoice({
      id: 'in_rerun_b', subscriptionId: 'sub_rerun', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });

    const service = await svc();
    const first = await service.runReconciliation({ now: NOW });
    const second = await service.runReconciliation({ now: NOW });

    expect(first.issuesRaised).toBe(2);
    expect(second.issuesRaised).toBe(0);
    expect(second.duplicatesSkipped).toBe(2);
  });

  it('reports an unmirrored subscription once, not twice, when its invoice is also unmatched', async () => {
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_ghost', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_ghost', subscriptionId: 'sub_ghost', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toEqual(['provider_subscription_missing_locally']);
  });
});

describe('records the comparison deliberately does not report', () => {
  it('accepts a refunded payment whose provider intent still reads settled', async () => {
    // A refund does not move the provider intent off succeeded: the charge did
    // succeed, and the reversal is a separate provider record. Reading that as a
    // status mismatch would re-raise the same issue for every refund on every
    // nightly pass, which is how a genuine alert channel turns into noise.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-refunded', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'refunded', amount_cents: 2500, stripe_payment_intent_id: 'pi_refunded',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_refunded', platformPaymentId: 'pay-refunded', amountCents: 2500, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });

    const result = await (await svc()).runReconciliation({ now: NOW });

    expect(result.issuesRaised).toBe(0);
  });

  it('still reports a genuine status disagreement on a payment that was never refunded', async () => {
    // Guards the guard: the refund allowance must not swallow the mismatch
    // class it sits inside.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-still-pending', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'pending', amount_cents: 2500, stripe_payment_intent_id: 'pi_settled',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_settled', platformPaymentId: 'pay-still-pending', amountCents: 2500, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW,
    });

    await (await svc()).runReconciliation({ now: NOW });

    expect(issueTypes()).toEqual(['payment_status_mismatch']);
  });
});

describe('the delivery grace period', () => {
  // A webhook and a ledger read do not land at the same instant, so a record
  // seconds old legitimately exists on one side only. Judging it immediately
  // reports two systems catching up with each other as a discrepancy.
  const JUST_NOW = '2026-07-20T02:50:00.000Z';
  const WELL_BEFORE = '2026-07-20T01:00:00.000Z';

  it('leaves a provider charge that landed moments ago for a later run', async () => {
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_fresh', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: JUST_NOW, platformPaymentId: 'pay-fresh-unrecorded',
    });

    const result = await (await svc()).runReconciliation({ now: NOW });

    expect(result.issuesRaised).toBe(0);
  });

  it('reports the same provider charge once it is older than the grace period', async () => {
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_aged', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: WELL_BEFORE, platformPaymentId: 'pay-aged-unrecorded',
    });

    await (await svc()).runReconciliation({ now: NOW });

    expect(issueTypes()).toEqual(['provider_payment_missing_locally']);
  });

  it('leaves a local payment written moments ago for a later run', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-fresh', member_id: MEMBER, created_at: JUST_NOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_local_fresh',
      });
    });

    const result = await (await svc()).runReconciliation({ now: NOW });

    expect(result.issuesRaised).toBe(0);
  });

  it('leaves a renewal invoice raised moments ago for a later run', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_fresh', status: 'active',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_fresh', customerId: 'cus_x', status: 'active', amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_fresh', subscriptionId: 'sub_fresh', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: JUST_NOW,
    });

    const result = await (await svc()).runReconciliation({ now: NOW });

    expect(result.issuesRaised).toBe(0);
  });
});

describe('re-running the pass', () => {
  it('reports an unresolved discrepancy once, however many nights it runs', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-repeat', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_repeat',
      });
    });
    const service = await svc();
    const first = await service.runReconciliation({ now: NOW });
    const second = await service.runReconciliation({ now: NOW });
    expect(first.issuesRaised).toBe(1);
    expect(second.issuesRaised).toBe(0);
    expect(second.duplicatesSkipped).toBe(1);
    expect(issueTypes()).toHaveLength(1);
  });

  it('de-duplicates structurally, so overlapping runs cannot both raise the same issue', async () => {
    // The idempotency guarantee cannot rest on a check-then-insert in service
    // code: two overlapping runs (the nightly pass and an operator re-running
    // it) both read "not present" before either commits. Raising the same draft
    // twice in a row proves the constraint, not the check, is what holds.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-atomic', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_atomic',
      });
    });
    const service = await svc();
    const draft = {
      issueType: 'payment_missing_at_provider' as const,
      paymentId: 'pay-atomic',
      stripePaymentIntentId: 'pi_atomic',
      stripeSubscriptionId: null,
      stripeInvoiceId: null,
      details: { reason: 'test' },
    };
    expect(service.raiseIssue(draft, NOW)).toBe(true);
    expect(service.raiseIssue(draft, NOW)).toBe(false);
    expect(issueTypes()).toHaveLength(1);
  });

  it('de-duplicates a discrepancy whose references are null, which a unique index alone would miss', async () => {
    // SQLite treats NULLs as distinct in a unique index, so a discrepancy with
    // no local payment id would duplicate on every run without the coalesced
    // index expression behind it.
    const service = await svc();
    const draft = {
      issueType: 'provider_payment_missing_locally' as const,
      paymentId: null,
      stripePaymentIntentId: 'pi_nulls',
      stripeSubscriptionId: null,
      stripeInvoiceId: null,
      details: { reason: 'test' },
    };
    expect(service.raiseIssue(draft, NOW)).toBe(true);
    expect(service.raiseIssue(draft, NOW)).toBe(false);
    expect(issueTypes()).toHaveLength(1);
  });

  it('raises a payments work-queue item per issue, so a discrepancy reaches the dashboard', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-wq', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_wq',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const row = db.prepare(
        "SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = 'reconciliation_discrepancy'",
      ).get() as { c: number };
      expect(row.c).toBe(1);
    } finally {
      db.close();
    }
  });

  it('never rewrites either side, because a mismatch is evidence for a human rather than something to correct', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-untouched', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_untouched',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_untouched', platformPaymentId: 'pay-untouched', amountCents: 9900, currency: 'USD', status: 'canceled', createdAt: IN_WINDOW,
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const row = db.prepare('SELECT status, amount_cents FROM payments WHERE id = ?').get('pay-untouched') as
        { status: string; amount_cents: number };
      expect(row.status).toBe('succeeded');
      expect(row.amount_cents).toBe(2500);
    } finally {
      db.close();
    }
  });
});

describe('resolving an issue', () => {
  async function oneOutstandingIssue(): Promise<string> {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-res', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_res',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      return (db.prepare('SELECT id FROM reconciliation_issues LIMIT 1').get() as { id: string }).id;
    } finally {
      db.close();
    }
  }

  it('records who decided, when, and why', async () => {
    const issueId = await oneOutstandingIssue();
    await (await svc()).resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Checked the provider console; a test charge.' });
    const db = openDb();
    try {
      const row = db.prepare('SELECT * FROM reconciliation_issues WHERE id = ?').get(issueId) as Record<string, unknown>;
      expect(row.status).toBe('resolved');
      expect(row.resolved_by_member_id).toBe(ADMIN);
      expect(row.resolution_notes).toBe('Checked the provider console; a test charge.');
      expect(row.resolved_at).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('closes the discrepancy work-queue twin in the same step, so the two never drift apart', async () => {
    const issueId = await oneOutstandingIssue();
    const twinQuery =
      "SELECT status, resolved_by_member_id, decision_label, reason_text FROM work_queue_items " +
      "WHERE task_type = 'reconciliation_discrepancy' AND entity_type = 'reconciliation_issue' AND entity_id = ?";

    const db = openDb();
    try {
      const before = db.prepare(twinQuery).get(issueId) as { status: string };
      expect(before.status).toBe('open');
    } finally {
      db.close();
    }

    await (await svc()).resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Located in the dashboard.' });

    const after = openDb();
    try {
      const twin = after.prepare(twinQuery).get(issueId) as {
        status: string;
        resolved_by_member_id: string;
        decision_label: string;
        reason_text: string;
      };
      expect(twin.status).toBe('resolved');
      expect(twin.resolved_by_member_id).toBe(ADMIN);
      expect(twin.decision_label).toBe('closed_with_reconciliation_issue');
      expect(twin.reason_text).toBe('Located in the dashboard.');
    } finally {
      after.close();
    }
  });

  it('leaves the queue untouched when a second resolution finds the issue already resolved, with no orphaned audit row', async () => {
    const issueId = await oneOutstandingIssue();
    const service = await svc();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'First decision.' });
    // The same discrepancy on a later run is carried forward under the first
    // decision rather than raised again, so it opens no fresh twin either.
    await service.runReconciliation({ now: NOW });
    expect(service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Second decision.' }).status)
      .toBe('already_held');

    const db = openDb();
    try {
      const resolvedTwins = db.prepare(
        "SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = 'reconciliation_discrepancy' AND status = 'resolved'",
      ).get() as { c: number };
      const openTwins = db.prepare(
        "SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = 'reconciliation_discrepancy' AND status = 'open'",
      ).get() as { c: number };
      // The first resolution closed the one twin; the second changed nothing.
      expect(resolvedTwins.c).toBe(1);
      expect(openTwins.c).toBe(0);
      const auditCount = db.prepare(
        "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.reconciliation_issue_resolved' AND entity_id = ?",
      ).get(issueId) as { c: number };
      expect(auditCount.c).toBe(1);
    } finally {
      db.close();
    }
  });

  it('refuses an empty or whitespace note, because a closed issue with no explanation helps nobody', async () => {
    const issueId = await oneOutstandingIssue();
    const service = await svc();
    const { ValidationError } = await import('../../src/services/serviceErrors');
    expect(() => service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: '' })).toThrow(ValidationError);
    expect(() => service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: '   ' })).toThrow(ValidationError);
  });

  it('reports an unknown issue as missing', async () => {
    const service = await svc();
    const { NotFoundError } = await import('../../src/services/serviceErrors');
    expect(() => service.resolveIssue({ issueId: 'rec_nope', adminMemberId: ADMIN, notes: 'x' }))
      .toThrow(NotFoundError);
  });

  it('answers a second resolution with the first one rather than overwriting the first administrator note', async () => {
    const issueId = await oneOutstandingIssue();
    const service = await svc();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'First decision.' });
    const again = service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Second decision.' });
    expect(again).toMatchObject({ status: 'already_held', resolvedBySlug: 'recon_admin' });
    const db = openDb();
    try {
      const row = db.prepare('SELECT resolution_notes FROM reconciliation_issues WHERE id = ?').get(issueId) as
        { resolution_notes: string };
      expect(row.resolution_notes).toBe('First decision.');
    } finally {
      db.close();
    }
  });

  // A resolved discrepancy whose figures have not moved is a reconciling item an
  // administrator already explained. Raising it again every night buries the
  // queue in questions already answered; dropping it silently hides that the
  // books still differ. It is carried forward under its explanation instead.
  it('carries a resolved discrepancy forward under its explanation while its figures are unchanged', async () => {
    const issueId = await oneOutstandingIssue();
    const service = await svc();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'A rehearsal charge; left as is.' });
    const db = openDb();
    const countRows = () => ({
      issues: (db.prepare('SELECT COUNT(*) AS c FROM reconciliation_issues').get() as { c: number }).c,
      raisedAudit: (db.prepare(
        "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.reconciliation_issue_raised'",
      ).get() as { c: number }).c,
      queue: (db.prepare(
        "SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = 'reconciliation_discrepancy'",
      ).get() as { c: number }).c,
    });
    try {
      const before = countRows();
      const again = await service.runReconciliation({ now: NOW });
      expect(again.issuesRaised).toBe(0);
      expect(again.carriedForward).toEqual([
        expect.objectContaining({
          id: issueId,
          paymentId: 'pay-res',
          resolutionNotes: 'A rehearsal charge; left as is.',
          resolvedBySlug: 'recon_admin',
          resolvedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      ]);
      expect(countRows()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('raises a new issue when a resolved discrepancy comes back with different figures', async () => {
    const issueId = await oneOutstandingIssue();
    const service = await svc();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Handled.' });
    seed((db) => db.prepare("UPDATE payments SET amount_cents = 9900 WHERE id = 'pay-res'").run());
    const again = await service.runReconciliation({ now: NOW });
    expect(again.issuesRaised).toBe(1);
    expect(again.carriedForward).toEqual([]);
  });

  // Defect caught: only the platform's side of a status mismatch was compared,
  // so a provider status that moved after the resolution (a payment the
  // provider then canceled, say) was carried forward under the old note.
  it('raises a new issue when only the provider status of a resolved mismatch has changed', async () => {
    const service = await svc();
    const adapter = await stub();
    seed((db) => insertPayment(db, {
      id: 'pay-prov', member_id: MEMBER, created_at: IN_WINDOW, status: 'succeeded',
      amount_cents: 2600, stripe_payment_intent_id: 'pi_prov',
    }));
    adapter.setLedgerPaymentIntent({
      id: 'pi_prov', amountCents: 2600, currency: 'USD', status: 'processing',
      createdAt: IN_WINDOW, platformPaymentId: 'pay-prov',
    });
    const first = await service.runReconciliation({ now: NOW });
    expect(first.issuesRaised).toBe(1);
    const issueId = (() => {
      const db = openDb();
      try {
        return (db.prepare(
          "SELECT id FROM reconciliation_issues WHERE payment_id = 'pay-prov' AND status = 'outstanding'",
        ).get() as { id: string }).id;
      } finally {
        db.close();
      }
    })();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Settling at the provider.' });

    adapter.setLedgerPaymentIntent({
      id: 'pi_prov', amountCents: 2600, currency: 'USD', status: 'canceled',
      createdAt: IN_WINDOW, platformPaymentId: 'pay-prov',
    });
    const again = await service.runReconciliation({ now: NOW });
    expect(again.issuesRaised).toBe(1);
    expect(again.carriedForward).toEqual([]);
  });

  it('drops a carried-forward item once the run no longer finds it', async () => {
    const issueId = await oneOutstandingIssue();
    const service = await svc();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Handled.' });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_res', amountCents: 2500, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: 'pay-res',
    });
    const cleared = await service.runReconciliation({ now: NOW });
    expect(cleared.issuesRaised).toBe(0);
    expect(cleared.carriedForward).toEqual([]);
  });
});

describe('retention', () => {
  it('purges resolved issues past their expiry but keeps outstanding ones however old', async () => {
    const service = await svc();
    seed((db) => {
      insertPayment(db, {
        id: 'pay-ret', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_ret',
      });
    });
    await service.runReconciliation({ now: NOW });
    const db = openDb();
    let issueId: string;
    try {
      issueId = (db.prepare('SELECT id FROM reconciliation_issues LIMIT 1').get() as { id: string }).id;
    } finally {
      db.close();
    }
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Handled.' });

    // Nothing is due yet at the moment of resolution.
    expect(service.purgeExpiredResolvedIssues({ now: NOW }).deleted).toBe(0);
    // Well past the retention window, the resolved row goes.
    const farFuture = daysAfterResolution(issueId, 180);
    expect(service.purgeExpiredResolvedIssues({ now: farFuture }).deleted).toBe(1);

    // An outstanding issue of the same vintage survives the same sweep.
    await service.runReconciliation({ now: NOW });
    expect(service.purgeExpiredResolvedIssues({ now: farFuture }).deleted).toBe(0);
    expect(service.countOutstandingIssues()).toBe(1);
  });

  // Defect caught: retention counted from when the discrepancy was found, so
  // one that took months to settle is deleted the day after it is settled and
  // the treasurer is never told how the question was answered.
  it('keeps an issue resolved long after it was found for the full retention, counted from its resolution', async () => {
    const service = await svc();
    seed((db) => {
      insertPayment(db, {
        id: 'pay-late', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 3700, stripe_payment_intent_id: 'pi_late',
      });
    });
    const found = await service.runReconciliation({ now: NOW });
    expect(found.raised).toEqual([expect.objectContaining({ paymentId: 'pay-late' })]);
    const issueId = found.raised[0].id;
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Settled by bank transfer.' });
    // The span between finding and resolving is itself longer than the
    // retention, which is what makes this resolution a late one.
    expect(daysAfterResolution(issueId, 0).getTime() - NOW.getTime()).toBeGreaterThan(90 * 86_400_000);

    const nextDay = daysAfterResolution(issueId, 1);
    const dayBeforeExpiry = daysAfterResolution(issueId, 89);
    const dayAfterExpiry = daysAfterResolution(issueId, 91);
    const resolvedDay = daysAfterResolution(issueId, 0).toISOString().slice(0, 10);

    service.purgeExpiredResolvedIssues({ now: nextDay });
    expect(storedIssue(issueId), 'the issue the day after its resolution').toMatchObject({
      status: 'resolved', resolution_notes: 'Settled by bank transfer.',
    });
    expect(service.sendReconciliationDigest({ now: nextDay }).resolved).toBe(1);
    expect(digestBodyFor(nextDay)).toContain(`37.00 USD - resolved by recon_admin on ${resolvedDay}`);

    service.purgeExpiredResolvedIssues({ now: dayBeforeExpiry });
    expect(storedIssue(issueId), 'the issue 89 days after its resolution').toBeDefined();
    expect(service.purgeExpiredResolvedIssues({ now: dayAfterExpiry }).issuesDeleted).toBe(1);
    expect(storedIssue(issueId), 'the issue 91 days after its resolution').toBeUndefined();
  });

  // Defect caught: an accepted mismatch the nightly run still finds loses its
  // record when the retention passes, so the question an administrator already
  // answered is put back in the queue as new.
  it('keeps an accepted mismatch while runs still find it unchanged, then for the full retention after the last one', async () => {
    const service = await svc();
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        id: 'rds-accepted', member_id: MEMBER, stripe_subscription_id: 'sub_accepted', status: 'active',
      });
    });
    const found = await service.runReconciliation({ now: NOW });
    expect(found.raised).toEqual([
      expect.objectContaining({ issueType: 'subscription_missing_at_provider' }),
    ]);
    const issueId = found.raised[0].id;
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Donor pays by cheque; left as is.' });

    const day80 = daysAfterResolution(issueId, 80);
    const day100 = daysAfterResolution(issueId, 100);
    const day189 = daysAfterResolution(issueId, 189);
    const day191 = daysAfterResolution(issueId, 191);
    const carriedUnderItsNote = [expect.objectContaining({
      id: issueId, resolutionNotes: 'Donor pays by cheque; left as is.', resolvedBySlug: 'recon_admin',
    })];

    expect((await service.runReconciliation({ now: day80 })).carriedForward).toEqual(carriedUnderItsNote);

    service.purgeExpiredResolvedIssues({ now: day100 });
    expect(storedIssue(issueId), 'the issue 20 days after a run found it').toBeDefined();
    const later = await service.runReconciliation({ now: day100 });
    expect(later.raised).toEqual([]);
    expect(later.carriedForward).toEqual(carriedUnderItsNote);

    service.purgeExpiredResolvedIssues({ now: day189 });
    expect(storedIssue(issueId), 'the issue 89 days after the last run that found it').toBeDefined();
    expect(service.purgeExpiredResolvedIssues({ now: day191 }).issuesDeleted).toBe(1);
    expect(storedIssue(issueId), 'the issue 91 days after the last run that found it').toBeUndefined();
  });

  // Defect caught: one mismatch still being found keeps every other settled
  // issue alive with it, or an explanation whose figures have since changed is
  // kept as though it still held, so settled issues are never cleared.
  it('restarts the retention only of the issue a run carries forward, not of others already resolved', async () => {
    const service = await svc();
    const adapter = await stub();
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        id: 'rds-still', member_id: MEMBER, stripe_subscription_id: 'sub_still', status: 'active',
      });
      insertRecurringDonationSubscription(db, {
        id: 'rds-moved', member_id: MEMBER, stripe_subscription_id: 'sub_moved', status: 'active',
      });
    });
    adapter.setLedgerSubscription({
      id: 'sub_moved', customerId: 'cus_moved', status: 'past_due', amountCents: 2500, currency: 'USD',
    });
    const found = await service.runReconciliation({ now: NOW });
    expect(found.raised).toHaveLength(2);
    const stillFound = found.raised.find((i) => i.issueType === 'subscription_missing_at_provider')!.id;
    const changedSince = found.raised.find((i) => i.issueType === 'subscription_status_mismatch')!.id;
    service.resolveIssue({ issueId: stillFound, adminMemberId: ADMIN, notes: 'Left as is.' });
    service.resolveIssue({ issueId: changedSince, adminMemberId: ADMIN, notes: 'Card being replaced.' });

    // The provider's status moves, so this one comes back as a new issue.
    adapter.setLedgerSubscription({
      id: 'sub_moved', customerId: 'cus_moved', status: 'canceled', amountCents: 2500, currency: 'USD',
    });
    const later = await service.runReconciliation({ now: daysAfterResolution(stillFound, 80) });
    expect(later.carriedForward).toEqual([expect.objectContaining({ id: stillFound })]);
    expect(later.raised).toEqual([expect.objectContaining({ issueType: 'subscription_status_mismatch' })]);

    service.purgeExpiredResolvedIssues({ now: daysAfterResolution(stillFound, 100) });
    expect(storedIssue(stillFound), 'the issue the run carried forward').toBeDefined();
    expect(storedIssue(changedSince), 'the resolved issue the run did not carry forward').toBeUndefined();
    expect(storedIssue(later.raised[0].id), 'the new outstanding issue').toMatchObject({ status: 'outstanding' });
  });

  // Defect caught: an administrator changes how long settled issues are kept
  // and nothing changes, or an issue outlives the day its retention ends.
  it('keeps an issue for the configured number of days, from its resolution and from the last run that found it', async () => {
    const service = await svc();
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        id: 'rds-configured', member_id: MEMBER, stripe_subscription_id: 'sub_configured', status: 'active',
      });
      insertPayment(db, {
        id: 'pay-configured', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 4100, stripe_payment_intent_id: 'pi_configured',
      });
      insertSystemConfig(db, {
        config_key: 'reconciliation_expiry_days', value_json: '30',
        effective_start_at: '2026-01-01T00:00:00.000Z',
      });
    });
    try {
      const found = await service.runReconciliation({ now: NOW });
      expect(found.raised).toHaveLength(2);
      const stillFound = found.raised.find((i) => i.issueType === 'subscription_missing_at_provider')!.id;
      const foundOnce = found.raised.find((i) => i.paymentId === 'pay-configured')!.id;
      service.resolveIssue({ issueId: stillFound, adminMemberId: ADMIN, notes: 'Left as is.' });
      service.resolveIssue({ issueId: foundOnce, adminMemberId: ADMIN, notes: 'Settled by bank transfer.' });

      // The payment is older than the days this run compares, so only the
      // subscription is found again.
      const later = await service.runReconciliation({ now: daysAfterResolution(stillFound, 20) });
      expect(later.carriedForward).toEqual([expect.objectContaining({ id: stillFound })]);

      service.purgeExpiredResolvedIssues({ now: daysAfterResolution(foundOnce, 29) });
      expect(storedIssue(foundOnce), 'the issue 29 days after its resolution').toBeDefined();
      const thirtyDays = daysAfterResolution(foundOnce, 30);
      const lastDay = daysAfterResolution(stillFound, 49);
      const fiftyDays = daysAfterResolution(stillFound, 50);
      service.purgeExpiredResolvedIssues({ now: thirtyDays });
      expect(storedIssue(foundOnce), 'the issue 30 days after its resolution').toBeUndefined();

      service.purgeExpiredResolvedIssues({ now: lastDay });
      expect(storedIssue(stillFound), 'the issue 29 days after the last run that found it').toBeDefined();
      service.purgeExpiredResolvedIssues({ now: fiftyDays });
      expect(storedIssue(stillFound), 'the issue 30 days after the last run that found it').toBeUndefined();
    } finally {
      // Settings are only ever added to, so a later row puts the default back
      // for the cases that follow.
      seed((db) => insertSystemConfig(db, {
        config_key: 'reconciliation_expiry_days', value_json: '90',
        effective_start_at: '2026-01-02T00:00:00.000Z',
      }));
    }
  });
});

describe('period totals and export', () => {
  // The tests below run in their own months. Seeded rows accumulate across this
  // file, and these assert on whole-range figures, so sharing a window with the
  // other totals tests would make each one depend on what ran before it.
  const REHEARSAL_MONTH = { at: '2026-03-05T12:00:00.000Z', from: '2026-03-01', to: '2026-04-01' };
  const UNKNOWN_MONTH = { at: '2026-04-05T12:00:00.000Z', from: '2026-04-01', to: '2026-05-01' };
  const ALL_REAL_MONTH = { at: '2026-05-05T12:00:00.000Z', from: '2026-05-01', to: '2026-06-01' };
  const REFUND_MONTH = { at: '2026-06-05T12:00:00.000Z', from: '2026-06-01', to: '2026-07-01' };

  it('keeps rehearsal money out of the totals and says that it did', async () => {
    // Production is proven with the provider in test mode before it goes live,
    // so rehearsal charges sit in the same table as real ones. A total that
    // swept them in would report money the organization never took, and one
    // that dropped them silently would read as money gone missing.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-real', member_id: MEMBER, payment_type: 'donation', created_at: REHEARSAL_MONTH.at,
        status: 'succeeded', amount_cents: 5000, provider_livemode: 1,
      });
      insertPayment(db, {
        id: 'pay-rehearsal', member_id: MEMBER, payment_type: 'donation',
        created_at: REHEARSAL_MONTH.at,
        status: 'succeeded', amount_cents: 90000, provider_livemode: 0,
      });
    });
    const { periodTotals, periodTotalsExclusionLine } =
      await import('../../src/services/paymentReconciliationService');
    const donations = periodTotals(REHEARSAL_MONTH.from, REHEARSAL_MONTH.to)
      .find((r) => r.currency === 'USD' && r.categoryLabel === 'Donation');
    expect(donations?.grossDisplay).toBe('50.00 USD');
    expect(donations?.count).toBe(1);
    expect(periodTotalsExclusionLine(REHEARSAL_MONTH.from, REHEARSAL_MONTH.to))
      .toBe('These totals count real money only. Set aside: 1 test-mode payment.');
  });

  it('sets aside a payment whose provider mode was never recorded rather than counting it', async () => {
    // A row predating the provider-mode flag cannot be shown to be real money,
    // and a total is the last place to let a missing value read as real.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-unknown-mode', member_id: MEMBER, payment_type: 'donation',
        created_at: UNKNOWN_MONTH.at, status: 'succeeded', amount_cents: 7000,
        provider_livemode: null,
      });
    });
    const { periodTotals, periodTotalsExclusionLine } =
      await import('../../src/services/paymentReconciliationService');
    const donations = periodTotals(UNKNOWN_MONTH.from, UNKNOWN_MONTH.to)
      .find((r) => r.currency === 'USD' && r.categoryLabel === 'Donation');
    expect(donations).toBeUndefined();
    expect(periodTotalsExclusionLine(UNKNOWN_MONTH.from, UNKNOWN_MONTH.to)).toBe(
      'These totals count real money only. Set aside: 1 payment whose provider mode was never recorded.',
    );
  });

  it('says nothing about exclusions when every payment in the range is real money', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-all-real', member_id: MEMBER, payment_type: 'donation',
        created_at: ALL_REAL_MONTH.at,
        status: 'succeeded', amount_cents: 1200, provider_livemode: 1,
      });
    });
    const { periodTotalsExclusionLine } =
      await import('../../src/services/paymentReconciliationService');
    expect(periodTotalsExclusionLine(ALL_REAL_MONTH.from, ALL_REAL_MONTH.to)).toBeNull();
  });

  it('does not net a rehearsal refund against real money', async () => {
    // The refund pass has to carry the same filter as the gross pass, or a
    // test-mode refund would reduce a real total.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-real-gross', member_id: MEMBER, payment_type: 'donation',
        created_at: REFUND_MONTH.at,
        status: 'succeeded', amount_cents: 8000, provider_livemode: 1,
      });
      insertPayment(db, {
        id: 'pay-rehearsal-refunded', member_id: MEMBER, payment_type: 'donation',
        created_at: REFUND_MONTH.at, status: 'refunded', amount_cents: 8000, provider_livemode: 0,
      });
      insertAuditEntry(db, {
        action_type: 'payment.refunded',
        actor_type: 'system',
        entity_type: 'payment', entity_id: 'pay-rehearsal-refunded',
        metadata: { refunded_amount_cents: 8000, currency: 'USD' },
      });
    });
    const { periodTotals } = await import('../../src/services/paymentReconciliationService');
    const donations = periodTotals(REFUND_MONTH.from, REFUND_MONTH.to)
      .find((r) => r.currency === 'USD' && r.categoryLabel === 'Donation');
    expect(donations?.grossDisplay).toBe('80.00 USD');
    expect(donations?.refundedDisplay).toBe('0.00 USD');
    expect(donations?.netDisplay).toBe('80.00 USD');
  });

  it('nets a partial refund out of the period total instead of reporting it at full value', async () => {
    // A partial refund never touches the payment row, by design, so gross alone
    // counts a half-returned charge at full value forever. That is the number
    // that would otherwise reach a board report.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-net', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 10000,
      });
      insertAuditEntry(db, {
        action_type: 'payment.partially_refunded',
        actor_type: 'system',
        entity_type: 'payment',
        entity_id: 'pay-net',
        metadata: { refunded_amount_cents: 2500, currency: 'USD' },
      });
    });
    const { periodTotals } = await import('../../src/services/paymentReconciliationService');
    const rows = periodTotals('2026-07-01', '2026-08-01');
    const donations = rows.find((r) => r.currency === 'USD' && r.categoryLabel === 'Donation');
    expect(donations?.grossDisplay).toBe('100.00 USD');
    expect(donations?.refundedDisplay).toBe('25.00 USD');
    expect(donations?.netDisplay).toBe('75.00 USD');
  });

  it('counts a cumulative refund once rather than adding the partial to the full', async () => {
    // The provider reports the total refunded so far on each refund event, so a
    // partial followed by a full one describes overlapping money. Adding both
    // rows would report more going back than ever came in.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-cumulative', member_id: MEMBER, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'refunded', amount_cents: 10000,
      });
      insertAuditEntry(db, {
        action_type: 'payment.partially_refunded',
        actor_type: 'system',
        entity_type: 'payment', entity_id: 'pay-cumulative',
        metadata: { refunded_amount_cents: 4000, currency: 'USD' },
      });
      insertAuditEntry(db, {
        action_type: 'payment.refunded',
        actor_type: 'system',
        entity_type: 'payment', entity_id: 'pay-cumulative',
        metadata: { refunded_amount_cents: 10000, currency: 'USD' },
      });
    });
    const { periodTotals } = await import('../../src/services/paymentReconciliationService');
    const rows = periodTotals('2026-07-01', '2026-08-01');
    const donations = rows.find((r) => r.currency === 'USD' && r.categoryLabel === 'Donation');
    expect(donations?.refundedDisplay).toBe('100.00 USD');
    expect(donations?.netDisplay).toBe('0.00 USD');
  });

});

describe('duplicate charges', () => {
  it('asks about the same member charged the same amount twice in quick succession', async () => {
    // The requirement names unexpected duplicates as a discrepancy the nightly
    // job records, and nothing looked. This platform's own guarantees are what
    // hide the case: each attempt mints its own payment id and its own checkout
    // session, so a member who pays twice produces two rows that each match a
    // provider settlement exactly and compare clean in every other pass.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-dup-first', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:00:00.000Z', status: 'succeeded', amount_cents: 5000,
        stripe_payment_intent_id: 'pi_dup_first',
      });
      insertPayment(db, {
        id: 'pay-dup-second', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:09:00.000Z', status: 'succeeded', amount_cents: 5000,
        stripe_payment_intent_id: 'pi_dup_second',
      });
    });
    const adapter = await stub();
    adapter.setLedgerPaymentIntent({
      id: 'pi_dup_first', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: '2026-07-18T12:00:00.000Z', platformPaymentId: 'pay-dup-first',
    });
    adapter.setLedgerPaymentIntent({
      id: 'pi_dup_second', amountCents: 5000, currency: 'USD', status: 'succeeded',
      createdAt: '2026-07-18T12:09:00.000Z', platformPaymentId: 'pay-dup-second',
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toContain('duplicate_provider_charge');

    const db = openDb();
    try {
      const row = db.prepare(
        `SELECT details_json FROM reconciliation_issues
          WHERE issue_type = 'duplicate_provider_charge'`,
      ).get() as { details_json: string };
      const details = JSON.parse(row.details_json);
      // Both payments named, so the reader can look at the pair rather than
      // hunting for the partner of the one that was flagged.
      expect(details.first_payment_id).toBe('pay-dup-first');
      expect(details.second_payment_id).toBe('pay-dup-second');
      expect(details.minutes_apart).toBe(9);
    } finally {
      db.close();
    }
  });

  it('says nothing about two gifts far enough apart to be meant', async () => {
    // A member who gives twice in a week is being generous, not double-charged.
    // A question asked too often stops being read.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-apart-first', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-16T12:00:00.000Z', status: 'succeeded', amount_cents: 5000,
      });
      insertPayment(db, {
        id: 'pay-apart-second', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:00:00.000Z', status: 'succeeded', amount_cents: 5000,
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).not.toContain('duplicate_provider_charge');
  });

  it('says nothing about two different amounts, or two different members', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-diff-amount', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:00:00.000Z', status: 'succeeded', amount_cents: 5000,
      });
      insertPayment(db, {
        id: 'pay-diff-amount-2', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:05:00.000Z', status: 'succeeded', amount_cents: 2500,
      });
      insertPayment(db, {
        id: 'pay-diff-member', member_id: ADMIN, payment_type: 'donation',
        created_at: '2026-07-18T12:06:00.000Z', status: 'succeeded', amount_cents: 5000,
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).not.toContain('duplicate_provider_charge');
  });

  // Defect caught, both ways in one run. A recurring donation whose signup
  // charge and first renewal the provider billed minutes apart (as a test
  // clock does) is put to the treasurer as a possible double payment, when the
  // two are successive billing periods. And the exclusion reaching too far: a
  // member charged the same amount on two different recurring donations minutes
  // apart is no longer asked about, though that is the double signup this pass
  // exists to surface.
  it('never asks about two billing periods of one recurring donation, and still asks about two donations started together', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        id: 'rds-one', member_id: MEMBER, stripe_subscription_id: 'sub_one', status: 'active',
      });
      insertRecurringDonationSubscription(db, {
        id: 'rds-a', member_id: ADMIN, stripe_subscription_id: 'sub_a', status: 'active',
      });
      insertRecurringDonationSubscription(db, {
        id: 'rds-b', member_id: ADMIN, stripe_subscription_id: 'sub_b', status: 'active',
      });
      // One donation: its signup invoice and its first renewal, five minutes apart.
      insertPayment(db, {
        id: 'pay-one-signup', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:00:00.000Z', status: 'succeeded', amount_cents: 1000,
        recurring_subscription_id: 'rds-one', stripe_subscription_id: 'sub_one', stripe_invoice_id: 'in_one_1',
      });
      insertPayment(db, {
        id: 'pay-one-renewal', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:05:00.000Z', status: 'succeeded', amount_cents: 1000,
        recurring_subscription_id: 'rds-one', stripe_subscription_id: 'sub_one', stripe_invoice_id: 'in_one_2',
      });
      // Two donations started by one member, each billed once, five minutes apart.
      insertPayment(db, {
        id: 'pay-a-signup', member_id: ADMIN, payment_type: 'donation',
        created_at: '2026-07-18T12:00:00.000Z', status: 'succeeded', amount_cents: 1000,
        recurring_subscription_id: 'rds-a', stripe_subscription_id: 'sub_a', stripe_invoice_id: 'in_a_1',
      });
      insertPayment(db, {
        id: 'pay-b-signup', member_id: ADMIN, payment_type: 'donation',
        created_at: '2026-07-18T12:05:00.000Z', status: 'succeeded', amount_cents: 1000,
        recurring_subscription_id: 'rds-b', stripe_subscription_id: 'sub_b', stripe_invoice_id: 'in_b_1',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });

    const db = openDb();
    try {
      const rows = db.prepare(
        `SELECT payment_id, details_json FROM reconciliation_issues
          WHERE issue_type = 'duplicate_provider_charge'`,
      ).all() as { payment_id: string; details_json: string }[];
      expect(rows.map((r) => r.payment_id)).toEqual(['pay-b-signup']);
      expect(JSON.parse(rows[0].details_json).first_payment_id).toBe('pay-a-signup');
    } finally {
      db.close();
    }
  });

  // Defect caught: the billing-period exclusion matches two payments that
  // belong to no recurring donation at all, because "no donation" equals "no
  // donation", so a member charged twice would go unasked about whenever the
  // two rows carry invoice ids. The write paths set an invoice id only beside a
  // recurring donation; the schema does not require that, so this shape is
  // built here deliberately to hold the exclusion to its own case.
  it('still asks about two payments of no recurring donation, even when each names an invoice', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-noinv-first', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:00:00.000Z', status: 'succeeded', amount_cents: 3000,
        stripe_invoice_id: 'in_loose_1',
      });
      insertPayment(db, {
        id: 'pay-noinv-second', member_id: MEMBER, payment_type: 'donation',
        created_at: '2026-07-18T12:04:00.000Z', status: 'succeeded', amount_cents: 3000,
        stripe_invoice_id: 'in_loose_2',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const rows = db.prepare(
        `SELECT payment_id FROM reconciliation_issues WHERE issue_type = 'duplicate_provider_charge'`,
      ).all() as { payment_id: string }[];
      expect(rows.map((r) => r.payment_id)).toEqual(['pay-noinv-second']);
    } finally {
      db.close();
    }
  });
});

describe('the reconciliation digest', () => {
  it('still sends on a clean period, because the nil report is the liveness signal', async () => {
    // Deliberately the reverse of the earlier behaviour, which stayed silent on
    // a clean period so an empty digest would not train people to ignore it.
    // That reasoning holds for an operator, who has a scheduled-job health
    // surface telling them the job still runs. The reader this report is
    // written for has no such surface, so silence and "the job died three
    // months ago" look identical to them.
    seed((db) => insertSystemJobRun(db, {
      job_name: 'SYS_Reconcile_Payments_Nightly', started_at: '2026-07-20T02:00:00.000Z',
    }));
    const result = (await svc()).sendReconciliationDigest({ now: NOW });
    expect(result.outstanding).toBe(0);
    expect(result.sent).toBe(1);
    expect(result.recipient).toBe(TREASURER_ADDRESS);

    const body = digestBodyFor(NOW);
    // It says plainly that the check ran and found nothing, rather than
    // leaving an empty section for the reader to interpret.
    expect(body).toContain('Everything matched');
    expect(body).toContain('Nothing outstanding.');
    // And where every nightly report lives, because nothing depends on this
    // email being read.
    expect(body).toContain('/admin/payments/reports');

    // The address belongs to no member, so the row carries none to erase.
    const db = openDb();
    try {
      const row = db.prepare(
        'SELECT recipient_member_id FROM outbox_emails WHERE recipient_email = ? AND idempotency_key = ?',
      ).get(TREASURER_ADDRESS, digestKeyFor(NOW)) as { recipient_member_id: string | null };
      expect(row.recipient_member_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('sends one copy a day however many times the daily pass asks', async () => {
    const service = await svc();
    const first = service.sendReconciliationDigest({ now: NOW });
    const again = service.sendReconciliationDigest({ now: NOW });
    expect(first.sent).toBe(1);
    // The second is a duplicate at the outbox key and is not counted as sent
    // twice by the outbox; the service reports what it handed over.
    expect(again.recipient).toBe(TREASURER_ADDRESS);
    const db = openDb();
    try {
      const rows = db.prepare(
        'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_email = ? AND idempotency_key = ?',
      ).get(TREASURER_ADDRESS, `reconciliation-digest:${NOW.toISOString().slice(0, 10)}`) as { c: number };
      expect(rows.c).toBe(1);
    } finally {
      db.close();
    }
  });

  it('says what the last nightly pass compared and set aside', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-digest-live', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 1000, stripe_payment_intent_id: 'pi_digest_live',
      });
      insertPayment(db, {
        id: 'pay-digest-test', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 1000, stripe_payment_intent_id: 'pi_digest_test',
        provider_livemode: 0,
      });
    });
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    await operationsPlatformService.runPaymentReconciliation(new Date(NOW.getTime() + 1));
    // Its own day, so this copy is a fresh outbox row rather than the
    // duplicate of one an earlier case already queued for today.
    const day = new Date(NOW.getTime() + 3 * 86_400_000);
    (await svc()).sendReconciliationDigest({ now: day });
    const body = digestBodyFor(day);
    expect(body).toContain('compared live-mode records');
    expect(body).toContain('1 row was set aside as the other mode');
  });

  it('names what needs a decision, how old the oldest is, and who settled what', async () => {
    // Written for whoever answers for the money: plain descriptions rather than
    // issue-type codes, amounts with their currency, and the resolution half
    // that shows questions are being answered and by whom.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-digest-readable', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 4200, stripe_payment_intent_id: 'pi_digest_readable',
      });
    });
    const service = await svc();
    await service.runReconciliation({ now: NOW });
    // A later day than the other digest cases, so this copy is its own outbox
    // row rather than the duplicate of one already queued.
    const later = new Date(NOW.getTime() + 2 * 86_400_000);
    const result = service.sendReconciliationDigest({ now: later });
    expect(result.sent).toBe(1);

    const body = digestBodyFor(later);
    // A plain description, not the stored issue-type code.
    expect(body).toContain('Local payment with no provider record');
    expect(body).not.toContain('payment_missing_at_provider');
    // The money, with the currency on the face of it.
    expect(body).toContain('42.00 USD');
    // And the section a reader with nothing to do can skip.
    expect(body).toContain('Nothing was resolved during this period.');
  });

  it('reports the outstanding count when there is work waiting', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-digest', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_digest',
      });
    });
    const service = await svc();
    await service.runReconciliation({ now: NOW });
    expect(service.sendReconciliationDigest({ now: NOW }).outstanding).toBe(1);
  });
});

/** One scheduler pass over just the named registry job, on a fixed clock. */
async function tickJob(name: string, now: Date): Promise<boolean> {
  const { JOBS, runDueJobs } = await import('../../src/services/jobRegistry');
  const { ran } = await runDueJobs(
    { now, reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }) },
    JOBS.filter((job) => job.name === name),
  );
  return ran.includes(name);
}

describe('the digest cadence', () => {
  it('sends on the first tick and then holds off until the configured interval elapses', async () => {
    // The scheduler ticks every few minutes, so the config key rather than the
    // tick must govern the true cadence; otherwise administrators would be
    // mailed the same outstanding list over and over.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-digest-gate', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_digest_gate',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });

    expect(await tickJob('SYS_Reconciliation_Digest', NOW)).toBe(true);

    // Immediately after, and a few days later: still inside the default
    // seven-day window, so no second mailing.
    expect(await tickJob('SYS_Reconciliation_Digest', NOW)).toBe(false);
    const threeDaysOn = new Date('2026-07-23T03:00:00.000Z');
    expect(await tickJob('SYS_Reconciliation_Digest', threeDaysOn)).toBe(false);

    // Well past the window, it sends again. The date is deliberately far out
    // rather than exactly eight days on, so the case reads as clearly outside
    // the interval rather than resting on which side of the boundary a
    // same-instant comparison falls.
    const wellPastTheWindow = new Date('2026-09-15T03:00:00.000Z');
    expect(await tickJob('SYS_Reconciliation_Digest', wellPastTheWindow)).toBe(true);

    // Each mailing is the digest for the day its run was for, the same clock
    // the cadence judged it by. Dated by the wall clock instead, both runs would
    // share one day's key and the second report would be dropped as a repeat
    // of the first, so the treasurer would never receive it.
    digestBodyFor(NOW);
    digestBodyFor(wellPastTheWindow);
  });
});

describe('the nightly reconciliation cadence', () => {
  it('runs on the first tick of a UTC day whatever hour that tick falls at', async () => {
    // A cadence that also demanded a particular hour would skip a worker that
    // was down at that hour until the next day, so reconciliation would depend
    // on when the worker happened to be running.
    const earlyTick = new Date('2026-07-21T01:00:00.000Z');
    expect(await tickJob('SYS_Reconcile_Payments_Nightly', earlyTick)).toBe(true);

    // Same UTC day, later in the evening: already done.
    const laterSameDay = new Date('2026-07-21T22:00:00.000Z');
    expect(await tickJob('SYS_Reconcile_Payments_Nightly', laterSameDay)).toBe(false);

    // Next UTC day: runs again.
    const nextDay = new Date('2026-07-22T03:00:00.000Z');
    expect(await tickJob('SYS_Reconcile_Payments_Nightly', nextDay)).toBe(true);
  });
});

describe('purging resolved issues on the daily pass', () => {
  it('clears issues past their retention and records the run', async () => {
    // The purge is wired to the worker tick rather than left to be called by
    // hand: an unwired retention rule is a documented promise the system never
    // keeps.
    seed((db) => {
      insertPayment(db, {
        id: 'pay-purge-job', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_purge_job',
      });
    });
    const service = await svc();
    await service.runReconciliation({ now: NOW });
    const db0 = openDb();
    const issueId = (db0.prepare('SELECT id FROM reconciliation_issues').get() as { id: string }).id;
    db0.close();
    service.resolveIssue({ issueId, adminMemberId: ADMIN, notes: 'Handled with the provider.' });

    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    const pastRetention = daysAfterResolution(issueId, 180);
    const result = await operationsPlatformService.runReconciliationIssuePurge(pastRetention);

    // The breakdown is asserted, not just the total: one number covering two
    // tables cannot say which of them shrank, and an issue purge that silently
    // deleted only counters would read identically.
    expect(result).toEqual({ deleted: 1, issuesDeleted: 1, failureCountersDeleted: 0 });
    const db = openDb();
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM reconciliation_issues').get()).toEqual({ n: 0 });
      // The purge runs once in this file, so its job name identifies the run.
      const run = theOnlyRow<{ status: string }>(
        db,
        rowPin('system_job_runs', `job_name = 'SYS_Purge_Reconciliation_Issues'`),
      );
      expect(run?.status).toBe('succeeded');
    } finally {
      db.close();
    }
  });

  it('leaves an outstanding issue alone however long it has been open', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-keep-open', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_keep_open',
      });
    });
    await (await svc()).runReconciliation({ now: NOW });

    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    const result = await operationsPlatformService.runReconciliationIssuePurge(
      new Date('2027-01-01T00:00:00.000Z'),
    );

    expect(result).toEqual({ deleted: 0, issuesDeleted: 0, failureCountersDeleted: 0 });
    expect(issueTypes()).toHaveLength(1);
  });

  // Defect caught: the counters a public address feeds are never deleted and
  // pile up, or a recent refusal vanishes from the page that reports it.
  it('deletes a webhook-failure counter past its expiry and keeps one still inside it', async () => {
    const expired = '2026-04-20T03:00:00.000Z';
    const current = '2026-07-19T03:00:00.000Z';
    seed((db) => {
      insertStripeWebhookFailure(db, { bucket_start: expired, expires_at: '2026-07-19T03:00:00.000Z' });
      insertStripeWebhookFailure(db, { bucket_start: current, expires_at: '2026-10-17T03:00:00.000Z' });
    });

    const { runRegistryJobNow } = await import('../../src/testkit/runRegistryJob');
    expect(await runRegistryJobNow('SYS_Purge_Reconciliation_Issues', { now: NOW })).toMatchObject({
      status: 'ran', result: { deleted: 1, issuesDeleted: 0, failureCountersDeleted: 1 },
    });

    const db = openDb();
    try {
      expect(db.prepare('SELECT bucket_start FROM stripe_webhook_failures').all()).toEqual([{ bucket_start: current }]);
    } finally {
      db.close();
    }
  });
});

describe('reconciliation window', () => {
  it('reaches back the configured span on an ordinary night', async () => {
    const window = await windowFor(NOW, '2026-07-19T03:00:00.000Z');
    expect(window.createdAfter).toBe('2026-07-13T03:00:00.000Z');
    expect(window.createdBefore).toBe(NOW.toISOString());
  });

  it('reaches back to the last successful run when the job has been down longer than that span', async () => {
    // Without this the window is a fixed span from wall clock, so an outage
    // longer than it leaves a period no later run ever looks at again: not
    // retried, not reported, and recoverable only by someone noticing. The
    // provider's ledger would be the only record of what happened in there.
    //
    // It reaches two hours further back than that run. The previous run left
    // every record younger than the grace period, and every unfinished checkout
    // younger than two hours, for a later run to judge, so a window starting
    // any later would skip some of them: neither run would ever examine them.
    const window = await windowFor(NOW, '2026-06-20T03:00:00.000Z');
    expect(window.createdAfter).toBe('2026-06-20T01:00:00.000Z');
  });

  // Defect caught: a payment opened just before an outage begins, whose
  // settlement never arrived, is never looked at by any run.
  it('reports a checkout the last run before a long outage was too early to judge', async () => {
    seed((db) => {
      insertSystemJobRun(db, {
        job_name: 'SYS_Reconcile_Payments_Nightly', started_at: '2026-06-20T03:00:00.000Z',
      });
      insertPayment(db, {
        id: 'pay-before-outage', member_id: MEMBER, created_at: '2026-06-20T01:30:00.000Z',
        status: 'pending', amount_cents: 2500, stripe_payment_intent_id: null,
      });
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.raised.map((issue) => issue.paymentId)).toEqual(['pay-before-outage']);
  });

  it('falls back to the configured span when no run has ever succeeded', async () => {
    const window = await windowFor(NOW, null);
    expect(window.createdAfter).toBe('2026-07-13T03:00:00.000Z');
  });
});

describe('a checkout that ended without the buyer paying', () => {
  // An expired or released checkout ends canceled or failed with no provider
  // payment intent, because the provider mints the intent only when the buyer
  // pays. That is the ordinary end of a checkout nobody completed. Reporting it
  // as settled money missing at the provider put a false alarm in the queue
  // for every member who closed the payment page.
  it('leaves a canceled or failed checkout with no intent alone, and still reports a settled payment with none', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-expired', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'canceled', amount_cents: 2500, stripe_payment_intent_id: null,
      });
      insertPayment(db, {
        id: 'pay-released', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'failed', amount_cents: 2500, stripe_payment_intent_id: null,
      });
      insertPayment(db, {
        id: 'pay-settled-no-intent', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: null,
      });
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const rows = db.prepare('SELECT issue_type, payment_id FROM reconciliation_issues').all();
      expect(rows).toEqual([
        { issue_type: 'payment_missing_at_provider', payment_id: 'pay-settled-no-intent' },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('a provider subscription created moments ago', () => {
  // The created event and the ledger read do not land at the same instant, so a
  // subscription a member set up minutes ago exists at the provider before its
  // local mirror is written. Raising it as missing locally reported every new
  // recurring gift as unrecorded money.
  it('leaves one inside the grace period for a later run and reports one older than it', async () => {
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_just_created', customerId: 'cus_new', status: 'active',
      amountCents: 2500, currency: 'USD', createdAt: '2026-07-20T02:50:00.000Z',
    });
    adapter.setLedgerSubscription({
      id: 'sub_hour_old', customerId: 'cus_old', status: 'active',
      amountCents: 2500, currency: 'USD', createdAt: '2026-07-20T01:00:00.000Z',
    });
    // Exactly at the cutoff (the run's 03:00 less the 30-minute default grace):
    // still inside the grace, as every other pass treats its boundary.
    adapter.setLedgerSubscription({
      id: 'sub_at_cutoff', customerId: 'cus_edge', status: 'active',
      amountCents: 2500, currency: 'USD', createdAt: '2026-07-20T02:30:00.000Z',
    });
    await (await svc()).runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const rows = db.prepare(
        "SELECT stripe_subscription_id FROM reconciliation_issues WHERE issue_type = 'provider_subscription_missing_locally'",
      ).all();
      expect(rows).toEqual([{ stripe_subscription_id: 'sub_hour_old' }]);
    } finally {
      db.close();
    }
  });
});

describe('a renewal on a subscription the provider has since ended', () => {
  // The provider can collect a final renewal and then end the subscription.
  // That renewal's settlement intent carries no correlation key, so the intent
  // pass recognises it only by its customer being one the provider bills on a
  // subscription. Defect caught: a canceled subscription's customer left out of
  // that set, so the one missed renewal is reported twice, once as an
  // unrecorded charge and once as an unrecorded renewal.
  it('reports the missed renewal once, through the invoice pass', async () => {
    seed((db) => {
      insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_since_ended', status: 'canceled',
      });
    });
    const adapter = await stub();
    adapter.setLedgerSubscription({
      id: 'sub_since_ended', customerId: 'cus_since_ended', status: 'canceled',
      amountCents: 2500, currency: 'USD',
    });
    adapter.setLedgerInvoice({
      id: 'in_final_renewal', subscriptionId: 'sub_since_ended', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: IN_WINDOW,
    });
    adapter.setLedgerPaymentIntent({
      id: 'pi_final_renewal', amountCents: 2500, currency: 'USD', status: 'succeeded',
      createdAt: IN_WINDOW, platformPaymentId: null, customerId: 'cus_since_ended',
    });
    await (await svc()).runReconciliation({ now: NOW });
    expect(issueTypes()).toEqual(['invoice_charge_missing_locally']);
  });
});

describe('resolving an issue twice', () => {
  async function resolvedIssue(): Promise<string> {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-twice', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_twice',
      });
    });
    const service = await svc();
    await service.runReconciliation({ now: NOW });
    const db = openDb();
    try {
      const id = (db.prepare("SELECT id FROM reconciliation_issues WHERE payment_id = 'pay-twice'").get() as
        { id: string }).id;
      service.resolveIssue({ issueId: id, adminMemberId: ADMIN, notes: 'Checked at the provider.' });
      return id;
    } finally {
      db.close();
    }
  }

  function counts(issueId: string) {
    const db = openDb();
    try {
      return {
        audit: (db.prepare(
          "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'payment.reconciliation_issue_resolved' AND entity_id = ?",
        ).get(issueId) as { c: number }).c,
        resolvedQueue: (db.prepare(
          "SELECT COUNT(*) AS c FROM work_queue_items WHERE entity_id = ? AND status = 'resolved'",
        ).get(issueId) as { c: number }).c,
        row: db.prepare(
          'SELECT resolved_by_member_id, resolution_notes, resolved_at, version FROM reconciliation_issues WHERE id = ?',
        ).get(issueId),
      };
    } finally {
      db.close();
    }
  }

  it('reports the same administrator submitting the same note again as their own decision, changing nothing', async () => {
    const issueId = await resolvedIssue();
    const before = counts(issueId);
    const again = (await svc()).resolveIssue({
      issueId, adminMemberId: ADMIN, notes: 'Checked at the provider.',
    });
    expect(again.status).toBe('own_repeat');
    expect(counts(issueId)).toEqual(before);
  });

  it('tells another administrator who already resolved it and when, changing nothing', async () => {
    const issueId = await resolvedIssue();
    seed((db) => insertMember(db, {
      id: 'recon-admin-two', slug: 'recon_admin_two', display_name: 'Second Admin',
      login_email: 'recon-admin-two@example.com', is_admin: 1,
    }));
    const before = counts(issueId);
    const again = (await svc()).resolveIssue({
      issueId, adminMemberId: 'recon-admin-two', notes: 'Checked at the provider.',
    });
    expect(again).toEqual({
      status: 'already_held',
      resolvedBySlug: 'recon_admin',
      resolvedAt: (before.row as { resolved_at: string }).resolved_at,
    });
    expect(counts(issueId)).toEqual(before);
  });
});

describe('the digest carries the donor comments and the newest report', () => {
  const DONOR = 'recon-donor';
  const PURGED_DONOR = 'recon-donor-purged';

  function seedDonations(): void {
    seed((db) => {
      if (!db.prepare('SELECT 1 FROM members WHERE id = ?').get(DONOR)) {
        insertMember(db, { id: DONOR, slug: 'recon_donor', display_name: 'Dana Donor', login_email: 'dana@example.com' });
        insertMember(db, {
          id: PURGED_DONOR, slug: 'recon_donor_purged', display_name: 'Erased Person',
          login_email: 'erased@example.com', personal_data_purged_at: '2026-07-19T00:00:00.000Z',
        });
      }
      insertPayment(db, {
        id: 'pay-gift-worlds', member_id: DONOR, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, currency: 'USD',
        donation_note: 'For the\nWorlds fund', stripe_payment_intent_id: 'pi_gift_worlds',
      });
      insertPayment(db, {
        id: 'pay-gift-refunded', member_id: DONOR, payment_type: 'donation', created_at: '2026-07-18T13:00:00.000Z',
        status: 'refunded', amount_cents: 1500, currency: 'EUR',
        donation_note: 'In memory of a friend', stripe_payment_intent_id: 'pi_gift_refunded',
      });
      insertPayment(db, {
        id: 'pay-gift-erased', member_id: PURGED_DONOR, payment_type: 'donation', created_at: '2026-07-18T14:00:00.000Z',
        status: 'succeeded', amount_cents: 1000, currency: 'USD',
        donation_note: 'General fund', stripe_payment_intent_id: 'pi_gift_erased',
      });
      // Each of these must stay out: a rehearsal gift, a gift with no comment,
      // a checkout that never completed, a gift before the period, and a
      // membership, which carries no donor comment by definition.
      insertPayment(db, {
        id: 'pay-gift-rehearsal', member_id: DONOR, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 700, donation_note: 'Rehearsal gift', provider_livemode: 0,
      });
      insertPayment(db, {
        id: 'pay-gift-silent', member_id: DONOR, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 800, donation_note: null,
      });
      insertPayment(db, {
        id: 'pay-gift-unpaid', member_id: DONOR, payment_type: 'donation', created_at: IN_WINDOW,
        status: 'pending', amount_cents: 900, donation_note: 'Never paid',
      });
      insertPayment(db, {
        id: 'pay-gift-old', member_id: DONOR, payment_type: 'donation', created_at: '2026-05-01T12:00:00.000Z',
        status: 'succeeded', amount_cents: 600, donation_note: 'Last spring',
      });
    });
  }

  it('lists every commented gift of the period with its date, amount, donor and comment, and nothing else', async () => {
    seedDonations();
    const day = new Date(NOW.getTime() + 5 * 86_400_000);
    (await svc()).sendReconciliationDigest({ now: day });
    const body = digestBodyFor(day);
    const section = body.split('DONATIONS WITH A COMMENT\n')[1]?.split('\n\n')[0] ?? '';
    // A newline the donor typed is folded into the line, so member text can
    // never start a line of its own and pass for a section of the report.
    expect(section.split('\n')).toEqual([
      '2026-07-18 - 25.00 USD - Dana Donor - "For the Worlds fund"',
      '2026-07-18 - 15.00 EUR - Dana Donor - "In memory of a friend"',
      '2026-07-18 - 10.00 USD - a donor whose account has since been removed - "General fund"',
    ]);
    expect(body).not.toContain('Erased Person');
  });

  it('says so when no gift in the period carried a comment', async () => {
    const day = new Date(NOW.getTime() + 6 * 86_400_000);
    (await svc()).sendReconciliationDigest({ now: day });
    expect(digestBodyFor(day)).toContain(
      'DONATIONS WITH A COMMENT\nNo donation during this period carried a comment.',
    );
  });

  it('copies the newest report: its gross totals, live money only, and its carried-forward items', async () => {
    seedDonations();
    seed((db) => {
      insertPayment(db, {
        id: 'pay-carried', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 4400, stripe_payment_intent_id: 'pi_carried',
      });
    });
    const service = await svc();
    await service.runReconciliation({ now: NOW });
    const db = openDb();
    let resolvedDay: string;
    try {
      const id = (db.prepare("SELECT id FROM reconciliation_issues WHERE payment_id = 'pay-carried'").get() as
        { id: string }).id;
      service.resolveIssue({ issueId: id, adminMemberId: ADMIN, notes: 'Booked by hand;\nleft as is.' });
      resolvedDay = (db.prepare('SELECT resolved_at FROM reconciliation_issues WHERE id = ?').get(id) as
        { resolved_at: string }).resolved_at.slice(0, 10);
    } finally {
      db.close();
    }
    const runAt = new Date(NOW.getTime() + 4 * 86_400_000);
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    await operationsPlatformService.runPaymentReconciliation(runAt);
    const day = new Date(NOW.getTime() + 7 * 86_400_000);
    service.sendReconciliationDigest({ now: day });
    const body = digestBodyFor(day);
    const totals = body.split('TOTALS FROM THE NEWEST REPORT\n')[1]?.split('\n\n')[0] ?? '';
    expect(totals).toContain('Donation in EUR: 1 payment, 15.00 EUR received, 0.00 EUR returned, 15.00 EUR net.');
    // Every live gift counts toward the total, commented or not.
    expect(totals).toContain('Donation in USD: 3 payments, 43.00 USD received, 0.00 USD returned, 43.00 USD net.');
    expect(totals).toContain('Set aside: 1 test-mode payment.');
    const carried = body.split('CARRIED FORWARD\n')[1]?.split('\n\n')[0] ?? '';
    expect(carried).toBe(
      'Local payment with no provider record - 44.00 USD - explained by recon_admin on '
      + `${resolvedDay}: "Booked by hand; left as is."`,
    );
  });
});

describe('a renewal charged on an old invoice', () => {
  const FORTY_DAYS_AGO = '2026-06-10T12:00:00.000Z';

  // Defect caught: the provider retries a failed renewal for weeks and collects
  // on the original invoice, dated when it was issued. Listing only the week's
  // invoices, the run never sees one collected late, so a charge whose event
  // was lost is never found.
  it('is reported when it was collected late and never recorded', async () => {
    seed((db) => insertRecurringDonationSubscription(db, {
      member_id: MEMBER, stripe_subscription_id: 'sub_late', status: 'canceled',
    }));
    (await stub()).setLedgerInvoice({
      id: 'in_late', subscriptionId: 'sub_late', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: FORTY_DAYS_AGO,
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    expect(result.raised.map((issue) => issue.issueType)).toEqual(['invoice_charge_missing_locally']);
  });

  // Defect caught: invoices reach further back than the local payments the run
  // loads, so every renewal recorded weeks ago is reported as unrecorded.
  it('is not reported when it was recorded at the time', async () => {
    seed((db) => {
      const subId = insertRecurringDonationSubscription(db, {
        member_id: MEMBER, stripe_subscription_id: 'sub_recorded', status: 'canceled',
      });
      insertPayment(db, {
        id: 'pay-recorded-renewal', member_id: MEMBER, payment_type: 'donation', created_at: FORTY_DAYS_AGO,
        status: 'succeeded', amount_cents: 2500, recurring_subscription_id: subId,
        stripe_subscription_id: 'sub_recorded', stripe_invoice_id: 'in_recorded',
      });
    });
    (await stub()).setLedgerInvoice({
      id: 'in_recorded', subscriptionId: 'sub_recorded', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: FORTY_DAYS_AGO,
    });
    expect((await (await svc()).runReconciliation({ now: NOW })).raised).toEqual([]);
  });
});

describe('a run cut short while recording a discrepancy', () => {
  // Defect caught: the discrepancy is stored without its work-queue card, and
  // the next run reads it as already raised, so nobody is ever told of it.
  it('leaves nothing half recorded, and the next run raises it with its card', async () => {
    seed((db) => {
      insertPayment(db, {
        id: 'pay-cut-short', member_id: MEMBER, created_at: IN_WINDOW,
        status: 'succeeded', amount_cents: 2500, stripe_payment_intent_id: 'pi_cut_short',
      });
      db.exec(`CREATE TRIGGER tmp_block_queue BEFORE INSERT ON work_queue_items
               BEGIN SELECT RAISE(ABORT, 'injected queue failure'); END;`);
    });
    const service = await svc();
    try {
      await expect(service.runReconciliation({ now: NOW })).rejects.toThrow('injected queue failure');
    } finally {
      seed((db) => db.exec('DROP TRIGGER tmp_block_queue;'));
    }
    expect(issueTypes()).toEqual([]);

    const rerun = await service.runReconciliation({ now: NOW });
    expect(rerun.raised.map((issue) => issue.paymentId)).toEqual(['pay-cut-short']);
    seed((db) => expect(db.prepare(
      `SELECT entity_id FROM work_queue_items WHERE task_type = 'reconciliation_discrepancy'`,
    ).all()).toEqual([{ entity_id: rerun.raised[0].id }]));
  });
});

describe('a donation ended here that the provider still bills', () => {
  // Defect caught: the live subscription is reported as having no local record,
  // sending the administrator to look for a donation the site plainly holds.
  it('is reported as a status that disagrees', async () => {
    seed((db) => insertRecurringDonationSubscription(db, {
      member_id: MEMBER, stripe_subscription_id: 'sub_ended_here', status: 'canceled',
    }));
    (await stub()).setLedgerSubscription({
      id: 'sub_ended_here', customerId: 'cus_ended', status: 'active', amountCents: 2500, currency: 'USD',
    });
    await (await svc()).runReconciliation({ now: NOW });
    seed((db) => {
      const issues = db.prepare(
        'SELECT issue_type, stripe_subscription_id, details_json FROM reconciliation_issues',
      ).all() as Array<{ issue_type: string; stripe_subscription_id: string; details_json: string }>;
      expect(issues.map(({ details_json, ...issue }) => ({ ...issue, details: JSON.parse(details_json) }))).toEqual([{
        issue_type: 'subscription_status_mismatch',
        stripe_subscription_id: 'sub_ended_here',
        details: { local_status: 'canceled', provider_status: 'active', provider_status_as_local: 'active' },
      }]);
    });
  });
});

describe('two entry fees paid minutes apart', () => {
  /** Two fees of one amount: each settling its own event's registration, or the
   *  first left settling none, as when one registration was paid for twice. */
  async function duplicatesFor(shape: 'two_events' | 'one_registration'): Promise<string[]> {
    seed((db) => {
      const fees = [
        { payment: `pay-fee-${shape}-1`, at: '2026-07-18T12:00:00.000Z', registered: shape === 'two_events' },
        { payment: `pay-fee-${shape}-2`, at: '2026-07-18T12:05:00.000Z', registered: true },
      ];
      for (const fee of fees) {
        insertPayment(db, {
          id: fee.payment, member_id: MEMBER, payment_type: 'event_registration', created_at: fee.at,
          status: 'succeeded', amount_cents: 6000, stripe_payment_intent_id: `pi_${fee.payment}`,
        });
        if (!fee.registered) continue;
        const eventId = insertEvent(db, {
          hashtag_tag_id: insertTag(db, { tag_normalized: `#event_2026_${fee.payment.replace(/-/g, '_')}` }),
          title: `Event for ${fee.payment}`,
        });
        insertRegistration(db, eventId, MEMBER, { payment_id: fee.payment });
      }
    });
    const result = await (await svc()).runReconciliation({ now: NOW });
    // Cleared so one pair is never compared with the next; what references a
    // payment goes before it.
    seed((db) => {
      db.prepare('DELETE FROM reconciliation_issues').run();
      db.prepare('DELETE FROM registrations').run();
      db.prepare('DELETE FROM payments').run();
    });
    return result.raised.filter((issue) => issue.issueType === 'duplicate_provider_charge')
      .map((issue) => issue.paymentId!);
  }

  // Defect caught: a member entering two events with the same fee is put in
  // front of an administrator as a possible double payment.
  it('are not a question for two events, and still are for one registration paid twice', async () => {
    expect(await duplicatesFor('one_registration')).toEqual(['pay-fee-one_registration-2']);
    expect(await duplicatesFor('two_events')).toEqual([]);
  });
});

// Dated before every other case in the file: a day's summary is queued once, and
// the retention cases send theirs for days counted from the real clock.
describe('what a summary covers, and what it says when a run was missed', () => {
  const DIGEST_JOB = 'SYS_Reconciliation_Digest';
  const NIGHTLY_JOB = 'SYS_Reconcile_Payments_Nightly';

  function digestSubjectFor(day: Date): string {
    const db = openDb();
    try {
      return (db.prepare('SELECT subject FROM outbox_emails WHERE idempotency_key = ?')
        .get(digestKeyFor(day)) as { subject: string }).subject;
    } finally {
      db.close();
    }
  }

  // Defect caught: a summary that goes out late covers only its usual interval,
  // so what was settled between the last one and that interval is in neither.
  it('covers everything since the summary that last went out, and says how long that is', async () => {
    seed((db) => {
      insertSystemJobRun(db, {
        job_name: DIGEST_JOB, started_at: '2025-10-01T03:00:00.000Z', details_json: '{"sent":1}',
      });
      // Ran, but the address was refusing mail: nothing reached the Treasurer.
      insertSystemJobRun(db, {
        job_name: DIGEST_JOB, started_at: '2025-10-31T03:00:00.000Z', details_json: '{"sent":0}',
      });
      for (const [id, resolvedAt] of [
        ['rec-covered-before', '2025-09-30T12:00:00.000Z'],
        ['rec-covered-since', '2025-10-02T12:00:00.000Z'],
      ]) {
        insertReconciliationIssue(db, {
          id, status: 'resolved', resolved_at: resolvedAt, resolved_by_member_id: ADMIN,
          resolution_notes: 'Checked.', created_at: '2025-09-01T12:00:00.000Z',
        });
      }
    });
    const day = new Date('2025-11-30T03:00:00.000Z');
    expect((await svc()).sendReconciliationDigest({ now: day }).resolved).toBe(1);
    const body = digestBodyFor(day);
    expect(body).toContain('resolved by recon_admin on 2025-10-02');
    expect(body).toContain('It covers the last 60 days');
  });

  // Defect caught: a summary that could not be queued is recorded as sent, so
  // it is not tried again and the Treasurer hears nothing for a whole interval.
  it('is tried again when it could not be queued', async () => {
    expectLoggedError('SYS_Reconciliation_Digest: failed');
    const day = new Date('2025-12-01T03:00:00.000Z');
    seed((db) => db.exec(`CREATE TRIGGER tmp_block_outbox BEFORE INSERT ON outbox_emails
      BEGIN SELECT RAISE(ABORT, 'injected outbox failure'); END;`));
    try {
      expect(await tickJob(DIGEST_JOB, day)).toBe(false);
    } finally {
      seed((db) => db.exec('DROP TRIGGER tmp_block_outbox;'));
    }
    expect(await tickJob(DIGEST_JOB, new Date('2025-12-01T05:00:00.000Z'))).toBe(true);
    digestBodyFor(day);
  });

  // Defect caught: the reports page says a summary was sent on a day the
  // Treasurer's address was refusing mail and nothing went out.
  it('is not shown as sent when the Treasurer\'s address was refusing mail', async () => {
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    seed((db) => insertMember(db, {
      id: 'recon-treasurer', slug: 'recon_treasurer', display_name: 'Treasurer',
      login_email: TREASURER_ADDRESS, email_status: 'bounced',
    }));
    const day = new Date('2025-12-05T03:00:00.000Z');
    try {
      expect((await operationsPlatformService.runReconciliationDigest(day)).sent).toBe(0);
    } finally {
      seed((db) => db.prepare(`UPDATE members SET email_status = 'ok' WHERE id = 'recon-treasurer'`).run());
    }
    expect((await svc()).getAdminReportsPage({ now: day }).content.digest).toMatchObject({
      hasEverSent: false, lastSentDisplay: null, nextDueDisplay: '2026-01-04 03:00:00 UTC',
    });
  });

  // Defect caught: with the nightly check dead for weeks, the summary still
  // tells the Treasurer that everything matched.
  it('says the figures may be out of date once the nightly run is overdue, naming the last good one', async () => {
    seed((db) => insertSystemJobRun(db, { job_name: NIGHTLY_JOB, started_at: '2025-12-03T03:00:00.000Z' }));
    const overdue = new Date('2025-12-24T03:00:00.000Z');
    (await svc()).sendReconciliationDigest({ now: overdue });
    expect(digestBodyFor(overdue)).toContain(
      'The nightly comparison last completed on 2025-12-03, so these figures may be out of date. Tell an administrator.',
    );
    expect(digestBodyFor(overdue)).not.toContain('Everything matched');
    expect(digestSubjectFor(overdue)).toBe('Payment reconciliation: nothing outstanding, run of 2025-12-03');

    // A run from the night before is current: the ordinary answer stands.
    const current = new Date('2025-12-04T04:00:00.000Z');
    (await svc()).sendReconciliationDigest({ now: current });
    expect(digestBodyFor(current)).toContain('Everything matched. Nothing needs a decision.');
  });

  it('says nothing has been checked when no run has ever completed', async () => {
    const day = new Date('2025-12-10T03:00:00.000Z');
    (await svc()).sendReconciliationDigest({ now: day });
    expect(digestBodyFor(day)).toContain(
      'The nightly comparison has not completed yet, so nothing has been checked. Tell an administrator.',
    );
    expect(digestBodyFor(day)).not.toContain('Everything matched');
  });

  it('dates the subject by the run when something is outstanding too', async () => {
    seed((db) => {
      insertSystemJobRun(db, { job_name: NIGHTLY_JOB, started_at: '2025-12-15T03:00:00.000Z' });
      insertReconciliationIssue(db, { created_at: '2025-12-14T03:00:00.000Z' });
    });
    const day = new Date('2025-12-15T04:00:00.000Z');
    (await svc()).sendReconciliationDigest({ now: day });
    expect(digestSubjectFor(day)).toBe('Payment reconciliation: 1 outstanding discrepancy, run of 2025-12-15');
  });
});
