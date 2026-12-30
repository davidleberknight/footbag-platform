/**
 * Someone who stops being a member of a club is off its roster, whichever old
 * record named them there. Two acts end a membership: the member's own leave,
 * and an administrator removing a co-leader from the club entirely. The old
 * rows are kept as former membership, and nobody else's are touched.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  completeOnboarding, createTestSessionJwt, insertClub, insertClubLeader, insertHistoricalPerson,
  insertLegacyClubCandidate, insertLegacyPersonClubAffiliation, insertMember, insertMemberClubAffiliation, insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4893');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
const ADMIN = 'dep-admin';
const ONLOOKER = 'dep-onlooker';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'dep_admin', login_email: 'dep-admin@example.com', is_admin: 1 });
  insertMember(db, { id: ONLOOKER, slug: 'dep_onlooker', login_email: 'dep-onlooker@example.com' });
  completeOnboarding(db, ONLOOKER);
  createApp = await importApp();
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const cookieFor = (id: string, role?: 'admin'): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: id, ...(role ? { role } : {}) })}`;

type Status = 'confirmed_current' | 'pending' | 'promoted' | 'needs_review';
type Anchor = 'account' | 'person';

let n = 0;
/** A club with one current member whose old row is of the given shape, and one other old name. */
function seed(anchor: Anchor, status: Status, opts: { coLeads?: boolean } = {}) {
  n += 1;
  const clubId = `dep-club-${n}`;
  const memberId = `dep-member-${n}`;
  const key = `club_dep_${n}`;
  const name = `Departing Dana ${n}`;
  const other = `Staying Sam ${n}`;
  insertClub(db, {
    id: clubId, name: `Departure Club ${n}`, city: `Leaverton ${n}`, country: 'New Zealand',
    hashtag_tag_id: insertTag(db, { tag_normalized: `#${key}`, tag_display: `#${key}`, standard_type: 'club' }),
  });
  const candidate = insertLegacyClubCandidate(db, {
    legacy_club_key: `dep_${n}`, display_name: `Departure Club ${n}`, country: 'New Zealand',
    classification: 'pre_populate', mapped_club_id: clubId,
  });
  if (anchor === 'person') insertHistoricalPerson(db, { person_id: `dep-person-${n}`, person_name: name });
  const identity = anchor === 'account'
    ? { legacy_member_id: `LM-DEP-${n}` }
    : { historical_person_id: `dep-person-${n}` };
  insertMember(db, {
    id: memberId, slug: `dep_member_${n}`, display_name: name, login_email: `${memberId}@example.com`, ...identity,
  });
  completeOnboarding(db, memberId);
  insertMemberClubAffiliation(db, memberId, clubId, { is_primary: 1 });
  if (opts.coLeads) insertClubLeader(db, { club_id: clubId, member_id: memberId });
  const resolved = status === 'pending' || status === 'needs_review' ? {} : { resolved_club_id: clubId };
  const rowId = insertLegacyPersonClubAffiliation(db, {
    id: `dep-row-${n}`, ...identity, legacy_club_candidate_id: candidate, resolution_status: status, ...resolved,
    display_name: name,
  });
  const otherRowId = insertLegacyPersonClubAffiliation(db, {
    id: `dep-other-${n}`, legacy_member_id: `LM-DEP-OTHER-${n}`, legacy_club_candidate_id: candidate,
    resolution_status: 'pending', display_name: other,
  });
  return { clubId, memberId, key, name, other, rowId, otherRowId };
}

const statusOf = (rowId: string): unknown =>
  db.prepare('SELECT resolution_status FROM legacy_person_club_affiliations WHERE id = ?').pluck().get(rowId);

async function roster(key: string): Promise<string> {
  const page = await request(createApp()).get(`/clubs/${key}`).set('Cookie', cookieFor(ONLOOKER));
  expect(page.status).toBe(200);
  const start = page.text.indexOf('class="club-members"');
  return start === -1 ? '' : page.text.slice(start, page.text.indexOf('</ul>', start));
}

