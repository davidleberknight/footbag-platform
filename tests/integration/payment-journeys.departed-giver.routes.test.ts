/**
 * What becomes of a yearly gift when its giver is gone: they delete their
 * account, or an administrator marks them deceased, with the gift paid up,
 * overdue, or still at the payment provider's checkout. Each case follows one
 * person's gift until the provider reports it ended, and checks that nobody is
 * charged again or written to, and that the money and the note given stay on
 * record for the administrators. Also what becomes of every payment page the
 * person left open, membership and one-time gift included.
 */
import { describe, it, expect, vi } from 'vitest';
import { DAY_MS } from '../fixtures/clock';
import { decode, theForm, type Browser, type Page } from '../fixtures/formBrowser';
import {
  usePaymentSite, startGift, startUpgrade, detailsIn, tableRows, templatesOf, type Checkout, type Person,
} from '../fixtures/paymentJourney';

const YEAR_MS = 365 * DAY_MS;
const GIFT_ENDS = 'Your recurring donation to IFPA ends, and your card is not charged again.';

const site = usePaymentSite('7563', { startDaysAgo: 3 * 365 });

const deletePage = (browser: Browser, who: Person) => browser.visit(`/members/${who.slug}/delete`);

/** Delete an account from its own confirmation page. */
async function deleteAccount(browser: Browser, who: Person): Promise<void> {
  const done = await browser.submit(theForm(await deletePage(browser, who), `/members/${who.slug}/delete`));
  expect([done.status, browser.hasSession()], 'deleted and signed out').toEqual([200, false]);
}

/** The administrator's page asking them to confirm that a member has died. */
async function askToMarkDeceased(admin: Browser, who: Person): Promise<Page> {
  const record = await admin.visit(`/admin/members/${who.id}`);
  return admin.submit(theForm(record, `/admin/members/${who.id}/deceased`));
}

async function markDeceased(admin: Browser, who: Person): Promise<void> {
  const asked = await askToMarkDeceased(admin, who);
  const done = await admin.submit(theForm(asked, `/admin/members/${who.id}/deceased/confirm`));
  expect(done.status).toBe(200);
  expect(isDeceased(who)).toBe(1);
}

/** An administrator deletes the account from the member's record. */
async function deleteAsAdministrator(admin: Browser, who: Person): Promise<void> {
  const record = await admin.visit(`/admin/members/${who.id}`);
  const asked = await admin.submit(theForm(record, `/admin/members/${who.id}/delete`), { reason: 'Broke the rules' });
  const done = await admin.submit(theForm(asked, `/admin/members/${who.id}/delete/confirm`));
  expect(done.status).toBe(200);
  expect(isDeleted(who)).toBe(true);
}

/** The buyer paid on the checkout page moments ago, and the confirmation is
 *  still on its way: asked to close the page, the provider says it was paid. */
async function paidMomentsBefore(checkout: Checkout, endAccount: () => Promise<void>): Promise<void> {
  const asked = vi.spyOn(site.stripe.stub, 'closeCheckoutSession').mockResolvedValue(false);
  try {
    await endAccount();
    expect(asked.mock.calls).toEqual([[checkout.sessionId]]);
  } finally {
    asked.mockRestore();
  }
}

const memberRow = (who: Person) => site.db.prepare(
  'SELECT is_deceased, deleted_at, login_email, phone, password_hash, personal_data_purged_at FROM members WHERE id = ?',
).get(who.id) as Record<string, unknown>;
const isDeceased = (who: Person) => memberRow(who).is_deceased;
const isDeleted = (who: Person) => memberRow(who).deleted_at !== null;

/** All Payments searched for one payment: its row, and the page it opens. */
async function asAdministratorsSee(admin: Browser, paymentId: string) {
  const list = await admin.visit(`/admin/payments?reference=${paymentId}`);
  const page = await admin.visit(`/admin/payments/${paymentId}`);
  return { rows: tableRows(list, 'Payments'), details: detailsIn(page, 'Payment details'), pages: decode(list.html + page.html) };
}

