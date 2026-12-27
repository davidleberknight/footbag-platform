/**
 * Where a freestyle lookup could give a reader the wrong answer though every
 * page still opens: the search order when names collide, the address of the
 * tricks with no ADD used outside the view it belongs to, the operator list's way
 * to its tricks, a record kept as words rather than a number, and a name the
 * outside sources record that the dictionary also knows.
 *
 * Every expected value is worked out by hand from the rows seeded here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { decode } from '../fixtures/formBrowser';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import {
  createTestSessionJwt,
  insertFreestyleOperator,
  insertFreestyleRecord,
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
  insertMember,
} from '../fixtures/factories';
import { OBSERVATIONAL_UNIVERSE } from '../../src/content/freestyleObservationalUniverse';
import { EV_REVIEW_HELD_NAMES } from '../../src/content/freestyleEvReviewHold';

const { dbPath } = setTestEnv('7742');
const ADMIN = 'admin-lookups';
let createApp: Awaited<ReturnType<typeof importApp>>;

// ── Names the outside sources record ────────────────────────────────────────

type Recorded = (typeof OBSERVATIONAL_UNIVERSE)[number];
const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const asSlug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const shown = (r: Recorded): boolean => !EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase());
const taken = new Set<string>();
/** The first recorded name of a kind that no other case here uses. */
function pick(kind: (r: Recorded) => boolean): Recorded {
  const row = OBSERVATIONAL_UNIVERSE.find((r) =>
    shown(r) && /^[a-z][a-z -]{5,}$/i.test(r.name) && !taken.has(r.identityKey) && kind(r));
  if (!row) throw new Error('the committed list of outside names holds no such name');
  taken.add(row.identityKey);
  return row;
}
const oneSpelling = (r: Recorded): boolean => r.groupPrimary && plain(r.slug) === plain(r.name)
  && OBSERVATIONAL_UNIVERSE.filter((o) => o.identityKey === r.identityKey).length === 1;
const SETTLED = pick(oneSpelling);
const OWN_NAME = pick(oneSpelling);
const ON_TWO_TRICKS = pick(oneSpelling);
// Listed by the sources under a shortened form of its name, so the dictionary's
// whole name for it does not take it off the open list.
const ON_BOTH_LISTS = pick((r) => r.groupPrimary && r.publicSection === 'archive' && plain(r.slug) !== plain(r.name)
  && OBSERVATIONAL_UNIVERSE.filter((o) => o.name === r.name).length === 1);
// One move the sources record under two spellings.
const SPELLING = pick((r) => !r.groupPrimary && plain(r.slug) === plain(r.name) && OBSERVATIONAL_UNIVERSE.some((o) =>
  o.identityKey === r.identityKey && o.groupPrimary && shown(o) && plain(o.name) !== plain(r.name) && plain(o.slug) === plain(o.name)));
const FIRST_SPELLING = OBSERVATIONAL_UNIVERSE.find((o) => o.identityKey === SPELLING.identityKey && o.groupPrimary)!;

