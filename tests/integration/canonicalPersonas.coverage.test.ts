/**
 * Canonical persona catalog: every entry instantiates cleanly.
 *
 * Iterates CANONICAL_PERSONAS, seeds each into a fresh test DB via seedPersona,
 * and asserts: no DB constraint violation, and a member row lands under the
 * persona slug. As the
 * catalog grows (onboarding, legacy, club, payment-history, edge-case
 * variants), this test exercises every added persona without further edits.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { CANONICAL_PERSONAS } from '../../src/testkit/canonicalPersonas';
import { seedPersona, composePersonaBio } from '../../src/testkit/personaFactory';

// A persona is backed when its feature is built. Blocked personas are catalog-
// only placeholders (greyed on /dev/personas) for test cases that arrive with a
// future feature; they are never seeded.
const BACKED = CANONICAL_PERSONAS.filter((p) => !p.blockedBy);
const BLOCKED = CANONICAL_PERSONAS.filter((p) => p.blockedBy);

const { dbPath } = setTestEnv('3401');
let db: BetterSqlite3.Database;

beforeAll(() => {
  db = createTestDb(dbPath);
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('canonical persona catalog', () => {
  it('has unique slugs', () => {
    const slugs = CANONICAL_PERSONAS.map((p) => p.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it('every backed entry seeds without a DB constraint violation and lands a member', () => {
    const memberBySlug = db.prepare(`SELECT id FROM members WHERE slug = ?`);
    for (const spec of BACKED) {
      expect(() => db.transaction(() => seedPersona(db, spec))(), spec.slug).not.toThrow();
      const row = memberBySlug.get(spec.slug) as { id: string } | undefined;
      expect(row?.id, `${spec.slug} member row`).toBe(`member_persona_${spec.slug}`);
    }
  });

  it('every backed persona carries an About bio that marks it a test persona and states its purpose', () => {
    // The catalog is already seeded by the test above (shared db).
    const bioBySlug = db.prepare(`SELECT bio FROM members WHERE slug = ?`);
    for (const spec of BACKED) {
      const row = bioBySlug.get(spec.slug) as { bio: string } | undefined;
      // The seeded About text equals the single source the card also reads, so
      // the profile and the /dev/personas card cannot drift.
      expect(row?.bio, `${spec.slug} bio`).toBe(composePersonaBio(spec));
      expect(row?.bio, `${spec.slug} bio marks it a test persona`).toContain('Test persona');
    }
  });

  it('every seeded persona holding a current club affiliation holds exactly one primary', () => {
    // The catalog is already seeded by the test above (shared db). The schema
    // index enforces at most one primary and cannot enforce at least one, so
    // nothing but this catches a persona seeded as the secondary member of
    // their only club — a state no path through the application can reach.
    const offenders = db.prepare(`
      SELECT member_id, COUNT(*) AS current_rows, SUM(is_primary) AS primaries
        FROM member_club_affiliations
       WHERE is_current = 1
       GROUP BY member_id
      HAVING primaries <> 1
    `).all() as Array<{ member_id: string; current_rows: number; primaries: number }>;

    expect(
      offenders.map((o) => `${o.member_id} (${o.current_rows} current, ${o.primaries} primary)`),
    ).toEqual([]);
  });

  it('account-state personas seed the columns their gates read', () => {
    // The catalog is already seeded by the test above (shared db).
    const col = db.prepare(
      `SELECT email_verified_at, is_deceased, deceased_at, is_hof, deleted_at, deletion_grace_expires_at
       FROM members WHERE id = ?`,
    );
    type Row = {
      email_verified_at: string | null;
      is_deceased: number;
      deceased_at: string | null;
      is_hof: number;
      deleted_at: string | null;
      deletion_grace_expires_at: string | null;
    };
    const now = Date.now();

    const unverified = col.get('member_persona_unverified') as Row;
    expect(unverified.email_verified_at, 'unverified: email_verified_at is NULL').toBeNull();

    const deceased = col.get('member_persona_deceased') as Row;
    expect(deceased.is_deceased, 'deceased: is_deceased=1').toBe(1);
    expect(deceased.deceased_at, 'deceased: deceased_at set').not.toBeNull();
    expect(deceased.is_hof, 'deceased: HoF honor preserved').toBe(1);

    const open = col.get('member_persona_del_grace_open') as Row;
    expect(open.deleted_at, 'grace-open: deleted_at set').not.toBeNull();
    expect(
      new Date(open.deletion_grace_expires_at as string).getTime(),
      'grace-open: restoration window still in the future',
    ).toBeGreaterThan(now);

    const elapsed = col.get('member_persona_del_grace_elapsed') as Row;
    expect(elapsed.deleted_at, 'grace-elapsed: deleted_at set').not.toBeNull();
    expect(
      new Date(elapsed.deletion_grace_expires_at as string).getTime(),
      'grace-elapsed: restoration window already elapsed',
    ).toBeLessThan(now);
  });

  // Defect caught: a tester told that a restriction can be lifted, or that a
  // suspension cannot, finds the opposite, or meets a decision the site itself
  // would have refused to record.
  it('restricted personas hold a restriction the site could have made, only one of which an administrator can lift', async () => {
    const { memberDisciplineService, checkDecision } = await import('../../src/services/memberDisciplineService');
    const restriction = db.prepare(
      'SELECT id, restricted_at, restricted_by, restriction_reason, restricted_until FROM members WHERE id = ?',
    );
    const decisions = db.prepare('SELECT * FROM membership_discipline_decisions WHERE member_id = ?');
    type Row = {
      id: string; restricted_at: string | null; restricted_by: string | null;
      restriction_reason: string | null; restricted_until: string | null;
    };

    const byAdmin = restriction.get('member_persona_restricted_by_admin') as Row;
    expect(byAdmin.restricted_at).not.toBeNull();
    expect(byAdmin.restricted_by).toBe('member_persona_admin_t2');
    expect(byAdmin.restricted_until).toBeNull();
    expect(decisions.all(byAdmin.id)).toEqual([]);
    expect(memberDisciplineService.canLift(byAdmin)).toBe(true);

    const byBoard = restriction.get('member_persona_suspended_by_board') as Row;
    const onFile = decisions.all(byBoard.id) as Array<Record<string, string | null>>;
    expect(onFile).toHaveLength(1);
    expect(onFile[0].outcome).toBe('suspended');
    expect(byBoard.restricted_until).toBe(onFile[0].suspended_until);
    expect(memberDisciplineService.canLift(byBoard)).toBe(false);
    expect(() => checkDecision({
      outcome: onFile[0].outcome ?? '',
      decidedBy: onFile[0].decided_by ?? '',
      noticeDate: onFile[0].notice_date ?? '',
      hearingDate: onFile[0].hearing_date ?? '',
      decisionDate: onFile[0].decision_date ?? '',
      suspendedUntil: onFile[0].suspended_until ?? '',
      reason: onFile[0].reason ?? '',
      noticeReasons: onFile[0].notice_reasons ?? '',
      memberResponse: '',
    })).not.toThrow();
  });

  it('honors personas seed their standing flags', () => {
    const flags = db.prepare(`SELECT is_hof, is_bap, is_board FROM members WHERE id = ?`);
    expect((flags.get('member_persona_honors_hof') as { is_hof: number }).is_hof).toBe(1);
    expect((flags.get('member_persona_honors_bap') as { is_bap: number }).is_bap).toBe(1);
    expect((flags.get('member_persona_honors_board') as { is_board: number }).is_board).toBe(1);
  });

  it('a claimable old account flagged admin on the old site leaves its claimant without a live admin role', () => {
    const member = db
      .prepare(`SELECT is_admin FROM members WHERE id = ?`)
      .get('member_persona_claim_legacy_admin') as { is_admin: number };
    const legacy = db
      .prepare(`SELECT legacy_is_admin FROM legacy_members WHERE legacy_member_id = ?`)
      .get('legmem_persona_claim_legacy_admin') as { legacy_is_admin: number };
    expect(legacy.legacy_is_admin, 'legacy row carries the admin flag').toBe(1);
    expect(member.is_admin, 'live member did NOT inherit admin').toBe(0);
  });

  it('club-role personas seed live club_leaders co-leader rows, in different clubs', () => {
    const leadership = db.prepare(`SELECT club_id, role FROM club_leaders WHERE member_id = ?`);
    const leaderA = leadership.get('member_persona_club_leader') as { club_id: string; role: string };
    const coleader = leadership.get('member_persona_club_coleader') as { club_id: string; role: string };
    const leaderB = leadership.get('member_persona_club_leader_b') as { club_id: string; role: string };

    expect(leaderA?.role, 'club_leader is a live co-leader').toBe('co-leader');
    expect(coleader?.role, 'club_coleader is a live co-leader').toBe('co-leader');
    expect(leaderB?.role, 'club_leader_b is a live co-leader').toBe('co-leader');
    // The adjacent-owner co-leads a different club than club_leader (the BOLA shape).
    expect(leaderB.club_id, 'adjacent co-leader is in a different club').not.toBe(leaderA.club_id);
  });

  it('tier0 Active Player co-leader holds a live co-leader row on Active Player benefits alone', () => {
    const memberId = 'member_persona_t0_ap_coleader';
    const tier = db
      .prepare(`SELECT tier_status FROM member_tier_current WHERE member_id = ?`)
      .get(memberId) as { tier_status: string } | undefined;
    expect(tier?.tier_status ?? 'tier0', 'no paid tier grant').toBe('tier0');

    const ap = db
      .prepare(`SELECT is_active_player FROM member_active_player_current WHERE member_id = ?`)
      .get(memberId) as { is_active_player: number } | undefined;
    expect(ap?.is_active_player, 'current Active Player grant is live').toBe(1);

    const leader = db
      .prepare(`SELECT role FROM club_leaders WHERE member_id = ?`)
      .get(memberId) as { role: string } | undefined;
    expect(leader?.role, 'live club_leaders co-leader row').toBe('co-leader');
  });

  it('the Active Player trio spans the three states the expiry job distinguishes', () => {
    // Settled, inside the reminder window, and lapsed. The job reads a different
    // branch for each, so a catalog missing the middle one leaves the reminder
    // path with no persona at all.
    const read = (slug: string) =>
      db
        .prepare(`SELECT is_active_player, active_player_expires_at
                    FROM member_active_player_current WHERE member_id = ?`)
        .get(`member_persona_${slug}`) as
        | { is_active_player: number; active_player_expires_at: string | null }
        | undefined;
    const days = (iso: string) =>
      Math.round((new Date(iso).getTime() - Date.now()) / 86_400_000);

    const settled = read('ap_active');
    expect(settled?.is_active_player, 'ap_active is current').toBe(1);
    expect(days(settled!.active_player_expires_at!), 'ap_active sits clear of both offsets')
      .toBeGreaterThan(30);

    const expiring = read('ap_expiring');
    expect(expiring?.is_active_player, 'ap_expiring is still current').toBe(1);
    const expiringDays = days(expiring!.active_player_expires_at!);
    expect(expiringDays, 'ap_expiring is inside the reminder window').toBeLessThanOrEqual(30);
    expect(expiringDays, 'ap_expiring has not already lapsed').toBeGreaterThan(0);

    const lapsed = read('ap_expired');
    expect(lapsed?.is_active_player, 'ap_expired has lapsed').toBe(0);
    expect(days(lapsed!.active_player_expires_at!), 'ap_expired is in the past').toBeLessThan(0);
  });

  it('tier0 bootstrap-leader holds a bootstrap claim with no live co-leader row', () => {
    const memberId = 'member_persona_t0_bootstrap_leader';
    const bootstrap = db
      .prepare(`SELECT id FROM club_bootstrap_leaders WHERE claimed_member_id = ?`)
      .get(memberId) as { id: string } | undefined;
    expect(bootstrap?.id, 'club_bootstrap_leaders claim row exists').toBeTruthy();

    const signal = db
      .prepare(`SELECT COUNT(*) AS n FROM club_bootstrap_leader_signals WHERE bootstrap_leader_id = ?`)
      .get(bootstrap!.id) as { n: number };
    expect(signal.n, 'at least one leadership signal').toBeGreaterThan(0);

    const live = db
      .prepare(`SELECT id FROM club_leaders WHERE member_id = ?`)
      .get(memberId) as { id: string } | undefined;
    expect(live, 'no live club_leaders row until the claim is promoted').toBeUndefined();
  });

  it('every backed persona is exercised: its seeded state matches its declared spec', () => {
    const m = db.prepare(
      `SELECT display_name, is_admin, is_hof, is_bap, is_board, is_deceased,
              email_verified_at, deleted_at, legacy_member_id, historical_person_id, birth_date
         FROM members WHERE id = ?`,
    );
    const anchorN = db.prepare(`SELECT COUNT(*) AS n FROM member_declared_anchors WHERE member_id = ?`);
    const claimMarkersOf = db.prepare(
      `SELECT birth_date_changes, last_attempt_opened_at FROM member_onboarding_tasks
        WHERE member_id = ? AND task_type = 'legacy_claim'`,
    );
    const tierOf = db.prepare(`SELECT tier_status FROM member_tier_current WHERE member_id = ?`);
    const apOf = db.prepare(
      `SELECT is_active_player FROM member_active_player_current WHERE member_id = ?`,
    );
    const roleOf = db.prepare(`SELECT role FROM club_leaders WHERE member_id = ?`);
    const payN = db.prepare(`SELECT COUNT(*) AS n FROM payments WHERE member_id = ?`);
    const mlN = db.prepare(`SELECT COUNT(*) AS n FROM mailing_list_subscriptions WHERE member_id = ?`);
    const affN = db.prepare(`SELECT COUNT(*) AS n FROM member_club_affiliations WHERE member_id = ?`);
    const onbCompletedN = db.prepare(
      `SELECT COUNT(*) AS n FROM member_onboarding_tasks WHERE member_id = ? AND state = 'completed'`,
    );
    const onbStateOf = db.prepare(`SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?`);
    // A seeded administrator question is two rows, not one: the queue item that
    // raises the matter and the question hung off it. Read them together, since
    // a question pointing at no item is exactly the shape the seeder must never
    // produce.
    const questionOf = db.prepare(
      `SELECT mm.subject, mm.body_text, mm.expected_answer_kind, mm.status AS message_status,
              mm.answered_at, wq.entity_type, wq.status AS item_status
         FROM member_messages mm
         JOIN work_queue_items wq ON wq.id = mm.work_queue_item_id
        WHERE mm.recipient_member_id = ?`,
    );
    const linkHelpOf = db.prepare(
      `SELECT status FROM work_queue_items
        WHERE entity_id = ? AND task_type = 'member_link_help_request'`,
    );
    type MemberRow = {
      display_name: string;
      is_admin: number;
      is_hof: number;
      is_bap: number;
      is_board: number;
      is_deceased: number;
      email_verified_at: string | null;
      deleted_at: string | null;
      legacy_member_id: string | null;
      historical_person_id: string | null;
      birth_date: string | null;
    };
    const countN = (stmt: ReturnType<typeof db.prepare>, id: string): number =>
      (stmt.get(id) as { n: number }).n;

    for (const spec of BACKED) {
      const id = `member_persona_${spec.slug}`;
      const member = m.get(id) as MemberRow | undefined;
      expect(member, `${spec.slug} seeded`).toBeTruthy();
      // Identity round-trips intact: this is the invariant the edge-identity
      // personas (unicode / RTL-override / homoglyph names) carry.
      expect(member!.display_name, `${spec.slug} display name`).toBe(spec.displayName);
      expect(member!.is_admin, `${spec.slug} is_admin`).toBe(spec.isAdmin ? 1 : 0);
      // Every member the application can produce carries a date of birth: the
      // wizard requires one before anyone becomes a member, and the profile
      // edit form requires it on save. A persona seeded without one is not a
      // reachable state, and exploring their profile would hit a validation
      // error no real member could meet. Registration collects none of the
      // personal details, so a persona that has not answered that step holds
      // no date of birth, exactly as a real one does.
      const personalDetailsAnswered = spec.onboardingTasks === undefined
        || spec.onboardingTasks.personal_details === 'completed';
      if (personalDetailsAnswered) {
        expect(member!.birth_date, `${spec.slug} birth date`).toBeTruthy();
      } else {
        expect(member!.birth_date, `${spec.slug} has no birth date before answering`).toBeNull();
      }
      if (spec.legacy?.birthDate) {
        expect(member!.birth_date, `${spec.slug} declared birth date`).toBe(spec.legacy.birthDate);
      }

      if (spec.tier !== 'tier0') {
        const t = tierOf.get(id) as { tier_status: string } | undefined;
        expect(t?.tier_status, `${spec.slug} tier`).toBe(spec.tier);
      }
      if (spec.honors?.hof) expect(member!.is_hof, `${spec.slug} HoF`).toBe(1);
      if (spec.honors?.bap) expect(member!.is_bap, `${spec.slug} BAP`).toBe(1);
      if (spec.honors?.board) expect(member!.is_board, `${spec.slug} Board`).toBe(1);
      if (spec.isDeceased) expect(member!.is_deceased, `${spec.slug} deceased`).toBe(1);
      if (spec.emailVerified === false) {
        expect(member!.email_verified_at, `${spec.slug} unverified`).toBeNull();
      }
      if (spec.deletionState) expect(member!.deleted_at, `${spec.slug} soft-deleted`).not.toBeNull();
      const prospective = spec.onboardingTasks !== undefined
        && (['personal_details', 'legacy_claim', 'club_affiliations'] as const)
          .some((t) => spec.onboardingTasks?.[t] !== 'completed');
      if (spec.legacy?.linked && prospective) {
        // A prospective member's claim is held on the claim step's task row and
        // nothing is linked on the member row until onboarding completes.
        expect(member!.legacy_member_id, `${spec.slug} links nothing while onboarding`).toBeNull();
        const held = db.prepare(
          `SELECT answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'legacy_claim'`,
        ).get(id) as { answer_json: string | null } | undefined;
        expect(held?.answer_json, `${spec.slug} claim held`).toContain('"accountId"');
      } else if (spec.legacy?.linked) {
        expect(member!.legacy_member_id, `${spec.slug} legacy linked`).not.toBeNull();
        // A real claim takes the account and its linked record together, so a
        // linked pair persona holding only the account is a state no claim
        // produces.
        if ((spec.legacy.shape ?? 'pair') === 'pair') {
          expect(member!.historical_person_id, `${spec.slug} linked record held too`).not.toBeNull();
        }
      }
      if (spec.declaredAnchors) {
        expect(countN(anchorN, id), `${spec.slug} declared anchors`).toBe(spec.declaredAnchors.length);
      }
      if (spec.legacyClaimTask) {
        const markers = claimMarkersOf.get(id) as
          { birth_date_changes: number | null; last_attempt_opened_at: string | null } | undefined;
        expect(markers?.birth_date_changes ?? 0, `${spec.slug} date-of-birth changes`)
          .toBe(spec.legacyClaimTask.birthDateChanges ?? 0);
        expect(markers?.last_attempt_opened_at != null, `${spec.slug} last attempt opened`)
          .toBe(spec.legacyClaimTask.lastAttemptOpened === true);
      }
      if (spec.adminQuestion) {
        // The persona exists so both sides of the question channel are
        // explorable from a standing start, which needs an OPEN item and an
        // UNANSWERED question. A regression that seeded the question already
        // answered, or hung it off the wrong task type, would leave the
        // persona seeded and useless, and nothing else would notice.
        const q = questionOf.get(id) as {
          subject: string | null;
          body_text: string | null;
          expected_answer_kind: string;
          message_status: string;
          answered_at: string | null;
          entity_type: string;
          item_status: string;
        } | undefined;
        expect(q, `${spec.slug} seeded question`).toBeTruthy();
        expect(q!.subject, `${spec.slug} question subject`).toBe(spec.adminQuestion.subject);
        expect(q!.body_text, `${spec.slug} question body`).toBe(spec.adminQuestion.body);
        expect(q!.expected_answer_kind, `${spec.slug} answer kind`)
          .toBe(spec.adminQuestion.answerKind);
        // A persona declaring an answer must be seeded answered, and one that
        // does not must be seeded waiting. Getting this backwards leaves the
        // persona seeded and useless, and nothing else would notice.
        if (spec.adminQuestion.answer) {
          expect(q!.message_status, `${spec.slug} question answered`).toBe('answered');
          expect(q!.answered_at, `${spec.slug} answered timestamp`).not.toBeNull();
        } else {
          expect(q!.message_status, `${spec.slug} question still waiting`).toBe('sent');
          expect(q!.answered_at, `${spec.slug} question still waiting`).toBeNull();
        }
        expect(q!.entity_type, `${spec.slug} question item is member-scoped`).toBe('member');
        // The item stays open either way: an answer is not a resolution, and the
        // matter is still the administrator's to close.
        expect(q!.item_status, `${spec.slug} question item still open`).toBe('open');
      } else {
        const q = questionOf.get(id);
        expect(q, `${spec.slug} has no seeded question`).toBeUndefined();
      }
      if (spec.linkHelpRequest && !spec.adminQuestion) {
        // The matter an administrator would ask from, with no question on it.
        // Without the item there is no card, and the persona proves nothing
        // about a control being withheld.
        const item = linkHelpOf.get(id) as { status: string } | undefined;
        expect(item, `${spec.slug} seeded link-help item`).toBeTruthy();
        expect(item!.status, `${spec.slug} link-help item open`).toBe('open');
      }
      if (spec.activePlayer) {
        const expectActive = spec.activePlayer.expiresInDays > 0 ? 1 : 0;
        const ap = apOf.get(id) as { is_active_player: number } | undefined;
        expect(ap?.is_active_player ?? 0, `${spec.slug} active-player`).toBe(expectActive);
      }
      if (spec.club?.role) {
        const r = roleOf.get(id) as { role: string } | undefined;
        expect(r?.role, `${spec.slug} co-leader row`).toBe('co-leader');
      }
      if (spec.payments?.length) {
        expect(countN(payN, id), `${spec.slug} payment rows`).toBe(spec.payments.length);
      }
      if (spec.mailingList || spec.isAdmin) {
        const declared = spec.mailingList
          ? (Array.isArray(spec.mailingList) ? spec.mailingList : [spec.mailingList])
          : [];
        const declaresAdminAlerts = declared.some((ml) => (ml.listSlug ?? 'announce') === 'admin-alerts');
        // An admin carries an automatic admin-alerts subscription on top of any
        // declared lists, unless the spec already declares admin-alerts itself.
        const want = declared.length + (spec.isAdmin && !declaresAdminAlerts ? 1 : 0);
        expect(countN(mlN, id), `${spec.slug} mailing-list rows`).toBe(want);
      }
      if (spec.clubs?.length) {
        expect(countN(affN, id), `${spec.slug} club affiliations`).toBeGreaterThanOrEqual(
          spec.clubs.length,
        );
      }
      if (spec.onboardingTasks) {
        // Assert the seeded state of each declared task, not just that some row
        // exists: a regression that wrote every task as 'completed' would slip
        // past a bare row-count check.
        for (const [taskType, wantState] of Object.entries(spec.onboardingTasks)) {
          const row = onbStateOf.get(id, taskType) as { state: string } | undefined;
          expect(row?.state, `${spec.slug} ${taskType} state`).toBe(wantState);
        }
      } else {
        // Membership is an authorization level, so a persona that declares no
        // per-task state is a full member: all three tasks completed. A persona
        // silently seeded short of that would have no profile page and reach no
        // member capability, which would void whatever it exists to test.
        expect(countN(onbCompletedN, id), `${spec.slug} completed onboarding rows`).toBe(3);
      }
    }
  });

  it('admin personas carry the admin-alerts subscription; non-admins do not', () => {
    // Holding the admin role subscribes a member to admin-alerts (the steady
    // state a grant or bootstrap reaches), so the seeded admin matches that
    // invariant and the work-queue fan-out has a target on /dev/outbox.
    const sub = db.prepare(
      `SELECT status FROM mailing_list_subscriptions WHERE member_id = ? AND mailing_list_id = 'admin-alerts'`,
    );
    for (const spec of BACKED) {
      const id = `member_persona_${spec.slug}`;
      const row = sub.get(id) as { status: string } | undefined;
      if (spec.isAdmin) {
        expect(row?.status, `${spec.slug} admin-alerts subscription`).toBe('subscribed');
      } else {
        const declared = spec.mailingList
          ? (Array.isArray(spec.mailingList) ? spec.mailingList : [spec.mailingList])
          : [];
        const declaresAdminAlerts = declared.some((ml) => (ml.listSlug ?? 'announce') === 'admin-alerts');
        if (!declaresAdminAlerts) {
          expect(row, `${spec.slug} has no admin-alerts row`).toBeUndefined();
        }
      }
    }
  });

  it('blocked personas are catalog-only and never seeded', () => {
    const memberBySlug = db.prepare(`SELECT id FROM members WHERE slug = ?`);
    for (const spec of BLOCKED) {
      // The seed-and-land test seeds only BACKED personas, so a blocked persona
      // must have no seeded member row (it renders greyed on /dev/personas).
      expect(memberBySlug.get(spec.slug), `${spec.slug} not seeded`).toBeUndefined();
    }
  });
});
