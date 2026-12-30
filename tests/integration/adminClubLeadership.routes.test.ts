/**
 * Admin club-leadership contract on the per-club leadership page: assigning a
 * co-leader from the member base creates the missing affiliation, supersedes
 * provisional bootstrap rows, and audit-logs any reason given; a member co-leads at
 * most three clubs; five co-leaders is a hard limit; a member already holding
 * three other clubs is refused a fourth; an archived club takes no co-leader,
 * while an inactive one is revived; a reason is optional, and the form for a
 * club with no co-leader starts with one that can be cleared; removal can
 * strip the affiliation, and when that was the member's main club makes the
 * surviving club they joined earliest main. The list of clubs needing a leader lives in the club
 * cleanup queue, not here. Non-admins never reach any of it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertClub, createTestSessionJwt, insertClubBootstrapLeader, insertMemberClubAffiliation,
  insertClubLeader, insertMemberTierGrant, insertActivePlayerGrant,
} from '../fixtures/factories';
import { flashCookieOf } from '../fixtures/flashCookie';
import { isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('3081');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
// Imported after setTestEnv, like the app itself: a static import would open the
// database module against the developer's own path before the test path is set.
let leadershipService: typeof import('../../src/services/adminClubLeadershipService').adminClubLeadershipService;
let ServiceUnavailableError: typeof import('../../src/services/serviceErrors').ServiceUnavailableError;

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: 'acl-admin', slug: 'acl_admin', login_email: 'acl-admin@example.com', is_admin: 1 });
  insertMember(db, { id: 'acl-admin2', slug: 'acl_admin2', login_email: 'acl-admin2@example.com', is_admin: 1 });
  createApp = await importApp();
  ({ adminClubLeadershipService: leadershipService } = await import(
    '../../src/services/adminClubLeadershipService'
  ));
  ({ ServiceUnavailableError } = await import('../../src/services/serviceErrors'));
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

const adminCookie = () => `__Host-footbag_session=${createTestSessionJwt({ memberId: 'acl-admin', role: 'admin' })}`;
const admin2Cookie = () => `__Host-footbag_session=${createTestSessionJwt({ memberId: 'acl-admin2', role: 'admin' })}`;

/** Follow a post-redirect-get the way a browser does, carrying the flash back. */
async function landedOn(res: { headers: Record<string, string>; get(h: string): string[] | string | undefined }, cookie: string) {
  return request(createApp())
    .get(res.headers.location)
    .set('Cookie', [cookie, flashCookieOf(res)].filter(Boolean).join('; '));
}

function assignAuditCount(clubId: string): number {
  return (db.prepare(
    "SELECT COUNT(*) AS c FROM audit_entries WHERE entity_id = ? AND action_type = 'club.admin_leader_assigned'",
  ).get(clubId) as { c: number }).c;
}

/** The details of the club's one audit entry of this kind. */
function auditMetadata(actionType: string, clubId: string): Record<string, unknown> {
  const rows = db.prepare('SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?')
    .all(clubId, actionType) as Array<{ metadata_json: string }>;
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0].metadata_json) as Record<string, unknown>;
}

