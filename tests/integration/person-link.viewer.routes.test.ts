/**
 * Where a person's name leads, on every public page that names players, and for
 * every kind of viewer.
 *
 * The contract: a name leads to the person's profile when the viewer can open
 * it, otherwise to their history page when the viewer can open that, otherwise
 * it is plain text: a record that is not canonical has a page for members only. A
 * member can open any finished, live member's profile. A visitor, and someone
 * still signing up, can open only an honoree's (Hall of Fame or Big Add Posse),
 * which stays published after the honoree deletes their account or it is
 * erased. The history page of a claimed record follows the same rule, by a
 * temporary redirect. A media item's player credit and uploader follow it for
 * an honoree; an ordinary member's name there leads a visitor as it always has.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  attachMediaTag,
  createTestSessionJwt,
  insertConsecutiveKicksRecord,
  insertDiscipline,
  insertErasureLog,
  insertEvent,
  insertFreestyleRecord,
  insertFreestyleTrick,
  insertGalleryCriterionTag,
  insertHistoricalPerson,
  insertMediaItem,
  insertMember,
  insertMemberGallery,
  insertNewsItem,
  insertResultEntry,
  insertResultParticipant,
  insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7751');

let createApp: Awaited<ReturnType<typeof importApp>>;

interface Person { name: string; member?: string; person?: string }
const ORLA: Person = { name: 'Orla Ordinary', member: 'pl-orla', person: 'hp-pl-orla' };
const HANA: Person = { name: 'Hana Honoree', member: 'pl-hana', person: 'hp-pl-hana' };
const DELL: Person = { name: 'Dell Departed', member: 'pl-dell', person: 'hp-pl-dell' };
const ERIN: Person = { name: 'Erin Erased', member: 'pl-erin', person: 'hp-pl-erin' };
const UNA: Person = { name: 'Una Unclaimed', person: 'hp-pl-una' };
// Credited by account alone: no competition record, so no public page.
const ACCY: Person = { name: 'Accy Accountonly', member: 'pl-accy' };
// Credited by a record that is not canonical, whose page only a member can open.
const NOEL: Person = { name: 'Noel Noncanonical', person: 'hp-pl-noel' };
const EVERYONE = [ORLA, HANA, DELL, ERIN, UNA, ACCY, NOEL];

const slugOf = (p: Person): string => String(p.member).replace(/-/g, '_');
const profile = (p: Person): string => `/members/${slugOf(p)}`;
const history = (p: Person): string => `/history/${p.person}`;

type Viewer = 'visitor' | 'onboarding' | 'member';
const VIEWERS: Viewer[] = ['visitor', 'onboarding', 'member'];
const VIEWER_ID: Record<Viewer, string | null> = { visitor: null, onboarding: 'pl-pending', member: 'pl-viewer' };

/** Where each name must lead, written from the rule; null is plain text. */
const LEADS_TO: Record<Viewer, Map<Person, string | null>> = {
  visitor: new Map([
    [ORLA, '/history/hp-pl-orla'], [HANA, '/members/pl_hana'], [DELL, '/members/pl_dell'],
    [ERIN, '/members/pl_erin'], [UNA, '/history/hp-pl-una'], [ACCY, null], [NOEL, null],
  ]),
  onboarding: new Map([
    [ORLA, '/history/hp-pl-orla'], [HANA, '/members/pl_hana'], [DELL, '/members/pl_dell'],
    [ERIN, '/members/pl_erin'], [UNA, '/history/hp-pl-una'], [ACCY, null], [NOEL, null],
  ]),
  member: new Map([
    [ORLA, '/members/pl_orla'], [HANA, '/members/pl_hana'], [DELL, '/members/pl_dell'],
    [ERIN, '/members/pl_erin'], [UNA, '/history/hp-pl-una'], [ACCY, '/members/pl_accy'],
    [NOEL, '/history/hp-pl-noel'],
  ]),
};

const EVENT_KEY = 'event_1990_person_link_worlds';