beforeAll(async () => {
  const db: BetterSqlite3.Database = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'lookups_admin', is_admin: 1 });
  seedStagedFamilies(db);
  let order = 0;
  const trick = (slug: string, canonical_name: string, o: Parameters<typeof insertFreestyleTrick>[1] = {}): void => {
    order += 1;
    insertFreestyleTrick(db, { slug, canonical_name, adds: '4', base_trick: 'whirl', trick_family: 'whirl', sort_order: order, ...o });
  };

  // Search. Every rival is ahead in dictionary order, so only the match itself
  // can put the right trick first.
  trick('zorq_against_whirl', 'zorq against whirl');
  trick('avezorq_whirl', 'avezorq whirl');
  trick('barzorq_whirl', 'barzorq whirl');
  trick('fury_whirl', 'fury whirl');
  insertFreestyleTrickAlias(db, 'zorq_quit', 'fury_whirl', 'zorq');
  trick('red_mist', 'zorq');
  trick('long_fog', 'long fog');
  insertFreestyleTrickAlias(db, 'zenith', 'long_fog', 'zenith');
  trick('zenith_whirl', 'zenith whirl', { sort_order: 1 });

  // Browse. One trick has no ADD, stored empty as a cleared field is.
  trick('whirl', 'whirl', { adds: '3', category: 'dex' });
  trick('unscored_whirl', 'unscored whirl', { adds: '' });
  insertFreestyleTrickModifier(db, { slug: 'pixie', modifier_type: 'set' });
  insertFreestyleTrickModifier(db, { slug: 'gyro' });
  insertFreestyleTrickModifier(db, { slug: 'ducking' });
  insertFreestyleTrickModifier(db, { slug: 'diving' });
  insertFreestyleTrickModifierLink(db, 'fury_whirl', 'pixie', 1);
  insertFreestyleTrickModifierLink(db, 'fury_whirl', 'gyro', 2);
  insertFreestyleTrickModifierLink(db, 'unscored_whirl', 'pixie', 1);
  insertFreestyleTrickModifierLink(db, 'unscored_whirl', 'gyro', 2);
  // Ducking is carried by a modifier's own row and Diving by a set's own row, and
  // by no trick. Gyro is carried by both of those rows and by two tricks.
  trick('body_row', 'body row', { adds: '1', trick_kind: 'modifier' });
  trick('launch_row', 'launch row', { adds: '1', trick_kind: 'operator' });
  insertFreestyleTrickModifierLink(db, 'body_row', 'ducking', 1);
  insertFreestyleTrickModifierLink(db, 'body_row', 'gyro', 2);
  insertFreestyleTrickModifierLink(db, 'launch_row', 'diving', 1);
  insertFreestyleTrickModifierLink(db, 'launch_row', 'gyro', 2);
  [['gyro', 'body-rotation'], ['ducking', 'head-body-passage'], ['diving', 'head-body-passage']].forEach(([slug, page_group], i) =>
    insertFreestyleOperator(db, { slug, page_group, page_order: i + 1 }));

  insertFreestyleRecord(db, { id: 'rec-number', display_name: 'Nora Number', trick_name: 'fury whirl', value_numeric: 12 });

  // The name archive.
  trick('host_whirl', 'host whirl');
  trick('other_host_whirl', 'other host whirl');
  insertFreestyleTrickAlias(db, asSlug(SETTLED.name), 'host_whirl', SETTLED.name);
  trick(asSlug(OWN_NAME.name), OWN_NAME.name);
  insertFreestyleTrickAlias(db, 'zz_own_name', 'host_whirl', OWN_NAME.name);
  insertFreestyleTrickAlias(db, asSlug(ON_TWO_TRICKS.name), 'host_whirl', ON_TWO_TRICKS.name);
  insertFreestyleTrickAlias(db, 'zz_second_trick', 'other_host_whirl', ON_TWO_TRICKS.name);
  insertFreestyleTrickAlias(db, asSlug(ON_BOTH_LISTS.name), 'host_whirl', ON_BOTH_LISTS.name);
  for (const r of [FIRST_SPELLING, SPELLING]) insertFreestyleTrickAlias(db, asSlug(r.name), 'host_whirl', r.name);
  db.close();
  createApp = await importApp();
});
afterAll(() => cleanupTestDb(dbPath));

async function mainOf(address: string): Promise<string> {
  const res = await request(createApp()).get(address);
  expect(res.status, address).toBe(200);
  return res.text.slice(res.text.indexOf('<main'), res.text.indexOf('</main>'));
}
const hrefsIn = (html: string): string[] => [...html.matchAll(/\bhref="([^"]*)"/g)].map((m) => decode(m[1]));
const rowSlugs = (html: string): string[] => [...html.matchAll(/data-trick-slug="([^"]+)"/g)].map((m) => m[1]);

