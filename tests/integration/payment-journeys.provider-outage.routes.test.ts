/**
 * The link to the payment provider breaks for longer than the nightly
 * comparison normally looks back: a member pays and the notice is refused, the
 * administrator reads that nothing is being checked, and once the provider
 * answers again the gap is examined and the member gets what they paid for.
 *
 * Stories: A_View_Stripe_Config_And_Payments, A_View_System_Health,
 * A_Reconcile_Payments, M_Purchase_Tier_1, SYS_Reconcile_Payments_Nightly.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import { decode, type Browser, type Page } from '../fixtures/formBrowser';
import {
  usePaymentSite, startUpgrade, pay, tableRows, templatesOf, type Person, type SignedEvent,
} from '../fixtures/paymentJourney';
import { expectLoggedError } from '../setup-env';

const site = usePaymentSite('7592', { startDaysAgo: 30 });

const RECONCILE = 'SYS_Reconcile_Payments_Nightly';
/** Longer than the 7 days the nightly comparison looks back by default. */
const OUTAGE_DAYS = 10;

beforeAll(() => {
  // The live provider names a payment intent only once the buyer pays, so a
  // started purchase is on file without one until the settlement is reported.
  const { stub } = site.stripe;
  const open = stub.createCheckoutSession.bind(stub);
  stub.createCheckoutSession = async (opts) => ({ ...await open(opts), paymentIntentId: null });
});

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** One tick of the worker's scheduler, and the mail it queued sent on. */
async function schedulerPass(): Promise<{ ran: string[]; failed: string[] }> {
  const { runDueJobs } = await import('../../src/services/jobRegistry');
  const pass = await runDueJobs({ now: new Date(), reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }) });
  await site.deliverMail();
  return pass;
}

const visit = async (browser: Browser, path: string): Promise<Page> => {
  const page = await browser.visit(path);
  expect(page.status, path).toBe(200);
  return page;
};

/** Payments Health as an administrator reads it: how many warnings the notice
 *  section carries, the refusals counted, and what it says of the comparison. */
async function paymentsHealth(browser: Browser) {
  const sections = (await visit(browser, '/admin/payments/health')).html.split(/(?=<section>)/);
  const notices = sections.find((s) => s.includes('id="webhook-delivery"')) ?? '';
  const comparison = sections.find((s) => s.includes('href="/admin/payments/reconciliation"')) ?? '';
  return {
    warnings: notices.match(/notice-card--warn/g)?.length ?? 0,
    refused: [...notices.matchAll(/<span class="badge badge-warn">(\d+)<\/span>/g)].map((m) => m[1]),
    comparison: plain(comparison.match(/<p>([\s\S]*?)<\/p>/)?.[1] ?? ''),
  };
}

/** Whether the dashboard's health tile warns. */
async function dashboardWarns(browser: Browser): Promise<boolean> {
  const tile = (await visit(browser, '/admin')).html.split('<div class="admin-tile">')
    .find((t) => t.includes('href="/admin/system-health"')) ?? '';
  const badge = tile.match(/<span class="badge ([\w-]+)">/)?.[1];
  expect(['badge-warn', 'badge-muted']).toContain(badge);
  return badge === 'badge-warn';
}

const jobLine = async (browser: Browser) =>
  tableRows(await visit(browser, '/admin/system-health'), 'Scheduled jobs').find((r) => r.Job === RECONCILE);

async function tierShown(browser: Browser, who: Person): Promise<string> {
  return plain((await site.profile(browser, who)).html.match(/<span class="badge badge-tier">([\s\S]*?)<\/span>/)?.[1] ?? '');
}

