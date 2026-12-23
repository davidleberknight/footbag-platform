/**
 * One-time gifts followed whole, and the payment history a member checks them
 * in: a gift with a dedication paid in another currency, the same gift made
 * twice by mistake, and a question about one charge among several. Each case
 * carries the giver from the donate form through the payment, the receipt and
 * their history to what an administrator and the Treasurer then read.
 */
import { describe, it, expect, onTestFinished } from 'vitest';
import { formsOn, theForm, type Browser, type Page } from '../fixtures/formBrowser';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  usePaymentSite, startGift, startUpgrade, pay, tableRows, detailsIn, cancelLinksOn, templatesOf,
  type Checkout, type PaymentRecord,
} from '../fixtures/paymentJourney';

const YEAR_MS = 365 * DAY_MS;
const RECONCILIATION = '/admin/payments/reconciliation';
const TREASURER = 'ifpa-treasurer@footbag.org';

const site = usePaymentSite('7571', { startDaysAgo: 2 * 365 });

/** Where the provider sends a buyer back to once this checkout is paid. */
function returnAddress(checkout: Checkout): string {
  const to = new URL(site.stripe.sessionOf(checkout).successUrl.replace('{CHECKOUT_SESSION_ID}', checkout.sessionId), 'http://site.invalid');
  return to.pathname + to.search;
}

const linksOn = (page: Page): string[] => [...page.html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => m[1]);

/**
 * Has the stand-in provider say its money is real, as it is once IFPA takes
 * payments. The Treasurer's summary counts real money only, and the stand-in
 * otherwise marks every charge as a trial one. Returns the way back.
 */
function takingRealMoney(): () => void {
  const { stub } = site.stripe;
  const open = stub.createCheckoutSession;
  const read = stub.constructWebhookEvent;
  stub.createCheckoutSession = async (opts) => ({ ...await open.call(stub, opts), livemode: true });
  stub.constructWebhookEvent = (body, signature) => ({ ...read.call(stub, body, signature), livemode: true });
  stub.setLoadedCredentialModeForTests('live');
  return () => {
    stub.createCheckoutSession = open;
    stub.constructWebhookEvent = read;
    stub.setLoadedCredentialModeForTests('test');
  };
}

/** Types a reference into the payments page's own search and applies it, with
 *  every other field sent as the page filled it in. */
async function findByReference(admin: Browser, reference: string): Promise<Page> {
  const search = formsOn((await admin.visit('/admin/payments')).html).find((f) => f.fields.some((x) => x.name === 'reference'));
  expect(search, 'the payments page offers a search by reference').toBeDefined();
  const sent = search!.fields.filter((f) => f.on).map((f) => [f.name, f.name === 'reference' ? reference : f.value]);
  return admin.visit(`${search!.action}?${new URLSearchParams(sent)}`);
}

const paymentLinksOn = (page: Page): string[] => linksOn(page).filter((h) => /^\/admin\/payments\/(?!health|reports|reconciliation)[^/?]+$/.test(h));

/** The questions a reconciliation page lists, one block each. */
const issuesOn = (page: Page): string[] =>
  page.html.split(/(?=<div class="card">)/).slice(1).map((part) => part.split(/<p class="mt-6">/)[0]);

/** The reconciliation page under one of the status choices its own form offers. */
async function issuesUnder(admin: Browser, status: RegExp): Promise<Page> {
  const page = await admin.visit(RECONCILIATION);
  const choices = formsOn(page.html).flatMap((f) => f.fields).find((f) => f.name === 'status')?.offered ?? [];
  const choice = choices.find((c) => status.test(c));
  expect(choice, `a status choice like ${status}`).toBeDefined();
  return admin.visit(`${RECONCILIATION}?status=${choice}`);
}

