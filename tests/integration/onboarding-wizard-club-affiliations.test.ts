/**
 * Integration tests for the wizard's `club_affiliations` task handler.
 *
 * Design (post-refactor): members are encouraged to step up to club leadership.
 *   - 'confirm' OR 'correct' → auto-promote (admin involvement is not normal flow)
 *   - 'decline' → rejected
 *
 *   Role assignment is automatic:
 *     - Bootstrap row's role (usually 'leader') is attempted first
 *     - If the leader slot is taken OR member is already lead of another club,
 *       downgrade to 'co-leader'
 *     - If the 5-leader cap is reached, skip the club_leaders insert but
 *       still affiliate the member (admin can promote later via A_* powers)
 *     - If the member is already in this club's leadership, idempotent no-op
 *
 * Classification (strong/weak/none) is recorded in audit metadata for
 * analytics but does not drive branch choice; the decision alone
 * determines the branch. Signal rows are fixture-inserted directly;
 * production pre-compute arrives from the upstream data pipeline.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberTierGrant,
  insertClub,
  insertClubBootstrapLeader,
  insertClubBootstrapLeaderSignal,
  insertMemberClubAffiliation,
  insertOnboardingTask,
  type ClubBootstrapLeaderSignalType,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3160');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/memberOnboardingService').memberOnboardingService;

interface BootstrapLeaderRow {
  status: string;
  claimed_member_id: string | null;
}

interface ClubLeaderRow {
  club_id: string;
  member_id: string;
  role: string;
}

interface AffiliationRow {
  member_id: string;
  club_id: string;
  is_current: number;
  is_primary: number;
  source: string;
}

interface AuditRow {
  action_type: string;
  actor_member_id: string | null;
  entity_type: string;
  entity_id: string;
  metadata_json: string;
}

interface TaskRow {
  state: string;
  completed_at: string | null;
  answer_json: string | null;
}

// Leading a club takes Tier 1 benefits held before the claim, so every claimant
// whose card is meant to promote holds Tier 1.
function grantTier1(db: BetterSqlite3.Database, memberId: string): void {
  insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
}

function readBootstrapLeader(id: string): BootstrapLeaderRow {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db
    .prepare(`SELECT status, claimed_member_id FROM club_bootstrap_leaders WHERE id = ?`)
    .get(id) as BootstrapLeaderRow;
  db.close();
  return row;
}

function readClubLeaders(clubId: string): ClubLeaderRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(`SELECT club_id, member_id, role FROM club_leaders WHERE club_id = ? ORDER BY rowid`)
    .all(clubId) as ClubLeaderRow[];
  db.close();
  return rows;
}

function readAffiliations(memberId: string): AffiliationRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT member_id, club_id, is_current, is_primary, source
         FROM member_club_affiliations
        WHERE member_id = ?`,
    )
    .all(memberId) as AffiliationRow[];
  db.close();
  return rows;
}

function readClubAffiliationsAudits(memberId: string): AuditRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT action_type, actor_member_id, entity_type, entity_id, metadata_json
         FROM audit_entries
        WHERE actor_member_id = ?
          AND action_type LIKE 'wizard.club_affiliations.%'
        ORDER BY rowid`,
    )
    .all(memberId) as AuditRow[];
  db.close();
  return rows;
}

function readOnboardingTask(memberId: string, taskType: string): TaskRow | undefined {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db
    .prepare(
      `SELECT state, completed_at, answer_json FROM member_onboarding_tasks
        WHERE member_id = ? AND task_type = ?`,
    )
    .get(memberId, taskType) as TaskRow | undefined;
  db.close();
  return row;
}

// The club answers a prospective member holds until onboarding completes.
function readHeldClubAnswers(memberId: string): Array<Record<string, unknown>> {
  const json = readOnboardingTask(memberId, 'club_affiliations')?.answer_json;
  return json ? (JSON.parse(json) as { answers: Array<Record<string, unknown>> }).answers : [];
}

/**
 * Seed a bootstrap leader candidate with the signal set required to land
 * the requested classification.
 *
 * strong = (listed_contact AND affiliation), per the matched gate
 *          classifyBootstrapLeader exercises first.
 * weak   = exactly one structural signal (mirror_text).
 * none   = zero structural signals.
 */
