import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3112');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

/** The page's own content, without the site header and footer, which link the community forum. */
function mainOf(html: string): string {
  const main = html.split('<main')[1]?.split('</main>')[0] ?? '';
  expect(main).toContain('<h1');
  return main;
}

describe('GET /rules', () => {
  it('lists the X-Square rules with internal hrefs', async () => {
    const res = await page('/rules');
    expect(res.status).toBe(200);
    expect(res.text).toContain('/rules/x-square/2-square');
    expect(res.text).toContain('/rules/x-square/4-square');
  });

  it('highlights the Rules nav entry as active', async () => {
    const res = await page('/rules');
    expect(res.text).toMatch(/<a href="\/rules" class="active" aria-current="true">Rules<\/a>/);
  });

  it('does not contain any offsite link to Google Docs, footbag.org, or YouTube', async () => {
    const res = await page('/rules');
    expect(res.text).not.toContain('docs.google.com');
    expect(res.text).not.toContain('youtube.com');
    expect(res.text).not.toContain('footbag.org/rules');
  });

  it('renders the browser tab title as "Footbag Rules" (not double-prefixed)', async () => {
    const res = await page('/rules');
    expect(res.text).toContain('<title>Footbag Rules</title>');
  });
});

describe('GET /rules/x-square/2-square', () => {
  it('renders verbatim Google Doc text', async () => {
    const res = await page('/rules/x-square/2-square');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Game is to 11, must win by 2 points');
    expect(res.text).toContain('Rally Scoring');
    expect(res.text).toContain('Hand-serve from the back line');
    expect(res.text).toContain('it&#39;s okay to HAVE FUN!');
  });

  it('presents the rules as unofficial, with no IFPA adoption year', async () => {
    for (const path of ['/rules/x-square/2-square', '/rules/x-square/4-square']) {
      const res = await page(path);
      // A tournament director would otherwise take rules IFPA never adopted
      // for official ones.
      expect(res.text.match(/<h1>([^<]+)<\/h1>/)?.[1], path).toMatch(/unofficial/i);
      // Drawn as a notice, not as the plain reference line an official page
      // carries, so the caution is not read past as an article number.
      const notice = res.text.match(/<p class="notice-card notice-card--info[^"]*">([^<]+)<\/p>/)?.[1];
      expect(notice, path).toMatch(/unofficial/i);
      expect(notice, path).not.toMatch(/\d{4}/);
      expect(res.text, path).not.toContain('class="rules-meta"');
    }
  });

  it('ends with one back link, to the Rules landing the page is nested under', async () => {
    const res = await page('/rules/x-square/2-square');
    // A reader would otherwise be sent up to a page this rule is not filed under.
    const backs = [...res.text.matchAll(/<p class="page-back-link"><a href="([^"]+)"/g)].map((m) => m[1]);
    expect(backs).toEqual(['/rules']);
  });

  it('contains zero offsite links', async () => {
    const res = await page('/rules/x-square/2-square');
    expect(mainOf(res.text)).not.toContain('target="_blank"');
    expect(res.text).not.toContain('docs.google.com');
  });

  it('renders the browser tab title without double Footbag prefix', async () => {
    const res = await page('/rules/x-square/2-square');
    expect(res.text).toContain('<title>Unofficial Footbag 2-Square Rules</title>');
    expect(res.text).not.toContain('<title>Footbag Footbag');
  });
});

describe('GET /rules/x-square/4-square', () => {
  it('returns 200 and shows verbatim 4-Square text', async () => {
    const res = await page('/rules/x-square/4-square');
    expect(res.status).toBe(200);
    expect(res.text).toContain('GOLDEN RULES');
    expect(res.text).toContain('TOO MUCH VOTING IS NO FUN!');
  });
});

describe('GET /rules/golf/footbag-golf', () => {
  it('returns 200 and renders verbatim Article IV text', async () => {
    const res = await page('/rules/golf/footbag-golf');
    expect(res.status).toBe(200);
    expect(res.text).toContain('first official game of footbag golf was played in Delta Park');
    expect(res.text).toContain('401. Conduct of Players');
    expect(res.text).toContain('402. Equipment');
    expect(res.text).toContain('403. Rules of Play');
    expect(res.text).toContain('404. Tournament Procedures');
    expect(res.text).toContain('405. Glossary');
  });

  it('renders specific rule paragraphs verbatim', async () => {
    const res = await page('/rules/golf/footbag-golf');
    expect(res.text).toContain('A maximum of 30 seconds is allowed to each player');
    expect(res.text).toContain('Mandatory Dog-Leg');
    expect(res.text).toContain('Yelling &quot;Fore&quot;');
  });

  it('shows the IFPA Article IV authority line', async () => {
    const res = await page('/rules/golf/footbag-golf');
    expect(res.text).toMatch(/<p class="rules-meta">IFPA Article IV<\/p>/);
  });

  it('renders the browser tab title as "Footbag Golf Rules"', async () => {
    const res = await page('/rules/golf/footbag-golf');
    expect(res.text).toContain('<title>Footbag Golf Rules</title>');
    expect(res.text).not.toContain('<title>Footbag Footbag');
  });

  it('contains zero offsite links', async () => {
    const res = await page('/rules/golf/footbag-golf');
    expect(mainOf(res.text)).not.toContain('target="_blank"');
    expect(res.text).not.toContain('docs.google.com');
    expect(res.text).not.toContain('footbag.org/rules');
  });
});

