/**
 * Gifts that do not run smoothly, each followed to its end for one giver: a card
 * that fails and is never fixed, a cancel while a charge is overdue, a change or
 * a refund an administrator makes at the payment provider, a buyer paying in
 * another currency, and a checkout nobody finishes.
 */
import { describe, it, expect } from 'vitest';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  usePaymentSite, startGift, startUpgrade, pay, turnBack, beDeclined, cancelGift, detailsIn, tableRows,
  cancelLinksOn, waitingItems, templatesOf, type News, type Person,
} from '../fixtures/paymentJourney';

const YEAR_MS = 365 * DAY_MS;

const site = usePaymentSite('7565', { startDaysAgo: 4 * 365 });

const giftRow = async (browser: Awaited<ReturnType<typeof site.logIn>>, who: Person) => {
  const page = await site.history(browser, who);
  const rows = tableRows(page, 'Recurring Donations');
  expect(rows, 'one yearly gift on the history').toHaveLength(1);
  return { page, row: rows[0], cancels: cancelLinksOn(page).length };
};
const auditOf = (news: News, action: string) => news.audit.filter((a) => a.action_type === action);

describe('a yearly gift whose card fails', () => {
  // Defect caught: a giver who cancels because a charge failed is charged for
  // that year after all, or is left with a reminder about a gift they ended.
  it('ends at once when cancelled while overdue', async () => {
    const admin = await site.administrator('overdue_cancel_admin');
    const { giver, gift, ref, subscriptionId } = await site.yearlyGiver('overdue_canceller', { dollars: 20 });
    site.letPass(YEAR_MS);
    const browser = await site.logIn(giver);
    const running = (await giftRow(browser, giver)).row.Status;
    const news = site.watch(giver);
    const adminNews = site.watch(admin);

    await site.stripe.failsToCharge(gift);
    await site.stripe.updates(gift, { status: 'past_due' });
    expect(site.giftOf(giver)).toMatchObject({ status: 'past_due', failure_count: 1 });
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_charge_failed']);
    expect(waitingItems(await site.profile(browser, giver)))
      .toMatchObject([{ links: [`/members/${giver.slug}/payments`], forms: [] }]);
    const overdue = await giftRow(browser, giver);
    expect(overdue.row.Status).not.toBe(running);
    expect(overdue.cancels).toBe(1);

    const cancelled = await cancelGift(browser, giver);
    expect([cancelled.status, cancelled.path]).toEqual([200, `/members/${giver.slug}/payments`]);
    expect(cancelled.html).toContain('form-success-banner');
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'now' }]);
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_canceled']);
    // Nothing is left for the giver to do while the provider's own event is awaited.
    expect(site.giftOf(giver).status).toBe('past_due');
    expect(waitingItems(await site.profile(browser, giver))).toEqual([]);

    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    const ended = news();
    expect(ended.payments).toEqual([]);
    expect(templatesOf(ended.mail), 'the giver was already told it ended').toEqual([]);
    const [ending, ...others] = auditOf(ended, 'payment.recurring_donation_canceled');
    expect(others).toEqual([]);
    expect(JSON.parse(ending.metadata_json)).toMatchObject({ stripe_subscription_id: subscriptionId });
    const alerts = adminNews().mail.filter((m) => m.template_key === 'admin_recurring_donation_ended');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body_text).toContain(ref);

    expect(waitingItems(await site.profile(browser, giver))).toEqual([]);
    const over = await giftRow(browser, giver);
    expect([running, overdue.row.Status]).not.toContain(over.row.Status);
    expect(over.cancels).toBe(0);
    expect(site.paymentsOf(giver), 'only the year that was paid').toMatchObject([{ status: 'succeeded' }]);
  });

  // Defect caught: a giver whose card keeps failing is not told, is nagged by
  // two items for one gift, or finds a gift that ended still shown as owed.
  it('tells them of each failure and closes when the provider gives up', async () => {
    const admin = await site.administrator('exhausted_admin');
    const { giver, gift, ref, subscriptionId } = await site.yearlyGiver('broken_card', { dollars: 20 });
    site.letPass(YEAR_MS);
    const news = site.watch(giver);

    const invoice = await site.stripe.failsToCharge(gift);
    await site.stripe.updates(gift, { status: 'past_due' });
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_charge_failed']);
    site.letPass(5 * DAY_MS);
    await site.stripe.failsToCharge(gift, invoice);
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_charge_failed']);
    expect(site.giftOf(giver)).toMatchObject({ status: 'past_due', failure_count: 2 });

    let browser = await site.logIn(giver);
    expect(waitingItems(await site.profile(browser, giver)), 'one item for one gift')
      .toMatchObject([{ links: [`/members/${giver.slug}/payments`] }]);
    const overdue = await giftRow(browser, giver);
    news();

    site.letPass(10 * DAY_MS);
    const adminNews = site.watch(admin);
    await site.stripe.ends(gift, 'payment_failed');
    expect(site.giftOf(giver).status).toBe('canceled');
    const ended = news();
    expect(ended.payments).toEqual([]);
    expect(templatesOf(ended.mail)).toEqual(['donation_subscription_canceled']);
    const endings = auditOf(ended, 'payment.recurring_donation_canceled');
    expect(endings).toHaveLength(1);
    expect(JSON.parse(endings[0].metadata_json)).toMatchObject({
      stripe_subscription_id: subscriptionId, member_requested: false,
    });
    const alerts = adminNews().mail;
    expect(templatesOf(alerts)).toEqual(['admin_recurring_donation_ended']);
    expect(alerts[0].body_text).toContain(ref);

    browser = await site.logIn(giver);
    expect(waitingItems(await site.profile(browser, giver))).toEqual([]);
    const over = await giftRow(browser, giver);
    expect(over.row.Status).not.toBe(overdue.row.Status);
    expect(over.cancels).toBe(0);
    expect(tableRows(over.page, 'Payments'), 'no payment for the year that failed').toHaveLength(1);
    expect(site.stripe.endRequests, 'nobody asked for it to end').toEqual([]);
  });
});