describe('a one-time gift with a dedication, paid in another currency', () => {
  // Defect caught: the giver's purpose is lost, printed in a receipt or sent to
  // the payment provider; the euros taken from the card appear nowhere, so the
  // card statement and the receipt disagree; or a sound foreign payment is
  // raised as a mismatch.
  it('shows the giver both amounts everywhere and carries the note to the administrator and the Treasurer only', async () => {
    onTestFinished(takingRealMoney());
    const giver = await site.member('honored_giver', { is_hof: 1, is_bap: 1 });
    const silent = await site.member('silent_giver');
    const admin = await site.administrator('gift_admin');
    const news = site.watch(giver);
    const raised = site.watchWork();
    const browser = await site.logIn(giver);
    news();

    const donate = theForm(await browser.visit('/donate'), '/donate');
    expect(donate.fields.filter((f) => f.name === 'note').map((f) => f.value), 'the note starts empty').toEqual(['']);
    expect(donate.fields.filter((f) => f.name === 'recurring').map((f) => f.value).sort()).toEqual(['no', 'yes']);

    // Gives: on file and unpaid, with the note kept from the provider.
    const note = 'In memory of Zoltan Quill';
    const gift = await startGift(browser, { dollars: 25, note });
    const [opened, ...others] = site.paymentsOf(giver);
    expect(others).toEqual([]);
    expect(opened).toMatchObject({
      payment_type: 'donation', status: 'pending', amount_cents: 2500, currency: 'USD', donation_note: note,
      charged_amount: null, charged_currency: null, recurring_subscription_id: null,
    });
    const asked = site.stripe.sessionOf(gift);
    expect(asked).toMatchObject({ paymentType: 'donation', amountCents: 2500, currency: 'USD' });
    expect(JSON.stringify(asked), 'a one-time gift\'s note is not sent to the provider').not.toContain('Zoltan');
    expect(news().mail).toEqual([]);

    // Pays in euros: the price stays in dollars and the charge is kept beside it.
    await site.stripe.reports(gift, 'paid', { presentment: { amount: 2317, currency: 'eur' } });
    const [paid] = site.paymentsOf(giver);
    expect(paid).toMatchObject({
      id: opened.id, status: 'succeeded', amount_cents: 2500, currency: 'USD',
      charged_amount: 2317, charged_currency: 'EUR', donation_note: note,
    });
    const settled = news();
    const audited = settled.audit.filter((a) => a.entity_id === paid.id && a.metadata_json.includes('2317'));
    expect(audited, 'the settlement is audited once with the amount charged').toHaveLength(1);
    expect(audited[0].actor_type).toBe('system');
    for (const fact of [paid.stripe_payment_intent_id!, '2500', 'USD', 'EUR']) expect(audited[0].metadata_json).toContain(fact);

    const bothAmounts = (where: string, shown: string) => {
      expect(shown, `${where} shows the price`).toMatch(/\$25\.00|25\.00 USD/);
      expect(shown, `${where} shows the amount charged`).toContain('23.17');
      expect(shown, `${where} names the currency charged`).toMatch(/EUR|€/);
    };
    const confirmation = await browser.visit(returnAddress(gift));
    expect([confirmation.status, confirmation.path]).toEqual([200, '/payments/success']);
    bothAmounts('the confirmation', confirmation.html);
    expect(confirmation.html).toContain(paid.id);

    expect(settled.mail.map((m) => m.recipient_email ?? m.recipient_member_id)).toHaveLength(1);
    expect(templatesOf(settled.mail)).toEqual(['payment_receipt_succeeded_donation']);
    const receipt = settled.mail[0].body_text!;
    bothAmounts('the receipt', receipt);
    expect(receipt).toContain(paid.id);
    expect(receipt).toContain(String(new Date().getUTCFullYear()));
    expect(`${settled.mail[0].subject} ${receipt}`, 'the note is in no acknowledgement').not.toContain('Zoltan');

    const history = await site.history(browser, giver);
    const rows = tableRows(history, 'Payments');
    expect(rows).toMatchObject([{ Note: note, Reference: paid.id }]);
    bothAmounts('the history', rows[0].Amount);
    expect(rows[0].Item, 'the note stays out of the description').not.toContain('Zoltan');
    expect(cancelLinksOn(history), 'a one-time gift has nothing to cancel').toEqual([]);

    // A gift with no note, so the Treasurer's list has something to leave out.
    const other = await site.logIn(silent);
    await pay(other, await startGift(other, { dollars: 35 }));
    expect(site.paymentsOf(silent)).toMatchObject([{ status: 'succeeded', donation_note: null }]);

    // The administrator reads the note and both amounts, and can edit neither.
    let office = await site.logIn(admin);
    const record = await office.visit(`/admin/payments/${paid.id}`);
    expect(record.status).toBe(200);
    expect(record.html).toContain(note);
    bothAmounts('the administrator\'s record', detailsIn(record, 'Payment details').Amount);
    const writable = formsOn(record.html).filter((f) => f.action.startsWith('/admin/payments') || f.fields.some((x) => x.value.includes('Zoltan')));
    expect(writable, 'no form on the record changes the payment').toEqual([]);

    // That night's comparison with the provider finds nothing wrong.
    site.letPass(DAY_MS);
    await site.runJob('SYS_Reconcile_Payments_Nightly');
    office = await site.logIn(admin);
    expect(issuesOn(await issuesUnder(office, /all/i))).toEqual([]);
    expect(raised()).toEqual([]);

    // The Treasurer's next summary lists the gift that carries a note.
    await site.deliverMail();
    await site.runJob('SYS_Reconciliation_Digest');
    const summaries = (await site.deliverMail()).filter((m) => m.to === TREASURER);
    expect(summaries).toHaveLength(1);
    const line = summaries[0].bodyText.split('\n').find((part) => part.includes(note));
    expect(line, 'the summary lists the note').toBeDefined();
    for (const fact of [giver.name, '25.00', 'USD', new Date(Date.now() - DAY_MS).toISOString().slice(0, 10)]) {
      expect(line, 'beside the giver, the amount and the date').toContain(fact);
    }
    expect(summaries[0].bodyText, 'a gift with no note is not listed').not.toContain(silent.name);
  });
});