describe('a giver who deletes their account', () => {
  // Defect caught: a person who deleted their account goes on being charged, is
  // written to after being told that was the last message, or stays named beside
  // a gift after their details were to be erased.
  it('stops the gift at once, writes to them for the last time, and erases them but not the gift', async () => {
    const admin = await site.administrator('deletion_admin');
    const { giver, browser, gift, ref, subscriptionId, firstPayment } =
      await site.yearlyGiver('leaving_giver', { dollars: 50, note: 'In memory of Rosa' });
    const customerId = site.giftOf(giver).stripe_customer_id!;
    const nonGiver = await site.member('leaving_nongiver');
    await site.deliverMail();
    const news = site.watch(giver);
    const adminNews = site.watch(admin);

    // The page says the gift ends, asks nothing about it, and says so to givers only.
    const page = await deletePage(browser, giver);
    expect(decode(page.html)).toContain(GIFT_ENDS);
    const form = theForm(page, `/members/${giver.slug}/delete`);
    expect(form.fields.filter((f) => f.type !== 'hidden'), 'no choice is offered').toEqual([]);
    const plain = await deletePage(await site.logIn(nonGiver), nonGiver);
    expect(plain.status).toBe(200);
    theForm(plain, `/members/${nonGiver.slug}/delete`);
    expect(decode(plain.html)).not.toContain(GIFT_ENDS);

    await deleteAccount(browser, giver);
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'now' }]);
    const last = (await site.deliverMail()).filter((m) => m.to === giver.email);
    expect(last, 'one last message').toHaveLength(1);
    expect(news().mail.filter((m) => m.status === 'sent').map((m) => m.template_key))
      .toEqual(['account_deletion_requested']);
    const refused = await site.tryToLogIn(browser, giver);
    expect([refused.path, browser.hasSession()]).toEqual(['/login', false]);

    // The provider reports the end: administrators hear of it, the giver does not.
    adminNews();
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    const alerts = adminNews().mail;
    expect(templatesOf(alerts)).toEqual(['admin_recurring_donation_ended']);
    expect(alerts[0].body_text).toContain(ref);
    expect(news().mail).toEqual([]);

    // Before the details are erased an administrator still sees whose it was.
    let adminBrowser = await site.logIn(admin);
    const before = await asAdministratorsSee(adminBrowser, firstPayment.id);
    expect(before.pages).toContain('In memory of Rosa');
    expect(site.stripe.stub.isCustomerDeleted(customerId)).toBe(false);
    expect(memberRow(giver).login_email).toBe(giver.email);

    // The grace period ends: the person goes, the gift and its words stay.
    site.letPass(91 * DAY_MS);
    await site.runJob('SYS_Cleanup_Soft_Deleted_Records');
    expect(site.stripe.stub.isCustomerDeleted(customerId)).toBe(true);
    expect(memberRow(giver)).toMatchObject({
      login_email: null, phone: null, password_hash: null, personal_data_purged_at: expect.any(String),
    });
    adminBrowser = await site.logIn(admin);
    const after = await asAdministratorsSee(adminBrowser, firstPayment.id);
    expect(after.rows).toMatchObject([{ Amount: before.rows[0].Amount, Status: before.rows[0].Status }]);
    expect(after.rows[0].Amount).toContain('50.00');
    expect(after.pages).toContain('In memory of Rosa');
    for (const personal of [giver.name, giver.email]) expect(after.pages).not.toContain(personal);
    expect(site.paymentsOf(giver)).toMatchObject([{ id: firstPayment.id, status: 'succeeded' }]);
    expect(news().mail).toEqual([]);
  });

  // Defect caught: a gift paid for just before the account was deleted, and
  // confirmed just after, renews every year with nobody able to cancel it.
  it('ends a gift that was still at checkout as soon as the provider confirms it', async () => {
    const giver = await site.member('hasty_leaver');
    const admin = await site.administrator('late_gift_admin');
    const browser = await site.logIn(giver);
    const gift = await startGift(browser, { dollars: 30, yearly: true, note: 'General fund' });
    await paidMomentsBefore(gift, () => deleteAccount(browser, giver));
    expect(site.stripe.endRequests, 'nothing to end yet').toEqual([]);
    expect((await site.deliverMail()).filter((m) => m.to === giver.email)).toHaveLength(1);
    const news = site.watch(giver);
    const newWork = site.watchWork();

    await site.stripe.reports(gift, 'paid');
    await site.stripe.charges(gift, { first: true });
    const { stripe_subscription_id: subscriptionId } = site.giftOf(giver);
    expect(subscriptionId).toBeTruthy();
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'now' }]);
    const charged = news();
    expect(charged.payments).toMatchObject([{
      status: 'succeeded', amount_cents: 3000, donation_note: 'General fund',
    }]);
    expect(charged.mail).toEqual([]);

    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    expect(news()).toMatchObject({ mail: [], payments: [] });
    expect(newWork(), 'nothing left for anyone to do').toEqual([]);

    const seen = await asAdministratorsSee(await site.logIn(admin), charged.payments[0].id);
    expect(seen.rows).toHaveLength(1);
    expect(seen.rows[0].Amount).toContain('30.00');
    expect(seen.pages).toContain('General fund');
    expect(site.paymentsOf(giver), 'the first charge stands').toMatchObject([{ status: 'succeeded' }]);
  });

  // Defect caught: the provider is down when such a gift is confirmed, and the
  // yearly charge runs on because no administrator is told to end it, is told
  // twice, or cannot tell which gift to end.
  it('hands an administrator one task when the provider cannot be reached to end it', async () => {
    const giver = await site.member('outage_leaver');
    const admin = await site.administrator('outage_admin');
    const browser = await site.logIn(giver);
    const gift = await startGift(browser, { dollars: 35, yearly: true });
    await paidMomentsBefore(gift, () => deleteAccount(browser, giver));
    await site.deliverMail();
    const news = site.watch(giver);
    const newWork = site.watchWork();

    site.stripe.answer(false);
    const confirmation = await site.stripe.reports(gift, 'paid');
    await site.stripe.send(confirmation);
    await site.stripe.charges(gift, { first: true });
    const { stripe_subscription_id: subscriptionId, status } = site.giftOf(giver);
    expect(status, 'recorded, and still running').toBe('active');
    expect(site.stripe.endRequests).toEqual([]);
    expect(news()).toMatchObject({ mail: [], payments: [{ status: 'succeeded', amount_cents: 3500 }] });
    const raised = newWork();
    expect(raised).toMatchObject([{ status: 'open' }]);
    const itemPath = `/admin/work-queue/${raised[0].id}`;

    // From the queue to the task, and on to where the gift to end is named.
    const adminBrowser = await site.logIn(admin);
    expect((await adminBrowser.visit('/admin/work-queue')).html).toContain(itemPath);
    const item = await adminBrowser.visit(itemPath);
    expect(item.status).toBe(200);
    expect(item.html).toContain('href="/admin/payments/reconciliation"');
    // Soft, so the rest of the journey is still walked when this one fails.
    expect.soft(item.html.includes(subscriptionId!), 'the item page names the gift to end').toBe(true);
    const told = raised[0].reason_text ?? '';
    expect.soft(told, 'the item says what must be done, and why')
      .toMatch(/must be ended by hand in Stripe because the member deleted the account/);
    expect(decode(item.html), 'and its page shows it').toContain(told);
    for (const kept of [giver.name, giver.email, '35.00', '3500']) {
      expect(told, 'the text names neither the giver nor the amount').not.toContain(kept);
    }

    const issues = await adminBrowser.visit('/admin/payments/reconciliation');
    expect(issues.html.includes(subscriptionId!), 'the reconciliation page names the gift to end').toBe(true);

    // Ended by hand at the provider, which reports it; then the task is closed.
    site.stripe.answer(true);
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    const resolve = `/admin/payments/reconciliation/${raised[0].entity_id}/resolve`;
    const resolved = await adminBrowser.submit(theForm(issues, resolve), { notes: 'Ended in the dashboard' });
    expect(resolved.status).toBe(200);
    expect(site.workItem(raised[0].id)).toMatchObject({
      status: 'resolved', resolved_by_member_id: admin.id, resolved_at: expect.any(String),
    });
    expect((await adminBrowser.visit('/admin/work-queue')).html).not.toContain(itemPath);
    // Another administrator can still read who closed it and what they did.
    const colleague = await site.logIn(await site.administrator('outage_colleague'));
    const closed = await colleague.visit('/admin/payments/reconciliation?status=resolved');
    for (const kept of [subscriptionId!, admin.slug, 'Ended in the dashboard']) {
      expect(closed.html.includes(kept), `the closed task keeps ${kept}`).toBe(true);
    }
    expect(newWork()).toEqual([]);
    expect(news()).toMatchObject({ mail: [], payments: [] });
  });
});

