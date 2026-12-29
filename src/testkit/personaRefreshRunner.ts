/**
 * Persona refresh: rebuild every seeded persona back to its canonical initial
 * state, in place, touching only persona-owned rows.
 *
 * Why this exists: a tester acting as a persona (via /dev/switch) exercises real
 * app flows that append to the persistent ledgers — most visibly a tier upgrade,
 * which appends a member_tier_grants row so member_tier_current reports the new
 * tier permanently. Re-running the seed runner cannot undo that: it skips slugs
 * that already exist, and a grant appended beside the upgrade would only race it
 * for latest row. So the only way back to the seeded baseline is to delete the persona's
 * rows (the upgrade grant included) and re-seed.
 *
 * The membership ledgers (member_tier_grants, active_player_grants, audit_entries)
 * are append-only: BEFORE DELETE triggers RAISE(ABORT). To delete persona rows
 * from them this routine temporarily drops exactly those three triggers, deletes,
 * then recreates them from their own definitions captured out of sqlite_master.
 * Everything runs inside one synchronous transaction, so any failure rolls the
 * DDL back and the triggers are restored — the guard is never left off.
 *
 * Scope is persona-owned rows: members whose id matches member_persona_%, their
 * deterministic legacy roots (legmem_persona_<slug>, the shared-address second
 * account legmem_persona_<slug>_twin, and the club-leader fallback
 * legmem_persona_<slug>_club), their deterministic record-only and namesake
 * records (person_persona_<slug>_*), the random-id rows reachable only by FK
 * from those roots (seeded clubs, tags, candidates, affiliations, bootstrap
 * leaders/signals), the nickname pairs the catalog seeds, and every row a
 * tester session can mint as a persona through deployed flows: account tokens,
 * declared anchors, claim-step declines (including a real member's decline of a
 * persona record), outbox emails, audit rows the persona acted in, media items,
 * galleries, payments and their status transitions, recurring donations and
 * their transitions, vouches given or received, work-queue items about the
 * persona or its seeded event, media jobs, expiry-reminder rows, and event registrations with
 * their entries. The finance persona's synthetic money goes with it: its fake
 * members (under the persona prefix), its test event and that event's tag,
 * divisions, organizers and registrations, the reconciliation issues on any
 * persona payment with their work-queue cards, the reconciliation and digest
 * runs and the digest mail its journey made (found by the journey's pointer
 * row), its money audit rows, and its webhook-health rows. After the rebuild
 * commits, the stand-in payment provider's shared ledger beside the database is
 * emptied whole, persona records or not: it is development and staging test
 * tooling, and a reload of persona data starts it over. The audit rows the
 * nightly pass itself wrote when it raised an issue are append-only history
 * written by the system, and stay. Work-queue items a persona RESOLVED about other
 * entities keep their decision history and only lose the resolver reference.
 * Claim flows converge in both directions: a real legacy account a persona
 * claimed is released (claimable again), and a real member who claimed a
 * persona identity is detached from it before the persona rows go. Clubs are
 * deleted only when persona-seeded (the deterministic club-test- id prefix):
 * a real club a persona joined keeps its row and loses only the persona's
 * membership/leader rows, and a club or event a persona created through the
 * app survives (a club leaderless): the refresh is deliberately not a complete
 * reset, and the persona listing page tells testers what it leaves behind.
 * Shared parents
 * (e.g. the announce mailing_lists row) and any non-persona data are never
 * touched, with one counted exception: tier/active-player grants a persona
 * AUTHORED on other members are removed (reverting those members to pre-test
 * state) and the count is reported in the result. If a tester reached a table
 * this routine still does not own, the member delete hits a FK
 * RESTRICT and the whole transaction rolls back loudly rather than corrupting
 * state. Accepted residue after a refresh: orphaned media files on disk for
 * persona uploads, and TEXT created_by/updated_by stamps on real rows that
 * carry a torn-down persona id.
 *
 * Permanent test scaffolding under src/testkit/ (raw SQL allowlisted here, same
 * as the row builders). Reuses the app's shared db connection — never opens a
 * second one. The password hash is passed in by the caller (the dev route reads
 * the env-guarded persona secret); tests omit it and reseed with the placeholder
 * hash, so this module imports nothing env-gated and is safe to load with
 * FOOTBAG_ENV unset under Vitest.
 */
import BetterSqlite3 from 'better-sqlite3';
import { CANONICAL_PERSONAS } from './canonicalPersonas';
import {
  seedPersona,
  PERSONA_SEED_CREATED_BY,
  PERSONA_SWITCH_AUDIT_ACTION_TYPE,
  PERSONA_EVENT_ID_PREFIX,
  PERSONA_EVENT_TAG_ID_PREFIX,
} from './personaFactory';
import type { PersonaSpec } from './personaFactory';
import { clearStubPaymentLedger, stubPaymentLedgerDirBeside } from '../adapters/stubPaymentLedgerStore';
import {
  FINANCE_DEMO_EVENT_ID,
  FINANCE_DEMO_EVENT_TAG_ID,
  FINANCE_DEMO_RUN_MARKER,
  FINANCE_DEMO_RUN_AUDIT_ACTION_TYPE,
  FINANCE_DEMO_RECONCILIATION_JOB,
  FINANCE_DEMO_DIGEST_JOB,
  type FinanceDemoRunPointer,
} from './financeDemoSeed';

/**
 * The append-only BEFORE DELETE triggers covering tables a persona writes. These
 * are dropped for the duration of the teardown and recreated from their captured
 * sqlite_master definitions. The payment-transition, expiry-reminder,
 * event-reminder, vouch and recurring-donation-transition ledgers are included
 * because deployed flows (tier purchase, the expiry worker, the event reminder
 * job, a vouch, a donation) append rows for personas; leaving any of those
 * triggers in place would abort the teardown.
 */