function get(viewer: Viewer, path: string) {
  const req = request(createApp()).get(path);
  const id = VIEWER_ID[viewer];
  return id === null ? req : req.set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: 'pl-viewer', slug: 'pl_viewer', display_name: 'Vera Viewer' });
  insertMember(db, { id: 'pl-pending', slug: 'pl_pending', display_name: 'Penny Pending', onboarding: 'none' });

  for (const p of EVERYONE) {
    if (!p.person) continue;
    const honored = p === HANA || p === ERIN;
    insertHistoricalPerson(db, {
      person_id: p.person, person_name: p.name, country: 'Finland',
      hof_member: honored ? 1 : 0, bap_member: p === DELL ? 1 : 0,
      source_scope: p === NOEL ? 'UNRESOLVED_STUB' : 'CANONICAL',
    });
  }
  insertHistoricalPerson(db, { person_id: 'hp-pl-control', person_name: 'Connie Control', hof_member: 1 });
  insertMember(db, { id: ORLA.member, slug: slugOf(ORLA), display_name: ORLA.name, historical_person_id: ORLA.person });
  insertMember(db, { id: HANA.member, slug: slugOf(HANA), display_name: HANA.name, historical_person_id: HANA.person, is_hof: 1 });
  insertMember(db, { id: DELL.member, slug: slugOf(DELL), display_name: DELL.name, historical_person_id: DELL.person, is_bap: 1 });
  insertMember(db, {
    id: ERIN.member, slug: slugOf(ERIN), display_name: ERIN.name, historical_person_id: ERIN.person, is_hof: 1,
    deleted_at: '2025-05-01T00:00:00.000Z', personal_data_purged_at: '2025-08-01T00:00:00.000Z',
  });
  insertErasureLog(db, String(ERIN.member));
  insertMember(db, { id: ACCY.member, slug: slugOf(ACCY), display_name: ACCY.name });

  const credit = (entry: string, p: Person, order: number): void => {
    insertResultParticipant(db, entry, p.name, {
      participant_order: order, member_id: p.member ?? null, historical_person_id: p.person ?? null,
    });
  };
  const tag = insertTag(db, { tag_normalized: `#${EVENT_KEY}`, tag_display: `#${EVENT_KEY}` });
  const worlds = insertEvent(db, {
    hashtag_tag_id: tag, title: '1990 World Footbag Championships', status: 'completed',
    start_date: '1990-08-01', end_date: '1990-08-05',
  });
  const later = insertEvent(db, { title: '1991 Open', status: 'completed', start_date: '1991-08-01', end_date: '1991-08-02' });
  EVERYONE.forEach((p, i) => {
    const d = insertDiscipline(db, worlds, { name: `Open Singles Routines ${i}`, team_type: 'singles', discipline_category: 'freestyle' });
    credit(insertResultEntry(db, worlds, null, d, { placement: 1 }), p, 1);
  });
  // Each pair competes twice, which is what ranks it.
  const pairs: Array<[Person, Person]> = [[HANA, ORLA], [UNA, ORLA], [UNA, DELL], [UNA, ERIN], [UNA, ACCY], [UNA, NOEL], [HANA, NOEL]];
  for (const eventId of [worlds, later]) {
    pairs.forEach((pair, i) => {
      const d = insertDiscipline(db, eventId, { name: `Open Doubles Routines ${i}`, team_type: 'doubles', discipline_category: 'freestyle' });
      const entry = insertResultEntry(db, eventId, null, d, { placement: 1 });
      credit(entry, pair[0], 1);
      credit(entry, pair[1], 2);
    });
  }

  for (const p of [ORLA, HANA, DELL, ERIN, UNA]) {
    insertFreestyleRecord(db, { person_id: p.person, display_name: p.name, trick_name: 'Linkcheck Whirl', confidence: 'verified' });
    insertConsecutiveKicksRecord(db, { player_1: p.name, discipline: `Singles ${p.name}` });
  }
  insertFreestyleRecord(db, { person_id: NOEL.person, display_name: NOEL.name, trick_name: 'Linkcheck Whirl', confidence: 'verified' });
  insertConsecutiveKicksRecord(db, { player_1: NOEL.name, discipline: `Singles ${NOEL.name}` });
  // One more each, so these two tie as the players holding the most records.
  for (const p of [ORLA, HANA]) {
    insertFreestyleRecord(db, { person_id: p.person, display_name: p.name, trick_name: 'Linkcheck Torque', confidence: 'verified' });
  }
  insertFreestyleTrick(db, { slug: 'linkcheck_whirl', canonical_name: 'linkcheck whirl' });

  // One item each uploaded by the honoree and by the ordinary member, crediting
  // members by their own slug and records by name, in a gallery of its owner's
  // uploads; and one blog post each.
  for (const owner of [HANA, ORLA]) {
    const byTag = insertTag(db, { tag_normalized: `#by_${slugOf(owner)}`, tag_display: `#by_${slugOf(owner)}` });
    const item = insertMediaItem(db, { id: `media-${owner.member}`, uploader_member_id: owner.member! });
    attachMediaTag(db, item, byTag);
    const gallery = insertMemberGallery(db, {
      id: `gallery_${slugOf(owner)}`, owner_member_id: owner.member!, created_by: owner.member!, name: `Pictures ${slugOf(owner)}`,
    });
    insertGalleryCriterionTag(db, gallery, byTag);
    insertNewsItem(db, {
      news_type: 'blog_post', published_at: '2020-03-01T09:00:00.000Z', title: `Post ${slugOf(owner)}`,
      author_member_id: owner.member!,
    });
  }
  for (const credited of [`#player_${slugOf(HANA)}`, `#player_${slugOf(ORLA)}`, '#player_dell_departed']) {
    attachMediaTag(db, `media-${HANA.member}`, insertTag(db, { tag_normalized: credited, tag_display: credited }));
  }
  db.close();
  createApp = await importApp();

  // Dell deletes the account through the page a member uses.
  const gone = await request(createApp()).post(`${profile(DELL)}/delete`)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: String(DELL.member) })}`)
    .type('form').send({ confirmed: '1' });
  const check = new BetterSqlite3(dbPath, { readonly: true });
  const row = check.prepare('SELECT deleted_at FROM members WHERE id = ?').get(DELL.member) as { deleted_at: string | null };
  check.close();
  if (!row.deleted_at) throw new Error(`the honoree's account was not deleted: ${gone.status}`);
});

