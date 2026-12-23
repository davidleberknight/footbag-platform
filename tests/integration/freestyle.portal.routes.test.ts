/**
 * Integration tests for freestyle portal pages.
 *
 * Covers:
 *   GET /freestyle/competition  — results-derived competition history
 *   GET /freestyle/history      — the encyclopedia's introduction: how freestyle became a language
 *   GET /freestyle              — landing: data-gated tiles, featured clips, demo video
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import BetterSqlite3 from 'better-sqlite3';
import {
  insertHistoricalPerson,
  insertEvent,
  insertDiscipline,
  insertResultsUpload,
  insertResultEntry,
  insertResultParticipant,
  insertMember,
  insertFreestyleRecord,
  insertFreestyleTrick,
  insertCuratorVideo,
  insertCuratorUrlReference,
} from '../fixtures/factories';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SITE_MEDIA_SLOTS } from '../../src/content/siteMedia';
import { COMPETITION_FORMATS } from '../../src/content/freestyleCompetitionFormats';
import { HISTORY_NARRATIVE } from '../../src/content/freestyleHistoryNarrative';

const { dbPath } = setTestEnv('3111');

// Handlebars escapes these characters in {{ }} output; content-module strings
// are compared against the page in their rendered form.
function escapeHbs(s: string): string {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/`/g, '&#x60;')
    .replace(/=/g, '&#x3D;');
}

let curatedRoot: string;
const FEATURED_YOUTUBE_SLOTS = [
  SITE_MEDIA_SLOTS.freestyle_circle,
  SITE_MEDIA_SLOTS.freestyle_sick_3,
  SITE_MEDIA_SLOTS.freestyle_shred_30,
  SITE_MEDIA_SLOTS.freestyle_reese_1988,
  SITE_MEDIA_SLOTS.freestyle_conlon_1998,
  SITE_MEDIA_SLOTS.freestyle_worlds_2023_team,
  SITE_MEDIA_SLOTS.freestyle_san_marino_2026,
];

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;
// Shared only for pages no test seeds between requests. The landing is
// re-seeded with a demo video partway through, so the requests from that point
// on fetch it fresh.
// cachedGet-writes: the demo-video case seeds after the cached reads and
// fetches /freestyle fresh.
const page = cachedGet(() => createApp());

const PERSON_A = 'person-portal-001';
const PERSON_B = 'person-portal-002';
const PERSON_C = 'person-portal-003';
const PERSON_D = 'person-portal-004';

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Two persons in canonical DB
  insertHistoricalPerson(db, { person_id: PERSON_A, person_name: 'Vera Champion', source_scope: 'CANONICAL', country: 'DE' });
  insertHistoricalPerson(db, { person_id: PERSON_B, person_name: 'Tom Runner', source_scope: 'CANONICAL', country: 'US' });

  // Need a member to own the results upload
  const memberId = insertMember(db);

  // An event with a freestyle competition category
  const eventId = insertEvent(db, {
    title: 'Test Freestyle Open',
    start_date: '2015-06-01',
    end_date: '2015-06-03',
    city: 'Berlin',
    country: 'DE',
  });
  const discId  = insertDiscipline(db, eventId, { name: 'Open Singles Freestyle' });
  const upload1 = insertResultsUpload(db, eventId, memberId);

  // Vera wins, Tom is second
  const entryA = insertResultEntry(db, eventId, upload1, discId, { placement: 1 });
  insertResultParticipant(db, entryA, 'Vera Champion', { historical_person_id: PERSON_A });

  const entryB = insertResultEntry(db, eventId, upload1, discId, { placement: 2 });
  insertResultParticipant(db, entryB, 'Tom Runner', { historical_person_id: PERSON_B });

  // A second event, a world championship: Vera wins again, her one world title.
  const event2Id = insertEvent(db, {
    title: 'Test World Freestyle Championships',
    start_date: '2018-09-10',
    end_date: '2018-09-12',
    city: 'Vienna',
    country: 'AT',
  });
  const disc2Id  = insertDiscipline(db, event2Id, { name: 'Open Singles Freestyle' });
  const upload2  = insertResultsUpload(db, event2Id, memberId);
  const entry2   = insertResultEntry(db, event2Id, upload2, disc2Id, { placement: 1 });
  insertResultParticipant(db, entry2, 'Vera Champion', { historical_person_id: PERSON_A });

  // An event with a doubles category — should NOT count for singles competition page
  // A world-championship doubles win, which must not count as a singles world
  // title for either partner.
  const event3Id = insertEvent(db, {
    title: 'Test World Doubles',
    start_date: '2018-09-10',
    end_date: '2018-09-12',
    city: 'Vienna',
    country: 'AT',
  });
  const disc3Id  = insertDiscipline(db, event3Id, { name: 'Open Doubles Freestyle', team_type: 'doubles', discipline_category: 'freestyle' });
  const upload3  = insertResultsUpload(db, event3Id, memberId);
  const entry3   = insertResultEntry(db, event3Id, upload3, disc3Id, { placement: 1 });
  insertResultParticipant(db, entry3, 'Vera Champion', { historical_person_id: PERSON_A, participant_order: 1 });
  insertResultParticipant(db, entry3, 'Tom Runner', { historical_person_id: PERSON_B, participant_order: 2 });

  // Second doubles entry at a different event (gives Vera+Tom >=2 appearances)
  const event4Id = insertEvent(db, {
    title: 'Test Doubles Cup',
    start_date: '2019-07-01',
    city: 'Prague',
    country: 'CZ',
  });
  const disc4Id  = insertDiscipline(db, event4Id, { name: 'Open Doubles Freestyle', team_type: 'doubles', discipline_category: 'freestyle' });
  const upload4  = insertResultsUpload(db, event4Id, memberId);
  const entry4   = insertResultEntry(db, event4Id, upload4, disc4Id, { placement: 2 });
  insertResultParticipant(db, entry4, 'Vera Champion', { historical_person_id: PERSON_A, participant_order: 1 });
  insertResultParticipant(db, entry4, 'Tom Runner', { historical_person_id: PERSON_B, participant_order: 2 });

  // 51 more pairs, each entered in the same two doubles events and placed below
  // the podium, so the full partnership list runs past fifty.
  for (let n = 1; n <= 51; n++) {
    const left = `person-pair-${n}-left`;
    const right = `person-pair-${n}-right`;
    insertHistoricalPerson(db, { person_id: left, person_name: `Pair ${n} Left`, source_scope: 'CANONICAL' });
    insertHistoricalPerson(db, { person_id: right, person_name: `Pair ${n} Right`, source_scope: 'CANONICAL' });
    for (const [ev, up, disc] of [[event3Id, upload3, disc3Id], [event4Id, upload4, disc4Id]] as const) {
      const entry = insertResultEntry(db, ev, up, disc, { placement: n + 3 });
      insertResultParticipant(db, entry, `Pair ${n} Left`, { historical_person_id: left, participant_order: 1 });
      insertResultParticipant(db, entry, `Pair ${n} Right`, { historical_person_id: right, participant_order: 2 });
    }
  }

  // World titles named by format, as real Worlds contests are: two open singles
  // wins count. An intermediate-class win, an overall standing and a win at an
  // event that only mentions the Worlds do not, so Rita has exactly two titles
  // and Ivan, whose wins are all of the excluded kinds, has none.
  insertHistoricalPerson(db, { person_id: PERSON_C, person_name: 'Rita Format', source_scope: 'CANONICAL', country: 'CZ' });
  insertHistoricalPerson(db, { person_id: PERSON_D, person_name: 'Ivan Excluded', source_scope: 'CANONICAL', country: 'PL' });
  const worldsId = insertEvent(db, {
    title: 'Test World Footbag Championships',
    start_date: '2019-08-01',
    city: 'Warsaw',
    country: 'PL',
  });
  const worldsUpload = insertResultsUpload(db, worldsId, memberId);
  const winAt = (eventId: string, upload: string, disc: string, person: string, name: string) => {
    const entry = insertResultEntry(db, eventId, upload, disc, { placement: 1 });
    insertResultParticipant(db, entry, name, { historical_person_id: person });
  };
  winAt(worldsId, worldsUpload, insertDiscipline(db, worldsId, { name: 'Open Singles Routines' }), PERSON_C, 'Rita Format');
  winAt(worldsId, worldsUpload, insertDiscipline(db, worldsId, { name: 'Sick 3' }), PERSON_C, 'Rita Format');
  winAt(worldsId, worldsUpload,
    insertDiscipline(db, worldsId, { name: 'Intermediate Singles Routines', division_class: 'intermediate' }),
    PERSON_D, 'Ivan Excluded');
  winAt(worldsId, worldsUpload,
    insertDiscipline(db, worldsId, { name: 'Overall Freestyle Champion', is_aggregate_standing: 1 }),
    PERSON_D, 'Ivan Excluded');
  const warmUpId = insertEvent(db, {
    title: 'Test City Open (and Worlds Warm-Up)',
    start_date: '2019-07-25',
    city: 'Warsaw',
    country: 'PL',
  });
  const warmUpUpload = insertResultsUpload(db, warmUpId, memberId);
  winAt(warmUpId, warmUpUpload, insertDiscipline(db, warmUpId, { name: 'Open Singles Routines' }), PERSON_D, 'Ivan Excluded');

  // Tricks and a record, so the landing draws its data-gated dictionary and
  // records tiles.
  insertFreestyleTrick(db, {
    slug: 'whirl', canonical_name: 'whirl', adds: '3', category: 'dex', sort_order: 0,
    operational_notation: '[set] > leggy in dex > ss clipper',
  });
  insertFreestyleTrick(db, {
    slug: 'mirage', canonical_name: 'mirage', adds: '2', category: 'dex', sort_order: 1,
    operational_notation: '[set] > hippy in dex > op toe',
  });
  insertFreestyleTrick(db, {
    slug: 'butterfly', canonical_name: 'butterfly', adds: '3', category: 'dex', sort_order: 2,
    operational_notation: '[set] > hippy out dex > ss clipper',
  });
  insertFreestyleTrick(db, {
    slug: 'around-the-world', canonical_name: 'around the world', adds: '2', category: 'dex', sort_order: 3,
    operational_notation: 'toe > ss leggy in dex > ss toe',
  });
  insertFreestyleRecord(db, {
    id: 'fr-portal-1',
    display_name: 'Vera Champion',
    trick_name: 'whirl',
    value_numeric: 50,
    confidence: 'probable',
  });

  // The featured strip's YouTube videos, stored as curated media under the
  // slots the strip reads.
  curatedRoot = createScratchDir('freestyle-portal-curated');
  const curatorId = insertMember(db, { is_system: 1, slug: 'fh-freestyle' });
  for (const slot of FEATURED_YOUTUBE_SLOTS) {
    insertCuratorUrlReference(db, {
      uploaderMemberId: curatorId,
      curatedRoot,
      category: 'site_videos',
      primarySlug: 'featured',
      videoUrl: slot.videoUrl,
      videoPlatform: 'youtube',
      videoId: new URL(slot.videoUrl).searchParams.get('v')!,
      tags: ['#freestyle'],
    });
  }

  db.close();
  createApp = await importApp();
});

afterAll(() => {
  cleanupTestDb(dbPath);
  removeScratch(curatedRoot);
});

// ---------------------------------------------------------------------------

describe('GET /freestyle/competition', () => {
  it('lists singles world titles, linked to the champion, without counting doubles', async () => {
    const res = await page('/freestyle/competition');
    expect(res.status).toBe(200);
    const start = res.text.indexOf('<h2>Most World Titles</h2>');
    expect(start, 'the world titles section renders').toBeGreaterThan(-1);
    const section = res.text.slice(start, res.text.indexOf('</section>', start));
    // Vera won the singles title and the doubles title at world events; only
    // the singles one is a world title here.
    expect(section).toMatch(new RegExp(`href="/history/${PERSON_A}">Vera Champion</a>[\\s\\S]*?col-num">1<`));
    // Tom's only world win is the doubles one.
    expect(section).not.toContain('Tom Runner');
  });

  // Defect caught: a Worlds contest named by its format (Routines, Sick 3) is
  // left out of a champion's world titles, so the table undercounts the most
  // decorated players; or an intermediate-class win, an overall standing, or a
  // win at an event that only mentions the Worlds is counted as a world title.
  it('counts open singles Worlds wins by category, not by the word freestyle in the name', async () => {
    const res = await page('/freestyle/competition');
    const start = res.text.indexOf('<h2>Most World Titles</h2>');
    const section = res.text.slice(start, res.text.indexOf('</section>', start));
    expect(section).toMatch(new RegExp(`href="/history/${PERSON_C}">Rita Format</a>[\\s\\S]*?col-num">2<`));
    expect(section, 'an excluded win counts as a world title').not.toContain('Ivan Excluded');
    // ordering-is-the-contract: the table ranks by title count, most first.
    expect(section.indexOf('Rita Format'), 'two titles rank above one').toBeLessThan(section.indexOf('Vera Champion'));
  });

  it('carries no podium leaderboards, era counts or nation tables', async () => {
    // The page keeps the formats and world titles; the wider statistics pages
    // were cut as page furniture.
    const res = await page('/freestyle/competition');
    expect(res.text).toContain('<h2>Most World Titles</h2>');
    for (const cut of [
      'Documented Competitors', 'Events by Era', 'Competition Milestones',
      'Most Successful Nations', 'Freestyle Around the World',
    ]) {
      expect(res.text, `${cut} renders`).not.toContain(cut);
    }
  });

  // Defect caught: the page repeats a list of freestyle events the site's own
  // events pages already carry, duplicating them as a second listing.
  it('lists no events of its own, while still showing the world titles', async () => {
    const res = await page('/freestyle/competition');
    expect(res.text).toContain('<h2>Most World Titles</h2>');
    expect(res.text).not.toContain('Test Freestyle Open');
    expect(res.text).not.toMatch(/href="\/events\/event_[a-z0-9_]+"/);
  });

  // Defect caught: a format the content module defines drops out of the
  // formats table, or the table regains a per-format event count.
  it('renders every competition format the content defines, without event counts', async () => {
    const res = await page('/freestyle/competition');
    expect(COMPETITION_FORMATS.length).toBeGreaterThan(0);
    for (const f of COMPETITION_FORMATS) {
      expect(res.text, `Missing format: ${f.key}`).toContain(`<td class="fw-600">${escapeHbs(f.name)}</td>`);
    }
    expect(res.text).not.toContain('<th class="col-num">Documented events</th>');
  });

  // Defect caught: the back link the service shapes stops rendering, leaving
  // the page with no way back to the freestyle landing.
  it('renders the back link to /freestyle', async () => {
    const res = await page('/freestyle/competition');
    expect(res.text).toContain('<p class="page-back-link"><a href="/freestyle" class="action-link">');
  });
});

// ---------------------------------------------------------------------------

describe('GET /freestyle/history', () => {
  // Defect caught: a narrative section the content module defines is dropped
  // or reordered, or loses the anchor other pages link into.
  it('renders every narrative section in order, each with its anchor', async () => {
    const res = await page('/freestyle/history');
    expect(res.status).toBe(200);
    expect(HISTORY_NARRATIVE.sections.length).toBeGreaterThan(0);
    let lastIdx = -1;
    for (const s of HISTORY_NARRATIVE.sections) {
      const idx = res.text.indexOf(`<section id="${s.id}"`);
      expect(idx, `Missing or out-of-order section: ${s.id}`).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }
  });

  // Defect caught: the thesis, an intro paragraph, or a section's heading or
  // paragraph the content module defines fails to render (a template field
  // typo or a dropped field in the service).
  it('renders the thesis, the intro, and every section heading and paragraph', async () => {
    const res = await page('/freestyle/history');
    expect(res.text).toContain(`<p>${escapeHbs(HISTORY_NARRATIVE.thesis)}</p>`);
    for (const p of HISTORY_NARRATIVE.intro) {
      expect(res.text, `Missing intro paragraph: ${p.slice(0, 40)}`).toContain(`<p>${escapeHbs(p)}</p>`);
    }
    for (const s of HISTORY_NARRATIVE.sections) {
      expect(res.text, `Missing heading: ${s.id}`).toContain(`<h2>${escapeHbs(s.heading)}</h2>`);
      for (const p of s.paragraphs) {
        expect(res.text, `Missing paragraph in ${s.id}: ${p.slice(0, 40)}`).toContain(`<p>${escapeHbs(p)}</p>`);
      }
    }
  });

  // Defect caught: a link under the opening (the Big Add Posse credit) is
  // dropped, or renders after the narrative instead of with the opening.
  it('renders every opening link before the first section', async () => {
    const res = await page('/freestyle/history');
    const firstSection = res.text.indexOf(`<section id="${HISTORY_NARRATIVE.sections[0]!.id}"`);
    const opening = res.text.slice(res.text.indexOf('class="wrapper longform-article"'), firstSection);
    expect(HISTORY_NARRATIVE.introLinks.length).toBeGreaterThan(0);
    for (const l of HISTORY_NARRATIVE.introLinks) {
      expect(opening, `Missing opening link: ${l.label}`).toContain(`href="${l.href}">${escapeHbs(l.label)}</a>`);
    }
  });

  // Defect caught: a section link or onward link the content module defines is
  // dropped, or lands in the wrong section. Each section's links are checked
  // inside that section, since the same href recurs across sections. Family
  // links are left out: they render only while the family has a page, and this
  // suite seeds no families.
  it('renders every section link inside its own section, and every onward link', async () => {
    const res = await page('/freestyle/history');
    let checked = 0;
    for (const s of HISTORY_NARRATIVE.sections) {
      const start = res.text.indexOf(`<section id="${s.id}"`);
      expect(start, `Missing section: ${s.id}`).toBeGreaterThan(-1);
      const slice = res.text.slice(start, res.text.indexOf('</section>', start));
      for (const l of s.links ?? []) {
        if (!('href' in l)) continue;
        expect(slice, `Missing link in ${s.id}: ${l.href}`).toContain(`href="${escapeHbs(l.href)}"`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
    const lastSection = HISTORY_NARRATIVE.sections[HISTORY_NARRATIVE.sections.length - 1]!;
    // The onward block sits between the last narrative section and the back link.
    const blockStart = res.text.indexOf('</section>', res.text.indexOf(`<section id="${lastSection.id}"`));
    const blockEnd = res.text.indexOf('class="page-back-link"', blockStart);
    expect(blockEnd, 'the back link closes the page').toBeGreaterThan(blockStart);
    const afterSections = res.text.slice(blockStart, blockEnd);
    expect(HISTORY_NARRATIVE.whereNext.length).toBeGreaterThan(0);
    for (const l of HISTORY_NARRATIVE.whereNext) {
      expect(afterSections, `Missing onward link: ${l.href}`).toContain(`href="${escapeHbs(l.href)}"`);
    }
  });

  // Defect caught: a reader meets the same button twice on the page, because a
  // section's links and the onward block both carry the same destination.
  it('draws no button label more than once', async () => {
    const res = await page('/freestyle/history');
    const labels = [...res.text.matchAll(/<a class="btn btn-outline" href="[^"]*">([^<]*)<\/a>/g)].map((m) => m[1]!);
    expect(labels.length).toBeGreaterThan(1);
    const repeated = labels.filter((label, i) => labels.indexOf(label) !== i);
    expect(repeated).toEqual([]);
  });

  // Defect caught: the retired learning index linked again in place of the lessons.
  it('does not link the retired learning index', async () => {
    const res = await page('/freestyle/history');
    expect(res.text).toContain('id="this-encyclopedia"');
    expect(res.text).not.toContain('href="/freestyle/learn"');
  });
});

// ---------------------------------------------------------------------------
// GET /freestyle — landing
//
// The gated dictionary and records tiles with their tables seeded, the
// featured clips drawn from stored curated media, and the curator demo video.
// ---------------------------------------------------------------------------

describe('GET /freestyle — landing', () => {
  it('renders the intro lede the service shapes', async () => {
    const res = await page('/freestyle');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="content-section freestyle-portal-lede"/);
    expect(res.text).toContain('freestyle-portal-lede-paragraph');
  });

  // ── Banner 1 — The Language of Freestyle ────────────────────────────────
  it('links the vocabulary destinations, the dictionary tile included once tricks are seeded', async () => {
    const res = await page('/freestyle');
    for (const href of [
      '/freestyle/tricks',
      '/freestyle/glossary',
      '/freestyle/concepts',
      '/freestyle/sets',
      '/freestyle/operators',
    ]) {
      expect(res.text, `Banner 1 href ${href}`).toContain(`href="${href}"`);
    }
  });

  // ── Banner 2 — Competition ──────────────────────────────────────────────
  it('links the analysis destinations, the records tile included once a record is seeded', async () => {
    const res = await page('/freestyle');
    for (const href of [
      '/freestyle/records',
      '/freestyle/competition',
    ]) {
      expect(res.text, `Banner 2 href ${href}`).toContain(`href="${href}"`);
    }
  });

  it('the retired Insights address is not found and nothing links to it', async () => {
    const res = await request(createApp()).get('/freestyle/insights');
    expect(res.status).toBe(404);
    for (const path of ['/freestyle', '/freestyle/history', '/freestyle/combo-analysis']) {
      const linking = await page(path);
      expect(linking.text, `${path} links to the retired Insights page`).not.toContain('href="/freestyle/insights"');
    }
  });

  it('records are never framed as "World Records"', async () => {
    // Defect caught: the landing calls the consecutive-completion records
    // world records, a claim the records do not support.
    const res = await page('/freestyle');
    expect(res.text).toContain('href="/freestyle/records"');
    expect(res.text).not.toContain('World Records');
  });

  // ── Featured videos showcase ────────────────────────────────────────────
  it('renders a featured card for each clip whose curated media row is stored', async () => {
    const res = await page('/freestyle');
    for (const key of ['circle', 'sick3', 'shred30', 'reese-1988', 'conlon-1998', 'worlds-2023-team', 'san-marino-2026']) {
      expect(res.text).toContain(`id="featured-${key}"`);
    }
    // The self-hosted clip has no stored row here, so its card is left out
    // rather than rendered empty; the seeded case below shows it present.
    expect(res.text).not.toContain('id="featured-fountain-shred"');
  });

  it('lazy-loads the featured competition-format videos via the video-facade partial', async () => {
    const res = await page('/freestyle');
    // No eager YouTube iframe on initial load — the facade swaps it in on click.
    expect(res.text).not.toMatch(/<iframe[^>]+src=["']https:\/\/www\.youtube(-nocookie)?\.com\/embed\//);
    for (const videoId of ['aMr5e5wlgeE', 'h6F0aPIpC1o', 'wb75xzvAs68']) {
      expect(res.text).toContain(`href="https://www.youtube.com/watch?v&#x3D;${videoId}"`);
      expect(res.text).toContain(`data-embed-url="https://www.youtube-nocookie.com/embed/${videoId}?rel&#x3D;0"`);
    }
    expect(res.text).toContain('class="video-facade"');
    expect(res.text).toContain('target="_blank"');
    expect(res.text).toContain('rel="noopener noreferrer"');
  });

  // ── Demo video ──────────────────────────────────────────────────────────
  it('omits the curator demo-video native player when no FH media is seeded', async () => {
    const res = await page('/freestyle');
    expect(res.text).not.toMatch(/<video[^>]*\bautoplay\b[^>]*\bloop\b[^>]*\bmuted\b/);
    expect(res.text).not.toContain('/media-store/');
  });

  it('renders the curator demo video when an FH-owned #demo_freestyle item is seeded', async () => {
    const seedDb = new BetterSqlite3(dbPath);
    try {
      const fhId = (seedDb.prepare('SELECT id FROM members WHERE is_system = 1 LIMIT 1').get() as { id: string }).id;
      insertCuratorVideo(seedDb, {
        uploaderMemberId: fhId,
        sourceFilename: 'demo-freestyle.mp4',
        slotTag: '#demo_freestyle',
        caption: 'Demonstration of freestyle footbag',
      });
    } finally {
      seedDb.close();
    }

    const res = await request(createApp()).get('/freestyle');
    expect(res.text).toContain('class="demo-video"');
    expect(res.text).toMatch(/\/media-store\/[^"]+-video\.mp4\?v(?:=|&#x3D;)[^"]+/);
    expect(res.text).toContain('Demonstration of freestyle footbag');
    expect(res.text).toContain('autoplay');
    expect(res.text).toContain('playsinline');
  });

  it('renders the self-hosted featured clip as a click-to-play card once its curator row is stored', async () => {
    const seedDb = new BetterSqlite3(dbPath);
    let mediaId: string;
    try {
      const system = seedDb.prepare('SELECT id FROM members WHERE is_system = 1 LIMIT 1').get() as { id: string } | undefined;
      const fhId = system?.id ?? insertMember(seedDb, { is_system: 1, slug: 'fh-fountain' });
      mediaId = insertCuratorVideo(seedDb, {
        uploaderMemberId: fhId,
        sourceFilename: 'fountain-shred.mp4',
        slotTag: '#demo_fountain_shred',
        caption: 'Seeded fountain clip',
      });
    } finally {
      seedDb.close();
    }

    const res = await request(createApp()).get('/freestyle');
    const start = res.text.indexOf('id="featured-fountain-shred"');
    expect(start).toBeGreaterThan(-1);
    const card = res.text.slice(start, res.text.indexOf('</article>', start));
    expect(card).toContain('data-platform="s3"');
    expect(card).toContain(`${mediaId}-video.mp4`);
    // Eight cards in all: the seven YouTube videos plus this one.
    expect(res.text.match(/class="card featured-card"/g)).toHaveLength(8);
  });

  // The demo clip starts on its own and loops forever, so the visitor needs a
  // way to stop it; the native controls are that mechanism.
  it('gives the looping demo clip controls on the landing', async () => {
    const landing = await request(createApp()).get('/freestyle');
    expect(landing.text).toMatch(/<video[^>]*\bautoplay\b[^>]*\bcontrols\b/);
  });
});

// ---------------------------------------------------------------------------
// GET /freestyle/partnerships
// ---------------------------------------------------------------------------

describe('GET /freestyle/partnerships', () => {
  it('shows partnership with both partner names', async () => {
    const res = await page('/freestyle/partnerships');
    expect(res.status).toBe(200);
    // Vera + Tom have 2 doubles appearances → should appear
    expect(res.text).toContain('Vera Champion');
    expect(res.text).toContain('Tom Runner');
  });

  it('links partner names to history pages', async () => {
    const res = await page('/freestyle/partnerships');
    expect(res.text).toContain(`/history/${PERSON_A}`);
    expect(res.text).toContain(`/history/${PERSON_B}`);
  });

  // Defect caught: a pair's appearance count drifts from its results. Seeded:
  // Vera and Tom entered two doubles events together.
  it('shows the pair\'s appearance count from the results', async () => {
    const res = await page('/freestyle/partnerships');
    expect(res.text).toMatch(new RegExp(
      `href="/history/${PERSON_A}">Vera Champion</a> / <a href="/history/${PERSON_B}">Tom Runner</a></td>\\s*<td class="col-num">2</td>`,
    ));
  });

  // Defect caught: the page repeats the same pairs in short highlight tables
  // lifted from the full list, so one list reads as four.
  it('shows the partnerships as one ranked table, each pair once', async () => {
    const res = await page('/freestyle/partnerships');
    expect(res.text.match(/<table class="data-table">/g) ?? []).toHaveLength(1);
    expect(res.text.match(new RegExp(`href="/history/${PERSON_A}">Vera Champion</a> / `, 'g')) ?? []).toHaveLength(1);
  });

  // Defect caught: the list stops at a fixed number of pairs, so a pair that
  // qualifies is missing. Seeded: 51 pairs with two events each, plus Vera and Tom.
  it('lists every pair that qualifies', async () => {
    const res = await page('/freestyle/partnerships');
    expect(res.text.match(/<td class="col-rank">/g) ?? []).toHaveLength(52);
    for (const n of [1, 51]) expect(res.text).toContain(`Pair ${n} Left`);
  });

  it('offers a back link to the competition page it is reached from', async () => {
    const res = await page('/freestyle/partnerships');
    expect(res.text).toContain('<a href="/freestyle/competition" class="action-link">');
  });
});
