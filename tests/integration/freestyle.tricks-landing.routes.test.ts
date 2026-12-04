/**
 * Integration tests for the default trick-dictionary surface at
 * /freestyle/tricks.
 *
 * /freestyle/tricks opens directly on the By ADD ladder, showing real
 * tricks immediately rather than a browse-mode gate. The other browse
 * views are reachable from the view-toggle. There is no corpus total and
 * no coverage / governance block on the unfiltered page.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import {
  insertFreestyleTrick,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3120');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedFamilies(db);
  // Two active tricks at different ADD values + one modifier. Both carry
  // operational notation so the dex-count view (which renders only
  // dex-countable tricks) has real buckets to group and jump into.
  insertFreestyleTrick(db, {
    slug:           'mirage',
    canonical_name: 'mirage',
    adds:           '2',
    base_trick:     'mirage',
    trick_family:   'mirage',
    category:       'dex',
    operational_notation: 'SET > OP IN [DEX] > OP TOE [DEL]',
  });
  insertFreestyleTrick(db, {
    slug:           'whirl',
    canonical_name: 'whirl',
    adds:           '3',
    base_trick:     'whirl',
    trick_family:   'whirl',
    category:       'dex',
    operational_notation: 'SET > OP IN [DEX] > OP CLIP [XBD] [DEL]',
  });
  insertFreestyleTrickModifier(db, {
    slug:          'paradox',
    modifier_name: 'paradox',
    add_bonus:     1,
    modifier_type: 'body',
  });
  // A set-uptime modifier linked to an active trick, so the By set view has a
  // set to show rather than rendering empty.
  insertFreestyleTrickModifier(db, {
    slug:          'pixie',
    modifier_name: 'pixie',
    add_bonus:     1,
    modifier_type: 'set',
  });
  insertFreestyleTrickModifierLink(db, 'mirage', 'pixie');

  // A second whirl-family trick so the By-family view renders a real family
  // SECTION (sections need >1 member), which the jump index links to.
  insertFreestyleTrick(db, {
    slug:           'ducking-whirl',
    canonical_name: 'ducking whirl',
    adds:           '4',
    base_trick:     'whirl',
    trick_family:   'whirl',
    category:       'compound',
  });
  // Whirl-family entries that exercise operator-rung ordering: a 1-operator
  // form, an inspinning form (must rank as rung 1, not core), and a repeated-
  // operator form (spinning x2 → rung 2, never collapsed to rung 1).
  insertFreestyleTrickModifier(db, {
    slug: 'spinning', modifier_name: 'spinning', add_bonus: 1, modifier_type: 'body',
  });
  insertFreestyleTrickModifier(db, {
    slug: 'inspinning', modifier_name: 'inspinning', add_bonus: 1, modifier_type: 'body',
  });
  insertFreestyleTrick(db, {
    slug: 'spinning-whirl', canonical_name: 'spinning whirl', adds: '4',
    base_trick: 'whirl', trick_family: 'whirl', category: 'compound',
  });
  insertFreestyleTrick(db, {
    slug: 'inspinning-whirl', canonical_name: 'inspinning whirl', adds: '4',
    base_trick: 'whirl', trick_family: 'whirl', category: 'compound',
  });
  insertFreestyleTrick(db, {
    slug: 'double-spinning-whirl', canonical_name: 'double-spinning whirl', adds: '5',
    base_trick: 'whirl', trick_family: 'whirl', category: 'compound',
    operational_notation: 'CLIP > SPIN [BOD] > SPIN [BOD] > OP IN [DEX] > OP CLIP [XBD] [DEL]',
  });
  insertFreestyleTrickModifierLink(db, 'spinning-whirl', 'spinning');
  insertFreestyleTrickModifierLink(db, 'inspinning-whirl', 'inspinning');
  insertFreestyleTrickModifierLink(db, 'double-spinning-whirl', 'spinning', 1);
  insertFreestyleTrickModifierLink(db, 'double-spinning-whirl', 'spinning', 2);
  // Two mirage-family ADD-4 tricks, so the 4-ADD level holds tricks from more
  // than one family and its count is plural.
  insertFreestyleTrick(db, {
    slug: 'ducking-paradox-mirage', canonical_name: 'ducking-paradox mirage', adds: '4',
    base_trick: 'mirage', trick_family: 'mirage', category: 'compound',
  });
  insertFreestyleTrick(db, {
    slug: 'spinning-paradox-mirage', canonical_name: 'spinning-paradox mirage', adds: '4',
    base_trick: 'mirage', trick_family: 'mirage', category: 'compound',
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/tricks — default By ADD ladder', () => {
  it('returns 200 and opens directly on the ADD browse view', async () => {
    const res = await page('/freestyle/tricks');
    expect(res.status).toBe(200);
    // The browse view renders immediately, with no gate.
    expect(res.text).toMatch(/class="trick-view-toggle-active">By ADD</);
    // Real tricks shown immediately as dictionary cards.
    expect(res.text).toContain('data-trick-slug=');
  });

  it('opens with no corpus total', async () => {
    const res = await page('/freestyle/tricks');
    expect(res.text).toContain('data-trick-slug="mirage"');
    // The unfiltered page leads with what a reader can do, not a count: no
    // "N documented tricks" line under the hero.
    expect(res.text).not.toContain('class="dict-header-count"');
    expect(res.text).not.toMatch(/\d+ documented tricks/);
  });

  it('renders ADD navigation chips that link to the canonical per-tier URLs', async () => {
    const res = await page('/freestyle/tricks');
    expect(res.text).toContain('aria-label="Browse by ADD level"');
    // Each chip navigates to its tier's canonical URL
    // (e.g. <a href="/freestyle/tricks/2">2 ADD</a>), so a bucket click
    // survives reload and the back/forward buttons.
    expect(res.text).toMatch(/<a href="\/freestyle\/tricks\/\d+">\d+ ADD<\/a>/);
  });

  it('does not render the coverage / governance block', async () => {
    const res = await page('/freestyle/tricks');
    expect(res.text).toContain('data-trick-slug="mirage"');
    expect(res.text).not.toContain('shown for transparency');
  });

  it('groups tricks by ADD value, with the gentlest first', async () => {
    const res = await page('/freestyle/tricks');
    // Scope the order check to the ADD ladder (below the view-toggle); the
    // beginner bridge above it legitimately mentions higher ADD values first.
    const ladder = res.text.indexOf('class="trick-view-toggle"');
    const twoIdx   = res.text.indexOf('2 ADD', ladder);
    const threeIdx = res.text.indexOf('3 ADD', ladder);
    expect(twoIdx).toBeGreaterThan(-1);
    expect(threeIdx).toBeGreaterThan(twoIdx);
    expect(res.text).toContain('data-trick-slug="mirage"');
    // whirl (3 ADD) sits on its own level page.
    expect((await page('/freestyle/tricks/3')).text).toContain('data-trick-slug="whirl"');
  });
});

describe('GET /freestyle/tricks — browse axes and their explanations', () => {
  it('orders family entries by operator rung: anchor, then 1-operator, then 2-operator', async () => {
    const html = (await page('/freestyle/tricks?view=family&family=whirl')).text;
    const at = (slug: string) => html.indexOf(`data-trick-slug="${slug}"`);
    const iWhirl  = at('whirl');           // anchor, rung 0
    const iSpin   = at('spinning-whirl');  // rung 1
    const iInspin = at('inspinning-whirl');// rung 1 (must NOT rank as core/bare)
    const iDouble = at('double-spinning-whirl'); // rung 2 (spinning x2, not collapsed)
    expect(iWhirl).toBeGreaterThan(-1);
    expect(iSpin).toBeGreaterThan(iWhirl);    // anchor before 1-operator forms
    expect(iInspin).toBeGreaterThan(iWhirl);  // inspinning is rung 1, after the anchor/core band
    expect(iDouble).toBeGreaterThan(iSpin);   // repeated-operator form is rung 2, after rung 1
    expect(iDouble).toBeGreaterThan(iInspin);
  });

  it('renders operator-rung band headers when a family spans multiple rungs', async () => {
    const html = (await page('/freestyle/tricks?view=family&family=whirl')).text;
    expect(html).toMatch(/<h3[^>]*>2 operators<\/h3>/);
  });
});

describe('GET /freestyle/tricks — beginner orientation bridge', () => {
  // Defect caught: a bridge link points at a Concepts section or an in-page
  // box that no longer exists, so the reader lands nowhere.
  it('the bridge links into the Freestyle Concepts primer sections and the glossary', async () => {
    const res = await page('/freestyle/tricks');
    const start = res.text.indexOf('class="dict-onboarding-links"');
    expect(start).toBeGreaterThan(-1);
    const links = res.text.slice(start, start + 800);
    expect(links).toContain('href="/freestyle/concepts#section-add-accounting"');
    expect(links).toContain('href="/freestyle/concepts#section-notation"');
    // The in-page "Reading the Dictionary" box is gone, so a link to it would
    // land nowhere.
    expect(res.text).not.toContain('#reading-the-dictionary');
    expect(links).toContain('href="/freestyle/concepts#section-core-concepts"');
    expect(links).toContain('href="/freestyle/glossary"');
  });
});

describe('GET /freestyle/tricks — browse views', () => {
  it('?view=add renders the same ADD ladder', async () => {
    const res = await page('/freestyle/tricks?view=add');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="trick-view-toggle-active">By ADD</);
  });

  it('?view=family renders the family browse view', async () => {
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="trick-view-toggle-active">By family</);
  });

  it('?family= renders the family-filtered view', async () => {
    const res = await page('/freestyle/tricks?family=whirl');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/ family: \d+ tricks?\./);
  });

  it('an unknown ?view= falls back to the ADD ladder', async () => {
    const res = await page('/freestyle/tricks?view=nonsense');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="trick-view-toggle-active">By ADD</);
  });
});

describe('GET /freestyle/tricks — one orienting lede per state', () => {
  it('a count line names the size of a subset, and only a subset', async () => {
    // Under a family filter the line says how much of the dictionary is shown;
    // on the unfiltered page there is no subset, so there is no line.
    const filtered = await page('/freestyle/tricks?family=whirl');
    expect(filtered.text).toMatch(/<p class="dict-header-count">\d+ of \d+ tricks<\/p>/);
    const unfiltered = await page('/freestyle/tricks?view=add');
    expect(unfiltered.text).not.toContain('class="dict-header-count"');
  });

  // Defect caught: a secondary view loses its lede, or shows another view's,
  // so a reader arriving there is not told what the grouping is.
  it('a secondary view shows its own state-specific lede', async () => {
    const lede = async (url: string): Promise<string> => {
      const res = await page(url);
      expect(res.status, url).toBe(200);
      const ledes = [...res.text.matchAll(/<p class="browse-view-intro">([^<]+)<\/p>/g)].map(m => m[1]!.trim());
      expect(ledes, `${url} renders exactly one lede`).toHaveLength(1);
      return ledes[0]!;
    };
    const modifierLede = await lede('/freestyle/tricks?view=modifier');
    const setLede = await lede('/freestyle/tricks?view=set');
    expect(modifierLede.length).toBeGreaterThan(0);
    expect(modifierLede, 'the modifier and set views each carry their own lede').not.toBe(setLede);
  });

  // Defect caught: the onboarding links are populated only for the default
  // view, so a reader arriving on a secondary view loses the way to help.
  it('secondary views keep beginner help reachable via the glossary and Freestyle Concepts', async () => {
    const res = await page('/freestyle/tricks?view=family');
    expect(res.status).toBe(200);
    const start = res.text.indexOf('class="dict-onboarding-links"');
    expect(start).toBeGreaterThan(-1);
    const links = res.text.slice(start, start + 800);
    expect(links).toContain('href="/freestyle/glossary"');
    expect(links).toContain('href="/freestyle/concepts#');
  });
});

describe('GET /freestyle/tricks — ADD section counts and back-to-top', () => {
  // Defect caught: an ADD section's count disagrees with the tricks seeded at
  // that level, or drops what it counts, or mis-pluralizes.
  it('each ADD section count names what it counts, and pluralizes', async () => {
    const res = await page('/freestyle/tricks');
    // A bare number beside "2 ADD" says nothing about what it counts.
    expect(res.text).not.toMatch(/<span class="section-count">\d+<\/span>/);
    // The seed puts a single trick at 2 ADD (the default level) and five at
    // 4 ADD, so both the singular and the plural forms render.
    expect(res.text).toMatch(/<span[^>]*>1 trick<\/span>/);
    const four = await page('/freestyle/tricks/4');
    expect(four.text).not.toMatch(/<span class="section-count">\d+<\/span>/);
    expect(four.text).toMatch(/<span[^>]*>5 tricks<\/span>/);
  });

  // Defect caught: the back-to-top control names an anchor the page does not carry.
  it('the back-to-top control targets an anchor that exists on the page', async () => {
    const res = await page('/freestyle/tricks');
    // Class used as the locator: the control carries no id or data attribute.
    const fragment = res.text.match(/<p class="dict-back-to-top"><a[^>]*href="#([^"]+)"/)?.[1];
    expect(fragment, 'back-to-top control renders').toBeDefined();
    expect(res.text).toContain(`id="${fragment}"`);
  });
});

// The onboarding content is a service literal rendered by {{#each}} blocks.
// These relations pin no wording: they catch a block that renders empty,
// half-paired, or out of step with the navigation it describes. Classes are
// used as locators only where the markup carries no id or data attribute.
describe('GET /freestyle/tricks — onboarding content renders whole', () => {
  const block = (html: string, cls: string, tag: string): string =>
    html.match(new RegExp(`<${tag} class="${cls}">([\\s\\S]*?)</${tag}>`))?.[1] ?? '';

  // Defect caught: a definition renders without its gloss, or the list renders empty.
  it('every onboarding term is paired with its definition', async () => {
    const res = await page('/freestyle/tricks');
    const defs = block(res.text, 'dict-onboarding-defs', 'dl');
    const dt = (defs.match(/<dt>/g) ?? []).length;
    const dd = (defs.match(/<dd>/g) ?? []).length;
    expect(dt).toBeGreaterThanOrEqual(1);
    expect(dd).toBe(dt);
  });

  // Defect caught: the worked example drops steps, or its arrows fall out of
  // step with them (an arrow after the last step, or none between).
  it('the worked example has one arrow between each pair of steps', async () => {
    const res = await page('/freestyle/tricks');
    const example = block(res.text, 'dict-onboarding-example', 'p');
    const steps = (example.match(/class="dict-onboarding-step"/g) ?? []).length;
    const arrows = (example.match(/class="dict-onboarding-arrow"/g) ?? []).length;
    expect(steps).toBeGreaterThanOrEqual(2);
    expect(arrows).toBe(steps - 1);
  });

  // Defect caught: the lenses the orientation tile explains drift from the
  // views the navigation actually offers.
  it('the onboarding lenses name exactly the views the toggle offers', async () => {
    const res = await page('/freestyle/tricks');
    const lenses = block(res.text, 'dict-onboarding-lenses', 'ul');
    const lensLabels = [...lenses.matchAll(/<li><strong>([^<]+)<\/strong>/g)].map(m => m[1]!.trim()).sort();
    const nav = res.text.match(/<nav class="trick-view-toggle"[\s\S]*?<\/nav>/)?.[0] ?? '';
    const navLabels = [...nav.matchAll(/<(?:a|span)[^>]*\stitle="[^"]*"[^>]*>([^<]+)<\/(?:a|span)>/g)].map(m => m[1]!.trim()).sort();
    expect(navLabels.length).toBeGreaterThan(0);
    expect(lensLabels).toEqual(navLabels);
  });

  // Defect caught: a view entry loses the hover title that says what it is
  // for, or two entries share one.
  it('every view-toggle entry carries its own non-empty title', async () => {
    const res = await page('/freestyle/tricks');
    const nav = res.text.match(/<nav class="trick-view-toggle"[\s\S]*?<\/nav>/)?.[0] ?? '';
    const entries = [...nav.matchAll(/<(a|span)\b([^>]*)>[^<]+<\/\1>/g)]
      .filter(m => !/class="(?:trick-view-toggle-sep|dict-nav-label)"/.test(m[2]!));
    expect(entries.length).toBe(4);
    const titles = entries.map(m => m[2]!.match(/\stitle="([^"]*)"/)?.[1] ?? '');
    for (const t of titles) expect(t.trim(), 'entry title').not.toBe('');
    expect(new Set(titles).size).toBe(titles.length);
  });

  // Defect caught: an orientation tile renders with an empty title, or none render.
  it('every orientation tile carries a non-empty title', async () => {
    const res = await page('/freestyle/tricks');
    const tiles = [...res.text.matchAll(/<details class="dict-tile">([\s\S]*?)<\/details>/g)].map(m => m[1]!);
    expect(tiles.length).toBeGreaterThanOrEqual(1);
    for (const tile of tiles) {
      const title = tile.match(/<span class="dict-tile-title">([^<]*)<\/span>/)?.[1] ?? '';
      expect(title.trim(), 'tile title').not.toBe('');
    }
  });

  // Defect caught: the search box submits under a field name the search page
  // does not read, so every search from the dictionary comes back empty.
  it('the search form submits the q field to the search page', async () => {
    const res = await page('/freestyle/tricks');
    const form = res.text.match(/<form method="GET" action="\/freestyle\/search"[^>]*>([\s\S]*?)<\/form>/)?.[1];
    expect(form, 'search form renders').toBeDefined();
    expect(form).toContain('name="q"');
  });
});