describe('GET /rules with golf added', () => {
  it('lists the Footbag Golf discipline group', async () => {
    const res = await page('/rules');
    expect(res.text).toContain('Footbag Golf');
    expect(res.text).toContain('/rules/golf/footbag-golf');
  });
});

describe('GET /rules/net/footbag-net (full English Article III)', () => {
  it('returns 200 with the full English Article III text (verbatim from live IFPA source)', async () => {
    const res = await page('/rules/net/footbag-net');
    expect(res.status).toBe(200);
    expect(res.text).toContain('301. Interpretation');
    expect(res.text).toContain('302. Field of Play');
    expect(res.text).toContain('303. Rules of Play');
    expect(res.text).toContain('304. Tournament Procedures');
    expect(res.text).toContain('305. Glossary');
  });

  it('renders specific English rule paragraphs verbatim', async () => {
    const res = await page('/rules/net/footbag-net');
    expect(res.text).toContain('20 feet in width divided in half by the center line');
    expect(res.text).toContain('GSM is a scoring system similar to tennis');
    expect(res.text).toContain('Coin Toss');
    expect(res.text).toContain('Net Equipment Foul');
    expect(res.text).toContain('three way fist-to-palm tie-breaking ritual');
  });

  it('contains no French-only headings or content from the bilingual chapter', async () => {
    const res = await page('/rules/net/footbag-net');
    expect(res.text).not.toContain('Interprétation');
    expect(res.text).not.toContain('Règles de Jeu');
    expect(res.text).not.toContain('Glossaire');
    expect(res.text).not.toContain('Le footbag net se joue');
  });

  it('offers no link to a translated rulebook the site does not publish', async () => {
    const res = await page('/rules/net/footbag-net');
    // The rules are published in English only; a language toggle here would
    // send the visitor to a page that returns not found.
    expect(res.text).not.toContain('rules-language-toggle');
    expect(res.text).not.toContain('/rules/net/jeu-au-filet');
  });
});

describe('GET /rules/net/jeu-au-filet', () => {
  it('is not published', async () => {
    const res = await page('/rules/net/jeu-au-filet');
    expect(res.status).toBe(404);
  });
});

// The rule pages the index links to, read from the rendered index so a page
// added to the IFPA rules files is covered without editing this list.
async function indexedRuleLinks(): Promise<Array<{ href: string; text: string }>> {
  const res = await page('/rules');
  return [...res.text.matchAll(/<a href="(\/rules\/[^"]+)" class="btn btn-outline card-link">([^<]+)<\/a>/g)]
    .map((m) => ({ href: m[1]!, text: m[2]! }));
}