/** The provider's next attempt at a notice, signed again as it does for each. */
async function redelivered(event: SignedEvent): Promise<SignedEvent> {
  const { signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
  const { STUB_WEBHOOK_SECRET } = await import('../../src/adapters/paymentAdapter');
  return { rawBody: event.rawBody, signature: signStripeWebhook(event.rawBody, STUB_WEBHOOK_SECRET) };
}

describe('a break in the link to the payment provider that outlasts the usual look-back', () => {
  // Defect caught: a member pays and gets nothing, while the pages an
  // administrator checks say all is well, or the days of the break are never
  // compared by any later run.
  it('is shown while it lasts, and the first run after it finds the payment made on its first day', async () => {
    const admin = await site.administrator('watching_admin');
    const earlier = await site.member('earlier_buyer');
    const buyer = await site.member('refused_notice_buyer');
    await pay(await site.logIn(earlier), await startUpgrade(await site.logIn(earlier), earlier, 'tier1'));

    // The last good night, and what an administrator reads after one.
    let adminBrowser = await site.logIn(admin);
    const goodRunAt = new Date().toISOString();
    expect(await schedulerPass()).toMatchObject({ ran: expect.arrayContaining([RECONCILE]) as string[], failed: [] });
    site.letPass(5 * MINUTE_MS);
    const before = await paymentsHealth(adminBrowser);
    expect(before).toMatchObject({ warnings: 0, refused: [] });
    expect(before.comparison).toContain(goodRunAt.slice(0, 10));
    expect(await dashboardWarns(adminBrowser)).toBe(false);
    expect(await jobLine(adminBrowser)).toMatchObject({ Runs: '1', Failures: '0' });

    // The buyer pays; the provider's notice arrives with a signature we refuse.
    let browser = await site.logIn(buyer);
    const tier0 = await tierShown(browser, buyer);
    const news = site.watch(buyer);
    const checkout = await startUpgrade(browser, buyer, 'tier1');
    const notice: SignedEvent = site.stripe.stub.buildSignedStubWebhookEvent(checkout.sessionId);
    await site.stripe.send({ ...notice, signature: 't=1,v1=not_the_signature' }, 400);
    expect((await paymentsHealth(adminBrowser)).refused, 'one refusal counted').toEqual(['1']);
    expect(await tierShown(browser, buyer)).toBe(tier0);
    expect(site.paymentsOf(buyer)).toMatchObject([{ status: 'pending', amount_cents: 1000 }]);

    // The provider stops answering, night after night.
    expectLoggedError(`${RECONCILE}: failed`);
    const { PaymentProviderUnreachableError } = await import('../../src/adapters/paymentAdapter');
    const { stub } = site.stripe;
    const answer = stub.listPaymentIntents.bind(stub);
    stub.listPaymentIntents = async () => { throw new PaymentProviderUnreachableError(); };
    try {
      for (let night = 1; night <= OUTAGE_DAYS; night += 1) {
        site.letPass(DAY_MS);
        expect((await schedulerPass()).failed, `night ${night}`).toEqual([RECONCILE]);
      }
    } finally {
      stub.listPaymentIntents = answer;
    }

    // The last day of it: the same good run is all there is, and no page calls that well.
    site.letPass(5 * MINUTE_MS);
    adminBrowser = await site.logIn(admin);
    const during = await paymentsHealth(adminBrowser);
    expect(during.warnings, 'the silence is warned of').toBe(1);
    expect(during.comparison).toContain(goodRunAt.slice(0, 10));
    expect(during.comparison, 'not the all-clear of a good night').not.toBe(before.comparison);
    expect(await dashboardWarns(adminBrowser)).toBe(true);
    const line = await jobLine(adminBrowser);
    expect(line).toMatchObject({ Runs: '1', Failures: '1' });
    expect(line!['Last outcome']).toMatch(/failed/i);
    expect(line!['Last success']).toContain(goodRunAt.slice(0, 10));
    expect(line!['Last success']).toContain(`${OUTAGE_DAYS} days`);

    // The provider answers again, and the next night looks back over all of it.
    const work = site.watchWork();
    site.letPass(DAY_MS);
    expect((await schedulerPass()).failed).toEqual([]);
    adminBrowser = await site.logIn(admin);
    const reports = await visit(adminBrowser, '/admin/payments/reports');
    expect(tableRows(reports, 'Nightly reports'), 'a report for every night').toHaveLength(1 + OUTAGE_DAYS + 1);
    const [newest] = [...reports.html.matchAll(/href="\/admin\/payments\/reports\/([^"?]+)"/g)].map((m) => m[1]);
    const report = await visit(adminBrowser, `/admin/payments/reports/${newest}`);
    const [payment] = site.paymentsOf(buyer);
    expect(report.html, 'the newest report raises the buyer\'s payment').toContain(`href="/admin/payments/${payment.id}"`);
    const run = site.db.prepare('SELECT status, details_json FROM system_job_runs WHERE id = ?')
      .get(newest) as { status: string; details_json: string };
    expect(run.status).toBe('succeeded');
    const { windowStart } = JSON.parse(run.details_json) as { windowStart: string };
    expect(windowStart <= goodRunAt, `the window opens at ${windowStart}, after the last good run`).toBe(true);
    expect(plain(report.html)).toContain(`${windowStart.slice(0, 10)} to `);

    const gaps = (site.db.prepare('SELECT id, issue_type, status FROM reconciliation_issues WHERE payment_id = ?')
      .all(payment.id) as { id: string; issue_type: string; status: string }[])
      .filter((i) => i.issue_type === 'payment_status_mismatch');
    expect(gaps).toMatchObject([{ status: 'outstanding' }]);
    expect(work().filter((w) => w.entity_id === gaps[0].id)).toMatchObject([
      { task_type: 'reconciliation_discrepancy', status: 'open' },
    ]);
    const outstanding = await visit(adminBrowser, '/admin/payments/reconciliation');
    const card = outstanding.html.split('<div class="card">').slice(1).find((c) => c.includes(gaps[0].id));
    expect(card, 'it waits on the outstanding list').toContain(`href="/admin/payments/${payment.id}"`);

    // The notice is delivered again, and the buyer has what they paid for.
    expect(news().mail, 'nothing was promised in the meantime').toEqual([]);
    await site.stripe.send(await redelivered(notice));
    browser = await site.logIn(buyer);
    expect(await tierShown(browser, buyer)).toBe('Tier 1 IFPA Member');
    expect(site.paymentsOf(buyer)).toMatchObject([{ id: payment.id, status: 'succeeded', amount_cents: 1000 }]);
    const settled = news();
    expect(settled.audit.filter((a) => a.action_type === 'tier.purchase_grant'), 'one tier grant').toHaveLength(1);
    expect(templatesOf(settled.mail), 'one receipt').toEqual(['payment_receipt_succeeded_tier1']);
  });
});
