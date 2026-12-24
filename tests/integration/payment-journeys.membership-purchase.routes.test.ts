/**
 * Buying a membership tier, followed whole for the person who buys it: from what
 * their profile offers, through the checkout, to what they hold, can open, are
 * mailed and find in their payment history afterwards, and what other people
 * then see. The buyers start where real ones do: holding Active Player status,
 * having let it lapse, with a card that is declined, while payments are being
 * paused, and signed out with no account at all.
 */
import { describe, it, expect } from 'vitest';
import { MINUTE_MS, HOUR_MS, isoDaysAgo, isoDaysFromNow } from '../fixtures/clock';
import { insertActivePlayerGrant, insertSystemConfig } from '../fixtures/factories';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import {
  usePaymentSite, startUpgrade, pay, beDeclined, tableRows, waitingItems, templatesOf,
  type News, type Person,
} from '../fixtures/paymentJourney';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const site = usePaymentSite('7575', { startDaysAgo: 3 });

// What a buyer is told they can now do, word for word as the maintainer ruled it.
const TIER_1_MESSAGE = 'You can now share photos and videos, create a club, and create free events on footbag.org.';
const TIER_2_MESSAGE = 'You can now access organizer features, including applying for event sanctioning, vouching for '
  + 'Active Players, sending community announcements to announce@footbag.org, and accessing organizer-only areas of footbag.org.';

const TIER_0 = 'Tier 0 Registered Member';
const TIER_1 = 'Tier 1 IFPA Member';
const TIER_2 = 'Tier 2 IFPA Organizer Member';
const BOTH_TIERS = { tier1: '$10', tier2: '$50' };

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The membership block of a member's own profile: the tier shown, any Active
 *  Player badge, and the price beside each upgrade offered. */
function membershipOn(page: Page) {
  expect(page.status).toBe(200);
  const block = page.html.split(/(?=<div class="profile-section")/).find((b) => b.includes('id="membership"')) ?? '';
  const badges = [...block.matchAll(/<span class="badge ([\w-]+)">([\s\S]*?)<\/span>/g)]
    .map(([, kind, body]) => ({ kind, text: plain(body) }));
  const offers = [...block.matchAll(/<form\b[^>]*purchase-tier"[\s\S]*?<\/form>/g)].map(([form]) => [
    form.match(/name="tier" value="(\w+)"/)?.[1], form.match(/\$[\d.]+/)?.[0],
  ]);
  return {
    tier: badges.filter((b) => b.kind === 'badge-tier').map((b) => b.text).join(),
    activePlayer: badges.find((b) => b.kind !== 'badge-tier')?.text ?? null,
    offers: Object.fromEntries(offers) as Record<string, string>,
    text: plain(block),
  };
}

const profileMembership = async (browser: Browser, who: Person) => membershipOn(await site.profile(browser, who));

/** The payment history's own lines, newest first. */
const historyOf = async (browser: Browser, who: Person) => tableRows(await site.history(browser, who), 'Payments');

const receipts = (news: News) => templatesOf(news.mail).filter((t) => t.startsWith('payment_receipt_'));

/** Who the audit log says did each of these things, and what it recorded. */
const auditOf = (news: News, action: string) => news.audit.filter((a) => a.action_type === action).map((a) => ({
  by: a.actor_type, who: a.actor_member_id, about: a.entity_id,
  detail: JSON.parse(a.metadata_json) as Record<string, unknown>,
}));

function makeActivePlayer(who: Person, expiresAt: string): void {
  insertActivePlayerGrant(site.db, {
    member_id: who.id, new_active_player_expires_at: expiresAt, created_at: isoDaysAgo(700),
  });
}

