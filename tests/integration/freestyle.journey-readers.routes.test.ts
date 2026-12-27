/**
 * Whole reader journeys through the freestyle encyclopedia, signed out, each
 * from where the reader really starts to the thing they came for. Two readers:
 * a beginner, who arrives from the freestyle landing page, a trick row, a
 * friend's link or a half-remembered name; and an expert, who opens a page or a
 * saved view directly.
 *
 * A reader moves only by links and forms the served page offers, so a page that
 * loses its way onward, links to an address that hops or is not found, or asks
 * for a sign-in fails the journey. Every expected value is worked out by hand
 * from the rows seeded here. Page wording is never asserted: targets are found by
 * seeded data, element id, attribute or link address. Where a page draws a
 * curated list, the list itself is read, so a curator's change to it is not a
 * failure.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from 'supertest';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { decode, formsOn } from '../fixtures/formBrowser';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { seedStagedSets, stagedSet } from '../fixtures/stagedSets';
import { seedStagedGlossary } from '../fixtures/stagedGlossary';
import { seedStagedOperatorsAndModifiers } from '../fixtures/stagedOperators';
import {
  insertDiscipline,
  insertEvent,
  insertFreeformTag,
  insertFreestyleGlossaryTerm,
  insertFreestyleRecord,
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
  insertGalleryCriterionTag,
  insertHistoricalPerson,
  insertMember,
  insertMemberGallery,
  insertResultEntry,
  insertResultParticipant,
  insertVideoMediaItem,
  type FreestyleTrickOverrides,
} from '../fixtures/factories';
import { OBSERVATIONAL_UNIVERSE } from '../../src/content/freestyleObservationalUniverse';
import { EV_REVIEW_HELD_NAMES } from '../../src/content/freestyleEvReviewHold';
import { START_NEXT_STEPS } from '../../src/content/freestyleStartNextSteps';
import { STAGED_FAMILIES } from '../../freestyle/inputs/curator_content/freestyleFamilies';

const { dbPath } = setTestEnv('7741');
let createApp: Awaited<ReturnType<typeof importApp>>;

// ── The seeded encyclopedia ─────────────────────────────────────────────────

// Active tricks, shaped as the built dictionary holds them: a base trick is its
// own base and family, a compound names both, and an unfinished one lacks
// notation and prose but is still a trick.
const TRICKS: (FreestyleTrickOverrides & { slug: string; canonical_name: string; adds: string })[] = [
  { slug: 'toe_stall', canonical_name: 'toe stall', adds: '1', base_trick: 'toe_stall', trick_family: 'toe_stall', category: 'surface',
    notation: 'TOE STALL', operational_notation: 'SET > SAME TOE [DEL]', description: 'Catch and balance the bag on the top of your foot.' },
  { slug: 'clipper_stall', canonical_name: 'clipper stall', adds: '2', base_trick: 'clipper_stall', trick_family: 'clipper_stall', category: 'surface',
    notation: 'CLIPPER STALL', operational_notation: 'SET > OP CLIP [XBD] [DEL]', description: 'Catch the bag on your foot held across your body.' },
  { slug: 'around_the_world', canonical_name: 'around the world', adds: '2', base_trick: 'around_the_world', trick_family: 'around_the_world', category: 'dex',
    notation: 'ATW', operational_notation: 'TOE > SAME IN [DEX] > SAME TOE [DEL]', description: 'Circle one leg all the way around the footbag between two toe delays.' },
  { slug: 'mirage', canonical_name: 'mirage', adds: '2', base_trick: 'mirage', trick_family: 'mirage', category: 'dex',
    notation: 'MIRAGE', operational_notation: 'SET > OP IN [DEX] > OP TOE [DEL]',
    description: 'From a toe set, the other foot circles the bag once and you catch it on the toe that set it.',
    learning_notes: 'Set the bag straight up, not arced.' },
  { slug: 'pixie', canonical_name: 'pixie', adds: '2', base_trick: 'pixie', trick_family: 'pixie', category: 'set',
    notation: 'PIXIE', operational_notation: 'TOE > SAME IN [DEX] > OP TOE [DEL]', description: 'Circle the setting leg around the bag as it rises.' },
  { slug: 'butterfly', canonical_name: 'butterfly', adds: '3', base_trick: 'butterfly', trick_family: 'butterfly', category: 'compound',
    notation: 'BUTTERFLY', operational_notation: 'SET > OP OUT [DEX] > OP CLIP [XBD] [DEL]', description: 'A leg over that goes straight into a clipper.' },
  { slug: 'whirl', canonical_name: 'whirl', adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'dex',
    notation: 'WHIRL', operational_notation: 'SET > OP IN [DEX] > OP CLIP [XBD] [DEL]', description: 'Circle the footbag with the support leg and catch it on a clipper.' },
  { slug: 'paradox_mirage', canonical_name: 'paradox mirage', adds: '3', base_trick: 'mirage', trick_family: 'mirage',
    notation: 'PARADOX MIRAGE', operational_notation: 'CLIP > OP IN [PDX] [DEX] > OP TOE [DEL]', description: 'A mirage with the hips switching sides.' },
  { slug: 'ripwalk', canonical_name: 'ripwalk', adds: '4', base_trick: 'butterfly', trick_family: 'butterfly',
    notation: 'STEPPING BUTTERFLY', operational_notation: 'CLIP > OP IN [DEX] >> OP OUT [DEX] > OP CLIP [XBD] [DEL]',
    description: 'A butterfly with a stepping set in front of it.',
    execution_summary: 'Step over the bag as it rises.', learning_notes: 'The stepping set is the heart of the move.',
    prerequisite_notes: 'A fast, reliable butterfly.' },
  { slug: 'ducking_butterfly', canonical_name: 'ducking butterfly', adds: '4', base_trick: 'butterfly', trick_family: 'butterfly',
    notation: 'DUCKING BUTTERFLY', operational_notation: 'SET > DUCK [BOD] > OP OUT [DEX] > OP CLIP [XBD] [DEL]', description: 'Duck the bag before a butterfly.' },
  { slug: 'spinning_whirl', canonical_name: 'spinning whirl', adds: '4', base_trick: 'whirl', trick_family: 'whirl',
    notation: 'SPINNING WHIRL', operational_notation: 'CLIP > (back) SPIN [BOD] > OP IN [DEX] > OP CLIP [XBD] [DEL]', description: 'A whirl with a full body spin first.' },
  { slug: 'paradox_whirl', canonical_name: 'paradox whirl', adds: '4', base_trick: 'whirl', trick_family: 'whirl',
    notation: 'PARADOX WHIRL', operational_notation: 'CLIP > SAME IN [PDX] [DEX] > OP CLIP [XBD] [DEL]', description: 'A whirl set from one clipper and caught on the other.',
    review_aspect: 'add' },
  { slug: 'zorba_whirl', canonical_name: 'zorba whirl', adds: '5', base_trick: 'whirl', trick_family: 'whirl' },
  // The other tricks the teaching pages name, under their real scores and families.
  { slug: 'legover', canonical_name: 'legover', adds: '2', base_trick: 'legover', trick_family: 'legover', category: 'dex' },
  { slug: 'pickup', canonical_name: 'pickup', adds: '2', base_trick: 'pickup', trick_family: 'pickup', category: 'dex' },
  { slug: 'illusion', canonical_name: 'illusion', adds: '2', base_trick: 'illusion', trick_family: 'illusion', category: 'dex' },
  { slug: 'orbit', canonical_name: 'orbit', adds: '2', trick_family: 'orbit', category: 'dex' },
  { slug: 'swirl', canonical_name: 'swirl', adds: '3', base_trick: 'swirl', trick_family: 'swirl', category: 'dex' },
  { slug: 'osis', canonical_name: 'osis', adds: '3', base_trick: 'osis', trick_family: 'osis' },
  { slug: 'quantum_mirage', canonical_name: 'quantum mirage', adds: '3', base_trick: 'mirage', trick_family: 'mirage' },
  { slug: 'torque', canonical_name: 'torque', adds: '4', base_trick: 'osis', trick_family: 'osis' },
  { slug: 'atom_smasher', canonical_name: 'atom smasher', adds: '4', base_trick: 'mirage', trick_family: 'mirage' },
  { slug: 'atomic_butterfly', canonical_name: 'atomic butterfly', adds: '4', base_trick: 'butterfly', trick_family: 'butterfly' },
  { slug: 'blur', canonical_name: 'blur', adds: '4', base_trick: 'mirage', trick_family: 'mirage' },
  { slug: 'mobius', canonical_name: 'mobius', adds: '5', base_trick: 'torque', trick_family: 'torque' },
];

// A name the outside sources record, settled as another name for a Dictionary
// trick, and one still being decided. Both come from the committed list of
// outside names; nothing in the seeded dictionary is called either. Each is the
// only name on the list holding its own text, so a search for it finds one name.
const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const TRICK_KEYS = new Set(TRICKS.map((t) => plain(t.slug)));
const listed = OBSERVATIONAL_UNIVERSE.filter((r) =>
  r.groupPrimary && !TRICK_KEYS.has(plain(r.slug)) && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase())
  && /^[a-z][a-z ]{7,}$/i.test(r.name)
  && OBSERVATIONAL_UNIVERSE.filter((o) => o.name.toLowerCase().includes(r.name.toLowerCase())).length === 1);
const bareTarget = (t: string): string => t.replace(/^(canonical|alias):/, '');
const SETTLED = listed.find((r) =>
  r.publicSection === 'archive' && r.publicationState === 'already-represented'
  && /^(canonical|alias):[a-z0-9_]+$/.test(r.resolvedTarget)
  && !TRICK_KEYS.has(plain(bareTarget(r.resolvedTarget)))
  && !plain(bareTarget(r.resolvedTarget)).includes(plain(r.name)))!;
const SETTLED_TRICK = bareTarget(SETTLED.resolvedTarget);
const UNDECIDED = listed.find((r) => r.publicSection === 'ruling' && r.publicationState !== 'rejected')!;

// A glossary term that sorts first by its name and last by its stored address, so
// the list is in order only if it is sorted by what the reader sees.
const EARLY_TERM = 'Aaa Journey Term';

const HOLDER = 'hp-journey-holder';
const RIVAL = 'hp-journey-rival';
const SYSTEM = 'journey-system';
const MEMBER = 'journey-member';

const CURATED_MIRAGE = 'media_video_journey_mirage_lesson';
const MEMBER_MIRAGE = 'media_video_journey_mirage_member';
const CURATED_WHIRL = 'media_video_journey_whirl_lesson';
const RECORD_RIPWALK = 'media_video_journey_ripwalk_record';

function gallery(db: BetterSqlite3.Database, id: string, tag: string): void {
  insertMemberGallery(db, { id, owner_member_id: SYSTEM, name: `Name ${id}` });
  const has = db.prepare('SELECT id FROM tags WHERE tag_normalized = ?').get(tag) as { id: string } | undefined;
  insertGalleryCriterionTag(db, id, has?.id ?? insertFreeformTag(db, { tag_normalized: tag, tag_display: tag }));
}

function clip(db: BetterSqlite3.Database, id: string, owner: string, videoId: string, tags: string[]): void {
  insertVideoMediaItem(db, {
    id, uploader_member_id: owner, caption: `Caption ${id}`, video_platform: 'youtube', video_id: videoId,
    video_url: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnail_url: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`, tags,
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM, slug: 'footbag_hacky', display_name: 'Footbag Hacky', is_system: 1, onboarding: 'none' });
  insertMember(db, { id: MEMBER, slug: 'journey_member', display_name: 'Journey Member' });
  seedStagedFamilies(db);
  seedStagedSets(db);
  seedStagedGlossary(db);
  insertFreestyleGlossaryTerm(db, { slug: 'zz-early', term: EARLY_TERM });
  insertFreestyleTrickModifier(db, { slug: 'stepping', modifier_name: 'stepping', modifier_type: 'set' });
  insertFreestyleTrickModifier(db, { slug: 'backside', modifier_name: 'backside', modifier_type: 'body' });
  seedStagedOperatorsAndModifiers(db);

  TRICKS.forEach((t, i) => insertFreestyleTrick(db, { ...t, sort_order: i + 1 }));
  insertFreestyleTrick(db, { slug: SETTLED_TRICK, canonical_name: SETTLED_TRICK.replace(/_/g, ' '), adds: '6', sort_order: 90 });
  insertFreestyleTrickModifierLink(db, 'ripwalk', 'stepping');
  insertFreestyleTrickModifierLink(db, 'ducking_butterfly', 'ducking');
  insertFreestyleTrickModifierLink(db, 'paradox_mirage', 'paradox');
  insertFreestyleTrickModifierLink(db, 'paradox_whirl', 'paradox');
  insertFreestyleTrickModifierLink(db, 'spinning_whirl', 'spinning');
  // Held out of the dictionary: not a trick a reader browses.
  insertFreestyleTrick(db, { slug: 'pending_whirl', canonical_name: 'pending whirl', adds: '4', base_trick: 'whirl', trick_family: 'whirl',
    is_active: 0, review_status: 'pending' });
  for (const modifier of ['stepping', 'spinning', 'paradox']) insertFreestyleTrickModifierLink(db, 'pending_whirl', modifier);
  // The built dictionary keeps a row for each modifier, which is not a trick.
  insertFreestyleTrick(db, { slug: 'spinning', canonical_name: 'spinning', adds: '1', category: 'modifier', trick_kind: 'modifier' });

  // Shown names, and names kept so that a search or an old address still works.
  insertFreestyleTrickAlias(db, 'walk_the_rip', 'ripwalk', 'walk the rip');
  insertFreestyleTrickAlias(db, 'rip_wok', 'ripwalk', 'rip wok', { alias_type: 'technical', alias_display: 0 });
  insertFreestyleTrickAlias(db, 'atw', 'around_the_world', 'atw', { alias_type: 'technical', alias_display: 0 });

  // Records: the leader holds two. One is dated to the month, one carries the
  // stand-in date an empty source cell leaves, one names nothing in the
  // dictionary, one is an unconfirmed name and one is not public.
  insertHistoricalPerson(db, { person_id: HOLDER, person_name: 'Hanna Holder' });
  insertHistoricalPerson(db, { person_id: RIVAL, person_name: 'Ruben Rival' });
  insertFreestyleRecord(db, { id: 'rec_ripwalk', person_id: HOLDER, display_name: null, trick_name: 'Ripwalk', value_numeric: 83,
    adds_count: 9, achieved_date: '2010-06-01', date_precision: 'month', video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  insertFreestyleRecord(db, { id: 'rec_mirage', person_id: HOLDER, display_name: null, trick_name: 'Mirage', value_numeric: 214, achieved_date: '1905-03-04' });
  insertFreestyleRecord(db, { id: 'rec_unknown', person_id: RIVAL, display_name: null, trick_name: 'Unheard Of Move', value_numeric: 12, adds_count: 7, achieved_date: '2016-01-01', date_precision: 'year' });
  insertFreestyleRecord(db, { id: 'rec_review', display_name: 'Petra Pending', trick_name: 'Whirl', value_numeric: 31, curator_review_note: 'Which whirl this names is an open question.' });
  insertFreestyleRecord(db, { id: 'rec_provisional', display_name: 'Paul Provisional', trick_name: 'Butterfly', value_numeric: 999, confidence: 'provisional' });

  clip(db, CURATED_MIRAGE, SYSTEM, 'journeyMir1', ['#mirage', '#freestyle', '#trick', '#curated', '#anz_trikz']);
  clip(db, MEMBER_MIRAGE, MEMBER, 'journeyMir2', ['#mirage', '#by_journey_member']);
  clip(db, CURATED_WHIRL, SYSTEM, 'journeyWhi1', ['#whirl', '#freestyle', '#trick', '#curated', '#anz_trikz']);
  clip(db, RECORD_RIPWALK, SYSTEM, 'journeyRip1', ['#ripwalk', '#freestyle', '#trick', '#curated', '#passback_records']);
  gallery(db, 'gallery_anz_trikz', '#anz_trikz');
  gallery(db, 'gallery_passback_records', '#passback_records');
  // A folder whose gallery holds nothing yet; the other folders have no gallery at all.
  gallery(db, 'gallery_shred_global', '#shred_global');

  // Two freestyle doubles routines by one pair: the partnerships the competition
  // page leads to.
  const event = insertEvent(db, { title: 'Journey Open', start_date: '2015-06-01', end_date: '2015-06-02' });
  for (const name of ['Open Doubles Routines', 'Intermediate Doubles Routines']) {
    const doubles = insertDiscipline(db, event, { name, discipline_category: 'freestyle', team_type: 'doubles' });
    const entry = insertResultEntry(db, event, null, doubles, { placement: 1 });
    insertResultParticipant(db, entry, 'Hanna Holder', { historical_person_id: HOLDER, participant_order: 1 });
    insertResultParticipant(db, entry, 'Ruben Rival', { historical_person_id: RIVAL, participant_order: 2 });
  }

  db.close();
  createApp = await importApp();
});
afterAll(() => cleanupTestDb(dbPath));

// ── The reader ──────────────────────────────────────────────────────────────

interface Link { href: string; text: string }
interface Page { at: string; status: number; hop: string | null; main: string; title: string; h1: string; links: Link[] }

const words = (html: string): string => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const linksIn = (html: string): Link[] =>
  [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({ href: decode(m[1]), text: words(m[2]) }));
const hrefsIn = (html: string): string[] => linksIn(html).map((l) => l.href);

/** An address typed, bookmarked or shared, with no account. `hop` is where a
 *  permanent redirect sent the reader, null when the page answered itself. */