describe('a giver who dies', () => {
  // Defect caught: a member's card is charged again after their death, their
  // family is written to, or marking them wipes the record of what they gave.
  it('lets a paid-up gift run out its year, charging and writing no more', async () => {
    const admin = await site.administrator('bereavement_admin');
    const visitor = await site.member('fellow_member');
    const { giver, gift, ref, subscriptionId, firstPayment } =
      await site.yearlyGiver('late_giver', { dollars: 45, note: 'For the juniors' });
    await site.deliverMail();
    const news = site.watch(giver);
    let adminBrowser = await site.logIn(admin);
    news();

    // Asked to confirm, naming the member, with nothing done yet.
    const asked = await askToMarkDeceased(adminBrowser, giver);
    expect(asked.status).toBe(200);
    expect(decode(asked.html)).toContain(giver.name);
    expect(isDeceased(giver)).toBe(0);
    expect(site.stripe.endRequests).toEqual([]);
    expect(news()).toEqual({ mail: [], payments: [], audit: [] });

    await markDeceased(adminBrowser, giver);
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'period end' }]);
    const marked = news();
    expect(marked.mail).toEqual([]);
    const marking = marked.audit.filter((a) => a.entity_id === giver.id);
    expect(marking).toMatchObject([{ actor_type: 'admin', actor_member_id: admin.id }]);
    expect(JSON.parse(marking[0].metadata_json)).toMatchObject({ recurring_donations_to_cancel: [ref] });
    expect(marked.audit.filter((a) => a.entity_id === ref), 'ending the gift is on record as the administrator\'s act')
      .toMatchObject([{ actor_type: 'admin', actor_member_id: admin.id }]);
    await site.stripe.updates(gift, { cancelAtPeriodEnd: true });
    expect(site.giftOf(giver).status).toBe('active');

    // Another member still finds them, and nothing about the gift.
    const profile = await site.profile(await site.logIn(visitor), giver);
    expect(profile.status).toBe(200);
    expect(decode(profile.html)).toContain(giver.name);
    for (const kept of ['For the juniors', '$45.00', ref]) expect(decode(profile.html)).not.toContain(kept);

    // The year closes at the provider.
    site.letPass(YEAR_MS);
    const adminNews = site.watch(admin);
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    const alerts = adminNews().mail;
    expect(templatesOf(alerts)).toEqual(['admin_recurring_donation_ended']);
    expect(alerts[0].body_text).toContain(ref);
    expect(news()).toMatchObject({ mail: [], payments: [] });
    expect((await site.deliverMail()).filter((m) => m.to === giver.email)).toEqual([]);

    adminBrowser = await site.logIn(admin);
    const seen = await asAdministratorsSee(adminBrowser, firstPayment.id);
    expect(seen.rows).toHaveLength(1);
    expect(seen.rows[0].Amount).toContain('45.00');
    expect(seen.pages).toContain('For the juniors');
    expect(site.paymentsOf(giver)).toMatchObject([{ status: 'succeeded' }]);
  });

  // Defect caught: a failed charge is tried again on a dead member's card, or
  // the notice about it, already waiting to go, reaches the family.
  it('ends an overdue gift at once and stops the mail still waiting to go', async () => {
    const admin = await site.administrator('overdue_admin');
    const { giver, gift, subscriptionId } = await site.yearlyGiver('overdue_giver', { dollars: 25 });
    await site.deliverMail();
    site.letPass(YEAR_MS);
    const adminBrowser = await site.logIn(admin);
    const news = site.watch(giver);
    await site.stripe.failsToCharge(gift);
    await site.stripe.updates(gift, { status: 'past_due' });
    const [failure, ...more] = news().mail;
    expect([failure.template_key, failure.status, more])
      .toEqual(['donation_subscription_charge_failed', 'pending', []]);

    await markDeceased(adminBrowser, giver);
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'now' }]);
    expect(site.db.prepare('SELECT status, last_error FROM outbox_emails WHERE id = ?').get(failure.id))
      .toEqual({ status: 'dead_letter', last_error: 'recipient_deceased' });

    const adminNews = site.watch(admin);
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    expect(templatesOf(adminNews().mail)).toEqual(['admin_recurring_donation_ended']);
    expect(news()).toMatchObject({ mail: [], payments: [] });
    expect(site.paymentsOf(giver), 'only the year that was paid').toMatchObject([{ status: 'succeeded' }]);
    const left = await site.deliverMail();
    expect(left.filter((m) => m.to === giver.email)).toEqual([]);
    expect(left.some((m) => m.to === admin.email), 'mail is flowing').toBe(true);
  });

  // Defect caught: a gift confirmed only after its giver was marked deceased
  // renews every year, or its receipt is sent to the family.
  it('ends a gift confirmed after the marking at the close of its paid year', async () => {
    const admin = await site.administrator('late_confirmation_admin');
    const giver = await site.member('unconfirmed_giver');
    const gift = await startGift(await site.logIn(giver), { dollars: 60, yearly: true, note: 'Worlds' });
    const adminBrowser = await site.logIn(admin);
    await paidMomentsBefore(gift, () => markDeceased(adminBrowser, giver));
    expect(site.stripe.endRequests, 'nothing to end yet').toEqual([]);
    const news = site.watch(giver);
    const newWork = site.watchWork();

    await site.stripe.reports(gift, 'paid');
    await site.stripe.charges(gift, { first: true });
    const { stripe_subscription_id: subscriptionId } = site.giftOf(giver);
    expect(subscriptionId).toBeTruthy();
    expect(site.stripe.endRequests).toEqual([{ subscriptionId, when: 'period end' }]);
    const charged = news();
    expect(charged.payments).toMatchObject([{ status: 'succeeded', amount_cents: 6000, donation_note: 'Worlds' }]);
    expect(charged.mail).toEqual([]);
    await site.stripe.updates(gift, { cancelAtPeriodEnd: true });
    expect(site.giftOf(giver)).toMatchObject({ status: 'active', is_cancel_at_period_end: 1 });
    const seen = await asAdministratorsSee(adminBrowser, charged.payments[0].id);
    expect(seen.rows[0].Amount).toContain('60.00');
    expect(seen.pages).toContain('Worlds');

    site.letPass(YEAR_MS);
    await site.stripe.ends(gift, 'cancellation_requested');
    expect(site.giftOf(giver).status).toBe('canceled');
    expect(news()).toMatchObject({ mail: [], payments: [] });
    expect(newWork()).toEqual([]);
    expect(site.paymentsOf(giver)).toMatchObject([{ status: 'succeeded' }]);
  });
});

