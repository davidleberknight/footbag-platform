// verify-data-rights-browser.ts
//
// The browser half of scripts/verify-data-rights.sh, which owns the target and
// the choice of record: it builds a throwaway member on a past player's record
// through the test sign-in route, then, as that member, downloads the member's
// data and deletes the account, and reads that the old sign-in is refused and
// that the player's name in an event result opens the history page.
//
// It deletes an account only from a session opened by signing in with the
// built account's own synthetic address, and only after the downloaded file
// names that address. The test sign-in route reuses whoever already claimed a
// record, so its session alone never proves whose account it is.
//
// Usage: tsx scripts/internal/verify-data-rights-browser.ts <site address> <record id>
import { readFile } from 'node:fs/promises';
import { chromium, type Browser, type Page } from '@playwright/test';
import { REAL_CLAIM_PASSWORD, realClaimEmail } from '../../src/testkit/realClaimLogin';

/** How many of the player's events are read before giving up on finding their name. */
const EVENTS_TRIED = 8;

/** Signs in through the form and returns the path the browser ends on. */
async function signIn(page: Page, email: string): Promise<{ path: string; status: number }> {
  await page.goto('/login');
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', REAL_CLAIM_PASSWORD);
  // A refusal answers at the same address, so only the new page shows it landed.
  const [landed] = await Promise.all([
    page.waitForNavigation(),
    page.click('form:has(input[name="password"]) button[type="submit"]'),
  ]);
  return { path: new URL(page.url()).pathname, status: landed?.status() ?? 0 };
}

/** The names that link to `href` in an event page's own content. */
async function namesLinkedTo(page: Page, event: string, href: string): Promise<string[]> {
  const answer = await page.goto(event);
  if (!answer?.ok()) return [];
  return page.locator(`main a[href="${href}"]`).allTextContents();
}

export async function proveDataRights(
  browser: Browser, base: string, record: string, say: (line: string) => void,
): Promise<void> {
  const email = realClaimEmail(record);
  const open = async () => (await browser.newContext({ baseURL: base, acceptDownloads: true })).newPage();

  const builder = await open();
  const built = await builder.goto(`/dev/build-claim?as=${encodeURIComponent(record)}`);
  const profile = new URL(builder.url()).pathname;
  if (!built?.ok() || !/^\/members\/[a-z0-9_]+$/.test(profile)) {
    throw new Error(`no test account was built on record ${record}: the site answered ${built?.status()} at ${profile}. Nothing was deleted.`);
  }
  await builder.context().close();

  const member = await open();
  const first = await signIn(member, email);
  if (first.path !== profile) {
    throw new Error(`the account on record ${record} does not sign in as the test account this run builds (${first.status} at ${first.path}), so it may be a person's. Nothing was deleted.`);
  }
  say(`a test member signs in at ${profile}, built on record ${record}`);

  const hrefs = await member.locator('main a[href^="/events/event_"]')
    .evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
  const visitor = await open();
  let event = '';
  let names: string[] = [];
  for (const href of [...new Set(hrefs)].slice(0, EVENTS_TRIED)) {
    names = await namesLinkedTo(visitor, href, profile);
    if (names.length > 0) { event = href; break; }
  }
  if (!event) throw new Error(`no event result links to ${profile}, so there is nothing to read after the deletion. Nothing was deleted.`);

  const [download] = await Promise.all([
    member.waitForEvent('download'),
    member.click(`a[href="${profile}/download"]`),
  ]);
  let data: { exportedAt?: string; member?: { login_email?: string; slug?: string } };
  try {
    data = JSON.parse(await readFile(await download.path(), 'utf8'));
  } catch {
    throw new Error('Download my data did not give a JSON file. Nothing was deleted.');
  }
  if (!data.exportedAt || data.member?.login_email !== email || `/members/${data.member?.slug}` !== profile) {
    throw new Error('the downloaded file does not name the test account this run built. Nothing was deleted.');
  }
  say('Download my data gives the member a JSON file naming them');

  await member.goto(`${profile}/delete`);
  const deleted = member.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `${profile}/delete`);
  await member.click(`form[action="${profile}/delete"] button[type="submit"]`);
  const status = (await deleted).status();
  if (status >= 400) throw new Error(`the deletion was refused with ${status}; the test account on record ${record} is still there.`);

  const again = await open();
  const second = await signIn(again, email);
  if (second.status === 429 || second.status >= 500) {
    throw new Error(`the sign-in after the deletion was not judged: the site answered ${second.status}.`);
  }
  if (second.path !== '/login' || !(await again.locator('main [role="alert"]').first().isVisible())) {
    throw new Error(`the deleted account's sign-in was not refused: it ended at ${second.path}.`);
  }
  say('the deleted account can no longer sign in');

  const left = await namesLinkedTo(visitor, event, profile);
  if (left.length > 0) throw new Error(`${event} still links the player to the deleted member's page.`);
  for (const name of new Set(names.map((n) => n.trim()))) {
    const href = (await visitor.locator('main a[href^="/history/"]').filter({ hasText: name })
      .evaluateAll((links) => links.map((a) => a.getAttribute('href'))))[0];
    if (!href) throw new Error(`${event} does not link the player to a history page after the deletion.`);
    const history = await visitor.request.get(href);
    if (!history.ok()) throw new Error(`the player's history page ${href} answered ${history.status()}.`);
  }
  say(`the player's name in ${event} opens the history page`);
}

async function main(): Promise<number> {
  const [base, record] = process.argv.slice(2);
  if (!base || !record) {
    console.error('usage: verify-data-rights-browser.ts <site address> <record id>');
    return 2;
  }
  const browser = await chromium.launch();
  try {
    await proveDataRights(browser, base, record, (line) => console.log(`  ok    ${line}`));
    return 0;
  } catch (err) {
    console.error(`ERROR: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`);
    return 1;
  } finally {
    await browser.close();
  }
}

if (require.main === module) void main().then((code) => { process.exitCode = code; });
