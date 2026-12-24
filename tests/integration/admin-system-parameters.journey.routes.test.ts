/**
 * An administrator changes how often the Treasurer is written to and how long
 * the audit log is kept, the scheduled jobs follow both without a deploy, and a
 * colleague finds the change explained.
 *
 * Stories: A_Configure_System_Parameters, A_Reconcile_Payments, A_View_Audit_Logs,
 * SYS_Reconciliation_Digest, SYS_Purge_Audit_Entries.
 */
import { describe, it, expect } from 'vitest';
import { DAY_MS, isoDaysAgo } from '../fixtures/clock';
import { insertAuditEntry } from '../fixtures/factories';
import { decode, theForm, type Browser, type Page } from '../fixtures/formBrowser';
import { usePaymentSite, tableRows } from '../fixtures/paymentJourney';

const START_DAYS_AGO = 20;
const site = usePaymentSite('7594', { startDaysAgo: START_DAYS_AGO });

const PARAMETERS = '/admin/system-parameters';
const TREASURER = 'ifpa-treasurer@footbag.org';

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const visit = async (browser: Browser, path: string): Promise<Page> => {
  const page = await browser.visit(path);
  expect(page.status, path).toBe(200);
  return page;
};

/** The entries an audit log page shows, each as its text. */
const entriesOn = (page: Page) => page.html.split('<div class="card mb-2">').slice(1).map(plain);

/** One tick of the worker's scheduler. Returns how many summaries it sent the Treasurer. */
async function summariesFromPass(): Promise<number> {
  const { runDueJobs } = await import('../../src/services/jobRegistry');
  const pass = await runDueJobs({ now: new Date(), reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }) });
  expect(pass.failed).toEqual([]);
  return (await site.deliverMail()).filter((m) => m.to === TREASURER).length;
}

describe('settings an administrator changes from the page', () => {
  // Defect caught: a change is saved and ignored, so the Treasurer is written to
  // on the old interval or history the administrators chose to keep is deleted
  // for good; or nobody can tell afterwards who changed it and why.
  it('are followed by the next runs of the jobs, and explained to a colleague in the audit log', async () => {
    const admin = await site.administrator('configuring_admin');
    const colleague = await site.administrator('asking_admin');
    const member = await site.member('long_standing_member');
    // To the job, on a clock 20 days back, these are 2580 and 3080 days old: the
    // default of 2555 days would delete both, and 3000 deletes the second only.
    const kept = 'Honorary tier recorded in the spring';
    const expired = 'Tier corrected in the first year';
    for (const [realDays, reason] of [[2600, kept], [3100, expired]] as const) {
      insertAuditEntry(site.db, {
        action_type: 'tier.admin_override', actor_type: 'admin', actor_member_id: admin.id,
        entity_type: 'member', entity_id: member.id, reason_text: reason,
        occurred_at: isoDaysAgo(realDays - START_DAYS_AGO),
      });
    }
    const historyOf = async (browser: Browser) => {
      const record = await visit(browser, `/admin/members/${member.id}`);
      const way = [...record.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]))
        .find((h) => h.startsWith('/admin/audit-log?') && h.includes(member.id));
      expect(way, 'the member record leads to its history').toBeDefined();
      const shown = entriesOn(await visit(browser, way!));
      return [kept, expired].map((reason) => shown.filter((e) => e.includes(reason)).length);
    };

    const browser = await site.logIn(admin);
    expect(await historyOf(browser), 'the whole span is shown').toEqual([1, 1]);
    const reason = 'Treasurer asked for weekly figures; board keeps records longer';
    const saved = await browser.submit(theForm(await visit(browser, PARAMETERS), PARAMETERS), {
      reconciliation_summary_interval_days: '7', audit_retention_days: '3000', reason,
    });
    expect([saved.status, saved.path]).toEqual([200, PARAMETERS]);

    // The first pass sends a summary; six days on it is too soon, eight days on it is due.
    expect(await summariesFromPass(), 'first pass').toBe(1);
    site.letPass(6 * DAY_MS);
    expect(await summariesFromPass(), 'six days later').toBe(0);
    site.letPass(2 * DAY_MS);
    expect(await summariesFromPass(), 'eight days later').toBe(1);
    const lastSent = Date.now();

    // The colleague who asks why.
    const other = await site.logIn(colleague);
    const digest = plain((await visit(other, '/admin/payments/reports')).html.match(/<tbody>([\s\S]*?)<\/tbody>/)![1]);
    expect(digest).toContain(TREASURER);
    expect(digest).toMatch(/\b7 days\b/);
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    expect(digest.match(/\d{4}-\d{2}-\d{2}/g), 'last sent, and next due 7 days on').toEqual([
      day(lastSent), day(lastSent + 7 * DAY_MS),
    ]);
    expect(await historyOf(other), 'the older entry alone is gone').toEqual([1, 0]);

    const changes = entriesOn(await visit(other, '/admin/audit-log?category=configuration')).filter((e) => e.includes(reason));
    expect(changes).toHaveLength(2);
    for (const [key, was, now] of [
      ['reconciliation_summary_interval_days', 30, 7], ['audit_retention_days', 2555, 3000],
    ] as const) {
      const entry = changes.filter((e) => e.includes(`system_config:${key}`));
      expect(entry, key).toHaveLength(1);
      for (const part of [admin.name, `previousValue=${was}`, `newValue=${now}`]) expect(entry[0]).toContain(part);
    }

    // The settings page itself holds the new values for whoever opens it next.
    const fields = theForm(await visit(other, PARAMETERS), PARAMETERS).fields;
    expect(fields.filter((f) => f.type === 'text' && /^(reconciliation_summary_interval|audit_retention)_days$/.test(f.name))
      .map((f) => [f.name, f.value]).sort()).toEqual([
      ['audit_retention_days', '3000'], ['reconciliation_summary_interval_days', '7'],
    ]);
  });
});