function seedCandidate(
  db: BetterSqlite3.Database,
  args: {
    clubId: string;
    legacyMemberId: string;
    classification: 'strong' | 'weak' | 'none';
    role?: 'leader' | 'co-leader';
  },
): string {
  const candidateId = insertClubBootstrapLeader(db, {
    club_id: args.clubId,
    legacy_member_id: args.legacyMemberId,
    role: args.role ?? 'leader',
    status: 'provisional',
  });
  if (args.classification === 'strong') {
    const present: ClubBootstrapLeaderSignalType[] = ['listed_contact', 'affiliation'];
    for (const sig of present) {
      insertClubBootstrapLeaderSignal(db, {
        bootstrap_leader_id: candidateId,
        signal_type: sig,
        is_present: 1,
      });
    }
  } else if (args.classification === 'weak') {
    insertClubBootstrapLeaderSignal(db, {
      bootstrap_leader_id: candidateId,
      signal_type: 'mirror_text',
      is_present: 1,
    });
  }
  return candidateId;
}

// 9-cell matrix: classification × decision. After the refactor, the BRANCH
// depends only on the decision, but the classification is preserved in audit
// metadata so we still exercise all 9 combinations to lock the audit contract.
const MATRIX_CELLS: Array<{
  key: string;
  classification: 'strong' | 'weak' | 'none';
  userDecision: 'confirm' | 'correct' | 'decline';
  expectedBranch: 'promoted_co_leader' | 'declined';
}> = [
  { key: 'strong_confirm', classification: 'strong', userDecision: 'confirm', expectedBranch: 'promoted_co_leader' },
  { key: 'strong_correct', classification: 'strong', userDecision: 'correct', expectedBranch: 'promoted_co_leader' },
  { key: 'strong_decline', classification: 'strong', userDecision: 'decline', expectedBranch: 'declined'         },
  { key: 'weak_confirm',   classification: 'weak',   userDecision: 'confirm', expectedBranch: 'promoted_co_leader' },
  { key: 'weak_correct',   classification: 'weak',   userDecision: 'correct', expectedBranch: 'promoted_co_leader' },
  { key: 'weak_decline',   classification: 'weak',   userDecision: 'decline', expectedBranch: 'declined'         },
  { key: 'none_confirm',   classification: 'none',   userDecision: 'confirm', expectedBranch: 'promoted_co_leader' },
  { key: 'none_correct',   classification: 'none',   userDecision: 'correct', expectedBranch: 'promoted_co_leader' },
  { key: 'none_decline',   classification: 'none',   userDecision: 'decline', expectedBranch: 'declined'         },
];

const cellState = new Map<
  string,
  { memberId: string; clubId: string; candidateId: string }
>();

// Six-member cohort sharing one club, exercising the flat co-leader set + cap.
const COHORT_MEMBERS = ['m-cohort-1', 'm-cohort-2', 'm-cohort-3', 'm-cohort-4', 'm-cohort-5', 'm-cohort-6'];
let cohortClubId = '';
const cohortCandidateByMember = new Map<string, string>();

// Idempotency.
const IDEMPOTENT_MEMBER = 'member-idempotent';
let idempotentClubId = '';
let idempotentCandidateId = '';

