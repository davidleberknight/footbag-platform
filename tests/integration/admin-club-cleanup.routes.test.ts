import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3974');

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import {
  insertMember,
  insertClub,
  insertClubViabilitySignal,
  insertLegacyClubCandidate,
  insertMemberClubAffiliation,
  createTestSessionJwt,
} from '../fixtures/factories';

const ADMIN_ID  = 'cleanup-admin-001';
const MEMBER_ID = 'cleanup-member-001';
const CLUB_ID   = 'cleanup-club-001';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, role: 'member' })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  insertMember(db, { id: ADMIN_ID,  slug: 'cleanup_admin',  display_name: 'Cleanup Admin', login_email: 'cleanup-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'cleanup_member', display_name: 'Cleanup Member', login_email: 'cleanup-member@example.com' });
  insertClub(db, { id: CLUB_ID, name: 'Dirty Club' });
  // Established at import, so the members reporting it inactive are
  // contradicted by the club's own record and an admin decides rather than the
  // rules. A club with no such record is settled and never reaches this queue.
  insertLegacyClubCandidate(db, { mapped_club_id: CLUB_ID, classification: 'pre_populate' });

  insertClubViabilitySignal(db, { member_id: MEMBER_ID, club_id: CLUB_ID, activity_signal: 'not_active' });
  insertClubViabilitySignal(db, { member_id: ADMIN_ID, club_id: CLUB_ID, activity_signal: 'not_active' });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /admin/club-cleanup', () => {
  it('unauthenticated -> 302', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/club-cleanup');
    expect(res.status).toBe(302);
  });

  it('non-admin -> 403', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/club-cleanup')
      .set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });

  it('admin -> 200 with cleanup queue', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Dirty Club');
  });

  it('renders the add-co-leader and contact-members controls for a leaderless active club', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    // The service shapes a showLeaderlessControls boolean per item; a leaderless
    // active club's row renders the add-co-leader link and the contact-members
    // form, so the template branches on that boolean rather than the predicate.
    expect(res.text).toContain(`/admin/clubs/${CLUB_ID}/leadership`);
    expect(res.text).toContain(`/admin/club-cleanup/${CLUB_ID}/contact-members`);
  });

  // A leaderless club is a tolerated state, so its row offers no demote and
  // nothing to dismiss. It does offer archive, because the queue is the only
  // surface in the product that archives a club, and a leaderless club an admin
  // has confirmed defunct would otherwise have no way to be retired at all.
  it('offers archive but not demote or dismiss on a leaderless row', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?category=leaderless_active')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Needs Leader');
    expect(res.text).toContain('value="archive"');
    expect(res.text).toContain('value="park"');
    expect(res.text).not.toContain('value="demote_inactive"');
    expect(res.text).not.toContain('value="dismiss"');
  });

  // Defect caught: the queue tells an administrator that only members' reports
  // make a club inactive, though the rules also act on clubs nobody reported.
  it('says of clubs with no co-leader only that the rules never act on that alone', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?category=leaderless_active')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('The rules never make a club inactive just because it has no co-leader.');
    expect(res.text).not.toContain('driven only by member-reported inactivity signals');
  });

  it('names the members whose latest answer was negative on the queue item', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    // Negative votes are rare and admins judge them by who cast them, so
    // the crowdsource item carries the reporter names (admin-only surface).
    expect(res.text).toContain('inactive per: Cleanup Admin, Cleanup Member');
  });
});

// A website that no longer works is a point against a club already in the queue,
// never what puts it there.
describe('a club whose website failed its check', () => {
  // Defect caught: the admin judging a club is not told its website is gone, is
  // told so of a working one, or a dead website alone asks for a decision.
  it('says so on the club\'s row, and not on a club whose website works', async () => {
    const db = new BetterSqlite3(dbPath);
    for (const [id, name, reason] of [
      ['cleanup-site-dead', 'Dead Site Club', 'URL could not be reached. Please verify the link.'],
      ['cleanup-site-live', 'Live Site Club', null],
    ] as const) {
      insertClub(db, {
        // A town of its own, so neither is also listed as a possible duplicate.
        id, name, city: `${name} Town`, external_url: 'https://example.com/',
        external_url_validated_at: reason ? null : '2026-01-01T00:00:00.000Z', external_url_quarantine_reason: reason,
      });
    }
    db.close();

    const res = await request(createApp()).get('/admin/club-cleanup').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    const rows = res.text.split('<tr>').filter((r) => r.includes(' Site Club'));
    const dead = rows.filter((r) => r.includes('Dead Site Club'));
    const live = rows.filter((r) => r.includes('Live Site Club'));
    expect(dead).toHaveLength(1);
    expect(live).toHaveLength(1);
    expect(dead[0]).toContain('Website not working');
    expect(live[0]).not.toContain('Website not working');
    // Both are there only for having no co-leader.
    for (const row of [dead[0], live[0]]) expect(row).toContain('value="leaderless_active"');
  });
});