/** Buy a tier from the profile and read the confirmation. */
async function buy(browser: Browser, who: Person, tier: 'tier1' | 'tier2', opts?: { tryAgain: boolean }) {
  const checkout = await startUpgrade(browser, who, tier, opts);
  expect(site.stripe.sessionOf(checkout)).toMatchObject({
    paymentType: 'membership', amountCents: tier === 'tier1' ? 1000 : 5000, currency: 'USD',
  });
  const page = await pay(browser, checkout);
  expect([page.status, page.path]).toEqual([200, '/payments/success']);
  return page;
}

/** One settled purchase as the records hold it: a single payment and receipt,
 *  the grant in the buyer's name, and the payment's own entry in the system's. */
function expectOnePurchase(news: News, who: Person, o: { tier: 'tier1' | 'tier2'; from: string; cents: number }) {
  expect(news.payments).toMatchObject([{
    payment_type: 'membership', status: 'succeeded', amount_cents: o.cents, currency: 'USD', purchased_tier_status: o.tier,
  }]);
  const payment = news.payments[0];
  expect(receipts(news)).toEqual([`payment_receipt_succeeded_${o.tier}`]);
  const receipt = news.mail.find((m) => m.template_key.startsWith('payment_receipt_'))!;
  expect(receipt.recipient_email).toBe(who.email);
  for (const told of [`$${o.cents / 100}.00`, payment.id]) expect(receipt.body_text).toContain(told);
  expect(auditOf(news, 'tier.purchase_grant')).toMatchObject([
    { by: 'member', who: who.id, about: who.id, detail: { from: o.from, to: o.tier, payment_id: payment.id } },
  ]);
  expect(auditOf(news, 'payment.succeeded')).toMatchObject([
    { by: 'system', who: null, about: payment.id, detail: { amount_cents: o.cents, currency: 'USD' } },
  ]);
  return payment;
}

const rosterPage = (browser: Browser) => browser.visit('/ifpa/roster');
const onRoster = async (browser: Browser, who: Person) => {
  const page = await rosterPage(browser);
  expect(page.status).toBe(200);
  return tableRows(page, 'Roster Members').filter((r) => r.Name === who.name).length;
};

/** A page with the club form on it, or a refusal. */
async function clubForm(browser: Browser) {
  const page = await browser.visit('/clubs/create');
  return { status: page.status, forms: formsOn(page.html).filter((f) => f.action === '/clubs/create').length };
}

