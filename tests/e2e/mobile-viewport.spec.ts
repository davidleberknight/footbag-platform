/**
 * Phone-width checks the whole-site rendered-style check cannot make, because
 * they need a page in a seeded state or a control that must be reachable.
 * Page fit for every view, the freestyle pages and the longest real trick row
 * among them, is the rendered-style check's job.
 *
 * One spec drives every onboarding step at phone width, asserting each
 * step's answer controls sit inside the screen so a registrant on a phone can
 * finish signing up.
 *
 * A second spec holds the freestyle record tables to a phone screen: unlike a
 * wide results table, a record table fits without scrolling inside its box,
 * which the rendered-style check does not measure.
 *
 * A third spec covers the two authenticated pages whose tables carry controls
 * in their rightmost columns: the member payment history and the gallery
 * editor. There the contract is stronger than "no overflow" — the table has to
 * scroll inside its own container, because a clipped table leaves the cancel
 * and row-action controls present in the DOM and unreachable on a phone.
 *
 * A fourth spec puts the longest kind of hashtag on the media item page, in the
 * Browse results line, and in the Share Media hashtag field and gallery
 * preview, which no page the rendered-style check measures shows. In a gallery
 * table, which scrolls in its own box, an ordinary hashtag stays on one line.
 */
import { test, expect } from '@playwright/test';
import { seedTier1Member } from '../fixtures/personas';
import {
  insertPersonaNamedGallery,
  insertRecurringDonationSubscription,
} from '../../src/testkit/personaRowBuilders';
import { insertFreestyleRecord, insertMediaItem } from '../fixtures/factories';
import { authenticateContext } from './helpers/wizard-auth';
import { openLiveDb } from './helpers/liveDb';
import {
  seedMemberMidWizard,
  seedMemberWithEveryCardKind,
  seedMemberWithClubCards,
  seedTier0Member as seedPendingTier0,
  completeThroughLegacyClaim,
} from './helpers/onboarding';
import type { Persona } from '../fixtures/personas';

const PHONE = { width: 390, height: 844 };

test('every onboarding step is usable at phone width with its submit control reachable', async ({ browser, baseURL }) => {
  // A registrant on a phone has to be able to finish signing up: every step's
  // answer control must sit inside the screen, and no step may scroll sideways.
  const db = openLiveDb();
  const details = seedMemberMidWizard(db, { slug: `e2e_mob_pd_${Date.now()}` });
  const claim = seedMemberWithEveryCardKind(db);
  const club = seedMemberWithClubCards(db, { clubCount: 1 });
  const wrap = seedPendingTier0(db, { slug: `e2e_mob_wrap_${Date.now()}` });
  completeThroughLegacyClaim(db, wrap.memberId);
  db.close();

  const steps: Array<[Persona, string, RegExp]> = [
    [details, '/register/wizard/personal_details', /Save and (Continue|Complete) Onboarding/],
    [claim, '/register/wizard/legacy_claim', /This Is Me, Link My History|Review and Claim These Results|This Is Me, I Used the Surname|I Never Had an Old Account|I Had One but Cannot Find It|Add Old Email|Add Former Name/],
    [club, '/register/wizard/club_affiliations', /Save Answers/],
    [wrap, '/register/wizard/club_affiliations', /Finish Without a Club/],
  ];
  const problems: string[] = [];
  for (const [persona, stepPath, controls] of steps) {
    const context = await browser.newContext({ viewport: PHONE, baseURL: baseURL! });
    await authenticateContext(context, baseURL!, persona);
    const page = await context.newPage();
    await page.goto(stepPath);
    await expect(page, `${stepPath} renders where requested`).toHaveURL(new RegExp(`${stepPath}$`));

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    if (scrollWidth > PHONE.width + 1) problems.push(`${stepPath}: scrollWidth ${scrollWidth} > ${PHONE.width}`);

    const buttons = page.locator('main button, main a.btn').filter({ hasText: controls });
    const count = await buttons.count();
    if (count === 0) problems.push(`${stepPath}: no answer control rendered`);
    for (let i = 0; i < count; i++) {
      const box = await buttons.nth(i).boundingBox();
      if (!box || box.x < 0 || box.x + box.width > PHONE.width + 1) {
        problems.push(`${stepPath}: "${(await buttons.nth(i).textContent())?.trim()}" lies outside the screen`);
      }
    }
    await context.close();
  }
  expect(problems.join('\n'), `onboarding steps at phone width:\n${problems.join('\n')}`).toBe('');
});

