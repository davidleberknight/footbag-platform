/**
 * Who runs the site, followed whole: how it is recovered when every
 * administrator has gone quiet, and how the role is given to a member and taken
 * away again. Each person logs in on the login page and acts through the forms
 * their pages render, and the daily job that notices a lost administrator runs
 * through its registry entry.
 */
import { describe, it, expect, vi } from 'vitest';
import { usePaymentSite, templatesOf, type AuditRow, type Person, type WorkItem } from '../fixtures/paymentJourney';
import { Browser, decode, theForm, type Page } from '../fixtures/formBrowser';
import { insertMailingListSubscription, insertMemberTierGrant } from '../fixtures/factories';
import { DAY_MS, HOUR_MS, isoFromNow } from '../fixtures/clock';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { expectLoggedError } from '../setup-env';

// Months pass in the recovery, so the suite starts far enough back to end before today.
const site = usePaymentSite('7862', { startDaysAgo: 365 });

const LOSS_JOB = 'SYS_Detect_Admin_Loss';
const LOSS_TASK = 'admin_loss_recruitment';
const NONE_LEFT = 'admin.none_left';
const ROLES = '/admin/admin-roles';
const CLAIM = '/admin/bootstrap-claim';
const TOKEN_PARAM = '/footbag/development/app/bootstrap/admin_token';

const text = (html: string): string => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const holdsRole = (who: Person): boolean =>
  theOnlyRow<{ is_admin: number }>(site.db, rowPin('members', 'id = ?', [who.id])).is_admin === 1;
const tierOf = (who: Person): string =>
  theOnlyRow<{ tier_status: string }>(site.db, rowPin('member_tier_current', 'member_id = ?', [who.id])).tier_status;
const subscribed = (who: Person, list: string): string => theOnlyRow<{ status: string }>(
  site.db, rowPin('mailing_list_subscriptions', 'member_id = ? AND mailing_list_id = ?', [who.id, list]),
).status;
const lossItem = (who: Person): WorkItem =>
  theOnlyRow<WorkItem>(site.db, rowPin('work_queue_items', 'task_type = ? AND entity_id = ?', [LOSS_TASK, who.id]));

const auditOf = (rows: AuditRow[], action: string): AuditRow => {
  const found = rows.filter((r) => r.action_type === action);
  expect(found, action).toHaveLength(1);
  return found[0];
};

/** Run the daily check, and count the operator alarms that run raised. */
async function dailyCheck(): Promise<number> {
  const { logger } = await import('../../src/config/logger');
  const alarms = () => vi.mocked(logger.error).mock.calls.filter(([line]) => line === NONE_LEFT).length;
  const before = alarms();
  await site.runJob(LOSS_JOB);
  return alarms() - before;
}

/** Choose a member in the grant form's picker: search the name, press Choose. */
async function choosing(browser: Browser, who: Person): Promise<Page> {
  const action = `${ROLES}/grant`;
  const pressing = (page: Page, kind: string) => {
    const form = theForm(page, action);
    const found = form.fields.filter((f) => f.name === 'pick' && f.value.startsWith(kind));
    expect(found, `one ${kind} control`).toHaveLength(1);
    return { form, pick: found[0].value };
  };
  const open = pressing(await browser.visit(ROLES), 'search:');
  const hits = pressing(await browser.submit(open.form, { pick: open.pick, pick_q: who.name }), 'choose:');
  return browser.submit(hits.form, { pick: hits.pick });
}

/** Revoke from the list of administrators, through the confirm page. */
async function revoke(browser: Browser, who: Person, reason: string): Promise<void> {
  const action = `${ROLES}/${who.id}/revoke`;
  const form = theForm(await browser.visit(ROLES), action);
  expect(form.fields.find((f) => f.name === 'reason')?.required, 'a reason is mandatory').toBe(true);
  const review = await browser.submit(form, { reason });
  expect(holdsRole(who), 'nothing changes before the confirmation').toBe(true);
  expect((await browser.submit(theForm(review, `${action}/confirm`))).path).toBe(ROLES);
}

/** Mark a lost administrator's queue item reviewed, on the item's own page. */
const dismiss = (browser: Browser, page: Page, item: WorkItem): Promise<Page> =>
  browser.submit(theForm(page, `/admin/work-queue/${item.id}/dismiss`));

