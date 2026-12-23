/**
 * The site, the people and the payment provider a whole payment journey needs:
 * a member logs in on the login page, gives or upgrades through the forms the
 * pages render, pays on the stand-in checkout, and later hears from the provider
 * over the signed webhook, while the case reads the pages, the mail queued, the
 * rows saved and the administrators' queue.
 *
 * Use it for a journey that crosses the donate, upgrade or cancel form and what
 * the provider reports afterwards. A test of one webhook rule in isolation seeds
 * its rows and calls the service instead.
 *
 * Everything a person does goes through `Browser`; everything the provider does
 * later goes through `site.stripe`, which posts to the real webhook route. The
 * database is read to check what was saved, never written to move a journey on.
 *
 * Every event posted is held to the captured provider events: a field the
 * captured event of that type does not carry fails the send, so a journey cannot
 * pass on a payload the provider would never produce.
 *
 * Usage, at the top level of the suite, before anything from src is imported:
 *   const site = usePaymentSite('7561', { startDaysAgo: 3 * 365 });
 *
 *   const giver = await site.member('yearly_giver');
 *   const browser = await site.logIn(giver);
 *   const news = site.watch(giver);
 *   const gift = await startGift(browser, { dollars: 40, yearly: true, note: 'Worlds' });
 *   await pay(browser, gift);
 *   await site.stripe.charges(gift, { first: true });
 *   expect(templatesOf(news().mail)).toEqual([...]);
 *
 * Only the clock the application reads is faked, and `letPass` moves it.
 * SQLite's own clock stays real, so a suite that lets years pass starts in the
 * past (`startDaysAgo`) and ends near today. Log in again after a long wait: a
 * session does not outlive it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import type { StubPaymentAdapter, StubAccountEventKind, StubAccountEventOpts, StubCheckoutEventOpts,
  StubRefundEventOpts, StubSubscriptionEventOpts } from '../../src/adapters/paymentAdapter';
import request from './supertestWithOrigin';
import { Browser, decode, theForm, type Page } from './formBrowser';
import { insertMailingListSubscription, insertMember, insertMemberTierGrant } from './factories';
import { hashTestPassword } from './hashTestPassword';
import { DAY_MS } from './clock';
import { rowPin, rowsAddedSince, snapshotIds, theOnlyRow, type RowPin } from './rowPinning';
import { GOLDEN_PAYLOADS } from './stripeGoldenPayloads';
import { cleanupTestDb, createTestDb, importApp, setTestEnv } from './testDb';

type App = ReturnType<Awaited<ReturnType<typeof importApp>>>;
type MemberOverrides = NonNullable<Parameters<typeof insertMember>[1]>;

export interface Person { id: string; slug: string; name: string; email: string; password: string }
/** A checkout a person was sent to, and the page it opened on. */
export interface Checkout { sessionId: string; page: Page }
/** One yearly charge as the provider names it; the intent is what a refund carries. */
export interface Charge { invoiceId: string; paymentIntentId: string }
export interface SignedEvent { rawBody: string; signature: string }

export interface MailRow {
  id: string; template_key: string; subject: string; body_text: string | null; status: string;
  last_error: string | null; recipient_email: string | null; recipient_member_id: string | null;
}
export interface PaymentRecord {
  id: string; member_id: string | null; payment_type: string; amount_cents: number; currency: string;
  charged_amount: number | null; charged_currency: string | null; status: string;
  purchased_tier_status: string | null; donation_note: string | null; recurring_subscription_id: string | null;
  stripe_payment_intent_id: string | null; stripe_checkout_session_id: string | null; stripe_invoice_id: string | null;
}
export interface GiftRecord {
  id: string; member_id: string; status: string; amount_cents: number; currency: string; billing_interval: string;
  donation_note: string | null; failure_count: number; is_cancel_at_period_end: number;
  cancel_requested_at: string | null; stripe_subscription_id: string | null; stripe_customer_id: string | null;
}
export interface AuditRow {
  id: string; action_type: string; actor_type: string; actor_member_id: string | null;
  entity_type: string; entity_id: string; reason_text: string | null; metadata_json: string;
}
export interface WorkItem {
  id: string; task_type: string; entity_type: string; entity_id: string; status: string;
  reason_text: string | null; resolved_by_member_id: string | null; resolved_at: string | null;
}
export interface News { mail: MailRow[]; payments: PaymentRecord[]; audit: AuditRow[] }

