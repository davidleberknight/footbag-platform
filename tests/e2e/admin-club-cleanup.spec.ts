/**
 * Admin club-cleanup queue happy path in a real browser: an authenticated
 * admin loads /admin/club-cleanup and the queue renders with a candidate that
 * needs review. The browser layer proves the page's template renders and its
 * chrome (CSP, client assets) does not break the admin surface.
 */
import { test, expect } from '@playwright/test';
import { insertLegacyClubCandidate, insertTag, insertClub, insertMemberClubAffiliation } from '../fixtures/factories';
import { seedAdmin, seedTier1Member } from '../fixtures/personas';
import { isoDaysFromNow } from '../fixtures/clock';
import { openLiveDb, createAuthenticatedContext } from './helpers/wizard-auth';

function rand(): string {
  return Math.random().toString(36).slice(2, 10);
}

test('admin loads the cleanup queue with a candidate needing review', async ({ browser, baseURL }) => {
  const candidateName = `Cleanup Candidate ${rand()}`;
  const db = openLiveDb();
  const admin = seedAdmin(db, { slug: `cleanup_admin_${rand()}` });
  insertLegacyClubCandidate(db, { display_name: candidateName, classification: 'onboarding_visible' });
  db.close();

  const ctx = await createAuthenticatedContext(browser, baseURL!, admin);
  const page = await ctx.newPage();

  const res = await page.goto('/admin/club-cleanup');
  expect(res?.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1, name: /Club Cleanup Queue/i })).toBeVisible();
  // The candidate renders into a collapsible queue section, so it is present in
  // the page (attached) though not visible until its section is expanded.
  await expect(page.getByText(candidateName)).toBeAttached();

  await ctx.close();
});

test('a member reports a quiet club from its page, and an admin finds and dismisses it in the queue', async ({ browser, baseURL }) => {
  const key = `club_cmr_e2e_${rand()}`;
  const reporterName = `Report Member ${rand()}`;
  const db = openLiveDb();
  const admin = seedAdmin(db, { slug: `cleanup_admin_${rand()}` });
  const reporter = seedTier1Member(db, { slug: `cmr_reporter_${rand()}`, overrides: { display_name: reporterName } });
  const tagId = insertTag(db, { standard_type: 'club', tag_normalized: `#${key}` });
  const clubId = insertClub(db, { name: `Report Club ${rand()}`, hashtag_tag_id: tagId });
  // A member of long standing, so the club shows no recent activity and the report needs no confirmation.
  insertMemberClubAffiliation(db, reporter.memberId, clubId, { created_at: isoDaysFromNow(-900) });
  db.close();

  const memberCtx = await createAuthenticatedContext(browser, baseURL!, reporter);
  const memberPage = await memberCtx.newPage();
  await memberPage.goto(`/clubs/${key}`);
  await memberPage.locator('#club_report_note').fill('The club stopped meeting last year.');
  await memberPage.locator('#club-report-form button[type="submit"]').click();
  // The report landed: the page now offers Withdraw in place of the form.
  await expect(memberPage.locator('#club-report-withdraw-form')).toBeVisible();
  await expect(memberPage.locator('#club-report-form')).toHaveCount(0);
  await memberCtx.close();

  const adminCtx = await createAuthenticatedContext(browser, baseURL!, admin);
  const page = await adminCtx.newPage();
  await page.goto('/admin/club-cleanup');
  const dismiss = page.locator(`form[action="/admin/club-cleanup/${clubId}/resolve"]:has(input[name="action"][value="dismiss"])`);
  const group = page.locator('details.cleanup-group', { has: dismiss });
  await group.locator('summary').click();
  // The admin sees who reported the club, beside a one-click Dismiss.
  await expect(group.getByText(reporterName)).toBeVisible();
  await dismiss.locator('button').click();
  await expect(page).toHaveURL(/\/admin\/club-cleanup/);
  await expect(dismiss).toHaveCount(0);
  await adminCtx.close();
});

test('unauthenticated visitor is sent to login instead of the cleanup queue', async ({ page }) => {
  await page.goto('/admin/club-cleanup');
  // The auth gate redirects an anonymous visitor to login rather than serving the queue.
  await expect(page).toHaveURL(/\/login/);
});