describe('a yearly gift changed at the provider', () => {
  // Defect caught: a gift an administrator set going again still reads as
  // ending and cannot be cancelled, or a new amount is charged and never shown.
  it('goes on after its cancellation is undone, at its new amount, until cancelled again', async () => {
    const admin = await site.administrator('dashboard_admin');
    const { giver, gift, ref, subscriptionId } = await site.yearlyGiver('changed_giver', { dollars: 40 });
    let browser = await site.logIn(giver);
    const running = await giftRow(browser, giver);
    const news = site.watch(giver);

    await cancelGift(browser, giver);
    site.letPass(MINUTE_MS);
    await site.stripe.updates(gift, { cancelAtPeriodEnd: true });
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_cancel_requested']);
    expect(site.giftOf(giver).status).toBe('active');
    const ending = await giftRow(browser, giver);
    expect([ending.row.Status === running.row.Status, ending.cancels]).toEqual([false, 0]);

    // The giver changes their mind, and an administrator clears the cancellation.
    site.letPass(DAY_MS);
    await site.stripe.updates(gift, { cancelAtPeriodEnd: false });
    const undone = news();
    expect(undone.audit.filter((a) => a.entity_id === ref)).toHaveLength(1);
    expect(undone.mail).toEqual([]);
    browser = await site.logIn(giver);
    const goingOn = await giftRow(browser, giver);
    expect(goingOn.row).toEqual(running.row);
    expect(goingOn.cancels).toBe(1);
    news();

    // Then raises the amount: shown at once, collected at the next charge.
    site.letPass(MINUTE_MS);
    await site.stripe.updates(gift, { amountCents: 5500, cancelAtPeriodEnd: false });
    const raised = await giftRow(browser, giver);
    expect(raised.row.Amount).toContain('$55.00');
    expect(news().audit.filter((a) => a.entity_id === ref)).toHaveLength(1);
    site.letPass(YEAR_MS);
    await site.stripe.charges(gift, { amountCents: 5500 });
    const renewed = news();
    expect(renewed.payments).toMatchObject([{ status: 'succeeded', amount_cents: 5500 }]);
    expect(templatesOf(renewed.mail)).toEqual(['payment_receipt_succeeded_donation']);
    expect(renewed.mail[0].body_text).toContain('$55.00');

    // Cancelled a second time, for good.
    browser = await site.logIn(giver);
    news();
    await cancelGift(browser, giver);
    expect(site.stripe.endRequests).toEqual([
      { subscriptionId, when: 'period end' }, { subscriptionId, when: 'period end' },
    ]);
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_cancel_requested']);
    site.letPass(MINUTE_MS);
    await site.stripe.updates(gift, { cancelAtPeriodEnd: true });
    const adminNews = site.watch(admin);
    site.letPass(YEAR_MS);
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    const ended = news();
    expect(ended.payments).toEqual([]);
    expect(templatesOf(ended.mail)).toEqual(['donation_subscription_canceled']);
    expect(templatesOf(adminNews().mail)).toEqual(['admin_recurring_donation_ended']);
    const amounts = tableRows((await giftRow(await site.logIn(giver), giver)).page, 'Payments').map((r) => r.Amount);
    expect(amounts).toEqual([expect.stringContaining('$55.00'), expect.stringContaining('$40.00')]);
  });

  // Defect caught: refunding one year marks the wrong year, or ends or hides a
  // gift that will go on charging.
  it('shows one refunded year as refunded and leaves the gift and the other year alone', async () => {
    const { giver, gift, ref, firstPayment } = await site.yearlyGiver('refunded_giver', { dollars: 40 });
    const admin = await site.administrator('refund_admin');
    site.letPass(YEAR_MS);
    const secondCharge = await site.stripe.charges(gift);
    const second = site.paymentsOf(giver).filter((p) => p.id !== firstPayment.id);
    expect(second).toHaveLength(1);
    let browser = await site.logIn(giver);
    const news = site.watch(giver);
    const paidLabel = tableRows(await site.history(browser, giver), 'Payments')[0].Status;

    site.letPass(DAY_MS);
    await site.stripe.refunds(gift, { paymentIntentId: secondCharge.paymentIntentId });
    const refunded = news();
    const audited = refunded.audit.filter((a) => a.entity_id === second[0].id);
    expect(audited).toHaveLength(1);
    const recorded = JSON.parse(audited[0].metadata_json) as Record<string, unknown>;
    expect(Object.values(recorded), 'the charge, the amount and the currency')
      .toEqual(expect.arrayContaining([expect.stringMatching(/^ch_/), 4000, 'USD']));
    expect(refunded.payments).toEqual([]);

    browser = await site.logIn(giver);
    const { page, cancels } = await giftRow(browser, giver);
    const labels = Object.fromEntries(tableRows(page, 'Payments').map((r) => [r.Reference, r.Status]));
    expect(labels[firstPayment.id]).toBe(paidLabel);
    expect(labels[second[0].id]).not.toBe(paidLabel);
    expect(cancels, 'the gift can still be cancelled').toBe(1);
    expect(site.giftOf(giver)).toMatchObject({ id: ref, status: 'active' });
    const statuses = Object.fromEntries(site.paymentsOf(giver).map((p) => [p.id, p.status]));
    expect(statuses).toEqual({ [firstPayment.id]: 'succeeded', [second[0].id]: 'refunded' });

    // An administrator reads the two years apart as well.
    const adminBrowser = await site.logIn(admin);
    const statusSeen = async (id: string) =>
      detailsIn(await adminBrowser.visit(`/admin/payments/${id}`), 'Payment details').Status;
    expect([await statusSeen(firstPayment.id), await statusSeen(second[0].id)]).toEqual(['succeeded', 'refunded']);

    // The gift goes on: the next year is collected as usual.
    site.letPass(YEAR_MS);
    await site.stripe.charges(gift);
    expect(news().payments).toMatchObject([{ status: 'succeeded', amount_cents: 4000 }]);
  });
});