// Co-lead cap: one member holds a card for each of four clubs. The first
// three claims make them a co-leader; the fourth is refused leadership.
const CROSS_CLUB_MEMBER = 'member-cross-club';
const crossClubs: string[] = [];
const crossCandidates: string[] = [];

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // 9-cell matrix: distinct member + club per cell. Matrix members are
  // prospective members on the last onboarding step (the wizard is where
  // these submissions happen), so the completion transition the promoted
  // cells assert is genuinely observable, and the declined cells show the
  // answer held until the explicit no-club answer completes onboarding.
  for (const cell of MATRIX_CELLS) {
    const memberId = `member-${cell.key}`;
    // The member carries the same legacy anchor the candidate below names: a
    // card is answerable only by the member whose own anchor its row matches.
    insertMember(db, { id: memberId, slug: memberId.replace(/-/g, '_'), login_email: `${memberId}@example.com`, onboarding: 'none', legacy_member_id: `lm-${cell.key}`, email_visibility: 'members' });
    grantTier1(db, memberId);
    insertOnboardingTask(db, memberId, 'personal_details', 'completed');
    insertOnboardingTask(db, memberId, 'legacy_claim', 'completed');
    const clubId = insertClub(db, { name: `Club ${cell.key}` });
    const candidateId = seedCandidate(db, {
      clubId,
      legacyMemberId: `lm-${cell.key}`,
      classification: cell.classification,
    });
    cellState.set(cell.key, { memberId, clubId, candidateId });
  }

  // Cohort: one club, six bootstrap_leader rows. Each claim becomes a flat
  // co-leader; the cap kicks in for the sixth.
  cohortClubId = insertClub(db, { name: 'Cohort Club' });
  for (const mid of COHORT_MEMBERS) {
    insertMember(db, { id: mid, slug: mid.replace(/-/g, '_'), login_email: `${mid}@example.com`, legacy_member_id: `lm-${mid}`, email_visibility: 'members' });
    grantTier1(db, mid);
    const candidateId = seedCandidate(db, {
      clubId: cohortClubId,
      legacyMemberId: `lm-${mid}`,
      classification: 'strong',
      role: 'leader',
    });
    cohortCandidateByMember.set(mid, candidateId);
  }

  // Idempotency: one strong candidate, submitted twice.
  insertMember(db, {
    id: IDEMPOTENT_MEMBER,
    slug: 'member_idempotent',
    login_email: 'idempotent@example.com',
    legacy_member_id: 'lm-idempotent',
    email_visibility: 'members',
  });
  grantTier1(db, IDEMPOTENT_MEMBER);
  idempotentClubId = insertClub(db, { name: 'Idempotent Club' });
  idempotentCandidateId = seedCandidate(db, {
    clubId: idempotentClubId,
    legacyMemberId: 'lm-idempotent',
    classification: 'strong',
  });

  // Co-lead cap: four cards for one member, one per club.
  insertMember(db, {
    id: CROSS_CLUB_MEMBER,
    slug: 'member_cross_club',
    login_email: 'cross_club@example.com',
    legacy_member_id: 'lm-cross',
    email_visibility: 'members',
  });
  grantTier1(db, CROSS_CLUB_MEMBER);
  // Every candidate carries this member's one legacy anchor. A member holds a
  // single legacy account, so their cards differ by club, never by which
  // legacy account they came from.
  for (const letter of ['A', 'B', 'C', 'D']) {
    const clubId = insertClub(db, { name: `Cross Club ${letter}` });
    crossClubs.push(clubId);
    crossCandidates.push(seedCandidate(db, {
      clubId,
      legacyMemberId: 'lm-cross',
      classification: 'strong',
    }));
  }

  db.close();

  const mod = await import('../../src/services/memberOnboardingService');
  svc = mod.memberOnboardingService;
});

afterAll(() => cleanupTestDb(dbPath));

