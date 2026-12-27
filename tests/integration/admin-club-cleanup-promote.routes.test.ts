import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3995');

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import {
  insertMember,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertClubViabilitySignal,
  createTestSessionJwt,
} from '../fixtures/factories';
import { stableClubId } from '../../src/services/clubTag';

const ADMIN_ID  = 'promote-admin-001';
const MEMBER_ID = 'promote-member-001';

// The deterministic club id derives from this key; the route test asserts
// the promoted clubs row lands on exactly that id.
const OV_KEY      = 'promote-test-austin';
const OV_CAND     = 'lcc-promote-ov';
const DORMANT_CAND = 'lcc-promote-dormant';
const JUNK_CAND    = 'lcc-promote-junk';
const BAD_URL_CAND = 'lcc-promote-bad-url';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, role: 'member' })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  insertMember(db, { id: ADMIN_ID,  slug: 'promote_admin',  display_name: 'Promote Admin',  login_email: 'promote-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'promote_member', display_name: 'Promote Member', login_email: 'promote-member@example.com' });

  insertLegacyClubCandidate(db, {
    id: OV_CAND,
    legacy_club_key: OV_KEY,
    display_name: 'Austin Style',
    city: 'Austin',
    region: 'TX',
    country: 'USA',
    description: 'Austin freestyle crew since the nineties.',
    classification: 'onboarding_visible',
  });
  insertLegacyPersonClubAffiliation(db, {
    id: 'lpca-promote-1',
    legacy_member_id: 'legacy-promote-1',
    legacy_club_candidate_id: OV_CAND,
    display_name: 'Imported Member One',
  });
  insertLegacyPersonClubAffiliation(db, {
    id: 'lpca-promote-2',
    legacy_member_id: 'legacy-promote-2',
    legacy_club_candidate_id: OV_CAND,
    display_name: 'Imported Member Two',
  });

  insertLegacyClubCandidate(db, {
    id: DORMANT_CAND,
    legacy_club_key: 'promote-test-memphis',
    display_name: 'Memphis Footworks',
    city: 'Memphis',
    country: 'USA',
    classification: 'dormant',
  });

  insertLegacyClubCandidate(db, {
    id: JUNK_CAND,
    legacy_club_key: 'promote-test-junk',
    display_name: 'Junk Row',
    classification: 'junk',
  });

  // A disallowed-scheme URL fails validation synchronously; promotion must
  // still complete and publish no URL.
  insertLegacyClubCandidate(db, {
    id: BAD_URL_CAND,
    legacy_club_key: 'promote-test-bad-url',
    display_name: 'Bad URL Crew',
    city: 'Lyon',
    country: 'France',
    external_url: 'javascript:alert(1)',
    classification: 'onboarding_visible',
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /admin/club-cleanup promotable candidates section', () => {
  it('lists unpromoted non-junk candidates with a promote form; junk gets no promote action', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Austin Style');
    expect(res.text).toContain('Memphis Footworks');
    expect(res.text).toContain(`/admin/club-cleanup/candidates/${OV_CAND}/promote`);
    // A junk-flagged candidate surfaces only in the junk section of this
    // admin queue (confirm the verdict or return it to dormant); it is
    // never offered the promote-to-live action.
    expect(res.text).toContain('Junk Row');
    expect(res.text).not.toContain(`/admin/club-cleanup/candidates/${JUNK_CAND}/promote`);
  });
});

describe('POST /admin/club-cleanup/candidates/:candidateId/promote', () => {
  it('unauthenticated -> 302', async () => {
    const app = createApp();
    const res = await request(app).post(`/admin/club-cleanup/candidates/${OV_CAND}/promote`);
    expect(res.status).toBe(302);
  });

  it('non-admin -> 403', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/candidates/${OV_CAND}/promote`)
      .set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });

  it('unknown candidate -> 404', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/admin/club-cleanup/candidates/lcc-does-not-exist/promote')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });

  // Archiving a candidate is terminal, so promotion is refused from every
  // route into it: the admin action here, and the member's own wizard
  // confirmation, which is why the guard lives in the service rather than only
  // on the listings that already hide archived rows.
  it('archived candidate -> 422 and no club is created', async () => {
    const db = new BetterSqlite3(dbPath);
    const archivedCand = insertLegacyClubCandidate(db, {
      classification: 'onboarding_visible',
      display_name: 'Archived Candidate Club',
    });
    db.prepare(
      "UPDATE legacy_club_candidates SET lifecycle_state = 'archived' WHERE id = ?",
    ).run(archivedCand);
    db.close();

    const res = await request(createApp())
      .post(`/admin/club-cleanup/candidates/${archivedCand}/promote`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(422);

    const check = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const mapped = check.prepare(
        'SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?',
      ).get(archivedCand) as { mapped_club_id: string | null };
      expect(mapped.mapped_club_id).toBeNull();
      const clubs = check.prepare(
        "SELECT COUNT(*) AS c FROM clubs WHERE name = 'Archived Candidate Club'",
      ).get() as { c: number };
      expect(clubs.c).toBe(0);
    } finally {
      check.close();
    }
  });

  it('junk candidate -> 422 and nothing is written', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/candidates/${JUNK_CAND}/promote`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(422);

    const db = new BetterSqlite3(dbPath);
    try {
      const cand = db.prepare('SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?').get(JUNK_CAND) as Record<string, unknown>;
      expect(cand.mapped_club_id).toBeNull();
    } finally {
      db.close();
    }
  });

  // A live club names its country: the clubs index groups and links every club
  // by it, so a club created without one renders a nameless link to the bare
  // clubs path. Promotion is a club creation and refuses the same blank the
  // create form does, whether the candidate carries no country or a blank one.
  it.each([
    ['no country', null],
    ['a blank country', '   '],
  ])('candidate with %s -> 422 and no club is created', async (_label, country) => {
    const db = new BetterSqlite3(dbPath);
    const name = `Countryless Candidate ${country === null ? 'Null' : 'Blank'}`;
    const cand = insertLegacyClubCandidate(db, {
      classification: 'onboarding_visible',
      display_name: name,
      city: 'Nowhere',
      country,
    });
    db.close();

    const res = await request(createApp())
      .post(`/admin/club-cleanup/candidates/${cand}/promote`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(422);

    const check = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const mapped = check.prepare(
        'SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?',
      ).get(cand) as { mapped_club_id: string | null };
      expect(mapped.mapped_club_id).toBeNull();
      const clubs = check.prepare('SELECT COUNT(*) AS c FROM clubs WHERE name = ?').get(name) as { c: number };
      expect(clubs.c).toBe(0);
    } finally {
      check.close();
    }
  });

  it('promotes an onboarding-visible candidate: deterministic club id, live-content fields, hashtag, mapped_club_id, affiliation carry-forward, audit', async () => {
    const app = createApp();
    const expectedClubId = stableClubId(OV_KEY);

    const res = await request(app)
      .post(`/admin/club-cleanup/candidates/${OV_CAND}/promote`)
      .set('Cookie', adminCookie())
      .type('form')
      // The candidate carries no state and its country uses them, so the queue
      // asks the admin for one rather than creating a club that would flatten
      // the country page's grouping.
      .send({ reasonText: 'Confirmed real by curator review', region: 'Tennessee' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/club-cleanup');

    const db = new BetterSqlite3(dbPath);
    try {
      const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(expectedClubId) as Record<string, unknown>;
      expect(club).toBeTruthy();
      expect(club.name).toBe('Austin Style');
      expect(club.city).toBe('Austin');
      // Clubs store the full state name; the candidate's postal abbreviation is
      // folded to it at the write path. The member column keeps the code, and
      // the two are deliberately different.
      expect(club.region).toBe('Texas');
      // The candidate's "USA" is stored as the canonical name every club,
      // member and event row uses, or the club lands apart from its neighbours.
      expect(club.country).toBe('United States');
      expect(club.description).toBe('Austin freestyle crew since the nineties.');
      expect(club.status).toBe('active');
      expect(club.external_url).toBeNull();

      const tag = db.prepare('SELECT tag_normalized FROM tags WHERE id = ?').get(club.hashtag_tag_id as string) as Record<string, unknown>;
      expect(tag.tag_normalized).toBe('#club_usa_austin_style');

      const cand = db.prepare('SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?').get(OV_CAND) as Record<string, unknown>;
      expect(cand.mapped_club_id).toBe(expectedClubId);

      const lpca = db.prepare(
        'SELECT resolution_status, resolved_club_id FROM legacy_person_club_affiliations WHERE legacy_club_candidate_id = ? ORDER BY id',
      ).all(OV_CAND) as Array<Record<string, unknown>>;
      expect(lpca).toHaveLength(2);
      for (const row of lpca) {
        expect(row.resolution_status).toBe('promoted');
        expect(row.resolved_club_id).toBe(expectedClubId);
      }

      const audit = db.prepare(
        "SELECT reason_text, metadata_json FROM audit_entries WHERE action_type = 'admin.club_cleanup.promote' AND entity_id = ?",
      ).get(expectedClubId) as Record<string, unknown>;
      expect(audit).toBeTruthy();
      expect(audit.reason_text).toBe('Confirmed real by curator review');
      const metadata = JSON.parse(String(audit.metadata_json));
      expect(metadata.candidate_id).toBe(OV_CAND);
      expect(metadata.legacy_club_key).toBe(OV_KEY);
      expect(metadata.tag_normalized).toBe('#club_usa_austin_style');
    } finally {
      db.close();
    }
  });

  it('re-promoting the same candidate is idempotent: one clubs row, one tag, 303', async () => {
    const app = createApp();
    const expectedClubId = stableClubId(OV_KEY);

    const res = await request(app)
      .post(`/admin/club-cleanup/candidates/${OV_CAND}/promote`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(dbPath);
    try {
      const clubCount = db.prepare('SELECT COUNT(*) AS c FROM clubs WHERE id = ?').get(expectedClubId) as { c: number };
      expect(clubCount.c).toBe(1);
      const tagCount = db.prepare("SELECT COUNT(*) AS c FROM tags WHERE tag_normalized = '#club_usa_austin_style'").get() as { c: number };
      expect(tagCount.c).toBe(1);
    } finally {
      db.close();
    }
  });

  it('a promoted candidate leaves the promotable section', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(`/admin/club-cleanup/candidates/${OV_CAND}/promote`);
  });

  it('promotes a dormant candidate via the admin override', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/candidates/${DORMANT_CAND}/promote`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ region: 'Tennessee' });
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(dbPath);
    try {
      const club = db.prepare('SELECT name, status FROM clubs WHERE id = ?').get(stableClubId('promote-test-memphis')) as Record<string, unknown>;
      expect(club.name).toBe('Memphis Footworks');
      expect(club.status).toBe('active');
    } finally {
      db.close();
    }
  });

  // A club an admin promoted carries nothing else that says it exists: no
  // leader, no member, no event, no answer, and a dormant legacy record. The
  // rules must read the admin's own decision as the club's record, or the next
  // press of Apply the Rules undoes the promotion the admin just made.
  it('a club an admin promoted survives the rules being applied', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/admin/club-cleanup/apply-rules')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(303);

    const clubId = stableClubId('promote-test-memphis');
    const db = new BetterSqlite3(dbPath);
    try {
      const club = db.prepare('SELECT status FROM clubs WHERE id = ?').get(clubId) as Record<string, unknown>;
      expect(club.status).toBe('active');
      const demotions = db.prepare(
        "SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'club.auto_demoted' AND entity_id = ?",
      ).get(clubId) as { c: number };
      expect(demotions.c).toBe(0);
    } finally {
      db.close();
    }
  });

  it('a member who later reports the promoted club inactive reaches an admin instead of demoting it', async () => {
    const clubId = stableClubId('promote-test-memphis');
    const db = new BetterSqlite3(dbPath);
    insertClubViabilitySignal(db, {
      member_id: MEMBER_ID,
      club_id: clubId,
      activity_signal: 'not_active',
    });
    db.close();

    const res = await request(createApp())
      .get('/admin/club-cleanup')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('an admin promoted this club from the legacy record');

    const check = new BetterSqlite3(dbPath);
    try {
      const club = check.prepare('SELECT status FROM clubs WHERE id = ?').get(clubId) as Record<string, unknown>;
      expect(club.status).toBe('active');
    } finally {
      check.close();
    }
  });

  it('a candidate URL that fails validation publishes nothing; promotion still completes', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/admin/club-cleanup/candidates/${BAD_URL_CAND}/promote`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(dbPath);
    try {
      const club = db.prepare('SELECT external_url, external_url_validated_at FROM clubs WHERE id = ?')
        .get(stableClubId('promote-test-bad-url')) as Record<string, unknown>;
      expect(club.external_url).toBeNull();
      expect(club.external_url_validated_at).toBeNull();
      // The original value stays on the candidate row for later curator review.
      const cand = db.prepare('SELECT external_url FROM legacy_club_candidates WHERE id = ?').get(BAD_URL_CAND) as Record<string, unknown>;
      expect(cand.external_url).toBe('javascript:alert(1)');
    } finally {
      db.close();
    }
  });
});

describe('promotion carry-forward of candidate-keyed wizard flags', () => {
  const FLAGGED_CAND = 'lcc-promote-flagged';
  const FLAGGED_KEY  = 'promote-test-flagged';
  const VOTER_ONE    = 'promote-voter-001';
  const VOTER_TWO    = 'promote-voter-002';

  beforeAll(() => {
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id: VOTER_ONE, slug: 'promote_voter_one', display_name: 'Promote Voter One', login_email: 'promote-voter-1@example.com' });
    insertMember(db, { id: VOTER_TWO, slug: 'promote_voter_two', display_name: 'Promote Voter Two', login_email: 'promote-voter-2@example.com' });
    insertLegacyClubCandidate(db, {
      id: FLAGGED_CAND,
      legacy_club_key: FLAGGED_KEY,
      display_name: 'Flagged Promotion Club',
      city: 'Boulder',
      country: 'USA',
      classification: 'onboarding_visible',
    });
    for (const voter of [VOTER_ONE, VOTER_TWO]) {
      insertClubViabilitySignal(db, {
        member_id: voter,
        club_id: null,
        activity_signal: 'not_active',
        source_entity_type: 'legacy_club_candidate',
        source_entity_id: FLAGGED_CAND,
      });
    }
    db.close();
  });

  it('shows the candidate in the flag group before promotion', async () => {
    const res = await request(createApp())
      .get('/admin/club-cleanup?category=candidate_flag')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Flagged Promotion Club');
    expect(res.text).toContain('inactive per: Promote Voter One, Promote Voter Two');
  });

  // Also catches the promotion reason being written to the ledger with live
  // markup and control characters.
  it('admin promotion stamps the club id onto the flags, empties the flag group, and feeds the gates', async () => {
    const expectedClubId = stableClubId(FLAGGED_KEY);
    const res = await request(createApp())
      .post(`/admin/club-cleanup/candidates/${FLAGGED_CAND}/promote`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ reasonText: 'Real <b>club</b>\u0085 flags carry forward', region: 'Colorado' });
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const rows = db.prepare(
        "SELECT club_id FROM club_viability_signals WHERE source_entity_id = ? AND source_entity_type = 'legacy_club_candidate'",
      ).all(FLAGGED_CAND) as Array<{ club_id: string | null }>;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.club_id).toBe(expectedClubId);
      }

      const audit = db.prepare(
        "SELECT reason_text, metadata_json FROM audit_entries WHERE action_type = 'admin.club_cleanup.promote' AND entity_id = ?",
      ).get(expectedClubId) as { reason_text: string; metadata_json: string };
      expect(JSON.parse(audit.metadata_json).viability_flags_stamped).toBe(2);
      expect(audit.reason_text).toBe('Real club flags carry forward');
    } finally {
      db.close();
    }

    // The candidate-flag group no longer carries the item; the same votes now
    // drive the live club's verdict. Nobody leads or belongs to the new club,
    // but an admin decided it was real by promoting it, so the two members who
    // report it inactive contradict the club's record and a person judges the
    // disagreement rather than the rules settling it.
    const queue = await request(createApp())
      .get('/admin/club-cleanup?category=candidate_flag')
      .set('Cookie', adminCookie());
    expect(queue.text).not.toContain('Flagged Promotion Club');

    const { clubCleanupService } = await import('../../src/services/clubCleanupService');
    const result = clubCleanupService.getClubVerdict(expectedClubId);
    expect(result?.verdict).toBe('needs_review');
    expect(result?.inactiveVotes).toBe(2);
  });
});