describe('rule page titles and orientation', () => {
  it('titles every rule page as that game\'s rules, matching its index link', async () => {
    const links = await indexedRuleLinks();
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const res = await page(link.href);
      expect(res.status, link.href).toBe(200);
      const h1 = res.text.match(/<h1>([^<]+)<\/h1>/)?.[1];
      // A bare game name ("2-Square") reads as a page about the game, not its
      // rules; an index link naming something else than the page it opens
      // misleads the visitor about where the click lands.
      expect(h1, `${link.href} h1`).toMatch(/ Rules$/);
      expect(link.text, `${link.href} index link`).toBe(h1);
    }
  });

  it('opens every rule page with an orientation sentence under its title', async () => {
    for (const link of await indexedRuleLinks()) {
      const res = await page(link.href);
      // Without it the visitor lands on a title followed straight by rulebook
      // text, with nothing saying what the game is.
      expect(res.text, link.href).toMatch(/<p class="hero-subtitle">[^<]+<\/p>/);
    }
  });

  it('introduces every discipline group on the index', async () => {
    const res = await page('/rules');
    const groups = [...res.text.matchAll(/<section class="content-section" id="([^"]+)">([\s\S]*?)<\/section>/g)];
    expect(groups.length).toBeGreaterThan(0);
    for (const [, id, body] of groups) {
      // A bare heading over a link list says nothing about what the group covers.
      expect(body, id).toMatch(/<\/h2><\/div>\s*<p>[^<]+<\/p>/);
    }
  });

  it('anchors each index group on the discipline its rule links open under', async () => {
    const res = await page('/rules');
    const groups = [...res.text.matchAll(/<section class="content-section" id="([^"]*)">([\s\S]*?)<\/section>/g)];
    expect(groups.length).toBeGreaterThan(0);
    for (const [, id, body] of groups) {
      // A group anchor that drifts from the URL segment breaks a bookmarked
      // "/rules#net" style link even though every rule page still opens.
      const hrefs = [...body.matchAll(/<a href="(\/rules\/[^"]+)"/g)].map((m) => m[1]!);
      expect(hrefs.length, `group "${id}"`).toBeGreaterThan(0);
      for (const href of hrefs) expect(href, `group "${id}"`).toMatch(new RegExp(`^/rules/${id}/[^/]+$`));
    }
  });

  it('links the rules index to the equipment page', async () => {
    const res = await page('/rules');
    // Equipment is the rules' sibling; without this link a visitor reading the
    // rules has no path from them to what they need to play.
    expect(res.text).toMatch(/<a href="\/equipment" class="btn btn-outline card-link">[^<]+<\/a>/);
  });
});

describe('GET /rules/freestyle/footbag-freestyle', () => {
  it('returns 200 and renders verbatim Article V text', async () => {
    const res = await page('/rules/freestyle/footbag-freestyle');
    expect(res.status).toBe(200);
    expect(res.text).toContain('501. Interpretation');
    expect(res.text).toContain('504. Difficulty Analysis');
    expect(res.text).toContain('505. Choreographed Freestyle Routines');
    expect(res.text).toContain('506. Timed Technical Variety Competition');
    expect(res.text).toContain('507. Circle Contest');
    expect(res.text).toContain('508. Tournament Procedures');
  });

  it('renders the difficulty analysis terminology verbatim', async () => {
    const res = await page('/rules/freestyle/footbag-freestyle');
    expect(res.text).toContain('Dexterity Adds');
    expect(res.text).toContain('Add-to-Contact Ratio');
    expect(res.text).toContain('Tripless');
    expect(res.text).toContain('Guiltless');
  });

  it('shows the IFPA Article V authority line', async () => {
    const res = await page('/rules/freestyle/footbag-freestyle');
    expect(res.text).toMatch(/<p class="rules-meta">IFPA Article V<\/p>/);
  });
});

describe('GET /rules/general/general', () => {
  it('returns 200 and renders verbatim Article I text', async () => {
    const res = await page('/rules/general/general');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Maximum: 6.35cm (2.5 inches)');
    expect(res.text).toContain('A tournament director shall have the discretion to suspend or change one or more of the rules');
    expect(res.text).toMatch(/<p class="rules-meta">IFPA Article I<\/p>/);
  });

  it('carries the sections the other articles and tournament directors rely on', async () => {
    const res = await page('/rules/general/general');
    // The net, golf, freestyle and consecutive rules all send the reader to
    // the footbag specification for the legal size and weight; the suspension
    // section is what lets a director run a category the rules do not list.
    expect(res.text).toContain('id="107-01-footbag-specifications"');
    expect(res.text).toContain('href="#110-suspension-of-rules"');
  });
});

describe('GET /rules/consecutives/footbag-consecutive', () => {
  it('returns 200 and renders verbatim Article II text', async () => {
    const res = await page('/rules/consecutives/footbag-consecutive');
    expect(res.status).toBe(200);
    expect(res.text).toContain('No player is allowed more than 25 consecutive kicks before passing the footbag.');
    expect(res.text).toContain('The deduction for each non-alternating kick is 3 points.');
    expect(res.text).toMatch(/<p class="rules-meta">IFPA Article II<\/p>/);
  });
});

// The rulebook's figures, by the section each one belongs to. The key is the
// anchor of the nearest heading above the figure.
const RULEBOOK_FIGURES: Record<string, Array<[section: string, file: string]>> = {
  '/rules/consecutives/footbag-consecutive': [['208-glossary', 'figure-1']],
  '/rules/net/footbag-net': [
    ['302-01-court-dimensions', 'figure-2'],
    ['306-pool-format-round-robin-worksheet-examples', 'figure-3'],
    ['306-pool-format-round-robin-worksheet-examples', 'figure-4'],
    ['307-single-and-double-elimination-bracket-examples', 'figure-5'],
    ['307-single-and-double-elimination-bracket-examples', 'figure-6'],
    ['307-single-and-double-elimination-bracket-examples', 'figure-7'],
  ],
  '/rules/golf/footbag-golf': [['403-04-stance', 'figure-8']],
  '/rules/freestyle/footbag-freestyle': [
    ['505-02-formula-based-judging-system', 'figure-9'],
    ['505-04-ranked-component-judging-system', 'figure-10'],
    ['507-04-tournament-procedures', 'figure-11'],
    ['508-07-round-to-round-seeding', 'figure-12a'],
    ['508-07-round-to-round-seeding', 'figure-12b'],
  ],
};