test('freestyle record tables fit a phone screen without scrolling inside their box', async ({ browser, baseURL }) => {
  // A phone reader sees every column of a record at a glance: the table must not
  // need sideways scrolling inside its box. The holder name is as long as the
  // longest real one among the records (17 characters, "Krzysztof Sobotka").
  const db = openLiveDb();
  const holder = 'Krzysztofa Sobota';
  insertFreestyleRecord(db, {
    id: `fr-e2e-phone-${Date.now()}`,
    display_name: holder,
    trick_name: 'Alpine PLO',
    value_numeric: 24,
    adds_count: 4,
    achieved_date: '2010-06-01',
    date_precision: 'month',
    video_url: 'https://www.youtube.com/watch?v=e2ephonewidth',
  });
  db.close();

  const context = await browser.newContext({ viewport: PHONE, baseURL: baseURL! });
  const page = await context.newPage();
  await page.goto('/freestyle/records');
  await expect(page.locator('.records-by-trick').filter({ hasText: holder }), 'the seeded record renders').toHaveCount(1);
  // The ADD and date a phone has no columns for are still there to read, and a wider
  // screen, which has the columns, does not repeat them.
  const row = page.locator('.records-by-trick tbody tr').filter({ hasText: holder });
  const facts = row.locator('.record-phone-facts');
  await expect(facts).toBeVisible();
  await expect(facts).toHaveText(/^\d+ ADD · June 2010$/);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(facts).toBeHidden();
  await expect(row.locator('.col-date')).toBeVisible();
  await page.setViewportSize(PHONE);
  const scrolling = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.records-table-wrap'))
      .filter((el) => el.querySelector('.records-by-trick') && el.scrollWidth > el.clientWidth + 1)
      .map((el) => `${el.getAttribute('aria-label')}: ${el.scrollWidth - el.clientWidth}px`),
  );
  await context.close();
  expect(scrolling.join('\n'), `record tables wider than a phone screen:\n${scrolling.join('\n')}`).toBe('');
});

test('member payment history and gallery editor render at phone width with their controls reachable', { tag: ['@smoke'] }, async ({ browser, baseURL }) => {
  // Both pages carry a wide table whose last columns hold the controls: the
  // cancel-recurring-donation button, and the per-gallery row actions. Clipped
  // rather than scrolled, those controls exist in the DOM and cannot be reached
  // on a phone, which is a functional failure rather than a cosmetic one.
  const db = openLiveDb();
  const slug = `e2e_mobile_tables_${Date.now()}`;
  const persona = seedTier1Member(db, { slug });
  insertRecurringDonationSubscription(db, {
    member_id: persona.memberId,
    status: 'active',
    amount_cents: 2500,
    donation_note: 'Phone-width layout check',
  });
  insertPersonaNamedGallery(db, {
    galleryId: `gal_${slug}`,
    ownerMemberId: persona.memberId,
    ownerSlug: slug,
    name: 'Phone Width Gallery',
  });
  db.close();

  const context = await browser.newContext({ viewport: PHONE, baseURL: baseURL! });
  await authenticateContext(context, baseURL!, persona);
  const page = await context.newPage();

  const overflows: string[] = [];
  for (const mobilePath of [`/members/${slug}/payments`, `/members/${slug}/galleries`]) {
    const res = await page.goto(mobilePath);
    expect(res?.status() ?? 500, `${mobilePath} status`).toBeLessThan(500);
    await expect(page.locator('h1').first(), `${mobilePath} h1`).toBeVisible();

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    if (scrollWidth > PHONE.width + 1) {
      overflows.push(`${mobilePath}: scrollWidth ${scrollWidth} > ${PHONE.width}`);
    }

    // The wide table scrolls inside its own container. Without the wrapper this
    // is zero, which is what "clipped and unreachable" looks like in the DOM.
    const wrapperScrolls = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.records-table-wrap')).some(
        (el) => el.scrollWidth > el.clientWidth,
      ),
    );
    expect(wrapperScrolls, `${mobilePath}: wide table should scroll inside .records-table-wrap`).toBe(true);
  }

  // The control furthest from the left edge on each page is reachable by
  // scrolling its own container, not the document.
  await page.goto(`/members/${slug}/payments`);
  await expect(page.getByRole('link', { name: /Cancel Recurring Donation/i })).toBeVisible();

  await context.close();
  expect(overflows.join('\n'), `horizontal document overflow at phone width:\n${overflows.join('\n')}`).toBe('');
});