describe('memberOnboardingService.submitClubAffiliationsResponse — 9-cell matrix', () => {
  for (const cell of MATRIX_CELLS) {
    it(`${cell.classification} × ${cell.userDecision} → ${cell.expectedBranch}`, () => {
      const state = cellState.get(cell.key)!;
      const result = svc.submitClubAffiliationsResponse(state.memberId, {
        candidateId: state.candidateId,
        userDecision: cell.userDecision,
        activitySignal: 'active',
      });

      expect(result.branch).toBe(cell.expectedBranch);
      expect(result.classification).toBe(cell.classification);

      const task = readOnboardingTask(state.memberId, 'club_affiliations');
      if (cell.expectedBranch === 'promoted_co_leader') {
        // Confirm writes a club affiliation, so the task completes; it is the
        // last onboarding step, so the held answer lands in that transaction
        // and nothing stays held.
        expect(task?.state).toBe('completed');
        expect(task?.completed_at).toBeTruthy();
        expect(readHeldClubAnswers(state.memberId)).toEqual([]);
      } else {
        // Decline leaves the member club-less; the task stays open so the
        // find-or-create-your-club guidance screen renders before it ends.
        expect(task?.state).not.toBe('completed');
        // Still a prospective member, so the answer is held on their own step
        // and no shared row or audit entry exists yet.
        expect(readHeldClubAnswers(state.memberId)).toEqual([
          expect.objectContaining({ kind: 'card', candidateId: state.candidateId, userDecision: 'decline' }),
        ]);
        expect(readBootstrapLeader(state.candidateId).status).toBe('provisional');
        expect(readClubAffiliationsAudits(state.memberId)).toHaveLength(0);

        // The explicit no-club answer completes onboarding and writes the hold.
        expect(svc.processNoClubsAnswer(state.memberId).kind).toBe('advance');
        expect(readHeldClubAnswers(state.memberId)).toEqual([]);
      }

      const leader = readBootstrapLeader(state.candidateId);
      if (cell.expectedBranch === 'promoted_co_leader') {
        expect(leader.status).toBe('claimed');
        expect(leader.claimed_member_id).toBe(state.memberId);
        expect(result.actualRole).toBe('co-leader');
        const cls = readClubLeaders(state.clubId);
        expect(cls).toHaveLength(1);
        expect(cls[0]).toEqual({ club_id: state.clubId, member_id: state.memberId, role: 'co-leader' });
        const affs = readAffiliations(state.memberId);
        expect(affs).toHaveLength(1);
        expect(affs[0]).toMatchObject({
          club_id: state.clubId,
          is_current: 1,
          source: 'legacy_claim',
        });
      } else {
        // declined
        expect(leader.status).toBe('rejected');
        expect(leader.claimed_member_id).toBeNull();
        expect(result.actualRole).toBeNull();
        expect(readClubLeaders(state.clubId)).toHaveLength(0);
        expect(readAffiliations(state.memberId)).toHaveLength(0);
      }

      const audits = readClubAffiliationsAudits(state.memberId);
      expect(audits).toHaveLength(1);
      const expectedAction =
        cell.expectedBranch === 'declined'
          ? 'wizard.club_affiliations.declined'
          : 'wizard.club_affiliations.promoted';
      expect(audits[0].action_type).toBe(expectedAction);
      expect(audits[0].entity_id).toBe(state.candidateId);
      const meta = JSON.parse(audits[0].metadata_json);
      expect(meta.classification).toBe(cell.classification);
    });
  }
});