describe('the search order when names collide', () => {
  /** The tricks a search lists, in order, on the page and in the suggestions. */
  async function found(q: string): Promise<{ page: string[]; suggested: string[] }> {
    const results = [...(await mainOf(`/freestyle/search?q=${q}`)).matchAll(/<div class="search-box-result">([\s\S]*?)<\/div>/g)];
    const res = await request(createApp()).get('/freestyle/search/suggest').query({ q });
    return {
      page: results.map((m) => hrefsIn(m[1])[0]).filter((h) => h.startsWith('/freestyle/tricks/')).map((h) => h.split('/').pop()!),
      suggested: (res.body as { type: string; slug?: string }[]).filter((s) => s.type === 'trick').map((s) => s.slug!),
    };
  }

  // Defects caught: a reader who types a trick's whole name finds it buried under
  // tricks whose names merely contain it, because its address is spelled another
  // way; or finds first a trick that only goes by that name now and then.
  it('puts the trick of that name first, then the trick also called that, then the rest', async () => {
    const { page, suggested } = await found('zorq');
    for (const list of [page, suggested]) {
      // ordering-is-the-contract: the first result is the one a reader opens.
      expect(list.slice(0, 2)).toEqual(['red_mist', 'fury_whirl']);
      expect(list.slice(2).sort()).toEqual(['avezorq_whirl', 'barzorq_whirl', 'zorq_against_whirl']);
    }
  });

  // Defect caught: a trick whose other name is exactly what was typed sits below
  // one that only has the word in its name.
  it('puts a trick also called exactly that above a longer name holding the word', async () => {
    const { page, suggested } = await found('zenith');
    // ordering-is-the-contract: as above.
    expect(page).toEqual(['long_fog', 'zenith_whirl']);
    expect(suggested).toEqual(['long_fog', 'zenith_whirl']);
  });
});

describe('the tricks with no ADD', () => {
  // Defect caught: a link carrying the no-ADD choice into another view hides that
  // view's scored tricks, or shows a different page than the view's own address.
  it('are their own level in the ADD view, and the same choice changes no other view', async () => {
    const level = await mainOf('/freestyle/tricks?view=add&add=none');
    expect(rowSlugs(level)).toEqual(['unscored_whirl']);

    const views: [string, string[]][] = [
      ['/freestyle/tricks?view=set&set=pixie', ['fury_whirl', 'unscored_whirl']],
      ['/freestyle/tricks?view=modifier&modifier=gyro', ['fury_whirl', 'unscored_whirl']],
      ['/freestyle/tricks?view=family&family=whirl', ['whirl', 'fury_whirl', 'unscored_whirl']],
      ['/freestyle/tricks?family=whirl', []],
      ['/freestyle/tricks?view=add&family=whirl', []],
      ['/freestyle/tricks?q=', []],
    ];
    for (const [address, tricks] of views) {
      const [plainView, withChoice] = [await mainOf(address), await mainOf(`${address}&add=none`)];
      expect(rowSlugs(withChoice), address).toEqual(expect.arrayContaining(tricks));
      expect(withChoice, address).toBe(plainView);
    }
  });
});

