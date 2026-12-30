/**
 * Who counts as one of a club's people, on every administrator surface that
 * asks: a living member who finished signing up and has not deleted their
 * account. A restricted member is still a member. A person who has died or
 * deleted their account keeps their rows, so the club's history stays
 * attributable, but they never hold a club open, are never shown as somebody
 * who will be told, and are never counted as moved.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { isoDaysFromNow } from '../fixtures/clock';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertClub, insertClubLeader, insertMemberClubAffiliation, insertClubMemberReport,
  insertTag, createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7774');

const ADMIN = 'ccp-admin';
const PAST = isoDaysFromNow(-30);
const LONG_AGO = isoDaysFromNow(-900);

type MemberState = NonNullable<Parameters<typeof insertMember>[1]>;

/** Every state an account can be in, and whether that person still counts. */
const STATES: Array<{ state: string; counts: boolean; member: MemberState }> = [
  { state: 'living', counts: true, member: {} },
  {
    state: 'restricted', counts: true,
    member: { restricted_at: PAST, restricted_by: ADMIN, restriction_reason: 'Under review.' },
  },
  { state: 'deceased', counts: false, member: { is_deceased: 1, deceased_at: PAST } },
  {
    state: 'deceased with contact details scrubbed', counts: false,
    member: { is_deceased: 1, deceased_at: PAST, personal_data_purged_at: PAST },
  },
  {
    state: 'deleted and in the grace period', counts: false,
    member: { deleted_at: PAST, deletion_requested_at: PAST, deletion_grace_expires_at: isoDaysFromNow(30) },
  },
  { state: 'deleted and erased', counts: false, member: { deleted_at: PAST, personal_data_purged_at: PAST } },
  { state: 'still signing up', counts: false, member: { onboarding: 'none' } },
];

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
let n = 0;

const cookie = (): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`;

function person(state: MemberState): { id: string; name: string } {
  n += 1;
  const id = `ccp-person-${n}`;
  const name = `Quillon Marchbanks${n}`;
  insertMember(db, { id, slug: `ccp_person_${n}`, display_name: name, login_email: `${id}@example.com`, ...state });
  return { id, name };
}

function club(status: 'active' | 'inactive' = 'active'): string {
  n += 1;
  const tag = `#club_finland_ccp_${n}`;
  // A town of its own, so no scenario pairs with another's as a duplicate.
  return insertClub(db, {
    id: `ccp-club-${n}`, name: `Ccp Club ${n}`, city: `Ccptown${n}`, country: 'Finland', status,
    hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'club' }),
  });
}

function belongsAndLeads(memberId: string, clubId: string): void {
  insertMemberClubAffiliation(db, memberId, clubId, { created_at: LONG_AGO });
  insertClubLeader(db, { club_id: clubId, member_id: memberId, created_at: LONG_AGO });
}

const statusOf = (id: string): string =>
  (db.prepare('SELECT status FROM clubs WHERE id = ?').get(id) as { status: string }).status;
const leadsAt = (memberId: string): string[] =>
  (db.prepare('SELECT club_id FROM club_leaders WHERE member_id = ?').all(memberId) as Array<{ club_id: string }>)
    .map((r) => r.club_id);
const belongsAt = (memberId: string): string[] =>
  (db.prepare('SELECT club_id FROM member_club_affiliations WHERE member_id = ? AND is_current = 1')
    .all(memberId) as Array<{ club_id: string }>).map((r) => r.club_id);

function post(path: string, body: Record<string, string>) {
  return request(createApp()).post(path).set('Cookie', cookie()).type('form').send(body);
}

const combine = (kept: string, extra: string) => post('/admin/club-cleanup/combine/confirm', {
  first: `club:${kept}`, second: `club:${extra}`, keep: `club:${kept}`, reason: 'One club under two names.',
});
const combinedCounts = (extra: string) => (JSON.parse((db.prepare(
  "SELECT metadata_json FROM audit_entries WHERE action_type = 'admin.club_cleanup.combine' AND entity_id = ?",
).get(extra) as { metadata_json: string }).metadata_json) as {
  counts: { members: number; coLeaders: number; coLeadersSteppedDown: number };
}).counts;

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  insertMember(db, { id: ADMIN, slug: 'ccp_admin', login_email: 'ccp-admin@example.com', is_admin: 1 });
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe.each(STATES)('a club whose one member and co-leader is $state', ({ counts, member }) => {
  // Defect caught: a club nobody living belongs to can never be archived; or
  // one somebody restricted still belongs to is archived under them.
  it('can be archived only when that person no longer counts, and keeps their rows', async () => {
    const who = person(member);
    const clubId = club();
    belongsAndLeads(who.id, clubId);

    const res = await post(`/admin/club-cleanup/${clubId}/resolve`, {
      action: 'archive', predicate: 'leaderless_active', reasonText: '',
    });
    expect(res.status).toBe(counts ? 422 : 303);
    expect(statusOf(clubId)).toBe(counts ? 'active' : 'archived');
    expect(leadsAt(who.id)).toEqual([clubId]);
    expect(belongsAt(who.id)).toEqual([clubId]);
  });

  // Defect caught: the club record promises an email to somebody who gets none.
  it('shows them among the people told of a correction only when they will be told', async () => {
    const who = person(member);
    const clubId = club();
    belongsAndLeads(who.id, clubId);

    const page = await request(createApp()).get(`/admin/clubs/${clubId}`).set('Cookie', cookie());
    expect(page.status).toBe(200);
    expect(page.text.includes(`href="/admin/members/${who.id}"`)).toBe(counts);
  });

  // Defect caught: combining counts the departed as people moved, or brings a
  // club with nobody in it back to the public list. Their rows move all the same.
  it('is counted, and reopens an inactive club it is combined into, only when they count', async () => {
    const who = person(member);
    const kept = club('inactive');
    const extra = club('inactive');
    belongsAndLeads(who.id, extra);

    expect((await combine(kept, extra)).status).toBe(303);
    expect(combinedCounts(extra)).toMatchObject({
      members: counts ? 1 : 0, coLeaders: counts ? 1 : 0, coLeadersSteppedDown: 0,
    });
    expect(statusOf(kept)).toBe(counts ? 'active' : 'inactive');
    expect(db.prepare(
      "SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'club_combined_member'",
    ).get(who.id)).toEqual({ n: counts ? 1 : 0 });
    expect(belongsAt(who.id)).toEqual([kept]);
    expect(leadsAt(who.id)).toEqual([kept]);
  });

  // Defect caught: the page that confirms removing a co-leader shows an
  // internal id where the person's name belongs.
  it('is named when an administrator removes them, whatever became of the account', async () => {
    const who = person(member);
    const clubId = club();
    belongsAndLeads(who.id, clubId);

    const page = await post(`/admin/clubs/${clubId}/leadership/demote`, {
      member_id: who.id, mode: 'to_member', reason: '',
    });
    expect(page.status).toBe(200);
    expect(/class="card-title">([^<]*)</.exec(page.text)?.[1]).toBe(who.name);
  });
});

