/**
 * refreshAllPersonas — scoped persona teardown + reseed.
 *
 * Real SQLite (no mocks). Each test builds a fresh schema, seeds the canonical
 * catalog by calling refreshAllPersonas against an empty DB, then exercises one
 * dimension.
 *
 * No passwordHash is passed: seeded members get the factory placeholder hash, so
 * the module never imports the env-gated persona secret (FOOTBAG_ENV is unset
 * under Vitest).
 */
import { describe, it, expect, afterAll, beforeEach, afterEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { MINUTE_MS, isoFromNow } from '../fixtures/clock';
import { refreshAllPersonas } from '../../src/testkit/personaRefreshRunner';
import {
  insertMember,
  insertClub,
  insertLegacyMember,
  insertMemberClubAffiliation,
  insertMemberTierGrant,
  insertAuditEntry,
  insertPayment,
  insertLegacyClubCandidate,
  insertWorkQueueItem,
  insertMemberMessage,
  insertClubLeader,
  insertMemberDeclaredAnchor,
  insertActivePlayerGrant,
  insertPaymentStatusTransition,
  insertActivePlayerReminderSent,
  insertCandidateCleanupResolution,
  insertClubCleanupClaim,
  insertRecurringDonationSubscription,
  insertMemberLink,
  insertMemberAnnouncement,
  insertNewsItem,
} from '../../src/testkit/personaRowBuilders';
import {
  insertOutboxEmail,
  insertAccountToken,
  insertClubViabilitySignal,
  insertMediaItem,
  insertMemberGallery,
  insertGalleryCriterionTag,
  insertMediaJob,
  insertActivePlayerVouch,
  insertEvent,
  insertRegistration,
  insertEventRegistrationReminderSent,
  insertEventResultsReminderSent,
  insertEventResultsException,
  insertEventOrganizer,
  insertEmailArchive,
  insertResultsUpload,
  insertResultEntry,
  insertResultParticipant,
  insertSystemConfig,
  insertMembershipDisciplineDecision,
  insertMediaFlag,
  insertBarredEmailHash,
} from '../fixtures/factories';
import {
  insertWorkQueueTopicOwner,
  insertDiscipline,
  insertFreeformTag,
  attachMediaTag,
} from '../../src/testkit/personaRowBuilders';
import {
  MEMBER_REFERENCE_TEARDOWN,
  MEMBER_REFERENCE_EXEMPTIONS,
} from '../../src/testkit/personaRefreshRunner';

const { dbPath } = setTestEnv('3097');

const T1 = 'member_persona_t1_paid';
const T2 = 'member_persona_t2_paid';

let db: BetterSqlite3.Database;

const tierOf = (memberId: string): string | undefined =>
  (db.prepare(`SELECT tier_status FROM member_tier_current WHERE member_id = ?`).get(memberId) as
    | { tier_status: string }
    | undefined)?.tier_status;

const count = (sql: string, ...params: unknown[]): number =>
  (db.prepare(sql).get(...params) as { n: number }).n;

afterAll(() => {
  cleanupTestDb(dbPath);
});

beforeEach(() => {
  cleanupTestDb(dbPath);
  db = createTestDb(dbPath);
  // Baseline: seed the canonical catalog from an empty DB.
  refreshAllPersonas(db);
});

afterEach(() => {
  db.close();
});

describe('refreshAllPersonas', () => {
  it('resets a tier upgrade that stuck in the append-only ledger', () => {
    expect(tierOf(T1)).toBe('tier1');

    // Simulate an in-app upgrade: a later-stamped grant wins member_tier_current.
    const upgradeAt = isoFromNow(MINUTE_MS);
    insertMemberTierGrant(db, {
      member_id: T1,
      new_tier_status: 'tier2',
      created_at: upgradeAt,
      reason_code: 'purchase.tier2',
    });
    expect(tierOf(T1)).toBe('tier2');

    refreshAllPersonas(db);

    // Back to the seeded tier, and the upgrade grant is physically gone — proving
    // the row was deleted, not merely out-voted by a fresh seed grant.
    expect(tierOf(T1)).toBe('tier1');
    const grants = db
      .prepare(`SELECT created_at, new_tier_status FROM member_tier_grants WHERE member_id = ?`)
      .all(T1) as { created_at: string; new_tier_status: string }[];
    expect(grants).toHaveLength(1);
    expect(grants[0].new_tier_status).toBe('tier1');
    expect(grants.some((g) => g.created_at === upgradeAt)).toBe(false);
  });

  // Defect caught: a refresh drops a persona's old records or nickname pair,
  // so the claim journey it exists for no longer reproduces.
  it('rebuilds persona-owned claim rows: accounts, records and nickname pairs', () => {
    expect(count(`SELECT COUNT(*) AS n FROM legacy_members WHERE legacy_member_id = ?`, 'legmem_persona_legacy_linked')).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM members WHERE id = ?`, 'member_persona_legacy_linked')).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM historical_persons WHERE person_id = ?`, 'person_persona_claim_record_only_rec')).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM historical_persons WHERE person_id = ?`, 'person_persona_claim_namesakes_alt_1')).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM legacy_members WHERE legacy_member_id = ?`, 'legmem_persona_claim_shared_email_twin')).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM given_name_variants WHERE short_form_normalized = 'lulo'`)).toBe(1);
  });

  // Defect caught: a real member who claimed a persona namesake record keeps a
  // link to it, so the record delete fails and the refresh rolls back.
  it('detaches a real member from a persona namesake record they claimed', () => {
    insertMember(db, {
      id: 'member-outsider-namesake', slug: 'outsider_namesake',
      historical_person_id: 'person_persona_claim_namesakes_alt_1',
    });
    expect(() => refreshAllPersonas(db)).not.toThrow();
    const row = db.prepare(`SELECT historical_person_id FROM members WHERE id = 'member-outsider-namesake'`)
      .get() as { historical_person_id: string | null };
    expect(row.historical_person_id).toBeNull();
  });

  it('leaves non-persona data untouched', () => {
    insertMember(db, { id: 'member-outsider-1', slug: 'outsider_1' });
    insertMemberTierGrant(db, { member_id: 'member-outsider-1', new_tier_status: 'tier1' });
    insertClub(db, { id: 'club-outsider-1' });
    // An audit row referencing a persona member but written by a non-persona actor.
    insertAuditEntry(db, {
      created_by: 'real-system',
      action_type: 'member.profile_updated',
      entity_id: T1,
    });
    // The shared mailing_lists parent (seeded by ml_subscribed) must survive teardown.
    expect(count(`SELECT COUNT(*) AS n FROM mailing_lists WHERE slug = 'announce'`)).toBe(1);

    refreshAllPersonas(db);

    expect(count(`SELECT COUNT(*) AS n FROM members WHERE id = 'member-outsider-1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM member_tier_grants WHERE member_id = 'member-outsider-1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM clubs WHERE id = 'club-outsider-1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM audit_entries WHERE created_by = 'real-system'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM mailing_lists WHERE slug = 'announce'`)).toBe(1);
  });

  it('is idempotent: repeated refreshes do not accumulate or throw', () => {
    const personaMembers = () => count(`SELECT COUNT(*) AS n FROM members WHERE id LIKE 'member_persona_%'`);
    const clubs = () => count(`SELECT COUNT(*) AS n FROM clubs`);
    const tags = () => count(`SELECT COUNT(*) AS n FROM tags`);
    const variants = () => count(`SELECT COUNT(*) AS n FROM name_variants`);

    const m0 = personaMembers();
    const c0 = clubs();
    const t0 = tags();
    const v0 = variants();

    expect(() => refreshAllPersonas(db)).not.toThrow();
    expect(() => refreshAllPersonas(db)).not.toThrow();

    // Stable counts prove teardown removed the prior round's random-id rows
    // (clubs/tags) and PK-keyed rows (members/name_variants) before reseeding.
    expect(personaMembers()).toBe(m0);
    expect(clubs()).toBe(c0);
    expect(tags()).toBe(t0);
    expect(variants()).toBe(v0);
    expect(tierOf(T1)).toBe('tier1');
  });

  it('tears down every row a tester session can mint through deployed flows', () => {
    const TS = '2026-01-01T00:00:00.000Z';

    // A real (non-seeded) club the persona joined and leads: the club itself
    // must survive refresh; only the persona's membership rows go.
    insertClub(db, { id: 'club-real-keep-1' });
    insertMemberClubAffiliation(db, T1, 'club-real-keep-1');
    insertClubLeader(db, { id: 'cl-real-1', club_id: 'club-real-keep-1', member_id: T1 });
    insertClubViabilitySignal(db, {
      id: 'cvs-persona-1',
      created_at: TS,
      member_id: T1,
      club_id: 'club-real-keep-1',
      source_stage: 'stage1b_affiliated',
      activity_signal: 'active',
    });

    // Auth and identity flows: reset token, declared anchor, a verify token,
    // and a notification email.
    insertAccountToken(db, T1, {
      id: 'tok-persona-1', token_type: 'password_reset', token_hash: 'hash-1',
      issued_at: TS, expires_at: TS,
    });
    insertMemberDeclaredAnchor(db, {
      id: 'anchor-persona-1', created_at: TS, member_id: T1,
      anchor_type: 'old_email', anchor_value: 'old@example.com',
    });
    insertAccountToken(db, T1, {
      id: 'tok-persona-2',
      token_type: 'email_verify', token_hash: 'hash-2',
      issued_at: TS, expires_at: TS,
    });
    insertOutboxEmail(db, { id: 'out-persona-1', recipient_member_id: T1, subject: 'Welcome' });

    // A purchase: the persona as audit ACTOR, the payment, and its append-only
    // status transition.
    insertAuditEntry(db, {
      created_by: 'system',
      actor_type: 'member',
      actor_member_id: T1,
      action_type: 'payment.checkout_started',
      entity_type: 'payment',
      entity_id: 'pay-persona-pst-1',
    });
    insertPayment(db, { id: 'pay-persona-pst-1', member_id: T1, status: 'pending' });
    insertPaymentStatusTransition(db, {
      id: 'pst-persona-1', created_at: TS, payment_id: 'pay-persona-pst-1',
      event_type: 'payment_intent.succeeded', to_status: 'succeeded', transition_at: TS,
    });

    // Media flows: an uploaded photo and a created gallery.
    insertMediaItem(db, {
      id: 'media-persona-1',
      uploader_member_id: T1,
      uploaded_at: TS,
      s3_key_thumb: 'k/thumb.jpg',
      s3_key_display: 'k/display.jpg',
    });
    insertMemberGallery(db, {
      id: 'gal-persona-1', created_at: TS, owner_member_id: T1, name: 'My Gallery',
    });

    // Admin-persona surfaces: a work-queue item the persona resolved (about a
    // real entity, so the row must survive minus its resolver), one about the
    // persona, and a curator video job the persona started.
    insertWorkQueueItem(db, {
      id: 'wq-resolved-1',
      task_type: 'link_help',
      entity_type: 'club',
      entity_id: 'club-real-keep-1',
      status: 'resolved',
      resolved_at: TS,
      resolved_by_member_id: T2,
    });
    insertWorkQueueItem(db, {
      id: 'wq-entity-1',
      task_type: 'contact_admin',
      entity_id: T1,
    });

    // An administrator's question to the persona, and a second question that
    // hangs off a persona-scoped item while naming nobody the persona sweep
    // matches. The runner deletes messages by member AND by the queue items
    // belonging to a member, in that order, because the item delete would
    // otherwise be blocked by the foreign key the message holds on it. The
    // second row is the only thing that exercises the second delete, and
    // therefore the only thing that would catch the two being reordered.
    insertMemberMessage(db, {
      id: 'mmsg-persona-1',
      recipient_member_id: T1,
      sender_admin_member_id: T2,
      work_queue_item_id: 'wq-entity-1',
      subject: 'A question for you',
    });
    insertMember(db, { id: 'member-real-asker-1', slug: 'real_asker', is_admin: 1 });
    insertMember(db, { id: 'member-real-target-1', slug: 'real_target' });
    insertMemberMessage(db, {
      id: 'mmsg-onpersonaitem-1',
      recipient_member_id: 'member-real-target-1',
      sender_admin_member_id: 'member-real-asker-1',
      work_queue_item_id: 'wq-entity-1',
      subject: 'Hangs off the persona item',
    });
    // A third question, on the club-scoped item that SURVIVES the refresh. Only
    // the delete keyed on the persona's own member ids can reach this one, so
    // it is what proves that delete carries its own weight rather than being
    // shadowed by the queue-item sweep.
    insertMemberMessage(db, {
      id: 'mmsg-onsurvivingitem-1',
      recipient_member_id: T1,
      sender_admin_member_id: T2,
      work_queue_item_id: 'wq-resolved-1',
      subject: 'Hangs off an item that survives',
    });
    insertMediaJob(db, {
      id: 'mj-persona-1', created_at: TS, created_by: T1,
      kind: 'curator_video', state: 'pending_upload', admin_member_id: T1,
    });

    // The expiry worker's reminder ledger (append-only, both guards).
    insertActivePlayerReminderSent(db, {
      id: 'aprs-persona-1', created_at: TS, member_id: T1,
      expires_at: TS, offset_label: 'days_1', sent_at: TS,
    });

    // Harness-origin switch audit row: NULL actor, persona entity. Piles up
    // one per /dev/switch unless the refresh cleans it.
    insertAuditEntry(db, {
      id: 'audit-switch-1',
      created_by: 'system',
      actor_type: 'system',
      actor_member_id: null,
      action_type: 'testkit.persona_switch',
      entity_type: 'member',
      entity_id: T1,
    });

    // The reverse direction: a NON-persona member who joined a persona club
    // and tagged a gallery with its hashtag. The persona club and tag are
    // deleted on refresh, so every row referencing them must go too, while the
    // outsider member and their gallery survive.
    const personaClub = db
      .prepare(`SELECT id, hashtag_tag_id FROM clubs WHERE id LIKE 'club-test-%' LIMIT 1`)
      .get() as { id: string; hashtag_tag_id: string };
    insertMember(db, { id: 'member-outsider-2', slug: 'outsider_2' });
    insertMemberClubAffiliation(db, 'member-outsider-2', personaClub.id, { id: 'mca-outsider-1' });
    insertActivePlayerGrant(db, {
      id: 'apg-outsider-1', created_at: TS, member_id: 'member-outsider-2',
      change_type: 'grant', new_active_player_expires_at: TS, reason_code: 'club_join',
      related_club_id: personaClub.id, related_club_affiliation_id: 'mca-outsider-1',
    });
    insertMemberGallery(db, {
      id: 'gal-outsider-1', created_at: TS,
      owner_member_id: 'member-outsider-2', name: 'Outsider Gallery',
    });
    insertGalleryCriterionTag(db, 'gal-outsider-1', personaClub.hashtag_tag_id);

    // Cleanup-queue rows a tester session can mint: a persona admin parking a
    // real candidate (its member FK would block the member delete), a park on a
    // persona-seeded candidate (its candidate FK would block the candidate
    // delete), the persona's claim marker on the real club, and an outsider's
    // claim on the persona club (that item is about to go).
    insertLegacyClubCandidate(db, { id: 'cand-real-keep-1', display_name: 'Real Keep Candidate', classification: 'onboarding_visible' });
    insertCandidateCleanupResolution(db, {
      id: 'cdr-persona-1', created_at: TS, candidate_id: 'cand-real-keep-1',
      predicate_name: 'promotable_candidate', resolution: 'parked',
      parked_by_member_id: T1, reason_text: 'persona park',
    });
    const personaCandidate = db
      .prepare(
        `SELECT legacy_club_candidate_id AS id FROM legacy_person_club_affiliations
          WHERE legacy_club_candidate_id IS NOT NULL
            AND (legacy_member_id LIKE 'legmem_persona_%'
                 OR historical_person_id IN (
                   SELECT person_id FROM historical_persons
                    WHERE legacy_member_id LIKE 'legmem_persona_%'))
          LIMIT 1`,
      )
      .get() as { id: string } | undefined;
    expect(personaCandidate).toBeDefined();
    insertCandidateCleanupResolution(db, {
      id: 'cdr-personacand-1', created_at: TS, candidate_id: personaCandidate!.id,
      predicate_name: 'promotable_candidate', resolution: 'parked',
      parked_by_member_id: null, reason_text: null,
    });
    insertClubCleanupClaim(db, {
      id: 'ccl-persona-1', created_at: TS, item_type: 'club',
      item_id: 'club-real-keep-1', claimed_by_member_id: T1, claimed_at: TS,
    });
    insertClubCleanupClaim(db, {
      id: 'ccl-outsider-1', created_at: TS, item_type: 'club',
      item_id: personaClub.id, claimed_by_member_id: 'member-outsider-2', claimed_at: TS,
    });

    const result = refreshAllPersonas(db);
    // Uploaded media's storage keys are returned so the refresh route can delete
    // the bytes; the row itself is gone (asserted below).
    expect(result.deletedMediaKeys).toEqual(
      expect.arrayContaining(['k/thumb.jpg', 'k/display.jpg']),
    );

    // The outsider and their gallery survive; only the rows referencing the
    // deleted persona club/tag are gone.
    expect(count(`SELECT COUNT(*) AS n FROM members WHERE id = 'member-outsider-2'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM member_galleries WHERE id = 'gal-outsider-1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM member_club_affiliations WHERE id = 'mca-outsider-1'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM active_player_grants WHERE id = 'apg-outsider-1'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM member_gallery_tags WHERE gallery_id = 'gal-outsider-1'`)).toBe(0);

    // The real club survives; the persona's rows on it do not.
    expect(count(`SELECT COUNT(*) AS n FROM clubs WHERE id = 'club-real-keep-1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM club_leaders WHERE id = 'cl-real-1'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM club_viability_signals WHERE id = 'cvs-persona-1'`)).toBe(0);

    // The real candidate survives; the cleanup-queue rows minted around the
    // persona session do not.
    expect(count(`SELECT COUNT(*) AS n FROM legacy_club_candidates WHERE id = 'cand-real-keep-1'`)).toBe(1);

    // The real-entity work item survives with only its resolver detached.
    const wqSurvivor = db
      .prepare(`SELECT status, resolved_by_member_id FROM work_queue_items WHERE id = 'wq-resolved-1'`)
      .get() as { status: string; resolved_by_member_id: string | null } | undefined;
    expect(wqSurvivor).toBeDefined();
    expect(wqSurvivor!.status).toBe('resolved');
    expect(wqSurvivor!.resolved_by_member_id).toBeNull();

    // Every minted row is gone.
    const goneIds: Array<[string, string]> = [
      ['account_tokens', 'tok-persona-1'],
      ['account_tokens', 'tok-persona-2'],
      ['member_declared_anchors', 'anchor-persona-1'],
      ['outbox_emails', 'out-persona-1'],
      ['payments', 'pay-persona-pst-1'],
      ['payment_status_transitions', 'pst-persona-1'],
      ['media_items', 'media-persona-1'],
      ['member_galleries', 'gal-persona-1'],
      ['work_queue_items', 'wq-entity-1'],
      ['member_messages', 'mmsg-persona-1'],
      ['member_messages', 'mmsg-onpersonaitem-1'],
      ['member_messages', 'mmsg-onsurvivingitem-1'],
      ['media_jobs', 'mj-persona-1'],
      ['active_player_reminder_sent', 'aprs-persona-1'],
      ['audit_entries', 'audit-switch-1'],
      ['candidate_cleanup_resolutions', 'cdr-persona-1'],
      ['candidate_cleanup_resolutions', 'cdr-personacand-1'],
      ['club_cleanup_claims', 'ccl-persona-1'],
      ['club_cleanup_claims', 'ccl-outsider-1'],
    ];
    for (const [table, id] of goneIds) {
      expect(count(`SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`, id), table).toBe(0);
    }
    expect(
      count(`SELECT COUNT(*) AS n FROM audit_entries WHERE actor_member_id LIKE 'member_persona_%'`),
    ).toBe(0);

    // Whole-DB referential integrity after teardown + reseed.
    expect(db.pragma('foreign_key_check')).toEqual([]);

    // All five append-only DELETE guards restored.
    expect(
      count(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN (
           'trg_tier_grants_no_delete','trg_active_player_grants_no_delete','trg_audit_no_delete',
           'trg_payment_transitions_no_delete','trg_active_player_reminder_sent_no_delete')`,
      ),
    ).toBe(5);
  });

  it('claim flows and actor grants converge across the persona/real boundary', () => {
    const TS = '2026-01-01T00:00:00.000Z';

    // Direction 1: a persona claimed a REAL legacy account through the normal
    // claim flow. The real row must survive refresh UNCLAIMED (claimable
    // again), never deleted.
    insertLegacyMember(db, { legacy_member_id: 'legmem_real_keep_1' });
    db.prepare(
      `UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = ?
        WHERE legacy_member_id = 'legmem_real_keep_1'`,
    ).run(T2, TS);
    db.prepare(`UPDATE members SET legacy_member_id = 'legmem_real_keep_1' WHERE id = ?`).run(T2);

    // Direction 2: a REAL member claimed a persona identity (synthetic
    // surnames are claimable). The member must survive with both identity
    // links detached so the persona HP/legacy rows can be torn down.
    insertMember(db, { id: 'member-outsider-3', slug: 'outsider_3' });
    const freeRoot = (
      db
        .prepare(
          `SELECT legacy_member_id AS id FROM legacy_members
            WHERE legacy_member_id LIKE 'legmem_persona_%'
              AND legacy_member_id NOT IN
                (SELECT legacy_member_id FROM members WHERE legacy_member_id IS NOT NULL)
            LIMIT 1`,
        )
        .get() as { id: string }
    ).id;
    const personaHp = (
      db
        .prepare(
          `SELECT person_id FROM historical_persons
            WHERE legacy_member_id LIKE 'legmem_persona_%' LIMIT 1`,
        )
        .get() as { person_id: string }
    ).person_id;
    db.prepare(
      `UPDATE legacy_members SET claimed_by_member_id = 'member-outsider-3', claimed_at = ?
        WHERE legacy_member_id = ?`,
    ).run(TS, freeRoot);
    db.prepare(
      `UPDATE members SET legacy_member_id = ?, historical_person_id = ?
        WHERE id = 'member-outsider-3'`,
    ).run(freeRoot, personaHp);

    // A persona acting as admin granted a tier on a real member: the row is
    // removed (reverting the member to pre-test state) and counted.
    insertMemberTierGrant(db, {
      id: 'mtg-actor-1',
      member_id: 'member-outsider-3',
      actor_member_id: T1,
      new_tier_status: 'tier1',
      created_at: '2026-02-01T00:00:00.000Z',
      reason_code: 'admin.correction',
    });

    const result = refreshAllPersonas(db);
    expect(result.actorGrantRowsRemoved).toBe(1);

    // The real legacy account survives, unclaimed.
    const realLegacy = db
      .prepare(
        `SELECT claimed_by_member_id, claimed_at FROM legacy_members
          WHERE legacy_member_id = 'legmem_real_keep_1'`,
      )
      .get() as { claimed_by_member_id: string | null; claimed_at: string | null } | undefined;
    expect(realLegacy).toBeDefined();
    expect(realLegacy!.claimed_by_member_id).toBeNull();
    expect(realLegacy!.claimed_at).toBeNull();

    // The real member survives with both persona identity links detached.
    const outsider = db
      .prepare(
        `SELECT legacy_member_id, historical_person_id FROM members
          WHERE id = 'member-outsider-3'`,
      )
      .get() as { legacy_member_id: string | null; historical_person_id: string | null } | undefined;
    expect(outsider).toBeDefined();
    expect(outsider!.legacy_member_id).toBeNull();
    expect(outsider!.historical_person_id).toBeNull();
    expect(count(`SELECT COUNT(*) AS n FROM member_tier_grants WHERE id = 'mtg-actor-1'`)).toBe(0);

    // Whole-DB referential integrity holds after the boundary teardown.
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('restores the append-only DELETE guards after refresh', () => {
    expect(() =>
      db.prepare(`DELETE FROM member_tier_grants WHERE member_id = ?`).run(T1),
    ).toThrow(/append-only/);
    expect(() =>
      db.prepare(`DELETE FROM active_player_grants WHERE member_id = ?`).run('member_persona_ap_active'),
    ).toThrow(/append-only/);
    const auditId = (db.prepare(`SELECT id FROM audit_entries LIMIT 1`).get() as { id: string }).id;
    expect(() => db.prepare(`DELETE FROM audit_entries WHERE id = ?`).run(auditId)).toThrow(/immutable/);
  });

  it('rolls back fully (guards restored, data unchanged) when teardown hits a FK block', () => {
    insertMemberTierGrant(db, {
      member_id: T1,
      new_tier_status: 'tier2',
      created_at: isoFromNow(MINUTE_MS),
      reason_code: 'purchase.tier2',
    });
    expect(tierOf(T1)).toBe('tier2');

    // A results upload is a row no tester flow can create yet, so the
    // teardown does not own it, and it RESTRICTs the member delete mid-teardown.
    const eventId = insertEvent(db);
    const uploadId = insertResultsUpload(db, eventId, T1);

    expect(() => refreshAllPersonas(db)).toThrow();

    // Guards restored by the transaction rollback (DDL is transactional in SQLite).
    const guards = count(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger'
         AND name IN ('trg_tier_grants_no_delete','trg_active_player_grants_no_delete','trg_audit_no_delete')`,
    );
    expect(guards).toBe(3);
    // Pre-refresh state intact: the upgrade grant and the upload both survive.
    expect(tierOf(T1)).toBe('tier2');
    expect(count(`SELECT COUNT(*) AS n FROM event_results_uploads WHERE id = ?`, uploadId)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM members WHERE id = ?`, T1)).toBe(1);
  });

  it('tears down what a tester mints acting as a persona: vouches, recurring donations, profile links, organizer assignments, event registrations and sent announcements', () => {
    // A vouch between two personas; each side alone would block the member delete.
    insertActivePlayerVouch(db, {
      id: 'apv-persona-1',
      created_at: '2026-01-01T00:00:00.000Z',
      voucher_member_id: T2,
      target_member_id: T1,
      vouched_at: '2026-01-01T00:00:00.000Z',
    });
    insertRecurringDonationSubscription(db, { id: 'rds-persona-1', member_id: T1 });
    insertMemberLink(db, T1);
    insertEventOrganizer(db, insertEvent(db), T1);
    insertEmailArchive(db, { sender_member_id: T2 });
    // An event registration, with its paid fee, would block both the payment
    // and the member delete.
    const feeId = insertPayment(db, { member_id: T1, payment_type: 'event_registration' });
    const registrationId = insertRegistration(db, insertEvent(db), T1, { payment_id: feeId });
    // The reminder job's append-only sent row would block the registration delete.
    insertEventRegistrationReminderSent(db, registrationId);
    // A results reminder a persona organizer was sent would block the member delete,
    // and kept would stop a refreshed persona event being reminded again.
    const otherEvent = insertEvent(db);
    insertEventResultsReminderSent(db, otherEvent, T1);
    // A results exception a persona organizer asked for, and one a persona administrator decided.
    const asked = insertEventResultsException(db, otherEvent, insertDiscipline(db, otherEvent, { name: 'Persona Asked' }), T1);
    const decided = insertEventResultsException(db, otherEvent, insertDiscipline(db, otherEvent, { name: 'Persona Decided' }), insertMember(db), { status: 'granted', decided_by_member_id: T1 });

    refreshAllPersonas(db);

    expect(count(`SELECT COUNT(*) AS n FROM event_results_exceptions WHERE id = ?`, asked)).toBe(0);
    // The decision another member's request carries survives, without the persona.
    expect(count(`SELECT COUNT(*) AS n FROM event_results_exceptions WHERE id = ? AND status = 'granted' AND decided_by_member_id IS NULL`, decided)).toBe(1);

    expect(count(`SELECT COUNT(*) AS n FROM event_results_reminder_sent WHERE member_id = ?`, T1)).toBe(0);

    expect(count(`SELECT COUNT(*) AS n FROM registrations WHERE id = ?`, registrationId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM event_registration_reminder_sent WHERE registration_id = ?`, registrationId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM active_player_vouches WHERE id = 'apv-persona-1'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM recurring_donation_subscriptions WHERE id = 'rds-persona-1'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM member_links WHERE member_id = ?`, T1)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM event_organizers WHERE member_id = ?`, T1)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM email_archives WHERE sender_member_id = ?`, T2)).toBe(0);
    // The personas themselves come back, reseeded.
    expect(count(`SELECT COUNT(*) AS n FROM members WHERE id = ?`, T1)).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  // Defect caught: a persona's community announcement, or the archive row an
  // approved one points at, blocks the member delete, so the whole refresh
  // fails and the dev stack never starts; or a real member's announcement a
  // persona administrator decided is deleted along with the persona.
  it('tears down a persona\'s held and sent announcements and their review items, keeping a real member\'s', () => {
    const archiveId = insertEmailArchive(db, { sender_member_id: T2 });
    const sentId = insertMemberAnnouncement(db, { member_id: T2, status: 'approved', email_archive_id: archiveId });
    const heldId = insertMemberAnnouncement(db, { member_id: T1 });
    const reviewId = insertWorkQueueItem(db, {
      task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: heldId,
    });
    const real = insertMember(db, { id: 'real-announcer', slug: 'real_announcer', login_email: 'real-announcer@example.com' });
    const realId = insertMemberAnnouncement(db, {
      member_id: real, status: 'returned', admin_comment: 'Add a date.', decided_by_member_id: T2,
    });

    refreshAllPersonas(db);

    expect(count(`SELECT COUNT(*) AS n FROM member_announcements WHERE id IN (?, ?)`, sentId, heldId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM work_queue_items WHERE id = ?`, reviewId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM email_archives WHERE id = ?`, archiveId)).toBe(0);
    expect(db.prepare(`SELECT status, decided_by_member_id FROM member_announcements WHERE id = ?`).get(realId))
      .toEqual({ status: 'returned', decided_by_member_id: null });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  // Defect caught: an event whose sanction a persona requested or decided, or
  // which a persona canceled, blocks the member delete, so the whole refresh
  // fails and the dev stack never starts; or the event itself is deleted with
  // the persona.
  it('keeps an event a persona asked to sanction, decided or canceled, dropping only the persona reference', () => {
    const eventId = insertEvent(db, {
      status: 'reg_open',
      sanction_status: 'approved',
      sanction_requested_by_member_id: T2,
      sanction_decided_by_member_id: T1,
      canceled_by_member_id: T1,
    });

    refreshAllPersonas(db);

    expect(db.prepare(
      `SELECT sanction_requested_by_member_id AS req, sanction_decided_by_member_id AS dec, canceled_by_member_id AS can
         FROM events WHERE id = ?`,
    ).get(eventId)).toEqual({ req: null, dec: null, can: null });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  // Defect caught: a real event's news disappears because a persona
  // administrator corrected its text, or a persona event's item an administrator
  // linked elsewhere blocks the reseed, so the dev stack never starts.
  it('keeps a real event\'s news a persona edited, and rebuilds a persona event\'s item linked elsewhere', () => {
    const realEvent = insertEvent(db, {});
    const edited = insertNewsItem(db, {
      news_type: 'event_published', entity_type: 'event', entity_id: realEvent, author_member_id: T2,
    });
    const seeded = db.prepare(
      "SELECT id, entity_id FROM news_items WHERE news_type = 'event_published' AND entity_id <> ? ORDER BY id LIMIT 1",
    ).get(realEvent) as { id: string; entity_id: string };
    db.prepare('UPDATE news_items SET entity_id = ? WHERE id = ?').run(realEvent, seeded.id);

    refreshAllPersonas(db);

    expect(db.prepare('SELECT entity_id, author_member_id FROM news_items WHERE id = ?').get(edited))
      .toEqual({ entity_id: realEvent, author_member_id: null });
    expect(db.prepare('SELECT entity_id FROM news_items WHERE id = ?').get(seeded.id)).toEqual({ entity_id: seeded.entity_id });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  // A member can put any existing hashtag in a gallery's criteria. If the
  // refresh deleted every criteria tag of a persona's gallery, a tester who
  // built one on a shared hashtag would wipe that hashtag from real members'
  // media on the next refresh, which runs on every staging deploy.
  it('keeps a shared hashtag in a persona gallery\'s criteria, removing only the persona\'s own uploader tag', () => {
    const { slug } = db.prepare(`SELECT slug FROM members WHERE id = ?`).get(T1) as { slug: string };
    const ownTag = `#by_${slug}`;
    const ownTagId = insertFreeformTag(db, { id: 'tag-persona-uploader', tag_normalized: ownTag });
    const sharedTagId = insertFreeformTag(db, { id: 'tag-shared-real', tag_normalized: '#shared_real_tag' });
    insertMember(db, { id: 'member-outsider-tags', slug: 'outsider_tags' });
    insertMediaItem(db, {
      id: 'media-outsider-tagged',
      uploader_member_id: 'member-outsider-tags',
      s3_key_thumb: 'o/thumb.jpg',
      s3_key_display: 'o/display.jpg',
    });
    attachMediaTag(db, 'media-outsider-tagged', sharedTagId);
    insertMemberGallery(db, { id: 'gal-persona-shared', owner_member_id: T1, name: 'Shared Tag Gallery' });
    insertGalleryCriterionTag(db, 'gal-persona-shared', ownTagId);
    insertGalleryCriterionTag(db, 'gal-persona-shared', sharedTagId);

    refreshAllPersonas(db);

    expect(count(`SELECT COUNT(*) AS n FROM tags WHERE id = 'tag-shared-real'`)).toBe(1);
    expect(count(
      `SELECT COUNT(*) AS n FROM media_tags WHERE media_id = 'media-outsider-tagged' AND tag_id = 'tag-shared-real'`,
    )).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM tags WHERE id = 'tag-persona-uploader'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM member_galleries WHERE id = 'gal-persona-shared'`)).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});

describe('refreshAllPersonas: every member reference has a teardown', () => {
  // Defect caught: a table added to the schema with a column referencing a
  // member, which the refresh does not know, makes every refresh roll back the
  // first time a tester acting as a persona writes a row there, leaving the
  // shared staging personas stuck in that tester's state.
  it('declares a handling or a reasoned exemption for exactly the schema\'s member references', () => {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[];
    const inSchema = tables.flatMap(({ name }) =>
      (db.pragma(`foreign_key_list(${JSON.stringify(name)})`) as { table: string; from: string }[])
        .filter((fk) => fk.table === 'members')
        .map((fk) => `${name}.${fk.from}`),
    ).sort();
    const declared = [
      ...Object.keys(MEMBER_REFERENCE_TEARDOWN),
      ...Object.keys(MEMBER_REFERENCE_EXEMPTIONS),
    ].sort();
    expect(declared).toEqual(inSchema);
    const both = Object.keys(MEMBER_REFERENCE_TEARDOWN).filter((k) => k in MEMBER_REFERENCE_EXEMPTIONS);
    expect(both).toEqual([]);
  });

  // Defect caught: a persona administrator who changes a system parameter,
  // assigns a work-queue area, records a board decision, flags media, or a
  // persona organizer who uploads results, blocks the persona delete and the
  // refresh rolls back; or an expelled persona's address stays barred after it.
  it('removes or detaches the rows a tester writes as an administrator or organizer persona', () => {
    const admin = 'member_persona_admin_t2';
    const configId = insertSystemConfig(db, {
      config_key: 'member_cleanup_grace_days', value_json: '120', changed_by_member_id: admin,
    });
    const ownerId = insertWorkQueueTopicOwner(db, { topic: 'moderation', owner_member_id: admin });
    const decisionId = insertMembershipDisciplineDecision(db, { member_id: T1, created_by: admin });
    const realUploader = insertMember(db, {});
    const realMediaId = insertMediaItem(db, { uploader_member_id: realUploader });
    const flagId = insertMediaFlag(db, { media_id: realMediaId, reporter_member_id: T1 });
    // Results on the organizer persona's own event, and a persona named in a
    // real event's results.
    const personaEvent = 'event-test-persona-eo_organizer';
    const disciplineId = (db.prepare(`SELECT id FROM event_disciplines WHERE event_id = ? LIMIT 1`)
      .get(personaEvent) as { id: string }).id;
    const uploadId = insertResultsUpload(db, personaEvent, 'member_persona_eo_organizer');
    const entryId = insertResultEntry(db, personaEvent, uploadId, disciplineId);
    insertResultParticipant(db, entryId, 'Won Paid', { member_id: T1 });
    const realEvent = insertEvent(db);
    const realDiscipline = insertDiscipline(db, realEvent);
    const realUpload = insertResultsUpload(db, realEvent, realUploader);
    const realEntry = insertResultEntry(db, realEvent, realUpload, realDiscipline);
    const realParticipant = insertResultParticipant(db, realEntry, 'Won Paid', { member_id: T1 });
    const personaHash = 'hash-of-expelled-persona-address';
    const realHash = 'hash-of-a-real-expelled-address';
    insertBarredEmailHash(db, personaHash);
    insertBarredEmailHash(db, realHash);

    const result = refreshAllPersonas(db, {
      barredEmailHash: (address) => (address === 't1_paid@personas.test' ? personaHash : `other:${address}`),
    });

    expect(result.configRowsRemoved).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM system_config WHERE id = ?`, configId)).toBe(0);
    expect(db.prepare(`SELECT owner_member_id FROM work_queue_topic_owners WHERE id = ?`).get(ownerId))
      .toEqual({ owner_member_id: null });
    expect(count(`SELECT COUNT(*) AS n FROM membership_discipline_decisions WHERE id = ?`, decisionId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM media_flags WHERE id = ?`, flagId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM media_items WHERE id = ?`, realMediaId)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM event_results_uploads WHERE id = ?`, uploadId)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM event_result_entries WHERE id = ?`, entryId)).toBe(0);
    expect(db.prepare(`SELECT member_id, display_name FROM event_result_entry_participants WHERE id = ?`)
      .get(realParticipant)).toEqual({ member_id: null, display_name: 'Won Paid' });
    expect(count(`SELECT COUNT(*) AS n FROM barred_email_hashes WHERE email_hash = ?`, personaHash)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM barred_email_hashes WHERE email_hash = ?`, realHash)).toBe(1);
    // The append-only guard on parameter history is back in place.
    expect(count(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_system_config_no_delete'`))
      .toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  // Defect caught: the abandoned-signup job deletes a prospective persona's
  // account but not its old-site rows; a refresh that finds roots only from the
  // members present leaves them, and the reseed adds a second copy beside them.
  it('removes a persona\'s old-site rows even when its account is already gone', () => {
    const slug = 'claim_email_pair';
    const recordsOf = () => count(
      `SELECT COUNT(*) AS n FROM historical_persons WHERE legacy_member_id = ?`, `legmem_persona_${slug}`,
    );
    expect(recordsOf()).toBe(1);
    // The job's own deletion: every row the account holds goes, the old-site
    // rows its seed made stay.
    const memberId = `member_persona_${slug}`;
    const auditGuard = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'trg_audit_no_delete'`)
      .get() as { sql: string }).sql;
    db.exec(`DROP TRIGGER trg_audit_no_delete`);
    for (const table of ['member_onboarding_tasks', 'member_declared_anchors', 'mailing_list_subscriptions']) {
      db.prepare(`DELETE FROM ${table} WHERE member_id = ?`).run(memberId); // factory-cannot-express: the abandoned-signup job's hard delete
    }
    db.prepare(`DELETE FROM audit_entries WHERE entity_id = ?`).run(memberId); // factory-cannot-express: the abandoned-signup job's hard delete
    db.prepare(`DELETE FROM members WHERE id = ?`).run(memberId); // factory-cannot-express: the abandoned-signup job's hard delete
    db.exec(auditGuard);

    refreshAllPersonas(db);

    expect(recordsOf()).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});