describe('the same gift made twice within minutes', () => {
  // Defect caught: a mistaken second charge is never put in front of anyone,
  // is reversed on a guess, or stays on the list after it was answered.
  it('raises one question naming both charges, and leaves them as they are once it is answered', async () => {
    const giver = await site.member('double_giver');
    const admin = await site.administrator('double_admin');
    const browser = await site.logIn(giver);
    const news = site.watch(giver);

    const give = async (dollars: number): Promise<PaymentRecord> => {
      await pay(browser, await startGift(browser, { dollars }));
      const { payments, mail } = news();
      expect(payments).toMatchObject([{ status: 'succeeded', amount_cents: dollars * 100 }]);
      expect(templatesOf(mail)).toEqual(['payment_receipt_succeeded_donation']);
      expect(mail[0].body_text).toContain(payments[0].id);
      return payments[0];
    };
    const first = await give(50);
    site.letPass(3 * MINUTE_MS);
    const second = await give(50);
    site.letPass(MINUTE_MS);
    const different = await give(30);

    const rows = tableRows(await site.history(browser, giver), 'Payments');
    expect(rows.map((r) => r.Reference), 'each charge has its own reference').toEqual([different.id, second.id, first.id]);
    expect(rows.map((r) => r.Amount.match(/[\d.]+/)?.[0])).toEqual(['30.00', '50.00', '50.00']);

    site.letPass(DAY_MS);
    await site.runJob('SYS_Reconcile_Payments_Nightly');
    const office = await site.logIn(admin);
    const about = (page: Page) => issuesOn(page)
      .filter((block) => [first, second, different].some((p) => block.includes(p.id)));
    const open = await office.visit(RECONCILIATION);
    const questions = about(open);
    expect(questions, 'one question for the pair').toHaveLength(1);
    expect(questions[0]).toContain(first.id);
    expect(questions[0]).toContain(second.id);
    expect(questions[0], 'a different amount is no part of it').not.toContain(different.id);

    // The administrator asks the giver, then closes the question with a note.
    const answer = formsOn(questions[0]);
    expect(answer).toHaveLength(1);
    const concluded = 'The giver meant both gifts.';
    await office.submit({ ...answer[0], from: open.referer }, { notes: concluded });
    expect(about(await office.visit(RECONCILIATION)), 'it leaves the outstanding list').toEqual([]);
    const answered = about(await issuesUnder(office, /^resolved$/i));
    expect(answered).toHaveLength(1);
    for (const fact of [concluded, admin.slug, new Date().toISOString().slice(0, 10)]) expect(answered[0]).toContain(fact);
    expect(formsOn(answered[0]), 'an answered question is not answered again').toEqual([]);

    // No charge moved, and the giver is sent nothing and reads what they read before.
    const facts = (p: PaymentRecord) => [p.id, p.status, p.amount_cents];
    expect(site.paymentsOf(giver).map(facts).sort()).toEqual([first, second, different].map(facts).sort());
    expect(news()).toMatchObject({ payments: [], mail: [] });
    const later = await site.logIn(giver);
    expect(tableRows(await site.history(later, giver), 'Payments')).toEqual(rows);
  });
});