afterAll(() => cleanupTestDb(dbPath));

/** Every address a person's name links to on a page. */
function linksOf(html: string, p: Person): string[] {
  const hrefs = [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)]
    .filter((m) => m[2]!.trim() === p.name)
    .map((m) => m[1]!);
  return [...new Set(hrefs)];
}

/** An address as the page prints it: `=` is escaped inside an attribute. */
function asHref(path: string): string {
  return path.replace(/=/g, '&#x3D;');
}

/** Each public page that names players, and the people it names. */
const PAGES: Array<{ page: string; path: string; names: Person[] }> = [
  { page: 'an event\'s results', path: `/events/${EVENT_KEY}`, names: EVERYONE },
  { page: 'the freestyle records', path: '/freestyle/records', names: [ORLA, HANA, DELL, ERIN, UNA, NOEL] },
  { page: 'a trick\'s own records', path: '/freestyle/tricks/linkcheck_whirl', names: [ORLA, HANA, DELL, ERIN, UNA, NOEL] },
  { page: 'the freestyle world titles', path: '/freestyle/competition', names: EVERYONE },
  { page: 'the freestyle partnerships', path: '/freestyle/partnerships', names: EVERYONE },
  { page: 'the consecutives records', path: '/consecutives', names: [ORLA, HANA, DELL, ERIN, UNA, NOEL] },
  { page: 'a history page\'s teammates', path: '/history/hp-pl-una', names: [ORLA, DELL, ERIN, ACCY, NOEL] },
  { page: 'an honoree\'s results', path: '/members/pl_hana', names: [ORLA, NOEL] },
];

describe('a player\'s name on a public page', () => {
  // Defect caught: a visitor following a player's name meets the sign-in form
  // instead of the public record, the page tells anyone who has an account, or
  // an honoree who left loses the way to their public page.
  it.each(PAGES)('on $page, leads where the viewer can go', async ({ path, names }) => {
    for (const viewer of VIEWERS) {
      const res = await get(viewer, path);
      expect(res.status, `${viewer} ${path}`).toBe(200);
      for (const p of names) {
        const expected = LEADS_TO[viewer].get(p);
        expect(res.text, `${viewer}: ${p.name} is named`).toContain(p.name);
        expect(linksOf(res.text, p), `${viewer}: ${p.name}`).toEqual(expected ? [expected] : []);
      }
      if (viewer !== 'member') {
        expect(res.text, `${viewer} is not shown an ordinary member's address`).not.toContain(profile(ORLA));
        expect(res.text, `${viewer} is not shown an ordinary member's address`).not.toContain(profile(ACCY));
      }
    }
  });

  // Defect caught: a page sends a viewer to an address that refuses them.
  it('is never a link its viewer cannot open', async () => {
    for (const viewer of VIEWERS) {
      for (const href of new Set([...LEADS_TO[viewer].values()].filter((h): h is string => h !== null))) {
        expect((await get(viewer, href)).status, `${viewer} ${href}`).toBe(200);
      }
    }
  });

  // Defect caught: the sentence naming who holds the most records keeps its own
  // way of linking, and sends a visitor to a member address.
  it('leads the same way in the sentence naming the record leaders', async () => {
    const sentence = (html: string): string => html.match(/<p[^>]*>(?:(?!<\/p>)[\s\S])*?hold the most trick records[\s\S]*?<\/p>/)?.[0] ?? '';
    const visitor = sentence((await get('visitor', '/freestyle/records')).text);
    expect(linksOf(visitor, ORLA)).toEqual([history(ORLA)]);
    expect(linksOf(visitor, HANA)).toEqual([profile(HANA)]);
    expect(linksOf(sentence((await get('member', '/freestyle/records')).text), ORLA)).toEqual([profile(ORLA)]);
  });
});