describe('every administrator has gone quiet', () => {
  // Defects caught: a site with nobody to run it that tells nobody; a recovery
  // refused because the lost administrators still hold the role, or one that
  // removes them, leaves no reason, or can be used twice; and a new
  // administrator whose own sign-in does not stop the alarm.
  it('alarms the operator, lets the named member claim the role and settle the lost, then falls silent', async () => {
    const quiet = await site.administrator('quinn_quiet');
    const away = await site.administrator('alva_away');
    const named = await site.member('nora_named');
    await site.logIn(quiet);
    await site.logIn(away);
    expect(await dailyCheck(), 'both signed in today').toBe(0);

    // Past the 180 days an administrator may go without signing in.
    site.letPass(190 * DAY_MS);
    expectLoggedError(NONE_LEFT);
    expect(await dailyCheck()).toBe(1);
    expect([lossItem(quiet).status, lossItem(away).status]).toEqual(['open', 'open']);

    // The operator stores a token for one member, as the script does.
    const reason = 'No administrator has answered; the president asked for this.';
    const token = 'one-shot-recovery-token';
    const { getSecretsAdapter, getStubSecretsAdapterForTests } = await import('../../src/adapters/secretsAdapter');
    getSecretsAdapter();
    const store = getStubSecretsAdapterForTests()!;
    store.setSecret(TOKEN_PARAM, JSON.stringify({
      token, member: named.slug, reason, expires_at: isoFromNow(24 * HOUR_MS),
    }));
    const holders = (site.db.prepare('SELECT id FROM members WHERE is_admin = 1').all() as { id: string }[]).map((r) => r.id);
    expect(holders).toEqual(expect.arrayContaining([quiet.id, away.id]));

    const theirs = site.watch(named);
    const quietNews = site.watch(quiet);
    const awayNews = site.watch(away);
    const browser = await site.logIn(named);
    expect((await browser.visit(ROLES)).status).toBe(403);
    const claimed = await browser.submit(theForm(await browser.visit(CLAIM), CLAIM), { token });
    expect([claimed.status, claimed.path]).toEqual([200, CLAIM]);

    expect([holdsRole(named), tierOf(named)]).toEqual([true, 'tier2']);
    expect([holdsRole(quiet), holdsRole(away)], 'a claim removes nobody').toEqual([true, true]);
    const news = theirs();
    expect(templatesOf(news.mail)).toEqual(['admin_role_granted']);
    expect(templatesOf(quietNews().mail)).toEqual(['admin_added_by_recovery']);
    expect(templatesOf(awayNews().mail)).toEqual(['admin_added_by_recovery']);
    const grant = auditOf(news.audit, 'admin.bootstrap_grant');
    expect(grant.reason_text).toBe(reason);
    const recorded = JSON.parse(grant.metadata_json) as { existing_admins: { member_id: string }[] };
    expect(recorded.existing_admins.map((a) => a.member_id).sort()).toEqual([...holders].sort());

    // The token was good for one use.
    expect(await store.getAbsolute(TOKEN_PARAM)).toBeUndefined();
    const again = await browser.submit(theForm(await browser.visit(CLAIM), CLAIM), { token });
    expect(again.status).toBe(422);
    expect(theirs()).toMatchObject({ mail: [], audit: [] });

    // In the login they already had, they settle the two who were lost.
    await revoke(browser, quiet, 'Has left the sport');
    expect([holdsRole(quiet), holdsRole(away)]).toEqual([false, true]);
    expect(auditOf(quietNews().audit, 'admin.role_revoked')).toMatchObject({
      actor_member_id: named.id, reason_text: 'Has left the sport',
    });
    const awayItem = lossItem(away);
    await dismiss(browser, await browser.visit(`/admin/work-queue/${awayItem.id}`), awayItem);

    site.letPass(DAY_MS);
    const raised = site.watchWork();
    expect(await dailyCheck(), 'the new administrator has signed in').toBe(0);
    // The one still holding the role was settled by hand, so stays settled.
    expect(raised()).toEqual([]);
    expect(lossItem(away).status).toBe('dismissed');
  });
});

