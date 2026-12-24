/**
 * A payment discrepancy explained once and read by everybody after: one
 * administrator resolves it with a note, a colleague and the Treasurer read that
 * note, and it is kept for as long as the books still differ and for its
 * retention after that.
 *
 * Stories: A_Reconcile_Payments, A_View_Audit_Logs, SYS_Reconcile_Payments_Nightly,
 * SYS_Reconciliation_Digest, SYS_Purge_Reconciliation_Issues.
 */
import { describe, it, expect } from 'vitest';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import { decode, theForm, type Browser, type Page } from '../fixtures/formBrowser';
import { usePaymentSite, startUpgrade } from '../fixtures/paymentJourney';

// The matter runs for about a hundred days and has to end before today.
const site = usePaymentSite('7591', { startDaysAgo: 130 });

const TREASURER = 'ifpa-treasurer@footbag.org';
const RECONCILIATION = '/admin/payments/reconciliation';
const RECONCILE = 'SYS_Reconcile_Payments_Nightly';
const PURGE = 'SYS_Purge_Reconciliation_Issues';

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const today = () => new Date().toISOString().slice(0, 10);

/** A member who buys Tier 1 at 10.00 and whose settlement reports another amount. */
async function chargedInstead(slug: string, cents: number): Promise<{ paymentId: string; issueId: string }> {
  const buyer = await site.member(slug);
  const checkout = await startUpgrade(await site.logIn(buyer), buyer, 'tier1');
  // Nobody pays in the instant the checkout opens. The provider dates a charge
  // to the whole second, so an instant payment would read as older than its own
  // record, which no real one is.
  site.letPass(MINUTE_MS);
  await site.stripe.reports(checkout, 'paid', { settledAmountCents: cents });
  const [payment, ...others] = site.paymentsOf(buyer);
  expect(others).toEqual([]);
  expect(payment).toMatchObject({ status: 'succeeded', amount_cents: 1000 });
  site.letPass(DAY_MS);
  await site.runJob(RECONCILE);
  const issues = issuesAbout(payment.id);
  expect(issues).toMatchObject([{ issue_type: 'payment_amount_mismatch', status: 'outstanding' }]);
  return { paymentId: payment.id, issueId: issues[0].id };
}

const issuesAbout = (paymentId: string) => site.db
  .prepare('SELECT id, issue_type, status FROM reconciliation_issues WHERE payment_id = ?')
  .all(paymentId) as { id: string; issue_type: string; status: string }[];

/** The queue items ever raised for one issue. */
const cardsFor = (issueId: string) => site.db
  .prepare('SELECT id, status FROM work_queue_items WHERE entity_id = ?')
  .all(issueId) as { id: string; status: string }[];

const visit = async (browser: Browser, path: string): Promise<Page> => {
  const page = await browser.visit(path);
  expect(page.status, path).toBe(200);
  return page;
};

/** One issue's own card on a reconciliation list, or null when not listed. */
async function listed(browser: Browser, status: 'outstanding' | 'resolved', issueId: string): Promise<string | null> {
  const page = await visit(browser, `${RECONCILIATION}?status=${status}`);
  const card = page.html.split('<div class="card">').slice(1).find((c) => c.includes(issueId));
  return card ? plain(card) : null;
}

/** How the newest report lists a payment's difference as explained earlier and
 *  found again. The report also names an issue resolved since the last run, but
 *  without its note, so the note is what tells the two apart. */
async function carriedOnNewestReport(browser: Browser, paymentId: string, note: string): Promise<string[]> {
  // ordering-is-the-contract: the reports are listed newest first.
  const newest = (await visit(browser, '/admin/payments/reports')).html.match(/href="(\/admin\/payments\/reports\/[^"?]+)"/)![1];
  return [...(await visit(browser, newest)).html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1])
    .filter((li) => li.includes(`/admin/payments/${paymentId}"`)).map(plain).filter((li) => li.includes(note));
}

/** The entries the audit log page shows about one issue: action, and the card's text. */
async function auditEntriesOf(browser: Browser, issueId: string) {
  const page = await visit(browser, `/admin/audit-log?entityType=reconciliation_issue&entityId=${issueId}`);
  return page.html.split('<div class="card mb-2">').slice(1).map((c) => ({
    action: plain(c).split(' ')[0], text: plain(c),
  })).sort((a, b) => a.action.localeCompare(b.action));
}

