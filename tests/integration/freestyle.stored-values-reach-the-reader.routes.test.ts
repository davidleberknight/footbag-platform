/**
 * What a curator stores is what a freestyle page shows: a set's explanation, a
 * record's text value, a trick's one ADD, a modifier's examples, a trick held
 * out of the Dictionary, and an exact name typed into the search box.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createTestSessionJwt, insertFreestyleRecord, insertFreestyleSet, insertFreestyleTrick, insertFreestyleTrickAlias,
  insertFreestyleTrickModifier, insertFreestyleTrickModifierLink, insertHistoricalPerson, insertMember,
} from '../fixtures/factories';
import { buildSetEducationContent } from '../../src/services/symbolicSetEducation';

const { dbPath } = setTestEnv('7643');
// The one record whose progression the records page draws.
const FEARLESS_RECORD_NAME = 'Unique Fearless';
const ADMIN = 'admin-stored-values';
const cookie = (): string => `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`;
let db: BetterSqlite3.Database;
let createApp: Awaited<ReturnType<typeof importApp>>;
const html = async (url: string): Promise<string> => {
  const res = await request(await createApp()).get(url);
  expect(res.status, url).toBe(200);
  return res.text;
};

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'stored_values_admin', is_admin: 1 });
  insertHistoricalPerson(db, { person_id: 'hp-text', person_name: 'Tess Text' });
  // The record form offers only the types the stored records already have.
  insertFreestyleRecord(db, { id: 'seeded', record_type: 'trick_consecutive', trick_name: 'seeded feat', display_name: 'Seed Holder' });

  // Two sets with a teaching guide, one of them with no formula, and one with neither.
  insertFreestyleSet(db, { slug: 'pixie', display_name: 'Pixie', formula: 'PIXIE FORMULA', explanation: 'Stored words about this set.' });
  insertFreestyleSet(db, { slug: 'fairy', display_name: 'Fairy', formula: '', explanation: 'Stored words about the other set.' });
  insertFreestyleSet(db, { slug: 'plainset', display_name: 'Plainset', formula: '', explanation: 'A plain stored account.' });

  const trick = (slug: string, adds: string, o: Parameters<typeof insertFreestyleTrick>[1] = {}): void => {
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds, category: 'compound', review_status: 'curated', is_active: 1, ...o,
    });
  };
  trick('base_move', '3');
  for (const [slug, weight] of [['ducking', 1], ['spinning', 1], ['heavying', 2], ['zigging', 1]] as const) {
    insertFreestyleTrickModifier(db, { slug, modifier_name: slug, modifier_type: 'body', add_bonus: weight });
  }
  const stacked = (slug: string, adds: string, base = 'base_move'): void => {
    trick(slug, adds, { base_trick: base });
    ['ducking', 'spinning', 'heavying'].forEach((m, i) => insertFreestyleTrickModifierLink(db, slug, m, i + 1));
  };
  stacked('sums_right', '7');   // 1 + 1 + 2 + 3
  stacked('sums_short', '8');   // the same parts beside a higher ADD
  stacked('base_unknown', '7', 'no_such_base');

  // One trick carrying a modifier twice, one carrying it once.
  trick('twice_carrier', '5');
  trick('once_carrier', '4');
  insertFreestyleTrickModifierLink(db, 'twice_carrier', 'zigging', 1);
  insertFreestyleTrickModifierLink(db, 'twice_carrier', 'zigging', 2);
  insertFreestyleTrickModifierLink(db, 'once_carrier', 'zigging', 1);

  // Held-out rows: no category, an ordinary one, and a modifier.
  trick('zz_uncategorised', '3', { is_active: 0, review_status: 'pending' });
  db.prepare("UPDATE freestyle_tricks SET category = NULL WHERE slug = 'zz_uncategorised'").run();
  trick('zz_ordinary', '3', { is_active: 0, review_status: 'pending' });
  trick('zz_modifier_row', '1', { is_active: 0, review_status: 'pending', category: 'modifier' });

  // Twelve longer names ahead of the short exact ones in dictionary order.
  for (let i = 0; i < 12; i++) {
    trick(`barrage_${i}`, '4', { sort_order: i });
    trick(`sidewalk_nicked_${i}`, '4', { sort_order: 20 + i });
    trick(`long_word_run_${i}`, '4', { sort_order: 40 + i });
  }
  trick('rage', '4', { sort_order: 900 });
  trick('word_run', '4', { canonical_name: 'the run of words', sort_order: 901 });
  trick('unrelated_move', '4', { sort_order: 902 });
  insertFreestyleTrickAlias(db, 'nicked', 'unrelated_move', 'Nicked');
  createApp = await importApp();
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

describe('a set page', () => {
  const whatItIs = (page: string): string => /aria-label="What it is">[\s\S]*?<p>([^<]*)<\/p>/.exec(page)?.[1] ?? '';

  // Defect caught: an administrator's edited explanation is saved and never shown.
  it('shows the stored explanation on a set with a teaching guide, and keeps the guide', async () => {
    const page = await html('/freestyle/sets/pixie');
    expect(whatItIs(page)).toBe('Stored words about this set.');
    const formula = /aria-label="Formula">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? '';
    expect(formula).toContain('PIXIE FORMULA');
    expect(formula.match(/<p>/g)).toHaveLength(1);
    expect(page).toContain('class="progression-chain"');
    expect(page).toContain('class="cross-base-list"');
  });

  // Defect caught: a set with no formula shows an empty section or a promise of one.
  it('shows no formula section where the set has no formula', async () => {
    const page = await html('/freestyle/sets/plainset');
    expect(whatItIs(page)).toBe('A plain stored account.');
    expect(page).not.toContain('aria-label="Formula"');
    expect(page).not.toContain('set-detail-formula');
  });

  // Defect caught: clearing a guided set's formula also takes the guide's
  // sentence on how the set is written.
  it('keeps the guide\'s notation sentence where a guided set has no formula', async () => {
    const page = await html('/freestyle/sets/fairy');
    expect(whatItIs(page)).toBe('Stored words about the other set.');
    expect(page).not.toContain('aria-label="Formula"');
    const plain = (s: string): string => s.replace(/&#x3D;|&#61;/g, '=').replace(/&#x27;/g, "'").replace(/&gt;/g, '>').replace(/&quot;/g, '"');
    expect(plain(page).split(buildSetEducationContent('fairy', [])!.jobNotation).length - 1).toBe(1);
  });
});

describe('a record with a text value', () => {
  const record = (o: Record<string, string>): Record<string, string> => ({
    recordType: 'trick_consecutive', personId: '', displayName: '', trickName: '', sortName: '', addsCount: '',
    valueNumeric: '', valueText: '', achievedDate: '2024-01-01', datePrecision: 'day', source: 'passback',
    confidence: 'probable', videoUrl: '', videoTimecode: '', notes: '', curatorReviewNote: '', supersededBy: '', ...o,
  });
  const save = async (o: Record<string, string>): Promise<void> => {
    const res = await request(await createApp()).post('/admin/freestyle/records').set('Cookie', cookie()).type('form').send(record(o));
    expect(res.status).toBe(303);
  };
  const countOf = (page: string, trick: string): string | undefined =>
    [...page.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]!).filter((r) => r.toLowerCase().includes(trick.toLowerCase()))
      .map((r) => /<td class="col-num">([^<]*)<\/td>/.exec(r)?.[1])[0];

  // Defect caught: a published record's Count is blank although its value was saved.
  it('shows it in Count on the records page, the trick\'s page and the holder\'s page', async () => {
    await save({ personId: 'hp-text', trickName: 'base move', valueText: 'forty-two clean' });
    expect(countOf(await html('/freestyle/records'), 'base move')).toBe('forty-two clean');
    expect(countOf(await html('/freestyle/tricks/base_move'), 'Tess Text')).toBe('forty-two clean');
    expect(countOf(await html('/history/hp-text'), 'base move')).toBe('forty-two clean');
    // The page's search-result line states no invented figure.
    expect(await html('/freestyle/tricks/base_move')).not.toMatch(/Current record: (0|null)/);
  });

  // Defect caught: a stored number, zero included, is replaced by its text.
  it('shows the number where the record has one', async () => {
    await save({ displayName: 'Num Holder', trickName: 'numbered feat', valueNumeric: '37', valueText: 'about forty' });
    await save({ displayName: 'Zero Holder', trickName: 'zeroed feat', valueNumeric: '0', valueText: 'none at all' });
    const page = await html('/freestyle/records');
    expect(countOf(page, 'numbered feat')).toBe('37');
    expect(countOf(page, 'zeroed feat')).toBe('0');
  });

  // Defect caught: a step of the record's progression reads as an empty figure.
  it('shows it in the progression of a record', async () => {
    insertFreestyleRecord(db, { id: 'fear-1', trick_name: FEARLESS_RECORD_NAME, display_name: 'First Fear', value_numeric: 5, achieved_date: '2001-01-01' });
    await save({ displayName: 'Second Fear', trickName: FEARLESS_RECORD_NAME, valueText: 'nine and a half', achievedDate: '2002-01-01' });
    expect((await html('/freestyle/records')).split('nine and a half').length - 1).toBe(2);
  });
});

describe('the stacked parts of a trick', () => {
  const panel = (page: string): boolean => page.includes('trick-modifier-layering-panel');

  // Defect caught: a trick's page gives two different totals for its one ADD.
  it('shows only where the parts add up to the trick\'s ADD', async () => {
    expect(panel(await html('/freestyle/tricks/sums_right'))).toBe(true);
    expect(panel(await html('/freestyle/tricks/sums_short'))).toBe(false);
    expect(panel(await html('/freestyle/tricks/base_unknown'))).toBe(false);
  });
});

describe('a modifier page', () => {
  // Defect caught: one trick fills two of the page's twelve example places.
  it('lists a trick once however often it carries the modifier', async () => {
    const page = await html('/freestyle/modifier/zigging');
    const listed = [...page.matchAll(/href="\/freestyle\/tricks\/((?:once|twice)_carrier)"/g)].map((m) => m[1]);
    expect(listed).toEqual(['once_carrier', 'twice_carrier']);
  });
});

describe('a trick held out of the Dictionary', () => {
  // Defect caught: a tracked trick with an empty category is on no page at all.
  it('stays on the Emerging Vocabulary page when it has no category', async () => {
    const page = await html('/freestyle/emerging-vocabulary?outcome=all');
    expect(page).toMatch(/zz uncategorised/i);
    expect(page).toMatch(/zz ordinary/i);
    expect(page).not.toMatch(/zz modifier row/i);
  });
});

describe('search suggestions', () => {
  const suggested = async (q: string): Promise<string[]> => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q });
    expect(res.status).toBe(200);
    const items = (Array.isArray(res.body) ? res.body : res.body.results) as { slug: string }[];
    return items.map((i) => i.slug);
  };

  // Defect caught: a visitor who types a trick's whole name is offered ten
  // longer names and concludes the trick is not in the Dictionary.
  it.each([
    ['its name', 'rage', 'rage'],
    ['its name in capitals, padded', '  RAGE ', 'rage'],
    ['its address, spaced', 'word run', 'word_run'],
    ['another name for it', 'nicked', 'unrelated_move'],
  ])('puts the trick first when %s is typed', async (_what, typed, slug) => {
    const list = await suggested(typed);
    expect(list[0]).toBe(slug);
    expect(list).toHaveLength(10);
    expect(new Set(list).size).toBe(10);
  });

  // Defect caught: ranking the exact match reorders everything after it.
  it('keeps dictionary order for the rest, and for a partial name', async () => {
    expect((await suggested('rage')).slice(1)).toEqual(Array.from({ length: 9 }, (_, i) => `barrage_${i}`));
    expect(await suggested('rrag')).toEqual(Array.from({ length: 10 }, (_, i) => `barrage_${i}`));
  });
});
