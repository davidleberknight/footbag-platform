/**
 * Freestyle dictionary / Freestyle Concepts / observational regression suite.
 *
 * Pins these dictionary / Freestyle Concepts / observational contracts:
 *
 *   - The dictionary landing browse-tab strip carries no Observed Tricks
 *     link.
 *   - The freestyle landing and the media hub both link the shared
 *     Freestyle Media section.
 *   - Freestyle Concepts carries a Jobs notation section anchored at
 *     #jobs-notation, linking the notation article.
 *   - For an atomic-style trick (cloud_kick) the operational notation
 *     renders only once, Execution notation reads before the ADD
 *     derivation, and "unusual surface" never appears where `UNS(1)` is
 *     the bucket token.
 *   - The rev(0) reading lives in the ALT transform row, after ADD.
 *   - flying_clipper ADD accounting renders as `BOD(1) + clipper(1)`,
 *     not `flying(+1)`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import BetterSqlite3 from 'better-sqlite3';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  insertMember,
  insertMemberGallery,
  insertVideoMediaItem,
} from '../fixtures/factories';
import { insertTrickAsRebuilt } from '../fixtures/stagedFormula';

const { dbPath } = setTestEnv('3175');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

const TS = '2026-05-23T00:00:00.000Z';

function insertGalleryRow(db: BetterSqlite3.Database, id: string, name: string, ownerId: string): void {
  insertMemberGallery(db, {
    id, name, owner_member_id: ownerId,
    description: '', is_default: 0, sort_order: 'upload_desc',
    created_at: TS,
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // System member owns the gallery rows under test.
  const fhId = insertMember(db, {
    legacy_member_id: 'fh',
    login_email: 'fh@local.test',
    display_name: 'Footbag Hacky',
  });

  // Gallery rows used by item 3 assertions.
  insertGalleryRow(db, 'gallery_passback_tutorials', 'PassBack Tutorials', fhId);
  // A live #freestyle clip, so the media hub shows its Freestyle card (a sport
  // card appears only while a live clip carries the sport's hashtag).
  insertVideoMediaItem(db, {
    id: 'media_video_glossary_regression_freestyle',
    uploader_member_id: fhId,
    video_platform: 'youtube',
    video_id: 'ytglossreg1',
    video_url: 'https://www.youtube.com/watch?v=ytglossreg1',
    uploaded_at: TS,
    tags: ['#freestyle'],
  });

  // Atomic-ish trick used by items 5+6+8 (compound-description slot,
  // formula row order, UNS rendering).
  insertTrickAsRebuilt(db, {
    slug:                 'cloud_kick',
    canonical_name:       'cloud kick',
    adds:                 '1',
    base_trick:           'cloud_kick',
    trick_family:         'cloud_kick',
    category:             'kick',
    description:          'Kick off the back of the shin.',
    notation:             'CLOUD KICK',
    operational_notation: '[set] > cloud kick',
    review_status:        'expert_reviewed',
    is_active:            1,
  });

  // Bases referenced by toe_stall + clipper FK targets for the
  // compound rows below. Minimal rows; not under direct assertion.
  insertTrickAsRebuilt(db, {
    slug:                 'toe_stall',
    canonical_name:       'toe stall',
    adds:                 '1',
    base_trick:           'toe_stall',
    trick_family:         'toe_stall',
    category:             'surface',
    review_status:        'expert_reviewed',
    is_active:            1,
  });
  insertTrickAsRebuilt(db, {
    slug:                 'clipper',
    canonical_name:       'clipper',
    adds:                 '1',
    base_trick:           'clipper',
    trick_family:         'clipper',
    category:             'body',
    review_status:        'expert_reviewed',
    is_active:            1,
  });
  insertTrickAsRebuilt(db, {
    slug:                 'around_the_world',
    canonical_name:       'around the world',
    adds:                 '2',
    base_trick:           'around_the_world',
    trick_family:         'around_the_world',
    category:             'body',
    review_status:        'expert_reviewed',
    is_active:            1,
  });
  insertTrickAsRebuilt(db, {
    slug:                 'legover',
    canonical_name:       'legover',
    adds:                 '2',
    base_trick:           'legover',
    trick_family:         'legover',
    category:             'body',
    review_status:        'expert_reviewed',
    is_active:            1,
  });

  // flying_clipper, for BOD(1) accounting.
  insertTrickAsRebuilt(db, {
    slug:                 'flying_clipper',
    canonical_name:       'flying clipper',
    adds:                 '2',
    base_trick:           'clipper',
    trick_family:         'clipper',
    category:             'compound',
    description:          'Jumping body kick into clipper position.',
    notation:             'FLYING CLIPPER',
    operational_notation: 'flying > clipper',
    review_status:        'expert_reviewed',
    is_active:            1,
  });

  // illusion, a rev(0) entry: it reverses mirage, whose own ADD the
  // ALT row shows. Seeded here rather than inside its case, so every page this
  // file reads through the shared cache sees the same rows.
  insertTrickAsRebuilt(db, {
    slug:                 'mirage',
    canonical_name:       'mirage',
    adds:                 '2',
    base_trick:           'mirage',
    trick_family:         'mirage',
    category:             'dex',
    review_status:        'expert_reviewed',
    is_active:            1,
  });
  insertTrickAsRebuilt(db, {
    slug:                 'illusion',
    canonical_name:       'illusion',
    adds:                 '2',
    base_trick:           'illusion',
    trick_family:         'illusion',
    category:             'body',
    notation:             'ILLUSION',
    operational_notation: '[set] > illusion',
    review_status:        'expert_reviewed',
    is_active:            1,
    reverse_pair_base:    'mirage',
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ── dictionary landing browse-tab strip ──────────────────────────────────
describe('dictionary landing browse strip has no Observed Tricks tab', () => {
  it('omits the Observed Tricks anchor from the .trick-view-toggle strip', async () => {
    const res = await page('/freestyle/tricks?view=add');
    expect(res.status).toBe(200);
    // Extract just the trick-view-toggle nav element so we don't get
    // a false positive from anchors elsewhere on the page.
    const navMatch = res.text.match(
      /<nav class="trick-view-toggle"[\s\S]*?<\/nav>/,
    );
    expect(navMatch, 'browse-tab nav missing from /freestyle/tricks').toBeTruthy();
    const navHtml = navMatch![0];
    expect(navHtml).not.toContain('/freestyle/emerging-vocabulary');
    expect(navHtml).not.toContain('Observed Tricks');
  });
});

// ── Freestyle Media section reachable from both entry points ───────────
describe('Freestyle Media section reachable from landing and media hub', () => {
  // Defect caught: either entry point losing its link to the shared Freestyle
  // Media section, or that section failing to render.
  it('the freestyle landing and the media hub both link the section, which renders', async () => {
    for (const entry of ['/freestyle', '/media']) {
      const res = await page(entry);
      expect(res.status, entry).toBe(200);
      expect(res.text, entry).toContain('href="/freestyle/media"');
    }
    expect((await page('/freestyle/media')).status).toBe(200);
  });
});

// ── Freestyle Concepts Jobs notation section ─────────────────────────────
describe('Freestyle Concepts has a Jobs notation section citing the notation article', () => {
  // Defect caught: links to the Jobs notation anchor landing at the top of the
  // page, the citation losing its link, or an internal repository path shown
  // to visitors.
  it('carries the jobs-notation anchor and links the article, with no internal path', async () => {
    const res = await page('/freestyle/concepts');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/id="jobs-notation"/);
    expect(res.text).toContain('href="/freestyle/notation-article"');
    expect(res.text).not.toContain('exploration/fborg/JobsNotation.txt');
  });
});

// ── cloud_kick page contract ─────────────────────────────────────────────
describe('cloud_kick formula rows', () => {
  it('renders the ADD breakdown as UNS(1) (no "unusual surface" long form)', async () => {
    const res = await page('/freestyle/tricks/cloud_kick');
    expect(res.status).toBe(200);
    // The `= 1 ADD` terminator is not rendered in trick-detail
    // breakdowns; the hero ADD chip carries the total.
    // Still pin uppercase UNS and absence of the "unusual surface" long form.
    expect(res.text).toMatch(/UNS\(1\)/);
    expect(res.text).not.toMatch(/unusual surface\(\d+\)/);
  });

  it('does not duplicate the operational formula in a compound-description slot', async () => {
    const res = await page('/freestyle/tricks/cloud_kick');
    // The operational notation "[set] > cloud kick" should render at
    // most once on an atomic trick — the Execution notation section is
    // its single home; no second copy renders in a description slot.
    // Count both unescaped (> in plain text) and HTML-escaped (&gt;)
    // forms; the canonical render is escaped inside <code>.
    const occurrences = res.text.match(/\[set\]\s*(?:>|&gt;)\s*cloud kick/g) ?? [];
    expect(occurrences.length).toBeLessThanOrEqual(1);
  });

  it('renders the Execution notation (operational JOB chain) before the ADD derivation', async () => {
    // The operational JOB form now reads in the Execution notation
    // section; it renders above the ADD derivation section so the page
    // reads Movement notation -> Execution notation -> ADD.
    const res = await page('/freestyle/tricks/cloud_kick');
    const execIdx = res.text.indexOf('operational-notation-display');
    const addIdx = res.text.indexOf('trick-add-analysis');
    expect(execIdx).toBeGreaterThan(0);
    expect(addIdx).toBeGreaterThan(0);
    expect(execIdx).toBeLessThan(addIdx);
  });
});

// ── ALT row ordering on a rev(0) entry ───────────────────────────────────
describe('ALT row appears after ADD on rev(0) entries', () => {
  // illusion is a rev(0) entry seeded in beforeAll; the ALT row comes from
  // its reverse_pair_base and the base trick's own ADD.
  it('rev(0) appears in the ALT row, never in the ADD row', async () => {
    const res = await page('/freestyle/tricks/illusion');
    expect(res.status).toBe(200);
    const addIdx = res.text.indexOf('<dt>Difficulty</dt>');
    const altIdx = res.text.indexOf('<dt>ALT</dt>');
    expect(addIdx).toBeGreaterThan(0);
    expect(altIdx).toBeGreaterThan(addIdx);
    // ALT row content carries the rev(0) expression with its base ADD.
    expect(res.text).toMatch(/rev\(0\)\s*\+\s*mirage\(2\)\s*(?:=|&#x3D;)\s*2 ADD/);
  });
});

// ── flying_clipper BOD accounting ────────────────────────────────────────
describe('flying_clipper ADD accounting uses BOD(1)', () => {
  it('renders BOD(1) + clipper(1) on the flying_clipper detail page (terminator stripped)', async () => {
    const res = await page('/freestyle/tricks/flying_clipper');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/BOD\(1\)\s*\+\s*clipper\(1\)/);
    // The old flying(+1) form must not appear in user-facing displays.
    expect(res.text).not.toMatch(/flying\(\+1\)\s*\+\s*clipper\(1\)/);
  });
});
