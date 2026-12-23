/**
 * GET /freestyle/by-the-numbers: the histogram cards summarizing how the trick
 * dictionary distributes. A card whose dimension a dictionary view groups by
 * links to that view; the dexterity card is summary-only, since no view groups
 * tricks by dex count. Its shared denominator note states the counted
 * population as the browsable dictionary-trick total.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3217');

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { insertFreestyleTrick } from '../fixtures/factories';

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertFreestyleTrick(db, {
    slug: 'zeta_notated', canonical_name: 'Zeta Notated',
    operational_notation: 'TOE > SAME IN [DEX] > SAME TOE', adds: '3', is_active: 1,
  });
  insertFreestyleTrick(db, {
    slug: 'zeta_clipper', canonical_name: 'Zeta Clipper',
    operational_notation: 'CLIP > SAME IN [DEX] > SAME CLIP', adds: '4', is_active: 1,
  });
  // No [DEX] token: a zero-dex trick.
  insertFreestyleTrick(db, {
    slug: 'zeta_spin_stall', canonical_name: 'Zeta Spin Stall',
    operational_notation: 'TOE > SPIN [BOD] > SAME TOE', adds: '2', is_active: 1,
  });
  // Two set dexes ahead of a one-dex base: three dexes in all, because the
  // count is every [DEX] in the notation, the set's own included.
  insertFreestyleTrick(db, {
    slug: 'zeta_furious', canonical_name: 'Zeta Furious',
    operational_notation: 'CLIP > OP IN [DEX] > SAME IN [DEX] > SAME OUT [DEX] > SAME TOE', adds: '5', is_active: 1,
  });
  // Retired, and ending on a clipper: it must not count toward the surface bar.
  insertFreestyleTrick(db, {
    slug: 'zeta_retired_clipper', canonical_name: 'Zeta Retired Clipper',
    operational_notation: 'TOE > OP IN [DEX] > OP CLIP', adds: '3', is_active: 0,
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/by-the-numbers', () => {
  it('counts each catch surface live: the active tricks whose notation finishes on it', async () => {
    // Defect caught: the surface bars show a fixed figure that no longer
    // matches the dictionary, or count a retired trick or a trick that only
    // starts on the surface. Seeded: one active trick finishes on a clipper,
    // three on a toe; a retired one finishes on a clipper; two start on one.
    const res = await page('/freestyle/by-the-numbers');
    expect(res.status).toBe(200);
    const barCount = (label: string): string | undefined =>
      res.text.match(new RegExp(
        `by-numbers-bar-label">${label}</span>[\\s\\S]*?by-numbers-bar-count">(\\d+)<`,
      ))?.[1];
    expect(barCount('Clipper Stall')).toBe('1');
    expect(barCount('Toe Stall')).toBe('3');
  });

  // Defect caught: the ADD card shows fixed or stale counts instead of the
  // loaded dictionary's, or counts a retired trick. Seeded active tricks carry
  // ADD 3, 4, 2 and 5, one each; the retired trick's ADD 3 must not count.
  it('counts the ADD card from the loaded dictionary', async () => {
    const res = await page('/freestyle/by-the-numbers');
    const at = res.text.indexOf('<a class="by-numbers-card" href="/freestyle/tricks?view=add">');
    expect(at, 'the ADD card renders').toBeGreaterThan(-1);
    const card = res.text.slice(at, res.text.indexOf('</a>', at));
    const bars = [...card.matchAll(/by-numbers-bar-label">([^<]+)<[\s\S]*?by-numbers-bar-count">(\d+)</g)]
      .map(m => `${m[1]}=${m[2]}`);
    expect(bars).toEqual(['2=1', '3=1', '4=1', '5=1']);
  });

  it('links each drill-down card to its view and leaves only the dexterity card unlinked', async () => {
    const res = await page('/freestyle/by-the-numbers');
    for (const view of ['view=add', 'view=family', 'view=modifier']) {
      expect(res.text).toContain(`href="/freestyle/tricks?${view}"`);
    }
    // Four cards offer a drill-down and one, dexterity, is summary-only. A
    // linked card losing its link, or a second card going unlinked, changes
    // these counts.
    const linked = res.text.match(/<a class="by-numbers-card" href="\/freestyle\/tricks\?view=[a-z]+">/g) ?? [];
    const unlinked = res.text.match(/<div class="by-numbers-card">/g) ?? [];
    expect(linked.length).toBe(4);
    expect(unlinked.length).toBe(1);
    expect(res.text).not.toMatch(/view=(dex-count|movement-system|topology|component|category)/);
  });

  // Defect caught: linked cards share one label, so a reader (or a screen
  // reader listing links) cannot tell which view a card opens.
  it('gives each linked card a label that belongs to the view it opens', async () => {
    const res = await page('/freestyle/by-the-numbers');
    const cards = [...res.text.matchAll(/<a class="by-numbers-card" href="([^"]+)">[\s\S]*?by-numbers-cta">([^<]+)</g)]
      .map(m => ({ href: m[1]!, label: m[2]! }));
    expect(cards).toHaveLength(4);
    const labelsByView = new Map<string, Set<string>>();
    for (const c of cards) labelsByView.set(c.href, (labelsByView.get(c.href) ?? new Set()).add(c.label));
    // One label per view, and no label shared between two views.
    for (const [view, labels] of labelsByView) expect(labels.size, view).toBe(1);
    expect(new Set(cards.map(c => c.label)).size).toBe(labelsByView.size);
  });

  it('renders the dexterity card from the seeded notation, with no Browse label', async () => {
    const res = await page('/freestyle/by-the-numbers');
    const start = res.text.indexOf('<div class="by-numbers-card">');
    const card = res.text.slice(start, res.text.indexOf('</div>', start));
    // A summary-only card advertising "Browse" would promise a click that
    // opens nothing.
    expect(card).not.toContain('by-numbers-cta');
    // Seeded: one trick with no [DEX], two with one, one with three (two of
    // them set dexes). A wrong token count or a misfiled trick shows up here as
    // a different bar count, and the empty two-dex bucket must not render.
    const bars = [...card.matchAll(/by-numbers-bar-label">([^<]+)<[\s\S]*?by-numbers-bar-count">(\d+)</g)]
      .map(m => `${m[1]}=${m[2]}`);
    expect(bars).toEqual(['0=1', '1=2', '3+=1']);
  });

  // Defect caught: the stated total drifts from the dictionary, or the intro
  // again promises that every card opens a browse view.
  it('states the live trick total and no promise the dexterity card breaks', async () => {
    const res = await page('/freestyle/by-the-numbers');
    // One card links nowhere, so the intro must not promise that every card
    // opens a browse view.
    expect(res.text).not.toContain('Each card opens the browse view it counts');
    expect(res.text).toContain('4 dictionary tricks');
    expect(res.text).not.toContain('active canonical tricks');
  });

  it('offers a back link to the freestyle landing page', async () => {
    const res = await page('/freestyle/by-the-numbers');
    expect(res.text).toContain('<a href="/freestyle" class="action-link">');
  });

  it('serves the page to an anonymous visitor and lists it for crawlers', async () => {
    const res = await page('/freestyle/by-the-numbers');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('noindex');
    const sitemap = await page('/sitemap.xml');
    expect(sitemap.text).toContain('/freestyle/by-the-numbers</loc>');
  });
});