const APPEND_ONLY_DELETE_TRIGGERS = [
  'trg_tier_grants_no_delete',
  'trg_active_player_grants_no_delete',
  'trg_audit_no_delete',
  'trg_payment_transitions_no_delete',
  'trg_active_player_reminder_sent_no_delete',
  'trg_event_registration_reminder_sent_no_delete',
  'trg_event_results_reminder_sent_no_delete',
  'trg_active_player_vouches_no_delete',
  'trg_recurring_sub_transitions_no_delete',
  // A persona administrator's change to a system parameter is a row this ledger
  // keeps forever; the refresh removes it so the setting returns to the value
  // it held before the tester changed it.
  'trg_system_config_no_delete',
  // The erasure log keeps one entry per member and erasure kind. A persona's
  // entry goes with the persona, or the rebuilt persona reads as already
  // erased and its erasure journey silently does nothing.
  'trg_erasure_log_no_delete',
];

/**
 * Every column in the schema that references a member, and what the refresh
 * does with a row whose value is a persona. The delete of the persona members
 * runs with foreign keys enforced, so a referencing row the refresh leaves in
 * place makes the whole refresh roll back and leaves the stack stuck in a
 * tester's state for everyone. This ledger is checked against the schema, so a
 * new referencing column fails that check until its handling is written here
 * and in the teardown below.
 */
export const MEMBER_REFERENCE_TEARDOWN: Readonly<Record<string, string>> = {
  'account_tokens.member_id': 'deleted',
  'active_player_grants.actor_member_id': 'deleted, counted',
  'active_player_grants.member_id': 'deleted',
  'active_player_reminder_sent.member_id': 'deleted',
  'active_player_vouches.target_member_id': 'deleted',
  'active_player_vouches.voucher_member_id': 'deleted',
  'audit_entries.actor_member_id': 'deleted',
  'candidate_cleanup_resolutions.parked_by_member_id': 'deleted',
  'club_bootstrap_leaders.claimed_member_id': 'deleted',
  'club_bootstrap_leaders.imported_member_id': 'set null by the schema',
  'club_cleanup_claims.claimed_by_member_id': 'deleted',
  'club_cleanup_resolutions.parked_by_member_id': 'reference cleared',
  'club_insight_notes.member_id': 'deleted',
  'club_leaders.member_id': 'deleted',
  'club_member_reports.member_id': 'deleted',
  'club_viability_signals.member_id': 'deleted',
  'email_archives.sender_member_id': 'deleted',
  'event_organizers.member_id': 'deleted',
  'event_result_entry_participants.member_id': 'reference cleared; a persona event\'s entries deleted',
  'event_results_exceptions.decided_by_member_id': 'reference cleared',
  'event_results_exceptions.requested_by_member_id': 'deleted',
  'event_results_reminder_sent.member_id': 'deleted',
  'events.canceled_by_member_id': 'reference cleared',
  'events.not_held_by_member_id': 'reference cleared',
  'events.sanction_decided_by_member_id': 'reference cleared',
  'events.sanction_requested_by_member_id': 'reference cleared',
  'legacy_members.claimed_by_member_id': 'claim released',
  'mailing_list_subscriptions.member_id': 'deleted',
  'media_flags.reporter_member_id': 'deleted',
  'media_flags.resolved_by_admin_member_id': 'reference cleared',
  'media_items.uploader_member_id': 'deleted',
  'media_jobs.admin_member_id': 'deleted',
  'member_announcements.decided_by_member_id': 'reference cleared',
  'member_announcements.member_id': 'deleted',
  'member_club_affiliations.member_id': 'deleted',
  'member_declared_anchors.member_id': 'deleted',
  'member_galleries.owner_member_id': 'deleted',
  'member_links.member_id': 'deleted',
  'member_messages.recipient_member_id': 'deleted',
  'member_messages.sender_admin_member_id': 'deleted',
  'member_onboarding_tasks.member_id': 'deleted',
  'member_tier_grants.actor_member_id': 'deleted, counted',
  'member_tier_grants.member_id': 'deleted',
  'members.restricted_by': 'reference cleared',
  'membership_discipline_decisions.member_id': 'deleted',
  'news_items.author_member_id': 'deleted; reference cleared on an automatic item',
  'outbox_emails.recipient_member_id': 'deleted',
  'outbox_emails.reviewed_by_member_id': 'reference cleared',
  'outbox_emails.sender_member_id': 'deleted',
  'payments.member_id': 'deleted',
  'reconciliation_issues.resolved_by_member_id': 'deleted',
  'recurring_donation_subscription_transitions.member_id': 'deleted with the subscription',
  'recurring_donation_subscriptions.member_id': 'deleted',
  'registration_discipline_selections.partner_member_id': 'deleted',
  'registrations.attended_marked_by_member_id': 'reference cleared',
  'registrations.member_id': 'deleted',
  'registrations.paid_at_event_marked_by_member_id': 'reference cleared',
  'system_alarm_events.acknowledged_by_member_id': 'reference cleared',
  'system_config.changed_by_member_id': 'deleted, counted',
  'tags.retired_by_member_id': 'reference cleared',
  'work_queue_items.claimed_by_member_id': 'reference cleared',
  'work_queue_items.parked_by_member_id': 'reference cleared',
  'work_queue_items.resolved_by_member_id': 'reference cleared',
  'work_queue_topic_owners.owner_member_id': 'reference cleared',
};

/**
 * Member references the refresh deliberately leaves alone, each with why no
 * persona row can sit there. A row that does turns up still rolls the refresh
 * back loudly, which is the intended failure for a flow nobody expected.
 */
export const MEMBER_REFERENCE_EXEMPTIONS: Readonly<Record<string, string>> = {
  'event_results_uploads.uploaded_by_member_id':
    'only an event organizer uploads results; a persona event\'s uploads go with the event, and a '
    + 'persona is never an organizer of a real event without an administrator assigning it',
  'ballots.voter_member_id': 'voting is not deployed',
  'vote_eligibility_snapshot.member_id': 'voting is not deployed',
  'vote_options.nominee_member_id': 'voting is not deployed',
  'vote_results.published_by_admin_member_id': 'voting is not deployed',
  'hof_affidavits.submitted_by_member_id': 'Hall of Fame nomination is not deployed',
  'hof_nominations.decided_by_admin_member_id': 'Hall of Fame nomination is not deployed',
  'hof_nominations.nominator_member_id': 'Hall of Fame nomination is not deployed',
  'hof_nominations.nominee_member_id': 'Hall of Fame nomination is not deployed',
};

