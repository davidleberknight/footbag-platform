/**
 * Integration tests for Tier-4 ADD-analysis disclosure on trick-detail
 * pages (/freestyle/tricks/:slug).
 *
 * Contract:
 *   - The disclosure renders only for a trick whose row carries a curator
 *     formula breakdown.
 *   - Slugs without a curator-published resolved formula render the
 *     detail page silently (no disclosure section). This is the
 *     Tier-3 silent-absence contract.
 *   - The disclosure exposes ONLY the human-readable `derivation` line
 *     and the `totalAdd` value; provenance is curator-internal and
 *     never renders publicly.
 *   - Worked ADD breakdown terms ('paradox(+1) + mirage(2) = 3 ADD', xbody(N),
 *     dex(N), stall(N), spin(N)) remain forbidden on browse cards and
 *     landing (verified by sibling test files
 *     freestyle.portal.routes.test.ts +
 *     freestyle.dictionary-trick-card.routes.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { insertTrickAsRebuilt } from '../fixtures/stagedFormula';

const { dbPath } = setTestEnv('3140');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // paradox_mirage: a curator formula with breakdown
  // 'paradox(+1) + mirage(2)'. Trick-detail must render the Tier-4
  // disclosure.
  insertTrickAsRebuilt(db, {
    slug: 'paradox_mirage',
    canonical_name: 'paradox mirage',
    trick_family: 'mirage',
    category: 'compound',
    adds: '3',
    is_active: 1,
  });

  // mirage: NOT in resolved-formulas (it is the 2-ADD core atom, not a
  // compound). Trick-detail must render WITHOUT the disclosure
  // (Tier-3 silent suppression).
  insertTrickAsRebuilt(db, {
    slug: 'mirage',
    canonical_name: 'mirage',
    trick_family: 'mirage',
    category: 'dex',
    adds: '2',
    is_active: 1,
  });

  // whirl: NOT in resolved-formulas. Same Tier-3 silent contract.
  insertTrickAsRebuilt(db, {
    slug: 'whirl',
    canonical_name: 'whirl',
    trick_family: 'whirl',
    category: 'dex',
    adds: '3',
    is_active: 1,
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('Trick-detail Tier-4 ADD block — resolved-formula slugs', () => {
  // The ADD block renders as an expand-by-default <dl> "ADD"-labeled
  // row, never a collapsed <details> disclosure. The contract mirrors
  // the Notation Summary card's ADD slot (visible-by-default labeled
  // formula).

  it('renders the ADD block on paradox_mirage (non-first-class compound)', async () => {
    // Note: paradox_mirage may be first-class and render via the
    // Notation Summary instead; assert the derivation text is present
    // somewhere on the page rather than which container holds it.
    // The trailing `= 3 ADD` is stripped on trick-detail surfaces
    // (the hero ADD chip is the authoritative total).
    const res = await page('/freestyle/tricks/paradox_mirage');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/paradox\(\+1\) \+ mirage\(2\)/);
  });

  it('renders the curator-published derivation verbatim inside a <code> element', async () => {
    const res = await page('/freestyle/tricks/paradox_mirage');
    // Either the ADD-block dl OR the Notation Summary derivation slot
    // carries the derivation; assert presence within a <code> tag.
    expect(res.text).toMatch(
      /<code[^>]*>paradox\(\+1\) \+ mirage\(2\)<\/code>/,
    );
  });

  it('states the components once, as the formula, with no restated plain-words line under it', async () => {
    const res = await page('/freestyle/tricks/paradox_mirage');
    // A second line repeating the same components without the punctuation
    // ("paradox +1, mirage 2") only says the formula over again.
    expect(res.text).toMatch(/<code[^>]*>paradox\(\+1\) \+ mirage\(2\)<\/code>/);
    expect(res.text).not.toContain('paradox +1, mirage 2');
    expect(res.text).not.toContain('trick-add-analysis-derivation-plain');
  });

  it('ADD block renders expand-by-default (no <details> collapse remaining)', async () => {
    const res = await page('/freestyle/tricks/paradox_mirage');
    // The collapsed <details> pattern must not render, and the derivation
    // still does, so the absence is not an empty page.
    expect(res.text).toMatch(/<code[^>]*>paradox\(\+1\) \+ mirage\(2\)<\/code>/);
    expect(res.text).not.toMatch(/class="trick-add-analysis-disclosure"/);
    expect(res.text).not.toMatch(/Click to expand/);
  });

  it('does NOT render curator-internal provenance on the public page', async () => {
    const res = await page('/freestyle/tricks/paradox_mirage');
    expect(res.text).toMatch(/<code[^>]*>paradox\(\+1\) \+ mirage\(2\)<\/code>/);
    expect(res.text).not.toContain('canonical inventory');
    expect(res.text).not.toContain('+1 body modifier');
  });
});

describe('Trick-detail Tier-4 ADD block — silent suppression', () => {
  it('omits the ADD-analysis block entirely on mirage (core atom, no resolved formula)', async () => {
    const res = await page('/freestyle/tricks/mirage');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/class="trick-add-analysis-fields"/);
    expect(res.text).not.toMatch(/class="trick-add-analysis-derivation"/);
  });

  it('omits the ADD-analysis block entirely on whirl (core atom, no resolved formula)', async () => {
    const res = await page('/freestyle/tricks/whirl');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/class="trick-add-analysis-fields"/);
  });
});

describe('Trick-detail worked ADD breakdown: shown on the trick page, never on browse cards or the landing', () => {
  it('trick-detail ADD-analysis disclosure is absent from the dictionary browse view', async () => {
    // /freestyle/tricks is the By ADD ladder of registry cards; the
    // trick page's worked ADD breakdown renders only
    // on trick-detail pages, never on the browse ladder.
    const res = await page('/freestyle/tricks');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/class="trick-add-analysis-fields"/);
  });

  it('Tier-4 derivation pattern absent from /freestyle/tricks?view=add browse OUTSIDE first-class cards', async () => {
    // Note: the compact first-class
    // secondary row deliberately renders ADD-breakdown patterns on the
    // 5 pilot browse cards (osis / paradox_mirage / symposium_mirage /
    // atomic_butterfly / ripwalk). The contract still forbids Tier-4
    // patterns on the general non-first-class cohort. We strip the
    // first-class card regions before sweeping for leakage.
    const FIRST_CLASS_PILOT_SLUGS = ['osis', 'paradox_mirage', 'symposium_mirage', 'atomic_butterfly', 'ripwalk'];
    const res = await page('/freestyle/tricks?view=add');
    expect(res.status).toBe(200);
    let sweep = res.text;
    for (const slug of FIRST_CLASS_PILOT_SLUGS) {
      sweep = sweep.replace(new RegExp(`<article[^>]*data-trick-slug="${slug}"[\\s\\S]*?</article>`, 'g'), '');
    }
    // The `= 3 ADD` terminator is stripped from trick-detail +
    // first-class browse breakdowns, so this negative assertion is
    // trivially satisfied; it still pins the contract that the Tier-4
    // derivation-fields class is browse-card-forbidden.
    expect(sweep).not.toMatch(/paradox\(\+1\) \+ mirage\(2\) (=|&#x3D;) 3 ADD/);
    expect(sweep).not.toMatch(/class="trick-add-analysis-fields"/);
  });
});
