/**
 * GET /freestyle/start — the novice entry page — and the landing CTA that
 * points to it.
 *
 * Contract pinned here:
 *   - The landing links to /freestyle/start.
 *   - No operator abbreviations or scoring notation appear on the novice page.
 *   - The Mirage hand-off links the Mirage family page.
 *   - Butterfly is never described as two dexterities.
 *   - The page ends with the next-step lessons, each linked, in the order the
 *     next-steps content module lists them.
 *   - The retired /freestyle/learn has no page and answers not-found.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { START_NEXT_STEPS } from '../../src/content/freestyleStartNextSteps';
const { dbPath } = setTestEnv('3663');

let createApp: Awaited<ReturnType<typeof importApp>>;
const getPage = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedFamilies(db);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

async function page(path: string): Promise<string> {
  const res = await getPage(path);
  expect(res.status).toBe(200);
  return res.text;
}

describe('landing CTA', () => {
  it('links the novice page from the landing', async () => {
    // Defect caught: the newcomer's on-ramp is dropped or repointed, so a
    // first-time visitor has no way into the getting-started page.
    const html = await page('/freestyle');
    expect(html).toContain('href="/freestyle/start"');
  });
});

describe('GET /freestyle/start — novice page contract', () => {
  it('carries no operator abbreviations or scoring notation', async () => {
    const html = await page('/freestyle/start');
    for (const token of ['PDX', 'XBODY', 'SYMP', '+1 ADD', '[DEX]', '[XBD]', 'XDEX']) {
      expect(html, token).not.toContain(token);
    }
  });

  it('links the Mirage family page, never the retired learning index', async () => {
    const html = await page('/freestyle/start');
    expect(html).toContain('href="/freestyle/families/mirage"');
    expect(html).not.toContain('href="/freestyle/learn"');
  });
});

/** The page from its next-steps section to the end of the main content. */
function nextSteps(html: string): string {
  const start = html.indexOf('id="next-steps"');
  expect(start, 'next-steps section').toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</main>', start));
}

describe('GET /freestyle/start — ends with the next-step lessons', () => {
  it('closes the page with every lesson the content module lists, each linked, in module order', async () => {
    // Defect caught: a lesson dropped, unlinked or reordered on the way from
    // the content module to the page, or a family lesson whose seeded family
    // page exists rendering without its link.
    const html = await page('/freestyle/start');
    const section = nextSteps(html);
    // The lessons are the last section, after the page's other hand-offs.
    expect(html.indexOf('id="next-steps"')).toBeGreaterThan(html.indexOf('href="/freestyle/concepts"'));
    // Every family the module names is seeded with a page, so each lesson links.
    const order = START_NEXT_STEPS.map(step =>
      'familySlug' in step ? `/freestyle/families/${step.familySlug}` : step.href,
    );
    let last = -1;
    for (const href of order) {
      const at = section.indexOf(`href="${href}"`);
      expect(at, href).toBeGreaterThan(last);
      last = at;
    }
    expect((section.match(/<li>/g) ?? []).length).toBe(order.length);
    // The getting-started story fixes the count: the page ends with six short
    // lessons, so a lesson lost from the module itself turns this red.
    expect((section.match(/<li>/g) ?? []).length, 'next-step lesson count').toBe(6);
  });

  it('never describes Butterfly as two dexterities', async () => {
    expect(nextSteps(await page('/freestyle/start'))).not.toMatch(/two dexterities/i);
  });
});

describe('GET /freestyle/learn — retired', () => {
  it('answers not-found, with no redirect', async () => {
    // Defect caught: the retired learning index still forwarding to Start, a
    // compatibility redirect the unlaunched site does not keep.
    const res = await getPage('/freestyle/learn');
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });
});
