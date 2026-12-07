/**
 * Emerging Vocabulary (/freestyle/observational): names from outside sources,
 * the open investigations they wait on, and the Name Archive.
 *
 * Open Investigations holds one collapsed entry per open question or decision:
 * each curator decision group with names, each rules question with names, and
 * one evidence investigation. The section counts investigations, not names.
 * The Name Archive holds every name the page records, each with exactly one
 * outcome, and a plain GET search by name or source with an outcome filter.
 *
 * Every expected value below is worked out by hand from the generated content
 * module, the review hold and the rows this file seeds, never by calling the
 * page service. Page wording is never asserted: entries are found by element
 * id, data attribute, link target and count.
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
  OBSERVATIONAL_UNIVERSE,
  OBSERVATIONAL_UNIVERSE_STATS,
  EMERGING_QUESTIONS,
  EMERGING_DECISION_GROUPS,
  EXTERNAL_ADJUDICATIONS,
} from '../../src/content/freestyleObservationalUniverse';
import { EV_REVIEW_HELD_NAMES } from '../../src/content/freestyleEvReviewHold';
import { insertFreestyleTrick, insertFreestyleTrickAlias } from '../fixtures/factories';

const { dbPath } = setTestEnv('3220');

let createApp: Awaited<ReturnType<typeof importApp>>;
const getPage = cachedGet(() => createApp());

// ── The oracle, from the content module and the seeded rows ─────────────────

// Alphanumeric-only comparison key: a hyphen slug in the module and an
// underscore slug in the database name the same identity.
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// A rules-question name already recorded against a Dictionary trick; seeding
// that trick as active makes the name's link live.
const LINKED_RULING = OBSERVATIONAL_UNIVERSE.find(r =>
  r.groupPrimary && r.publicSection === 'ruling'
  && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase())
  && /^canonical:[a-z0-9_]+$/.test(r.resolvedTarget))!;
const LINKED_RULING_SLUG = LINKED_RULING.resolvedTarget.replace(/^canonical:/, '');

// A rules-question name recorded against a trick this file never seeds, so the
// target is not a live page.
const NOTED_RULING = OBSERVATIONAL_UNIVERSE.find(r =>
  r.groupPrimary && r.publicSection === 'ruling' && r !== LINKED_RULING
  && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase())
  && /^(canonical|alias):[a-z0-9_]+$/.test(r.resolvedTarget)
  && r.resolvedTarget.replace(/^(canonical|alias):/, '') !== LINKED_RULING_SLUG)!;
const NOTED_TARGET_WORDS = NOTED_RULING.resolvedTarget.replace(/^(canonical|alias):/, '').replace(/_/g, ' ');

// An archive name recorded as another name for a Dictionary trick.
const LINKED_ARCHIVE = OBSERVATIONAL_UNIVERSE.find(r =>
  r.groupPrimary && r.publicSection === 'archive' && r.publicationState === 'already-represented'
  && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase())
  && /^alias:[a-z0-9_]+$/.test(r.resolvedTarget)
  && r.resolvedTarget !== `alias:${LINKED_RULING_SLUG}`)!;
const LINKED_ARCHIVE_SLUG = LINKED_ARCHIVE.resolvedTarget.replace(/^alias:/, '');

// One archive name for each other recorded-target form the generator writes,
// each seeded so it resolves, or deliberately does not.
const targetOf = (r: { resolvedTarget: string }) => r.resolvedTarget.replace(/^(canonical|alias|ledger):/, '');
const TAKEN = new Set([LINKED_RULING_SLUG, LINKED_ARCHIVE_SLUG, targetOf(NOTED_RULING)]);
const represented = (pattern: RegExp, avoid: Set<string>) => OBSERVATIONAL_UNIVERSE.find(r =>
  r.groupPrimary && r.publicSection === 'archive' && r.publicationState === 'already-represented'
  && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase())
  && pattern.test(r.resolvedTarget) && !avoid.has(targetOf(r)))!;
// 'canonical:<trick>' where the trick is active.
const CANON_ARCHIVE = represented(/^canonical:[a-z0-9_]+$/, TAKEN);
TAKEN.add(targetOf(CANON_ARCHIVE));
// 'canonical:<trick>' where the trick exists but is inactive: no link.
const INACTIVE_ARCHIVE = represented(/^canonical:[a-z0-9_]+$/, TAKEN);
TAKEN.add(targetOf(INACTIVE_ARCHIVE));
// 'ledger:<slug>' where the slug is an alias, hidden from display, of an
// active trick: the link goes to that trick.
const ALIAS_TABLE_ARCHIVE = represented(/^ledger:[a-z0-9_]+$/, TAKEN);
TAKEN.add(targetOf(ALIAS_TABLE_ARCHIVE));
const ALIAS_HOST_SLUG = 'zz_alias_host_trick';
// Two recorded targets naming two different active tricks: a conflict, no link.
const CONFLICT_ARCHIVE = OBSERVATIONAL_UNIVERSE.find(r =>
  r.groupPrimary && r.publicSection === 'archive' && r.publicationState === 'already-represented'
  && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase())
  && /^(alias|canonical):[a-z0-9_]+; (alias|canonical):[a-z0-9_]+$/.test(r.resolvedTarget)
  && r.resolvedTarget.split(';').map(p => targetOf({ resolvedTarget: p.trim() })).every(t => !TAKEN.has(t)))!;
const CONFLICT_SLUGS = CONFLICT_ARCHIVE.resolvedTarget.split(';').map(p => targetOf({ resolvedTarget: p.trim() }));

const ACTIVE_SLUGS = new Set([LINKED_RULING_SLUG, LINKED_ARCHIVE_SLUG, targetOf(CANON_ARCHIVE), ALIAS_HOST_SLUG, ...CONFLICT_SLUGS]);
const INACTIVE_SLUGS = [targetOf(INACTIVE_ARCHIVE)];
const ALIAS_TO_TRICK = new Map([[targetOf(ALIAS_TABLE_ARCHIVE), ALIAS_HOST_SLUG]]);

// The live trick a recorded target resolves to, worked out from the seeded rows:
// an active trick slug, else an alias slug of an active trick; exactly one
// distinct trick or none.
function seededLiveTrick(resolvedTarget: string): string | null {
  const slugs = new Set<string>();
  for (const part of resolvedTarget.split(';')) {
    const t = targetOf({ resolvedTarget: part.trim() });
    const slug = ACTIVE_SLUGS.has(t) ? t : ALIAS_TO_TRICK.get(t) ?? null;
    if (slug) slugs.add(slug);
  }
  return slugs.size === 1 ? [...slugs][0]! : null;
}

// Database rows held out of the dictionary: two with no recorded question, one
// the ledger files under a rules question and one under evidence.
const HELD_OUT = ['pending zorblax', 'pending quasar'];
const EXTERNAL_RULING_SLUG = Object.keys(EXTERNAL_ADJUDICATIONS)
  .find(s => EXTERNAL_ADJUDICATIONS[s]!.publicSection === 'ruling')!;
const EXTERNAL_EVIDENCE_SLUG = Object.keys(EXTERNAL_ADJUDICATIONS)
  .find(s => EXTERNAL_ADJUDICATIONS[s]!.publicSection === 'evidence')!;
const EXTERNALS = [EXTERNAL_RULING_SLUG, EXTERNAL_EVIDENCE_SLUG].map(slug => ({
  slug, name: EXTERNAL_ADJUDICATIONS[slug]!.name, blockerId: EXTERNAL_ADJUDICATIONS[slug]!.blockerId,
  section: EXTERNAL_ADJUDICATIONS[slug]!.publicSection,
}));

const SEEDED_SLUGS = ['pending-zorblax', 'pending-quasar', ...ACTIVE_SLUGS, ...INACTIVE_SLUGS,
  ...ALIAS_TO_TRICK.keys(), ...EXTERNALS.map(x => x.slug)];
const seededKeys = new Set(SEEDED_SLUGS.map(key));

// The public rows: a name the database already tracks, or one under review, is
// off the page; duplicate spellings render once.
const primaries = OBSERVATIONAL_UNIVERSE.filter(r =>
  r.groupPrimary && !seededKeys.has(key(r.slug)) && !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase()));
const active = primaries.filter(r => r.publicationState !== 'rejected');
const decideWith = (id: string) => active.filter(r => r.publicSection === 'decide' && r.blockerId === id);
const rulingWith = (id: string) => active.filter(r => r.publicSection === 'ruling' && r.blockerId === id);
const externalsWith = (id: string) => EXTERNALS.filter(x => x.blockerId === id);

const OPEN_GROUPS = EMERGING_DECISION_GROUPS.filter(g => decideWith(g.id).length + externalsWith(g.id).length > 0);
const OPEN_QUESTIONS = EMERGING_QUESTIONS.filter(q => rulingWith(q.id).length + externalsWith(q.id).length > 0);
const EVIDENCE_NAMES = [
  ...active.filter(r => r.publicSection === 'evidence').map(r => r.name),
  ...EXTERNALS.filter(x => x.section === 'evidence').map(x => x.name),
];
// Decision groups with names, questions with names, one held-out investigation
// when the dictionary holds any trick out, one evidence investigation when any
// name needs evidence.
const EXPECTED_INVESTIGATIONS = OPEN_GROUPS.length + OPEN_QUESTIONS.length
  + (HELD_OUT.length > 0 ? 1 : 0) + (EVIDENCE_NAMES.length > 0 ? 1 : 0);
// Every name with its source code ('external' for a database row the
// dictionary itself holds out).
type Named = { name: string; src: string };
const fromRows = (rows: { name: string; source: string }[]): Named[] => rows.map(r => ({ name: r.name, src: r.source }));
const fromExternals = (xs: { name: string }[]): Named[] => xs.map(x => ({ name: x.name, src: 'external' }));
const INVESTIGATION_ENTRIES: Named[] = [
  ...OPEN_GROUPS.flatMap(g => [...fromRows(decideWith(g.id)), ...fromExternals(externalsWith(g.id))]),
  ...OPEN_QUESTIONS.flatMap(q => [...fromRows(rulingWith(q.id)), ...fromExternals(externalsWith(q.id))]),
  ...HELD_OUT.map(name => ({ name, src: 'external' })),
  ...fromRows(active.filter(r => r.publicSection === 'evidence')),
  ...fromExternals(EXTERNALS.filter(x => x.section === 'evidence')),
];
const INVESTIGATION_NAMES = INVESTIGATION_ENTRIES.map(e => e.name);
const SETTLED = primaries.filter(r => r.publicSection === 'archive');
const REJECTED = SETTLED.filter(r => r.publicationState === 'rejected');
const ARCHIVE_ORACLE: Named[] = [
  ...INVESTIGATION_ENTRIES, ...fromRows(SETTLED),
];
const EXPECTED_ARCHIVE_TOTAL = ARCHIVE_ORACLE.length;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  for (const name of HELD_OUT) {
    insertFreestyleTrick(db, {
      slug: name.replace(/ /g, '-'), canonical_name: name, adds: '4',
      category: 'compound', review_status: 'pending', is_active: 0,
    });
  }
  for (const x of EXTERNALS) {
    insertFreestyleTrick(db, {
      slug: x.slug, canonical_name: x.name, adds: '4',
      category: 'compound', review_status: 'pending', is_active: 0,
    });
  }
  for (const slug of ACTIVE_SLUGS) {
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds: '3',
      category: 'compound', review_status: 'expert_reviewed', is_active: 1,
    });
  }
  for (const slug of INACTIVE_SLUGS) {
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds: '3',
      category: 'compound', review_status: 'expert_reviewed', is_active: 0,
    });
  }
  for (const [aliasSlug, trickSlug] of ALIAS_TO_TRICK) {
    insertFreestyleTrickAlias(db, aliasSlug, trickSlug, aliasSlug.replace(/_/g, ' '),
      { alias_type: 'historical', alias_display: 0 });
  }
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ── Page reading helpers ─────────────────────────────────────────────────────

async function page(path = '/freestyle/observational'): Promise<string> {
  const res = await getPage(path);
  expect(res.status).toBe(200);
  return res.text;
}

const unescape = (s: string) => s
  .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#x3D;/g, '=')
  .replace(/&#x60;/g, '`').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// The name an entry renders: its text up to the first tag after the name,
// with any link around the name removed.
const entryName = (li: string) => unescape(li.replace(/^<a [^>]*>([^<]*)<\/a>/, '$1').split(/ <span|<\/li>| <a /)[0]!.trim());

// Every name an investigation shows: its cards' names and its listed names.
function investigationNames(html: string): string[] {
  const region = html.split('id="open-investigations"')[1]!.split('id="name-archive"')[0]!;
  return [
    ...[...region.matchAll(/<h3 class="observed-card-name">([^<]*)<\/h3>/g)].map(m => unescape(m[1]!.trim())),
    ...[...region.matchAll(/<li data-investigation-name>([\s\S]*?)<\/li>/g)].map(m => entryName(m[1]!)),
  ];
}

// One investigation entry's markup, by its anchor.
const investigation = (html: string, anchor: string) =>
  html.split(`id="${anchor}" data-investigation>`)[1]!.split(/data-investigation>|id="held-out"|<\/section>/)[0]!;

interface ArchiveEntry { name: string; outcome: string; label: string; body: string }
function archiveEntries(html: string): ArchiveEntry[] {
  const region = html.split('id="name-archive"')[1]!.split('</section>')[0]!;
  return [...region.matchAll(/<li data-archive-name data-outcome="([^"]*)">([\s\S]*?)<\/li>/g)].map(m => ({
    name: entryName(m[2]!),
    outcome: m[1]!,
    label: (m[2]!.match(/data-outcome-label>([\s\S]*?)<\/span>/)?.[1] ?? '').replace(/<[^>]+>/g, '').trim(),
    body: m[2]!,
  }));
}

const archiveIsOpen = (html: string) => /<details class="observed-fulllist" id="name-archive-list" open>/.test(html);
const sorted = (xs: string[]) => [...xs].sort((a, b) => a.localeCompare(b));

const OUTCOMES = ['represented', 'not-a-trick', 'observational', 'investigating', 'set-aside'];

// ── Page structure ───────────────────────────────────────────────────────────

describe('GET /freestyle/observational: orientation and newcomer help', () => {
  // Defect caught: a visitor lands on a list of names with no orientation
  // saying what the page is, or that the names come from outside sources.
  it('opens with an orientation line and the outside-source note above the sections', async () => {
    const html = await page();
    expect(html).toMatch(/class="hero-subtitle">\s*\S/);
    expect(html).toMatch(/class="observational-layer-note">\s*\S/);
    expect(html.indexOf('class="observational-layer-note"')).toBeLessThan(html.indexOf('id="how-a-trick-joins"'));
  });

  // Defect caught: a newcomer cannot find how a trick qualifies, where to
  // suggest one, or what a source label stands for.
  it('carries the joining, help and source sections, with the forum and source links', async () => {
    const html = await page();
    const section = (id: string) => html.split(`id="${id}"`)[1]?.split('</section>')[0] ?? '';
    expect(section('how-a-trick-joins')).toMatch(/observed-section-intro">\s*\S/);
    expect(section('help-document')).toContain('href="/forum"');
    const sources = section('sources');
    expect(sources).toMatch(/href="https:\/\/www\.passbackfootbag\.com\/"[^>]*rel="[^"]*noopener/);
    expect(sources).toMatch(/href="https:\/\/theory\.stanford\.edu\/~blynn\/footbag"[^>]*rel="[^"]*noopener/);
    const order = ['id="help-document"', 'id="open-investigations"', 'id="name-archive"', 'id="sources"']
      .map(a => html.indexOf(a));
    for (let i = 1; i < order.length; i++) expect(order[i]!).toBeGreaterThan(order[i - 1]!);
  });

  // Defect caught: an entry shows an internal source code (PB, FM, SG) a
  // visitor cannot decode.
  it('names every source in words, never by its internal code', async () => {
    const html = await page();
    expect(html).toContain('class="tracked-tag">');
    expect(html).not.toMatch(/class="tracked-tag">(PB|FM|SG|FB|FF|MULTI|external)</);
  });
});

describe('Open Investigations', () => {
  // Defect caught: the section count reports names (hundreds) instead of the
  // handful of open questions, so a visitor misreads the size of the work.
  it('counts investigations, not names', async () => {
    const html = await page();
    const count = Number(html.match(/data-investigation-count>(\d+)</)?.[1]);
    expect(count).toBe(EXPECTED_INVESTIGATIONS);
    expect(html.match(/<details class="observed-disclosure" id="[^"]+" data-investigation>/g)?.length)
      .toBe(EXPECTED_INVESTIGATIONS);
    expect(INVESTIGATION_NAMES.length).toBeGreaterThan(EXPECTED_INVESTIGATIONS);
  });

  // Defect caught: a name waiting on a decision, a question or evidence drops
  // off the page, or shows twice, when the sections are regrouped.
  it('renders every open name exactly once, inside its investigation, in investigation order', async () => {
    const html = await page();
    expect(sorted(investigationNames(html))).toEqual(sorted(INVESTIGATION_NAMES));
    const anchors = [...html.matchAll(/id="([^"]+)" data-investigation>/g)].map(m => m[1]);
    expect(anchors).toEqual([
      ...OPEN_GROUPS.map(g => `decision-${g.id}`),
      ...OPEN_QUESTIONS.map(q => `question-${q.id}`),
      ...(HELD_OUT.length > 0 ? ['held-out'] : []),
      ...(EVIDENCE_NAMES.length > 0 ? ['needs-evidence'] : []),
    ]);
    for (const q of OPEN_QUESTIONS) {
      const entry = html.split(`id="question-${q.id}"`)[1]!.split('</details>')[0]!;
      const expected = rulingWith(q.id).length + externalsWith(q.id).length;
      expect(entry.match(/data-name-count>\((\d+)\)/)?.[1], `${q.id} count`).toBe(String(expected));
    }
  });

  // Defect caught: an investigation renders without the question it settles,
  // who decides it, or the next step, so a visitor sees a bare list of names.
  it('gives every investigation its question, who decides and the next step', async () => {
    const html = await page();
    const anchors = [...html.matchAll(/id="([^"]+)" data-investigation>/g)].map(m => m[1]!);
    expect(anchors.length).toBe(EXPECTED_INVESTIGATIONS);
    for (const anchor of anchors) {
      const e = investigation(html, anchor);
      // Who decides and the next step, each with its value after the label.
      expect(e, `${anchor} who decides`).toMatch(/data-who-decides><strong>[^<]+<\/strong>\s*[^<\s]/);
      expect(e, `${anchor} next step`).toMatch(/data-next-step><strong>[^<]+<\/strong>\s*(<a [^>]*>)?[^<\s]/);
      // Only a rules question carries a plain sentence; every investigation but
      // the held-out tricks, which record no description, says what is open.
      const lines = e.match(/<p class="observed-question-text"[^>]*>[\s\S]*?<\/p>/g) ?? [];
      for (const line of lines) expect(line).toMatch(/observed-question-text"[^>]*>\s*\S/);
      const plain = lines.filter(l => /^<p class="observed-question-text">[^<]/.test(l));
      expect(plain.length, `${anchor} question`).toBe(anchor.startsWith('question-') ? 1 : 0);
      const open = e.match(/data-open><strong>[^<]+<\/strong>\s*([^<]*)<\/p>/);
      if (anchor === 'held-out') expect(open, `${anchor} what is open`).toBeNull();
      else expect(open?.[1]?.trim(), `${anchor} what is open`).toBeTruthy();
    }
    // A decision group's own description is what it shows as open.
    for (const g of OPEN_GROUPS) {
      const open = investigation(html, `decision-${g.id}`).match(/data-open><strong>[^<]+<\/strong>\s*([^<]*)<\/p>/);
      expect(unescape(open![1]!.trim()), `${g.id} open text`).toBe(g.publicQuestion);
    }
    // Each rules question shows its plain public sentence and open line, never
    // the working text the rules expert drafts against.
    for (const q of OPEN_QUESTIONS) {
      const entry = html.split(`id="question-${q.id}"`)[1]!.split('</details>')[0]!;
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/'/g, '&#x27;').replace(/"/g, '&quot;');
      expect(entry, `${q.id} sentence`).toContain(esc(q.publicSummary));
      expect(entry, `${q.id} open line`).toContain(esc(q.publicOpen));
      expect(entry, `${q.id} shows its working text`).not.toContain(q.question.slice(0, 40));
    }
    // The evidence investigation's next step sends a visitor to the forum.
    const evidence = html.split('id="needs-evidence"')[1]!.split('</details>')[0]!;
    expect(evidence).toContain('href="/forum"');
  });

  // Defect caught: an evidence name loses the line saying what the record
  // lacks and what would help, so every row reads as "nothing is known".
  it('keeps each evidence name\'s reason and what would help', async () => {
    const html = await page();
    const evidence = html.split('id="needs-evidence"')[1]!.split('</details>')[0]!;
    const rows = [...evidence.matchAll(/<li data-investigation-name>([\s\S]*?)<\/li>/g)].map(m => m[1]!);
    expect(rows.length).toBe(EVIDENCE_NAMES.length);
    for (const row of rows) {
      const plain = row.match(/<span>\s*[^<\s][^<]*<\/span>/g) ?? [];
      expect(plain.length, `evidence row lacks its reason: ${row}`).toBe(2);
    }
  });

  // Defect caught: a name waiting on a curator decision loses its
  // observational card, so the provisional ADD and breakdown that show how far
  // it is from the Dictionary disappear, or a card shows an ADD or breakdown
  // the record does not have.
  it('shows each decision-group name as its card, with its provisional ADD and breakdown where recorded', async () => {
    const html = await page();
    for (const g of OPEN_GROUPS) {
      const entry = investigation(html, `decision-${g.id}`);
      const cards = entry.split('<article class="observed-card"').slice(1);
      expect(cards.length, `${g.id} card count`).toBe(decideWith(g.id).length);
      for (const r of decideWith(g.id)) {
        const esc = r.name.replace(/&/g, '&amp;').replace(/'/g, '&#x27;').replace(/"/g, '&quot;');
        const card = cards.find(c => c.includes(`<h3 class="observed-card-name">${esc}</h3>`));
        expect(card, `${r.name} has no card in ${g.id}`).toBeTruthy();
        expect(card).toContain(`observed-card-source-badge--${r.source}`);
        expect(card!.includes('class="observed-add"'), `${r.name} ADD`).toBe(r.provisionalAdd !== '');
        expect(card!.includes('class="observed-card-detail-formula"'), `${r.name} breakdown`).toBe(r.decomposition !== '');
        if (r.provisionalAdd) expect(card).toContain(`ADD ${r.provisionalAdd} (provisional)`);
        if (r.decomposition) expect(card).toContain(`<code>${r.decomposition}</code>`);
      }
    }
  });

  // Defect caught: a rules-question spelling recorded against a trick that is
  // not live loses the note naming that trick, or a name that already links to
  // its live trick repeats the note beside the link.
  it('notes the recorded trick beside a spelling whose trick is not live, and not beside a live link', async () => {
    const html = await page();
    expect(NOTED_TARGET_WORDS).not.toBe(LINKED_ARCHIVE_SLUG.replace(/_/g, ' '));
    const region = html.split('id="open-investigations"')[1]!.split('id="name-archive"')[0]!;
    const items = [...region.matchAll(/<li data-investigation-name>([\s\S]*?)<\/li>/g)].map(m => m[1]!);
    const noted = items.find(li => entryName(li) === NOTED_RULING.name)!;
    expect(noted).not.toContain('href="/freestyle/tricks/');
    expect(noted.match(/data-published-target>[^<]*/)?.[0]).toContain(NOTED_TARGET_WORDS);
    const linked = items.find(li => entryName(li) === LINKED_RULING.name)!;
    expect(linked).toContain(`href="/freestyle/tricks/${LINKED_RULING_SLUG}"`);
    expect(linked).not.toContain('data-published-target');
  });

  // Defect caught: a name already recorded against a live Dictionary trick
  // gives no way to reach that trick, or links somewhere that is not a live
  // trick page.
  it('links a name to its live Dictionary trick, and links no other trick page', async () => {
    const html = await page();
    const region = html.split('id="open-investigations"')[1]!.split('id="name-archive"')[0]!;
    const entry = [...region.matchAll(/<li data-investigation-name>([\s\S]*?)<\/li>/g)]
      .map(m => m[1]!).find(li => entryName(li) === LINKED_RULING.name)!;
    expect(entry).toContain(`href="/freestyle/tricks/${LINKED_RULING_SLUG}"`);
    const linked = new Set([...html.matchAll(/href="\/freestyle\/tricks\/([^"?#]+)"/g)].map(m => m[1]!));
    expect(linked.size).toBeGreaterThan(0);
    for (const slug of linked) expect(ACTIVE_SLUGS.has(slug), `link to ${slug}, not a seeded active trick`).toBe(true);
    expect(linked.has(INACTIVE_SLUGS[0]!)).toBe(false);
  });

  // Defect caught: a name the sources record as another name for a Dictionary
  // trick gives no way to reach that trick, because its recorded target is
  // written with a prefix, names an alias, or is hidden behind a second
  // target; or a name whose targets disagree, or whose trick is not live,
  // links somewhere anyway.
  it('links every represented archive name whose recorded target resolves to one active trick, and no other', async () => {
    const html = await page();
    const entries = archiveEntries(html).filter(e => e.outcome === 'represented');
    const byName = new Map(entries.map(e => [e.name, e]));
    const rows = SETTLED.filter(r => r.publicationState === 'already-represented');
    expect(entries.length).toBe(rows.length);
    // Each seeded form is present on the page.
    for (const r of [LINKED_ARCHIVE, CANON_ARCHIVE, ALIAS_TABLE_ARCHIVE, INACTIVE_ARCHIVE, CONFLICT_ARCHIVE]) {
      expect(byName.has(r.name), `${r.name} missing from the archive`).toBe(true);
    }
    expect(seededLiveTrick(ALIAS_TABLE_ARCHIVE.resolvedTarget)).toBe(ALIAS_HOST_SLUG);
    expect(seededLiveTrick(INACTIVE_ARCHIVE.resolvedTarget)).toBeNull();
    expect(seededLiveTrick(CONFLICT_ARCHIVE.resolvedTarget)).toBeNull();
    let linkedCount = 0;
    for (const r of rows) {
      const body = byName.get(r.name)!.body;
      const live = seededLiveTrick(r.resolvedTarget);
      const href = body.match(/<a href="(\/freestyle\/tricks\/[^"]+)"/)?.[1] ?? null;
      expect(href, `${r.name} (${r.resolvedTarget})`).toBe(live ? `/freestyle/tricks/${live}` : null);
      if (live) linkedCount++;
    }
    expect(linkedCount).toBeGreaterThanOrEqual(3);
  });

  // Defect caught: a count of one reads "1 names", or a count of many reads
  // "names" in the singular.
  it('reads one name in the singular and many in the plural', async () => {
    const html = await page();
    const one = OPEN_GROUPS.find(g => decideWith(g.id).length + externalsWith(g.id).length === 1)!;
    const many = OPEN_GROUPS.find(g => decideWith(g.id).length + externalsWith(g.id).length > 1)!;
    expect(one, 'no single-name group in the data').toBeTruthy();
    const label = (anchor: string) => {
      const e = investigation(html, anchor);
      return [e.match(/data-name-count-label>([^<]*)</)?.[1], e.match(/data-waiting-label>([^<]*)</)?.[1]];
    };
    expect(label(`decision-${one.id}`)).toEqual(['(1 name)', 'Name waiting on this']);
    const n = decideWith(many.id).length + externalsWith(many.id).length;
    expect(label(`decision-${many.id}`)).toEqual([`(${n} names)`, 'Names waiting on this']);
    // The archive: many names, then a search matching exactly one.
    expect(html).toMatch(new RegExp(`data-archive-summary>Show all ${EXPECTED_ARCHIVE_TOTAL} names<`));
    const unique = ARCHIVE_ORACLE.find(e => e.name.length > 12
      && ARCHIVE_ORACLE.filter(o => o.name.toLowerCase().includes(e.name.toLowerCase())).length === 1)!;
    const searched = await page(`/freestyle/observational?q=${encodeURIComponent(unique.name)}`);
    expect(archiveEntries(searched).map(e => e.name)).toEqual([unique.name]);
    expect(searched).toMatch(new RegExp(`data-archive-summary>1 of ${EXPECTED_ARCHIVE_TOTAL} names matches\\.<`));
  });

  // Defect caught: a name shows with no source, so a visitor cannot tell where
  // it was recorded, or with two.
  it('gives every rendered name exactly one source label', async () => {
    const html = await page();
    const region = html.split('id="open-investigations"')[1]!.split('id="sources"')[0]!;
    const items = [
      ...region.matchAll(/<li data-(?:investigation|archive)-name[^>]*>([\s\S]*?)<\/li>/g),
    ].map(m => m[1]!);
    const cards = region.split('<article class="observed-card"').slice(1).map(c => c.split('</article>')[0]!);
    expect(items.length).toBeGreaterThan(EXPECTED_ARCHIVE_TOTAL);
    for (const li of items) {
      const tags = li.match(/class="tracked-tag">([^<]*)</g) ?? [];
      expect(tags.length, `${entryName(li)} source tags`).toBe(1);
      expect(tags[0]!.replace(/.*>/, '').trim(), `${entryName(li)} source`).not.toBe('');
    }
    for (const c of cards) {
      expect(c.match(/observed-card-source-badge--[A-Z]+">[^<]+</g)?.length, 'card source').toBe(1);
    }
    // The dictionary's own held-out rows carry a source too.
    const heldOut = investigation(html, 'held-out');
    for (const li of heldOut.match(/<li data-investigation-name>[\s\S]*?<\/li>/g) ?? []) {
      expect(li).toMatch(/class="tracked-tag">[^<]+</);
    }
  });

  // Defect caught: the tricks the dictionary holds out with no recorded
  // question disappear, lose who decides or the next step, or show a name
  // count that disagrees with the names listed.
  it('lists the held-out database rows as one investigation, after the rules questions', async () => {
    const html = await page();
    const region = html.split('id="open-investigations"')[1]!.split('id="name-archive"')[0]!;
    expect(region).toContain('id="held-out" data-investigation>');
    const heldOut = investigation(html, 'held-out');
    const names = [...heldOut.matchAll(/<li data-investigation-name>([\s\S]*?)<\/li>/g)].map(m => entryName(m[1]!));
    expect(sorted(names)).toEqual(sorted(HELD_OUT));
    expect(heldOut.match(/data-name-count>\((\d+)\)/)?.[1]).toBe(String(HELD_OUT.length));
    expect(heldOut).toMatch(/data-who-decides><strong>[^<]+<\/strong>\s*[^<\s]/);
    expect(heldOut).toMatch(/data-next-step><strong>[^<]+<\/strong>\s*[^<\s]/);
    const lastQuestion = OPEN_QUESTIONS[OPEN_QUESTIONS.length - 1]!;
    expect(region.indexOf('id="held-out"')).toBeGreaterThan(region.indexOf(`id="question-${lastQuestion.id}"`));
    expect(region.indexOf('id="held-out"')).toBeLessThan(region.indexOf('id="needs-evidence"'));
  });
});

describe('Name Archive', () => {
  // Defect caught: a name rendered elsewhere on the page, or a name set aside
  // after review, is missing from the archive, or one carries two outcomes or
  // none.
  it('holds every name with exactly one outcome, the set-aside names included', async () => {
    const html = await page();
    const entries = archiveEntries(html);
    expect(Number(html.match(/data-archive-total>(\d+)</)?.[1])).toBe(EXPECTED_ARCHIVE_TOTAL);
    expect(entries.length).toBe(EXPECTED_ARCHIVE_TOTAL);
    const labelFor = new Map<string, string>();
    for (const e of entries) {
      expect(OUTCOMES, `${e.name} outcome`).toContain(e.outcome);
      expect(e.label, `${e.name} has no outcome label`).not.toBe('');
      expect(e.body.match(/data-outcome-label/g)?.length, `${e.name} label count`).toBe(1);
      if (labelFor.has(e.outcome)) expect(e.label, `${e.outcome} label varies`).toBe(labelFor.get(e.outcome));
      labelFor.set(e.outcome, e.label);
    }
    expect(new Set(labelFor.values()).size).toBe(labelFor.size);
    expect(REJECTED.length).toBeGreaterThan(0);
    const setAside = entries.filter(e => e.outcome === 'set-aside').map(e => e.name);
    expect(sorted(setAside)).toEqual(sorted(REJECTED.map(r => r.name)));
    const investigating = entries.filter(e => e.outcome === 'investigating').map(e => e.name);
    expect(sorted(investigating)).toEqual(sorted(INVESTIGATION_NAMES));
  });

  // Defect caught: an "Under investigation" entry points at an anchor that is
  // not on the page, or another name for a trick gives no way to reach it.
  it('links each investigating name to its investigation and each other name to its live trick', async () => {
    const html = await page();
    const entries = archiveEntries(html);
    for (const e of entries.filter(x => x.outcome === 'investigating')) {
      const anchor = e.body.match(/href="#([^"]+)"/)?.[1];
      expect(anchor, `${e.name} has no investigation link`).toBeTruthy();
      expect(html, `${e.name} points at a missing anchor`).toContain(`id="${anchor}"`);
    }
    const linked = entries.find(e => e.name === LINKED_ARCHIVE.name)!;
    expect(linked.outcome).toBe('represented');
    expect(linked.body).toContain(`href="/freestyle/tricks/${LINKED_ARCHIVE_SLUG}"`);
  });

  // Defect caught: the archive opens on its own and buries the page under
  // hundreds of names.
  it('is collapsed when nothing is searched', async () => {
    const html = await page();
    expect(html).toContain('id="name-archive-list"');
    expect(archiveIsOpen(html)).toBe(false);
  });

  // Defect caught: a search by name misses a matching name, keeps one that
  // does not match, or leaves the archive closed so the visitor sees nothing.
  it('a search by name opens the archive on the names that match', async () => {
    const term = 'blurry';
    const html = await page(`/freestyle/observational?q=${term.toUpperCase()}`);
    expect(archiveIsOpen(html)).toBe(true);
    const shown = archiveEntries(html).map(e => e.name);
    // No source label contains the term, so only names can match it.
    const expected = ARCHIVE_ORACLE.filter(e => e.name.toLowerCase().includes(term)).map(e => e.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(EXPECTED_ARCHIVE_TOTAL);
    expect(sorted(shown)).toEqual(sorted(expected));
    expect(expected.length).toBeGreaterThan(1);
    expect(html).toMatch(new RegExp(`data-archive-summary>${expected.length} of ${EXPECTED_ARCHIVE_TOTAL} names match\\.<`));
  });

  // Defect caught: a search by source label finds nothing, because only the
  // name is searched.
  it('a search by source finds the names that source records', async () => {
    // The Stanford shorthand source (code SG) is named in words on the page.
    const html = await page('/freestyle/observational?q=stanford');
    const expected = ARCHIVE_ORACLE
      .filter(e => e.src === 'SG' || e.name.toLowerCase().includes('stanford')).map(e => e.name);
    const shown = archiveEntries(html).map(e => e.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(sorted(shown)).toEqual(sorted(expected));
  });

  // Defect caught: the outcome filter shows other outcomes, or Show All does
  // not bring back the whole archive.
  it('the outcome filter narrows to one outcome and Show All restores the full archive', async () => {
    const html = await page('/freestyle/observational?outcome=set-aside');
    expect(archiveIsOpen(html)).toBe(true);
    const shown = archiveEntries(html);
    expect(shown.map(e => e.outcome).every(o => o === 'set-aside')).toBe(true);
    expect(shown.length).toBe(REJECTED.length);
    // The select offers the five outcomes plus the all option, and keeps the choice.
    const options = [...html.matchAll(/<option value="([^"]*)"( selected)?>/g)];
    expect(options.map(m => m[1])).toEqual(['all', ...OUTCOMES]);
    expect(options.filter(m => m[2]).map(m => m[1])).toEqual(['set-aside']);

    const showAll = html.match(/<a href="([^"]+)" class="btn btn-outline btn-sm">/)?.[1];
    expect(showAll).toBeTruthy();
    const restored = await page(unescape(showAll!).split('#')[0]!);
    expect(archiveIsOpen(restored)).toBe(true);
    expect(archiveEntries(restored).length).toBe(EXPECTED_ARCHIVE_TOTAL);
    expect(restored).toMatch(/name="q" value=""/);
  });

  // Defect caught: the search form cannot be submitted without JavaScript, or
  // its submit button posts somewhere other than this page.
  it('searches with a plain GET form on this page', async () => {
    const html = await page();
    const form = html.match(/<form method="GET" action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/)!;
    expect(form[1]!.split('#')[0]).toBe('/freestyle/observational');
    expect(form[2]).toMatch(/<input type="text" name="q"/);
    expect(form[2]).toMatch(/<select name="outcome">/);
    expect(form[2]).toMatch(/<button type="submit"/);
  });
});

describe('Public prose carries no internal codes or names', () => {
  // Defect caught: a visitor reads a question id, a decision-group id or an
  // owner code, which mean nothing outside the curation workbench.
  it('shows ids only as anchors, never in visible text', async () => {
    const html = await page();
    // The ids are on the page as element anchors.
    expect(html).toContain(`id="question-${OPEN_QUESTIONS[0]!.id}"`);
    expect(html).toContain(`id="decision-${OPEN_GROUPS[0]!.id}"`);
    const main = html.split('<main')[1]!.split('</main>')[0]!;
    const text = main.replace(/<[^>]*>/g, ' ');
    expect(text).not.toMatch(/\b(Q\d{2}|D\d{1,2}|A0)\b/);
    expect(text).not.toMatch(/james|dave|\+red|mechanical|source-recovery/i);
  });
});

describe('Census and identity', () => {
  it('a duplicated identity renders once (the twin spelling folds into the primary)', async () => {
    const html = await page();
    const primary = OBSERVATIONAL_UNIVERSE.find(r => r.identityKey === 'blurrymirage' && r.groupPrimary)!;
    const twin = OBSERVATIONAL_UNIVERSE.find(r => r.identityKey === 'blurrymirage' && !r.groupPrimary)!;
    expect(html).toContain(primary.name);
    expect(primary.alsoRecordedAs).toContain(twin.name);
    expect(archiveEntries(html).filter(e => e.name === twin.name)).toEqual([]);
  });

  it('carries no dashboard tiles, and its census stays internally consistent', async () => {
    const html = await page();
    expect(html).not.toContain('observed-stat');
    expect(OBSERVATIONAL_UNIVERSE_STATS.total).toBe(OBSERVATIONAL_UNIVERSE.length);
    const sectionSum = Object.values(OBSERVATIONAL_UNIVERSE_STATS.publicSections).reduce((a, b) => a + b, 0);
    expect(sectionSum).toBe(OBSERVATIONAL_UNIVERSE_STATS.identityCount);
  });
});