const PASSWORD = 'a journey pass phrase';

// ── What a person does ───────────────────────────────────────────────────────

function checkoutFrom(page: Page): Checkout {
  expect([page.status, page.path]).toEqual([200, expect.stringMatching(/^\/payments\/checkout\/cs_/)]);
  return { sessionId: page.path.split('/').pop()!, page };
}

/** Fill in the donate form as a person can, with a suggested amount where one matches. */
export async function startGift(
  browser: Browser, gift: { dollars: number; yearly?: boolean; note?: string },
): Promise<Checkout> {
  const form = theForm(await browser.visit('/donate'), '/donate');
  const cents = String(gift.dollars * 100);
  const suggested = form.fields.some((f) => f.name === 'amountChoice' && f.value === cents);
  return checkoutFrom(await browser.submit(form, {
    ...(suggested ? { amountChoice: cents } : { amountChoice: 'custom', customAmount: String(gift.dollars) }),
    recurring: gift.yearly ? 'yes' : 'no',
    ...(gift.note === undefined ? {} : { note: gift.note }),
  }));
}

/** Start buying a tier from the member's own profile: with the upgrade button in
 *  the membership block, or with `tryAgain` on the item waiting on them after a
 *  declined purchase. */
export async function startUpgrade(
  browser: Browser, who: Person, tier: 'tier1' | 'tier2', opts: { tryAgain?: boolean } = {},
): Promise<Checkout> {
  const profile = await browser.visit(`/members/${who.slug}`);
  const blocks = profile.html.split(/(?=<div class="profile-section")/);
  const html = blocks.filter((b) => (opts.tryAgain ? b.includes('member-action-list') : b.includes('id="membership"'))).join('');
  return checkoutFrom(await browser.submit(theForm({ ...profile, html }, `/members/${who.slug}/purchase-tier`, { tier })));
}

const pressAtCheckout = (action: string) => (browser: Browser, checkout: Checkout): Promise<Page> =>
  browser.submit(theForm(checkout.page, `/payments/checkout/${checkout.sessionId}/${action}`));

/** Pay on the checkout page. The provider confirms at once; a yearly gift's
 *  first charge is reported separately, by `site.stripe.charges`. */
export const pay = pressAtCheckout('confirm');
/** Leave the checkout page: the checkout closes unpaid. */
export const turnBack = pressAtCheckout('cancel');
/** Have the card declined on the checkout page. */
export const beDeclined = pressAtCheckout('decline');

/** Cancel a yearly gift from the payment history, through its confirm page. */
export async function cancelGift(browser: Browser, who: Person): Promise<Page> {
  const links = cancelLinksOn(await browser.visit(`/members/${who.slug}/payments`));
  expect(links, 'one cancel control on the payment history').toHaveLength(1);
  return browser.submit(theForm(await browser.visit(links[0]), links[0]));
}

// ── What a page shows ────────────────────────────────────────────────────────

const text = (html: string): string => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