// Archive is offered on a leaderless row, so the endpoint's own refusal is what
// stops a club being retired merely for lacking a co-leader: no admin can end
// another member's affiliation, and an archived club can be neither reached nor
// left, so a club with people in it is demoted instead.
describe('archiving a club that still has people', () => {
  it('is refused while a current member remains, and the club stays active', async () => {
    const db = new BetterSqlite3(dbPath);
    const clubId = insertClub(db, { id: 'cleanup-club-peopled', name: 'Peopled Club' });
    insertMemberClubAffiliation(db, MEMBER_ID, clubId);
    db.close();

    const res = await request(createApp())
      .post(`/admin/club-cleanup/${clubId}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'archive', predicate: 'leaderless_active', reasonText: 'Looks defunct' });
    expect(res.status).toBe(422);

    const check = new BetterSqlite3(dbPath, { readonly: true });
    const status = (check.prepare('SELECT status FROM clubs WHERE id = ?').get(clubId) as { status: string }).status;
    check.close();
    expect(status).toBe('active');
  });
});

describe('POST /admin/club-cleanup/:clubId/resolve', () => {
  it('demote_inactive changes club status to inactive', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/${CLUB_ID}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'demote_inactive', predicate: 'crowdsource_viability', reasonText: 'Test demotion' });
    expect(res.status).toBe(303);

    const testDb = new BetterSqlite3(dbPath);
    try {
      const club = testDb.prepare('SELECT status FROM clubs WHERE id = ?').get(CLUB_ID) as Record<string, unknown>;
      expect(club.status).toBe('inactive');

      const audit = testDb.prepare("SELECT * FROM audit_entries WHERE entity_id = ? AND action_type = 'admin.club_cleanup.demote_inactive'").get(CLUB_ID) as Record<string, unknown>;
      expect(audit).toBeTruthy();
    } finally {
      testDb.close();
    }
  });

  it('invalid action -> 422', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/${CLUB_ID}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'invalid_action' });
    expect(res.status).toBe(422);
  });

  it('non-admin -> 403', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/${CLUB_ID}/resolve`)
      .set('Cookie', memberCookie())
      .send({ action: 'dismiss' });
    expect(res.status).toBe(403);
  });

  it('park records the resolution with no deadline, naming who parked it and why', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/${CLUB_ID}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'park', predicate: 'crowdsource_viability', reasonText: 'Check back later' });
    expect(res.status).toBe(303);

    const testDb = new BetterSqlite3(dbPath);
    try {
      const resolution = testDb.prepare(
        'SELECT * FROM club_cleanup_resolutions WHERE club_id = ? AND predicate_name = ?',
      ).get(CLUB_ID, 'crowdsource_viability') as Record<string, unknown>;
      expect(resolution.resolution).toBe('parked');
      expect(resolution.parked_by_member_id).toBe(ADMIN_ID);
      expect(resolution.reason_text).toBe('Check back later');
    } finally {
      testDb.close();
    }
  });

  // Defect caught: an administrator's reason is stored, listed beside the
  // parked club and written to the ledger with live markup and control
  // characters; or a reason that is only markup is kept as an empty reason
  // rather than none.
  it('park stores the reason cleaned, and a markup-only reason as no reason', async () => {
    const db = new BetterSqlite3(dbPath);
    insertClub(db, { id: 'cleanup-club-clean-a', name: 'Clean Reason Club A' });
    insertClub(db, { id: 'cleanup-club-clean-b', name: 'Clean Reason Club B' });
    db.close();
    const park = (clubId: string, reasonText: string) => request(createApp())
      .post(`/admin/club-cleanup/${clubId}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'park', predicate: 'crowdsource_viability', reasonText });
    expect((await park('cleanup-club-clean-a', 'Check <b>back</b>\u0085 later')).status).toBe(303);
    expect((await park('cleanup-club-clean-b', '<b></b>')).status).toBe(303);

    const testDb = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const reasonOf = (clubId: string) => (testDb.prepare(
        'SELECT reason_text FROM club_cleanup_resolutions WHERE club_id = ? AND predicate_name = ?',
      ).get(clubId, 'crowdsource_viability') as { reason_text: string | null }).reason_text;
      expect(reasonOf('cleanup-club-clean-a')).toBe('Check back later');
      expect(reasonOf('cleanup-club-clean-b')).toBeNull();
    } finally {
      testDb.close();
    }
  });

  it('rejects a deadline-style action, so no caller can reintroduce a timed park', async () => {
    const res = await request(createApp())
      .post(`/admin/club-cleanup/${CLUB_ID}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'defer_30', predicate: 'crowdsource_viability' });
    expect(res.status).toBe(422);
  });
});

