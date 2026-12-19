import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3986');

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { insertFreestyleTrick } from '../fixtures/factories';

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  // One trick, so the landing draws its Trick Dictionary tile: the tile
  // renders only once the dictionary holds a row.
  insertFreestyleTrick(db, { slug: 'whirl', canonical_name: 'whirl', adds: '3', category: 'dex' });
  db.close();
  createApp = await importApp();
});

afterAll(() => {
  cleanupTestDb(dbPath);
});

describe('freestyle landing destinations', () => {
  it('still links every destination its story requires', async () => {
    // Defect caught: a cut taking away a link the landing must carry. The
    // dictionary and records tiles render only once their tables hold rows;
    // the portal suite seeds those and checks both links.
    const res = await page('/freestyle');
    expect(res.status).toBe(200);
    for (const href of [
      '/freestyle/start',
      '/freestyle/glossary',
      '/freestyle/concepts',
      '/freestyle/sets',
      '/freestyle/operators',
      '/freestyle/media',
      '/freestyle/competition',
      '/freestyle/history',
      '/rules/freestyle/footbag-freestyle',
      '/equipment#freestyle',
    ]) {
      expect(res.text, `landing link to ${href}`).toContain(`href="${href}"`);
    }
  });

  it('keeps every page without a landing tile one click from a page the landing links', async () => {
    // Defect caught: a page dropped from the landing left with no link to it
    // anywhere, reachable only by typing its address.
    const reachedFrom: Array<[string, string]> = [
      ['/freestyle/start', '/freestyle/about'],
      ['/freestyle/competition', '/freestyle/partnerships'],
    ];
    const landing = await page('/freestyle');
    for (const [from, to] of reachedFrom) {
      expect(landing.text, `landing links ${from}`).toContain(`href="${from}"`);
      const res = await page(from);
      expect(res.status).toBe(200);
      expect(res.text, `${from} links ${to}`).toContain(`href="${to}"`);
    }
  });

  // Defect caught: Emerging Vocabulary reachable only through one sentence on
  // the dictionary page, so a visitor who never opens the dictionary never
  // finds it.
  // Exercises the landing story's "without embedding any of them wholesale":
  // with a trick seeded, the landing links into the dictionary but never lists
  // its tricks one by one or draws a reference table of its own.
  it('embeds no per-trick links and no table, with the dictionary holding a trick', async () => {
    const landing = await page('/freestyle');
    expect(landing.text).toContain('href="/freestyle/tricks"');
    expect(landing.text).not.toMatch(/href="\/freestyle\/tricks\/[^"?]/);
    expect(landing.text).not.toContain('<table');
  });

  // Defect caught: the landing stops linking dictionary search, one of the
  // surfaces its story says it links into. With a trick seeded, the search
  // tile renders beside the dictionary tile.
  it('links dictionary search, with the dictionary holding a trick', async () => {
    const landing = await page('/freestyle');
    expect(landing.text).toContain('href="/freestyle/search"');
  });

  it('links Emerging Vocabulary from the landing', async () => {
    const landing = await page('/freestyle');
    expect(landing.text).toContain('href="/freestyle/emerging-vocabulary"');
  });
});
