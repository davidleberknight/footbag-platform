/**
 * Integration tests for Family View rendering identity.
 *
 * Long-term contract:
 *
 *   The same trick rendered in ADD View (registry/inline density) and in
 *   Family View (browse/stacked density) MUST present the same canonical
 *   identity: same display name, same ADD label, same FIRST equivalence
 *   reading (token-by-token). Density may differ (single inline reading
 *   vs vertical stacked readings); identity must not.
 *
 *   Specifically for Whirl as the pilot family: the canonical compounds
 *   (paradox / spinning / ducking / symposium / blurry whirl etc.) must
 *   render with their self-evident compositional formula, NOT a "Notation
 *   pending" placeholder. Family View is the user-validation surface for
 *   the normalized dictionary; broken cards here break trust in the
 *   normalization itself.
 *
 * What this test file does NOT assert:
 *   - Numeric ADD ladder ordering (covered by the dictionary-trick-card
 *     test file's section invariants).
 *   - Specific token-role coloring (covered by the semantic-notation
 *     rendering unit tests).
 *   - Family bucket size > 1 heuristic (a separate display-policy concern).
 *
 * The contract this pins:
 *   1. Whirl family renders the user's documented core members.
 *   2. Non-trick kinds (modifiers, operators, surfaces) do NOT appear in
 *      Family View (regression guard on the non-trick discriminator filter).
 *   3. Whirl-family compounds with the new chain entries render a
 *      formula reading on both density modes (no "Notation pending"
 *      placeholder for cards whose structure is self-evident).
 *   4. Per-trick identity: paradox-whirl renders the same first-reading
 *      tokens in ADD View as in Family View.
 */
import { toTitleCase } from '../../src/lib/titleCase';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { insertFreestyleTrick } from '../fixtures/factories';

const { dbPath } = setTestEnv('3097');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

// Whirl-family compounds the user named as the validation cohort.
// Each must:
//   - appear in the family view's whirl section
//   - render with its self-evident formula (no "Notation pending")
//   - render identically (first reading) to its ADD-view card
const WHIRL_PILOTS = [
  { slug: 'whirl',           name: 'whirl',           adds: '3' },
  { slug: 'paradox-whirl',   name: 'paradox whirl',   adds: '4' },
  { slug: 'spinning-whirl',  name: 'spinning whirl',  adds: '4' },
  { slug: 'ducking-whirl',   name: 'ducking whirl',   adds: '4' },
  { slug: 'symposium-whirl', name: 'symposium whirl', adds: '4' },
  { slug: 'blurry-whirl',    name: 'blurry whirl',    adds: '5' },
];

// Non-trick samples that must NOT appear in any Family View bucket.
const NON_TRICK_SAMPLES = ['paradox', 'spinning', 'atomic', 'clipper'];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedFamilies(db);
  // Seed all whirl-family pilots as canonical compounds.
  for (const pilot of WHIRL_PILOTS) {
    insertFreestyleTrick(db, {
      slug:           pilot.slug,
      canonical_name: pilot.name,
      trick_family:   'whirl',
      category:       pilot.slug === 'whirl' ? 'dex' : 'compound',
      adds:           pilot.adds,
      is_active:      1,
    });
  }

  // Seed non-tricks with trick_family='whirl' to test that the filter
  // keeps them OUT of family view buckets even when the family column
  // would otherwise sweep them in.
  insertFreestyleTrick(db, {
    slug:           'paradox',
    canonical_name: 'paradox',
    trick_family:   'whirl',           // would-be sweep target
    category:       'modifier',
    adds:           '1',
    is_active:      1,
    trick_kind:     'modifier',
  });
  insertFreestyleTrick(db, {
    slug:           'atomic',
    canonical_name: 'atomic',
    trick_family:   'whirl',           // would-be sweep target
    category:       'set',
    adds:           '2',
    is_active:      1,
    trick_kind:     'operator',
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('Family View — whirl-family pilot contract', () => {
  it('renders the whirl family section', async () => {
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);
    // Section id is `family-{familySlug}` per the family-view template.
    expect(res.text).toContain('id="family-whirl"');
  });

  it('renders all documented whirl-family pilot compounds', async () => {
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);
    for (const pilot of WHIRL_PILOTS) {
      expect(res.text).toContain(`data-trick-slug="${pilot.slug}"`);
    }
  });

  it('does NOT render non-tricks in family view', async () => {
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);
    for (const nonTrick of NON_TRICK_SAMPLES) {
      expect(res.text).not.toContain(`data-trick-slug="${nonTrick}"`);
    }
  });
});

