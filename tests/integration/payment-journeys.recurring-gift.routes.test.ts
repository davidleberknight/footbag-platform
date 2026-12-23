/**
 * A yearly gift followed whole, as the giver, the administrators and the payment
 * provider each meet it: set up on the donate form, charged again year after
 * year, and ended. Each case carries one person from their first form to the last
 * thing the gift does, checking at every stage the pages they read, the mail they
 * get, and the payments and gift on file.
 */
import { describe, it, expect } from 'vitest';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  usePaymentSite, startGift, pay, cancelGift, tableRows, cancelLinksOn, waitingItems, templatesOf,
} from '../fixtures/paymentJourney';

const YEAR_MS = 365 * DAY_MS;

// Three yearly charges and a last period fit between here and today.
const site = usePaymentSite('7561', { startDaysAgo: 4 * 365 });

describe('a yearly gift from its first form to its end', () => {
  // Defect caught: a giver is charged twice for one year or after cancelling, is
  // never told a charge failed or that the gift ended, loses the note or the
  // cancel control along the way, or cannot tell a renewal from the first charge.
  it('charges once a year, survives a failed charge, and stops at the close of the year it was cancelled in', async () => {
    const giver = await site.member('yearly_giver');
    const admin = await site.administrator('money_admin');
    const news = site.watch(giver);
    const adminNews = site.watch(admin);
    let browser = await site.logIn(giver);
    news();
    adminNews();

    // Gives yearly with a note: the gift is on file before any money moves.
    const gift = await startGift(browser, { dollars: 40, yearly: true, note: 'In memory of Ken' });
    expect(site.giftOf(giver)).toMatchObject({
      status: 'incomplete', amount_cents: 4000, currency: 'USD', billing_interval: 'yearly',
      donation_note: 'In memory of Ken',
    });
    expect(site.stripe.sessionOf(gift)).toMatchObject({
      paymentType: 'subscription', amountCents: 4000, currency: 'USD',
    });
    expect(site.stripe.sessionOf(gift).metadata.comment).toBe('In memory of Ken');
    expect(news()).toMatchObject({ mail: [], payments: [] });

    // Pays: a confirmation page and the set-up mail, then one payment and receipt.
    const confirmed = await pay(browser, gift);
    expect([confirmed.status, confirmed.path]).toEqual([200, '/payments/success']);
    expect(confirmed.html).toContain('$40.00');
    const ref = site.giftOf(giver).id;
    expect(confirmed.html).toContain(ref);
    expect(site.giftOf(giver).status).toBe('active');
    const setUp = news().mail;
    expect(templatesOf(setUp)).toEqual(['donation_subscription_started']);
    expect(setUp[0].recipient_email).toBe(giver.email);
    const givenIn = String(new Date().getUTCFullYear());
    for (const told of ['$40.00', 'each year', givenIn, ref]) expect(setUp[0].body_text).toContain(told);

    await site.stripe.charges(gift, { first: true });
    const firstYear = news();
    expect(firstYear.payments).toMatchObject([{
      payment_type: 'donation', status: 'succeeded', amount_cents: 4000, currency: 'USD',
      donation_note: 'In memory of Ken', recurring_subscription_id: ref,
    }]);
    expect(templatesOf(firstYear.mail)).toEqual(['payment_receipt_succeeded_donation']);
    const first = firstYear.payments[0];
    for (const told of ['$40.00', first.id]) expect(firstYear.mail[0].body_text).toContain(told);

    let history = await site.history(browser, giver);
    expect(tableRows(history, 'Payments')).toMatchObject([{ Reference: first.id, Note: 'In memory of Ken' }]);
    expect(tableRows(history, 'Recurring Donations')).toMatchObject([{ Reference: ref, Note: 'In memory of Ken' }]);
    expect(cancelLinksOn(history)).toHaveLength(1);
    const runningLabel = tableRows(history, 'Recurring Donations')[0].Status;

    // A year on: one more payment and receipt, told apart from the first.
    site.letPass(YEAR_MS);
    await site.stripe.charges(gift);
    const secondYear = news();
    expect(secondYear.payments).toMatchObject([{
      status: 'succeeded', amount_cents: 4000, donation_note: 'In memory of Ken', recurring_subscription_id: ref,
    }]);
    expect(templatesOf(secondYear.mail)).toEqual(['payment_receipt_succeeded_donation']);
    const second = secondYear.payments[0];
    expect(secondYear.mail[0].body_text).toContain(second.id);

    browser = await site.logIn(giver);
    history = await site.history(browser, giver);
    const twoYears = tableRows(history, 'Payments');
    expect(twoYears.map((r) => r.Reference), 'newest first').toEqual([second.id, first.id]);
    expect(twoYears.map((r) => r.Note)).toEqual(['In memory of Ken', 'In memory of Ken']);
    expect(twoYears[0].Item, 'a renewal reads differently from the first charge').not.toBe(twoYears[1].Item);
    expect(waitingItems(await site.profile(browser, giver)), 'nothing waits on a paid-up giver').toEqual([]);

    // The next charge fails: told once, shown overdue, nothing booked.
    site.letPass(YEAR_MS);
    news();
    const invoice = await site.stripe.failsToCharge(gift);
    expect(site.giftOf(giver)).toMatchObject({ status: 'past_due', failure_count: 1 });
    await site.stripe.updates(gift, { status: 'past_due' });
    const failed = news();
    expect(failed.payments).toEqual([]);
    expect(templatesOf(failed.mail)).toEqual(['donation_subscription_charge_failed']);

    browser = await site.logIn(giver);
    const waiting = waitingItems(await site.profile(browser, giver));
    expect(waiting).toMatchObject([{ urgent: false, links: [`/members/${giver.slug}/payments`], forms: [] }]);
    history = await site.history(browser, giver);
    expect(tableRows(history, 'Recurring Donations')[0].Status).not.toBe(runningLabel);
    expect(cancelLinksOn(history), 'an overdue gift can be cancelled').toHaveLength(1);
    expect(tableRows(history, 'Payments')).toHaveLength(2);

    // The card is fixed at the provider and the same charge is collected.
    site.letPass(3 * DAY_MS);
    news();
    await site.stripe.charges(gift, { invoiceId: invoice });
    expect(site.giftOf(giver).status).toBe('active');
    await site.stripe.updates(gift, { status: 'active' });
    const recovered = news();
    expect(recovered.payments).toMatchObject([{ status: 'succeeded', amount_cents: 4000 }]);
    expect(templatesOf(recovered.mail)).toEqual(['payment_receipt_succeeded_donation']);
    browser = await site.logIn(giver);
    expect(waitingItems(await site.profile(browser, giver)), 'the item clears once collected').toEqual([]);
    expect(tableRows(await site.history(browser, giver), 'Recurring Donations')[0].Status).toBe(runningLabel);
    news();

    // Cancels: the paid period runs on, and nothing more will be charged.
    const cancelled = await cancelGift(browser, giver);
    expect([cancelled.status, cancelled.path]).toEqual([200, `/members/${giver.slug}/payments`]);
    expect(cancelled.html).toContain('form-success-banner');
    const { stripe_subscription_id: subscriptionId } = site.giftOf(giver);
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'period end' }]);
    expect(templatesOf(news().mail)).toEqual(['donation_subscription_cancel_requested']);
    site.letPass(MINUTE_MS);
    await site.stripe.updates(gift, { cancelAtPeriodEnd: true });
    expect(site.giftOf(giver)).toMatchObject({ status: 'active', is_cancel_at_period_end: 1 });
    history = await site.history(browser, giver);
    const endingLabel = tableRows(history, 'Recurring Donations')[0].Status;
    expect(endingLabel, 'an ending gift does not read as running on').not.toBe(runningLabel);
    expect(cancelLinksOn(history), 'nothing left to cancel').toEqual([]);
    expect(news().mail).toEqual([]);
    expect(templatesOf(adminNews().mail), 'administrators hear only of the end').toEqual([]);

    // The period closes: ended, a last mail, administrators told, no charge.
    site.letPass(YEAR_MS - 4 * DAY_MS);
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    const ended = news();
    expect(ended.payments).toEqual([]);
    expect(templatesOf(ended.mail)).toEqual(['donation_subscription_canceled']);
    const endings = ended.audit.filter((a) => a.entity_id === ref);
    expect(endings.map((a) => a.action_type)).toEqual(['payment.recurring_donation_canceled']);
    expect(JSON.parse(endings[0].metadata_json)).toMatchObject({
      stripe_subscription_id: subscriptionId, member_requested: true,
    });
    const alerts = adminNews().mail;
    expect(templatesOf(alerts)).toEqual(['admin_recurring_donation_ended']);
    expect(alerts[0].body_text).toContain(ref);

    browser = await site.logIn(giver);
    history = await site.history(browser, giver);
    expect([runningLabel, endingLabel]).not.toContain(tableRows(history, 'Recurring Donations')[0].Status);
    expect(cancelLinksOn(history)).toEqual([]);
    expect(tableRows(history, 'Payments'), 'three years given, three charges').toHaveLength(3);
    expect(site.paymentsOf(giver).map((p) => p.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(site.stripe.endRequests, 'the provider was asked once').toHaveLength(1);
  });
});