describe('rulebook figures', () => {
  it('shows every figure in the section that refers to it, versioned, described and served', async () => {
    for (const [path, expected] of Object.entries(RULEBOOK_FIGURES)) {
      const main = mainOf((await page(path)).text);
      const found: Array<[string, string]> = [];
      let section = '';
      for (const m of main.matchAll(/<h[2-6] id="([^"]+)"|<img src="([^"]*)" alt="([^"]*)"([^>]*)>/g)) {
        if (m[1]) {
          section = m[1];
          continue;
        }
        // Without its version token a replaced figure is served stale; without
        // a description a screen-reader user is told nothing about it.
        const file = m[2]!.match(/^\/img\/rules\/([^/?]+)\.jpg\?v=[0-9a-f]+$/)?.[1];
        expect(file, `${path}: ${m[2]}`).toBeDefined();
        expect(m[3], `${path}: ${file}`).not.toBe('');
        // Without its size the text jumps as the figure loads, and a reader
        // sent to a rule below it is left in the wrong place.
        expect(m[4], `${path}: ${file}`).toMatch(/width="\d+" height="\d+"/);
        const image = await page(m[2]!);
        expect(image.status, m[2]).toBe(200);
        expect(image.headers['content-type'], m[2]).toMatch(/^image\/jpeg/);
        found.push([section, file!]);
      }
      // The rules send a director to these figures for brackets, seeding and
      // scorecards; a missing or misplaced one leaves the rule unusable.
      expect(found, path).toEqual(expected);
    }
  });

  it('shows the retired judging-sheets address as text, not as a dead link', async () => {
    const main = mainOf((await page('/rules/freestyle/footbag-freestyle')).text);
    const shown = main.replace(/&#58;/g, ':').replace(/&#46;/g, '.');
    expect(shown).toContain('http://www.footbag.org/reference/-/Freestyle_Judging_Sheets');
    expect(main).not.toMatch(/href="[^"]*Judging_Sheets/);
  });
});

describe('GET /rules group order and status', () => {
  it('lists the articles in rulebook order, then the unofficial rules', async () => {
    const res = await page('/rules');
    // A reader following "Article III" from another rule looks for it third.
    const order = [...res.text.matchAll(/<section class="content-section" id="([^"]+)">/g)].map((m) => m[1]);
    expect(order).toEqual(['general', 'consecutives', 'net', 'golf', 'freestyle', 'x-square']);
  });

  it('marks the X-Square group and its links unofficial, and no other group', async () => {
    const res = await page('/rules');
    const groups = [...res.text.matchAll(/<section class="content-section" id="([^"]+)">([\s\S]*?)<\/section>/g)];
    expect(groups.length).toBeGreaterThan(1);
    for (const [, id, body] of groups) {
      const heading = body!.match(/<h2>([^<]+)<\/h2>/)?.[1];
      const links = [...body!.matchAll(/card-link">([^<]+)<\/a>/g)].map((m) => m[1]);
      expect(links.length, id).toBeGreaterThan(0);
      // Unadopted rules shown as IFPA's own, or an adopted article disowned,
      // misleads anyone running an event.
      for (const text of [heading, ...links]) {
        if (id === 'x-square') expect(text, id).toMatch(/unofficial/i);
        else expect(text, id).not.toMatch(/unofficial/i);
      }
    }
  });
});

describe('GET /rules with every discipline', () => {
  it('lists every discipline group on the index', async () => {
    const res = await page('/rules');
    expect(res.text).toContain('X-Square');
    expect(res.text).toContain('Footbag Net');
    expect(res.text).toContain('Footbag Golf');
    expect(res.text).toContain('Freestyle');
    expect(res.text).toContain('/rules/net/footbag-net');
    expect(res.text).toContain('/rules/freestyle/footbag-freestyle');
  });
});

describe('GET /rules/:categorySlug/:ruleSlug 404 handling', () => {
  it('returns 404 for unknown discipline slug', async () => {
    const res = await page('/rules/unknown/2-square');
    expect(res.status).toBe(404);
  });

  it('returns 404 for unknown rule slug', async () => {
    const res = await page('/rules/x-square/no-such-rule');
    expect(res.status).toBe(404);
  });
});
