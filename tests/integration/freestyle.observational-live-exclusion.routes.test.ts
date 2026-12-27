/**
 * Emerging Vocabulary live publication gate: the observational universe is a pure
 * CSV artifact and carries every documented name, including ones already published
 * or aliased in the database. A candidate that is now a tracked trick of its own
 * leaves the page. A candidate that is now another name for an active trick is
 * settled: it leaves the investigations and their counts, and stays in the Name
 * Archive as another name for that trick, linked to it. Both apply at request
 * time, so an in-app edit takes effect immediately.
 *
 * Pins: active-canonical exclusion, the alias entry and its link, the alias of an
 * inactive trick and a name under review staying hidden, hyphen/underscore slug
 * normalization at the comparison boundary, an unaffected control row, and the
 * rules questions' name counts recomputed from the runtime-filtered universe.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Handlebars from 'handlebars';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleTrick, insertFreestyleTrickAlias } from '../fixtures/factories';
import { OBSERVATIONAL_UNIVERSE } from '../../src/content/freestyleObservationalUniverse';
import { EV_REVIEW_HELD_NAMES } from '../../src/content/freestyleEvReviewHold';

const { dbPath } = setTestEnv('3121');
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

// Comparison key mirrors the service: alphanumeric-only, so a hyphen candidate
// slug and an underscore database slug collapse to the same key.
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// Pick real candidates from the generated universe so the test tracks the
// module. Ruling-gated primaries are the stable active population.
const RULING = OBSERVATIONAL_UNIVERSE.filter(c => c.groupPrimary && c.publicSection === 'ruling');
const EXCLUDED_ACTIVE = RULING[0];                                 // excluded via active trick
const CONTROL = RULING[1];                                        // unaffected control (ruling, unseeded)
const ALIAS_ARCHIVE = OBSERVATIONAL_UNIVERSE.find(c =>             // settled by alias, from the archive
  c.groupPrimary && c.publicSection !== 'ruling' && c.slug !== EXCLUDED_ACTIVE?.slug && /[a-z]/i.test(c.name));
const ALIAS_RULING = RULING[2];                                   // settled by alias, from an open question
const ALIAS_REJECTED = OBSERVATIONAL_UNIVERSE.find(c => c.groupPrimary && c.publicationState === 'rejected');
const ALIAS_OF_INACTIVE = RULING[3];                              // alias of an inactive trick
const HELD_OUT_TRICK = RULING[4];                                 // an inactive trick's own name
const HIDDEN_ALIAS = RULING[5];                                   // an alias a curator keeps off the trick page
const UNDER_REVIEW = OBSERVATIONAL_UNIVERSE.find(c =>              // held for review, aliased all the same
  c.groupPrimary && EV_REVIEW_HELD_NAMES.has(c.name.trim().toLowerCase()));
const SETTLED = [ALIAS_ARCHIVE, ALIAS_RULING, ALIAS_REJECTED];
// Its candidate slug is a shortened form of its name, so slug and name can each
// be an alias of a different trick.
const SHORTENED_NAMES = OBSERVATIONAL_UNIVERSE.filter(c =>
  c.groupPrimary && key(c.name) !== key(c.slug)
  && !EV_REVIEW_HELD_NAMES.has(c.name.trim().toLowerCase())
  && ![EXCLUDED_ACTIVE, CONTROL, ALIAS_OF_INACTIVE, HELD_OUT_TRICK, HIDDEN_ALIAS, UNDER_REVIEW, ...SETTLED]
    .some(o => key(o!.slug) === key(c.slug)));
const SHORTENED = SHORTENED_NAMES[0];                             // the whole name is an alias too
const SHORTENED_ONLY = SHORTENED_NAMES.find(c => key(c.slug) !== key(SHORTENED!.slug)); // only the slug is
// The slug form of a whole name, as an alias of that name stores it.
const nameSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  // Active canonical trick whose underscore slug matches the hyphen candidate
  // slug once normalized: proves active-canonical exclusion + slug normalization.
  insertFreestyleTrick(db, {
    slug: EXCLUDED_ACTIVE!.slug.replace(/-/g, '_'),
    canonical_name: EXCLUDED_ACTIVE!.name, adds: '2', category: 'dex',
    review_status: 'expert_reviewed', is_active: 1,
  });
  // A canonical trick to be the alias target, with a slug that is NOT a candidate.
  insertFreestyleTrick(db, {
    slug: 'zzz_alias_target', canonical_name: 'ZZZ Alias Target', adds: '2',
    category: 'dex', review_status: 'expert_reviewed', is_active: 1,
  });
  // Aliases whose slugs match other candidates: one from the archive, one from an
  // open question, one set aside after review, and one held for review.
  for (const c of [...SETTLED, UNDER_REVIEW]) {
    insertFreestyleTrickAlias(db, c!.slug.replace(/-/g, '_'), 'zzz_alias_target', c!.name);
    if (key(c!.name) !== key(c!.slug)) insertFreestyleTrickAlias(db, nameSlug(c!.name), 'zzz_alias_target', c!.name);
  }
  insertFreestyleTrick(db, {
    slug: 'zzz_named_target', canonical_name: 'ZZZ Named Target', adds: '2',
    category: 'dex', review_status: 'expert_reviewed', is_active: 1,
  });
  insertFreestyleTrickAlias(db, SHORTENED!.slug.replace(/-/g, '_'), 'zzz_alias_target', 'ZZZ Shortened Form');
  for (const slug of new Set([HIDDEN_ALIAS!.slug.replace(/-/g, '_'), nameSlug(HIDDEN_ALIAS!.name)])) {
    insertFreestyleTrickAlias(db, slug, 'zzz_alias_target', HIDDEN_ALIAS!.name, { alias_display: 0 });
  }
  insertFreestyleTrickAlias(db, nameSlug(SHORTENED!.name), 'zzz_named_target', SHORTENED!.name);
  insertFreestyleTrickAlias(db, SHORTENED_ONLY!.slug.replace(/-/g, '_'), 'zzz_alias_target', 'ZZZ Other Shortened Form');
  insertFreestyleTrick(db, {
    slug: 'zzz_inactive_target', canonical_name: 'ZZZ Inactive Target', adds: '2',
    category: 'dex', review_status: 'curated', is_active: 0,
  });
  insertFreestyleTrickAlias(db, ALIAS_OF_INACTIVE!.slug.replace(/-/g, '_'), 'zzz_inactive_target', ALIAS_OF_INACTIVE!.name);
  insertFreestyleTrick(db, {
    slug: HELD_OUT_TRICK!.slug.replace(/-/g, '_'), canonical_name: 'ZZZ Held Out Row',
    adds: '2', category: 'dex', review_status: 'curated', is_active: 0,
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

/** The archive entries whose name is exactly `name`. */
const entriesNamed = (html: string, name: string): string[] =>
  [...html.matchAll(/<li data-archive-name[\s\S]*?<\/li>/g)].map(m => m[0])
    .filter(li => /">([^<]*?)\s*</.exec(li)?.[1] === Handlebars.escapeExpression(name));

describe('GET /freestyle/emerging-vocabulary — live publication exclusion', () => {
  it('excludes a candidate now published as an active canonical trick (slug normalized)', async () => {
    const res = await page('/freestyle/emerging-vocabulary');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(EXCLUDED_ACTIVE!.name);
  });

  // Defect caught: a recorded name vanishes from the archive the moment it is
  // settled as another name for a Dictionary trick, so a visitor who looks it up
  // finds nothing instead of the trick.
  it('keeps a candidate now registered as an alias in the archive, once, linked to its trick', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    for (const c of SETTLED) {
      const entries = entriesNamed(res.text, c!.name);
      expect(entries, c!.name).toHaveLength(1);
      expect(entries[0], c!.name).toContain('data-outcome="represented"');
      expect(entries[0], c!.name).toContain('href="/freestyle/tricks/zzz_alias_target"');
      expect(entries[0], c!.name).not.toContain('href="#');
    }
  });

  // Defect caught: a reader is sent to the wrong trick, because the name was
  // matched on its shortened slug while the dictionary holds the whole name as
  // another name for a different trick.
  it('links a name to the trick that name is an alias of, not the one its shortened slug matches', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    const entries = entriesNamed(res.text, SHORTENED!.name);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain('href="/freestyle/tricks/zzz_named_target"');
  });

  // Defect caught: a name that says which side or direction ("near", "far",
  // "same side") is called another name for the trick its shortened form names,
  // though nothing on record says so of the whole name.
  it('does not list a name when only its shortened slug is an alias', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    expect(entriesNamed(res.text, SHORTENED_ONLY!.name)).toHaveLength(0);
  });

  // Defect caught: the archive tells readers a name means a trick although a
  // curator keeps that name for search only and off the trick's own page.
  it('does not list a name whose alias a curator keeps hidden', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    expect(entriesNamed(res.text, HIDDEN_ALIAS!.name)).toHaveLength(0);
  });

  // Defect caught: a reader sees a character's code in a name instead of the character.
  it('shows no undecoded character code in a name', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    expect(res.text).toContain('Scorpion’s Tail Swirl');
    expect(res.text).not.toMatch(/\\u[0-9a-f]{4}/i);
  });

  // Defect caught: a settled name is still listed as waiting on a decision.
  it('takes a candidate now registered as an alias out of the investigations', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    const investigations = res.text.slice(0, res.text.indexOf('id="name-archive"'));
    expect(investigations).toContain(CONTROL!.name);
    expect(investigations).not.toContain(ALIAS_RULING!.name);
  });

  // Defect caught: a name still being checked, or one that names only an
  // inactive trick, is shown as settled.
  it('hides a name under review, and the names of tricks that are not active', async () => {
    const res = await page('/freestyle/emerging-vocabulary?outcome=all');
    for (const c of [UNDER_REVIEW, ALIAS_OF_INACTIVE, HELD_OUT_TRICK, EXCLUDED_ACTIVE]) {
      expect(entriesNamed(res.text, c!.name), c!.name).toHaveLength(0);
    }
    expect(res.text).not.toContain('zzz_inactive_target');
  });

  it('still renders an unaffected control candidate', async () => {
    const res = await page('/freestyle/emerging-vocabulary');
    expect(res.text).toContain(CONTROL!.name);
  });
});

