/**
 * The ADD level chips keep a family-filtered dictionary list in its family.
 *
 * On /freestyle/tricks?family=<slug> the list shows that family's tricks
 * grouped by ADD, each level a section of its own. Each "ADD levels" chip
 * there jumps to its level's section on the same page, so the family filter
 * survives. On the site-wide ADD pages (/freestyle/tricks/<n>) each chip is
 * that level's own address, reloadable and shareable. The fixture gives the
 * second family a level (5) the first lacks, so a chip strip not limited to
 * the filtered family's levels fails.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleFamily, insertFreestyleTrick } from '../fixtures/factories';

const { dbPath } = setTestEnv('3967');

let createApp: Awaited<ReturnType<typeof importApp>>;
const getPage = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertFreestyleFamily(db, { slug: 'mirage', sort_order: 1 });
  insertFreestyleFamily(db, { slug: 'whirl', sort_order: 2 });

  const row = (slug: string, family: string, adds: string) => insertFreestyleTrick(db, {
    slug, canonical_name: slug.replace(/_/g, ' '), adds, base_trick: family, trick_family: family,
    category: slug === family ? 'dex' : 'compound', review_status: 'expert_reviewed', is_active: 1,
  });
  row('mirage', 'mirage', '2');
  row('smear', 'mirage', '3');
  row('blur', 'mirage', '4');
  row('whirl', 'whirl', '3');
  row('paradox_whirl', 'whirl', '4');
  row('blurry_whirl', 'whirl', '5');

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

interface Chip { label: string; href: string | null }

function addChips(html: string): Chip[] {
  const nav = html.match(/<nav class="jump-bar" aria-label="Browse by ADD level">([\s\S]*?)<\/nav>/)?.[1] ?? '';
  return [...nav.matchAll(/<span aria-current="page"[^>]*>([^<]+)<\/span>|<a href="([^"]+)">([^<]+)<\/a>/g)]
    .map(m => (m[1] !== undefined ? { label: m[1], href: null } : { label: m[3]!, href: m[2]! }));
}

function sectionIds(html: string): string[] {
  return [...html.matchAll(/<section class="content-section trick-add-group" id="([^"]+)"/g)].map(m => m[1]!);
}

describe('ADD level chips on a family-filtered list', () => {
  // Defect caught: a visitor reading the Mirage family taps "4 ADD" and lands on
  // every 4-ADD trick in the dictionary with the family gone, or a chip points
  // at a level the family does not have.
  it('jump to the family\'s own level sections on the same page', async () => {
    const res = await getPage('/freestyle/tricks?family=mirage');
    expect(res.status).toBe(200);
    const chips = addChips(res.text);
    expect(chips.map(c => c.href)).toEqual(['#add-2', '#add-3', '#add-4']);
    const ids = sectionIds(res.text);
    expect(ids).toEqual(['add-2', 'add-3', 'add-4']);
    for (const chip of chips) {
      expect(ids, `${chip.label} points at a section on this page`).toContain(chip.href!.slice(1));
    }
  });
});

describe('ADD level chips on the site-wide ADD pages', () => {
  // Defect caught: the family fix leaks into the site-wide ADD navigation, so a
  // level chip no longer opens that level's reloadable, shareable address.
  it('link every other level to its own address and mark the level on screen', async () => {
    const res = await getPage('/freestyle/tricks/4');
    expect(res.status).toBe(200);
    expect(addChips(res.text)).toEqual([
      { label: '2 ADD', href: '/freestyle/tricks/2' },
      { label: '3 ADD', href: '/freestyle/tricks/3' },
      { label: '4 ADD', href: null },
      { label: '5 ADD', href: '/freestyle/tricks/5' },
    ]);
  });
});