describe('a question about one payment among several', () => {
  // Defect caught: a member cannot tell which charge is which, is offered a way
  // to change a record, finds no way to ask, or quotes a reference that the
  // administrator's search does not find.
  it('lists every charge apart and newest first, and its reference finds that payment and no other', async () => {
    const member = await site.member('asking_member');
    const admin = await site.administrator('asked_admin');
    let browser = await site.logIn(member);
    const news = site.watch(member);
    const booked = (): PaymentRecord => {
      const { payments } = news();
      expect(payments).toHaveLength(1);
      return payments[0];
    };

    await pay(browser, await startUpgrade(browser, member, 'tier1'));
    const membership = booked();
    site.letPass(DAY_MS);
    browser = await site.logIn(member);
    const yearly = await startGift(browser, { dollars: 20, yearly: true });
    await pay(browser, yearly);
    await site.stripe.charges(yearly, { first: true });
    const setUp = booked();
    site.letPass(DAY_MS);
    browser = await site.logIn(member);
    await pay(browser, await startGift(browser, { dollars: 20 }));
    const once = booked();
    site.letPass(YEAR_MS - DAY_MS);
    await site.stripe.charges(yearly);
    const renewal = booked();

    browser = await site.logIn(member);
    const history = await site.history(browser, member);
    const rows = tableRows(history, 'Payments');
    expect(rows.map((r) => r.Reference), 'newest first').toEqual([renewal.id, once.id, setUp.id, membership.id]);
    for (const row of rows) {
      for (const column of ['Date', 'Type', 'Item', 'Amount', 'Status', 'Reference']) {
        expect(row[column], `${row.Reference} has its ${column}`).toBeTruthy();
      }
    }
    const [renewed, given, begun, joined] = rows;
    for (const gift of [renewed, given, begun]) expect(gift.Amount).toContain('20.00');
    expect(new Set([renewed.Item, given.Item, begun.Item]).size, 'renewal, single gift and set-up read apart').toBe(3);
    expect(given.Type).toBe(renewed.Type);
    expect(joined.Type, 'a membership is not a donation').not.toBe(given.Type);

    // Nothing on the page edits a payment; the yearly gift can be cancelled.
    expect(formsOn(history.html).filter((f) => f.action.includes('/payments')), 'no form edits a payment').toEqual([]);
    expect(cancelLinksOn(history)).toHaveLength(1);

    // From the history the member reaches the form that asks an administrator.
    const profileHref = `/members/${member.slug}`;
    const askHref = `${profileHref}/contact-admin`;
    expect(linksOn(history)).toContain(profileHref);
    expect(linksOn(await browser.visit(profileHref))).toContain(askHref);
    const ask = theForm(await browser.visit(askHref), askHref);
    expect(ask.fields.map((f) => f.name)).toContain('message');

    // The administrator searches for the reference exactly as the member reads it.
    const office = await site.logIn(admin);
    const everything = paymentLinksOn(await office.visit('/admin/payments?from=2000-01-01'));
    for (const row of rows) expect(everything, 'the whole list holds all four').toContain(`/admin/payments/${row.Reference}`);
    const record = await office.visit(`/admin/payments/${renewed.Reference}`);
    expect(detailsIn(record, 'Payment details')).toMatchObject({ Amount: expect.stringContaining('20.00'), Member: member.slug });
    // Today's charge and those of a year ago: a member asks about an old one too.
    for (const row of rows) {
      const found = await findByReference(office, row.Reference);
      expect(paymentLinksOn(found), `${row.Item} of ${row.Date} is found alone`).toEqual([`/admin/payments/${row.Reference}`]);
    }
  });
});
