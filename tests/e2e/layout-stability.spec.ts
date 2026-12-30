/**
 * Pages hold still while they load, and stay whole without JavaScript.
 *
 * The whole-site rendered-style check measures each page once it has settled,
 * with scripts running, so it cannot see two failures a visitor does see. A box
 * a script fills in after the first paint pushes everything below it down the
 * page while the reader is already looking at it. And a form a script rebuilds
 * hides whatever its plain-HTML fields looked like, so a fault in them shows
 * only to a visitor without JavaScript, and as a jump for everyone else while
 * the page loads.
 *
 * The clubs world map is the first case: its picture arrives by a second
 * request, so the box must hold the map's final size from the first paint and
 * must not be drawn at all where no script will fill it. The media hashtag
 * search is the second: its two fields must keep a field's height at phone
 * width before the chip script replaces them.
 *
 * The page frame holds still from page to page too: every menu section opens
 * on a banner of one height with its title on one edge, and the footer keeps
 * to that edge.
 */
import { test, expect } from '@playwright/test';
import { insertClub } from '../../src/testkit/personaRowBuilders';
import { openLiveDb } from './helpers/liveDb';

const LAPTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

test.beforeAll(() => {
  // The directory hides any club whose id carries the factory's reserved test
  // prefix, so the one club the map needs takes an ordinary id on this
  // throwaway stack's database.
  const db = openLiveDb();
  insertClub(db, { id: `club-e2e-map-${Date.now()}`, publiclyVisible: true, country: 'Canada', city: 'Map Box City' });
  db.close();
});

test('the clubs map box holds its final size before the map arrives, so the country index never moves', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ viewport: LAPTOP, baseURL: baseURL! });
  const page = await context.newPage();

  // Hold the map picture until the page has been measured without it.
  let releaseMap!: () => void;
  const mapHeld = new Promise<void>((resolve) => { releaseMap = resolve; });
  await page.route('**/img/world-map.svg*', async (route) => {
    await mapHeld;
    await route.continue();
  });

  const mapRequested = page.waitForRequest('**/img/world-map.svg*');
  await page.goto('/clubs');
  await mapRequested;

  const box = page.locator('#clubs-map');
  const index = page.locator('.club-country-index');
  const before = {
    boxHeight: (await box.boundingBox())?.height ?? 0,
    boxWidth: (await box.boundingBox())?.width ?? 0,
    indexTop: (await index.boundingBox())?.y ?? -1,
  };
  await expect(page.locator('#clubs-map-section p'), 'the line saying what the map is for shows with it').toBeVisible();
  // An empty box at this point is the jump: the map would push the index down on arrival.
  expect(before.boxHeight, 'map box is drawn at its final size before the map picture arrives').toBeGreaterThan(200);
  // Reserving the height must not shrink the map into a narrow block at one side of the page.
  const columnWidth = (await index.boundingBox())?.width ?? 0;
  expect(Math.abs(before.boxWidth - columnWidth), 'map box spans the content column like the index below it').toBeLessThanOrEqual(1);

  releaseMap();
  await expect(page.locator('#clubs-map .clubs-map-svg')).toBeVisible();
  const after = {
    boxHeight: (await box.boundingBox())?.height ?? 0,
    indexTop: (await index.boundingBox())?.y ?? -1,
  };

  expect(Math.abs(after.boxHeight - before.boxHeight), 'map box keeps its height when the map is drawn into it').toBeLessThanOrEqual(1);
  expect(Math.abs(after.indexTop - before.indexTop), 'country index stays where the reader first saw it').toBeLessThanOrEqual(1);
  await context.close();
});

test('without JavaScript the clubs page draws no empty map box, and the country index still shows', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ viewport: LAPTOP, baseURL: baseURL!, javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/clubs');

  await expect(page.locator('.club-country-index'), 'the country index is the page without the map').toBeVisible();
  await expect(page.locator('#clubs-map-section p')).toHaveCount(1);
  await expect(page.locator('#clubs-map-section'), 'no script will fill the map box, so neither it nor its line is drawn').toBeHidden();
  await context.close();
});

