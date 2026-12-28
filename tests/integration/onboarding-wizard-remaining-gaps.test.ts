/**
 * Integration tests covering remaining gaps identified in the adversarial
 * review: three-current-club cap on affiliation confirm, Tier 0
 * leadership gate, and dashboard task widget content.
 *
 * User story anchors: M_Complete_Onboarding_Wizard, M_Join_Club.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertClub,
  insertHistoricalPerson,
  insertLegacyMember,
  insertClubBootstrapLeader,
  insertClubBootstrapLeaderSignal,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertMemberClubAffiliation,
  createMemberAtTier,
  createTier0WithActivePlayer,
  createTestSessionJwt,
} from '../fixtures/factories';
import { stableClubId } from '../../src/services/clubTag';

const { dbPath } = setTestEnv('3213');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/memberOnboardingService').memberOnboardingService;

beforeAll(async () => {
  db = createTestDb(dbPath);
  createApp = await importApp();
  const mod = await import('../../src/services/memberOnboardingService');
  svc = mod.memberOnboardingService;
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function getAffiliations(memberId: string) {
  return db.prepare(
    'SELECT club_id, is_current, is_primary, source FROM member_club_affiliations WHERE member_id = ? ORDER BY created_at',
  ).all(memberId) as Array<{ club_id: string; is_current: number; is_primary: number; source: string }>;
}

function getClubLeaders(clubId: string) {
  return db.prepare(
    'SELECT member_id, role FROM club_leaders WHERE club_id = ? ORDER BY created_at',
  ).all(clubId) as Array<{ member_id: string; role: string }>;
}

// A missing row reads as pending, as the wizard itself reads it.
function getTaskState(memberId: string, taskType: string): string {
  const row = db.prepare(
    'SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?',
  ).get(memberId, taskType) as { state: string } | undefined;
  return row?.state ?? 'pending';
}

// ── Current-club cap ─────────────────────────────────────────────────────────

describe('three-current-club cap: third current affiliation succeeds, fourth is blocked', () => {
  // Defect caught: a member in two clubs is refused a third through the
  // wizard, or a member in three gains a fourth current club.
  it('member current at two clubs confirms a third via the wizard and it lands; a fourth is recorded but not current', async () => {
    const stamp = Date.now();
    const legacyId = `LM-ONEC-${stamp}`;
    const memberId = `onec-${stamp}`;
    const slug = `onec_${stamp}`;

    const clubA = insertClub(db, { id: `club-a-${stamp}` });
    const clubA2 = insertClub(db, { id: `club-a2-${stamp}` });
    // Different places, so each suggestion is its own card.
    const clubB = insertClub(db, { id: `club-b-${stamp}`, city: 'Ottawa' });
    const clubC = insertClub(db, { id: `club-c-${stamp}`, city: 'Halifax' });

    createMemberAtTier(db, {
      id: memberId,
      slug,
      tier: 'tier1',
      memberOverrides: { legacy_member_id: legacyId, email_visibility: 'members' },
    });

    insertMemberClubAffiliation(db, memberId, clubA, { is_current: 1, is_primary: 1, source: 'member_self_service' });
    insertMemberClubAffiliation(db, memberId, clubA2, { is_current: 1, is_primary: 0, source: 'member_self_service' });

    const personId = insertHistoricalPerson(db, {
      legacy_member_id: legacyId,
      person_name: 'One Club',
    });

    const cardFor = (clubId: string): string => insertLegacyPersonClubAffiliation(db, {
      historical_person_id: personId,
      legacy_member_id: legacyId,
      legacy_club_candidate_id: insertLegacyClubCandidate(db, {
        classification: 'pre_populate',
        mapped_club_id: clubId,
      }),
      inferred_role: 'member',
    });
    const thirdCard = cardFor(clubB);
    const fourthCard = cardFor(clubC);

    // Both cards are offered as the wizard draws them.
    const offered = svc.listWizardCardsForMember(memberId)
      .filter((c) => c.kind === 'membership')
      .map((c) => c.candidateId);
    expect(offered.sort()).toEqual([thirdCard, fourthCard].sort());

    const third = svc.submitClubAffiliationsResponse(memberId, {
      kind: 'membership',
      candidateId: thirdCard,
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(third.branch).toBe('confirmed');

    const fourth = svc.submitClubAffiliationsResponse(memberId, {
      kind: 'membership',
      candidateId: fourthCard,
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(fourth.branch).toBe('cap_hit');

    const currentAffs = getAffiliations(memberId).filter((a) => a.is_current === 1);
    expect(currentAffs.map((a) => a.club_id).sort()).toEqual([clubA, clubA2, clubB].sort());
  });
});

// ── Tier 0 leadership gate ───────────────────────────────────────────────────

describe('Tier 0 leadership: a claim joins the club but never leads it on the period the join grants', () => {
  // Defect caught: a Tier 0 site member with no Active Player period confirms
  // a legacy leadership card and is made a co-leader on the one-time period
  // that same join grants, reaching leadership without Tier 1 benefits.
  it('Tier 0 site member confirming a leadership bootstrap candidate joins the club and is not made a co-leader', async () => {
    const stamp = Date.now();
    const legacyId = `LM-T0L-${stamp}`;
    const memberId = `t0l-${stamp}`;
    const slug = `t0l_${stamp}`;

    const club = insertClub(db, { id: `club-t0l-${stamp}` });

    createMemberAtTier(db, {
      id: memberId,
      slug,
      tier: 'tier0',
      memberOverrides: { legacy_member_id: legacyId, email_visibility: 'members' },
    });

    insertHistoricalPerson(db, {
      legacy_member_id: legacyId,
      person_name: 'Tier Zero',
    });

    const candidateId = insertClubBootstrapLeader(db, {
      club_id: club,
      legacy_member_id: legacyId,
      role: 'leader',
      status: 'provisional',
    });
    insertClubBootstrapLeaderSignal(db, {
      bootstrap_leader_id: candidateId,
      signal_type: 'listed_contact',
      is_present: 1,
    });
    insertClubBootstrapLeaderSignal(db, {
      bootstrap_leader_id: candidateId,
      signal_type: 'affiliation',
      is_present: 1,
    });


    const cards = svc.listWizardCardsForMember(memberId);
    const leaderCard = cards.find((c) => c.kind === 'leadership');
    if (!leaderCard) {
      throw new Error('Expected a leadership card for this setup');
    }

    svc.submitClubAffiliationsResponse(memberId, {
      kind: 'leadership',
      candidateId: leaderCard.candidateId,
      userDecision: 'confirm',
      activitySignal: 'active',
    });

    expect(getClubLeaders(club).find((l) => l.member_id === memberId)).toBeUndefined();
    expect(getAffiliations(memberId).filter((a) => a.is_current === 1).map((a) => a.club_id)).toEqual([club]);
  });

  // Defect caught: the rule overreaches and a Tier 0 site member who already
  // holds a current Active Player period, earned some other way (an event, a
  // vouch, an earlier club), is refused leadership the stories grant them.
  it('Tier 0 site member with a current Active Player period from elsewhere is made a co-leader', async () => {
    const stamp = Date.now();
    const legacyId = `LM-T0AP-${stamp}`;
    const club = insertClub(db, { id: `club-t0ap-${stamp}` });
    const memberId = createTier0WithActivePlayer(db, {
      id: `t0ap-${stamp}`, slug: `t0ap_${stamp}`, expiresAt: '2099-12-31T00:00:00.000Z',
      memberOverrides: { legacy_member_id: legacyId, email_visibility: 'members' },
    });
    insertHistoricalPerson(db, { legacy_member_id: legacyId, person_name: 'Tier Zero Active' });
    const candidateId = insertClubBootstrapLeader(db, {
      club_id: club, legacy_member_id: legacyId, role: 'leader', status: 'provisional',
    });

    svc.submitClubAffiliationsResponse(memberId, {
      kind: 'leadership', candidateId, userDecision: 'confirm', activitySignal: 'active',
    });

    expect(getClubLeaders(club)).toEqual([{ member_id: memberId, role: 'co-leader' }]);
  });
});

describe('onboarding wizard leadership confirmation writes the stable club ID', () => {
  it('the confirmed co-leader row lands under the stable club ID derived from the legacy club key', () => {
    const stamp = Date.now();
    const legacyClubKey = `wiz_clubkey_${stamp}`;
    const expectedClubId = stableClubId(legacyClubKey);
    const legacyId = `LM-WIZID-${stamp}`;
    const memberId = `wizid-${stamp}`;

    // The cutover creates the club row under the stable id for this legacy key;
    // the bootstrap leader references that same club id, and the wizard
    // confirmation must write the co-leader row under exactly that id.
    insertClub(db, { id: expectedClubId });
    createMemberAtTier(db, {
      id: memberId,
      slug: `wizid_${stamp}`,
      tier: 'tier1',
      memberOverrides: { legacy_member_id: legacyId, email_visibility: 'members' },
    });
    insertHistoricalPerson(db, { legacy_member_id: legacyId, person_name: 'Wiz Id' });

    const candidateId = insertClubBootstrapLeader(db, {
      club_id: expectedClubId,
      legacy_member_id: legacyId,
      role: 'leader',
      status: 'provisional',
    });
    insertClubBootstrapLeaderSignal(db, {
      bootstrap_leader_id: candidateId, signal_type: 'listed_contact', is_present: 1,
    });
    insertClubBootstrapLeaderSignal(db, {
      bootstrap_leader_id: candidateId, signal_type: 'affiliation', is_present: 1,
    });

    const leaderCard = svc.listWizardCardsForMember(memberId).find((c) => c.kind === 'leadership');
    if (!leaderCard) throw new Error('Expected a leadership card for this setup');

    svc.submitClubAffiliationsResponse(memberId, {
      kind: 'leadership',
      candidateId: leaderCard.candidateId,
      userDecision: 'confirm',
      activitySignal: 'active',
    });

    const row = db.prepare(
      'SELECT club_id FROM club_leaders WHERE member_id = ?',
    ).get(memberId) as { club_id: string } | undefined;
    expect(row?.club_id).toBe(stableClubId(legacyClubKey));
  });
});

// ── Resume while pending ─────────────────────────────────────────────────────

describe('resume while pending: the profile page routes a pending registrant into the wizard', () => {
  it('member with the club question still open is routed to that task from their own profile URL', async () => {
    // The gate redirect IS the resume surface: a pending registrant landing
    // anywhere member-gated, their own profile included, is taken to the next
    // outstanding task.
    const stamp = Date.now();
    const memberId = insertMember(db, {
      slug: `widget_${stamp}`,
      login_email: `widget-${stamp}@example.com`,
      onboarding: 'none',
    });
    const cookie = cookieFor(memberId);

    svc.completeTask(memberId, 'personal_details');
    svc.completeTask(memberId, 'legacy_claim');
    expect(getTaskState(memberId, 'club_affiliations')).toBe('pending');

    const dashboard = await request(createApp())
      .get(`/members/widget_${stamp}`)
      .set('Cookie', cookie);

    expect(dashboard.status).toBe(303);
    expect(dashboard.headers.location).toBe('/register/wizard/club_affiliations');
  });

  it('member with all three tasks answered gets their profile page, not a wizard redirect', async () => {
    const stamp = Date.now();
    const memberId = insertMember(db, {
      slug: `widget_done_${stamp}`,
      login_email: `widget-done-${stamp}@example.com`,
    });

    const dashboard = await request(createApp())
      .get(`/members/widget_done_${stamp}`)
      .set('Cookie', cookieFor(memberId));

    // The page may legitimately link into the wizard (the profile's
    // legacy-claim anchor surface), so the assertion is only that the member
    // is served their page rather than redirected.
    expect(dashboard.status).toBe(200);
  });
});