describe('a yearly gift paid in another currency', () => {
  // Defect caught: a giver charged in their own currency is told only a dollar
  // figure they cannot find on their card statement, or a wrong foreign figure.
  it('states the dollar amount and that it is converted, on the first charge and each renewal', async () => {
    const giver = await site.member('euro_giver');
    let browser = await site.logIn(giver);
    const gift = await startGift(browser, { dollars: 40, yearly: true });
    const news = site.watch(giver);
    await site.stripe.reports(gift, 'paid', { presentment: { amount: 3712, currency: 'eur' } });
    news();

    const collected = async (first: boolean) => {
      await site.stripe.charges(gift, { first });
      const { payments, mail } = news();
      expect(payments).toMatchObject([{
        status: 'succeeded', amount_cents: 4000, currency: 'USD', charged_amount: null, charged_currency: null,
      }]);
      expect(templatesOf(mail)).toEqual(['payment_receipt_succeeded_donation']);
      expect(mail[0].body_text).toContain('$40.00');
      expect(mail[0].body_text).toMatch(/\bconverted\b/);
      return payments[0].id;
    };
    const first = await collected(true);
    site.letPass(YEAR_MS);
    const renewal = await collected(false);

    browser = await site.logIn(giver);
    const rows = tableRows(await site.history(browser, giver), 'Payments');
    expect(rows.map((r) => r.Reference)).toEqual([renewal, first]);
    for (const row of rows) {
      expect(row.Amount).toContain('$40.00');
      expect(row.Amount).toMatch(/\bconverted\b/);
      expect(row.Amount).not.toMatch(/EUR|37[.,]12/);
    }
  });
});