const SHAPES: Array<[string, Anchor, Status]> = [
  ['confirmed, tied only to the old account', 'account', 'confirmed_current'],
  ['confirmed, tied to the competition record', 'person', 'confirmed_current'],
  ['never answered at sign-up', 'account', 'pending'],
  ['carried forward when the old record became a club', 'account', 'promoted'],
];

const retiredCount = (action: string, memberId: string): unknown => db.prepare(
  `SELECT json_extract(metadata_json, '$.legacy_affiliations_retired') FROM audit_entries
    WHERE action_type = ? AND (actor_member_id = ? OR json_extract(metadata_json, '$.member_id') = ?)`,
).pluck().get(action, memberId, memberId);

describe('a member who leaves a club', () => {
  // Defect caught: the member's name comes back to the roster as an unconfirmed
  // old name the moment the live row that hid it is gone.
  it.each(SHAPES)('is off its roster when their old row was %s', async (_label, anchor, status) => {
    const s = seed(anchor, status);
    expect(await roster(s.key)).toContain(s.name);

    const left = await request(createApp())
      .post(`/clubs/${s.key}/leave`).set('Cookie', cookieFor(s.memberId)).type('form').send({ confirmed: '1' });
    expect(left.status).toBe(303);

    const after = await roster(s.key);
    expect(after).not.toContain(s.name);
    expect(after).toContain(s.other);
    expect(statusOf(s.rowId)).toBe('former_only');
    expect(statusOf(s.otherRowId)).toBe('pending');
    expect(retiredCount('club.member_left', s.memberId)).toBe(1);
  });

  // Defect caught: leaving one club strikes the member's old name from every
  // club, or discards an answer an administrator has yet to apply.
  it('keeps their old row at another club, and one waiting on an administrator', async () => {
    const s = seed('account', 'needs_review');
    const elsewhere = insertLegacyClubCandidate(db, {
      legacy_club_key: `dep_else_${n}`, display_name: 'Elsewhere Kickers', country: 'New Zealand',
      classification: 'onboarding_visible',
    });
    const elsewhereRow = insertLegacyPersonClubAffiliation(db, {
      id: `dep-else-${n}`, legacy_member_id: `LM-DEP-${n}`, legacy_club_candidate_id: elsewhere, display_name: s.name,
    });
    const left = await request(createApp())
      .post(`/clubs/${s.key}/leave`).set('Cookie', cookieFor(s.memberId)).type('form').send({ confirmed: '1' });
    expect(left.status).toBe(303);
    expect(statusOf(elsewhereRow)).toBe('pending');
    expect(statusOf(s.rowId)).toBe('needs_review');
  });
});

describe('a co-leader an administrator removes from the club entirely', () => {
  const demote = (clubId: string, memberId: string, mode: string) => request(createApp())
    .post(`/admin/clubs/${clubId}/leadership/demote/confirm`)
    .set('Cookie', cookieFor(ADMIN, 'admin')).type('form')
    .send({ member_id: memberId, mode, reason: '' });

  // Defect caught: the administrator is told the person was removed, and the
  // club page still lists them.
  it.each(SHAPES)('is off its roster when their old row was %s', async (_label, anchor, status) => {
    const s = seed(anchor, status, { coLeads: true });
    expect(await roster(s.key)).toContain(s.name);
    expect((await demote(s.clubId, s.memberId, 'remove_affiliation')).status).toBe(303);

    const after = await roster(s.key);
    expect(after).not.toContain(s.name);
    expect(after).toContain(s.other);
    expect(statusOf(s.rowId)).toBe('former_only');
    expect(retiredCount('club.admin_leader_demoted', s.memberId)).toBe(1);
  });

  // Defect caught: a co-leader returned to ordinary member loses the old row too.
  it('keeps the old row when they stay a member', async () => {
    const s = seed('account', 'confirmed_current', { coLeads: true });
    expect((await demote(s.clubId, s.memberId, 'to_member')).status).toBe(303);
    expect(statusOf(s.rowId)).toBe('confirmed_current');
    expect(await roster(s.key)).toContain(s.name);
  });
});