describe('reporting the outcome', () => {
  it('an assign says the co-leader was added, and a second assign by the same admin says it again without writing', async () => {
    // Defect caught: the admin lands back on the page with no word that the
    // assign happened, or a double submit is drawn as a red refusal.
    const clubId = seedClub();
    const m = seedMember();
    const first = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: m, reason: 'Leadership gap remediation.' });
    expect(first.status).toBe(303);
    const shown = await landedOn(first, adminCookie());
    expect(shown.status).toBe(200);
    expect(shown.text).toContain('<div class="form-success-banner" role="status">Co-leader added.</div>');

    const again = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: m, reason: 'Leadership gap remediation.' });
    expect(again.status).toBe(303);
    const shownAgain = await landedOn(again, adminCookie());
    expect(shownAgain.text).toContain('<div class="form-success-banner" role="status">Co-leader added.</div>');
    expect(leaders(clubId)).toHaveLength(1);
    expect(assignAuditCount(clubId)).toBe(1);
  });

  it('a member another admin already made co-leader reads as informational, and nothing is written', async () => {
    // Defect caught: another admin's earlier act painted as this admin's
    // refusal, or claimed as this admin's own success.
    const clubId = seedClub();
    const m = seedMember();
    await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: m, reason: 'Leadership gap remediation.' });
    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', admin2Cookie()).type('form')
      .send({ member_id: m, reason: 'Also noticed the gap.' });
    expect(res.status).toBe(303);
    const shown = await landedOn(res, admin2Cookie());
    expect(shown.text).toContain('<p class="form-notice" role="status">That member already co-leads this club.</p>');
    expect(shown.text).not.toContain('Co-leader added.');
    expect(assignAuditCount(clubId)).toBe(1);
  });

  it('a demote says which of the two things it did', async () => {
    // Defect caught: the two demote modes report the same sentence, so an
    // admin cannot tell from the page whether the member left the club.
    for (const [mode, sentence] of [
      ['to_member', 'Leader stepped down to member.'],
      ['remove_affiliation', 'Leader removed from the club.'],
    ] as const) {
      const clubId = seedClub();
      const m = seedMember();
      await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie()).type('form')
        .send({ member_id: m, reason: 'setup' });
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/demote/confirm`)
        .set('Cookie', adminCookie()).type('form')
        .send({ member_id: m, mode, reason: 'Unreachable for a year.' });
      expect(res.status).toBe(303);
      const shown = await landedOn(res, adminCookie());
      expect(shown.text, mode).toContain(`<div class="form-success-banner" role="status">${sentence}</div>`);
    }
  });
});

let _n = 0;
function seedClub(status: 'active' | 'inactive' | 'archived' = 'active'): string {
  _n += 1;
  const clubId = `acl-club-${_n}`;
  insertClub(db, { id: clubId, name: `ACL Club ${_n}`, status });
  return clubId;
}
function clubStatus(clubId: string): string {
  return (db.prepare('SELECT status FROM clubs WHERE id = ?').get(clubId) as { status: string }).status;
}
function currentClubs(memberId: string): Array<{ club_id: string; is_primary: number }> {
  return db.prepare(
    'SELECT club_id, is_primary FROM member_club_affiliations WHERE member_id = ? AND is_current = 1 ORDER BY club_id',
  ).all(memberId) as Array<{ club_id: string; is_primary: number }>;
}
/** A member who can co-lead: Tier 1 unless said otherwise, because leading a club takes Tier 1 benefits. */
function seedMember(o: { tier?: 'tier0' | 'tier1' } = {}): string {
  _n += 1;
  const id = `acl-mem-${_n}`;
  insertMember(db, { id, slug: `acl_mem_${_n}`, login_email: `${id}@example.com`, display_name: `ACL Member ${_n}`, email_visibility: 'members' });
  if (o.tier !== 'tier0') giveTier1(id);
  return id;
}
function giveTier1(memberId: string): void {
  insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
}
/**
 * An affiliation whose join time is the given instant. The factory stamps its
 * rows from the clock, so the clock is held at that instant for the insert
 * alone and released before any request runs.
 */
function insertAffiliationJoinedAt(
  iso: string,
  memberId: string,
  clubId: string,
  overrides: Parameters<typeof insertMemberClubAffiliation>[3] = {},
): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(iso));
    insertMemberClubAffiliation(db, memberId, clubId, overrides);
  } finally {
    vi.useRealTimers();
  }
}
function leaders(clubId: string): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM club_leaders WHERE club_id = ? ORDER BY role').all(clubId) as Array<Record<string, unknown>>;
}

describe('access', () => {
  it('non-admins never reach the surface', async () => {
    const member = seedMember();
    const clubId = seedClub();
    const res = await request(createApp())
      .get(`/admin/clubs/${clubId}/leadership`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: member })}`);
    expect(res.status).toBe(403);
  });
});

describe('one list of clubs needing a leader', () => {
  // Defect caught: a second list of leaderless clubs survives beside the
  // cleanup queue, so admins work two lists that can disagree. The detail page
  // proves the admin session reaches a real club page beside it.
  it('the retired leadership list answers not found, and the club page leads back to the cleanup queue', async () => {
    const clubId = seedClub();
    const gone = await request(createApp()).get('/admin/clubs/leadership').set('Cookie', adminCookie());
    expect(gone.status).toBe(404);

    const detail = await request(createApp()).get(`/admin/clubs/${clubId}/leadership`).set('Cookie', adminCookie());
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('href="/admin/club-cleanup"');
    expect(detail.text).not.toContain('href="/admin/clubs/leadership"');
  });
});

