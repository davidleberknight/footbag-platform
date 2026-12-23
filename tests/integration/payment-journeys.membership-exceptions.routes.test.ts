/**
 * Membership payments that need a person: a tier paid for but already held, a
 * charge that differs from the price, a settlement notice that never arrived,
 * money returned in parts, a card dispute and a rejected payout. Each is
 * followed for the one buyer through their own pages and mail, and for the
 * administrator from the queue or the reconciliation page to the end of the
 * matter, with the tier and the payment record checked at every stage.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../fixtures/clock';
import { decode, theForm, type Browser, type Page } from '../fixtures/formBrowser';
import {
  usePaymentSite, startUpgrade, pay, detailsIn, tableRows, templatesOf,
  type Checkout, type News, type Person, type SignedEvent,
} from '../fixtures/paymentJourney';

const site = usePaymentSite('7577', { startDaysAgo: 4 });

const TIER_1_MESSAGE = 'You can now share photos and videos, create a club, and create free events on footbag.org.';
const TIER_0 = 'Tier 0 Registered Member';
const TIER_1 = 'Tier 1 IFPA Member';
const TIER_2 = 'Tier 2 IFPA Organizer Member';
const RECONCILIATION = '/admin/payments/reconciliation';

beforeAll(() => {
  // The live provider names a payment intent only once the buyer pays, so a
  // started purchase is on file without one until the settlement is reported.
  const { stub } = site.stripe;
  const open = stub.createCheckoutSession.bind(stub);
  stub.createCheckoutSession = async (opts) => ({ ...await open(opts), paymentIntentId: null });
});

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const auditOf = (news: News, action: string) => news.audit.filter((a) => a.action_type === action);
const metadata = (row: { metadata_json: string }) => JSON.parse(row.metadata_json) as Record<string, unknown>;

/** The tier a member's own profile shows, and the tiers it offers to sell. */
async function membership(browser: Browser, who: Person) {
  const { html } = await site.profile(browser, who);
  const block = html.split(/(?=<div class="profile-section")/).find((b) => b.includes('id="membership"')) ?? '';
  return {
    tier: plain(block.match(/<span class="badge badge-tier">([\s\S]*?)<\/span>/)?.[1] ?? ''),
    offers: [...block.matchAll(/name="tier" value="(\w+)"/g)].map((m) => m[1]),
  };
}

const historyOf = async (browser: Browser, who: Person) => tableRows(await site.history(browser, who), 'Payments');

/** Where the provider sends the buyer's browser once they have paid. */
function returnFrom(browser: Browser, checkout: Checkout): Promise<Page> {
  const to = new URL(site.stripe.sessionOf(checkout).successUrl.replace('{CHECKOUT_SESSION_ID}', checkout.sessionId));
  return browser.visit(to.pathname + to.search);
}

/** A member who has just bought Tier 1 through the ordinary journey. */
async function tier1Buyer(slug: string) {
  const buyer = await site.member(slug);
  const browser = await site.logIn(buyer);
  const checkout = await startUpgrade(browser, buyer, 'tier1');
  expect((await pay(browser, checkout)).path).toBe('/payments/success');
  const [payment, ...others] = site.paymentsOf(buyer);
  expect(others).toEqual([]);
  expect(payment).toMatchObject({ status: 'succeeded', amount_cents: 1000 });
  return { buyer, browser, checkout, payment };
}

