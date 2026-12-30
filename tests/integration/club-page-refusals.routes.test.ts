/**
 * What the club page says to a member it turns down: at the three-club limits,
 * saving a club they do not co-lead, leaving a club only they lead, and
 * renaming a club onto an old record's name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  completeOnboarding, createMemberAtTier, createTestSessionJwt, insertClub, insertClubLeader, insertLegacyClubCandidate,
  insertMember, insertMemberClubAffiliation, insertTag,
} from '../fixtures/factories';
import { flashCookieOf } from '../fixtures/flashCookie';

const { dbPath } = setTestEnv('4895');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
// The sentences themselves, read from the service so rewording one breaks nothing here.
let JOIN_LIMIT: string;
let LEAD_LIMIT: string;
let EDIT_REFUSAL: string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  createApp = await importApp();
  const service = await import('../../src/services/clubService');
  JOIN_LIMIT = service.CLUB_CAP_JOIN_REFUSAL;
  LEAD_LIMIT = service.COLEAD_CAP_VOLUNTEER_REFUSAL;
  EDIT_REFUSAL = service.CLUB_EDIT_REFUSAL;
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const cookieFor = (id: string): string => `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`;

let n = 0;
function seedClub(o: Parameters<typeof insertClub>[1] = {}, led = true): { id: string; key: string; name: string; leader: string } {
  n += 1;
  const id = `cpr-club-${n}`;
  const key = `club_cpr_${n}`;
  const name = `Refusal Club ${n}`;
  const leader = `cpr-lead-${n}`;
  insertClub(db, {
    id, name, city: `Refton ${n}`, region: 'Oregon', country: 'USA',
    hashtag_tag_id: insertTag(db, { tag_normalized: `#${key}`, tag_display: `#${key}`, standard_type: 'club' }), ...o,
  });
  if (led) {
    insertMember(db, { id: leader, slug: `cpr_lead_${n}`, login_email: `${leader}@example.com` });
    completeOnboarding(db, leader);
    insertClubLeader(db, { club_id: id, member_id: leader });
  }
  return { id, key, name, leader };
}
function seedMember(clubs: number, opts: { leads?: boolean } = {}): { id: string; slug: string } {
  n += 1;
  const id = `cpr-member-${n}`;
  const slug = `cpr_member_${n}`;
  createMemberAtTier(db, {
    id, slug, tier: 'tier1', memberOverrides: { login_email: `${id}@example.com`, email_visibility: 'members' },
  });
  completeOnboarding(db, id);
  [...Array(clubs).keys()].forEach((i) => {
    const club = seedClub({}, false);
    insertMemberClubAffiliation(db, id, club.id, { is_primary: i === 0 ? 1 : 0 });
    if (opts.leads) insertClubLeader(db, { club_id: club.id, member_id: id });
  });
  return { id, slug };
}
const view = (key: string, id: string) => request(createApp()).get(`/clubs/${key}`).set('Cookie', cookieFor(id));

/** The page's text as a reader sees it, so a sentence with a link in it reads whole. */
const words = (html: string): string => html.replace(/<[^>]*>/g, '').replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
/** The refusal the edit form shows for the form as a whole. */
const formRefusal = (html: string): string => {
  const shown = html.match(/<p class="form-field-error" role="alert">([^<]*)<\/p>/);
  if (!shown) throw new Error('the edit form shows no refusal');
  return words(shown[1]);
};

describe('the three-club limits', () => {
  // Defect caught: a member at the limit sees no Join button and no reason.
  it('tells a member in three clubs why they cannot join, and where to leave one', async () => {
    const club = seedClub();
    const member = seedMember(3);
    const page = await view(club.key, member.id);
    expect(page.text).not.toContain(`action="/clubs/${club.key}/join"`);
    expect(page.text).not.toContain(`action="/clubs/${club.key}/volunteer"`);
    expect(words(page.text)).toContain(JOIN_LIMIT);
    expect(page.text).toMatch(new RegExp(`<p>[^<]+<a href="/members/${member.slug}">[^<]+</a>`));
    expect(words(page.text)).not.toContain(LEAD_LIMIT);

    const tried = await request(createApp()).post(`/clubs/${club.key}/join`).set('Cookie', cookieFor(member.id));
    expect(tried.status).toBe(303);
    const landed = await request(createApp()).get(tried.headers.location)
      .set('Cookie', [cookieFor(member.id), flashCookieOf(tried)].join('; '));
    expect(words(landed.text).split(JOIN_LIMIT).length - 1, 'the refusal and the standing note').toBe(2);
  });

  it('offers Join, and names no limit, to a member in two', async () => {
    const club = seedClub();
    const page = await view(club.key, seedMember(2).id);
    expect(page.text).toContain(`action="/clubs/${club.key}/join"`);
    expect(page.text).toContain(`action="/clubs/${club.key}/volunteer"`);
    expect(words(page.text)).not.toContain(JOIN_LIMIT);
  });

  // Defect caught: the co-lead limit shows only to a member of this club, which
  // someone leading three others can hardly be.
  it('tells a member who co-leads three clubs that limit too', async () => {
    const club = seedClub();
    const page = await view(club.key, seedMember(3, { leads: true }).id);
    expect(words(page.text)).toContain(JOIN_LIMIT);
    expect(words(page.text)).toContain(LEAD_LIMIT);
    expect(page.text).not.toContain(`action="/clubs/${club.key}/volunteer"`);
  });
});

