/**
 * The site header keeps its account links apart from the section links at
 * every width.
 *
 * The section links wrap onto as many rows as a screen needs. The account
 * links (Login, or a member's name with Admin and Logout) sit at the right of
 * the logo's row, above the left-aligned section links, or just below the logo
 * at the left edge on a screen too narrow for both, so they never end up alone
 * on a final row of the section list, and a long member name never pushes a
 * phone page sideways.
 *
 * The whole-site rendered-style check measures each page at 390px and 1280px
 * only, and the account links were orphaned at other widths (about 350px,
 * 460px and 650-700px), so this sweeps the widths where that happened beside
 * the standard ones.
 */
import { test, expect, type Page } from '@playwright/test';
import { seedAdmin } from '../fixtures/personas';
import { authenticateContext } from './helpers/wizard-auth';
import { openLiveDb } from './helpers/liveDb';

const WIDTHS = [320, 350, 390, 460, 481, 650, 680, 700, 768, 1024, 1280, 1600];

// The longest name a member can carry into the header: members take their
// names from the historical person records they claim, and the longest of
// those in the local build is 35 characters (measured 2026-12-07).
const LONGEST_REAL_NAME = 'Christopherson Montgomery-Whitfield';

interface HeaderLayout {
  sideways: number;
  accountShareRowWithSections: boolean;
  accountHeldTogether: boolean;
  accountInsideScreen: boolean;
  accountInSectionList: boolean;
  accountTextSpills: string[];
  /** How far the logo sits from the content's left edge. */
  logoOffLeft: number;
  /** How far the first section link's text sits from the content's left edge. */
  sectionsOffLeft: number;
  /** How far the account text sits from its edge: the right one on the logo's row, the left one below it. */
  accountOffEdge: number;
}

async function measureHeader(page: Page): Promise<HeaderLayout> {
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(() => {
    const de = document.documentElement;
    const auth = document.querySelector('.nav-auth')!;
    const ar = auth.getBoundingClientRect();
    const authLinks = [...auth.querySelectorAll('a, button')].map((e) => {
      const b = e.getBoundingClientRect();
      return Math.round((b.top + b.bottom) / 2);
    });
    const sections = [...document.querySelectorAll('.main-nav a')].map((e) => e.getBoundingClientRect());
    const logo = document.querySelector('.site-logo')!.getBoundingClientRect();
    const sameRow = Math.abs((ar.top + ar.bottom) / 2 - (logo.top + logo.bottom) / 2) < 4;
    const frame = document.querySelector('.site-header .wrapper')!;
    const framePad = parseFloat(getComputedStyle(frame).paddingLeft);
    const contentLeft = frame.getBoundingClientRect().left + framePad;
    const contentRight = frame.getBoundingClientRect().right - framePad;
    // The edges a reader sees are the words', inside each link's own padding.
    const textLeft = (e: Element) => e.getBoundingClientRect().left + parseFloat(getComputedStyle(e).paddingLeft);
    const textRight = (e: Element) => e.getBoundingClientRect().right - parseFloat(getComputedStyle(e).paddingRight);
    const controls = [...auth.querySelectorAll('a, button')];
    return {
      logoOffLeft: logo.left - contentLeft,
      sectionsOffLeft: textLeft(document.querySelector('.main-nav a')!) - contentLeft,
      accountOffEdge: sameRow
        ? textRight(controls[controls.length - 1]!) - contentRight
        : textLeft(controls[0]!) - contentLeft,
      sideways: de.scrollWidth - de.clientWidth,
      accountShareRowWithSections: sections.some((s) => s.top < ar.bottom - 1 && s.bottom > ar.top + 1),
      accountHeldTogether: authLinks.length > 0 && new Set(authLinks).size === 1,
      accountInsideScreen: ar.left >= -0.5 && ar.right <= de.clientWidth + 0.5,
      accountInSectionList: auth.closest('.main-nav') !== null,
      // A link squeezed narrower than its text lets the text run out over
      // its neighbour (a long name over Admin) without the page scrolling.
      accountTextSpills: [...auth.querySelectorAll('a, button')]
        .filter((e) => e.scrollWidth > e.clientWidth + 1)
        .map((e) => (e.textContent ?? '').trim()),
    };
  });
}

function problemsAt(width: number, layout: HeaderLayout): string[] {
  const p: string[] = [];
  if (layout.sideways > 0) p.push(`${width}px: page scrolls sideways by ${layout.sideways}px`);
  if (layout.accountInSectionList) p.push(`${width}px: account links sit inside the section list`);
  if (layout.accountShareRowWithSections) p.push(`${width}px: account links share a row with section links`);
  if (!layout.accountHeldTogether) p.push(`${width}px: account links split across rows`);
  if (!layout.accountInsideScreen) p.push(`${width}px: account links run off the screen`);
  for (const label of layout.accountTextSpills) p.push(`${width}px: "${label}" spills out of its link`);
  // The header lines up with the page's content below it, so the eye finds one
  // left edge and one right edge; an item off its edge reads as misplaced.
  if (Math.abs(layout.logoOffLeft) > 1) p.push(`${width}px: the logo sits ${layout.logoOffLeft}px off the left edge`);
  if (Math.abs(layout.sectionsOffLeft) > 1) p.push(`${width}px: the section links start ${layout.sectionsOffLeft}px off the left edge`);
  if (Math.abs(layout.accountOffEdge) > 1) p.push(`${width}px: the account links sit ${layout.accountOffEdge}px off their edge`);
  return p;
}

/** The header links a visitor sees underlined and a screen reader announces as current. */
async function currentLinks(page: Page): Promise<string[]> {
  return page.locator('.site-header a').evaluateAll((links) => links
    .filter((a) => getComputedStyle(a).textDecorationLine === 'underline' && a.getAttribute('aria-current') === 'true')
    .map((a) => a.getAttribute('href')!));
}

test('a signed-out visitor sees Login on the logo row, never alone at the end of the section links', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL: baseURL! });
  const page = await context.newPage();
  const problems: string[] = [];
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await expect(page.locator('.nav-auth a[href="/login"]')).toHaveCount(1);
    problems.push(...problemsAt(width, await measureHeader(page)));
  }
  expect(problems).toEqual([]);
  // With colour alone, a visitor who cannot tell the green from the text
  // colour cannot tell which section they are in.
  await page.goto('/clubs');
  expect(await currentLinks(page)).toEqual(['/clubs']);
  await context.close();
});

test('a signed-in admin with the longest real name keeps name, Admin and Logout together without pushing the page sideways', async ({ browser, baseURL }) => {
  const db = openLiveDb();
  const admin = seedAdmin(db, { overrides: { display_name: LONGEST_REAL_NAME } });
  db.close();
  const context = await browser.newContext({ baseURL: baseURL! });
  await authenticateContext(context, baseURL!, admin);
  const page = await context.newPage();
  const problems: string[] = [];
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await expect(page.locator('.nav-auth a[href="/admin"]')).toHaveCount(1);
    await expect(page.locator('.nav-auth .nav-logout-btn')).toHaveCount(1);
    problems.push(...problemsAt(width, await measureHeader(page)));
  }
  expect(problems).toEqual([]);
  await page.goto('/admin');
  expect(await currentLinks(page)).toEqual(['/admin']);
  await context.close();
});
