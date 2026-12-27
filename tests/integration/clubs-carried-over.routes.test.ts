/**
 * A club carried over from the old site is a candidate until its people sign
 * on. It says so on its own page and in its country's list until the first
 * member joins. Nobody from the old records is shown or counted as its leader,
 * whatever role those records give them; members see those people on the roster,
 * marked as unconfirmed until they hold a membership of the club here.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('7731');

import BetterSqlite3 from 'better-sqlite3';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import {
  insertTag,
  insertClub,
  insertClubLeader,
  insertClubBootstrapLeader,
  insertHistoricalPerson,
  insertLegacyClubCandidate,
  insertLegacyMember,
  insertLegacyPersonClubAffiliation,
  insertMember,
  insertMemberClubAffiliation,
  insertMemberTierGrant,
  createTestSessionJwt,
  completeOnboarding,
} from '../fixtures/factories';

const COUNTRY = 'Carrylandia';
const COUNTRY_PATH = '/clubs/carrylandia';
const VIEWER = 'carried-viewer';
const JOINER = 'carried-joiner';
const COLEADER = 'carried-coleader';

let createApp: Awaited<ReturnType<typeof importApp>>;

const cookie = (memberId: string) =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId, role: 'member' })}`;

async function read(path: string, viewer?: string): Promise<string> {
  const req = request(createApp()).get(path);
  const res = await (viewer ? req.set('Cookie', cookie(viewer)) : req);
  expect(res.status).toBe(200);
  return res.text;
}

const pageHasNote = (html: string) => html.includes('id="club-none-joined"');

function card(html: string, clubId: string): string {
  const start = html.indexOf(`data-club-id="${clubId}"`);
  expect(start, `no card for ${clubId}`).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</article>', start));
}
const cardHasNote = (html: string, clubId: string) => card(html, clubId).includes('data-none-joined');

/** The members' roster, one string per person. */
function roster(html: string): string[] {
  const start = html.indexOf('class="club-members"');
  if (start === -1) return [];
  const list = html.indexOf('club-member-list', start);
  return html.slice(list, html.indexOf('</ul>', list)).split('<li ').slice(1);
}

/** The names shown as leaders on a club page or a country card. */
const leaderNames = (html: string) =>
  [...html.matchAll(/class="club-leader-name"[^>]*>([^<]*)</g)].map((m) => m[1]);

const chips = (html: string) =>
  [...html.matchAll(/class="club-meta-chip">([^<]*)</g)].map((m) => m[1]);

type Db = ReturnType<typeof createTestDb>;

function club(db: Db, id: string, name: string, status: 'active' | 'inactive' = 'active'): void {
  insertClub(db, {
    id, name, city: 'Carryton', country: COUNTRY, status,
    hashtag_tag_id: insertTag(db, { tag_normalized: `#club_${id}`, tag_display: `#club_${id}`, standard_type: 'club' }),
  });
}

/** A club from the old site: its page here, and the old record behind it. */
function carriedOver(
  db: Db, id: string, name: string,
  o: { status?: 'active' | 'inactive'; classification?: 'pre_populate' | 'onboarding_visible' } = {},
): string {
  club(db, id, name, o.status);
  const classification = o.classification ?? 'pre_populate';
  return insertLegacyClubCandidate(db, {
    id: `lcc-${id}`, legacy_club_key: id, display_name: name, country: COUNTRY,
    classification, bootstrap_eligible: classification === 'pre_populate' ? 1 : 0, mapped_club_id: id,
  });
}

