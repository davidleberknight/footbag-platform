/**
 * A membership price entered wrongly and corrected the same day, for the
 * administrator who enters it, the member who bought before, and the next buyer.
 *
 * Stories: A_Configure_System_Parameters, M_Purchase_Tier_1,
 * M_View_Payment_History, A_View_Audit_Logs.
 */
import { describe, it, expect } from 'vitest';
import { decode, formsOn, theForm, type Browser, type Page } from '../fixtures/formBrowser';
import { usePaymentSite, startUpgrade, pay, tableRows, type Person } from '../fixtures/paymentJourney';
import { rowPin, rowsAddedSince, snapshotIds } from '../fixtures/rowPinning';

// No start offset: the price in force is judged by SQLite's clock, which is real.
const site = usePaymentSite('7593');

const PARAMETERS = '/admin/system-parameters';
const PRICE_KEY = 'tier1_price_cents';

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
/** The dollars a label such as "$12" or "12.00 USD" states. */
const dollars = (label: string | undefined) => Number(label?.replace(/,/g, '').match(/\d+(\.\d+)?/)?.[0]);

const visit = async (browser: Browser, path: string): Promise<Page> => {
  const page = await browser.visit(path);
  expect(page.status, path).toBe(200);
  return page;
};

/** The price beside the Tier 1 button on a member's own profile. */
async function offeredPrice(browser: Browser, who: Person): Promise<number> {
  const form = [...(await site.profile(browser, who)).html.matchAll(/<form\b[^>]*purchase-tier"[\s\S]*?<\/form>/g)]
    .map((m) => m[0]).find((f) => f.includes('value="tier1"'));
  return dollars(plain(form ?? '').match(/\$[\d.,]+/)?.[0]);
}

/** Buy Tier 1 from the profile. Returns what the provider was asked to charge. */
async function buy(browser: Browser, who: Person): Promise<number> {
  const checkout = await startUpgrade(browser, who, 'tier1');
  expect((await pay(browser, checkout)).path).toBe('/payments/success');
  return site.stripe.sessionOf(checkout).amountCents;
}

/** What a member's payment record and payment history say they paid. */
async function paidBy(browser: Browser, who: Person) {
  return {
    recordedCents: site.paymentsOf(who).map((p) => p.amount_cents),
    history: tableRows(await site.history(browser, who), 'Payments').map((r) => dollars(r.Amount)),
  };
}

async function enterPrice(browser: Browser, amountUsd: string, date: string, reason: string): Promise<void> {
  const form = theForm(await visit(browser, PARAMETERS), `${PARAMETERS}/pricing`);
  const saved = await browser.submit(form, { priceKey: PRICE_KEY, amountUsd, effectiveStartDate: date, reason });
  expect([saved.status, saved.path]).toEqual([200, PARAMETERS]);
}

describe('a membership price corrected on the day it was entered wrongly', () => {
  // Defect caught: the next member is charged the mistyped price or the old one,
  // an earlier buyer's payment is rewritten, or the mistake leaves no record of
  // who made it and who put it right.
  it('charges the next buyer the corrected price, leaves the earlier buyer alone, and keeps both entries', async () => {
    const admin = await site.administrator('pricing_admin');
    const early = await site.member('early_buyer');
    const next = await site.member('next_buyer');
    const earlyBrowser = await site.logIn(early);
    expect(await buy(earlyBrowser, early)).toBe(1000);
    const paidBefore = { recordedCents: [1000], history: [10] };
    expect(await paidBy(earlyBrowser, early)).toEqual(paidBefore);

    // 1200 typed where 12.00 was meant, then put right for the same date.
    const adminBrowser = await site.logIn(admin);
    const date = new Date().toISOString().slice(0, 10);
    const changes = rowPin('audit_entries', 'action_type = ?', ['config.price_scheduled']);
    const alreadyThere = snapshotIds(site.db, changes);
    await enterPrice(adminBrowser, '1200', date, 'Board decision on dues');
    await enterPrice(adminBrowser, '12.00', date, 'Correcting a mistyped amount');

    // The next buyer, from the offer to the receipt.
    const nextBrowser = await site.logIn(next);
    const news = site.watch(next);
    expect(await offeredPrice(nextBrowser, next)).toBe(12);
    expect(await buy(nextBrowser, next), 'what the provider is asked to charge').toBe(1200);
    expect(await paidBy(nextBrowser, next)).toEqual({ recordedCents: [1200], history: [12] });
    const receipts = news().mail.filter((m) => m.template_key.startsWith('payment_receipt_'));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].body_text).toContain('$12.00');

    expect(await paidBy(earlyBrowser, early), 'the earlier payment is not touched').toEqual(paidBefore);

    // Both entries stay on the list, and nothing on the page edits or removes one.
    const page = await visit(adminBrowser, PARAMETERS);
    const entries = tableRows(page, 'Tier 1 IFPA Member')
      .map((r) => ({ amount: dollars(r.Amount), starts: r.Starts.slice(0, 10), state: r.State, reason: r.Reason }));
    expect(entries.filter((e) => e.amount > 10)).toEqual([
      { amount: 12, starts: date, state: 'In force', reason: 'Correcting a mistyped amount' },
      { amount: 1200, starts: date, state: 'Superseded', reason: 'Board decision on dues' },
    ]);
    const priceForms = formsOn(page.html).filter((f) => f.action.startsWith(`${PARAMETERS}/`));
    expect(priceForms.map((f) => [f.action, f.fields.map((x) => x.name).sort()]), 'only a form for a new entry').toEqual([
      [`${PARAMETERS}/pricing`, ['amountUsd', 'effectiveStartDate', 'priceKey', 'reason']],
    ]);
    const stored = site.db.prepare('SELECT id FROM system_config WHERE config_key = ?').all(PRICE_KEY) as { id: string }[];
    expect(stored.length).toBeGreaterThanOrEqual(2);
    for (const { id } of stored) expect(page.html, 'no control names an entry').not.toContain(id);

    // The record: old price, new price, start date, reason and administrator, for each.
    const audited = rowsAddedSince<{ actor_member_id: string; reason_text: string; metadata_json: string }>(
      site.db, changes, alreadyThere,
    ).map((r) => ({ by: r.actor_member_id, reason: r.reason_text, ...JSON.parse(r.metadata_json) as { newValueCents: number } }))
      .sort((a, b) => b.newValueCents - a.newValueCents);
    const from = expect.stringMatching(new RegExp(`^${date}T`)) as string;
    expect(audited).toMatchObject([
      { by: admin.id, reason: 'Board decision on dues', previousValueCents: 1000, newValueCents: 120000, effectiveStartAt: from },
      { by: admin.id, reason: 'Correcting a mistyped amount', previousValueCents: 120000, newValueCents: 1200, effectiveStartAt: from },
    ]);
    const log = await visit(adminBrowser, '/admin/audit-log?category=pricing');
    const shown = log.html.split('<div class="card mb-2">').slice(1).map(plain);
    for (const reason of ['Board decision on dues', 'Correcting a mistyped amount']) {
      const entry = shown.filter((e) => e.includes(reason));
      expect(entry, reason).toHaveLength(1);
      expect(entry[0]).toContain(admin.name);
    }
  });
});
