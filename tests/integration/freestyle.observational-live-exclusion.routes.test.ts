/**
 * Emerging Vocabulary live publication gate: the observational universe is a pure
 * CSV artifact and carries every documented name, including ones already published
 * or aliased in the database. The rendered surface excludes any candidate whose
 * name is a db-tracked trick (any status) or a registered alias, applied at
 * request time so an in-app edit takes effect immediately, and every rendered
 * count is recomputed from the filtered rows.
 *
 * Pins: active-canonical exclusion, alias exclusion, hyphen/underscore slug
 * normalization at the comparison boundary, an unaffected control row, and the
 * rules questions' name counts recomputed from the runtime-filtered universe.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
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
const EXCLUDED_ALIAS = OBSERVATIONAL_UNIVERSE.find(c =>            // excluded via alias (non-ruling)
  c.groupPrimary && c.publicSection !== 'ruling' && c.slug !== EXCLUDED_ACTIVE?.slug && /[a-z]/i.test(c.name));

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
  // An alias whose slug matches another candidate: proves alias exclusion.
  insertFreestyleTrickAlias(db, EXCLUDED_ALIAS!.slug.replace(/-/g, '_'), 'zzz_alias_target', EXCLUDED_ALIAS!.name);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/emerging-vocabulary — live publication exclusion', () => {
  it('excludes a candidate now published as an active canonical trick (slug normalized)', async () => {
    const res = await page('/freestyle/emerging-vocabulary');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(EXCLUDED_ACTIVE!.name);
  });

  it('excludes a candidate now registered as an alias', async () => {
    const res = await page('/freestyle/emerging-vocabulary');
    expect(res.text).not.toContain(EXCLUDED_ALIAS!.name);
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
      key(EXCLUDED_ACTIVE!.slug), key('zzz_alias_target'), key(EXCLUDED_ALIAS!.slug),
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