describe('a club whose only leadership is an old contact', () => {
  // Defect caught: an old contact who never signed on passes for a leader, so
  // the club that needs one never reaches an administrator.
  it('is listed as needing a leader, with no item of its own for the contact', async () => {
    const db = new BetterSqlite3(dbPath);
    const { insertClub: mkClub, insertClubBootstrapLeader: mkBootstrap } = await import('../fixtures/factories');
    const clubId = mkClub(db, { id: 'cleanup-stale-club', name: 'Old Contact Club' });
    mkBootstrap(db, { club_id: clubId, legacy_member_id: 'lm-stale-1', role: 'leader', status: 'provisional' });
    db.close();

    const res = await request(createApp())
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Old Contact Club');
    const { clubCleanupService } = await import('../../src/services/clubCleanupService');
    const items = clubCleanupService.getCleanupQueuePage().content.itemGroups
      .flatMap((g) => g.items).filter((i) => i.clubId === clubId);
    expect(items.map((i) => i.predicate)).toEqual(['leaderless_active']);
  });
});

describe('parking takes a club off the working queue without losing it', () => {
  it('a parked club leaves the working queue, stays listed as parked, and returns when a member says something new', async () => {
    const db = new BetterSqlite3(dbPath);
    const { insertClub: mkClub, insertClubViabilitySignal: mkSignal, insertMember: mkMember, insertLegacyClubCandidate: mkCandidate } = await import('../fixtures/factories');
    const clubId = mkClub(db, { id: 'cleanup-parked-club', name: 'Parked Club' });
    // Established at import, so the club reaches the queue as a human decision
    // instead of being settled by the rules before it can be parked.
    mkCandidate(db, { mapped_club_id: clubId, classification: 'pre_populate' });
    mkMember(db, { id: 'cleanup-sig-1', slug: 'cleanup_sig_1', login_email: 'sig1@example.com' });
    mkMember(db, { id: 'cleanup-sig-2', slug: 'cleanup_sig_2', login_email: 'sig2@example.com' });
    mkSignal(db, { member_id: 'cleanup-sig-1', club_id: clubId, activity_signal: 'not_active' });
    mkSignal(db, { member_id: 'cleanup-sig-2', club_id: clubId, activity_signal: 'not_active' });
    db.close();

    // A concordant-inactive club is also active and leaderless, so it carries
    // two queue items; park both to take it fully off the working queue.
    for (const predicate of ['crowdsource_viability', 'leaderless_active']) {
      const parkRes = await request(createApp())
        .post(`/admin/club-cleanup/${clubId}/resolve`)
        .set('Cookie', adminCookie())
        .send({ action: 'park', predicate, reasonText: 'Revisit later' });
      expect(parkRes.status).toBe(303);
    }

    // Parked, not lost: absent from the working tables, present in the parked
    // listing with who parked it and why.
    const parked = await request(createApp())
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(parked.text).toContain('Revisit later');
    expect(parked.text).toContain('Parked Club');
    // The working row's recommendation is the tell that the item is live; a
    // parked club shows only in the parked listing.
    expect(parked.text).not.toContain('Make inactive, or dismiss the report');

    // A third member answering after the park is new evidence, so the club
    // rejoins the working queue on its own with no window to wait out.
    const db2 = new BetterSqlite3(dbPath);
    const { insertClubViabilitySignal: mkSignal2, insertMember: mkMember2 } = await import('../fixtures/factories');
    mkMember2(db2, { id: 'cleanup-sig-3', slug: 'cleanup_sig_3', login_email: 'sig3@example.com' });
    // Stamped after the park, which is what makes it new evidence: the factory
    // otherwise dates every row to the same fixed timestamp.
    mkSignal2(db2, {
      member_id: 'cleanup-sig-3',
      club_id: clubId,
      activity_signal: 'not_active',
      created_at: new Date(Date.now() + 60_000).toISOString(),
    });
    db2.close();

    const after = await request(createApp())
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(after.text).toContain('Parked Club');
    expect(after.text).toContain('Make inactive, or dismiss the report');
  });
});