describe('payment pages left open when the account ends', () => {
  const ENDINGS = [
    ['the member deletes it', 'self'],
    ['an administrator deletes it', 'admin'],
    ['an administrator marks the member deceased', 'deceased'],
  ] as const;

  async function openPages(slug: string) {
    const who = await site.member(slug);
    const browser = await site.logIn(who);
    const pages = {
      membership: await startUpgrade(browser, who, 'tier1'),
      gift: await startGift(browser, { dollars: 20 }),
      yearly: await startGift(browser, { dollars: 40, yearly: true }),
    };
    return { who, browser, pages };
  }

  async function end(how: 'self' | 'admin' | 'deceased', who: Person, browser: Browser, admin: Person): Promise<void> {
    if (how === 'self') return deleteAccount(browser, who);
    const adminBrowser = await site.logIn(admin);
    return how === 'admin' ? deleteAsAdministrator(adminBrowser, who) : markDeceased(adminBrowser, who);
  }

  const canStillPay = async (page: Checkout): Promise<boolean> =>
    await site.stripe.stub.openCheckoutUrl(page.sessionId) !== null;

  const paymentStatuses = (who: Person) =>
    Object.fromEntries(site.paymentsOf(who).map((p) => [p.payment_type, p.status]));

  // Defect caught: the account is gone, and a page still open in a browser takes
  // the money for a membership nobody can use or a gift nobody is there to give.
  it.each(ENDINGS)('closes every one of them when %s, and nobody else\'s', async (_what, how) => {
    const admin = await site.administrator(`pages_admin_${how}`);
    const { who, browser, pages } = await openPages(`pages_${how}`);
    const other = await openPages(`pages_other_${how}`);
    const news = site.watch(who);
    const newWork = site.watchWork();

    await end(how, who, browser, admin);

    for (const [kind, page] of Object.entries(pages)) expect(await canStillPay(page), `${kind} page`).toBe(false);
    for (const [kind, page] of Object.entries(other.pages)) expect(await canStillPay(page), `another member's ${kind} page`).toBe(true);
    expect(paymentStatuses(who)).toEqual({ membership: 'canceled', donation: 'canceled' });
    expect(paymentStatuses(other.who)).toEqual({ membership: 'pending', donation: 'pending' });
    const paymentIds = site.paymentsOf(who).map((p) => p.id);
    const closed = () => news().audit.filter((a) => paymentIds.includes(a.entity_id));
    const actor = how === 'self'
      ? { actor_type: 'member', actor_member_id: who.id }
      : { actor_type: 'admin', actor_member_id: admin.id };
    expect(closed()).toMatchObject([{ action_type: 'payment.canceled', ...actor }, { action_type: 'payment.canceled', ...actor }]);

    // The provider then reports each page expired: the yearly gift closes, and
    // the two already closed are not recorded again.
    for (const page of Object.values(pages)) await site.stripe.reports(page, 'expired');
    expect(site.giftOf(who).status).toBe('canceled');
    expect(paymentStatuses(who)).toEqual({ membership: 'canceled', donation: 'canceled' });
    expect(closed()).toEqual([]);
    expect(newWork(), 'nothing left for anyone to do').toEqual([]);
  });

  // Defect caught: a provider that cannot be reached, or a payment made a moment
  // before, stops the account from ending, or the money taken goes unrecorded.
  it.each(ENDINGS)('still ends the account when the provider does not answer and %s, and records what was paid', async (_what, how) => {
    const admin = await site.administrator(`silent_admin_${how}`);
    const { who, browser, pages } = await openPages(`silent_${how}`);
    const asked = vi.spyOn(site.stripe.stub, 'closeCheckoutSession').mockRejectedValue(new Error('provider unreachable'));
    try {
      await end(how, who, browser, admin);
      expect(asked.mock.calls.map(([id]) => id).sort()).toEqual(Object.values(pages).map((p) => p.sessionId).sort());
    } finally {
      asked.mockRestore();
    }
    expect(how === 'deceased' ? isDeceased(who) === 1 : isDeleted(who)).toBe(true);
    expect(paymentStatuses(who)).toEqual({ membership: 'pending', donation: 'pending' });

    await site.stripe.reports(pages.membership, 'paid');
    await site.stripe.reports(pages.gift, 'paid');
    expect(paymentStatuses(who)).toEqual({ membership: 'succeeded', donation: 'succeeded' });
  });

  // Defect caught: ending the account rewrites payments settled long before it,
  // so a gift that was paid, or a page that had expired, is recorded as closed
  // by whoever ended the account; or a member with years of payments waits while
  // the provider is asked about every page they ever opened.
  it.each(ENDINGS)('leaves payments settled earlier as they were when %s', async (_what, how) => {
    const admin = await site.administrator(`settled_admin_${how}`);
    const who = await site.member(`settled_${how}`);
    const browser = await site.logIn(who);
    await site.stripe.reports(await startGift(browser, { dollars: 25 }), 'paid');
    await site.stripe.reports(await startGift(browser, { dollars: 15 }), 'expired');
    await site.stripe.reports(await startGift(browser, { dollars: 35, yearly: true }), 'expired');
    const records = () => site.paymentsOf(who)
      .map((p) => ({ id: p.id, amount: p.amount_cents, status: p.status }))
      .sort((a, b) => a.amount - b.amount);
    const before = records();
    expect(before).toMatchObject([{ amount: 1500, status: 'canceled' }, { amount: 2500, status: 'succeeded' }]);
    const news = site.watch(who);
    const asked = vi.spyOn(site.stripe.stub, 'closeCheckoutSession');

    try {
      await end(how, who, browser, admin);
      expect(asked.mock.calls, 'pages the provider was asked to close').toEqual([]);
    } finally {
      asked.mockRestore();
    }

    expect(records()).toEqual(before);
    const ids = before.map((p) => p.id);
    expect(news().audit.filter((a) => ids.includes(a.entity_id))).toEqual([]);
  });
});