async function open(address: string): Promise<Page> {
  let res = await request(createApp()).get(address.split('#')[0]);
  let hop: string | null = null;
  if (res.status >= 300 && res.status < 400) {
    expect(res.status, `${address} moved for good`).toBe(301);
    hop = res.headers.location;
    res = await request(createApp()).get(hop.split('#')[0]);
  }
  const main = res.text.slice(res.text.indexOf('<main'), res.text.indexOf('</main>'));
  return {
    at: hop ?? address, status: res.status, hop, main,
    title: words(res.text.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? ''),
    h1: words(main.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? ''),
    links: linksIn(main),
  };
}

/** Follow a link the page offers. It must answer at its own address, never hop,
 *  and a fragment must land on something that is there. */
async function click(page: Page, href: string): Promise<Page> {
  expect(page.links.map((l) => l.href), `${page.at} links to ${href}`).toContain(href);
  const next = await open(href);
  expect({ status: next.status, hop: next.hop }, `${href}, followed from ${page.at}`).toEqual({ status: 200, hop: null });
  const fragment = href.split('#')[1];
  if (fragment) expect(next.main.includes(`id="${fragment}"`), `${href}, followed from ${page.at}, lands on its section`).toBe(true);
  return next;
}

/** Every way on inside the site a page offers leads somewhere. */
async function everyLinkLeadsOn(page: Page): Promise<void> {
  const inside = new Set(page.links.map((l) => l.href).filter((h) => h.startsWith('/')));
  expect(inside.size, `${page.at} leads somewhere`).toBeGreaterThan(0);
  for (const href of inside) await click(page, href);
}