/** The ids of the routine items open on the administrators' queue. */
async function openItems(browser: Browser): Promise<string[]> {
  const page = await browser.visit('/admin/work-queue?kind=housekeeping');
  expect(page.status).toBe(200);
  return [...page.html.matchAll(/<a href="\/admin\/work-queue\/([\w-]+)[^"]*">Open<\/a>/g)].map((m) => m[1]);
}

async function itemPage(browser: Browser, id: string): Promise<{ page: Page; text: string }> {
  expect(await openItems(browser), 'the item is on the queue').toContain(id);
  const page = await browser.visit(`/admin/work-queue/${id}`);
  expect(page.status).toBe(200);
  return { page, text: plain(page.html) };
}

async function closeItem(browser: Browser, id: string, note: string): Promise<void> {
  const { page } = await itemPage(browser, id);
  await browser.submit(theForm(page, `/admin/work-queue/${id}/resolve`), {
    decision_label: 'handled_in_stripe', resolution_note: note,
  });
}

/** An administrator's change of a member's tier: the form, the page that asks
 *  them to confirm it, and the change. */
async function changeTier(browser: Browser, who: Person, to: string, shown: [from: string, to: string], reason: string) {
  const record = `/admin/members/${who.id}`;
  const before = tierOnFile(who);
  const asked = await browser.submit(theForm(await browser.visit(record), `${record}/tier`), { tier: to, reason });
  for (const told of [who.name, ...shown, reason]) expect(plain(asked.html)).toContain(told);
  expect(tierOnFile(who), 'nothing changes before it is confirmed').toBe(before);
  const done = await browser.submit(theForm(asked, `${record}/tier/confirm`));
  expect([done.status, done.path]).toEqual([200, record]);
  expect(done.html).toContain('form-success-banner');
}

const tierOnFile = (who: Person) => (site.db
  .prepare('SELECT tier_status AS t FROM member_tier_current WHERE member_id = ?').get(who.id) as { t: string }).t;

interface Issue { id: string; issue_type: string; status: string }
/** The reconciliation issues on file about one payment. */
const issuesAbout = (paymentId: string) => site.db
  .prepare('SELECT id, issue_type, status FROM reconciliation_issues WHERE payment_id = ?').all(paymentId) as Issue[];

/** One issue as the reconciliation page shows it, or null when not listed. */
async function issueOn(browser: Browser, id: string, status?: 'resolved'): Promise<{ page: Page; text: string } | null> {
  const page = await browser.visit(status ? `${RECONCILIATION}?status=${status}` : RECONCILIATION);
  expect(page.status).toBe(200);
  const card = page.html.split(/(?=<div class="card">)/).find((c) => c.startsWith('<div class="card">') && c.includes(id));
  return card ? { page, text: plain(card) } : null;
}

/** Resolve an issue on the page and read it back among the resolved ones. */
async function resolveIssue(browser: Browser, admin: Person, id: string, notes: string): Promise<void> {
  const shown = await issueOn(browser, id);
  const done = await browser.submit(theForm(shown!.page, `${RECONCILIATION}/${id}/resolve`), { notes });
  expect(done.status).toBe(200);
  expect(await issueOn(browser, id), 'it leaves the outstanding list').toBeNull();
  const resolved = await issueOn(browser, id, 'resolved');
  for (const told of [admin.slug, notes, String(new Date().getUTCFullYear())]) expect(resolved?.text).toContain(told);
}

const RECONCILE = 'SYS_Reconcile_Payments_Nightly';

/** The payment's own page: its status, and what came back or is contested. */
async function paymentPage(browser: Browser, id: string) {
  const page = await browser.visit(`/admin/payments/${id}`);
  expect(page.status).toBe(200);
  return {
    status: detailsIn(page, 'Payment details').Status,
    moneyMoved: tableRows(page, 'Money returned or contested'),
  };
}

async function listedStatus(browser: Browser, id: string): Promise<string[]> {
  return tableRows(await browser.visit(`/admin/payments?reference=${id}`), 'Payments').map((r) => r.Status);
}

describe('a tier paid for after an administrator had already granted more', () => {
  // Defect caught: a member pays for a tier they already had, or is lowered to
  // the one they paid for, and nobody is told; or the page and the receipt
  // announce a tier the payment never gave them.
  it('keeps the higher tier and puts the payment in front of an administrator', async () => {
    const buyer = await site.member('raised_while_paying');
    const admin = await site.administrator('raising_admin');
    const browser = await site.logIn(buyer);
    const adminBrowser = await site.logIn(admin);
    const checkout = await startUpgrade(browser, buyer, 'tier1');
    const news = site.watch(buyer);
    const work = site.watchWork();

    await changeTier(adminBrowser, buyer, 'tier2', [TIER_0, TIER_2], 'complimentary access');
    expect(templatesOf(news().mail)).toEqual(['tier_change_notice']);

    const paid = await pay(browser, checkout);
    expect(paid.status).toBe(200);
    expect(paid.html, 'no page promises money back').not.toMatch(/refund/i);
    const [payment, ...others] = site.paymentsOf(buyer);
    expect(others).toEqual([]);
    expect(payment).toMatchObject({ status: 'succeeded', amount_cents: 1000, purchased_tier_status: 'tier1' });
    const settled = news();
    expect(auditOf(settled, 'payment.succeeded')).toHaveLength(1);
    expect(auditOf(settled, 'tier.purchase_grant'), 'no tier was granted').toEqual([]);
    for (const { html } of [paid, await returnFrom(browser, checkout)]) {
      expect.soft(html).toContain('Payment received.');
      expect.soft(html, 'the page announces no tier').not.toMatch(/activated|You can now/);
      expect(html).toContain(payment.id);
    }
    expect.soft(templatesOf(settled.mail), 'one receipt, for the money and not for a tier').toEqual(['payment_receipt_succeeded']);
    expect(settled.mail[0].body_text).toContain(payment.id);
    expect(settled.mail[0].body_text).not.toMatch(/now active|You can now/);

    const raised = work();
    expect(raised).toMatchObject([
      { task_type: 'membership_overcharge_review', entity_type: 'payment', entity_id: payment.id, status: 'open' },
    ]);
    const { text, page } = await itemPage(adminBrowser, raised[0].id);
    expect(text).toContain('$10.00');
    expect(page.html).toContain(`href="/admin/payments/${payment.id}"`);

    expect(await membership(browser, buyer)).toEqual({ tier: TIER_2, offers: [] });
    expect(await historyOf(browser, buyer)).toMatchObject([{ Reference: payment.id }]);
  });
});

describe('a charge that differs from the price', () => {
  // Defect caught: a wrong amount is taken and no administrator is told, the
  // buyer goes without the tier they paid for, or one mismatch is raised twice.
  it('grants the tier and is raised once, at once, until an administrator resolves it', async () => {
    const buyer = await site.member('charged_differently');
    const admin = await site.administrator('mismatch_admin');
    const browser = await site.logIn(buyer);
    const work = site.watchWork();
    const checkout = await startUpgrade(browser, buyer, 'tier1');
    const news = site.watch(buyer);

    await site.stripe.reports(checkout, 'paid', { settledAmountCents: 870 });
    expect(plain((await returnFrom(browser, checkout)).html)).toContain(TIER_1_MESSAGE);
    expect((await membership(browser, buyer)).tier).toBe(TIER_1);
    expect(templatesOf(news().mail)).toEqual(['payment_receipt_succeeded_tier1']);
    const [payment] = site.paymentsOf(buyer);
    expect(payment.status).toBe('succeeded');

    // Before any nightly run: one issue, and its item on the queue.
    const issues = issuesAbout(payment.id);
    expect(issues).toMatchObject([{ issue_type: 'payment_amount_mismatch', status: 'outstanding' }]);
    const raised = work();
    expect(raised).toMatchObject([
      {
        task_type: 'reconciliation_discrepancy', entity_id: issues[0].id, status: 'open',
        reason_text: 'Payment reconciliation found a discrepancy: payment_amount_mismatch.',
      },
    ]);
    let adminBrowser = await site.logIn(admin);
    await itemPage(adminBrowser, raised[0].id);
    const shown = await issueOn(adminBrowser, issues[0].id);
    for (const cents of [1000, 870]) expect(shown?.text).toMatch(new RegExp(`\\b${cents}\\b`));

    site.letPass(DAY_MS);
    await site.runJob(RECONCILE);
    expect(issuesAbout(payment.id), 'the nightly run raises no second issue').toEqual(issues);
    expect(work()).toEqual([]);

    adminBrowser = await site.logIn(admin);
    await resolveIssue(adminBrowser, admin, issues[0].id, 'Provider-side edit, agreed with the Treasurer.');
    expect(site.workItem(raised[0].id)).toMatchObject({ status: 'resolved', resolved_by_member_id: admin.id });
    expect(await openItems(adminBrowser)).not.toContain(raised[0].id);
    expect(tierOnFile(buyer)).toBe('tier1');
  });
});

describe('a settlement notice that never arrived', () => {
  // Defect caught: a member who has paid waits for a tier nobody knows they are
  // owed, or is told they hold it before the provider confirmed the payment.
  it('claims nothing, is found by the nightly run, and settles once when delivered late', async () => {
    const buyer = await site.member('waiting_buyer');
    const admin = await site.administrator('gap_admin');
    let browser = await site.logIn(buyer);
    const news = site.watch(buyer);
    const work = site.watchWork();
    const checkout = await startUpgrade(browser, buyer, 'tier1');

    // The buyer pays at the provider, whose notice is lost on the way here.
    const lost: SignedEvent = site.stripe.stub.buildSignedStubWebhookEvent(checkout.sessionId);
    const back = await returnFrom(browser, checkout);
    expect([back.status, back.path]).toEqual([200, '/payments/success']);
    expect(plain(back.html)).not.toContain(TIER_1_MESSAGE);
    expect((await membership(browser, buyer)).tier).toBe(TIER_0);
    const [payment] = site.paymentsOf(buyer);
    expect(payment).toMatchObject({ status: 'pending', stripe_payment_intent_id: null });
    expect(news().mail).toEqual([]);

    site.letPass(DAY_MS);
    await site.runJob(RECONCILE);
    const found = issuesAbout(payment.id);
    const gaps = found.filter((i) => i.issue_type === 'payment_status_mismatch');
    expect(gaps).toMatchObject([{ status: 'outstanding' }]);
    const raised = work().filter((w) => w.entity_id === gaps[0].id);
    expect(raised).toMatchObject([{ task_type: 'reconciliation_discrepancy', status: 'open' }]);
    const adminBrowser = await site.logIn(admin);
    const shown = await issueOn(adminBrowser, gaps[0].id);
    expect(shown?.page.html).toContain(`href="/admin/payments/${payment.id}"`);
    expect(tierOnFile(buyer), 'finding the gap grants nothing').toBe('tier0');

    // The provider delivers again, and then once more.
    await redeliver(lost);
    const settled = news();
    expect(work(), 'a payment that settled leaves nothing to look into').toEqual([]);
    await redeliver(lost);
    expect(news(), 'the second delivery changes nothing').toEqual({ mail: [], payments: [], audit: [] });
    expect(work(), 'and hands an administrator nothing').toEqual([]);
    expect(templatesOf(settled.mail)).toEqual(['payment_receipt_succeeded_tier1']);
    expect(auditOf(settled, 'tier.purchase_grant')).toHaveLength(1);
    expect(site.paymentsOf(buyer)).toMatchObject([{ id: payment.id, status: 'succeeded' }]);
    browser = await site.logIn(buyer);
    expect((await membership(browser, buyer)).tier).toBe(TIER_1);
    expect(await historyOf(browser, buyer)).toMatchObject([{ Reference: payment.id }]);
    expect(plain((await returnFrom(browser, checkout)).html)).toContain(TIER_1_MESSAGE);

    await resolveIssue(adminBrowser, admin, gaps[0].id, 'The notice was delivered again and the tier is in place.');
    site.letPass(DAY_MS);
    await site.runJob(RECONCILE);
    const later = issuesAbout(payment.id);
    expect(later.map((i) => i.id).sort(), 'the next night raises nothing new').toEqual(found.map((i) => i.id).sort());
    expect(later.find((i) => i.id === gaps[0].id)?.status).toBe('resolved');
  });
});

/** Deliver a notice the provider raised earlier, signed again as it does for
 *  each attempt, because a signature is only good for minutes. */
async function redeliver(event: SignedEvent): Promise<void> {
  await site.stripe.send(await signed(JSON.parse(event.rawBody)));
}

async function signed(event: unknown): Promise<SignedEvent> {
  const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
  const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
  const rawBody = JSON.stringify(event);
  return { rawBody, signature: signStripeWebhook(rawBody, STUB_WEBHOOK_SECRET) };
}

describe('a membership whose money goes back', () => {
  // Defect caught: the books show money IFPA no longer has, a tier disappears
  // without anybody deciding it, or a refund the card refused goes unnoticed.
  it('records each part returned and the refund that failed, and keeps the tier until an administrator lowers it', async () => {
    const { buyer, browser, checkout, payment } = await tier1Buyer('refunded_buyer');
    const admin = await site.administrator('refund_admin');
    const adminBrowser = await site.logIn(admin);
    const news = site.watch(buyer);
    const work = site.watchWork();
    const paidLabel = (await historyOf(browser, buyer))[0].Status;
    const settledStatus = (await paymentPage(adminBrowser, payment.id)).status;
    expect((await paymentPage(adminBrowser, payment.id)).moneyMoved).toEqual([]);

    // Four dollars of the ten go back: still settled, and an administrator is told.
    site.letPass(HOUR_MS);
    await site.stripe.refunds(checkout, { refundedAmountCents: 400 });
    expect(site.paymentsOf(buyer)).toMatchObject([{ status: 'succeeded' }]);
    expect((await historyOf(browser, buyer))[0].Status).toBe(paidLabel);
    const partly = auditOf(news(), 'payment.partially_refunded');
    expect(partly).toMatchObject([{ entity_id: payment.id }]);
    expect(metadata(partly[0])).toMatchObject({
      refunded_amount_cents: 400, currency: 'USD', stripe_charge_id: expect.stringMatching(/^ch_/) as string,
    });
    const partial = work();
    expect(partial).toMatchObject([{ task_type: 'partial_refund_review', entity_id: payment.id, status: 'open' }]);
    expect((await itemPage(adminBrowser, partial[0].id)).text).toContain('$4.00');
    const afterPart = await paymentPage(adminBrowser, payment.id);
    expect(afterPart.status).toBe(settledStatus);
    expect(afterPart.moneyMoved).toMatchObject([{ Amount: '4.00 USD' }]);

    // The rest goes back: refunded everywhere, and the tier stands.
    site.letPass(HOUR_MS);
    await site.stripe.refunds(checkout, { refundedAmountCents: 1000 });
    expect(site.paymentsOf(buyer)).toMatchObject([{ id: payment.id, status: 'refunded' }]);
    const returned = news();
    expect(metadata(auditOf(returned, 'payment.refunded')[0])).toMatchObject({ refunded_amount_cents: 1000, currency: 'USD' });
    expect((await historyOf(browser, buyer)).map((r) => [r.Reference, /refunded/i.test(r.Status)])).toEqual([[payment.id, true]]);
    expect(await listedStatus(adminBrowser, payment.id)).toEqual([expect.stringMatching(/refunded/i)]);
    expect(await membership(browser, buyer)).toEqual({ tier: TIER_1, offers: ['tier2'] });
    expect(work()).toEqual([]);

    // The card will not take the last part back.
    site.letPass(HOUR_MS);
    const failure = site.stripe.stub.buildSignedStubAccountEvent('refund_failed', {
      objectId: 're_not_returned', chargeId: 'ch_membership', amountCents: 600, reason: 'lost_or_stolen_card',
      paymentIntentId: site.paymentsOf(buyer)[0].stripe_payment_intent_id!,
    });
    await site.stripe.send(failure);
    await site.stripe.send(failure);
    expect(site.paymentsOf(buyer)).toMatchObject([{ status: 'refunded' }]);
    const failed = auditOf(news(), 'payment.refund_not_returned');
    expect(failed, 'recorded once').toHaveLength(1);
    expect(metadata(failed[0])).toMatchObject({
      stripe_refund_id: 're_not_returned', stripe_charge_id: 'ch_membership', amount_cents: 600, currency: 'USD',
      failure_reason: 'lost_or_stolen_card',
    });
    const owed = work();
    expect(owed).toMatchObject([{ task_type: 'refund_failed_review', entity_id: 're_not_returned', status: 'open' }]);
    const owedText = (await itemPage(adminBrowser, owed[0].id)).text;
    for (const told of ['lost_or_stolen_card', '$6.00', payment.id]) expect(owedText).toContain(told);
    const afterFailure = await paymentPage(adminBrowser, payment.id);
    expect(afterFailure.status).toMatch(/refunded/i);
    expect(afterFailure.moneyMoved.map((r) => r.Amount).sort()).toEqual(['10.00 USD', '4.00 USD', '6.00 USD']);

    // Only an administrator's own decision takes the tier away.
    await changeTier(adminBrowser, buyer, 'tier0', [TIER_1, TIER_0], 'payment issue resolution');
    const lowered = news();
    expect(templatesOf(lowered.mail)).toEqual(['tier_change_notice']);
    expect(lowered.mail[0].recipient_email).toBe(buyer.email);
    for (const told of ['Tier 0', 'payment issue resolution']) expect(lowered.mail[0].body_text).toContain(told);
    const override = auditOf(lowered, 'tier.admin_override');
    expect(override).toMatchObject([{ actor_member_id: admin.id, entity_id: buyer.id, reason_text: 'payment issue resolution' }]);
    expect(metadata(override[0])).toMatchObject({ from: 'tier1', to: 'tier0' });
    expect(await membership(browser, buyer)).toEqual({ tier: TIER_0, offers: ['tier1', 'tier2'] });
  });
});

describe('money contested or held up at the provider', () => {
  // Defect caught: a dispute's deadline passes unseen, a stage is raised without
  // what finds the case, or a member loses a tier over a dispute IFPA won.
  it('shows an administrator every stage of a dispute IFPA won, and changes nothing the buyer holds', async () => {
    const { buyer, browser, payment } = await tier1Buyer('disputing_buyer');
    const admin = await site.administrator('dispute_admin');
    const adminBrowser = await site.logIn(admin);
    const historyBefore = await historyOf(browser, buyer);
    const news = site.watch(buyer);
    const work = site.watchWork();
    const dispute = {
      objectId: 'dp_journey', chargeId: 'ch_disputed', amountCents: 1000, paymentIntentId: payment.stripe_payment_intent_id!,
    };
    const stages: [Parameters<typeof site.stripe.reportsOnAccount>[0], items: number][] = [
      ['dispute_created', 1], ['dispute_funds_withdrawn', 1], ['dispute_updated', 0],
      ['dispute_closed', 1], ['dispute_funds_reinstated', 1],
    ];
    const items: string[] = [];
    for (const [stage, expected] of stages) {
      site.letPass(MINUTE_MS);
      const event = site.stripe.stub.buildSignedStubAccountEvent(stage, dispute);
      // Closed in IFPA's favour, as the provider reports a dispute that was won.
      const body = JSON.parse(event.rawBody) as { data: { object: { status: string } } };
      if (stage === 'dispute_closed') body.data.object.status = 'won';
      await site.stripe.send(await signed(body));
      const raised = work();
      expect(raised.map((w) => [w.task_type, w.entity_id]), stage)
        .toEqual(Array(expected).fill(['charge_dispute_review', 'dp_journey']));
      expect(site.paymentsOf(buyer), stage).toMatchObject([{ id: payment.id, status: 'succeeded' }]);
      for (const { id } of raised) {
        const { text } = await itemPage(adminBrowser, id);
        for (const told of ['dp_journey', 'ch_disputed', payment.stripe_payment_intent_id!, '$10.00']) {
          expect(text, stage).toContain(told);
        }
        if (stage === 'dispute_closed') expect(text).toMatch(/\bwon\b/);
        items.push(id);
      }
    }
    expect(await openItems(adminBrowser)).toEqual(expect.arrayContaining(items));

    const audited = site.db.prepare('SELECT metadata_json FROM audit_entries WHERE entity_id = ?')
      .all('dp_journey') as { metadata_json: string }[];
    expect(audited, 'the evidence update is on record too').toHaveLength(stages.length);
    for (const row of audited) {
      expect(metadata(row)).toMatchObject({
        stripe_dispute_id: 'dp_journey', stripe_charge_id: 'ch_disputed', stripe_payment_intent_id: payment.stripe_payment_intent_id,
      });
    }
    expect(news(), 'the buyer is not involved').toEqual({ mail: [], payments: [], audit: [] });
    expect((await membership(browser, buyer)).tier).toBe(TIER_1);
    expect(await historyOf(browser, buyer)).toEqual(historyBefore);
    expect((await paymentPage(adminBrowser, payment.id)).status).not.toMatch(/refund|cancel|disput/i);
  });

  // Defect caught: IFPA's money never reaches its bank account and nobody
  // knows, or two administrators chase it because a claim is not shown.
  it('puts a rejected payout on the queue until an administrator deals with it', async () => {
    const { payment } = await tier1Buyer('paid_out_buyer');
    const admin = await site.administrator('payout_admin');
    const colleague = await site.administrator('payout_colleague');
    const adminBrowser = await site.logIn(admin);
    const colleagueBrowser = await site.logIn(colleague);
    const everyPayment = () => site.db.prepare('SELECT id, status FROM payments ORDER BY id').all() as { id: string }[];
    const before = everyPayment();
    expect(before.map((p) => p.id)).toContain(payment.id);
    const work = site.watchWork();

    const rejected = site.stripe.stub.buildSignedStubAccountEvent('payout_failed', {
      objectId: 'po_rejected', amountCents: 123400, reason: 'account_closed',
    });
    await site.stripe.send(rejected);
    await site.stripe.send(rejected);
    const raised = work();
    expect(raised).toMatchObject([{ task_type: 'payout_failed', entity_id: 'po_rejected', status: 'open' }]);
    const { id } = raised[0];
    const audited = site.db.prepare('SELECT metadata_json FROM audit_entries WHERE entity_id = ?')
      .all('po_rejected') as { metadata_json: string }[];
    expect(audited.map(metadata)).toMatchObject([{ stripe_payout_id: 'po_rejected', amount_cents: 123400, currency: 'USD' }]);

    const seen = await itemPage(colleagueBrowser, id);
    for (const told of ['po_rejected', '1234.00', 'account_closed']) expect(seen.text).toContain(told);
    expect(seen.text).not.toContain(admin.name);
    await adminBrowser.submit(theForm((await itemPage(adminBrowser, id)).page, `/admin/work-queue/${id}/claim`));
    expect((await itemPage(colleagueBrowser, id)).text, 'a colleague sees who has it').toContain(admin.name);

    await closeItem(adminBrowser, id, 'Bank details corrected at the provider.');
    expect(await openItems(colleagueBrowser)).not.toContain(id);
    expect(site.workItem(id)).toMatchObject({
      status: 'resolved', resolved_by_member_id: admin.id, resolved_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) as string,
    });
    expect(everyPayment(), 'no payment moves').toEqual(before);
  });

  // Defect caught: once a money item is closed, no administrator can read back
  // who dealt with it, when, or what they did about it.
  it('lets another administrator read a closed item: who closed it, when, and their note', async () => {
    const admin = await site.administrator('closing_admin');
    const successor = await site.administrator('succeeding_admin');
    const work = site.watchWork();
    await site.stripe.reportsOnAccount('payout_failed', {
      objectId: 'po_read_back', amountCents: 5600, reason: 'account_closed',
    });
    const [{ id }, ...others] = work();
    expect(others).toEqual([]);
    const note = 'Bank confirmed the new account number.';
    await closeItem(await site.logIn(admin), id, note);
    expect(site.workItem(id).status).toBe('resolved');

    const closed = await (await site.logIn(successor)).visit(`/admin/work-queue/${id}`);
    expect(closed.status).toBe(200);
    for (const told of [admin.name, note, 'Handled in Stripe', String(new Date().getUTCFullYear())]) {
      expect(plain(closed.html)).toContain(told);
    }
  });
});