describe('a gift whose checkout is never finished', () => {
  // Defect caught: a giver who turned back sees no trace of the attempt, gets a
  // receipt for money never taken, or is nagged on their profile to finish.
  it('closes a one-time gift as cancelled, on the history and nowhere else', async () => {
    const giver = await site.member('turned_back');
    const browser = await site.logIn(giver);
    const news = site.watch(giver);
    const gift = await startGift(browser, { dollars: 25, note: 'Worlds' });
    const started = news().payments;
    expect(started).toMatchObject([{ status: 'pending', amount_cents: 2500 }]);

    const landed = await turnBack(browser, gift);
    expect([landed.status, landed.path]).toEqual([200, '/payments/cancel']);
    expect(landed.html, 'a message about the outcome').toMatch(/<h2>[^<]+<\/h2>/);
    expect(site.paymentsOf(giver)).toMatchObject([{ id: started[0].id, status: 'canceled' }]);
    const closed = news();
    expect(closed.audit.filter((a) => a.entity_id === started[0].id)).toHaveLength(1);
    expect(closed.mail).toEqual([]);
    const rows = tableRows(await site.history(browser, giver), 'Payments');
    expect(rows).toMatchObject([{ Reference: started[0].id, Note: 'Worlds' }]);
    expect(waitingItems(await site.profile(browser, giver))).toEqual([]);

    // A membership whose card was declined and whose checkout then closed is
    // what does wait on the member's profile.
    const upgrade = await startUpgrade(browser, giver, 'tier1');
    await site.stripe.reports(upgrade, 'declined');
    await site.stripe.reports(upgrade, 'expired');
    expect(waitingItems(await site.profile(browser, giver))).toHaveLength(1);

    // A gift that is then paid reads differently from the one turned back.
    await pay(browser, await startGift(browser, { dollars: 25, note: 'Worlds again' }));
    const paid = tableRows(await site.history(browser, giver), 'Payments').filter((r) => r.Note === 'Worlds again');
    expect(paid).toHaveLength(1);
    expect(paid[0].Status).not.toBe(rows[0].Status);
  });

  // Defect caught: an unfinished yearly gift is announced as set up, offers a
  // cancel control for something that never began, or vanishes from the history.
  it('closes a yearly gift as cancelled whether the card was declined or the giver turned back', async () => {
    const giver = await site.member('never_began');
    const browser = await site.logIn(giver);
    const news = site.watch(giver);

    const declined = await startGift(browser, { dollars: 40, yearly: true, note: 'First try' });
    const refusal = await beDeclined(browser, declined);
    expect(refusal.status).toBe(200);
    expect(refusal.html, 'a message about the outcome').toMatch(/<h2>[^<]+<\/h2>/);
    await site.stripe.reports(declined, 'expired');
    const abandoned = await startGift(browser, { dollars: 40, yearly: true, note: 'Second try' });
    const landed = await turnBack(browser, abandoned);
    expect([landed.status, landed.path]).toEqual([200, '/payments/cancel']);

    expect(site.giftsOf(giver).map((g) => [g.donation_note, g.status]).sort())
      .toEqual([['First try', 'canceled'], ['Second try', 'canceled']]);
    const history = await site.history(browser, giver);
    const rows = tableRows(history, 'Recurring Donations');
    expect(rows.map((r) => r.Note).sort()).toEqual(['First try', 'Second try']);
    expect(cancelLinksOn(history)).toEqual([]);
    expect(news()).toMatchObject({ mail: [], payments: [] });
    expect(site.stripe.endRequests).toEqual([]);

    // One that is finished reads differently and can be cancelled.
    await pay(browser, await startGift(browser, { dollars: 40, yearly: true, note: 'Third try' }));
    const after = await site.history(browser, giver);
    const begun = tableRows(after, 'Recurring Donations').filter((r) => r.Note === 'Third try');
    expect(begun).toHaveLength(1);
    expect(rows.map((r) => r.Status)).not.toContain(begun[0].Status);
    expect(cancelLinksOn(after)).toHaveLength(1);
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_started']);
  });
});