/** Send one of the page's search or filter forms, which are plain GET forms.
 *  Every field goes as rendered unless the reader changes it. */
async function send(page: Page, action: string, answers: Record<string, string>): Promise<Page> {
  const form = formsOn(page.main).find((f) => f.action === action);
  expect(form, `${page.at} offers a ${action} form`).toBeDefined();
  const fields = form!.fields.filter((f) => f.on);
  for (const name of Object.keys(answers)) expect(fields.map((f) => f.name), `the form has a ${name} box`).toContain(name);
  const query = new URLSearchParams(fields.map((f) => [f.name, answers[f.name] ?? f.value])).toString();
  const address = `${action.split('#')[0]}?${query}`;
  const res = await request(createApp()).get(address);
  // The media filter answers with the filter's own address, to bookmark.
  return open(res.status === 302 || res.status === 303 ? res.headers.location : address);
}

const rowSlugs = (page: Page): string[] => [...page.main.matchAll(/data-trick-slug="([^"]+)"/g)].map((m) => m[1]);
/** One trick's row on a browse view, whole, whatever its indent. */
function rowOf(page: Page, slug: string): string {
  const row = page.main.match(new RegExp(`<article class="dict-trick-row[^>]*data-trick-slug="${slug}"[\\s\\S]*?</article>`))?.[0];
  expect(row, `${page.at} lists ${slug}`).toBeDefined();
  return row!.replace(/\s+/g, ' ');
}
/** What follows a mark on the page, up to the end of its section. */
function sectionAt(page: Page, mark: string): string {
  const from = page.main.indexOf(mark);
  expect(from, `${page.at} has ${mark}`).toBeGreaterThan(-1);
  return page.main.slice(from + mark.length, page.main.indexOf('</section>', from));
}
/** The one record row naming this holder and this trick. */
function recordRow(page: Page, holder: string, trick = ''): string {
  const rows = page.main.split('<tr').filter((r) => words(`<tr${r}`).includes(holder) && words(`<tr${r}`).includes(trick));
  expect(rows, `${page.at}: one record of ${holder} ${trick}`).toHaveLength(1);
  return `<tr${rows[0].split('</tr>')[0]}`;
}
/** Both marks are on the page, the first above the second. */
function reads(page: Page, first: string, second: string): void {
  expect(page.main.indexOf(first), `${page.at} has ${first}`).toBeGreaterThan(-1);
  expect(page.main.indexOf(second), `${page.at} has ${second}`).toBeGreaterThan(-1);
  expect(page.main.indexOf(first), `${first} comes before ${second}`).toBeLessThan(page.main.indexOf(second));
}
const archiveNames = (page: Page): { outcome: string; html: string }[] =>
  [...sectionAt(page, 'id="name-archive"').matchAll(/<li data-archive-name data-outcome="([^"]+)">([\s\S]*?)<\/li>/g)]
    .map((m) => ({ outcome: m[1], html: m[2] }));
