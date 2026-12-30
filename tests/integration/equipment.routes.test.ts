/**
 * Integration tests for the /equipment public route and the game pages that
 * link to it.
 *
 * Covers:
 *   GET /equipment — practical equipment guidance, one anchored section per topic
 *   GET /equipment/patterns — printable footbag sewing patterns, linked from
 *     the equipment page, each as a Letter and an A4 PDF
 *   GET /net, /freestyle, /x-square, /golf — each links to its rules and to
 *     its equipment section; /sideline links to neither
 *
 * Contract verified:
 *   - every "Official IFPA rule" note links to a rule section that exists
 *   - every official figure the page states matches the rule it cites, so the
 *     rules stay the single source for official equipment requirements
 *   - the vendor name links to the vendor site through the shared external-link markup
 *   - every equipment deep link from a game page lands on a real section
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

const { dbPath } = setTestEnv('3094');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

function mainOf(html: string): string {
  const start = html.indexOf('<main');
  const end = html.indexOf('</main>');
  return html.slice(start, end);
}

// The <li> on the equipment page whose official-rule note links to `href`.
function itemCiting(html: string, href: string): string {
  const at = html.indexOf(`href="${href}"`);
  const start = html.lastIndexOf('<li>', at);
  const end = html.indexOf('</li>', at);
  return html.slice(start, end);
}

// The rendered rule section under the heading carrying `anchor`, up to the
// next heading.
function ruleSection(html: string, anchor: string): string {
  const at = html.indexOf(`id="${anchor}"`);
  const next = html.slice(at + 1).search(/<h[1-6][ >]/);
  return next === -1 ? html.slice(at) : html.slice(at, at + 1 + next);
}

function plainText(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/\s+/g, ' ');
}

// For each official item: the figure as the equipment page words it, and the
// same figure as the rule words it. Both sides are matched, so a change to
// either text without the other fails here. An entry with no pairs states
// why the item has no figure to compare.
const OFFICIAL_FIGURES: Record<string, { pairs: Array<[RegExp, RegExp]>; why?: string }> = {
  '/rules/net/footbag-net#302-01-court-dimensions': {
    pairs: [
      [/44 feet long/, /44 feet in length/],
      [/20 feet wide/, /20 feet in width/],
    ],
  },
  '/rules/net/footbag-net#302-02-net-height-and-stanchion-placement': {
    pairs: [
      [/5 feet high/, /net height is five feet/],
      [/1-inch mesh/, /net mesh of one inch/],
    ],
  },
  '/rules/net/footbag-net#302-06-line-width': {
    pairs: [[/2-inch tape/, /two inches/]],
  },
  '/rules/freestyle/footbag-freestyle#502-01-playing-area': {
    pairs: [
      [/20 feet \(6 meters\)/, /6 meters \(20 feet\)/],
      [/40 feet \(12 meters\)/, /12 meters \(40 feet\)/],
    ],
  },
  '/rules/golf/footbag-golf#402-03-targets': {
    pairs: [
      [/18 inches in diameter/, /\b18"? in diameter/],
      [/standing 18 inches off the ground/, /standing 18"? off the ground/],
    ],
  },
  '/rules/golf/footbag-golf#402-04-greens': {
    pairs: [],
    why: 'The page describes the 20-foot radius as common practice; the rule gives the official range, read at the linked section.',
  },
  '/rules/golf/footbag-golf#403-02-teeing-off': {
    pairs: [[/6 feet square/, /six-foot-square tee box/]],
  },
  '/rules/golf/footbag-golf#402-02-markers': {
    pairs: [],
    why: 'The page names what to use as a marker and states no size.',
  },
};

describe('GET /equipment', () => {
  it('opens with a notice linking the official footbag definitions, ahead of any guidance', async () => {
    const res = await page('/equipment');
    const main = mainOf(res.text);
    // A visitor would otherwise take the site's practical guidance for IFPA's
    // rules, or follow the pointer to a rulebook page without the definitions.
    const notice = main.match(/<p class="notice-card[^"]*">[\s\S]*?<a href="([^"]+)"[\s\S]*?<\/p>/);
    expect(notice).not.toBeNull();
    expect(notice!.index!).toBeLessThan(main.indexOf('<section'));
    expect(notice![1]).toBe('/rules/general/general#107-01-footbag-specifications');
    const [path, anchor] = notice![1]!.split('#') as [string, string];
    const rule = await page(path);
    expect(rule.status).toBe(200);
    expect(rule.text).toContain(`id="${anchor}"`);
  });

  it('links every official-rule note to a rule section that exists', async () => {
    const res = await page('/equipment');
    expect(res.status).toBe(200);
    // A renumbered or renamed rule heading changes its anchor; the visitor
    // would land at the top of a long rulebook instead of on the rule.
    const hrefs = [...res.text.matchAll(/Official IFPA rule: <a href="([^"]+)"/g)].map((m) => m[1]!);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      const [path, anchor] = href.split('#') as [string, string];
      const rule = await page(path);
      expect(rule.status, `${href} rule page`).toBe(200);
      expect(rule.text, `${href} anchor`).toContain(`id="${anchor}"`);
    }
  });

  it('states every official figure exactly as the rule it cites does', async () => {
    const res = await page('/equipment');
    const hrefs = [...res.text.matchAll(/Official IFPA rule: <a href="([^"]+)"/g)].map((m) => m[1]!);
    // An official item added without a figure check would let the page and
    // the rule drift apart unseen, which is the failure the rules-as-single-
    // source design exists to prevent.
    expect(hrefs.sort()).toEqual(Object.keys(OFFICIAL_FIGURES).sort());
    for (const href of hrefs) {
      const [path, anchor] = href.split('#') as [string, string];
      const item = plainText(itemCiting(res.text, href));
      const section = plainText(ruleSection((await page(path)).text, anchor));
      for (const [onPage, inRule] of OFFICIAL_FIGURES[href]!.pairs) {
        expect(item, `${href}: page figure`).toMatch(onPage);
        expect(section, `${href}: rule figure`).toMatch(inRule);
      }
    }
  });

  it('says the square-game sizes are not official, and cites no rule for them', async () => {
    const res = await page('/equipment');
    const section = res.text.match(/id="square-games">([\s\S]*?)<\/section>/)?.[1] ?? '';
    // An organizer would otherwise mark out a court believing IFPA requires it.
    expect(section).toMatch(/unofficial/i);
    expect(section).not.toContain('Official IFPA rule:');
  });

  it('links the vendor name to the vendor site as a safe external link', async () => {
    const res = await page('/equipment');
    const main = mainOf(res.text);
    // A visitor looking for gear follows the link instead of retyping the
    // domain; the shared external-link markup keeps the opener and referrer
    // from leaking to the vendor, and the disclaimer stays beside it.
    const link = main.match(/<a href="https:\/\/worldfootbag\.com"[^>]*>([^<]*)<\/a>/);
    expect(link?.[1]).toBe('worldfootbag.com');
    expect(link?.[0]).toContain('rel="nofollow noopener noreferrer"');
    expect(main).toContain('World Footbag (<a href="https://worldfootbag.com"');
    expect(main).toContain('an endorsement by IFPA.');
  });

  it('links the Foot-C section to its set-up PDF, versioned and served as a PDF', async () => {
    const res = await page('/equipment');
    const section = res.text.match(/id="foot-c">([\s\S]*?)<\/section>/)?.[1] ?? '';
    // A visitor building a Mini Net finds no set-up guide, follows a link
    // that 404s, or keeps getting a replaced PDF stale from the cache.
    const href = section.match(/<a href="(\/img\/[^"]+\.pdf\?v=[^"]+)">/)?.[1];
    expect(href).toBeDefined();
    const pdf = await page(href!);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/^application\/pdf/);
  });
});

// The nine sewing patterns the old footbag.org published, by the file name the
// patterns page serves them under.
const PATTERN_FILES = ['penta', 'triocto', 'ocube', 'ico', 'rhombicube', 'soccer', 'tridodec', 'snub38', 'rhombico'];

// Page size in PDF points for each paper the patterns page offers.
const PAPER_POINTS: Record<string, string> = { letter: '612 792', a4: '595 842' };

async function getBytes(path: string): Promise<{ status: number; type: string; bytes: string }> {
  const res = await request(await createApp())
    .get(path)
    .buffer(true)
    .parse((stream, done) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => done(null, Buffer.concat(chunks)));
    });
  return { status: res.status, type: String(res.headers['content-type']), bytes: (res.body as Buffer).toString('latin1') };
}

describe('GET /equipment/patterns', () => {
  it('is reached from the equipment page, sits in its section and leads back to it', async () => {
    const equipment = await page('/equipment');
    const res = await page('/equipment/patterns');
    expect(res.status).toBe(200);
    // A visitor who wants to make a bag finds no way from the equipment page
    // to the patterns, sees another section highlighted, or has no way back.
    const footbags = equipment.text.match(/id="footbags">([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(footbags).toContain('href="/equipment/patterns"');
    expect(res.text).toMatch(/<a href="\/equipment" class="active" aria-current="true">Equipment<\/a>/);
    expect(mainOf(res.text)).toMatch(/<a href="\/equipment" class="action-link">/);
  });

  it('offers every pattern as a Letter and an A4 PDF, each versioned and served', async () => {
    const res = await page('/equipment/patterns');
    const section = res.text.match(/id="patterns">([\s\S]*?)<\/section>/)?.[1] ?? '';
    // A pattern with a missing or dead download cannot be printed, and one
    // without its version token is served stale after the file is replaced.
    const hrefs = [...section.matchAll(/<a href="(\/img\/patterns\/[^"?]+\.pdf)\?v=[0-9a-f]+">/g)].map((m) => m[1]!);
    const expected = PATTERN_FILES.flatMap((f) => [`/img/patterns/${f}-letter.pdf`, `/img/patterns/${f}-a4.pdf`]);
    expect(hrefs.sort()).toEqual(expected.sort());
  });

  it('serves each PDF at the size of its paper, asking viewers not to scale it', async () => {
    // A pattern printed shrunk to fit, or on a page sized for other paper,
    // gives panels that do not fit together and a bag that is not round.
    for (const file of PATTERN_FILES) {
      for (const [paper, points] of Object.entries(PAPER_POINTS)) {
        const path = `/img/patterns/${file}-${paper}.pdf`;
        const pdf = await getBytes(path);
        expect(pdf.status, path).toBe(200);
        expect(pdf.type, path).toMatch(/^application\/pdf/);
        expect(pdf.bytes, `${path} page size`).toMatch(new RegExp(`/MediaBox\\s*\\[0 0 ${points}\\]`));
        expect(pdf.bytes, `${path} print scaling`).toMatch(/\/PrintScaling\s*\/None/);
      }
    }
  });
});

describe('equipment as a top-level section', () => {
  it('shows Equipment in the site navigation, active only on the equipment page', async () => {
    const equipment = await page('/equipment');
    const rules = await page('/rules');
    // A major page missing from the navigation is reachable only by deep
    // link; a highlight on the wrong page tells the visitor they are elsewhere.
    expect(equipment.text).toMatch(/<a href="\/equipment" class="active" aria-current="true">Equipment<\/a>/);
    expect(rules.text).toMatch(/<a href="\/equipment">Equipment<\/a>/);
    expect(rules.text).not.toMatch(/<a href="\/equipment"[^>]*(class="active"|aria-current)/);
  });

  it('opens the page and every section with orientation copy', async () => {
    const res = await page('/equipment');
    // A heading followed straight by a list of measurements gives the visitor
    // no idea what the section is for.
    expect(res.text).toMatch(/<p class="hero-subtitle">[^<]+<\/p>/);
    const sections = [...res.text.matchAll(/<section class="content-section equipment-section" id="([^"]+)">([\s\S]*?)<\/section>/g)];
    expect(sections.length).toBeGreaterThan(0);
    for (const [, id, body] of sections) {
      expect(body, id).toMatch(/<\/h2><\/div>\s*<p>[^<]+<\/p>/);
    }
  });

  it('points to the rules page by the title that page carries', async () => {
    const res = await page('/equipment');
    const rules = await page('/rules');
    const rulesTitle = rules.text.match(/<h1>([^<]+)<\/h1>/)?.[1];
    // A pointer naming a page that does not exist (or the site itself) leaves
    // the visitor unsure where the click lands.
    expect(mainOf(res.text)).toContain(`<a href="/rules">${rulesTitle}</a>`);
  });
});

describe('game pages link to their rules and equipment', () => {
  const GAME_PAGES: Record<string, { rules: string[]; equipment: string[] }> = {
    '/net': { rules: ['/rules/net/footbag-net'], equipment: ['net'] },
    '/freestyle': { rules: ['/rules/freestyle/footbag-freestyle'], equipment: [] },
    '/x-square': {
      rules: ['/rules/x-square/2-square', '/rules/x-square/4-square'],
      equipment: ['square-games'],
    },
    '/golf': { rules: ['/rules/golf/footbag-golf'], equipment: ['golf'] },
    '/sideline': { rules: [], equipment: [] },
  };

  it('each game page links to its rules and to equipment sections that exist', async () => {
    const equipment = await page('/equipment');
    for (const [path, expected] of Object.entries(GAME_PAGES)) {
      const res = await page(path);
      expect(res.status, path).toBe(200);
      for (const rulesHref of expected.rules) {
        expect(res.text, `${path} links ${rulesHref}`).toContain(`href="${rulesHref}"`);
      }
      // A deep link to a section id the equipment page no longer carries drops
      // the visitor at the top of the page instead of on their game.
      const anchors = [...res.text.matchAll(/href="\/equipment#([^"]+)"/g)].map((m) => m[1]!);
      expect(new Set(anchors), path).toEqual(new Set(expected.equipment));
      for (const anchor of anchors) {
        expect(equipment.text, `${path} -> #${anchor}`).toContain(`id="${anchor}"`);
      }
    }
  });
});