describe('a member joins the administrators and leaves them', () => {
  // Defects caught: a login that keeps the admin pages after the role is gone;
  // a role change nobody is told of or that the log cannot pin on anyone; a
  // revoked administrator still sent the alerts, or cut off from their other
  // mail; and a team that is never told it has lost somebody.
  it('is told, recorded and let in, then told, recorded and shut out, while a colleague settles the loss', async () => {
    const granter = await site.administrator('greta_granter');
    const colleague = await site.administrator('colin_colleague');
    const member = await site.member('mira_member');
    insertMemberTierGrant(site.db, { member_id: member.id, new_tier_status: 'tier1' });
    insertMailingListSubscription(site.db, { member_id: member.id, list_slug: 'all-members' });

    const granting = await site.logIn(granter);
    const colleagues = await site.logIn(colleague);
    const theirs = await site.logIn(member);
    const news = site.watch(member);
    expect((await theirs.visit(ROLES)).status).toBe(403);

    const review = await granting.submit(theForm(await choosing(granting, member), `${ROLES}/grant`), {
      reason: 'Volunteered to help with events',
    });
    expect(holdsRole(member), 'nothing changes before the confirmation').toBe(false);
    site.letPass(HOUR_MS);
    expect((await granting.submit(theForm(review, `${ROLES}/grant/confirm`))).path).toBe(ROLES);

    const joined = news();
    expect(templatesOf(joined.mail)).toEqual(['admin_role_granted']);
    const granted = auditOf(joined.audit, 'admin.role_granted');
    expect(granted).toMatchObject({
      actor_type: 'admin', actor_member_id: granter.id, reason_text: 'Volunteered to help with events',
    });
    expect(JSON.parse(granted.metadata_json)).toMatchObject({ tier_from: 'tier1', tier_to: 'tier2' });
    expect([holdsRole(member), tierOf(member)]).toEqual([true, 'tier2']);
    expect(subscribed(member, 'admin-alerts')).toBe('subscribed');
    expect((await theirs.visit(ROLES)).status).toBe(200);
    expect((await theirs.visit('/admin/work-queue')).status).toBe(200);

    await site.deliverMail();
    const work = site.watchWork();
    const colleagueNews = site.watch(colleague);
    site.letPass(HOUR_MS);
    await revoke(granting, member, 'Stepping back for a while');

    const parted = news();
    expect(templatesOf(parted.mail)).toEqual(['admin_role_revoked']);
    // The email says only that the role was taken away; the reason is for the log.
    expect(parted.mail.map((m) => m.body_text).join()).not.toContain('Stepping back');
    expect(auditOf(parted.audit, 'admin.role_revoked')).toMatchObject({
      actor_type: 'admin', actor_member_id: granter.id, reason_text: 'Stepping back for a while',
    });
    expect([holdsRole(member), tierOf(member)]).toEqual([false, 'tier2']);
    expect([subscribed(member, 'admin-alerts'), subscribed(member, 'all-members')]).toEqual(['unsubscribed', 'subscribed']);
    expect((await theirs.visit(ROLES)).status).toBe(403);
    expect((await theirs.visit('/admin/work-queue')).status).toBe(403);
    expect((await site.profile(theirs, member)).path, 'still logged in').toBe(`/members/${member.slug}`);

    // The colleague follows the alert to the item, and learns there who and why.
    const item = lossItem(member);
    expect(work().map((w) => w.id)).toEqual([item.id]);
    expect(templatesOf(colleagueNews().mail)).toEqual([LOSS_TASK]);
    const alerts = (await site.deliverMail()).filter((m) => m.to === colleague.email);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].bodyText).not.toContain(member.name);
    const link = alerts[0].bodyText.match(/https?:\/\/[^\s/]+(\/admin\/work-queue\/[\w-]+)/)?.[1];
    expect(link).toBe(`/admin/work-queue/${item.id}`);
    const page = await colleagues.visit(link!);
    expect(text(page.html)).toContain(member.name);
    expect(item.reason_text).toMatch(/revoked/);
    expect(text(page.html)).toContain(item.reason_text);

    await dismiss(colleagues, page, item);
    expect(site.workItem(item.id)).toMatchObject({ status: 'dismissed', resolved_by_member_id: colleague.id });
    const settled = news();
    expect(settled.mail).toEqual([]);
    expect(auditOf(theDismissals(item, member), 'admin.loss_alert_dismissed').actor_member_id).toBe(colleague.id);

    site.letPass(DAY_MS);
    expect(await dailyCheck()).toBe(0);
    expect(work()).toEqual([]);
    expect(lossItem(member).status).toBe('dismissed');
  });
});

/** The dismissal's audit rows, whether filed against the item or the member. */
function theDismissals(item: WorkItem, who: Person): AuditRow[] {
  return site.db.prepare(
    "SELECT * FROM audit_entries WHERE action_type = 'admin.loss_alert_dismissed' AND entity_id IN (?, ?)",
  ).all(item.id, who.id) as AuditRow[];
}