const galleryOf = (slug: string): string => `/media/browse?context=${slug}`;
const trickPages = (html: string): string[] => hrefsIn(html).filter((h) => h.startsWith('/freestyle/tricks/'));

// ── The beginner ────────────────────────────────────────────────────────────

describe('a beginner', () => {
  // Defects caught: a dead step between the landing page and a first lesson, the
  // lessons out of order or short, a lesson that opens the wrong page.
  it('starts at the landing page and works through the first lessons to a video of a first trick', async () => {
    const landing = await open('/freestyle');
    expect(landing.links.map((l) => l.href), 'the landing page leads into every part').toEqual(expect.arrayContaining([
      '/freestyle/tricks', '/freestyle/search', '/freestyle/records', '/freestyle/start',
      '/freestyle/media', '/freestyle/glossary', '/rules/freestyle/footbag-freestyle']));

    const start = await click(landing, '/freestyle/start');
    const lessons = linksIn(sectionAt(start, 'id="next-steps"').split('<ol>')[1].split('</ol>')[0]);
    expect(lessons).toHaveLength(6);
    // ordering-is-the-contract: the lessons are taken in turn, as the curator set them.
    expect(lessons).toEqual(START_NEXT_STEPS.map((s) =>
      ({ href: 'href' in s ? s.href : `/freestyle/families/${s.familySlug}`, text: s.name })));
    for (const lesson of lessons) {
      const page = await click(start, lesson.href);
      expect(page.h1.toLowerCase(), `${lesson.href} is about ${lesson.text}`).toContain(lesson.text.toLowerCase());
    }

    const mirage = await click(start, '/freestyle/tricks/mirage');
    expect(words(sectionAt(mirage, 'id="technique-notes"'))).toContain('Set the bag straight up, not arced.');
    const videos = await click(mirage, galleryOf('mirage'));
    expect(videos.main).toContain(`Caption ${CURATED_MIRAGE}`);
  });

  // Defects caught: a trick the views never list, a trick hidden because its
  // write-up is unfinished, a held-out name or a modifier listed as a trick, a row
  // without the facts or the way in, and a page that opens on notation.
  it('finds the easiest tricks first and reads what one is before any notation', async () => {
    const dictionary = await click(await open('/freestyle'), '/freestyle/tricks');
    // How to read a row is explained above the browse controls.
    reads(dictionary, 'dict-onboarding-defs', 'dict-nav-card');

    // The page opens on the easiest level.
    expect(rowSlugs(dictionary)).toEqual(['toe_stall']);
    const row = rowOf(dictionary, 'toe_stall');
    for (const fact of ['Toe Stall', '(1)', '#toe_stall']) expect(words(row)).toContain(fact);
    expect(hrefsIn(row), 'the name and Detail lead to the page, and nothing offers a video there is not')
      .toEqual(['/freestyle/tricks/toe_stall', '/freestyle/tricks/toe_stall']);

    // Every level together is the whole dictionary, each trick once.
    const seen = rowSlugs(dictionary);
    for (const href of hrefsIn(dictionary.main.split('aria-label="Browse by ADD level"')[1].split('</nav>')[0])) {
      const level = await click(dictionary, href);
      for (const slug of rowSlugs(level)) expect(words(rowOf(level, slug)), `${slug} on ${href}`).toContain(`(${href.split('/').pop()})`);
      seen.push(...rowSlugs(level));
    }
    expect([...seen].sort()).toEqual([...TRICKS.map((t) => t.slug), SETTLED_TRICK].sort());

    const trick = await click(dictionary, '/freestyle/tricks/toe_stall');
    expect(trick.h1).toBe('Toe Stall');
    reads(trick, 'Catch and balance the bag on the top of your foot.', 'aria-label="Execution notation"');
  });

  // Defects caught: an old or folk address that dead-ends or shows the trick
  // under two addresses, a page without its other names, coaching or family, and
  // a family page whose steps are out of order or lead nowhere.
  it('opens a friend\'s link under a folk name and learns the trick from its one page', async () => {
    const trick = await open('/freestyle/tricks/walk_the_rip');
    expect({ hop: trick.hop, status: trick.status, h1: trick.h1, title: trick.title })
      .toEqual({ hop: '/freestyle/tricks/ripwalk', status: 200, h1: 'Ripwalk', title: 'Footbag Trick #ripwalk' });

    reads(trick, 'A butterfly with a stepping set in front of it.', 'aria-label="Movement notation"');
    expect(words(trick.main).toLowerCase()).toContain('walk the rip');
    expect(words(trick.main).toLowerCase(), 'a misspelling kept for search is not shown as a name').not.toContain('rip wok');
    const coaching = words(sectionAt(trick, 'id="technique-notes"'));
    for (const note of ['Step over the bag as it rises.', 'The stepping set is the heart of the move.', 'A fast, reliable butterfly.']) {
      expect(coaching).toContain(note);
    }

    // The family page owns the progression: easiest first, each step a page.
    const family = await click(trick, '/freestyle/families/butterfly');
    const steps = trickPages(sectionAt(family, 'aria-label="Example tricks"'));
    // ordering-is-the-contract: the progression climbs from the family's base.
    expect(steps[0]).toBe('/freestyle/tricks/butterfly');
    expect([...steps].sort()).toEqual(['/freestyle/tricks/butterfly', '/freestyle/tricks/ducking_butterfly', '/freestyle/tricks/ripwalk',
      '/freestyle/tricks/atomic_butterfly'].sort());
    for (const step of steps) await click(family, step);

    expect((await open('/freestyle/tricks/no_such_trick')).status).toBe(404);
  });

  // Defects caught: a half-remembered name that finds nothing, a misspelling
  // presented as a real name, a held-out trick offered as a result.
  it('spells a name wrong in the search and still reaches the trick', async () => {
    const search = await click(await open('/freestyle'), '/freestyle/search');
    const found = await send(search, '/freestyle/search', { q: 'rip wok' });
    expect(trickPages(found.main)).toEqual(['/freestyle/tricks/ripwalk']);
    expect(words(sectionAt(found, 'data-trick-search-results')).toLowerCase()).not.toContain('rip wok');
    expect((await click(found, '/freestyle/tricks/ripwalk')).h1).toBe('Ripwalk');

    // One letter too few to search on: the reader is told, and can go on typing.
    const short = await send(found, '/freestyle/search', { q: 'r' });
    expect(trickPages(short.main)).toEqual([]);
    expect(words(sectionAt(short, 'data-trick-search-results')), 'how many characters it needs').toMatch(/\b2\b/);

    const heldOut = await send(short, '/freestyle/search', { q: 'pending whirl' });
    expect(trickPages(heldOut.main)).toEqual([]);
  });

  // Defects caught: a records page that misnames its leader, invents a day or
  // shows a stand-in date, publishes an unconfirmed mark, or whose trick and
  // holder lead nowhere.
  it('looks up the greatest feats and who did them', async () => {
    const records = await click(await open('/freestyle'), '/freestyle/records');
    const lead = records.main.slice(0, records.main.indexOf('records-group'));
    expect(linksIn(lead)).toContainEqual({ href: `/history/${HOLDER}`, text: 'Hanna Holder' });
    expect(words(lead), 'the leader holds two').toMatch(/\b(2|two)\b/i);

    const dated = words(recordRow(records, 'Hanna Holder', 'Ripwalk'));
    expect(dated).toContain('83');
    expect(dated).toContain('June 2010');
    expect(words(recordRow(records, 'Hanna Holder', 'Mirage'))).toContain('214');
    expect(records.main, 'a stand-in date is not a date').not.toContain('1905');
    expect(records.main).not.toContain('Paul Provisional');

    const trick = await click(records, '/freestyle/tricks/ripwalk');
    const mark = words(recordRow(trick, 'Hanna Holder'));
    expect(mark).toContain('83');
    expect(mark).toContain('June 2010');
    expect((await click(trick, `/history/${HOLDER}`)).h1).toContain('Hanna Holder');
  });

  // Defects caught: the page that explains the notation gone or its section
  // missing, a glossary out of order or without a definition, a term's deeper
  // link that lands nowhere.
  it('looks up a word met on a trick page and follows it to the fuller explanation', async () => {
    const trick = await open('/freestyle/tricks/ripwalk');
    const concepts = await click(trick, '/freestyle/concepts#section-notation');
    const glossary = await click(concepts, '/freestyle/glossary');

    const entries = [...glossary.main.matchAll(/<div class="glossary-az-entry"[^>]*>\s*<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g)]
      .map((m) => ({ term: words(m[1].split('<span')[0]), body: m[2] }));
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(words(e.body), `${e.term} is defined`).not.toBe('');
    // ordering-is-the-contract: an A to Z list a reader scans by eye.
    const terms = entries.map((e) => e.term);
    expect(terms).toContain(EARLY_TERM);
    expect(terms).toEqual([...terms].sort(new Intl.Collator('en', { sensitivity: 'base', numeric: true }).compare));

    const onward = new Set(entries.flatMap((e) => hrefsIn(e.body)));
    expect(onward.size).toBeGreaterThan(0);
    for (const href of onward) await click(glossary, href);
  });

  // Defects caught: a set name that leads to a trick, operator or dead page, a
  // set page that does not say what it is or shows a hashtag, a list that repeats
  // a set or prints its formula.
  it('meets a set name on a trick page, learns what it is, and compares the other sets', async () => {
    const trick = await open('/freestyle/tricks/ripwalk');
    const set = await click(trick, '/freestyle/sets/stepping');
    expect(set.h1).toBe('Stepping');
    expect(words(sectionAt(set, 'aria-label="What it is">')).length).toBeGreaterThan(40);
    expect(set.main, 'only a trick has a hashtag').not.toContain('class="hashtag');
    expect(set.links.map((l) => l.href)).toContain('/freestyle/tricks/ripwalk');

    const sets = await click(set, '/freestyle/sets');
    const cards = [...sets.main.matchAll(/data-set-slug="([^"]+)"[\s\S]*?<\/article>/g)];
    const names = cards.map((c) => c[1]);
    expect(new Set(names).size, 'each set once').toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(['stepping', 'pixie', 'fairy']));
    for (const card of cards) {
      expect(card[0], `${card[1]}: the notation is on its own page`).not.toContain('[DEX]');
      await click(sets, `/freestyle/sets/${card[1]}`);
    }
    // A name that is both a trick and a set has both pages.
    expect((await open('/freestyle/tricks/pixie')).title).toBe('Footbag Trick #pixie');
    expect((await open('/freestyle/sets/no_such_set')).status).toBe(404);
  });

  // Defects caught: a failed search that is a dead end, a link that forgets what
  // was typed, an archive that opens closed or unmatched, and a settled name that
  // does not lead to its trick.
  it('searches for a name the dictionary does not list and finds out what it is', async () => {
    const search = await open('/freestyle/search');
    const nothing = await send(search, '/freestyle/search', { q: SETTLED.name });
    expect(trickPages(nothing.main)).toEqual([]);
    expect(words(sectionAt(nothing, 'data-trick-search-results')), 'the reader sees what was looked for').toContain(SETTLED.name);

    const onward = nothing.links.filter((l) => l.href.startsWith('/freestyle/emerging-vocabulary'));
    expect(onward, 'one way on to the names on record').toHaveLength(1);
    expect(onward[0].href).toMatch(/#name-archive$/);
    const archive = await click(nothing, onward[0].href);
    expect(sectionAt(archive, 'id="name-archive"')).toMatch(/<details[^>]*id="name-archive-list"[^>]* open/);
    const names = archiveNames(archive);
    expect(names.map((n) => n.outcome)).toEqual(['represented']);
    expect(words(names[0].html)).toContain(SETTLED.name);
    expect(hrefsIn(names[0].html)).toEqual([`/freestyle/tricks/${SETTLED_TRICK}`]);
    expect((await click(archive, `/freestyle/tricks/${SETTLED_TRICK}`)).status).toBe(200);

    // A name nobody has recorded: the archive says so by listing none, and markup
    // typed into the search survives the trip as text.
    const odd = 'zzz <b>&"moves"';
    const none = await send(search, '/freestyle/search', { q: odd });
    const link = none.links.find((l) => l.href.startsWith('/freestyle/emerging-vocabulary'))!;
    expect(new URL(link.href, 'http://site.invalid').searchParams.get('q')).toBe(odd);
    const empty = await click(none, link.href);
    expect(archiveNames(empty)).toEqual([]);
    expect(empty.main).not.toContain('<b>&');
  });

  // Defects caught: a folder that opens on nothing, a folder whose gallery does
  // not exist, a tutorial that cannot be watched.
  it('goes from the landing page to a tutorial it can watch', async () => {
    const hub = await click(await open('/freestyle'), '/freestyle/media');
    expect(hub.links.map((l) => l.href).filter((h) => h.startsWith('/media/gallery_')).sort(), 'an empty folder and one with no gallery are left off')
      .toEqual(['/media/gallery_anz_trikz', '/media/gallery_passback_records']);
    await everyLinkLeadsOn(hub);

    const tutorials = await click(hub, '/media/gallery_anz_trikz');
    for (const id of [CURATED_MIRAGE, CURATED_WHIRL]) expect(tutorials.main).toContain(`Caption ${id}`);
    expect(tutorials.main).not.toContain(`Caption ${MEMBER_MIRAGE}`);
    const tile = tutorials.links.find((l) => l.href.includes(CURATED_WHIRL));
    expect(tile, 'a tile opens its clip').toBeDefined();
    expect((await click(tutorials, tile!.href)).main).toContain('journeyWhi1');
  });

  // Defects caught: a Media control where there is nothing to watch or none where
  // there is, a member's clip missing from the trick's gallery, and a gallery with
  // no way back to the trick.
  it('watches how a trick is done from its dictionary row', async () => {
    const level = await open('/freestyle/tricks/2');
    expect(hrefsIn(rowOf(level, 'mirage')).filter((h) => h === galleryOf('mirage')), 'the hashtag and Media both open the videos').toHaveLength(2);
    expect(hrefsIn(rowOf(level, 'clipper_stall')).filter((h) => h.startsWith('/media/'))).toEqual([]);

    const videos = await click(level, galleryOf('mirage'));
    for (const id of [CURATED_MIRAGE, MEMBER_MIRAGE]) expect(videos.main).toContain(`Caption ${id}`);
    expect(videos.main).not.toContain(`Caption ${CURATED_WHIRL}`);
    const trick = await click(videos, '/freestyle/tricks/mirage');
    expect(trick.links.filter((l) => l.href === galleryOf('mirage')), 'the page signals its videos twice').toHaveLength(2);

    // A trick nobody has filmed shows its hashtag at rest and offers no gallery.
    const unfilmed = await click(level, '/freestyle/tricks/clipper_stall');
    expect(words(unfilmed.main)).toContain('#clipper_stall');
    expect(unfilmed.links.filter((l) => l.href.startsWith('/media/'))).toEqual([]);
  });
});

