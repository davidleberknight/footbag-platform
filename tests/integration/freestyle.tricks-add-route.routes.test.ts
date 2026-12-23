/**
 * Canonical per-ADD-tier dictionary routing (/freestyle/tricks/:add) and the
 * dictionary header count.
 *
 * Long-term contract pinned:
 *
 *   1. /freestyle/tricks/5 is the canonical URL for the 5-ADD dictionary
 *      view: it renders only that tier, so reload and back/forward preserve
 *      the selection. An undocumented tier is a 404.
 *
 *   2. ADD navigation chips link to the canonical per-tier URLs on every ADD
 *      surface; the level on screen is the current chip, not a link. The
 *      unfiltered dictionary opens on the lowest documented level, never the
 *      whole corpus.
 *
 *   3. The numeric segment never shadows trick slugs: ordinary slugs and
 *      digit-led slugs (2_bag_juggling) still resolve to the trick-detail
 *      page. An all-digit alias redirects to its trick, except where a
 *      documented tier has that number: the tier page wins.
 *
 *   4. A dictionary size line renders under the hero on every state:
 *      'N documented tricks' unfiltered, 'M of N tricks' under a family
 *      filter, and 'X ADD · M tricks' on a tier page.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleTrick, insertFreestyleTrickAlias } from '../fixtures/factories';

const { dbPath } = setTestEnv('4068');
let createApp: Awaited<ReturnType<typeof importApp>>;
const getPage = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const t = (slug: string, adds: string, family: string, category: string) =>
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds,
      base_trick: family, trick_family: family, category,
      review_status: 'curated', is_active: 1,
    });
  t('toe_stall', '1', 'toe_stall', 'dex');
  t('whirl', '3', 'whirl', 'dex');
  t('blurry_whirl', '5', 'whirl', 'compound');
  t('spinning_whirl', '5', 'whirl', 'compound');
  // Digit-led slug: must resolve to trick detail, never the numeric ADD route.
  t('2_bag_juggling', '2', 'toe_stall', 'compound');
  // All-digit aliases: one that no tier claims, and one that shares its number
  // with the documented 5-ADD tier.
  insertFreestyleTrickAlias(db, '69', 'whirl');
  insertFreestyleTrickAlias(db, '5', 'whirl');
  db.close();
  createApp = await importApp();
});
afterAll(() => cleanupTestDb(dbPath));

async function page(url: string): Promise<string> {
  const res = await getPage(url);
  expect(res.status).toBe(200);
  return res.text;
}

describe('GET /freestyle/tricks/:add — canonical per-tier view', () => {
  it('renders only the requested tier', async () => {
    const html = await page('/freestyle/tricks/5');
    expect(html).toContain('id="add-5"');
    expect(html).toContain('data-trick-slug="blurry_whirl"');
    expect(html).toContain('data-trick-slug="spinning_whirl"');
    // No other tier sections on the page.
    expect(html).not.toContain('id="add-1"');
    expect(html).not.toContain('id="add-3"');
    expect(html).not.toContain('data-trick-slug="whirl"');
  });

  it('404s for a tier with no documented tricks', async () => {
    const res = await getPage('/freestyle/tricks/9');
    expect(res.status).toBe(404);
  });

  it('links its chip row to every other tier and not to its own', async () => {
    const html = await page('/freestyle/tricks/5');
    expect(html).toContain('aria-label="Browse by ADD level"');
    expect(html).toContain('<a href="/freestyle/tricks/1">1 ADD</a>');
    expect(html).toContain('<a href="/freestyle/tricks/3">3 ADD</a>');
    expect(html).not.toContain('<a href="/freestyle/tricks/5">5 ADD</a>');
    // The level on screen is the current chip, so a reader sees where they are.
    expect(html).toMatch(/<span aria-current="page"[^>]*>5 ADD<\/span>/);
  });

  // Defect caught: a tier page loses its breadcrumb link back to the full
  // dictionary, or the crumb names the wrong tier.
  it('carries the tier breadcrumb back to the full dictionary', async () => {
    const html = await page('/freestyle/tricks/5');
    expect(html).toMatch(/aria-label="Breadcrumb">[\s\S]*?href="\/freestyle\/tricks"[\s\S]*?5 ADD[\s\S]*?<\/nav>/);
  });

  // Defect caught: a level page loses the beginner-help links the default and
  // family views carry, so a reader who lands on a level from a chip or a
  // shared URL has no way to the concepts primer or the glossary.
  it('carries the same beginner-help links as the default and family views', async () => {
    // Class used as the locator: the links block carries no id or data attribute.
    const helpHrefs = (html: string): string[] => {
      const block = html.match(/<div class="dict-onboarding-links">([\s\S]*?)<\/div>/)?.[1] ?? '';
      return [...block.matchAll(/href="([^"]+)"/g)].map(m => m[1]!);
    };
    const level = helpHrefs(await page('/freestyle/tricks/5'));
    expect(level).toContain('/freestyle/glossary');
    expect(level.some(h => h.startsWith('/freestyle/concepts#'))).toBe(true);
    expect(level).toEqual(helpHrefs(await page('/freestyle/tricks')));
    expect(level).toEqual(helpHrefs(await page('/freestyle/tricks?view=family')));
  });
});

describe('the unfiltered dictionary opens on one ADD level', () => {
  // The seeded levels are 1, 2, 3 and 5, so the lowest documented level is 1.
  for (const url of ['/freestyle/tricks', '/freestyle/tricks?view=add', '/freestyle/tricks?view=no-such-view']) {
    it(`${url} renders the lowest level only, never the whole dictionary`, async () => {
      const html = await page(url);
      expect(html).toContain('id="add-1"');
      expect(html).toContain('data-trick-slug="toe_stall"');
      expect(html).not.toContain('id="add-3"');
      expect(html).not.toContain('id="add-5"');
      expect(html).not.toContain('data-trick-slug="whirl"');
      expect(html).toMatch(/<span aria-current="page"[^>]*>1 ADD<\/span>/);
    });
  }
});

describe('ADD view back-compat and chip navigation', () => {
  it('the ?view=add chip row navigates to the canonical per-tier URLs', async () => {
    const html = await page('/freestyle/tricks?view=add');
    expect(html).toContain('<a href="/freestyle/tricks/3">3 ADD</a>');
    expect(html).toContain('<a href="/freestyle/tricks/5">5 ADD</a>');
    expect(html).not.toContain('href="#add-');
  });
});

describe('Trick-detail regression — numeric route never shadows slugs', () => {
  it('an ordinary slug still renders the trick-detail page', async () => {
    const html = await page('/freestyle/tricks/whirl');
    expect(html).not.toContain('aria-label="Browse by ADD level"');
    expect(html).toContain('whirl');
  });

  it('a digit-led slug still renders the trick-detail page', async () => {
    const html = await page('/freestyle/tricks/2_bag_juggling');
    expect(html).not.toContain('aria-label="Browse by ADD level"');
    expect(html).toContain('2 Bag Juggling');
  });

  // Defect caught: the numeric route swallows an all-digit nickname, so a
  // visitor who follows it gets Page Not Found instead of the trick.
  it('an all-digit alias redirects permanently to its trick', async () => {
    const res = await getPage('/freestyle/tricks/69');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/freestyle/tricks/whirl');
  });

  // Defect caught: an alias sharing a level's number takes over that level's
  // page, so its ADD chip leads to one trick.
  it('a documented tier keeps its page when an alias has the same number', async () => {
    const html = await page('/freestyle/tricks/5');
    expect(html).toContain('id="add-5"');
    expect(html).toContain('data-trick-slug="blurry_whirl"');
  });
});

describe('Dictionary header count', () => {
  it('states no total on the unfiltered dictionary, which opens on orientation', async () => {
    const html = await page('/freestyle/tricks');
    expect(html).not.toContain('class="dict-header-count"');
    expect(html).not.toMatch(/\d+ documented tricks/);
  });

  it('states M of N under a family filter', async () => {
    const html = await page('/freestyle/tricks?family=whirl');
    expect(html).toMatch(/<p class="dict-header-count">3 of 5 tricks<\/p>/);
  });

  it('states the tier and its own count on a tier page', async () => {
    const html = await page('/freestyle/tricks/5');
    expect(html).toMatch(/<p class="dict-header-count">5 ADD · 2 tricks<\/p>/);
  });

  it('uses the singular form for a one-trick tier', async () => {
    const html = await page('/freestyle/tricks/3');
    expect(html).toMatch(/<p class="dict-header-count">3 ADD · 1 trick<\/p>/);
  });
});
