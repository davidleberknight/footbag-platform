/**
 * The modifier counts on GET /freestyle/by-the-numbers.
 *
 * The Body movements and Entry elements cards count explicit modifier links over
 * the public trick universe. This suite locks that they count only public
 * canonical tricks (no aliases, no inactive rows, no modifier stubs), that the
 * modifier registry's type decides the card (a set on Entry elements, a body
 * operator on Body movements, any other type on neither), that the Entry
 * elements card opens the set view, and that each card orders its bars by
 * descending count. Counts are seeded, so the expected values are exact, and
 * few enough operators are seeded that no card's bar limit hides one.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  insertFreestyleTrick,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
  insertFreestyleTrickAlias,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3097');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

// The seeded registry. Paradox is a body operator that reads like an entry,
// and Tapping a set that reads like a movement, so a classification by name
// rather than by registry type misplaces either; the third type stands for
// any registry type that is neither a set nor a body operator.
const SEEDED_MODIFIERS = [
  { slug: 'spinning', label: 'Spinning', type: 'body' },
  { slug: 'ducking',  label: 'Ducking',  type: 'body' },
  { slug: 'gyro',     label: 'Gyro',     type: 'body' },
  { slug: 'paradox',  label: 'Paradox',  type: 'body' },
  { slug: 'pixie',    label: 'Pixie',    type: 'set' },
  { slug: 'tapping',  label: 'Tapping',  type: 'set' },
  { slug: 'qualifx',  label: 'Qualifx',  type: 'rotational-qualifier' },
] as const;

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Registered modifiers (the link query inner-joins these), each with the
  // registry type that decides its card.
  for (const m of SEEDED_MODIFIERS) {
    insertFreestyleTrickModifier(db, { slug: m.slug, modifier_name: m.label, modifier_type: m.type });
  }

  // Four public canonical tricks (their stored trick_kind is empty, so each is
  // a trick).
  for (const slug of ['ophist_a', 'ophist_b', 'ophist_c', 'ophist_d']) {
    insertFreestyleTrick(db, { slug, canonical_name: slug, adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'compound', is_active: 1 });
  }
  // An inactive trick and a modifier-category stub: their links must NOT count.
  insertFreestyleTrick(db, { slug: 'ophist_inactive', canonical_name: 'ophist inactive', adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'compound', is_active: 0 });
  insertFreestyleTrick(db, { slug: 'ophist_modstub',  canonical_name: 'ophist modstub',  adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'modifier', is_active: 1 });
  // An alias of a real trick: aliases are not tricks and never add to a count.
  insertFreestyleTrickAlias(db, 'ophist_alias_1', 'ophist_a', 'ophist alias one');

  // Explicit links. spinning: a,b,c (3). ducking: a,b (2). gyro: a (1).
  // pixie: a,b (2). paradox: a (1). tapping: c,d (2). qualifx: a (1).
  insertFreestyleTrickModifierLink(db, 'ophist_a', 'spinning');
  insertFreestyleTrickModifierLink(db, 'ophist_b', 'spinning');
  insertFreestyleTrickModifierLink(db, 'ophist_c', 'spinning');
  // ophist_c is a double-spinning trick: spinning linked at a second order, the
  // shape the built dictionary holds for its double_spinning_* rows. It is still
  // one trick carrying spinning, so the count stays 3.
  insertFreestyleTrickModifierLink(db, 'ophist_c', 'spinning', 2);
  insertFreestyleTrickModifierLink(db, 'ophist_a', 'ducking');
  insertFreestyleTrickModifierLink(db, 'ophist_b', 'ducking');
  insertFreestyleTrickModifierLink(db, 'ophist_a', 'gyro');
  insertFreestyleTrickModifierLink(db, 'ophist_a', 'pixie');
  insertFreestyleTrickModifierLink(db, 'ophist_b', 'pixie');
  insertFreestyleTrickModifierLink(db, 'ophist_a', 'paradox');
  insertFreestyleTrickModifierLink(db, 'ophist_c', 'tapping');
  insertFreestyleTrickModifierLink(db, 'ophist_d', 'tapping');
  insertFreestyleTrickModifierLink(db, 'ophist_a', 'qualifx');
  // Inactive trick and modifier stub link spinning: must be excluded.
  insertFreestyleTrickModifierLink(db, 'ophist_inactive', 'spinning');
  insertFreestyleTrickModifierLink(db, 'ophist_modstub', 'spinning');

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

/** One card's bars, in render order, as [label, count] pairs. */
async function cardBars(title: string): Promise<[string, number][]> {
  const res = await page('/freestyle/by-the-numbers');
  expect(res.status).toBe(200);
  const start = res.text.indexOf(`by-numbers-title">${title}<`);
  expect(start, `the ${title} card renders`).toBeGreaterThan(-1);
  const next = res.text.indexOf('by-numbers-title"', start + 1);
  const card = res.text.slice(start, next === -1 ? res.text.indexOf('</section>', start) : next);
  return [...card.matchAll(/by-numbers-bar-label">([^<]+)<[\s\S]*?by-numbers-bar-count">(\d+)</g)]
    .map(m => [m[1]!, Number(m[2])]);
}

describe('By the Numbers — modifier counts on the Body movements and Entry elements cards', () => {
  it('counts only public canonical tricks with explicit modifier links (no aliases, inactive, or modifier stubs)', async () => {
    const body = new Map(await cardBars('Body Movements'));
    const entry = new Map(await cardBars('Entry Elements'));
    // spinning links a,b,c = 3 tricks; c's second-order link, the inactive trick
    // and the modifier stub also link spinning but none adds a trick, so the
    // count is 3, not 4 or 6.
    expect(body.get('Spinning')).toBe(3);
    expect(body.get('Ducking')).toBe(2);
    expect(body.get('Gyro')).toBe(1);
    expect(body.get('Paradox')).toBe(1);
    expect(entry.get('Pixie')).toBe(2);
    expect(entry.get('Tapping')).toBe(2);
  });

  // A reader would see a set counted as a body movement, a body operator as a
  // way tricks begin, or an unclassified operator shown as either.
  it('places each operator by its registry type: sets on Entry elements, body operators on Body movements, any other type on neither', async () => {
    const body = new Map(await cardBars('Body Movements'));
    const entry = new Map(await cardBars('Entry Elements'));
    for (const m of SEEDED_MODIFIERS) {
      expect(entry.has(m.label), `${m.label} (${m.type}) on Entry elements`).toBe(m.type === 'set');
      expect(body.has(m.label), `${m.label} (${m.type}) on Body movements`).toBe(m.type === 'body');
    }
  });

  // A reader following the Entry elements card would land on the modifier
  // view, which does not list the launch sets the card counts.
  it('links the Entry elements card to the set view and the Body movements card to the modifier view', async () => {
    const res = await page('/freestyle/by-the-numbers');
    const hrefOf = (title: string): string | undefined => {
      const at = res.text.indexOf(`by-numbers-title">${title}<`);
      const open = res.text.lastIndexOf('<a class="by-numbers-card"', at);
      return /href="([^"]+)"/.exec(res.text.slice(open, at))?.[1]?.replace(/&amp;/g, '&');
    };
    expect(hrefOf('Entry Elements')).toBe('/freestyle/tricks?view=set');
    expect(hrefOf('Body Movements')).toBe('/freestyle/tricks?view=modifier');
  });

  it('orders each card by descending count', async () => {
    for (const title of ['Body Movements', 'Entry Elements']) {
      const counts = (await cardBars(title)).map(([, c]) => c);
      expect(counts, title).toEqual([...counts].sort((a, b) => b - a));
    }
  });
});
