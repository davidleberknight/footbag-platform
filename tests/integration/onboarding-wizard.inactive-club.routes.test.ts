/**
 * A club the person says is not active anymore gives them nothing: no
 * membership, no co-leader seat and no club page, whether it is listed, is
 * reached as an old leader, or exists only in the old data. Their answer is
 * still kept, because it is what lets the club be retired. Saying the same club
 * is still active is the other half of every case, so an absence here is never
 * an empty fixture.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberTierGrant,
  insertClub,
  insertOnboardingTask,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertClubBootstrapLeader,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3589');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

beforeAll(async () => {
  db = createTestDb(dbPath);
  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

type Activity = 'active' | 'not_active';
const STEP = '/register/wizard/club_affiliations';

let seq = 0;

/** A Tier 1 registrant on the club step, holding an old account. */
function registrant(): { memberId: string; legacyId: string } {
  seq += 1;
  const legacyId = `LM-INACTIVE-${seq}`;
  const memberId = insertMember(db, {
    slug: `inactive_club_${seq}`, login_email: `inactive-club-${seq}@example.com`,
    legacy_member_id: legacyId, onboarding: 'none', email_visibility: 'members',
  });
  insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
  insertOnboardingTask(db, memberId, 'personal_details', 'completed');
  insertOnboardingTask(db, memberId, 'legacy_claim', 'completed');
  return { memberId, legacyId };
}

function post(memberId: string, path: string, body: Record<string, string>) {
  return request(createApp()).post(path)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId })}`)
    .type('form').send(body);
}

/** Answer the one card with Yes, then finish the step if it is still open. */
async function answerYesAndFinish(memberId: string, kind: 'membership' | 'leadership', cardId: string, activity: Activity) {
  const res = await post(memberId, `${STEP}/submit`, {
    kind, candidateId: cardId, userDecision: 'confirm', activitySignal: activity,
  });
  expect(res.status, `${kind} ${activity}`).toBe(303);
  if (!onboarded(memberId)) {
    expect((await post(memberId, `${STEP}/none`, {})).status).toBe(303);
  }
  expect(onboarded(memberId)).toBe(true);
}

const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

function onboarded(memberId: string): boolean {
  return count(
    `SELECT COUNT(*) AS n FROM member_onboarding_tasks
      WHERE member_id = ? AND task_type = 'club_affiliations' AND state = 'completed'`, memberId,
  ) === 1;
}

/** What the person ended up with. */
function gained(memberId: string) {
  return {
    memberships: count('SELECT COUNT(*) AS n FROM member_club_affiliations WHERE member_id = ?', memberId),
    seats: count('SELECT COUNT(*) AS n FROM club_leaders WHERE member_id = ?', memberId),
    activePlayer: count('SELECT COUNT(*) AS n FROM active_player_grants WHERE member_id = ?', memberId),
  };
}

function answersKept(memberId: string): string[] {
  return (db.prepare('SELECT activity_signal FROM club_viability_signals WHERE member_id = ?')
    .all(memberId) as Array<{ activity_signal: string }>).map((r) => r.activity_signal);
}

function auditTypes(memberId: string): string[] {
  return (db.prepare(
    "SELECT action_type FROM audit_entries WHERE actor_member_id = ? AND action_type LIKE 'wizard.club_affiliations.%'",
  ).all(memberId) as Array<{ action_type: string }>).map((r) => r.action_type);
}

const cardStatus = (id: string) => (db.prepare(
  'SELECT resolution_status AS s FROM legacy_person_club_affiliations WHERE id = ?',
).get(id) as { s: string }).s;

describe('Yes to an old club the person says is not active anymore', () => {
  // Defect caught: someone who says a dead club is dead finishes signing up as
  // a current member of it, and is listed on its roster.
  it('joins nobody to a listed club, and keeps the answer', async () => {
    for (const activity of ['not_active', 'active'] as const) {
      const { memberId, legacyId } = registrant();
      const club = insertClub(db);
      const candidate = insertLegacyClubCandidate(db, { classification: 'pre_populate', mapped_club_id: club });
      const card = insertLegacyPersonClubAffiliation(db, { legacy_member_id: legacyId, legacy_club_candidate_id: candidate });

      await answerYesAndFinish(memberId, 'membership', card, activity);

      const joined = activity === 'active' ? 1 : 0;
      expect(gained(memberId), activity).toEqual({ memberships: joined, seats: 0, activePlayer: 0 });
      expect(cardStatus(card), activity).toBe(joined ? 'confirmed_current' : 'former_only');
      expect(answersKept(memberId), activity).toEqual([activity]);
      expect(auditTypes(memberId), activity).toEqual([
        joined ? 'wizard.club_affiliations.confirmed' : 'wizard.club_affiliations.former_only',
      ]);
    }
  });

  // Defect caught: an old leader who reports the club dead is made its
  // co-leader, and the report brings an inactive club back to active.
  it('seats nobody as co-leader and never revives the club', async () => {
    for (const activity of ['not_active', 'active'] as const) {
      const { memberId, legacyId } = registrant();
      const club = insertClub(db, { status: 'inactive' });
      const card = insertClubBootstrapLeader(db, {
        club_id: club, legacy_member_id: legacyId, role: 'leader', status: 'provisional',
      });

      await answerYesAndFinish(memberId, 'leadership', card, activity);

      const led = activity === 'active' ? 1 : 0;
      expect(gained(memberId), activity).toEqual({ memberships: led, seats: led, activePlayer: 0 });
      expect(db.prepare('SELECT status FROM clubs WHERE id = ?').get(club), activity)
        .toEqual({ status: led ? 'active' : 'inactive' });
      expect(db.prepare('SELECT status FROM club_bootstrap_leaders WHERE id = ?').get(card), activity)
        .toEqual({ status: led ? 'claimed' : 'rejected' });
      expect(answersKept(memberId), activity).toEqual([activity]);
    }
  });

  // Defect caught: a Yes about a club that exists only in the old data creates
  // a public page for a club its own old member says is gone.
  it('creates no page for a club known only from the old data', async () => {
    for (const activity of ['not_active', 'active'] as const) {
      const { memberId, legacyId } = registrant();
      const candidate = insertLegacyClubCandidate(db, {
        classification: 'onboarding_visible', display_name: `Sleepy Shred ${activity}`,
        city: `Sleepyville ${activity}`, country: 'Finland',
      });
      const card = insertLegacyPersonClubAffiliation(db, { legacy_member_id: legacyId, legacy_club_candidate_id: candidate });
      const clubsBefore = count('SELECT COUNT(*) AS n FROM clubs');

      await answerYesAndFinish(memberId, 'membership', card, activity);

      const made = activity === 'active' ? 1 : 0;
      expect(count('SELECT COUNT(*) AS n FROM clubs') - clubsBefore, activity).toBe(made);
      expect(gained(memberId), activity).toEqual({ memberships: made, seats: 0, activePlayer: 0 });
      expect(answersKept(memberId), activity).toEqual([activity]);
    }
  });
});