test('a hashtag longer than a phone is wide stays inside the media item page and Share Media', async ({ browser, baseURL }) => {
  // An event's full name as one hashtag has no space to break at. It must break
  // inside its chip, or the whole page scrolls sideways and the chip's remove
  // button leaves the screen. The longest hashtag held is 83 characters.
  const longTag = '#the_annual_western_states_footbag_championships_and_family_picnic_at_golden_gate_pa';
  expect(longTag.length).toBeGreaterThanOrEqual(83);
  const db = openLiveDb();
  const slug = `e2e_long_tag_${Date.now()}`;
  const persona = seedTier1Member(db, { slug });
  const mediaId = insertMediaItem(db, { uploader_member_id: persona.memberId, tags: [longTag] });
  insertPersonaNamedGallery(db, {
    galleryId: `gal_${slug}`,
    ownerMemberId: persona.memberId,
    ownerSlug: slug,
    name: 'Hashtag Gallery',
  });
  db.close();

  const context = await browser.newContext({ viewport: PHONE, baseURL: baseURL! });
  await authenticateContext(context, baseURL!, persona);
  const page = await context.newPage();
  const problems: string[] = [];
  const measure = async (where: string) => {
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    if (scrollWidth > PHONE.width + 1) problems.push(`${where}: scrollWidth ${scrollWidth} > ${PHONE.width}`);
  };

  await page.goto(`/media/item/${mediaId}`);
  await expect(page.locator('.gallery-tile-tag').filter({ hasText: longTag })).toBeVisible();
  await measure('media item page');

  await page.goto(`/media/browse?tag=${encodeURIComponent(longTag)}`);
  await expect(page.locator('.wrapper p').filter({ hasText: longTag }).first()).toBeVisible();
  await measure('media found by the hashtag');

  await page.goto(`/members/${slug}/media/upload`);
  const field = page.locator('.tag-chip-input-field').first();
  await field.fill(longTag);
  await field.press('Enter');
  const chip = page.locator('.tag-chip-input-chip').filter({ hasText: longTag });
  await expect(chip).toBeVisible();
  await measure('Share Media');
  const remove = await chip.getByRole('button').boundingBox();
  if (!remove || remove.x < 0 || remove.x + remove.width > PHONE.width) {
    problems.push('Share Media: the button that removes the hashtag lies outside the screen');
  }
  // Naming a gallery repeats the hashtag in the preview, as running text.
  await page.locator('[data-share-gallery-name]').fill('Long Hashtag Gallery');
  await expect(page.locator('[data-share-preview]')).toContainText(longTag);
  await measure('Share Media with the gallery preview');

  // The gallery table scrolls in its own box, so its hashtags are read whole
  // rather than squeezed into a narrow column and broken mid-word.
  await page.goto(`/members/${slug}/galleries`);
  const tableChip = page.locator('.data-table .tag-chip').filter({ hasText: `#by_${slug}` }).first();
  await expect(tableChip).toBeVisible();
  await measure('My Galleries');
  const lines = await tableChip.evaluate((el) => {
    const text = document.createRange();
    text.selectNodeContents(el);
    return new Set([...text.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
  });
  if (lines !== 1) problems.push(`My Galleries: an ordinary hashtag is broken over ${lines} lines`);

  await context.close();
  expect(problems.join('\n'), `long hashtag at phone width:\n${problems.join('\n')}`).toBe('');
});