describe('an Active Player who buys a membership', () => {
  // Defect caught: a buyer pays and the profile still shows Tier 0, loses the
  // Active Player status with nothing in its place, is offered a tier they hold,
  // or the tier they paid for is shown to somebody with no account.
  it('becomes a lifetime Tier 1 member and later Tier 2', async () => {
    const buyer = await site.member('stepwise_buyer');
    const other = await site.member('stepwise_onlooker');
    const expiresAt = isoDaysFromNow(200);
    makeActivePlayer(buyer, expiresAt);
    const browser = await site.logIn(buyer);
    const news = site.watch(buyer);

    const before = await profileMembership(browser, buyer);
    expect(before).toMatchObject({ tier: TIER_0, offers: BOTH_TIERS });
    expect(before.activePlayer).toContain(String(new Date(expiresAt).getUTCFullYear()));
    expect(before.activePlayer).toMatch(new RegExp(`\\b0?${new Date(expiresAt).getUTCDate()}\\b`));

    const bought = await buy(browser, buyer, 'tier1');
    expect(plain(bought.html)).toContain(TIER_1_MESSAGE);
    const first = news();
    const tier1 = expectOnePurchase(first, buyer, { tier: 'tier1', from: 'tier0', cents: 1000 });
    expect(auditOf(first, 'active_player.end')).toMatchObject([
      { by: 'member', who: buyer.id, about: buyer.id, detail: { ended_expires_at: expiresAt } },
    ]);

    const asTier1 = await profileMembership(browser, buyer);
    expect(asTier1).toMatchObject({ tier: TIER_1, activePlayer: null });
    expect(asTier1.offers, 'only Tier 2 is left').toEqual({ tier2: '$50' });
    const oneLine = await historyOf(browser, buyer);
    expect(oneLine).toMatchObject([{ Reference: tier1.id }]);
    expect(await clubForm(browser)).toEqual({ status: 200, forms: 1 });

    site.letPass(HOUR_MS);
    const upgraded = await buy(browser, buyer, 'tier2');
    expect(plain(upgraded.html)).toContain(TIER_2_MESSAGE);
    const second = news();
    const tier2 = expectOnePurchase(second, buyer, { tier: 'tier2', from: 'tier1', cents: 5000 });
    expect(auditOf(second, 'active_player.end'), 'nothing left to end').toEqual([]);
    expect(await profileMembership(browser, buyer)).toMatchObject({ tier: TIER_2, activePlayer: null, offers: {} });

    const lines = await historyOf(browser, buyer);
    expect(lines.map((r) => r.Reference), 'newest first').toEqual([tier2.id, tier1.id]);
    expect(lines[0].Item).toBe(`Membership: ${TIER_2}`);

    const seenByMember = await site.profile(await site.logIn(other), buyer);
    expect(seenByMember.status).toBe(200);
    expect(seenByMember.html).toMatch(new RegExp(`badge-tier">\\s*${TIER_2}`));
    const seenByVisitor = await site.profile(new Browser(site.app), buyer);
    expect(seenByVisitor.html).not.toContain('badge-tier');
    expect(seenByVisitor.html).not.toContain(TIER_2);
  });

  // Defect caught: a member pays the higher price and is still refused the
  // organizer pages, or is left holding Active Player beside a lifetime tier.
  it('goes straight to Tier 2 and is let into an organizer page that refused them', async () => {
    const buyer = await site.member('direct_organizer');
    const expiresAt = isoDaysFromNow(300);
    makeActivePlayer(buyer, expiresAt);
    const browser = await site.logIn(buyer);
    const news = site.watch(buyer);
    expect((await profileMembership(browser, buyer)).offers).toEqual(BOTH_TIERS);
    const refused = await rosterPage(browser);
    expect([refused.status, tableRows(refused, 'Roster Members')]).toEqual([403, []]);

    const bought = await buy(browser, buyer, 'tier2');
    expect(plain(bought.html)).toContain(TIER_2_MESSAGE);
    const after = news();
    const payment = expectOnePurchase(after, buyer, { tier: 'tier2', from: 'tier0', cents: 5000 });
    expect(auditOf(after, 'active_player.end')).toMatchObject([
      { by: 'member', who: buyer.id, about: buyer.id, detail: { ended_expires_at: expiresAt } },
    ]);

    // Tier 2 is for life: no Active Player badge, and with it no expiry date.
    expect(await profileMembership(browser, buyer)).toMatchObject({ tier: TIER_2, activePlayer: null, offers: {} });
    expect(await historyOf(browser, buyer))
      .toMatchObject([{ Reference: payment.id, Item: `Membership: ${TIER_2}` }]);
    expect(await onRoster(browser, buyer), 'the roster opens, with the buyer on it').toBe(1);
  });
});

