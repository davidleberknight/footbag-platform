/**
 * The three freestyle reference resources and how they are told apart:
 *
 *   - GET /freestyle/tricks    finds tricks, and explains how a trick is built and how
 *                              to read its row in one closed panel above the browse controls
 *   - GET /freestyle/glossary  looks up terminology: one alphabetical A to Z list
 *                              of terms with short definitions
 *   - GET /freestyle/concepts  explains how the concepts fit together, in eight
 *                              sections; it does not carry "Reading the
 *                              Dictionary" and never calls itself a glossary
 *
 * Also pins the deep-link contract: every Concepts anchor a Glossary entry
 * points at exists on the rendered Concepts page, and the cross-links between
 * the three resources land on the semantically right destination.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { insertTrickAsRebuilt } from '../fixtures/stagedFormula';
import { seedStagedGlossary } from '../fixtures/stagedGlossary';
import { seedStagedOperatorsAndModifiers } from '../fixtures/stagedOperators';
import { insertFreestyleTrickModifier } from '../fixtures/factories';
import { STAGED_GLOSSARY_TERMS as GLOSSARY_TERMS } from '../../freestyle/inputs/curator_content/freestyleGlossaryTerms';
import type { GlossaryTermRecord } from '../../src/services/freestyleGlossaryRegistry';

const { dbPath } = setTestEnv('4044');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());
// src/ modules are imported after setTestEnv so the config singleton sees the
// test database path.
let shapeGlossaryLetterGroups: typeof import('../../src/services/freestyleService').shapeGlossaryLetterGroups;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  // The twelve foundational atoms the Glossary's trick-detail "more" links
  // point at (they are the same slugs the core-atom registry names).
  for (const [slug, adds] of [
    ['toe_stall', '1'], ['clipper_stall', '1'], ['around_the_world', '2'], ['orbit', '2'],
    ['legover', '2'], ['pickup', '2'], ['mirage', '2'], ['illusion', '2'],
    ['butterfly', '3'], ['osis', '3'], ['whirl', '3'], ['swirl', '3'],
  ] as const) {
    insertTrickAsRebuilt(db, { slug, canonical_name: slug.replace(/_/g, ' '), adds, base_trick: slug, trick_family: slug, category: 'dex', is_active: 1 });
  }
  // The glossary entries live in the database, seeded as the rebuild seeds them.
  seedStagedGlossary(db);
  // Backside is in the built modifier registry but not placed in the browse views,
  // so the staged seeding below does not create it; the Glossary links its page.
  insertFreestyleTrickModifier(db, { slug: 'backside', modifier_type: 'body', add_bonus: 1, add_bonus_rotational: 1 });
  // The operator pages the glossary's deeper links point at, as the rebuild seeds them.
  seedStagedOperatorsAndModifiers(db);
  db.close();
  createApp = await importApp();
  ({ shapeGlossaryLetterGroups } = await import('../../src/services/freestyleService'));
});

afterAll(() => cleanupTestDb(dbPath));

async function get(path: string): Promise<string> {
  const res = await page(path);
  expect(res.status, path).toBe(200);
  return res.text;
}

function ids(html: string): Set<string> {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]!));
}

describe('GET /freestyle/glossary — the A to Z Glossary', () => {
  it('renders the Glossary identity, not the chapter-based reference', async () => {
    const html = await get('/freestyle/glossary');
    expect(html).toContain('<h1>Freestyle Glossary</h1>');
    expect(html).toContain('<title>Footbag Freestyle Glossary</title>');
    // Chapter tiles belong to Concepts, not here.
    expect(html).not.toContain('id="chapter-movement-basics"');
    expect(html).not.toContain('Reading the Dictionary');
  });

  it('renders every term once, as term + definition, in one alphabetical list', async () => {
    const html = await get('/freestyle/glossary');
    for (const t of GLOSSARY_TERMS) {
      const occurrences = html.split(`id="term-${t.slug}"`).length - 1;
      expect(occurrences, `entry ${t.term} rendered once`).toBe(1);
      const escaped = t.term.replace(/&/g, '&amp;').replace(/'/g, '&#x27;');
      expect(html).toMatch(new RegExp(`<dt>${escaped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(<\\/dt>| <span class="glossary-az-aliases">)`));
    }
    // No term-count footer: the list itself is the inventory.
    expect(html).not.toMatch(/\d+ terms, \d+ cross-references\./);
  });

  it('renders aliases inline on the term line, never as entries of their own', async () => {
    const html = await get('/freestyle/glossary');
    const withAliases = GLOSSARY_TERMS.filter(t => (t.aliases?.length ?? 0) > 0);
    expect(withAliases.length).toBeGreaterThan(10);
    for (const t of withAliases) {
      const entryStart = html.indexOf(`id="term-${t.slug}"`);
      const slice = html.slice(entryStart, entryStart + 600);
      expect(slice, t.term).toContain(`also: ${t.aliases!.join(', ').replace(/&/g, '&amp;').replace(/'/g, '&#x27;')}`);
    }
    // No alias appears as a canonical defined <dt> term (case-insensitive)
    // except a case variant of its own entry.
    const definedDts = [...html.matchAll(/<div class="glossary-az-entry" id="term-[^"]+">\s*<dt>([^<]+?)(?:<\/dt>| <span)/g)].map(m => m[1]!.toLowerCase());
    expect(definedDts.length).toBe(GLOSSARY_TERMS.length);
    for (const t of GLOSSARY_TERMS) {
      for (const a of t.aliases ?? []) {
        if (a.toLowerCase() === t.term.toLowerCase()) continue;
        expect(definedDts, `alias ${a} of ${t.term}`).not.toContain(a.toLowerCase());
      }
    }
  });

  it('alias integrity: every alias belongs to exactly one entry and is not another entry\'s term', () => {
    const termKeys = new Map(GLOSSARY_TERMS.map(t => [t.term.toLowerCase(), t]));
    const aliasOwner = new Map<string, string>();
    for (const t of GLOSSARY_TERMS) {
      for (const a of t.aliases ?? []) {
        const key = a.toLowerCase();
        if (key !== t.term.toLowerCase()) {
          expect(termKeys.has(key), `alias "${a}" of ${t.term} is also a defined term`).toBe(false);
        }
        expect(aliasOwner.get(key) ?? t.term, `alias "${a}" claimed twice`).toBe(t.term);
        aliasOwner.set(key, t.term);
      }
    }
  });

  it('renders terms in deterministic case-insensitive alphabetical order, grouped by letter', async () => {
    const html = await get('/freestyle/glossary');
    const renderedTerms = [...html.matchAll(/<dt>([^<]+?)(?:<\/dt>| <span class="glossary-az-aliases">)/g)].map(m => m[1]!);
    expect(renderedTerms.length).toBe(GLOSSARY_TERMS.length);
    const sorted = [...renderedTerms].sort((a, b) =>
      a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true }));
    expect(renderedTerms).toEqual(sorted);

    // Letter groups appear in A→Z order and every letter heading has an entry under it.
    const letters = [...html.matchAll(/id="letter-([A-Z])"/g)].map(m => m[1]!);
    expect(letters).toEqual([...letters].sort());
    expect(new Set(letters).size).toBe(letters.length);
    for (const letter of letters) {
      expect(html).toContain(`href="#letter-${letter}"`);
    }
  });

  it('shapeGlossaryLetterGroups is deterministic and tiebreaks on slug', () => {
    const records: GlossaryTermRecord[] = GLOSSARY_TERMS.map(t => ({
      slug: t.slug, term: t.term, definition: t.definition, aliases: t.aliases ?? [],
      moreHref: t.moreHref ?? null, moreLabel: t.moreLabel ?? null,
    }));
    const a = shapeGlossaryLetterGroups(records);
    const b = shapeGlossaryLetterGroups([...records].reverse());
    expect(a).toEqual(b);
    const plain = { aliases: [], moreHref: null, moreLabel: null };
    const tie = shapeGlossaryLetterGroups([
      { term: 'Zeta', slug: 'zeta-b', definition: 'x', ...plain },
      { term: 'zeta', slug: 'zeta-a', definition: 'y', ...plain },
      { term: 'Alpha', slug: 'alpha', definition: 'z', ...plain },
    ]);
    expect(tie.map(g => g.letter)).toEqual(['A', 'Z']);
    expect(tie[1]!.entries.map(e => e.anchorId)).toEqual(['term-zeta-a', 'term-zeta-b']);
  });

  // Defect caught: a term that starts with an accented letter gets a heading of
  // its own, which splits its plain letter into two groups with one anchor.
  it('files a term under the plain form of an accented first letter', () => {
    const plain = { definition: 'x', aliases: [], moreHref: null, moreLabel: null };
    const groups = shapeGlossaryLetterGroups([
      { term: 'Eagle', slug: 'eagle', ...plain },
      { term: '\u00c9clair', slug: 'eclair', ...plain },
      { term: 'Egg', slug: 'egg', ...plain },
      { term: 'E\u0301lan', slug: 'elan', ...plain },
      { term: '360', slug: 'three-sixty', ...plain },
    ]);
    expect(groups.map(g => [g.letter, g.entries.map(e => e.anchorId)])).toEqual([
      ['3', ['term-three-sixty']],
      ['E', ['term-eagle', 'term-eclair', 'term-egg', 'term-elan']],
    ]);
  });

  // Defect caught: a letter gets two headings with one anchor, so its jump link
  // reaches only the first, where the sort places another letter's term between.
  it('gives each letter one heading where the sorted order returns to it', () => {
    const plain = { definition: 'x', aliases: [], moreHref: null, moreLabel: null };
    const groups = shapeGlossaryLetterGroups([
      { term: '360', slug: 'three-sixty', ...plain },
      { term: '3D', slug: 'three-d', ...plain },
      { term: '9 lives', slug: 'nine-lives', ...plain },
      { term: 'Toe', slug: 'toe', ...plain },
      { term: 'Zulu', slug: 'zulu', ...plain },
      { term: '\u00deorn', slug: 'thorn', ...plain },
    ]);
    expect(groups.map(g => [g.letter, g.entries.map(e => e.anchorId)])).toEqual([
      ['3', ['term-three-d', 'term-three-sixty']],
      ['9', ['term-nine-lives']],
      ['T', ['term-toe', 'term-thorn']],
      ['Z', ['term-zulu']],
    ]);
  });

  it('cross-links to the Trick Dictionary and Freestyle Concepts so a newcomer can tell the three apart', async () => {
    const html = await get('/freestyle/glossary');
    expect(html).toMatch(/<a href="\/freestyle\/tricks">Trick Dictionary<\/a>/);
    expect(html).toMatch(/<a href="\/freestyle\/concepts">Freestyle Concepts<\/a>/);
  });

  it('every entry "more" link with a fragment lands on an anchor that exists on its page', async () => {
    const pageIds = new Map<string, Set<string>>();
    for (const t of GLOSSARY_TERMS) {
      if (!t.moreHref?.includes('#')) continue;
      const [path, anchor] = t.moreHref.split('#') as [string, string];
      if (!pageIds.has(path)) pageIds.set(path, ids(await get(path)));
      expect(pageIds.get(path)!.has(anchor), `${t.term} -> ${path}#${anchor}`).toBe(true);
    }
    // The Concepts page is the main deep-link home and must be among them.
    expect(pageIds.has('/freestyle/concepts')).toBe(true);
  });

  it('every entry "more" link that targets another freestyle page resolves 200', async () => {
    const app = await createApp();
    const paths = new Set(
      GLOSSARY_TERMS
        .map(t => t.moreHref)
        .filter((h): h is string => typeof h === 'string' && !h.startsWith('/freestyle/concepts'))
        .map(h => h.split('#')[0]!),
    );
    for (const p of paths) {
      const res = await request(app).get(p);
      expect(res.status, p).toBe(200);
    }
  });
});

describe('GET /freestyle/concepts — Freestyle Concepts', () => {
  it('renders the conceptual reference as its eight sections, each reachable from the on-page navigation', async () => {
    const html = await get('/freestyle/concepts');
    expect(html).toContain('<h1>Freestyle Concepts</h1>');
    const sections = [...html.matchAll(/<section class="content-section" id="([a-z-]+)"/g)].map(m => m[1]!);
    expect(sections).toEqual([
      'section-core-concepts', 'section-surfaces', 'section-dexterities', 'section-timing-sets',
      'section-modifiers', 'section-notation', 'section-composition', 'section-sources',
    ]);
    for (const id of sections) expect(html, `on-page link to ${id}`).toContain(`href="#${id}"`);
  });

  it('carries no "Reading the Dictionary" section and no link to the removed box', async () => {
    const html = await get('/freestyle/concepts');
    expect(html).toContain('id="section-core-concepts"');
    expect(html).not.toContain('id="chapter-reading-the-dictionary"');
    expect(html).not.toContain('id="section-reading-the-dictionary"');
    // The box does not exist on the dictionary page, so a link to it would
    // land at the top of that page with nothing to explain why.
    expect(html).not.toContain('#reading-the-dictionary');
  });

  it('carries no audience-level badges on its sections', async () => {
    const html = await get('/freestyle/concepts');
    expect(html).toContain('id="section-core-concepts"');
    expect(html).not.toContain('glossary-tier-badge');
  });

  it('never calls itself a glossary in rendered prose, and points readers at the real Glossary', async () => {
    const html = await get('/freestyle/concepts');
    const prose = html
      .replace(/<[^>]+>/g, ' ')            // drop tags (class names may keep the old vocabulary)
      .replace(/\s+/g, ' ');
    expect(prose).not.toMatch(/\b[Tt]his glossary\b/);
    expect(prose).not.toMatch(/\b[Tt]he glossary\b/);
    expect(prose).not.toMatch(/Freestyle Glossary/);
    expect(html).toMatch(/<a href="\/freestyle\/glossary">Glossary<\/a>/);
    // The heading names the resource by its own identity.
    expect(html).toMatch(/<h1>Freestyle Concepts<\/h1>/);
  });
});

describe('GET /freestyle/tricks — dictionary navigation', () => {
  it('browse behaviour is unchanged: views, deep links, and detail routes still resolve', async () => {
    const app = await createApp();
    for (const p of ['/freestyle/tricks?view=add', '/freestyle/tricks?view=modifier', '/freestyle/tricks?view=set', '/freestyle/tricks/whirl']) {
      const res = await request(app).get(p);
      expect(res.status, p).toBe(200);
    }
    const html = await get('/freestyle/tricks');
    expect(html).toContain('href="/freestyle/tricks?view=family"');
    // whirl is seeded at 3 ADD, so its row sits on that level's page.
    expect(await get('/freestyle/tricks/3')).toContain('/freestyle/tricks/whirl');
  });

  it('the onboarding tile links point at the semantically right destinations', async () => {
    const html = await get('/freestyle/tricks');
    // No in-page link survives to the removed "Reading the Dictionary" box.
    expect(html).not.toContain('#reading-the-dictionary');
    expect(html).toContain('href="/freestyle/concepts#section-add-accounting">What Is an ADD?');
    expect(html).toContain('href="/freestyle/glossary">Look Up a Term in the Glossary<');
    expect(html).not.toContain('/freestyle/glossary#');
  });
});

describe('Cross-surface links land on the right resource', () => {
  it('the freestyle landing links all three resources', async () => {
    const html = await get('/freestyle');
    expect(html).toContain('href="/freestyle/tricks"');
    expect(html).toContain('href="/freestyle/glossary"');
    expect(html).toContain('href="/freestyle/concepts"');
  });

  it('deep links from other pages point at Concepts, not the A to Z Glossary', async () => {
    const trick = await get('/freestyle/tricks/whirl');
    expect(trick).toContain('href="/freestyle/concepts#section-notation"');
    expect(trick).not.toContain('/freestyle/glossary#');
    const article = await get('/freestyle/notation-article');
    expect(article).toContain('href="/freestyle/concepts"');
    expect(article).not.toContain('/freestyle/glossary');
    // The article carries breadcrumbs, so a second way back would repeat them.
    expect(article).not.toContain('class="page-back-link"');
    const sitemap = await page('/sitemap.xml');
    expect(sitemap.text).toContain('/freestyle/concepts');
    expect(sitemap.text).toContain('/freestyle/glossary');
  });
});
