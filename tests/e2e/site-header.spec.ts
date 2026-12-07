/**
 * The site header keeps its account links apart from the section links at
 * every width.
 *
 * The section links wrap onto as many rows as a screen needs. The account
 * links (Login, or a member's name with Admin and Logout) sit beside the logo,
 * the two centred together as one group above the centred section links, or
 * just below the logo on a screen too narrow for both, so they never
 * end up alone on a final row of the section list, and a long member name
 * never pushes a phone page sideways.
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

const WIDTHS = [320, 350, 390, 460, 650, 680, 700, 768, 1280, 1600];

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
  /** How far the logo-and-account pair's midpoint sits from the screen's centre, when they share a row. */
  pairOffCentre: number | null;
  /** The space between the logo and the account links, when they share a row. */
  pairGap: number | null;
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
    const pairMid = (Math.min(logo.left, ar.left) + Math.max(logo.right, ar.right)) / 2;
    return {
      pairOffCentre: sameRow ? Math.abs(pairMid - de.clientWidth / 2) : null,
      pairGap: sameRow ? ar.left - logo.right : null,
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
  // The pair reads as one group only while it sits close together and centred
  // above the centred section links; spread to the row's two ends, it reads as
  // two stray items, and its midpoint alone cannot tell, since a spread pair
  // is still centred about the screen.
  if (layout.pairOffCentre !== null && layout.pairOffCentre > 20) {
    p.push(`${width}px: logo and account links sit ${Math.round(layout.pairOffCentre)}px off centre`);
  }
  if (layout.pairGap !== null && layout.pairGap > 48) {
    p.push(`${width}px: logo and account links sit ${Math.round(layout.pairGap)}px apart`);
  }
  return p;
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
  await context.close();
  expect(problems).toEqual([]);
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
  await context.close();
  expect(problems).toEqual([]);
});