describe('memberOnboardingService.submitClubAffiliationsResponse — multi-member cohort', () => {
  it('each claimant becomes a co-leader up to the cap; the 6th is affiliated only', () => {
    // Co-leaders are a flat equal set: every claimant of the same club becomes
    // a co-leader, up to the 5-co-leader cap.
    const r1 = svc.submitClubAffiliationsResponse(COHORT_MEMBERS[0], {
      candidateId: cohortCandidateByMember.get(COHORT_MEMBERS[0])!,
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(r1.branch).toBe('promoted_co_leader');
    expect(r1.actualRole).toBe('co-leader');

    for (const mid of COHORT_MEMBERS.slice(1, 5)) {
      const r = svc.submitClubAffiliationsResponse(mid, {
        candidateId: cohortCandidateByMember.get(mid)!,
        userDecision: 'confirm',
        activitySignal: 'active',
      });
      expect(r.branch).toBe('promoted_co_leader');
      expect(r.actualRole).toBe('co-leader');
    }

    // After 5 claims: club has 5 co-leaders (no head-leader role).
    const leaders = readClubLeaders(cohortClubId);
    expect(leaders).toHaveLength(5);
    expect(leaders.every((l) => l.role === 'co-leader')).toBe(true);

    // Member 6: cap hit. Bootstrap row is marked claimed; affiliation lands;
    // no club_leaders row is added. Admins can later add via A_* powers.
    const r6 = svc.submitClubAffiliationsResponse(COHORT_MEMBERS[5], {
      candidateId: cohortCandidateByMember.get(COHORT_MEMBERS[5])!,
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(r6.branch).toBe('affiliated_only');
    expect(r6.actualRole).toBeNull();

    // Leadership unchanged at 5.
    expect(readClubLeaders(cohortClubId)).toHaveLength(5);
    // Member 6 has an affiliation but no leadership row.
    const m6Affs = readAffiliations(COHORT_MEMBERS[5]);
    expect(m6Affs).toHaveLength(1);
    expect(m6Affs[0].club_id).toBe(cohortClubId);
    expect(readBootstrapLeader(cohortCandidateByMember.get(COHORT_MEMBERS[5])!).status).toBe('claimed');
  });
});

describe('memberOnboardingService.submitClubAffiliationsResponse — co-lead cap', () => {
  // Catches a co-lead cap below three (a member co-leading two clubs refused a
  // third through the wizard) and one that lets a fourth leadership claim land.
  it('a member co-leading two clubs claims a third as co-leader; a fourth claim leads nothing and adds no current club', () => {
    const [clubA, clubB, clubC, clubD] = crossClubs;
    for (const candidateId of crossCandidates.slice(0, 3)) {
      const r = svc.submitClubAffiliationsResponse(CROSS_CLUB_MEMBER, {
        candidateId,
        userDecision: 'confirm',
        activitySignal: 'active',
      });
      expect(r.branch).toBe('promoted_co_leader');
      expect(r.actualRole).toBe('co-leader');
    }
    for (const clubId of [clubA, clubB, clubC]) {
      expect(readClubLeaders(clubId).map((l) => l.member_id)).toEqual([CROSS_CLUB_MEMBER]);
    }

    // The fourth claim: the member already co-leads three clubs and, as a
    // co-leader is always a current member, holds three current ones. The
    // claim reports the cap and lands no leadership row and no current
    // affiliation at the fourth club.
    const d = svc.submitClubAffiliationsResponse(CROSS_CLUB_MEMBER, {
      candidateId: crossCandidates[3],
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(d.branch).toBe('cap_hit');
    expect(d.actualRole).toBeNull();
    expect(readClubLeaders(clubD)).toHaveLength(0);

    const current = readAffiliations(CROSS_CLUB_MEMBER).filter((a) => a.is_current === 1);
    expect(current.map((a) => a.club_id).sort()).toEqual([clubA, clubB, clubC].sort());
    expect(current.filter((a) => a.is_primary === 1)).toHaveLength(1);

    // The fourth claim is recorded as the cap it met, never as a promotion.
    const audits = readClubAffiliationsAudits(CROSS_CLUB_MEMBER);
    const latest = audits[audits.length - 1];
    expect(latest.action_type).toBe('wizard.club_affiliations.cap_hit');
    const meta = JSON.parse(latest.metadata_json);
    expect(meta.promote_branch).toBe('affiliated_only');
    expect(meta.cap_hit).toBe(true);
  });
});

describe('memberOnboardingService.submitClubAffiliationsResponse — idempotency', () => {
  it('re-submitting confirm on an already-claimed candidate is a no-op', () => {
    const first = svc.submitClubAffiliationsResponse(IDEMPOTENT_MEMBER, {
      candidateId: idempotentCandidateId,
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(first.branch).toBe('promoted_co_leader');

    expect(readClubLeaders(idempotentClubId)).toHaveLength(1);
    expect(readAffiliations(IDEMPOTENT_MEMBER)).toHaveLength(1);
    expect(readBootstrapLeader(idempotentCandidateId).status).toBe('claimed');

    // Second submit: status !== 'provisional' → short-circuit idempotent path.
    const second = svc.submitClubAffiliationsResponse(IDEMPOTENT_MEMBER, {
      candidateId: idempotentCandidateId,
      userDecision: 'confirm',
      activitySignal: 'active',
    });
    expect(second.branch).toBe('idempotent');

    expect(readClubLeaders(idempotentClubId)).toHaveLength(1);
    expect(readAffiliations(IDEMPOTENT_MEMBER)).toHaveLength(1);
    expect(readBootstrapLeader(idempotentCandidateId).status).toBe('claimed');
  });
});

describe('memberOnboardingService.submitClubAffiliationsResponse — affiliation already current elsewhere (D1)', () => {
  it('member already current at club X claims leadership of club Y: club_leaders row lands; is_current stays at X', () => {
    // Seed: member, two clubs, pre-existing is_current=1 affiliation at club X,
    // bootstrap leader candidate for club Y.
    const db = new BetterSqlite3(dbPath);
    const memberId = 'member-d1-current-elsewhere';
    insertMember(db, { id: memberId, slug: memberId.replace(/-/g, '_'), login_email: `${memberId}@example.com`, legacy_member_id: 'lm-d1', email_visibility: 'members' });
    grantTier1(db, memberId);
    const clubX = insertClub(db, { name: 'D1 Club X (pre-existing current)' });
    const clubY = insertClub(db, { name: 'D1 Club Y (new claim)' });
    // The pre-existing is_current=1 primary affiliation at clubX.
    insertMemberClubAffiliation(db, memberId, clubX, {
      id: 'mca-d1-pre', is_current: 1, is_primary: 1, source: 'admin',
    });
    const candidateY = seedCandidate(db, {
      clubId: clubY,
      legacyMemberId: 'lm-d1',
      classification: 'strong',
    });
    db.close();

    const result = svc.submitClubAffiliationsResponse(memberId, {
      candidateId: candidateY,
      userDecision: 'confirm',
      activitySignal: 'active',
    });

    // Leadership claim succeeded at club Y.
    expect(result.branch).toBe('promoted_co_leader');
    expect(result.actualRole).toBe('co-leader');
    expect(readClubLeaders(clubY)).toHaveLength(1);
    expect(readClubLeaders(clubX)).toHaveLength(0);

    // Member's affiliation state: both clubs are current, within the
    // current-club cap. The original is_current=1 at clubX is preserved and
    // the new is_current=1 at clubY lands beside it.
    const affs = readAffiliations(memberId);
    expect(affs).toHaveLength(2);
    expect(affs.map((a) => a.club_id).sort()).toEqual([clubX, clubY].sort());
    expect(affs.every((a) => a.is_current === 1)).toBe(true);
  });
});

describe('memberOnboardingService.submitClubAffiliationsResponse — validation', () => {
  it('throws ValidationError when candidateId is missing', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const state = cellState.get('strong_confirm')!;
    expect(() =>
      svc.submitClubAffiliationsResponse(state.memberId, { userDecision: 'confirm' }),
    ).toThrow(ValidationError);
  });

  it('throws ValidationError when userDecision is invalid', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const state = cellState.get('strong_confirm')!;
    expect(() =>
      svc.submitClubAffiliationsResponse(state.memberId, {
        candidateId: state.candidateId,
        userDecision: 'maybe',
      }),
    ).toThrow(ValidationError);
  });

  it('throws NotFoundError when candidateId does not exist', async () => {
    const { NotFoundError } = await import('../../src/services/serviceErrors');
    const state = cellState.get('strong_confirm')!;
    expect(() =>
      svc.submitClubAffiliationsResponse(state.memberId, {
        candidateId: 'cbl-does-not-exist',
        userDecision: 'confirm',
        activitySignal: 'active',
      }),
    ).toThrow(NotFoundError);
  });

  it('throws ValidationError when the activity answer is missing — both card answers are required', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const state = cellState.get('strong_confirm')!;
    expect(() =>
      svc.submitClubAffiliationsResponse(state.memberId, {
        candidateId: state.candidateId,
        userDecision: 'confirm',
      }),
    ).toThrow(ValidationError);
  });

  it('throws ValidationError on a retired activity value — the schema-wide vocabulary is not accepted', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const state = cellState.get('strong_confirm')!;
    expect(() =>
      svc.submitClubAffiliationsResponse(state.memberId, {
        candidateId: state.candidateId,
        userDecision: 'confirm',
        activitySignal: 'not_sure',
      }),
    ).toThrow(ValidationError);
  });
});