describe('a member whose Active Player status ran out', () => {
  // Defect caught: a lapsed member pays for Tier 1 and is still told they have
  // lapsed, still refused what Tier 1 gives, or still missing from the roster.
  it('buys Tier 1 and gets everything the lapse took away', async () => {
    const lapsed = await site.member('lapsed_player');
    const admin = await site.administrator('lapse_roster_reader');
    const expiredAt = isoDaysAgo(1);
    makeActivePlayer(lapsed, expiredAt);
    const news = site.watch(lapsed);

    await site.runJob('SYS_Check_Active_Player_Expiry');
    const ended = news();
    expect(templatesOf(ended.mail)).toEqual(['active_player_expiry_day_of']);
    expect(ended.mail[0].recipient_email).toBe(lapsed.email);
    expect(auditOf(ended, 'active_player.expire')).toMatchObject([
      { about: lapsed.id, detail: { reason_code: 'active_player_expired', previous_expires_at: expiredAt } },
    ]);

    const browser = await site.logIn(lapsed);
    const adminBrowser = await site.logIn(admin);
    const profile = await site.profile(browser, lapsed);
    const waiting = waitingItems(profile);
    expect(waiting).toMatchObject([{ urgent: true, forms: [] }]);
    expect([...waiting[0].links].sort()).toEqual(['#membership', '/events']);
    const lapsedBlock = membershipOn(profile);
    expect(lapsedBlock).toMatchObject({ tier: TIER_0, offers: BOTH_TIERS });
    expect(lapsedBlock.activePlayer).toMatch(/expired/i);
    expect(lapsedBlock.text).toMatch(/Tier 1 .*Official IFPA Roster .*have ended/);
    expect(await clubForm(browser)).toEqual({ status: 403, forms: 0 });
    expect(await onRoster(adminBrowser, lapsed)).toBe(0);

    await buy(browser, lapsed, 'tier1');
    expectOnePurchase(news(), lapsed, { tier: 'tier1', from: 'tier0', cents: 1000 });
    const after = await site.profile(browser, lapsed);
    expect(waitingItems(after)).toEqual([]);
    expect(membershipOn(after)).toMatchObject({ tier: TIER_1, activePlayer: null });
    expect(membershipOn(after).text).not.toMatch(/have ended/);
    expect(await clubForm(browser)).toEqual({ status: 200, forms: 1 });
    expect(await onRoster(adminBrowser, lapsed)).toBe(1);
  });
});

describe('a buyer whose card is declined', () => {
  // Defect caught: a buyer who tries a second card in the same checkout is
  // charged twice, or is charged once and left on Tier 0.
  it('pays with a second card in the same checkout, once', async () => {
    const buyer = await site.member('second_card_buyer');
    const browser = await site.logIn(buyer);
    const news = site.watch(buyer);

    const checkout = await startUpgrade(browser, buyer, 'tier1');
    expect((await beDeclined(browser, checkout)).status).toBe(200);
    const declined = news();
    expect(templatesOf(declined.mail)).toEqual(['payment_receipt_failed_membership']);
    expect(declined.payments).toMatchObject([{ status: 'pending', stripe_checkout_session_id: checkout.sessionId }]);
    expect(auditOf(declined, 'payment.attempt_declined')).toMatchObject([{ about: declined.payments[0].id }]);
    const between = await site.profile(browser, buyer);
    expect(membershipOn(between).tier).toBe(TIER_0);
    expect(waitingItems(between), 'no nagging while the checkout is open').toEqual([]);

    // Still on the provider's page: it reports the second card's payment, then
    // sends the buyer's browser to the address the site gave it for success.
    site.letPass(MINUTE_MS);
    await site.stripe.reports(checkout, 'paid');
    const success = new URL(site.stripe.sessionOf(checkout).successUrl.replace('{CHECKOUT_SESSION_ID}', checkout.sessionId));
    const paid = await browser.visit(success.pathname + success.search);
    expect([paid.status, paid.path]).toEqual([200, '/payments/success']);
    expect(plain(paid.html)).toContain(TIER_1_MESSAGE);
    const settled = news();
    expect(settled.payments, 'no second payment').toEqual([]);
    expect(templatesOf(settled.mail)).toEqual(['payment_receipt_succeeded_tier1']);
    expect(site.paymentsOf(buyer)).toMatchObject([{ id: declined.payments[0].id, status: 'succeeded' }]);
    expect(auditOf(settled, 'tier.purchase_grant')).toHaveLength(1);

    const after = await site.profile(browser, buyer);
    expect(membershipOn(after).tier).toBe(TIER_1);
    expect(waitingItems(after)).toEqual([]);
    expect(await historyOf(browser, buyer)).toMatchObject([{ Reference: declined.payments[0].id }]);
  });

  // Defect caught: a member whose card was declined believes they are a member,
  // or cannot find the way back to a purchase they never finished.
  it('gives up, is offered the purchase again on their profile, and completes it', async () => {
    const buyer = await site.member('returning_buyer');
    const browser = await site.logIn(buyer);
    const news = site.watch(buyer);

    const checkout = await startUpgrade(browser, buyer, 'tier1');
    const refused = await beDeclined(browser, checkout);
    expect([refused.status, refused.path]).toEqual([200, '/payments/cancel']);
    expect(plain(refused.html)).not.toContain(TIER_1_MESSAGE);
    expect(plain(refused.html)).toMatch(/not (been )?completed/i);
    expect(formsOn(refused.html).filter((f) => f.action === `/members/${buyer.slug}/purchase-tier`)).toHaveLength(1);
    const attempt = news();
    expect(templatesOf(attempt.mail)).toEqual(['payment_receipt_failed_membership']);
    const abandoned = attempt.payments[0];

    site.letPass(2 * HOUR_MS);
    await site.stripe.reports(checkout, 'expired');
    const closed = news();
    expect(closed.mail).toEqual([]);
    expect(auditOf(closed, 'payment.canceled')).toMatchObject([{ about: abandoned.id }]);
    expect(site.paymentsOf(buyer)).toMatchObject([{ id: abandoned.id, status: 'canceled' }]);

    const back = await site.profile(browser, buyer);
    expect(membershipOn(back)).toMatchObject({ tier: TIER_0, offers: BOTH_TIERS });
    expect(waitingItems(back)).toMatchObject([{ links: [], forms: [`/members/${buyer.slug}/purchase-tier`] }]);

    await buy(browser, buyer, 'tier1', { tryAgain: true });
    const payment = expectOnePurchase(news(), buyer, { tier: 'tier1', from: 'tier0', cents: 1000 });
    const after = await site.profile(browser, buyer);
    expect(waitingItems(after), 'nothing left to finish').toEqual([]);
    expect(membershipOn(after).tier).toBe(TIER_1);
    const lines = await historyOf(browser, buyer);
    expect(lines.map((r) => r.Reference), 'newest first').toEqual([payment.id, abandoned.id]);
    expect(lines[0].Status, 'paid and unpaid read differently').not.toBe(lines[1].Status);
  });
});