describe('the co-leaders an administrator can remove, on the leadership page', () => {
  // Defect caught: the page counts no co-leader and then names one, with
  // nothing to say why that person does not count; or it says a living
  // co-leader is gone.
  it('marks one who died or deleted their account, once, and nobody else', async () => {
    const clubId = club();
    const expected: Record<string, string[]> = {};
    const seed = (member: MemberState, badges: string[]): void => {
      const who = person(member);
      belongsAndLeads(who.id, clubId);
      expected[who.name] = badges;
    };
    const badgesFor: Record<string, string[]> = {
      living: ['Co-leader'],
      restricted: ['Co-leader'],
      deceased: ['Co-leader', 'Deceased'],
      'deceased with contact details scrubbed': ['Co-leader', 'Deceased'],
      'deleted and in the grace period': ['Co-leader', 'Deleted'],
      'deleted and erased': ['Co-leader', 'Deleted'],
    };
    for (const { state, member } of STATES) if (badgesFor[state]) seed(member, badgesFor[state]);
    seed({ is_deceased: 1, deceased_at: PAST, deleted_at: PAST }, ['Co-leader', 'Deceased']);

    const page = await request(createApp()).get(`/admin/clubs/${clubId}/leadership`).set('Cookie', cookie());
    expect(page.status).toBe(200);
    expect(page.text).toContain('Current Leadership (2/5)');
    const list = page.text.slice(0, page.text.indexOf('id="assign-coleader-form"'));
    const shown = Object.fromEntries(
      [...list.matchAll(/<div class="card-title">([^<]*?) ?(<span[\s\S]*?)<\/div>/g)].map((m) => [
        m[1].trim(), [...m[2].matchAll(/<span class="badge">([^<]*)<\/span>/g)].map((b) => b[1]),
      ]),
    );
    expect(shown).toEqual(expected);
  });
});

describe('a departed co-leader of a club combined into one that is full', () => {
  // Defect caught: the record that somebody once led the club is deleted, or
  // the person is reported as having stepped down.
  it('keeps their leadership row on the kept club and is not counted as stepping down', async () => {
    const kept = club();
    for (let i = 0; i < 5; i += 1) belongsAndLeads(person({}).id, kept);
    const extra = club();
    const gone = person({ is_deceased: 1, deceased_at: PAST });
    const living = person({});
    belongsAndLeads(gone.id, extra);
    belongsAndLeads(living.id, extra);

    expect((await combine(kept, extra)).status).toBe(303);
    expect(combinedCounts(extra)).toMatchObject({ members: 1, coLeaders: 0, coLeadersSteppedDown: 1 });
    expect(leadsAt(gone.id)).toEqual([kept]);
    expect(leadsAt(living.id)).toEqual([]);
  });
});

describe('a member report whose author has since died', () => {
  // Defect caught: the administrator is told a dead person is a current member
  // of the club; or the report stops surfacing because its author died.
  it('still reaches the administrator, with the author as a former member', async () => {
    const { clubCleanupService } = await import('../../src/services/clubCleanupService');
    const labelFor = (state: MemberState): string | null | undefined => {
      const reporter = person(state);
      const other = person({});
      const clubId = club();
      for (const m of [reporter, other]) insertMemberClubAffiliation(db, m.id, clubId, { created_at: LONG_AGO });
      insertClubMemberReport(db, { club_id: clubId, member_id: reporter.id });
      const item = clubCleanupService.getCleanupQueuePage().content.itemGroups.flatMap((g) => g.items)
        .find((i) => i.clubId === clubId && i.predicate === 'member_report');
      return item?.memberReports?.find((r) => r.displayName === reporter.name)?.linkLabel;
    };
    expect(labelFor({ is_deceased: 1, deceased_at: PAST })).toBe('former member');
    expect(labelFor({})).toBe('current member');
  });
});
