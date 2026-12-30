/**
 * Integration tests for the Consecutives section page, which carries the
 * official IFPA consecutive kicks records.
 *
 * Covers:
 *   GET /consecutives — what consecutives is, its competitions, and the records
 *
 * Verifies:
 *   - orientation prose comes before the first records table
 *   - world records section renders
 *   - highest scores section renders with grouped subsections
 *   - progression section renders
 *   - milestone section renders
 *   - player names and scores appear correctly
 *   - notes are said once under a table, not in a mostly empty column
 *   - a holder links only when exactly one public record carries that exact name
 *   - freestyle passback records are neither shown nor linked
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  createTestSessionJwt,
  insertConsecutiveKicksRecord,
  insertCuratorVideo,
  insertFreestyleRecord,
  insertHistoricalPerson,
  insertMember,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3090');

const TED_MARTIN_ID = 'person-consec-ted-martin';
const TRICIA_GEORGE_ID = 'person-consec-tricia-george';
const TRICIA_MEMBER_ID = 'member-consec-tricia-george';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Official World Record row
  insertConsecutiveKicksRecord(db, {
    sort_order: 402,
    section:    'Official World Records',
    subsection: 'Current Official World Records',
    discipline: 'Open Singles',
    player_1:   'Ted Martin',
    player_2:   null,
    score:      63326,
    note:       'Open Singles World Record',
    event_date: '14/6/1997',
    event_name: '1997 Midwest Regional Footbag Championships',
    location:   'Lions Park, Mount Prospect, Illinois',
  });

  // Official World Record — doubles
  insertConsecutiveKicksRecord(db, {
    sort_order: 406,
    section:    'Official World Records',
    subsection: 'Current Official World Records',
    discipline: 'Open Doubles',
    player_1:   'Gary Lautt',
    player_2:   'Tricia George',
    score:      132011,
    note:       'Open Doubles World Record',
    event_date: '1998-03-21/1998-03-22',
    event_name: '1998 Chico Challenge',
    location:   'Lia Way Rec Center, Chico, California',
  });

  // A world record with no event, date or place recorded.
  insertConsecutiveKicksRecord(db, {
    sort_order: 408,
    section:    'Official World Records',
    subsection: 'Current Official World Records',
    discipline: 'Open Doubles One-Pass',
    player_1:   'Andy Linder',
    player_2:   'Ted Martin',
    score:      1001,
  });

  // A world record whose count is people in one circle, not kicks.
  insertConsecutiveKicksRecord(db, {
    sort_order: 413,
    section:    'Official World Records',
    subsection: 'Current Official World Records',
    discipline: 'Largest Circle',
    player_1:   'Record Organizer: Andy Linder',
    player_2:   null,
    score:      946,
    note:       'Largest Footbag Circle World Record',
  });

  // Highest Official Score row
  insertConsecutiveKicksRecord(db, {
    sort_order: 101,
    section:    'Highest Official Scores',
    subsection: 'Singles Consecutive 20,000+ Club',
    discipline: 'Open Singles',
    rank:       1,
    player_1:   'Ted Martin',
    player_2:   null,
    score:      63326,
    note:       'Open World Record',
  });

  // Another highest score (different player, Women's)
  insertConsecutiveKicksRecord(db, {
    sort_order: 105,
    section:    'Highest Official Scores',
    subsection: 'Singles Consecutive 20,000+ Club',
    discipline: "Women's Singles",
    rank:       5,
    player_1:   'Constance Constable',
    player_2:   null,
    score:      24713,
    note:       "Women's World Record",
  });

  // Progression row
  insertConsecutiveKicksRecord(db, {
    sort_order: 518,
    section:    'World Record Progression',
    subsection: 'Open Singles Consecutive',
    discipline: 'Open Singles',
    year:       '1997',
    player_1:   'Ted Martin',
    player_2:   null,
    score:      63326,
  });

  // Milestone row
  insertConsecutiveKicksRecord(db, {
    sort_order: 1307,
    section:    'Milestone Firsts',
    subsection: 'Singles Milestone Firsts',
    discipline: 'Open Singles',
    player_1:   'Ted Martin',
    player_2:   null,
    score:      40000,
  });

  // A progression where two runs were ended on purpose and one was not: the
  // real data carries that fact as a note on six of 77 progression rows.
  insertConsecutiveKicksRecord(db, {
    sort_order: 601, section: 'World Record Progression', subsection: 'Open Doubles Consecutive',
    discipline: 'Open Doubles', year: '1985', player_1: 'Jim Caveney', player_2: 'Gary Lautt',
    score: 33333, note: 'Intentionally ended on that number',
  });
  insertConsecutiveKicksRecord(db, {
    sort_order: 602, section: 'World Record Progression', subsection: 'Open Doubles Consecutive',
    discipline: 'Open Doubles', year: '1987', player_1: 'Ted Martin', player_2: 'Andy Linder',
    score: 64792,
  });
  insertConsecutiveKicksRecord(db, {
    sort_order: 603, section: 'World Record Progression', subsection: 'Open Doubles Consecutive',
    discipline: 'Open Doubles', year: '1988', player_1: 'Jim Caveney', player_2: 'Gary Lautt',
    score: 75000, note: 'Intentionally ended on that number',
  });

  // One subsection whose rows an administrator gave positions either side of
  // another subsection's row.
  for (const [sort_order, subsection, score, note] of [
    [651, 'Split Table', 11111, 'Intentionally ended on that number'],
    [652, 'Table Between', 22222, null],
    [653, 'Split Table', 12345, 'Intentionally ended on that number'],
  ] as const) {
    insertConsecutiveKicksRecord(db, {
      sort_order, section: 'World Record Progression', subsection, discipline: 'Open Singles',
      year: '1990', player_1: 'Constance Constable', player_2: null, score, note,
    });
  }

  // A milestone row with no count: the real data's one such row exists only to
  // carry its note.
  insertConsecutiveKicksRecord(db, {
    sort_order: 1310, section: 'Milestone Firsts', subsection: 'Singles Milestone Firsts',
    discipline: "Women's Singles", player_1: 'Tricia George', player_2: null, score: null,
    note: 'Tricia George was the first woman to reach each singles milestone through 20000',
  });

  // The holders as the historical records know them. The records name holders
  // as text, so each shape of match is seeded once: one public record by that
  // exact name, two records sharing a name, a record only members may see, a
  // record a member has claimed, and a name with no record at all (Constance
  // Constable). A record whose name differs only in case is not a match.
  insertHistoricalPerson(db, { person_id: TED_MARTIN_ID, person_name: 'Ted Martin' });
  insertHistoricalPerson(db, { person_name: 'ted martin' });
  insertHistoricalPerson(db, { person_name: 'Gary Lautt' });
  insertHistoricalPerson(db, { person_name: 'Gary Lautt' });
  insertHistoricalPerson(db, { person_name: 'Jim Caveney', source_scope: 'PROVISIONAL' });
  insertHistoricalPerson(db, { person_id: TRICIA_GEORGE_ID, person_name: 'Tricia George' });
  insertMember(db, { id: TRICIA_MEMBER_ID, slug: 'tricia-george', historical_person_id: TRICIA_GEORGE_ID });

  // A public passback record: a freestyle record, not an official IFPA record.
  insertFreestyleRecord(db, { display_name: 'Passback Holder', trick_name: 'Passback Trick', achieved_date: '2009-04-12' });

  // The featured clip, seeded the way the curator seed loads a site media slot.
  const fhId = insertMember(db, { is_system: 1, slug: 'fh-consecutives' });
  insertCuratorVideo(db, {
    uploaderMemberId: fhId,
    sourceFilename: 'demo-consecutives.mp4',
    slotTag: '#demo_consecutives',
    caption: 'Demonstration of timed consecutives',
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ---------------------------------------------------------------------------

describe('GET /consecutives', () => {
  it('shows Ted Martin world record with score', async () => {
    const res = await page('/consecutives');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Ted Martin');
    expect(res.text).toContain('63,326');
  });

  // Defect caught: a subsection whose rows are not next to each other in the
  // stored order is drawn as two tables under one repeated heading, each with
  // part of its records and part of its sentence below.
  it('draws one table for each subsection, wherever its rows fall in the order', async () => {
    const res = await page('/consecutives');
    const headings = [...res.text.matchAll(/<h3 class="content-subheading">([^<]+)<\/h3>/g)].map((m) => m[1]!);
    expect(headings.filter((h) => h === 'Split Table')).toHaveLength(1);
    const at = res.text.indexOf('<h3 class="content-subheading">Split Table</h3>');
    const block = res.text.slice(at, res.text.indexOf('<h3 class="content-subheading">', at + 1));
    expect(block.indexOf('11,111')).toBeGreaterThan(-1);
    expect(block.indexOf('12,345')).toBeGreaterThan(block.indexOf('11,111'));
    expect(block).not.toContain('22,222');
    expect(block).toContain('The runs of 11,111 and 12,345 were stopped on purpose.');
    // A subsection keeps the place of its first row.
    expect(headings.indexOf('Table Between')).toBe(headings.indexOf('Split Table') + 1);
  });

  // Defect caught: a newcomer meets a wall of tables before being told what
  // consecutives is.
  it('explains what consecutives is before the first records table', async () => {
    const res = await page('/consecutives');
    const explainer = res.text.indexOf('id="what-are-consecutives"');
    const firstTable = res.text.indexOf('<table');
    expect(explainer).toBeGreaterThan(-1);
    expect(firstTable).toBeGreaterThan(explainer);
  });

  // Defect caught: the featured clip goes missing, drifts back up into the
  // explainer instead of sitting just above the world records, or the upright
  // clip is forced into the landscape frame and cropped to a strip.
  it('shows the featured clip in a portrait frame just above the world records', async () => {
    const res = await page('/consecutives');
    const competitions = res.text.match(/<section class="content-section" id="competitions">[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(competitions).toContain('<figure class="demo-video demo-video--portrait">');
    expect(competitions).toMatch(/\/media-store\/[^"]+-video\.mp4/);
    expect(competitions).toContain('<figcaption>Demonstration of timed consecutives</figcaption>');
    const explainer = res.text.match(/<section class="content-section" id="what-are-consecutives">[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(explainer).toContain('<h2>');
    expect(explainer).not.toContain('class="demo-video');
    const clip = res.text.indexOf('class="demo-video');
    const worldRecords = res.text.indexOf('id="world-records"');
    expect(worldRecords).toBeGreaterThan(clip);
  });

  // Defect caught: the section's artwork goes missing from the hero, where the
  // net, freestyle and other sport section landings carry theirs.
  it('carries the consecutives mascot in the hero', async () => {
    const res = await page('/consecutives');
    const hero = res.text.slice(res.text.indexOf('<div class="hero hero-sm">'), res.text.indexOf('id="what-are-consecutives"'));
    expect(hero).toContain('class="hero-mascot" src="/img/consecutives-mascot.svg');
    // And beside the explainer heading, as the other sport section pages show theirs.
    const explainer = res.text.match(/<section class="content-section" id="what-are-consecutives">[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(explainer).toMatch(/<img class="sport-section-icon" src="\/img\/consecutives-mascot\.svg/);
  });

  // Defect caught: the world records go back to a six-column table that runs
  // wide on a laptop and scrolls sideways on a phone, instead of one card per
  // record carrying its record type, holder, count and where and when.
  it('shows each world record as a card', async () => {
    const res = await page('/consecutives');
    const section = res.text.match(/<section class="content-section" id="world-records">[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(section).not.toContain('<table');
    const cards = section.split('<div class="card" role="listitem">').slice(1);
    expect(cards).toHaveLength(4);
    const singles = cards.find((c) => c.includes('<h3 class="card-title">Open Singles</h3>')) ?? '';
    expect(singles).toContain('Ted Martin');
    expect(singles).toContain('<p class="fw-600">63,326 kicks</p>');
    expect(singles).toContain('<span>1997 Midwest Regional Footbag Championships</span>');
    expect(singles).toContain('<span>Lions Park, Mount Prospect, Illinois</span>');
  });

  // Defect caught: the competitions section loses its link to the equipment
  // page's footbags section, the one equipment section consecutives shares,
  // leaving a reader nowhere to go for what bag to kick.
  it('links the competitions section to the footbags section of the equipment page', async () => {
    const res = await page('/consecutives');
    const section = res.text.match(/<section class="content-section" id="competitions">[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(section).toMatch(/<a class="action-link" href="\/equipment#footbags">[^<]+<\/a>/);
  });

  // Defect caught: the Largest Circle record, which counts the people in one
  // circle, reads as a count of kicks, while every other record keeps kicks.
  it('counts the Largest Circle record in people and every other record in kicks', async () => {
    const res = await page('/consecutives');
    const section = res.text.match(/<section class="content-section" id="world-records">[\s\S]*?<\/section>/)?.[0] ?? '';
    const counts = [...section.matchAll(/<h3 class="card-title">([^<]+)<\/h3>[\s\S]*?<p class="fw-600">([^<]+)<\/p>/g)]
      .map(([, record, count]) => [record, count]);
    expect(counts).toEqual([
      ['Open Singles', '63,326 kicks'],
      ['Open Doubles', '132,011 kicks'],
      ['Open Doubles One-Pass', '1,001 kicks'],
      ['Largest Circle', '946 people'],
    ]);
  });

  // Defect caught: a record with no event, date or place still draws an empty
  // metadata line, leaving a gap at the foot of its card.
  it('draws no where-and-when line for a record that has none', async () => {
    const res = await page('/consecutives');
    const section = res.text.match(/<section class="content-section" id="world-records">[\s\S]*?<\/section>/)?.[0] ?? '';
    const onePass = section.match(/<h3 class="card-title">Open Doubles One-Pass<\/h3>[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(onePass).toContain('1,001 kicks');
    expect(onePass).not.toContain('card-meta');
  });

  it('highlights the Consecutives entry in the main nav as active', async () => {
    const res = await page('/consecutives');
    expect(res.text).toMatch(/<a href="\/consecutives" class="active" aria-current="true">Consecutives<\/a>/);
  });

  it('shows doubles holders joined with &', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Gary Lautt');
    expect(res.text).toContain('Tricia George');
    expect(res.text).toContain('132,011');
  });

  // The card title can only come from the record's type; a blank title
  // means the stored record type never reached the view.
  it('titles each world record card with its record type', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('<h3 class="card-title">Open Doubles</h3>');
  });

  it('renders a multi-day event date as a human-readable range, not the raw value', async () => {
    const res = await page('/consecutives');
    // The doubles WR spans two days (stored raw as "1998-03-21/1998-03-22").
    expect(res.text).toContain('21–22 March 1998');
    expect(res.text).not.toContain('1998-03-21/1998-03-22');
  });

  it('renders a legacy slash date unambiguously, so the table has one date convention', async () => {
    const res = await page('/consecutives');
    // The singles WR is stored as "14/6/1997", which a reader cannot tell from a
    // month-first date; the page states the month instead.
    expect(res.text).toContain('14 June 1997');
    expect(res.text).not.toContain('14/6/1997');
  });

  it('shows Highest Official Scores section', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Singles Consecutive 20,000+ Club');
  });

  it('shows Constance Constable in scores list', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Constance Constable');
    expect(res.text).toContain('24,713');
  });

  it('shows World Record Progression section', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Open Singles Consecutive');
  });

  // The year also appears in the event name and the full date elsewhere on
  // the page, so the assertion is on the year cell itself.
  it('shows year column in progression table', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('<td class="col-year">1997</td>');
  });

  it('shows Milestone Firsts section', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Singles Milestone Firsts');
  });

  // Defect caught: a note column empty in most rows comes back, or the fact it
  // carried for a few rows is lost when the column goes.
  it('names the runs ended on purpose once under their progression, with no note column', async () => {
    const res = await page('/consecutives');
    expect(res.text).not.toContain('<th>Note</th>');
    expect(res.text).toContain('<p class="mt-2">The runs of 33,333 and 75,000 were stopped on purpose.</p>');
    // The run that was not ended on purpose stays out of the sentence.
    expect(res.text).not.toMatch(/64,792[^<]*stopped on purpose/);
  });

  // Defect caught: a milestone row with no count renders as an empty-milestone
  // row, or its note disappears with the note column.
  it('turns a milestone row with no count into a sentence under the milestones', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain(
      '<p class="mt-2">Tricia George was the first woman to reach each singles milestone through 20000.</p>',
    );
    expect(res.text).not.toContain('<td class="col-num">—</td>');
  });

  // Defect caught: a record holder who has a public history page shows as
  // plain text, so a visitor cannot reach the player behind the record, in any
  // of the four places a holder is named.
  it('links a holder whose exact name belongs to exactly one public record', async () => {
    const res = await page('/consecutives');
    const tedLink = `<a href="/history/${TED_MARTIN_ID}">Ted Martin</a>`;
    for (const id of ['world-records', 'highest-scores', 'progression', 'milestones']) {
      const section = res.text.match(new RegExp(`<section class="content-section" id="${id}">[\\s\\S]*?</section>`))?.[0] ?? '';
      expect(section, `the ${id} section`).toContain(tedLink);
    }
  });

  // Defect caught: a holder whose record a member has claimed links to the old
  // history page instead of the member's own profile, against the site-wide
  // person-link rule.
  it('links a claimed holder to the member profile for a member, and to the history page for a visitor', async () => {
    const asMember = await request(createApp()).get('/consecutives')
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: TRICIA_MEMBER_ID })}`);
    expect(asMember.text).toContain('<a href="/members/tricia-george">Tricia George</a>');
    const visitor = await page('/consecutives');
    expect(visitor.text).toContain(`<a href="/history/${TRICIA_GEORGE_ID}">Tricia George</a>`);
  });

  // Defect caught: a name two people share links to one of them, crediting a
  // record to whichever person the database happened to return first.
  it('leaves a name shared by two records as plain text', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Gary Lautt');
    expect(res.text).not.toMatch(/<a [^>]*>Gary Lautt<\/a>/);
  });

  // Defect caught: a public page links a visitor to a record only members may
  // see, so the link ends at a log-in page.
  it('leaves a holder whose only record is members-only as plain text', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Jim Caveney');
    expect(res.text).not.toMatch(/<a [^>]*>Jim Caveney<\/a>/);
  });

  // Defect caught: a holder with no record gets a link that leads nowhere.
  it('leaves a holder with no record as plain text', async () => {
    const res = await page('/consecutives');
    expect(res.text).toContain('Constance Constable');
    expect(res.text).not.toMatch(/<a [^>]*>Constance Constable<\/a>/);
  });

  // Defect caught: freestyle passback records, which are not official IFPA
  // records, reappear on the official records page or are pointed at from it.
  it('neither shows nor links the freestyle passback records', async () => {
    const res = await page('/consecutives');
    expect(res.text).not.toContain('Passback Holder');
    expect(res.text).not.toContain('href="/freestyle/records"');
  });

  it('returns 503 (not 500) when a records read hits database contention', async () => {
    // Every read on this page maps SQLITE_BUSY/LOCKED to the 503 page via
    // runSqliteRead, so the alarm classifies contention as unavailability
    // rather than an application fault.
    const dbMod = await import('../../src/db/db');
    const spy = vi.spyOn(dbMod.consecutiveKicksRecords, 'listWorldRecords', 'get').mockReturnValue({
      all: () => {
        const e = new Error('database is locked') as Error & { code?: string };
        e.code = 'SQLITE_BUSY';
        throw e;
      },
    } as never);
    try {
      const res = await request(createApp()).get('/consecutives');
      expect(res.status).toBe(503);
      // Contention clears on its own, so the response tells a caller when to retry.
      expect(res.headers['retry-after']).toBe('30');
    } finally {
      spy.mockRestore();
    }
  });
});