describe('a purchase during an incident', () => {
  // Defect caught: a member's money is taken while payments are paused and they
  // get nothing for it, or a new buyer is sent to pay during the pause.
  it('still grants what was already being paid for, and refuses new buyers until the pause is lifted', async () => {
    const early = await site.member('paying_as_it_paused');
    const late = await site.member('arrives_in_the_pause');
    const earlyBrowser = await site.logIn(early);
    const lateBrowser = await site.logIn(late);
    const earlyNews = site.watch(early);
    const lateNews = site.watch(late);

    const checkout = await startUpgrade(earlyBrowser, early, 'tier1');
    // The pause script's own write: a new value for the switch, never an edit.
    insertSystemConfig(site.db, { config_key: 'payments_paused', value_json: '1' });
    const paid = await pay(earlyBrowser, checkout);
    expect(plain(paid.html)).toContain(TIER_1_MESSAGE);
    const payment = expectOnePurchase(earlyNews(), early, { tier: 'tier1', from: 'tier0', cents: 1000 });
    expect((await profileMembership(earlyBrowser, early)).tier).toBe(TIER_1);
    expect(await historyOf(earlyBrowser, early)).toMatchObject([{ Reference: payment.id }]);

    const sessionsBefore = site.stripe.stub.sessions.size;
    const offer = theForm(await site.profile(lateBrowser, late), `/members/${late.slug}/purchase-tier`, { tier: 'tier1' });
    const refused = await lateBrowser.submit(offer);
    expect(refused.status).toBe(503);
    expect(refused.path).not.toContain('/checkout/');
    expect(site.stripe.stub.sessions.size, 'no checkout is opened').toBe(sessionsBefore);
    expect(lateNews()).toEqual({ mail: [], payments: [], audit: [] });

    site.letPass(MINUTE_MS);
    insertSystemConfig(site.db, { config_key: 'payments_paused', value_json: '0' });
    await buy(lateBrowser, late, 'tier1');
    expectOnePurchase(lateNews(), late, { tier: 'tier1', from: 'tier0', cents: 1000 });
    expect((await profileMembership(lateBrowser, late)).tier).toBe(TIER_1);
  });
});