describe('held-out investigation with no held-out rows', () => {
  // Defect caught: with no trick held out of the dictionary, the page still
  // shows an empty held-out investigation or counts one that is not there.
  it('renders no held-out investigation and does not count one', async () => {
    const res = await page('/freestyle/emerging-vocabulary');
    // This file seeds no pending database rows.
    expect(res.text).not.toContain('id="held-out"');
    const rendered = res.text.match(/data-investigation>/g)?.length ?? 0;
    expect(rendered).toBeGreaterThan(0);
    expect(Number(res.text.match(/data-investigation-count>(\d+)</)?.[1])).toBe(rendered);
  });
});

describe('observational counts recomputed from the runtime-filtered universe', () => {
  // Defect caught: a rules question keeps counting a name the dictionary has
  // since published, so its count overstates what is still open.
  it('the rules questions\' name counts sum to the filtered ruling count, not the baked census', async () => {
    const res = await page('/freestyle/emerging-vocabulary');
    const publishedKeys = new Set([
      key(EXCLUDED_ACTIVE!.slug), key(HELD_OUT_TRICK!.slug),
      ...[...SETTLED, SHORTENED, SHORTENED_ONLY, HIDDEN_ALIAS, UNDER_REVIEW, ALIAS_OF_INACTIVE].map(c => key(c!.slug)),
    ]);
    const expectedRuling = RULING
      .filter(c => !publishedKeys.has(key(c.slug)) && !EV_REVIEW_HELD_NAMES.has(c.name.trim().toLowerCase()))
      .length;
    // The name count each rules question shows, summed.
    const rendered = [...res.text.matchAll(/id="question-[^"]+" data-investigation>[\s\S]*?data-name-count>\((\d+)\)/g)]
      .reduce((n, m) => n + Number(m[1]), 0);
    expect(rendered).toBe(expectedRuling);
    // The seeded active-canonical candidate was a ruling row, so the filtered
    // count is strictly below the raw census (proving at least one live exclusion).
    expect(expectedRuling).toBeLessThan(RULING.length);
  });
});
