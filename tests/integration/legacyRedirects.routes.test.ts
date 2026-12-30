/**
 * An old footbag.org address answers a permanent redirect to the public page
 * carrying the same content where one is known, otherwise to the landing page of
 * the section that replaced it. Where no section did, and for every old member
 * page, it answers the standard not-found page.
 *
 * The expected pairs below are written by hand, from the verified citation list
 * and the old site's own address shapes, not read from the redirect table, so a
 * row dropped, mistyped or pointed at the wrong page fails here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertTag, insertEvent, insertClub, insertNewsItem } from '../fixtures/factories';
import { loadServedRoutes, fillParams } from '../fixtures/routeTable';

const { dbPath } = setTestEnv('4931');

let createApp: Awaited<ReturnType<typeof importApp>>;

const EXPECTED: ReadonlyArray<readonly [string, string]> = [
  ['/movelist', '/freestyle/tricks'],
  ['/freestyle/index.html', '/freestyle/tricks?view=add'],
  ['/rules/chapter/100', '/rules/general/general'],
  ['/rules/chapter/200', '/rules/consecutives/footbag-consecutive'],
  ['/rules/chapter/300', '/rules/net/footbag-net'],
  ['/rules/chapter/400', '/rules/golf/footbag-golf'],
  ['/rules/chapter/500', '/rules/freestyle/footbag-freestyle'],
  ['/reference/-/Footbag_Net_Rules', '/rules/net/footbag-net'],
  ['/faq/show/941272106', '/hof'],
  ['/faq/show/941275559', '/freestyle/competition#competition-formats'],
  ['/faq/show/941274599', '/consecutives'],
  ['/freestyle/5-minute-notation.html', '/freestyle/concepts#jobs-notation'],
  ['/events/show/1741024635', '/events/event_2025_worlds_france'],
  ['/events/show/1226679678', '/events/event_2009_worlds_germany'],
  ['/events/show/1646387871', '/events/event_2022_worlds_poland'],
  ['/events/show/1646855336', '/events/event_2022_22nd_annual_ifpa_european_footbag_championships'],
  ['/events/show/1668541701', '/events/event_2022_xxii_polish_footbag_championships_warsaw'],
  ['/events/show/1624971880', '/events/event_2021_21st_ifpa_european_footbag_net_championships'],
  ['/events/show/1600984774', '/events/event_2020_xx_polish_footbag_championships_warsaw'],
  ['/worlds2003/results.html', '/events/event_2003_worlds_czech_republic'],
  ['/worlds96/results.html', '/events/event_1996_worlds_canada'],
  ['/worlds2011', '/events/event_2011_worlds_finland'],
  ['/worlds2015', '/events/event_2015_worlds_denmark'],
  ['/events/show/1265745512', '/events/event_2010_worlds_united_states'],
  ['/events/show/1706036811', '/events/event_2024_worlds_canada'],
  ['/events/show/1776258399', '/events/event_2026_26th_ifpa_european_footbag_championships'],
  ['/events/show/1774365796', '/events/event_2026_44th_annual_east_coast_footbag_championships'],
  ['/events/show/1043096425', '/events/event_1985_east_coast_championships_3rd_annual'],
  ['/worlds97/hall-of-fame.html', '/hof'],
  ['/groups/list/hof', '/hof'],
  ['/groups/list/85', '/hof'],
  ['/clubs/show/nyfa', '/clubs/club_usa_new_york'],
  ['/clubs/show/1230848919', '/clubs/club_canada_montreal_aki_quebec'],
  ['/clubs/index', '/clubs'],
  ['/footbags', '/equipment'],
  ['/footbags/patterns', '/equipment/patterns'],
  ['/net.html', '/net'],
  ['/ifpa.html', '/ifpa'],
  ['/events.html', '/events'],
  ['/equipment.html', '/equipment'],
];

/** Old event pages with a known event here, none of them on the cited list. */
const EXACT_EVENTS: ReadonlyArray<readonly [string, string]> = [
  ['/events/show/1417735560', '/events/event_2015_worlds_denmark'],
  ['/events/show/1471686537', '/events/event_2017_worlds_united_states'],
  ['/events/show/1768955907', '/events/event_2026_worlds_japan'],
  ['/events/show/857875468', '/events/event_1997_u_s_open_footbag_net_championships'],
];