test('the line above the clubs map goes wherever the map goes', async ({ browser, baseURL }) => {
  // A line telling a reader to select a country on a map that is not there
  // sends them looking for something the page does not have.
  const phone = await browser.newContext({ viewport: PHONE, baseURL: baseURL! });
  const phonePage = await phone.newPage();
  await phonePage.goto('/clubs');
  await expect(phonePage.locator('.club-country-index')).toBeVisible();
  await expect(phonePage.locator('#clubs-map-section p')).toHaveCount(1);
  await expect(phonePage.locator('#clubs-map-section'), 'no map at phone width').toBeHidden();
  await phone.close();

  const laptop = await browser.newContext({ viewport: LAPTOP, baseURL: baseURL! });
  const laptopPage = await laptop.newPage();
  await laptopPage.route('**/img/world-map.svg*', (route) => route.abort());
  await laptopPage.goto('/clubs');
  await expect(laptopPage.locator('#clubs-map-section'), 'the map picture failed to load').toBeHidden();
  await expect(laptopPage.locator('.club-country-index')).toBeVisible();
  await laptop.close();
});

for (const width of [390, 768, 1280]) {
  test(`every menu section opens on a banner of one height and one title edge at ${width}px`, async ({ browser, baseURL }) => {
    // A banner that grows, shrinks or shifts between sections makes the whole
    // page jump each time a visitor picks another one from the menu.
    const context = await browser.newContext({ viewport: { width, height: 900 }, baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/');
    const paths = await page.locator('.main-nav a:not([target])')
      .evaluateAll((links) => links.map((a) => a.getAttribute('href')!));
    expect(paths.length).toBeGreaterThan(10);
    const problems: string[] = [];
    for (const path of paths) {
      await page.goto(path);
      const at = await page.evaluate(async () => {
        await document.fonts.ready;
        const frame = document.querySelector('.site-header .wrapper')!;
        const pad = parseFloat(getComputedStyle(frame).paddingLeft);
        const edge = frame.getBoundingClientRect();
        const picture = document.querySelector('.hero-mascot')?.getBoundingClientRect();
        return {
          height: document.querySelector('.hero')!.getBoundingClientRect().height,
          titleOff: document.querySelector('.hero h1')!.getBoundingClientRect().left - (edge.left + pad),
          pictureOff: picture ? picture.right - (edge.right - pad) : 0,
        };
      });
      if (Math.abs(at.height - 164) > 0.5) problems.push(`${path}: banner is ${at.height}px tall`);
      if (Math.abs(at.titleOff) > 0.5) problems.push(`${path}: title sits ${at.titleOff}px off the content's left edge`);
      if (Math.abs(at.pictureOff) > 0.5) problems.push(`${path}: picture sits ${at.pictureOff}px off the content's right edge`);
    }
    await context.close();
    expect(problems).toEqual([]);
  });
}

test('the footer lines all start on one edge, on a phone and a laptop', async ({ browser, baseURL }) => {
  // A centred legal row under left-aligned links reads as a stray second footer.
  for (const viewport of [PHONE, LAPTOP]) {
    const context = await browser.newContext({ viewport, baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/');
    const offsets = await page.evaluate(() => {
      const left = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().left;
      const edge = left('.footer-logo');
      const copy = document.createRange();
      copy.selectNodeContents(document.querySelector('.footer-copy')!);
      const copyLeft = Math.min(...[...copy.getClientRects()].map((r) => r.left));
      return { tagline: left('.footer-tagline') - edge, legal: left('.footer-legal-links a') - edge, copy: copyLeft - edge };
    });
    for (const [line, off] of Object.entries(offsets)) {
      expect(Math.abs(off), `${line} line at ${viewport.width}px`).toBeLessThanOrEqual(1);
    }
    await context.close();
  }
});

test('at phone width the plain hashtag fields keep a field height before any script replaces them', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ viewport: PHONE, baseURL: baseURL!, javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/media/browse');

  const submit = await page.locator('.browse-search-form button[type="submit"]').boundingBox();
  const fields = page.locator('.browse-search-form .browse-search-input');
  await expect(fields).toHaveCount(2);
  for (const field of await fields.all()) {
    const label = await field.getAttribute('aria-label');
    const rect = await field.boundingBox();
    // A field taller than the button beside it is the column layout reading the
    // row's flex-basis as a height: a visitor sees boxes hundreds of pixels tall.
    expect(rect?.height ?? 0, `${label} is no taller than the Browse button`).toBeLessThanOrEqual(submit?.height ?? 0);
  }
  await context.close();
});