describe('queue filter and sort query params', () => {
  // By this point in the file the queue holds predicate items for the
  // old-contact club and the re-surfaced parked club, and no residue or
  // candidates; the filters below pivot on that state.
  it('category filter hides items from other categories', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?category=leaderless_active')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Old Contact Club');
    // The parked listing is deliberately unfiltered, so the filter is proved by
    // the absence of the other category's working row, not of the club name.
    expect(res.text).not.toContain('Make inactive, or dismiss the report');
  });

  it('category=residue empties the predicate table', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?category=residue')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Old Contact Club');
  });

  it('region filter matches region or country case-insensitively', async () => {
    // The club stores the canonical "United States"; an admin who types any
    // common spelling of it must still find the club, not an empty queue.
    for (const spelling of ['usa', 'US', 'u.s.', 'united states']) {
      const match = await request(createApp())
        .get(`/admin/club-cleanup?region=${encodeURIComponent(spelling)}`)
        .set('Cookie', adminCookie());
      expect(match.status, spelling).toBe(200);
      expect(match.text, spelling).toContain('Old Contact Club');
    }

    // A country spelling resolves only against the club's country: "CA" names
    // Canada, so it must not pull in a US club.
    const otherCountry = await request(createApp())
      .get('/admin/club-cleanup?region=CA')
      .set('Cookie', adminCookie());
    expect(otherCountry.status).toBe(200);
    expect(otherCountry.text).not.toContain('Old Contact Club');

    const noMatch = await request(createApp())
      .get('/admin/club-cleanup?region=nowhere')
      .set('Cookie', adminCookie());
    expect(noMatch.status).toBe(200);
    expect(noMatch.text).not.toContain('Old Contact Club');
  });

  it('sort=age renders the queue without error', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?sort=age')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Old Contact Club');
  });

  it('unknown filter and sort values fall back to the unfiltered queue', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?category=bogus&sort=bogus&region=')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Old Contact Club');
    expect(res.text).toContain('Parked Club');
  });
});

describe('demote cascade retires pending legacy residue', () => {
  it('demoting a club transitions its pending affiliations to former_only', async () => {
    const db = new BetterSqlite3(dbPath);
    const {
      insertClub: mkClub,
      insertClubViabilitySignal: mkSignal,
      insertLegacyClubCandidate: mkCandidate,
      insertLegacyPersonClubAffiliation: mkAffiliation,
    } = await import('../fixtures/factories');
    const clubId = mkClub(db, { id: 'cleanup-residue-club', name: 'Residue Club' });
    const candidateId = mkCandidate(db, { mapped_club_id: clubId, classification: 'pre_populate' });
    const affId = mkAffiliation(db, {
      legacy_club_candidate_id: candidateId,
      legacy_member_id: 'lm-residue-1',
      resolution_status: 'pending',
    });
    mkSignal(db, { member_id: 'cleanup-sig-1', club_id: clubId, activity_signal: 'not_active' });
    mkSignal(db, { member_id: 'cleanup-sig-2', club_id: clubId, activity_signal: 'not_active' });
    db.close();

    const res = await request(createApp())
      .post(`/admin/club-cleanup/${clubId}/resolve`)
      .set('Cookie', adminCookie())
      .send({ action: 'demote_inactive', predicate: 'crowdsource_viability', reasonText: 'Concordant inactive' });
    expect(res.status).toBe(303);

    const db2 = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const aff = db2.prepare('SELECT resolution_status FROM legacy_person_club_affiliations WHERE id = ?')
        .get(affId) as { resolution_status: string };
      expect(aff.resolution_status).toBe('former_only');
    } finally {
      db2.close();
    }
  });
});