describe('the operators page', () => {
  const browseOf = async (slug: string): Promise<string> => {
    const entry = (await mainOf('/freestyle/operators')).split(`id="operator-${slug}"`)[1].split('</article>')[0];
    return hrefsIn(entry).filter((h) => h.startsWith('/freestyle/tricks') || h.startsWith('/freestyle/search'))[0];
  };

  // Defects caught: an operator only a set or another modifier carries offers a
  // list of tricks that is not there, and an operator's list or count takes those
  // rows for tricks.
  it('counts and lists only tricks, never a set\'s or a modifier\'s own row', async () => {
    const list = await mainOf(await browseOf('gyro'));
    expect(rowSlugs(list).sort()).toEqual(['fury_whirl', 'unscored_whirl']);
    expect(list.match(/<section class="content-section trick-modifier-group"[\s\S]*?section-count">(\d+)</)?.[1]).toBe('2');

    for (const slug of ['ducking', 'diving']) {
      const way = await browseOf(slug);
      expect(way, `${slug} has no tricks to browse`).not.toContain('view=modifier');
      await mainOf(way);
    }

    const numbers = await mainOf('/freestyle/by-the-numbers');
    const bars = [...numbers.matchAll(/by-numbers-bar-label">([^<]+)<[\s\S]*?by-numbers-bar-count">(\d+)</g)].map((m) => [m[1], m[2]]);
    expect(bars.filter(([label]) => ['Gyro', 'Ducking', 'Diving'].includes(label))).toEqual([['Gyro', '2']]);
  });
});

describe('a record kept as words', () => {
  const save = async (o: Record<string, string>): Promise<void> => {
    const res = await request(createApp()).post('/admin/freestyle/records')
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`).type('form').send({
        recordType: 'trick_consecutive', personId: '', displayName: '', trickName: '', sortName: '', addsCount: '', valueNumeric: '',
        valueText: '', achievedDate: '2024-01-01', datePrecision: 'day', source: 'passback', confidence: 'probable', videoUrl: '',
        videoTimecode: '', notes: '', curatorReviewNote: '', supersededBy: '', ...o,
      });
    expect(res.status).toBe(303);
  };
  const describedAs = async (address: string): Promise<string> =>
    decode((await request(createApp()).get(address)).text.match(/<meta name="description" content="([^"]*)"/)![1]);

  // Defects caught: words shown to a searcher as a number of kicks, and an
  // unmeasured record set above a counted one as if it were the best.
  it('is quoted as written, and follows the counted records', async () => {
    await save({ displayName: 'Wanda Words', trickName: 'fury whirl', valueText: 'forty or more' });
    await save({ displayName: 'Wanda Words', trickName: 'avezorq whirl', valueText: 'forty or more' });

    const both = await mainOf('/freestyle/tricks/fury_whirl');
    const counts = [...both.matchAll(/<td class="col-num">([^<]*)<\/td>/g)].map((m) => m[1]);
    // ordering-is-the-contract: the best counted mark leads the trick's records.
    expect(counts).toEqual(['12', 'forty or more']);
    expect(await describedAs('/freestyle/tricks/fury_whirl')).toContain('12 kicks');

    const wordsOnly = await describedAs('/freestyle/tricks/avezorq_whirl');
    expect(wordsOnly).toContain('forty or more');
    expect(wordsOnly).not.toContain('kicks');
  });
});

describe('the name archive beside the dictionary\'s own names', () => {
  /** The archive's entries for one exact name. */
  async function entries(name: string): Promise<{ outcome: string; tricks: string[] }[]> {
    const page = await mainOf(`/freestyle/emerging-vocabulary?q=${encodeURIComponent(name)}`);
    return [...page.matchAll(/<li data-archive-name data-outcome="([^"]+)">([\s\S]*?)<\/li>/g)]
      .filter((m) => decode(m[2].split('<')[0]).trim() === name)
      .map((m) => ({ outcome: m[1], tricks: hrefsIn(m[2]).filter((h) => h.startsWith('/freestyle/tricks/')) }));
  }
  const settledAs = (slug: string) => ({ outcome: 'represented', tricks: [`/freestyle/tricks/${slug}`] });

  it('says once that a settled name is another name for its trick', async () => {
    expect(await entries(SETTLED.name)).toEqual([settledAs('host_whirl')]);
  });

  // Defect caught: a reader looking up a trick by its own name is told it is only
  // another name for a different trick.
  it('never calls a trick\'s own name another name for a different trick', async () => {
    expect((await entries(OWN_NAME.name)).flatMap((e) => e.tricks)).not.toContain('/freestyle/tricks/host_whirl');
  });

  // Defect caught: a name two tricks share is settled on whichever came first.
  it('settles a name shown on two tricks on neither', async () => {
    expect((await entries(ON_TWO_TRICKS.name)).flatMap((e) => e.tricks)).toEqual([]);
  });

  // Defect caught: one name listed twice, with an outcome from each list.
  it('gives a name one entry though the sources and the dictionary both list it', async () => {
    expect(await entries(ON_BOTH_LISTS.name)).toHaveLength(1);
  });

  // Defect caught: one move the sources spell two ways fills two entries.
  it('gives one move one entry though the sources spell it two ways', async () => {
    expect(await entries(FIRST_SPELLING.name)).toEqual([settledAs('host_whirl')]);
    expect(await entries(SPELLING.name)).toEqual([]);
  });
});