function tableIn(page: Page, label: string): string {
  return page.html.match(new RegExp(`aria-label="${label}">\\s*<table[^>]*>([\\s\\S]*?)</table>`))?.[1] ?? '';
}
const cellsOf = (row: string): string[] => [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map((m) => text(m[1]));

/** The rows of the table with this accessible name, top first, each keyed by
 *  its column headings. No such table reads as no rows. */
export function tableRows(page: Page, label: string): Record<string, string>[] {
  const [head = '', body = ''] = tableIn(page, label).split('</thead>');
  // A sorted column's heading ends in the arrow showing its direction.
  const columns = cellsOf(head).map((c) => c.replace(/\s*[↑↓]$/, ''));
  return [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((r) => Object.fromEntries(cellsOf(r[1]).map((cell, i) => [columns[i] ?? `column ${i + 1}`, cell])));
}

/** A two-column details table with this accessible name, keyed by its row headings. */
export function detailsIn(page: Page, label: string): Record<string, string> {
  return Object.fromEntries([...tableIn(page, label).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((r) => cellsOf(r[1]) as [string, string]));
}

const hrefsIn = (html: string): string[] => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => decode(m[1]));

/** Where each cancel control on a payment history leads. */
export const cancelLinksOn = (page: Page): string[] =>
  hrefsIn(page.html).filter((h) => /\/recurring-donations\/[^/]+\/cancel$/.test(h));

/** The items waiting on a member on their own profile: whether each is urgent,
 *  what it says, and where its links and forms lead. */
export function waitingItems(page: Page): { urgent: boolean; text: string; links: string[]; forms: string[] }[] {
  return page.html.split(/(?=<div class="notice-card )/).filter((p) => p.includes('member-action-headline'))
    .map((part) => {
      // The options are the last thing in an item, so it closes with their box.
      const end = part.indexOf('</div>', part.indexOf('member-action-options'));
      const item = part.slice(0, end);
      return {
        urgent: item.includes('notice-card--warn-strong'),
        text: text(item),
        links: hrefsIn(item),
        forms: [...item.matchAll(/<form\b[^>]*\baction="([^"]*)"/g)].map((m) => decode(m[1])),
      };
    });
}

/** Which templates these mails were written from, in alphabetical order. */
export const templatesOf = (mail: MailRow[]): string[] => mail.map((m) => m.template_key).sort();

// ── What the provider sends ──────────────────────────────────────────────────

/** The fields of an event the captured events of its type do not carry. Metadata
 *  is the platform's own, and a captured null says nothing of what it can hold. */
function fieldsNeverCaptured(event: unknown, captured: unknown[], at = ''): string[] {
  if (Array.isArray(event)) {
    const items = captured.flatMap((c) => (Array.isArray(c) ? c : []));
    return event.flatMap((v) => fieldsNeverCaptured(v, items, `${at}[]`));
  }
  if (event === null || typeof event !== 'object') return [];
  const known = captured.filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object');
  if (known.length === 0) return [];
  return Object.entries(event).flatMap(([key, value]) => {
    if (key === 'metadata') return [];
    const holders = known.filter((k) => key in k);
    return holders.length === 0 ? [`${at}.${key}`] : fieldsNeverCaptured(value, holders.map((k) => k[key]), `${at}.${key}`);
  });
}

function expectProviderShape(rawBody: string): void {
  const event = JSON.parse(rawBody) as { type: string };
  const captured = GOLDEN_PAYLOADS.filter((g) => g.eventType === event.type).map((g) => JSON.parse(g.rawBody) as unknown);
  if (captured.length === 0) return;
  expect(fieldsNeverCaptured(event, captured), `${event.type} fields the provider never sends`).toEqual([]);
}

let nextObject = 0;
const providerId = (prefix: string): string => `${prefix}_journey${String((nextObject += 1)).padStart(6, '0')}`;

class ProviderSide {
  /** Every request to end a gift the provider accepted, in the order made. */
  readonly endRequests: { subscriptionId: string; when: 'now' | 'period end' }[] = [];
  private answering = true;

  constructor(readonly stub: StubPaymentAdapter, private readonly app: App, unreachable: () => Error) {
    const now = stub.cancelSubscriptionNow.bind(stub);
    const atPeriodEnd = stub.cancelSubscriptionAtPeriodEnd.bind(stub);
    const recording = (ask: (id: string) => Promise<void>, when: 'now' | 'period end') => async (id: string) => {
      if (!this.answering) throw unreachable();
      await ask(id);
      this.endRequests.push({ subscriptionId: id, when });
    };
    stub.cancelSubscriptionNow = recording(now, 'now');
    stub.cancelSubscriptionAtPeriodEnd = recording(atPeriodEnd, 'period end');
  }

  /** Stop (or resume) answering requests to end a gift, as in an outage. */
  answer(answering: boolean): void { this.answering = answering; }

  /** What the site sent the provider when it opened this checkout. */
  sessionOf(checkout: Checkout) { return this.stub.sessions.get(checkout.sessionId)!; }

  /** Post a signed event to the webhook. Sending the same one again is a redelivery. */
  async send(event: SignedEvent, expectedStatus = 200): Promise<void> {
    expectProviderShape(event.rawBody);
    const res = await request(this.app).post('/payments/webhook')
      .set('stripe-signature', event.signature).type('application/json').send(event.rawBody);
    expect(res.status, `${(JSON.parse(event.rawBody) as { type: string }).type}: ${res.text}`).toBe(expectedStatus);
  }

  /** How a checkout ended, reported without the buyer's browser: paid, a card
   *  declined, or expired. Use it when the buyer has gone, or to state the
   *  currency they were charged in (`presentment`). */
  async reports(
    checkout: Checkout, outcome: 'paid' | 'declined' | 'expired', opts: StubCheckoutEventOpts = {},
  ): Promise<SignedEvent> {
    const as = { paid: 'success', declined: 'failure', expired: 'cancel' } as const;
    this.stub.overrideSessionOutcome(checkout.sessionId, as[outcome]);
    const event = this.stub.buildSignedStubWebhookEvent(checkout.sessionId, opts);
    await this.send(event);
    return event;
  }

  /** Collect a yearly charge: the two notices the provider raises for one
   *  settlement, then the one naming its payment intent. */
  async charges(gift: Checkout, opts: { first?: boolean; amountCents?: number; invoiceId?: string } = {}): Promise<Charge> {
    const charge = { invoiceId: opts.invoiceId ?? providerId('in'), paymentIntentId: providerId('pi') };
    const common = {
      ...charge, amountCents: opts.amountCents,
      billingReason: opts.first ? 'subscription_create' as const : 'subscription_cycle' as const,
    };
    await this.send(this.stub.buildSignedStubSubscriptionEvent(gift.sessionId, 'invoice_paid', common));
    await this.send(this.stub.buildSignedStubSubscriptionEvent(gift.sessionId, 'invoice_succeeded', common));
    await this.send(this.stub.buildSignedStubSubscriptionEvent(gift.sessionId, 'invoice_payment_paid', common));
    return charge;
  }

  /** Fail to collect a yearly charge. Returns the invoice, so a retry of the
   *  same charge can be collected or can fail again. */
  async failsToCharge(gift: Checkout, invoiceId = providerId('in')): Promise<string> {
    await this.send(this.stub.buildSignedStubSubscriptionEvent(gift.sessionId, 'invoice_failed', { invoiceId }));
    return invoiceId;
  }

  /** Report a gift's state after a change: its status, amount, period-end flag
   *  or a pause. The provider sends this after its own changes, an
   *  administrator's in its dashboard, and the site's own requests. */
  async updates(gift: Checkout, opts: StubSubscriptionEventOpts): Promise<void> {
    await this.send(this.stub.buildSignedStubSubscriptionEvent(gift.sessionId, 'updated', opts));
  }

  /** Report that a gift has ended: asked for, or its retries ran out. */
  async ends(gift: Checkout, cancellationReason: 'cancellation_requested' | 'payment_failed'): Promise<void> {
    await this.send(this.stub.buildSignedStubSubscriptionEvent(gift.sessionId, 'deleted', { cancellationReason }));
  }

  /** Return money: the whole charge, or `refundedAmountCents` of it. A yearly
   *  charge is named by its own payment intent. */
  async refunds(checkout: Checkout, opts: StubRefundEventOpts = {}): Promise<void> {
    await this.send(this.stub.buildSignedStubRefundEvent(checkout.sessionId, opts));
  }

  /** A dispute stage, a refund that did not go through, or a rejected payout. */
  async reportsOnAccount(kind: StubAccountEventKind, opts: StubAccountEventOpts = {}): Promise<void> {
    await this.send(this.stub.buildSignedStubAccountEvent(kind, opts));
  }
}

// ── The site ─────────────────────────────────────────────────────────────────

class PaymentSite {
  app!: App;
  db!: BetterSqlite3.Database;
  stripe!: ProviderSide;

  letPass(ms: number): void { vi.setSystemTime(Date.now() + ms); }

  /** A member with a password, seeded as a finished registration leaves them. */
  async member(slug: string, overrides: MemberOverrides = {}): Promise<Person> {
    const name = overrides.display_name ?? `${slug.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')}`;
    const email = overrides.login_email ?? `${slug.replace(/_/g, '-')}@example.com`;
    const id = insertMember(this.db, {
      slug, real_name: name, display_name: name, login_email: email,
      password_hash: await hashTestPassword(PASSWORD), ...overrides,
    });
    return { id, slug, name, email, password: PASSWORD };
  }

  /** An administrator as the role is granted: Tier 2, and on the alerts list. */
  async administrator(slug: string): Promise<Person> {
    const admin = await this.member(slug, { is_admin: 1 });
    insertMemberTierGrant(this.db, { member_id: admin.id, new_tier_status: 'tier2', reason_code: 'admin.role_grant' });
    insertMailingListSubscription(this.db, { member_id: admin.id, list_slug: 'admin-alerts' });
    return admin;
  }

  /** Log in on the login page. Returns the browser and leaves it signed in. */
  async logIn(who: Person): Promise<Browser> {
    const browser = new Browser(this.app);
    const page = await this.tryToLogIn(browser, who);
    expect([page.status, browser.hasSession()], `${who.slug} logs in`).toEqual([200, true]);
    return browser;
  }

  /** Submit the login form, whatever comes of it. */
  async tryToLogIn(browser: Browser, who: Person): Promise<Page> {
    return browser.submit(theForm(await browser.visit('/login'), '/login'), { email: who.email, password: who.password });
  }

  profile(browser: Browser, who: Person): Promise<Page> { return browser.visit(`/members/${who.slug}`); }
  history(browser: Browser, who: Person): Promise<Page> { return browser.visit(`/members/${who.slug}/payments`); }

  /** Run a scheduled job now through its registry entry and run recorder. */
  async runJob(name: string): Promise<unknown> {
    const { runRegistryJobNow } = await import('../../src/testkit/runRegistryJob');
    const run = await runRegistryJobNow(name, { now: new Date() });
    expect(run, `${name} runs`).toMatchObject({ status: 'ran' });
    return (run as { result: unknown }).result;
  }

  /** Send the mail that is queued and return what left, as the mail provider got it. */
  async deliverMail(): Promise<{ to: string; subject: string; bodyText: string }[]> {
    const ses = await import('../../src/adapters/sesAdapter');
    ses.getSesAdapter();
    const sent = ses.getStubSesAdapterForTests()!.sentMessages;
    const before = sent.length;
    const { simulatedEmailService } = await import('../../src/services/simulatedEmailService');
    await simulatedEmailService.drainCapturedMail();
    return sent.slice(before);
  }

  /**
   * Watch what reaches one person and what is recorded about them. Each call
   * returns the mail queued to them, their payments and the audit rows about
   * them, their payments and their gifts, added since the call before (or since
   * the watch began). Rows come in no particular order.
   */
  watch(who: Person): () => News {
    const pins: Record<keyof News, RowPin> = {
      mail: rowPin('outbox_emails', 'recipient_member_id = ? OR recipient_email = ?', [who.id, who.email]),
      payments: rowPin('payments', 'member_id = ?', [who.id]),
      audit: rowPin(
        'audit_entries',
        `entity_id = ? OR entity_id IN (SELECT id FROM payments WHERE member_id = ?)
         OR entity_id IN (SELECT id FROM recurring_donation_subscriptions WHERE member_id = ?)`,
        [who.id, who.id, who.id],
      ),
    };
    const look = () => ({
      mail: snapshotIds(this.db, pins.mail),
      payments: snapshotIds(this.db, pins.payments),
      audit: snapshotIds(this.db, pins.audit),
    });
    let seen = look();
    return () => {
      const news: News = {
        mail: rowsAddedSince<MailRow>(this.db, pins.mail, seen.mail),
        payments: rowsAddedSince<PaymentRecord>(this.db, pins.payments, seen.payments),
        audit: rowsAddedSince<AuditRow>(this.db, pins.audit, seen.audit),
      };
      seen = look();
      return news;
    };
  }

  /** A member who has set up a yearly gift through the donate form and paid its
   *  first year: the usual opening of a journey about what happens to it next. */
  async yearlyGiver(slug: string, give: { dollars: number; note?: string }) {
    const giver = await this.member(slug);
    const browser = await this.logIn(giver);
    const gift = await startGift(browser, { ...give, yearly: true });
    expect((await pay(browser, gift)).path).toBe('/payments/success');
    const charge = await this.stripe.charges(gift, { first: true });
    const { id: ref, stripe_subscription_id, status } = this.giftOf(giver);
    expect(status).toBe('active');
    const [firstPayment, ...others] = this.paymentsOf(giver);
    expect([firstPayment.status, others]).toEqual(['succeeded', []]);
    return { giver, browser, gift, charge, ref, subscriptionId: stripe_subscription_id!, firstPayment };
  }

  /** The person's yearly gifts, in no particular order. */
  giftsOf(who: Person): GiftRecord[] {
    return this.db.prepare('SELECT * FROM recurring_donation_subscriptions WHERE member_id = ?').all(who.id) as GiftRecord[];
  }

  /** The person's one yearly gift. */
  giftOf(who: Person): GiftRecord {
    const gifts = this.giftsOf(who);
    expect(gifts, `one yearly gift for ${who.slug}`).toHaveLength(1);
    return gifts[0];
  }

  /** The person's payments, in no particular order. */
  paymentsOf(who: Person): PaymentRecord[] {
    return this.db.prepare('SELECT * FROM payments WHERE member_id = ?').all(who.id) as PaymentRecord[];
  }

  /** Watch the administrators' queue. Each call returns the items raised since
   *  the call before, whatever they concern: a dispute, a refund and a gift that
   *  could not be ended each point at a record of their own kind. */
  watchWork(): () => WorkItem[] {
    const pin = rowPin('work_queue_items', '1 = 1');
    let seen = snapshotIds(this.db, pin);
    return () => {
      const raised = rowsAddedSince<WorkItem>(this.db, pin, seen);
      seen = snapshotIds(this.db, pin);
      return raised;
    };
  }

  /** One work-queue item as it stands now. */
  workItem(id: string): WorkItem {
    return theOnlyRow<WorkItem>(this.db, rowPin('work_queue_items', 'id = ?', [id]));
  }
}

/**
 * Stands up the site for one suite: environment, database, app, stub provider
 * and clock, with their teardown. Call it once at the top level of the file.
 */
export function usePaymentSite(port: string, opts: { startDaysAgo?: number } = {}): PaymentSite {
  const { dbPath } = setTestEnv(port);
  process.env.PAYMENT_ADAPTER = 'stub';
  const site = new PaymentSite();

  beforeAll(async () => {
    site.db = createTestDb(dbPath);
    site.app = (await importApp())();
    const payments = await import('../../src/adapters/paymentAdapter');
    payments.getPaymentAdapter();
    site.stripe = new ProviderSide(
      payments.getStubPaymentAdapterForTests()!, site.app, () => new payments.PaymentProviderUnreachableError(),
    );
  });
  afterAll(() => {
    site.db.close();
    cleanupTestDb(dbPath);
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - (opts.startDaysAgo ?? 0) * DAY_MS);
    site.stripe.endRequests.length = 0;
    site.stripe.answer(true);
  });
  afterEach(() => { vi.useRealTimers(); });
  return site;
}