function oldName(
  db: Db, candidate: string, key: string, name: string,
  o: { role?: string; status?: string; clubId?: string } = {},
): void {
  insertLegacyMember(db, { legacy_member_id: `old-${key}`, real_name: name });
  insertHistoricalPerson(db, { person_id: `person-${key}`, person_name: name, legacy_member_id: `old-${key}` });
  insertLegacyPersonClubAffiliation(db, {
    historical_person_id: `person-${key}`, legacy_member_id: `old-${key}`,
    legacy_club_candidate_id: candidate, inferred_role: o.role ?? 'member',
    resolution_status: o.status ?? 'pending', resolved_club_id: o.clubId, display_name: name,
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  for (const [id, name] of [
    [VIEWER, 'Vera Viewer'], [JOINER, 'Jo Joiner'], [COLEADER, 'Cole Coleader'],
  ] as const) {
    insertMember(db, { id, slug: id.replace('-', '_'), display_name: name, login_email: `${id}@example.com` });
    completeOnboarding(db, id);
  }
  // A club with no co-leader takes only members with Tier 1 benefits.
  insertMemberTierGrant(db, { member_id: JOINER, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });

  // Listed at launch: its old contact is a leadership candidate, and is on the
  // old roster as a member.
  const listed = carriedOver(db, 'carried_listed', 'Listed Carried Club');
  oldName(db, listed, 'cora', 'Cora Contact');
  oldName(db, listed, 'mel', 'Mel Member');
  insertClubBootstrapLeader(db, { club_id: 'carried_listed', legacy_member_id: 'old-cora', role: 'leader' });

  // The same shape with a real co-leader beside the old contact.
  const led = carriedOver(db, 'carried_led', 'Led Carried Club');
  oldName(db, led, 'lena', 'Lena Listed');
  insertClubBootstrapLeader(db, { club_id: 'carried_led', legacy_member_id: 'old-lena', role: 'leader' });
  insertClubLeader(db, { club_id: 'carried_led', member_id: COLEADER });
  insertMemberClubAffiliation(db, COLEADER, 'carried_led');

  // Held at launch and brought back since, which marks its old roster promoted.
  // The old records give three of its people a leading role.
  const back = carriedOver(db, 'carried_back', 'Brought Back Club', { classification: 'onboarding_visible' });
  const promoted = { status: 'promoted', clubId: 'carried_back' };
  oldName(db, back, 'conny', 'Conny Contact', { role: 'contact', ...promoted });
  oldName(db, back, 'lee', 'Lee Leader', { role: 'leader', ...promoted });
  oldName(db, back, 'colin', 'Colin Coleader', { role: 'co-leader', ...promoted });
  oldName(db, back, 'mia', 'Mia Member', promoted);

  carriedOver(db, 'carried_joining', 'Joining Carried Club');
  carriedOver(db, 'carried_inactive', 'Inactive Carried Club', { status: 'inactive' });
  club(db, 'carried_new', 'Created Here Club');

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the note on a club carried over from the old site', () => {
  // Defect caught: a visitor takes an old listing for a club with members here.
  it('shows on the club page and in the country list, to a visitor and a member', async () => {
    for (const viewer of [undefined, VIEWER]) {
      const list = await read(COUNTRY_PATH, viewer);
      for (const id of ['carried_listed', 'carried_back']) {
        expect(pageHasNote(await read(`/clubs/club_${id}`, viewer)), `${id} page`).toBe(true);
        expect(cardHasNote(list, id), `${id} card`).toBe(true);
      }
    }
  });

  // Defect caught: a club someone already joined, one created here, or an
  // inactive one says that nobody has signed on.
  it('is absent from a joined club, a club created here and an inactive one', async () => {
    const list = await read(COUNTRY_PATH);
    expect(pageHasNote(await read('/clubs/club_carried_listed'))).toBe(true);
    for (const id of ['carried_led', 'carried_new']) {
      expect(pageHasNote(await read(`/clubs/club_${id}`)), `${id} page`).toBe(false);
      expect(cardHasNote(list, id), `${id} card`).toBe(false);
    }
    expect(pageHasNote(await read('/clubs/club_carried_inactive'))).toBe(false);
  });

  // Defect caught: the note outlives the first member, or comes back to deny
  // them once they have left.
  it('goes when the first member joins and stays gone after they leave', async () => {
    const path = '/clubs/club_carried_joining';
    expect(pageHasNote(await read(path))).toBe(true);
    expect(cardHasNote(await read(COUNTRY_PATH), 'carried_joining')).toBe(true);

    // Leaving asks the member to confirm first.
    for (const step of ['join', 'leave']) {
      const res = await request(createApp()).post(`${path}/${step}`).set('Cookie', cookie(JOINER)).type('form')
        .send(step === 'leave' ? { confirmed: '1' } : {});
      expect(res.status, step).toBe(303);
      const db = new BetterSqlite3(dbPath, { readonly: true });
      const row = db.prepare('SELECT is_current FROM member_club_affiliations WHERE member_id = ? AND club_id = ?')
        .get(JOINER, 'carried_joining');
      db.close();
      expect(row, step).toEqual({ is_current: step === 'join' ? 1 : 0 });
      expect(pageHasNote(await read(path)), `page after ${step}`).toBe(false);
      expect(cardHasNote(await read(COUNTRY_PATH), 'carried_joining'), `card after ${step}`).toBe(false);
    }
  });
});

describe('leaders of a club carried over from the old site', () => {
  // Defect caught: someone who never signed on is named, or counted, as the
  // person running a club.
  it('never names or counts a person from the old records', async () => {
    for (const viewer of [undefined, VIEWER]) {
      const list = await read(COUNTRY_PATH, viewer);
      for (const id of ['carried_listed', 'carried_back']) {
        expect(leaderNames(await read(`/clubs/club_${id}`, viewer)), `${id} page`).toEqual([]);
        expect(leaderNames(card(list, id)), `${id} card`).toEqual([]);
        expect(chips(card(list, id)), `${id} chips`).toEqual([]);
      }
    }
  });

  // Defect caught: dropping the old names takes the club's real co-leader with
  // them, or leaves the old contact counted beside them.
  it('names and counts the co-leader who signed on, and only them', async () => {
    expect(leaderNames(await read('/clubs/club_carried_led', VIEWER))).toEqual(['Cole Coleader']);
    const led = card(await read(COUNTRY_PATH, VIEWER), 'carried_led');
    expect(leaderNames(led)).toEqual(['Cole Coleader']);
    expect(chips(led)).toEqual(['1 leader', '1 registered member']);
  });
});

describe('the old names on the members roster', () => {
  // Defect caught: an old contact vanishes from the site with the leaders list,
  // or an old name passes for a current member once its club is brought back.
  it.each([
    ['carried_listed', ['Cora Contact', 'Mel Member']],
    ['carried_led', ['Lena Listed']],
    ['carried_back', ['Colin Coleader', 'Conny Contact', 'Lee Leader', 'Mia Member']],
  ])('lists every old name of %s, each marked unconfirmed', async (id, names) => {
    const entries = roster(await read(`/clubs/club_${id}`, VIEWER));
    for (const name of names) {
      const entry = entries.filter((e) => e.includes(name));
      expect(entry, name).toHaveLength(1);
      expect(entry[0], name).toContain('unconfirmed');
    }
  });

  // Defect caught: the label spreads to a member who signed on.
  it('leaves a member who joined here unmarked', async () => {
    const entry = roster(await read('/clubs/club_carried_led', VIEWER)).filter((e) => e.includes('Cole Coleader'));
    expect(entry).toHaveLength(1);
    expect(entry[0]).not.toContain('unconfirmed');
  });
});