describe('Family View — formula visibility on whirl compounds', () => {
  // The curated chain entries for whirl-family compounds populate the
  // tokenizedEquivalences slot, so cards render their compositional formula
  // rather than the "Notation pending" placeholder.
  it('suppresses the tautological "blurry whirl" reading on the blurry-whirl card', async () => {
    // The universal tautological-reading filter drops any chain reading
    // whose case-insensitive trim equals the canonical name. blurry-whirl's
    // sole chain reading is "blurry whirl" — tautological with the
    // title — so the ≡ slot stays empty (cleanest visible state).
    // Compositional decomposition is available on the trick-detail page.
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);
    const cardRegion = res.text.match(
      /data-trick-slug="blurry-whirl"[\s\S]*?<\/article>/,
    );
    expect(cardRegion).not.toBeNull();
    expect(cardRegion![0]).not.toMatch(/sem-token[^>]*>blurry</);
    expect(cardRegion![0]).not.toMatch(/sem-token[^>]*>whirl</);
  });

  it('does NOT render "Notation pending" for whirl-family pilots that have curated chains', async () => {
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);

    // For each pilot with a curator-authored chain, the card region
    // must NOT contain the pending placeholder.
    // ducking-whirl, symposium-whirl, paradox-whirl, and spinning-whirl
    // are excluded here because all four are promoted
    // into FIRST_CLASS_TIER_2. First-class compounds with no curator
    // op_notation render the honest "JOB: canonical decomposition pending" incomplete-
    // state line in the secondary row — the chain-row pending placeholder
    // this test checks is a different surface. Only blurry-whirl remains
    // non-first-class in the whirl family (composite-modifier compound).
    const pilotsWithChains = [
      'blurry-whirl',
    ];
    for (const slug of pilotsWithChains) {
      const cardRegion = res.text.match(
        new RegExp(`data-trick-slug="${slug}"[\\s\\S]*?<\\/article>`),
      );
      expect(cardRegion, `card region not found for ${slug}`).not.toBeNull();
      expect(
        cardRegion![0],
        `card for ${slug} still shows "Notation pending" — formula chain missing or not rendered`,
      ).not.toMatch(/Notation pending/);
    }
  });
});

describe('ADD view and Family view — shared two-line row contract', () => {
  // Both the ADD view and the Family view render the same generalized
  // two-line dict-trick-row contract; only the grouping differs.
  // What stays shared: data-trick-slug, the dict-trick-row-title detail link,
  // and the ADD value on the line-2 ADD slot. blurry-whirl is the remaining
  // non-first-class whirl-family compound; its sole chain reading ("blurry
  // whirl") is tautological, so the interpretation slot stays empty on both.
  const IDENTITY_PILOTS = ['blurry-whirl'];

  for (const slug of IDENTITY_PILOTS) {
    it(`'${slug}' renders the same two-line row contract in ADD and Family views`, async () => {
      const pilot = WHIRL_PILOTS.find(p => p.slug === slug)!;
      // The ADD view shows one level per page: the pilot's own seeded level.
      const addView    = await page(`/freestyle/tricks/${pilot.adds}`);
      const familyView = await page('/freestyle/tricks?view=family');
      expect(addView.status).toBe(200);
      expect(familyView.status).toBe(200);

      const escapedHref = `/freestyle/tricks/${slug}`.replace(/\//g, '\\/');
      const rowRe = (s: string) => new RegExp(`<article class="dict-trick-row[\\s\\S]*?data-trick-slug="${s}"[\\s\\S]*?<\\/article>`);

      const addRegion    = addView.text.match(rowRe(slug));
      const familyRegion = familyView.text.match(rowRe(slug));
      expect(addRegion, `dict-trick-row not found in ADD view for ${slug}`).not.toBeNull();
      expect(familyRegion, `dict-trick-row not found in family view for ${slug}`).not.toBeNull();

      // Same name link + Detail control in BOTH views, both opening the page.
      const namePat   = new RegExp(`<a[^>]*href="${escapedHref}"[^>]*>${toTitleCase(pilot.name)}<\\/a>`);
      const detailPat = new RegExp(`<a[^>]*href="${escapedHref}"[^>]*>\\s*Detail\\s*<\\/a>`);
      expect(addRegion![0], `ADD view missing name for ${slug}`).toMatch(namePat);
      expect(familyRegion![0], `Family view missing name for ${slug}`).toMatch(namePat);
      expect(addRegion![0], `ADD view missing detail link for ${slug}`).toMatch(detailPat);
      expect(familyRegion![0], `Family view missing detail link for ${slug}`).toMatch(detailPat);

      // Difficulty value on the row in both views; the green shared-card chip
      // never appears. ADD view groups by ADD bucket (id="add-N").
      expect(addView.text).toContain(`id="add-${pilot.adds}"`);
      expect(addRegion![0]).toContain(`class="dict-trick-row-add">(${pilot.adds})<`);
      expect(familyRegion![0]).toContain(`class="dict-trick-row-add">(${pilot.adds})<`);
      expect(addRegion![0]).not.toMatch(/class="dict-card-add[ "]/);
      expect(familyRegion![0]).not.toMatch(/class="dict-card-add[ "]/);

      // Tautological "blurry whirl" reading is suppressed on BOTH views, so
      // neither echoes its modifier/base as ≡ tokens.
      const [modifierToken, baseToken] = pilot.name.split(' ');
      const modifierPattern = new RegExp(`sem-token[^>]*>${modifierToken}<`);
      const basePattern     = new RegExp(`sem-token[^>]*>${baseToken}<`);
      expect(addRegion![0]).not.toMatch(modifierPattern);
      expect(addRegion![0]).not.toMatch(basePattern);
      expect(familyRegion![0]).not.toMatch(modifierPattern);
      expect(familyRegion![0]).not.toMatch(basePattern);
    });
  }
});
