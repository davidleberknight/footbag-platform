/**
 * When and where a club kicks: its days, time, place and time zone, from the
 * three forms that carry them to the club's page.
 *
 * The contract: every part is optional; a time needs at least one day and a
 * zone. The club page shows the time with its zone and the UTC time of the next
 * session. A form that carries the fields can clear them, and one that never
 * had them leaves them alone. Each change is recorded before and after.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createMemberAtTier, completeOnboarding, createTestSessionJwt, insertMember, insertClub, insertClubLeader, insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4872');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
const ADMIN = 'kick-admin';

beforeAll(async () => {
  db = createTestDb(dbPath);
  createApp = await importApp();
  insertMember(db, { id: ADMIN, slug: 'kick_admin', login_email: 'kick-admin@example.com', is_admin: 1 });
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const cookieFor = (id: string, role?: 'admin'): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: id, ...(role ? { role } : {}) })}`;

const post = (path: string, body: Record<string, string>, cookie: string) =>
  request(createApp()).post(path).set('Cookie', cookie).type('form').send(body);

let n = 0;
function creator(): string {
  n += 1;
  const id = `kick-creator-${n}`;
  createMemberAtTier(db, { id, slug: `kick_creator_${n}`, tier: 'tier1', memberOverrides: { login_email: `${id}@example.com`, email_visibility: 'members' } });
  completeOnboarding(db, id);
  return id;
}

function seedClub(o: Parameters<typeof insertClub>[1] = {}): { id: string; path: string; leader: string } {
  n += 1;
  const id = `kick-club-${n}`;
  const leader = `kick-leader-${n}`;
  insertClub(db, {
    id, name: `Kick Club ${n}`, city: `Kicktown ${n}`, region: null, country: 'New Zealand',
    hashtag_tag_id: insertTag(db, { tag_normalized: `#club_kick_${n}`, tag_display: `#club_kick_${n}`, standard_type: 'club' }),
    ...o,
  });
  insertMember(db, { id: leader, slug: `kick_leader_${n}`, login_email: `${leader}@example.com` });
  insertClubLeader(db, { id: `kick-cl-${n}`, club_id: id, member_id: leader });
  return { id, path: `/clubs/club_kick_${n}`, leader };
}

const kicks = (where: string, value: string) => db.prepare(
  `SELECT c.kick_days, c.kick_time, c.kick_place, c.time_zone FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE ${where} = ?`,
).get(value);

const changesOf = (clubId: string, action: string) => (db.prepare(
  'SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
).all(clubId, action) as Array<{ metadata_json: string }>).map((r) => JSON.parse(r.metadata_json).changes);

const TIMES = { kick_days: 'mon,thu', kick_time: '18:00', kick_place: 'Memorial Park', time_zone: 'Asia/Tokyo' };
const NONE = { kick_days: null, kick_time: null, kick_place: null, time_zone: null };
const FORM = { kick_mon: '1', kick_thu: '1', kick_time: '18:00', kick_place: 'Memorial Park', time_zone: 'Asia/Tokyo' };
// Japan is 9 hours ahead of UTC all year.
const SHOWN = 'Mondays and Thursdays, 6:00 pm Japan Time (9:00 am UTC), Memorial Park';

describe('creating a club', () => {
  const body = (city: string) => ({
    name: `${city} Kickers`, description: '', city, region: '', country: 'New Zealand', slug: '',
  });

  // Defect caught: the page's own multipart form keeps only one of several
  // ticked days, or loses the times altogether.
  it('keeps every ticked day from the multipart form and shows them on the page', async () => {
    let req = request(createApp()).post('/clubs/create').set('Cookie', cookieFor(creator()));
    for (const [k, v] of Object.entries({ ...body('Nelson'), ...FORM })) req = req.field(k, v);
    expect((await req).status).toBe(303);
    expect(kicks('t.tag_normalized', '#club_new_zealand_nelson_kickers')).toEqual(TIMES);
    const page = await request(createApp()).get('/clubs/club_new_zealand_nelson_kickers');
    expect(page.text).toContain(SHOWN);
  });

  // Defect caught: a time nobody could act on is stored, or the refusal costs
  // the leader their ticks.
  it('refuses a time with no day or no zone, keeping what was typed', async () => {
    const cookie = cookieFor(creator());
    const noDay = await post('/clubs/create', { ...body('Napier'), kick_time: '18:00', time_zone: 'Asia/Tokyo' }, cookie);
    expect(noDay.status).toBe(422);
    expect(noDay.text).toContain('Choose at least one day for this time.');
    const noZone = await post('/clubs/create', { ...body('Napier'), kick_mon: '1', kick_time: '18:00', time_zone: '' }, cookie);
    expect(noZone.status).toBe(422);
    expect(noZone.text).toContain('Choose the time zone for this time.');
    expect(noZone.text).toContain('name="kick_mon" value="1" checked');
    expect(noZone.text).not.toContain('name="kick_tue" value="1" checked');
    expect(kicks('t.tag_normalized', '#club_new_zealand_napier_kickers')).toBeUndefined();
  });

  // Defect caught: a second submit that changed only the time is reported as
  // the club the first submit made.
  it('counts a resubmission as a repeat only when the times match', async () => {
    const cookie = cookieFor(creator());
    const first = { ...body('Gisborne'), ...FORM };
    expect((await post('/clubs/create', first, cookie)).status).toBe(303);
    expect((await post('/clubs/create', first, cookie)).status).toBe(303);
    expect((await post('/clubs/create', { ...first, kick_time: '19:00' }, cookie)).status).toBe(422);
    expect(kicks('t.tag_normalized', '#club_new_zealand_gisborne_kickers')).toEqual(TIMES);
  });
});

describe('a co-leader’s edit', () => {
  // Defect caught: unticking every day is mistaken for a form without the
  // fields, so a club can never stop showing a session it no longer holds.
  it('sets the times, then clears them, recording each before and after', async () => {
    const club = seedClub();
    const cookie = cookieFor(club.leader);
    expect((await request(createApp()).get(club.path)).text).not.toContain('id="club-kicks"');

    expect((await post(`${club.path}/content/edit`, FORM, cookie)).status).toBe(303);
    expect(kicks('c.id', club.id)).toEqual(TIMES);
    const page = (await request(createApp()).get(club.path).set('Cookie', cookie)).text;
    expect(page).toContain(SHOWN);
    expect(page).toContain('name="kick_thu" value="1" checked');

    const cleared = await post(`${club.path}/content/edit`, { kick_time: '', kick_place: '', time_zone: '' }, cookie);
    expect(cleared.status).toBe(303);
    expect(kicks('c.id', club.id)).toEqual(NONE);
    const recorded = changesOf(club.id, 'club.content_edited');
    expect(recorded).toHaveLength(2);
    expect(recorded).toContainEqual({
      kick_days: { before: 'mon,thu', after: null }, kick_time: { before: '18:00', after: null },
      time_zone: { before: 'Asia/Tokyo', after: null }, kick_place: { before: 'Memorial Park', after: null },
    });
  });

  // Defect caught: a form without these fields blanks them.
  it('leaves the times alone when the form does not carry them', async () => {
    const club = seedClub(TIMES);
    expect((await post(`${club.path}/content/edit`, { description: 'New words.' }, cookieFor(club.leader))).status).toBe(303);
    expect(kicks('c.id', club.id)).toEqual(TIMES);
  });

  // Defect caught: a place longer than the page is designed for, or markup in
  // it, reaches the public page.
  it('takes a place of 150 characters, refuses 151, and strips markup', async () => {
    const club = seedClub();
    const cookie = cookieFor(club.leader);
    const place = (kick_place: string) => post(`${club.path}/content/edit`, { kick_time: '', kick_place }, cookie);
    expect((await place('p'.repeat(151))).status).toBe(422);
    expect((await place('p'.repeat(150))).status).toBe(303);
    expect((await place('Town <script>alert(1)</script>Hall')).status).toBe(303);
    expect((kicks('c.id', club.id) as { kick_place: string }).kick_place).not.toContain('<');
  });
});

describe('a kicking place that holds a contact detail', () => {
  const kicksLine = (html: string): string | undefined => html.match(/id="club-kicks">([^<]*)</)?.[1];

  // Defect caught: a phone number typed as the place is published to everyone,
  // when the same number in the club's description is kept to members.
  it('is shown to members only, and a visitor still sees the days and time', async () => {
    const club = seedClub({ ...TIMES, kick_place: 'Park, call Dave 555-123-4567' });
    const sessions = SHOWN.replace(', Memorial Park', '');
    expect(kicksLine((await request(createApp()).get(club.path)).text)).toBe(sessions);
    completeOnboarding(db, club.leader);
    const member = await request(createApp()).get(club.path).set('Cookie', cookieFor(club.leader));
    expect(kicksLine(member.text)).toBe(`${sessions}, Park, call Dave 555-123-4567`);
  });

  it('leaves no empty line for a visitor when the place is all the club gave', async () => {
    const club = seedClub({ kick_place: 'Mail dave@example.com' });
    const page = (await request(createApp()).get(club.path)).text;
    expect(page).not.toContain('dave@example.com');
    expect(page).not.toContain('id="club-kicks"');
  });
});

describe('an administrator’s correction', () => {
  // Defect caught: the confirm step drops the days, so what is written is not
  // what was reviewed.
  it('shows the change in words and writes exactly what was previewed', async () => {
    const club = seedClub({ kick_days: 'sat', kick_place: 'Old Hall' });
    const row = db.prepare('SELECT name, city FROM clubs WHERE id = ?').get(club.id) as { name: string; city: string };
    const preview = await post(`/admin/clubs/${club.id}/content`, {
      ...row, description: '', region: '', country: 'New Zealand', external_url: '', reason: 'Leader asked', ...FORM,
    }, cookieFor(ADMIN, 'admin'));
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Saturdays');
    expect(preview.text).toContain('Mondays and Thursdays');

    const hidden = Object.fromEntries(
      [...preview.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]),
    );
    const done = await post(`/admin/clubs/${club.id}/content/confirm`, hidden, cookieFor(ADMIN, 'admin'));
    expect(done.status).toBe(303);
    expect(kicks('c.id', club.id)).toEqual(TIMES);
    expect(changesOf(club.id, 'club.content_corrected')[0]).toMatchObject({ kick_days: { before: 'sat', after: 'mon,thu' } });
  });
});