describe('a member\'s name on media and the blog', () => {
  const GALLERY = asHref('/media/browse?tag=player_pl_orla');

  // Defect caught: a visitor following an honoree's credit misses their public
  // profile, or is sent to an ordinary member's profile they cannot open.
  it('leads every viewer to an honoree\'s profile from a player credit, and an ordinary member\'s credit where it always led', async () => {
    for (const viewer of VIEWERS) {
      const res = await get(viewer, `/media/item/media-${HANA.member}`);
      expect(res.status, viewer).toBe(200);
      const credits = [...res.text.matchAll(/<p class="gallery-item-uploader">([\s\S]*?)<\/p>/g)].map((m) => m[1]!).join('\n');
      expect(linksOf(credits, HANA), viewer).toContain(profile(HANA));
      expect(linksOf(credits, DELL), viewer).toEqual([profile(DELL)]);
      expect(linksOf(credits, ORLA), viewer).toEqual([viewer === 'member' ? profile(ORLA) : GALLERY]);
    }
  });

  it.each([
    { place: 'the member galleries list', pathFor: () => '/media/member-galleries' },
    { place: 'the page of one member\'s uploads', pathFor: (p: Person) => `/media/gallery_${slugOf(p)}` },
    { place: 'the blog', pathFor: () => '/blog/year/2020' },
    { place: 'a blog post', pathFor: (p: Person) => `/blog/${slugOf(p)}/2020_03_01_post_${slugOf(p)}` },
  ])('leads every viewer to an honoree\'s profile from $place, and only a member to an ordinary member\'s', async ({ pathFor }) => {
    for (const viewer of VIEWERS) {
      const honoree = await get(viewer, pathFor(HANA));
      expect(honoree.status, viewer).toBe(200);
      expect(honoree.text, viewer).toContain(`href="${profile(HANA)}"`);
      const ordinary = await get(viewer, pathFor(ORLA));
      expect(ordinary.status, viewer).toBe(200);
      expect(ordinary.text, viewer).toContain(ORLA.name);
      expect(ordinary.text.includes(`href="${profile(ORLA)}"`), viewer).toBe(viewer === 'member');
    }
  });
});

describe('the history page of a claimed record', () => {
  // Defect caught: one person has two pages for a member, or the public record
  // of an ordinary member is taken from visitors.
  it('sends a member on to an ordinary member\'s profile, and stays for a visitor and someone still signing up', async () => {
    const member = await get('member', history(ORLA));
    expect(member.status).toBe(303);
    expect(member.headers.location).toBe(profile(ORLA));
    for (const viewer of ['visitor', 'onboarding'] as const) {
      const res = await get(viewer, history(ORLA));
      expect(res.status, viewer).toBe(200);
      expect(res.text, viewer).toContain(ORLA.name);
      expect(res.text, viewer).not.toContain(profile(ORLA));
    }
  });

  // Defect caught: a deleted honoree has two public pages, or a browser keeps
  // the way to a profile after the claim is undone.
  it('sends every viewer on to an honoree\'s profile, by a temporary redirect, whatever became of the account', async () => {
    for (const viewer of VIEWERS) {
      for (const p of [HANA, DELL, ERIN]) {
        const res = await get(viewer, history(p));
        expect(res.status, `${viewer} ${p.name}`).toBe(303);
        expect(res.headers.location, `${viewer} ${p.name}`).toBe(profile(p));
      }
    }
  });

  // Defect caught: a shared cache keeps one kind of viewer's answer at an
  // address and serves it to the other.
  it('lets no cache keep a member\'s answer, and marks no visitor\'s answer as cacheable', async () => {
    for (const path of [history(ORLA), `/events/${EVENT_KEY}`]) {
      expect((await get('member', path)).headers['cache-control'], path).toBe('private, no-store');
      expect((await get('onboarding', path)).headers['cache-control'], path).toBe('private, no-store');
      expect(String((await get('visitor', path)).headers['cache-control'] ?? ''), path).not.toMatch(/public|max-age/);
    }
  });

  // Defect caught: the sitemap offers crawlers an address that only redirects.
  it('is left out of the sitemap for every honoree whose profile stands, and kept for one nobody claimed', async () => {
    const xml = (await get('visitor', '/sitemap.xml')).text;
    expect(xml).toContain('/history/hp-pl-control');
    for (const p of [HANA, DELL, ERIN]) expect(xml, p.name).not.toContain(history(p));
  });
});