describe('assign', () => {
  // The error page is the club's own detail page, so rendering it means loading
  // the club again. When the club is the thing that does not exist that load
  // throws a second time from inside the handler's catch, where nothing catches
  // it, and the visitor gets a server error where the same id answers 404 on a
  // GET.
  it('answers not-found for an unknown club id rather than a server error', async () => {
    const memberId = seedMember();
    const res = await request(createApp())
      .post('/admin/clubs/club-that-does-not-exist/leadership/assign')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: memberId, reason: 'Leadership gap remediation.' });
    expect(res.status).toBe(404);
  });

  // Defect caught: the form still accepts a typed profile handle, so the admin
  // is asked for something nobody knows instead of choosing the member by name.
  it('refuses a profile handle posted in place of the chosen member, assigning nobody', async () => {
    const clubId = seedClub();
    const memberId = seedMember();
    const slug = (db.prepare('SELECT slug FROM members WHERE id = ?').get(memberId) as { slug: string }).slug;
    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: slug, reason: 'Leadership gap remediation.' });
    expect(res.status).toBe(422);
    expect(leaders(clubId)).toHaveLength(0);
  });

  // Defect caught: the club's own members cannot be chosen without a search,
  // or choosing one does not carry them into the assign form.
  it('offers the club\'s members who are not co-leaders as ready choices that fill the form', async () => {
    const clubId = seedClub();
    const member = seedMember();
    insertMemberClubAffiliation(db, member, clubId, { is_primary: 1 });
    const page = await request(createApp()).get(`/admin/clubs/${clubId}/leadership`).set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).toContain(`name="pick" value="choose:leader:${member}"`);

    const chose = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ pick: `choose:leader:${member}`, pick_q: '', reason: 'Steps up.' });
    expect(chose.status).toBe(200);
    expect(chose.text).toContain(`<input type="hidden" name="member_id" value="${member}" form="assign-coleader-form" />`);
    expect(chose.text).toMatch(/id="assign_reason" name="reason" value="Steps up\."/);
    expect(leaders(clubId)).toHaveLength(0);
  });

  // Defect caught: the page offers a button to make someone recorded as
  // deceased a co-leader of their old club.
  it('offers a living member of the club as a ready choice, and never a deceased one', async () => {
    const clubId = seedClub();
    const living = seedMember();
    insertMemberClubAffiliation(db, living, clubId, { is_primary: 1 });
    insertMember(db, {
      id: 'acl-departed', slug: 'acl_departed', login_email: 'acl-departed@example.com',
      display_name: 'Dee Departed', is_deceased: 1,
    });
    insertMemberClubAffiliation(db, 'acl-departed', clubId, { is_primary: 1 });
    const page = await request(createApp()).get(`/admin/clubs/${clubId}/leadership`).set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).toContain(`name="pick" value="choose:leader:${living}"`);
    expect(page.text).not.toContain('Dee Departed');
  });

  // Defect caught: a member without Tier 1 benefits is put in charge of a club,
  // is offered for it and then refused, or loses out though Active Player
  // status gives them those benefits; or one who already leads and has since
  // lapsed turns a repeated assignment into a refusal.
  it('takes only a member with Tier 1 benefits, offering no other and saying how to get them', async () => {
    const clubId = seedClub();
    const without = seedMember({ tier: 'tier0' });
    const lapsed = seedMember({ tier: 'tier0' });
    insertActivePlayerGrant(db, { member_id: lapsed, new_active_player_expires_at: isoDaysFromNow(-2) });
    const active = seedMember({ tier: 'tier0' });
    insertActivePlayerGrant(db, { member_id: active, new_active_player_expires_at: isoDaysFromNow(60) });
    for (const m of [without, lapsed, active]) insertMemberClubAffiliation(db, m, clubId, { is_primary: 1 });
    const path = `/admin/clubs/${clubId}/leadership`;
    const send = (body: Record<string, string>) => request(createApp())
      .post(`${path}/assign`).set('Cookie', adminCookie()).type('form').send(body);
    const offered = (text: string) => [without, lapsed, active].filter((m) => text.includes(`value="choose:leader:${m}"`));

    expect(offered((await request(createApp()).get(path).set('Cookie', adminCookie())).text)).toEqual([active]);
    for (const m of [without, lapsed, active]) {
      const found = await send({ pick: 'search:leader', pick_q: `${m}@example.com`, reason: '' });
      const results = found.text.split('class="search-box-results"')[1]?.split('</section>')[0].split('id="assign_reason"')[0] ?? '';
      expect(offered(results), m).toEqual(m === active ? [active] : []);
    }

    for (const m of [without, lapsed]) {
      const refused = await send({ member_id: m, reason: 'Steps up.' });
      expect(refused.status).toBe(422);
      expect(refused.text).toContain('class="form-error-banner"');
      expect(refused.text).toContain('Tier 1');
    }
    expect(leaders(clubId)).toHaveLength(0);
    expect(assignAuditCount(clubId)).toBe(0);

    expect((await send({ member_id: active, reason: 'Steps up.' })).status).toBe(303);
    insertActivePlayerGrant(db, {
      member_id: active, change_type: 'expire', old_active_player_expires_at: isoDaysFromNow(60), new_active_player_expires_at: null,
      created_at: isoDaysFromNow(1),
    });
    expect((await send({ member_id: active, reason: 'Steps up.' })).status).toBe(303);
    expect(leaders(clubId)).toHaveLength(1);
  });

  // Defect caught: the search offers a member who already co-leads the club or
  // one recorded as deceased, either of whom the assignment then refuses.
  it('searches by name, leaving out current co-leaders and deceased members', async () => {
    const clubId = seedClub();
    const named = (id: string, name: string, extra: { is_deceased?: 0 | 1 } = {}) => {
      insertMember(db, { id, slug: id.replace(/-/g, '_'), login_email: `${id}@example.com`, display_name: name, ...extra });
      giveTier1(id);
    };
    named('acl-sitta-sitting', 'Sitta Sitting');
    insertClubLeader(db, { club_id: clubId, member_id: 'acl-sitta-sitting' });
    named('acl-sitta-free', 'Sitta Free');
    named('acl-sitta-gone', 'Sitta Gone', { is_deceased: 1 });
    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ pick: 'search:leader', pick_q: 'Sitta', reason: '' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('value="choose:leader:acl-sitta-free"');
    expect(res.text).not.toContain('value="choose:leader:acl-sitta-sitting"');
    expect(res.text).not.toContain('value="choose:leader:acl-sitta-gone"');
  });

  it('assigns from the member base, creates the affiliation, supersedes bootstrap rows, audits with reason', async () => {
    const clubId = seedClub();
    const memberId = seedMember();
    // A provisional bootstrap candidate that must be superseded.
    insertClubBootstrapLeader(db, {
      id: `acl-cbl-${_n}`,
      club_id: clubId,
      legacy_member_id: 'LM-acl',
      role: 'leader',
      status: 'provisional',
      confidence_score: 0.8,
    });

    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: memberId, reason: 'Leadership gap remediation.' });
    expect(res.status).toBe(303);

    const rows = leaders(clubId);
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('co-leader');

    const aff = db.prepare(
      'SELECT * FROM member_club_affiliations WHERE member_id = ? AND club_id = ? AND is_current = 1',
    ).get(memberId, clubId) as Record<string, unknown>;
    expect(aff).toBeDefined();
    expect(aff.source).toBe('admin');

    const cbl = db.prepare('SELECT status FROM club_bootstrap_leaders WHERE club_id = ?').get(clubId) as { status: string };
    expect(cbl.status).toBe('superseded');

    const audit = db.prepare(
      `SELECT reason_text FROM audit_entries WHERE action_type = 'club.admin_leader_assigned' AND entity_id = ?`,
    ).get(clubId) as { reason_text: string };
    expect(audit.reason_text).toBe('Leadership gap remediation.');
  });

  // Defect caught: an administrator undoing a mistaken assignment cannot tell
  // from the log whether the member was in the club before it, so cannot tell
  // whether to leave them there.
  it('records whether the assignment also put the member in the club, and whether as their primary', async () => {
    const already = seedClub();
    const member = seedMember();
    insertMemberClubAffiliation(db, member, already, { is_primary: 1 });
    const second = seedClub();
    const newcomer = seedMember();
    const first = seedClub();
    const returning = seedMember();
    const returned = seedClub();
    insertMemberClubAffiliation(db, returning, returned, { is_current: 0, is_primary: 0 });

    for (const [clubId, memberId, recorded] of [
      [already, member, { affiliation_added: false }],
      [second, member, { affiliation_added: true, is_primary: 0 }],
      [first, newcomer, { affiliation_added: true, is_primary: 1 }],
      [returned, returning, { affiliation_added: true, is_primary: 1 }],
    ] as const) {
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie()).type('form')
        .send({ member_id: memberId, reason: 'setup' });
      expect(res.status).toBe(303);
      expect(auditMetadata('club.admin_leader_assigned', clubId)).toEqual({
        member_id: memberId, role: 'co-leader', leadership_count_before: 0, ...recorded,
      });
    }
  });

  it('assigning a second co-leader adds them as an equal co-leader (no demote)', async () => {
    const clubId = seedClub();
    const first = seedMember();
    const second = seedMember();
    for (const m of [first, second]) {
      await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ member_id: m, reason: 'setup' });
    }

    const rows = leaders(clubId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.role === 'co-leader')).toBe(true);
  });

  // Defect caught: an admin cannot give a member co-leading two clubs a third,
  // below the three-club co-lead limit; or can give a member co-leading three
  // clubs a fourth.
  it('assigns a member co-leading two clubs to a third, and refuses a fourth', async () => {
    const [clubA, clubB, clubC, clubD] = [seedClub(), seedClub(), seedClub(), seedClub()];
    const m = seedMember();
    for (const clubId of [clubA, clubB, clubC]) {
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ member_id: m, reason: 'setup' });
      expect(res.status).toBe(303);
      expect(leaders(clubId).map((r) => r.member_id)).toEqual([m]);
    }

    const res = await request(createApp())
      .post(`/admin/clubs/${clubD}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, reason: 'fourth club' });
    expect(res.status).toBe(422);
    expect(leaders(clubD)).toHaveLength(0);
    expect(currentClubs(m).map((r) => r.club_id).sort()).toEqual([clubA, clubB, clubC].sort());
    expect(assignAuditCount(clubD)).toBe(0);
  });

  // Defect caught: an admin gives a club a sixth co-leader, by an override
  // field or by any submitted reason, past the hard limit of five.
  it('refuses a sixth co-leader at five, whatever the form carries, and offers no override field', async () => {
    const clubId = seedClub();
    for (let i = 0; i < 4; i++) {
      const m = seedMember();
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ member_id: m, reason: 'setup' });
      expect(res.status).toBe(303);
    }
    // The fifth lands: the limit is five, not four.
    const fifth = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: seedMember(), reason: 'setup' });
    expect(fifth.status).toBe(303);
    expect(leaders(clubId)).toHaveLength(5);

    const refused = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: seedMember(), reason: 'growth', cap_override_reason: 'Large active club; board approved.' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('This club already has 5 co-leaders, the most a club can have.');
    expect(refused.text).not.toContain('cap_override_reason');
    expect(leaders(clubId)).toHaveLength(5);
    expect(assignAuditCount(clubId)).toBe(5);
  });

  // Defect caught: a co-leader who has died still counts toward five, so a
  // club whose leader died can never be given a replacement at the limit; or
  // the leadership page reads 6/5 beside a limit that counts five.
  it('does not count a deceased co-leader toward five, on the limit or on the page', async () => {
    const clubId = seedClub();
    const gone = 'acl-mem-deceased';
    insertMember(db, { id: gone, slug: 'acl_mem_deceased', login_email: `${gone}@example.com`, is_deceased: 1 });
    insertClubLeader(db, { club_id: clubId, member_id: gone });
    for (let i = 0; i < 5; i++) {
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ member_id: seedMember(), reason: 'setup' });
      expect(res.status).toBe(303);
    }
    expect(leaders(clubId)).toHaveLength(6);

    const page = await request(createApp())
      .get(`/admin/clubs/${clubId}/leadership`)
      .set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).toContain('Current Leadership (5/5)');

    const refused = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: seedMember(), reason: 'setup' });
    expect(refused.status).toBe(422);
    expect(leaders(clubId)).toHaveLength(6);
  });

  // Defect caught: admin assignment puts a member already in three clubs on a
  // fourth club's roster, past the three-club limit every member path holds;
  // or refuses a member in two clubs who has room for a third.
  it('refuses a member who already holds three other current clubs, and accepts one who holds two', async () => {
    const clubId = seedClub();
    const full = seedMember();
    insertMemberClubAffiliation(db, full, seedClub(), { is_primary: 1 });
    insertMemberClubAffiliation(db, full, seedClub(), { is_primary: 0 });
    insertMemberClubAffiliation(db, full, seedClub(), { is_primary: 0 });

    const refused = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: full, reason: 'Leadership gap remediation.' });
    expect(refused.status).toBe(422);
    expect(leaders(clubId)).toHaveLength(0);
    expect(currentClubs(full)).toHaveLength(3);

    const two = seedMember();
    insertMemberClubAffiliation(db, two, seedClub(), { is_primary: 1 });
    insertMemberClubAffiliation(db, two, seedClub(), { is_primary: 0 });
    const accepted = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: two, reason: 'Leadership gap remediation.' });
    expect(accepted.status).toBe(303);
    expect(currentClubs(two)).toHaveLength(3);
  });

  // Defect caught: the three-club refusal also catches a member whose third
  // club is this one, so an admin cannot make a current member its leader.
  it('a member holding three clubs, one of them this club, can be made its co-leader', async () => {
    const clubId = seedClub();
    const m = seedMember();
    insertMemberClubAffiliation(db, m, seedClub(), { is_primary: 1 });
    insertMemberClubAffiliation(db, m, seedClub(), { is_primary: 0 });
    insertMemberClubAffiliation(db, m, clubId, { is_primary: 0 });
    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, reason: 'Leadership gap remediation.' });
    expect(res.status).toBe(303);
    expect(leaders(clubId)).toHaveLength(1);
  });

  // Defect caught: staffing an archived club brings it back to active,
  // although archiving is final.
  it('refuses an archived club and leaves it archived, while an inactive club is revived', async () => {
    const archived = seedClub('archived');
    const refused = await request(createApp())
      .post(`/admin/clubs/${archived}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: seedMember(), reason: 'Someone asked for it back.' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('This club is archived, which is final');
    expect(clubStatus(archived)).toBe('archived');
    expect(leaders(archived)).toHaveLength(0);

    const inactive = seedClub('inactive');
    const revived = await request(createApp())
      .post(`/admin/clubs/${inactive}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: seedMember(), reason: 'Back in action.' });
    expect(revived.status).toBe(303);
    expect(clubStatus(inactive)).toBe('active');
  });
});

describe('the reasons are optional, and cleaned before they are stored', () => {
  function assign(clubId: string, form: Record<string, string>) {
    return request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(form);
  }

  // Defect caught: a reason that is only markup is stored as a blank one, or a
  // real reason is recorded with its markup and control characters.
  it('stores a markup-only reason as none, and a real one cleaned', async () => {
    const bare = seedClub();
    expect((await assign(bare, { member_id: seedMember(), reason: '<b></b>' })).status).toBe(303);
    expect(leaders(bare)).toHaveLength(1);
    expect(db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'club.admin_leader_assigned' AND entity_id = ?",
    ).all(bare)).toEqual([{ reason_text: null }]);

    const clubId = seedClub();
    const memberId = seedMember();
    const done = await assign(clubId, { member_id: memberId, reason: 'Gap <b>remediation</b>\u0085 now' });
    expect(done.status).toBe(303);
    const audit = db.prepare(
      `SELECT reason_text FROM audit_entries WHERE action_type = 'club.admin_leader_assigned' AND entity_id = ?`,
    ).all(clubId) as Array<{ reason_text: string }>;
    expect(audit).toEqual([{ reason_text: 'Gap remediation now' }]);
  });

  // Defect caught: an administrator filling a leaderless club retypes what the
  // site knows, a reason they cleared comes back and is recorded against them,
  // a club that has a co-leader is recorded as having had none, or pressing
  // Assign with nobody chosen is not answered on the form.
  it('starts with the known reason only for a club with no co-leader, and keeps it cleared', async () => {
    const clubId = seedClub();
    const chosen = seedMember();
    const shownReason = (html: string) => /id="assign_reason" name="reason" value="([^"]*)"/.exec(html)?.[1];
    const page = () => request(createApp()).get(`/admin/clubs/${clubId}/leadership`).set('Cookie', adminCookie());
    expect(shownReason((await page()).text)).toBe('The club had no co-leader.');

    const picked = await assign(clubId, { pick: `choose:leader:${chosen}`, pick_q: '', member_id: '', reason: '' });
    expect(picked.status).toBe(200);
    expect(shownReason(picked.text)).toBe('');
    const refused = await assign(clubId, { member_id: '', reason: '' });
    expect(refused.status).toBe(422);
    expect(shownReason(refused.text)).toBe('');

    expect((await assign(clubId, { member_id: chosen, reason: '' })).status).toBe(303);
    expect(db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'club.admin_leader_assigned' AND entity_id = ?",
    ).all(clubId)).toEqual([{ reason_text: null }]);
    expect(shownReason((await page()).text)).toBe('');
  });
});

describe('demote', () => {
  // Defect caught: removing a co-leader is refused for want of a reason, or
  // records a blank one.
  it('steps a co-leader down with no reason, storing none', async () => {
    const clubId = seedClub();
    const m = seedMember();
    insertClubLeader(db, { club_id: clubId, member_id: m });
    const body = { member_id: m, mode: 'to_member', reason: '  ' };
    const step = (path: string) => request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/${path}`)
      .set('Cookie', adminCookie()).type('form').send(body);

    const preview = await step('demote');
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await step('demote/confirm')).status).toBe(303);
    expect(leaders(clubId)).toHaveLength(0);
    expect(db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'club.admin_leader_demoted' AND entity_id = ?",
    ).all(clubId)).toEqual([{ reason_text: null }]);
  });

  it('remove_affiliation previews first, then strips the roster row too', async () => {
    const clubId = seedClub();
    const m = seedMember();
    await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, reason: 'setup' });

    // Removing the affiliation ends their membership of the club, so it is
    // shown before it is done, like every other admin write on a person.
    const preview = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/demote`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, mode: 'remove_affiliation', reason: 'Unreachable for a year.' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('stop being a member of this club');
    expect(leaders(clubId)).toHaveLength(1);

    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/demote/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, mode: 'remove_affiliation', reason: 'Unreachable for a year.' });
    expect(res.status).toBe(303);
    expect(leaders(clubId)).toHaveLength(0);
    const aff = db.prepare(
      'SELECT is_current FROM member_club_affiliations WHERE member_id = ? AND club_id = ?',
    ).get(m, clubId) as { is_current: number };
    expect(aff.is_current).toBe(0);
  });

  // Defect caught: removing a member's main club leaves them holding current
  // clubs with no main club at all, or with the wrong one: the survivor they
  // joined earliest is the one that becomes main.
  it('removal makes a lone surviving club main, and with two left makes the earliest-joined main', async () => {
    const lone = seedMember();
    const loneLed = seedClub();
    const loneOther = seedClub();
    insertMemberClubAffiliation(db, lone, loneLed, { is_primary: 1 });
    insertMemberClubAffiliation(db, lone, loneOther, { is_primary: 0 });
    await request(createApp())
      .post(`/admin/clubs/${loneLed}/leadership/assign`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: lone, reason: 'setup' });
    const loneRes = await request(createApp())
      .post(`/admin/clubs/${loneLed}/leadership/demote/confirm`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: lone, mode: 'remove_affiliation', reason: 'Unreachable for a year.' });
    expect(loneRes.status).toBe(303);
    expect(currentClubs(lone)).toEqual([{ club_id: loneOther, is_primary: 1 }]);

    // Joined in the order led, earlier, later. The later club's affiliation id
    // sorts first, so only the join time can make the earlier one main.
    const many = seedMember();
    const led = seedClub();
    const earlier = seedClub();
    const later = seedClub();
    insertAffiliationJoinedAt('2026-01-01T00:00:00.000Z', many, led, { id: 'mca-acl-z-led', is_primary: 1 });
    insertAffiliationJoinedAt('2026-02-01T00:00:00.000Z', many, earlier, { id: 'mca-acl-y-earlier' });
    insertAffiliationJoinedAt('2026-03-01T00:00:00.000Z', many, later, { id: 'mca-acl-a-later' });
    await request(createApp())
      .post(`/admin/clubs/${led}/leadership/assign`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: many, reason: 'setup' });
    expect(leaders(led)).toHaveLength(1);
    const res = await request(createApp())
      .post(`/admin/clubs/${led}/leadership/demote/confirm`)
      .set('Cookie', adminCookie()).type('form')
      .send({ member_id: many, mode: 'remove_affiliation', reason: 'Unreachable for a year.' });
    expect(res.status).toBe(303);
    const survivors = new Map(currentClubs(many).map((r) => [r.club_id, r.is_primary]));
    expect(Object.fromEntries(survivors)).toEqual({ [earlier]: 1, [later]: 0 });
  });

  // Defect caught: a removal changes which of a member's clubs is primary with
  // nothing in the log to say so, or claims a change where no membership ended.
  it('records the primary flag a removal cleared and the club it made primary, and neither when no membership ended', async () => {
    const seedLed = (memberId: string, isPrimary?: 0 | 1): string => {
      const clubId = seedClub();
      if (isPrimary !== undefined) insertMemberClubAffiliation(db, memberId, clubId, { is_primary: isPrimary });
      insertClubLeader(db, { club_id: clubId, member_id: memberId });
      return clubId;
    };
    const remove = async (clubId: string, memberId: string, mode = 'remove_affiliation') => {
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/demote/confirm`)
        .set('Cookie', adminCookie()).type('form')
        .send({ member_id: memberId, mode, reason: '' });
      expect(res.status).toBe(303);
      return auditMetadata('club.admin_leader_demoted', clubId);
    };

    const m = seedMember();
    const primary = seedLed(m, 1);
    const secondary = seedLed(m, 0);
    const survivor = seedClub();
    insertAffiliationJoinedAt('2026-01-01T00:00:00.000Z', m, survivor, { is_primary: 0 });
    expect(await remove(secondary, m)).toMatchObject({
      affiliation_ended: true, was_primary: 0, promoted_primary_club_id: null,
    });
    expect(await remove(primary, m)).toMatchObject({
      affiliation_ended: true, was_primary: 1, promoted_primary_club_id: survivor,
    });

    // Somebody can co-lead without a current membership, so removing them ends none.
    const unaffiliated = seedMember();
    const demoted = seedMember();
    for (const metadata of [
      await remove(seedLed(unaffiliated), unaffiliated),
      await remove(seedLed(demoted, 1), demoted, 'to_member'),
    ]) {
      expect(metadata['affiliation_ended']).toBe(false);
      expect(Object.keys(metadata)).not.toEqual(expect.arrayContaining(['was_primary']));
      expect(Object.keys(metadata)).not.toEqual(expect.arrayContaining(['promoted_primary_club_id']));
    }
  });

  it('an unrecognized demote mode is rejected (422), leaving the leadership intact', async () => {
    const clubId = seedClub();
    const m = seedMember();
    await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, reason: 'setup' });

    const res = await request(createApp())
      .post(`/admin/clubs/${clubId}/leadership/demote`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: m, mode: 'banish', reason: 'tampered mode' });
    expect(res.status).toBe(422);
    // The bogus mode neither removed the roster row nor the affiliation.
    expect(leaders(clubId)).toHaveLength(1);
  });
});

// Rebuilding the detail page to carry an inline error can itself fail. Only a
// club that is genuinely gone has no page to answer on; a database too busy to
// serve the reload is a temporary condition, and reporting it as a club that
// does not exist would send an admin looking for a deletion that never happened.
describe('a failed page reload keeps its own answer', () => {
  it('answers temporarily-unavailable when the reload finds the database busy', async () => {
    const clubId = seedClub();
    const spy = vi.spyOn(leadershipService, 'getClubLeadershipPage').mockImplementation(() => {
      throw new ServiceUnavailableError('database is busy');
    });
    try {
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/leadership/assign`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ member_id: '', reason: '' });
      expect(res.status).toBe(503);
    } finally {
      spy.mockRestore();
    }
  });
});