// ── The expert ──────────────────────────────────────────────────────────────

describe('an expert', () => {
  // Defects caught: a trick that reads differently by the axis it was reached
  // from, a view missing a trick its own data puts there, a saved link that
  // errors, and a held-out name in a view.
  it('scans the vocabulary by level, family, set and modifier from saved links', async () => {
    const saved: [string, string[]][] = [
      ['/freestyle/tricks/4', ['ripwalk', 'ducking_butterfly', 'spinning_whirl', 'paradox_whirl',
        'torque', 'atom_smasher', 'atomic_butterfly', 'blur']],
      ['/freestyle/tricks?view=family&family=whirl', ['whirl', 'spinning_whirl', 'paradox_whirl', 'zorba_whirl']],
      ['/freestyle/tricks?view=set&set=stepping', ['ripwalk']],
      ['/freestyle/tricks?view=modifier&modifier=spinning', ['spinning_whirl']],
      ['/freestyle/tricks?view=modifier&modifier=paradox', ['paradox_mirage', 'paradox_whirl']],
    ];
    const rows = new Map<string, Set<string>>();
    for (const [address, tricks] of saved) {
      const page = await open(address);
      expect(page.hop).toBeNull();
      expect(rowSlugs(page).sort(), address).toEqual([...tricks].sort());
      for (const slug of tricks) rows.set(slug, (rows.get(slug) ?? new Set()).add(rowOf(page, slug)));
    }
    for (const [slug, drawn] of rows) expect(drawn.size, `${slug} reads the same on every view`).toBe(1);
    // An open question on a trick is told on its page, never on its row.
    expect([...rows.get('paradox_whirl')!].join()).not.toMatch(/review/i);

    const unknown = await open('/freestyle/tricks?view=no_such_view');
    expect(rowSlugs(unknown)).toEqual(rowSlugs(await open('/freestyle/tricks')));
    expect((await click(await open('/freestyle/tricks/4'), '/freestyle/tricks/spinning_whirl')).h1).toBe('Spinning Whirl');
  });

  // Defects caught: a wrong or missing ADD, breakdown, family, set or dex count,
  // an open question that hides settled facts, and a structural link that hops
  // or is not found.
  it('checks a trick\'s score, structure and neighbours from a bookmark', async () => {
    const trick = await open('/freestyle/tricks/ripwalk');
    const facts = words(sectionAt(trick, 'aria-label="Structure at a glance">'));
    for (const fact of [/Stepping/, /Dexterity 2\b/]) expect(facts).toMatch(fact);
    reads(trick, 'aria-label="Movement notation"', 'aria-label="Execution notation"');
    const score = words(sectionAt(trick, 'aria-label="ADD">'));
    expect(score).toContain('4 ADD');
    const parts = [...score.matchAll(/\(\+?(\d+)\)/g)].map((m) => Number(m[1]));
    expect(parts.reduce((a, b) => a + b, 0), `the parts of "${score}" add up`).toBe(4);
    expect(trick.main).not.toContain('data-review-notice');
    await everyLinkLeadsOn(trick);

    const underReview = await open('/freestyle/tricks/paradox_whirl');
    reads(underReview, 'data-review-notice', 'A whirl set from one clipper');
    expect(words(underReview.main)).toContain('4 ADD');
    expect(underReview.main).toContain('aria-label="Execution notation"');

    // A modifier is not a trick: its trick address leads to its own page.
    const modifier = await open('/freestyle/tricks/spinning');
    expect({ hop: modifier.hop, status: modifier.status }).toEqual({ hop: '/freestyle/modifier/spinning', status: 200 });
  });

  // Defects caught: an abbreviation that finds nothing, a family without its own
  // band or with a dead page, and suggestions that disagree with the page.
  it('jumps to a trick by its abbreviation and to a family by its name', async () => {
    const search = await open('/freestyle/search?q=ATW');
    expect(trickPages(search.main)).toEqual(['/freestyle/tricks/around_the_world']);
    expect((await click(search, '/freestyle/tricks/around_the_world')).title).toBe('Footbag Trick #around_the_world');

    const whirls = await send(search, '/freestyle/search', { q: 'whirl' });
    const results = [...whirls.main.matchAll(/<div class="search-box-result">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    const families = results.filter((r) => hrefsIn(r)[0].startsWith('/freestyle/families/'));
    expect(families.flatMap(hrefsIn)).toContain('/freestyle/families/whirl');
    for (const f of families) await click(whirls, hrefsIn(f)[0]);
    const suggested = (await request(createApp()).get('/freestyle/search/suggest').query({ q: 'whirl' })).body as { slug?: string; type: string }[];
    expect(suggested.slice(0, families.length).map((s) => s.type)).toEqual(families.map(() => 'family'));
    // ordering-is-the-contract: the trick whose whole name was typed leads, in both.
    expect(trickPages(results.join(''))[0]).toBe('/freestyle/tricks/whirl');
    expect(suggested.filter((s) => s.type === 'trick').map((s) => s.slug)[0]).toBe('whirl');

    const family = await click(whirls, '/freestyle/families/whirl');
    const all = hrefsIn(sectionAt(family, 'aria-label="Example tricks"')).find((h) => h.startsWith('/freestyle/tricks?'))!;
    expect(rowSlugs(await click(family, all)).sort()).toEqual(['paradox_whirl', 'spinning_whirl', 'whirl', 'zorba_whirl']);
  });

  // Defects caught: a recorded figure shown over the dictionary's, a link on a
  // name that resolves to nothing or is still in question, and a date claimed
  // more precisely than it is known.
  it('checks the current marks, how well each is known, and the trick each is for', async () => {
    const records = await open('/freestyle/records');
    const ripwalk = recordRow(records, 'Hanna Holder', 'Ripwalk');
    expect(hrefsIn(ripwalk)).toEqual(expect.arrayContaining(['/freestyle/tricks/ripwalk', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ']));
    expect(words(ripwalk)).toMatch(/\b4\b/);
    expect(words(ripwalk), 'the trick\'s ADD, not the 9 it was filed with').not.toMatch(/\b9\b/);

    const unlisted = recordRow(records, 'Ruben Rival', 'Unheard Of Move');
    expect(trickPages(unlisted)).toEqual([]);
    expect(words(unlisted)).toMatch(/\b7\b/);
    expect(words(unlisted)).toMatch(/\b2016\b/);
    expect(words(unlisted), 'only the year is known').not.toMatch(/\bJan/);

    const inQuestion = recordRow(records, 'Petra Pending');
    expect(words(inQuestion)).toContain('Which whirl this names is an open question.');
    expect(trickPages(inQuestion)).toEqual([]);
    await everyLinkLeadsOn(records);
  });

  // Defects caught: an operator without its ADD, a browse link that shows other
  // tricks, worked examples or combos that link to a dead or superseded page, and
  // statistics that do not count this dictionary.
  it('confirms what an operator means, which tricks use it, and how a score is built', async () => {
    const operators = await open('/freestyle/operators');
    const entry = sectionAt(operators, 'id="operator-spinning"').split('</article>')[0];
    expect(words(entry)).toMatch(/\+?1 ADD/);
    const modifier = await click(operators, '/freestyle/modifier/spinning');
    expect(modifier.h1).toBe('Spinning');
    expect(modifier.main, 'only a trick has a hashtag').not.toContain('class="hashtag');
    await click(modifier, '/freestyle/tricks/spinning_whirl');
    const users = hrefsIn(entry).find((h) => h.startsWith('/freestyle/tricks?'))!;
    expect(rowSlugs(await click(operators, users))).toEqual(['spinning_whirl']);

    for (const address of ['/freestyle/concepts', '/freestyle/add-analysis', '/freestyle/combo-analysis', '/freestyle/notation-article']) {
      const page = await open(address);
      expect(page.status, address).toBe(200);
      await everyLinkLeadsOn(page);
    }
    // Every active trick is counted, and the modifier's own row is not.
    expect(words((await open('/freestyle/by-the-numbers')).main)).toMatch(new RegExp(`\\b${TRICKS.length + 1}\\b`));
  });

  // Defects caught: an old set name that dead-ends, a set page without its
  // formula, and relations or examples that lead nowhere.
  it('looks up a set by an old name, its formula, its relations and the tricks it starts', async () => {
    // Which set the old name belongs to is the curators' to say; it must be one
    // set, on its own page.
    const renamed = await open('/freestyle/sets/barraging');
    expect(renamed.hop ?? 'no redirect', 'the old name moved for good').toMatch(/^\/freestyle\/sets\/(?!barraging)/);
    const set = stagedSet(renamed.hop!.split('/').pop()!);
    expect({ status: renamed.status, h1: renamed.h1 }).toEqual({ status: 200, h1: set.displayName });
    expect(words(renamed.main)).toContain(set.formula);

    const stepping = await click(await click(renamed, '/freestyle/sets'), '/freestyle/sets/stepping');
    await everyLinkLeadsOn(stepping);
    const starts = stepping.links.find((l) => l.href.startsWith('/freestyle/tricks?'))!;
    expect(rowSlugs(await click(stepping, starts.href))).toEqual(['ripwalk']);
    await everyLinkLeadsOn(await click(stepping, '/freestyle/sets'));
  });

  // Defects caught: the formats off the competition page, the retired page dead,
  // doubles partners missing, and a minor lineage given a page or linked as if it
  // had one.
  it('goes straight to the competition formats, the partnerships and the history', async () => {
    const landing = await open('/freestyle');
    const competition = await click(landing, '/freestyle/competition');
    expect(competition.main).toContain('id="competition-formats"');
    expect((await open('/freestyle/about')).hop).toBe('/freestyle/competition#competition-formats');

    const partners = await click(competition, '/freestyle/partnerships');
    expect(partners.links.map((l) => l.href)).toEqual(expect.arrayContaining([`/history/${HOLDER}`, `/history/${RIVAL}`]));

    const history = await click(landing, '/freestyle/history');
    await everyLinkLeadsOn(history);

    const minor = STAGED_FAMILIES.filter((f) => f.tier === 'minor_lineage').map((f) => `/freestyle/families/${f.slug}`);
    expect(minor.length).toBeGreaterThan(0);
    for (const address of minor) expect((await open(address)).status, address).toBe(404);
    for (const page of [landing, history, competition, await open('/freestyle/tricks?view=family')]) {
      expect(page.links.map((l) => l.href).filter((h) => minor.includes(h)), page.at).toEqual([]);
    }
  });

  // Defects caught: an old view address that shows the dictionary, a name under
  // decision passed off as a trick or missing from the record, and an archive
  // entry whose question is not on the page.
  it('checks whether a name for a move is on record and what it waits on', async () => {
    const page = await open('/freestyle/tricks?view=emerging');
    expect({ hop: page.hop, status: page.status }).toEqual({ hop: '/freestyle/emerging-vocabulary', status: 200 });
    expect((await open('/freestyle/observational')).hop).toBe('/freestyle/emerging-vocabulary');
    expect(sectionAt(page, 'id="name-archive"'), 'the archive waits closed').not.toMatch(/<details[^>]*id="name-archive-list"[^>]* open/);

    const found = await send(page, '/freestyle/emerging-vocabulary#name-archive', { q: UNDECIDED.name });
    const names = archiveNames(found);
    expect(names.map((n) => n.outcome)).toEqual(['investigating']);
    const question = hrefsIn(names[0].html).find((h) => h.startsWith('#'))!;
    expect(found.main.includes(`id="${question.slice(1)}"`), 'the question it waits on is on the page').toBe(true);
    const waiting = found.main.split(`id="${question.slice(1)}"`)[1].split('</details>')[0];
    expect(words(waiting)).toContain(UNDECIDED.name);

    const search = await open(`/freestyle/search?q=${encodeURIComponent(UNDECIDED.name)}`);
    expect(trickPages(search.main)).toEqual([]);
  });

  // Defects caught: a bookmark of the old tutorials page that dies, a series
  // folder that opens another series, and a record clip nobody can reach.
  it('finds the record series from an old tutorials bookmark', async () => {
    const hub = await open('/media/freestyle-tutorials');
    expect({ hop: hub.hop, status: hub.status }).toEqual({ hop: '/freestyle/media', status: 200 });
    const series = await click(hub, '/media/gallery_passback_records');
    expect(series.main).toContain(`Caption ${RECORD_RIPWALK}`);
    expect(series.main).not.toContain(`Caption ${CURATED_MIRAGE}`);
    const tile = series.links.find((l) => l.href.includes(RECORD_RIPWALK))!;
    expect((await click(series, tile.href)).main).toContain('journeyRip1');
  });

  // Defects caught: a filter that cannot narrow to curated clips, and one that
  // keeps the trick locked in.
  it('narrows a trick\'s clips to the curated ones, then widens to every trick\'s', async () => {
    const videos = await click(await open('/freestyle/tricks/mirage'), galleryOf('mirage'));
    const box = formsOn(videos.main).flatMap((f) => f.fields).find((f) => f.name === 'tag' && f.type === 'text')!;
    expect(box.value, 'the trick\'s hashtag starts in the box').toBe('#mirage');

    const curated = await send(videos, '/media/browse', { tag: `${box.value} #curated` });
    expect(curated.main).toContain(`Caption ${CURATED_MIRAGE}`);
    for (const id of [MEMBER_MIRAGE, CURATED_WHIRL]) expect(curated.main).not.toContain(`Caption ${id}`);

    const wider = await send(curated, '/media/browse', { tag: '#curated' });
    for (const id of [CURATED_MIRAGE, CURATED_WHIRL, RECORD_RIPWALK]) expect(wider.main).toContain(`Caption ${id}`);
    expect(wider.main).not.toContain(`Caption ${MEMBER_MIRAGE}`);
  });
});