/** One old address of each shape the section redirects answer. */
const SECTIONS: ReadonlyArray<readonly [string, string]> = [
  ['/events/show/1', '/events'],
  ['/events/show/1417735560/extra', '/events'],
  ['/events/list', '/events'],
  ['/events/past', '/events'],
  ['/events/past_year_1999', '/events'],
  ['/events/results_year_2015', '/events'],
  ['/events/vcal/1417735560', '/events'],
  ['/registration/regsummary/1768955907', '/events'],
  ['/calendar/show/12', '/events'],
  ['/worlds2012/tournament', '/events'],
  ['/worlds2017', '/events'],
  ['/worlds95/results', '/events'],
  ['/clubs/show/1500439365', '/clubs'],
  ['/clubs/list', '/clubs'],
  ['/clubs/ClubID_1500439365/showmembers', '/clubs'],
  ['/clubs/country_New_Zealand', '/clubs'],
  ['/clublist/old.html', '/clubs'],
  ['/rules/chapter/600', '/rules'],
  ['/newmoves/showmove/12', '/freestyle/tricks'],
  ['/moves/list', '/freestyle/tricks'],
  ['/gallery/showset/canvas', '/media'],
  ['/gallery', '/media'],
  ['/news/list_2026', '/news'],
  ['/news/list', '/news'],
  ['/groups/list/1', '/ifpa'],
  ['/footbags/mattel.html', '/equipment'],
];