describe('a visitor who wants to support IFPA', () => {
  // Defect caught: a newcomer reaches a payment page before they are a member,
  // or finishes joining and cannot buy.
  it('is sent to log in, joins, and only then buys Tier 1', async () => {
    const email = 'new-supporter@example.com';
    const password = 'a long pass phrase';
    const browser = new Browser(site.app);
    expect((await browser.visit('/donate')).path).toBe('/login');

    const { getStubSesAdapterForTests } = await import('../../src/adapters/sesAdapter');
    const registered = await browser.submit(theForm(await browser.visit('/register'), '/register'), {
      givenNames: 'Nadia', familyName: 'Supporter', email, password, confirmPassword: password, bylaws_agreed: '1',
    });
    expect([registered.path, browser.hasSession()]).toEqual(['/register/check-email', false]);
    await site.deliverMail();
    const links = getStubSesAdapterForTests()!.sentMessages.filter((m) => m.to === email)
      .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^\s/]+(\/verify\?t=[\w-]+)/g)].map((x) => x[1]));
    expect(links, 'one verification link').toHaveLength(1);

    const { id, slug } = theOnlyRow<{ id: string; slug: string }>(
      site.db, rowPin('members', 'login_email_normalized = ?', [email]),
    );
    const newcomer: Person = { id, slug, name: 'Nadia Supporter', email, password };
    const news = site.watch(newcomer);

    // Verified and signed in, but the payment pages lead back to the next step
    // until each one is answered.
    const DETAILS = '/register/wizard/personal_details';
    const CLAIM = '/register/wizard/legacy_claim';
    const CLUBS = '/register/wizard/club_affiliations';
    let step = await browser.visit(links[0]);
    expect([step.path, browser.hasSession()]).toEqual([DETAILS, true]);
    const leadsTo = async () => [
      (await browser.visit('/donate')).path,
      (await browser.visit(`/members/${slug}/payments`)).path,
    ];
    expect(await leadsTo()).toEqual([DETAILS, DETAILS]);
    step = await browser.submit(theForm(step, `${DETAILS}/submit`), {
      city: 'Oulu', country: 'Finland', birthDay: '4', birthMonth: '5', birthYear: '1990',
    });
    expect([step.path, ...await leadsTo()]).toEqual([CLAIM, CLAIM, CLAIM]);
    step = await browser.submit(theForm(step, `${CLAIM}/continue-without-linking`), { no_link_answer: 'never_had_one' });
    expect(await leadsTo()).toEqual([CLUBS, CLUBS]);
    await browser.submit(theForm(await browser.visit(CLUBS), `${CLUBS}/none`));
    expect(await leadsTo(), 'a member now').toEqual(['/donate', `/members/${slug}/payments`]);

    expect(await profileMembership(browser, newcomer)).toMatchObject({ tier: TIER_0, offers: BOTH_TIERS });
    expect(await historyOf(browser, newcomer)).toEqual([]);
    news();
    const bought = await buy(browser, newcomer, 'tier1');
    expect(plain(bought.html)).toContain(TIER_1_MESSAGE);
    const payment = expectOnePurchase(news(), newcomer, { tier: 'tier1', from: 'tier0', cents: 1000 });
    expect((await profileMembership(browser, newcomer)).tier).toBe(TIER_1);
    expect(await historyOf(browser, newcomer)).toMatchObject([{ Reference: payment.id }]);
  });
});
