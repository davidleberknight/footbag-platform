/**
 * One family, one list. The family-filtered dictionary
 * (/freestyle/tricks?family=<slug>), the family view and the family's own page
 * show the same tricks with the same count: a curator's family override moves a
 * trick, a folded label joins the family it folds into, and a branch's tricks
 * also belong to its parent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { insertFreestyleTrick } from '../fixtures/factories';

const { dbPath } = setTestEnv('7718');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

// slug, stored family, curator override.
const TRICKS: [slug: string, family: string, override?: string][] = [
  ['osis', 'osis'], ['spinning_osis', 'osis'], ['stepping_osis', 'osis'],
  ['torque', 'osis', 'torque'], ['spinning_torque', 'torque'], ['mobius', 'mobius'],
  ['mirage', 'mirage'], ['spinning_mirage', 'mirage'], ['paradox_mirage', 'paradox_mirage'],
  ['legover', 'legover'], ['spinning_legover', 'legover'], ['stepping_legover', 'legover'],
  ['eggbeater', 'legover', 'eggbeater'], ['mantis', 'legover', 'eggbeater'], ['pigbeater', 'legover', 'eggbeater'],
  ['whirl', 'whirl'], ['spinning_whirl', 'whirl'], ['stepping_whirl', 'whirl'],
  ['rev_whirl', 'rev_whirl'], ['hatchet', 'whirl', 'rev_whirl'], ['mullet', 'whirl', 'rev_whirl'],
  ['barfly', 'barfly'], ['blurriest', 'barfly'], ['barfly_crawl', 'barfly'],
  ['paradon', 'paradon'], ['dolomite', 'paradon'], ['travertine', 'paradon'],
];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedFamilies(db);
  for (const [slug, trick_family, family_override] of TRICKS) {
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds: '4', base_trick: trick_family,
      trick_family, family_override: family_override ?? null,
      category: 'compound', review_status: 'expert_reviewed', is_active: 1,
    });
  }
  // An outside source's trick nobody has ruled on: the only row with its label.
  insertFreestyleTrick(db, {
    slug: 'unruled_twirl', canonical_name: 'unruled twirl', adds: '4', base_trick: 'twirl',
    trick_family: 'twirl', category: 'compound', review_status: 'pending', is_active: 0,
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const slugsIn = (html: string): string[] =>
  [...new Set([...html.matchAll(/data-trick-slug="([^"]+)"/g)].map(m => m[1]!))].sort();

// The members each family has, by hand from the rows above.
const EXPECTED: Record<string, string[]> = {
  osis:      ['mobius', 'osis', 'spinning_osis', 'spinning_torque', 'stepping_osis', 'torque'],
  torque:    ['mobius', 'spinning_torque', 'torque'],
  mirage:    ['mirage', 'paradox_mirage', 'spinning_mirage'],
  legover:   ['eggbeater', 'legover', 'mantis', 'pigbeater', 'spinning_legover', 'stepping_legover'],
  eggbeater: ['eggbeater', 'mantis', 'pigbeater'],
  whirl:     ['spinning_whirl', 'stepping_whirl', 'whirl'],
  rev_whirl: ['hatchet', 'mullet', 'rev_whirl'],
  down:      ['barfly', 'barfly_crawl', 'blurriest', 'dolomite', 'paradon', 'travertine'],
};
const HAS_OWN_PAGE = ['osis', 'mirage', 'legover', 'whirl', 'down'];

describe('a family lists the same tricks everywhere', () => {
  // Defect caught: a visitor who follows a trick's family chip sees a shorter or
  // different list from the one the family view shows for the same family.
  it.each(Object.entries(EXPECTED))('%s: the filtered dictionary and the family view agree', async (family, members) => {
    const filtered = await page(`/freestyle/tricks?family=${family}`);
    expect(filtered.status).toBe(200);
    expect(slugsIn(filtered.text)).toEqual(members);
    expect(filtered.text).toContain(` family: ${members.length} tricks.`);

    const view = await page(`/freestyle/tricks?view=family&family=${family}`);
    expect(view.status).toBe(200);
    expect(slugsIn(view.text)).toEqual(members);
    expect(view.text).toContain(`<span class="section-count">${members.length}</span>`);
  });

  // Defect caught: the family's own page states a different size from its lists.
  it.each(HAS_OWN_PAGE)('%s: its own page counts the same tricks', async (family) => {
    const res = await page(`/freestyle/families/${family}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`<span class="section-count">${EXPECTED[family]!.length}</span>`);
  });

  // Defect caught: a label carried only by a trick nobody has ruled on opens a
  // family page announcing no tricks.
  it('a trick still awaiting review does not make a family', async () => {
    const res = await page('/freestyle/tricks?family=twirl');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/ family: \d+ tricks?\./);
    expect(slugsIn(res.text)).toContain('whirl');
    expect(slugsIn(res.text)).not.toContain('unruled_twirl');
  });
});