const SOURCES = new Set(EXPECTED.map(([from]) => from.toLowerCase()));

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const eventTag = insertTag(db, { tag_normalized: '#event_2025_worlds_france', tag_display: '#event_2025_worlds_france' });
  insertEvent(db, { hashtag_tag_id: eventTag, title: 'World Footbag Championships 2025', start_date: '2025-07-28', status: 'completed', registration_status: 'closed' });
  const clubTag = insertTag(db, { standard_type: 'club', tag_normalized: '#club_usa_new_york', tag_display: '#club_usa_new_york' });
  insertClub(db, { hashtag_tag_id: clubTag, name: 'New York Footbag Association', status: 'active' });
  insertNewsItem(db, { title: 'Swiss Jam', published_at: '2025-12-19T00:00:00.000Z' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('cited old footbag.org addresses', () => {
  it('each answers a permanent redirect to the page carrying its content', async () => {
    // A wrong or missing row sends a reader arriving from Wikipedia or a club
    // site to the not-found page, or to the wrong page.
    const app = createApp();
    const wrong: string[] = [];
    for (const [from, to] of EXPECTED) {
      const res = await request(app).get(from);
      if (res.status !== 301 || res.headers.location !== to) {
        wrong.push(`${from} -> ${res.status} ${String(res.headers.location)} (expected 301 ${to})`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('matches regardless of query string, trailing slash, letter case or HEAD', async () => {
    // Outside pages cite with tracking parameters, a trailing slash or other
    // casing; any of those missing the table would show the not-found page.
    const app = createApp();
    const variants = [
      request(app).get('/movelist?utm_source=wikipedia'),
      request(app).get('/movelist/'),
      request(app).get('/MOVELIST'),
      request(app).get('/reference/-/footbag_net_rules'),
      request(app).head('/movelist'),
    ];
    const results = await Promise.all(variants);
    const seen = results.map((r) => `${r.status} ${String(r.headers.location)}`);
    expect(seen).toEqual([
      '301 /freestyle/tricks',
      '301 /freestyle/tricks',
      '301 /freestyle/tricks',
      '301 /rules/net/footbag-net',
      '301 /freestyle/tricks',
    ]);
  });

  it('an old event page lands on that same event', async () => {
    // Someone following a link to one event's results would otherwise have to
    // find that event again among all of them.
    const app = createApp();
    const seen: string[] = [];
    for (const [from] of EXACT_EVENTS) {
      const res = await request(app).get(from);
      seen.push(`${from} ${res.status} ${String(res.headers.location)}`);
    }
    expect(seen).toEqual(EXACT_EVENTS.map(([from, to]) => `${from} 301 ${to}`));
  });

  it('an old address with no exact match lands on the section that replaced it', async () => {
    // A family missing its rule leaves its readers at the not-found page.
    const app = createApp();
    const seen: string[] = [];
    for (const [from] of SECTIONS) {
      const res = await request(app).get(from);
      seen.push(`${from} ${res.status} ${String(res.headers.location)}`);
    }
    expect(seen).toEqual(SECTIONS.map(([from, to]) => `${from} 301 ${to}`));
  });

  it('an address no section replaced, and a mistyped new address, answer the not-found page', async () => {
    // A rule drawn too wide would send a reader somewhere unrelated, or hide a
    // broken link on this site. The redirecting neighbour proves the rules are
    // live, so the 404s are not an empty table.
    const app = createApp();
    const listed = await request(app).get('/events/show/1226679678');
    expect(listed.status).toBe(301);
    const unlisted = [
      '/faq/show/941276901',
      '/movelist/extra',
      '/reference/-/Footbag_Net',
      '/links/list',
      '/rules/net/typo',
      '/events/event_1999_no_such_event',
      '/clubs/club_no_such_club',
      '/news/2001_01_01_no_such_item',
    ];
    const statuses = await Promise.all(unlisted.map((p) => request(app).get(p).then((r) => `${p} ${r.status}`)));
    expect(statuses).toEqual(unlisted.map((p) => `${p} 404`));
  });

  it('every old member page answers the same not-found page', async () => {
    // Any difference between two old member ids would tell a stranger which of
    // them has an account here.
    const app = createApp();
    const answers = await Promise.all(['1', '11985', 'nobody'].map((id) => request(app).get(`/members/profile/${id}`)));
    expect(answers.map((r) => r.status)).toEqual([404, 404, 404]);
    expect(answers.map((r) => r.headers.location)).toEqual([undefined, undefined, undefined]);
  });

  it('pages that share an opening with an old address still render', async () => {
    // A section rule that captured these would make the live page unreachable.
    const app = createApp();
    const live = [
      '/events/event_2025_worlds_france', '/events/year/2025', '/clubs/club_usa_new_york',
      '/news/2025_12_19_swiss_jam', '/news/year/2025', '/media/curated-galleries', '/rules/net/footbag-net',
    ];
    const statuses = await Promise.all(live.map((p) => request(app).get(p).then((r) => `${p} ${r.status}`)));
    expect(statuses).toEqual(live.map((p) => `${p} 200`));
  });

  it('a redirect lands on a page that renders', async () => {
    // A target naming a page that does not exist turns a working citation into
    // a dead end one hop later.
    const app = createApp();
    const targets = [
      '/freestyle/tricks', '/freestyle/tricks?view=add', '/consecutives',
      '/rules', '/rules/net/footbag-net', '/rules/golf/footbag-golf', '/rules/freestyle/footbag-freestyle',
      '/hof', '/freestyle/competition', '/freestyle/concepts',
      '/events/event_2025_worlds_france', '/clubs/club_usa_new_york',
      '/clubs', '/equipment', '/events', '/media', '/news', '/ifpa', '/net',
    ];
    const statuses = await Promise.all(targets.map((t) => request(app).get(t).then((r) => `${t} ${r.status}`)));
    expect(statuses).toEqual(targets.map((t) => `${t} 200`));
  });
});

describe('old and new addresses never collide', () => {
  it('the redirect route answers every listed address before any other route', async () => {
    // Registered after a parameter route, /rules/chapter/400 would be captured
    // as a rule page and /clubs/... as a club key, and the redirect would never run.
    const served = (await loadServedRoutes()).filter((r) => r.method === 'GET');
    const late: string[] = [];
    for (const [from] of EXPECTED) {
      const first = served.find((r) => r.matches(from));
      if (!first || !first.path.split('|').includes(from.toLowerCase())) late.push(`${from} first served by ${first?.path}`);
    }
    expect(late).toEqual([]);
  });

  it('no section rule captures a page of this site', async () => {
    // The section rules are tried first, so one that matched a live route's
    // address, a route added later included, would hide that page.
    const served = (await loadServedRoutes()).filter((r) => r.method === 'GET');
    const rules = served.filter((r) => r.path.includes('*') && r.path.includes('|'));
    expect(rules).toHaveLength(1);
    expect(rules[0].matches('/clubs/show/1500439365')).toBe(true);
    const live = served.filter((r) => !r.path.includes('|')).map((r) => fillParams(r.path));
    const keyed = ['/events/event_2025_x', '/clubs/club_usa_x', '/news/2025_12_19_x', '/media/gallery_x'];
    expect([...live, ...keyed].filter((p) => rules[0].matches(p))).toEqual([]);
  });

  it('no listed address is also a page of this site', async () => {
    // A listed address equal to a real page's address would hide that page
    // behind a redirect.
    const all = (await loadServedRoutes()).filter((r) => r.method === 'GET');
    const registered = all.filter((r) => r.path.includes('|') && !r.path.includes('*')).flatMap((r) => r.path.split('|'));
    expect(registered.length).toBeGreaterThan(0);
    const literal = all.filter((r) => !r.path.includes('|') && !r.path.includes(':') && !r.path.includes('*'));
    const clashes = literal.filter((r) => registered.some((from) => r.matches(from))).map((r) => r.path);
    expect(clashes).toEqual([]);
    // Positive control: the same check does find a literal page by its own address.
    expect(literal.some((r) => r.matches('/consecutives'))).toBe(true);
  });

  it('the registered list is exactly the verified list, with no target among its sources', async () => {
    // An extra row would redirect an address nobody verified; a target that is
    // also a source would make a redirect chain.
    const served = (await loadServedRoutes()).filter((r) => r.method === 'GET' && r.path.includes('|') && !r.path.includes('*'));
    expect(served).toHaveLength(1);
    const registered = new Set(served[0].path.split('|'));
    expect([...registered].sort()).toEqual([...SOURCES].sort());
    const chained = EXPECTED.filter(([, to]) => registered.has(to.split(/[?#]/)[0].toLowerCase()));
    expect(chained).toEqual([]);
  });
});