describe('a payment difference an administrator has explained', () => {
  // Defect caught: an answered question comes back every night, the colleague or
  // the Treasurer never learns who settled it and how, the permanent record
  // misses that it was raised, or the explanation is deleted while the books
  // still differ.
  it('is asked once, read by the colleague and the Treasurer, and kept 90 days past the last night it was found', async () => {
    const resolver = await site.administrator('explaining_admin');
    const colleague = await site.administrator('reading_admin');
    // The second difference is a night newer, and nobody ever resolves it.
    const { paymentId, issueId } = await chargedInstead('undercharged_buyer', 870);
    const open = await chargedInstead('other_buyer', 860);

    // The first administrator goes from the queue to the issue and explains it.
    let browser = await site.logIn(resolver);
    const [card, ...moreCards] = cardsFor(issueId);
    expect(moreCards).toEqual([]);
    const queue = await visit(browser, '/admin/work-queue?kind=housekeeping');
    expect(queue.html).toContain(`href="/admin/work-queue/${card.id}`);
    const item = await visit(browser, `/admin/work-queue/${card.id}`);
    const way = [...item.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1])).find((h) => h.startsWith(RECONCILIATION));
    expect(way, 'the queue item leads to the issue').toBeDefined();
    const note = 'Stripe dashboard shows a 1.30 adjustment agreed on the phone.';
    const resolvedOn = today();
    const resolvedAt = Date.now();
    await browser.submit(theForm(await visit(browser, way!), `${RECONCILIATION}/${issueId}/resolve`), { notes: note });
    expect(issuesAbout(paymentId)).toMatchObject([{ id: issueId, status: 'resolved' }]);

    // The next night finds the same difference and asks nobody again.
    const work = site.watchWork();
    site.letPass(DAY_MS);
    await site.runJob(RECONCILE);
    expect(issuesAbout(paymentId), 'no second issue').toEqual([
      { id: issueId, issue_type: 'payment_amount_mismatch', status: 'resolved' },
    ]);
    expect(work(), 'no new queue item').toEqual([]);
    expect(cardsFor(issueId)).toEqual([{ id: card.id, status: 'resolved' }]);

    // The colleague sees it is handled, by whom, when and why.
    browser = await site.logIn(colleague);
    const told = [resolver.slug, resolvedOn, note];
    expect(await listed(browser, 'outstanding', open.issueId)).toContain('8.60 USD');
    expect(await listed(browser, 'outstanding', issueId), 'it is not asked again').toBeNull();
    const answered = await listed(browser, 'resolved', issueId);
    for (const part of [...told, '8.70 USD']) expect(answered).toContain(part);
    const carried = await carriedOnNewestReport(browser, paymentId, note);
    expect(carried, 'carried forward once').toHaveLength(1);
    for (const part of [...told, '8.70 USD']) expect(carried[0]).toContain(part);

    // The Treasurer has only the mail.
    await site.runJob('SYS_Reconciliation_Digest');
    const mail = (await site.deliverMail()).filter((m) => m.to === TREASURER);
    expect(mail, 'one summary').toHaveLength(1);
    const lines = mail[0].bodyText.split('\n');
    const explained = lines.filter((l) => l.includes('8.70 USD') && l.includes(note));
    expect(explained).toHaveLength(1);
    for (const part of told) expect(explained[0]).toContain(part);
    // It was also settled inside this period, which is a list of its own.
    const settled = lines.filter((l) => l.includes('8.70 USD') && !l.includes(note));
    expect(settled, 'listed among those resolved in the period').toHaveLength(1);
    for (const part of [resolver.slug, resolvedOn]) expect(settled[0]).toContain(part);
    const waiting = lines.filter((l) => l.includes('8.60 USD'));
    expect(waiting, 'the open one is listed').toHaveLength(1);
    expect(waiting[0], 'and nobody is said to have settled it').not.toContain(resolver.slug);

    // The permanent record: raised by the platform, resolved by a person.
    const onRecord = await auditEntriesOf(browser, issueId);
    expect(onRecord.map((e) => e.action)).toEqual([
      'payment.reconciliation_issue_raised', 'payment.reconciliation_issue_resolved',
    ]);
    expect(onRecord[0].text).toMatch(/\bsystem:/);
    expect(onRecord[1].text).toContain(`admin: ${resolver.name}`);
    expect(onRecord[1].text).toContain(note);

    // Nights go by until the payment is too old for the nightly run to find.
    let lastCarriedAt = Date.now();
    for (let night = 0; ; night += 1) {
      expect(night, 'the item leaves the nightly window').toBeLessThan(15);
      site.letPass(DAY_MS);
      await site.runJob(RECONCILE);
      if ((await carriedOnNewestReport(await site.logIn(colleague), paymentId, note)).length === 0) break;
      lastCarriedAt = Date.now();
    }
    expect((lastCarriedAt - resolvedAt) / DAY_MS, 'carried for days, so the two ways of counting differ').toBeGreaterThan(2);
    expect(issuesAbout(paymentId), 'no night asked again').toHaveLength(1);

    // 89 days after the last night it was found, and more than 90 after it was resolved.
    site.letPass(lastCarriedAt + 89 * DAY_MS - Date.now());
    await site.runJob(PURGE);
    browser = await site.logIn(colleague);
    expect(await listed(browser, 'resolved', issueId), 'kept at 89 days').toContain(note);

    // 91 days after it.
    site.letPass(2 * DAY_MS);
    await site.runJob(PURGE);
    browser = await site.logIn(colleague);
    expect(await listed(browser, 'resolved', issueId), 'gone at 91 days').toBeNull();
    expect(issuesAbout(paymentId)).toEqual([]);
    expect(await listed(browser, 'outstanding', open.issueId), 'an open question is never deleted').toContain('8.60 USD');
    expect(await auditEntriesOf(browser, issueId), 'the record outlives the issue').toEqual(onRecord);
  });
});