describe('saving a club the member does not co-lead', () => {
  // Defect caught: a co-leader removed in another tab presses Save Changes and
  // gets the club page back with neither their change nor a reason.
  it.each([
    ['a complete form', 'description=Hi'],
    ['a form that does not parse', 'description=Hi&description=Again'],
  ])('is refused as not permitted, with the reason on the page (%s)', async (_label, body) => {
    const club = seedClub({ description: 'As it was.' });
    const member = seedMember(0);
    const res = await request(createApp()).post(`/clubs/${club.key}/content/edit`)
      .set('Cookie', cookieFor(member.id)).type('form').send(body);
    expect(res.status).toBe(403);
    expect(words(res.text)).toContain(EDIT_REFUSAL);
    expect(res.text).toContain(club.name);
    expect(db.prepare('SELECT description FROM clubs WHERE id = ?').pluck().get(club.id)).toBe('As it was.');
  });
});

describe('the only co-leader leaving', () => {
  // Defect caught: the button promises co-leader management its page does not have.
  it('is offered the club page under a label that does not promise managing co-leaders', async () => {
    const club = seedClub({}, false);
    const member = seedMember(0);
    insertMemberClubAffiliation(db, member.id, club.id, { is_primary: 1 });
    insertClubLeader(db, { club_id: club.id, member_id: member.id });
    const res = await request(createApp()).post(`/clubs/${club.key}/leave`)
      .set('Cookie', cookieFor(member.id)).type('form').send({});
    const label = res.text.match(new RegExp(`<a href="/clubs/${club.key}"[^>]*>([^<]+)</a>`))?.[1];
    expect(label).toBeDefined();
    expect(label).not.toMatch(/co-?leader/i);
  });
});

describe('renaming a club onto an old record\'s name', () => {
  const rename = (key: string, leader: string, body: Record<string, string>) => request(createApp())
    .post(`/clubs/${key}/content/edit`).set('Cookie', cookieFor(leader)).type('form').send(body);

  // Defect caught: the message says the clash is a club in the editor's own
  // city, when it is the name, held by a record somewhere else.
  it('says where the record holding the name is, and saves once told it is different', async () => {
    const club = seedClub({ city: 'Portland' });
    insertLegacyClubCandidate(db, {
      legacy_club_key: 'cpr_old', display_name: 'Old Kickers', city: 'Boston', region: 'Massachusetts', country: 'USA',
      classification: 'onboarding_visible',
    });
    const body = { name: 'Old Kickers', city: 'Portland', region: 'Oregon' };
    const asked = await rename(club.key, club.leader, body);
    expect(asked.status).toBe(422);
    expect(formRefusal(asked.text)).toContain('"Old Kickers"');
    expect(formRefusal(asked.text)).toContain('Boston, Massachusetts, USA');
    expect(formRefusal(asked.text)).not.toContain('Portland');

    const shown = /name="shown_clubs" value="([^"]*)"/.exec(asked.text)?.[1] ?? '';
    expect((await rename(club.key, club.leader, { ...body, confirm_different: '1', shown_clubs: shown })).status).toBe(303);
    expect(db.prepare('SELECT name FROM clubs WHERE id = ?').pluck().get(club.id)).toBe('Old Kickers');
  });

  it('still names the city when only the city matches', async () => {
    const other = seedClub({ city: 'Sharedville' });
    const club = seedClub();
    const asked = await rename(club.key, club.leader, { name: club.name, city: 'Sharedville', region: 'Oregon' });
    expect(asked.status).toBe(422);
    expect(formRefusal(asked.text)).toContain('Sharedville');
    expect(formRefusal(asked.text), 'a club that only shares the city blamed for its name').not.toContain(other.name);
    expect(asked.text).toContain(other.name);
  });
});