export interface RefreshPersonasOptions {
  /**
   * Pre-computed argon2 hash applied to each reseeded member so a tester can log
   * in through the normal form. Omitted in tests (members get the factory's
   * placeholder hash and authenticate via cookie issuance instead).
   */
  passwordHash?: string;
  /**
   * The keyed hash registration checks an address against once its owner is
   * expelled. When given, the refresh removes the bar on every catalog
   * persona's login address, so expelling a persona in a test session does not
   * outlive the refresh. The route and the command-line refresh pass the real
   * helper; it is an option because that helper reads the session secret, and
   * this module stays loadable without the application's configuration.
   */
  barredEmailHash?: (address: string) => string;
}

export interface RefreshResult {
  deletedMembers: number;
  reseeded: number;
  /**
   * Tier/active-player ledger rows a persona AUTHORED on other members
   * (actor_member_id = persona) that the reset removed. Those members revert
   * to their pre-test state; the count makes that reversion visible in the
   * refresh audit row instead of silent.
   */
  actorGrantRowsRemoved: number;
  /**
   * System parameter changes a persona administrator made, removed so each
   * setting returns to its earlier value; counted for the same reason as the
   * grants above.
   */
  configRowsRemoved: number;
  /**
   * Media-store object keys (thumb/display) for every media_item a persona
   * uploaded, captured before the rows are deleted. This routine is DB-only;
   * the async refresh route deletes these bytes after the transaction commits.
   */
  deletedMediaKeys: string[];
}

function placeholders(n: number): string {
  return new Array(n).fill('?').join(', ');
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Tear down all persona-owned rows and re-seed the canonical catalog.
 * Synchronous: runs inside a single better-sqlite3 transaction.
 */
export function refreshAllPersonas(
  db: BetterSqlite3.Database,
  opts: RefreshPersonasOptions = {},
): RefreshResult {
  const specs: PersonaSpec[] = CANONICAL_PERSONAS;

  // First column of every row as a string, dropping nulls. Used to pull id sets
  // out of the FK graph before the linking rows are deleted.
  const col = (sql: string, params: string[]): string[] =>
    (db.prepare(sql).all(...params) as Record<string, unknown>[])
      .map((r) => Object.values(r)[0] as string | null)
      .filter((v): v is string => v != null);

  // DELETE … WHERE column IN (…); no-op on an empty id set (IN () is invalid).
  // table/column are code constants, never caller input — no injection surface.
  const delIn = (table: string, column: string, ids: string[]): number => {
    if (ids.length === 0) return 0;
    return db
      .prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders(ids.length)})`)
      .run(...ids).changes;
  };

  // Two-column variant: DELETE … WHERE colA IN (…) OR colB IN (…). Either side
  // with an empty id set is dropped from the predicate; both empty is a no-op.
  const delIn2 = (
    table: string,
    colA: string,
    idsA: string[],
    colB: string,
    idsB: string[],
  ): number => {
    const parts: string[] = [];
    const params: string[] = [];
    if (idsA.length > 0) {
      parts.push(`${colA} IN (${placeholders(idsA.length)})`);
      params.push(...idsA);
    }
    if (idsB.length > 0) {
      parts.push(`${colB} IN (${placeholders(idsB.length)})`);
      params.push(...idsB);
    }
    if (parts.length === 0) return 0;
    return db.prepare(`DELETE FROM ${table} WHERE ${parts.join(' OR ')}`).run(...params).changes;
  };

  const run = db.transaction((): RefreshResult => {
    // 1. Discover persona members actually present, by deterministic id prefix.
    //    Covers every seeded persona plus any whose spec was removed from the
    //    catalog since seeding (orphans), so a refresh always converges to it.
    const memberRows = db
      .prepare(`SELECT id, slug FROM members WHERE id LIKE 'member_persona_%'`)
      .all() as { id: string; slug: string }[];
    const memberIds = memberRows.map((r) => r.id);
    // Deterministic legacy roots per slug: the legacy-claim identity, the second
    // account sharing the login address, and the club-leader fallback identity.
    // Taken from the catalog as well as from the members present: the
    // abandoned-signup job deletes a prospective persona's account but none of
    // the old-site rows its seed made, and a reseed beside those would show the
    // claim step two copies of the persona's old account.
    const rootSlugs = unique([...memberRows.map((r) => r.slug), ...specs.map((s) => s.slug)]);
    const legacyRoots = rootSlugs.flatMap((slug) => [
      `legmem_persona_${slug}`,
      `legmem_persona_${slug}_twin`,
      `legmem_persona_${slug}_club`,
    ]);

    // 2. Snapshot random-id rows reachable only by FK from the persona roots,
    //    BEFORE deleting the linking rows (afterwards they are unreachable).
    let lpcaIds: string[] = [];
    let candidateIds: string[] = [];
    let leaderIds: string[] = [];
    let clubIds: string[] = [];
    let tagIds: string[] = [];
    let personaPaymentIds: string[] = [];
    let personHpIds: string[] = [];

    let candidateClubIds: string[] = [];
    let resolvedClubIds: string[] = [];
    {
      // A persona's records: the ones linked to its legacy roots, and the
      // record-only and namesake ones it seeds under its own id prefix, which
      // carry no account link. GLOB so the literal underscores are not
      // single-character wildcards.
      personHpIds = unique([
        ...col(
          `SELECT person_id FROM historical_persons WHERE legacy_member_id IN (${placeholders(legacyRoots.length)})`,
          legacyRoots,
        ),
        ...rootSlugs.flatMap((slug) => col(
          `SELECT person_id FROM historical_persons WHERE person_id GLOB ?`,
          [`person_persona_${slug}_*`],
        )),
      ]);

      // Legacy person↔club affiliations owned by these personas, reached via a
      // legacy root or a persona historical person.
      const lpcaWhere =
        `legacy_member_id IN (${placeholders(legacyRoots.length)})` +
        (personHpIds.length
          ? ` OR historical_person_id IN (${placeholders(personHpIds.length)})`
          : '');
      const lpcaRows = db
        .prepare(
          `SELECT id, legacy_club_candidate_id, resolved_club_id
             FROM legacy_person_club_affiliations
            WHERE ${lpcaWhere}`,
        )
        .all(...legacyRoots, ...personHpIds) as {
        id: string;
        legacy_club_candidate_id: string | null;
        resolved_club_id: string | null;
      }[];
      lpcaIds = lpcaRows.map((r) => r.id);
      candidateIds = unique(
        lpcaRows.map((r) => r.legacy_club_candidate_id).filter((v): v is string => v != null),
      );
      resolvedClubIds = lpcaRows
        .map((r) => r.resolved_club_id)
        .filter((v): v is string => v != null);

      candidateClubIds = candidateIds.length
        ? col(
            `SELECT mapped_club_id FROM legacy_club_candidates
              WHERE id IN (${placeholders(candidateIds.length)}) AND mapped_club_id IS NOT NULL`,
            candidateIds,
          )
        : [];
    }

    {
      // With no persona member present (every account removed by a job), an id
      // no member carries keeps these lookups valid SQL while the legacy-root
      // side still finds the orphaned rows.
      const lookupIds = memberIds.length ? memberIds : [''];
      const affiliationClubIds = col(
        `SELECT club_id FROM member_club_affiliations WHERE member_id IN (${placeholders(lookupIds.length)})`,
        lookupIds,
      );

      const leaderRows = db
        .prepare(
          `SELECT id, club_id FROM club_bootstrap_leaders
            WHERE claimed_member_id IN (${placeholders(lookupIds.length)})
               OR legacy_member_id IN (${placeholders(legacyRoots.length)})`,
        )
        .all(...lookupIds, ...legacyRoots) as { id: string; club_id: string }[];
      leaderIds = leaderRows.map((r) => r.id);
      const leaderClubIds = leaderRows.map((r) => r.club_id).filter((v): v is string => v != null);

      clubIds = unique([
        ...affiliationClubIds,
        ...leaderClubIds,
        ...candidateClubIds,
        ...resolvedClubIds,
      ]);
      // Keep only persona-made clubs: those seeded with the deterministic id
      // prefix, and those a persona's onboarding created by promoting a
      // persona-seeded candidate, whose id derives from the candidate's key. A
      // real club a persona merely joined must survive: deleting it would
      // destroy shared data, and the persona's membership rows are removed
      // separately anyway.
      clubIds = clubIds.length
        ? col(
            `SELECT id FROM clubs
              WHERE id IN (${placeholders(clubIds.length)})
                AND (id LIKE 'club-test-%'
                     OR id IN (SELECT mapped_club_id FROM legacy_club_candidates
                                WHERE id LIKE 'lcc-test-%' AND mapped_club_id IS NOT NULL))`,
            clubIds,
          )
        : [];
      // Captured before the payments delete; the transition rows are reachable
      // only through their payment ids.
      personaPaymentIds = col(
        `SELECT id FROM payments WHERE member_id IN (${placeholders(lookupIds.length)})`,
        lookupIds,
      );
      const clubTagIds = clubIds.length
        ? col(
            `SELECT hashtag_tag_id FROM clubs WHERE id IN (${placeholders(clubIds.length)})`,
            clubIds,
          )
        : [];
      // A persona's galleries carry its own `#by_<slug>` uploader tag; that tag
      // and its links are torn down too. Only that tag: a member can put any
      // existing hashtag in a gallery's criteria, and a shared one must keep its
      // row and its links on everyone else's media.
      const galleryTagIds = memberIds.length
        ? col(
            `SELECT DISTINCT mgt.tag_id
               FROM member_gallery_tags mgt
               JOIN member_galleries g ON g.id = mgt.gallery_id
               JOIN members m ON m.id = g.owner_member_id
               JOIN tags t ON t.id = mgt.tag_id
              WHERE g.owner_member_id IN (${placeholders(memberIds.length)})
                AND t.tag_normalized = '#by_' || m.slug`,
            memberIds,
          )
        : [];
      tagIds = unique([...clubTagIds, ...galleryTagIds]);
    }

    // 3. Capture the append-only DELETE triggers so they can be restored.
    const triggerRows = db
      .prepare(
        `SELECT name, sql FROM sqlite_master
          WHERE type='trigger' AND name IN (${placeholders(APPEND_ONLY_DELETE_TRIGGERS.length)})`,
      )
      .all(...APPEND_ONLY_DELETE_TRIGGERS) as { name: string; sql: string }[];
    if (triggerRows.length !== APPEND_ONLY_DELETE_TRIGGERS.length) {
      throw new Error(
        `persona refresh: expected ${APPEND_ONLY_DELETE_TRIGGERS.length} append-only DELETE triggers, found ${triggerRows.length} (schema drift)`,
      );
    }

    // 4. Drop the guards, delete persona rows child→parent, restore the guards.
    for (const name of APPEND_ONLY_DELETE_TRIGGERS) {
      db.exec(`DROP TRIGGER ${name}`);
    }

    delIn('club_bootstrap_leader_signals', 'bootstrap_leader_id', leaderIds);
    delIn('club_bootstrap_leaders', 'id', leaderIds);
    delIn('legacy_person_club_affiliations', 'id', lpcaIds);
    // Tokens go before the audit rows their target column references, so no
    // token is ever left pointing at a deleted row.
    delIn('account_tokens', 'member_id', memberIds);
    delIn('member_declared_anchors', 'member_id', memberIds);
    delIn2('outbox_emails', 'recipient_member_id', memberIds, 'sender_member_id', memberIds);
    // An administrator's questions go before the queue items and the members
    // they both reference, so neither delete is left blocked by a message
    // pointing at a row that is already gone.
    delIn2(
      'member_messages', 'recipient_member_id', memberIds,
      'sender_admin_member_id', memberIds,
    );
    // Work-queue items about a persona are torn down with it. Items a persona
    // RESOLVED about other entities keep their decision history and lose only
    // the resolver reference (nullable column, no append-only guard).
    if (memberIds.length > 0) {
      db.prepare(
        `DELETE FROM member_messages
          WHERE work_queue_item_id IN (
            SELECT id FROM work_queue_items
             WHERE entity_type = 'member' AND entity_id IN (${placeholders(memberIds.length)})
          )`,
      ).run(...memberIds);
      db.prepare(
        `DELETE FROM work_queue_items
          WHERE entity_type = 'member' AND entity_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
      db.prepare(
        `UPDATE work_queue_items SET resolved_by_member_id = NULL
          WHERE resolved_by_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
    }
    delIn('media_jobs', 'admin_member_id', memberIds);
    // Rows a tester session mints as a persona on its own record or in its own
    // name: profile links, an organizer assignment an administrator gave it,
    // and the archive of an announcement it sent.
    delIn('member_links', 'member_id', memberIds);
    delIn('event_organizers', 'member_id', memberIds);
    // A persona's held announcements and their review items go before the
    // archive rows an approved one points at. An announcement a persona
    // administrator decided for someone else keeps its row and loses only the
    // decider reference, as resolved work-queue items do.
    if (memberIds.length > 0) {
      db.prepare(
        `DELETE FROM work_queue_items
          WHERE entity_type = 'member_announcement' AND entity_id IN (
            SELECT id FROM member_announcements WHERE member_id IN (${placeholders(memberIds.length)})
          )`,
      ).run(...memberIds);
      db.prepare(
        `UPDATE member_announcements SET decided_by_member_id = NULL
          WHERE decided_by_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
    }
    // A persona's news items (a Community post, or a News item a persona
    // administrator wrote) go with it; the schema clears the announcement's
    // link to a deleted post. An automatic item whose text a persona
    // administrator changed is still its event's, so it stays.
    if (memberIds.length > 0) {
      db.prepare(
        `UPDATE news_items SET author_member_id = NULL
          WHERE news_type NOT IN ('announcement','community_post','blog_post')
            AND author_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
    }
    delIn('news_items', 'author_member_id', memberIds);
    delIn('member_announcements', 'member_id', memberIds);
    delIn('email_archives', 'sender_member_id', memberIds);
    // An event a persona asked to have sanctioned, decided, or canceled through
    // the real pages keeps its row and loses only the persona reference, as an
    // announcement a persona decided does.
    if (memberIds.length > 0) {
      for (const column of ['sanction_requested_by_member_id', 'sanction_decided_by_member_id', 'canceled_by_member_id', 'not_held_by_member_id']) {
        db.prepare(
          `UPDATE events SET ${column} = NULL WHERE ${column} IN (${placeholders(memberIds.length)})`,
        ).run(...memberIds);
      }
      // A results exception a persona administrator decided keeps its decision;
      // one a persona organizer asked for goes, so the division can be asked again.
      db.prepare(
        `UPDATE event_results_exceptions SET decided_by_member_id = NULL WHERE decided_by_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
      delIn('event_results_exceptions', 'requested_by_member_id', memberIds);
    }
    // Shared rows a persona administrator acted on keep their history and lose
    // only the actor reference, as resolved work-queue items do.
    if (memberIds.length > 0) {
      db.prepare(
        `UPDATE system_alarm_events SET acknowledged_by_member_id = NULL
          WHERE acknowledged_by_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
      db.prepare(
        `UPDATE tags SET retired_by_member_id = NULL
          WHERE retired_by_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...memberIds);
      for (const [table, column] of [
        ['work_queue_items', 'claimed_by_member_id'],
        ['work_queue_items', 'parked_by_member_id'],
        ['work_queue_topic_owners', 'owner_member_id'],
        ['outbox_emails', 'reviewed_by_member_id'],
        ['media_flags', 'resolved_by_admin_member_id'],
        ['registrations', 'attended_marked_by_member_id'],
        ['registrations', 'paid_at_event_marked_by_member_id'],
        ['club_cleanup_resolutions', 'parked_by_member_id'],
        // A real member a persona administrator restricted keeps the restriction
        // and loses only the reference to who applied it.
        ['members', 'restricted_by'],
        // A persona named in a real event's results stays in them by name only.
        ['event_result_entry_participants', 'member_id'],
      ] as const) {
        db.prepare(
          `UPDATE ${table} SET ${column} = NULL WHERE ${column} IN (${placeholders(memberIds.length)})`,
        ).run(...memberIds);
      }
    }
    // Board decisions recorded about a persona, and a flag a persona raised on
    // anyone's media, go with the persona.
    delIn('membership_discipline_decisions', 'member_id', memberIds);
    delIn('media_flags', 'reporter_member_id', memberIds);
    // Erasure entries about a persona (guard dropped).
    delIn('erasure_log', 'entity_id', memberIds);
    // A persona administrator's system parameter changes (guard dropped).
    const configRowsRemoved = delIn('system_config', 'changed_by_member_id', memberIds);
    // media_tags and media_flags cascade; members.avatar_media_id is SET NULL,
    // so no ordering hazard. The uploaded
    // media's storage-object keys are captured first so the async refresh route
    // can delete the bytes after this DB-only transaction commits.
    const deletedMediaKeys = unique(
      (memberIds.length
        ? (db
            .prepare(
              `SELECT s3_key_thumb, s3_key_display FROM media_items
               WHERE uploader_member_id IN (${placeholders(memberIds.length)})`,
            )
            .all(...memberIds) as { s3_key_thumb: string | null; s3_key_display: string | null }[])
        : []
      )
        .flatMap((r) => [r.s3_key_thumb, r.s3_key_display])
        .filter((k): k is string => !!k),
    );
    delIn('media_items', 'uploader_member_id', memberIds);
    delIn('member_galleries', 'owner_member_id', memberIds); // gallery tag/link children cascade
    delIn2('club_viability_signals', 'member_id', memberIds, 'club_id', clubIds);
    // Insight notes are member-authored and club-keyed exactly like the signals
    // above, so both foreign keys would block the member and club deletes.
    delIn2('club_insight_notes', 'member_id', memberIds, 'club_id', clubIds);
    delIn2('club_member_reports', 'member_id', memberIds, 'club_id', clubIds);
    delIn2('club_leaders', 'member_id', memberIds, 'club_id', clubIds);
    delIn('club_cleanup_resolutions', 'club_id', clubIds);
    // Candidate-keyed park rows must go before the candidate delete below; the
    // parked_by pass also removes a persona admin's park on a REAL candidate
    // (the member FK would block the member delete, and dropping the row just
    // returns that candidate to the queue).
    delIn2('candidate_cleanup_resolutions', 'candidate_id', candidateIds, 'parked_by_member_id', memberIds);
    // Claim markers are expiring coordination hints, safe to drop: the
    // claimant pass unblocks the member delete, the item pass covers claims
    // by anyone on a persona club or candidate (ids are unique across both
    // tables, so a single item_id pass addresses both item types).
    delIn('club_cleanup_claims', 'claimed_by_member_id', memberIds);
    delIn('club_cleanup_claims', 'item_id', [...clubIds, ...candidateIds]);
    // A persona acting as admin can stamp grants on other members; those rows
    // would otherwise block the member delete, and removing them reverts the
    // affected member to pre-test state (latest-row-wins ledgers), so the
    // actor pass is counted and reported. The club-scoped pass catches a
    // NON-persona member who joined a persona club: their join grant
    // references the doomed club and its affiliation row, so it must go
    // before the affiliations below. All passes run guard-dropped.
    delIn('active_player_grants', 'member_id', memberIds);
    const apActorRowsRemoved = delIn('active_player_grants', 'actor_member_id', memberIds);
    delIn('active_player_grants', 'related_club_id', clubIds);
    // member side covers the persona's own memberships; club side covers a
    // non-persona member who joined a persona club (the club is deleted, so
    // every row referencing it has to go, whoever owns it).
    delIn2('member_club_affiliations', 'member_id', memberIds, 'club_id', clubIds);
    delIn('mailing_list_subscriptions', 'member_id', memberIds); // shared mailing_lists parent left intact
    delIn('member_onboarding_tasks', 'member_id', memberIds);
    delIn('active_player_reminder_sent', 'member_id', memberIds); // guard dropped
    delIn('member_tier_grants', 'member_id', memberIds); // guard dropped — removes the stuck upgrade grant
    const tierActorRowsRemoved = delIn('member_tier_grants', 'actor_member_id', memberIds); // counted: reverts other members' tiers
    // Event registrations a persona holds, and everything the finance persona's
    // test event carries: entries, registrations, organizers, divisions, the
    // event and its tag. A registration names its fee payment, so it goes
    // before the payments.
    // The events organizer personas run are removed the same way, found by
    // their fixed id prefix.
    const personaEventIds = col(
      `SELECT id FROM events WHERE id GLOB ?`, [`${PERSONA_EVENT_ID_PREFIX}*`],
    );
    const personaEventTagIds = col(
      `SELECT id FROM tags WHERE id GLOB ?`, [`${PERSONA_EVENT_TAG_ID_PREFIX}*`],
    );
    const removedEventIds = [FINANCE_DEMO_EVENT_ID, ...personaEventIds];
    const personaRegistrationIds = unique([
      ...(memberIds.length
        ? col(`SELECT id FROM registrations WHERE member_id IN (${placeholders(memberIds.length)})`, memberIds)
        : []),
      ...col(
        `SELECT id FROM registrations WHERE event_id IN (${placeholders(removedEventIds.length)})`,
        removedEventIds,
      ),
    ]);
    delIn('event_registration_reminder_sent', 'registration_id', personaRegistrationIds); // guard dropped
    // A results reminder sent for a persona event, or to a persona organizer,
    // goes, so a refreshed persona event is reminded again (guard dropped).
    delIn('event_results_reminder_sent', 'event_id', removedEventIds);
    delIn('event_results_reminder_sent', 'member_id', memberIds);
    // An Active Player period another member earned by attending a persona
    // event names that event and registration (guard dropped).
    delIn2(
      'active_player_grants', 'related_registration_id', personaRegistrationIds,
      'related_event_id', removedEventIds,
    );
    // Results uploaded for a persona event: participants, entries, uploads.
    const personaResultEntryIds = col(
      `SELECT id FROM event_result_entries WHERE event_id IN (${placeholders(removedEventIds.length)})`,
      removedEventIds,
    );
    delIn('event_result_entry_participants', 'result_entry_id', personaResultEntryIds);
    delIn('event_result_entries', 'id', personaResultEntryIds);
    delIn('event_results_uploads', 'event_id', removedEventIds);
    // Mail an organizer sent to a persona event's registrants, and an
    // announcement that named the event as the one it summarises.
    delIn('email_archives', 'event_id', removedEventIds);
    db.prepare(
      `UPDATE member_announcements SET summary_event_id = NULL
        WHERE summary_event_id IN (${placeholders(removedEventIds.length)})`,
    ).run(...removedEventIds);
    delIn('registration_discipline_selections', 'registration_id', personaRegistrationIds);
    // An entry that named a persona as its doubles partner would block the
    // persona's delete.
    delIn('registration_discipline_selections', 'partner_member_id', memberIds);
    delIn('registrations', 'id', personaRegistrationIds);
    delIn('event_organizers', 'event_id', removedEventIds);
    delIn('event_disciplines', 'event_id', removedEventIds);
    // The news items about a persona event go with it, as deleting an event
    // deletes every item about it. An item created for one and linked elsewhere
    // since goes too, because the reseed writes it again under the same id.
    db.prepare(
      `DELETE FROM news_items WHERE entity_type = 'event'
        AND entity_id IN (${placeholders(removedEventIds.length)})`,
    ).run(...removedEventIds);
    delIn('news_items', 'source_entity_id', removedEventIds);
    // Its queue items, a sanction or results exception request, go with it and
    // any question asked on one, so none is left open for an event that is gone.
    db.prepare(
      `DELETE FROM member_messages WHERE work_queue_item_id IN (
        SELECT id FROM work_queue_items
         WHERE entity_type = 'event' AND entity_id IN (${placeholders(removedEventIds.length)}))`,
    ).run(...removedEventIds);
    db.prepare(
      `DELETE FROM work_queue_items
        WHERE entity_type = 'event' AND entity_id IN (${placeholders(removedEventIds.length)})`,
    ).run(...removedEventIds);
    delIn('events', 'id', removedEventIds);
    delIn('tag_stats', 'tag_id', [FINANCE_DEMO_EVENT_TAG_ID, ...personaEventTagIds]);
    delIn('tags', 'id', [FINANCE_DEMO_EVENT_TAG_ID, ...personaEventTagIds]);
    // Reconciliation issues about a persona payment or recurring donation, or
    // resolved by a persona administrator. The nightly pass raises each issue
    // with a work-queue card (and an administrator may have asked a member
    // about it), so the card and its messages go with the issue rather than
    // leaving the dashboard pointing at an issue that no longer exists.
    const personaIssueIds = memberIds.length
      ? col(
          `SELECT id FROM reconciliation_issues
            WHERE resolved_by_member_id IN (${placeholders(memberIds.length)})
               OR subscription_record_id IN (
                    SELECT id FROM recurring_donation_subscriptions
                     WHERE member_id IN (${placeholders(memberIds.length)}))
               ${personaPaymentIds.length ? `OR payment_id IN (${placeholders(personaPaymentIds.length)})` : ''}`,
          [...memberIds, ...memberIds, ...personaPaymentIds],
        )
      : [];
    if (personaIssueIds.length > 0) {
      db.prepare(
        `DELETE FROM member_messages
          WHERE work_queue_item_id IN (
            SELECT id FROM work_queue_items
             WHERE entity_type = 'reconciliation_issue' AND entity_id IN (${placeholders(personaIssueIds.length)})
          )`,
      ).run(...personaIssueIds);
      db.prepare(
        `DELETE FROM work_queue_items
          WHERE entity_type = 'reconciliation_issue' AND entity_id IN (${placeholders(personaIssueIds.length)})`,
      ).run(...personaIssueIds);
    }
    delIn('reconciliation_issues', 'id', personaIssueIds);
    // The finance journey's own runs and digest, named by its pointer rows.
    // Each delete is held to the shape the journey wrote, so a pointer can
    // never reach a run of another job or a member's mail. With them gone the
    // worker's own history is the newest again and the schedule is its own.
    if (memberIds.length > 0) {
      const pointerRows = db
        .prepare(
          `SELECT id, metadata_json FROM audit_entries
            WHERE action_type = ? AND entity_id IN (${placeholders(memberIds.length)})`,
        )
        .all(FINANCE_DEMO_RUN_AUDIT_ACTION_TYPE, ...memberIds) as { id: string; metadata_json: string }[];
      const runIds: string[] = [];
      const outboxIds: string[] = [];
      for (const row of pointerRows) {
        const p = JSON.parse(row.metadata_json) as Partial<FinanceDemoRunPointer>;
        if (p.reconciliationRunId) runIds.push(p.reconciliationRunId);
        if (p.digestRunId) runIds.push(p.digestRunId);
        if (p.digestOutboxId) outboxIds.push(p.digestOutboxId);
      }
      if (runIds.length > 0) {
        db.prepare(
          `DELETE FROM system_job_runs
            WHERE id IN (${placeholders(runIds.length)}) AND job_name IN (?, ?)`,
        ).run(...runIds, FINANCE_DEMO_RECONCILIATION_JOB, FINANCE_DEMO_DIGEST_JOB);
      }
      if (outboxIds.length > 0) {
        db.prepare(
          `DELETE FROM outbox_emails
            WHERE id IN (${placeholders(outboxIds.length)})
              AND recipient_member_id IS NULL
              AND idempotency_key GLOB 'reconciliation-digest:*'`,
        ).run(...outboxIds);
      }
      delIn('audit_entries', 'id', pointerRows.map((r) => r.id)); // guard dropped
    }
    // Runs an earlier version of the finance seed wrote by hand, marked.
    db.prepare(`DELETE FROM system_job_runs WHERE json_extract(details_json, '$.seededBy') = ?`)
      .run(FINANCE_DEMO_RUN_MARKER);
    if (personaPaymentIds.length > 0) {
      db.prepare(
        `DELETE FROM audit_entries
          WHERE created_by = ? AND entity_id IN (${placeholders(personaPaymentIds.length)})`,
      ).run(PERSONA_SEED_CREATED_BY, ...personaPaymentIds); // guard dropped; only seed-marked rows
    }
    db.prepare(
      `DELETE FROM audit_entries WHERE created_by = ? AND entity_type = 'stripe_dispute' AND entity_id GLOB 'du_persona_fin_*'`,
    ).run(PERSONA_SEED_CREATED_BY); // guard dropped; only seed-marked rows
    delIn('payment_status_transitions', 'payment_id', personaPaymentIds); // guard dropped
    delIn('payments', 'member_id', memberIds);
    // After the payment ledger rows, which name the deliveries they came from.
    db.prepare(`DELETE FROM stripe_events WHERE event_id GLOB 'evt_persona_fin_*'`).run();
    db.prepare(`DELETE FROM stripe_webhook_failures WHERE last_event_id GLOB 'evt_persona_fin_*'`).run();
    // A persona's recurring donations, seeded or started by a tester: their
    // transition ledger and any reconciliation issue about them go first.
    const personaSubscriptionIds = memberIds.length
      ? col(
          `SELECT id FROM recurring_donation_subscriptions WHERE member_id IN (${placeholders(memberIds.length)})`,
          memberIds,
        )
      : [];
    delIn('recurring_donation_subscription_transitions', 'recurring_subscription_id', personaSubscriptionIds); // guard dropped
    delIn('reconciliation_issues', 'subscription_record_id', personaSubscriptionIds);
    delIn('recurring_donation_subscriptions', 'id', personaSubscriptionIds);
    // A vouch given by or to a persona; the Active Player grant it produced is
    // removed with the grants above.
    delIn2('active_player_vouches', 'voucher_member_id', memberIds, 'target_member_id', memberIds); // guard dropped
    // Audit rows where a persona was the actor block the member delete. Rows
    // merely ABOUT a persona but written by a non-persona actor survive: they
    // carry no member FK and deleting them would erase real audit history.
    delIn('audit_entries', 'actor_member_id', memberIds); // guard dropped
    if (memberIds.length > 0) {
      db.prepare(
        `DELETE FROM audit_entries
          WHERE created_by = ? AND entity_id IN (${placeholders(memberIds.length)})`,
      ).run(PERSONA_SEED_CREATED_BY, ...memberIds); // guard dropped; only seed-marked rows
      // Harness-origin switch rows carry a NULL actor (system-issued), so the
      // actor pass above misses them and they would pile up one per /dev/switch.
      db.prepare(
        `DELETE FROM audit_entries
          WHERE action_type = ? AND entity_id IN (${placeholders(memberIds.length)})`,
      ).run(PERSONA_SWITCH_AUDIT_ACTION_TYPE, ...memberIds); // guard dropped
    }
    if (memberIds.length > 0) {
      // Break the members↔legacy_members claim cycle before deleting members:
      // members.legacy_member_id → legacy_members, and (for a linked persona)
      // legacy_members.claimed_by_member_id → members. Null both claim columns
      // together to satisfy the both-null-or-both-set CHECK. claimed_by is also
      // matched directly: a persona can claim a REAL legacy account through the
      // normal claim flows, and that row must be un-claimed (made claimable
      // again) before the persona member row goes.
      db.prepare(
        `UPDATE legacy_members SET claimed_by_member_id = NULL, claimed_at = NULL
          WHERE legacy_member_id IN (${placeholders(legacyRoots.length)})
             OR claimed_by_member_id IN (${placeholders(memberIds.length)})`,
      ).run(...legacyRoots, ...memberIds);
    }
    const deletedMembers = delIn('members', 'id', memberIds); // before legacy/HP (NO ACTION FKs)
    // The reverse claim direction: a real member may have claimed a persona
    // identity (synthetic surnames are claimable through the normal flows).
    // Detach those links so the persona HP/legacy rows below can go; only
    // non-persona members remain at this point.
    if (legacyRoots.length > 0) {
      db.prepare(
        `UPDATE members SET legacy_member_id = NULL
          WHERE legacy_member_id IN (${placeholders(legacyRoots.length)})`,
      ).run(...legacyRoots);
    }
    if (personHpIds.length > 0) {
      db.prepare(
        `UPDATE members SET historical_person_id = NULL
          WHERE historical_person_id IN (${placeholders(personHpIds.length)})`,
      ).run(...personHpIds);
    }
    delIn('legacy_club_candidates', 'id', candidateIds);
    delIn('clubs', 'id', clubIds);
    // A non-persona member can attach a persona club's hashtag to their own
    // media or galleries; those association rows reference the doomed tag and
    // must go first. Only the association is lost, never the member's media.
    delIn('media_tags', 'tag_id', tagIds);
    delIn('member_gallery_tags', 'tag_id', tagIds);
    delIn('member_gallery_exclude_tags', 'tag_id', tagIds);
    delIn('tag_stats', 'tag_id', tagIds);
    delIn('tags', 'id', tagIds);
    // Linked records go by their legacy root; record-only and namesake ones,
    // which carry no account link, by the id set captured above.
    delIn('historical_persons', 'legacy_member_id', legacyRoots);
    delIn('historical_persons', 'person_id', personHpIds);
    delIn('legacy_members', 'legacy_member_id', legacyRoots);
    // Nickname pairs the catalog seeds have no id and no FK to a persona; they
    // are identified by the pair each spec declares. Persona nicknames are
    // synthetic, so a collision with a curated pair is not a concern.
    for (const spec of specs) {
      const pair = spec.legacy?.nicknamePair;
      if (!pair) continue;
      db.prepare(
        `DELETE FROM given_name_variants WHERE short_form_normalized = ? AND long_form_normalized = ?`,
      ).run(pair.short, pair.long);
    }

    // The bar an expulsion leaves on a persona's login address holds only a
    // keyed hash, so it is found by hashing each catalog address the same way.
    if (opts.barredEmailHash) {
      const hashes = unique(
        specs.map((s) => opts.barredEmailHash!(s.loginEmail ?? `${s.slug}@personas.test`)),
      );
      delIn('barred_email_hashes', 'email_hash', hashes);
    }

    for (const { sql } of triggerRows) {
      db.exec(sql);
    }

    // 5. Re-seed the current catalog (full rebuild — no skip-if-exists). Blocked
    //    personas have no built feature to seed, so they are skipped: they keep
    //    no member row and render greyed on /dev/personas.
    let reseeded = 0;
    for (const spec of specs) {
      if (spec.blockedBy) continue;
      seedPersona(db, spec, opts.passwordHash ? { passwordHash: opts.passwordHash } : {});
      reseeded += 1;
    }

    return {
      deletedMembers,
      reseeded,
      actorGrantRowsRemoved: tierActorRowsRemoved + apActorRowsRemoved,
      configRowsRemoved,
      deletedMediaKeys,
    };
  });

  const result = run();
  // The stand-in provider starts over with the personas, after the rebuild
  // commits, so no record from an earlier session outlives its test data.
  if (!db.memory) clearStubPaymentLedger(stubPaymentLedgerDirBeside(db.name));
  return result;
}
