import { SqliteDatabase, openDatabase } from './openDatabase';
import { config } from '../config/env';
import { AUDIT_MEMBER_KEYS } from '../lib/auditMemberKeys';
import { auditEntityKeys } from '../lib/auditEntityKeys';

/**
 * DATABASE MODULE
 *
 * This file owns:
 * - opening the single SQLite connection for application use at startup
 * - preparing the explicit statement groups needed by services
 * - exporting the shared transaction helper used by services
 * - providing the minimal database-readiness probe used as one readiness input
 *
 * This file does NOT own:
 * - HTTP/controller concerns
 * - request parsing or route validation
 * - business logic
 * - eventKey parsing or validation (belongs in services)
 * - result grouping or template/view shaping (belongs in services)
 * - archive page composition beyond returning flat rows
 * - readiness composition beyond the minimal DB probe
 * - backup/checkpoint orchestration
 * - a repository layer, ORM, or generic query-builder abstraction
 *
 * Index of statement groups by domain. Find one with
 * grep -n "^export const <name> =" src/db/db.ts; its row interfaces sit
 * just above it. Dynamic-SQL functions (query*, count*, list*, summarize*)
 * sit beside their domain's groups; grep -n "^export function" lists them.
 * - Connection: db, transaction, rehearse, savepoint, inTransaction,
 *   checkpointAndCloseDatabase, health
 * - Events and history: publicEvents, publicPlayers, historicalPersonLookup,
 *   eventOrganizers, eventResultCorrection, historicalRecordCorrection
 * - Clubs: clubs, clubContent, clubLeaders, memberClubAffiliations,
 *   memberLinks, legacyClubCandidates, legacyPersonClubAffiliations,
 *   clubBootstrapLeaders, clubBootstrapLeaderSignals, clubViabilitySignals,
 *   clubInsightNotes, clubCleanupResolutions, candidateCleanupResolutions,
 *   clubCleanupClaims, clubCleanupPredicates, clubEvidence, candidateEvidence
 * - Freestyle: freestyleRecords, freestyleTricks, freestyleEvAdjudications,
 *   freestyleTrickAliases, freestyleTrickSources, freestyleTrickSourceLinks,
 *   freestyleMediaLinks, freestyleTrickModifiers, freestyleTrickModifierLinks,
 *   freestylePartnerships, freestyleCompetition, symbolicGrammar,
 *   searchFreestyleTricksByText
 * - Consecutive: consecutiveKicksRecords
 * - Accounts and members: account, registration, auth, accountTokens,
 *   adminRole, memberTier, legacyClaim, legacyMembers, memberOnboarding,
 *   declaredAnchors, unfinishedAccounts, memberPurge, erasureLog,
 *   nameVariants, deceasedMarking, memberExport, officialRoster
 * - Active Player: activePlayer, activePlayerVouches, activePlayerExpiry
 * - Mail: emailTemplates, outbox, sesFeedback, sesEvents, mailingLists,
 *   mailingListSubscriptions, emailArchives, memberMessages
 * - Media: media, mediaTags, tagRetirement, mediaFlags, tagStats, mediaJobs
 * - Admin and operations: systemConfig, auditEntries, workQueue,
 *   systemJobRuns, systemAlarms
 * - Payments: memberBilling, payments, paymentStatusTransitions,
 *   memberPaymentObligations, paymentMoneyHistory,
 *   recurringDonationSubscriptions, recurringDonationSubscriptionTransitions,
 *   reconciliationIssues, stripeEvents, stripeWebhookFailures
 *
 * Architectural rules preserved here:
 * - Services call prepared statements exported by this module directly.
 * - There is no repository layer.
 * - There is no ORM.
 * - Event key parsing / validation belongs in services.
 * - Result grouping / display shaping belongs in services.
 * - Future expansion should add explicit statement groups rather than abstract
 *   frameworks or hidden data-access layers.
 */

const DB_FILENAME = config.dbPath;
const TRANSACTION_TIMEOUT_MS = 30_000;

import {
  PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES,
  PUBLIC_UPCOMING_VISIBLE_STATUSES,
} from '../services/eventVisibility';
import { PUBLIC_FREESTYLE_RECORD_CONFIDENCES } from '../services/freestyleRecordVisibility';
import { descriptionMentionsIndividuals } from '../lib/clubDescriptionPrivacy';
import { letterSortKey, nameMatchRank } from '../lib/nameSearch';
import {
  NEVER_VERIFYING_PASSWORD_HASH,
  PRODUCTION_COPY_CONFIG_KEY,
  PROVIDER_ID_PLACEHOLDER,
  TOKEN_LINK_TEMPLATE_KEYS,
  stripProviderIds,
} from '../lib/productionCopy';

const PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL = PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES
  .map((status) => `'${status}'`)
  .join(', ');

const PUBLIC_UPCOMING_VISIBLE_STATUS_SQL = PUBLIC_UPCOMING_VISIBLE_STATUSES
  .map((status) => `'${status}'`)
  .join(', ');

const TOKEN_LINK_TEMPLATE_SQL = TOKEN_LINK_TEMPLATE_KEYS.map((k) => `'${k}'`).join(', ');

// An item about an event may show only while that event is publicly visible.
// The one exception is the news that an event is canceled, which shows while
// its event is. Any other item passes. The item is `n`, its event `e`.
const NEWS_EVENT_LETS_IT_SHOW = `(n.entity_type IS NULL OR n.entity_type <> 'event'
         OR e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
         OR (n.news_type = 'event_canceled' AND e.status = 'canceled'))`;

// A news item is public when it is not hidden, its publication time has come
// (the one `?`, the current instant), and the event it is about, if any, lets
// it show. Every public news read applies it, joined to the event as `e`. A
// blog post shares the table but belongs to the blog alone, so no news surface
// shows one.
const PUBLIC_NEWS_VISIBLE = `n.is_public = 1 AND n.published_at <= ?
    AND n.news_type <> 'blog_post'
    AND ${NEWS_EVENT_LETS_IT_SHOW}`;

// A blog post is public when it is not hidden and its publication time has
// come (the one `?`, the current instant). Every public blog read applies it.
const PUBLIC_BLOG_VISIBLE = `n.news_type = 'blog_post' AND n.is_public = 1 AND n.published_at <= ?`;

// A blog post with its author, read through the onboarded-member surface.
const PUBLIC_BLOG_SELECT = `
    SELECT n.id, n.title, n.body, n.published_at, n.address_slug,
           m.display_name AS author_display_name, m.slug AS author_slug,
           (m.is_hof = 1 OR m.is_bap = 1) AS author_is_honoree
    FROM news_items AS n
    JOIN members_onboarded AS m ON m.id = n.author_member_id`;

const PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL = PUBLIC_FREESTYLE_RECORD_CONFIDENCES
  .map((c) => `'${c}'`)
  .join(', ');

// The member aliased `alias` is not a prospective member. For reads
// that must keep soft-deleted rows (admin oversight of past leadership,
// evidence a since-deleted member left behind) but must never show a pending
// registrant, who is not yet a member; reads that need live members only join
// members_onboarded instead.
function notPendingSql(alias: string): string {
  return `(${alias}.deleted_at IS NOT NULL OR EXISTS (SELECT 1 FROM members_onboarded mo WHERE mo.id = ${alias}.id))`;
}

// An administrator's grant of an honor stands for this member: a grant row that
// no later removal row withdraws. The ledger is append-only, so a grant made in
// error stays visible as history; what decides the current answer is whether
// the newest of the two rows is the grant or the withdrawal.
// Params: (grantReasonCode, removalReasonCode), after any in `memberExpr`.
function standingHonorGrantSql(memberExpr: string): string {
  return `EXISTS (
      SELECT 1 FROM member_tier_grants AS g
      WHERE g.member_id = ${memberExpr} AND g.reason_code = ?
        AND NOT EXISTS (
          SELECT 1 FROM member_tier_grants AS r
          WHERE r.member_id = g.member_id
            AND r.reason_code = ?
            AND (r.created_at > g.created_at
                 OR (r.created_at = g.created_at AND r.id > g.id))
        )
    )`;
}

// The member aliased `alias` has not been through a full erasure. A deceased
// member's contact cleanup stamps personal_data_purged_at too, so only the
// erasure ledger says which of the two ran.
function notErasedSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM erasure_log el WHERE el.entity_type = 'member'
    AND el.entity_id = ${alias}.id AND el.erasure_kind = 'account_pii_purge')`;
}

// The members a person's name can lead to: the account finished onboarding and
// its record stands. That is a live member, or a Hall of Fame or Big Add Posse
// honoree whatever became of the account, because an honoree's profile goes on
// publishing. Join it on `id` or `historical_person_id`; `is_honoree` says
// whether a visitor can open that profile too. A record has at most one such
// member, because a claim is refused on a record an honoree has ever held.
const PERSON_LINK_MEMBERS_SQL = `(
      SELECT lm.id, lm.slug, lm.historical_person_id,
             (lm.is_hof = 1 OR lm.is_bap = 1) AS is_honoree
      FROM members_of_record AS lm
      WHERE lm.slug IS NOT NULL
        AND (lm.is_system = 1
             OR (SELECT COUNT(*) FROM member_onboarding_tasks AS lt
                  WHERE lt.member_id = lm.id AND lt.state = 'completed') = 3)
    )`;

// The page of the historical person aliased `alias` is public. Only a canonical
// record's is; a provisional record's, or an unresolved name's, opens for
// members alone. NULL when the alias matched no record.
function publicRecordSql(alias: string): string {
  return `(${alias}.source_scope = 'CANONICAL')`;
}

// The same answer for the record whose id is `personIdSql`, for a statement that
// does not otherwise read the record.
function publicRecordByIdSql(personIdSql: string): string {
  return `(SELECT ${publicRecordSql('pub_hp')} FROM historical_persons AS pub_hp WHERE pub_hp.person_id = ${personIdSql})`;
}

// The historical person aliased `alias` has a page worth linking: a result, a
// public freestyle record (superseded ones count, since trick progression shows
// them), an honor, or a live linked member. A record holding only a name makes
// no public result intelligible, so nothing links to it.
function historyPageSql(alias: string): string {
  return `(${alias}.hof_member = 1 OR ${alias}.bap_member = 1
    OR EXISTS (SELECT 1 FROM event_result_entry_participants hp_erp WHERE hp_erp.historical_person_id = ${alias}.person_id)
    OR EXISTS (SELECT 1 FROM freestyle_records hp_fr WHERE hp_fr.person_id = ${alias}.person_id
               AND hp_fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL}))
    OR EXISTS (SELECT 1 FROM members_onboarded hp_m WHERE hp_m.historical_person_id = ${alias}.person_id))`;
}

// The member an imported roster row aliased `alias` describes, or NULL. Most
// rows carry only the old account id, so both links are read. The competition
// record wins when two members each hold one, so a row never stands for two.
function rosterMemberIdSql(alias: string): string {
  return `COALESCE(
    (SELECT rm.id FROM members_onboarded AS rm WHERE rm.historical_person_id = ${alias}.historical_person_id),
    (SELECT rm.id FROM members_onboarded AS rm WHERE rm.legacy_member_id = ${alias}.legacy_member_id))`;
}

// The imported rows a club's roster shows as one member's. Params: (clubId, memberId).
const ROSTER_ROWS_FOR_MEMBER_AT_CLUB_SQL = `resolution_status IN ('confirmed_current', 'promoted', 'pending')
       AND legacy_club_candidate_id IN (
         SELECT id FROM legacy_club_candidates WHERE mapped_club_id = ?
       )
       AND ${rosterMemberIdSql('legacy_person_club_affiliations')} = ?`;

// The imported roster row aliased `alias` does not stand for someone who has
// died or deleted their account; a row nobody holds passes. It reads the members
// table because members_onboarded hides a deleted account, which would make its
// holder look like nobody. The competition record decides before the old account,
// as above. A record can have a deleted holder and a living one who claimed it
// afterwards, so a link counts as departed only when every holder of it is.
function rosterHolderPresentSql(alias: string): string {
  return `COALESCE(
    (SELECT MIN(rd.is_deceased = 1 OR rd.deleted_at IS NOT NULL) FROM members AS rd
      WHERE rd.historical_person_id = ${alias}.historical_person_id),
    (SELECT MIN(rd.is_deceased = 1 OR rd.deleted_at IS NOT NULL) FROM members AS rd
      WHERE rd.legacy_member_id = ${alias}.legacy_member_id),
    0) = 0`;
}

const ARCHIVE_YEAR_SQL = `CAST(substr(e.start_date, 1, 4) AS INTEGER)`;

// What decides whether a member could register for the event `e` now, beyond
// its status and cutoff: the registration types its fees and payment setting
// allow, and whether it has a division a competitor can enter. Every listing
// whose badge says registration is open selects these, so the badge and the
// register button follow one rule. With them, what the same badge says once the
// event is over: whether it was held, and whether it owes no results, being
// unsanctioned with neither competitions nor results.
const REGISTRATION_OFFER_COLUMNS_SQL = `
      e.payment_enabled,
      e.competitor_fee_cents,
      e.attendee_fee_cents,
      e.is_attendee_registration_open,
      e.not_held_at IS NOT NULL AS not_held,
      EXISTS(
        SELECT 1 FROM event_disciplines AS ed_offer
        WHERE ed_offer.event_id = e.id AND ed_offer.is_aggregate_standing = 0
      ) AS has_enterable_division,
      (e.sanction_status <> 'approved' AND e.status <> 'completed'
        AND NOT EXISTS (SELECT 1 FROM event_disciplines AS ed_any WHERE ed_any.event_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM event_result_entries AS ere_any WHERE ere_any.event_id = e.id)
      ) AS owes_no_results`;

// A past public event: one whose results are complete, or one that was held and
// whose last day may have ended (the one `?`, the current instant). Its last day
// ends at midnight where it is, which is never before the UTC date reaches it,
// so the caller keeps a row that is not completed only once that has happened.
const PAST_EVENT_CANDIDATE = `(e.status = 'completed'
        OR (e.status IN (${PUBLIC_UPCOMING_VISIBLE_STATUS_SQL})
            AND e.not_held_at IS NULL AND e.end_date <= date(?)))`;

// A news item with the facts of the event or club it is about. An event
// item's card shows the event itself (its dates, place, registration status
// and description), so the event's own columns and the registration-offer
// columns its status badge needs come with it.
const PUBLIC_NEWS_SELECT = `
    SELECT n.id, n.news_type, n.title, n.body, n.published_at, n.address_slug,
           n.entity_type, n.entity_id, n.author_member_id,
           e.id AS event_id, e.title AS event_title,
           e.description AS event_description,
           e.start_date AS event_start_date, e.end_date AS event_end_date,
           e.city AS event_city, e.region AS event_region, e.country AS event_country,
           e.status AS event_status, e.registration_status AS event_registration_status,
           e.registration_deadline AS event_registration_deadline, e.time_zone AS event_time_zone,
           hc.name AS event_host_club,${REGISTRATION_OFFER_COLUMNS_SQL},
           t.tag_normalized AS event_tag_normalized, t.tag_display AS event_tag_display,
           c.id AS club_id, ct.tag_normalized AS club_tag_normalized
    FROM news_items AS n
    LEFT JOIN events AS e ON n.entity_type = 'event' AND e.id = n.entity_id
    LEFT JOIN clubs AS hc ON hc.id = e.host_club_id
    LEFT JOIN tags AS t ON t.id = e.hashtag_tag_id
    LEFT JOIN clubs_open AS c ON n.entity_type = 'club' AND c.id = n.entity_id
    LEFT JOIN tags AS ct ON ct.id = c.hashtag_tag_id`;

interface RegistrationOfferRow {
  payment_enabled: number;
  competitor_fee_cents: number | null;
  attendee_fee_cents: number | null;
  is_attendee_registration_open: number;
  not_held: number;
  has_enterable_division: number;
  owes_no_results: number;
}

export interface PublicEventSummaryRow extends RegistrationOfferRow {
  event_id: string;
  title: string;
  description: string;
  start_date: string;
  end_date: string;
  city: string;
  region: string | null;
  country: string;
  host_club: string | null;
  external_url: string | null;
  time_zone: string | null;
  registration_deadline: string | null;
  status: string;
  registration_status: string;
  reg_opened_at: string | null;
  hashtag_tag_id: string;
  tag_normalized: string;
  tag_display: string;
}

export interface PublicPastEventRow extends PublicEventSummaryRow {
  has_results: number;
}

export interface PublicArchiveYearRow {
  archive_year: number;
  status: string;
  end_date: string;
  time_zone: string | null;
}

export interface PublicEventDetailRow extends PublicEventSummaryRow {
  start_time: string | null;
  end_time: string | null;
  is_tshirt_size_collected: number;
  sanction_status: string;
  currency: string;
}

export interface PublicEventDisciplineRow {
  discipline_id: string;
  event_id: string;
  name: string;
  discipline_category: string | null;
  team_type: string;
  gender_eligibility: string | null;
  sort_order: number;
  is_aggregate_standing: number;
  /** 1 when the division names its game, so its name was generated from its parts. */
  is_structured: number;
}

export interface PublicEventResultRow {
  event_id: string;
  result_entry_id: string;
  results_upload_id: string | null;
  discipline_id: string | null;
  discipline_name: string | null;
  discipline_category: string | null;
  team_type: string | null;
  discipline_sort_order: number | null;
  discipline_is_aggregate_standing: number | null;
  placement: number;
  score_text: string | null;
  participant_row_id: string;
  participant_order: number;
  member_id: string | null;
  participant_member_slug: string | null;
  /** 1 when that member is an honoree, whose profile everyone can open. */
  participant_is_honoree: number | null;
  participant_display_name: string;
  participant_historical_person_id: string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  participant_has_public_page: number | null;
  participant_is_amateur: number;
}

export interface PublicPlayerRow {
  person_id: string;
  person_name: string;
  country: string | null;
  event_count: number | null;
  placement_count: number | null;
  bap_member: number;
  bap_nickname: string | null;
  bap_induction_year: number | null;
  hof_member: number;
  hof_induction_year: number | null;
}

export interface PublicPlayerResultRow {
  event_id: string;
  event_title: string;
  start_date: string;
  city: string;
  event_region: string | null;
  event_country: string;
  discipline_name: string | null;
  discipline_category: string | null;
  team_type: string | null;
  discipline_sort_order: number | null;
  placement: number;
  score_text: string | null;
  participant_order: number;
  participant_display_name: string;
  participant_person_id: string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  participant_has_public_page: number | null;
  participant_member_slug: string | null;
  /** 1 when that member is an honoree, whose profile everyone can open. */
  participant_is_honoree: number | null;
  event_tag_normalized: string;
}

export interface HealthReadyRow {
  is_ready: number;
}

export interface PublicClubRow {
  club_id: string;
  name: string;
  description: string;
  city: string;
  region: string | null;
  country: string;
  external_url: string | null;
  status: 'active' | 'inactive';   // 'archived' is filtered out of clubs_open
  tag_normalized: string;
  tag_display: string;
}

/** The by-tag club read, which also carries when and where the club kicks. */
export interface PublicClubDetailRow extends PublicClubRow {
  kick_days: string | null;
  kick_time: string | null;
  kick_place: string | null;
  time_zone: string | null;
}

export interface MemberCountRow {
  club_id: string;
  member_count: number;
}

export interface PublicClubMemberRow {
  person_id: string | null;
  person_name: string;
}

export const db: SqliteDatabase = openDatabase(DB_FILENAME);

// SQLite's own LOWER and LIKE fold only A to Z, so a username holding an
// accented capital never matches a lowered query. This folds as the services
// fold what a person types.
db.function('lower_unicode', { deterministic: true }, (text: unknown) =>
  text === null ? null : String(text).toLowerCase());

// The order a reader calls A to Z: capitals and accents aside. NOCASE folds only the
// unaccented letters, and leaves every accented one after Z.
db.function('letter_sort_key', { deterministic: true }, (text: unknown) =>
  text === null ? null : letterSortKey(String(text)));

// The one comparison every search by name uses: name_match(name, typed text) is
// 2 where the name holds the text as typed, 1 where it does only once accents and
// special letters are converted, 0 where it does not. The text is passed as typed,
// never escaped. A search orders by `match_rank = 1` first, so names found only by
// converting come after every other match.
db.function('name_match', { deterministic: true }, (name: unknown, typed: unknown) =>
  nameMatchRank(name === null ? null : String(name), String(typed ?? '')));

// Graceful-shutdown hook: fold the WAL back into the main file and close the
// connection, so the database file on disk stands on its own once the container
// stops. Idempotent and best-effort; a failed checkpoint never blocks the close
// and loses nothing, because the host backup's copy reads the log as well as the
// main file.
export function checkpointAndCloseDatabase(): void {
  if (!db.open) return;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Swallow: a busy/locked checkpoint must not prevent a clean close.
  }
  db.close();
}

// Statement-group properties below are getters, not pre-compiled statements.
// Rule: db.prepare() is only ever called inside a getter or a function body,
// never at module top level. This decouples module load from schema readiness:
// importing this file against a not-yet-migrated database does not fail at
// import time. Each consumer call site (e.g. publicEvents.listUpcoming.all(...))
// reads the getter, which calls db.prepare(SQL) on demand and returns a
// Statement; the chained .all/.get/.run runs immediately. better-sqlite3's
// prepare is C-level and no statement is used in a hot loop. Validation that
// every SQL still parses against the current schema is covered by
// tests/unit/db-lazy-prepare.test.ts (test D).

export const publicEvents = {
  // Events whose last day may not have ended yet, given the current instant. A
  // place behind UTC is still on the day before, so the caller drops a row whose
  // last day has ended where it is.
  get listUpcoming() { return db.prepare(`
    SELECT
      e.id AS event_id,
      e.title,
      e.description,
      e.start_date,
      e.end_date,
      e.city,
      e.region,
      e.country,
      c.name AS host_club,
      e.external_url,
      e.time_zone,
      e.registration_deadline,
      e.status,
      e.registration_status,
      e.reg_opened_at,
      e.hashtag_tag_id,
      t.tag_normalized,
      t.tag_display,${REGISTRATION_OFFER_COLUMNS_SQL}
    FROM events AS e
    INNER JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN clubs AS c
      ON c.id = e.host_club_id
    WHERE
      e.status IN (${PUBLIC_UPCOMING_VISIBLE_STATUS_SQL})
      AND e.end_date >= date(?, '-1 day')
      AND t.is_standard = 1
      AND t.standard_type = 'event'
    ORDER BY
      e.start_date ASC,
      e.end_date ASC,
      e.title COLLATE NOCASE ASC,
      e.id ASC
  `); },

  // The years of past public events, newest first, with what decides whether a
  // year's candidates have ended. Parameter: the current instant.
  get listArchiveYears() { return db.prepare(`
    SELECT DISTINCT
      ${ARCHIVE_YEAR_SQL} AS archive_year,
      e.status,
      CASE WHEN e.status = 'completed' THEN '' ELSE e.end_date END AS end_date,
      CASE WHEN e.status = 'completed' THEN NULL ELSE e.time_zone END AS time_zone
    FROM events AS e
    INNER JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    WHERE
      ${PAST_EVENT_CANDIDATE}
      AND t.is_standard = 1
      AND t.standard_type = 'event'
    ORDER BY archive_year DESC
  `); },

  // One year's past public events. Parameters: the current instant, the year.
  get listPastByYear() { return db.prepare(`
    SELECT
      e.id AS event_id,
      e.title,
      e.description,
      e.start_date,
      e.end_date,
      e.city,
      e.region,
      e.country,
      c.name AS host_club,
      e.external_url,
      e.time_zone,
      e.registration_deadline,
      e.status,
      e.registration_status,
      e.reg_opened_at,
      e.hashtag_tag_id,
      t.tag_normalized,
      t.tag_display,${REGISTRATION_OFFER_COLUMNS_SQL},
      EXISTS(
        SELECT 1
        FROM event_result_entries AS ere
        WHERE ere.event_id = e.id
        LIMIT 1
      ) AS has_results
    FROM events AS e
    INNER JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN clubs AS c
      ON c.id = e.host_club_id
    WHERE
      ${PAST_EVENT_CANDIDATE}
      AND ${ARCHIVE_YEAR_SQL} = ?
      AND t.is_standard = 1
      AND t.standard_type = 'event'
    ORDER BY
      e.start_date ASC,
      e.end_date ASC,
      e.title COLLATE NOCASE ASC,
      e.id ASC
  `); },

  get getByStandardTag() { return db.prepare(`
    SELECT
      e.id AS event_id,
      e.title,
      e.description,
      e.start_date,
      e.end_date,
      e.city,
      e.region,
      e.country,
      c.name AS host_club,
      e.external_url,
      e.time_zone,
      e.start_time,
      e.end_time,
      e.registration_deadline,
      e.is_tshirt_size_collected,
      e.status,
      e.registration_status,
      e.reg_opened_at,
      e.sanction_status,
      e.currency,
      e.hashtag_tag_id,
      t.tag_normalized,
      t.tag_display,${REGISTRATION_OFFER_COLUMNS_SQL}
    FROM events AS e
    INNER JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN clubs AS c
      ON c.id = e.host_club_id
    WHERE
      t.tag_normalized = ?
      AND t.is_standard = 1
      AND t.standard_type = 'event'
      AND e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
  `); },

  get listDisciplinesByEventId() { return db.prepare(`
    SELECT
      ed.id AS discipline_id,
      ed.event_id,
      ed.name,
      ed.discipline_category,
      ed.team_type,
      ed.gender_eligibility,
      ed.sort_order,
      ed.is_aggregate_standing,
      (ed.game_id IS NOT NULL OR ed.custom_game_name IS NOT NULL) AS is_structured
    FROM events AS e
    INNER JOIN event_disciplines AS ed
      ON ed.event_id = e.id
    WHERE
      e.id = ?
      AND e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
    ORDER BY
      ed.sort_order ASC,
      ed.name COLLATE NOCASE ASC,
      ed.id ASC
  `); },

  get listPublicResultRowsByEventId() { return db.prepare(`
    SELECT
      ere.event_id,
      ere.id AS result_entry_id,
      ere.results_upload_id,
      ere.discipline_id,
      ed.name AS discipline_name,
      ed.discipline_category,
      ed.team_type,
      ed.sort_order AS discipline_sort_order,
      ed.is_aggregate_standing AS discipline_is_aggregate_standing,
      ere.placement,
      ere.score_text,
      erp.id AS participant_row_id,
      erp.participant_order,
      erp.member_id,
      COALESCE(m_linked.slug, m_via_hp.slug) AS participant_member_slug,
      COALESCE(m_linked.is_honoree, m_via_hp.is_honoree) AS participant_is_honoree,
      erp.display_name AS participant_display_name,
      erp.historical_person_id AS participant_historical_person_id,
      ${publicRecordByIdSql('erp.historical_person_id')} AS participant_has_public_page,
      -- Entered this prize-money division as an Amateur, on a confirmed registration.
      EXISTS (
        SELECT 1 FROM registrations AS r
        INNER JOIN registration_discipline_selections AS rds ON rds.registration_id = r.id
        WHERE r.event_id = e.id AND r.member_id = erp.member_id AND r.status = 'confirmed'
          AND rds.discipline_id = ere.discipline_id AND rds.enters_as_amateur = 1
          AND ed.offers_prize_money = 1
      ) AS participant_is_amateur
    FROM events AS e
    INNER JOIN event_result_entries AS ere
      ON ere.event_id = e.id
    LEFT JOIN event_disciplines AS ed
      ON ed.id = ere.discipline_id
    INNER JOIN event_result_entry_participants AS erp
      ON erp.result_entry_id = ere.id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_linked
      ON m_linked.id = erp.member_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_via_hp
      ON m_via_hp.historical_person_id = erp.historical_person_id
    WHERE
      e.id = ?
      AND e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
    ORDER BY
      CASE WHEN ere.discipline_id IS NULL THEN 0 ELSE 1 END ASC,
      COALESCE(ed.sort_order, 0) ASC,
      COALESCE(ed.name, '') COLLATE NOCASE ASC,
      ere.placement ASC,
      ere.id ASC,
      erp.participant_order ASC,
      erp.id ASC
  `); },
};

export interface HistoricalPersonSearchRow {
  match_rank: number;
  person_id: string;
  person_name: string;
  country: string | null;
  hof_member: number;
  bap_member: number;
  // The live member who holds the record, all null when none a search may show does.
  linked_member_slug: string | null;
  linked_display_name: string | null;
  linked_is_hof: number | null;
  linked_is_bap: number | null;
  linked_is_board: number | null;
  linked_tier_status: string | null;
  linked_is_active_player: number | null;
  linked_gender: string | null;
  linked_show_gender: number | null;
}

export const publicPlayers = {
  // Leaves out a record held by a live, onboarded member who turned search off:
  // finding the record finds the member. An ended or unfinished account hides
  // nothing. Params: the name as typed; limit.
  get searchByName() { return db.prepare(`
    SELECT
      name_match(hp.person_name, ?) AS match_rank,
      hp.person_id,
      hp.person_name,
      hp.country,
      hp.hof_member,
      hp.bap_member,
      m.slug AS linked_member_slug,
      m.display_name AS linked_display_name,
      m.is_hof AS linked_is_hof,
      m.is_bap AS linked_is_bap,
      m.is_board AS linked_is_board,
      s.tier_status AS linked_tier_status,
      s.is_active_player AS linked_is_active_player,
      m.gender AS linked_gender,
      m.show_gender AS linked_show_gender
    FROM historical_persons AS hp
    LEFT JOIN members_searchable AS m ON m.historical_person_id = hp.person_id
    LEFT JOIN member_membership_status_current AS s ON s.member_id = m.id
    WHERE ${publicRecordSql('hp')}
      AND match_rank > 0
      AND ${historyPageSql('hp')}
      AND NOT EXISTS (
        SELECT 1 FROM members_onboarded AS holder
        WHERE holder.historical_person_id = hp.person_id
          AND holder.searchable = 0 AND holder.is_deceased = 0
      )
    ORDER BY match_rank = 1, hp.person_name COLLATE NOCASE, hp.person_id
    LIMIT ?
  `); },

  // The historical persons the sitemap lists: canonical Hall of Fame and Big
  // Add Posse records. Every canonical record is a public page, but record
  // pages are reached by link rather than listed as a directory, so only the
  // honorees are offered to crawlers; a non-canonical row is never a public
  // page at all. A record held by a Hall of Fame or Big Add Posse member, whatever
  // became of the account, redirects to that member's profile, which the sitemap
  // never lists, so it is left out too. Ordered by id so the sitemap is stable
  // between builds rather than reshuffling on every regeneration.
  get listPublicDetailIds() { return db.prepare(`
    SELECT hp.person_id
    FROM historical_persons AS hp
    WHERE ${publicRecordSql('hp')}
      AND (hp.hof_member = 1 OR hp.bap_member = 1)
      AND NOT EXISTS (
        SELECT 1 FROM ${PERSON_LINK_MEMBERS_SQL} AS m
        WHERE m.historical_person_id = hp.person_id
          AND m.is_honoree = 1
      )
    ORDER BY hp.person_id
  `); },

  get getById() { return db.prepare(`
    SELECT
      hp.person_id,
      hp.person_name,
      hp.country,
      COUNT(DISTINCT ere.event_id)       AS event_count,
      COUNT(DISTINCT erp.result_entry_id) AS placement_count,
      hp.bap_member,
      hp.bap_nickname,
      hp.bap_induction_year,
      hp.hof_member,
      hp.hof_induction_year,
      hp.is_deceased,
      ${publicRecordSql('hp')} AS has_public_page
    FROM historical_persons AS hp
    LEFT JOIN event_result_entry_participants AS erp
      ON erp.historical_person_id = hp.person_id
    LEFT JOIN event_result_entries AS ere
      ON ere.id = erp.result_entry_id
    WHERE hp.person_id = ?
    GROUP BY
      hp.person_id, hp.person_name, hp.country,
      hp.bap_member, hp.bap_nickname, hp.bap_induction_year,
      hp.hof_member, hp.hof_induction_year, hp.is_deceased, hp.source_scope
  `); },

  // The record a merged duplicate's retired id now belongs to.
  get findMergedInto() { return db.prepare(`
    SELECT person_id
    FROM historical_person_redirects
    WHERE retired_person_id = ?
  `); },

  get listResultsByPersonId() { return db.prepare(`
    SELECT
      e.id                        AS event_id,
      e.title                     AS event_title,
      e.start_date,
      e.city,
      e.region                    AS event_region,
      e.country                   AS event_country,
      t.tag_normalized            AS event_tag_normalized,
      ed.name                     AS discipline_name,
      ed.discipline_category,
      ed.team_type,
      ed.sort_order               AS discipline_sort_order,
      ere.placement,
      ere.score_text,
      erp_co.participant_order,
      erp_co.display_name         AS participant_display_name,
      erp_co.historical_person_id AS participant_person_id,
      ${publicRecordByIdSql('erp_co.historical_person_id')} AS participant_has_public_page,
      COALESCE(m_co_linked.slug, m_co_via_hp.slug) AS participant_member_slug,
      COALESCE(m_co_linked.is_honoree, m_co_via_hp.is_honoree) AS participant_is_honoree
    FROM event_result_entry_participants AS erp_me
    JOIN event_result_entries AS ere
      ON ere.id = erp_me.result_entry_id
    JOIN events AS e
      ON e.id = ere.event_id
    JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN event_disciplines AS ed
      ON ed.id = ere.discipline_id
    JOIN event_result_entry_participants AS erp_co
      ON erp_co.result_entry_id = ere.id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_linked
      ON m_co_linked.id = erp_co.member_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_via_hp
      ON m_co_via_hp.historical_person_id = erp_co.historical_person_id
    WHERE erp_me.historical_person_id = ?
    ORDER BY
      e.start_date DESC,
      COALESCE(ed.sort_order, 0) ASC,
      COALESCE(ed.name, '') COLLATE NOCASE ASC,
      ere.placement ASC,
      erp_co.participant_order ASC
  `); },
  // The member whose profile stands for this record, if any.
  get findLinkedMemberSlug() { return db.prepare(`
    SELECT m.slug, m.is_honoree
    FROM ${PERSON_LINK_MEMBERS_SQL} AS m
    WHERE m.historical_person_id = ?
    LIMIT 1
  `); },

  get findLinkedPersonId() { return db.prepare(`
    SELECT erp.historical_person_id AS person_id
    FROM event_result_entry_participants AS erp
    WHERE erp.member_id = ?
      AND erp.historical_person_id IS NOT NULL
    LIMIT 1
  `); },

  get findLinkedPersonByLegacyId() { return db.prepare(`
    SELECT person_id
    FROM historical_persons
    WHERE legacy_member_id = ?
      AND source_scope = 'CANONICAL'
    LIMIT 1
  `); },
};

export const clubs = {
  get findById() { return db.prepare(`
    SELECT id AS club_id, name, status FROM clubs WHERE id = ?
  `); },

  get findByIdWithHashtag() { return db.prepare(`
    SELECT c.id AS club_id, c.name, c.country, c.status, c.hashtag_tag_id,
           t.tag_normalized, t.tag_display
      FROM clubs c
      JOIN tags t ON t.id = c.hashtag_tag_id
     WHERE c.id = ?
  `); },

  // The administrator's club lookup. It reads clubs_all rather than clubs_open
  // because the record exists to reach exactly the clubs the public views
  // exclude: an archived one whose details are wrong is still a club whose
  // details are wrong. The hashtag is matched whole, in its stored '#club_x'
  // form, so an administrator who pastes a club's address lands on that club
  // instead of on every club whose name happens to contain the same letters.
  // Params: the text as typed, twice (name, city); exact id; hashtag; limit.
  get findClubIdsForAdminSearch() { return db.prepare(`
    SELECT c.id, MAX(name_match(c.name, ?), name_match(c.city, ?)) AS match_rank
      FROM clubs_all AS c
      INNER JOIN tags AS t ON t.id = c.hashtag_tag_id
     WHERE match_rank > 0
        OR c.id = ?
        OR t.tag_normalized = ?
     ORDER BY match_rank = 1, c.name COLLATE NOCASE, c.id
     LIMIT ?
  `); },

  // Everything the administrator's club record shows in one read, including the
  // archived rows clubs_open hides and the quarantine reason the public render
  // suppresses: an administrator correcting a URL has to be able to see that
  // the one on file was rejected.
  get findClubForAdminRecord() { return db.prepare(`
    SELECT c.id, c.name, c.description, c.city, c.region, c.country,
           c.external_url, c.external_url_validated_at,
           c.external_url_quarantine_reason, c.status,
           c.kick_days, c.kick_time, c.kick_place, c.time_zone,
           c.created_at, c.updated_at,
           t.tag_normalized, t.tag_display
      FROM clubs_all AS c
      INNER JOIN tags AS t ON t.id = c.hashtag_tag_id
     WHERE c.id = ?
  `); },

  get insertClub() { return db.prepare(`
    INSERT INTO clubs (
      id, created_at, created_by, updated_at, updated_by, version,
      name, description, city, region, country,
      kick_days, kick_time, kick_place, time_zone,
      hashtag_tag_id
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?)
  `); },

  get findByNameAndCountry() { return db.prepare(`
    SELECT c.id AS club_id, c.name, c.country, c.description, c.city, c.region,
           c.kick_days, c.kick_time, c.kick_place, c.time_zone,
           REPLACE(t.tag_normalized, '#', '') AS club_key
      FROM clubs AS c
      INNER JOIN tags AS t ON t.id = c.hashtag_tag_id
     WHERE c.name = ? COLLATE NOCASE AND c.country = ? COLLATE NOCASE
       AND c.status != 'archived'
     LIMIT 1
  `); },

  // Every listed club, for pairing the ones that may be one club.
  get listOpenForDuplicateCheck() { return db.prepare(`
    SELECT id AS club_id, name, city, region, country FROM clubs_open ORDER BY id
  `); },

  // One country's clubs for the duplicate check, which compares folded names and
  // cities in memory (the per-country set is small), so this stays a flat read.
  get listByCountryForDuplicateCheck() { return db.prepare(`
    SELECT c.id AS club_id, c.name, c.city, c.region, c.country,
           REPLACE(t.tag_normalized, '#', '') AS club_key
      FROM clubs AS c
      INNER JOIN tags AS t ON t.id = c.hashtag_tag_id
     WHERE c.country = ? COLLATE NOCASE
       AND c.status != 'archived'
  `); },

  get updateStatus() { return db.prepare(`
    UPDATE clubs
       SET status = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // A hashtag move points the club at its new tag row; the old row stays, so
  // the old hashtag remains reserved.
  get updateHashtagTagId() { return db.prepare(`
    UPDATE clubs
       SET hashtag_tag_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  get listOpen() { return db.prepare(`
    SELECT
      c.id          AS club_id,
      c.name,
      c.description,
      c.city,
      c.region,
      c.country,
      -- A club URL renders publicly only once it has been verified at data-prep
      -- time (external_url_validated_at stamped) and not quarantined. The same
      -- hide-until-verified rule governs the gallery_external_links public read.
      CASE WHEN c.external_url_validated_at IS NOT NULL
            AND c.external_url_quarantine_reason IS NULL
           THEN c.external_url ELSE NULL END AS external_url,
      c.status,
      t.tag_normalized,
      t.tag_display
    FROM clubs_open AS c
    INNER JOIN tags AS t
      ON t.id = c.hashtag_tag_id
    WHERE
      t.is_standard = 1
      AND t.standard_type = 'club'
      -- Fixture exclusion, both markers, so a fixture is never emitted to the
      -- public sitemap: the reserved 'club-test-' internal id (authoritative) and
      -- the reserved '#club_test_' tag namespace.
      AND c.id NOT LIKE 'club-test-%'
      AND t.tag_normalized NOT LIKE '#club\\_test\\_%' ESCAPE '\\'
    ORDER BY
      c.country COLLATE NOCASE ASC,
      CASE WHEN c.region IS NULL OR c.region = '' THEN 1 ELSE 0 END ASC,
      c.region  COLLATE NOCASE ASC,
      c.city    COLLATE NOCASE ASC,
      c.name    COLLATE NOCASE ASC
  `); },

  // Active clubs only, for the public directory (index + country pages).
  // Inactive clubs are reachable by direct link via getByTagNormalized but do
  // not appear in the listings.
  get listActive() { return db.prepare(`
    SELECT
      c.id          AS club_id,
      c.name,
      c.description,
      c.city,
      c.region,
      c.country,
      CASE WHEN c.external_url_validated_at IS NOT NULL
            AND c.external_url_quarantine_reason IS NULL
           THEN c.external_url ELSE NULL END AS external_url,
      c.status,
      t.tag_normalized,
      t.tag_display
    FROM clubs_active AS c
    INNER JOIN tags AS t
      ON t.id = c.hashtag_tag_id
    WHERE
      t.is_standard = 1
      AND t.standard_type = 'club'
      -- Test-fixture clubs are written into the real clubs table at runtime (the
      -- persona seed). They must never reach the public directory. Both markers
      -- are excluded: the reserved 'club-test-' internal id is the authoritative
      -- fixture identity (a persona club can carry an ordinary public tag, which a
      -- tag-only guard missed), and the reserved '#club_test_' tag namespace is the
      -- second independent marker. The detail lookup (getByTagNormalized) does NOT
      -- apply these, so a fixture's page stays reachable by direct link.
      AND c.id NOT LIKE 'club-test-%'
      AND t.tag_normalized NOT LIKE '#club\\_test\\_%' ESCAPE '\\'
    ORDER BY
      c.country COLLATE NOCASE ASC,
      CASE WHEN c.region IS NULL OR c.region = '' THEN 1 ELSE 0 END ASC,
      c.region  COLLATE NOCASE ASC,
      c.city    COLLATE NOCASE ASC,
      c.name    COLLATE NOCASE ASC
  `); },

  // Per-country member count for the clubs world map: living members who hold a
  // current membership of a club in that country, each counted once however many
  // of its clubs they joined. Imported roster names are never counted, because
  // the old site's lists are unreliable and most are unconfirmed. A restriction
  // or suspension does not end a membership, so it changes nothing here. The
  // number stands beside the country's club total, so it covers the same clubs:
  // the active, non-fixture ones listActive above returns.
  //
  // A country with none is absent; callers merge by country name.
  get listAffiliationCountsByCountry() { return db.prepare(`
    SELECT c.country AS country, COUNT(DISTINCT m.id) AS member_count
    FROM member_club_affiliations AS mca
    INNER JOIN clubs_active AS c
      ON c.id = mca.club_id
    INNER JOIN tags AS t
      ON t.id = c.hashtag_tag_id
    INNER JOIN members_onboarded AS m
      ON m.id = mca.member_id
    WHERE
      mca.is_current = 1
      AND m.is_deceased = 0
      AND c.country IS NOT NULL AND c.country != ''
      AND t.is_standard = 1
      AND t.standard_type = 'club'
      AND c.id NOT LIKE 'club-test-%'
      AND t.tag_normalized NOT LIKE '#club\\_test\\_%' ESCAPE '\\'
    GROUP BY c.country
  `); },

  get getByTagNormalized() { return db.prepare(`
    SELECT
      c.id          AS club_id,
      c.name,
      c.description,
      c.city,
      c.region,
      c.country,
      CASE WHEN c.external_url_validated_at IS NOT NULL
            AND c.external_url_quarantine_reason IS NULL
           THEN c.external_url ELSE NULL END AS external_url,
      c.status,
      c.kick_days,
      c.kick_time,
      c.kick_place,
      c.time_zone,
      t.tag_normalized,
      t.tag_display
    FROM clubs_open AS c
    INNER JOIN tags AS t
      ON t.id = c.hashtag_tag_id
    WHERE
      t.tag_normalized = ?
      AND t.is_standard = 1
      AND t.standard_type = 'club'
  `); },

  // Every old name on a club's roster, whatever role the old records give it;
  // the service marks each unconfirmed. A 'pending' row leaves the roster when
  // its member confirms or declines it in onboarding, or when an admin
  // de-lists club residue (which transitions it to 'former_only'). A row
  // held by a member who has died or deleted their account is left out; one
  // nobody holds stays, with member_slug and the other member columns NULL. A
  // member who turned off member search is shown like any other: that choice
  // governs search alone.
  get listMembersByClubId() { return db.prepare(`
    SELECT
      lpca.historical_person_id AS person_id,
      CASE WHEN hp.person_id IS NOT NULL AND ${historyPageSql('hp')} THEN 1 ELSE 0 END AS person_has_page,
      COALESCE(hp.person_name, lpca.display_name) AS person_name,
      lpca.resolution_status AS resolution_status,
      -- Lets the service drop this row beside the member's live one.
      ${rosterMemberIdSql('lpca')} AS member_id,
      ms.slug AS member_slug,
      ms.gender AS member_gender,
      ms.show_gender AS member_show_gender,
      ms.city AS member_city,
      ms.country AS member_country,
      ms.is_hof AS member_is_hof,
      ms.is_bap AS member_is_bap,
      ms.is_board AS member_is_board,
      mtc.tier_status AS member_tier_status,
      mapc.is_active_player AS member_is_active_player
    FROM legacy_person_club_affiliations AS lpca
    INNER JOIN legacy_club_candidates AS lcc
      ON lcc.id = lpca.legacy_club_candidate_id
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = lpca.historical_person_id
    LEFT JOIN members_onboarded AS ms
      ON ms.id = ${rosterMemberIdSql('lpca')}
      AND ms.is_deceased = 0
      AND ms.personal_data_purged_at IS NULL
    LEFT JOIN member_tier_current AS mtc
      ON mtc.member_id = ms.id
    LEFT JOIN member_active_player_current AS mapc
      ON mapc.member_id = ms.id
    WHERE
      lcc.mapped_club_id = ?
      AND lpca.resolution_status IN ('confirmed_current', 'promoted', 'pending')
      AND ${rosterHolderPresentSql('lpca')}
    ORDER BY person_name ASC
  `); },

  // Members who joined this club on the platform, which the legacy query above
  // can never see: it reads the imported roster, and every live path
  // (joinClub, createClub, claimLeadership, the wizard confirm, the admin
  // assign) writes member_club_affiliations instead. A club created here has no
  // legacy candidate at all, so without this its roster could only ever be
  // empty. An erased member keeps their name but loses the profile link and the
  // decorations; one who turned off member search is shown like any other,
  // because that choice governs search alone.
  get listLiveMembersByClubId() { return db.prepare(`
    SELECT
      m.historical_person_id AS person_id,
      -- The linked member is itself what gives the record a page.
      CASE WHEN m.historical_person_id IS NOT NULL THEN 1 ELSE 0 END AS person_has_page,
      m.id                   AS member_id,
      m.display_name         AS person_name,
      ms.slug AS member_slug,
      ms.gender AS member_gender,
      ms.show_gender AS member_show_gender,
      ms.city AS member_city,
      ms.country AS member_country,
      ms.is_hof AS member_is_hof,
      ms.is_bap AS member_is_bap,
      ms.is_board AS member_is_board,
      mtc.tier_status AS member_tier_status,
      mapc.is_active_player AS member_is_active_player
    FROM member_club_affiliations AS mca
    INNER JOIN members_onboarded AS m
      ON m.id = mca.member_id
    LEFT JOIN members_onboarded AS ms
      ON ms.id = m.id
      AND ms.personal_data_purged_at IS NULL
    LEFT JOIN member_tier_current AS mtc
      ON mtc.member_id = m.id
    LEFT JOIN member_active_player_current AS mapc
      ON mapc.member_id = m.id
    WHERE
      mca.club_id = ?
      AND mca.is_current = 1
      -- A member the platform has recorded as deceased leaves the roster, which
      -- the deceased story requires. The affiliation row itself stays, so their
      -- club history remains part of the archive the same story preserves; this
      -- removes them from the club as it stands today, not from its record.
      AND m.is_deceased = 0
    ORDER BY person_name ASC
  `); },

  // Bulk member-count query for the country page vitality signals + the
  // detail page club snapshot. Returns one row per (club_id, member_count).
  // Counts living members who hold a current membership of the club, by the same
  // rule as the per-country count above. The auth-gated roster also lists
  // imported names, so it can be longer than this count.
  // Clubs with no such member are simply absent; the service treats absence as
  // count = 0.
  get listMemberCountsForAllClubs() { return db.prepare(`
    SELECT mca.club_id AS club_id, COUNT(DISTINCT m.id) AS member_count
    FROM member_club_affiliations AS mca
    INNER JOIN members_onboarded AS m
      ON m.id = mca.member_id
    WHERE
      mca.is_current = 1
      AND m.is_deceased = 0
    GROUP BY mca.club_id
  `); },

  // The clubs carried over from the old site that nobody has ever joined here,
  // each still only a candidate. A past membership counts, so the club does not
  // go back to being unjoined when its first member leaves. A co-leader is
  // always a member. Two old records can map to one club.
  get listCarriedOverNeverJoined() { return db.prepare(`
    SELECT c.id AS club_id
    FROM clubs_active AS c
    WHERE EXISTS (SELECT 1 FROM legacy_club_candidates AS lcc WHERE lcc.mapped_club_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM member_club_affiliations AS mca WHERE mca.club_id = c.id)
  `); },

};

// ---------------------------------------------------------------------------
// legacyClubCandidates -- candidate-row reads scoped to the wizard's
// affiliation-confirm path. Public reads for legacy_club_candidates live
// in the `clubs` group above.
// ---------------------------------------------------------------------------

export interface LegacyClubCandidateRow {
  id: string;
  legacy_club_key: string;
  display_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  description: string | null;
  external_url: string | null;
  classification: 'pre_populate' | 'onboarding_visible' | 'dormant' | 'junk';
  mapped_club_id: string | null;
  lifecycle_state: string | null;
}

// How many old names on a candidate nobody has confirmed or turned down: what the
// cleanup queue counts for a listed club's residue, read for a record that has no
// club yet.
const UNCONFIRMED_NAMES_SQL = `(SELECT COUNT(*) FROM legacy_person_club_affiliations AS lpca
              WHERE lpca.legacy_club_candidate_id = legacy_club_candidates.id
                AND lpca.resolution_status = 'pending')`;

export const legacyClubCandidates = {
  get findById() { return db.prepare(`
    SELECT id, legacy_club_key, display_name, city, region, country,
           description, external_url, classification, mapped_club_id,
           lifecycle_state
      FROM legacy_club_candidates
     WHERE id = ?
  `); },

  // Candidates an admin can promote to a live clubs row. Junk is never
  // promotable; pre_populate rows are stamped by the pipeline at cutover,
  // so an unmapped candidate here is exactly the onboarding_visible /
  // dormant residue the cleanup queue offers a promote action for. A
  // non-NULL lifecycle_state is a terminal admin decision, so those rows
  // leave the queue for good.
  get listPromotableForQueue() { return db.prepare(`
    SELECT id, display_name, city, region, country, classification, created_at,
           ${UNCONFIRMED_NAMES_SQL} AS pending_count
      FROM legacy_club_candidates
     WHERE classification IN ('onboarding_visible', 'dormant')
       AND mapped_club_id IS NULL
       AND lifecycle_state IS NULL
     ORDER BY country COLLATE NOCASE ASC, display_name COLLATE NOCASE ASC
  `); },

  // Records a promotion. The mapped_club_id IS NULL guard makes the loser
  // of a concurrent promotion a zero-row no-op instead of an overwrite.
  get setMappedClubId() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET mapped_club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND mapped_club_id IS NULL
  `); },

  // The events an old record hosted become the events of the club it joined.
  get linkHostedEvents() { return db.prepare(`
    UPDATE events
       SET host_club_id = ?, host_legacy_club_candidate_id = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE host_legacy_club_candidate_id = ?
    RETURNING id
  `); },

  // Stamps the admin's own decision that this club is real, run in the same
  // transaction as the promotion it records. The IS NULL guard keeps the first
  // admin's moment rather than the latest writer's.
  get setAdminPromotedAt() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET admin_promoted_at = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND admin_promoted_at IS NULL
  `); },

  // Junk-flagged candidates awaiting an admin verdict (confirm junk or
  // return to dormant for further evaluation). A confirmed row leaves the
  // queue via its lifecycle_state, never by deletion.
  get listJunkForQueue() { return db.prepare(`
    SELECT id, display_name, city, region, country, created_at,
           ${UNCONFIRMED_NAMES_SQL} AS pending_count
      FROM legacy_club_candidates
     WHERE classification = 'junk'
       AND mapped_club_id IS NULL
       AND lifecycle_state IS NULL
     ORDER BY country COLLATE NOCASE ASC, display_name COLLATE NOCASE ASC
  `); },

  // Candidate cleanup writes. Every guard re-checks the state the action
  // assumes, so a concurrent admin's earlier action turns this into a
  // zero-row no-op instead of a double transition.
  get demoteToDormant() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET classification = 'dormant', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND classification = 'onboarding_visible'
       AND mapped_club_id IS NULL AND lifecycle_state IS NULL
  `); },

  get junkToDormant() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET classification = 'dormant', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND classification = 'junk' AND lifecycle_state IS NULL
  `); },

  get archiveCandidate() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET lifecycle_state = 'archived', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND classification IN ('onboarding_visible', 'dormant')
       AND mapped_club_id IS NULL AND lifecycle_state IS NULL
  `); },

  get confirmJunkCandidate() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET lifecycle_state = 'junk_confirmed', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND classification = 'junk' AND lifecycle_state IS NULL
  `); },

  // Duplicate check: same-country candidates a club could be duplicating.
  // Junk-classified rows never surface, nor do archived or
  // junk-confirmed ones, because retiring a candidate frees its name; mapped
  // candidates are already live clubs, which the clubs-table check covers.
  get listDuplicateCheckCandidatesByCountry() { return db.prepare(`
    SELECT id, display_name, city, region, country
      FROM legacy_club_candidates
     WHERE country = ? COLLATE NOCASE
       AND classification IN ('onboarding_visible', 'dormant')
       AND mapped_club_id IS NULL
       AND lifecycle_state IS NULL
  `); },

  // Every old record a member could still confirm, for pairing the ones that
  // share a name.
  get listOpenForDuplicateCheck() { return db.prepare(`
    SELECT id, display_name, city, region, country
      FROM legacy_club_candidates
     WHERE country IS NOT NULL
       AND classification IN ('onboarding_visible', 'dormant')
       AND mapped_club_id IS NULL
       AND lifecycle_state IS NULL
  `); },

  // The administrator's search for a record to combine, by name or city.
  // Params: the text as typed, twice (name, city); limit.
  get searchOpenRecords() { return db.prepare(`
    SELECT id, display_name, city, region, country,
           MAX(name_match(display_name, ?), name_match(city, ?)) AS match_rank
      FROM legacy_club_candidates
     WHERE classification IN ('onboarding_visible', 'dormant')
       AND mapped_club_id IS NULL
       AND lifecycle_state IS NULL
       AND match_rank > 0
     ORDER BY match_rank = 1, display_name COLLATE NOCASE, id
     LIMIT ?
  `); },

  get findByMappedClubId() { return db.prepare(`
    SELECT classification
      FROM legacy_club_candidates
     WHERE mapped_club_id = ?
     LIMIT 1
  `); },

};

// ---------------------------------------------------------------------------
// legacyPersonClubAffiliations -- pending-affiliation reads + status
// transitions invoked by the wizard's club_affiliations membership path.
// Schema CHECK (lpca lines 3401-3404) enforces that 'confirmed_current'
// requires resolved_club_id IS NOT NULL; setResolutionStatusConfirmed stamps
// both atomically.
// ---------------------------------------------------------------------------

export interface LegacyPersonClubAffiliationRow {
  id: string;
  historical_person_id: string | null;
  legacy_member_id: string | null;
  legacy_club_candidate_id: string;
  inferred_role: 'member' | 'contact' | 'leader' | 'co-leader';
  confidence_score: number | null;
  resolution_status:
    | 'pending' | 'confirmed_current' | 'former_only' | 'not_mine'
    | 'needs_review' | 'promoted' | 'rejected' | 'superseded';
  resolved_club_id: string | null;
  display_name: string | null;
}

export interface WizardMembershipCardRow {
  candidate_id: string;
  affiliation_id: string;
  club_id: string | null;
  club_name: string;
  // Nullable on both sides of the COALESCE: an unmapped candidate has no clubs
  // row to fall back to, and the candidate's own city and country are optional
  // because the mirror did not always record them.
  club_city: string | null;
  club_region: string | null;
  club_country: string | null;
  confidence_score: number | null;
  inferred_role: 'member' | 'contact' | 'leader' | 'co-leader';
  club_description: string | null;
  club_external_url: string | null;
}

export const legacyPersonClubAffiliations = {
  get findById() { return db.prepare(`
    SELECT id, historical_person_id, legacy_member_id, legacy_club_candidate_id,
           inferred_role, confidence_score, resolution_status, resolved_club_id,
           display_name
      FROM legacy_person_club_affiliations
     WHERE id = ?
  `); },

  // Pending affiliations for a member's identity anchors, joined to the
  // candidate row to surface club metadata for the wizard card. A member's
  // claimed identity is the pair (legacy_member_id, historical_person_id) and
  // an affiliation row may be anchored on either, so the filter matches a row
  // when EITHER anchor equals the member's own same-kind anchor; the explicit
  // NOT NULL guards keep a member's absent anchor from ever matching a row's
  // absent anchor. Candidates without a mapped_club_id surface from their own
  // candidate fields; a member confirmation promotes the candidate to a live
  // clubs row before the affiliation transition. The candidate's unvalidated
  // external_url is never surfaced (URL validation runs at promotion).
  // Junk-classified candidates never surface as wizard cards, mirroring the
  // promotion-path guard.
  // Params: legacyMemberId, legacyMemberId, historicalPersonId, historicalPersonId.
  get listPendingForMemberAnchors() { return db.prepare(`
    SELECT
      lcc.id              AS candidate_id,
      lpca.id             AS affiliation_id,
      lcc.mapped_club_id  AS club_id,
      COALESCE(c.name, lcc.display_name)       AS club_name,
      COALESCE(c.city, lcc.city)               AS club_city,
      COALESCE(c.region, lcc.region)           AS club_region,
      COALESCE(c.country, lcc.country)         AS club_country,
      lpca.confidence_score AS confidence_score,
      lpca.inferred_role  AS inferred_role,
      COALESCE(c.description, lcc.description) AS club_description,
      c.external_url      AS club_external_url
      FROM legacy_person_club_affiliations AS lpca
      INNER JOIN legacy_club_candidates AS lcc
         ON lcc.id = lpca.legacy_club_candidate_id
      LEFT JOIN clubs AS c
         ON c.id = lcc.mapped_club_id
     WHERE ((? IS NOT NULL AND lpca.legacy_member_id = ?)
         OR (? IS NOT NULL AND lpca.historical_person_id = ?))
       AND lpca.resolution_status = 'pending'
       AND lcc.classification != 'junk'
       AND lcc.lifecycle_state IS NULL
     ORDER BY COALESCE(c.city, lcc.city) COLLATE NOCASE ASC,
              COALESCE(c.name, lcc.display_name) COLLATE NOCASE ASC
  `); },

  // Any-status count of suggestions the wizard could ever have asked about:
  // distinguishes a member whose membership cards were all resolved (wrap-up
  // guidance renders) from one who never had any. Anchored the same way as
  // listPendingForMemberAnchors (either identity anchor matches, with NOT NULL
  // guards) so the material check can never disagree with what renders.
  // Junk-candidate rows never surface as cards, so they do not count as
  // material.
  // Params: legacyMemberId, legacyMemberId, historicalPersonId, historicalPersonId.
  get countByMemberAnchors() { return db.prepare(`
    SELECT COUNT(*) AS c
      FROM legacy_person_club_affiliations AS lpca
      INNER JOIN legacy_club_candidates AS lcc
         ON lcc.id = lpca.legacy_club_candidate_id
     WHERE ((? IS NOT NULL AND lpca.legacy_member_id = ?)
         OR (? IS NOT NULL AND lpca.historical_person_id = ?))
       AND lcc.classification != 'junk'
       AND lcc.lifecycle_state IS NULL
  `); },

  // Pending -> superseded for a member's membership suggestions about one
  // club, keyed by either identity anchor. A confirmed leadership claim
  // already writes the affiliation and collects the club's activity signal,
  // so a still-open membership card for the same club would ask the member
  // about that club a second time; superseding it closes the duplicate
  // question while preserving the row as history. A declined leadership
  // claim runs no supersede, so the membership question then surfaces
  // normally. resolved_club_id is stamped so the superseding club is
  // readable off the row.
  // Params: clubId, updatedBy, legacyMemberId x2, historicalPersonId x2, clubId.
  get supersedePendingForClubAndAnchors() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'superseded',
           resolved_club_id  = ?,
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE resolution_status = 'pending'
       AND ((? IS NOT NULL AND legacy_member_id = ?)
         OR (? IS NOT NULL AND historical_person_id = ?))
       AND legacy_club_candidate_id IN (
         SELECT id FROM legacy_club_candidates WHERE mapped_club_id = ?
       )
  `); },

  // The same close as above for a leadership claim at the current-club
  // cap: the claim lands no current membership, so the member's open
  // membership suggestions about the club are kept as former membership, the
  // record a membership Yes at the cap leaves.
  // Params: clubId, updatedBy, legacyMemberId x2, historicalPersonId x2, clubId.
  get formerOnlyPendingForClubAndAnchors() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'former_only',
           resolved_club_id  = ?,
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE resolution_status = 'pending'
       AND ((? IS NOT NULL AND legacy_member_id = ?)
         OR (? IS NOT NULL AND historical_person_id = ?))
       AND legacy_club_candidate_id IN (
         SELECT id FROM legacy_club_candidates WHERE mapped_club_id = ?
       )
  `); },

  // The erased member's roster rows become former membership. The erasure lets
  // go of the links that were hiding them, so without this they would be listed
  // in their old clubs again as people nobody holds. A Yes still waiting on an
  // administrator goes too, or settling the old record would list them. A row a
  // living member's record or old account also names is that member's, and stays.
  // Params: updatedAt, updatedBy, legacyMemberId x2, historicalPersonId x2.
  get retireRosterRowsForErasedAnchors() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'former_only',
           updated_at        = ?,
           updated_by        = ?,
           version           = version + 1
     WHERE resolution_status IN ('confirmed_current', 'promoted', 'pending', 'needs_review')
       AND ((? IS NOT NULL AND legacy_member_id = ?)
         OR (? IS NOT NULL AND historical_person_id = ?))
       AND NOT EXISTS (
         SELECT 1 FROM members AS m
          WHERE m.deleted_at IS NULL AND m.is_deceased = 0
            AND (m.historical_person_id = legacy_person_club_affiliations.historical_person_id
              OR m.legacy_member_id = legacy_person_club_affiliations.legacy_member_id)
       )
  `); },

  // Pending -> rejected transition for the 'decline' wizard branch. Guarded
  // by status='pending' so a concurrent transition (admin override, replay)
  // is a no-op rather than an overwrite.
  get setResolutionStatusRejected() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'rejected',
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE id                = ?
       AND resolution_status = 'pending'
  `); },

  // Pending -> confirmed_current transition for the 'confirm' / 'correct'
  // wizard branch. Stamps resolved_club_id in the same UPDATE so the schema
  // CHECK constraint (confirmed_current requires resolved_club_id) holds at
  // all times. Guarded by status='pending'.
  get setResolutionStatusConfirmed() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'confirmed_current',
           resolved_club_id  = ?,
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE id                = ?
       AND resolution_status = 'pending'
  `); },

  // Pending -> needs_review for a Yes about a record no club can be made from
  // until an administrator says which club it is.
  get setResolutionStatusNeedsReview() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'needs_review',
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE id                = ?
       AND resolution_status = 'pending'
  `); },

  // The Yes answers waiting on one record, each with the current member who holds
  // the identity the row is anchored on, and their name; both null when nobody
  // holds it any more, or its holder has died or deleted their account. A
  // restricted member is still a member.
  get listAwaitingReviewByCandidate() { return db.prepare(`
    SELECT lpca.id AS affiliation_id, holder.id AS member_id, holder.display_name
      FROM legacy_person_club_affiliations AS lpca
      LEFT JOIN members_onboarded AS holder
        ON holder.id =
           (SELECT m.id
              FROM members_onboarded AS m
             WHERE m.is_deceased = 0
               AND ((lpca.legacy_member_id IS NOT NULL AND m.legacy_member_id = lpca.legacy_member_id)
                 OR (lpca.historical_person_id IS NOT NULL AND m.historical_person_id = lpca.historical_person_id))
             ORDER BY m.id
             LIMIT 1)
     WHERE lpca.legacy_club_candidate_id = ?
       AND lpca.resolution_status = 'needs_review'
     ORDER BY lpca.id
  `); },

  get reopenAfterReview() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'pending',
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE id                = ?
       AND resolution_status = 'needs_review'
  `); },

  // Whether a Yes of this person's is waiting on an administrator.
  // Params: legacyMemberId, legacyMemberId, historicalPersonId, historicalPersonId.
  get countAwaitingReviewForAnchors() { return db.prepare(`
    SELECT COUNT(*) AS c
      FROM legacy_person_club_affiliations
     WHERE resolution_status = 'needs_review'
       AND ((? IS NOT NULL AND legacy_member_id = ?)
         OR (? IS NOT NULL AND historical_person_id = ?))
  `); },

  // Per-club summary of unconfirmed legacy residue: live clubs that still have
  // 'pending' affiliations. Returns the pending count and the oldest import
  // timestamp (MIN created_at) so the admin can see how long residue has sat
  // before de-listing it. Includes active clubs (the viability queue
  // deliberately never flags those); clubs with zero pending rows are absent.
  get listUnconfirmedResidueByClub() { return db.prepare(`
    SELECT
      lcc.mapped_club_id   AS club_id,
      c.name               AS club_name,
      c.city               AS club_city,
      c.region             AS club_region,
      c.country            AS club_country,
      c.status             AS club_status,
      COUNT(*)             AS pending_count,
      MIN(lpca.created_at) AS oldest_pending_at
    FROM legacy_person_club_affiliations AS lpca
    INNER JOIN legacy_club_candidates AS lcc
      ON lcc.id = lpca.legacy_club_candidate_id
    INNER JOIN clubs AS c
      ON c.id = lcc.mapped_club_id
    WHERE lpca.resolution_status = 'pending'
      AND lcc.mapped_club_id IS NOT NULL
    GROUP BY lcc.mapped_club_id, c.name, c.city, c.region, c.country, c.status
    ORDER BY oldest_pending_at ASC
  `); },

  // Candidate promotion carry-forward: when a candidate becomes a live club,
  // its imported 'pending' affiliations transition to 'promoted' with the new
  // club id stamped, so they render on the club roster without each member
  // walking the wizard. Guarded by resolution_status='pending' so rows a
  // member already resolved (confirmed, rejected, former-only) keep their
  // member-given answer.
  get setAllPromotedByCandidate() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'promoted',
           resolved_club_id  = ?,
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE legacy_club_candidate_id = ?
       AND resolution_status = 'pending'
  `); },

  // Promotion triggered by a member confirming their own affiliation card:
  // every other pending suggestion on the candidate carries forward to
  // 'promoted', while the confirming member's own row stays 'pending' so the
  // confirm transition that follows records the member's answer.
  get setAllPromotedByCandidateExcept() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'promoted',
           resolved_club_id  = ?,
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE legacy_club_candidate_id = ?
       AND resolution_status = 'pending'
       AND id != ?
  `); },

  // A Yes recorded as former membership rather than a current one: the member
  // already holds three current clubs, or says the club is not active anymore.
  // The club id is null where the old record has no live club. Preserves the historical fact, resolves the card, and never blocks
  // onboarding on a slot the member cannot free mid-wizard. Guarded by
  // status='pending' like the sibling transitions.
  get setResolutionStatusFormerOnly() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'former_only',
           resolved_club_id  = ?,
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE id                = ?
       AND resolution_status = 'pending'
  `); },

  // Admin de-list: terminalize a live club's unconfirmed residue. Flips every
  // 'pending' affiliation mapped to the club to 'former_only' (preserves the
  // historical fact while dropping the row from the current-roster filter).
  // Guarded by resolution_status='pending' so confirmed/declined rows are
  // never touched and the action is safe to re-run. Stamps updated_by /
  // updated_at / version per affected row, and returns the id of each, so the
  // audit entry can name what a mistaken de-listing would have to put back.
  get delistResidueByClub() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'former_only',
           updated_at        = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by        = ?,
           version           = version + 1
     WHERE resolution_status = 'pending'
       AND legacy_club_candidate_id IN (
         SELECT id FROM legacy_club_candidates WHERE mapped_club_id = ?
       )
    RETURNING id
  `); },

  // A member whose membership of a club ends, by leaving or by an
  // administrator's removal, has every imported row the club's roster would
  // show as theirs retired: 'former_only' keeps the historical fact that they
  // were in the club and drops them from the roster. The rows are found by the
  // roster's own rules (the club its candidate maps to, the statuses it lists,
  // and the member it resolves a name to), so nothing it shows can be missed.
  // A row awaiting an administrator's decision is not on the roster and stays.
  get retireRosterRowsForMemberAtClub() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'former_only',
           updated_at        = ?,
           updated_by        = ?,
           version           = version + 1
     WHERE ${ROSTER_ROWS_FOR_MEMBER_AT_CLUB_SQL}
  `); },

  // The rows the retirement above is about to change, each with the status it
  // loses, so the audit entry can say what a mistaken departure would have to
  // put back. Read it first, in the same transaction.
  get listRosterRowsForMemberAtClub() { return db.prepare(`
    SELECT id, resolution_status AS status_before
      FROM legacy_person_club_affiliations
     WHERE ${ROSTER_ROWS_FOR_MEMBER_AT_CLUB_SQL}
     ORDER BY id
  `); },
};

// ---------------------------------------------------------------------------
// clubBootstrapLeaders -- bootstrap leader status reads + transitions.
//
// Owned by MemberOnboardingService + ClubService. The 'rejected' and
// 'claimed' transitions fire from the wizard's club_affiliations branch.
// ---------------------------------------------------------------------------

export interface ClubBootstrapLeaderRow {
  id: string;
  club_id: string;
  legacy_member_id: string;
  role: 'leader' | 'co-leader';
  status: 'provisional' | 'claimed' | 'superseded' | 'rejected';
  imported_member_id: string | null;
  claimed_member_id: string | null;
  confidence_score: number | null;
  notes: string | null;
}

export interface WizardLeadershipCardRow {
  candidate_id: string;
  club_id: string;
  club_name: string;
  club_city: string | null;
  club_country: string | null;
  role: 'leader' | 'co-leader';
  club_description: string | null;
  club_external_url: string | null;
}

export const clubBootstrapLeaders = {
  get findById() { return db.prepare(`
    SELECT id, club_id, legacy_member_id, role, status,
           imported_member_id, claimed_member_id, confidence_score, notes
    FROM club_bootstrap_leaders
    WHERE id = ?
  `); },

  // Set status='rejected'. Used by the wizard's 'decline' branch.
  // Does not write claimed_member_id; the row remains eligible for other
  // activation paths (member-acceptance, admin appointment).
  get setStatusRejected() { return db.prepare(`
    UPDATE club_bootstrap_leaders
       SET status      = 'rejected',
           updated_at  = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by  = ?,
           version     = version + 1
     WHERE id = ?
       AND status = 'provisional'
  `); },

  // Set status='claimed', stamp claimed_member_id and claim_confirmed_at.
  // Used by the wizard's 'strong + confirm' branch.
  get setStatusClaimed() { return db.prepare(`
    UPDATE club_bootstrap_leaders
       SET status              = 'claimed',
           claimed_member_id   = ?,
           claim_confirmed_at  = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_at          = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           updated_by          = ?,
           version             = version + 1
     WHERE id = ?
       AND status = 'provisional'
  `); },

  // Close the erased member's unclaimed leaderships. The erasure lets go of the
  // old account that was hiding them, so without this they would be named as
  // leaders again. One whose competition record a living member holds is that
  // member's, and stays; no other member can hold the old account itself.
  // Params: updatedAt, updatedBy, legacyMemberId.
  get supersedeProvisionalForErasedAccount() { return db.prepare(`
    UPDATE club_bootstrap_leaders
       SET status      = 'superseded',
           updated_at  = ?,
           updated_by  = ?,
           version     = version + 1
     WHERE legacy_member_id = ?
       AND status = 'provisional'
       AND NOT EXISTS (
         SELECT 1 FROM members AS m
           JOIN historical_persons AS hp ON hp.person_id = m.historical_person_id
          WHERE hp.legacy_member_id = club_bootstrap_leaders.legacy_member_id
            AND m.deleted_at IS NULL AND m.is_deceased = 0
       )
  `); },

  // Provisional leadership candidates for a legacy member, joined to the
  // club to surface club metadata for the wizard card. Only 'provisional'
  // rows surface; claimed/rejected/superseded are filtered, and so is an
  // archived club, because archiving is final and its leadership is never
  // offered. Sorted by club name to align with the membership-card ordering.
  get listProvisionalForLegacyMember() { return db.prepare(`
    SELECT
      cbl.id    AS candidate_id,
      cbl.club_id,
      c.name          AS club_name,
      c.city          AS club_city,
      c.country       AS club_country,
      cbl.role,
      c.description   AS club_description,
      c.external_url  AS club_external_url
      FROM club_bootstrap_leaders AS cbl
      INNER JOIN clubs_open AS c
         ON c.id = cbl.club_id
     WHERE cbl.legacy_member_id = ?
       AND cbl.status           = 'provisional'
     ORDER BY c.name COLLATE NOCASE ASC
  `); },

  // Any-status count: distinguishes a member whose leadership suggestions
  // were all resolved (wrap-up guidance renders) from one who never had any.
  // A still-provisional row on an archived club was never shown as a card, so
  // it is no suggestion the member had.
  get countByLegacyMember() { return db.prepare(`
    SELECT COUNT(*) AS c
      FROM club_bootstrap_leaders cbl
      JOIN clubs_all c ON c.id = cbl.club_id
     WHERE cbl.legacy_member_id = ?
       AND NOT (cbl.status = 'provisional' AND c.status = 'archived')
  `); },
};

// ---------------------------------------------------------------------------
// clubBootstrapLeaderSignals -- per-signal evidence reads for the wizard
// classification path. Pre-computed by the legacy_data pipeline (script 05).
// ---------------------------------------------------------------------------

export interface ClubBootstrapLeaderSignalRow {
  signal_type: string;
  is_present: 0 | 1;
  signal_payload_json: string;
  source: string;
}

export const clubBootstrapLeaderSignals = {
  get listByBootstrapLeaderId() { return db.prepare(`
    SELECT signal_type, is_present, signal_payload_json, source
      FROM club_bootstrap_leader_signals
     WHERE bootstrap_leader_id = ?
  `); },
};

// ---------------------------------------------------------------------------
// clubLeaders + memberClubAffiliations -- writes invoked by
// ClubService.claimLeadership and ClubService.confirmAffiliation. Schema
// uniques enforce:
//   - club_leaders ux_club_leaders (a member appears at most once per club)
//     Three-club co-lead cap: service-enforced (count-before-insert, max 3)
//   - member_club_affiliations UNIQUE(member_id, club_id),
//     ux_member_club_affiliations_one_primary (at most one primary)
//     Three-current-club cap: service-enforced (count-before-insert, max 3)
// SqliteError SQLITE_CONSTRAINT_UNIQUE on either is the conflict signal.
// ---------------------------------------------------------------------------

// The club fields a co-leader edits directly. There is no suggestion or review
// queue behind these: a co-leader is an authoritative editor of their own club,
// and every other member reports an inaccuracy to them out of band.
export const clubContent = {
  get findClubContentForEdit() { return db.prepare(`
    SELECT id, name, description, city, region, country, external_url,
           external_url_validated_at, external_url_quarantine_reason,
           kick_days, kick_time, kick_place, time_zone
    FROM clubs WHERE id = ?
  `); },

  // The whole leader-editable field set in one write, so one edit is one
  // version bump whatever it touched. The service passes the current value
  // back for any field the submission left alone.
  get updateClubProfile() { return db.prepare(`
    UPDATE clubs SET name = ?, description = ?, city = ?, region = ?, country = ?,
        kick_days = ?, kick_time = ?, kick_place = ?, time_zone = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // URL must already be validated + normalized by externalUrlValidator at
  // the service boundary; this statement does no validation of its own. An
  // address that has just passed replaces the withheld one, so the reason for
  // withholding goes with it.
  get updateClubExternalUrl() { return db.prepare(`
    UPDATE clubs SET external_url = ?, external_url_validated_at = ?,
        external_url_quarantine_reason = NULL,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // The club's cover photo pointer as stored, whether or not it is honoured.
  get findCoverMediaId() { return db.prepare(`
    SELECT cover_media_id FROM clubs WHERE id = ?
  `); },

  // Points the club at a cover photo, or clears it with NULL.
  get setCoverMedia() { return db.prepare(`
    UPDATE clubs SET cover_media_id = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },
};

export const clubLeaders = {
  get insertClubLeader() { return db.prepare(`
    INSERT INTO club_leaders (
      id, created_at, created_by, updated_at, updated_by, version,
      club_id, member_id, role, added_at
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?, ?, ?)
  `); },

  // Total co-leader headcount for a club. Used by the volunteer/claim paths to
  // enforce the application-level 5-max cap.
  get countByClubId() { return db.prepare(`
    SELECT COUNT(*) AS c FROM club_leaders_current WHERE club_id = ?
  `); },

  // Does this member co-lead any club? A co-leader agreed to show their contact
  // email to members, so this gates hiding it while the role is held.
  get memberCoLeadsAnyClub() { return db.prepare(`
    SELECT 1 AS x FROM club_leaders WHERE member_id = ? LIMIT 1
  `); },

  // How many clubs this member co-leads. A member co-leads at most three, and
  // every path that adds a co-leadership counts against that cap first.
  get countClubsLedByMember() { return db.prepare(`
    SELECT COUNT(*) AS c FROM club_leaders WHERE member_id = ?
  `); },

  // Admin leadership remediation lookups.
  get findClubForAdminLeadership() { return db.prepare(`
    SELECT id, name, status FROM clubs WHERE id = ?
  `); },

  // Every leadership row, a departed co-leader's included, with what became of
  // the account, since the row outlives it.
  get listLeadersWithNames() { return db.prepare(`
    SELECT l.member_id, l.role, l.added_at, m.display_name, m.slug, m.is_deceased, m.deleted_at
    FROM club_leaders l
    JOIN members m ON m.id = l.member_id
    WHERE l.club_id = ? AND ${notPendingSql('m')}
    ORDER BY l.role, m.display_name
  `); },

  // Current (claimed/assigned) leadership for the public club page. Carries
  // login_email and the WhatsApp pair because leader contact is member-visible
  // by role: the page shows them to authenticated viewers only, and the
  // WhatsApp number additionally only where that co-leader opted in.
  get listCurrentLeadersForClubPage() { return db.prepare(`
    SELECT l.member_id, l.role, m.display_name, m.login_email,
           m.whatsapp, m.whatsapp_visible
    FROM club_leaders_current l
    JOIN members_active m ON m.id = l.member_id
    WHERE l.club_id = ?
    ORDER BY m.display_name COLLATE NOCASE
  `); },

  // Bulk variant of the per-club leader read, so the country page's club cards
  // name and count the same co-leaders as each club's own page.
  get listCurrentLeadersForAllClubs() { return db.prepare(`
    SELECT l.club_id, l.member_id, l.role, m.display_name
    FROM club_leaders_current l
    JOIN members_active m ON m.id = l.member_id
    ORDER BY m.display_name COLLATE NOCASE
  `); },

  // The members an administrator can choose as a co-leader, so a member recorded
  // as deceased is left out though their affiliation row stays.
  get listAffiliatedMembersForAdmin() { return db.prepare(`
    SELECT a.member_id, m.display_name, m.slug,
           EXISTS (SELECT 1 FROM club_leaders_current l WHERE l.club_id = a.club_id AND l.member_id = a.member_id) AS is_leader
    FROM member_club_affiliations a
    JOIN members_onboarded m ON m.id = a.member_id
    WHERE a.club_id = ? AND a.is_current = 1 AND m.is_deceased = 0
    ORDER BY m.display_name
  `); },

  // Current members of a club with contact email, for the admin "contact
  // members" action that invites them to volunteer to co-lead a leaderless club.
  get listCurrentMemberContactsForClub() { return db.prepare(`
    SELECT m.id, m.display_name, m.login_email
    FROM member_club_affiliations a
    JOIN members_onboarded m ON m.id = a.member_id
    WHERE a.club_id = ? AND a.is_current = 1
    ORDER BY m.display_name COLLATE NOCASE
  `); },

  // One member's leadership row with their name, whatever became of the account:
  // the row outlives it, and an administrator removing it must see whose it is.
  get findLeaderRow() { return db.prepare(`
    SELECT cl.id, cl.role, m.display_name
      FROM club_leaders AS cl
      INNER JOIN members AS m ON m.id = cl.member_id
     WHERE cl.club_id = ? AND cl.member_id = ?
  `); },

  get deleteLeaderRow() { return db.prepare(`
    DELETE FROM club_leaders WHERE club_id = ? AND member_id = ?
  `); },

  // Resolving leadership for a bootstrapped club supersedes its remaining
  // provisional candidates.
  get supersedeProvisionalForClub() { return db.prepare(`
    UPDATE club_bootstrap_leaders
    SET status = 'superseded', updated_at = ?, updated_by = ?, version = version + 1
    WHERE club_id = ? AND status = 'provisional'
  `); },

  // A member an administrator can appoint as co-leader. Excludes a member
  // recorded as deceased: appointing one puts a row in the leadership table that
  // the current-leadership view will not see, so the club stays on the
  // needs-leader list while that member's single co-leadership slot is occupied
  // by somebody who cannot act.
  // The member is the one the administrator chose in the member picker, by id
  // alone: a slug or profile address is never accepted in its place.
  get findAppointableMemberById() { return db.prepare(`
    SELECT id, display_name, slug, city, region, country FROM members_onboarded
    WHERE id = ? AND is_deceased = 0
  `); },

  get findCurrentAffiliation() { return db.prepare(`
    SELECT id, is_current FROM member_club_affiliations WHERE member_id = ? AND club_id = ?
  `); },

  // The primary flag is bound, not literal: a member holding a current
  // affiliation holds exactly one primary, so a member with no other club must
  // come out of this insert primary. The caller computes the flag.
  get insertAdminAffiliation() { return db.prepare(`
    INSERT INTO member_club_affiliations
      (id, created_at, created_by, updated_at, updated_by, member_id, club_id, is_current, is_primary, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'admin')
  `); },

  // Reactivation restores the primary flag for the same reason: ending an
  // affiliation clears it, so a rejoin must set it from the caller's count.
  get reactivateAffiliation() { return db.prepare(`
    UPDATE member_club_affiliations SET is_current = 1, is_primary = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  get endAffiliation() { return db.prepare(`
    UPDATE member_club_affiliations SET is_current = 0, is_primary = 0, updated_at = ?, updated_by = ?, version = version + 1
    WHERE member_id = ? AND club_id = ? AND is_current = 1
  `); },

  // Is this member already in this club's leadership (any role)? Idempotency probe.
  get memberInClubLeadership() { return db.prepare(`
    SELECT id, role FROM club_leaders WHERE club_id = ? AND member_id = ?
  `); },

  get removeByMemberAndClub() { return db.prepare(`
    DELETE FROM club_leaders WHERE member_id = ? AND club_id = ?
  `); },
};

export const memberClubAffiliations = {
  get insertAffiliation() { return db.prepare(`
    INSERT INTO member_club_affiliations (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, club_id, is_current, is_primary, source
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?, 1, ?, ?)
  `); },

  get countCurrentByMemberId() { return db.prepare(`
    SELECT COUNT(*) AS c
      FROM member_club_affiliations
     WHERE member_id = ? AND is_current = 1
  `); },

  get countCurrentByClubId() { return db.prepare(`
    SELECT COUNT(*) AS c
      FROM member_club_affiliations
     WHERE club_id = ? AND is_current = 1
  `); },

  // The member's current affiliation joined earliest, and whether any current
  // one is already primary: the club that becomes primary when the member's
  // primary club is left and others remain.
  get findPrimarySuccessor() { return db.prepare(`
    SELECT club_id,
           (SELECT MAX(is_primary) FROM member_club_affiliations
             WHERE member_id = ? AND is_current = 1) AS has_primary
      FROM member_club_affiliations
     WHERE member_id = ? AND is_current = 1
     ORDER BY created_at ASC, id ASC
     LIMIT 1
  `); },

  get listCurrentWithClubName() { return db.prepare(`
    SELECT mca.id, mca.club_id, c.name AS club_name,
           REPLACE(t.tag_normalized, '#', '') AS club_key,
           c.status AS club_status, mca.is_primary
      FROM member_club_affiliations AS mca
      INNER JOIN clubs AS c ON c.id = mca.club_id
      INNER JOIN tags AS t ON t.id = c.hashtag_tag_id
     WHERE mca.member_id = ? AND mca.is_current = 1
     ORDER BY mca.is_primary DESC
  `); },

  get deactivate() { return db.prepare(`
    UPDATE member_club_affiliations
       SET is_current = 0, is_primary = 0,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE member_id = ? AND club_id = ? AND is_current = 1
  `); },

  // The people a club has now. Archiving is refused while this is non-zero: a
  // club somebody still belongs to is not a club to retire, and an archive
  // would strand them on a club they cannot reach or leave. Somebody who has
  // died or deleted their account keeps their rows but is not counted, because
  // nothing would ever clear those rows and the club could never be archived.
  get countCurrentPeopleForClub() { return db.prepare(`
    SELECT ${currentMemberCountSql('c.id')} AS member_count,
           (SELECT COUNT(*) FROM club_leaders_current AS lc WHERE lc.club_id = c.id) AS leader_count
      FROM clubs AS c
     WHERE c.id = ?
  `); },

  // Rejoin after leave: the table-level UNIQUE(member_id, club_id) keeps
  // one row per pair for life, so a re-join reactivates the deactivated
  // row instead of inserting a new one.
  get reactivate() { return db.prepare(`
    UPDATE member_club_affiliations
       SET is_current = 1, is_primary = ?, source = 'member_self_service',
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE member_id = ? AND club_id = ? AND is_current = 0
  `); },

  // Sets one current affiliation primary. Making the other club primary runs
  // clearPrimary first, in the same transaction.
  get setPrimary() { return db.prepare(`
    UPDATE member_club_affiliations
       SET is_primary = 1, updated_at = ?, updated_by = ?, version = version + 1
     WHERE member_id = ? AND club_id = ? AND is_current = 1
  `); },

  // The swap runs as clear-then-set, never as one flip of both rows. SQLite
  // checks a partial unique index per row as an UPDATE walks the table, and
  // ux_member_club_affiliations_one_primary allows one primary per member, so a
  // single statement flipping both rows fails whenever the row it visits first
  // is the one being promoted: two rows hold is_primary = 1 mid-statement. The
  // caller runs both inside one transaction, so no moment with no primary is
  // ever observable.
  get clearPrimary() { return db.prepare(`
    UPDATE member_club_affiliations
       SET is_primary = 0, updated_at = ?, updated_by = ?, version = version + 1
     WHERE member_id = ? AND is_current = 1 AND is_primary = 1
  `); },

  get findCurrentByMemberAndClub() { return db.prepare(`
    SELECT id, is_primary, version
      FROM member_club_affiliations
     WHERE member_id = ? AND club_id = ? AND is_current = 1
  `); },

  // The member's row for this club whether current or not: a left
  // affiliation keeps its row, which is what a repeated leave is traced to.
  get findAnyByMemberAndClub() { return db.prepare(`
    SELECT id, is_current
      FROM member_club_affiliations
     WHERE member_id = ? AND club_id = ?
  `); },
};

export const memberLinks = {
  get listByMember() { return db.prepare(`
    SELECT id, label, url, validated_at, sort_order
      FROM member_links
     WHERE member_id = ?
     ORDER BY sort_order, created_at
  `); },

  get insert() { return db.prepare(`
    INSERT INTO member_links (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, label, url, validated_at, sort_order
    ) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'member',
              strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'member', 1,
              ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?)
  `); },

  get deleteAllForMember() { return db.prepare(`
    DELETE FROM member_links WHERE member_id = ?
  `); },
};

export const clubViabilitySignals = {
  get insertSignal() { return db.prepare(`
    INSERT INTO club_viability_signals (
      id, created_at, created_by,
      member_id, club_id, source_stage, activity_signal,
      source_entity_type, source_entity_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  // Counts feeding the viability verdict ladder. Signals are collected only
  // in the onboarding wizard, so the filter names the wizard stages
  // explicitly, and the schema admits only the two answers the wizard's
  // activity question offers. Counting is one vote per member: a member's
  // latest signal for the club wins, so duplicate rows from form re-posts or
  // changed answers never inflate the thresholds.
  get countWizardByClub() { return db.prepare(`
    WITH latest AS (
      SELECT member_id, activity_signal,
             ROW_NUMBER() OVER (
               PARTITION BY member_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM club_viability_signals
      WHERE club_id = ? AND source_stage IN ('stage1a_contact', 'stage1b_affiliated')
    )
    SELECT
      SUM(CASE WHEN activity_signal = 'active' THEN 1 ELSE 0 END)          AS active_count,
      SUM(CASE WHEN activity_signal = 'not_active' THEN 1 ELSE 0 END)      AS not_active_count,
      COUNT(*) AS total_count
    FROM latest
    WHERE rn = 1
  `); },

  get listClubsWithWizardSignals() { return db.prepare(`
    WITH latest AS (
      SELECT club_id, member_id, activity_signal,
             ROW_NUMBER() OVER (
               PARTITION BY club_id, member_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM club_viability_signals
      WHERE source_stage IN ('stage1a_contact', 'stage1b_affiliated')
    )
    SELECT
      l.club_id,
      c.name          AS club_name,
      c.city          AS club_city,
      c.region        AS club_region,
      c.country       AS club_country,
      c.status        AS club_status,
      c.updated_at    AS club_updated_at,
      SUM(CASE WHEN l.activity_signal = 'active' THEN 1 ELSE 0 END)          AS active_count,
      SUM(CASE WHEN l.activity_signal = 'not_active' THEN 1 ELSE 0 END)      AS not_active_count,
      COUNT(*) AS total_count
    FROM latest AS l
    INNER JOIN clubs AS c ON c.id = l.club_id
    WHERE l.rn = 1
    GROUP BY l.club_id
    ORDER BY not_active_count DESC
  `); },

  // Negative reporters for one club, one signal per member (latest signal
  // wins). Admin-queue use only: signal authorship is never exposed outside
  // admin surfaces. Negative reports are rare, so the queue item carries
  // the names inline.
  get listNegativeWizardReportersByClub() { return db.prepare(`
    WITH latest AS (
      SELECT member_id, activity_signal,
             ROW_NUMBER() OVER (
               PARTITION BY member_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM club_viability_signals
      WHERE club_id = ? AND source_stage IN ('stage1a_contact', 'stage1b_affiliated')
    )
    SELECT m.display_name, l.activity_signal
    FROM latest AS l
    INNER JOIN members AS m ON m.id = l.member_id
    WHERE l.rn = 1 AND l.activity_signal = 'not_active' AND ${notPendingSql('m')}
    ORDER BY m.display_name COLLATE NOCASE
  `); },

  // Candidate-keyed rows: activity signals about club candidates that have
  // no live clubs row yet (club_id is NULL; the candidate id lives in
  // source_entity_id). These rows are invisible to the club gates above,
  // which filter on club_id. Counting mirrors the gates: one signal per
  // member, latest signal wins.
  get countCandidateFlags() { return db.prepare(`
    WITH latest AS (
      SELECT member_id, activity_signal,
             ROW_NUMBER() OVER (
               PARTITION BY member_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM club_viability_signals
      WHERE club_id IS NULL
        AND source_entity_type = 'legacy_club_candidate'
        AND source_entity_id = ?
    )
    SELECT
      SUM(CASE WHEN activity_signal = 'active' THEN 1 ELSE 0 END)          AS active_count,
      SUM(CASE WHEN activity_signal = 'not_active' THEN 1 ELSE 0 END)      AS not_active_count,
      COUNT(*) AS total_count
    FROM latest
    WHERE rn = 1
  `); },

  // Unpromoted, non-terminal candidates that carry wizard activity flags,
  // with per-candidate signal counts (one signal per member, latest wins).
  // Promoted candidates are excluded here AND their flag rows are stamped
  // with the club id at promotion time, so a signal never surfaces on both
  // the candidate-flag group and the club gates.
  get listCandidatesWithFlags() { return db.prepare(`
    WITH latest AS (
      SELECT source_entity_id AS candidate_id, member_id, activity_signal,
             created_at,
             ROW_NUMBER() OVER (
               PARTITION BY source_entity_id, member_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM club_viability_signals
      WHERE club_id IS NULL
        AND source_entity_type = 'legacy_club_candidate'
    )
    SELECT
      l.candidate_id,
      lcc.display_name,
      lcc.city,
      lcc.region,
      lcc.country,
      lcc.classification,
      MIN(l.created_at) AS oldest_flag_at,
      SUM(CASE WHEN l.activity_signal = 'active' THEN 1 ELSE 0 END)          AS active_count,
      SUM(CASE WHEN l.activity_signal = 'not_active' THEN 1 ELSE 0 END)      AS not_active_count,
      COUNT(*) AS total_count
    FROM latest AS l
    INNER JOIN legacy_club_candidates AS lcc ON lcc.id = l.candidate_id
    WHERE l.rn = 1
      AND lcc.mapped_club_id IS NULL
      AND lcc.lifecycle_state IS NULL
    GROUP BY l.candidate_id
    ORDER BY not_active_count DESC
  `); },

  // Negative reporters for one candidate's flags, one signal per member
  // (latest signal wins). Admin-queue use only: signal authorship is never
  // exposed outside admin surfaces.
  get listNegativeCandidateReporters() { return db.prepare(`
    WITH latest AS (
      SELECT member_id, activity_signal,
             ROW_NUMBER() OVER (
               PARTITION BY member_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM club_viability_signals
      WHERE club_id IS NULL
        AND source_entity_type = 'legacy_club_candidate'
        AND source_entity_id = ?
    )
    SELECT m.display_name, l.activity_signal
    FROM latest AS l
    INNER JOIN members AS m ON m.id = l.member_id
    WHERE l.rn = 1 AND l.activity_signal = 'not_active' AND ${notPendingSql('m')}
    ORDER BY m.display_name COLLATE NOCASE
  `); },

  // Promotion carry-forward: stamp the new live club id onto the
  // candidate's flag rows so those signals start feeding the club gates and
  // stop surfacing on the candidate-flag group. One-time stamp; the table
  // is otherwise append-only. Returns the id of each row, for the audit entry.
  get stampClubIdForCandidateFlags() { return db.prepare(`
    UPDATE club_viability_signals
       SET club_id = ?
     WHERE club_id IS NULL
       AND source_entity_type = 'legacy_club_candidate'
       AND source_entity_id = ?
    RETURNING id
  `); },

};

// ── clubInsightNotes ────────────────────────────────────────────────────────
//
// Free-text club knowledge a member offers in the onboarding wizard's club
// step, alongside the two fixed answers. Read by the admin cleanup queue only.
// A note may name no club at all (the member writing about clubs in their
// area), so the by-club and by-area reads are separate statements rather than
// one filter.
export const clubInsightNotes = {
  get insertNote() { return db.prepare(`
    INSERT INTO club_insight_notes (
      id, created_at, created_by,
      member_id, club_id, source_stage, note_text,
      source_entity_type, source_entity_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  // Notes attached to one live club, newest first, with their author for the
  // admin surface. A purged note (note_text NULL) is not evidence any more
  // and drops out here.
  get listByClub() { return db.prepare(`
    SELECT n.id, n.created_at, n.note_text, n.source_stage,
           m.display_name AS author_display_name
    FROM club_insight_notes AS n
    INNER JOIN members AS m ON m.id = n.member_id
    WHERE n.club_id = ? AND n.note_text IS NOT NULL AND ${notPendingSql('m')}
    ORDER BY n.created_at DESC, n.id DESC
  `); },

  // Notes attached to a candidate that has no live clubs row yet.
  get listByCandidate() { return db.prepare(`
    SELECT n.id, n.created_at, n.note_text, n.source_stage,
           m.display_name AS author_display_name
    FROM club_insight_notes AS n
    INNER JOIN members AS m ON m.id = n.member_id
    WHERE n.club_id IS NULL
      AND n.source_entity_type = 'legacy_club_candidate'
      AND n.source_entity_id = ?
      AND n.note_text IS NOT NULL
      AND ${notPendingSql('m')}
    ORDER BY n.created_at DESC, n.id DESC
  `); },

  // Unkeyed notes: the member wrote about their area rather than about one
  // club. Grouped with the author's own location so an admin can read them
  // against the region they concern.
  get listUnkeyed() { return db.prepare(`
    SELECT n.id, n.created_at, n.note_text,
           m.display_name AS author_display_name,
           m.city   AS author_city,
           m.region AS author_region,
           m.country AS author_country
    FROM club_insight_notes AS n
    INNER JOIN members AS m ON m.id = n.member_id
    WHERE n.club_id IS NULL
      AND n.source_entity_id IS NULL
      AND n.note_text IS NOT NULL
      AND ${notPendingSql('m')}
    ORDER BY n.created_at DESC, n.id DESC
  `); },

  // Promotion carry-forward, mirroring the activity signals: a note left
  // against a candidate follows that candidate onto its live club row.
  get stampClubIdForCandidateNotes() { return db.prepare(`
    UPDATE club_insight_notes
       SET club_id = ?
     WHERE club_id IS NULL
       AND source_entity_type = 'legacy_club_candidate'
       AND source_entity_id = ?
    RETURNING id
  `); },

  // Has this member left a note yet? Drives the ask-once rule in the wizard.
  get countForMember() { return db.prepare(`
    SELECT COUNT(*) AS c FROM club_insight_notes WHERE member_id = ?
  `); },

  // Erasure: the member's authored text goes, the row stays. Used by both the
  // account purge and the deceased contact scrub.
  get clearNotesForMember() { return db.prepare(`
    UPDATE club_insight_notes
       SET note_text = NULL
     WHERE member_id = ? AND note_text IS NOT NULL
  `); },
};

// How many members a club has now. Somebody who has died, deleted their account
// or not finished signing up is nobody who could say the club still meets.
function currentMemberCountSql(clubCol: string): string {
  return `(SELECT COUNT(*) FROM member_club_affiliations AS mca
             INNER JOIN members_onboarded AS om ON om.id = mca.member_id AND om.is_deceased = 0
            WHERE mca.club_id = ${clubCol} AND mca.is_current = 1)`;
}

// The latest sign of life a club has shown from anyone other than one member,
// or '' when there is none: an event it hosts (posted here, or begun; one carried
// over from the old site by the load only begins, because the day it was loaded
// says nothing about the club), a member
// joining (a return to a club left earlier keeps its first affiliation row, so
// its date is the join's audit row), a co-leader added, a member's own act on the club record (leaving
// and making it inactive are not life), an "active" onboarding answer, or a
// current co-leader signing in. These are the quiet-club signs, with two
// differences. The one member's own acts are left out, because a reporter's
// own join or edit must not cancel their own report. And neither the club's
// creation nor a member confirming an old footbag.org affiliation counts: both
// are written when the site's data is loaded or a member onboards, which says
// nothing about whether the club still meets.
function latestOtherSignOfLifeSql(clubCol: string, memberCol: string): string {
  return `MAX(
    COALESCE((SELECT MAX(COALESCE(MAX(CASE WHEN e.created_by != 'seed_loader' THEN e.created_at END), ''),
                         COALESCE(MAX(CASE WHEN e.start_date <= strftime('%Y-%m-%d','now')
                                           THEN e.start_date END), ''))
                FROM events AS e WHERE e.host_club_id = ${clubCol}), ''),
    COALESCE((SELECT MAX(mca.created_at) FROM member_club_affiliations AS mca
               WHERE mca.club_id = ${clubCol} AND mca.member_id != ${memberCol}
                 AND mca.source != 'legacy_claim'), ''),
    COALESCE((SELECT MAX(ae.occurred_at) FROM member_club_affiliations AS mca
               INNER JOIN audit_entries AS ae
                  ON ae.entity_type = 'member_club_affiliation' AND ae.entity_id = mca.id
                 AND ae.action_type = 'club.member_joined'
               WHERE mca.club_id = ${clubCol} AND mca.member_id != ${memberCol}), ''),
    COALESCE((SELECT MAX(cl.created_at) FROM club_leaders AS cl
               WHERE cl.club_id = ${clubCol} AND cl.member_id != ${memberCol}), ''),
    COALESCE((SELECT MAX(ae.occurred_at) FROM audit_entries AS ae
               WHERE ae.entity_type = 'club' AND ae.entity_id = ${clubCol}
                 AND ae.actor_type = 'member' AND ae.actor_member_id != ${memberCol}
                 AND ae.action_type NOT IN ('club.member_left', 'club.marked_inactive')), ''),
    COALESCE((SELECT MAX(s.created_at) FROM club_viability_signals AS s
               WHERE s.club_id = ${clubCol} AND s.activity_signal = 'active'
                 AND s.member_id != ${memberCol}), ''),
    COALESCE((SELECT MAX(m2.last_login_at) FROM club_leaders_current AS cl2
               INNER JOIN members AS m2 ON m2.id = cl2.member_id
               WHERE cl2.club_id = ${clubCol} AND cl2.member_id != ${memberCol}), '')
  )`;
}

// Members' reports, from a club's own page, that the club is no longer
// active. Never read by the viability rules: these rows reach an administrator
// through the cleanup queue and nowhere else.
export const clubMemberReports = {
  get findByClubAndMember() { return db.prepare(`
    SELECT id, status, reported_at, note_text, version
    FROM club_member_reports
    WHERE club_id = ? AND member_id = ?
  `); },

  // Params: (id, now, actor, now, actor, club_id, member_id, reported_at, note_text)
  get insertReport() { return db.prepare(`
    INSERT INTO club_member_reports (
      id, created_at, created_by, updated_at, updated_by, version,
      club_id, member_id, status, reported_at, note_text
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'standing', ?, ?)
  `); },

  // Params: (reported_at, note_text, now, actor, id)
  get refileReport() { return db.prepare(`
    UPDATE club_member_reports
       SET status = 'standing', reported_at = ?, note_text = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // Params: (now, actor, id)
  get withdrawReport() { return db.prepare(`
    UPDATE club_member_reports
       SET status = 'withdrawn', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'standing'
  `); },

  // An administrator's dismissal closes every standing report on the club, and
  // returns the id of each, so the audit entry can name what to reopen.
  // Params: (now, actor, club_id)
  get dismissStandingByClub() { return db.prepare(`
    UPDATE club_member_reports
       SET status = 'dismissed', updated_at = ?, updated_by = ?, version = version + 1
     WHERE club_id = ? AND status = 'standing'
    RETURNING id
  `); },

  // Params: (club_id, member_id)
  get latestOtherSignForClub() { return db.prepare(`
    WITH p(club_id, member_id) AS (SELECT ?, ?)
    SELECT ${latestOtherSignOfLifeSql('p.club_id', 'p.member_id')} AS latest_sign_at
    FROM p
  `); },

  // Every standing report on an active club, with the facts the surfacing rule
  // weighs: how the reporter is tied to the club, how many current members the
  // club still lists, and the latest sign of life from anyone but the reporter.
  // Admin-queue use only: report authorship is never shown anywhere else.
  get listStandingForQueue() { return db.prepare(`
    SELECT r.id, r.club_id, r.member_id, r.reported_at, r.note_text,
           m.display_name,
           c.name AS club_name, c.city, c.region, c.country, c.status,
           EXISTS (SELECT 1 FROM member_club_affiliations AS mca
                    WHERE mca.club_id = c.id AND mca.member_id = m.id
                      AND mca.is_current = 1 AND m.is_deceased = 0) AS is_current_member,
           -- Somebody who has died keeps their affiliation row, so theirs reads
           -- as former: they were in the club, and their report still counts.
           EXISTS (SELECT 1 FROM member_club_affiliations AS mca
                    WHERE mca.club_id = c.id AND mca.member_id = m.id
                      AND (mca.is_current = 0 OR m.is_deceased = 1)) AS is_former_member,
           EXISTS (SELECT 1 FROM legacy_person_club_affiliations AS lpca
                    LEFT JOIN legacy_club_candidates AS lcc
                           ON lcc.id = lpca.legacy_club_candidate_id
                    WHERE (lpca.resolved_club_id = c.id OR lcc.mapped_club_id = c.id)
                      AND lpca.resolution_status NOT IN ('not_mine', 'rejected')
                      AND ((m.legacy_member_id IS NOT NULL
                            AND lpca.legacy_member_id = m.legacy_member_id)
                        OR (m.historical_person_id IS NOT NULL
                            AND lpca.historical_person_id = m.historical_person_id))
                  )                                                 AS in_legacy_records,
           ${currentMemberCountSql('c.id')}                         AS club_current_member_count,
           ${latestOtherSignOfLifeSql('c.id', 'm.id')}              AS latest_other_sign_at
    FROM club_member_reports AS r
    INNER JOIN clubs AS c ON c.id = r.club_id
    INNER JOIN members AS m ON m.id = r.member_id
    WHERE r.status = 'standing' AND c.status = 'active'
      AND m.deleted_at IS NULL AND ${notPendingSql('m')}
    ORDER BY c.name COLLATE NOCASE, r.reported_at, r.id
  `); },

  // Erasure: the member's authored text goes, the row stays. Used by both the
  // account purge and the deceased contact scrub.
  // Params: (now, actor, member_id)
  get clearNotesForMember() { return db.prepare(`
    UPDATE club_member_reports
       SET note_text = NULL, updated_at = ?, updated_by = ?, version = version + 1
     WHERE member_id = ? AND note_text IS NOT NULL
  `); },
};

// ---------------------------------------------------------------------------
// Freestyle records, public read path
//
// Public filter contract (enforced here, not in service layer):
//   confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
//   AND superseded_by IS NULL
//   AND (person_id IS NOT NULL OR display_name IS NOT NULL)
//
// Holder name: canonical person_name when person_id resolves; otherwise
// freestyle_records.display_name (raw player name from source CSV).
// ---------------------------------------------------------------------------
export interface FreestyleRecordRow {
  id: string;
  record_type: string;
  person_id: string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  holder_has_public_page: number | null;
  holder_name: string;
  holder_member_slug: string | null;
  /** 1 when that member is an honoree, whose profile everyone can open. */
  holder_is_honoree: number | null;
  trick_name: string | null;
  sort_name: string | null;
  adds_count: number | null;
  // A record's value is a number or, where it has none, a text.
  value_numeric: number | null;
  value_text: string | null;
  achieved_date: string | null;
  date_precision: string;
  confidence: string;
  video_url: string | null;
  video_timecode: string | null;
  notes: string | null;
  // Set while the record name's canonical trick is under curator review.
  curator_review_note: string | null;
  superseded_by?: string | null;
}

export const freestyleRecords = {
  get listPublic() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND fr.superseded_by IS NULL
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.record_type ASC,
             LOWER(COALESCE(fr.trick_name, fr.sort_name, '')) ASC,
             fr.value_numeric DESC
  `); },

  get countPublicByType() { return db.prepare(`
    SELECT record_type, COUNT(*) AS n
    FROM freestyle_records
    WHERE confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND superseded_by IS NULL
      AND (person_id IS NOT NULL OR display_name IS NOT NULL)
    GROUP BY record_type
    ORDER BY record_type ASC
  `); },

  get listByPersonId() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.person_id = ?
      AND fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND fr.superseded_by IS NULL
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.value_numeric DESC
  `); },

  get listLeaders() { return db.prepare(`
    SELECT
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      MAX(m.slug)                                AS holder_member_slug,
      MAX(m.is_honoree)                          AS holder_is_honoree,
      COUNT(*)                                   AS record_count,
      MAX(fr.value_numeric)                      AS top_value,
      MAX(CASE WHEN fr.value_numeric = (
            SELECT MAX(fr2.value_numeric)
            FROM freestyle_records fr2
            WHERE (fr2.person_id = fr.person_id OR (fr2.person_id IS NULL AND fr2.display_name = fr.display_name))
              AND fr2.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
              AND fr2.superseded_by IS NULL
          ) THEN fr.trick_name END)              AS top_trick
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND fr.superseded_by IS NULL
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    GROUP BY fr.person_id, CASE WHEN fr.person_id IS NULL THEN fr.display_name END
    ORDER BY record_count DESC, holder_name ASC
  `); },

  get listByTrickName() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.trick_name = ?
      AND fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND fr.superseded_by IS NULL
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.value_numeric DESC
  `); },

  // Every step of one named record over time, superseded and provisional ones
  // included, for a progression the page labels by status. A disputed record
  // is not a step.
  get listProgressionByTrickName() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.superseded_by,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.trick_name = ?
      AND fr.confidence IN ('verified', 'probable', 'provisional')
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.achieved_date ASC, fr.value_numeric ASC, fr.id ASC
  `); },

  get listAllByTrickName() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note,
      fr.superseded_by
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.trick_name = ?
      AND fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.value_numeric DESC
  `); },

  // Every public record row (current and superseded), across all tricks. Same
  // public gating as listAllByTrickName minus the single-trick_name filter, so a
  // trick-detail page can aggregate its records by canonical + alias slugs rather
  // than by one exact spelling.
  get listAllPublic() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note,
      fr.superseded_by
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.value_numeric DESC
  `); },

  get listRecentPublic() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      fr.person_id,
      ${publicRecordSql('hp')} AS holder_has_public_page,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      m.slug AS holder_member_slug,
      m.is_honoree AS holder_is_honoree,
      fr.trick_name,
      fr.sort_name,
      fr.adds_count,
      fr.value_numeric,
      fr.value_text,
      fr.achieved_date,
      fr.date_precision,
      fr.confidence,
      fr.video_url,
      fr.video_timecode,
      fr.notes,
      fr.curator_review_note
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = fr.person_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = fr.person_id
    WHERE fr.confidence IN (${PUBLIC_FREESTYLE_RECORD_CONFIDENCE_SQL})
      AND fr.superseded_by IS NULL
      AND fr.achieved_date IS NOT NULL
      AND (fr.person_id IS NOT NULL OR fr.display_name IS NOT NULL)
    ORDER BY fr.achieved_date DESC
    LIMIT 5
  `); },

  // Admin curation browse: every record regardless of confidence or superseded
  // state (an admin curates provisional, disputed, and retired rows the public
  // page hides), with the resolved holder name. Status-agnostic by design.
  get listForCuration() { return db.prepare(`
    SELECT
      fr.id,
      fr.record_type,
      COALESCE(hp.person_name, fr.display_name) AS holder_name,
      fr.trick_name,
      fr.value_numeric,
      fr.confidence,
      fr.superseded_by
    FROM freestyle_records AS fr
    LEFT JOIN historical_persons AS hp ON hp.person_id = fr.person_id
    ORDER BY fr.record_type ASC, fr.value_numeric DESC
  `); },

  // Admin curation edit page: the raw editable columns for one record, regardless
  // of confidence or superseded state.
  get getForCurationById() { return db.prepare(`
    SELECT id, record_type, person_id, display_name, trick_name, sort_name,
           adds_count, value_numeric, value_text, achieved_date, date_precision,
           source, confidence, video_url, video_timecode, notes, curator_review_note,
           superseded_by
    FROM freestyle_records
    WHERE id = ?
  `); },

  // The record types actually present in the data. The admin edit form constrains
  // the record type to these (adding a new type is an add-new / design concern).
  get listDistinctRecordTypes() { return db.prepare(`
    SELECT DISTINCT record_type FROM freestyle_records
    WHERE record_type IS NOT NULL AND record_type <> ''
    ORDER BY record_type
  `); },

  // Admin curation scalar edit: update the editable columns of one record (id is
  // the identity key and stays fixed). Stamps updated_at.
  get updateForCuration() { return db.prepare(`
    UPDATE freestyle_records
    SET record_type = ?, person_id = ?, display_name = ?, trick_name = ?,
        sort_name = ?, adds_count = ?, value_numeric = ?, value_text = ?,
        achieved_date = ?, date_precision = ?, source = ?, confidence = ?,
        video_url = ?, video_timecode = ?, notes = ?, curator_review_note = ?, superseded_by = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id = ?
  `); },

  // Admin curation add: insert one new record. The service generates the id and
  // validates the same fields as an edit; created_at and updated_at are stamped.
  get insertForCuration() { return db.prepare(`
    INSERT INTO freestyle_records
      (id, record_type, person_id, display_name, trick_name, sort_name, adds_count,
       value_numeric, value_text, achieved_date, date_precision, source, confidence,
       video_url, video_timecode, notes, curator_review_note, superseded_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  `); },

  // Every row whose stored values equal a submitted create in every field. IS
  // compares NULL to NULL, so an absent optional field matches an absent one.
  // A repeated create reads these ids and keeps the one the same actor made.
  get findIdenticalForCuration() { return db.prepare(`
    SELECT id FROM freestyle_records
     WHERE record_type IS ? AND person_id IS ? AND display_name IS ?
       AND trick_name IS ? AND sort_name IS ? AND adds_count IS ?
       AND value_numeric IS ? AND value_text IS ? AND achieved_date IS ?
       AND date_precision IS ? AND source IS ? AND confidence IS ?
       AND video_url IS ? AND video_timecode IS ? AND notes IS ?
       AND curator_review_note IS ? AND superseded_by IS ?
  `); },
};

// Historical-person existence and name lookup, used by freestyle-record curation
// to validate a linked person id and resolve its name for the audit trail.
export const historicalPersonLookup = {
  get personNameById() { return db.prepare(`
    SELECT person_name FROM historical_persons WHERE person_id = ?
  `); },
};

export interface FreestyleLeaderRow {
  person_id: string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  holder_has_public_page: number | null;
  holder_name: string;
  holder_member_slug: string | null;
  /** 1 when that member is an honoree, whose profile everyone can open. */
  holder_is_honoree: number | null;
  record_count: number;
  top_value: number;
  top_trick: string | null;
}

// ---------------------------------------------------------------------------
// freestyleTricks
//
// Canonical trick dictionary loaded by script 17 from tricks.csv (73 tricks).
// Slug = lowercase-hyphenated canonical name. aliases_json is a JSON array.
// trick_family: for compound/dex tricks = slug of base trick; for base tricks =
//   own slug; for modifiers = NULL.
// ---------------------------------------------------------------------------
export interface FreestyleTrickRow {
  slug:                 string;
  canonical_name:       string;
  adds:                 string | null;
  base_trick:           string | null;
  trick_family:         string | null;
  category:             string | null;
  description:          string | null;
  aliases_json:         string | null;
  notation:             string | null;
  // operational_notation lifted onto the base row type so getLandingPage and
  // getGlossaryPage can surface the atom-layer and compound-layer notation on
  // the core-tricks grid and the foundational tricks grid. Nullable; most rows
  // still have no operational notation populated.
  operational_notation: string | null;
  sort_order:           number;
  // Curator-set facts every browse reads: the public family when it differs from
  // trick_family, what the row is when it is not a trick to list, and the
  // "Tricks that land here" list it sits in.
  family_override:          string | null;
  trick_kind:               string | null;
  terminal_cohort:          string | null;
  terminal_cohort_position: number | null;
  // The trick this one reverses, when a curator has named one; a trick page
  // lists the pair as each other's closest relatives.
  reverse_pair_base:        string | null;
}

// Extension of FreestyleTrickRow that also carries the operational-notation and
// editorial prose columns. Returned only by `getBySlug`, because only the
// trick-detail page needs them. Every extra field is nullable.
export interface FreestyleTrickDetailRow extends FreestyleTrickRow {
  operational_notation:        string | null;
  operational_notation_source: string | null;
  // Editorial prose columns.
  short_description:           string | null;
  execution_summary:           string | null;
  learning_notes:              string | null;
  prerequisite_notes:          string | null;
  pronunciation:               string | null;
  // Curator lines for the page's opening, and the trick this one reverses.
  about_derivatives:           string | null;
  about_naming_note:           string | null;
  reverse_pair_base:           string | null;
  // The aspect of the definition still under review, if any: one of 'add',
  // 'identity', 'positional' or 'notation'.
  review_aspect:               string | null;
  // The curator formula behind the Difficulty line, the expanded execution
  // notation, and the lines under the two notation headings.
  add_derivation:              string | null;
  formula_operator:            string | null;
  expanded_notation:           string | null;
  movement_notation_subtitle:  string | null;
  execution_notation_subtitle: string | null;
}

// Extension of FreestyleTrickRow returned by listAllWithPending; carries the
// activity / review-status flags that drive the external-placeholder branch
// in the index view.
export interface FreestyleTrickRowWithStatus extends FreestyleTrickRow {
  is_active:     number;
  review_status: string;
  // operational_notation surfaced on the dictionary list so the By ADD view
  // can render role-tagged tokens via shapeOperationalNotationDisplay.
  // Nullable; many rows have no operational notation populated yet.
  operational_notation:        string | null;
  operational_notation_source: string | null;
}

export interface FreestyleTrickAliasRow {
  alias_text: string;
  trick_slug: string;
}

export interface FreestyleTrickModifierRow {
  slug:                 string;
  modifier_name:        string;
  add_bonus:            number;
  add_bonus_rotational: number;
  modifier_type:        string;
  notes:                string | null;
  beginner_note:        string | null;
  browse_group:         string | null;
  browse_order:         number | null;
  browse_full_section:  number;
}

// Flat row from freestyleTrickModifiers.listTricksByModifier — one row per
// (modifier, trick) pair. Service groups by modifier_slug and joins each
// trick_slug back to the full FreestyleTrickRow loaded elsewhere.
export interface FreestyleTrickModifierLinkRow {
  modifier_slug:        string;
  modifier_name:        string;
  modifier_type:        string;
  add_bonus:            number;
  add_bonus_rotational: number;
  trick_slug:           string;
}

// Detailed row for the inverse direction — modifier-link rows for ONE trick,
// joined to the modifier table so a single fetch carries the modifier weight,
// type, and notes alongside the per-link apply order. Drives the editorial-
// decomposition view-model in the notation-grammar diagnostic surface.
export interface FreestyleTrickModifierLinkDetailRow {
  modifier_slug:        string;
  modifier_name:        string;
  modifier_type:        string;
  add_bonus:            number;
  add_bonus_rotational: number;
  modifier_notes:       string | null;
  beginner_note:        string | null;
  apply_order:          number;
}

// Bare (trick, modifier, order) triple for the whole active dictionary, with no
// join to the modifier table. The structural-neighbors layer reconstructs each
// trick's operator multiset from these triples (a repeated modifier at distinct
// apply_order is repeated structure, e.g. double-spinning = spinning twice), so
// it needs every link in one fetch, ordered so multiplicity is preserved.
export interface FreestyleModifierLinkPairRow {
  trick_slug:    string;
  modifier_slug: string;
  apply_order:   number;
}

export const freestyleTricks = {
  get listAll() { return db.prepare(`
    SELECT slug, canonical_name, adds, base_trick, trick_family, category,
           description, aliases_json, notation, operational_notation, sort_order,
           family_override, trick_kind, terminal_cohort, terminal_cohort_position,
           reverse_pair_base
    FROM freestyle_tricks
    WHERE is_active = 1
    ORDER BY sort_order ASC
  `); },

  // Same shape as listAll but includes pending/external rows (is_active = 0,
  // review_status = 'pending'). Used by the trick-dictionary index to render
  // external-only placeholders alongside canonical tricks. Active rows come
  // first, then pending ones, both sorted by sort_order within their group.
  get listAllWithPending() { return db.prepare(`
    SELECT slug, canonical_name, adds, base_trick, trick_family, category,
           description, aliases_json, notation, sort_order, is_active,
           review_status, operational_notation, operational_notation_source,
           family_override, trick_kind, terminal_cohort, terminal_cohort_position,
           reverse_pair_base
    FROM freestyle_tricks
    WHERE is_active = 1
       OR (is_active = 0 AND review_status = 'pending')
    ORDER BY is_active DESC, sort_order ASC
  `); },

  // External / unadjudicated placeholders only (is_active = 0,
  // review_status = 'pending'), excluding modifier-category rows and keeping a row
  // with no category. These are kept out of the canonical dictionary browse and
  // surfaced on the Emerging Vocabulary page instead.
  get listExternalPending() { return db.prepare(`
    SELECT slug, canonical_name, adds, base_trick, trick_family, category
    FROM freestyle_tricks
    WHERE is_active = 0 AND review_status = 'pending'
      AND category IS NOT 'modifier'
    ORDER BY trick_family ASC, canonical_name ASC
  `); },

  get getBySlug() { return db.prepare(`
    SELECT slug, canonical_name, adds, base_trick, trick_family, category,
           description, aliases_json, notation, sort_order,
           operational_notation, operational_notation_source,
           short_description, execution_summary, learning_notes,
           prerequisite_notes, pronunciation,
           family_override, trick_kind, terminal_cohort, terminal_cohort_position,
           about_derivatives, about_naming_note, reverse_pair_base, review_aspect,
           add_derivation, formula_operator, expanded_notation,
           movement_notation_subtitle, execution_notation_subtitle
    FROM freestyle_tricks
    WHERE slug = ? AND is_active = 1
  `); },

  get listByFamily() { return db.prepare(`
    SELECT slug, canonical_name, adds, base_trick, trick_family, category,
           description, aliases_json, notation, sort_order,
           family_override, trick_kind, terminal_cohort, terminal_cohort_position
    FROM freestyle_tricks
    WHERE trick_family = ? AND is_active = 1
    ORDER BY sort_order ASC
  `); },

  // How many active tricks already carry a family name. A publication form uses
  // it to refuse a family override that names a family nothing belongs to, which
  // is how a typo would otherwise create a one-member family nobody meant.
  get countFamilyMembers() { return db.prepare(`
    SELECT COUNT(*) AS n FROM freestyle_tricks
    WHERE trick_family = ? AND is_active = 1
  `); },

  // Category and active flag for a slug regardless of is_active, so the
  // trick-detail route can redirect modifier / operator rows to their operator
  // page, and let an active canonical trick always win its own URL even when an
  // alias row shadows the slug.
  get categoryBySlug() { return db.prepare(`
    SELECT category, is_active FROM freestyle_tricks WHERE slug = ?
  `); },

  // Every db-tracked trick slug, any status. The Emerging Vocabulary surface
  // excludes an observational candidate whose name is already a database trick
  // (published, held, or pending) at request time, so an in-app edit takes
  // effect immediately against the CSV-only generated universe.
  get listAllSlugs() { return db.prepare(`
    SELECT slug FROM freestyle_tricks
  `); },

  // Admin curation browse: every row regardless of is_active or review_status,
  // because an admin curates inactive and pending rows the public dictionary
  // hides. Status-agnostic by design (admin-only surface); search and status
  // filters are applied above db.ts in freestyleCurationService.
  get listForCuration() { return db.prepare(`
    SELECT slug, canonical_name, adds, trick_family, is_active, review_status
    FROM freestyle_tricks
    ORDER BY is_active DESC, canonical_name ASC
  `); },

  // Admin curation edit page: the editable scalar fields for one trick regardless
  // of status (admin edits inactive and pending rows too). Status-agnostic by
  // design (admin-only). `notation` is the movement (Jobs) notation and
  // `operational_notation` is the execution notation.
  get getForCurationBySlug() { return db.prepare(`
    SELECT slug, canonical_name, adds, notation, operational_notation,
           trick_family, base_trick, category, is_active, sort_order,
           review_status,
           description, short_description, execution_summary, learning_notes,
           prerequisite_notes, pronunciation, operational_notation_source,
           about_derivatives, about_naming_note, reverse_pair_base,
           family_override, trick_kind, review_aspect,
           terminal_cohort, terminal_cohort_position,
           add_derivation, formula_operator, expanded_notation,
           movement_notation_subtitle, execution_notation_subtitle
    FROM freestyle_tricks
    WHERE slug = ?
  `); },

  // Every other trick filed under this one as its family, published or not. The
  // slug is passed twice: a family's anchor trick names itself, and that is not
  // a dependency.
  get listOtherFamilyMembers() { return db.prepare(`
    SELECT slug, canonical_name
    FROM freestyle_tricks
    WHERE trick_family = ? AND slug <> ?
    ORDER BY canonical_name COLLATE NOCASE, slug
  `); },

  // Every other active trick built on this one as its base. The slug is passed
  // twice, because a trick may name itself as its own base.
  get listOtherActiveOnBase() { return db.prepare(`
    SELECT slug, canonical_name
    FROM freestyle_tricks
    WHERE base_trick = ? AND slug <> ? AND is_active = 1
    ORDER BY canonical_name COLLATE NOCASE, slug
  `); },

  // How many live media items carry this hashtag, given in its stored '#'-prefixed
  // form. An item an admin removed is excluded: no gallery shows it, so a curator
  // sent to clear the tag could never reach it.
  get countLiveMediaWithTag() { return db.prepare(`
    SELECT COUNT(DISTINCT mi.id) AS n
    FROM media_items mi
    JOIN media_tags mt ON mt.media_id = mi.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE t.tag_normalized = ? AND mi.moderation_status = 'active'
  `); },

  // The category values actually present in the data. The admin edit form offers
  // these plus a "none" option; the scalar-edit validation accepts them (the set
  // is broad and has no CHECK, so it is read from the data, not hardcoded).
  get listDistinctCategories() { return db.prepare(`
    SELECT DISTINCT category FROM freestyle_tricks
    WHERE category IS NOT NULL AND category <> ''
    ORDER BY category
  `); },

  // Admin curation scalar edit: update the editable row fields of one trick,
  // the structural fields, the editorial prose fields and the curator-set page
  // and browse facts (slug is the identity
  // key and stays fixed). The browse sort position is included because no content
  // pipeline sets it once the database is the source of truth, so this is its
  // only write path. Stamps updated_at. Attached aliases,
  // sources, and modifier links are untouched here.
  //
  // is_core is deliberately absent. Nothing in the application reads it, so a
  // curator setting it changed nothing a reader saw; the column stays in the
  // schema, written only by the dictionary loaders, and this statement leaves it
  // alone rather than zeroing every marked row on the first save.
  get updateScalars() { return db.prepare(`
    UPDATE freestyle_tricks
    SET canonical_name = ?, adds = ?, notation = ?, operational_notation = ?,
        trick_family = ?, base_trick = ?, category = ?, is_active = ?,
        sort_order = ?,
        review_status = ?, description = ?, short_description = ?,
        execution_summary = ?, learning_notes = ?, prerequisite_notes = ?,
        pronunciation = ?, operational_notation_source = ?,
        about_derivatives = ?, about_naming_note = ?, reverse_pair_base = ?,
        family_override = ?, trick_kind = ?, review_aspect = ?,
        terminal_cohort = ?, terminal_cohort_position = ?,
        add_derivation = ?, formula_operator = ?, expanded_notation = ?,
        movement_notation_subtitle = ?, execution_notation_subtitle = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE slug = ?
  `); },

  // Canonical creation from the curation funnel. Writes the row already active:
  // a two-step insert-then-activate would leave a window in which the dictionary
  // holds a trick nobody decided to publish. review_status is 'curated' because
  // publication is a curator's act; expert review is a later, separate one.
  //
  // The derived parse columns are deliberately absent: a parse is produced by the
  // content pipeline, not by the application, and a newly authored trick simply
  // has none until one is derived.
  //
  // The row is stamped as the curator's. No committed producer may retire a row
  // it does not own, so a rebuild reading committed files cannot decide that a
  // trick created here has become stale and delete it.
  get insertPublished() { return db.prepare(`
    INSERT INTO freestyle_tricks
      (slug, canonical_name, adds, base_trick, trick_family, category, description,
       aliases_json, notation, operational_notation, operational_notation_source,
       notation_evidence_basis, notation_derivation_method, notation_convention_id,
       review_status, is_active, is_core, sort_order, loaded_at, trick_origin_producer)
    VALUES (?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, ?, ?, ?, ?, 'curated', 1, 0, ?,
            strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'curator-publication')
  `); },

  // Where a newly published trick sorts. The loaders assign ascending order per
  // source batch, so a funnel-published row goes after everything that exists.
  get maxSortOrder() { return db.prepare(`
    SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM freestyle_tricks
  `); },
};

// The Emerging Vocabulary adjudication record: one durable ruling per
// observational name. Publication is the one moment the application writes to
// it, so these are the only statements over the table.
export interface FreestyleEvAdjudicationRow {
  candidate_id: string;
  submitted_name: string;
  normalized_name: string;
  ev_state: string;
  final_disposition: string;
  matched_existing_object: string;
  match_type: string;
  published_trick_slug: string | null;
}

export const freestyleEvAdjudications = {
  // The ruling already bound to this trick row. The link is the durable
  // statement that the two are about the same name, so it is looked up first.
  get getByTrickSlug() { return db.prepare(`
    SELECT candidate_id, submitted_name, normalized_name, ev_state,
           final_disposition, matched_existing_object, match_type,
           published_trick_slug
    FROM freestyle_ev_adjudications
    WHERE published_trick_slug = ?
  `); },

  // The ruling for a name that carries no link yet: a name adjudicated before
  // its trick row existed, or one entered after the ledger stopped being
  // written. normalized_name is unique, so this returns at most one row.
  get getByNormalizedName() { return db.prepare(`
    SELECT candidate_id, submitted_name, normalized_name, ev_state,
           final_disposition, matched_existing_object, match_type,
           published_trick_slug
    FROM freestyle_ev_adjudications
    WHERE normalized_name = ?
  `); },

  // How many unresolved rulings are linked to this trick. Disposition 'C' is the
  // ledger's open state.
  get countOpenByTrickSlug() { return db.prepare(`
    SELECT COUNT(*) AS n
    FROM freestyle_ev_adjudications
    WHERE published_trick_slug = ? AND final_disposition = 'C'
  `); },

  // The notation-authoring backlog: rulings whose identity and difficulty are
  // settled and whose movement is not, waiting for a curator to author it.
  //
  // Derived, never flagged. A ruling qualifies when its evidence does not
  // already carry the movement (a source's own notation, footage, authoritative
  // prose, or a structure the platform can derive), when it is still open, when
  // a curator decision rather than a doctrine question is what gates it, and
  // when nobody has authored a notation for it yet. Operator composition gives
  // the difficulty and generally not the movement, which is why arithmetic
  // certainty never puts a row on this list.
  //
  // This counts rulings. The public projection counts identities, collapsing
  // lexical variants of one name, so the two totals differ by design in the same
  // way the ledger's row count and the corpus row count do.
  get listNotationBacklog() { return db.prepare(`
    SELECT candidate_id, submitted_name, normalized_name, ev_state, evidence_state,
           object_type, blocker_id, blocker_subtype, owner, source, confidence,
           matched_existing_object, match_type, proposed_formula, residual_home,
           note, published_trick_slug
    FROM freestyle_ev_adjudications
    WHERE authored_notation IS NULL
      AND final_disposition = 'C'
      AND evidence_state NOT IN
          ('exact-notation', 'verified-footage', 'authoritative-prose', 'derivable-notation')
      AND blocker_id LIKE 'D%'
    ORDER BY blocker_id ASC, submitted_name ASC
  `); },

  // One ruling, for the authoring form and for the save that follows it. Carries
  // the settled facts the form displays beside the notation field, and the
  // authoring fields as they stand, so a save can record what it replaced.
  get getForAuthoring() { return db.prepare(`
    SELECT candidate_id, submitted_name, normalized_name, ev_state, final_disposition,
           evidence_state, object_type, blocker_id, blocker_subtype, owner, source,
           confidence, matched_existing_object, match_type, hold_kind, proposed_formula,
           residual_home, note, published_trick_slug, version,
           authored_notation, notation_evidence_basis, notation_derivation_method,
           notation_convention_id, notation_provenance_note,
           notation_authored_at, notation_authored_by
    FROM freestyle_ev_adjudications
    WHERE candidate_id = ?
  `); },

  // The drafts: rulings whose movement has been authored and whose canonical row
  // has not been created. Without this view a saved draft would leave the backlog
  // and appear nowhere, which is a good way to lose a curator's work.
  get listAuthoredDrafts() { return db.prepare(`
    SELECT candidate_id, submitted_name, normalized_name, blocker_id, owner,
           ev_state, final_disposition, object_type,
           authored_notation, notation_evidence_basis, notation_derivation_method,
           notation_convention_id, notation_provenance_note,
           notation_authored_at, notation_authored_by, published_trick_slug
    FROM freestyle_ev_adjudications
    WHERE authored_notation IS NOT NULL
      AND final_disposition = 'C'
    ORDER BY notation_authored_at DESC, submitted_name ASC
  `); },

  // The authoring write. Touches the notation and its provenance and nothing
  // else: the ruling's own decision, its blocker, its owner and its history are
  // not this surface's business.
  get saveAuthoredNotation() { return db.prepare(`
    UPDATE freestyle_ev_adjudications
    SET authored_notation          = ?,
        notation_evidence_basis    = ?,
        notation_derivation_method = ?,
        notation_convention_id     = ?,
        notation_provenance_note   = ?,
        notation_authored_at       = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        notation_authored_by       = ?,
        updated_at                 = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        updated_by                 = ?,
        version                    = version + 1
    WHERE candidate_id = ?
  `); },

  // Publication, applied to the ruling. The name becomes canonical, the
  // disposition transitions to resolved, and the trick row it resolved to is
  // recorded on both the durable match field and the link. Nothing else on the
  // row is touched: the note, source, confidence, blocker and owner are the
  // history of how the name got here and outlive the resolution.
  get resolveOnPublication() { return db.prepare(`
    UPDATE freestyle_ev_adjudications
    SET ev_state = 'canonical',
        hold_kind = 'canonical',
        match_type = 'promoted-canonical',
        final_disposition = 'A',
        matched_existing_object = ?,
        published_trick_slug = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        updated_by = ?,
        version = version + 1
    WHERE candidate_id = ?
  `); },
};

export interface FreestyleTrickSearchRow {
  slug: string;
  canonical_name: string;
  adds: string | null;
  category: string | null;
  aliases_json: string | null;
  matched_alias: string | null;
}

// Alias-aware substring search over active tricks. A trick matches on its
// canonical name, its slug, or any of its alias texts. The caller passes the
// query twice: as typed, for the name and alias arms, and folded to the
// canonical underscore form, for the slug arm. Folding is what lets "double leg
// over" find double_leg_over, and it keeps working when the visitor pastes the
// underscore form instead. The trick whose name or slug is the whole query leads,
// then one with an alias that is, displayed or not, so a trick named in full is
// never buried or cut off behind the many whose names only contain the text. After
// those, name/slug matches rank ahead of alias-only matches. The caller dedupes by
// slug (keeping the higher-ranked row) and trims to its display limit; slug is the
// last tiebreak because sort_order can tie.
//
// Search resolves ANY alias to its trick (a misspelling or an abbreviation still
// finds the move), but the "also called" hint the caller renders is populated
// only from display-eligible aliases (alias_display = 1). A match on a
// search-only alias — a misspelling, an internal abbreviation — still returns
// the trick but carries no alias text, so a misspelled or internal form is never
// shown back to the visitor as an alternate name.
export function searchFreestyleTricksByText(
  query: string,
  slugQuery: string,
  limit: number,
): FreestyleTrickSearchRow[] {
  const escapeLike = (s: string) => s.replace(/[%_\\]/g, c => '\\' + c);
  const like = `%${escapeLike(query)}%`;
  const slugLike = `%${escapeLike(slugQuery)}%`;
  const exact = query.toLowerCase();
  return db.prepare(`
    SELECT slug, canonical_name, adds, category, aliases_json,
           NULL AS matched_alias, sort_order, 0 AS match_rank,
           CASE WHEN lower_unicode(canonical_name) = ? OR slug = ? THEN 0 ELSE 2 END AS exact_rank
      FROM freestyle_tricks
     WHERE is_active = 1
       AND (category IS NULL OR category NOT IN ('modifier', 'operator'))
       AND (canonical_name LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\')
    UNION ALL
    SELECT t.slug, t.canonical_name, t.adds, t.category, t.aliases_json,
           CASE WHEN a.alias_display = 1 THEN a.alias_text ELSE NULL END AS matched_alias,
           t.sort_order, 1 AS match_rank,
           CASE WHEN lower_unicode(a.alias_text) = ? OR a.alias_slug = ? THEN 1 ELSE 2 END AS exact_rank
      FROM freestyle_trick_aliases a
      JOIN freestyle_tricks t ON t.slug = a.trick_slug AND t.is_active = 1
     WHERE (t.category IS NULL OR t.category NOT IN ('modifier', 'operator'))
       AND a.alias_text LIKE ? ESCAPE '\\'
     ORDER BY exact_rank ASC, match_rank ASC, sort_order ASC, slug ASC
     LIMIT ?
  `).all(exact, slugQuery, like, slugLike, exact, slugQuery, like, limit) as FreestyleTrickSearchRow[];
}

export const freestyleTrickAliases = {
  // alias_slug -> canonical trick_slug (single row or undefined). Used by the
  // TT Series view to resolve sidecar tags whose first non-meta tag is an
  // alias rather than a canonical slug (e.g., 'neck-catch' -> 'neck-stall').
  get getCanonicalForAlias() { return db.prepare(`
    SELECT a.trick_slug FROM freestyle_trick_aliases a
    JOIN freestyle_tricks t ON t.slug = a.trick_slug AND t.is_active = 1
    WHERE a.alias_slug = ?
  `); },

  // All aliases for all tricks. Used by the index page to attach alias text
  // to each row in a single round trip; service groups by trick_slug.
  get listAll() { return db.prepare(`
    SELECT alias_text, trick_slug
    FROM freestyle_trick_aliases
    WHERE alias_display = 1
    ORDER BY trick_slug, alias_text COLLATE NOCASE
  `); },

  // The community nicknames for all tricks: the shown names a browse row prints
  // beside the trick name. A shown structural name belongs on the trick's own
  // page only, so it is left out here; the service groups by trick_slug.
  get listAllNicknames() { return db.prepare(`
    SELECT alias_text, trick_slug
    FROM freestyle_trick_aliases
    WHERE alias_display = 1 AND alias_type = 'common'
    ORDER BY trick_slug, alias_text COLLATE NOCASE
  `); },

  // The alias slugs for one canonical trick. Used to fold records whose
  // trick_name is spelled as an alias onto the canonical trick page.
  get getAliasSlugsForTrick() { return db.prepare(`
    SELECT alias_slug FROM freestyle_trick_aliases WHERE trick_slug = ?
  `); },

  // Display alias texts for one canonical trick, from the canonical alias table.
  // The trick-detail "Also known as" line reads these so it resolves aliases
  // identically to the browse listing (which reads the same table), instead of
  // the deprecated aliases_json column that drifts out of sync.
  get getAliasTextsForTrick() { return db.prepare(`
    SELECT alias_text FROM freestyle_trick_aliases WHERE trick_slug = ? AND alias_display = 1
    ORDER BY alias_text COLLATE NOCASE
  `); },

  // alias_slug -> canonical trick_slug for every alias, in one round trip. Lets
  // the browse-row media-coverage build fold a record whose trick_name slugifies
  // to an alias onto the canonical trick the rows are keyed by.
  get listAllAliasSlugs() { return db.prepare(`
    SELECT alias_slug, trick_slug FROM freestyle_trick_aliases
  `); },

  // Admin curation edit page: a trick's aliases with their slug, display text,
  // type, and public-display state, for listing, per-row editing and per-row
  // deletion.
  get listForCuration() { return db.prepare(`
    SELECT alias_slug, alias_text, alias_type, alias_display,
           source_id, provenance_note, display_reason, alias_origin_producer
    FROM freestyle_trick_aliases
    WHERE trick_slug = ?
    ORDER BY alias_text COLLATE NOCASE
  `); },

  // One alias row by its slug (the global primary key). Used by the admin curation
  // service to detect a slug collision before an insert and to capture the row's
  // text, type and display state for the audit entry before a change is applied.
  get getByAliasSlug() { return db.prepare(`
    SELECT alias_slug, alias_text, alias_type, alias_display, trick_slug,
           source_id, provenance_note, display_reason, alias_origin_producer
    FROM freestyle_trick_aliases
    WHERE alias_slug = ?
  `); },

  // Admin curation: add one alias row for a trick. alias_display is written
  // explicitly rather than taking the column default, so the class a curator picks
  // decides whether the alias reaches a reader. alias_slug is the global primary
  // key, so the service checks for collisions before inserting. Stamps created_at.
  //
  // Owned by the curator on creation, and stated rather than defaulted: the column
  // has no default precisely so that no writer can create a row whose owner nobody
  // decided. Provenance is supplied separately and may be a real source or none;
  // the source a curator cites has no bearing on who owns the row.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_trick_aliases
      (alias_slug, alias_text, trick_slug, alias_type, alias_display, source_id,
       provenance_note, display_reason, alias_origin_producer, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'curator-application',
            strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  `); },

  // Admin curation: set an existing alias's semantic class, its public-display
  // state, the reason for any divergence between them, and its provenance. Scoped
  // to the trick so an edit page can never retype another trick's alias by slug
  // alone.
  //
  // The reason travels in the same statement as the two fields it explains, so a
  // published exception and the note saying why it exists can never be written
  // apart or half-applied. Provenance travels with them rather than in a second
  // statement for the same reason, and because the service passes the row's
  // existing values through untouched when the curator did not edit them: a
  // judgement change must not be able to clear where an alias came from.
  //
  // Ownership moves to the curator on every successful edit. An editor that left
  // the row committed-owned would be an editor whose work the next refresh may
  // legally discard, which is the two-writer state this column exists to end.
  get updateClassForTrick() { return db.prepare(`
    UPDATE freestyle_trick_aliases
    SET alias_type = ?, alias_display = ?, display_reason = ?,
        source_id = ?, provenance_note = ?,
        alias_origin_producer = 'curator-application'
    WHERE alias_slug = ? AND trick_slug = ?
  `); },

  // Admin curation: remove one alias, scoped to its trick so an edit page can
  // never delete another trick's alias by slug alone.
  get deleteForTrick() { return db.prepare(`
    DELETE FROM freestyle_trick_aliases WHERE alias_slug = ? AND trick_slug = ?
  `); },
};

// The source registry (a small shared set of provenance sources). The admin
// curation attach form offers these; this surface does not create new ones.
export const freestyleTrickSources = {
  get listAll() { return db.prepare(`
    SELECT id, source_label FROM freestyle_trick_sources
    ORDER BY source_label COLLATE NOCASE
  `); },
  // Full rows for the admin provenance-source registry surface.
  get listForCuration() { return db.prepare(`
    SELECT id, source_type, source_label, source_url, retrieved_at, notes
    FROM freestyle_trick_sources
    ORDER BY id COLLATE NOCASE
  `); },
  get getById() { return db.prepare(`
    SELECT id, source_type, source_label, source_url, retrieved_at, notes
    FROM freestyle_trick_sources WHERE id = ?
  `); },
  // Create one registry source. The id is the curator-supplied permanent primary
  // key; the write and its audit entry commit in one transaction at the service.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_trick_sources (id, source_type, source_label, source_url, retrieved_at, notes)
    VALUES (?, ?, ?, ?, ?, ?)
  `); },
};

// Trick-to-source links, joined to the source registry. The admin curation edit
// page lists a trick's sources (with each link's assertions) and attaches or
// detaches links to the existing registry sources.
export const freestyleTrickSourceLinks = {
  get listForCuration() { return db.prepare(`
    SELECT l.source_id, s.source_label, s.source_type, s.source_url,
           l.external_url, l.asserted_adds
    FROM freestyle_trick_source_links l
    INNER JOIN freestyle_trick_sources s ON s.id = l.source_id
    WHERE l.trick_slug = ?
    ORDER BY s.source_label COLLATE NOCASE
  `); },

  // One link by its composite key, for the existence check before a detach and to
  // capture the link's fields for the deletion audit entry.
  get getLink() { return db.prepare(`
    SELECT trick_slug, source_id, external_url, external_ref, asserted_adds,
           asserted_notation, asserted_category, notes
    FROM freestyle_trick_source_links
    WHERE trick_slug = ? AND source_id = ?
  `); },

  // Admin curation: attach one registry source to a trick. external_ref,
  // asserted_notation, asserted_category, and notes stay NULL in this surface;
  // the composite primary key (trick_slug, source_id) is checked before insert.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_trick_source_links
      (trick_slug, source_id, external_ref, external_url,
       asserted_adds, asserted_notation, asserted_category, notes)
    VALUES (?, ?, NULL, ?, ?, NULL, NULL, NULL)
  `); },

  // Canonical creation from the funnel. Unlike the curation attach above, this
  // carries what the source itself stated in its own notation, which some
  // sources do and most do not. It records what a source claims about the trick
  // and is never the platform's own operational notation for it.
  get insertForPublication() { return db.prepare(`
    INSERT INTO freestyle_trick_source_links
      (trick_slug, source_id, external_ref, external_url,
       asserted_adds, asserted_notation, asserted_category, notes)
    VALUES (?, ?, NULL, ?, NULL, ?, NULL, NULL)
  `); },

  // Admin curation: detach one source link, scoped to its trick so an edit page
  // can never remove another trick's link by source id alone.
  get deleteForTrick() { return db.prepare(`
    DELETE FROM freestyle_trick_source_links WHERE trick_slug = ? AND source_id = ?
  `); },
};

export const freestyleMediaLinks = {
  // Per-trick media-coverage rows joined to source_id. One row per
  // (trick_slug, source_id) pair (deduped). A media row tagged with a
  // trick's '#slug' tag is coverage for that trick; mi.source_id carries
  // the tier the service classifies the chip on, and is NULL for a
  // member-uploaded clip, which is coverage exactly as a curator-published
  // clip is. Reading the linkable-video view rather than the bare table is
  // what keeps this answer identical to the trick detail page's.
  // is_tutorial answers what the clip is for, which the clip's own tags say and
  // the source id does not. It is an EXISTS over the clip's tags rather than a
  // second join, because a join would multiply each coverage row by its tag count.
  get listCoveredTrickSlugsWithSource() { return db.prepare(`
    SELECT DISTINCT
      ft.slug          AS slug,
      mi.source_id     AS source_id,
      EXISTS (
        SELECT 1 FROM media_tags ct
        INNER JOIN tags ctt ON ctt.id = ct.tag_id
        WHERE ct.media_id = mi.id AND ctt.tag_normalized = '#tutorial'
      )                AS is_tutorial
    FROM media_items_linkable_video mi
    INNER JOIN media_tags mt ON mt.media_id = mi.id
    INNER JOIN tags t        ON t.id        = mt.tag_id
    INNER JOIN freestyle_tricks ft ON ('#' || ft.slug) = t.tag_normalized
    WHERE ft.is_active = 1
  `); },
};

export interface FreestyleMediaCoveredSourceRow {
  slug:      string;
  // NULL for a member-uploaded clip: the source registry names curated
  // channels and series, and a member's own clip belongs to none of them.
  source_id: string | null;
  // 1 when the clip carries #tutorial. Every other curated trick clip carries
  // #demo or #record, and anything untagged counts as a demonstration: the
  // instructional claim is the one that has to be made rather than assumed.
  is_tutorial: number;
}


export interface FreestyleFamilyRow {
  slug:                      string;
  display_name:              string;
  parent_slug:               string | null;
  tier:                      'family_parent' | 'minor_lineage';
  sort_order:                number;
  hook:                      string | null;
  description:               string | null;
  plain_language_reading:    string | null;
  importance:                string | null;
  how_to_recognize_json:     string;
  related_family_slugs_json: string;
  shared_structure:          string | null;
  trick_page_note:           string | null;
}

export interface FreestyleFamilySublabelRow {
  label:       string;
  family_slug: string;
}

// The family roster and its folded labels. Read whole: the roster is a few dozen
// rows that nearly every freestyle page consults, so the service caches it and
// re-reads when the fingerprint below changes.
export const freestyleFamilies = {
  get listAll() { return db.prepare(`
    SELECT slug, display_name, parent_slug, tier, sort_order, hook, description,
           plain_language_reading, importance, how_to_recognize_json,
           related_family_slugs_json, shared_structure, trick_page_note
    FROM freestyle_families
    ORDER BY sort_order ASC, slug ASC
  `); },

  get listSublabels() { return db.prepare(`
    SELECT label, family_slug FROM freestyle_family_sublabels ORDER BY label ASC
  `); },

  // Changes whenever a family or folded-label row is added, removed or edited:
  // every edit bumps version, and an add or remove changes a count.
  get fingerprint() { return db.prepare(`
    SELECT (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at), '')
            FROM freestyle_families)
        || '|' ||
           (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at), '')
            FROM freestyle_family_sublabels) AS fp
  `); },

  // Whether any trick, active or held, carries this trick_family label; a label
  // folds into a family only if some trick is filed under it.
  get trickFamilyLabelExists() { return db.prepare(`
    SELECT 1 FROM freestyle_tricks WHERE trick_family = ? LIMIT 1
  `); },

  // The family editor's writes.
  get update() { return db.prepare(`
    UPDATE freestyle_families
    SET display_name = ?, parent_slug = ?, tier = ?, sort_order = ?, hook = ?, description = ?,
        plain_language_reading = ?, importance = ?, how_to_recognize_json = ?,
        related_family_slugs_json = ?, shared_structure = ?, trick_page_note = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE slug = ?
  `); },

  get deleteSublabelsOfFamily() { return db.prepare(`
    DELETE FROM freestyle_family_sublabels WHERE family_slug = ?
  `); },

  get insertSublabel() { return db.prepare(`
    INSERT INTO freestyle_family_sublabels
      (label, family_slug, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, 1)
  `); },
};

export interface FreestyleSetRow {
  slug:              string;
  display_name:      string;
  set_group:         string;
  sort_order:        number;
  formula:           string;
  explanation:       string;
  related_sets_json: string;
  held_from_list:    number;
}

// The freestyle sets. Read whole: a few dozen rows that the set pages, the
// encyclopedia, the operator pages and the media galleries consult, so the
// service caches them and re-reads when the fingerprint below changes.
export const freestyleSets = {
  get listAll() { return db.prepare(`
    SELECT slug, display_name, set_group, sort_order, formula, explanation,
           related_sets_json, held_from_list
    FROM freestyle_sets
    ORDER BY sort_order ASC, slug ASC
  `); },

  // Changes whenever a set is added or edited: every edit bumps version, and an
  // add changes the count.
  get fingerprint() { return db.prepare(`
    SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at), '') AS fp
    FROM freestyle_sets
  `); },

  // The highest display order in use; a new set goes after it, so it lands at
  // the end of its group.
  get maxSortOrder() { return db.prepare(`
    SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM freestyle_sets
  `); },

  // The set editor's writes.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_sets
      (slug, display_name, set_group, sort_order, formula, explanation, related_sets_json,
       held_from_list, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `); },

  get update() { return db.prepare(`
    UPDATE freestyle_sets
    SET display_name = ?, set_group = ?, formula = ?, explanation = ?, related_sets_json = ?,
        held_from_list = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE slug = ?
  `); },
};

export interface FreestyleGlossaryTermRow {
  slug:         string;
  term:         string;
  definition:   string;
  aliases_json: string;
  more_href:    string | null;
  more_label:   string | null;
}

// The A to Z glossary entries. Read whole: about a hundred short rows, read by the
// glossary page and the glossary editor. The page orders them when it shapes them.
export const freestyleGlossaryTerms = {
  get listAll() { return db.prepare(`
    SELECT slug, term, definition, aliases_json, more_href, more_label
    FROM freestyle_glossary_terms
    ORDER BY slug ASC
  `); },

  get getBySlug() { return db.prepare(`
    SELECT slug, term, definition, aliases_json, more_href, more_label
    FROM freestyle_glossary_terms
    WHERE slug = ?
  `); },

  // The glossary editor's writes.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_glossary_terms
      (slug, term, definition, aliases_json, more_href, more_label,
       created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `); },

  get update() { return db.prepare(`
    UPDATE freestyle_glossary_terms
    SET term = ?, definition = ?, aliases_json = ?, more_href = ?, more_label = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE slug = ?
  `); },

  get deleteBySlug() { return db.prepare(`
    DELETE FROM freestyle_glossary_terms WHERE slug = ?
  `); },
};

export interface FreestyleOperatorRow {
  slug:                 string;
  name:                 string;
  kind:                 string;
  definition:           string;
  decomposition:        string | null;
  decomposition_note:   string | null;
  worked_examples_json: string;
  source_note:          string | null;
  confirmation_pending: number;
  page_group:           string | null;
  page_order:           number | null;
}

// The freestyle operators. Read whole: a couple of dozen rows that the operators
// page, the modifier pages and the reference pages consult, so the service caches
// them and re-reads when the fingerprint below changes.
export const freestyleOperators = {
  get listAll() { return db.prepare(`
    SELECT slug, name, kind, definition, decomposition, decomposition_note,
           worked_examples_json, source_note, confirmation_pending, page_group, page_order
    FROM freestyle_operators
    ORDER BY slug ASC
  `); },

  // Changes whenever an operator is added or edited: every edit bumps version,
  // and an add changes the count.
  get fingerprint() { return db.prepare(`
    SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at), '') AS fp
    FROM freestyle_operators
  `); },

  // The operator editor's writes.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_operators
      (slug, name, kind, definition, decomposition, decomposition_note, worked_examples_json,
       source_note, confirmation_pending, page_group, page_order,
       created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `); },

  get update() { return db.prepare(`
    UPDATE freestyle_operators
    SET name = ?, kind = ?, definition = ?, decomposition = ?, decomposition_note = ?,
        worked_examples_json = ?, source_note = ?, confirmation_pending = ?, page_group = ?,
        page_order = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE slug = ?
  `); },
};

export const freestyleTrickModifiers = {
  get listAll() { return db.prepare(`
    SELECT slug, modifier_name, add_bonus, add_bonus_rotational, modifier_type, notes,
           beginner_note, browse_group, browse_order, browse_full_section
    FROM freestyle_trick_modifiers
    ORDER BY modifier_type ASC, modifier_name ASC
  `); },

  get getBySlug() { return db.prepare(`
    SELECT slug, modifier_name, add_bonus, add_bonus_rotational, modifier_type, notes,
           beginner_note, browse_group, browse_order, browse_full_section
    FROM freestyle_trick_modifiers
    WHERE slug = ?
  `); },

  // The modifier editor's writes. The registry is a reference catalogue that
  // carries its load time rather than the per-row audit stamps.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_trick_modifiers
      (slug, modifier_name, add_bonus, add_bonus_rotational, modifier_type, notes,
       beginner_note, loaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  get update() { return db.prepare(`
    UPDATE freestyle_trick_modifiers
    SET modifier_name = ?, add_bonus = ?, add_bonus_rotational = ?, modifier_type = ?, notes = ?,
        beginner_note = ?, browse_group = ?, browse_order = ?, browse_full_section = ?
    WHERE slug = ?
  `); },

  // Every trick linked to one modifier, with its stored ADD, its base trick's ADD
  // and each modifier it links, one row per (trick, linked modifier) pair. The
  // modifier editor recomputes each trick's ADD from these before an ADD change.
  get listLinkedTrickModifiers() { return db.prepare(`
    SELECT t.slug AS trick_slug, t.canonical_name AS canonical_name, t.adds AS adds,
           b.adds AS base_adds, l2.modifier_slug AS modifier_slug
    FROM freestyle_tricks t
    LEFT JOIN freestyle_tricks b ON b.slug = t.base_trick
    INNER JOIN freestyle_trick_modifier_links l2 ON l2.trick_slug = t.slug
    WHERE t.slug IN (SELECT trick_slug FROM freestyle_trick_modifier_links WHERE modifier_slug = ?)
    ORDER BY t.slug, l2.apply_order, l2.modifier_slug
  `); },

  // Modifier-grouped view of the trick dictionary. One row per
  // (modifier, trick) pair, ordered for service-side grouping. Excludes
  // pending tricks, modifier-category tricks (they're not display-tier),
  // and modifiers that have zero linked active tricks (filtered later in
  // the service when grouping). Drives /freestyle/tricks?view=modifier.
  get listTricksByModifier() { return db.prepare(`
    SELECT
      m.slug                  AS modifier_slug,
      m.modifier_name         AS modifier_name,
      m.modifier_type         AS modifier_type,
      m.add_bonus             AS add_bonus,
      m.add_bonus_rotational  AS add_bonus_rotational,
      t.slug                  AS trick_slug
    FROM freestyle_trick_modifier_links l
    INNER JOIN freestyle_trick_modifiers m ON m.slug = l.modifier_slug
    INNER JOIN freestyle_tricks t          ON t.slug = l.trick_slug
    WHERE
      t.is_active = 1
      AND (t.category IS NULL OR t.category != 'modifier')
    ORDER BY
      CASE m.modifier_type
        WHEN 'set'  THEN 0
        WHEN 'body' THEN 1
        ELSE 2
      END,
      m.modifier_name COLLATE NOCASE,
      l.apply_order,
      t.canonical_name COLLATE NOCASE
  `); },

  // Inverse of listTricksByModifier — modifier-link rows for ONE trick. Used
  // by the editorial-decomposition view-model in the notation-grammar panel.
  // Joins to freestyle_trick_modifiers so a single fetch carries the modifier
  // weight, type, and notes alongside the per-link apply order.
  get listLinksByTrickSlug() { return db.prepare(`
    SELECT
      m.slug                  AS modifier_slug,
      m.modifier_name         AS modifier_name,
      m.modifier_type         AS modifier_type,
      m.add_bonus             AS add_bonus,
      m.add_bonus_rotational  AS add_bonus_rotational,
      m.notes                 AS modifier_notes,
      m.beginner_note         AS beginner_note,
      l.apply_order           AS apply_order
    FROM freestyle_trick_modifier_links l
    INNER JOIN freestyle_trick_modifiers m ON m.slug = l.modifier_slug
    WHERE l.trick_slug = ?
    ORDER BY l.apply_order ASC
  `); },

  // Every modifier link across the active dictionary, as bare
  // (trick, modifier, apply_order) triples. Ordered by trick then apply_order
  // so a consumer rebuilding each trick's operator multiset keeps repeated
  // modifiers (distinct apply_order) as distinct instances. Drives the
  // structural-neighbors adjacency layer, which keys on the multiset.
  get listAllModifierLinks() { return db.prepare(`
    SELECT l.trick_slug    AS trick_slug,
           l.modifier_slug AS modifier_slug,
           l.apply_order   AS apply_order
    FROM freestyle_trick_modifier_links l
    INNER JOIN freestyle_tricks t ON t.slug = l.trick_slug
    WHERE t.is_active = 1
    ORDER BY l.trick_slug, l.apply_order ASC
  `); },

  // Active canonical tricks that carry ONE modifier, lowest ADD first. Drives
  // the "common tricks" list on the data-driven modifier detail (stub) page. A
  // trick may link one modifier at several apply orders and is still one example.
  get listActiveTricksByModifierSlug() { return db.prepare(`
    SELECT DISTINCT t.slug, t.canonical_name, t.adds, t.trick_family
    FROM freestyle_trick_modifier_links l
    INNER JOIN freestyle_tricks t ON t.slug = l.trick_slug
    WHERE l.modifier_slug = ?
      AND t.is_active = 1
      AND (t.category IS NULL OR t.category != 'modifier')
    ORDER BY t.adds ASC, t.canonical_name COLLATE NOCASE
  `); },
};

// Trick-to-modifier composition links. The admin curation edit page attaches or
// detaches these; the read side (listLinksByTrickSlug) lives on the modifier
// registry group above. The primary key is the full triple, so the same modifier
// may recur at another apply order and the collision check is on all three parts.
export const freestyleTrickModifierLinks = {
  // One link by its full triple, for the existence check before an attach or a
  // detach and to confirm the target belongs to the trick.
  get getLink() { return db.prepare(`
    SELECT trick_slug, modifier_slug, apply_order
    FROM freestyle_trick_modifier_links
    WHERE trick_slug = ? AND modifier_slug = ? AND apply_order = ?
  `); },

  // Admin curation: attach one registry modifier to a trick at an apply order.
  get insert() { return db.prepare(`
    INSERT INTO freestyle_trick_modifier_links (trick_slug, modifier_slug, apply_order)
    VALUES (?, ?, ?)
  `); },

  // Admin curation: detach one modifier link, scoped to the full triple so an edit
  // page can never remove a different link by trick and modifier alone.
  get deleteForTrick() { return db.prepare(`
    DELETE FROM freestyle_trick_modifier_links
    WHERE trick_slug = ? AND modifier_slug = ? AND apply_order = ?
  `); },
};

// One row per player credited in a freestyle result on an event whose results page
// is public, aggregate standings left out. A result names a player by historical
// record, by member account or by both, so a player is the record where one is
// known, directly or through the account's own link, and the account otherwise.
// Deleted and still-onboarding accounts resolve to nothing, so such a player keeps
// only the name the result recorded, as on the event's page; a deleted honoree's
// account still resolves, because their profile goes on publishing. An account-only
// player has no person_id and no country: neither is public. That player's name is
// the one on the latest result, which keeps two spellings one player.
const FREESTYLE_CREDITED_PLAYERS_SQL = `
    SELECT
      ere.id AS result_entry_id, ere.placement, erp.participant_order,
      e.title AS event_title, e.start_date, ed.division_class,
      COALESCE(hp.person_id, 'member:' || erp.member_id) AS player_key,
      hp.person_id,
      ${publicRecordSql('hp')} AS person_has_public_page,
      COALESCE(hp.person_name, FIRST_VALUE(erp.display_name) OVER (
        PARTITION BY hp.person_id, erp.member_id ORDER BY e.start_date DESC, erp.id DESC
      )) AS player_name,
      hp.country,
      COALESCE(m_via_hp.slug, m_linked.slug) AS member_slug,
      COALESCE(m_via_hp.is_honoree, m_linked.is_honoree) AS member_is_honoree
    FROM event_result_entry_participants AS erp
    JOIN event_result_entries AS ere ON ere.id = erp.result_entry_id
    JOIN events AS e ON e.id = ere.event_id
    JOIN event_disciplines AS ed ON ed.id = ere.discipline_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_linked
      ON m_linked.id = erp.member_id
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = COALESCE(erp.historical_person_id, m_linked.historical_person_id)
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_via_hp
      ON m_via_hp.historical_person_id = hp.person_id
    WHERE (erp.historical_person_id IS NOT NULL OR erp.member_id IS NOT NULL)
      AND e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
      AND ed.discipline_category = 'freestyle'
      AND ed.is_aggregate_standing = 0`;

// ---------------------------------------------------------------------------
// freestylePartnerships
//
// Freestyle doubles partnership data derived from canonical result tables.
// Filters to team_type='doubles' event_disciplines rows in the freestyle discipline,
// excluding trick contests, shred, circle, and timed categories.
// ---------------------------------------------------------------------------

export interface FreestylePartnershipRow {
  /** Null for a player known only by a member account. */
  person_id_a:      string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  person_has_public_page_a: number | null;
  person_name_a:    string;
  country_a:        string | null;
  member_slug_a:    string | null;
  member_is_honoree_a: number | null;
  person_id_b:      string | null;
  person_has_public_page_b: number | null;
  person_name_b:    string;
  country_b:        string | null;
  member_slug_b:    string | null;
  member_is_honoree_b: number | null;
  appearance_count: number;
  win_count:        number;
  podium_count:     number;
  first_year:       number | null;
  last_year:        number | null;
}

export const freestylePartnerships = {
  /** Every freestyle doubles pair with two or more appearances, most first.
   *  Excludes aggregate standings, trick/shred/circle contests and Unknown placeholders. */
  get listTopPartnerships() { return db.prepare(`
    WITH credited AS MATERIALIZED (${FREESTYLE_CREDITED_PLAYERS_SQL}
      AND ed.team_type = 'doubles'
      AND LOWER(ed.name) NOT LIKE '%sick%'
      AND LOWER(ed.name) NOT LIKE '%big trick%'
      AND LOWER(ed.name) NOT LIKE '%huge%'
      AND LOWER(ed.name) NOT LIKE '%combo%'
      AND LOWER(ed.name) NOT LIKE '%rewind%'
      AND LOWER(ed.name) NOT LIKE '%ironman%'
      AND LOWER(ed.name) NOT LIKE '%battle%'
      AND LOWER(ed.name) NOT LIKE '%circle%'
      AND LOWER(ed.name) NOT LIKE '%shred%'
      AND LOWER(ed.name) NOT LIKE '%30 second%'
      AND LOWER(ed.name) NOT LIKE '%timed consecutive%'
      AND LOWER(ed.name) NOT LIKE '%5-minute%'
    )
    SELECT
      a.person_id        AS person_id_a,
      a.person_has_public_page AS person_has_public_page_a,
      a.player_name      AS person_name_a,
      a.country          AS country_a,
      MAX(a.member_slug) AS member_slug_a,
      MAX(a.member_is_honoree) AS member_is_honoree_a,
      b.person_id        AS person_id_b,
      b.person_has_public_page AS person_has_public_page_b,
      b.player_name      AS person_name_b,
      b.country          AS country_b,
      MAX(b.member_slug) AS member_slug_b,
      MAX(b.member_is_honoree) AS member_is_honoree_b,
      COUNT(*)                                             AS appearance_count,
      SUM(CASE WHEN a.placement = 1 THEN 1 ELSE 0 END)     AS win_count,
      SUM(CASE WHEN a.placement <= 3 THEN 1 ELSE 0 END)    AS podium_count,
      MIN(CAST(SUBSTR(a.start_date, 1, 4) AS INTEGER))     AS first_year,
      MAX(CAST(SUBSTR(a.start_date, 1, 4) AS INTEGER))     AS last_year
    FROM credited AS a
    JOIN credited AS b ON b.result_entry_id = a.result_entry_id AND b.player_key > a.player_key
    WHERE a.participant_order IN (1, 2)
      AND b.participant_order IN (1, 2)
      AND a.player_name != 'Unknown'
      AND b.player_name != 'Unknown'
    GROUP BY a.player_key, b.player_key
    HAVING COUNT(*) >= 2
    ORDER BY appearance_count DESC, win_count DESC, last_year DESC, a.player_key, b.player_key
  `); },
};

// ---------------------------------------------------------------------------
// freestyleCompetition
//
// Results-derived freestyle competition data. Queries canonical tables only
// no freestyle-domain tables are written; this is a read-only projection.
//
// Row filter: a singles freestyle contest by its category and entry size, never by
// its name, because most contests are named for their format (Routines, Sick 3,
// Circle, Shred 30) and carry no "freestyle" in the name. Doubles, team contests,
// overall standings and intermediate or novice classes are not world titles.
//
// STATS FIREWALL: no evidence-class filtering needed here. These are canonical
// placement records, not enrichment data.
// ---------------------------------------------------------------------------
export interface FreestyleWorldChampionRow {
  /** Null for a player known only by a member account. */
  person_id:    string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  person_has_public_page: number | null;
  person_name:  string;
  country:      string | null;
  member_slug:  string | null;
  member_is_honoree: number | null;
  world_titles: number;
}

export const freestyleCompetition = {
  // Most freestyle-singles wins at events titled as World Championships. The title
  // must name a championship, so an event that only mentions the Worlds (a warm-up
  // held beside them) does not count.
  get listWorldChampions() { return db.prepare(`
    WITH credited AS (${FREESTYLE_CREDITED_PLAYERS_SQL}
      AND ed.team_type = 'singles'
    )
    SELECT
      person_id,
      person_has_public_page,
      player_name       AS person_name,
      country,
      MAX(member_slug)  AS member_slug,
      MAX(member_is_honoree) AS member_is_honoree,
      COUNT(DISTINCT result_entry_id) AS world_titles
    FROM credited
    WHERE COALESCE(division_class, 'open') NOT IN ('intermediate', 'novice')
      AND placement = 1
      AND lower(event_title) LIKE '%world%championship%'
    GROUP BY player_key
    ORDER BY world_titles DESC, player_name ASC, player_key ASC
    LIMIT 10
  `); },
};

// ---------------------------------------------------------------------------
// consecutiveKicksRecords
//
// Consecutive kicks records loaded from the curated CSV.
// ---------------------------------------------------------------------------

/** The four sections the public page reads, in the order it shows them. The admin
 *  editor accepts exactly these, so no saved record can fall outside the page. */
export const CONSECUTIVE_KICKS_SECTIONS = {
  worldRecords:  'Official World Records',
  highestScores: 'Highest Official Scores',
  progression:   'World Record Progression',
  milestones:    'Milestone Firsts',
} as const;

export interface ConsecutiveKicksRow {
  sort_order: number;
  section: string;
  subsection: string;
  discipline: string;
  year: string | null;
  rank: number | null;
  player_1: string | null;
  player_2: string | null;
  score: number | null;
  note: string | null;
  event_date: string | null;
  event_name: string | null;
  location: string | null;
}

export interface ConsecutiveHolderMatchRow {
  person_name: string;
  person_id: string;
  /** 1 when that record's page is public; otherwise only members can open it. */
  person_has_public_page: number | null;
  member_slug: string | null;
  member_is_honoree: number | null;
}

export const consecutiveKicksRecords = {
  get listWorldRecords() { return db.prepare(`
    SELECT sort_order, section, subsection, discipline, year, rank,
           player_1, player_2, score, note, event_date, event_name, location
    FROM consecutive_kicks_records
    WHERE section = '${CONSECUTIVE_KICKS_SECTIONS.worldRecords}'
    ORDER BY sort_order ASC
  `); },

  get listHighestScores() { return db.prepare(`
    SELECT sort_order, section, subsection, discipline, year, rank,
           player_1, player_2, score, note, event_date, event_name, location
    FROM consecutive_kicks_records
    WHERE section = '${CONSECUTIVE_KICKS_SECTIONS.highestScores}'
    ORDER BY sort_order ASC
  `); },

  get listProgression() { return db.prepare(`
    SELECT sort_order, section, subsection, discipline, year, rank,
           player_1, player_2, score, note, event_date, event_name, location
    FROM consecutive_kicks_records
    WHERE section = '${CONSECUTIVE_KICKS_SECTIONS.progression}'
    ORDER BY sort_order ASC
  `); },

  get listMilestones() { return db.prepare(`
    SELECT sort_order, section, subsection, discipline, year, rank,
           player_1, player_2, score, note, event_date, event_name, location
    FROM consecutive_kicks_records
    WHERE section = '${CONSECUTIVE_KICKS_SECTIONS.milestones}'
    ORDER BY sort_order ASC
  `); },

  // Every historical person whose stored name is exactly a record holder's
  // name, with whether their page is public and the
  // slug of the member who claimed them. The service decides which names link.
  get listHolderNameMatches() { return db.prepare(`
    WITH holders AS (
      SELECT player_1 AS holder_name FROM consecutive_kicks_records WHERE player_1 IS NOT NULL
      UNION
      SELECT player_2 FROM consecutive_kicks_records WHERE player_2 IS NOT NULL
    )
    SELECT hp.person_name, hp.person_id, ${publicRecordSql('hp')} AS person_has_public_page,
           m.slug AS member_slug, m.is_honoree AS member_is_honoree
    FROM holders AS h
    JOIN historical_persons AS hp
      ON hp.person_name = h.holder_name
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = hp.person_id
  `); },

  get countBySection() { return db.prepare(`
    SELECT section, COUNT(*) AS n
    FROM consecutive_kicks_records
    GROUP BY section
    ORDER BY MIN(sort_order)
  `); },

  // Admin curation browse: every row with its stable id and display position,
  // ordered so the service can group by section and then record type.
  get listAllForCuration() { return db.prepare(`
    SELECT id, sort_order, section, subsection, discipline, year, rank,
           player_1, player_2, score, note, event_date, event_name, location
    FROM consecutive_kicks_records
    ORDER BY section ASC, sort_order ASC
  `); },

  // Admin curation edit page: the editable fields of one row, keyed on the stable id.
  get getForCurationById() { return db.prepare(`
    SELECT id, sort_order, section, subsection, discipline, year, rank,
           player_1, player_2, score, note, event_date, event_name, location
    FROM consecutive_kicks_records
    WHERE id = ?
  `); },

  // The id of the row (if any) holding a given display position, so the service
  // can reject a duplicate sort_order inline before the write; the column's UNIQUE
  // constraint is the backstop.
  get getIdBySortOrder() { return db.prepare(`
    SELECT id FROM consecutive_kicks_records WHERE sort_order = ?
  `); },

  // Admin curation scalar edit: update the editable fields of one row (the id is
  // the identity key and stays fixed). Stamps updated_at.
  get updateForCuration() { return db.prepare(`
    UPDATE consecutive_kicks_records
    SET sort_order = ?, section = ?, subsection = ?, discipline = ?, year = ?,
        rank = ?, player_1 = ?, player_2 = ?, score = ?, note = ?,
        event_date = ?, event_name = ?, location = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id = ?
  `); },

  // Admin curation add: insert one new row. The service generates the id and
  // validates the same fields as an edit; created_at and updated_at are stamped.
  get insertForCuration() { return db.prepare(`
    INSERT INTO consecutive_kicks_records
      (id, sort_order, section, subsection, discipline, year, rank,
       player_1, player_2, score, note, event_date, event_name, location,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            strftime('%Y-%m-%dT%H:%M:%fZ','now'),
            strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  `); },

  // Admin curation remove: hard delete one row by its stable id.
  get deleteById() { return db.prepare(`
    DELETE FROM consecutive_kicks_records WHERE id = ?
  `); },
};

export const health = {
  // A row only when the schema is present. Opening a missing database file
  // creates an empty one, which answers SELECT 1 perfectly well, so a bare
  // reachability probe called a host with no data ready.
  get checkReady() { return db.prepare(`
    SELECT 1 AS is_ready FROM sqlite_master WHERE type = 'table' AND name = 'members'
  `); },
};

export interface MemberAuthRow {
  id: string;
  slug: string | null;
  display_name: string;
  password_hash: string;
  password_hash_version: number;
  password_version: number;
  is_admin: number;
  /** Read by the sign-in lookup only; set when an administrator restricted the account. */
  restricted_at?: string | null;
}

export interface MemberProfileRow {
  id: string;
  slug: string | null;
  display_name: string;
  bio: string;
  city: string | null;
  region: string | null;
  country: string | null;
  birth_date: string | null;
  phone: string | null;
  whatsapp: string | null;
  email_visibility: string;
  phone_visible: number;
  whatsapp_visible: number;
  searchable: number;
  gender: string | null;
  is_admin: number;
  is_hof: number;
  is_bap: number;
  is_board: number;
  first_competition_year: number | null;
  show_competitive_results: number;
  show_first_competition_year: number;
  show_gender: number;
  legacy_member_id: string | null;
  historical_person_id: string | null;
  login_email: string;
  /** Set only on an honoree's record, the one that outlives its account. */
  deleted_at: string | null;
  is_deceased: number;
  avatar_thumb_key: string | null;
  avatar_media_id: string | null;
  historical_person_name: string | null;
  historical_bap_nickname: string | null;
  historical_bap_induction_year: number | null;
  historical_hof_induction_year: number | null;
}

export interface MemberResultRow {
  event_id: string;
  event_title: string;
  start_date: string;
  city: string;
  event_region: string | null;
  event_country: string;
  event_tag_normalized: string;
  discipline_name: string | null;
  discipline_category: string | null;
  team_type: string | null;
  placement: number;
  score_text: string | null;
  participant_display_name: string;
  participant_person_id: string | null;
  /** 1 when that record's page is public; otherwise only members can open it. */
  participant_has_public_page: number | null;
  participant_member_slug: string | null;
  /** 1 when that member is an honoree, whose profile everyone can open. */
  participant_is_honoree: number | null;
  participant_member_id: string | null;
}

export interface MemberSearchRow {
  match_rank: number;
  id: string;
  slug: string;
  display_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  is_hof: number;
  is_bap: number;
  is_board: number;
  gender: string | null;
  show_gender: number;
  tier_status: string | null;
  is_active_player: number | null;
}

export interface IdentityLinksRow {
  legacy_member_id:       string | null;
  legacy_claimed_at:      string | null;
  historical_person_id:   string | null;
  historical_person_name: string | null;
}

export const account = {
  // The member's current membership tier. Param: (memberId).
  get findTierStatusById() { return db.prepare(`
    SELECT tier_status FROM member_tier_current WHERE member_id = ?
  `); },

  // Every profile read resolves through here, so it reads the rows whose record
  // still stands: live accounts, a deceased member whose contact scrub kept the
  // record honoring them, and an honoree, whose record is permanent and outlives
  // any erasure. A deleted or fully erased account has no credentials and so can
  // hold no session, which is what keeps the owner-profile and edit callers safe
  // on the same read.
  get findMemberBySlug() { return db.prepare(`
    SELECT
      m.id,
      m.slug,
      m.display_name,
      m.bio,
      m.city,
      m.region,
      m.country,
      m.birth_date,
      m.phone,
      m.whatsapp,
      m.email_visibility,
      m.phone_visible,
      m.whatsapp_visible,
      m.searchable,
      m.gender,
      m.is_admin,
      m.is_hof,
      m.is_bap,
      m.is_board,
      m.first_competition_year,
      m.show_competitive_results,
      m.show_first_competition_year,
      m.show_gender,
      m.legacy_member_id,
      m.historical_person_id,
      m.login_email,
      m.deleted_at,
      m.is_deceased,
      mi.s3_key_thumb AS avatar_thumb_key,
      mi.id           AS avatar_media_id,
      hp.person_name AS historical_person_name,
      hp.bap_nickname AS historical_bap_nickname,
      hp.bap_induction_year AS historical_bap_induction_year,
      hp.hof_induction_year AS historical_hof_induction_year
    FROM members_of_record AS m
    LEFT JOIN media_items AS mi
      ON mi.id = m.avatar_media_id
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = m.historical_person_id
    WHERE m.slug = ?
  `); },

  get getIsAdmin() { return db.prepare(`
    SELECT is_admin FROM members_active
    WHERE id = ? AND personal_data_purged_at IS NULL
  `); },

  // Used by the onboarding wizard to decide whether the legacy_claim task is
  // already satisfied. Either link being non-null counts as "linked" because
  // the merge writes both together when the legacy row carries an HP back-link.
  get findLegacyAndHpIdsById() { return db.prepare(`
    SELECT legacy_member_id, historical_person_id
      FROM members_active
     WHERE id = ?
       AND personal_data_purged_at IS NULL
  `); },

  // Used by support-flow email replies: fetch the member's login email + slug
  // for resolution notifications. Excludes purged members. It also reaches a
  // prospective member, whose own request mail must arrive; an admin
  // page reading it names and links the person only when is_nameable is 1.
  get findContactInfoById() { return db.prepare(`
    SELECT m.id, m.slug, m.display_name, m.login_email, ${notPendingSql('m')} AS is_nameable
    FROM members_active AS m
    WHERE m.id = ? AND m.personal_data_purged_at IS NULL
  `); },

  // What a member can be recognised by in text they wrote, so the reader can
  // take them out of it. The bare table on purpose: a deleted account keeps its
  // details until it is erased, and must be taken out just the same.
  get findOwnIdentifiersById() { return db.prepare(`
    SELECT slug, display_name, real_name, login_email
      FROM members
     WHERE id = ? AND personal_data_purged_at IS NULL
  `); },

  // A signed-in member's profile slug, for a link a page shapes to their own
  // profile (the membership section a join refusal points at).
  get findOwnSlugById() { return db.prepare(`
    SELECT slug FROM members_onboarded WHERE id = ?
  `); },

  // Recipient lookup for automated member notifications (tier change, honor
  // congratulation, vouch confirmation). Excludes the deceased so a posthumous
  // honor or an admin correction on a deceased member's record sends no mail to
  // an address no one reads, alongside the purged exclusion.
  get findNotificationContactById() { return db.prepare(`
    SELECT id, slug, display_name, login_email
    FROM members_active
    WHERE id = ? AND personal_data_purged_at IS NULL AND is_deceased = 0
  `); },

  // Why a notification had nobody to go to: a deceased member is sent nothing
  // by design, which is not the fault a missing address is.
  get findDeceasedById() { return db.prepare(`
    SELECT 1 AS x FROM members WHERE id = ? AND is_deceased = 1
  `); },

  // Deliverability of the exact mailbox an outbox enqueue is about to write
  // to. Address-keyed rather than member-keyed, because bounce and complaint
  // state is a property of the mailbox, and some flows deliberately write to
  // an address that is not the recipient member's login email.
  get emailStatusByNormalizedLoginEmail() { return db.prepare(`
    SELECT id, email_status
    FROM members_active
    WHERE login_email_normalized = ?
  `); },

  // The member's own login mailbox and its deliverability, read when they ask
  // to resume mail to it or turn a mailing back on.
  get emailRecoveryStateById() { return db.prepare(`
    SELECT id, login_email, login_email_normalized, email_status
    FROM members_active
    WHERE id = ?
  `); },

  // Current admins for the admin-roles management page: id plus the fields the
  // page renders (display name and the profile slug), ordered for a stable list.
  // Everyone who holds the role, a deceased administrator whose contact details
  // are cleared included, because this list is where the role is revoked. An
  // admin still onboarding is not yet a member, so is not named here.
  get listAdminsForDisplay() { return db.prepare(`
    SELECT id, slug, display_name FROM members_onboarded
    WHERE is_admin = 1
    ORDER BY display_name COLLATE NOCASE
  `); },

  // The administrators a work area may be given to. Unlike the role list above
  // it leaves out one whose personal data is erased: nobody is there to own it.
  get listAdminsForAreaOwner() { return db.prepare(`
    SELECT id, display_name FROM members_onboarded
    WHERE is_admin = 1
      AND personal_data_purged_at IS NULL
    ORDER BY display_name COLLATE NOCASE
  `); },

  // Resolve an admin-entered member key (slug or id) to an active member, for
  // admin tooling that names a target by either handle, and for the member's
  // own questions page, which only a member reaches. A registrant still
  // onboarding is not a member, so the key resolves to nothing for them.
  get findActiveMemberByKey() { return db.prepare(`
    SELECT id, slug, display_name FROM members_onboarded WHERE slug = ? OR id = ?
  `); },

  // The member an administrator chose in a member picker, by id alone: a slug
  // or profile address is never accepted in its place. A registrant still
  // onboarding is not a member, so the id resolves to nothing for them.
  get findActiveMemberById() { return db.prepare(`
    SELECT id, slug, display_name, city, region, country FROM members_onboarded WHERE id = ?
  `); },

  // The recorded name parts, for the surname gate. Reads members rather than a
  // visibility view because the gate runs for members in every account state,
  // including one being disputed.
  get findNamePartsById() { return db.prepare(`
    SELECT family_name, given_names, real_name FROM members WHERE id = ?
  `); },

  // Which picture, if any, the member's profile is currently showing. The
  // pointer rather than the avatar media row, because a taken-down picture
  // keeps its row and is detached by clearing this.
  get findMemberAvatarPointer() { return db.prepare(`
    SELECT avatar_media_id FROM members WHERE id = ?
  `); },

  // The whole member row an administrator's member record renders, plus the
  // names its correction rewrites. Reads the bare members table rather than a
  // visibility view: the record exists to reach members the member-facing views
  // exclude by design, including opted-out, deceased, and soft-deleted accounts.
  // `account_erased` tells a full erasure from the contact cleanup a deceased
  // member's record also gets: both stamp personal_data_purged_at, and only the
  // erasure ledger says which one ran.
  get findMemberForAdminRecord() { return db.prepare(`
    SELECT id, slug, created_at,
           EXISTS (
             SELECT 1 FROM erasure_log el
             WHERE el.entity_type = 'member' AND el.entity_id = members.id
               AND el.erasure_kind = 'account_pii_purge'
           ) AS account_erased,
           login_email, email_verified_at, email_status, last_login_at,
           family_name, given_names, real_name, display_name,
           city, region, country, gender, birth_date, phone, whatsapp,
           bio, email_visibility, phone_visible, whatsapp_visible,
           first_competition_year, show_competitive_results,
           show_first_competition_year, show_gender,
           searchable, is_admin, is_system, is_board, is_hof, is_bap,
           is_deceased, deceased_at,
           restricted_at, restriction_reason, restricted_until,
           deleted_at, deletion_grace_expires_at, personal_data_purged_at,
           legacy_member_id, historical_person_id, ifpa_join_date
    FROM members
    WHERE id = ?
  `); },

  // Move a member's profile URL. Separate from the name write above, because
  // the two are separate corrections and a slug carries derived copies a name
  // does not.
  get updateMemberSlug() { return db.prepare(`
    UPDATE members
    SET slug       = ?,
        updated_at = ?,
        updated_by = ?,
        version    = version + 1
    WHERE id = ?
  `); },

  // Replace a member's login email. The new address has bounced nothing, so the
  // delivery state starts afresh, and the version bump ends every session.
  get updateLoginEmail() { return db.prepare(`
    UPDATE members
    SET login_email            = ?,
        login_email_normalized = ?,
        email_status           = 'ok',
        password_version       = password_version + 1,
        updated_at             = ?,
        updated_by             = ?,
        version                = version + 1
    WHERE id = ?
  `); },

  // The member's uploader tag, which every upload of theirs carries and every
  // gallery of theirs keys its criteria on.
  get findUploaderTag() { return db.prepare(`
    SELECT id, tag_normalized FROM tags WHERE tag_normalized = ?
  `); },

  // Rename that tag in place, keeping its id. Every media_tags and
  // member_gallery_tags row references the tag by id, so all of them follow
  // this one write and nothing needs re-pointing.
  get renameUploaderTag() { return db.prepare(`
    UPDATE tags
    SET tag_normalized = ?, tag_display = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // media_tags keeps its own copy of the tag text for display, which the rename
  // above would otherwise leave reading the member's old address.
  get refreshMediaTagDisplay() { return db.prepare(`
    UPDATE media_tags
    SET tag_display = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE tag_id = ?
  `); },

  // Rewrite the recorded legal name and the display name together. The profile
  // slug is deliberately absent: correcting it is its own action, above.
  get updateMemberNames() { return db.prepare(`
    UPDATE members
    SET family_name             = ?,
        given_names             = ?,
        real_name               = ?,
        display_name            = ?,
        display_name_normalized = ?,
        updated_at              = ?,
        updated_by              = ?,
        version                 = version + 1
    WHERE id = ?
  `); },

  // Resolve an admin's free-text member handle to member ids for the payments
  // search: an exact id, slug, or login email, or a display-name fragment. Reads
  // the full members table rather than a visibility view because it is an
  // admin-only surface and a payment can belong to a since-departed member.
  // Params: (nameAsTyped, id, slug, normalizedEmail, limit).
  get findMemberIdsForAdminSearch() { return db.prepare(`
    SELECT id, name_match(display_name_normalized, ?) AS match_rank FROM members AS m
    WHERE (match_rank > 0
       OR id = ?
       OR slug = ?
       OR login_email_normalized = ?)
      AND ${notPendingSql('m')}
    ORDER BY match_rank = 1, display_name_normalized, id
    LIMIT ?
  `); },

  get findIdentityLinks() { return db.prepare(`
    SELECT
      m.legacy_member_id,
      lm.claimed_at  AS legacy_claimed_at,
      m.historical_person_id,
      hp.person_name AS historical_person_name
    -- Reads every member, not only live ones. A soft-deleted account is one of
    -- the states the administrator member record exists to reach, and its
    -- identity links are part of what an administrator opens that record to see.
    -- An erased account has no links left to show, which the erasure condition
    -- below keeps true rather than assumed. A deceased member whose contact
    -- details alone were cleared still holds theirs.
    FROM members AS m
    LEFT JOIN legacy_members AS lm
      ON lm.legacy_member_id = m.legacy_member_id
    LEFT JOIN historical_persons AS hp
      ON hp.person_id = m.historical_person_id
    WHERE m.id = ? AND ${notErasedSql('m')}
  `); },

  get listResultsByMemberId() { return db.prepare(`
    SELECT
      e.id                        AS event_id,
      e.title                     AS event_title,
      e.start_date,
      e.city,
      e.region                    AS event_region,
      e.country                   AS event_country,
      t.tag_normalized            AS event_tag_normalized,
      ed.name                     AS discipline_name,
      ed.discipline_category,
      ed.team_type,
      ere.placement,
      ere.score_text,
      erp_co.display_name         AS participant_display_name,
      erp_co.historical_person_id AS participant_person_id,
      ${publicRecordByIdSql('erp_co.historical_person_id')} AS participant_has_public_page,
      COALESCE(m_co_linked.slug, m_co_via_hp.slug) AS participant_member_slug,
      COALESCE(m_co_linked.is_honoree, m_co_via_hp.is_honoree) AS participant_is_honoree,
      erp_co.member_id           AS participant_member_id
    FROM event_result_entry_participants AS erp_me
    JOIN event_result_entries AS ere
      ON ere.id = erp_me.result_entry_id
    JOIN events AS e
      ON e.id = ere.event_id
    JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN event_disciplines AS ed
      ON ed.id = ere.discipline_id
    JOIN event_result_entry_participants AS erp_co
      ON erp_co.result_entry_id = ere.id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_linked
      ON m_co_linked.id = erp_co.member_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_via_hp
      ON m_co_via_hp.historical_person_id = erp_co.historical_person_id
    WHERE erp_me.member_id = ?
    ORDER BY
      e.start_date DESC,
      COALESCE(ed.sort_order, 0) ASC,
      COALESCE(ed.name, '') COLLATE NOCASE ASC,
      ere.placement ASC,
      erp_co.participant_order ASC
  `); },

  get listResultsByLegacyMemberId() { return db.prepare(`
    SELECT
      e.id                        AS event_id,
      e.title                     AS event_title,
      e.start_date,
      e.city,
      e.region                    AS event_region,
      e.country                   AS event_country,
      t.tag_normalized            AS event_tag_normalized,
      ed.name                     AS discipline_name,
      ed.discipline_category,
      ed.team_type,
      ere.placement,
      ere.score_text,
      erp_co.display_name         AS participant_display_name,
      erp_co.historical_person_id AS participant_person_id,
      ${publicRecordByIdSql('erp_co.historical_person_id')} AS participant_has_public_page,
      COALESCE(m_co_linked.slug, m_co_via_hp.slug) AS participant_member_slug,
      COALESCE(m_co_linked.is_honoree, m_co_via_hp.is_honoree) AS participant_is_honoree,
      erp_co.member_id           AS participant_member_id
    FROM event_result_entry_participants AS erp_me
    JOIN historical_persons AS hp
      ON hp.person_id = erp_me.historical_person_id
    JOIN event_result_entries AS ere
      ON ere.id = erp_me.result_entry_id
    JOIN events AS e
      ON e.id = ere.event_id
    JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN event_disciplines AS ed
      ON ed.id = ere.discipline_id
    JOIN event_result_entry_participants AS erp_co
      ON erp_co.result_entry_id = ere.id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_linked
      ON m_co_linked.id = erp_co.member_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_via_hp
      ON m_co_via_hp.historical_person_id = erp_co.historical_person_id
    WHERE hp.legacy_member_id = ?
    ORDER BY
      e.start_date DESC,
      COALESCE(ed.sort_order, 0) ASC,
      COALESCE(ed.name, '') COLLATE NOCASE ASC,
      ere.placement ASC,
      erp_co.participant_order ASC
  `); },

  /**
   * The same member-profile result rows, reached by the claimed historical
   * person rather than by an old-site account.
   *
   * A member who claimed an archival identity that never had an account has no
   * legacy_member_id to look up, so the account-keyed statement above cannot
   * find them and their profile renders empty while the archive holds their
   * results. This is that statement with one predicate changed: it keys on the
   * participant's person directly, which also makes the join to
   * historical_persons unnecessary, since nothing but that filter used it.
   *
   * Column set and ordering are identical on purpose. The profile's grouping
   * consumes MemberResultRow, and a second shape here would mean a second shape
   * to keep in step every time the first one moves.
   *
   * Deliberately not the public player-page statement, which filters on the same
   * predicate but carries a different column set: it adds the event_disciplines sort
   * order and the participant order and omits the co-competitor's member id,
   * which is what links a teammate to their profile here.
   */
  get listResultsByPersonAnchor() { return db.prepare(`
    SELECT
      e.id                        AS event_id,
      e.title                     AS event_title,
      e.start_date,
      e.city,
      e.region                    AS event_region,
      e.country                   AS event_country,
      t.tag_normalized            AS event_tag_normalized,
      ed.name                     AS discipline_name,
      ed.discipline_category,
      ed.team_type,
      ere.placement,
      ere.score_text,
      erp_co.display_name         AS participant_display_name,
      erp_co.historical_person_id AS participant_person_id,
      ${publicRecordByIdSql('erp_co.historical_person_id')} AS participant_has_public_page,
      COALESCE(m_co_linked.slug, m_co_via_hp.slug) AS participant_member_slug,
      COALESCE(m_co_linked.is_honoree, m_co_via_hp.is_honoree) AS participant_is_honoree,
      erp_co.member_id           AS participant_member_id
    FROM event_result_entry_participants AS erp_me
    JOIN event_result_entries AS ere
      ON ere.id = erp_me.result_entry_id
    JOIN events AS e
      ON e.id = ere.event_id
    JOIN tags AS t
      ON t.id = e.hashtag_tag_id
    LEFT JOIN event_disciplines AS ed
      ON ed.id = ere.discipline_id
    JOIN event_result_entry_participants AS erp_co
      ON erp_co.result_entry_id = ere.id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_linked
      ON m_co_linked.id = erp_co.member_id
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m_co_via_hp
      ON m_co_via_hp.historical_person_id = erp_co.historical_person_id
    WHERE erp_me.historical_person_id = ?
    ORDER BY
      e.start_date DESC,
      COALESCE(ed.sort_order, 0) ASC,
      COALESCE(ed.name, '') COLLATE NOCASE ASC,
      ere.placement ASC,
      erp_co.participant_order ASC
  `); },

  // Params: the name as typed; limit.
  get searchMembers() { return db.prepare(`
    SELECT name_match(m.display_name_normalized, ?) AS match_rank,
           m.id, m.slug, m.display_name, m.city, m.region, m.country, m.is_hof, m.is_bap, m.is_board,
           m.gender, m.show_gender,
           s.tier_status, s.is_active_player
    FROM members_searchable m
    LEFT JOIN member_membership_status_current s ON s.member_id = m.id
    WHERE match_rank > 0
    ORDER BY match_rank = 1, m.display_name_normalized, m.id
    LIMIT ?
  `); },

  // The same search over every live, onboarded member, those who turned search
  // off included, for an administrator's own form. Params: the name as typed; limit.
  get searchMembersForAdministrator() { return db.prepare(`
    SELECT name_match(m.display_name_normalized, ?) AS match_rank,
           m.id, m.slug, m.display_name, m.city, m.region, m.country, m.is_hof, m.is_bap, m.is_board,
           m.gender, m.show_gender,
           s.tier_status, s.is_active_player
    FROM members_onboarded m
    LEFT JOIN member_membership_status_current s ON s.member_id = m.id
    WHERE match_rank > 0 AND m.is_deceased = 0
    ORDER BY match_rank = 1, m.display_name_normalized, m.id
    LIMIT ?
  `); },

  // An administrator clearing a member's biography: the one write to the bio
  // that is not the member's own, and it can only empty it, never set words.
  // Params: (nowIso, actorId, memberId).
  get clearMemberBio() { return db.prepare(`
    UPDATE members
    SET bio = '', updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND COALESCE(bio, '') <> ''
  `); },

  get updateMemberProfile() { return db.prepare(`
    UPDATE members
    SET
      bio                        = ?,
      city                       = ?,
      region                     = ?,
      country                    = ?,
      phone                      = ?,
      whatsapp                   = ?,
      birth_date                 = ?,
      email_visibility           = ?,
      phone_visible              = ?,
      whatsapp_visible           = ?,
      searchable                 = ?,
      -- The set-aside year belongs to the year the claim wrote, so a save that
      -- changes the year drops it. The new year is passed twice.
      claim_replaced_first_competition_year = CASE
        WHEN first_competition_year IS ? THEN claim_replaced_first_competition_year
        ELSE NULL END,
      first_competition_year     = ?,
      show_competitive_results   = ?,
      show_first_competition_year = ?,
      show_gender                = ?,
      gender                     = COALESCE(?, gender),
      updated_at                 = ?,
      updated_by                 = ?,
      version                    = version + 1
    WHERE id = ?
  `); },

  // What a member chose to show of the contact details people reach them by.
  get findContactSettingsById() { return db.prepare(`
    SELECT email_visibility, whatsapp, whatsapp_visible FROM members WHERE id = ?
  `); },

  // A member agreeing to be reachable: their email shows to signed-in members,
  // and their WhatsApp too when they agreed to that; otherwise it is untouched.
  // Params: (showWhatsapp 0|1, nowIso, updatedBy, memberId).
  get showContactToMembers() { return db.prepare(`
    UPDATE members
    SET email_visibility = 'members',
        whatsapp_visible = CASE WHEN ? = 1 THEN 1 ELSE whatsapp_visible END,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // The date on its own, for a surface that offers it back for correction
  // without loading the whole profile around it.
  get findBirthDateById() { return db.prepare(`
    SELECT birth_date FROM members WHERE id = ?
  `); },

  // The date on its own, for the answer a member gives to an administrator's
  // question about it. The profile update rewrites every editable field and
  // would need values for all of them; this one carries only what was asked.
  get updateMemberBirthDate() { return db.prepare(`
    UPDATE members
    SET birth_date = ?,
        updated_at = ?,
        updated_by = 'member',
        version    = version + 1
    WHERE id = ?
  `); },

  get updateMemberPersonalDetails() { return db.prepare(`
    UPDATE members
    SET
      city                        = ?,
      region                      = ?,
      country                     = ?,
      birth_date                  = ?,
      gender                      = ?,
      claim_replaced_first_competition_year = CASE
        WHEN first_competition_year IS ? THEN claim_replaced_first_competition_year
        ELSE NULL END,
      first_competition_year      = ?,
      show_first_competition_year = ?,
      updated_at                  = ?,
      updated_by                  = 'onboarding_wizard',
      version                     = version + 1
    WHERE id = ?
  `); },

  get findPersonalDetails() { return db.prepare(`
    SELECT city, region, country, birth_date, gender,
           first_competition_year, show_first_competition_year,
           show_competitive_results
    FROM members_active WHERE id = ?
  `); },

  get updateMemberShowCompetitiveResults() { return db.prepare(`
    UPDATE members
    SET
      show_competitive_results = ?,
      updated_at               = ?,
      updated_by               = 'onboarding_wizard',
      version                  = version + 1
    WHERE id = ?
  `); },

  // Whether the account may still be deleted, by its holder or an administrator, read before
  // anything irreversible happens. An administrator is refused: the platform
  // does not let anyone drop their own administrator role, so an administrator
  // who deleted their account would take the role out of reach of every screen
  // that manages it while leaving the row behind. The honor flags ride along
  // because they decide how much of the record keeps publishing afterwards.
  // The platform's own account is exempt from erasure, so it is never found
  // here and no deletion can reach it.
  get readForDeletionRequest() { return db.prepare(`
    SELECT id, display_name, login_email, is_admin, is_system, is_hof, is_bap, deleted_at
    FROM members
    WHERE id = ? AND is_system = 0
  `); },

  // The soft delete itself. The grace expiry is stored for the administrator
  // record to display; the purge scan recomputes its own cutoff from deleted_at
  // and the configured window, so a later change to that window moves the real
  // deadline and this column is a snapshot of what the member was told.
  //
  // The deleted_at IS NULL guard makes the write decide a double submit: the
  // second one changes no row and the caller sees it did not win.
  get softDeleteMember() { return db.prepare(`
    UPDATE members
    SET
      deleted_at                = ?,
      deleted_by                = ?,
      deletion_requested_at     = ?,
      deletion_grace_expires_at = ?,
      updated_at                = ?,
      updated_by                = ?,
      version                   = version + 1
    WHERE id = ? AND deleted_at IS NULL
  `); },

  // Every media row the member uploaded, with the object keys deletion has to
  // remove from storage. Unfiltered by moderation state or avatar flag on
  // purpose: the member is taking all of it with them, including an item an
  // administrator has hidden, whose bytes are still stored and still served to
  // anyone holding their address. `counts_in_tag_stats` marks the items a
  // hashtag's usage count includes, the only ones deletion may subtract.
  get listOwnedMediaForDeletion() { return db.prepare(`
    SELECT id, s3_key_thumb, s3_key_display,
           (moderation_status = 'active' AND is_avatar = 0) AS counts_in_tag_stats
    FROM media_items
    WHERE uploader_member_id = ?
    ORDER BY id
  `); },

  // The member's galleries, the default Personal Gallery included. Account
  // deletion is the one path that may take the default one: the gallery-delete
  // primitive refuses it because deleting it would strand a member who still
  // has media to manage, and a member who is leaving has neither.
  get listOwnedGalleryIdsForDeletion() { return db.prepare(`
    SELECT id FROM member_galleries
    WHERE owner_member_id = ?
    ORDER BY id
  `); },

  // Events this member organizes that would have no organizer left once they
  // stop being one, by deleting their account or by dying. The organizer row
  // itself stays, so historical attribution survives the way a club leadership
  // row does; what decides the matter is whether any other organizer is still a
  // live, non-deceased member.
  get listEventsLosingLastOrganizer() { return db.prepare(`
    SELECT eo.event_id AS event_id, e.title AS event_title
    FROM event_organizers AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    WHERE eo.member_id = ?
      AND NOT EXISTS (
        SELECT 1
        FROM event_organizers_current AS other
        WHERE other.event_id = eo.event_id
          AND other.member_id <> eo.member_id
      )
    ORDER BY eo.event_id
  `); },
};

export const registration = {
  get checkEmailExists() { return db.prepare(`
    SELECT 1 AS exists_flag
    FROM members
    WHERE login_email_normalized = ?
      AND personal_data_purged_at IS NULL
  `); },

  // The existing account behind a duplicate registration, so the "account
  // already exists" notice reaches the real registered address. Matches any
  // non-purged member (verified or not), the same set checkEmailExists gates.
  get findForDuplicateNotice() { return db.prepare(`
    SELECT id, login_email, email_verified_at, password_hash
    FROM members
    WHERE login_email_normalized = ?
      AND personal_data_purged_at IS NULL
    LIMIT 1
  `); },

  get checkSlugExists() { return db.prepare(`
    SELECT 1 AS exists_flag
    FROM members
    WHERE slug = ?
  `); },

  get insertMember() { return db.prepare(`
    INSERT INTO members (
      id, slug,
      login_email, login_email_normalized, email_verified_at,
      password_hash, password_hash_version, password_changed_at,
      family_name, given_names, real_name, display_name, display_name_normalized,
      gender, bylaws_agreed_at,
      searchable,
      created_at, created_by, updated_at, updated_by, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'registration', ?, 'registration', 1)
  `); },

  get setAdminFlagOnRegister() { return db.prepare(`
    UPDATE members
       SET is_admin   = 1,
           updated_at = ?,
           updated_by = 'register_admin_bootstrap',
           version    = version + 1
     WHERE id = ?
  `); },

  // Production bootstrap grant to the one member the operator named. It does not
  // ask whether anyone else holds the role: nothing clears the flag except
  // another admin's revoke, so an administrator who is lost still holds it, and
  // that is when this grant is needed. A claimant who already holds the role
  // changes zero rows, so a second concurrent claim grants nothing.
  get grantFirstAdmin() { return db.prepare(`
    UPDATE members
       SET is_admin   = 1,
           updated_at = ?,
           updated_by = 'register_admin_bootstrap',
           version    = version + 1
     WHERE id = ?
       AND is_admin = 0
       AND deleted_at IS NULL
       AND is_deceased = 0
       AND restricted_at IS NULL
  `); },
};

export const auth = {
  get findUnverifiedMemberByEmail() { return db.prepare(`
    SELECT m.id, m.login_email
    FROM members_active AS m
    WHERE m.login_email_normalized = ?
      AND m.email_verified_at IS NULL
      AND m.is_deceased = 0
  `); },

  get markEmailVerified() { return db.prepare(`
    UPDATE members
    SET email_verified_at = ?,
        updated_at        = ?,
        updated_by        = 'system',
        version           = version + 1
    WHERE id = ? AND email_verified_at IS NULL
  `); },

  // A restricted account gets no session from a verification link either.
  get findMemberForSessionAfterVerify() { return db.prepare(`
    SELECT id, slug, login_email, real_name, password_version, is_admin, birth_date
    FROM members_active
    WHERE id = ?
      AND is_deceased = 0
      AND restricted_at IS NULL
  `); },

  // The account a reset link sets a new password on. A restricted account is
  // included: the reset opens no session, and the restriction is shown to the
  // person when they log in.
  get findAccountToReset() { return db.prepare(`
    SELECT login_email, password_version
    FROM members_active
    WHERE id = ?
      AND is_deceased = 0
  `); },

  // A member's id by login address, for naming the member in a login lockout
  // row. Reads the onboarded view so a prospective member or a deleted account
  // is not a member here.
  get findOnboardedMemberIdByEmail() { return db.prepare(`
    SELECT id FROM members_onboarded WHERE login_email_normalized = ?
  `); },

  get findMemberByEmail() { return db.prepare(`
    SELECT
      m.id,
      m.slug,
      m.display_name,
      m.password_hash,
      m.password_hash_version,
      m.password_version,
      m.is_admin,
      m.restricted_at
    FROM members_active AS m
    WHERE
      m.login_email_normalized = ?
      AND m.email_verified_at IS NOT NULL
      AND m.is_deceased = 0
  `); },

  // The account a password-reset request reaches. Unlike the login lookup it
  // includes an account whose email is not verified yet: the reset link is
  // emailed to that address, so completing the reset proves the address the
  // same way the verification link does, and it is how a registrant who lost
  // the verification email gets back in. The link goes to the address stored
  // here, never to the spelling the visitor typed.
  get findAccountForPasswordReset() { return db.prepare(`
    SELECT
      m.id,
      m.login_email,
      m.slug,
      m.display_name,
      m.password_hash,
      m.password_hash_version,
      m.password_version,
      m.is_admin
    FROM members_active AS m
    WHERE
      m.login_email_normalized = ?
      AND m.is_deceased = 0
  `); },

  // Replaces a hash made under an older scheme with one under the current
  // scheme. Matched on the hash it replaces, so a password changed between the
  // sign-in's read and this write is never overwritten. The session counter is
  // left alone: the password is the same, so no session ends.
  get updatePasswordHash() { return db.prepare(`
    UPDATE members
    SET password_hash         = ?,
        password_hash_version = ?,
        updated_at            = ?,
        updated_by            = 'system',
        version               = version + 1
    WHERE id = ? AND password_hash = ?
  `); },

  get findMemberForSession() { return db.prepare(`
    SELECT
      m.id,
      m.slug,
      m.display_name,
      m.password_version,
      m.is_admin
    FROM members_active AS m
    WHERE m.id = ?
      AND m.email_verified_at IS NOT NULL
      AND m.is_deceased = 0
      AND m.restricted_at IS NULL
  `); },

  // Look a member up by slug for session issuance. Returns the same row shape
  // as findMemberForSession. Used by the persona-switch route
  // (GET /dev/switch?as=<slug>), which mints a real session cookie for the
  // resolved member; the route mounts under FOOTBAG_ENV in {development, staging}.
  get findMemberForSessionBySlug() { return db.prepare(`
    SELECT
      m.id,
      m.slug,
      m.display_name,
      m.password_version,
      m.is_admin
    FROM members_active AS m
    WHERE m.slug = ?
      AND m.email_verified_at IS NOT NULL
      AND m.is_deceased = 0
      AND m.restricted_at IS NULL
  `); },

  // Dev persona harness only: a raw existence probe the /dev/personas listing
  // uses to grey out any persona that has no seeded member row. It hits the bare
  // members table (not members_active or the session lookup) on purpose: a
  // seeded persona still counts as backed even when its state blocks login or
  // search, so unverified, deceased, and soft-deleted personas read as real and
  // are not greyed, they are simply not switchable.
  get personaMemberExistsBySlug() { return db.prepare(`
    SELECT 1 FROM members WHERE slug = ?
  `); },

  // Dev persona harness only: the same probe by member id, for a persona whose
  // erasure replaced its slug with a placeholder.
  get personaMemberExistsById() { return db.prepare(`
    SELECT 1 FROM members WHERE id = ?
  `); },

  // Dev persona harness only: the login email for a seeded persona, so the
  // /dev/login affordance can drive the real login path by email. Hits the bare
  // members table (not the session/login views) because the personas it serves
  // are deliberately login-blocked (unverified, deceased, soft-deleted) and
  // would be filtered out of those views.
  get personaLoginEmailBySlug() { return db.prepare(`
    SELECT login_email FROM members WHERE slug = ?
  `); },

  get updateMemberLastLogin() { return db.prepare(`
    UPDATE members
    SET
      last_login_at = ?,
      updated_at    = ?,
      updated_by    = 'system',
      version       = version + 1
    WHERE id = ?
  `); },

  get findMemberForPasswordChange() { return db.prepare(`
    SELECT id, password_hash, password_version
    FROM members_active
    WHERE id = ?
      AND is_deceased = 0
  `); },

  get updateMemberPassword() { return db.prepare(`
    UPDATE members
    SET
      password_hash         = ?,
      password_hash_version = ?,
      password_version      = password_version + 1,
      password_changed_at   = ?,
      updated_at            = ?,
      updated_by            = 'member',
      version               = version + 1
    WHERE id = ?
      AND password_version = ?
  `); },
};

export const systemConfig = {
  get getValueByKey() { return db.prepare(`
    SELECT value_json
    FROM system_config_current
    WHERE config_key = ?
  `); },

  // The current row with the moment it took effect, for a reader that needs
  // to say since when a value has held, not only what it is.
  get getCurrentRowByKey() { return db.prepare(`
    SELECT value_json, effective_start_at
    FROM system_config_current
    WHERE config_key = ?
  `); },

  // Every key's current value in one read, for a surface that presents the
  // whole configuration rather than looking one key up at a time.
  get listCurrent() { return db.prepare(`
    SELECT id, config_key, value_json, effective_start_at, reason_text, changed_by_member_id
    FROM system_config_current
    ORDER BY config_key
  `); },

  // One key's superseded rows as well as its current one, which is the reason
  // the bare table is read here: the view shows only what is in force, and a
  // value's history is what makes a price change or a pause reviewable. Newest
  // first, ending on the row id so two rows sharing an instant cannot swap
  // places between pages.
  get listHistoryByKey() { return db.prepare(`
    SELECT id, config_key, value_json, effective_start_at, reason_text, changed_by_member_id, created_at
    FROM system_config
    WHERE config_key = ?
    ORDER BY effective_start_at DESC, id DESC
    LIMIT ?
  `); },

  // Appends a row; the table is append-only by trigger, so this is the only
  // write shape it has. A null author is a system observation rather than an
  // administrator's decision.
  get insert() { return db.prepare(`
    INSERT INTO system_config (
      id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `); },
};

export interface SystemConfigRow {
  id: string;
  config_key: string;
  value_json: string;
  effective_start_at: string;
  reason_text: string;
  changed_by_member_id: string | null;
  created_at?: string;
}

export interface OutboxRow {
  id: string;
  recipient_email: string | null;
  recipient_member_id: string | null;
  subject: string;
  body_text: string;
  from_identity: string | null;
  // Set on a copy that belongs to a list send; the archive and the admin
  // surfaces read it to say which list a message went out on.
  mailing_list_id: string | null;
  // Which sending reputation the message is charged against, decided by the
  // audience at enqueue rather than inferred here.
  stream: 'transactional' | 'bulk';
  retry_count: number;
  idempotency_key: string | null;
  // Whether the drain sends this message even to a mailbox that has since
  // bounced or complained. Carried on the row because the fact is decided at
  // enqueue and the suppression gate runs again at send.
  bypasses_suppression: number;
  // Names the kind of message in the drain's log lines; NULL for a message
  // written by hand rather than from a template.
  template_key: string | null;
}

export interface AccountTokenRow {
  id: string;
  member_id: string;
  token_type: string;
  expires_at: string;
  used_at: string | null;
}

export const accountTokens = {
  // The daily sweep. A token is swept once it can no longer do anything and has
  // been that way for longer than the configured threshold: either it expired,
  // or it was spent. The threshold rather than immediate deletion is what leaves
  // an operator a few days in which a member's "that link did not work" can
  // still be answered from the row.
  //
  // Every type is covered, so a token type added later ages out on the same
  // terms; a sweep that knew about some types and not others would quietly
  // hoard the rest.
  get deleteSpentOlderThan() { return db.prepare(`
    DELETE FROM account_tokens
    WHERE (used_at IS NOT NULL AND used_at <= ?)
       OR (used_at IS NULL AND expires_at <= ?)
  `); },

  // What the sweep above is about to delete, counted by type, read in the same
  // transaction so the counts are of the rows it removes. Grouped on the stored
  // type rather than a fixed list, for the same reason the sweep covers every
  // type.
  get countSpentOlderThanByType() { return db.prepare(`
    SELECT token_type, COUNT(*) AS n
    FROM account_tokens
    WHERE (used_at IS NOT NULL AND used_at <= ?)
       OR (used_at IS NULL AND expires_at <= ?)
    GROUP BY token_type
  `); },

  // The age of the oldest row the sweep chose to keep, so the job can say
  // whether the table is draining or growing a tail it never reaches.
  get oldestRemainingIssuedAt() { return db.prepare(`
    SELECT MIN(issued_at) AS oldest_issued_at FROM account_tokens
  `); },

  get insert() { return db.prepare(`
    INSERT INTO account_tokens (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, token_type,
      token_hash, token_hash_version,
      issued_at, expires_at
    ) VALUES (?, ?, 'system', ?, 'system', 1,
      ?, ?,
      ?, 1,
      ?, ?)
  `); },

  get findByHash() { return db.prepare(`
    SELECT id, member_id,
           token_type, expires_at, used_at
    FROM account_tokens
    WHERE token_hash = ? AND token_type = ?
  `); },

  // Whether a member holds an unused, unexpired token of one type issued at or
  // after a moment whose email is queued, found by its key (the key prefix
  // followed by the token's own id): the mark of a request submitted twice
  // within seconds. A token whose email never reached the outbox does not
  // count, so a request retried after a failed enqueue still sends.
  get hasLiveQueuedSince() { return db.prepare(`
    SELECT 1 AS live
    FROM account_tokens AS t
    JOIN outbox_emails AS o ON o.idempotency_key = ? || t.id
    WHERE t.member_id = ? AND t.token_type = ? AND t.used_at IS NULL AND t.expires_at > ?
      AND t.issued_at >= ?
    LIMIT 1
  `); },

  get consumeIfUnused() { return db.prepare(`
    UPDATE account_tokens
    SET used_at    = ?,
        updated_at = ?,
        updated_by = 'system',
        version    = version + 1
    WHERE id = ? AND used_at IS NULL
  `); },

  get consumeIfUnusedAndUnexpired() { return db.prepare(`
    UPDATE account_tokens
    SET used_at    = ?,
        updated_at = ?,
        updated_by = 'system',
        version    = version + 1
    WHERE id = ? AND used_at IS NULL AND expires_at > ?
  `); },

  // Ends a member's live, unused tokens of one type. The expiry moves and
  // used_at stays empty, because a spent token may report its first outcome
  // again and these had none.
  get expireUnusedForMember() { return db.prepare(`
    UPDATE account_tokens
    SET expires_at = ?,
        updated_at = ?,
        updated_by = 'system',
        version    = version + 1
    WHERE member_id = ? AND token_type = ? AND used_at IS NULL AND expires_at > ?
  `); },
};

export const auditEntries = {
  // Whether an account is a member, the line the audit log draws: a row is
  // written about a member and never about anyone else.
  get isMember() { return db.prepare(`
    SELECT 1 AS m FROM members_onboarded WHERE id = ?
  `); },

  // The retention purge: rows older than the cutoff. The delete trigger refuses
  // any row inside the retention window, whatever cutoff is passed here.
  get deleteOlderThan() { return db.prepare(`
    DELETE FROM audit_entries
    WHERE occurred_at < ?
  `); },

  get oldestOccurredAt() { return db.prepare(`
    SELECT MIN(occurred_at) AS oldest FROM audit_entries
  `); },

  get insert() { return db.prepare(`
    INSERT INTO audit_entries (
      id, created_at, created_by,
      occurred_at, actor_type, actor_member_id,
      action_type, entity_type, entity_id,
      category, reason_text, metadata_json,
      data_origin
    ) VALUES (?, ?, 'system',
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?)
  `); },

  // Everything this member did in the claim step and everything done to their
  // links since, for the evidence an administrator adjudicates a disputed or
  // doubtful link from: claims, declines, refused claims, non-claiming answers,
  // anchor additions and reverts. The ledger is the only place a past attempt
  // survives: a claim may have been reverted, and a refused one wrote no other
  // row at all.
  //
  // Newest first, because a dispute is almost always about the most recent
  // attempt. Uncapped: an administrator weighing a doubtful link needs all of
  // it, and one member's claim step produces a handful of rows. Unpaginated,
  // so the id tiebreak only fixes the order of rows sharing a timestamp.
  get listClaimEvidenceForMember() { return db.prepare(`
    SELECT occurred_at, action_type, metadata_json, data_origin
    FROM audit_entries
    WHERE entity_type = 'member'
      AND entity_id = ?
      AND action_type IN (
        'claim.legacy_account',
        'claim.historical_person',
        'claim.refused',
        'wizard.legacy_claim.never_had_account',
        'wizard.legacy_claim.cannot_find_record',
        'legacy.anchor_declared',
        'claim.dispute_opened',
        'claim.revert_applied',
        'legacy.auto_link_revert'
      )
    ORDER BY occurred_at DESC, id DESC
  `); },

  // The actor's own latest row for one action on one entity. A repeated submit
  // reads it to tell "you already did this" from "someone else did", where the
  // entity row is gone or carries no actor of its own.
  get findLatestOwn() { return db.prepare(`
    SELECT id, occurred_at, metadata_json
    FROM audit_entries
    WHERE actor_member_id = ?
      AND action_type = ?
      AND entity_type = ?
      AND entity_id = ?
    ORDER BY occurred_at DESC, id DESC
    LIMIT 1
  `); },

  // The member's own co-leader step-down at a club, when it still stands: no
  // later act gave them a seat there again (volunteering, an administrator's
  // assignment, a leadership claim at onboarding). The seat row goes with the
  // step-down, so the audit row is what traces a repeated step-down.
  get findStandingOwnStepDown() { return db.prepare(`
    SELECT s.id, s.occurred_at, s.metadata_json
    FROM audit_entries s
    WHERE s.actor_member_id = ?
      AND s.action_type = 'club.coleader_stepped_down'
      AND json_extract(s.metadata_json, '$.club_id') = ?
      AND NOT EXISTS (
        SELECT 1 FROM audit_entries r
        WHERE r.occurred_at > s.occurred_at
          AND r.action_type IN ('club.coleader_volunteered', 'club.admin_leader_assigned',
                                'wizard.club_affiliations.promoted')
          AND (json_extract(r.metadata_json, '$.club_id') = json_extract(s.metadata_json, '$.club_id')
               OR (r.entity_type = 'club' AND r.entity_id = json_extract(s.metadata_json, '$.club_id')))
          AND (r.actor_member_id = s.actor_member_id
               OR json_extract(r.metadata_json, '$.member_id') = s.actor_member_id)
      )
    ORDER BY s.occurred_at DESC, s.id DESC
    LIMIT 1
  `); },

  // The same, narrowed to acts on one member of a shared entity (one organizer
  // of an event, one leader of a club), named in metadata under the given
  // JSON path. Without it an act on another member of the same club or event
  // would read as the latest act on this one.
  get findLatestForEntitySubject() { return db.prepare(`
    SELECT id, occurred_at, actor_member_id, action_type, reason_text, metadata_json
    FROM audit_entries
    WHERE entity_type = ?
      AND entity_id = ?
      AND action_type IN (?, ?)
      AND json_extract(metadata_json, ?) = ?
    ORDER BY occurred_at DESC, id DESC
    LIMIT 1
  `); },

  // Did this club hold this hashtag before an administrator moved it? The move
  // is the only way a club gives one up, and its audit row names what it left.
  // Params: clubId, tagNormalized.
  get clubGaveUpHashtag() { return db.prepare(`
    SELECT 1 AS held
      FROM audit_entries
     WHERE entity_type = 'club'
       AND entity_id = ?
       AND action_type = 'club.hashtag_corrected'
       AND json_extract(metadata_json, '$.old_tag') = ?
     LIMIT 1
  `); },

  // The latest row for any of a set of actions on one entity, whoever did it.
  // The caller compares its actor with the current one.
  get findLatestForEntity() { return db.prepare(`
    SELECT id, occurred_at, actor_member_id, action_type, reason_text, metadata_json
    FROM audit_entries
    WHERE entity_type = ?
      AND entity_id = ?
      AND action_type IN (?, ?)
    ORDER BY occurred_at DESC, id DESC
    LIMIT 1
  `); },
};

// Read surface for the admin audit-log viewer. Filters are optional and
// dynamic, so the SQL is assembled per call (the project's dynamic-SQL-helper
// pattern) rather than as a fixed prepared statement.
export interface AuditLogFilters {
  memberIds?: string[] | null;   // any of these: actor, member-entity, or a row naming the member in metadata
  actorIds?: string[] | null;    // any of these as the acting member, and nothing done to them
  entityType?: string | null;    // alone: rows on that type; with entityId: rows on that entity or naming it in metadata
  entityId?: string | null;      // alone: rows on any entity with that id, or naming it in metadata
  liveOnly?: boolean;            // real business only, no rehearsal or unknown-origin rows
  actionType?: string | null;
  category?: string | null;
  actorType?: string | null;
  fromDate?: string | null;      // occurred_at >= (inclusive)
  toDate?: string | null;        // occurred_at <= (inclusive)
  selfActionOnly?: boolean;      // the acting administrator is the affected member (self-dealing lens)
  oldestFirst?: boolean;         // reading order of the list and the export; newest first without it
}

export interface AuditLogQueryRow {
  id: string;
  occurred_at: string;
  actor_type: string;
  actor_member_id: string | null;
  action_type: string;
  entity_type: string;
  entity_id: string;
  category: string;
  reason_text: string | null;
  metadata_json: string;
  data_origin: string;
  actor_display_name: string | null;
  actor_slug: string | null;
  entity_display_name: string | null;
  entity_slug: string | null;
}

// True for a row whose metadata names one of the given members under any key
// that holds a member id, however deep: a division correction lists the people
// in it as entries inside its before and after values.
function auditNamesMember(metadataColumn: string, idPlaceholders: string): string {
  return `EXISTS (SELECT 1 FROM json_tree(${metadataColumn}) named
    WHERE named.key IN (${AUDIT_MEMBER_KEYS.map((key) => `'${key}'`).join(', ')})
      AND named.atom IN (${idPlaceholders}))`;
}

// True for a row whose metadata names one entity: under any of the given keys,
// at any depth, as the key's own value, an item of its list, or its value before
// or after an edit; or as the entityType and entityId pair a news item carries,
// whose edit records a type only when the type changed too. The keys, the id and
// the type are all bound, because the type can be text somebody typed.
function auditNamesEntity(
  metadataColumn: string, entityType: string | null, entityId: string,
): { sql: string; params: unknown[] } {
  const keys = auditEntityKeys(entityType);
  const ph = keys.map(() => '?').join(', ');
  const typeParams = entityType === null ? [] : [entityType];
  const pair = `(json_extract(${metadataColumn}, '$.entityId') = ?${
    entityType === null ? '' : ` AND json_extract(${metadataColumn}, '$.entityType') = ?`})`;
  const editedPair = (side: 'before' | 'after') => `(json_extract(${metadataColumn}, '$.changes.entityId.${side}') = ?${
    entityType === null ? '' : ` AND (json_type(${metadataColumn}, '$.changes.entityType') IS NULL
        OR json_extract(${metadataColumn}, '$.changes.entityType.${side}') = ?)`})`;
  return {
    sql: `(EXISTS (SELECT 1 FROM json_tree(${metadataColumn}) named
        WHERE named.key IN (${ph}) AND named.atom = ?)
      OR EXISTS (SELECT 1 FROM json_tree(${metadataColumn}) held,
          json_each(CASE WHEN held.type IN ('array', 'object') THEN held.value ELSE '[]' END) item
        WHERE held.key IN (${ph}) AND item.atom = ?
          AND (held.type = 'array' OR item.key IN ('before', 'after')))
      OR ${pair} OR ${editedPair('before')} OR ${editedPair('after')})`,
    params: [
      ...keys, entityId, ...keys, entityId,
      entityId, ...typeParams, entityId, ...typeParams, entityId, ...typeParams,
    ],
  };
}

function buildAuditLogWhere(f: AuditLogFilters): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  // A member's history includes the rows about something of theirs (a payment,
  // an affiliation, a gallery), which name the member in metadata rather than
  // as the row's entity.
  if (f.memberIds && f.memberIds.length > 0) {
    const ids = f.memberIds;
    const ph = ids.map(() => '?').join(', ');
    clauses.push(`(a.actor_member_id IN (${ph}) OR (a.entity_type = 'member' AND a.entity_id IN (${ph}))
      OR ${auditNamesMember('a.metadata_json', ph)})`);
    params.push(...ids, ...ids, ...ids);
  }
  if (f.actorIds && f.actorIds.length > 0) {
    clauses.push(`a.actor_member_id IN (${f.actorIds.map(() => '?').join(', ')})`);
    params.push(...f.actorIds);
  }
  // An entity's history: the rows on it, and the rows on related entities that
  // name it in metadata the same way (a club's affiliations carry club_id). A
  // type or an id given alone narrows by itself, so half a filter is never
  // dropped unnoticed, and a type nothing is filed under matches nothing.
  if (f.entityId) {
    const named = auditNamesEntity('a.metadata_json', f.entityType ?? null, f.entityId);
    const own = f.entityType ? '(a.entity_type = ? AND a.entity_id = ?)' : 'a.entity_id = ?';
    clauses.push(`(${own} OR ${named.sql})`);
    params.push(...(f.entityType ? [f.entityType] : []), f.entityId, ...named.params);
  } else if (f.entityType) {
    clauses.push('a.entity_type = ?');
    params.push(f.entityType);
  }
  if (f.liveOnly) { clauses.push("a.data_origin = 'live'"); }
  if (f.actionType) { clauses.push('a.action_type = ?'); params.push(f.actionType); }
  if (f.category)   { clauses.push('a.category = ?');    params.push(f.category); }
  if (f.actorType)  { clauses.push('a.actor_type = ?');  params.push(f.actorType); }
  if (f.fromDate)   { clauses.push('a.occurred_at >= ?'); params.push(f.fromDate); }
  if (f.toDate)     { clauses.push('a.occurred_at <= ?'); params.push(f.toDate); }
  if (f.selfActionOnly) {
    clauses.push("a.actor_type = 'admin' AND a.entity_type = 'member' AND a.actor_member_id = a.entity_id");
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function queryAuditLog(filters: AuditLogFilters, limit: number, offset: number): AuditLogQueryRow[] {
  const { sql, params } = buildAuditLogWhere(filters);
  return db.prepare(`${auditLogSelect(sql, filters.oldestFirst)} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as AuditLogQueryRow[];
}

/**
 * Every row the filters match, one at a time, for the export: a date window
 * bounds it, and nothing caps it, so an incident handoff is never silently
 * missing its oldest rows. Unpaginated, so the id tiebreak only fixes the order
 * of rows sharing a timestamp.
 */
export function iterateAuditLog(filters: AuditLogFilters): IterableIterator<AuditLogQueryRow> {
  const { sql, params } = buildAuditLogWhere(filters);
  return db.prepare(auditLogSelect(sql, filters.oldestFirst)).iterate(...params) as IterableIterator<AuditLogQueryRow>;
}

function auditLogSelect(where: string, oldestFirst = false): string {
  const direction = oldestFirst ? 'ASC' : 'DESC';
  return `
    SELECT
      a.id, a.occurred_at, a.actor_type, a.actor_member_id, a.action_type,
      a.entity_type, a.entity_id, a.category, a.reason_text, a.metadata_json,
      a.data_origin,
      am.display_name AS actor_display_name, am.slug AS actor_slug,
      em.display_name AS entity_display_name, em.slug AS entity_slug
    FROM audit_entries a
    -- Join through members_onboarded so a soft-deleted member or a registrant
    -- still onboarding resolves to no display name or slug: the viewer then
    -- shows their id with no profile link, rather than a name an admin page
    -- must not show or a /members/<slug> link that 404s.
    LEFT JOIN members_onboarded am ON am.id = a.actor_member_id
    LEFT JOIN members_onboarded em ON em.id = a.entity_id AND a.entity_type = 'member'
    ${where}
    ORDER BY a.occurred_at ${direction}, a.id ${direction}`;
}

export interface AuditLogSummaryRow {
  month: string;    // 'YYYY-MM'
  category: string;
  n: number;
}

/**
 * Counts per category per calendar month, for the periodic-summary view. Takes
 * the same filters as the list so the summary is the filtered view aggregated
 * rather than a second, differently-scoped question.
 *
 * Months come from the stored UTC timestamp with no conversion, matching every
 * other figure the platform reports; a month boundary is therefore the UTC one.
 */
export function summarizeAuditLogByMonthAndCategory(filters: AuditLogFilters): AuditLogSummaryRow[] {
  const { sql, params } = buildAuditLogWhere(filters);
  return db.prepare(`
    SELECT strftime('%Y-%m', a.occurred_at) AS month, a.category AS category, COUNT(*) AS n
    FROM audit_entries a
    ${sql}
    GROUP BY month, a.category
    ORDER BY month DESC, a.category
  `).all(...params) as AuditLogSummaryRow[];
}

export function countAuditLog(filters: AuditLogFilters): number {
  const { sql, params } = buildAuditLogWhere(filters);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM audit_entries a ${sql}`).get(...params) as { n: number };
  return row.n;
}

// The categories in use, for the audit-log filter dropdown. Read on each render:
// the one caller is an administrator page, the distinct scan walks an indexed
// column, and a held copy would have to be invalidated by anything that writes a
// new namespace, which is every audit append in the codebase.
export function listAuditLogCategories(): string[] {
  const rows = db.prepare('SELECT DISTINCT category FROM audit_entries ORDER BY category').all() as Array<{ category: string }>;
  return rows.map((r) => r.category);
}

export interface OutboxLogFilters {
  id?: string | null;          // one message, whatever else it matches
  recipient?: string | null;   // substring match on recipient_email
  templateKey?: string | null;
  status?: string | null;
  fromDate?: string | null;    // created_at >= (inclusive)
  toDate?: string | null;      // created_at <= (inclusive; a bare date is stretched to the day's end)
}

export interface OutboxLogQueryRow {
  id: string;
  created_at: string;
  sent_at: string | null;
  recipient_email: string | null;
  recipient_member_id: string | null;
  mailing_list_id: string | null;
  subject: string;
  template_key: string | null;
  status: string;
  last_error: string | null;
  recipient_display_name: string | null;
  recipient_slug: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  reviewed_by_display_name: string | null;
  feedback_event_type: string | null;
  feedback_created_at: string | null;
}

function buildOutboxLogWhere(f: OutboxLogFilters): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (f.id)          { clauses.push('o.id = ?');           params.push(f.id); }
  if (f.recipient)   { clauses.push("o.recipient_email LIKE '%' || ? || '%'"); params.push(f.recipient); }
  if (f.templateKey) { clauses.push('o.template_key = ?'); params.push(f.templateKey); }
  if (f.status)      { clauses.push('o.status = ?');       params.push(f.status); }
  if (f.fromDate)    { clauses.push('o.created_at >= ?');  params.push(f.fromDate); }
  if (f.toDate)      { clauses.push('o.created_at <= ?');  params.push(f.toDate); }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function queryOutboxLog(filters: OutboxLogFilters, limit: number, offset: number): OutboxLogQueryRow[] {
  const { sql, params } = buildOutboxLogWhere(filters);
  return db.prepare(`
    SELECT
      o.id, o.created_at, o.sent_at, o.recipient_email, o.recipient_member_id,
      o.mailing_list_id, o.subject, o.template_key, o.status, o.last_error,
      o.reviewed_at, o.review_note,
      rm.display_name AS recipient_display_name, rm.slug AS recipient_slug,
      am.display_name AS reviewed_by_display_name,
      fb.event_type AS feedback_event_type, fb.created_at AS feedback_created_at
    FROM outbox_emails o
    -- Join through members_onboarded so a soft-deleted recipient or a
    -- prospective member resolves to no slug: the viewer then shows the
    -- stored email with no profile link, rather than a /members/<slug> link
    -- that 404s because neither has a profile.
    LEFT JOIN members_onboarded rm ON rm.id = o.recipient_member_id
    -- The reviewing administrator is named from the live members table rather
    -- than stored on the row, so a rename follows and a deleted account leaves
    -- the disposition standing with no name rather than a stale one.
    LEFT JOIN members_active am ON am.id = o.reviewed_by_member_id
    -- What the mail provider last reported about this message, where it reported
    -- anything. One message normally draws at most one notification; where it
    -- drew more, the latest is what the provider most recently said, and the
    -- message identifier completes the ordering so the pick never depends on
    -- which row the engine happens to reach first.
    LEFT JOIN ses_events fb ON fb.message_id = (
      SELECT e.message_id FROM ses_events e
      WHERE e.outbox_email_id = o.id
      ORDER BY e.created_at DESC, e.message_id DESC
      LIMIT 1
    )
    ${sql}
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as OutboxLogQueryRow[];
}

export function countOutboxLog(filters: OutboxLogFilters): number {
  const { sql, params } = buildOutboxLogWhere(filters);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM outbox_emails o ${sql}`).get(...params) as { n: number };
  return row.n;
}

export interface EmailTemplateRow {
  id: string;
  created_at: string;
  updated_at: string;
  updated_by: string;
  version: number;
  template_key: string;
  subject_template: string;
  body_template: string;
  is_enabled: number;
  pii_classification: string;
}

// Reads target the bare table, not the email_templates_enabled view: the
// render path must distinguish a disabled row (suppress the send) from a
// missing row (a seed invariant violation), and the admin editor and the
// email log's example must see disabled rows too.
export const emailTemplates = {
  get getByKey() { return db.prepare(`
    SELECT id, created_at, updated_at, updated_by, version,
           template_key, subject_template, body_template, is_enabled, pii_classification
    FROM email_templates WHERE template_key = ?
  `); },

  get listAll() { return db.prepare(`
    SELECT id, created_at, updated_at, updated_by, version,
           template_key, subject_template, body_template, is_enabled, pii_classification
    FROM email_templates ORDER BY template_key
  `); },

  get updateByKey() { return db.prepare(`
    UPDATE email_templates
    SET subject_template = ?, body_template = ?, is_enabled = ?, pii_classification = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE template_key = ?
  `); },
};

export const outbox = {
  // Whether a message whose key opens with this prefix was queued since a time.
  // A range on the unique key, whose variable part here is always digits, which
  // sort below '~'. Params: prefix, prefix, since.
  get findQueuedSinceByKeyPrefix() { return db.prepare(`
    SELECT 1 AS queued
      FROM outbox_emails
     WHERE idempotency_key >= ?
       AND idempotency_key <  ? || '~'
       AND created_at      >= ?
     LIMIT 1
  `); },

  // Operational depth probe: pending + sending rows are the deliverable
  // backlog; a growing count means the worker is down or SES is failing.
  get countBacklog() { return db.prepare(`
    SELECT COUNT(*) AS n FROM outbox_emails WHERE status IN ('pending','sending')
  `); },

  // Outbound-email shape, one row per status present, for the admin health view.
  // Grouped rather than one count per status so a new status added to the CHECK
  // constraint shows up without a new statement.
  //
  // Two statements, because the window means different things to the two halves.
  // What was SENT is a volume figure and belongs in the window. What is waiting
  // or in trouble is a backlog figure counted over all time: a message pending
  // since before the window is exactly what the page exists to surface, and
  // windowing it reports an idle queue during the outage it should be shouting
  // about. Each unsent count carries the date of its oldest message, so a link
  // from the count can cover every message it counted.
  get countSentInWindow() { return db.prepare(`
    SELECT COUNT(*) AS n
    FROM outbox_emails
    WHERE status = 'sent' AND sent_at >= ?
  `); },

  get countByUnsentStatus() { return db.prepare(`
    SELECT status, COUNT(*) AS n, MIN(created_at) AS oldest
    FROM outbox_emails
    WHERE status <> 'sent'
    GROUP BY status
  `); },

  // The age of the oldest message still waiting to go out. A queue with items in
  // it is normal operation; one whose oldest item predates the window is not.
  get oldestPendingAt() { return db.prepare(`
    SELECT MIN(created_at) AS oldest
    FROM outbox_emails
    WHERE status IN ('pending','sending')
  `); },

  // Dead-lettered messages over all time, not the window: a message that
  // exhausted its retries still needs an operator's attention next week, and a
  // windowed count would quietly drop it off the page once it aged out.
  get countDeadLetterAllTime() { return db.prepare(`
    SELECT COUNT(*) AS n FROM outbox_emails WHERE status = 'dead_letter'
  `); },

  // The same set an administrator has not yet dispositioned. The health view
  // reports both, because a reviewed failure is still a message that never
  // arrived, while the dashboard's urgent signal reads this one: a row someone
  // has already looked at is not something to act on today.
  get countDeadLetterUnreviewed() { return db.prepare(`
    SELECT COUNT(*) AS n FROM outbox_emails
    WHERE status = 'dead_letter' AND reviewed_at IS NULL
  `); },

  // The other terminal failure: held because nobody can say whether it was
  // delivered, so it waits for an administrator in the same way.
  get countManualReviewUnreviewed() { return db.prepare(`
    SELECT COUNT(*) AS n FROM outbox_emails
    WHERE status = 'manual_review' AND reviewed_at IS NULL
  `); },

  get countDeadLetterReviewed() { return db.prepare(`
    SELECT COUNT(*) AS n FROM outbox_emails
    WHERE status = 'dead_letter' AND reviewed_at IS NOT NULL
  `); },

  // One row's disposition. Guarded on the row still being terminal and not yet
  // reviewed, so a second administrator submitting the same judgement changes
  // nothing and is told so rather than overwriting the first one's note.
  get markReviewed() { return db.prepare(`
    UPDATE outbox_emails
       SET reviewed_at = ?, reviewed_by_member_id = ?, review_note = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
       AND status IN ('dead_letter','manual_review')
       AND reviewed_at IS NULL
  `); },

  get findForReview() { return db.prepare(`
    SELECT id, status, template_key, recipient_member_id, reviewed_at
    FROM outbox_emails
    WHERE id = ?
  `); },

  // One message with its text, for an administrator opening it. The listing
  // query leaves the text out, so this is the only read that shows it to a
  // person. The recipient joins through members_onboarded for the listing's
  // reason: nobody without a profile gets a profile link.
  get findWithText() { return db.prepare(`
    SELECT o.id, o.created_at, o.sent_at, o.recipient_email, o.recipient_member_id,
           o.mailing_list_id, o.subject, o.body_text, o.template_key, o.status,
           rm.slug AS recipient_slug
    FROM outbox_emails o
    LEFT JOIN members_onboarded rm ON rm.id = o.recipient_member_id
    WHERE o.id = ?
  `); },

  // Retention cleanup: a delivered copy is one message to one recipient,
  // carrying that recipient's address and the rendered body, and it is kept
  // only as long as bounce correlation and delivery questions can still use
  // it.
  get deleteSentBefore() { return db.prepare(`
    DELETE FROM outbox_emails
    WHERE status = 'sent' AND sent_at IS NOT NULL AND sent_at < ?
  `); },

  // A dead-lettered row exhausted its retries and is an operator's to review,
  // but a message nobody acted on for a whole retention window is not going to
  // be sent now, and holding its recipient address forever buys nothing. Aged
  // on last attempt, falling back to row age for a row that never recorded one.
  // Pending and failed rows are live work the drain still owns, so they do not
  // age out.
  get deleteDeadLetterBefore() { return db.prepare(`
    DELETE FROM outbox_emails
    WHERE status = 'dead_letter'
      AND COALESCE(last_attempt_at, updated_at, created_at) < ?
  `); },

  // A manual_review row is an unresolved question about whether a real person
  // received a message, so it is kept until an administrator reviews it, and
  // ages from that review. An unreviewed row has no review time and never
  // matches.
  get deleteReviewedManualReviewBefore() { return db.prepare(`
    DELETE FROM outbox_emails
    WHERE status = 'manual_review' AND reviewed_at < ?
  `); },

  // The member-state facts the enqueue gate refuses on. Reads the base table,
  // because the active view hides exactly the deleted rows it has to see.
  get recipientMemberState() { return db.prepare(`
    SELECT is_deceased, deleted_at, personal_data_purged_at
    FROM members
    WHERE id = ?
  `); },

  get insert() { return db.prepare(`
    INSERT INTO outbox_emails (
      id, created_at, created_by, updated_at, updated_by, version,
      idempotency_key,
      recipient_email, recipient_member_id, mailing_list_id,
      sender_member_id, from_identity, stream,
      subject, body_text, template_key,
      bypasses_suppression,
      status, retry_count, scheduled_for
    ) VALUES (?, ?, 'system', ?, 'system', 1,
      ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?,
      'pending', 0, ?)
  `); },

  get selectPendingBatchByStream() { return db.prepare(`
    SELECT id, recipient_email, recipient_member_id, subject, body_text,
           from_identity, mailing_list_id, stream, retry_count, idempotency_key,
           bypasses_suppression, template_key
    FROM outbox_emails
    WHERE status = 'pending'
      AND stream = ?
      AND (scheduled_for IS NULL OR scheduled_for <= ?)
    ORDER BY created_at ASC, id ASC
    LIMIT ?
  `); },

  get countPendingByStream() { return db.prepare(`
    SELECT stream, COUNT(*) AS n
    FROM outbox_emails
    WHERE status = 'pending'
    GROUP BY stream
  `); },

  get findByIdempotencyKey() { return db.prepare(`
    SELECT id FROM outbox_emails WHERE idempotency_key = ?
  `); },

  // Any row whose key starts with a prefix, given as the half-open range
  // [prefix, prefix-with-its-last-character-incremented) so the unique index
  // serves it and no character in the prefix acts as a pattern.
  get findAnyInKeyRange() { return db.prepare(`
    SELECT id FROM outbox_emails WHERE idempotency_key >= ? AND idempotency_key < ? LIMIT 1
  `); },

  // How delivery went for the copies whose keys fall in one send's range. A copy
  // the provider reported on more than once counts as one bounce. A copy held
  // back is a dead letter whose reason starts with the text the caller gives,
  // which tells it from one that failed.
  // Params: (withheld reason prefix, range start, range end).
  get countDeliveryInKeyRange() { return db.prepare(`
    SELECT
      COUNT(CASE WHEN o.status = 'sent' THEN 1 END) AS sent,
      COUNT(CASE WHEN EXISTS (
        SELECT 1 FROM ses_events AS e
        WHERE e.outbox_email_id = o.id AND e.event_type = 'bounce'
      ) THEN 1 END) AS bounced,
      COUNT(CASE WHEN o.status = 'dead_letter' AND o.last_error LIKE ? || '%' THEN 1 END) AS held_back
    FROM outbox_emails AS o
    WHERE o.idempotency_key >= ? AND o.idempotency_key < ?
  `); },

  // Send-path smoke poll: one enqueued row watched to its terminal status,
  // with the columns that say where it stopped if it never gets there.
  get selectStatusById() { return db.prepare(`
    SELECT status, retry_count, last_error, sent_at, provider_message_id
    FROM outbox_emails WHERE id = ?
  `); },

  get markSending() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'sending',
        last_attempt_at = ?,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE id = ? AND status = 'pending'
  `); },

  // The provider's identifier for the send rides the same statement that stamps
  // the row sent, rather than a second write, so no window exists in which a row
  // is sent and the thing that identifies what was sent is missing. The text of a
  // message carrying a live sign-in link goes in that statement too, so no backup
  // holds a usable link; every other sent message keeps its text, which is what
  // an administrator reads to resolve a member's problem.
  get markSent() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'sent',
        sent_at = ?,
        updated_at = ?,
        updated_by = 'system',
        body_text = CASE WHEN template_key IN (${TOKEN_LINK_TEMPLATE_SQL}) THEN NULL ELSE body_text END,
        provider_message_id = ?,
        version = version + 1
    WHERE id = ?
  `); },

  // How an inbound bounce or complaint finds the message that caused it. The
  // provider reports against its own identifier, which is the only value the
  // notification and the row have in common.
  get findIdByProviderMessageId() { return db.prepare(`
    SELECT id FROM outbox_emails WHERE provider_message_id = ?
  `); },

  // A failed attempt goes back to 'pending' with a scheduled_for delay so
  // retries back off instead of burning the whole attempt budget in one
  // burst against a provider that is refusing everything.
  get markFailedRetry() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'pending',
        retry_count = retry_count + 1,
        last_error = ?,
        scheduled_for = ?,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE id = ?
  `); },

  // Provider throttling and quota exhaustion are pressure, not a verdict on
  // this email: the row waits out the delay WITHOUT consuming one of its
  // limited attempts, so a send burst cannot dead-letter real mail.
  get markThrottledRetry() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'pending',
        last_error = ?,
        scheduled_for = ?,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE id = ?
  `); },

  // An ambiguous outcome (the provider may or may not have delivered) must
  // not silently auto-retry: SES has no idempotency token, so a retry can
  // deliver the same email twice. The row parks for an admin to resolve.
  get markManualReview() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'manual_review',
        last_error = ?,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE id = ?
  `); },

  // Dead-letter is the one terminal ending with no resend behind it, so the
  // body goes whatever the template, unlike a successful send, which clears only
  // a message with a live sign-in link: a rendered body can hold a live reset or
  // verification token, and a dead-lettered row would otherwise keep it
  // indefinitely. The manual-review endings deliberately keep theirs, because
  // that status is an open question about whether the member got the message.
  // Withheld at send because the recipient's mailbox stopped accepting mail
  // after the message was queued. It is a dead letter rather than a failure:
  // nothing was attempted, no retry could succeed, and the reason belongs on
  // the row where an administrator reviewing the queue will read it. The body
  // is cleared as on any terminal outcome, so a message that will never be
  // delivered does not sit in backups carrying its contents.
  get markSuppressedAtSend() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'dead_letter',
        last_error = ?,
        body_text = NULL,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE id = ?
  `); },

  get markDeadLetter() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'dead_letter',
        retry_count = retry_count + 1,
        last_error = ?,
        body_text = NULL,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE id = ?
  `); },

  // Mail still queued to a member at the moment they delete their account or
  // are marked deceased, with the reason recorded as `last_error`. It is
  // dead-lettered rather than left to drain, because a message delivered then
  // would reach an account the member asked to close or an address nobody
  // should be mailing; nothing replays it if the change is reversed. The body
  // goes now, the addressing column stays, so the later erasure can still find
  // the row. Distinct from the erasure-time scrub below, which clears the
  // recipient address and subject of everything ever sent to them: this one is
  // a delivery decision, that one is the erasure.
  get deadLetterQueuedForMember() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'dead_letter',
        last_error = ?,
        body_text = NULL,
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE recipient_member_id = ?
      AND status IN ('pending', 'sending')
  `); },

  // Crash recovery: a worker killed between markSending and markSent leaves
  // the row 'sending' forever, and the pending selects read 'pending' only.
  // A stranded row's true outcome is unknowable (the crash may have happened
  // after a successful provider send), so it parks for manual review rather
  // than silently retrying into a possible duplicate delivery.
  get reapStaleSending() { return db.prepare(`
    UPDATE outbox_emails
    SET status = 'manual_review',
        last_error = 'stale_sending_reaped',
        updated_at = ?,
        updated_by = 'system',
        version = version + 1
    WHERE status = 'sending'
      AND last_attempt_at < ?
  `); },

  // Erasure reach. An outbox row is addressed personal data in its own right:
  // the address, the rendered body, and the subject, which several registered
  // templates fill with the member's own name. The subject column is NOT NULL,
  // so it takes a caller-supplied placeholder rather than a null. The member
  // link is what survives, which is also what keeps the table's
  // at-least-one-addressing-column CHECK satisfied.
  //
  // The WHERE guard makes a re-run a no-op, so the caller's row count is the
  // number of rows this erasure actually changed.
  // A row still waiting to go out is also settled here. Blanking its address
  // while leaving it pending hands the sender an unsendable message that fails
  // every attempt until it dead-letters, lighting the operator's attention badge
  // over an erasure that worked exactly as intended. The drain reads only
  // 'pending', so 'failed' is terminal and honest: the message never went out and
  // never will.
  get scrubForMember() { return db.prepare(`
    UPDATE outbox_emails
    SET recipient_email = NULL,
        body_text       = NULL,
        subject         = ?,
        status          = CASE WHEN status IN ('pending','sending') THEN 'failed' ELSE status END,
        last_error      = CASE WHEN status IN ('pending','sending')
                            THEN 'recipient erased before delivery' ELSE last_error END,
        updated_at      = ?,
        updated_by      = 'system',
        version         = version + 1
    WHERE recipient_member_id = ?
      AND (recipient_email IS NOT NULL OR body_text IS NOT NULL OR subject <> ?)
  `); },
};

// Sort enum for the admin curator media list view. The closed set + the
// per-key prepared-statement cache below make ORDER BY safe even though
// it cannot be SQL-parameter-bound. New sort modes get added here AND in
// the corresponding service-layer enum; never accept user-supplied
// fragments into ORDER BY.
export type CuratorListSort = 'date_desc' | 'date_asc' | 'type_asc' | 'caption_asc';

const ORDER_BY_BY_SORT: Record<CuratorListSort, string> = {
  date_desc:   'mi.uploaded_at DESC, mi.id DESC',
  date_asc:    'mi.uploaded_at ASC, mi.id ASC',
  type_asc:    "mi.media_type ASC, mi.uploaded_at DESC, mi.id DESC",
  caption_asc: "COALESCE(mi.caption, '') COLLATE NOCASE ASC, mi.uploaded_at DESC, mi.id DESC",
};

// Lazy caches — first access of a given sort key triggers the actual
// db.prepare() call inside listCuratorMediaSorted / ...ByTagSorted. No prepare
// runs at module load, so importing this module never compiles SQL against a
// not-yet-migrated schema.
const listCuratorMediaCache = new Map<CuratorListSort, ReturnType<typeof db.prepare>>();
const listCuratorMediaByTagCache = new Map<CuratorListSort, ReturnType<typeof db.prepare>>();

export const media = {
  get insertAvatarPhoto() { return db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      s3_key_thumb, s3_key_display, width_px, height_px, source_filename, mime_type
    ) VALUES (?, ?, 'member', ?, 'member', 1, ?, 'photo', 1, NULL, ?, ?, ?, ?, ?, ?, ?)
  `); },

  get findSystemMemberId() { return db.prepare(`
    SELECT id FROM members WHERE is_system = 1
  `); },

  get insertCuratorPhoto() { return db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      s3_key_thumb, s3_key_display, width_px, height_px,
      moderation_status, source_filename, mime_type
    ) VALUES (?, ?, 'admin-act-as', ?, 'admin-act-as', 1,
              ?, 'photo', 0, ?, ?,
              ?, ?, ?, ?,
              'active', ?, ?)
  `); },

  get insertCuratorVideo() { return db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      width_px, height_px,
      moderation_status, source_filename, mime_type
    ) VALUES (?, ?, 'admin-act-as', ?, 'admin-act-as', 1,
              ?, 'video', 0, ?, ?,
              's3', ?, NULL, ?,
              ?, ?,
              'active', ?, ?)
  `); },

  // Curator URL-reference video (YouTube, Vimeo, TikTok, Instagram): no hosted bytes, so no
  // s3_key/width/height; carries the platform video id, the URL, the
  // (Vimeo-only) thumbnail, plus the curator provenance/clip-range columns
  // the seeder also writes. id is the deterministic (platform, video_url) id
  // (urlRefMediaId, identical to the Python seeder's _url_ref_media_id), so
  // INSERT OR REPLACE upserts the same row a later seeder run would, with no
  // duplicate. source_filename stays NULL (url-ref rows have no on-disk binary).
  get insertCuratorUrlReference() { return db.prepare(`
    INSERT OR REPLACE INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      source_id, start_seconds, end_seconds,
      moderation_status, source_filename
    ) VALUES (?, ?, 'admin-act-as', ?, 'admin-act-as', 1,
              ?, 'video', 0, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?,
              'active', NULL)
  `); },

  // Member-uploaded photo: uploader is the member themselves (not the
  // system member). Mirrors insertCuratorPhoto but stamps created_by/
  // updated_by = 'member' and leaves is_avatar = 0 (avatars use
  // insertAvatarPhoto). Gallery membership is computed at request time
  // via tag-AND match against the gallery's criteria/exclude tag sets.
  get insertMemberPhoto() { return db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      s3_key_thumb, s3_key_display, width_px, height_px,
      moderation_status, source_filename, mime_type, source_sha256
    ) VALUES (?, ?, 'member', ?, 'member', 1,
              ?, 'photo', 0, ?, ?,
              ?, ?, ?, ?,
              'active', ?, ?, ?)
  `); },

  // Every active photo the uploader made from these same bytes, which differ in
  // caption, hashtags or link: what a repeated upload is matched against.
  get listActiveMemberPhotosBySha256() { return db.prepare(`
    SELECT id, s3_key_display
    FROM media_items
    WHERE uploader_member_id = ? AND source_sha256 = ?
      AND moderation_status = 'active' AND media_type = 'photo'
    ORDER BY id
  `); },

  // The uploader's active video for one platform video id: what a repeated
  // video submission is matched against.
  get findActiveMemberVideo() { return db.prepare(`
    SELECT id, thumbnail_url
    FROM media_items
    WHERE uploader_member_id = ? AND media_type = 'video'
      AND video_platform = ? AND video_id = ? AND moderation_status = 'active'
    LIMIT 1
  `); },

  // Member-submitted video: a YouTube, Vimeo, TikTok or Instagram URL
  // reference. The platform never hosts member video bytes (per US
  // M_Submit_Video); the service passes only those four platforms here even
  // though the schema CHECK also allows 's3' (reserved for
  // curator-transcoded assets).
  get insertMemberVideo() { return db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      moderation_status, source_filename
    ) VALUES (?, ?, 'member', ?, 'member', 1,
              ?, 'video', 0, ?, ?,
              ?, ?, ?, ?,
              'active', NULL)
  `); },

  get setMemberAvatar() { return db.prepare(`
    UPDATE members
    SET avatar_media_id = ?, updated_at = ?, updated_by = 'member', version = version + 1
    WHERE id = ?
  `); },

  // Takes a decided picture out of the member's avatar slot without deleting
  // it. Only one row per member may carry is_avatar = 1, whatever its
  // moderation status, so a decided picture left flagged would hold the slot and
  // the member's next upload would fail the index. Clearing the flag is also
  // simply true: it is not their picture any more. The row stays out of every
  // gallery and browse read regardless, because those filter on the active
  // moderation status as well as on the flag.
  get clearAvatarFlag() { return db.prepare(`
    UPDATE media_items
    SET is_avatar = 0, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND is_avatar = 1
  `); },

  // Detaches a member from their picture without deleting the media row, which
  // is what a takedown decided on a report needs: the row carries the reports
  // and the decision, so it survives, and the profile reads the picture through
  // this pointer. Guarded on the pointer still naming the item being decided,
  // so a decision on an old picture can never unset a newer one.
  get clearMemberAvatar() { return db.prepare(`
    UPDATE members
    SET avatar_media_id = NULL, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND avatar_media_id = ?
  `); },

  get getExistingAvatarMediaId() { return db.prepare(`
    SELECT id, s3_key_thumb, s3_key_display
    FROM media_items
    WHERE uploader_member_id = ? AND is_avatar = 1
  `); },

  get deleteMediaItem() { return db.prepare(`
    DELETE FROM media_items WHERE id = ?
  `); },

  get countRecentAvatarUploads() { return db.prepare(`
    SELECT COUNT(*) AS upload_count
    FROM media_items
    WHERE uploader_member_id = ? AND is_avatar = 1 AND uploaded_at > ?
  `); },

  // Curator slot media: the FH-owned (system member) media item whose source
  // filename matches the given value. Used by landing-page render code to
  // find the canonical demo loop / headline photo / illustration for a slot.
  // Filename is the stable identity (tags are gallery membership, not
  // identity). The unique partial index ux_media_items_source_filename_per_uploader
  // guarantees at most one active row per (uploader, source_filename) among rows
  // with no upload hash, which every curated row is.
  get getCuratorMediaByFilename() { return db.prepare(`
    SELECT mi.id, mi.media_type, mi.video_platform, mi.video_id, mi.video_url,
           mi.thumbnail_url, mi.caption, mi.s3_key_thumb, mi.s3_key_display,
           mi.start_seconds, mi.end_seconds
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE mi.source_filename = ?
      AND m.is_system = 1
      AND mi.moderation_status = 'active'
    LIMIT 1
  `); },

  // A site-content slot hosted on YouTube or Vimeo, resolved by the identity a
  // URL-reference curator sidecar seeds: its platform and watch URL. Scoped to
  // the system member, so a member's upload of the same video never fills a
  // fixed page spot.
  get getCuratorMediaByVideoUrl() { return db.prepare(`
    SELECT mi.id, mi.media_type, mi.video_platform, mi.video_id, mi.video_url,
           mi.thumbnail_url, mi.caption, mi.s3_key_thumb, mi.s3_key_display,
           mi.start_seconds, mi.end_seconds
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE mi.video_platform = ?
      AND mi.video_url = ?
      AND m.is_system = 1
      AND mi.moderation_status = 'active'
    ORDER BY mi.id
    LIMIT 1
  `); },

  // Public curator gallery: paginated reverse-chrono list of all FH-owned
  // (system member) active media. Excludes avatars (is_avatar=1) defense-in-
  // depth, even though avatars cannot also be curator uploads under current
  // bootstrap.
  get listCuratorMedia() { return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE m.is_system = 1
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ? OFFSET ?
  `); },

  get countCuratorMedia() { return db.prepare(`
    SELECT COUNT(*) AS n
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE m.is_system = 1
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
  `); },

  // Trick detail "Reference Media" block: every watchable video media item
  // tagged with the trick's canonical slug hashtag (e.g. '#butterfly').
  // Returns most-recent first. The caller filters per their policy
  // (e.g. /freestyle/tricks/:slug includes TT items; the public gallery
  // grouping path excludes them). Reading the linkable-video view is what
  // keeps this answer identical to the dictionary browse rows'.
  // The tag is identified through tags.tag_normalized, the same column the
  // browse coverage query matches on. media_tags.tag_display is a
  // denormalized copy carrying whatever form the curator typed, and only
  // tag_normalized is constrained to the lowercase '#'-prefixed form, so
  // matching on the display copy lets one oddly-cased tag make this read and
  // the browse read disagree with nothing to signal it.
  get listMediaByTrickTag() { return db.prepare(`
    SELECT mi.id, mi.video_id, mi.video_url, mi.thumbnail_url, mi.caption,
           mi.video_platform, mi.uploaded_at, mi.source_id,
           mi.start_seconds, mi.end_seconds
    FROM media_items_linkable_video mi
    JOIN media_tags mt ON mt.media_id = mi.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE t.tag_normalized = ?
    ORDER BY mi.uploaded_at DESC, mi.id ASC
  `); },

  // Curator media lookup by id. Used by edit/delete paths to load existing
  // media for ownership check + S3-key resolution. Filters by FH ownership
  // defense-in-depth: this service only edits/deletes its own content.
  get getCuratorMediaItemById() { return db.prepare(`
    SELECT mi.id, mi.uploader_member_id, mi.media_type, mi.caption,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.source_filename, mi.external_url,
           mi.source_id, mi.start_seconds, mi.end_seconds
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE mi.id = ?
      AND m.is_system = 1
      AND mi.moderation_status = 'active'
  `); },

  // Existence probe for a provenance id the curator typed. media_items.source_id
  // is a real foreign key, so an unknown value fails the insert or update at the
  // engine with a constraint error the caller cannot turn into a field message.
  // Checking first lets the service reject it as user-fixable input instead.
  get mediaSourceExists() { return db.prepare(`
    SELECT 1 AS found FROM media_sources WHERE source_id = ?
  `); },

  // Whether any media row holds this id, whatever its owner or moderation
  // state: a URL-reference upload whose derived id is taken must not replace
  // the row that holds it.
  get mediaItemIdExists() { return db.prepare(`
    SELECT 1 AS found FROM media_items WHERE id = ?
  `); },

  // Caption-only update for curator media. Tags are rewritten via the
  // media_tags helpers (delete + reinsert in a transaction).
  get updateCuratorMediaCaption() { return db.prepare(`
    UPDATE media_items
    SET caption = ?, updated_at = ?, updated_by = 'admin-act-as', version = version + 1
    WHERE id = ?
  `); },

  // Provenance attribution for a curated item. Separate from the clip range
  // below because a curator can correct which source a clip came from without
  // touching where it starts and stops.
  get updateCuratorMediaSourceId() { return db.prepare(`
    UPDATE media_items
    SET source_id = ?, updated_at = ?, updated_by = 'admin-act-as', version = version + 1
    WHERE id = ?
  `); },

  // Both clip bounds move together: the row-level CHECK requires start to
  // precede end, so writing one bound against the other's stored value can
  // fail on a row that was valid before the edit.
  get updateCuratorMediaClipRange() { return db.prepare(`
    UPDATE media_items
    SET start_seconds = ?, end_seconds = ?, updated_at = ?,
        updated_by = 'admin-act-as', version = version + 1
    WHERE id = ?
  `); },

  // Poster override for an external-platform clip, where the platform's own
  // thumbnail is missing or wrong.
  get updateCuratorMediaThumbnailUrl() { return db.prepare(`
    UPDATE media_items
    SET thumbnail_url = ?, updated_at = ?, updated_by = 'admin-act-as', version = version + 1
    WHERE id = ?
  `); },

  // Member-uploaded media lookup, scoped by the requesting member id.
  // The owner-id filter is the gate: a row owned by anyone else returns
  // undefined, which controllers translate to 404 (anti-enumeration).
  // Excludes is_system rows so admin/FH-uploaded media is never reachable
  // through the member-self edit surface.
  get getMemberMediaItemById() { return db.prepare(`
    SELECT mi.id, mi.uploader_member_id, mi.media_type, mi.caption,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.source_filename, mi.external_url, mi.is_avatar
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE mi.id = ?
      AND mi.uploader_member_id = ?
      AND m.is_system = 0
      AND mi.moderation_status = 'active'
  `); },

  // Single public media item by id for the standalone item viewer
  // (/media/item/:mediaId). Applies the same public-visibility filter as the
  // gallery queries (active, non-avatar) and returns
  // the CuratorGalleryRow shape so the media service reuses its tile shaping.
  // Any visible item resolves regardless of uploader, so a deep link or a
  // browse tile past the gallery render cap still opens its own page. The
  // external URL comes back only once its validation is recorded.
  get getPublicMediaItemById() { return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds,
           CASE WHEN mi.external_url_validated_at IS NOT NULL
             THEN mi.external_url END AS external_url
    FROM media_items mi
    WHERE mi.id = ?
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
  `); },

  // Member's own uploaded media, newest first, for the profile media grid.
  // Active, non-avatar, member-owned (is_system=0) rows only; the LIMIT caps
  // the profile preview. Returns the CuratorGalleryRow shape so the media
  // service can reuse its gallery-tile shaping.
  get listMemberUploadedMedia() { return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE mi.uploader_member_id = ?
      AND m.is_system = 0
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ?
  `); },

  // Caption-only update for member-self edits. Mirrors
  // updateCuratorMediaCaption but stamps updated_by='member-self'.
  get updateMemberMediaCaption() { return db.prepare(`
    UPDATE media_items
    SET caption = ?, updated_at = ?, updated_by = 'member-self', version = version + 1
    WHERE id = ? AND uploader_member_id = ?
  `); },

  // Tag-filtered curator media list. Joins through media_tags + tags to
  // filter by tag_normalized. Mirrors listCuratorMedia ordering.
  // Replaced by listCuratorMediaByTagSorted (sort-aware). Kept temporarily
  // for any caller that hasn't migrated; new callers use the sorted variant.
  get listCuratorMediaByTag() { return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px,
           mi.external_url
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    JOIN media_tags mt ON mt.media_id = mi.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE m.is_system = 1
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND t.tag_normalized = ?
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ? OFFSET ?
  `); },

  // Sort-aware curator media list. The sort key picks the ORDER BY clause
  // from a closed whitelist; user-controlled input never reaches SQL. Each
  // (sort, hasTag) pair has its own prepared statement, cached after first
  // build. The closed-set guarantee plus better-sqlite3 prepared-statement
  // semantics keep this safe; do not extend the whitelist with raw user
  // input.
  listCuratorMediaSorted(sort: CuratorListSort) {
    const cached = listCuratorMediaCache.get(sort);
    if (cached) return cached;
    const stmt = db.prepare(`
      SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
             mi.s3_key_thumb, mi.s3_key_display,
             mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
             mi.width_px, mi.height_px,
             mi.external_url
      FROM media_items mi
      JOIN members m ON m.id = mi.uploader_member_id
      WHERE m.is_system = 1
        AND mi.moderation_status = 'active'
        AND mi.is_avatar = 0
      ORDER BY ${ORDER_BY_BY_SORT[sort]}
      LIMIT ? OFFSET ?
    `);
    listCuratorMediaCache.set(sort, stmt);
    return stmt;
  },

  listCuratorMediaByTagSorted(sort: CuratorListSort) {
    const cached = listCuratorMediaByTagCache.get(sort);
    if (cached) return cached;
    const stmt = db.prepare(`
      SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
             mi.s3_key_thumb, mi.s3_key_display,
             mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
             mi.width_px, mi.height_px,
             mi.external_url
      FROM media_items mi
      JOIN members m ON m.id = mi.uploader_member_id
      JOIN media_tags mt ON mt.media_id = mi.id
      JOIN tags t ON t.id = mt.tag_id
      WHERE m.is_system = 1
        AND mi.moderation_status = 'active'
        AND mi.is_avatar = 0
        AND t.tag_normalized = ?
      ORDER BY ${ORDER_BY_BY_SORT[sort]}
      LIMIT ? OFFSET ?
    `);
    listCuratorMediaByTagCache.set(sort, stmt);
    return stmt;
  },

  // Sets external_url and stamps validated_at on a row the same transaction
  // just inserted, which is the only place it belongs: the INSERT has already
  // written the row's metadata stamp, so re-stamping here would count a second
  // change to a row one moment old. An edit of an existing row uses
  // updateMediaItemExternalUrl below. URL must already be validated +
  // normalized by externalUrlValidator at the service boundary; this statement
  // does no validation of its own.
  get setMediaItemExternalUrl() { return db.prepare(`
    UPDATE media_items
       SET external_url = ?, external_url_validated_at = ?
     WHERE id = ? AND uploader_member_id = ?
  `); },

  // Edits an existing row's external URL and carries the metadata stamp, so
  // the row reports this change rather than whoever last changed something
  // else about it. An edit touching the URL alone runs no other statement over
  // the row, so this is the only stamp it gets. The actor token is a parameter
  // because its callers record different ones, matching the caption
  // and source statements above: 'admin-act-as' for a curator edit,
  // 'member-self' for the uploader's own, and the administrator's member id
  // when one takes a member's link off. Same validation contract as the
  // statement above.
  get updateMediaItemExternalUrl() { return db.prepare(`
    UPDATE media_items
       SET external_url = ?, external_url_validated_at = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND uploader_member_id = ?
  `); },

  get countCuratorMediaByTag() { return db.prepare(`
    SELECT COUNT(*) AS n
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    JOIN media_tags mt ON mt.media_id = mi.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE m.is_system = 1
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND t.tag_normalized = ?
  `); },

  // Named-gallery URL bookmarks: a member_galleries row anchors a stable
  // /media/<gallery_id> URL; its content is the tag-AND view defined by
  // member_gallery_tags (gallery built dynamically by tag matching). The
  // hub at /media lists FH-owned bookmarks. Item counts are computed in
  // the service layer via countGalleryItemsByCriteria so this query stays
  // simple.
  get listFhNamedGalleries() { return db.prepare(`
    SELECT g.id, g.name, g.description, g.sort_order
    FROM member_galleries g
    JOIN members m ON m.id = g.owner_member_id
    WHERE m.is_system = 1
    ORDER BY g.name
  `); },

  // Anti-enumeration: filter by FH ownership at the SQL level so a
  // member-owned gallery returns 404 rather than leaking existence.
  get getFhNamedGalleryById() { return db.prepare(`
    SELECT g.id, g.name, g.description, g.sort_order
    FROM member_galleries g
    JOIN members m ON m.id = g.owner_member_id
    WHERE g.id = ? AND m.is_system = 1
  `); },

  // Criteria-tag list for a named-gallery row, used to render the tag
  // pills on the gallery hero and the hub-card tags. Returned in
  // alphabetical order for deterministic rendering.
  get listFhNamedGalleryTags() { return db.prepare(`
    SELECT t.id, t.tag_display
    FROM member_gallery_tags mgt
    JOIN tags t ON t.id = mgt.tag_id
    WHERE mgt.gallery_id = ?
    ORDER BY t.tag_display
  `); },

  // Exclude-tag list for a named-gallery row. An item appears iff it
  // carries every criteria tag AND no exclude tag. Returned in
  // alphabetical order for deterministic rendering.
  get listFhNamedGalleryExcludeTags() { return db.prepare(`
    SELECT t.id, t.tag_display
    FROM member_gallery_exclude_tags mget
    JOIN tags t ON t.id = mget.tag_id
    WHERE mget.gallery_id = ?
    ORDER BY t.tag_display
  `); },

  // UPDATE the metadata fields of a named gallery, whoever owns it: Footbag
  // Hacky's own, edited by an administrator curating, and a member's own,
  // edited by that member or cleared by an administrator moderating. Ownership
  // is decided in the service, which is why this statement keys on the gallery
  // alone. Caller wraps it in a transaction with the matching tag-set rewrites.
  // The cover is written with the rest; NULL means the newest photo stands in.
  get updateMemberGalleryMetadata() { return db.prepare(`
    UPDATE member_galleries
    SET name = ?, description = ?, sort_order = ?, cover_media_id = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // A media item's source filename, the key a curated gallery's save file names
  // its cover by: a curated item's id changes when its file's bytes change, its
  // filename does not.
  get getMediaSourceFilename() { return db.prepare(`
    SELECT source_filename FROM media_items WHERE id = ?
  `); },

  // Admin gallery edit: replace a gallery's criteria-tag set.
  // DELETE-then-INSERT pattern; caller wraps in a transaction.
  get deleteAllMemberGalleryTags() { return db.prepare(`
    DELETE FROM member_gallery_tags WHERE gallery_id = ?
  `); },

  get insertMemberGalleryTag() { return db.prepare(`
    INSERT INTO member_gallery_tags (
      gallery_id, tag_id, created_at, created_by
    ) VALUES (?, ?, ?, ?)
  `); },

  // Admin gallery edit: replace a gallery's exclude-tag set.
  get deleteAllMemberGalleryExcludeTags() { return db.prepare(`
    DELETE FROM member_gallery_exclude_tags WHERE gallery_id = ?
  `); },

  get insertMemberGalleryExcludeTag() { return db.prepare(`
    INSERT INTO member_gallery_exclude_tags (
      gallery_id, tag_id, created_at, created_by
    ) VALUES (?, ?, ?, ?)
  `); },

  // Lookup a named gallery by id without filtering on owner. Returns
  // owner_member_id, the system-member flag, and the owner's display
  // identity so the service layer can render owner attribution and
  // dispatch on cohort (FH vs member-owned) for authorization and
  // post-commit sidecar I/O. is_default marks the auto-materialized
  // per-member Personal Gallery, whose name and criteria the service
  // layer refuses to change and whose row it refuses to delete.
  get getNamedGalleryById() { return db.prepare(`
    SELECT g.id, g.name, g.description, g.sort_order, g.is_default,
           g.cover_media_id,
           g.owner_member_id, m.is_system,
           m.display_name AS owner_display_name,
           m.slug         AS owner_slug
    FROM member_galleries g
    JOIN members m ON m.id = g.owner_member_id
    WHERE g.id = ?
  `); },

  // Public-hub listing across BOTH FH-owned and member-owned galleries
  // with owner attribution joined in. Sort FH first (system rows lead),
  // then by name. The hub uses this; the existing FH-only
  // `listFhNamedGalleries` is retained for any caller that needs to
  // filter to the curator cohort only.
  //
  // is_default = 1 rows (the auto-materialized per-member Personal
  // Gallery) are excluded: those are not deliberately-named bookmarks,
  // so they don't belong on the public hub. The Personal Gallery row
  // still exists and is still reachable at /media/<id> for sharing; it
  // just isn't advertised in the hub list.
  get listAllNamedGalleries() { return db.prepare(`
    SELECT g.id, g.name, g.description, g.sort_order,
           g.owner_member_id, m.is_system,
           m.display_name AS owner_display_name,
           m.slug         AS owner_slug
    FROM member_galleries g
    JOIN members m ON m.id = g.owner_member_id
    -- The owner must be a member, so a prospective member's gallery stays off
    -- the public media hub.
    WHERE g.is_default = 0
      AND EXISTS (SELECT 1 FROM members_onboarded mo WHERE mo.id = m.id)
    ORDER BY m.is_system DESC, g.name
  `); },

  // Named galleries of one owner kind that hold at least one matching item,
  // each with its item count and its newest matching item's upload instant,
  // newest first, in one statement however many galleries exist. The one
  // parameter picks the kind: 0 for member-owned galleries (the member-galleries
  // list), 1 for the system member's curated galleries (the curated-galleries
  // list). An item matches as on the gallery page: active, not an avatar,
  // carrying every criteria tag and no exclude tag. A gallery with no matching
  // item, or no criteria tag at all, has no row. The per-member auto-default
  // Personal Gallery (is_default=1) is excluded so the list shows only
  // deliberately-named galleries; the gallery id breaks ties so every page
  // boundary is stable.
  get listNamedGallerySummariesByOwnerKind() { return db.prepare(`
    WITH g AS (
      SELECT g.id, g.name, g.description, g.created_at,
             m.slug AS owner_slug, m.display_name AS owner_display_name,
             (m.is_hof = 1 OR m.is_bap = 1) AS owner_is_honoree
      FROM member_galleries g
      JOIN members_onboarded m ON m.id = g.owner_member_id
      WHERE g.is_default = 0 AND m.is_system = ?
    ),
    criteria AS (
      SELECT mgt.gallery_id, COUNT(*) AS n
      FROM member_gallery_tags mgt
      JOIN g ON g.id = mgt.gallery_id
      GROUP BY mgt.gallery_id
    ),
    matching AS (
      SELECT mgt.gallery_id, mi.id, mi.uploaded_at
      FROM member_gallery_tags mgt
      JOIN g ON g.id = mgt.gallery_id
      JOIN media_tags mt ON mt.tag_id = mgt.tag_id
      JOIN media_items mi ON mi.id = mt.media_id
      WHERE mi.moderation_status = 'active'
        AND mi.is_avatar = 0
        AND NOT EXISTS (
          SELECT 1 FROM member_gallery_exclude_tags mget
          JOIN media_tags mtex ON mtex.tag_id = mget.tag_id
          WHERE mget.gallery_id = mgt.gallery_id AND mtex.media_id = mi.id
        )
      GROUP BY mgt.gallery_id, mi.id
      HAVING COUNT(DISTINCT mgt.tag_id) =
             (SELECT c.n FROM criteria c WHERE c.gallery_id = mgt.gallery_id)
    )
    SELECT g.id, g.name, g.description, g.created_at, g.owner_slug, g.owner_display_name,
           g.owner_is_honoree,
           COUNT(*) AS item_count, MAX(m.uploaded_at) AS latest_uploaded_at
    FROM matching m
    JOIN g ON g.id = m.gallery_id
    GROUP BY g.id
    ORDER BY latest_uploaded_at DESC, g.id DESC
  `); },

  // Insert a new member_galleries row. Caller wraps in a transaction
  // with the matching tag-set inserts. UNIQUE(owner_member_id, name)
  // enforces per-owner name uniqueness; service layer maps the
  // SqliteError UNIQUE constraint failure to ConflictError.
  get insertMemberGallery() { return db.prepare(`
    INSERT INTO member_galleries (
      id, created_at, created_by, updated_at, updated_by, version,
      owner_member_id, name, description, sort_order
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `); },

  // Hard-delete a gallery row. Tag rows in member_gallery_tags and
  // member_gallery_exclude_tags cascade via ON DELETE CASCADE.
  get deleteMemberGalleryById() { return db.prepare(`
    DELETE FROM member_galleries WHERE id = ?
  `); },

  // List every gallery owned by a given member. Used by the member
  // profile "Galleries" surface and by tests asserting member-owned
  // gallery state.
  get listMemberGalleriesByOwner() { return db.prepare(`
    SELECT g.id, g.name, g.description, g.sort_order, g.is_default
    FROM member_galleries g
    WHERE g.owner_member_id = ?
    ORDER BY g.name
  `); },

  // A member's named galleries for the profile Media section: the galleries the
  // member deliberately created, excluding the auto-default Personal Gallery
  // (whose content the profile's "View all media" link already covers). Oldest
  // first, so a member's galleries keep the order they were created in.
  get listMemberNamedGalleriesByOwner() { return db.prepare(`
    SELECT g.id, g.name, g.description
    FROM member_galleries g
    WHERE g.owner_member_id = ? AND g.is_default = 0
    ORDER BY g.created_at ASC, g.id ASC
  `); },

  // Existence probe for the per-member default Personal Gallery, keyed
  // on (owner, name). Used by the upload service to make first-upload
  // gallery creation idempotent: if the row already exists we skip the
  // INSERT; if not, createGallery handles it. UNIQUE(owner_member_id,
  // name) is the underlying integrity guard.
  get findMemberGalleryByOwnerAndName() { return db.prepare(`
    SELECT id, created_by, description, sort_order FROM member_galleries
    WHERE owner_member_id = ? AND name = ?
  `); },

  // A gallery's criteria and exclude tags in their stored normalized form, so
  // a repeated create can be compared with what its first submit made.
  // Unpaginated; the order only makes the comparison deterministic.
  get listGalleryTagSetsNormalized() { return db.prepare(`
    SELECT 'criteria' AS kind, t.tag_normalized
    FROM member_gallery_tags mgt JOIN tags t ON t.id = mgt.tag_id
    WHERE mgt.gallery_id = ?
    UNION ALL
    SELECT 'exclude' AS kind, t.tag_normalized
    FROM member_gallery_exclude_tags mget JOIN tags t ON t.id = mget.tag_id
    WHERE mget.gallery_id = ?
    ORDER BY 1, 2
  `); },

  // Marks a gallery as the member's default Personal Gallery. Called
  // once per member, immediately after createGallery, so the row's
  // is_default flag matches the semantic role assigned by the upload
  // service. Standalone UPDATE rather than threading is_default
  // through createGallery keeps the existing FH/admin path untouched.
  get markMemberGalleryAsDefault() { return db.prepare(`
    UPDATE member_galleries
    SET is_default = 1, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // ── gallery_external_links ────────────────────────────────────────────
  // Read in display order (sort_order ASC, then created_at). Caps are
  // enforced in the service layer (currently max 1 per gallery), so
  // db.ts stays a flat statement surface.
  // listGalleryExternalLinks is the admin/operator view: returns every row
  // including quarantine_reason for surfacing in the admin edit form.
  // listGalleryExternalLinksForPublic shows a row only once it has been verified
  // (validated_at stamped) and not quarantined, so public render paths never
  // serve an unverified or flagged URL. Verification happens at curator-sidecar
  // intake time, not at app boot.
  get listGalleryExternalLinks() { return db.prepare(`
    SELECT id, label, url, validated_at, quarantine_reason, sort_order
    FROM gallery_external_links
    WHERE gallery_id = ?
    ORDER BY sort_order ASC, created_at ASC
  `); },

  get listGalleryExternalLinksForPublic() { return db.prepare(`
    SELECT id, label, url, validated_at, sort_order
    FROM gallery_external_links
    WHERE gallery_id = ?
      AND validated_at IS NOT NULL
      AND quarantine_reason IS NULL
    ORDER BY sort_order ASC, created_at ASC
  `); },

  get deleteGalleryExternalLinks() { return db.prepare(`
    DELETE FROM gallery_external_links WHERE gallery_id = ?
  `); },

  get deleteGalleryExternalLink() { return db.prepare(`
    DELETE FROM gallery_external_links WHERE id = ? AND gallery_id = ?
  `); },

  get insertGalleryExternalLink() { return db.prepare(`
    INSERT INTO gallery_external_links (
      id, created_at, created_by, updated_at, updated_by, version,
      gallery_id, label, url, validated_at, sort_order
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `); },

  // The moderation read: deliberately unfiltered by moderation_status, since a
  // takedown decision has to see an item the public reads no longer return, and
  // re-deciding an already-hidden item is how a failed object removal is
  // retried. Carries the storage keys so the decision can remove the bytes.
  get getMediaItemForModeration() { return db.prepare(`
    SELECT mi.id, mi.uploader_member_id, mi.media_type, mi.caption,
           mi.s3_key_thumb, mi.s3_key_display, mi.video_platform, mi.video_id, mi.video_url,
           mi.thumbnail_url, mi.is_avatar, mi.uploaded_at,
           mi.moderation_status, mi.moderation_reason,
           m.display_name AS uploader_display_name,
           m.slug         AS uploader_slug,
           m.login_email  AS uploader_login_email,
           m.is_system    AS uploader_is_system
    FROM media_items mi
    JOIN members m ON m.id = mi.uploader_member_id
    WHERE mi.id = ?
  `); },

  // An administrator clearing a member item's caption: it can only empty the
  // member's words, never set new ones. A caption already empty changes nothing.
  // Params: (nowIso, adminId, mediaId).
  get clearCaptionByAdmin() { return db.prepare(`
    UPDATE media_items
       SET caption = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND COALESCE(caption, '') <> ''
  `); },

  // The takedown write. Guarded on the current status so two administrators
  // deciding the same item cannot both report success: the second changes no
  // rows and the service reports the item already settled.
  get setMediaItemRemovedByAdmin() { return db.prepare(`
    UPDATE media_items
       SET moderation_status = 'removed_by_admin',
           moderation_reason = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND moderation_status = 'active'
  `); },
};

// Tag display + normalized values for a set of media ids in one round-trip.
// tag_normalized is needed alongside tag_display so the chip-rendering code
// can build per-tag URLs (/media/browse?tag=<normalized-without-#>) without a
// second round-trip. Built dynamically because better-sqlite3 has no
// array-binding for IN(), so the SQL is built and prepared inside the function.
export function queryCuratorMediaTags(
  mediaIds: string[],
): { media_id: string; tag_display: string; tag_normalized: string }[] {
  if (mediaIds.length === 0) return [];
  const placeholders = mediaIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT mt.media_id, mt.tag_display, t.tag_normalized
    FROM media_tags mt
    JOIN tags t ON t.id = mt.tag_id
    WHERE mt.media_id IN (${placeholders})
    ORDER BY mt.tag_display
  `).all(...mediaIds) as { media_id: string; tag_display: string; tag_normalized: string }[];
}

// Resolve a set of tag_normalized strings (with leading '#') to tag rows.
// Converts URL tag tokens into tag ids before a media query runs. An unknown
// normalized form has no row, and the caller decides what its absence means.
export function queryTagIdsByNormalized(
  normalizedForms: string[],
): { id: string; tag_normalized: string; tag_display: string }[] {
  if (normalizedForms.length === 0) return [];
  const placeholders = normalizedForms.map(() => '?').join(',');
  return db.prepare(`
    SELECT id, tag_normalized, tag_display
    FROM tags
    WHERE tag_normalized IN (${placeholders})
  `).all(...normalizedForms) as { id: string; tag_normalized: string; tag_display: string }[];
}

// Resolve the tag ids for a set/style search term: the given exact tag forms
// (e.g. #pixie), any underscore-delimited
// compound tag `#<term>_*` (e.g. #pixie_barrage), AND the trick tags of every
// trick that carries `<modifierSlug>` as a modifier (the ontology link, e.g.
// #pigbeater is a pixie trick by modifier even though its name has no "pixie").
// The underscore in the prefix is escaped so it matches a literal `_`. Used only
// by /media/browse search expansion; returns ids of tags that actually exist.
export function queryStyleTermTagIds(
  exactNormalized: string[],
  compoundPrefix: string,
  modifierSlug: string,
): string[] {
  const inClause = exactNormalized.length > 0
    ? `tag_normalized IN (${exactNormalized.map(() => '?').join(',')})`
    : '0';
  const rows = db.prepare(`
    SELECT id FROM tags
    WHERE ${inClause}
       OR tag_normalized LIKE ? ESCAPE '\\'
    UNION
    SELECT t.id FROM tags t
    JOIN freestyle_trick_modifier_links ml ON t.tag_normalized = '#' || ml.trick_slug
    WHERE ml.modifier_slug = ?
  `).all(...exactNormalized, `${compoundPrefix}\\_%`, modifierSlug) as { id: string }[];
  return rows.map((r) => r.id);
}

// Batch-resolve media tag bodies (a tag normalized to its slug form, no '#') to
// freestyle trick destinations: an exact `freestyle_tricks.slug`, or an
// `freestyle_trick_aliases.alias_slug` that points at one. Returns one row per
// input slug that resolves, with the canonical trick slug and display name.
// Exact slug wins over alias. Only active tricks resolve, matching every other
// public trick read: an inactive or unresolved slug is omitted so a media card
// never renders a chip whose trick-detail link would 404. Used by the media-card
// ontology cross-link resolver.
export function resolveTrickTags(
  slugs: string[],
): { matched: string; canonicalSlug: string; canonicalName: string }[] {
  if (slugs.length === 0) return [];
  const ph = slugs.map(() => '?').join(',');
  return db.prepare(`
    SELECT slug AS matched, slug AS canonicalSlug, canonical_name AS canonicalName
    FROM freestyle_tricks
    WHERE slug IN (${ph})
      AND is_active = 1
    UNION
    SELECT a.alias_slug AS matched, a.trick_slug AS canonicalSlug, ft.canonical_name AS canonicalName
    FROM freestyle_trick_aliases a
    JOIN freestyle_tricks ft ON ft.slug = a.trick_slug
    WHERE a.alias_slug IN (${ph})
      AND a.alias_slug NOT IN (SELECT slug FROM freestyle_tricks)
      AND ft.is_active = 1
  `).all(...slugs, ...slugs) as { matched: string; canonicalSlug: string; canonicalName: string }[];
}

// Tag-AND-of-N gallery query. Items appear iff they carry every one of
// the given tag ids. Standard SQLite GROUP BY / HAVING COUNT(DISTINCT)
// pattern. Built dynamically because better-sqlite3 has no array-bind
// for IN(). Empty criteria → empty result (not "match everything"); the
// caller must treat zero-criteria galleries as empty per
// schema.sql:member_gallery_tags doc-comment.
export function queryGalleryItemsByCriteria(
  tagIds: string[],
  limit: number,
  offset: number,
  excludeTagIds: string[] = [],
): CuratorGalleryRow[] {
  if (tagIds.length === 0) return [];
  const placeholders = tagIds.map(() => '?').join(',');
  const excludeClause = excludeTagIds.length === 0
    ? ''
    : `AND NOT EXISTS (
         SELECT 1 FROM media_tags mtex
         WHERE mtex.media_id = mi.id
           AND mtex.tag_id IN (${excludeTagIds.map(() => '?').join(',')})
       )`;
  return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds
    FROM media_items mi
    JOIN media_tags mt ON mt.media_id = mi.id
    WHERE mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND mt.tag_id IN (${placeholders})
      ${excludeClause}
    GROUP BY mi.id
    HAVING COUNT(DISTINCT mt.tag_id) = ?
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ? OFFSET ?
  `).all(...tagIds, ...excludeTagIds, tagIds.length, limit, offset) as CuratorGalleryRow[];
}

// The WHERE conditions of a hashtag-group match, with their parameters in order.
// Each inner array is an OR-group: an item must carry at least one tag from EVERY
// group (groups AND together, tags within a group OR) and none of the excluded
// ones. A single-tag group is an exact match. Null when nothing can match: no
// groups at all, or a group with no tag, which is a required hashtag no media
// carries.
function tagGroupMatch(
  tagIdGroups: string[][],
  excludeTagIds: string[],
): { sql: string; params: string[] } | null {
  if (tagIdGroups.length === 0 || tagIdGroups.some((g) => g.length === 0)) return null;
  const marks = (ids: string[]) => ids.map(() => '?').join(',');
  const clauses = tagIdGroups.map((g) =>
    `AND EXISTS (SELECT 1 FROM media_tags mtg WHERE mtg.media_id = mi.id AND mtg.tag_id IN (${marks(g)}))`);
  if (excludeTagIds.length > 0) {
    clauses.push(`AND NOT EXISTS (SELECT 1 FROM media_tags mtex WHERE mtex.media_id = mi.id AND mtex.tag_id IN (${marks(excludeTagIds)}))`);
  }
  return {
    sql: `mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      ${clauses.join('\n      ')}`,
    params: [...tagIdGroups.flat(), ...excludeTagIds],
  };
}

// OR-group variant of queryGalleryItemsByCriteria, a strict generalization used
// by /media/browse to let one search word match every hashtag that names it,
// without touching the AND-only callers (named galleries, clubs, events). Same
// visibility filters and ordering.
export function queryGalleryItemsByTagGroups(
  tagIdGroups: string[][],
  limit: number,
  offset: number,
  excludeTagIds: string[] = [],
): CuratorGalleryRow[] {
  const match = tagGroupMatch(tagIdGroups, excludeTagIds);
  if (!match) return [];
  return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds
    FROM media_items mi
    WHERE ${match.sql}
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ? OFFSET ?
  `).all(...match.params, limit, offset) as CuratorGalleryRow[];
}

// Count counterpart to queryGalleryItemsByTagGroups (same OR-group AND match).
export function countGalleryItemsByTagGroups(
  tagIdGroups: string[][],
  excludeTagIds: string[] = [],
): number {
  const match = tagGroupMatch(tagIdGroups, excludeTagIds);
  if (!match) return 0;
  const row = db.prepare(`
    SELECT COUNT(*) AS n
    FROM media_items mi
    WHERE ${match.sql}
  `).get(...match.params) as { n: number };
  return row.n;
}

// Recent member-authored community media, with no tag criterion, for the
// teaching empty state on a member's gallery page. Mirrors the public
// visibility filter of queryGalleryItemsByCriteria (active, non-avatar)
// but selects across the whole community and excludes
// system/curator uploads, so the examples are genuinely member-shared rather
// than seeded curator content. Empty mediaTypes → empty result.
export function queryRecentCommunityMedia(
  limit: number,
  mediaTypes: Array<'photo' | 'video'>,
): CuratorGalleryRow[] {
  if (mediaTypes.length === 0) return [];
  const typePlaceholders = mediaTypes.map(() => '?').join(',');
  return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds
    FROM media_items mi
    WHERE mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND mi.media_type IN (${typePlaceholders})
      AND mi.uploader_member_id NOT IN (SELECT id FROM members WHERE is_system = 1)
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ?
  `).all(...mediaTypes, limit) as CuratorGalleryRow[];
}

/**
 * Tag-AND-of-N gallery query for the grouped /media/<id> view. Items appear
 * grouped by their canonical trick tag. Ordering is controlled by the
 * gallery's `sort_order` column: 'upload_desc' (default), 'upload_asc',
 * 'caption_asc' (number-aware, ignoring case and accents). Callers pass an explicit LIMIT; nothing enforces a small
 * corpus, so an unbounded fetch on this public route would be a
 * resource-exhaustion vector once the corpus grows.
 */
export interface NamedGalleryGroupedRow extends CuratorGalleryRow {
  source_id: string | null;
}

// Upper bound for the owner/admin gallery edit grid, an editing aid that shows
// a sample of the set rather than paging it. Services fetch cap+1 to detect
// overflow and show a notice instead of fanning out an unbounded render. The
// public named-gallery page pages its whole set instead.
export const GALLERY_ITEMS_QUERY_CAP = 100;

const GALLERY_ORDER_CLAUSE: Record<GallerySortOrder, string> = {
  upload_desc: 'mi.uploaded_at DESC, mi.id DESC',
  upload_asc:  'mi.uploaded_at ASC, mi.id ASC',
  // A caption led by a number sorts first, by that number's value (SQLite's
  // CAST reads the leading integer of "12 - Cloud" as 12), so a series needs
  // no zero padding; every other caption follows A to Z ignoring case and accents.
  caption_asc: "(COALESCE(mi.caption, '') GLOB '[0-9]*') DESC, "
    + 'CAST(mi.caption AS INTEGER) ASC, '
    + "letter_sort_key(COALESCE(mi.caption, '')) ASC, mi.id ASC",
};

export function queryGalleryItemsByCriteriaGrouped(
  tagIds: string[],
  sortOrder: GallerySortOrder = 'upload_desc',
  excludeTagIds: string[] = [],
  limit: number = GALLERY_ITEMS_QUERY_CAP + 1,
  offset = 0,
): NamedGalleryGroupedRow[] {
  if (tagIds.length === 0) return [];
  const placeholders = tagIds.map(() => '?').join(',');
  const orderBy = GALLERY_ORDER_CLAUSE[sortOrder];
  const excludeClause = excludeTagIds.length === 0
    ? ''
    : `AND NOT EXISTS (
         SELECT 1 FROM media_tags mtex
         WHERE mtex.media_id = mi.id
           AND mtex.tag_id IN (${excludeTagIds.map(() => '?').join(',')})
       )`;
  return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.uploaded_at,
           mi.s3_key_thumb, mi.s3_key_display,
           mi.video_platform, mi.video_id, mi.video_url, mi.thumbnail_url,
           mi.width_px, mi.height_px, mi.start_seconds, mi.end_seconds,
           mi.source_id
    FROM media_items mi
    JOIN media_tags mt ON mt.media_id = mi.id
    WHERE mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND mt.tag_id IN (${placeholders})
      ${excludeClause}
    GROUP BY mi.id
    HAVING COUNT(DISTINCT mt.tag_id) = ?
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(...tagIds, ...excludeTagIds, tagIds.length, limit, offset) as NamedGalleryGroupedRow[];
}

// One item's place in a whole hashtag-AND set, for the item viewer's
// previous/next: its 1-based position, the set size, and the ids at the
// positions either side of it, wrapping from the last item to the first. The
// set is ranked in full so the viewer reaches every item however large the set
// grows, but only the item and its two neighbours come back. Null when the item
// is not in the set.
export interface GalleryItemNeighbours {
  position: number;
  total: number;
  prevId: string;
  nextId: string;
}

export function queryGalleryItemNeighbours(
  tagIds: string[],
  sortOrder: GallerySortOrder,
  excludeTagIds: string[],
  mediaId: string,
): GalleryItemNeighbours | null {
  return queryTagGroupItemNeighbours(tagIds.map((id) => [id]), sortOrder, excludeTagIds, mediaId);
}

// The same place in a set matched by hashtag groups, as queryGalleryItemsByTagGroups
// matches it, so an item opened from a search walks the results that search listed.
export function queryTagGroupItemNeighbours(
  tagIdGroups: string[][],
  sortOrder: GallerySortOrder,
  excludeTagIds: string[],
  mediaId: string,
): GalleryItemNeighbours | null {
  const match = tagGroupMatch(tagIdGroups, excludeTagIds);
  if (!match) return null;
  const orderBy = GALLERY_ORDER_CLAUSE[sortOrder];
  const rows = db.prepare(`
    WITH ranked AS (
      SELECT mi.id,
             ROW_NUMBER() OVER (ORDER BY ${orderBy}) AS rn,
             COUNT(*) OVER () AS total
      FROM media_items mi
      WHERE ${match.sql}
    ),
    target AS (SELECT rn, total FROM ranked WHERE id = ?)
    SELECT ranked.id, ranked.rn, ranked.total
    FROM ranked, target
    WHERE ranked.rn IN (
      target.rn,
      CASE WHEN target.rn = 1 THEN target.total ELSE target.rn - 1 END,
      CASE WHEN target.rn = target.total THEN 1 ELSE target.rn + 1 END
    )
  `).all(...match.params, mediaId) as Array<{ id: string; rn: number; total: number }>;
  const self = rows.find((r) => r.id === mediaId);
  if (!self) return null;
  const at = (rn: number): string => rows.find((r) => r.rn === rn)?.id ?? mediaId;
  const total = self.total;
  return {
    position: self.rn,
    total,
    prevId: at(self.rn === 1 ? total : self.rn - 1),
    nextId: at(self.rn === total ? 1 : self.rn + 1),
  };
}

// Returns slim display rows for the items currently matching a gallery's
// criteria/exclude tag set. Used by the gallery edit form's read-only
// "Items currently in this gallery" thumbnail grid. The grid never lets
// the user mutate item tags (per the no-conflation rule); detach happens
// on the item's own edit page.
export interface GalleryItemDisplayRow {
  id: string;
  media_type: 'photo' | 'video';
  caption: string | null;
  source_filename: string;
  s3_key_thumb: string | null;
  video_platform: string | null;
  video_id: string | null;
  thumbnail_url: string | null;
}
export function listGalleryItemsForDisplay(
  tagIds: string[],
  excludeTagIds: string[] = [],
  limit: number = GALLERY_ITEMS_QUERY_CAP + 1,
): GalleryItemDisplayRow[] {
  if (tagIds.length === 0) return [];
  const placeholders = tagIds.map(() => '?').join(',');
  const excludeClause = excludeTagIds.length === 0
    ? ''
    : `AND NOT EXISTS (
         SELECT 1 FROM media_tags mtex
         WHERE mtex.media_id = mi.id
           AND mtex.tag_id IN (${excludeTagIds.map(() => '?').join(',')})
       )`;
  return db.prepare(`
    SELECT mi.id, mi.media_type, mi.caption, mi.source_filename,
           mi.s3_key_thumb, mi.video_platform, mi.video_id, mi.thumbnail_url
    FROM media_items mi
    JOIN media_tags mt ON mt.media_id = mi.id
    WHERE mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND mt.tag_id IN (${placeholders})
      ${excludeClause}
    GROUP BY mi.id
    HAVING COUNT(DISTINCT mt.tag_id) = ?
    ORDER BY mi.uploaded_at DESC, mi.id DESC
    LIMIT ?
  `).all(...tagIds, ...excludeTagIds, tagIds.length, limit) as GalleryItemDisplayRow[];
}

export function countGalleryItemsByCriteria(
  tagIds: string[],
  excludeTagIds: string[] = [],
): number {
  if (tagIds.length === 0) return 0;
  const placeholders = tagIds.map(() => '?').join(',');
  const excludeClause = excludeTagIds.length === 0
    ? ''
    : `AND NOT EXISTS (
         SELECT 1 FROM media_tags mtex
         WHERE mtex.media_id = mi.id
           AND mtex.tag_id IN (${excludeTagIds.map(() => '?').join(',')})
       )`;
  const row = db.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT mi.id
      FROM media_items mi
      JOIN media_tags mt ON mt.media_id = mi.id
      WHERE mi.moderation_status = 'active'
        AND mi.is_avatar = 0
        AND mt.tag_id IN (${placeholders})
        ${excludeClause}
      GROUP BY mi.id
      HAVING COUNT(DISTINCT mt.tag_id) = ?
    )
  `).get(...tagIds, ...excludeTagIds, tagIds.length) as { n: number };
  return row.n;
}

/**
 * The photo that stands for each of a page of galleries, in one statement
 * however many galleries the page holds. A gallery's chosen cover is honoured
 * only while it is one of the gallery's photos: active, not an avatar, carrying
 * every criteria tag and no exclude tag, the
 * same match the public gallery page renders. Otherwise the newest such photo
 * stands in. A gallery with no matching photo has no row. `is_chosen` is 1
 * when the row is the gallery's own chosen cover.
 */
export interface GalleryCoverRow {
  gallery_id: string;
  media_id: string;
  is_chosen: number;
  caption: string | null;
  source_filename: string;
  s3_key_thumb: string;
  s3_key_display: string;
}
export function listGalleryCovers(galleryIds: string[]): GalleryCoverRow[] {
  if (galleryIds.length === 0) return [];
  const ph = galleryIds.map(() => '?').join(',');
  return db.prepare(`
    WITH g AS (
      SELECT id, cover_media_id FROM member_galleries WHERE id IN (${ph})
    ),
    criteria AS (
      SELECT gallery_id, COUNT(*) AS n
      FROM member_gallery_tags
      WHERE gallery_id IN (${ph})
      GROUP BY gallery_id
    ),
    matching AS (
      SELECT mgt.gallery_id, mi.id, mi.uploaded_at
      FROM member_gallery_tags mgt
      JOIN media_tags mt ON mt.tag_id = mgt.tag_id
      JOIN media_items mi ON mi.id = mt.media_id
      WHERE mgt.gallery_id IN (${ph})
        AND mi.media_type = 'photo'
        AND mi.moderation_status = 'active'
        AND mi.is_avatar = 0
        AND NOT EXISTS (
          SELECT 1 FROM member_gallery_exclude_tags mget
          JOIN media_tags mtex ON mtex.tag_id = mget.tag_id
          WHERE mget.gallery_id = mgt.gallery_id AND mtex.media_id = mi.id
        )
      GROUP BY mgt.gallery_id, mi.id
      HAVING COUNT(DISTINCT mgt.tag_id) =
             (SELECT c.n FROM criteria c WHERE c.gallery_id = mgt.gallery_id)
    ),
    ranked AS (
      SELECT m.gallery_id, m.id AS media_id,
             COALESCE(m.id = g.cover_media_id, 0) AS is_chosen,
             ROW_NUMBER() OVER (
               PARTITION BY m.gallery_id
               ORDER BY COALESCE(m.id = g.cover_media_id, 0) DESC, m.uploaded_at DESC, m.id DESC
             ) AS rn
      FROM matching m
      JOIN g ON g.id = m.gallery_id
    )
    SELECT r.gallery_id, r.media_id, r.is_chosen,
           mi.caption, mi.source_filename, mi.s3_key_thumb, mi.s3_key_display
    FROM ranked r
    JOIN media_items mi ON mi.id = r.media_id
    WHERE r.rn = 1
  `).all(...galleryIds, ...galleryIds, ...galleryIds) as GalleryCoverRow[];
}

/**
 * The cover photo of each of a list of events or clubs, in one statement
 * however many the list holds. A cover is honoured only while it is an active,
 * non-avatar photo that still carries the event's or club's own hashtag;
 * otherwise that event or club has no row, and nothing stands in for it.
 */
export interface EntityCoverRow {
  entity_id: string;
  media_id: string;
  caption: string | null;
  s3_key_thumb: string;
  s3_key_display: string;
  width_px: number | null;
  height_px: number | null;
}
function listEntityCovers(table: 'events' | 'clubs', entityIds: string[]): EntityCoverRow[] {
  if (entityIds.length === 0) return [];
  const ph = entityIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT x.id AS entity_id, mi.id AS media_id, mi.caption,
           mi.s3_key_thumb, mi.s3_key_display, mi.width_px, mi.height_px
    FROM ${table} x
    JOIN media_items mi ON mi.id = x.cover_media_id
    WHERE x.id IN (${ph})
      AND mi.media_type = 'photo'
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND EXISTS (
        SELECT 1 FROM media_tags mt
        WHERE mt.media_id = mi.id AND mt.tag_id = x.hashtag_tag_id
      )
  `).all(...entityIds) as EntityCoverRow[];
}
export function listEventCovers(eventIds: string[]): EntityCoverRow[] {
  return listEntityCovers('events', eventIds);
}
export function listClubCovers(clubIds: string[]): EntityCoverRow[] {
  return listEntityCovers('clubs', clubIds);
}

/**
 * Whether one media item may be chosen as a gallery's cover: an active,
 * non-avatar photo, carrying every criteria tag and
 * none of the exclude tags. Tags are given in their stored lowercase form, as a
 * save holds them before its tag rows are written. Empty criteria match
 * nothing, as an empty gallery shows nothing.
 */
export function isGalleryCoverCandidate(
  mediaId: string,
  criteriaNormalized: string[],
  excludeNormalized: string[],
): boolean {
  if (criteriaNormalized.length === 0) return false;
  const criteriaPh = criteriaNormalized.map(() => '?').join(',');
  const excludeClause = excludeNormalized.length === 0
    ? ''
    : `AND NOT EXISTS (
         SELECT 1 FROM media_tags mtex
         JOIN tags tex ON tex.id = mtex.tag_id
         WHERE mtex.media_id = mi.id
           AND tex.tag_normalized IN (${excludeNormalized.map(() => '?').join(',')})
       )`;
  const row = db.prepare(`
    SELECT 1 AS ok
    FROM media_items mi
    WHERE mi.id = ?
      AND mi.media_type = 'photo'
      AND mi.moderation_status = 'active'
      AND mi.is_avatar = 0
      AND (
        SELECT COUNT(DISTINCT t.id)
        FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.media_id = mi.id AND t.tag_normalized IN (${criteriaPh})
      ) = ?
      ${excludeClause}
  `).get(mediaId, ...criteriaNormalized, criteriaNormalized.length, ...excludeNormalized) as
    | { ok: number }
    | undefined;
  return row !== undefined;
}

// Tags that co-occur on the items matching the current hashtag groups and
// excludes, ranked by how many matching items carry them. Feeds the editable
// filter's suggestion row so a viewer narrows by tags that actually appear in the
// current result set rather than a static popular list. Drops the tags already
// asked for (`activeTagIds`), the excluded ones and uploader markers (#by_*). A
// tag that is only one way a group can match is still offered, because choosing
// it narrows the set. A set nothing can match has no suggestions.
export function queryCooccurringTags(
  tagIdGroups: string[][],
  activeTagIds: string[],
  excludeTagIds: string[],
  limit: number,
): { id: string; tag_normalized: string; tag_display: string; n: number }[] {
  const match = tagGroupMatch(tagIdGroups, excludeTagIds);
  if (!match) return [];
  const hiddenIds = JSON.stringify([...activeTagIds, ...excludeTagIds]);
  return db.prepare(`
    WITH matching AS (
      SELECT mi.id
      FROM media_items mi
      WHERE ${match.sql}
    )
    SELECT t.id, t.tag_normalized,
           MAX(mt.tag_display) AS tag_display,
           COUNT(DISTINCT mt.media_id) AS n
    FROM matching m
    JOIN media_tags mt ON mt.media_id = m.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE t.id NOT IN (SELECT value FROM json_each(?))
      AND substr(t.tag_normalized, 1, 4) <> '#by_'
    GROUP BY t.id
    -- Only tags that split the set are useful filters: drop any tag carried by
    -- every matching item (it would change nothing).
    HAVING COUNT(DISTINCT mt.media_id) < (SELECT COUNT(*) FROM matching)
    ORDER BY n DESC, t.tag_normalized ASC
    LIMIT ?
  `).all(...match.params, hiddenIds, limit) as { id: string; tag_normalized: string; tag_display: string; n: number }[];
}

export interface MemberByTagRow {
  slug: string;
  display_name: string;
  tier_status: string | null;
  is_active_player: number | null;
  is_hof: number;
  is_bap: number;
  is_board: number;
}

export function queryMemberDisplayNamesBySlugs(slugs: string[]): MemberByTagRow[] {
  if (slugs.length === 0) return [];
  const placeholders = slugs.map(() => '?').join(',');
  return db.prepare(`
    SELECT m.slug, m.display_name, m.is_hof, m.is_bap, m.is_board,
           s.tier_status, s.is_active_player
    FROM members_onboarded m
    LEFT JOIN member_membership_status_current s ON s.member_id = m.id
    WHERE m.slug IN (${placeholders})
      AND ${notErasedSql('m')}
  `).all(...slugs) as MemberByTagRow[];
}

export interface PlayerCreditPersonRow {
  person_id: string;
  person_name: string;
  linked_member_slug: string | null;
  /** 1 when that member is an honoree, whose profile everyone can open. */
  linked_is_honoree: number | null;
  has_page: number;
}

export const mediaPlayerCredits = {
  // Every canonical historical person with the slug of the member who claimed
  // the record, if any. A player hashtag is matched against the record's name
  // folded to the tag alphabet, which SQL cannot compute, so the service folds
  // the names itself. Unpaginated: the caller needs the whole set.
  get listCanonicalPersons() { return db.prepare(`
    SELECT hp.person_id, hp.person_name,
           m.slug AS linked_member_slug, m.is_honoree AS linked_is_honoree,
           -- Every record is kept, so a name two records share stays ambiguous;
           -- only one with a page is linked.
           CASE WHEN ${historyPageSql('hp')} THEN 1 ELSE 0 END AS has_page
    FROM historical_persons AS hp
    LEFT JOIN ${PERSON_LINK_MEMBERS_SQL} AS m
      ON m.historical_person_id = hp.person_id
    WHERE ${publicRecordSql('hp')}
  `); },
};

export const mediaTags = {
  // Carries retired_at because this is the resolve-or-create lookup every tag
  // application runs through, and a retired tag's row deliberately survives:
  // the caller has to refuse it rather than hand the abusive word back.
  // `unheld` marks a club hashtag no club holds any more, the row a hashtag
  // move leaves behind to keep the old value reserved; the caller refuses it
  // the same way. An archived or inactive club still holds its own.
  get findTagByNormalized() { return db.prepare(`
    SELECT t.id, t.retired_at,
           (t.is_standard = 1 AND t.standard_type = 'club'
            AND NOT EXISTS (SELECT 1 FROM clubs_all c WHERE c.hashtag_tag_id = t.id)) AS unheld
      FROM tags t
     WHERE t.tag_normalized = ?
  `); },

  get insertTag() { return db.prepare(`
    INSERT INTO tags (
      id, created_at, created_by, updated_at, updated_by, version,
      tag_normalized, tag_display,
      is_standard, standard_type
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?,
              0, NULL)
  `); },

  get insertStandardTag() { return db.prepare(`
    INSERT INTO tags (
      id, created_at, created_by, updated_at, updated_by, version,
      tag_normalized, tag_display,
      is_standard, standard_type
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?,
              1, ?)
  `); },

  get insertMediaTag() { return db.prepare(`
    INSERT INTO media_tags (
      id, created_at, created_by, updated_at, updated_by, version,
      media_id, tag_id, tag_display
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?, ?)
  `); },

  // Replace a media item's tag set: delete-then-insert pattern for
  // editMedia. Caller wraps in a transaction with the matching reinsert.
  get deleteMediaTagsByMediaId() { return db.prepare(`
    DELETE FROM media_tags WHERE media_id = ?
  `); },

  // (media_id, tag_id) probe for idempotent tag application: callers
  // that may re-apply tags to media that already carry them (gallery
  // picker) skip the INSERT when this returns a row.
  get findMediaTag() { return db.prepare(`
    SELECT id FROM media_tags WHERE media_id = ? AND tag_id = ?
  `); },

  // Renames a tag row in place. Carries the metadata stamp so the tag row
  // names who renamed it; the timestamp is passed in rather
  // than taken from the database clock, so every row a rename transaction
  // touches carries the same instant.
  get updateTagDisplay() { return db.prepare(`
    UPDATE tags
       SET tag_normalized = ?,
           tag_display    = ?,
           updated_at     = ?,
           updated_by     = ?,
           version        = version + 1
     WHERE id = ?
  `); },

  // Each application of a tag carries its own copy of the display form, which
  // is what a media item's chips show, so a renamed tag rewrites the copies too.
  get updateMediaTagDisplayForTag() { return db.prepare(`
    UPDATE media_tags
       SET tag_display = ?,
           updated_at  = ?,
           updated_by  = ?,
           version     = version + 1
     WHERE tag_id = ?
  `); },

  // A club hashtag move carries everything tagged with the old hashtag onto the
  // new tag row, display copy included, so media and galleries follow the club
  // while the old row stays behind to keep the old hashtag reserved. The new
  // row is fresh, or one this club gave up, which nothing can carry since, so
  // no item or gallery already carries it.
  get moveMediaTagsToTag() { return db.prepare(`
    UPDATE media_tags
       SET tag_id      = ?,
           tag_display = ?,
           updated_at  = ?,
           updated_by  = ?,
           version     = version + 1
     WHERE tag_id = ?
  `); },

  get moveGalleryCriteriaToTag() { return db.prepare(`
    UPDATE member_gallery_tags SET tag_id = ? WHERE tag_id = ?
  `); },

  get moveGalleryExcludesToTag() { return db.prepare(`
    UPDATE member_gallery_exclude_tags SET tag_id = ? WHERE tag_id = ?
  `); },

  // The usage counts move with the media they count, so tag listings show the
  // new hashtag and drop the old one at once rather than at the daily rebuild.
  // Every media_tags row moves, so the counts carry over unchanged.
  get moveTagStatsToTag() { return db.prepare(`
    UPDATE tag_stats SET tag_id = ?, updated_at = ? WHERE tag_id = ?
  `); },
};

// Taking an abusive freeform tag out of circulation. The tag row is never
// deleted: six tables reference tags(id) and none of them cascades, so a
// delete would fail against a tag anything still uses, and succeeding on an
// orphan would free the abusive word for the next uploader to recreate.
// Retirement instead detaches the tag from everything that names it and
// stamps the surviving row, which keeps the normalized form reserved.
export const tagRetirement = {
  // Resolves the tag an administrator typed, with everything the preview has
  // to show before an irreversible act: what it looks like to members, whether
  // it is a club or event identity that may not be retired, whether it is
  // already retired, and how much comes off with it.
  get findTagForRetirement() { return db.prepare(`
    SELECT t.id, t.tag_normalized, t.tag_display, t.is_standard,
           t.standard_type, t.retired_at,
           (SELECT COUNT(*) FROM media_tags mt
             WHERE mt.tag_id = t.id)                       AS media_count,
           (SELECT COUNT(*) FROM member_gallery_tags gt
             WHERE gt.tag_id = t.id)                       AS gallery_criteria_count,
           (SELECT COUNT(*) FROM member_gallery_exclude_tags gx
             WHERE gx.tag_id = t.id)                       AS gallery_exclude_count
      FROM tags AS t
     WHERE t.tag_normalized = ?
  `); },

  // What carries a tag, read before it is stripped or moved so the audit entry
  // can name it.
  get listMediaIdsByTagId() { return db.prepare(
    'SELECT media_id AS id FROM media_tags WHERE tag_id = ? ORDER BY media_id',
  ); },
  get listGalleryIdsIncludingTag() { return db.prepare(
    'SELECT gallery_id AS id FROM member_gallery_tags WHERE tag_id = ? ORDER BY gallery_id',
  ); },
  get listGalleryIdsExcludingTag() { return db.prepare(
    'SELECT gallery_id AS id FROM member_gallery_exclude_tags WHERE tag_id = ? ORDER BY gallery_id',
  ); },

  get deleteMediaTagsByTagId() { return db.prepare(`
    DELETE FROM media_tags WHERE tag_id = ?
  `); },

  get deleteGalleryCriteriaByTagId() { return db.prepare(`
    DELETE FROM member_gallery_tags WHERE tag_id = ?
  `); },

  get deleteGalleryExcludesByTagId() { return db.prepare(`
    DELETE FROM member_gallery_exclude_tags WHERE tag_id = ?
  `); },

  get deleteTagStat() { return db.prepare(`
    DELETE FROM tag_stats WHERE tag_id = ?
  `); },

  // The permanence rule lives in the WHERE clause rather than in the service,
  // so a future caller that forgets to check is refused by the statement: a
  // standard tag matches no row and the update reports zero changes.
  get markRetired() { return db.prepare(`
    UPDATE tags
       SET retired_at           = ?,
           retired_by_member_id = ?,
           updated_at           = ?,
           updated_by           = ?,
           version              = version + 1
     WHERE id = ?
       AND is_standard = 0
       AND retired_at IS NULL
  `); },
};

// Member-submitted reports against a media item, and the administrator's
// resolution of them. One row per (media, reporter) pair, which is what makes a
// repeat report from the same member a no-op rather than a second count.
export const mediaFlags = {
  get insertFlag() { return db.prepare(`
    INSERT INTO media_flags (
      id, created_at, created_by, updated_at, updated_by, version,
      media_id, reporter_member_id, reason_code, reason_text, reported_at,
      status
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?, ?, ?, ?,
              'open')
  `); },

  // Any existing row, open or resolved, because the unique pair index means a
  // reporter who has already flagged an item cannot file a second report on it.
  get findFlagByMediaAndReporter() { return db.prepare(`
    SELECT id, status FROM media_flags
    WHERE media_id = ? AND reporter_member_id = ?
  `); },

  get findFlagById() { return db.prepare(`
    SELECT id, media_id, reporter_member_id, status FROM media_flags
    WHERE id = ?
  `); },

  // The members owed the outcome of an item's case, read just before the case
  // closes: those whose reports are still open, and those whose report was
  // cleared since the item's open queue row was raised, who were not told then.
  // A report cleared before that row belongs to a case that ended and was
  // answered at the time.
  get listReporterIdsOwedOutcome() { return db.prepare(`
    SELECT DISTINCT f.reporter_member_id FROM media_flags f
    WHERE f.media_id = ?
      AND (f.status = 'open'
           OR (f.resolution_label = 'cleared'
               AND EXISTS (
                 SELECT 1 FROM work_queue_items w
                 WHERE w.task_type = 'media_flag_review'
                   AND w.entity_type = 'media_item'
                   AND w.entity_id = f.media_id
                   AND w.status = 'open'
                   AND f.resolved_at >= w.opened_at)))
  `); },

  get countOpenFlagsForMedia() { return db.prepare(`
    SELECT COUNT(*) AS n FROM media_flags
    WHERE media_id = ? AND status = 'open'
  `); },

  // The queue body: one row per open flag, newest first, with the reporter
  // named. Unpaginated by design, since the moderation story sizes this queue
  // at roughly ten items and an administrator needs every one of them.
  get listOpenFlagsWithMedia() { return db.prepare(`
    SELECT f.id, f.media_id, f.reason_code, f.reason_text, f.reported_at,
           f.reporter_member_id,
           r.display_name AS reporter_display_name,
           r.slug         AS reporter_slug,
           -- A prospective member is never named on an admin page;
           -- the flag itself stays in the queue.
           ${notPendingSql('r')} AS reporter_is_nameable,
           mi.media_type, mi.caption, mi.s3_key_thumb, mi.thumbnail_url,
           mi.video_platform, mi.video_id,
           mi.moderation_status,
           u.id           AS uploader_member_id,
           u.display_name AS uploader_display_name,
           u.slug         AS uploader_slug,
           ${notPendingSql('u')} AS uploader_is_nameable
    FROM media_flags f
    JOIN members r     ON r.id = f.reporter_member_id
    JOIN media_items mi ON mi.id = f.media_id
    JOIN members u     ON u.id = mi.uploader_member_id
    WHERE f.status = 'open'
    ORDER BY f.reported_at DESC, f.id DESC
  `); },

  // Items taken down whose stored files are still there, which is what the
  // open card of that type means. Read from the queue rather than from the
  // media row, because nothing on the row says whether its objects survived.
  get listMediaAwaitingStorageRemoval() { return db.prepare(`
    SELECT mi.id, mi.caption, mi.moderation_reason, mi.updated_at AS removed_at,
           w.id AS queue_item_id, w.opened_at,
           u.id           AS uploader_member_id,
           u.display_name AS uploader_display_name,
           u.slug         AS uploader_slug,
           ${notPendingSql('u')} AS uploader_is_nameable
    FROM work_queue_items w
    JOIN media_items mi ON mi.id = w.entity_id
    JOIN members u      ON u.id = mi.uploader_member_id
    WHERE w.task_type = 'media_takedown_storage_removal'
      AND w.entity_type = 'media_item'
      AND w.status = 'open'
    ORDER BY w.opened_at ASC, w.id ASC
  `); },

  // How many reports this member has filed since a cutoff, which is the
  // repeated-flagging pattern the moderation story asks to surface. Counted from
  // the reports themselves; nothing about the reporter's network is recorded.
  get countFlagsByReporterSince() { return db.prepare(`
    SELECT COUNT(*) AS n FROM media_flags
    WHERE reporter_member_id = ? AND reported_at >= ?
  `); },

  get resolveOpenFlagsForMedia() { return db.prepare(`
    UPDATE media_flags
       SET status = 'resolved',
           resolved_at = ?,
           resolved_by_admin_member_id = ?,
           resolution_label = ?,
           resolution_reason = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE media_id = ? AND status = 'open'
  `); },

  get resolveFlagById() { return db.prepare(`
    UPDATE media_flags
       SET status = 'resolved',
           resolved_at = ?,
           resolved_by_admin_member_id = ?,
           resolution_label = ?,
           resolution_reason = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'open'
  `); },

  // Account erasure reaches the reporter's own words. The report itself stays,
  // because the moderation record is what justifies a takedown decision that
  // was already taken, but nothing the member wrote survives.
  get scrubTextForMember() { return db.prepare(`
    UPDATE media_flags
       SET reason_text = NULL,
           updated_at = ?, updated_by = 'operations_purge', version = version + 1
     WHERE reporter_member_id = ?
  `); },
};

// ── tag_stats (denormalized read cache for tag discovery) ────────────────────

export interface TagStatSourceRow {
  tag_id: string;
  usage_count: number;
  distinct_member_count: number;
  last_used_at: string | null;
}

export function queryTagStatsSource(): TagStatSourceRow[] {
  return db.prepare(`
    SELECT mt.tag_id,
           COUNT(*) AS usage_count,
           COUNT(DISTINCT mi.uploader_member_id) AS distinct_member_count,
           MAX(mi.uploaded_at) AS last_used_at
    FROM media_tags mt
    JOIN media_items mi ON mi.id = mt.media_id
    WHERE mi.moderation_status = 'active'
      AND mi.is_avatar = 0
    GROUP BY mt.tag_id
  `).all() as TagStatSourceRow[];
}

export interface PopularTagRow {
  tag_id: string;
  tag_normalized: string;
  tag_display: string;
  usage_count: number;
  distinct_member_count: number;
}

export interface StandardTagWithMediaRow {
  tag_id: string;
  tag_normalized: string;
  tag_display: string;
  standard_type: 'event' | 'club';
  usage_count: number;
}

/** A tag carrying media, without the community-threshold column. */
export interface TagWithUsageRow {
  tag_id: string;
  tag_normalized: string;
  tag_display: string;
  usage_count: number;
}

export interface TagSuggestRow {
  tag_normalized: string;
  tag_display: string;
  usage_count: number | null;
}

export interface MemberTagRow {
  tag_normalized: string;
  tag_display: string;
}

export const tagStats = {
  // The standard hashtags of public events and open clubs whose real name (or,
  // for an event, its year, and for a club, its city) holds a typed word, each
  // with its kind and real name, so typing "worlds" offers the event's
  // hashtag labelled with the event. The words of the hashtag itself match too,
  // so a short hashtag whose words are not in the name ("worlds" in
  // #event_2026_worlds_japan) is still found. A name is compared with the
  // text as typed and with its converted words, and a match on the words alone
  // counts as a converted one. Parameters: for the event title, the text as typed
  // and its words; the words for the year match; the hashtag pattern (the words
  // joined by an escaped underscore, or null to match no hashtag); then for the
  // club name, and again for its city, the text as typed and its words; the
  // hashtag pattern again; the row limit. A retired tag is never offered. Names
  // found only by converting come last; within that, ordered by kind, then name,
  // then the row's own id.
  get matchStandardTagsByWord() { return db.prepare(`
    SELECT kind, real_name, tag_normalized, tag_display, usage_count, row_id FROM (
      SELECT 'event' AS kind, e.title AS real_name, t.tag_normalized, t.tag_display,
             ts.usage_count, e.id AS row_id,
             MAX(name_match(e.title, ?), MIN(1, name_match(e.title, ?))) AS match_rank
      FROM events e
      JOIN tags t ON t.id = e.hashtag_tag_id
      LEFT JOIN tag_stats ts ON ts.tag_id = t.id
      WHERE e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
        AND t.is_standard = 1 AND t.standard_type = 'event' AND t.retired_at IS NULL
        AND (match_rank > 0 OR substr(e.start_date, 1, 4) = ?
             OR t.tag_normalized LIKE ? ESCAPE '\\')
      UNION ALL
      SELECT 'club' AS kind, c.name AS real_name, t.tag_normalized, t.tag_display,
             ts.usage_count, c.id AS row_id,
             MAX(name_match(c.name, ?), MIN(1, name_match(c.name, ?)),
                 name_match(c.city, ?), MIN(1, name_match(c.city, ?))) AS match_rank
      FROM clubs_open c
      JOIN tags t ON t.id = c.hashtag_tag_id
      LEFT JOIN tag_stats ts ON ts.tag_id = t.id
      WHERE t.retired_at IS NULL
        AND (match_rank > 0 OR t.tag_normalized LIKE ? ESCAPE '\\')
    )
    ORDER BY match_rank = 1, kind ASC, real_name ASC, row_id ASC
    LIMIT ?
  `); },

  get upsertTagStat() { return db.prepare(`
    INSERT INTO tag_stats (tag_id, usage_count, distinct_member_count, last_used_at, created_at, updated_at, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tag_id) DO UPDATE SET
      usage_count = excluded.usage_count,
      distinct_member_count = excluded.distinct_member_count,
      last_used_at = excluded.last_used_at,
      updated_at = excluded.updated_at,
      computed_at = excluded.computed_at
  `); },

  get deleteAll() { return db.prepare(`DELETE FROM tag_stats`); },

  get listTagIdsByMediaId() { return db.prepare(`
    SELECT tag_id FROM media_tags WHERE media_id = ?
  `); },

  get upsertIncrement() { return db.prepare(`
    INSERT INTO tag_stats (tag_id, usage_count, distinct_member_count, last_used_at, created_at, updated_at, computed_at)
    VALUES (?, 1, 1, ?, ?, ?, ?)
    ON CONFLICT(tag_id) DO UPDATE SET
      usage_count = tag_stats.usage_count + 1,
      last_used_at = excluded.last_used_at,
      updated_at = excluded.updated_at,
      computed_at = excluded.computed_at
  `); },

  get decrementUsageCount() { return db.prepare(`
    UPDATE tag_stats
       SET usage_count = usage_count - 1,
           updated_at = ?,
           computed_at = ?
     WHERE tag_id = ?
  `); },

  get deleteZeroUsage() { return db.prepare(`
    DELETE FROM tag_stats WHERE tag_id = ? AND usage_count <= 0
  `); },

  get recomputeDistinctMemberCountForTag() { return db.prepare(`
    UPDATE tag_stats
       SET distinct_member_count = (
             SELECT COUNT(DISTINCT mi.uploader_member_id)
               FROM media_tags mt
               JOIN media_items mi ON mi.id = mt.media_id
              WHERE mt.tag_id = ?
                AND mi.moderation_status = 'active'
                AND mi.is_avatar = 0
           ),
           updated_at = ?,
           computed_at = ?
     WHERE tag_id = ?
  `); },

  // Popular tags for media discovery: the most-used PUBLIC tags. A tag is public
  // when 2+ distinct members use it (community adoption) OR it appears on
  // curator/system-uploaded content (the published catalog is public even though
  // a single account owns it). A single non-system member's personal tags match
  // neither branch, so private personal tags never leak into discovery.
  get listPopularPublicTags() { return db.prepare(`
    SELECT ts.tag_id, t.tag_normalized, t.tag_display,
           ts.usage_count, ts.distinct_member_count
    FROM tag_stats ts
    JOIN tags t ON t.id = ts.tag_id
    WHERE t.tag_normalized NOT LIKE '#by\\_%' ESCAPE '\\'
      AND (
            ts.distinct_member_count >= 2
            OR EXISTS (
                 SELECT 1 FROM media_tags mt
                 JOIN media_items mi ON mi.id = mt.media_id
                 JOIN members m ON m.id = mi.uploader_member_id
                 WHERE mt.tag_id = ts.tag_id
                   AND mi.moderation_status = 'active'
                   AND mi.is_avatar = 0
                   AND m.is_system = 1
               )
          )
    ORDER BY ts.usage_count DESC, ts.distinct_member_count DESC
    LIMIT ?
  `); },

  // Real community-popular tags only: at least two distinct members share the
  // tag. This is the "people are uploading and tagging" signal that ranks ahead
  // of curated starter seeds in the suggestion surface.
  get listMemberCommunityPopularTags() { return db.prepare(`
    SELECT ts.tag_id, t.tag_normalized, t.tag_display,
           ts.usage_count, ts.distinct_member_count
    FROM tag_stats ts
    JOIN tags t ON t.id = ts.tag_id
    WHERE t.tag_normalized NOT LIKE '#by\\_%' ESCAPE '\\'
      AND ts.distinct_member_count >= 2
    ORDER BY ts.usage_count DESC, ts.distinct_member_count DESC
    LIMIT ?
  `); },

  // Curator-published tags that are not yet shared by two distinct members.
  // Public (they ride system-owned content) but they fill suggestion slots only
  // after real community tags and the curated starter seeds.
  get listCuratorPublishedPopularTags() { return db.prepare(`
    SELECT ts.tag_id, t.tag_normalized, t.tag_display,
           ts.usage_count, ts.distinct_member_count
    FROM tag_stats ts
    JOIN tags t ON t.id = ts.tag_id
    WHERE t.tag_normalized NOT LIKE '#by\\_%' ESCAPE '\\'
      AND ts.distinct_member_count < 2
      AND EXISTS (
            SELECT 1 FROM media_tags mt
            JOIN media_items mi ON mi.id = mt.media_id
            JOIN members m ON m.id = mi.uploader_member_id
            WHERE mt.tag_id = ts.tag_id
              AND mi.moderation_status = 'active'
              AND mi.is_avatar = 0
              AND m.is_system = 1
          )
    ORDER BY ts.usage_count DESC, ts.distinct_member_count DESC
    LIMIT ?
  `); },

  // The All Tags half of the public browse page: community tags only, so a tag
  // one member uses many times stays personal and off the page, and the curated
  // catalog's single-uploader tags do not fill an alphabetical index. Unbounded
  // by design; the community-tag threshold is the only limit the page has.
  get listCommunityTagsAlphabetical() { return db.prepare(`
    SELECT ts.tag_id, t.tag_normalized, t.tag_display,
           ts.usage_count, ts.distinct_member_count
    FROM tag_stats ts
    JOIN tags t ON t.id = ts.tag_id
    WHERE t.tag_normalized NOT LIKE '#by\\_%' ESCAPE '\\'
      AND ts.distinct_member_count >= 2
    ORDER BY t.tag_normalized ASC
  `); },

  // Event hashtags that carry media, newest first. The event tag embeds its own
  // year (#event_{year}_{slug}), so a descending sort on the normalized form
  // orders by year without joining the events table; ordering within a year is
  // by slug and carries no recency meaning. Only an event with a public page is
  // listed: its organizer may tag media while it is a draft, and the list is
  // open to every visitor.
  get listRecentEventTagsWithMedia() { return db.prepare(`
    SELECT t.id AS tag_id, t.tag_normalized, t.tag_display, ts.usage_count
    FROM tags t
    JOIN tag_stats ts ON ts.tag_id = t.id
    WHERE t.is_standard = 1
      AND t.standard_type = 'event'
      AND ts.usage_count > 0
      AND EXISTS (SELECT 1 FROM events e WHERE e.hashtag_tag_id = t.id
                    AND e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL}))
    ORDER BY t.tag_normalized DESC
    LIMIT ?
  `); },

  get listStandardTagsWithMedia() { return db.prepare(`
    SELECT t.id AS tag_id, t.tag_normalized, t.tag_display, t.standard_type,
           ts.usage_count
    FROM tags t
    JOIN tag_stats ts ON ts.tag_id = t.id
    WHERE t.is_standard = 1
      AND ts.usage_count > 0
    ORDER BY t.standard_type, t.tag_display
  `); },

  get listMemberClubTags() { return db.prepare(`
    SELECT t.tag_normalized, t.tag_display
    FROM member_club_affiliations mca
    JOIN clubs c ON c.id = mca.club_id
    JOIN tags t ON t.id = c.hashtag_tag_id
    WHERE mca.member_id = ? AND mca.is_current = 1
    ORDER BY mca.is_primary DESC
  `); },

  // The hashtags of the member's own events starting inside a window (from, to),
  // newest first: a public event they placed in or hold a confirmed registration
  // for, and any event they currently organize that is not canceled, its draft
  // included, so an organizer can tag media before the event goes public.
  // Params: memberId (results), memberId (registration), memberId (organizer),
  // from, to, limit.
  get listMemberRecentEventTags() { return db.prepare(`
    SELECT t.tag_normalized, t.tag_display
    FROM events e
    JOIN tags t ON t.id = e.hashtag_tag_id
    WHERE e.start_date >= ? AND e.start_date <= ?
      AND (
        (e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
          AND (
            EXISTS (
              SELECT 1 FROM event_result_entries ere
              JOIN event_result_entry_participants erep ON erep.result_entry_id = ere.id
              WHERE ere.event_id = e.id AND erep.member_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM registrations r
              WHERE r.event_id = e.id AND r.member_id = ? AND r.status = 'confirmed'
            )
          ))
        OR (e.status <> 'canceled' AND EXISTS (
          SELECT 1 FROM event_organizers_current eo WHERE eo.event_id = e.id AND eo.member_id = ?
        ))
      )
    ORDER BY e.start_date DESC, e.id DESC
    LIMIT ?
  `); },

  // The hashtags of public events starting inside a window, whether or not any
  // media carries them yet, so a member can tag an event before anyone else has.
  // Events already started come first, newest first, because people mostly share
  // from events they have been to; the soonest upcoming ones fill what is left.
  // Only the statuses a public event page shows.
  // Params: from, to, today, today, limit.
  get listRecentPublicEventTags() { return db.prepare(`
    SELECT t.tag_normalized, t.tag_display
    FROM events e
    JOIN tags t ON t.id = e.hashtag_tag_id
    WHERE e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
      AND t.is_standard = 1
      AND t.standard_type = 'event'
      AND e.start_date >= ?
      AND e.start_date <= ?
    ORDER BY e.start_date > ? ASC,
             CASE WHEN e.start_date <= ? THEN e.start_date END DESC,
             e.start_date ASC, e.id ASC
    LIMIT ?
  `); },
};

// Tag autocomplete for /tags/suggest. Matches the bare term as a `#<term>%`
// prefix, and applies the same ontology expansion the /media/browse search uses:
// a term also surfaces the trick tags of every trick that carries `<term>` as a
// modifier (so typing "pixie" surfaces modifier-carrying folk names like
// #pigbeater, which do not share the `#pixie` prefix). A term that is no
// modifier gains nothing from that branch, so ordinary prefix suggestions are
// unchanged. A tag leading to an empty gallery is not suggested: it needs live
// media (a recorded use), or a public event or open club that holds it, whose
// hashtag is offered before its first use. A tag nobody may apply is never
// suggested: a retired one, or a club hashtag no club holds. The tag that is exactly the term sorts first, so
// more popular longer tags never push it past the limit.
export function suggestTagsForTerm(term: string, limit: number): TagSuggestRow[] {
  const escaped = term.replace(/[%_\\]/g, c => '\\' + c);
  const pattern = `#${escaped}%`;
  return db.prepare(`
    SELECT t.tag_normalized, t.tag_display,
           ts.usage_count
    FROM tags t
    LEFT JOIN tag_stats ts ON ts.tag_id = t.id
    WHERE (
        t.tag_normalized LIKE ? ESCAPE '\\'
        OR t.id IN (
          SELECT t2.id FROM tags t2
          JOIN freestyle_trick_modifier_links ml ON t2.tag_normalized = '#' || ml.trick_slug
          WHERE ml.modifier_slug = ?
        )
      )
      AND t.tag_normalized NOT LIKE '#by\\_%' ESCAPE '\\'
      AND t.retired_at IS NULL
      AND (COALESCE(ts.usage_count, 0) > 0
           OR EXISTS (SELECT 1 FROM events e WHERE e.hashtag_tag_id = t.id
                        AND e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL}))
           OR EXISTS (SELECT 1 FROM clubs_open c WHERE c.hashtag_tag_id = t.id))
      AND NOT (t.is_standard = 1 AND t.standard_type = 'club'
               AND NOT EXISTS (SELECT 1 FROM clubs_all c WHERE c.hashtag_tag_id = t.id))
      -- The hashtag of an event whose page is not public (a draft, a pending
      -- or a canceled event) is never offered.
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.hashtag_tag_id = t.id
                        AND e.status NOT IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL}))
    ORDER BY (t.tag_normalized = '#' || ?) DESC,
             COALESCE(ts.distinct_member_count, 0) DESC,
             COALESCE(ts.usage_count, 0) DESC,
             t.id DESC
    LIMIT ?
  `).all(pattern, term, term, limit) as TagSuggestRow[];
}

export interface MediaJobRow {
  id: string;
  kind: 'curator_video';
  state:
    | 'pending_upload'
    | 'pending_transcode'
    | 'processing'
    | 'succeeded'
    | 'failed';
  admin_member_id: string;
  source_video_key: string | null;
  source_poster_key: string | null;
  caption: string | null;
  tags: string;
  source_filename: string | null;
  external_url: string | null;
  media_id: string | null;
  retry_count: number;
  last_error: string | null;
  last_attempted_at: string | null;
  lease_expires_at: string | null;
  expires_at: string | null;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  version: number;
}

export const mediaJobs = {
  get insertPendingUpload() { return db.prepare(`
    INSERT INTO media_jobs (
      id, created_at, created_by, updated_at, updated_by, version,
      kind, state, admin_member_id,
      source_video_key, source_poster_key,
      caption, tags, source_filename, external_url,
      retry_count, expires_at
    ) VALUES (?, ?, ?, ?, ?, 1,
      ?, 'pending_upload', ?,
      ?, ?,
      ?, ?, ?, ?,
      0, ?)
  `); },

  get findById() { return db.prepare(`
    SELECT * FROM media_jobs WHERE id = ?
  `); },

  get findByIdForAdmin() { return db.prepare(`
    SELECT * FROM media_jobs WHERE id = ? AND admin_member_id = ?
  `); },

  get markPendingTranscode() { return db.prepare(`
    UPDATE media_jobs
    SET state = 'pending_transcode',
        expires_at = NULL,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND admin_member_id = ? AND state = 'pending_upload'
  `); },

  get claimForProcessing() { return db.prepare(`
    UPDATE media_jobs
    SET state = 'processing',
        last_attempted_at = ?,
        lease_expires_at = ?,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND state = 'pending_transcode'
  `); },

  get markSucceeded() { return db.prepare(`
    UPDATE media_jobs
    SET state = 'succeeded',
        media_id = ?,
        lease_expires_at = NULL,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND state = 'processing'
  `); },

  get markFailedRetry() { return db.prepare(`
    UPDATE media_jobs
    SET state = 'pending_transcode',
        retry_count = retry_count + 1,
        last_error = ?,
        last_attempted_at = NULL,
        lease_expires_at = NULL,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND state = 'processing'
  `); },

  get markFailedTerminal() { return db.prepare(`
    UPDATE media_jobs
    SET state = 'failed',
        retry_count = retry_count + 1,
        last_error = ?,
        lease_expires_at = NULL,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND state = 'processing'
  `); },

  get selectOrphanedProcessing() { return db.prepare(`
    SELECT * FROM media_jobs
    WHERE state = 'processing'
      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
  `); },

  get selectDispatchablePendingTranscode() { return db.prepare(`
    SELECT * FROM media_jobs
    WHERE state = 'pending_transcode'
  `); },

  get resetOrphanedToTranscode() { return db.prepare(`
    UPDATE media_jobs
    SET state = 'pending_transcode',
        last_attempted_at = NULL,
        lease_expires_at = NULL,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND state = 'processing'
      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
  `); },
};

export interface CuratorSlotMediaRow {
  id: string;
  media_type: 'photo' | 'video';
  video_platform: 'youtube' | 'vimeo' | 'tiktok' | 'instagram' | 's3' | null;
  video_id: string | null;
  video_url: string | null;
  thumbnail_url: string | null;
  caption: string | null;
  s3_key_thumb: string | null;
  s3_key_display: string | null;
  start_seconds: number | null;
  end_seconds: number | null;
}

// Photo rows have s3_key_thumb / s3_key_display populated and the video_*
// columns NULL. Video rows are platform-shaped:
//   's3'      → video_id holds the S3 key for the bytes; thumbnail_url is a
//               /media/... URL to the seeded poster; video_url is NULL.
//   'youtube' → video_id holds the YouTube video id; video_url holds the full
//               youtube.com URL; thumbnail_url is NULL (the gallery service
//               derives https://i.ytimg.com/vi/{id}/hqdefault.jpg at render
//               time, since YouTube thumbnails are a deterministic function
//               of the video id).
//   'vimeo'   → video_id holds the Vimeo video id; video_url holds the full
//               vimeo.com URL; thumbnail_url holds the sidecar-supplied
//               i.vimeocdn.com poster URL (Vimeo thumbnails are NOT derivable
//               from the video id).
//   'tiktok', 'instagram' → video_id holds the post's id (TikTok's numeric
//               id, Instagram's shortcode); video_url holds the canonical
//               post URL; thumbnail_url is NULL. These are link-only items:
//               never embedded, their page links out to the post.
// Shaping must branch on media_type and, for videos, on video_platform.
export interface CuratorGalleryRow {
  id: string;
  media_type: 'photo' | 'video';
  caption: string | null;
  uploaded_at: string;
  s3_key_thumb: string | null;
  s3_key_display: string | null;
  video_platform: 'youtube' | 'vimeo' | 'tiktok' | 'instagram' | 's3' | null;
  video_id: string | null;
  video_url: string | null;
  thumbnail_url: string | null;
  width_px: number | null;
  height_px: number | null;
  start_seconds: number | null;
  end_seconds: number | null;
}

export interface CuratorMediaCountRow {
  n: number;
}

// Row shapes for named-gallery URL bookmarks (member_galleries +
// member_gallery_tags). FH-owned rows back the public hub at /media; the
// criteria-tag list defines the tag-AND view rendered at /media/<id>.
export interface FhNamedGalleryRow {
  id: string;
  name: string;
  description: string;
  sort_order: 'upload_desc' | 'upload_asc' | 'caption_asc';
}

export type GallerySortOrder = FhNamedGalleryRow['sort_order'];

export interface FhNamedGalleryTagRow {
  id: string;
  tag_display: string;
}

export interface ExistingAvatarRow {
  id: string;
  s3_key_thumb: string;
  s3_key_display: string;
}

export interface AvatarUploadCountRow {
  upload_count: number;
}

// ── Legacy claim ────────────────────────────────────────────────────────────────

export interface AlreadyClaimedRow {
  legacy_member_id: string;
}

export interface HistoricalPersonClaimRow {
  person_id: string;
  person_name: string;
  aliases: string | null;
  legacy_member_id: string | null;
  country: string | null;
  hof_member: number;
  bap_member: number;
  hof_induction_year: number | null;
  bap_induction_year: number | null;
  first_year: number | null;
  is_deceased: number;
}

export const legacyClaim = {
  get findHistoricalPersonByLegacyId() { return db.prepare(`
    SELECT person_id, person_name, aliases, legacy_member_id, country,
           hof_member, bap_member, hof_induction_year, bap_induction_year, first_year, is_deceased
    FROM historical_persons
    WHERE legacy_member_id = ?
    LIMIT 1
  `); },

  get findHistoricalPersonById() { return db.prepare(`
    SELECT person_id, person_name, aliases, legacy_member_id, country,
           hof_member, bap_member, hof_induction_year, bap_induction_year, first_year, is_deceased
    FROM historical_persons
    WHERE person_id = ?
    LIMIT 1
  `); },

  // Records whose alias list contains the text anywhere; the service keeps only
  // a whole-alias match. Unpaginated, so no tiebreaker is needed.
  get listHistoricalPersonsByAliasText() { return db.prepare(`
    SELECT person_id, person_name, aliases, legacy_member_id, country,
           hof_member, bap_member, hof_induction_year, bap_induction_year, first_year, is_deceased
    FROM historical_persons
    WHERE aliases LIKE '%' || ? || '%' ESCAPE '\\'
    ORDER BY person_id
  `); },

  get checkLegacyIdAlreadyClaimed() { return db.prepare(`
    SELECT id
    FROM members
    WHERE legacy_member_id = ?
      AND deleted_at IS NULL
    LIMIT 1
  `); },

  get checkAlreadyClaimed() { return db.prepare(`
    SELECT legacy_member_id
    FROM members
    WHERE id = ?
      AND legacy_member_id IS NOT NULL
  `); },

  // Street address and postal code are deliberately NOT copied here. Nothing
  // on the platform reads them off a member row: there is no edit surface, no
  // page renders them, and the Official IFPA Roster does not show them. Personal data
  // is not retained without a stated purpose, so they stay in the archival
  // legacy snapshot, which is where the historical record belongs. The purge
  // and revert-scrub statements still clear both columns, because rows claimed
  // before this change carry values.
  get transferLegacyFields() { return db.prepare(`
    UPDATE members
    SET
      legacy_member_id = ?,
      legacy_user_id   = COALESCE(legacy_user_id, ?),
      legacy_email     = COALESCE(legacy_email, ?),
      bio              = CASE WHEN bio = '' THEN ? ELSE bio END,
      birth_date       = COALESCE(birth_date, ?),
      city             = CASE WHEN city IS NULL OR city = '' THEN ? ELSE city END,
      region           = CASE WHEN region IS NULL OR region = '' THEN ? ELSE region END,
      country          = CASE WHEN country IS NULL OR country = '' THEN ? ELSE country END,
      ifpa_join_date   = COALESCE(ifpa_join_date, ?),
      is_hof           = MAX(is_hof, ?),
      is_bap           = MAX(is_bap, ?),
      first_competition_year = COALESCE(first_competition_year, ?),
      updated_at       = ?,
      updated_by       = 'claim_merge',
      version          = version + 1
    WHERE id = ?
  `); },

  // Copies identity-defining fields from a linked historical_persons row into
  // the claiming members row. Called in the same transaction as
  // setMemberHistoricalPersonId so search / hero / profile surfaces reflect
  // the HP's country, HoF/BAP status, and induction years on the member row.
  // Fill-if-empty for free-text fields, OR semantics for boolean honors.
  get mergeHistoricalPersonFields() { return db.prepare(`
    UPDATE members
    SET
      country                = CASE WHEN country IS NULL OR country = '' THEN ? ELSE country END,
      is_hof                 = MAX(is_hof, ?),
      is_bap                 = MAX(is_bap, ?),
      hof_inducted_year      = COALESCE(hof_inducted_year, ?),
      first_competition_year = COALESCE(first_competition_year, ?),
      updated_at             = ?,
      updated_by             = 'claim_merge',
      version                = version + 1
    WHERE id = ?
  `); },

  // The competition data is incomplete, so a record that starts later than the
  // year the member gave proves nothing, but an older published result does: the
  // record's year replaces theirs, which is set aside for an undo to put back.
  // A blank year is not this statement's concern; the merge above fills it.
  // Params: (recordYear, now, memberId, recordYear).
  get takeOlderRecordYear() { return db.prepare(`
    UPDATE members
    SET
      claim_replaced_first_competition_year = first_competition_year,
      first_competition_year                = ?,
      updated_at                            = ?,
      updated_by                            = 'claim_merge',
      version                               = version + 1
    WHERE id = ? AND first_competition_year > ?
  `); },

  // Re-assert the curated historical record's values over values the legacy
  // dump left on the member row in an EARLIER transaction.
  //
  // Curated data outranks the dump, but both merge statements fill only empty
  // columns, so write order settles precedence within one claim and nothing
  // settles it across two: a member who claims their legacy account first and
  // the curated record later would keep the dump's country and first year
  // forever, because the second merge finds those columns already filled.
  //
  // A column moves only when it still holds exactly what the legacy transfer
  // wrote, which is the same equality test the claim revert uses so that a
  // value the member typed themselves is never touched. `IS` rather than `=`
  // so a NULL on either side compares correctly; a curated value of NULL means
  // the record says nothing and leaves the column alone.
  get reassertCuratedOverLegacyFields() { return db.prepare(`
    UPDATE members
    SET
      city   = CASE WHEN ? = 1 AND country IS ? THEN NULL ELSE city END,
      region = CASE WHEN ? = 1 AND country IS ? THEN NULL ELSE region END,
      country = CASE
        WHEN ? IS NOT NULL AND country IS ? THEN ?
        ELSE country END,
      first_competition_year = CASE
        WHEN ? IS NOT NULL AND first_competition_year IS ? THEN ?
        ELSE first_competition_year END,
      updated_at = ?,
      updated_by = 'claim_merge',
      version    = version + 1
    WHERE id = ?
  `); },

  // Used by the HP-only claim flow (scenarios D and E): check that no other
  // live member already owns this HP. The partial UNIQUE index on
  // members.historical_person_id ultimately enforces this at write time; this
  // read is for a friendly error rather than a raw constraint failure.
  // Whether marking this member deceased cascaded the flag onto this record.
  // Parameters: member id, record id.
  // The marking that cascaded onto the record, when it still stands: a marking
  // removed as an error since did not leave the flag there. A revert in the
  // same millisecond as its marking counts as after it, since a revert can
  // only follow a marking and audit rows carry no finer order; reading the tie
  // the other way clears a flag set on the record for its own reasons, and a
  // dead player reads as living.
  get findDeceasedCascadeOntoRecord() { return db.prepare(`
    SELECT m.id FROM audit_entries m
    WHERE m.action_type = 'member.deceased_marked'
      AND m.entity_type = 'member' AND m.entity_id = ?
      AND json_extract(m.metadata_json, '$.cascaded_to_historical_person') = 1
      AND json_extract(m.metadata_json, '$.historical_person_id') = ?
      AND NOT EXISTS (
        SELECT 1 FROM audit_entries r
        WHERE r.action_type = 'member.deceased_reverted'
          AND r.entity_type = 'member' AND r.entity_id = m.entity_id
          AND r.occurred_at >= m.occurred_at
      )
    LIMIT 1
  `); },

  get clearDeceasedFlagOnRecord() { return db.prepare(`
    UPDATE historical_persons SET is_deceased = 0 WHERE person_id = ? AND is_deceased = 1
  `); },

  // The member's completed-claim audit row that took one record, directly or
  // transitively; the dispute revert binds its forensic events to this id. A
  // member who claimed an account and a record separately holds two such rows,
  // so the row is chosen by the record, never by recency alone. Parameters:
  // member id, then the record id four times.
  get findClaimAuditForRecord() { return db.prepare(`
    SELECT id FROM audit_entries
    WHERE entity_type = 'member' AND entity_id = ?
      AND (
        (action_type = 'claim.legacy_account'
          AND (json_extract(metadata_json, '$.legacy_member_id') = ?
            OR json_extract(metadata_json, '$.transitive_hp_id') = ?))
        OR (action_type = 'claim.historical_person'
          AND (json_extract(metadata_json, '$.person_id') = ?
            OR json_extract(metadata_json, '$.transitive_legacy_id') = ?))
      )
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // Who holds this historical record, for the claim surfaces that must treat a
  // held record as taken. Reading the rows whose record still stands is what
  // makes the two permanent holders visible here on their own: a deceased member
  // keeps the link through the contact scrub, and an honoree keeps it through
  // account erasure, so neither record is ever offered for re-claim by someone
  // else. A record whose holder was deleted or fully erased is claimable again,
  // which is why the view and not the bare table is the right read.
  get findMemberClaimingHp() { return db.prepare(`
    SELECT id, slug
    FROM members_of_record
    WHERE historical_person_id = ?
    LIMIT 1
  `); },

  get checkMemberHasHp() { return db.prepare(`
    SELECT historical_person_id
    FROM members
    WHERE id = ?
      AND historical_person_id IS NOT NULL
  `); },

  // Read the identifying fields needed to evaluate a claim: the member's slug
  // (for post-claim redirect), real_name (for surname reconciliation against
  // the HP or legacy account), existing linkage state, and the verified-email
  // signal that lets the login email count as a matching key.
  // The honor flags come with the row because a revert decides, per honor,
  // whether the flag the member carries came from the claim being reverted; a
  // flag they never held is not something a revert can clear.
  get findClaimingMember() { return db.prepare(`
    SELECT id, slug, real_name, legacy_member_id, historical_person_id,
           login_email_normalized, email_verified_at, birth_date, country,
           is_hof, is_bap
    FROM members
    WHERE id = ?
      AND deleted_at IS NULL
      AND personal_data_purged_at IS NULL
  `); },

  // The same fields for an administrator taking a claim back. It also reaches a
  // deceased member whose contact details were cleared, and an account inside its
  // deletion grace period: until the records they hold are freed, their real
  // owner cannot claim them.
  get findClaimingMemberForUndo() { return db.prepare(`
    SELECT m.id, m.slug, m.real_name, m.legacy_member_id, m.historical_person_id,
           m.login_email_normalized, m.email_verified_at, m.birth_date, m.country,
           m.is_hof, m.is_bap, m.deleted_at
    FROM members AS m
    WHERE m.id = ? AND ${notErasedSql('m')}
  `); },

  // Who holds a record, as an administrator adjudicating a link reads it.
  get findHolderForAdmin() { return db.prepare(`
    SELECT m.id, m.slug, m.display_name, m.is_deceased, ${notPendingSql('m')} AS is_nameable
    FROM members AS m WHERE m.id = ?
  `); },

  // Everything the claim step's matching reads from the member's own row: the
  // name parts, the verified login email, the date of birth, the country and
  // the two identity links already held.
  get findMemberForMatch() { return db.prepare(`
    SELECT id, real_name, given_names, family_name,
           login_email_normalized, email_verified_at, birth_date, country,
           legacy_member_id, historical_person_id
    FROM members
    WHERE id = ?
      AND deleted_at IS NULL
      AND personal_data_purged_at IS NULL
  `); },

  // Junk and archived clubs are left out here as on the club cards.
  get listClubAffiliationsForPerson() { return db.prepare(`
    SELECT lcc.display_name
      FROM legacy_person_club_affiliations lpca
      JOIN legacy_club_candidates lcc
        ON lpca.legacy_club_candidate_id = lcc.id
     WHERE lpca.historical_person_id = ?
       AND lcc.classification != 'junk'
       AND lcc.lifecycle_state IS NULL
  `); },

  get listEventsAttendedByPerson() { return db.prepare(`
    SELECT DISTINCT e.title,
           CAST(substr(e.start_date, 1, 4) AS INTEGER) AS year
      FROM event_result_entry_participants erep
      JOIN event_result_entries ere ON erep.result_entry_id = ere.id
      JOIN events e ON ere.event_id = e.id
     WHERE erep.historical_person_id = ?
     ORDER BY year DESC
  `); },
};

// ── legacy_members ──────────────────────────────────────────────────────────
//
// Permanent archival table of old footbag.org user accounts. Claim marks
// (claimed_by_member_id + claimed_at) but does not delete the row; PII purge
// clears the claim fields so the legacy account becomes claimable again.
// ---------------------------------------------------------------------------
export interface LegacyMemberRow {
  legacy_member_id: string;
  legacy_user_id: string | null;
  legacy_email: string | null;
  legacy_email2: string | null;
  legacy_email3: string | null;
  real_name: string | null;
  display_name: string | null;
  display_name_normalized: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  bio: string | null;
  birth_date: string | null;
  street_address: string | null;
  postal_code: string | null;
  ifpa_join_date: string | null;
  first_competition_year: number | null;
  is_hof: number;
  is_bap: number;
  legacy_is_admin: number;
  legacy_ever_paid_tier2: number;
  legacy_ever_paid_tier1_lifetime: number;
  legacy_tier1_annual_active_at_cutover: number;
  legacy_was_board_at_cutover: number;
  import_source: string | null;
  imported_at: string;
  version: number;
  claimed_by_member_id: string | null;
  claimed_at: string | null;
}

export const legacyMembers = {
  get insert() { return db.prepare(`
    INSERT INTO legacy_members (
      legacy_member_id,
      legacy_user_id, legacy_email, legacy_email2, legacy_email3,
      real_name, display_name, display_name_normalized,
      city, region, country,
      bio, birth_date, street_address, postal_code,
      ifpa_join_date, first_competition_year,
      is_hof, is_bap, legacy_is_admin,
      import_source, imported_at,
      version
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
    )
  `); },

  get findByLegacyMemberId() { return db.prepare(`
    SELECT
      legacy_member_id,
      legacy_user_id, legacy_email, legacy_email2, legacy_email3,
      real_name, display_name,
      bio, birth_date, street_address, postal_code,
      city, region, country,
      ifpa_join_date, first_competition_year,
      is_hof, is_bap, legacy_is_admin,
      legacy_ever_paid_tier2, legacy_ever_paid_tier1_lifetime, legacy_tier1_annual_active_at_cutover,
      legacy_was_board_at_cutover,
      claimed_by_member_id, claimed_at
    FROM legacy_members
    WHERE legacy_member_id = ?
  `); },

  // Where a legacy account's row came from: the archive link service links an
  // archived profile page only for an account the member load imported from
  // the old site's own data.
  get findImportSource() { return db.prepare(`
    SELECT import_source
    FROM legacy_members
    WHERE legacy_member_id = ?
  `); },

  get markClaimed() { return db.prepare(`
    UPDATE legacy_members
    SET
      claimed_by_member_id = ?,
      claimed_at           = ?,
      version              = version + 1
    WHERE legacy_member_id = ?
      AND claimed_by_member_id IS NULL
  `); },

  get clearClaim() { return db.prepare(`
    UPDATE legacy_members
    SET
      claimed_by_member_id = NULL,
      claimed_at           = NULL,
      version              = version + 1
    WHERE legacy_member_id = ?
  `); },

  // Clear members.legacy_member_id when reverting a claim.
  // Caller wraps in the same transaction as the legacy_members.clearClaim
  // call so the linkage state is mutually consistent at COMMIT time.
  get clearMemberLegacyLink() { return db.prepare(`
    UPDATE members
    SET
      legacy_member_id = NULL,
      updated_at       = ?,
      updated_by       = ?,
      version          = version + 1
    WHERE id = ?
  `); },

  // Clear members.historical_person_id when the HP back-link came from the
  // legacy claim being reverted. Direct-HP claims (HP without matching
  // legacy_member_id) are preserved by the caller's conditional check.
  get clearMemberHistoricalPersonId() { return db.prepare(`
    UPDATE members
    SET
      historical_person_id = NULL,
      claim_replaced_first_competition_year = NULL,
      updated_at           = ?,
      updated_by           = ?,
      version              = version + 1
    WHERE id = ?
  `); },

  // The results naming both a member and the record a reverted claim linked to
  // them. The member's own place in one is known by their registration for the
  // event; anywhere else they are named only because they held the record.
  // Params: (memberId, personId).
  get listResultsCreditingBoth() { return db.prepare(`
    SELECT p.id,
           EXISTS (
             SELECT 1 FROM registrations r
              WHERE r.event_id = e.event_id AND r.member_id = p.member_id AND r.status = 'confirmed'
           ) AS is_members_own
      FROM event_result_entry_participants p
      JOIN event_result_entries e ON e.id = p.result_entry_id
     WHERE p.member_id = ? AND p.historical_person_id = ?
     ORDER BY p.id
  `); },

  // Params: (now, updatedBy, participantId).
  get takeMemberOffResult() { return db.prepare(`
    UPDATE event_result_entry_participants
       SET member_id = NULL, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // Params: (now, updatedBy, participantId).
  get takeRecordOffResult() { return db.prepare(`
    UPDATE event_result_entry_participants
       SET historical_person_id = NULL, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // Put back the year the member gave when the record whose older year replaced
  // it is unlinked. A save that changes the year drops the set-aside one, so one
  // still held means the member has not changed it. The record's year is not
  // compared: results added since the claim can have moved it.
  // Params: (now, updatedBy, memberId).
  get restoreReplacedYear() { return db.prepare(`
    UPDATE members
    SET
      first_competition_year                = claim_replaced_first_competition_year,
      claim_replaced_first_competition_year = NULL,
      updated_at                            = ?,
      updated_by                            = ?,
      version                               = version + 1
    WHERE id = ?
      AND claim_replaced_first_competition_year IS NOT NULL
  `); },

  // The member fields a claim's merge may fill, read before and after the
  // merge so the claim can record which ones it filled. Param: (memberId).
  get findLegacyMergeSnapshot() { return db.prepare(`
    SELECT legacy_user_id, legacy_email, bio, birth_date, street_address, postal_code,
           city, region, country, ifpa_join_date, first_competition_year,
           is_hof, is_bap, hof_inducted_year
      FROM members WHERE id = ?
  `); },

  // The member's identity links and the fields a claim revert can clear, read
  // before and after a rehearsed revert so its confirmation page lists exactly
  // what it removes. Param: (memberId).
  get findRevertSnapshot() { return db.prepare(`
    SELECT legacy_member_id, historical_person_id, legacy_user_id, legacy_email, bio, birth_date,
           street_address, postal_code, city, region, country, ifpa_join_date, first_competition_year,
           claim_replaced_first_competition_year, is_hof, is_bap
      FROM members WHERE id = ?
  `); },

  // The fields each of the member's claims recorded filling, for every claim
  // that took the legacy account or the historical record a revert unlinks,
  // directly or transitively. A member can hold an account and a record from
  // two separate claims, so a revert unions them rather than trusting one row.
  // A null id matches nothing. Params: (memberId, legacyId, recordId,
  // recordId, legacyId).
  get listClaimFilledFieldsForRecords() { return db.prepare(`
    SELECT json_extract(metadata_json, '$.filled_fields') AS filled_fields
      FROM audit_entries
     WHERE entity_type = 'member' AND entity_id = ?
       AND (
         (action_type = 'claim.legacy_account'
           AND (json_extract(metadata_json, '$.legacy_member_id') = ?
             OR json_extract(metadata_json, '$.transitive_hp_id') = ?))
         OR (action_type = 'claim.historical_person'
           AND (json_extract(metadata_json, '$.person_id') = ?
             OR json_extract(metadata_json, '$.transitive_legacy_id') = ?))
       )
  `); },

  // Undo the personal fields a claim merge copied onto the member row when the
  // claim is reverted, so a disputed or mistaken link leaves none of the linked
  // record's PII (birth date, address, bio, join date) behind. The merge is
  // fill-if-empty, so a field is cleared only where it still equals the value
  // the claim copied (passed as parameters); a value the member entered
  // themselves is left untouched. HoF/BAP honors are decided separately.
  get scrubClaimedLegacyFields() { return db.prepare(`
    UPDATE members
    SET
      legacy_user_id         = CASE WHEN legacy_user_id = ? THEN NULL ELSE legacy_user_id END,
      legacy_email           = CASE WHEN legacy_email = ? THEN NULL ELSE legacy_email END,
      bio                    = CASE WHEN bio = ? THEN '' ELSE bio END,
      birth_date             = CASE WHEN birth_date = ? THEN NULL ELSE birth_date END,
      street_address         = CASE WHEN street_address = ? THEN NULL ELSE street_address END,
      postal_code            = CASE WHEN postal_code = ? THEN NULL ELSE postal_code END,
      city                   = CASE WHEN city = ? THEN NULL ELSE city END,
      region                 = CASE WHEN region = ? THEN NULL ELSE region END,
      country                = CASE WHEN country = ? THEN NULL ELSE country END,
      ifpa_join_date         = CASE WHEN ifpa_join_date = ? THEN NULL ELSE ifpa_join_date END,
      first_competition_year = CASE WHEN first_competition_year = ? THEN NULL ELSE first_competition_year END,
      updated_at             = ?,
      updated_by             = ?,
      version                = version + 1
    WHERE id = ?
  `); },

  // Drop the honor flags a claim merge derived, on a claim revert. When a revert
  // leaves the member linked to no honored record, flags that came from the
  // reverted claim must go -- otherwise a reverted (often disputed) claim
  // strands a HoF/BAP badge, and the public profile visibility it confers, on a
  // member who no longer holds the honor. The caller skips this in the two cases
  // where the honor did not come from the reverted claim: a separate
  // historical-person link that survives the revert and still backs it, and an
  // administrator's own honor grant, which stands on its own ledger row.
  // Decided per honor, because the two are independent: a member can hold one
  // by an administrator's grant and the other from the reverted claim, and
  // clearing both because one of them qualifies strands the other exactly the
  // way this statement exists to prevent.
  // Params: (clearHof, clearHof, clearBap, clearBap, updatedAt, updatedBy, memberId).
  get clearDerivedHonors() { return db.prepare(`
    UPDATE members
    SET
      is_hof            = CASE WHEN ? = 1 THEN 0 ELSE is_hof END,
      hof_inducted_year = CASE WHEN ? = 1 THEN NULL ELSE hof_inducted_year END,
      is_bap            = CASE WHEN ? = 1 THEN 0 ELSE is_bap END,
      bap_inducted_year = CASE WHEN ? = 1 THEN NULL ELSE bap_inducted_year END,
      updated_at        = ?,
      updated_by        = ?,
      version           = version + 1
    WHERE id = ?
  `); },

  // Written as part of the claim transaction when the claimed legacy_members
  // row has a matching historical_persons.legacy_member_id. Sets the
  // derived member↔HP link.
  get setMemberHistoricalPersonId() { return db.prepare(`
    UPDATE members
    SET
      historical_person_id = ?,
      updated_at           = ?,
      updated_by           = 'claim_merge',
      version              = version + 1
    WHERE id = ?
      AND historical_person_id IS NULL
  `); },

  // Administrator's lookup over the old accounts nobody holds, by exact id or
  // username, or by part of the name or an email address. The member-facing
  // paths match on an exact identifier only, which is right for a member
  // proving an account is theirs and useless to an administrator who has been
  // asked to find one. Claimed rows are excluded because there is nothing left
  // to decide about them and their holder is reachable from the member lookup.
  //
  // Admin-only, and read behind the admin route gate: identity resolution is
  // internal, and these rows carry a person's legal name and date of birth.
  // Params: the name as typed, twice (real name, display name); exact id;
  // lowered username; lowered email, three times; limit.
  get searchUnclaimedForAdmin() { return db.prepare(`
    SELECT legacy_member_id, legacy_user_id, real_name, display_name,
           birth_date, city, region, country,
           ifpa_join_date, first_competition_year, is_hof, is_bap,
           MAX(name_match(real_name, ?), name_match(display_name, ?)) AS match_rank
    FROM legacy_members
    WHERE claimed_by_member_id IS NULL
      AND (
        match_rank > 0
        OR legacy_member_id = ?
        OR lower_unicode(legacy_user_id) = ?
        OR LOWER(COALESCE(legacy_email, '')) = ?
        OR LOWER(COALESCE(legacy_email2, '')) = ?
        OR LOWER(COALESCE(legacy_email3, '')) = ?
      )
    -- legacy_members has no id column; legacy_member_id is its primary key, so
    -- it is the tiebreaker that keeps same-named accounts in a stable order.
    ORDER BY match_rank = 1, COALESCE(display_name, real_name) COLLATE NOCASE, legacy_member_id
    LIMIT ?
  `); },

  // The administrator's find over every old account, claimed or not, matched
  // as the unclaimed search above matches, with the member who holds it. The
  // params are that search's.
  get searchAllForAdmin() { return db.prepare(`
    SELECT MAX(name_match(lm.real_name, ?), name_match(lm.display_name, ?)) AS match_rank,
           lm.legacy_member_id, lm.legacy_user_id, lm.real_name, lm.display_name,
           lm.city, lm.region, lm.country,
           m.id AS claimed_by_member_id, m.display_name AS claimed_by_display_name,
           ${notPendingSql('m')} AS claimed_by_is_nameable
    FROM legacy_members AS lm
    LEFT JOIN members AS m
      ON m.id = lm.claimed_by_member_id
    WHERE match_rank > 0
       OR lm.legacy_member_id = ?
       OR lower_unicode(lm.legacy_user_id) = ?
       OR LOWER(COALESCE(lm.legacy_email, '')) = ?
       OR LOWER(COALESCE(lm.legacy_email2, '')) = ?
       OR LOWER(COALESCE(lm.legacy_email3, '')) = ?
    -- legacy_members has no id column; legacy_member_id is its primary key and
    -- the tiebreaker that keeps same-named accounts in a stable order.
    ORDER BY match_rank = 1, COALESCE(lm.display_name, lm.real_name) COLLATE NOCASE, lm.legacy_member_id
    LIMIT ?
  `); },

  // The claim step's name index over old accounts: every account carrying a
  // real name, held or not, because a held account is still reported to the
  // administrator's candidate view. Unpaginated, so no tiebreaker is needed.
  get listNamesForMatch() { return db.prepare(`
    SELECT legacy_member_id, real_name
    FROM legacy_members
    WHERE real_name IS NOT NULL AND TRIM(real_name) <> ''
  `); },

  // Accounts carrying one exact date of birth, for the surname-plus-date key.
  // Unpaginated, so no tiebreaker is needed.
  get listByBirthDate() { return db.prepare(`
    SELECT legacy_member_id, real_name, birth_date
    FROM legacy_members
    WHERE birth_date = ?
  `); },

  // Every account carrying one address in any of its three email slots, held
  // or not, with the slot it sits in. Legacy emails are stored lowercase, so the
  // BINARY email indexes serve the equality seek. Unpaginated.
  get listByEmail() { return db.prepare(`
    SELECT legacy_member_id, 1 AS slot FROM legacy_members WHERE legacy_email = ?
    UNION ALL
    SELECT legacy_member_id, 2 AS slot FROM legacy_members WHERE legacy_email2 = ?
    UNION ALL
    SELECT legacy_member_id, 3 AS slot FROM legacy_members WHERE legacy_email3 = ?
  `); },

  // Profile-settings listing: every legacy_members row claimed by a live
  // member. Today there is at most one per member (single-claim enforced
  // by the partial UNIQUE on members.legacy_member_id), but the listing
  // shape is preserved for forward-compat with admin-driven multi-claim
  // recovery flows.
  get listClaimedByMember() { return db.prepare(`
    SELECT legacy_member_id,
           COALESCE(display_name, real_name) AS display_name,
           claimed_at
    FROM legacy_members
    WHERE claimed_by_member_id = ?
    ORDER BY claimed_at ASC
  `); },
};

// ---------------------------------------------------------------------------
// memberOnboarding
// ---------------------------------------------------------------------------
// Per-member onboarding-wizard task rows. Owned by MemberOnboardingService.

export interface MemberOnboardingTaskRow {
  id: string;
  member_id: string;
  task_type: string;
  state: string;
  completed_at: string | null;
}

export const memberOnboarding = {
  get insertTaskIfMissing() { return db.prepare(`
    INSERT OR IGNORE INTO member_onboarding_tasks (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, task_type, state
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'pending')
  `); },

  // The whole checklist at once, for the transaction that verifies the email.
  // Rows already present are left as they are, so a second verification link
  // adds nothing.
  get insertTaskListIfMissing() { return db.prepare(`
    INSERT OR IGNORE INTO member_onboarding_tasks (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, task_type, state
    ) VALUES
      (?, ?, ?, ?, ?, 1, ?, 'personal_details',  'pending'),
      (?, ?, ?, ?, ?, 1, ?, 'legacy_claim',      'pending'),
      (?, ?, ?, ?, ?, 1, ?, 'club_affiliations', 'pending')
  `); },

  get findByMemberAndType() { return db.prepare(`
    SELECT id, member_id, task_type, state, completed_at
      FROM member_onboarding_tasks
     WHERE member_id = ?
       AND task_type = ?
  `); },

  get updateState() { return db.prepare(`
    UPDATE member_onboarding_tasks
       SET state        = ?,
           completed_at = ?,
           updated_at   = ?,
           updated_by   = ?,
           version      = version + 1
     WHERE id = ?
  `); },

  // The claim task's two markers: date-of-birth changes made while onboarding
  // and when the one last attempt was opened.
  get findLegacyClaimCounters() { return db.prepare(`
    SELECT birth_date_changes, last_attempt_opened_at
      FROM member_onboarding_tasks
     WHERE member_id = ?
       AND task_type = 'legacy_claim'
  `); },

  get incrementBirthDateChanges() { return db.prepare(`
    UPDATE member_onboarding_tasks
       SET birth_date_changes = COALESCE(birth_date_changes, 0) + 1,
           updated_at   = ?,
           updated_by   = ?,
           version      = version + 1
     WHERE member_id = ?
       AND task_type = 'legacy_claim'
  `); },

  // Once only: a second call finds the marker set and changes nothing.
  get markLastAttemptOpened() { return db.prepare(`
    UPDATE member_onboarding_tasks
       SET last_attempt_opened_at = ?,
           updated_at   = ?,
           updated_by   = ?,
           version      = version + 1
     WHERE member_id = ?
       AND task_type = 'legacy_claim'
       AND last_attempt_opened_at IS NULL
  `); },

  // Whether the account is the system member, which is a member without ever
  // onboarding. Param: (memberId).
  get findIsSystem() { return db.prepare(`
    SELECT is_system FROM members WHERE id = ?
  `); },

  // The answers a step holds until onboarding completes, as stored JSON, or
  // NULL when it holds none. Params: (memberId, taskType).
  get findHeldAnswer() { return db.prepare(`
    SELECT answer_json FROM member_onboarding_tasks
     WHERE member_id = ? AND task_type = ?
  `); },

  // The member's onboarding-completion audit row, whose metadata says whether a
  // held claim could not be applied. Param: (memberId).
  get findCompletionAudit() { return db.prepare(`
    SELECT metadata_json FROM audit_entries
     WHERE actor_member_id = ? AND action_type = 'wizard.complete'
     ORDER BY occurred_at DESC, id DESC
     LIMIT 1
  `); },

  // Replace the answers a step holds; NULL clears them. The row must exist,
  // which the caller makes sure of. Params: (answerJson, updatedAt, updatedBy,
  // memberId, taskType).
  get setHeldAnswer() { return db.prepare(`
    UPDATE member_onboarding_tasks
       SET answer_json  = ?,
           updated_at   = ?,
           updated_by   = ?,
           version      = version + 1
     WHERE member_id = ?
       AND task_type = ?
  `); },

  // Erasure: drop every answer the member still holds, since a held club note
  // is their own free text. Params: (updatedAt, updatedBy, memberId).
  get clearHeldAnswersForMember() { return db.prepare(`
    UPDATE member_onboarding_tasks
       SET answer_json  = NULL,
           updated_at   = ?,
           updated_by   = ?,
           version      = version + 1
     WHERE member_id = ?
       AND answer_json IS NOT NULL
  `); },

};

// ── member_declared_anchors ────────────────────────────────────────────────
//
// Former surnames and old emails declared by members to broaden the identity
// matching surface for auto-link and legacy-claim flows.
// ---------------------------------------------------------------------------

export const declaredAnchors = {
  get insert() { return db.prepare(`
    INSERT INTO member_declared_anchors
      (id, created_at, created_by, updated_at, updated_by, member_id, anchor_type, anchor_value)
    VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?, ?, ?, ?)
  `); },

  get listByMember() { return db.prepare(`
    SELECT id, anchor_type, anchor_value, created_at
      FROM member_declared_anchors
     WHERE member_id = ?
     ORDER BY anchor_type, anchor_value
  `); },

  // Conflict-prompt scan inputs: every claimed identity's display name, so
  // a new registrant's surname can be checked against records that are
  // already taken (same-name collision and impersonation detection).
  // Only the member's chosen public display_name is selected; the legacy
  // legal real_name must never surface to an unrelated registrant.
  // Each scan counts as a holder exactly whom its claim gate refuses for, so
  // the prompt and the refusal never disagree: an account is held while it
  // records a claimant, and a record while a member of record holds it (which
  // keeps an erased honoree's record held).
  get listClaimedLegacyForConflictScan() { return db.prepare(`
    SELECT legacy_member_id, display_name
    FROM legacy_members
    WHERE claimed_by_member_id IS NOT NULL
  `); },

  get listClaimedHpForConflictScan() { return db.prepare(`
    SELECT hp.person_id, hp.person_name
    FROM members_of_record m
    JOIN historical_persons hp ON hp.person_id = m.historical_person_id
  `); },

  // PII purge clears every anchor the member declared; anchors are
  // member-asserted identity data with no archival value once the account's
  // personal data is erased.
  get deleteAllForMember() { return db.prepare(`
    DELETE FROM member_declared_anchors WHERE member_id = ?
  `); },
};

// ── unfinishedAccounts ──────────────────────────────────────────────────────
//
// Deletion of a prospective member's account: registered, onboarding not
// finished, idle past the configured period. Such an account holds only its own
// rows (everything reaching beyond it is held on its onboarding task rows until
// completion), so it is deleted outright rather than soft-deleted and purged.
// Child rows go first, because every key to members is NO ACTION; a protected
// row the account should not hold (an audit row, a tier grant) makes the member
// delete fail, and the caller rolls the whole account back.
export const unfinishedAccounts = {
  // Idle measured from the account's latest activity: creation, any change to
  // its own row, its last sign-in, its last onboarding answer, its last
  // declared anchor. Ordered by id so a run walks a stable order.
  get listIdleBefore() { return db.prepare(`
    SELECT m.id
    FROM members AS m
    WHERE m.is_system = 0
      AND m.deleted_at IS NULL
      AND m.id NOT IN (SELECT id FROM members_onboarded)
      AND MAX(
            m.created_at,
            m.updated_at,
            COALESCE(m.last_login_at, ''),
            COALESCE((SELECT MAX(t.updated_at) FROM member_onboarding_tasks AS t WHERE t.member_id = m.id), ''),
            COALESCE((SELECT MAX(a.updated_at) FROM member_declared_anchors AS a WHERE a.member_id = m.id), '')
          ) < ?
    ORDER BY m.id
  `); },

  // The same test for one account, read inside the delete's transaction before
  // anything is removed, so an account that finished onboarding or came back
  // after the listing keeps every row.
  get isIdleBefore() { return db.prepare(`
    SELECT 1 AS idle
    FROM members AS m
    WHERE m.id = ?
      AND m.is_system = 0
      AND m.deleted_at IS NULL
      AND m.id NOT IN (SELECT id FROM members_onboarded)
      AND MAX(
            m.created_at,
            m.updated_at,
            COALESCE(m.last_login_at, ''),
            COALESCE((SELECT MAX(t.updated_at) FROM member_onboarding_tasks AS t WHERE t.member_id = m.id), ''),
            COALESCE((SELECT MAX(a.updated_at) FROM member_declared_anchors AS a WHERE a.member_id = m.id), '')
          ) < ?
  `); },

  get deleteOutboxForRecipient() { return db.prepare(`
    DELETE FROM outbox_emails WHERE recipient_member_id = ?
  `); },

  get deleteTokensForMember() { return db.prepare(`
    DELETE FROM account_tokens WHERE member_id = ?
  `); },

  get deleteOnboardingTasksForMember() { return db.prepare(`
    DELETE FROM member_onboarding_tasks WHERE member_id = ?
  `); },

  get deleteMember() { return db.prepare(`
    DELETE FROM members WHERE id = ? AND is_system = 0
  `); },
};

// ── memberPurge ─────────────────────────────────────────────────────────────
//
// Row-level PII erasure for a soft-deleted or deceased member whose grace
// period elapsed. Clears credentials and contact fields to NULL (satisfying
// the purged branch of the members credential CHECK), severs the legacy and
// historical-person links, anonymizes the identity placeholders, and stamps
// personal_data_purged_at.
//
// An honoree is the exception, and it is not a partial one: a Hall of Fame or
// Big Add Posse honor is for life, so erasure takes the personal data and never
// takes the honoree off the site. Their row keeps everything their public record
// is made of -- slug, display name, bio, country, and both archival links, which
// carry their historical competing name and their competition results -- while
// credentials, contact channels, address, demographics, city and region, and the
// legal name behind the placeholder all clear exactly as for anyone else.
// Keeping the links is also what stops their old-site identity returning to the
// pool, where another person could claim the identity of an honoree.
export const memberPurge = {
  // The two erasure-state flags come from erasure_log, not from
  // personal_data_purged_at: both erasure shapes set that column (the
  // credential CHECK requires it whenever credentials are NULL), so only the
  // ledger can distinguish a contact-scrubbed row, which a full purge may
  // still upgrade, from a fully purged one.
  get readForPurge() { return db.prepare(`
    SELECT id, slug, is_hof, is_bap, is_deceased, legacy_member_id,
           historical_person_id, personal_data_purged_at,
           login_email, stripe_customer_id,
           EXISTS (
             SELECT 1 FROM erasure_log el
             WHERE el.entity_type = 'member' AND el.entity_id = members.id
               AND el.erasure_kind = 'account_pii_purge'
           ) AS fully_purged,
           EXISTS (
             SELECT 1 FROM erasure_log el
             WHERE el.entity_type = 'member' AND el.entity_id = members.id
               AND el.erasure_kind = 'deceased_contact_scrub'
           ) AS contact_scrubbed
    FROM members
    WHERE id = ?
  `); },

  // A recurring gift whose checkout opened its own customer record names it
  // here, and it can differ from the one on the member row.
  get listGiftCustomerIds() { return db.prepare(`
    SELECT DISTINCT stripe_customer_id
    FROM recurring_donation_subscriptions
    WHERE member_id = ? AND stripe_customer_id IS NOT NULL
  `); },

  // Params, in order: keepHonoree for country, legacy_member_id,
  // historical_person_id and bio; placeholderName; keepHonoree and
  // placeholderName for display_name; keepHonoree and the normalized placeholder
  // for display_name_normalized; keepHonoree and placeholderSlug for slug; then
  // purgedAt, updatedAt, updatedBy, memberId. keepHonoree is 1 when the member
  // holds an honor, and repeats because each preserved column decides for
  // itself; the service passes the one flag to all of them.
  get purgeRow() { return db.prepare(`
    UPDATE members
    SET
      login_email             = NULL,
      login_email_normalized  = NULL,
      email_verified_at       = NULL,
      password_hash           = NULL,
      password_changed_at     = NULL,
      phone                   = NULL,
      whatsapp                = NULL,
      gender                  = NULL,
      birth_date              = NULL,
      -- The recorded name parts go with the rest of the legal name; the
      -- anonymized stub keeps only the placeholder written into real_name.
      family_name             = NULL,
      given_names             = NULL,
      street_address          = NULL,
      postal_code             = NULL,
      -- An administrator's reason for a restriction is text about the person;
      -- the restriction itself ends with the account.
      restricted_at           = NULL,
      restricted_by           = NULL,
      restriction_reason      = NULL,
      restricted_until        = NULL,
      city                    = NULL,
      region                  = NULL,
      -- The public honor record shows a country and no finer locality, so an
      -- honoree keeps the country and loses the city and region like anyone.
      country                 = CASE WHEN ? = 1 THEN country ELSE NULL END,
      legacy_user_id          = NULL,
      legacy_email            = NULL,
      ifpa_join_date          = NULL,
      claim_replaced_first_competition_year = NULL,
      -- The archival links stay for an honoree: they carry the historical
      -- competing name and the competition results their record publishes, and
      -- severing them would hand an honoree's old-site identity back to the
      -- claimable pool.
      legacy_member_id        = CASE WHEN ? = 1 THEN legacy_member_id ELSE NULL END,
      historical_person_id    = CASE WHEN ? = 1 THEN historical_person_id ELSE NULL END,
      stripe_customer_id      = NULL,
      bio                     = CASE WHEN ? = 1 THEN bio ELSE '' END,
      real_name               = ?,
      display_name            = CASE WHEN ? = 1 THEN display_name ELSE ? END,
      display_name_normalized = CASE WHEN ? = 1 THEN display_name_normalized ELSE ? END,
      -- An honoree's page keeps its address: rewriting the slug would break
      -- every link that points at a record meant to be permanent.
      slug                    = CASE WHEN ? = 1 THEN slug ELSE ? END,
      personal_data_purged_at = ?,
      updated_at              = ?,
      updated_by              = ?,
      version                 = version + 1
    WHERE id = ? AND NOT EXISTS (
      SELECT 1 FROM erasure_log el
      WHERE el.entity_type = 'member' AND el.entity_id = members.id
        AND el.erasure_kind = 'account_pii_purge'
    )
  `); },

  // Deceased contact scrub: credentials, contact channels, private address
  // lines, demographics, and the legacy contact email go; identity, locale,
  // honors, and historical links stay so the record keeps honoring the
  // member's contributions. Declared anchors are deleted by the service in
  // the same transaction. Blocked once any erasure shape has been applied.
  get scrubDeceasedRow() { return db.prepare(`
    UPDATE members
    SET
      login_email             = NULL,
      login_email_normalized  = NULL,
      email_verified_at       = NULL,
      password_hash           = NULL,
      password_changed_at     = NULL,
      phone                   = NULL,
      whatsapp                = NULL,
      gender                  = NULL,
      birth_date              = NULL,
      street_address          = NULL,
      postal_code             = NULL,
      legacy_email            = NULL,
      personal_data_purged_at = ?,
      updated_at              = ?,
      updated_by              = ?,
      version                 = version + 1
    WHERE id = ? AND is_deceased = 1 AND NOT EXISTS (
      SELECT 1 FROM erasure_log el
      WHERE el.entity_type = 'member' AND el.entity_id = members.id
    )
  `); },

  // Scan eligibility. A member who is both deceased and soft-deleted belongs
  // to the deleted branch: a full purge supersedes the contact scrub.
  get listDeletedEligible() { return db.prepare(`
    SELECT id FROM members
    WHERE deleted_at IS NOT NULL
      AND is_system = 0
      AND deleted_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM erasure_log el
        WHERE el.entity_type = 'member' AND el.entity_id = members.id
          AND el.erasure_kind = 'account_pii_purge'
      )
    ORDER BY deleted_at
  `); },

  get listDeceasedEligible() { return db.prepare(`
    SELECT id FROM members
    WHERE is_deceased = 1
      AND deleted_at IS NULL
      AND is_system = 0
      AND deceased_at IS NOT NULL
      AND deceased_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM erasure_log el
        WHERE el.entity_type = 'member' AND el.entity_id = members.id
      )
    ORDER BY deceased_at
  `); },

};

// Append-only ledger of applied PII erasures. Restores from backup re-apply
// it before the restored data is reachable, and it is the authority on which
// erasure shapes a row has received.
export const erasureLog = {
  get insert() { return db.prepare(`
    INSERT INTO erasure_log (id, created_at, created_by, entity_type, entity_id, erasure_kind)
    VALUES (?, ?, ?, 'member', ?, ?)
  `); },

  get listForEntity() { return db.prepare(`
    SELECT id, created_at, created_by, entity_type, entity_id, erasure_kind
    FROM erasure_log
    WHERE entity_type = ? AND entity_id = ?
    ORDER BY created_at
  `); },
};

// Name lookups for the claim step's name key. Rows in `name_variants` are written
// pre-normalized (NFKC+lower+trim+collapse), by the loader and by a name correction.
// Symmetric table: a lookup must check both columns and return the opposite.
// `person_name` is stored unnormalized and folded in the service, so both sides
// of a comparison go through the same Unicode rule.
export const nameVariants = {
  get findByEitherColumn() { return db.prepare(`
    SELECT canonical_normalized, variant_normalized
    FROM name_variants
    WHERE canonical_normalized = ? OR variant_normalized = ?
  `); },

  // An administrator's name correction ties the old name to the new one.
  get insertAdminVariant() { return db.prepare(`
    INSERT INTO name_variants (canonical_normalized, variant_normalized, source, created_at)
    VALUES (?, ?, 'admin_added', ?)
  `); },

  // Every record's name, for name matching. The comparison happens in the
  // service, which folds both sides with the same Unicode rule: SQLite's lower()
  // folds ASCII only, so a name carrying an accented capital could never match.
  get listHistoricalPersonNames() { return db.prepare(`
    SELECT person_id, person_name
    FROM historical_persons
    ORDER BY person_id
  `); },

  get findGivenNameAlternates() { return db.prepare(`
    SELECT short_form_normalized, long_form_normalized
    FROM given_name_variants
    WHERE short_form_normalized = ? OR long_form_normalized = ?
  `); },
};

// ── Membership tier ledger (member_tier_grants / member_tier_current) ──
// Append-only ledger; UPDATE/DELETE blocked by triggers.

export interface MemberTierCurrentRow {
  member_id: string;
  tier_status: 'tier0' | 'tier1' | 'tier2' | 'tier3';
  underlying_tier_status: 'tier1' | 'tier2' | null;
}

export interface MemberTierGrantLatestRow {
  id: string;
  change_type: string;
  old_tier_status: string | null;
  new_tier_status: string;
  old_underlying_tier_status: 'tier1' | 'tier2' | null;
  new_underlying_tier_status: 'tier1' | 'tier2' | null;
  reason_code: string;
  related_payment_id: string | null;
  created_at: string;
}

export const memberTier = {
  get insertGrant() { return db.prepare(`
    INSERT INTO member_tier_grants (
      id, created_at, created_by,
      member_id, actor_member_id,
      change_type,
      old_tier_status, new_tier_status,
      old_underlying_tier_status, new_underlying_tier_status,
      reason_code, reason_text,
      related_payment_id
    ) VALUES (?, ?, 'system',
      ?, ?,
      ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?)
  `); },

  get getCurrent() { return db.prepare(`
    SELECT member_id, tier_status, underlying_tier_status
    FROM member_tier_current
    WHERE member_id = ?
  `); },

  // The member's newest ledger stamp, read inside a write transaction so the
  // next row can be stamped no earlier than it.
  get getLatestCreatedAt() { return db.prepare(`
    SELECT created_at
    FROM member_tier_grants
    WHERE member_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // The grant one payment made, if it made one. A payment for a tier the member
  // already held leaves no row here, and a later purchase links to its own.
  get findGrantForPayment() { return db.prepare(`
    SELECT id FROM member_tier_grants
    WHERE related_payment_id = ?
    LIMIT 1
  `); },

  // Honor-grant duplicate guard: one row per (member, honor reason_code) is the
  // block condition for the admin honor-grant surface. HoF and BAP use distinct
  // reason codes, so a member may hold one of each.
  // Returns a row when the grant stands, none otherwise.
  // Params: (memberId, grantReasonCode, removalReasonCode).
  get hasHonorGrant() { return db.prepare(`
    SELECT 1 WHERE ${standingHonorGrantSql('?')}
  `); },

  // Recent honor grants for the admin surface's accountability list, sourced
  // from the audit trail (the HoF/BAP grant actions), newest first.
  get listRecentHonorGrants() { return db.prepare(`
    SELECT a.occurred_at, a.action_type, a.actor_member_id,
           a.entity_id AS member_id, m.display_name, m.slug, a.data_origin,
           ${notPendingSql('m')} AS is_nameable
    FROM audit_entries a
    -- A member row is never hard-deleted, so every grant finds its member.
    JOIN members m ON m.id = a.entity_id
    -- Removals too, so a grant taken back never reads as one still standing.
    WHERE a.action_type IN ('tier.hof_grant', 'tier.bap_grant', 'tier.hof_grant_removed', 'tier.bap_grant_removed')
    ORDER BY a.occurred_at DESC, a.id DESC
    LIMIT ?
  `); },

  // Who currently holds an honor, and who currently sits on the board. The
  // honor-grants page offers to take a grant back and to take a director off the
  // board, each keyed on a member id typed in by hand, and its only listing was
  // a recency feed of grants made: a page that removes a director could not
  // answer who the directors are. Live members only, since a soft-deleted or
  // erased account is not a current holder of anything. An honor holder's row
  // also says whether a grant stands, because only a grant can be taken back and
  // a badge from a claimed record has none.
  // Honor holders' params: (grantReasonCode, removalReasonCode).
  get listCurrentHofHolders() { return db.prepare(`
    SELECT id, display_name, slug, hof_inducted_year AS inducted_year,
           ${standingHonorGrantSql('members_onboarded.id')} AS has_standing_grant
    FROM members_onboarded
    WHERE is_hof = 1
    ORDER BY display_name COLLATE NOCASE
  `); },

  get listCurrentBapHolders() { return db.prepare(`
    SELECT id, display_name, slug, bap_inducted_year AS inducted_year,
           ${standingHonorGrantSql('members_onboarded.id')} AS has_standing_grant
    FROM members_onboarded
    WHERE is_bap = 1
    ORDER BY display_name COLLATE NOCASE
  `); },

  get listCurrentBoardMembers() { return db.prepare(`
    SELECT id, display_name, slug
    FROM members_onboarded
    WHERE is_board = 1
    ORDER BY display_name COLLATE NOCASE
  `); },

  // Most recent governance_set row for this member: where a board removal reads
  // the underlying tier only when the member's current row carries none.
  get getLatestGovernanceSet() { return db.prepare(`
    SELECT id, change_type,
           old_tier_status, new_tier_status,
           old_underlying_tier_status, new_underlying_tier_status,
           reason_code, related_payment_id, created_at
    FROM member_tier_grants
    WHERE member_id = ? AND change_type = 'governance_set'
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // The member's whole tier ledger, oldest first, which the claim revert replays
  // without the claim's own rows to find the tier the member would hold today.
  // Unpaginated: one member's rows, whose stamps are written strictly rising.
  get listGrantsInOrder() { return db.prepare(`
    SELECT change_type, old_tier_status, new_tier_status, new_underlying_tier_status, reason_code
    FROM member_tier_grants
    WHERE member_id = ?
    ORDER BY created_at, id
  `); },

  // Set the badge and its induction year alongside an administrator's honor
  // grant, in the same transaction as the tier row. Without this a member
  // inducted today receives Tier 2 and a congratulations email, shows no badge
  // on any surface, and is missing from the roster counts for that honor.
  // Params: (isHof, hofYear, isBap, bapYear, updatedAt, updatedBy, memberId).
  get applyGrantedHonor() { return db.prepare(`
    UPDATE members
    SET
      is_hof            = MAX(is_hof, ?),
      hof_inducted_year = COALESCE(?, hof_inducted_year),
      is_bap            = MAX(is_bap, ?),
      bap_inducted_year = COALESCE(?, bap_inducted_year),
      updated_at        = ?,
      updated_by        = ?,
      version           = version + 1
    WHERE id = ?
  `); },

  // Take back one honor granted in error, leaving the other alone. The year
  // goes with the badge, because a year without the honor it dates means
  // nothing. Params: (clearHof, clearHof, clearBap, clearBap, updatedAt, updatedBy, memberId).
  get clearGrantedHonor() { return db.prepare(`
    UPDATE members
    SET
      is_hof            = CASE WHEN ? = 1 THEN 0 ELSE is_hof END,
      hof_inducted_year = CASE WHEN ? = 1 THEN NULL ELSE hof_inducted_year END,
      is_bap            = CASE WHEN ? = 1 THEN 0 ELSE is_bap END,
      bap_inducted_year = CASE WHEN ? = 1 THEN NULL ELSE bap_inducted_year END,
      updated_at        = ?,
      updated_by        = ?,
      version           = version + 1
    WHERE id = ?
  `); },

  // Everything that decides whether a member holds an honor and where it came
  // from: the badge they carry, and whether a linked historical record backs it.
  // The honor ledger alone is not enough, because a claim merge sets the badge
  // from the claimed record and writes no ledger row at all.
  get getHonorState() { return db.prepare(`
    SELECT m.is_hof, m.is_bap, m.hof_inducted_year, m.bap_inducted_year, m.historical_person_id,
           hp.hof_member AS record_hof, hp.bap_member AS record_bap
    FROM members AS m
    LEFT JOIN historical_persons AS hp ON hp.person_id = m.historical_person_id
    WHERE m.id = ?
  `); },

  // The honor grant row itself, for a correction that takes the honor back. The
  // ledger is append-only, so this deletes nothing: it finds the row whose
  // reason code names the honor, and the caller writes the reversing entry.
  get findHonorGrant() { return db.prepare(`
    SELECT id, created_at FROM member_tier_grants
    WHERE member_id = ? AND reason_code = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // Set or clear the board flag alongside the governance tier row, so the badge
  // the roster, the profile and member search all read agrees with the tier.
  // Params: (isBoard, updatedAt, updatedBy, memberId).
  get setBoardFlag() { return db.prepare(`
    UPDATE members
    SET is_board   = ?,
        updated_at = ?,
        updated_by = ?,
        version    = version + 1
    WHERE id = ?
  `); },
};

// ── Active Player ledger (active_player_grants / member_active_player_current) ──
// Append-only ledger; UPDATE/DELETE blocked by triggers.

export interface MemberActivePlayerCurrentRow {
  member_id: string;
  is_active_player: 0 | 1;
  active_player_expires_at: string | null;
  /** Runs to, or last ran to. Survives a processed expiry; see the view. */
  active_player_last_expires_at: string | null;
  latest_active_player_reason_code: string | null;
}

export interface ActivePlayerGrantLatestRow {
  id: string;
  change_type: 'grant' | 'extend' | 'expire' | 'end' | 'correct';
  old_active_player_expires_at: string | null;
  new_active_player_expires_at: string | null;
  reason_code: string;
  actor_member_id: string | null;
  created_at: string;
}

export const activePlayer = {
  get insertGrant() { return db.prepare(`
    INSERT INTO active_player_grants (
      id, created_at, created_by,
      member_id, actor_member_id,
      change_type,
      old_active_player_expires_at, new_active_player_expires_at,
      reason_code, reason_text,
      related_event_id, related_registration_id,
      related_club_id, related_club_affiliation_id,
      related_vouch_id
    ) VALUES (?, ?, 'system',
      ?, ?,
      ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?)
  `); },

  get getCurrent() { return db.prepare(`
    SELECT member_id, is_active_player,
           active_player_expires_at, active_player_last_expires_at,
           latest_active_player_reason_code
    FROM member_active_player_current
    WHERE member_id = ?
  `); },

  // Most recent AP ledger row for this member. Drives the no-shorten rule
  // (compare against new_active_player_expires_at) and the expiry crossing job
  // (skip when the latest row is already change_type='expire').
  get getLatestGrant() { return db.prepare(`
    SELECT id, change_type,
           old_active_player_expires_at, new_active_player_expires_at,
           reason_code, actor_member_id, created_at
    FROM active_player_grants
    WHERE member_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // Lifetime "ever been an Active Player" probe for the club-join one-time grant.
  // Returns 1 if any prior row of any change_type exists, 0 otherwise.
  get hasAnyPriorGrant() { return db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM active_player_grants WHERE member_id = ?
    ) AS exists_flag
  `); },

  // Auxiliary FK lookups for AP grant provenance. Kept here because the AP
  // service is currently the only consumer; promote to a dedicated
  // statement group if other services start reading these rows.
  get getRegistrationEventId() { return db.prepare(`
    SELECT event_id, member_id
    FROM registrations
    WHERE id = ?
  `); },

  get getClubAffiliationClubId() { return db.prepare(`
    SELECT club_id, member_id
    FROM member_club_affiliations
    WHERE id = ?
  `); },
};

// Account restriction and the board's Article X decisions. The restriction is
// state on the member row; the decisions and the barred-address hashes are
// their own tables.
export const memberDiscipline = {
  get readMember() { return db.prepare(`
    SELECT id, display_name, login_email_normalized, is_admin, is_system,
           deleted_at, personal_data_purged_at,
           restricted_at, restricted_by, restriction_reason, restricted_until
    FROM members
    WHERE id = ?
  `); },

  // Sets the restriction and ends every session in one write: a token carries
  // the password version it was signed with, so moving the version on refuses
  // every token already issued. Params: restrictedAt, restrictedBy, reason,
  // restrictedUntil, updatedAt, updatedBy, memberId.
  get restrict() { return db.prepare(`
    UPDATE members
    SET restricted_at      = ?,
        restricted_by      = ?,
        restriction_reason = ?,
        restricted_until   = ?,
        password_version   = password_version + 1,
        updated_at         = ?,
        updated_by         = ?,
        version            = version + 1
    WHERE id = ? AND deleted_at IS NULL
  `); },

  // Params: updatedAt, updatedBy, memberId.
  get lift() { return db.prepare(`
    UPDATE members
    SET restricted_at      = NULL,
        restricted_by      = NULL,
        restriction_reason = NULL,
        restricted_until   = NULL,
        updated_at         = ?,
        updated_by         = ?,
        version            = version + 1
    WHERE id = ? AND restricted_at IS NOT NULL
  `); },

  // Board suspensions whose end date has come. Param: today's date.
  get listEndedSuspensions() { return db.prepare(`
    SELECT id FROM members
    WHERE restricted_until IS NOT NULL
      AND restricted_until <= ?
      AND deleted_at IS NULL
  `); },

  // Params: id, createdAt, createdBy, memberId, decidedBy, outcome, noticeDate,
  // hearingDate, decisionDate, suspendedUntil, reason, noticeReasons,
  // memberResponse.
  get insertDecision() { return db.prepare(`
    INSERT INTO membership_discipline_decisions (
      id, created_at, created_by, member_id, decided_by, outcome,
      notice_date, hearing_date, decision_date, suspended_until, reason,
      notice_reasons, member_response
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  get listDecisionsForMember() { return db.prepare(`
    SELECT id, decided_by, outcome, notice_date, hearing_date, decision_date,
           suspended_until, reason, notice_reasons, member_response, created_at
    FROM membership_discipline_decisions
    WHERE member_id = ?
    ORDER BY decision_date DESC, created_at DESC, id DESC
  `); },

  // Decisions about members whose personal data was purged before the cutoff,
  // which is the purge moment plus the bylaws' one-year challenge window.
  get deleteDecisionsPastRetention() { return db.prepare(`
    DELETE FROM membership_discipline_decisions
    WHERE member_id IN (
      SELECT id FROM members
      WHERE personal_data_purged_at IS NOT NULL
        AND personal_data_purged_at <= ?
    )
  `); },

  // Params: emailHash, createdAt, createdBy.
  get insertBarredHash() { return db.prepare(`
    INSERT OR IGNORE INTO barred_email_hashes (email_hash, created_at, created_by)
    VALUES (?, ?, ?)
  `); },

  get findBarredHash() { return db.prepare(`
    SELECT email_hash FROM barred_email_hashes WHERE email_hash = ?
  `); },
};

export const activePlayerVouches = {
  get insertVouch() { return db.prepare(`
    INSERT INTO active_player_vouches (
      id, created_at, created_by,
      voucher_member_id, target_member_id,
      vouched_at, reason_text,
      old_active_player_expires_at, new_active_player_expires_at
    ) VALUES (?, ?, 'system',
      ?, ?,
      ?, ?,
      ?, ?)
  `); },

  // Counts vouches issued by a single voucher since the cutoff (inclusive),
  // for the per-voucher rate limit (vouch_rate_limit_max_per_hour /
  // vouch_rate_limit_window_minutes).
  get countByVoucherSince() { return db.prepare(`
    SELECT COUNT(*) AS n
    FROM active_player_vouches
    WHERE voucher_member_id = ? AND vouched_at >= ?
  `); },
};

export interface ActivePlayerExpiryCandidateRow {
  member_id:    string;
  expires_at:   string;
  login_email:  string | null;
  email_status: string;
  is_deceased:  number;
}

// SES feedback loop: bounce and complaint notifications mark the member's
// email_status so transactional sends skip dead or complaining addresses.
export const sesFeedback = {
  // Escalation-only: 'bounced' applies to ok rows; 'complained' applies to
  // ok or bounced rows; 'suppressed' (admin-set) is never overwritten.
  // A soft-deleted member is marked too: they keep the address through the
  // grace window, the provider blocks it all the same, and a restored account
  // must not read as deliverable while every send to it is discarded. The
  // address is unique among unpurged members, so at most one row matches.
  get markBounced() { return db.prepare(`
    UPDATE members
    SET email_status = 'bounced', updated_at = ?, updated_by = 'ses_feedback', version = version + 1
    WHERE login_email_normalized = ? AND email_status = 'ok'
  `); },

  get markComplained() { return db.prepare(`
    UPDATE members
    SET email_status = 'complained', updated_at = ?, updated_by = 'ses_feedback', version = version + 1
    WHERE login_email_normalized = ? AND email_status IN ('ok','bounced')
  `); },

  // The only ways back to 'ok', each started by the member: a bounce clears
  // once they open a verification link sent to the address, a spam report once
  // they turn a mailing back on. Each clears only its own mark, so an
  // administrator's 'suppressed' block is never lifted from the member's side.
  get clearBouncedForMember() { return db.prepare(`
    UPDATE members
    SET email_status = 'ok', updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND deleted_at IS NULL AND email_status = 'bounced'
  `); },

  get clearComplainedForMember() { return db.prepare(`
    UPDATE members
    SET email_status = 'ok', updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND deleted_at IS NULL AND email_status = 'complained'
  `); },
};

export const activePlayerExpiry = {
  // Candidate set for SYS_Check_Active_Player_Expiry: Tier 0 members whose
  // latest AP grant still carries a non-null expires_at and whose expiry is
  // not beyond the worker's forward window. Members with an expire/end
  // latest row drop out via the view (active_player_expires_at = NULL).
  // Deceased members stay in the set, because the same pass writes their
  // expire ledger row; the service suppresses their mail instead.
  get listCandidates() { return db.prepare(`
    SELECT v.member_id,
           v.active_player_expires_at AS expires_at,
           m.login_email,
           m.email_status,
           m.is_deceased
    FROM member_membership_status_current v
    JOIN members_active m ON m.id = v.member_id
    WHERE v.tier_status = 'tier0'
      AND v.active_player_expires_at IS NOT NULL
      AND v.active_player_expires_at <= ?
    ORDER BY v.active_player_expires_at ASC
  `); },

  // INSERT only; duplicate (member_id, expires_at, offset_label) raises
  // SQLITE_CONSTRAINT_UNIQUE, which the service treats as "already sent."
  get insertReminderSent() { return db.prepare(`
    INSERT INTO active_player_reminder_sent (
      id, created_at, created_by,
      member_id, expires_at, offset_label, sent_at
    ) VALUES (?, ?, 'system',
              ?, ?, ?, ?)
  `); },
};

export interface EventRegistrationReminderCandidateRow {
  registration_id:   string;
  member_id:         string;
  registration_type: 'competitor' | 'attendee_supporter';
  tshirt_size:       string | null;
  event_title:       string;
  start_date:        string;
  end_date:          string;
  start_time:        string | null;
  end_time:          string | null;
  time_zone:         string | null;
  login_email:      string | null;
  is_deceased:       number;
}

export const eventRegistrationReminders = {
  // Candidate set for SYS_Send_Event_Registration_Reminders: confirmed
  // registrations of live members on events still running registration or
  // closed to it, starting after today and no later than the last day the
  // reminder window reaches. Deceased members and registrations already
  // reminded stay in the set so the run record counts them; the service sends
  // them nothing.
  get listCandidates() { return db.prepare(`
    SELECT r.id AS registration_id,
           r.member_id,
           r.registration_type,
           r.tshirt_size,
           e.title AS event_title,
           e.start_date,
           e.end_date,
           e.start_time,
           e.end_time,
           e.time_zone,
           m.login_email,
           m.is_deceased
    FROM registrations AS r
    INNER JOIN events AS e ON e.id = r.event_id
    INNER JOIN members_onboarded AS m ON m.id = r.member_id
    WHERE r.status = 'confirmed'
      AND e.status IN ('reg_open', 'closed')
      AND e.start_date > ?
      AND e.start_date <= ?
    ORDER BY e.start_date, r.id
  `); },

  // A row when the reminder for that start date was sent.
  // Params: (registrationId, eventStartDate).
  get findSent() { return db.prepare(`
    SELECT 1 FROM event_registration_reminder_sent
    WHERE registration_id = ? AND event_start_date = ?
  `); },

  // INSERT only; a duplicate (registration_id, event_start_date) raises
  // SQLITE_CONSTRAINT_UNIQUE.
  get insertSent() { return db.prepare(`
    INSERT INTO event_registration_reminder_sent (
      id, created_at, created_by, registration_id, event_start_date, sent_at
    ) VALUES (?, ?, 'system', ?, ?, ?)
  `); },
};

export interface EventResultsReminderCandidateRow {
  event_id: string;
  title: string;
  start_date: string;
  end_date: string;
  time_zone: string | null;
  sanction_status: string;
  tag_normalized: string;
  has_results: number;
  missing_divisions: number;
  excused_divisions: number;
  not_held: number;
  member_id: string;
  login_email: string | null;
  is_deceased: number;
}

export const eventResultsReminders = {
  // Candidate set for SYS_Send_Event_Results_Reminders: each organizer
  // of an event that ran (not a draft, not awaiting sanction, not canceled)
  // and whose reminder window has opened, with what the shared results test
  // reads. A sanctioned event stays a candidate from its window's opening; an
  // unsanctioned one only while its single reminder can still be due. The
  // service passes bounds a day wide of the window and judges each event by the
  // date where it is, and decides what is still owed. Deceased organizers and
  // those already reminded stay in the set so the run record counts them.
  // Params: (sanctionedLatestEnd, unsanctionedEarliestEnd, unsanctionedLatestEnd).
  get listCandidates() { return db.prepare(`
    SELECT e.id AS event_id,
           e.title,
           e.start_date,
           e.end_date,
           e.time_zone,
           e.sanction_status,
           t.tag_normalized,
           EXISTS (SELECT 1 FROM event_result_entries WHERE event_id = e.id) AS has_results,
           (SELECT COUNT(*) FROM event_disciplines AS d
            WHERE d.event_id = e.id
              AND NOT EXISTS (SELECT 1 FROM event_result_entries AS r WHERE r.discipline_id = d.id)
              AND NOT EXISTS (
                SELECT 1 FROM event_results_exceptions AS x
                WHERE x.discipline_id = d.id AND x.status = 'granted'
              )
           ) AS missing_divisions,
           (SELECT COUNT(*) FROM event_disciplines AS d
            WHERE d.event_id = e.id
              AND NOT EXISTS (SELECT 1 FROM event_result_entries AS r WHERE r.discipline_id = d.id)
              AND EXISTS (
                SELECT 1 FROM event_results_exceptions AS x
                WHERE x.discipline_id = d.id AND x.status = 'granted'
              )
           ) AS excused_divisions,
           e.not_held_at IS NOT NULL AS not_held,
           eo.member_id,
           m.login_email,
           m.is_deceased
    FROM events AS e
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    -- The base table, not event_organizers_current, which drops deceased
    -- organizers: the run record counts them.
    INNER JOIN event_organizers AS eo ON eo.event_id = e.id
    INNER JOIN members_onboarded AS m ON m.id = eo.member_id
    WHERE e.status IN ('reg_open', 'closed', 'completed')
      AND (
        (e.sanction_status = 'approved' AND e.end_date <= ?)
        OR (e.sanction_status <> 'approved' AND e.end_date >= ? AND e.end_date <= ?)
      )
    ORDER BY e.end_date, e.id, eo.member_id
  `); },

  // A row when the organizer was sent that reminder.
  // Params: (eventId, memberId, reminder).
  get findSent() { return db.prepare(`
    SELECT 1 FROM event_results_reminder_sent
    WHERE event_id = ? AND member_id = ? AND reminder = ?
  `); },

  // INSERT only; a duplicate (event_id, member_id, reminder) raises
  // SQLITE_CONSTRAINT_UNIQUE.
  // Params: (id, now, eventId, memberId, reminder, sentAt).
  get insertSent() { return db.prepare(`
    INSERT INTO event_results_reminder_sent (
      id, created_at, created_by, event_id, member_id, reminder, sent_at
    ) VALUES (?, ?, 'system', ?, ?, ?, ?)
  `); },
};

export interface EventResultsExceptionRow {
  id: string;
  event_id: string;
  discipline_id: string;
  requested_by_member_id: string;
  request_reason: string;
  status: 'requested' | 'granted' | 'declined';
  decided_at: string | null;
  decided_by_member_id: string | null;
  decline_reason: string | null;
}

export const eventResultsExceptions = {
  // Params: (id, now, actorId, now, actorId, eventId, disciplineId, memberId, reason).
  // A second waiting or granted row for the division raises SQLITE_CONSTRAINT_UNIQUE.
  get insert() { return db.prepare(`
    INSERT INTO event_results_exceptions (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, discipline_id, requested_by_member_id, request_reason
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `); },

  get findById() { return db.prepare(`
    SELECT id, event_id, discipline_id, requested_by_member_id, request_reason, status,
           decided_at, decided_by_member_id, decline_reason
    FROM event_results_exceptions WHERE id = ?
  `); },

  // The division's request waiting or granted, if any. Params: (disciplineId).
  get findLiveForDivision() { return db.prepare(`
    SELECT id, event_id, discipline_id, requested_by_member_id, request_reason, status,
           decided_at, decided_by_member_id, decline_reason
    FROM event_results_exceptions
    WHERE discipline_id = ? AND status IN ('requested', 'granted')
  `); },

  // Every request on an event that is waiting or granted, by division.
  get listLiveForEvent() { return db.prepare(`
    SELECT discipline_id, status FROM event_results_exceptions
    WHERE event_id = ? AND status IN ('requested', 'granted')
  `); },

  // Records the decision on a waiting request only.
  // Params: (status, now, adminId, declineReason, now, adminId, id).
  get decide() { return db.prepare(`
    UPDATE event_results_exceptions
    SET status = ?, decided_at = ?, decided_by_member_id = ?, decline_reason = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'requested'
  `); },

  // Deletes a request still waiting, once its division has its results. A
  // decided one stays as the record of the decision.
  get deleteWaiting() { return db.prepare(`
    DELETE FROM event_results_exceptions WHERE id = ? AND status = 'requested'
  `); },
};

export const mailingListSubscriptions = {
  // PII purge: every subscription row the member holds, bounce and complaint
  // state included, goes with the rest of their personal data.
  get deleteAllForMember() { return db.prepare(`
    DELETE FROM mailing_list_subscriptions WHERE member_id = ?
  `); },

  get findStatus() { return db.prepare(`
    SELECT status
    FROM mailing_list_subscriptions
    WHERE mailing_list_id = ? AND member_id = ?
  `); },

  // Every subscription row one member holds, with the bounce detail the
  // feedback path records, so the operator's suppression proof can confirm each
  // row moved. Unpaginated: one member holds a row per list at most.
  get listStatusDetailForMember() { return db.prepare(`
    SELECT mailing_list_id, status, bounce_detail
    FROM mailing_list_subscriptions
    WHERE member_id = ?
    ORDER BY mailing_list_id
  `); },

  get insertSubscription() { return db.prepare(`
    INSERT INTO mailing_list_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      mailing_list_id, member_id, status, status_updated_at
    ) VALUES (?, ?, 'system', ?, 'system', 1,
              ?, ?, ?, ?)
  `); },

  // One-click unsubscribe: the member is not signed in, so this writes the one
  // row the signed token names and nothing else. A subscribed row moves, and so
  // does one a bounce paused, or confirming the address later would turn back on
  // a list its member had left; the bounce stays recorded on the address. A
  // complained or admin-suppressed row keeps the state it was put in, and an
  // already-unsubscribed row is left alone so the action stays idempotent when a
  // mail client fires twice.
  get markUnsubscribed() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = 'unsubscribed', status_updated_at = ?,
        updated_at = ?, updated_by = 'one_click_unsubscribe', version = version + 1
    WHERE mailing_list_id = ? AND member_id = ? AND status IN ('subscribed', 'bounced')
  `); },

  // A list's own row, read by the send path to learn where the list's
  // recipients come from before it resolves them.
  get getListBySlug() { return db.prepare(`
    SELECT slug, status, recipient_source, source_group_id, from_identity,
           is_member_manageable
    FROM mailing_lists WHERE slug = ?
  `); },

  // Active-subscriber lookup for the subscription-backed audience. Returns one
  // row per member with status='subscribed' on the given list, where the list
  // itself is active, the member's email is verified, and the address is
  // deliverable (email_status='ok'): enqueueing to an SES-bounced/complained
  // address only produces repeated rejections, dead-letter rows, and alarm
  // noise. A member marked deceased is never mailed. Every audience resolver
  // applies the same filters, so no audience can reach a mailbox another one
  // would have skipped.
  get listActiveSubscribersBySlug() { return db.prepare(`
    SELECT
      s.member_id,
      m.login_email,
      s.mailing_list_id
    FROM mailing_list_subscriptions AS s
    INNER JOIN members_onboarded AS m ON m.id = s.member_id
    INNER JOIN mailing_lists AS ml ON ml.slug = s.mailing_list_id
    WHERE s.mailing_list_id = ?
      AND s.status = 'subscribed'
      AND ml.status = 'active'
      AND m.email_verified_at IS NOT NULL
      AND m.email_status = 'ok'
      AND m.is_deceased = 0
  `); },

  // The event-participant audience: the members holding a confirmed
  // registration for one event, with the same verified, deliverable and
  // not-deceased filters the subscription resolver applies, so no audience
  // reaches a mailbox another one would have skipped. Pending and canceled
  // registrations are not participants. An event send is keyed to its event
  // rather than to a list, which is the same shape the broadcast archive
  // already requires of it.
  get listConfirmedParticipantRecipients() { return db.prepare(`
    SELECT
      r.member_id,
      m.login_email
    FROM registrations AS r
    INNER JOIN members_onboarded AS m ON m.id = r.member_id
    WHERE r.event_id = ?
      AND r.status = 'confirmed'
      AND m.email_verified_at IS NOT NULL
      AND m.email_status = 'ok'
      AND m.is_deceased = 0
  `); },

  // SES bounce/complaint feedback flips the subscriber's mailing-list rows so
  // status stays consistent with deliverability. Only currently-subscribed rows
  // are touched; admin-set 'unsubscribed'/'suppressed' states are never
  // overwritten. Keyed on login_email_normalized to match the SES feedback path,
  // and covering a soft-deleted member for the reason the member marks do.
  get markBouncedForEmail() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = 'bounced', status_updated_at = ?,
        updated_at = ?, updated_by = 'ses_feedback', version = version + 1,
        bounce_detail = ?
    WHERE status = 'subscribed'
      AND member_id IN (SELECT id FROM members WHERE login_email_normalized = ?)
  `); },

  get markComplainedForEmail() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = 'complained', status_updated_at = ?,
        updated_at = ?, updated_by = 'ses_feedback', version = version + 1,
        complaint_detail = ?
    WHERE status = 'subscribed'
      AND member_id IN (SELECT id FROM members WHERE login_email_normalized = ?)
  `); },

  // A member whose bounced address is proven to work again gets back exactly
  // the lists the bounce paused. Rows they withdrew, rows paused by a spam
  // report and rows an administrator suppressed hold other statuses and are
  // left as they stand.
  get restoreBouncedForMember() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = 'subscribed', status_updated_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE member_id = ? AND status = 'bounced'
  `); },

  // Idempotent subscribe used when a member is provisioned or granted the admin
  // role: a member with no prior row is inserted as subscribed; a member who was
  // previously unsubscribed, bounced, or complained is flipped back to
  // subscribed. The unique (mailing_list_id, member_id) pair drives the upsert.
  get upsertSubscribed() { return db.prepare(`
    INSERT INTO mailing_list_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      mailing_list_id, member_id, status, status_updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'subscribed', ?)
    ON CONFLICT(mailing_list_id, member_id) DO UPDATE SET
      status = 'subscribed',
      status_updated_at = excluded.status_updated_at,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by,
      version = version + 1
  `); },

  // Explicit unsubscribe from one list, leaving every other list this member is
  // on untouched (one row per list). A member with no row for this list is a
  // no-op (zero changes), so revoking a role whose subscription never existed is
  // safe. Distinct from the SES bounce/complaint flips, which the feedback path
  // keys on email.
  get setUnsubscribed() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = 'unsubscribed', status_updated_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE mailing_list_id = ? AND member_id = ?
  `); },

  // The lists a member may manage for themselves, each carrying whatever status
  // that member currently holds on it. Archived lists and group-backed lists are
  // excluded: an archived list is no longer offered, and being in the group is
  // what puts a member on a group-backed one, so there is no choice to show.
  // The LEFT JOIN keeps a list the member has no row for at all, which is every
  // list until they act on it.
  get listMemberManageableForMember() { return db.prepare(`
    SELECT
      ml.slug, ml.name, ml.description,
      s.status AS subscription_status,
      s.status_updated_at
    FROM mailing_lists AS ml
    LEFT JOIN mailing_list_subscriptions AS s
      ON s.mailing_list_id = ml.slug AND s.member_id = ?
    WHERE ml.status = 'active'
      AND ml.is_member_manageable = 1
      AND ml.recipient_source = 'subscription'
    ORDER BY ml.name
  `); },

  // The member subscribing themselves. A row an administrator suppressed is left
  // alone: that state is an operational decision made about this address, and a
  // member clearing it from their own screen would overturn it silently. A row
  // already subscribed is left alone too, so re-choosing the state it already
  // holds reports zero changes rather than a write the member did not make.
  get memberSubscribe() { return db.prepare(`
    INSERT INTO mailing_list_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      mailing_list_id, member_id, status, status_updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'subscribed', ?)
    ON CONFLICT(mailing_list_id, member_id) DO UPDATE SET
      status = 'subscribed',
      status_updated_at = excluded.status_updated_at,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by,
      version = version + 1
    WHERE mailing_list_subscriptions.status NOT IN ('suppressed', 'subscribed')
  `); },

  // The member withdrawing themselves, leaving a suppressed row as it stands for
  // the same reason, and an already-withdrawn row for the no-op reason. A member
  // with no row matches nothing. On most lists they are not on it, so that is
  // the no-op it should be; on the one list that is on by default the caller
  // inserts the withdrawal below instead.
  get memberUnsubscribe() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = 'unsubscribed', status_updated_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE mailing_list_id = ? AND member_id = ?
      AND status NOT IN ('suppressed', 'unsubscribed')
  `); },

  // The member's own withdrawal from a list that is on until they turn it off,
  // where they hold no row to move. A row that already exists is never touched.
  get insertMemberUnsubscribed() { return db.prepare(`
    INSERT INTO mailing_list_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      mailing_list_id, member_id, status, status_updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'unsubscribed', ?)
    ON CONFLICT(mailing_list_id, member_id) DO NOTHING
  `); },
};

export interface MailingListRow {
  slug: string;
  updated_at: string;
  name: string;
  description: string;
  status: string;
  is_member_manageable: number;
  from_identity: string | null;
  rules_text: string | null;
  subject_prefix: string;
  restricted_sending: number;
  recipient_source: string;
  source_group_id: string | null;
}

/** A list row carrying its subscriber counts, one column per subscription status. */
export interface MailingListWithCountsRow extends MailingListRow {
  subscribed_count: number;
  unsubscribed_count: number;
  bounced_count: number;
  complained_count: number;
  suppressed_count: number;
  total_count: number;
}

// Administration of the lists themselves, as distinct from the subscription
// rows above and from the send path that reads them. Every statement here backs
// an admin surface; the send path never uses them.
export const mailingLists = {
  // The admin index. One row per list with its subscriber counts by status, so
  // the page needs a single statement rather than a count query per list. The
  // LEFT JOIN keeps a list with no subscribers at all, which every newly
  // created list is.
  get listWithCounts() { return db.prepare(`
    SELECT
      ml.slug, ml.updated_at, ml.name, ml.description, ml.status,
      ml.is_member_manageable, ml.from_identity, ml.rules_text,
      ml.subject_prefix, ml.restricted_sending,
      ml.recipient_source, ml.source_group_id,
      COALESCE(SUM(CASE WHEN s.status = 'subscribed'   THEN 1 ELSE 0 END), 0) AS subscribed_count,
      COALESCE(SUM(CASE WHEN s.status = 'unsubscribed' THEN 1 ELSE 0 END), 0) AS unsubscribed_count,
      COALESCE(SUM(CASE WHEN s.status = 'bounced'      THEN 1 ELSE 0 END), 0) AS bounced_count,
      COALESCE(SUM(CASE WHEN s.status = 'complained'   THEN 1 ELSE 0 END), 0) AS complained_count,
      COALESCE(SUM(CASE WHEN s.status = 'suppressed'   THEN 1 ELSE 0 END), 0) AS suppressed_count,
      COUNT(s.id) AS total_count
    FROM mailing_lists AS ml
    LEFT JOIN mailing_list_subscriptions AS s ON s.mailing_list_id = ml.slug
    GROUP BY ml.slug
    ORDER BY ml.status, ml.name
  `); },

  // One list with the same counts, for its detail page.
  get getWithCounts() { return db.prepare(`
    SELECT
      ml.slug, ml.updated_at, ml.name, ml.description, ml.status,
      ml.is_member_manageable, ml.from_identity, ml.rules_text,
      ml.subject_prefix, ml.restricted_sending,
      ml.recipient_source, ml.source_group_id,
      COALESCE(SUM(CASE WHEN s.status = 'subscribed'   THEN 1 ELSE 0 END), 0) AS subscribed_count,
      COALESCE(SUM(CASE WHEN s.status = 'unsubscribed' THEN 1 ELSE 0 END), 0) AS unsubscribed_count,
      COALESCE(SUM(CASE WHEN s.status = 'bounced'      THEN 1 ELSE 0 END), 0) AS bounced_count,
      COALESCE(SUM(CASE WHEN s.status = 'complained'   THEN 1 ELSE 0 END), 0) AS complained_count,
      COALESCE(SUM(CASE WHEN s.status = 'suppressed'   THEN 1 ELSE 0 END), 0) AS suppressed_count,
      COUNT(s.id) AS total_count
    FROM mailing_lists AS ml
    LEFT JOIN mailing_list_subscriptions AS s ON s.mailing_list_id = ml.slug
    WHERE ml.slug = ?
    GROUP BY ml.slug
  `); },

  // The bare row, for the edit form and for the existence checks the write
  // paths make before they touch anything.
  get getBySlug() { return db.prepare(`
    SELECT slug, updated_at, name, description, status,
           is_member_manageable, from_identity, rules_text,
           subject_prefix, restricted_sending,
           recipient_source, source_group_id
    FROM mailing_lists WHERE slug = ?
  `); },

  // Administrator-created lists are subscription-backed. A group-backed list is
  // created by the groups build when an administrator enables a group's mail,
  // never from the list surfaces, which is why this statement names no group.
  get insertList() { return db.prepare(`
    INSERT INTO mailing_lists (
      slug, updated_at, name, description, status,
      is_member_manageable, from_identity, subject_prefix, restricted_sending,
      recipient_source, source_group_id
    ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, 0, 'subscription', NULL)
  `); },

  // The editable fields. slug is the stable reference every subscription,
  // outbox row and archive row holds, so it is never rewritten; status moves
  // only through the archive statement below.
  get updateList() { return db.prepare(`
    UPDATE mailing_lists
    SET name = ?, description = ?, is_member_manageable = ?,
        from_identity = ?, subject_prefix = ?, restricted_sending = ?,
        updated_at = ?
    WHERE slug = ?
  `); },

  // Archiving keeps every subscription and every historical send: the list
  // stops appearing in the member subscription screen and in new send flows,
  // and nothing else about it changes. Guarded on the current status so a
  // second archive of the same list reports zero changes rather than writing a
  // second audit row for a state that did not move.
  get archiveList() { return db.prepare(`
    UPDATE mailing_lists
    SET status = 'archived', updated_at = ?
    WHERE slug = ? AND status = 'active'
  `); },

  // The exceptional manual adjustment an administrator makes on a member's
  // behalf, to a row that exists. Distinct from the member's own writes and from
  // the provider feedback flips, and stamped with the acting administrator so
  // the row itself says an administrator moved it. The statement does not judge
  // which rows an administrator may move; the service refuses to release one a
  // bounce or a spam report paused on a list members manage.
  get adminSetSubscriptionStatus() { return db.prepare(`
    UPDATE mailing_list_subscriptions
    SET status = ?, status_updated_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE mailing_list_id = ? AND member_id = ? AND status != ?
  `); },
};

export interface EmailArchiveRow {
  id: string;
  created_at: string;
  archive_type: string;
  mailing_list_id: string | null;
  event_id: string | null;
  sender_member_id: string | null;
  from_identity: string | null;
  subject: string;
  body_text: string;
  sent_at: string;
  recipient_count: number;
  send_key: string | null;
}

// The record of what the platform said in IFPA's name: one row per broadcast,
// naming no recipient. The per-recipient copies live in outbox_emails and age
// out on their own retention window; these rows are kept indefinitely.
export const emailArchives = {
  get insertArchive() { return db.prepare(`
    INSERT INTO email_archives (
      id, created_at, created_by, updated_at, updated_by, version,
      archive_type, mailing_list_id, event_id,
      sender_member_id, from_identity, subject, body_text, sent_at, recipient_count, send_key
    ) VALUES (?, ?, ?, ?, ?, 1,
              ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?)
  `); },

  // An event's participant emails since a cutoff: one a day is the limit.
  // Params: (eventId, sinceIso).
  get countEventSentSince() { return db.prepare(`
    SELECT COUNT(*) AS n FROM email_archives
    WHERE archive_type = 'event_participants' AND event_id = ? AND sent_at >= ?
  `); },

  // An event's own sent participant emails, newest first, for its organizers.
  get listForEvent() { return db.prepare(`
    SELECT a.id, a.subject, a.body_text, a.sent_at, a.recipient_count,
           m.display_name AS sender_name
    FROM email_archives AS a
    LEFT JOIN members AS m ON m.id = a.sender_member_id
    WHERE a.archive_type = 'event_participants' AND a.event_id = ?
    ORDER BY a.sent_at DESC, a.id DESC
  `); },

  // Account erasure's reach into the archive. The message itself is never
  // touched: what went out in IFPA's name went out, and the subject, the body
  // and the identity it was sent under stay as sent. What goes is the link back
  // to the member, so an erased account is no longer identifiable as the author
  // of everything they broadcast. The column is nullable and keeps its foreign
  // key, so the integrity stays where it belongs.
  get clearSenderForMember() { return db.prepare(`
    UPDATE email_archives
       SET sender_member_id = NULL,
           updated_at       = ?,
           updated_by       = 'system',
           version          = version + 1
     WHERE sender_member_id = ?
  `); },

  // Newest first, which is the order an administrator reads a send history in.
  // The list, sender and event names are joined in so the index reads as words
  // rather than ids.
  get listRecent() { return db.prepare(`
    SELECT
      a.id, a.created_at, a.archive_type, a.mailing_list_id, a.event_id,
      a.sender_member_id, a.from_identity, a.subject, a.body_text,
      a.sent_at, a.recipient_count, a.send_key,
      ml.name AS mailing_list_name,
      m.display_name AS sender_name,
      e.title AS event_title
    FROM email_archives AS a
    LEFT JOIN mailing_lists AS ml ON ml.slug = a.mailing_list_id
    LEFT JOIN members AS m ON m.id = a.sender_member_id
    LEFT JOIN events AS e ON e.id = a.event_id
    ORDER BY a.sent_at DESC, a.id DESC
    LIMIT ? OFFSET ?
  `); },

  get countAll() { return db.prepare(`
    SELECT COUNT(*) AS n FROM email_archives
  `); },

  get getById() { return db.prepare(`
    SELECT
      a.id, a.created_at, a.archive_type, a.mailing_list_id, a.event_id,
      a.sender_member_id, a.from_identity, a.subject, a.body_text,
      a.sent_at, a.recipient_count, a.send_key,
      ml.name AS mailing_list_name,
      m.display_name AS sender_name,
      e.title AS event_title
    FROM email_archives AS a
    LEFT JOIN mailing_lists AS ml ON ml.slug = a.mailing_list_id
    LEFT JOIN members AS m ON m.id = a.sender_member_id
    LEFT JOIN events AS e ON e.id = a.event_id
    WHERE a.id = ?
  `); },
};

// Steady-state admin-role flag write for the in-app grant/revoke action: an
// admin toggles another member's is_admin. The one-time bootstrap path has its
// own guarded single-shot write; this statement is the ongoing per-member toggle
// the membership-tiering service performs inside the grant/revoke transaction.
export const adminRole = {
  get setAdminFlag() { return db.prepare(`
    UPDATE members
    SET is_admin = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  get getIsAdmin() { return db.prepare(`
    SELECT is_admin FROM members_active WHERE id = ?
  `); },

  // Administrators who can sign in (not deleted, deceased or restricted) and
  // have done so since the caller's cutoff. One who has never signed in is
  // measured from account creation, as the lost-administrator listing below
  // measures them. Zero means nobody on the site is there to act.
  get countServingAdministrators() { return db.prepare(`
    SELECT COUNT(*) AS n FROM members_active
    WHERE is_admin = 1
      AND is_deceased = 0
      AND restricted_at IS NULL
      AND COALESCE(last_login_at, created_at) >= ?
  `); },

  // Every administrator who can sign in, other than the member named: who is
  // told that a recovery grant was made. Unpaginated.
  get listOtherAdministratorsAbleToSignIn() { return db.prepare(`
    SELECT id FROM members_active
    WHERE is_admin = 1
      AND is_deceased = 0
      AND restricted_at IS NULL
      AND id <> ?
    ORDER BY id
  `); },

  // Every member row carrying the role, whatever state the account is in, for
  // the record of who held it when a recovery grant was made. Unpaginated.
  get listAllHolderIds() { return db.prepare(`
    SELECT id FROM members_all WHERE is_admin = 1 ORDER BY id
  `); },

  // Administrators who can no longer serve while still holding the role: the
  // account is gone (soft-deleted), the person is gone (deceased), or the
  // sign-in has lapsed past the caller's cutoff. Reads members_all rather than
  // members_active precisely because a soft-deleted administrator is one of the
  // cases being looked for, and members_active would hide it. An administrator
  // who has never signed in is measured from account creation, so a fresh grant
  // is not reported the day it is made.
  get listLostAdministrators() { return db.prepare(`
    SELECT id, deleted_at, is_deceased, last_login_at, created_at
    FROM members_all
    WHERE is_admin = 1
      AND (
        deleted_at IS NOT NULL
        OR is_deceased = 1
        OR COALESCE(last_login_at, created_at) < ?
      )
    ORDER BY id
  `); },
};

// Each work-queue area's accountable owner. The owner's display name is read
// only while the owner is still a current, onboarded administrator, so an
// owner who lost the role, or whose account went, reads as no owner.
export const workQueueTopicOwners = {
  get listAll() { return db.prepare(`
    SELECT o.topic, o.owner_member_id,
           CASE WHEN m.is_admin = 1 AND m.personal_data_purged_at IS NULL
                THEN m.display_name END AS owner_display_name,
           CASE WHEN m.is_admin = 1 AND m.personal_data_purged_at IS NULL
                THEN 1 ELSE 0 END AS owner_is_current_admin
    FROM work_queue_topic_owners o
    LEFT JOIN members_onboarded m ON m.id = o.owner_member_id
  `); },

  // Params: (id, nowIso, actorId, nowIso, actorId, topic, ownerMemberId).
  get insert() { return db.prepare(`
    INSERT INTO work_queue_topic_owners
      (id, created_at, created_by, updated_at, updated_by, version, topic, owner_member_id)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `); },

  // Params: (ownerMemberId, nowIso, actorId, topic).
  get updateOwner() { return db.prepare(`
    UPDATE work_queue_topic_owners
    SET owner_member_id = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE topic = ?
  `); },
};

export const workQueue = {
  get insertItem() { return db.prepare(`
    INSERT INTO work_queue_items (
      id, created_at, created_by, updated_at, updated_by, version,
      task_type, entity_type, entity_id,
      status, opened_at, reason_text, detail_text
    ) VALUES (?, ?, ?, ?, ?, 1,
      ?, ?, ?,
      'open', ?, ?, ?)
  `); },

  // Clear member-authored free text on account erasure: the operational copy of
  // a member's contact-request message lives here (not the append-only audit
  // ledger), so the PII purge and deceased contact scrub must redact it.
  // Erasure scrubs every work-queue row about the member, whatever the task
  // type: contact requests and link-help requests (member-authored identity
  // statements) both carry member personal data, and over-scrubbing at erasure
  // is the safe direction. An administrator's reason for parking the item is
  // about the member too, so it goes, and the item stays parked. The review of
  // a member's announcement holds the note it was sent back with, so that goes
  // too: it is found through the announcement, which must still be there.
  // Params: (now, memberId, memberId).
  get scrubTextForMember() { return db.prepare(`
    UPDATE work_queue_items
    SET reason_text = '(removed on account erasure)', detail_text = NULL, park_reason = NULL,
        updated_at = ?, updated_by = 'operations_purge', version = version + 1
    WHERE (entity_type = 'member' AND entity_id = ?)
       OR (entity_type = 'member_announcement'
           AND (reason_text IS NOT NULL OR park_reason IS NOT NULL)
           AND entity_id IN (SELECT id FROM member_announcements WHERE member_id = ?))
  `); },

  // Replace the structured payload on an open item. A member who re-files a
  // link-help request collapses onto the row they already have, so the row must
  // take the newer statement: the payload also carries the records a dispute is
  // about, which later bounds an administrator's revert, and a discarded update
  // leaves that binding describing a conflict set that has moved on.
  get updateOpenPayload() { return db.prepare(`
    UPDATE work_queue_items
    SET reason_text = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'open'
  `); },

  // De-dupe probe: skip emitting a second open item for the same
  // (task_type, entity) pair when one is already queued.
  get findOpenByEntity() { return db.prepare(`
    SELECT id FROM work_queue_items
    WHERE task_type = ? AND entity_type = ? AND entity_id = ? AND status = 'open'
    LIMIT 1
  `); },

  // The open item of one request, where an entity may have several waiting at
  // once and each item's reason text holds its own request's id.
  // Params: (taskType, entityType, entityId, requestId).
  get findOpenByEntityAndReason() { return db.prepare(`
    SELECT id FROM work_queue_items
    WHERE task_type = ? AND entity_type = ? AND entity_id = ? AND reason_text = ? AND status = 'open'
  `); },

  // Latest item of a task type for one member, with that member's last sign-in,
  // for callers whose re-raise guard must survive the item being closed. An
  // open item means the matter is already queued; a closed one means an
  // administrator settled it, and settling must stick even while the condition
  // that triggered it persists. The sign-in timestamp is what distinguishes a
  // settled matter from a genuinely new one: a member who signed in after the
  // item was closed and then met the condition again has lapsed afresh. Joins
  // members_all rather than members_active because a soft-deleted member is one
  // of the states a caller may be alerting on, and the join is LEFT so an item
  // whose member row is gone still reports the item.
  get findLatestMemberItemWithLastLogin() { return db.prepare(`
    SELECT wq.status, wq.resolved_at, m.last_login_at
    FROM work_queue_items AS wq
    LEFT JOIN members_all AS m ON m.id = wq.entity_id
    WHERE wq.task_type = ? AND wq.entity_type = 'member' AND wq.entity_id = ?
    ORDER BY wq.opened_at DESC, wq.id DESC
    LIMIT 1
  `); },

  // Member-side rate limiter for contact-IFPA-admin requests: caps the number
  // of open items a single member can hold open at a time, across task_types.
  get countOpenForMember() { return db.prepare(`
    SELECT COUNT(*) AS c FROM work_queue_items
    WHERE entity_type = 'member' AND entity_id = ? AND status = 'open' AND task_type = ?
  `); },

  // An open request carrying exactly this summary and text, which is the one a
  // repeated submit of the same form opened.
  get findOpenMemberRequestByText() { return db.prepare(`
    SELECT id FROM work_queue_items
    WHERE task_type = ? AND entity_type = ? AND entity_id = ? AND status = 'open'
      AND reason_text = ? AND detail_text = ?
    ORDER BY opened_at DESC, id DESC
    LIMIT 1
  `); },

  // Admin-side listing of open items, oldest first. The LEFT JOINs resolve the
  // claiming admin's display name and the latest question put to the member on
  // the item: its state and when it was sent, and none of its text.
  get listOpenForAdmin() { return db.prepare(`
    SELECT wq.id, wq.created_at, wq.opened_at, wq.task_type,
           wq.entity_type, wq.entity_id, wq.reason_text, wq.detail_text,
           wq.claimed_by_member_id, wq.claimed_at, cm.display_name AS claimed_by_name,
           mq.status AS question_status, mq.sent_at AS question_sent_at
    FROM work_queue_items AS wq
    LEFT JOIN members AS cm ON cm.id = wq.claimed_by_member_id
    LEFT JOIN member_messages AS mq ON mq.id = (
      SELECT latest.id FROM member_messages AS latest
      WHERE latest.work_queue_item_id = wq.id
      ORDER BY latest.sent_at DESC, latest.id DESC
      LIMIT 1
    )
    WHERE wq.status = 'open' AND wq.parked_at IS NULL
    ORDER BY wq.opened_at, wq.id
  `); },

  // The parked half of the open queue: items an administrator set aside, newest
  // park first, with who parked each and why. Listed apart from the working
  // queue so a parked item is visible rather than lost, and never mixed into the
  // counts an administrator reads as work waiting on them.
  get listParkedForAdmin() { return db.prepare(`
    SELECT wq.id, wq.opened_at, wq.task_type,
           wq.entity_type, wq.entity_id, wq.reason_text, wq.detail_text,
           wq.parked_at, wq.park_reason, pm.display_name AS parked_by_name
    FROM work_queue_items AS wq
    LEFT JOIN members AS pm ON pm.id = wq.parked_by_member_id
    WHERE wq.status = 'open' AND wq.parked_at IS NOT NULL
    ORDER BY wq.parked_at DESC
  `); },

  // One open item for its admin page, parked or not, with the claiming and the
  // parking administrator's names. A closed item is not returned, so no action
  // reads one as work still to do.
  get findOpenForAdminById() { return db.prepare(`
    SELECT wq.id, wq.created_at, wq.opened_at, wq.task_type,
           wq.entity_type, wq.entity_id, wq.reason_text, wq.detail_text,
           wq.claimed_by_member_id, wq.claimed_at, cm.display_name AS claimed_by_name,
           wq.parked_at, wq.park_reason, pm.display_name AS parked_by_name
    FROM work_queue_items AS wq
    LEFT JOIN members AS cm ON cm.id = wq.claimed_by_member_id
    LEFT JOIN members AS pm ON pm.id = wq.parked_by_member_id
    WHERE wq.id = ? AND wq.status = 'open'
  `); },

  // One closed item for its read-only admin page, with the name of whoever
  // closed it; no resolver means the platform closed it. The message a request
  // was opened with is left out here, so nothing downstream can show it.
  get findClosedForAdminById() { return db.prepare(`
    SELECT wq.id, wq.opened_at, wq.task_type,
           wq.entity_type, wq.entity_id, wq.reason_text,
           wq.status, wq.resolved_at, wq.decision_label,
           wq.resolved_by_member_id, rm.display_name AS resolved_by_name
    FROM work_queue_items AS wq
    LEFT JOIN members AS rm ON rm.id = wq.resolved_by_member_id
    WHERE wq.id = ? AND wq.status IN ('resolved', 'dismissed')
  `); },

  // Park an open, unparked item. Parking twice is a no-op rather than a second
  // park under a new name, so the reason on the row is the one that took it out
  // of the queue. The claim is released with it: the item is nobody's while it
  // waits, and whoever takes it back picks it up fresh.
  // Params: (nowIso, adminId, reason, nowIso, adminId, itemId).
  get parkItem() { return db.prepare(`
    UPDATE work_queue_items
    SET parked_at = ?, parked_by_member_id = ?, park_reason = ?,
        claimed_by_member_id = NULL, claimed_at = NULL,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'open' AND parked_at IS NULL
  `); },

  // Return a parked item to the working queue, whether an administrator asked
  // for it or the member's answer arrived. Clearing the reason with it keeps the
  // row from carrying a park that no longer holds.
  // Params: (nowIso, actorId, itemId).
  get unparkItem() { return db.prepare(`
    UPDATE work_queue_items
    SET parked_at = NULL, parked_by_member_id = NULL, park_reason = NULL,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'open' AND parked_at IS NOT NULL
  `); },

  // Claim an open item: stamp the claiming admin. A claim is a coordination
  // signal with a shelf life, not a lock, so an item whose claim has gone stale
  // is claimable again; otherwise one admin claiming and walking away would
  // silence the item for everyone forever. Two admins claiming at once still
  // resolve to exactly one winner, because the loser changes zero rows.
  // Params: (adminId, nowIso, nowIso, adminId, itemId, staleCutoffIso).
  get claimItem() { return db.prepare(`
    UPDATE work_queue_items
    SET claimed_by_member_id = ?, claimed_at = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'open'
      AND (claimed_by_member_id IS NULL OR claimed_at < ?)
  `); },

  // All open items with their claim state, for building each administrator's
  // digest. The service filters out the Team Alert task types (they are emailed per
  // event) and, per administrator, the items another administrator holds a live
  // claim on; `claimed_at` is returned so a stale claim stops suppressing.
  get listOpenForDigest() { return db.prepare(`
    SELECT id, task_type, entity_id, opened_at, claimed_by_member_id, claimed_at
    FROM work_queue_items
    WHERE status = 'open' AND parked_at IS NULL
    ORDER BY opened_at
  `); },

  // Open items older than the stale cutoff and not under a live claim, for the
  // one-time escalation email. An item whose claim has itself gone stale is
  // eligible again, so a forgotten claim cannot suppress escalation forever.
  // The service filters out Team Alert task types; an item already listed in an
  // escalation email carries `escalated_at` and is never listed again.
  // Params: (openedBeforeIso, claimStaleBeforeIso).
  // An item nobody has picked up and nobody has closed, for the escalation that
  // tells administrators a matter is being neglected.
  //
  // An item waiting on a member's answer is not neglected, and reporting it that
  // way sends an alert about work no administrator can advance while the card on
  // screen says the opposite. The wait is derived from the message row rather
  // than stored as a status, because a fourth status would hide the item from
  // the de-duplication probe and from both close paths.
  get listStaleForEscalation() { return db.prepare(`
    SELECT w.id, w.task_type, w.entity_id, w.opened_at, w.claimed_by_member_id, w.claimed_at
    FROM work_queue_items w
    WHERE w.status = 'open' AND w.parked_at IS NULL AND w.escalated_at IS NULL
      AND w.opened_at < ?
      AND (w.claimed_by_member_id IS NULL OR w.claimed_at < ?)
      AND NOT EXISTS (
        SELECT 1 FROM member_messages m
        WHERE m.work_queue_item_id = w.id AND m.status = 'sent'
      )
    ORDER BY w.opened_at
  `); },

  // Record that an item was listed in the stale-escalation email, once.
  // Params: (escalatedAtIso, updatedAtIso, actorId, id).
  get markEscalated() { return db.prepare(`
    UPDATE work_queue_items
    SET escalated_at = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND escalated_at IS NULL
  `); },

  // Resolve an open item: transition to status=resolved with decision and note.
  get resolve() { return db.prepare(`
    UPDATE work_queue_items
    SET status = 'resolved',
        resolved_at = ?,
        resolved_by_member_id = ?,
        decision_label = ?,
        reason_text = ?,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND status = 'open'
  `); },

  // Close an internal-review item (e.g. a low-confidence auto-link match) that
  // has no member reply and carries no decision label. It lands in 'dismissed' rather
  // than 'resolved' because nothing was acted on: an administrator read the flag
  // and ruled it settled, which is a different outcome from a request that was
  // carried out, and the two stay distinguishable afterwards.
  //
  // The admin's dismissal note lands in reason_text, which erasure scrubs,
  // rather than in the append-only ledger: the note is free text written about a
  // member, and the ledger is exempt from the PII purge.
  get closeReview() { return db.prepare(`
    UPDATE work_queue_items
    SET status = 'dismissed',
        resolved_at = ?,
        resolved_by_member_id = ?,
        reason_text = ?,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE id = ? AND status = 'open'
  `); },

  // Look up a single queue row by id (for resolve-flow validation).
  get findById() { return db.prepare(`
    SELECT id, task_type, entity_type, entity_id, status,
           reason_text, opened_at, parked_at, parked_by_member_id, park_reason,
           resolved_by_member_id, decision_label
    FROM work_queue_items
    WHERE id = ?
  `); },

  // Close the open queue twin of a domain record that is resolved on its own
  // page. A reconciliation discrepancy has two representations, the issue row
  // and this queue card; resolving the issue closes the card in the same
  // transaction so the two never drift apart. Addressed by entity rather than
  // by id because the resolver holds the domain id, not the queue id.
  get resolveOpenByEntity() { return db.prepare(`
    UPDATE work_queue_items
    SET status = 'resolved',
        resolved_at = ?,
        resolved_by_member_id = ?,
        decision_label = ?,
        reason_text = ?,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE task_type = ? AND entity_type = ? AND entity_id = ? AND status = 'open'
  `); },

  // Close every open review of a member's held announcements, when the member
  // asks for their account to be deleted or is erased: nothing of theirs may go
  // out after that, and an item about an announcement that will never be sent
  // is not work. Addressed through the announcement rows, since the queue item
  // names the announcement rather than the member. No administrator settled
  // it, so no resolver is named.
  // Params: (nowIso, reasonText, nowIso, actorId, memberId).
  get closeOpenAnnouncementReviewsForMember() { return db.prepare(`
    UPDATE work_queue_items
    SET status = 'dismissed',
        resolved_at = ?,
        resolved_by_member_id = NULL,
        reason_text = ?,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE task_type = 'announcement_review' AND entity_type = 'member_announcement'
      AND status = 'open'
      AND entity_id IN (SELECT id FROM member_announcements WHERE member_id = ?)
  `); },

  // Close every open after-publication review of a member's posts, when their
  // account deletion request deletes those posts: a review of a post that no
  // longer exists is not work. Run before the posts are deleted, since the
  // queue item names the post and is found through it. No administrator
  // settled it, so no resolver is named.
  // Params: (nowIso, reasonText, nowIso, actorId, memberId).
  get closeOpenMemberPostReviewsForMember() { return db.prepare(`
    UPDATE work_queue_items
    SET status = 'dismissed',
        resolved_at = ?,
        resolved_by_member_id = NULL,
        reason_text = ?,
        updated_at = ?,
        updated_by = ?,
        version = version + 1
    WHERE task_type = 'member_post_review' AND entity_type = 'news_item'
      AND status = 'open'
      AND entity_id IN (
        SELECT id FROM news_items
        WHERE author_member_id = ? AND news_type IN ('community_post','blog_post')
      )
  `); },
};

// ── newsItems ───────────────────────────────────────────────────────────────
//
// The news feed's items and the blog's posts. A hard-delete table: the base table is the only read
// surface. Automatic items are unique per type and source entity through a
// partial unique index, which the automatic insert names as its conflict
// target, so a flow that runs twice leaves its first item standing.
export const newsItems = {
  // Writes no author: an automatic item is the platform's voice. The entity is
  // both what it links to and, for good, what it was created for.
  // Params: (id, nowIso, actorId, nowIso, actorId, publishedAt, newsType,
  //          title, body, entityType, entityId, sourceEntityId, addressSlug).
  get insertAutomatic() { return db.prepare(`
    INSERT INTO news_items (
      id, created_at, created_by, updated_at, updated_by, version,
      published_at, news_type, title, body, entity_type, entity_id, source_entity_id, address_slug, is_public
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(news_type, source_entity_id)
      WHERE news_type NOT IN ('announcement','community_post','blog_post')
    DO NOTHING
  `); },

  // The item one entity's flow created, whatever the item links to since.
  // Params: (newsType, sourceEntityId).
  get findAutomatic() { return db.prepare(`
    SELECT id FROM news_items
    WHERE news_type = ? AND source_entity_id = ?
  `); },

  // The automatic items one event's flows created, whatever each links to since.
  // Params: (eventId).
  get listAutomaticForEvent() { return db.prepare(`
    SELECT id, news_type, title, body FROM news_items
    WHERE source_entity_id = ? AND news_type IN ('event_published', 'event_results', 'event_canceled')
  `); },

  // Only an item's words: its address, date, link and author stay.
  // Params: (title, body, nowIso, actorId, id).
  get updateWords() { return db.prepare(`
    UPDATE news_items
    SET title = ?, body = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // The items that go when one entity does: each automatic item created for it,
  // wherever it links now, and each item a person wrote that links to it. An
  // automatic item created for another entity stays, though it links here.
  // Params, both statements: (entityId, entityType, entityId).
  get listForDeletedEntity() { return db.prepare(`
    SELECT id, news_type, published_at, entity_type, entity_id, author_member_id, title, body
    FROM news_items
    WHERE source_entity_id = ? OR (source_entity_id IS NULL AND entity_type = ? AND entity_id = ?)
    ORDER BY published_at, id
  `); },
  get deleteForEntity() { return db.prepare(`
    DELETE FROM news_items
    WHERE source_entity_id = ? OR (source_entity_id IS NULL AND entity_type = ? AND entity_id = ?)
  `); },

  // The public reads. Each shows only an item that is public and whose
  // publication time has arrived, and an item about an event only while that
  // event is publicly visible, so a cancelled or unpublished event's items
  // leave every public surface with it, all but the news that it is canceled.
  // The event's hashtag and id feed its
  // gallery link and cover photo; a club item's club joins only while its page
  // is public, so the item stays and its club link goes with an archived club.

  // Params: (nowIso, year as four digits). Newest first.
  get listPublicByYear() { return db.prepare(`
    ${PUBLIC_NEWS_SELECT}
    WHERE ${PUBLIC_NEWS_VISIBLE} AND substr(n.published_at, 1, 4) = ?
    ORDER BY n.published_at DESC, n.id DESC
  `); },

  // Params: (addressSlug, nowIso).
  get getPublicByAddress() { return db.prepare(`
    ${PUBLIC_NEWS_SELECT}
    WHERE n.address_slug = ? AND ${PUBLIC_NEWS_VISIBLE}
  `); },

  // Whether another news item holds an address. Params: (addressSlug, exceptId).
  get addressTaken() { return db.prepare(`
    SELECT 1 FROM news_items WHERE address_slug = ? AND news_type <> 'blog_post' AND id <> ?
  `); },

  // Whether another of one author's blog posts holds an address.
  // Params: (addressSlug, authorMemberId, exceptId).
  get blogAddressTaken() { return db.prepare(`
    SELECT 1 FROM news_items
    WHERE address_slug = ? AND author_member_id = ? AND news_type = 'blog_post' AND id <> ?
  `); },

  // The hashtag of the event an automatic item is about. Params: (eventId).
  get eventHashtag() { return db.prepare(`
    SELECT t.tag_normalized FROM events AS e JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE e.id = ?
  `); },

  // The newest public items, for the home page band. Params: (nowIso, limit).
  get listPublicNewest() { return db.prepare(`
    ${PUBLIC_NEWS_SELECT}
    WHERE ${PUBLIC_NEWS_VISIBLE}
    ORDER BY n.published_at DESC, n.id DESC
    LIMIT ?
  `); },

  // Every year holding a public item, newest first. Params: (nowIso).
  get listPublicYears() { return db.prepare(`
    SELECT DISTINCT CAST(substr(n.published_at, 1, 4) AS INTEGER) AS year
    FROM news_items AS n
    LEFT JOIN events AS e ON n.entity_type = 'event' AND e.id = n.entity_id
    WHERE ${PUBLIC_NEWS_VISIBLE}
    ORDER BY year DESC
  `); },

  // The administrators' reads and writes. An authored item records the person
  // who wrote it; unlike an automatic item it may share its source entity with
  // other items, so it takes no conflict target.
  // Params: (id, nowIso, actorId, nowIso, actorId, publishedAt, newsType,
  //          title, body, entityType, entityId, authorMemberId, addressSlug).
  get insertAuthored() { return db.prepare(`
    INSERT INTO news_items (
      id, created_at, created_by, updated_at, updated_by, version,
      published_at, news_type, title, body, entity_type, entity_id, is_public,
      author_member_id, address_slug
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `); },

  // Leaves the entity an automatic item was created for as it is.
  // Params: (title, body, publishedAt, entityType, entityId, authorMemberId,
  //          addressSlug, nowIso, actorId, id).
  get updateContent() { return db.prepare(`
    UPDATE news_items
    SET title = ?, body = ?, published_at = ?, entity_type = ?, entity_id = ?, author_member_id = ?, address_slug = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // Changes nothing when the item already holds the asked state.
  // Params: (isPublic, nowIso, actorId, id, isPublic).
  get setPublic() { return db.prepare(`
    UPDATE news_items
    SET is_public = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND is_public <> ?
  `); },

  // Params: (id).
  get deleteById() { return db.prepare(`
    DELETE FROM news_items WHERE id = ?
  `); },

  // A member's own Community posts and blog posts, hidden ones included, for
  // the list they edit them from. Newest first. Params: (memberId).
  get listMemberPostsForAuthor() { return db.prepare(`
    SELECT id, news_type, title, published_at, is_public, address_slug
    FROM news_items
    WHERE author_member_id = ? AND news_type IN ('community_post','blog_post')
    ORDER BY published_at DESC, id DESC
  `); },

  // One of a member's own posts, for its edit form. Params: (id, memberId).
  get getMemberPostForAuthor() { return db.prepare(`
    SELECT id, news_type, title, body, published_at, is_public
    FROM news_items
    WHERE id = ? AND author_member_id = ? AND news_type IN ('community_post','blog_post')
  `); },

  // The author's own edit of their published post: the title and the body
  // only. Its date, its link and whether it shows stay as they were, and a
  // post an administrator hid is not reached. Params: (title, body, nowIso,
  // actorId, id, memberId).
  get updateAuthorContent() { return db.prepare(`
    UPDATE news_items
    SET title = ?, body = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND author_member_id = ?
      AND news_type IN ('community_post','blog_post') AND is_public = 1
  `); },

  // A member's Community posts and blog posts, deleted at their account
  // deletion request. An item they wrote as administrator is an act on the
  // platform and stays. Params: (memberId).
  get deleteMemberPostsForMember() { return db.prepare(`
    DELETE FROM news_items
    WHERE author_member_id = ? AND news_type IN ('community_post','blog_post')
  `); },

  // One item whatever its state, with the event or club it is about, archived
  // clubs included, and whether its event lets it show. Params: (id).
  get getForAdmin() { return db.prepare(`
    SELECT n.id, n.news_type, n.title, n.body, n.published_at, n.is_public,
           n.entity_type, n.entity_id, n.author_member_id, n.address_slug,
           CASE WHEN ${NEWS_EVENT_LETS_IT_SHOW} THEN 1 ELSE 0 END AS event_lets_it_show,
           e.title AS event_title, et.tag_display AS event_tag_display,
           c.name AS club_name, ct.tag_display AS club_tag_display
    FROM news_items AS n
    LEFT JOIN events AS e ON n.entity_type = 'event' AND e.id = n.entity_id
    LEFT JOIN tags AS et ON et.id = e.hashtag_tag_id
    LEFT JOIN clubs_all AS c ON n.entity_type = 'club' AND c.id = n.entity_id
    LEFT JOIN tags AS ct ON ct.id = c.hashtag_tag_id
    WHERE n.id = ?
  `); },

  // Every item, newest first, a page at a time, with whether its event lets it
  // show. Params: (limit, offset).
  get listForAdmin() { return db.prepare(`
    SELECT n.id, n.news_type, n.title, n.published_at, n.is_public,
           CASE WHEN ${NEWS_EVENT_LETS_IT_SHOW} THEN 1 ELSE 0 END AS event_lets_it_show
    FROM news_items AS n
    LEFT JOIN events AS e ON n.entity_type = 'event' AND e.id = n.entity_id
    ORDER BY n.published_at DESC, n.id DESC
    LIMIT ? OFFSET ?
  `); },

  get countForAdmin() { return db.prepare(`
    SELECT COUNT(*) AS n FROM news_items
  `); },

  // The blog's public reads: a member's approved post with its author. A post
  // shows only while it is public and its publication time has arrived.

  // Params: (nowIso, year as four digits). Newest first.
  get listPublicBlogByYear() { return db.prepare(`
    ${PUBLIC_BLOG_SELECT}
    WHERE ${PUBLIC_BLOG_VISIBLE} AND substr(n.published_at, 1, 4) = ?
    ORDER BY n.published_at DESC, n.id DESC
  `); },

  // Params: (authorSlug, addressSlug, nowIso).
  get getPublicBlogByAddress() { return db.prepare(`
    ${PUBLIC_BLOG_SELECT}
    WHERE m.slug = ? AND n.address_slug = ? AND ${PUBLIC_BLOG_VISIBLE}
  `); },

  // Every year holding a public blog post, newest first. Params: (nowIso).
  get listPublicBlogYears() { return db.prepare(`
    SELECT DISTINCT CAST(substr(n.published_at, 1, 4) AS INTEGER) AS year
    FROM news_items AS n
    JOIN members_onboarded AS m ON m.id = n.author_member_id
    WHERE ${PUBLIC_BLOG_VISIBLE}
    ORDER BY year DESC
  `); },

  // The event or club carrying one hashtag, in its stored form; a hashtag
  // belongs to at most one of them. Params: (tagNormalized, tagNormalized).
  get entityByHashtag() { return db.prepare(`
    SELECT 'event' AS entity_type, e.id AS entity_id
    FROM events AS e JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE t.tag_normalized = ?
    UNION ALL
    SELECT 'club' AS entity_type, c.id AS entity_id
    FROM clubs_all AS c JOIN tags AS t ON t.id = c.hashtag_tag_id
    WHERE t.tag_normalized = ?
  `); },
};

// ── memberAnnouncements ─────────────────────────────────────────────────────
//
// A member's community announcement held for an administrator's decision. The
// subject and body are the member's own words; an administrator approves them
// as written or sends them back, and never edits them.
export const memberAnnouncements = {
  // Params: (id, nowIso, memberId, nowIso, memberId, memberId, submitToken,
  //          subject, bodyText, summaryEventId, publishTo).
  get insert() { return db.prepare(`
    INSERT INTO member_announcements (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, submit_token, subject, body_text, status, summary_event_id,
      publish_to
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'pending', ?, ?)
  `); },

  // A blog-only announcement, published as it is submitted: it is written
  // approved, with no administrator as its decider, and names the post it made.
  // Recording it as approved is what counts it against the daily limit.
  // Params: (id, nowIso, memberId, nowIso, memberId, memberId, submitToken,
  //          subject, bodyText, nowIso, newsItemId).
  get insertPublished() { return db.prepare(`
    INSERT INTO member_announcements (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, submit_token, subject, body_text, status, summary_event_id,
      publish_to, decided_by_member_id, decided_at, news_item_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'approved', NULL, 'blog', NULL, ?, ?)
  `); },

  // The member's own change to the announcement still waiting for review. The
  // form's new token replaces the old one, so a repeat of this save is found
  // by it. Params: (subject, bodyText, publishTo, summaryEventId, submitToken,
  // nowIso, memberId, id, memberId).
  get updatePending() { return db.prepare(`
    UPDATE member_announcements
    SET subject = ?, body_text = ?, publish_to = ?, summary_event_id = ?,
        submit_token = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND member_id = ? AND status = 'pending'
  `); },

  // A member's announcements approved since a cutoff, whatever their places:
  // the daily limit is counted at approval, or at publication for a blog-only
  // one that goes up as it is submitted, so an announcement sent back never
  // counts. Params: (memberId, sinceIso).
  get countApprovedSince() { return db.prepare(`
    SELECT COUNT(*) AS n FROM member_announcements
    WHERE member_id = ? AND status = 'approved' AND decided_at >= ?
  `); },

  // The sanctioned events a member organizes that have ended and still owe
  // their after-event summary: what the announcement form offers to mark its
  // text as. Its time zone comes too, so the caller can judge "ended" by the
  // date where each event is. Params: (memberId, dayAfterLatestEnd).
  get listSummaryEventChoices() { return db.prepare(`
    SELECT e.id, e.title, e.end_date, e.time_zone
    FROM event_organizers_current AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    WHERE eo.member_id = ? AND e.end_date < ?
      AND e.sanction_status = 'approved'
      AND e.status IN ('reg_open', 'closed', 'completed')
      AND NOT EXISTS (
        SELECT 1 FROM member_announcements AS a
        WHERE a.summary_event_id = e.id AND a.status = 'approved'
      )
    ORDER BY e.end_date DESC, e.id DESC
  `); },

  // What a repeated submit of one form finds: the row its first submit wrote.
  get findBySubmitToken() { return db.prepare(`
    SELECT id, member_id, subject, body_text, status, summary_event_id, publish_to,
           version, news_item_id
    FROM member_announcements
    WHERE submit_token = ?
  `); },

  get findById() { return db.prepare(`
    SELECT id, member_id, subject, body_text, status, admin_comment,
           decided_by_member_id, decided_at, email_archive_id, publish_to, version
    FROM member_announcements
    WHERE id = ?
  `); },

  get findPendingForMember() { return db.prepare(`
    SELECT id FROM member_announcements
    WHERE member_id = ? AND status = 'pending'
  `); },

  // The member's announcement waiting for review, whole, for the form that
  // changes it and the list that shows it.
  get findPendingForMemberFull() { return db.prepare(`
    SELECT id, subject, body_text, publish_to, summary_event_id, created_at
    FROM member_announcements
    WHERE member_id = ? AND status = 'pending'
  `); },

  // The member's newest announcement, which decides what the form shows: a
  // pending one, or a sent-back one to change and resubmit.
  get findLatestForMember() { return db.prepare(`
    SELECT id, subject, body_text, status, admin_comment, publish_to, summary_event_id
    FROM member_announcements
    WHERE member_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // Guarded on the pending status, so two decisions cannot both land, and on
  // the version the administrator read, so a change the member made after it
  // was read is never approved unread. The archive id is null when the list
  // was not among its places, the news item id when no post was. Params:
  // (adminId, nowIso, archiveId, newsItemId, nowIso, adminId, id, version).
  get markApproved() { return db.prepare(`
    UPDATE member_announcements
    SET status = 'approved', decided_by_member_id = ?, decided_at = ?,
        email_archive_id = ?, news_item_id = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'pending' AND version = ?
  `); },

  // Params: (comment, adminId, nowIso, nowIso, adminId, id).
  get markReturned() { return db.prepare(`
    UPDATE member_announcements
    SET status = 'returned', admin_comment = ?, decided_by_member_id = ?,
        decided_at = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'pending'
  `); },

  // The member withdrawing their pending announcement, or an account deletion
  // request doing it for them: it can no longer be sent, so it is marked
  // returned, with no comment and no decider.
  // Params: (nowIso, actorId, memberId).
  get withdrawPendingForMember() { return db.prepare(`
    UPDATE member_announcements
    SET status = 'returned', updated_at = ?, updated_by = ?, version = version + 1
    WHERE member_id = ? AND status = 'pending'
  `); },

  // Full erasure removes the rows outright: what was sent stays on the email
  // archive, whose sender link the same purge clears.
  get deleteForMember() { return db.prepare(`
    DELETE FROM member_announcements WHERE member_id = ?
  `); },

  // The deceased contact scrub keeps the rows' trail but clears the words of
  // anything never sent; an approved row's text is the archive's to keep.
  // Params: (nowIso, memberId).
  get clearOpenTextForMember() { return db.prepare(`
    UPDATE member_announcements
    SET subject = '(removed on account erasure)', body_text = '', admin_comment = NULL,
        updated_at = ?, updated_by = 'operations_purge', version = version + 1
    WHERE member_id = ? AND status IN ('pending','returned')
  `); },
};

// ── memberMessages ──────────────────────────────────────────────────────────
//
// An administrator's direct question to one member and the member's answer,
// always anchored to the work-queue item that raised it. Text columns hold
// owner-and-admin private content and are cleared by both erasure shapes.
export const memberMessages = {
  // Who, if anyone, a question on this item could be put to. A question needs a
  // living recipient who can open the page it is read on, so the deceased are
  // excluded here rather than relying on the cleanup pass: that pass runs daily
  // and only after a grace period, so a member marked deceased keeps an account
  // and a working mailbox for days, and nothing else would stop a question and
  // a nudge email reaching them.
  get findQuestionRecipient() { return db.prepare(`
    SELECT id, is_deceased, restricted_at
    FROM members_active
    WHERE id = ? AND personal_data_purged_at IS NULL
  `); },
  get insert() { return db.prepare(`
    INSERT INTO member_messages (
      id, created_at, created_by, updated_at, updated_by, version,
      recipient_member_id, sender_admin_member_id, work_queue_item_id,
      subject, body_text, expected_answer_kind, status, sent_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'sent', ?)
  `); },

  // The member's own outstanding questions, newest first. Body and note come
  // back with the row: this is the owner-only surface, the one place the
  // private text is allowed to be read. A question waits only while the item it
  // was asked from is open (a parked item is), so closing the item ends it
  // whichever way the item was closed.
  get listUnansweredForMember() { return db.prepare(`
    SELECT m.id, m.subject, m.body_text, m.expected_answer_kind, m.sent_at
    FROM member_messages m
    INNER JOIN work_queue_items w ON w.id = m.work_queue_item_id AND w.status = 'open'
    WHERE m.recipient_member_id = ? AND m.status = 'sent'
    ORDER BY m.sent_at DESC, m.id DESC
  `); },

  get countUnansweredForMember() { return db.prepare(`
    SELECT COUNT(*) AS c
    FROM member_messages m
    INNER JOIN work_queue_items w ON w.id = m.work_queue_item_id AND w.status = 'open'
    WHERE m.recipient_member_id = ? AND m.status = 'sent'
  `); },

  // Ownership is part of the lookup rather than a check afterwards, so a
  // message id belonging to someone else simply does not resolve. The item's
  // state comes back with the row, so a late answer can be told why it is refused.
  get findUnansweredForMember() { return db.prepare(`
    SELECT m.id, m.recipient_member_id, m.work_queue_item_id, m.expected_answer_kind,
           w.status = 'open' AS is_item_open
    FROM member_messages m
    INNER JOIN work_queue_items w ON w.id = m.work_queue_item_id
    WHERE m.id = ? AND m.recipient_member_id = ? AND m.status = 'sent'
  `); },

  // The member's own question, already answered: what a repeated answer finds,
  // with everything the answer stored so a repeat can be told from a change.
  get findAnsweredForMember() { return db.prepare(`
    SELECT id, expected_answer_kind, outcome, note_text
    FROM member_messages
    WHERE id = ? AND recipient_member_id = ? AND status = 'answered'
  `); },

  // Guarded on the current status so two submitted answers cannot both land;
  // the second reports zero changes and is refused, and on the item still being
  // open, because closing it ends the question.
  get recordAnswer() { return db.prepare(`
    UPDATE member_messages
    SET status = 'answered', outcome = ?, note_text = ?, answered_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'sent'
      AND EXISTS (
        SELECT 1 FROM work_queue_items w
        WHERE w.id = member_messages.work_queue_item_id AND w.status = 'open'
      )
  `); },

  // What the administrator sees on the queue card: whether a question is
  // outstanding, and how the answered one came back.
  get listForQueueItem() { return db.prepare(`
    SELECT id, subject, body_text, expected_answer_kind, status, outcome,
           note_text, sent_at, answered_at
    FROM member_messages
    WHERE work_queue_item_id = ?
    ORDER BY sent_at, id
  `); },

  get findUnansweredForQueueItem() { return db.prepare(`
    SELECT id, sent_at FROM member_messages
    WHERE work_queue_item_id = ? AND status = 'sent'
    LIMIT 1
  `); },

  // Both erasure shapes clear every free-text column on every message addressed
  // to the member, answered or not, while the rows stay so the queue item's
  // trail keeps its shape.
  get scrubTextForMember() { return db.prepare(`
    UPDATE member_messages
    SET subject = NULL, body_text = NULL, note_text = NULL,
        updated_at = ?, updated_by = 'operations_purge', version = version + 1
    WHERE recipient_member_id = ?
  `); },
};

// Marking a member deceased, and the records that have to follow it. The flag
// itself is affirmative-only: its presence records a person recognized as
// deceased, its absence asserts nothing. No free text about the death is
// stored: the marking has one motive, so a note would add no fact the flag and
// its audit row do not already carry, and it would sit on the member row where
// neither erasure path reaches it.
export const deceasedMarking = {
  get markMember() { return db.prepare(`
    UPDATE members
    SET is_deceased   = 1,
        deceased_at   = ?,
        updated_at    = ?,
        updated_by    = ?,
        version       = version + 1
    WHERE id = ? AND is_deceased = 0
  `); },

  // Reversal inside the grace period, for a marking made in error. Guarded to
  // rows still carrying the flag, so a repeat is a no-op rather than a second
  // write.
  get revertMember() { return db.prepare(`
    UPDATE members
    SET is_deceased   = 0,
        deceased_at   = NULL,
        updated_at    = ?,
        updated_by    = ?,
        version       = version + 1
    WHERE id = ? AND is_deceased = 1
  `); },

  get setHistoricalPersonDeceased() { return db.prepare(`
    UPDATE historical_persons SET is_deceased = ? WHERE person_id = ?
  `); },

  // The record, plus whoever holds it. A soft-deleted claimant counts: their
  // member row still holds the link, so the record is not free to be marked
  // independently of them.
  get findHistoricalPerson() { return db.prepare(`
    SELECT hp.person_id, hp.person_name, hp.is_deceased,
           m.id AS claimed_by_member_id, m.display_name AS claimed_by_display_name,
           ${notPendingSql('m')} AS claimed_by_is_nameable
    FROM historical_persons AS hp
    LEFT JOIN members AS m ON m.historical_person_id = hp.person_id
    WHERE hp.person_id = ?
  `); },

  // Historical records an administrator can mark, found by exact id or by part
  // of the name. The claimed-by column tells the administrator which records
  // are already somebody's account, because those are marked through the member
  // record instead and the flag would otherwise be set in two places. A
  // soft-deleted claimant still counts as holding the record: their row keeps
  // the link until an administrator undoes the claim or the account is erased,
  // so the record is not free to be marked independently of them.
  // Params: (nameAsTyped, personId, oldAccountId, limit).
  get searchHistoricalPersons() { return db.prepare(`
    SELECT name_match(hp.person_name, ?) AS match_rank,
           hp.person_id, hp.person_name, hp.country, hp.first_year, hp.last_year,
           hp.is_deceased,
           m.id AS claimed_by_member_id, m.display_name AS claimed_by_display_name,
           ${notPendingSql('m')} AS claimed_by_is_nameable
    FROM historical_persons AS hp
    LEFT JOIN members AS m
      ON m.historical_person_id = hp.person_id
    WHERE match_rank > 0
       OR hp.person_id = ?
       OR hp.legacy_member_id = ?
    ORDER BY match_rank = 1, hp.person_name COLLATE NOCASE, hp.person_id
    LIMIT ?
  `); },

  // Withdraw the member from events still to come. A completed or canceled
  // event keeps its registration, and so does any event the member was marked
  // attended at, because that is a record of who was there and no later change
  // to the member's account alters it. The date alone cannot tell: an event can
  // be over where it is while its start date is still today or later in UTC. A
  // mark counts only until the day after today in UTC, the latest day it can be
  // anywhere: on an event since moved to a later date the member still has a
  // place to give up. Both paths that end a member's participation read this: an
  // administrator recording a death, and a member deleting their own account.
  get cancelUpcomingRegistrations() { return db.prepare(`
    UPDATE registrations
    SET status        = 'canceled',
        cancel_reason = ?,
        canceled_at   = ?,
        updated_at    = ?,
        updated_by    = ?,
        version       = version + 1
    WHERE member_id = ?
      AND status IN ('pending', 'confirmed')
      AND event_id IN (
        SELECT e.id FROM events AS e, (SELECT ? AS today) AS t
        WHERE e.start_date >= t.today AND e.status NOT IN ('completed', 'canceled')
          AND (registrations.attended_at IS NULL OR e.end_date > date(t.today, '+1 day'))
      )
  `); },
};

// An administrator's correction of the imported facts on a historical record.
// The table carries no stamp columns: it is an imported catalogue, and the
// audit row is the record of who changed what.
export const historicalRecordCorrection = {
  // The correctable facts, plus whoever holds the record. A soft-deleted
  // claimant still counts, as it does for the deceased marking: their member
  // row still holds the link. An erased one does not: nobody can correct a
  // name through that account any more, so the record is corrected itself.
  get findRecord() { return db.prepare(`
    SELECT hp.person_id, hp.person_name, hp.country, hp.first_year, hp.last_year,
           m.id AS claimed_by_member_id,
           ${notPendingSql('m')} AS claimed_by_is_nameable
    FROM historical_persons AS hp
    LEFT JOIN members AS m ON m.historical_person_id = hp.person_id
      AND ${notErasedSql('m')}
    WHERE hp.person_id = ?
  `); },

  get updateRecord() { return db.prepare(`
    UPDATE historical_persons
       SET person_name = ?, country = ?, first_year = ?, last_year = ?
     WHERE person_id = ?
  `); },

  // A correction made on the member who holds the record.
  get updateRecordName() { return db.prepare(`
    UPDATE historical_persons SET person_name = ? WHERE person_id = ?
  `); },

  get updateRecordCountry() { return db.prepare(`
    UPDATE historical_persons SET country = ? WHERE person_id = ?
  `); },
};

// Carrying a corrected name to the copies of the old one. A result credits a
// person by record or by member, and either is enough.
export const personRename = {
  get countOtherRecordsNamed() { return db.prepare(`
    SELECT COUNT(*) AS n FROM historical_persons WHERE person_name = ? AND person_id <> ?
  `); },

  // Whether a member's profile address is this slug, which makes the player
  // hashtag of the same spelling theirs. Slugs are stored lowercase.
  get countMembersWithSlug() { return db.prepare(`
    SELECT COUNT(*) AS n FROM members WHERE slug = ?
  `); },

  get countMediaWithTag() { return db.prepare(`
    SELECT COUNT(*) AS n FROM media_tags WHERE tag_id = ?
  `); },

  get countResultNames() { return db.prepare(`
    SELECT COUNT(*) AS n FROM event_result_entry_participants
    WHERE display_name = ? AND (historical_person_id = ? OR member_id = ?)
  `); },

  get updateResultNames() { return db.prepare(`
    UPDATE event_result_entry_participants
       SET display_name = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE display_name = ? AND (historical_person_id = ? OR member_id = ?)
  `); },

  get countHolderNames() { return db.prepare(`
    SELECT COUNT(*) AS n FROM consecutive_kicks_records WHERE player_1 = ? OR player_2 = ?
  `); },

  get updateHolderNames() { return db.prepare(`
    UPDATE consecutive_kicks_records
       SET player_1 = CASE WHEN player_1 = ? THEN ? ELSE player_1 END,
           player_2 = CASE WHEN player_2 = ? THEN ? ELSE player_2 END,
           updated_at = ?
     WHERE player_1 = ? OR player_2 = ?
  `); },
};

// ---------------------------------------------------------------------------
// eventResultCorrection
//
// The administrator's correction of an event's published results. Only events
// whose results are public are found or read here; the service refuses the rest.
// ---------------------------------------------------------------------------
export interface EventResultFinderRow {
  event_id: string;
  title: string;
  start_date: string;
  city: string;
  country: string;
  entry_count: number;
}

export interface EventResultEventRow {
  event_id: string;
  title: string;
  start_date: string;
  end_date: string;
  city: string;
  region: string | null;
  country: string;
  status: string;
  sanction_status: string;
  tag_normalized: string;
}

export interface EventResultEntryRow {
  result_entry_id: string;
  event_id: string;
  discipline_id: string | null;
  discipline_name: string | null;
  team_type: string | null;
  placement: number;
  score_text: string | null;
}

export interface EventResultParticipantRow {
  participant_row_id: string;
  participant_order: number;
  display_name: string;
  historical_person_id: string | null;
  member_id: string | null;
  /** The credited person's own name, or null when nobody is credited. */
  credited_name: string | null;
}

export interface EventResultDisciplineRow {
  discipline_id: string;
  event_id: string;
  name: string;
  discipline_category: string | null;
  team_type: string;
  is_aggregate_standing: number;
}

export const eventResultCorrection = {
  // Events with public results whose title contains the text, or that started
  // in the given year. Newest first, titles found only by converting last.
  // Params: (titleAsTyped, year, limit).
  get searchEvents() { return db.prepare(`
    SELECT name_match(e.title, ?) AS match_rank,
           e.id AS event_id, e.title, e.start_date, e.city, e.country,
           (SELECT COUNT(*) FROM event_result_entries AS ere WHERE ere.event_id = e.id) AS entry_count
    FROM events AS e
    WHERE e.status IN (${PUBLIC_EVENT_DETAIL_VISIBLE_STATUS_SQL})
      AND EXISTS (SELECT 1 FROM event_result_entries AS ere WHERE ere.event_id = e.id)
      AND (match_rank > 0 OR substr(e.start_date, 1, 4) = ?)
    ORDER BY match_rank = 1, e.start_date DESC, e.id DESC
    LIMIT ?
  `); },

  get findEvent() { return db.prepare(`
    SELECT e.id AS event_id, e.title, e.start_date, e.end_date, e.city, e.region,
           e.country, e.status, e.sanction_status, t.tag_normalized
    FROM events AS e
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE e.id = ?
  `); },

  get findEntry() { return db.prepare(`
    SELECT ere.id AS result_entry_id, ere.event_id, ere.discipline_id,
           ed.name AS discipline_name, ed.team_type, ere.placement, ere.score_text
    FROM event_result_entries AS ere
    LEFT JOIN event_disciplines AS ed ON ed.id = ere.discipline_id
    WHERE ere.id = ? AND ere.event_id = ?
  `); },

  get listEntryParticipants() { return db.prepare(`
    SELECT p.id AS participant_row_id, p.participant_order, p.display_name,
           p.historical_person_id, p.member_id,
           COALESCE(hp.person_name, m.display_name) AS credited_name
    FROM event_result_entry_participants AS p
    LEFT JOIN historical_persons AS hp ON hp.person_id = p.historical_person_id
    LEFT JOIN members AS m ON m.id = p.member_id
    WHERE p.result_entry_id = ?
    ORDER BY p.participant_order ASC, p.id ASC
  `); },

  get findDiscipline() { return db.prepare(`
    SELECT id AS discipline_id, event_id, name, discipline_category, team_type,
           is_aggregate_standing
    FROM event_disciplines
    WHERE id = ? AND event_id = ?
  `); },

  get listEventDisciplines() { return db.prepare(`
    SELECT id AS discipline_id, event_id, name, discipline_category, team_type,
           is_aggregate_standing
    FROM event_disciplines
    WHERE event_id = ?
    ORDER BY sort_order ASC, name COLLATE NOCASE ASC, id ASC
  `); },

  // What one competition of an event already holds: how many results, and the
  // most competitors any of them names. A null competition is the event's
  // general ranking. Params: (eventId, disciplineId).
  get sectionSize() { return db.prepare(`
    SELECT COUNT(*) AS entries, COALESCE(MAX(competitors), 0) AS most_competitors
    FROM (
      SELECT (SELECT COUNT(*) FROM event_result_entry_participants AS p
              WHERE p.result_entry_id = ere.id) AS competitors
      FROM event_result_entries AS ere
      WHERE ere.event_id = ? AND ere.discipline_id IS ?
    )
  `); },

  // Whether a person already has a result in one competition, by their
  // historical record or their account; a null id matches nobody.
  // Params: (eventId, disciplineId, personId, memberId).
  get findPersonInSection() { return db.prepare(`
    SELECT ere.id
    FROM event_result_entries AS ere
    INNER JOIN event_result_entry_participants AS p ON p.result_entry_id = ere.id
    WHERE ere.event_id = ? AND ere.discipline_id IS ?
      AND (p.historical_person_id = ? OR p.member_id = ?)
    LIMIT 1
  `); },

  // A member a result may be credited to, with the record they hold if any.
  get findCreditableMember() { return db.prepare(`
    SELECT id, display_name, historical_person_id, city, region, country
    FROM members_onboarded
    WHERE id = ? AND is_system = 0
  `); },

  get updateEntry() { return db.prepare(`
    UPDATE event_result_entries
       SET placement = ?, score_text = ?, discipline_id = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  get updateParticipant() { return db.prepare(`
    UPDATE event_result_entry_participants
       SET display_name = ?, historical_person_id = ?, member_id = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // An entry's competitors go before the entry they belong to.
  get deleteEntryParticipants() { return db.prepare(
    'DELETE FROM event_result_entry_participants WHERE result_entry_id = ?',
  ); },
  get deleteEntry() { return db.prepare('DELETE FROM event_result_entries WHERE id = ?'); },

  get updateDiscipline() { return db.prepare(`
    UPDATE event_disciplines
       SET discipline_category = ?, is_aggregate_standing = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },
};

export const systemJobRuns = {
  // Insert a new run row in the 'running' state. UPDATE-on-finish writes
  // status, finished_at, details_json, and last_error. The single-row
  // update keeps the audit chain on one row per execution.
  get insertRun() { return db.prepare(`
    INSERT INTO system_job_runs (
      id, created_at, created_by, updated_at, updated_by, version,
      job_name, started_at, status, details_json
    ) VALUES (?, ?, 'system', ?, 'system', 1,
              ?, ?, 'running', '{}')
  `); },

  get markSucceeded() { return db.prepare(`
    UPDATE system_job_runs
    SET status       = 'succeeded',
        finished_at  = ?,
        details_json = ?,
        updated_at   = ?,
        updated_by   = 'system',
        version      = version + 1
    WHERE id = ?
  `); },

  get markFailed() { return db.prepare(`
    UPDATE system_job_runs
    SET status       = 'failed',
        finished_at  = ?,
        last_error   = ?,
        updated_at   = ?,
        updated_by   = 'system',
        version      = version + 1
    WHERE id = ?
  `); },

  // Reaping for stale 'running' rows after a process kill / OOM. The
  // markSucceeded / markFailed UPDATEs only fire when the work callback
  // returns or throws cleanly; a SIGKILL leaves the row in 'running' state
  // forever. The next run of that same job sweeps its stale rows older than the
  // threshold and marks them 'aborted', so admin tooling sees an accurate
  // picture rather than a job that appears to be running still.
  get reapStaleRunning() { return db.prepare(`
    UPDATE system_job_runs
    SET status       = 'aborted',
        finished_at  = ?,
        last_error   = 'stale_running_reaped',
        updated_at   = ?,
        updated_by   = 'system',
        version      = version + 1
    WHERE job_name = ?
      AND status = 'running'
      AND started_at < ?
  `); },

  // Most recent successful finish time for a job name, for a job whose work
  // depends on when it last succeeded (the payment reconciliation widens its
  // window back to that point).
  get lastSuccessAt() { return db.prepare(`
    SELECT MAX(finished_at) AS last_success
    FROM system_job_runs
    WHERE job_name = ? AND status = 'succeeded'
  `); },

  // One row per job the platform has ever run, for the admin health view. The
  // last-success time is deliberately unwindowed: a job that has not run at all
  // during the window is the most alarming case there is, and a windowed query
  // would report it as absent rather than as stale. The two counts are windowed,
  // because "failed twice today" and "failed twice last year" are different
  // facts. A reaped run counts as a failure alongside an ordinary one, matching
  // how the run-history table badges it: two tables on one page must not
  // disagree about whether the same run went wrong. The first two parameters
  // are the window start, bound twice.
  get summarizeByJob() { return db.prepare(`
    SELECT r.job_name,
           MAX(r.started_at) AS last_started_at,
           MAX(CASE WHEN r.status = 'succeeded' THEN r.finished_at END) AS last_success_at,
           SUM(CASE WHEN r.started_at >= ? THEN 1 ELSE 0 END) AS runs_in_window,
           SUM(CASE WHEN r.started_at >= ? AND r.status IN ('failed','aborted') THEN 1 ELSE 0 END) AS failures_in_window,
           (SELECT s.status FROM system_job_runs AS s
             WHERE s.job_name = r.job_name
             ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS last_status
    FROM system_job_runs AS r
    GROUP BY r.job_name
    ORDER BY r.job_name
  `); },

  // Newest runs across every job, bounded by the caller, for the run-history
  // table beneath the per-job summary. The first parameter is a JSON array of
  // job names whose successful runs are left out: a job running every few
  // minutes would otherwise fill the table and push every daily run off it,
  // while its failures still show.
  get listRecentRuns() { return db.prepare(`
    SELECT id, job_name, started_at, finished_at, status, last_error
    FROM system_job_runs
    WHERE NOT (status = 'succeeded' AND job_name IN (SELECT value FROM json_each(?)))
    ORDER BY started_at DESC, id DESC
    LIMIT ?
  `); },

  // One job's runs newest first, with the result each returned, for a surface
  // that reads the result back as the record of that run: the payment
  // reconciliation's daily report lives in details_json and nowhere else.
  get listRunsByJob() { return db.prepare(`
    SELECT id, job_name, started_at, finished_at, status, details_json, last_error
    FROM system_job_runs
    WHERE job_name = ?
    ORDER BY started_at DESC, id DESC
    LIMIT ? OFFSET ?
  `); },

  // Deletes one job's finished runs started before the cutoff, always keeping
  // its latest success, so a job that has not succeeded for longer than its
  // retention still shows when it last did. A run still marked running is left
  // to the stale-run reap.
  get pruneFinishedBefore() { return db.prepare(`
    DELETE FROM system_job_runs
    WHERE job_name = ?
      AND started_at < ?
      AND status <> 'running'
      AND id NOT IN (
        SELECT id FROM system_job_runs
        WHERE job_name = ? AND status = 'succeeded'
        ORDER BY finished_at DESC, id DESC
        LIMIT 1
      )
  `); },

  get countRunsByJob() { return db.prepare(`
    SELECT COUNT(*) AS c FROM system_job_runs WHERE job_name = ?
  `); },

  get findRunById() { return db.prepare(`
    SELECT id, job_name, started_at, finished_at, status, details_json, last_error
    FROM system_job_runs
    WHERE id = ?
  `); },

  // The most recent successful run and its result, so a later reader can say
  // what the last pass actually compared rather than only when it ran.
  get lastSucceededRun() { return db.prepare(`
    SELECT id, started_at, finished_at, details_json
    FROM system_job_runs
    WHERE job_name = ? AND status = 'succeeded'
    ORDER BY finished_at DESC, id DESC
    LIMIT 1
  `); },

  // The most recent run of a mailing job whose own result says it sent
  // something. A run that found its address refusing mail succeeds and sends
  // nothing, so the last success alone does not say when mail last went out.
  get lastSentRun() { return db.prepare(`
    SELECT id, started_at, finished_at
    FROM system_job_runs
    WHERE job_name = ? AND status = 'succeeded'
      AND json_extract(details_json, '$.sent') > 0
    ORDER BY started_at DESC, id DESC
    LIMIT 1
  `); },
};

export const systemAlarms = {
  // Idempotency primitive for inbound alarm notifications, matching ses_events:
  // PRIMARY KEY (message_id) makes this a no-op on redelivery, and the ingest
  // service claims first inside its transaction and short-circuits on changes=0.
  get claimMessageOrIgnore() { return db.prepare(`
    INSERT OR IGNORE INTO sns_alarm_events
      (message_id, created_at, alarm_name, processed_at, alarm_state, state_changed_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `); },

  // The newest state change already claimed for an alarm, by the monitoring
  // service's own change time, other than the message being claimed now. The
  // queue does not keep order, so this is what tells a late notification from a
  // current one. Ties on the change time end on message_id, which completes the
  // table's primary key.
  get findNewestApplied() { return db.prepare(`
    SELECT alarm_state, state_changed_at
    FROM sns_alarm_events
    WHERE alarm_name = ? AND message_id != ? AND state_changed_at IS NOT NULL
    ORDER BY state_changed_at DESC, message_id DESC
    LIMIT 1
  `); },

  get insertAlarm() { return db.prepare(`
    INSERT INTO system_alarm_events (
      id, created_at, created_by, updated_at, updated_by, version,
      alarm_type, severity, raised_at, status, details_json
    ) VALUES (?, ?, 'system', ?, 'system', 1,
              ?, ?, ?, 'active', ?)
  `); },

  // The alarm a clear or an acknowledgment applies to: the newest row for that
  // name that has not been cleared. An acknowledged row is still eligible,
  // because acknowledging records that an admin is handling the incident and
  // the condition itself is what clears it.
  //
  // Ordered on the platform's own created_at, never on the raise time, which is
  // taken from the notification payload: a future-dated raise would otherwise
  // sort above every later row and absorb the clears meant for them.
  get findLatestUncleared() { return db.prepare(`
    SELECT id, alarm_type, severity, raised_at, status
    FROM system_alarm_events
    WHERE alarm_type = ? AND cleared_at IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // Refresh the uncleared alarm of a name that fires again before it clears.
  // The monitoring source is a state machine with one state per alarm, so the
  // platform holds at most one uncleared row per name: inserting a second leaves
  // the earlier one active forever, because a return to normal clears one row
  // and no further notification is ever sent for the other.
  get refreshUncleared() { return db.prepare(`
    UPDATE system_alarm_events
    SET severity     = ?,
        raised_at    = ?,
        details_json = ?,
        updated_at   = ?,
        updated_by   = 'system',
        version      = version + 1
    WHERE id = ?
  `); },

  // The same refresh for a record an administrator acknowledged as a lost-data
  // warning, when the alarm itself then fires: nobody has answered that alarm,
  // so the record is active again and free to take its own acknowledgment. The
  // earlier one stays on the audit log.
  get reactivateAsAlarm() { return db.prepare(`
    UPDATE system_alarm_events
    SET severity                  = ?,
        raised_at                 = ?,
        details_json              = ?,
        status                    = 'active',
        acknowledged_by_member_id = NULL,
        acknowledged_at           = NULL,
        acknowledgment_note       = NULL,
        updated_at                = ?,
        updated_by                = 'system',
        version                   = version + 1
    WHERE id = ? AND status = 'acknowledged'
  `); },

  // The open record of a one-off notice, found by the key of the event or
  // finding it reports. Only an active row matches: a notice has no return to
  // normal, so acknowledging is what ends it, and a later notice about the same
  // event after that is raised as a new row rather than refreshing a settled one.
  get findActiveNoticeByKey() { return db.prepare(`
    SELECT id
    FROM system_alarm_events
    WHERE status = 'active' AND json_extract(details_json, '$.noticeKey') = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  get markCleared() { return db.prepare(`
    UPDATE system_alarm_events
    SET status     = 'cleared',
        cleared_at = ?,
        updated_at = ?,
        updated_by = 'system',
        version    = version + 1
    WHERE id = ?
  `); },

  // Acknowledgment is one-shot: the WHERE clause admits only a row still in the
  // active state, so a second submission of the same form reports no change
  // instead of overwriting the first admin's name and note.
  get markAcknowledged() { return db.prepare(`
    UPDATE system_alarm_events
    SET status                    = 'acknowledged',
        acknowledged_by_member_id = ?,
        acknowledged_at           = ?,
        acknowledgment_note       = ?,
        updated_at                = ?,
        updated_by                = ?,
        version                   = version + 1
    WHERE id = ? AND status = 'active'
  `); },

  get findById() { return db.prepare(`
    SELECT id, alarm_type, severity, raised_at, cleared_at, status,
           acknowledged_by_member_id, acknowledged_at, acknowledgment_note, details_json
    FROM system_alarm_events
    WHERE id = ?
  `); },

  // Every alarm still active, whenever it was raised, then the rest raised
  // since the cutoff, each group latest raise first: the order follows the
  // time the page shows, which a re-raise moves. Bounded by the caller, joined
  // to the acknowledging admin so the page can name them without a second read.
  get listRecent() { return db.prepare(`
    SELECT a.id, a.alarm_type, a.severity, a.raised_at, a.cleared_at, a.status,
           a.acknowledged_at, a.acknowledgment_note, a.details_json,
           m.display_name AS acknowledged_by_name,
           m.slug         AS acknowledged_by_slug
    FROM system_alarm_events AS a
    LEFT JOIN members_all AS m ON m.id = a.acknowledged_by_member_id
    WHERE a.status = 'active' OR a.raised_at >= ?
    ORDER BY (a.status = 'active') DESC, a.raised_at DESC, a.id DESC
    LIMIT ? OFFSET ?
  `); },

  get countRecent() { return db.prepare(`
    SELECT COUNT(*) AS n FROM system_alarm_events
    WHERE status = 'active' OR raised_at >= ?
  `); },

  // The dashboard badge counts what nobody has picked up yet; an acknowledged
  // alarm is someone's open incident rather than an unattended one.
  get countActiveUnacknowledged() { return db.prepare(`
    SELECT COUNT(*) AS n FROM system_alarm_events WHERE status = 'active'
  `); },
};

export interface OfficialRosterRow {
  member_id: string;
  display_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  tier_status: 'tier0' | 'tier1' | 'tier2' | 'tier3';
  underlying_tier_status: 'tier1' | 'tier2' | null;
  is_active_player: 0 | 1;
  active_player_expires_at: string | null;
  is_hof: 0 | 1;
  is_bap: 0 | 1;
  is_board: 0 | 1;
  slug: string | null;
  login_email: string | null;
  email_visibility: 'private' | 'members';
}

export interface OfficialRosterSummaryRow {
  total: number;
  tier0_count: number;
  tier1_count: number;
  tier2_count: number;
  tier3_count: number;
  hof_count: number;
  bap_count: number;
  board_count: number;
  active_player_count: number;
}

export const officialRoster = {
  // The roster read. Joins members so the service can apply the email opt-in
  // redaction (US A_View_Official_Roster_Reports: "email (opt-in only)") at
  // the service layer instead of in SQL; the raw address never leaves the
  // service, which returns the redacted field.
  get selectAll() { return db.prepare(`
    SELECT r.member_id, r.display_name, r.city, r.region, r.country,
           r.tier_status, r.underlying_tier_status,
           r.is_active_player, r.active_player_expires_at,
           r.is_hof, r.is_bap, r.is_board,
           m.slug, m.login_email, m.email_visibility
    FROM official_ifpa_roster_current r
    JOIN members m ON m.id = r.member_id
    ORDER BY r.display_name COLLATE NOCASE, r.member_id
  `); },

  // Aggregate breakdown for A_View_Official_Roster_Reports dashboard.
  // Returns one row with totals by tier and honor flag.
  get summary() { return db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN tier_status = 'tier0' THEN 1 ELSE 0 END) AS tier0_count,
      SUM(CASE WHEN tier_status = 'tier1' THEN 1 ELSE 0 END) AS tier1_count,
      SUM(CASE WHEN tier_status = 'tier2' THEN 1 ELSE 0 END) AS tier2_count,
      SUM(CASE WHEN tier_status = 'tier3' THEN 1 ELSE 0 END) AS tier3_count,
      SUM(CASE WHEN is_hof   = 1 THEN 1 ELSE 0 END) AS hof_count,
      SUM(CASE WHEN is_bap   = 1 THEN 1 ELSE 0 END) AS bap_count,
      SUM(CASE WHEN is_board = 1 THEN 1 ELSE 0 END) AS board_count,
      SUM(CASE WHEN is_active_player = 1 THEN 1 ELSE 0 END) AS active_player_count
    FROM official_ifpa_roster_current
  `); },

  // "Total Registered Accounts" comparison count for the dashboard. Includes
  // Tier 0 members without current Active Player status, which are excluded
  // from the roster view itself. Excludes purged accounts and registrants still
  // onboarding, because a count shown to anyone counts members only, and
  // deceased members, members under a board suspension, members the board
  // expelled whose account is not deleted yet and the system account, because
  // none of them can be on the roster this figure is compared with.
  get totalRegisteredAccounts() { return db.prepare(`
    SELECT COUNT(*) AS n
    FROM members_onboarded AS m
    WHERE m.personal_data_purged_at IS NULL
      AND m.is_deceased = 0
      AND m.restricted_until IS NULL
      AND m.is_system = 0
      AND NOT EXISTS (
        SELECT 1 FROM membership_discipline_decisions AS d
        WHERE d.member_id = m.id AND d.outcome = 'expelled'
      )
  `); },
};

export const clubCleanupResolutions = {
  get upsert() { return db.prepare(`
    INSERT INTO club_cleanup_resolutions
      (id, created_at, created_by, club_id, predicate_name, resolution,
       parked_by_member_id, reason_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(club_id, predicate_name)
    DO UPDATE SET resolution = excluded.resolution,
                  parked_by_member_id = excluded.parked_by_member_id,
                  reason_text = excluded.reason_text,
                  created_at = excluded.created_at,
                  created_by = excluded.created_by
  `); },

  get findByClubAndPredicate() { return db.prepare(`
    SELECT id, resolution
    FROM club_cleanup_resolutions
    WHERE club_id = ? AND predicate_name = ?
  `); },

  // Every resolution row, parked ones included: the service decides what a row
  // means. A parked row keeps the item out of the working queue and into the
  // parked listing, and created_at is what lets it come back on its own, since
  // the service compares the park's moment against the newest evidence for that
  // club. The reason and the parker's name ride along so the parked listing can
  // say who parked it and why; before this they were written and never read.
  get listAll() { return db.prepare(`
    SELECT r.club_id, r.predicate_name, r.resolution,
           r.created_at, r.reason_text,
           m.display_name AS parked_by_name
    FROM club_cleanup_resolutions AS r
    LEFT JOIN members AS m ON m.id = r.parked_by_member_id
  `); },
};

export const candidateCleanupResolutions = {
  get upsert() { return db.prepare(`
    INSERT INTO candidate_cleanup_resolutions
      (id, created_at, created_by, candidate_id, predicate_name, resolution,
       parked_by_member_id, reason_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(candidate_id, predicate_name)
    DO UPDATE SET resolution = excluded.resolution,
                  parked_by_member_id = excluded.parked_by_member_id,
                  reason_text = excluded.reason_text,
                  created_at = excluded.created_at,
                  created_by = excluded.created_by
  `); },

  // All candidate resolution rows, parked ones included: the service decides
  // what a row means. The admin display-name join is what lets a parked
  // candidate say who parked it.
  get listAll() { return db.prepare(`
    SELECT ccr.candidate_id, ccr.predicate_name, ccr.resolution,
           ccr.created_at, ccr.reason_text,
           m.display_name AS parked_by_name
    FROM candidate_cleanup_resolutions AS ccr
    LEFT JOIN members AS m ON m.id = ccr.parked_by_member_id
  `); },
};

// Combining two records of one club: everything that points at the extra record
// is repointed at the kept one, in one transaction the service owns. A row the
// kept club already has an equal of stays behind on the extra club, because one
// person holds one place in a club. The Active Player ledger is append-only, so
// it goes on naming the club that earned each entry.
export const clubCombine = {
  // The places held in the extra club, with whether their holders are already in
  // the kept one. is_current_person is 0 for somebody who has died or deleted
  // their account: their row moves with the rest, and nobody is counted or told.
  // Params: keptClubId, extraClubId.
  get listCurrentMembers() { return db.prepare(`
    SELECT mca.member_id, mca.is_primary, m.display_name,
           EXISTS (SELECT 1 FROM members_onboarded AS om
                    WHERE om.id = m.id AND om.is_deceased = 0) AS is_current_person,
           kept.id         AS kept_affiliation_id,
           kept.is_current AS kept_is_current
      FROM member_club_affiliations AS mca
      INNER JOIN members AS m ON m.id = mca.member_id
      LEFT JOIN member_club_affiliations AS kept
        ON kept.member_id = mca.member_id AND kept.club_id = ?
     WHERE mca.club_id = ? AND mca.is_current = 1
     ORDER BY mca.id
  `); },

  // Params: keptClubId, now, actor, extraClubId, keptClubId.
  get moveAffiliations() { return db.prepare(`
    UPDATE member_club_affiliations
       SET club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE club_id = ?
       AND member_id NOT IN (SELECT member_id FROM member_club_affiliations WHERE club_id = ?)
  `); },

  // Longest-serving first, which decides who keeps a place under the limit.
  get listLeaders() { return db.prepare(`
    SELECT cl.id, cl.member_id,
           EXISTS (SELECT 1 FROM club_leaders_current AS lc WHERE lc.id = cl.id) AS is_current_person
      FROM club_leaders AS cl
     WHERE cl.club_id = ?
     ORDER BY cl.added_at, cl.id
  `); },

  get moveLeader() { return db.prepare(`
    UPDATE club_leaders
       SET club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // What hangs off a record about to be combined away, read first so the audit
  // entry can name it.
  get listHostedEventIds() { return db.prepare(
    'SELECT id FROM events WHERE host_club_id = ? ORDER BY id',
  ); },
  get listRecordEventIds() { return db.prepare(
    'SELECT id FROM events WHERE host_legacy_club_candidate_id = ? ORDER BY id',
  ); },
  get listOldRecordIds() { return db.prepare(
    'SELECT id FROM legacy_club_candidates WHERE mapped_club_id = ? ORDER BY id',
  ); },
  get listRecordRoster() { return db.prepare(`
    SELECT id, resolution_status AS status
      FROM legacy_person_club_affiliations
     WHERE legacy_club_candidate_id = ?
     ORDER BY id
  `); },
  // The old leaders a club's record still offers the role to, read after the ones
  // the kept club lacked have moved, so these are the ones about to be closed.
  get listProvisionalOldLeaders() { return db.prepare(`
    SELECT id FROM club_bootstrap_leaders WHERE club_id = ? AND status = 'provisional' ORDER BY id
  `); },

  get moveHostedEvents() { return db.prepare(`
    UPDATE events
       SET host_club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE host_club_id = ?
  `); },

  get moveActivityAnswers() { return db.prepare(`
    UPDATE club_viability_signals SET club_id = ? WHERE club_id = ? RETURNING id
  `); },

  get moveNotes() { return db.prepare(`
    UPDATE club_insight_notes SET club_id = ? WHERE club_id = ? RETURNING id
  `); },

  get moveOldRecords() { return db.prepare(`
    UPDATE legacy_club_candidates
       SET mapped_club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE mapped_club_id = ?
  `); },

  get moveRosterRows() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolved_club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE resolved_club_id = ?
    RETURNING id
  `); },

  // Params: keptClubId, now, actor, extraClubId, keptClubId.
  get moveOldLeaders() { return db.prepare(`
    UPDATE club_bootstrap_leaders
       SET club_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE club_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM club_bootstrap_leaders AS kept
          WHERE kept.club_id = ?
            AND kept.legacy_member_id = club_bootstrap_leaders.legacy_member_id
            AND kept.role = club_bootstrap_leaders.role
       )
    RETURNING id
  `); },

  // An item or gallery carrying both hashtags keeps the one it already has, so
  // the rest can move without colliding. Params: extraTagId, keptTagId.
  get dropMediaTagsAlreadyHeld() { return db.prepare(`
    DELETE FROM media_tags
     WHERE tag_id = ? AND media_id IN (SELECT media_id FROM media_tags WHERE tag_id = ?)
  `); },

  get dropGalleryCriteriaAlreadyHeld() { return db.prepare(`
    DELETE FROM member_gallery_tags
     WHERE tag_id = ? AND gallery_id IN (SELECT gallery_id FROM member_gallery_tags WHERE tag_id = ?)
  `); },

  get dropGalleryExcludesAlreadyHeld() { return db.prepare(`
    DELETE FROM member_gallery_exclude_tags
     WHERE tag_id = ? AND gallery_id IN (SELECT gallery_id FROM member_gallery_exclude_tags WHERE tag_id = ?)
  `); },

  // A gallery showing one club without the other would now both include and
  // exclude the one hashtag, and show nothing. Params: keptTagId, keptTagId.
  get dropContradictingExcludes() { return db.prepare(`
    DELETE FROM member_gallery_exclude_tags
     WHERE tag_id = ? AND gallery_id IN (SELECT gallery_id FROM member_gallery_tags WHERE tag_id = ?)
  `); },

  // One tag's counts, read the way the daily rebuild reads every tag's.
  get readTagUse() { return db.prepare(`
    SELECT COUNT(*) AS usage_count,
           COUNT(DISTINCT mi.uploader_member_id) AS distinct_member_count,
           MAX(mi.uploaded_at) AS last_used_at
      FROM media_tags AS mt
      INNER JOIN media_items AS mi ON mi.id = mt.media_id
     WHERE mt.tag_id = ? AND mi.moderation_status = 'active' AND mi.is_avatar = 0
  `); },

  // Two old records, neither listed yet. A person on both who already said yes
  // on the extra one keeps that answer on the kept one, even where they turned the
  // kept one down or called it a former club: the yes was to the same club under
  // its other record, and closing it unheard would lose a member the club has.
  // Params: now, actor, keptRecordId, extraRecordId.
  get carryAwaitingAnswers() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'needs_review',
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE legacy_club_candidate_id = ?
       AND resolution_status IN ('pending', 'rejected', 'former_only')
       AND EXISTS (
         SELECT 1 FROM legacy_person_club_affiliations AS extra
          WHERE extra.legacy_club_candidate_id = ?
            AND extra.resolution_status = 'needs_review'
            AND (extra.legacy_member_id = legacy_person_club_affiliations.legacy_member_id
              OR extra.historical_person_id = legacy_person_club_affiliations.historical_person_id)
       )
  `); },

  // A person on both is asked about the club once, so their second open row is
  // closed. Params: now, actor, extraRecordId, keptRecordId.
  get closeRepeatedRosterRows() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET resolution_status = 'superseded',
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE legacy_club_candidate_id = ?
       AND resolution_status IN ('pending', 'needs_review')
       AND EXISTS (
         SELECT 1 FROM legacy_person_club_affiliations AS kept
          WHERE kept.legacy_club_candidate_id = ?
            AND (kept.legacy_member_id = legacy_person_club_affiliations.legacy_member_id
              OR kept.historical_person_id = legacy_person_club_affiliations.historical_person_id)
       )
  `); },

  // Somebody the kept record already names stays behind on the extra one, where
  // an answer they gave remains as history.
  // Params: keptRecordId, now, actor, extraRecordId, keptRecordId.
  get moveRecordRoster() { return db.prepare(`
    UPDATE legacy_person_club_affiliations
       SET legacy_club_candidate_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE legacy_club_candidate_id = ?
       AND resolution_status != 'superseded'
       AND NOT EXISTS (
         SELECT 1 FROM legacy_person_club_affiliations AS kept
          WHERE kept.legacy_club_candidate_id = ?
            AND (kept.legacy_member_id = legacy_person_club_affiliations.legacy_member_id
              OR kept.historical_person_id = legacy_person_club_affiliations.historical_person_id)
       )
  `); },

  get moveRecordAnswers() { return db.prepare(`
    UPDATE club_viability_signals SET source_entity_id = ?
     WHERE club_id IS NULL AND source_entity_type = 'legacy_club_candidate' AND source_entity_id = ?
    RETURNING id
  `); },

  get moveRecordNotes() { return db.prepare(`
    UPDATE club_insight_notes SET source_entity_id = ?
     WHERE club_id IS NULL AND source_entity_type = 'legacy_club_candidate' AND source_entity_id = ?
    RETURNING id
  `); },

  get moveRecordEvents() { return db.prepare(`
    UPDATE events
       SET host_legacy_club_candidate_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE host_legacy_club_candidate_id = ?
  `); },

  // When a record, listed or old, arrived here. Params: id, id.
  get readArrival() { return db.prepare(`
    SELECT created_at FROM clubs WHERE id = ?
    UNION ALL
    SELECT created_at FROM legacy_club_candidates WHERE id = ?
  `); },

  // Members who said at sign-up that an old record is this listed club. The old
  // record keeps their answer until an administrator settles the pair.
  get countSameClubAnswers() { return db.prepare(`
    SELECT COUNT(*) AS n
      FROM legacy_person_club_affiliations
     WHERE legacy_club_candidate_id = ? AND resolved_club_id = ?
  `); },

  // What an administrator compares an old record by: how many people it lists,
  // how many events it hosted, and the newest year anything in it is dated.
  get readOldRecordFacts() { return db.prepare(`
    SELECT (SELECT COUNT(*) FROM legacy_person_club_affiliations AS lpca
             WHERE lpca.legacy_club_candidate_id = lcc.id
               AND lpca.resolution_status IN ('pending', 'needs_review')) AS people,
           (SELECT COUNT(*) FROM events AS e
             WHERE e.host_legacy_club_candidate_id = lcc.id) AS events,
           MAX(COALESCE(lcc.last_hosted_year, 0),
               COALESCE(lcc.max_affiliated_member_last_year, 0),
               COALESCE(lcc.contact_member_last_year, 0),
               COALESCE(lcc.last_updated_year, 0),
               COALESCE(lcc.created_year, 0)) AS last_year
      FROM legacy_club_candidates AS lcc
     WHERE lcc.id = ?
  `); },
};

export const clubCleanupClaims = {
  // A re-claim (same item, any admin) refreshes the marker rather than
  // failing: the newest claimant is the one other admins should see.
  get upsertClaim() { return db.prepare(`
    INSERT INTO club_cleanup_claims
      (id, created_at, created_by, item_type, item_id, claimed_by_member_id, claimed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_type, item_id)
    DO UPDATE SET claimed_by_member_id = excluded.claimed_by_member_id,
                  claimed_at = excluded.claimed_at
  `); },

  get releaseClaim() { return db.prepare(`
    DELETE FROM club_cleanup_claims
    WHERE item_type = ? AND item_id = ?
  `); },

  // Active = claimed within the caller-supplied cutoff (30 minutes before
  // now); older markers are stale and simply stop rendering. Stale rows are
  // overwritten by the next claim, so no sweeper is needed.
  get listActiveClaims() { return db.prepare(`
    SELECT c.item_type, c.item_id, c.claimed_at,
           m.display_name AS claimed_by_name
    FROM club_cleanup_claims AS c
    INNER JOIN members AS m ON m.id = c.claimed_by_member_id
    WHERE c.claimed_at > ?
  `); },
};

export const clubCleanupPredicates = {
  get leaderlessActiveClubs() { return db.prepare(`
    SELECT c.id AS club_id, c.name AS club_name,
           c.city, c.region, c.country, c.status,
           c.updated_at AS last_updated
    FROM clubs AS c
    WHERE c.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM club_leaders_current AS cl WHERE cl.club_id = c.id
      )
  `); },

  // Every active club with a current co-leader, with the latest moment the
  // site saw a sign of life from it: an event it hosts (posted here, or begun;
  // one carried over from the old site by the load counts only once begun), a
  // member joining (a return to a club left earlier keeps its first affiliation
  // row, so its date is the join's audit row), a co-leader added, a member's own
  // act on the club record (an edit, a reactivation; leaving and making it inactive are not life), an
  // "active" activity signal, or a current co-leader signing in. The club's
  // own creation is the floor. A club with no co-leader is the leaderless item's.
  get quietClubCandidates() { return db.prepare(`
    SELECT c.id AS club_id, c.name AS club_name,
           c.city, c.region, c.country, c.status,
           MAX(
             c.created_at,
             -- Multi-argument MAX is NULL when any argument is, so each part
             -- is defaulted before they are compared.
             COALESCE((SELECT MAX(COALESCE(MAX(CASE WHEN e.created_by != 'seed_loader' THEN e.created_at END), ''),
                                  COALESCE(MAX(CASE WHEN e.start_date <= strftime('%Y-%m-%d','now')
                                                    THEN e.start_date END), ''))
                         FROM events AS e WHERE e.host_club_id = c.id), ''),
             COALESCE((SELECT MAX(mca.created_at) FROM member_club_affiliations AS mca
                        WHERE mca.club_id = c.id), ''),
             COALESCE((SELECT MAX(ae.occurred_at) FROM member_club_affiliations AS mca
                        INNER JOIN audit_entries AS ae
                           ON ae.entity_type = 'member_club_affiliation' AND ae.entity_id = mca.id
                          AND ae.action_type = 'club.member_joined'
                        WHERE mca.club_id = c.id), ''),
             COALESCE((SELECT MAX(cl.created_at) FROM club_leaders AS cl
                        WHERE cl.club_id = c.id), ''),
             COALESCE((SELECT MAX(ae.occurred_at) FROM audit_entries AS ae
                        WHERE ae.entity_type = 'club' AND ae.entity_id = c.id
                          AND ae.actor_type = 'member'
                          AND ae.action_type NOT IN ('club.member_left', 'club.marked_inactive')), ''),
             COALESCE((SELECT MAX(s.created_at) FROM club_viability_signals AS s
                        WHERE s.club_id = c.id AND s.activity_signal = 'active'), ''),
             COALESCE((SELECT MAX(m.last_login_at) FROM club_leaders_current AS cl
                        INNER JOIN members AS m ON m.id = cl.member_id
                        WHERE cl.club_id = c.id), '')
           ) AS latest_sign_at
    FROM clubs AS c
    WHERE c.status = 'active'
      AND EXISTS (SELECT 1 FROM club_leaders_current AS cl WHERE cl.club_id = c.id)
  `); },
};

// One row per live club carrying every piece of evidence a viability verdict
// weighs, so the verdict is one read rather than a query per club per signal.
//
// Two families sit side by side here. Member signals and insight notes are what
// the crowd tells us, counted one signal per member with the latest signal
// winning. The rest is operational: what the club has actually done, drawn
// from live rows (current members, co-leaders, events it hosted, results those
// events produced, a verified website, a real description) and from the
// mirror-derived evidence the import pipeline computed. That second family
// matters because roughly a third of clubs can never receive a member signal at
// all, and until now none of it was read by anything.
//
// newest_evidence_at is what lets a parked item return without a timer: it is
// the most recent moment any member said anything about this club, so the
// service can compare it against when the club was parked.
// Both parameters are the same club id, or both null for the whole set. One
// club's verdict is asked for on its own often enough that scanning every club
// to find it is the wrong shape, and the alternative, a second copy of this
// whole query, would drift from it.
export const clubEvidence = {
  get listByClub() { return db.prepare(`
    SELECT
      c.id     AS club_id,
      c.name   AS club_name,
      c.city, c.region, c.country, c.status,
      c.updated_at AS club_updated_at,
      c.description IS NOT NULL AND length(trim(c.description)) > 0 AS has_description,
      c.external_url IS NOT NULL                                   AS has_external_url,
      c.external_url_validated_at IS NOT NULL                      AS url_verified,
      c.external_url_quarantine_reason IS NOT NULL                 AS url_quarantined,

      -- Leadership that can still act. A leader who has died or deleted their
      -- account is not evidence the club is alive, which is what this count
      -- feeds; the raw table would keep such a club out of every demotion
      -- verdict indefinitely.
      (SELECT COUNT(*) FROM club_leaders_current AS cl WHERE cl.club_id = c.id) AS leader_count,
      ${currentMemberCountSql('c.id')}                                  AS current_member_count,
      (SELECT COUNT(*) FROM events AS e WHERE e.host_club_id = c.id)    AS hosted_event_count,
      (SELECT COUNT(*) FROM event_result_entries AS ere
         INNER JOIN events AS e2 ON e2.id = ere.event_id
         WHERE e2.host_club_id = c.id)                                  AS result_entry_count,
      (SELECT COUNT(*) FROM legacy_person_club_affiliations AS lpca
         INNER JOIN legacy_club_candidates AS lcc2
                 ON lcc2.id = lpca.legacy_club_candidate_id
         WHERE lcc2.mapped_club_id = c.id
           AND lpca.resolution_status = 'pending')                      AS pending_residue_count,
      (SELECT COUNT(*) FROM club_insight_notes AS cin
         WHERE cin.club_id = c.id AND cin.note_text IS NOT NULL)        AS insight_note_count,

      -- A club can carry more than one legacy record, because the dump holds
      -- junk and half-empty records that resolve onto a real club alongside its
      -- good one. A junk record says nothing about the club it landed on, so
      -- the legacy facts are aggregated across every record that resolved here
      -- and the classification is exposed as one flag per kind rather than as a
      -- single value. Reading whichever record the query happened to meet first
      -- would let a throwaway row speak for a real club.
      COUNT(lcc.id)                                                    AS candidate_row_count,
      MAX(lcc.admin_promoted_at IS NOT NULL)                           AS any_admin_promoted,
      MAX(lcc.classification = 'pre_populate')                         AS any_pre_populate,
      MAX(lcc.classification = 'onboarding_visible')                   AS any_onboarding_visible,
      MAX(COALESCE(lcc.ever_hosted, 0))                                AS ever_hosted,
      MAX(lcc.last_hosted_year)                                        AS last_hosted_year,
      MAX(lcc.max_affiliated_member_last_year)                         AS max_affiliated_member_last_year,
      MAX(lcc.unique_member_names)                                     AS unique_member_names,
      MAX(lcc.linkable_member_count)                                   AS linkable_member_count,

      (SELECT COUNT(*) FROM (
         SELECT s.member_id, s.activity_signal,
                ROW_NUMBER() OVER (
                  PARTITION BY s.member_id ORDER BY s.created_at DESC, s.id DESC
                ) AS rn
         FROM club_viability_signals AS s
         WHERE s.club_id = c.id
       ) WHERE rn = 1 AND activity_signal = 'active')                   AS active_votes,
      (SELECT COUNT(*) FROM (
         SELECT s.member_id, s.activity_signal,
                ROW_NUMBER() OVER (
                  PARTITION BY s.member_id ORDER BY s.created_at DESC, s.id DESC
                ) AS rn
         FROM club_viability_signals AS s
         WHERE s.club_id = c.id
       ) WHERE rn = 1 AND activity_signal = 'not_active')               AS inactive_votes,

      (SELECT MAX(t.at) FROM (
         SELECT MAX(s.created_at) AS at FROM club_viability_signals AS s WHERE s.club_id = c.id
         UNION ALL
         SELECT MAX(n.created_at) AS at FROM club_insight_notes AS n
          WHERE n.club_id = c.id AND n.note_text IS NOT NULL
       ) AS t)                                                          AS newest_evidence_at

    FROM clubs AS c
    LEFT JOIN legacy_club_candidates AS lcc ON lcc.mapped_club_id = c.id
    WHERE c.status IN ('active', 'inactive')
      AND (? IS NULL OR c.id = ?)
    GROUP BY c.id
  `); },
};

// The candidate-side twin of clubEvidence's newest_evidence_at. An unpromoted
// candidate has no clubs row, so what a member said about it is keyed to the
// candidate itself rather than to a club. Only candidates something was said
// about appear here; an absent row means no evidence at all, which is the same
// answer as a null. A note whose text an account purge erased carries nothing a
// reviewer could act on, so it is not evidence and never returns a parked item
// to the working queue.
export const candidateEvidence = {
  get newestByCandidate() { return db.prepare(`
    SELECT source_entity_id AS candidate_id, MAX(at) AS newest_evidence_at
      FROM (
        SELECT s.source_entity_id, s.created_at AS at
          FROM club_viability_signals AS s
         WHERE s.source_entity_type = 'legacy_club_candidate'
           AND s.source_entity_id IS NOT NULL
        UNION ALL
        SELECT n.source_entity_id, n.created_at AS at
          FROM club_insight_notes AS n
         WHERE n.source_entity_type = 'legacy_club_candidate'
           AND n.source_entity_id IS NOT NULL
           AND n.note_text IS NOT NULL
      )
     GROUP BY source_entity_id
  `); },
};

// The administrator's view of who runs an event, and the writes that change it.
//
// An organizer row outlives the member the way a club leadership row does, so
// historical attribution survives; what decides whether an event has anyone
// running it now is whether any of its organizers is still a live, non-deceased
// member. Every read that means "who runs it now" therefore selects from
// event_organizers_current rather than trusting the presence of a row.
export const eventOrganizers = {
  get findEvent() { return db.prepare(`
    SELECT id, title, start_date, status FROM events WHERE id = ?
  `); },

  // The member an administrator chose to organize an event: a live,
  // onboarded account, by id, whether or not member search lists them.
  get findMember() { return db.prepare(`
    SELECT id, display_name, slug, city, region, country FROM members_onboarded
    WHERE id = ? AND is_deceased = 0
  `); },

  get listForEvent() { return db.prepare(`
    SELECT eo.member_id, eo.added_at, m.display_name, m.slug
    FROM event_organizers_current AS eo
    INNER JOIN members AS m ON m.id = eo.member_id
    WHERE eo.event_id = ?
    ORDER BY eo.added_at, eo.member_id
  `); },

  get findRow() { return db.prepare(`
    SELECT id FROM event_organizers WHERE event_id = ? AND member_id = ?
  `); },

  // Every event the member has an organizer row on, whatever their state; the
  // reversal of a deceased marking reads it to close the requests that marking
  // raised.
  get listEventIdsForMember() { return db.prepare(`
    SELECT event_id FROM event_organizers WHERE member_id = ? ORDER BY event_id
  `); },

  get insertRow() { return db.prepare(`
    INSERT INTO event_organizers (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, member_id, role, added_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `); },

  // Removing an organizer is a hard delete of the association row, which is the
  // treatment every association row in this schema gets; the audit row is what
  // records that it happened.
  get deleteRow() { return db.prepare(`
    DELETE FROM event_organizers WHERE event_id = ? AND member_id = ?
  `); },

  get countLiveForEvent() { return db.prepare(`
    SELECT COUNT(*) AS c FROM event_organizers_current WHERE event_id = ?
  `); },

  // Events an administrator has to find someone for: with no current organizer,
  // and either still to be run or once run by somebody. An event whose organizer
  // rows all point at deleted or deceased members lost its last one; so did one
  // whose last row an administrator removed, which its open queue item records.
  // A completed event that never had an organizer, as every imported one, has
  // nothing left to run and is left out.
  get listEventsNeedingOrganizer() { return db.prepare(`
    SELECT e.id, e.title, e.start_date, e.status
    FROM events AS e
    WHERE NOT EXISTS (
      SELECT 1 FROM event_organizers_current AS eo WHERE eo.event_id = e.id
    )
      AND (
        e.status <> 'completed'
        OR EXISTS (SELECT 1 FROM event_organizers AS past WHERE past.event_id = e.id)
        OR EXISTS (
          SELECT 1 FROM work_queue_items AS wq
          WHERE wq.task_type = 'needs_organizer' AND wq.entity_type = 'event'
            AND wq.entity_id = e.id AND wq.status = 'open'
        )
      )
    ORDER BY e.start_date DESC, e.id
  `); },

  // The event page's organizer list. The email and WhatsApp are selected for the
  // page to show signed-in members only, with the settings that decide when;
  // the service drops them for anyone else.
  get listForEventPage() { return db.prepare(`
    SELECT eo.member_id, m.display_name, m.slug, m.login_email,
           m.email_visibility, m.whatsapp, m.whatsapp_visible
    FROM event_organizers_current AS eo
    INNER JOIN members_active AS m ON m.id = eo.member_id
    WHERE eo.event_id = ?
    ORDER BY m.display_name COLLATE NOCASE, eo.member_id
  `); },

  // A member's organizing record, for an administrator reviewing a sanction
  // request: every other event they organize or organized, newest first,
  // drafts and canceled ones included, since how an organizer's past events
  // went is the evidence. Unpaginated; an organizer runs few events.
  get listHistoryForMember() { return db.prepare(`
    SELECT e.id, e.title, e.start_date, e.end_date, e.status, e.sanction_status
    FROM event_organizers AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    WHERE eo.member_id = ? AND e.id <> ?
    ORDER BY e.start_date DESC, e.id DESC
  `); },

  // The events a member organizes, for the My Events block on their own profile,
  // each with how many organizers it has. A completed or canceled event stays
  // listed, because its manage page is still its organizers' way in; those come
  // after the events still open, newest first.
  get listEventsForMember() { return db.prepare(`
    SELECT e.id, e.title, e.start_date, e.end_date, e.time_zone, e.status, e.registration_status,
           e.registration_deadline, t.tag_normalized,
           (SELECT COUNT(*) FROM event_organizers_current AS o WHERE o.event_id = e.id) AS organizer_count,
           ${REGISTRATION_OFFER_COLUMNS_SQL}
    FROM event_organizers_current AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE eo.member_id = ?
    ORDER BY e.status IN ('completed', 'canceled'),
             CASE WHEN e.status IN ('completed', 'canceled') THEN NULL ELSE e.start_date END,
             e.start_date DESC, e.id
  `); },

  // The last day of each event a member organizes that was not canceled and may
  // not have ended, given the current instant. A place behind UTC is still on the
  // day before, so the caller drops a row whose last day has ended where it is.
  // Parameters: the member's id, the current instant.
  get listLastDaysForMember() { return db.prepare(`
    SELECT e.end_date, e.time_zone
    FROM event_organizers_current AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    WHERE eo.member_id = ? AND e.status <> 'canceled' AND e.end_date >= date(?, '-1 day')
  `); },

  get isCurrentOrganizer() { return db.prepare(`
    SELECT 1 AS present FROM event_organizers_current WHERE event_id = ? AND member_id = ?
  `); },
};

// Writes and reads for an organizer creating and running their own event: the
// event row, its divisions, and the game list the division form offers.
export const eventWrites = {
  // Every column the organizer's own surfaces show, keyed by the event's stored
  // standard tag, whatever its status: an organizer manages a draft the public
  // page does not show.
  get findByStandardTag() { return db.prepare(`
    SELECT e.id, e.title, e.description, e.start_date, e.end_date,
           e.start_time, e.end_time, e.time_zone, e.city, e.region, e.country, e.registration_deadline,
           e.is_tshirt_size_collected, e.is_attendee_registration_open,
           e.status, e.registration_status, e.sanction_status, e.payment_enabled,
           e.currency, e.competitor_fee_cents, e.attendee_fee_cents,
           e.sanction_requested_by_member_id, e.sanction_decision_reason,
           e.sanction_justification, e.sanction_deviations, e.sanction_entry_fee_includes,
           e.sanction_event_frequency, e.sanction_years_held,
           e.sanction_expected_players, e.sanction_expected_spectators,
           e.sanction_permits, e.sanction_insurance,
           e.prize_money_total_cents, e.prize_money_currency,
           e.cancel_reason, e.reg_opened_at,
           t.tag_normalized
    FROM events AS e
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE t.tag_normalized = ?
      AND t.is_standard = 1
      AND t.standard_type = 'event'
  `); },

  // The same columns by the event's id, for the administrator's sanction
  // decision, which holds the queue item's entity id rather than the key.
  get findById() { return db.prepare(`
    SELECT e.id, e.title, e.description, e.start_date, e.end_date,
           e.start_time, e.end_time, e.time_zone, e.city, e.region, e.country, e.registration_deadline,
           e.is_tshirt_size_collected, e.is_attendee_registration_open,
           e.status, e.registration_status, e.sanction_status, e.payment_enabled,
           e.currency, e.competitor_fee_cents, e.attendee_fee_cents,
           e.sanction_requested_by_member_id, e.sanction_decision_reason,
           e.sanction_justification, e.sanction_deviations, e.sanction_entry_fee_includes,
           e.sanction_event_frequency, e.sanction_years_held,
           e.sanction_expected_players, e.sanction_expected_spectators,
           e.sanction_permits, e.sanction_insurance,
           e.prize_money_total_cents, e.prize_money_currency,
           e.cancel_reason, e.reg_opened_at,
           t.tag_normalized
    FROM events AS e
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE e.id = ?
  `); },

  // An organizer submits, or resubmits after a rejection, the sanction request:
  // the answers, who sent it, and the move to review. A resubmission clears the
  // earlier decision, which the audit log keeps.
  get submitSanctionRequest() { return db.prepare(`
    UPDATE events
       SET status = 'pending_approval', sanction_status = 'pending',
           sanction_requested_at = ?, sanction_requested_by_member_id = ?,
           sanction_justification = ?, sanction_deviations = ?, sanction_entry_fee_includes = ?,
           sanction_event_frequency = ?, sanction_years_held = ?,
           sanction_expected_players = ?, sanction_expected_spectators = ?,
           sanction_permits = ?, sanction_insurance = ?,
           prize_money_total_cents = ?, prize_money_currency = ?,
           sanction_decided_at = NULL, sanction_decided_by_member_id = NULL,
           sanction_decision_reason = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'draft' AND sanction_status IN ('none', 'rejected')
  `); },

  // An administrator approves a pending request, or records a Board-awarded
  // sanction on a draft that made none. Either way the event is sanctioned and
  // opens for registration, taking payment where it set a fee.
  get grantSanction() { return db.prepare(`
    UPDATE events
       SET sanction_status = 'approved', status = 'reg_open', reg_opened_at = ?,
           payment_enabled = ?,
           sanction_decided_at = ?, sanction_decided_by_member_id = ?, sanction_decision_reason = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
       AND ((status = 'pending_approval' AND sanction_status = 'pending')
         OR (status = 'draft' AND sanction_status IN ('none', 'rejected')))
  `); },

  // An administrator rejects a pending request: back to draft, with the reason
  // the organizers are sent.
  get rejectSanction() { return db.prepare(`
    UPDATE events
       SET sanction_status = 'rejected', status = 'draft',
           sanction_decided_at = ?, sanction_decided_by_member_id = ?, sanction_decision_reason = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'pending_approval' AND sanction_status = 'pending'
  `); },

  // Drafts an administrator can record a Board-awarded sanction on: every event
  // still a draft, which is only ever one created on the sanctioned path.
  get listSanctionAwardCandidates() { return db.prepare(`
    SELECT e.id, e.title, e.start_date, e.end_date, e.city, e.country, t.tag_normalized
    FROM events AS e
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE e.status = 'draft' AND e.sanction_status IN ('none', 'rejected')
    ORDER BY e.start_date, e.id
  `); },

  get insertEvent() { return db.prepare(`
    INSERT INTO events (
      id, created_at, created_by, updated_at, updated_by, version,
      title, description, start_date, end_date, start_time, end_time, time_zone,
      city, region, country,
      registration_deadline, is_tshirt_size_collected, is_attendee_registration_open,
      status, reg_opened_at, currency, competitor_fee_cents, attendee_fee_cents,
      hashtag_tag_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  get updateEventDetails() { return db.prepare(`
    UPDATE events
       SET title = ?, description = ?, start_date = ?, end_date = ?,
           start_time = ?, end_time = ?, time_zone = ?, city = ?, region = ?, country = ?, registration_deadline = ?,
           is_tshirt_size_collected = ?, is_attendee_registration_open = ?,
           competitor_fee_cents = ?, attendee_fee_cents = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // The event's cover photo pointer as stored, whether or not it is honoured.
  get findCoverMediaId() { return db.prepare(`
    SELECT cover_media_id FROM events WHERE id = ?
  `); },

  // Points the event at a cover photo, or clears it with NULL.
  get setCoverMedia() { return db.prepare(`
    UPDATE events
       SET cover_media_id = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // The organizer's switch that stops or resumes taking registrations without
  // moving the event's status.
  get setRegistrationStatus() { return db.prepare(`
    UPDATE events
       SET registration_status = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // The irreversible close of the registration window: the event moves on
  // from taking registrations, which the online-registration switch does not.
  // Open events whose last registration day (the deadline, or the start date when
  // none is set) is over somewhere in the world: a zone ahead of UTC can already
  // be on tomorrow's date, so the caller decides each by the event's own zone.
  // Unpaginated; ordered for a stable run record.
  get listMaybeDueToCloseRegistration() { return db.prepare(`
    SELECT id, registration_deadline, start_date, time_zone
      FROM events
     WHERE status = 'reg_open'
       AND COALESCE(registration_deadline, start_date) < date(?, '+1 day')
     ORDER BY id
  `); },
  get closeRegistration() { return db.prepare(`
    UPDATE events
       SET status = 'closed', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'reg_open'
  `); },

  // Cancellation, by an organizer or an administrator, with the reason every
  // registrant is sent. Params: (canceledAt, reason, actorId, now, actorId, id).
  get cancelEvent() { return db.prepare(`
    UPDATE events
       SET status = 'canceled', canceled_at = ?, cancel_reason = ?, canceled_by_member_id = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status IN ('draft', 'pending_approval', 'reg_open', 'closed')
  `); },

  // What stands between an event and its deletion: any registration it ever
  // took, any result it carries, any attendance it granted, any email sent to
  // its participants, and any announcement written as its after-event summary,
  // whatever became of it. Params: the event id, six times.
  get deletionBlockers() { return db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM registrations WHERE event_id = ?) AS registrations,
      (SELECT COUNT(*) FROM event_results_uploads WHERE event_id = ?)
        + (SELECT COUNT(*) FROM event_result_entries WHERE event_id = ?) AS results,
      (SELECT COUNT(*) FROM active_player_grants WHERE related_event_id = ?) AS attendance_grants,
      (SELECT COUNT(*) FROM email_archives WHERE event_id = ?) AS participant_emails,
      (SELECT COUNT(*) FROM member_announcements WHERE summary_event_id = ?) AS summaries
  `); },

  // The three deletes of an event with none of the blockers above: its
  // divisions and its organizer rows, then the event itself. The event's
  // hashtag stays reserved, as every standard tag does.
  get deleteDivisionsForEvent() { return db.prepare(`
    DELETE FROM event_disciplines WHERE event_id = ?
  `); },
  get deleteOrganizersForEvent() { return db.prepare(`
    DELETE FROM event_organizers WHERE event_id = ?
  `); },
  get deleteEvent() { return db.prepare(`
    DELETE FROM events WHERE id = ? AND status NOT IN ('pending_approval', 'completed')
  `); },

  // The first committed results upload completes the event. Params:
  // (now, actorId, id).
  get completeOnResults() { return db.prepare(`
    UPDATE events
       SET status = 'completed', updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status IN ('reg_open', 'closed')
  `); },

  // A member's own deletion of the event a hashtag named, so a repeated delete
  // can recognise its own act once the event row is gone. Params: (actorId, tag).
  get findOwnDeletionByTag() { return db.prepare(`
    SELECT id FROM audit_entries
    WHERE action_type = 'event.deleted' AND entity_type = 'event' AND actor_member_id = ?
      AND json_extract(metadata_json, '$.tag_normalized') = ?
    LIMIT 1
  `); },

  // An administrator's correction of the event's fields, its fees and its
  // sanction state together. Params: (title, description, startDate, endDate,
  // startTime, endTime, timeZone, city, region, country, deadline, tshirt, attendee, competitorFee,
  // attendeeFee, sanctionStatus, paymentEnabled, now, actorId, id).
  get correctEvent() { return db.prepare(`
    UPDATE events
       SET title = ?, description = ?, start_date = ?, end_date = ?,
           start_time = ?, end_time = ?, time_zone = ?, city = ?, region = ?, country = ?, registration_deadline = ?,
           is_tshirt_size_collected = ?, is_attendee_registration_open = ?,
           competitor_fee_cents = ?, attendee_fee_cents = ?,
           sanction_status = ?, payment_enabled = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // The club an event names as its host, and the old club record an imported
  // event names while that record is not a listed club.
  get findHost() { return db.prepare(`
    SELECT e.host_club_id, hc.name AS host_club_name,
           e.host_legacy_club_candidate_id, lc.display_name AS old_record_name
    FROM events AS e
    LEFT JOIN clubs AS hc ON hc.id = e.host_club_id
    LEFT JOIN legacy_club_candidates AS lc ON lc.id = e.host_legacy_club_candidate_id
    WHERE e.id = ?
  `); },

  // The clubs an administrator can name as an event's host: every club still
  // open, and the event's own host whatever has become of it.
  // Params: (storedHostClubId).
  get listHostClubs() { return db.prepare(`
    SELECT id, name, city, country, status
    FROM clubs_all
    WHERE id IN (SELECT id FROM clubs_open) OR id = ?
    ORDER BY name COLLATE NOCASE, id
  `); },

  // An event names a club or an old club record, never both.
  // Params: (hostClubId, now, actorId, eventId).
  get setHostClub() { return db.prepare(`
    UPDATE events
       SET host_club_id = ?, host_legacy_club_candidate_id = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // Events an administrator can open for correction, any status, newest first,
  // titles found only by converting last.
  // Params: (titleAsTyped, hashtagLikePattern, exactId, limit).
  get searchForAdmin() { return db.prepare(`
    SELECT e.id, e.title, e.start_date, e.end_date, e.city, e.country, e.status, t.tag_normalized,
           name_match(e.title, ?) AS match_rank
    FROM events AS e
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE match_rank > 0 OR t.tag_normalized LIKE ? ESCAPE '\\' OR e.id = ?
    ORDER BY match_rank = 1, e.start_date DESC, e.id DESC
    LIMIT ?
  `); },

  get listGames() { return db.prepare(`
    SELECT id, discipline_category, name, sort_order,
           allows_singles, allows_doubles, allows_open, allows_women, allows_mixed,
           allows_novice, allows_intermediate, allows_open_class, allows_masters
    FROM discipline_games
    ORDER BY discipline_category, sort_order, name
  `); },

  get findGame() { return db.prepare(`
    SELECT id, discipline_category, name,
           allows_singles, allows_doubles, allows_open, allows_women, allows_mixed,
           allows_novice, allows_intermediate, allows_open_class, allows_masters
    FROM discipline_games
    WHERE id = ?
  `); },

  get listDivisions() { return db.prepare(`
    SELECT ed.id, ed.name, ed.discipline_category, ed.game_id, ed.custom_game_name,
           ed.team_type, ed.gender_eligibility, ed.division_class, ed.offers_prize_money,
           ed.sort_order,
           (SELECT COUNT(*) FROM registration_discipline_selections AS rds
              INNER JOIN registrations AS r ON r.id = rds.registration_id
             WHERE rds.discipline_id = ed.id AND r.status = 'confirmed') AS confirmed_count
    FROM event_disciplines AS ed
    WHERE ed.event_id = ?
    ORDER BY ed.sort_order, ed.name COLLATE NOCASE, ed.id
  `); },

  get nextDivisionSortOrder() { return db.prepare(`
    SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM event_disciplines WHERE event_id = ?
  `); },

  get insertDivision() { return db.prepare(`
    INSERT INTO event_disciplines (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, name, discipline_category, game_id, custom_game_name,
      team_type, gender_eligibility, division_class, offers_prize_money, sort_order
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  get updateDivision() { return db.prepare(`
    UPDATE event_disciplines
       SET name = ?, team_type = ?, gender_eligibility = ?, division_class = ?,
           offers_prize_money = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND event_id = ?
  `); },

  get countDivisionResults() { return db.prepare(`
    SELECT COUNT(*) AS n FROM event_result_entries WHERE discipline_id = ?
  `); },

  // Divisions are removed outright: the service refuses once a confirmed
  // registration has entered one, and first deletes any unconfirmed entries.
  get deleteDivision() { return db.prepare(`
    DELETE FROM event_disciplines WHERE id = ? AND event_id = ?
  `); },
};

// A member's own registration for an event, the entries it makes, and the
// event page's reads of who is registered. One row per member per event: a
// member who withdraws and registers again reuses their row.
export const eventRegistrations = {
  // The member's own upcoming events: confirmed registrations on public events
  // that have not yet ended. Unpaginated, so no id tiebreaker is needed.
  get listUpcomingConfirmedForMember() { return db.prepare(`
    SELECT e.title, e.description, e.start_date, e.end_date, e.city, e.region, e.country,
           c.name AS host_club, e.status, e.registration_status, e.registration_deadline, e.time_zone,
           t.tag_normalized, t.tag_display,${REGISTRATION_OFFER_COLUMNS_SQL}
    FROM registrations AS r
    INNER JOIN events AS e ON e.id = r.event_id
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    LEFT JOIN clubs AS c ON c.id = e.host_club_id
    WHERE r.member_id = ?
      AND r.status = 'confirmed'
      AND e.status IN (${PUBLIC_UPCOMING_VISIBLE_STATUS_SQL})
      AND e.end_date >= date(?)
    ORDER BY e.start_date ASC, e.end_date ASC, e.title COLLATE NOCASE ASC
  `); },
  get findForMember() { return db.prepare(`
    SELECT r.id, r.status, r.registration_type, r.tshirt_size, r.registered_at, r.canceled_at,
           r.cancel_reason, r.payment_id, r.paid_at_event_at,
           p.status AS payment_status
    FROM registrations AS r
    LEFT JOIN payments AS p ON p.id = r.payment_id
    WHERE r.event_id = ? AND r.member_id = ?
  `); },

  // The member's registration fees at an event that settled or may still
  // settle, newest first, each with the type it is for: what the payment
  // recorded at checkout, or, where it recorded nothing, what the registration
  // linking it says. The registration links one payment at a time, so this is
  // where an earlier one is found. Params: (memberId, eventId).
  get listFeesForMember() { return db.prepare(`
    SELECT p.id, p.status,
           COALESCE(json_extract(p.metadata_json, '$.registration_type'), r.registration_type) AS registration_type
    FROM payments AS p
    LEFT JOIN registrations AS r ON r.payment_id = p.id
    WHERE p.member_id = ? AND p.payment_type = 'event_registration'
      AND p.status IN ('succeeded', 'pending')
      AND COALESCE(json_extract(p.metadata_json, '$.event_id'), r.event_id) = ?
    ORDER BY p.created_at DESC, p.id DESC
  `); },

  // A row when anyone has paid to enter the event, online or to an organizer,
  // or has a payment that may still settle. A payment names its event as
  // above. Params: (eventId, eventId).
  get isAnyFeePaidOrPending() { return db.prepare(`
    SELECT 1
    FROM payments AS p
    LEFT JOIN registrations AS r ON r.payment_id = p.id
    WHERE p.payment_type = 'event_registration'
      AND p.status IN ('succeeded', 'pending')
      AND COALESCE(json_extract(p.metadata_json, '$.event_id'), r.event_id) = ?
    UNION ALL
    SELECT 1
    FROM registrations
    WHERE event_id = ? AND status != 'canceled' AND paid_at_event_at IS NOT NULL
    LIMIT 1
  `); },

  // The registration a payment pays for, with what its confirmation email names.
  get findByPayment() { return db.prepare(`
    SELECT r.id, r.event_id, r.member_id, r.status, r.registration_type, r.tshirt_size,
           e.title AS event_title, e.status AS event_status, e.start_date, e.end_date,
           e.start_time, e.end_time, e.time_zone
    FROM registrations AS r
    INNER JOIN events AS e ON e.id = r.event_id
    WHERE r.payment_id = ?
  `); },

  get insertWithPayment() { return db.prepare(`
    INSERT INTO registrations (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, member_id, registered_at, registration_type, status, tshirt_size, payment_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'pending', ?, ?)
  `); },

  // Registering again with a new checkout: the row now waits on the new
  // payment. A fee is charged only where none was paid for this type, so any
  // paid-at-the-event mark the row holds was for the other type and goes with it.
  get reactivateWithPayment() { return db.prepare(`
    UPDATE registrations
       SET registration_type = ?, status = 'pending', tshirt_size = ?, registered_at = ?,
           payment_id = ?, cancel_reason = NULL, canceled_at = NULL,
           paid_at_event_at = NULL, paid_at_event_marked_by_member_id = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'canceled'
  `); },

  // Settlement moves only a registration still waiting on its payment, so a
  // member's withdrawal during checkout stands.
  get confirmByPayment() { return db.prepare(`
    UPDATE registrations
       SET status = 'confirmed', updated_at = ?, updated_by = ?, version = version + 1
     WHERE payment_id = ? AND status = 'pending'
  `); },

  get cancelPendingByPayment() { return db.prepare(`
    UPDATE registrations
       SET status = 'canceled', cancel_reason = ?, canceled_at = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE payment_id = ? AND status = 'pending'
  `); },

  // A registrant by id, with the gender a division's eligibility is checked
  // against.
  get findMemberById() { return db.prepare(`
    SELECT id, display_name, slug, gender, city, region, country
    FROM members_onboarded
    WHERE id = ? AND is_deceased = 0
  `); },

  // The member an existing registration belongs to, whatever has become of
  // their account since: an administrator corrects the entry of a competitor
  // who has died or left.
  get findRegistrantById() { return db.prepare(`
    SELECT id, display_name, slug, gender, city, region, country
    FROM members_all
    WHERE id = ?
  `); },

  // A member chosen from the member search, as a doubles partner or a
  // co-organizer, by id: only a member the search can offer is taken.
  get findSearchableMemberById() { return db.prepare(`
    SELECT id, display_name, slug, gender, city, region, country
    FROM members_searchable
    WHERE id = ?
  `); },

  get insert() { return db.prepare(`
    INSERT INTO registrations (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, member_id, registered_at, registration_type, status, tshirt_size
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `); },

  // Registering again after a withdrawal, with no new checkout. The caller
  // names the payment that counts for the type now registered, or null; any
  // other payment stays on record without the registration, so it is never read
  // as this one's fee. A paid-at-the-event mark is kept only for the type it
  // was paid for. Inside SET, a column on the right-hand side is the row's old
  // value. Params: (type, status, tshirtSize, registeredAt, paymentId, now,
  // actorId, id).
  get reactivate() { return db.prepare(`
    WITH asked(type) AS (SELECT ?)
    UPDATE registrations
       SET registration_type = (SELECT type FROM asked),
           status = ?, tshirt_size = ?, registered_at = ?,
           payment_id = ?,
           paid_at_event_at = CASE
             WHEN registration_type = (SELECT type FROM asked) THEN paid_at_event_at END,
           paid_at_event_marked_by_member_id = CASE
             WHEN registration_type = (SELECT type FROM asked) THEN paid_at_event_marked_by_member_id END,
           cancel_reason = NULL, canceled_at = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status = 'canceled'
  `); },

  // A member's own withdrawal, or an organizer's or administrator's
  // cancellation: the actor rides in updated_by and the reason in cancel_reason.
  // Params: (reason, canceledAt, now, actorId, id).
  get cancel() { return db.prepare(`
    UPDATE registrations
       SET status = 'canceled', cancel_reason = ?, canceled_at = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND status IN ('pending', 'confirmed')
  `); },

  // One registration of an event, as its organizers and administrators see
  // it: the member, the status and the payment it holds.
  get findForEventById() { return db.prepare(`
    SELECT r.id, r.member_id, r.status, r.registration_type, r.cancel_reason, r.payment_id,
           r.updated_by, r.paid_at_event_at, r.tshirt_size, r.attended_at,
           p.status AS payment_status,
           m.display_name
    FROM registrations AS r
    INNER JOIN members AS m ON m.id = r.member_id
    LEFT JOIN payments AS p ON p.id = r.payment_id
    WHERE r.id = ? AND r.event_id = ?
  `); },

  // The registrations still standing on an event, with the payment each holds:
  // what an event's cancellation tells and what it ends at checkout.
  get listStandingForEvent() { return db.prepare(`
    SELECT r.id, r.member_id, r.status, r.registration_type, r.payment_id, p.status AS payment_status,
           r.attended_at, m.display_name
    FROM registrations AS r
    INNER JOIN members AS m ON m.id = r.member_id
    LEFT JOIN payments AS p ON p.id = r.payment_id
    WHERE r.event_id = ? AND r.status IN ('pending', 'confirmed')
    ORDER BY r.registered_at, r.id
  `); },

  // The organizers' participant list: every registration still standing, with
  // the member's location, standing, contact choice and payment. Canceled
  // registrations leave the list. The service puts it in name order, which SQL
  // would take by letter code, accented letters after Z.
  get listParticipantsForEvent() { return db.prepare(`
    SELECT r.id, r.member_id, r.status, r.registration_type, r.registered_at, r.tshirt_size,
           r.attended_at, r.paid_at_event_at,
           m.display_name, m.slug, m.city, m.region, m.country,
           m.email_visibility, m.login_email,
           ms.tier_status, ms.is_active_player,
           p.status AS payment_status, p.amount_cents, p.currency AS payment_currency
    FROM registrations AS r
    INNER JOIN members_onboarded AS m ON m.id = r.member_id AND m.is_deceased = 0
    LEFT JOIN member_membership_status_current AS ms ON ms.member_id = r.member_id
    LEFT JOIN payments AS p ON p.id = r.payment_id
    WHERE r.event_id = ? AND r.status IN ('pending', 'confirmed')
    ORDER BY r.id
  `); },

  // Every entry of the standing registrations, with the division's parts and
  // the partner it names.
  get listParticipantEntriesForEvent() { return db.prepare(`
    SELECT rds.registration_id, rds.discipline_id, ed.name AS division_name, ed.sort_order,
           ed.gender_eligibility, ed.discipline_category, ed.offers_prize_money,
           rds.enters_as_amateur,
           p.display_name AS partner_member_name
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    LEFT JOIN members_onboarded AS p ON p.id = rds.partner_member_id AND p.is_deceased = 0
    WHERE r.event_id = ? AND r.status IN ('pending', 'confirmed')
    ORDER BY ed.sort_order, ed.name COLLATE NOCASE, ed.id
  `); },

  // Every registration of the event with its payment, for the registration
  // summary's counts. No name and no member filter: a registration outlives the
  // account that made it, so a deleted or deceased member's still counts.
  get listForSummary() { return db.prepare(`
    SELECT r.status, r.registration_type, r.tshirt_size, r.paid_at_event_at,
           p.status AS payment_status, p.amount_cents
    FROM registrations AS r
    LEFT JOIN payments AS p ON p.id = r.payment_id
    WHERE r.event_id = ?
    ORDER BY r.registered_at, r.id
  `); },

  // Entry fees taken for the event whose registration no longer stands: it was
  // canceled, or holds another payment now. A payment names its event as above.
  // Params: (eventId).
  get listFeesOfCanceledRegistrations() { return db.prepare(`
    SELECT p.status, p.amount_cents
    FROM payments AS p
    LEFT JOIN registrations AS r ON r.payment_id = p.id
    WHERE p.payment_type = 'event_registration'
      AND p.status IN ('succeeded', 'refunded')
      AND COALESCE(json_extract(p.metadata_json, '$.event_id'), r.event_id) = ?
      AND (r.id IS NULL OR r.status = 'canceled')
    ORDER BY p.id
  `); },

  // Confirmed registrations entering each competition category, each
  // registration counted once per category however many of its divisions it
  // entered. Standings carry no entries and are left out.
  get countConfirmedByCategory() { return db.prepare(`
    SELECT ed.discipline_category, COUNT(DISTINCT r.id) AS registered
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    WHERE r.event_id = ? AND r.status = 'confirmed' AND ed.is_aggregate_standing = 0
    GROUP BY ed.discipline_category
  `); },

  // Confirmed registrations per day, from the first to the latest.
  get countConfirmedByDay() { return db.prepare(`
    SELECT substr(registered_at, 1, 10) AS day, COUNT(*) AS registered
    FROM registrations
    WHERE event_id = ? AND status = 'confirmed'
    GROUP BY day
    ORDER BY day
  `); },

  // The entries an administrator's correction of a division takes with it, or
  // takes the partners off. Listed first, so the preview and the audit row can
  // name them.
  get listSelectionsForDivision() { return db.prepare(`
    SELECT rds.id, rds.registration_id, r.member_id, r.status, rds.partner_member_id, rds.enters_as_amateur
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    WHERE rds.discipline_id = ?
    ORDER BY rds.id
  `); },
  get deleteSelectionsForDivision() { return db.prepare(`
    DELETE FROM registration_discipline_selections WHERE discipline_id = ?
  `); },

  // A division that is no longer doubles names no partners.
  // Params: (now, actorId, disciplineId).
  get clearDivisionPartners() { return db.prepare(`
    UPDATE registration_discipline_selections
       SET partner_member_id = NULL, updated_at = ?, updated_by = ?, version = version + 1
     WHERE discipline_id = ? AND partner_member_id IS NOT NULL
  `); },

  // A registration's entries are replaced whole when the member registers again.
  get deleteSelections() { return db.prepare(`
    DELETE FROM registration_discipline_selections WHERE registration_id = ?
  `); },

  get insertSelection() { return db.prepare(`
    INSERT INTO registration_discipline_selections (
      id, created_at, created_by, updated_at, updated_by, version,
      registration_id, discipline_id, partner_member_id, enters_as_amateur
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `); },

  get listSelectionsForRegistration() { return db.prepare(`
    SELECT rds.discipline_id, ed.name AS division_name, ed.sort_order, ed.team_type,
           rds.partner_member_id, rds.enters_as_amateur, ed.offers_prize_money,
           p.display_name AS partner_member_name, p.slug AS partner_member_slug
    FROM registration_discipline_selections AS rds
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    LEFT JOIN members_onboarded AS p ON p.id = rds.partner_member_id
    WHERE rds.registration_id = ?
    ORDER BY ed.sort_order, ed.name COLLATE NOCASE, ed.id
  `); },

  // The event page's registrant list: confirmed registrations of live members
  // only, as every other member listing reads, each with the standing its badges show.
  get listConfirmedForEvent() { return db.prepare(`
    SELECT r.id, r.registration_type, m.display_name, m.slug, m.is_hof, m.is_bap, m.is_board,
           s.tier_status, s.is_active_player
    FROM registrations AS r
    INNER JOIN members_onboarded AS m ON m.id = r.member_id AND m.is_deceased = 0
    LEFT JOIN member_membership_status_current AS s ON s.member_id = m.id
    WHERE r.event_id = ? AND r.status = 'confirmed'
    ORDER BY m.display_name COLLATE NOCASE, r.id
  `); },

  get listConfirmedSelectionsForEvent() { return db.prepare(`
    SELECT rds.registration_id, ed.name AS division_name, ed.sort_order, ed.team_type, rds.partner_member_id,
           p.display_name AS partner_member_name, p.slug AS partner_member_slug
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    LEFT JOIN members_onboarded AS p ON p.id = rds.partner_member_id AND p.is_deceased = 0
    WHERE r.event_id = ? AND r.status = 'confirmed'
    ORDER BY ed.sort_order, ed.name COLLATE NOCASE, ed.id
  `); },

  get countConfirmedByDivision() { return db.prepare(`
    SELECT rds.discipline_id, COUNT(*) AS registered
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    WHERE r.event_id = ? AND r.status = 'confirmed'
    GROUP BY rds.discipline_id
  `); },

  // Removing a division takes with it the entries no confirmed registration
  // holds: a pending or canceled registration's choice of a division that no
  // longer exists.
  get deleteUnconfirmedSelectionsForDivision() { return db.prepare(`
    DELETE FROM registration_discipline_selections
     WHERE discipline_id = ?
       AND registration_id IN (SELECT id FROM registrations WHERE status <> 'confirmed')
  `); },

  // Marks a confirmed registration attended, once. Params:
  // (attendedAt, actorId, now, actorId, registrationId, eventId).
  get markAttended() { return db.prepare(`
    UPDATE registrations
       SET attended_at = ?, attended_marked_by_member_id = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND event_id = ? AND status = 'confirmed' AND attended_at IS NULL
  `); },

  // An administrator's correction taking an attendance mark back. The Active
  // Player grant it caused is a ledger row and stays. Params:
  // (now, actorId, registrationId, eventId).
  get unmarkAttended() { return db.prepare(`
    UPDATE registrations
       SET attended_at = NULL, attended_marked_by_member_id = NULL,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ? AND event_id = ? AND attended_at IS NOT NULL
  `); },

  // Every confirmed registration of an event with its member and attendance:
  // what a results upload matches names against, and what the attendance
  // screens list. The member's historical identity rides along so a matched
  // result links both.
  get listConfirmedForAttendance() { return db.prepare(`
    SELECT r.id, r.member_id, r.registration_type, r.attended_at, r.attended_marked_by_member_id,
           m.display_name, m.historical_person_id,
           ms.tier_status
    FROM registrations AS r
    INNER JOIN members AS m ON m.id = r.member_id AND m.deleted_at IS NULL
    LEFT JOIN member_membership_status_current AS ms ON ms.member_id = r.member_id
    WHERE r.event_id = ? AND r.status = 'confirmed'
    ORDER BY m.display_name COLLATE NOCASE, r.id
  `); },

  // The organizers' division groups: every entry of a confirmed registration,
  // with its division, its entrant, the partner it names, and how the
  // registration was paid.
  get listConfirmedEntriesByDivision() { return db.prepare(`
    SELECT rds.registration_id, rds.discipline_id, rds.partner_member_id,
           ed.name AS division_name, ed.team_type, ed.sort_order,
           r.member_id, r.registration_type, r.paid_at_event_at,
           m.display_name, m.slug,
           pm.display_name AS partner_member_name, pm.slug AS partner_member_slug,
           p.status AS payment_status
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    INNER JOIN members_onboarded AS m ON m.id = r.member_id AND m.is_deceased = 0
    LEFT JOIN members_onboarded AS pm ON pm.id = rds.partner_member_id AND pm.is_deceased = 0
    LEFT JOIN payments AS p ON p.id = r.payment_id
    WHERE r.event_id = ? AND r.status = 'confirmed'
    ORDER BY ed.sort_order, ed.name COLLATE NOCASE, ed.id, m.display_name COLLATE NOCASE, r.id
  `); },

  // Every doubles entry of an event's standing registrations, with what the
  // named partner's own confirmed entry in that division says: whether there
  // is one, and whom it names. A member holds one registration per event, so
  // each entry joins at most one partner entry.
  get listDoublesPairingForEvent() { return db.prepare(`
    SELECT rds.registration_id, rds.discipline_id, r.member_id, r.status,
           rds.partner_member_id,
           CASE WHEN back.id IS NULL THEN 0 ELSE 1 END AS partner_entered,
           back.partner_member_id AS partner_names_member_id
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    LEFT JOIN registrations AS pr
      ON pr.event_id = r.event_id AND pr.member_id = rds.partner_member_id AND pr.status = 'confirmed'
    LEFT JOIN registration_discipline_selections AS back
      ON back.registration_id = pr.id AND back.discipline_id = rds.discipline_id
    WHERE r.event_id = ? AND r.status <> 'canceled' AND ed.team_type = 'doubles'
  `); },

  // The confirmed entries of an event naming this member as their doubles
  // partner, with who made each, live members only. Params: (eventId, memberId).
  get listConfirmedEntriesNamingMember() { return db.prepare(`
    SELECT rds.registration_id, rds.discipline_id, r.member_id, m.display_name, ed.name AS division_name
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    INNER JOIN members_onboarded AS m ON m.id = r.member_id AND m.is_deceased = 0
    WHERE r.event_id = ? AND rds.partner_member_id = ? AND r.status = 'confirmed'
    ORDER BY ed.sort_order, ed.id, m.display_name COLLATE NOCASE, r.id
  `); },

  // The events still to come where a standing entry names this member as
  // doubles partner. One the member was marked attended at is not among them:
  // they were there, so the pair stands, unless the event has since moved to a
  // later date. Params: (memberId, today).
  get listUpcomingEventIdsNamingMember() { return db.prepare(`
    SELECT DISTINCT r.event_id
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN events AS e ON e.id = r.event_id
    CROSS JOIN (SELECT ? AS member_id, ? AS today) AS q
    WHERE rds.partner_member_id = q.member_id AND r.status IN ('pending', 'confirmed')
      AND e.start_date >= q.today AND e.status NOT IN ('completed', 'canceled')
      AND (e.end_date > date(q.today, '+1 day') OR NOT EXISTS (
        SELECT 1 FROM registrations AS own
        WHERE own.event_id = r.event_id AND own.member_id = rds.partner_member_id AND own.attended_at IS NOT NULL
      ))
    ORDER BY r.event_id
  `); },

  // Every standing entry of an event, confirmed or awaiting payment, naming
  // this member as doubles partner. The entrant's account may have ended: the
  // entry still names the member. Params: (eventId, memberId).
  get listStandingEntriesNamingMember() { return db.prepare(`
    SELECT rds.registration_id, rds.discipline_id, r.member_id, r.attended_at, ed.name AS division_name
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    WHERE r.event_id = ? AND rds.partner_member_id = ? AND r.status IN ('pending', 'confirmed')
    ORDER BY ed.sort_order, ed.id, r.id
  `); },

  // The partners a registration's doubles entries name, with the entrant,
  // the event, and whether the partner's own confirmed entry in that division
  // already names the entrant back. Live members only.
  get listNamedPartnersForRegistration() { return db.prepare(`
    SELECT rds.discipline_id, ed.name AS division_name, rds.partner_member_id,
           r.event_id, r.member_id, m.display_name AS entrant_name,
           pm.display_name AS partner_name,
           e.title AS event_title, e.start_date, e.end_date,
           CASE WHEN back.id IS NULL THEN 0 ELSE 1 END AS partner_names_back
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN events AS e ON e.id = r.event_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    INNER JOIN members_onboarded AS m ON m.id = r.member_id
    INNER JOIN members_onboarded AS pm ON pm.id = rds.partner_member_id AND pm.is_deceased = 0
    LEFT JOIN registrations AS pr
      ON pr.event_id = r.event_id AND pr.member_id = rds.partner_member_id AND pr.status = 'confirmed'
    LEFT JOIN registration_discipline_selections AS back
      ON back.registration_id = pr.id AND back.discipline_id = rds.discipline_id
     AND back.partner_member_id = r.member_id
    WHERE rds.registration_id = ? AND ed.team_type = 'doubles'
    ORDER BY ed.sort_order, ed.id
  `); },

  // A member choosing or changing the partner on one of their own doubles
  // entries. Params: (partnerMemberId, now, actorId, registrationId, disciplineId).
  get setSelectionPartner() { return db.prepare(`
    UPDATE registration_discipline_selections
       SET partner_member_id = ?, updated_at = ?, updated_by = ?, version = version + 1
     WHERE registration_id = ? AND discipline_id = ?
  `); },

  // A partner swap leaves the old partner's own entry naming nobody, where it
  // named the entrant. Params: (now, actorId, registrationId, disciplineId,
  // entrantMemberId).
  get clearPartnerOnEntry() { return db.prepare(`
    UPDATE registration_discipline_selections
       SET partner_member_id = NULL, updated_at = ?, updated_by = ?, version = version + 1
     WHERE registration_id = ? AND discipline_id = ? AND partner_member_id = ?
  `); },

  // An entry fee an organizer collected at the event, or the mark taken back:
  // no payment row and no amount. Params: (paidAt, markedBy, now, actorId, id).
  get setPaidAtEvent() { return db.prepare(`
    UPDATE registrations
       SET paid_at_event_at = ?, paid_at_event_marked_by_member_id = ?,
           updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },

  // A registration an organizer or administrator changed: its row's stamps
  // move with its entries. Params: (now, actorId, id).
  get touch() { return db.prepare(`
    UPDATE registrations
       SET updated_at = ?, updated_by = ?, version = version + 1
     WHERE id = ?
  `); },
};

// An organizer's results upload: the upload row, one entry per placement and
// one participant row per named competitor, written together when the
// organizer commits the preview. Corrections afterwards are the
// administrator's (eventResultCorrection).
export const eventResults = {
  // The divisions of an event that already carry results, which a later
  // upload may not add to.
  get listDivisionsWithResults() { return db.prepare(`
    SELECT DISTINCT discipline_id FROM event_result_entries
    WHERE event_id = ? AND discipline_id IS NOT NULL
  `); },

  get countEntries() { return db.prepare(`
    SELECT COUNT(*) AS n FROM event_result_entries WHERE event_id = ?
  `); },

  // What the shared results test reads for one event: whether any result is
  // committed, how many of its divisions have none, how many of those an
  // exception excuses, and whether an organizer said it did not take place.
  // Params: (eventId).
  get resultsState() { return db.prepare(`
    SELECT EXISTS (SELECT 1 FROM event_result_entries WHERE event_id = e.id) AS has_results,
           (SELECT COUNT(*) FROM event_disciplines AS d
            WHERE d.event_id = e.id
              AND NOT EXISTS (SELECT 1 FROM event_result_entries AS r WHERE r.discipline_id = d.id)
              AND NOT EXISTS (
                SELECT 1 FROM event_results_exceptions AS x
                WHERE x.discipline_id = d.id AND x.status = 'granted'
              )
           ) AS missing_divisions,
           (SELECT COUNT(*) FROM event_disciplines AS d
            WHERE d.event_id = e.id
              AND NOT EXISTS (SELECT 1 FROM event_result_entries AS r WHERE r.discipline_id = d.id)
              AND EXISTS (
                SELECT 1 FROM event_results_exceptions AS x
                WHERE x.discipline_id = d.id AND x.status = 'granted'
              )
           ) AS excused_divisions,
           e.not_held_at IS NOT NULL AS not_held
    FROM events AS e
    WHERE e.id = ?
  `); },

  // Records an organizer's statement that the event did not take place.
  // Params: (now, memberId, now, memberId, eventId).
  get markNotHeld() { return db.prepare(`
    UPDATE events
    SET not_held_at = ?, not_held_by_member_id = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND not_held_at IS NULL
  `); },

  // The standing statement that the event did not take place, if any.
  get findNotHeld() { return db.prepare(`
    SELECT not_held_at, not_held_by_member_id FROM events WHERE id = ? AND not_held_at IS NOT NULL
  `); },

  // Takes that statement back. Params: (now, actorId, eventId).
  get clearNotHeld() { return db.prepare(`
    UPDATE events
    SET not_held_at = NULL, not_held_by_member_id = NULL,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND not_held_at IS NOT NULL
  `); },

  // Params: (id, now, actorId, now, actorId, eventId, actorId, uploadedAt,
  // originalFilename, notes).
  get insertUpload() { return db.prepare(`
    INSERT INTO event_results_uploads (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, uploaded_by_member_id, uploaded_at, original_filename, notes
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `); },

  // Params: (id, now, actorId, now, actorId, eventId, disciplineId,
  // uploadId, placement, scoreText).
  get insertEntry() { return db.prepare(`
    INSERT INTO event_result_entries (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, discipline_id, results_upload_id, placement, score_text
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `); },

  // Params: (id, now, actorId, now, actorId, entryId, order, memberId,
  // displayName, historicalPersonId).
  get insertParticipant() { return db.prepare(`
    INSERT INTO event_result_entry_participants (
      id, created_at, created_by, updated_at, updated_by, version,
      result_entry_id, participant_order, member_id, display_name, historical_person_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `); },

  // The events a member currently organizes that have ended, with what their
  // after-event obligations stand at: whether results are committed, how many
  // divisions have none, whether an organizer said it did not take place, and
  // whether an after-event summary went out. Its time zone comes too, so the
  // caller can judge "ended" by the date where each event is.
  // Params: (memberId, dayAfterLatestEnd).
  get listEndedForOrganizer() { return db.prepare(`
    SELECT e.id, e.title, e.end_date, e.time_zone, e.sanction_status, e.status, t.tag_normalized,
           EXISTS (SELECT 1 FROM event_result_entries WHERE event_id = e.id) AS has_results,
           (SELECT COUNT(*) FROM event_disciplines AS d
            WHERE d.event_id = e.id
              AND NOT EXISTS (SELECT 1 FROM event_result_entries AS r WHERE r.discipline_id = d.id)
              AND NOT EXISTS (
                SELECT 1 FROM event_results_exceptions AS x
                WHERE x.discipline_id = d.id AND x.status = 'granted'
              )
           ) AS missing_divisions,
           (SELECT COUNT(*) FROM event_disciplines AS d
            WHERE d.event_id = e.id
              AND NOT EXISTS (SELECT 1 FROM event_result_entries AS r WHERE r.discipline_id = d.id)
              AND EXISTS (
                SELECT 1 FROM event_results_exceptions AS x
                WHERE x.discipline_id = d.id AND x.status = 'granted'
              )
           ) AS excused_divisions,
           e.not_held_at IS NOT NULL AS not_held,
           EXISTS (
             SELECT 1 FROM member_announcements
             WHERE summary_event_id = e.id AND status = 'approved'
           ) AS summary_sent
    FROM event_organizers_current AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    INNER JOIN tags AS t ON t.id = e.hashtag_tag_id
    WHERE eo.member_id = ? AND e.end_date < ?
      AND e.status IN ('reg_open', 'closed', 'completed')
    ORDER BY e.end_date, e.id
  `); },

  // Whether an approved announcement carries this event's after-event summary.
  get hasSummarySent() { return db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM member_announcements WHERE summary_event_id = ? AND status = 'approved'
    ) AS sent
  `); },
};

// Reads that exist only to answer a member asking for a copy of their own data.
//
// They are separate from the reads that serve pages because a page shows what a
// visitor may see and an export owes the member everything the platform holds
// about them. Every page-facing read of these tables filters something an export
// must not lose: the member's own galleries read drops avatars and anything an
// administrator has hidden, the subscriptions read drops lists the member cannot
// manage, the clubs read drops affiliations they have left. Each statement below
// is deliberately unfiltered on the member's own rows and deliberately selects
// columns rather than star, so a column added later is a decision rather than an
// accident.
export const memberExport = {
  get profile() { return db.prepare(`
    SELECT
      id, slug, real_name, display_name, given_names, family_name, bio,
      city, region, country, street_address, postal_code,
      login_email, email_verified_at, email_status, bylaws_agreed_at,
      phone, whatsapp, email_visibility, phone_visible, whatsapp_visible,
      searchable, gender, show_gender, birth_date,
      first_competition_year, claim_replaced_first_competition_year,
      show_first_competition_year, show_competitive_results,
      ifpa_join_date, is_hof, hof_inducted_year, is_bap, bap_inducted_year,
      is_board, is_admin, legacy_member_id, historical_person_id,
      created_at, last_login_at
    FROM members
    WHERE id = ?
  `); },

  // Every affiliation the member has ever held, current or not, because an
  // export that showed only current ones would omit clubs they belonged to.
  get clubAffiliations() { return db.prepare(`
    SELECT
      mca.club_id, c.name AS club_name, c.status AS club_status,
      mca.is_current, mca.is_primary, mca.source,
      mca.created_at, mca.updated_at
    FROM member_club_affiliations AS mca
    INNER JOIN clubs AS c ON c.id = mca.club_id
    WHERE mca.member_id = ?
    ORDER BY mca.created_at, mca.club_id
  `); },

  get clubLeadership() { return db.prepare(`
    SELECT cl.club_id, c.name AS club_name, cl.role, cl.created_at
    FROM club_leaders AS cl
    INNER JOIN clubs AS c ON c.id = cl.club_id
    WHERE cl.member_id = ?
    ORDER BY cl.created_at, cl.club_id
  `); },

  get registrations() { return db.prepare(`
    SELECT
      r.event_id, e.title AS event_title, e.start_date,
      r.registered_at, r.registration_type, r.status,
      r.cancel_reason, r.canceled_at, r.tshirt_size,
      r.donation_amount_cents, r.attended_at
    FROM registrations AS r
    INNER JOIN events AS e ON e.id = r.event_id
    WHERE r.member_id = ?
    ORDER BY e.start_date, r.event_id
  `); },

  // The divisions the member's own registrations entered, with the partner each named.
  get registrationEntries() { return db.prepare(`
    SELECT r.event_id, e.title AS event_title, ed.name AS division_name,
           rds.partner_member_id, rds.enters_as_amateur
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN events AS e ON e.id = r.event_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    WHERE r.member_id = ?
    ORDER BY e.start_date, r.event_id, ed.sort_order, rds.id
  `); },

  // Entries another member made naming this member as their doubles partner.
  // Who made each entry is that member's own record, so it is not carried here,
  // as a vouch received does not name its voucher.
  get partnerEntries() { return db.prepare(`
    SELECT r.event_id, e.title AS event_title, e.start_date, ed.name AS division_name, r.status
    FROM registration_discipline_selections AS rds
    INNER JOIN registrations AS r ON r.id = rds.registration_id
    INNER JOIN events AS e ON e.id = r.event_id
    INNER JOIN event_disciplines AS ed ON ed.id = rds.discipline_id
    WHERE rds.partner_member_id = ?
    ORDER BY e.start_date, r.event_id, ed.sort_order, rds.id
  `); },

  // Every result an organizer's upload linked to the member: the event, the
  // division, the place and the score. The other names on a doubles entry
  // are left out, as the partner entries leave out who made them.
  get competitionResults() { return db.prepare(`
    SELECT ere.event_id, e.title AS event_title, e.start_date, ed.name AS division_name,
           ere.placement, ere.score_text, erp.display_name
    FROM event_result_entry_participants AS erp
    INNER JOIN event_result_entries AS ere ON ere.id = erp.result_entry_id
    INNER JOIN events AS e ON e.id = ere.event_id
    LEFT JOIN event_disciplines AS ed ON ed.id = ere.discipline_id
    WHERE erp.member_id = ?
    ORDER BY e.start_date, ere.event_id, ere.placement, erp.id
  `); },

  // Every subscription row the member holds, whatever the list is now. The
  // member-facing screen shows only lists they may manage, so an archived list,
  // an administrators-only list and a group-backed list are all invisible there
  // and all still rows about this member.
  get mailingListSubscriptions() { return db.prepare(`
    SELECT
      s.mailing_list_id, ml.name AS mailing_list_name, ml.status AS mailing_list_status,
      s.status AS subscription_status, s.status_updated_at, s.created_at
    FROM mailing_list_subscriptions AS s
    INNER JOIN mailing_lists AS ml ON ml.slug = s.mailing_list_id
    WHERE s.member_id = ?
    ORDER BY s.mailing_list_id
  `); },

  // Unfiltered on purpose: an avatar is something the member uploaded, and an
  // item an administrator has hidden is still theirs and still held.
  get media() { return db.prepare(`
    SELECT
      id, media_type, source_filename, caption, uploaded_at,
      width_px, height_px, mime_type, is_avatar, moderation_status,
      video_platform, video_url, external_url
    FROM media_items
    WHERE uploader_member_id = ?
    ORDER BY uploaded_at, id
  `); },

  get mediaTags() { return db.prepare(`
    SELECT mt.media_id, mt.tag_display
    FROM media_tags AS mt
    INNER JOIN media_items AS mi ON mi.id = mt.media_id
    WHERE mi.uploader_member_id = ?
    ORDER BY mt.media_id, mt.tag_display
  `); },

  // Which votes the member took part in, and nothing about how they voted. The
  // encrypted ballot envelope and the receipt-token hash are never selected
  // here; the schema holds no plaintext receipt token at all, so participation
  // is the whole of what this can return.
  get voteParticipation() { return db.prepare(`
    SELECT v.id AS vote_id, v.title AS vote_title, b.cast_at
    FROM ballots AS b
    INNER JOIN votes AS v ON v.id = b.vote_id
    WHERE b.voter_member_id = ?
    ORDER BY b.cast_at, v.id
  `); },

  // What the member did, as the action and when it happened. Metadata, the
  // reason and the entity are never selected: they are free-form and routinely
  // name other people, and the action alone answers what the member did.
  get ownAuditActions() { return db.prepare(`
    SELECT action_type, occurred_at
    FROM audit_entries
    WHERE actor_member_id = ?
    ORDER BY occurred_at, id
  `); },

  // The member's recurring gifts as the export shows them. Column-listed so no
  // payment-provider identifier (customer, subscription, checkout session,
  // provider event) can reach the document, which a SELECT * would carry. The
  // member-facing history read stays as it is, because the cancel action needs
  // the subscription identifier. Unconfirmed checkouts are not gifts the member
  // made, matching that read.
  get recurringDonations() { return db.prepare(`
    SELECT
      id, status, amount_cents, currency, billing_interval, started_at,
      status_updated_at, is_cancel_at_period_end, cancel_requested_at,
      canceled_at, donation_note
    FROM recurring_donation_subscriptions
    WHERE member_id = ? AND status <> 'incomplete'
    ORDER BY started_at DESC
  `); },

  // Every change to the member's tier, with its reason. The actor is never
  // selected: which administrator acted is another person's identity.
  get tierGrantHistory() { return db.prepare(`
    SELECT
      change_type, old_tier_status, new_tier_status,
      old_underlying_tier_status, new_underlying_tier_status,
      reason_code, reason_text, related_payment_id, created_at
    FROM member_tier_grants
    WHERE member_id = ?
    ORDER BY created_at, id
  `); },

  // Every change to the member's Active Player standing, without the actor.
  get activePlayerGrantHistory() { return db.prepare(`
    SELECT
      change_type, old_active_player_expires_at, new_active_player_expires_at,
      reason_code, reason_text, related_event_id, related_club_id, created_at
    FROM active_player_grants
    WHERE member_id = ?
    ORDER BY created_at, id
  `); },

  // Vouches other members gave this member: when, why and what they changed.
  // The voucher is never selected.
  get vouchesReceived() { return db.prepare(`
    SELECT vouched_at, reason_text, old_active_player_expires_at, new_active_player_expires_at
    FROM active_player_vouches
    WHERE target_member_id = ?
    ORDER BY vouched_at, id
  `); },

  // The board's decisions about the member, without who decided, which may
  // name another person.
  get disciplineDecisions() { return db.prepare(`
    SELECT outcome, notice_date, hearing_date, decision_date, suspended_until, reason,
           notice_reasons, member_response
    FROM membership_discipline_decisions
    WHERE member_id = ?
    ORDER BY decision_date, id
  `); },

  get eventOrganizerRoles() { return db.prepare(`
    SELECT eo.event_id, e.title AS event_title, e.start_date, eo.role, eo.added_at
    FROM event_organizers AS eo
    INNER JOIN events AS e ON e.id = eo.event_id
    WHERE eo.member_id = ?
    ORDER BY eo.added_at, eo.id
  `); },

  // How each of the member's payments moved between states. Provider event,
  // intent, invoice and subscription identifiers, the correlation key and the
  // metadata are never selected.
  get paymentTransitions() { return db.prepare(`
    SELECT
      pst.payment_id, pst.event_type, pst.from_status, pst.to_status,
      pst.transition_at, pst.transition_reason_text
    FROM payment_status_transitions AS pst
    INNER JOIN payments AS p ON p.id = pst.payment_id
    WHERE p.member_id = ?
    ORDER BY pst.transition_at, pst.id
  `); },

  // The same for the member's recurring gifts, with the same exclusions.
  get recurringDonationTransitions() { return db.prepare(`
    SELECT
      recurring_subscription_id, event_type, lifecycle_event_code,
      old_status, new_status, occurred_at, reason_text
    FROM recurring_donation_subscription_transitions
    WHERE member_id = ?
    ORDER BY occurred_at, id
  `); },

  // Reports other members made against the member's own media. The reporter
  // and the resolving administrator are never selected, and neither is the
  // reporter's own wording, which can identify them; the reason category, the
  // dates and the administrator's outcome are what was recorded about the item.
  get flagsOnOwnMedia() { return db.prepare(`
    SELECT
      mf.media_id, mf.reason_code, mf.reported_at, mf.status,
      mf.resolved_at, mf.resolution_label, mf.resolution_reason
    FROM media_flags AS mf
    INNER JOIN media_items AS mi ON mi.id = mf.media_id
    WHERE mi.uploader_member_id = ?
    ORDER BY mf.reported_at, mf.id
  `); },

  // Reports the member made, in their own words. The administrator's
  // resolution reason concerns the uploader of the reported item, another
  // person, so only the outcome label is selected.
  get flagsRaised() { return db.prepare(`
    SELECT
      media_id, reason_code, reason_text, reported_at, status,
      resolved_at, resolution_label
    FROM media_flags
    WHERE reporter_member_id = ?
    ORDER BY reported_at, id
  `); },

  // Mail addressed to the member, listed by subject, kind and time. The body is
  // never selected, because a reset or verification body carries a live link,
  // and neither is the provider's message identifier, the sender or the
  // reviewing administrator.
  get mailReceived() { return db.prepare(`
    SELECT subject, template_key, status, created_at, sent_at
    FROM outbox_emails
    WHERE recipient_member_id = ?
    ORDER BY created_at, id
  `); },

  // An administrator's questions to the member and the member's answers. The
  // sending administrator is never selected.
  get messagesReceived() { return db.prepare(`
    SELECT
      subject, body_text, expected_answer_kind, status, outcome, note_text,
      sent_at, answered_at
    FROM member_messages
    WHERE recipient_member_id = ?
    ORDER BY sent_at, id
  `); },

  // The member's community announcements and what became of each. The
  // deciding administrator is never selected; the comment they wrote back is
  // the member's to read.
  get memberAnnouncements() { return db.prepare(`
    SELECT subject, body_text, status, admin_comment, publish_to, created_at, decided_at
    FROM member_announcements
    WHERE member_id = ?
    ORDER BY created_at, id
  `); },

  // The member's Community posts, shown or hidden. An item an administrator
  // wrote also records its author, but as an act performed as administrator it
  // is not among what the download holds about the member.
  get communityPosts() { return db.prepare(`
    SELECT title, address_slug, body, published_at, is_public
    FROM news_items
    WHERE author_member_id = ? AND news_type = 'community_post'
    ORDER BY published_at, id
  `); },

  // The member's blog posts, shown or hidden.
  get blogPosts() { return db.prepare(`
    SELECT title, address_slug, body, published_at, is_public
    FROM news_items
    WHERE author_member_id = ? AND news_type = 'blog_post'
    ORDER BY published_at, id
  `); },

  // Work-queue items about the member. No actor column is selected, and
  // neither is reason_text: an identity-link request stores its payload there,
  // and that payload names the other accounts holding the disputed records.
  get workQueueItemsAbout() { return db.prepare(`
    SELECT
      task_type, status, opened_at, resolved_at,
      decision_label, detail_text, parked_at, park_reason
    FROM work_queue_items
    WHERE entity_type = 'member' AND entity_id = ?
    ORDER BY opened_at, id
  `); },

  get clubInsightNotes() { return db.prepare(`
    SELECT n.club_id, c.name AS club_name, n.source_stage, n.note_text, n.created_at
    FROM club_insight_notes AS n
    LEFT JOIN clubs AS c ON c.id = n.club_id
    WHERE n.member_id = ?
    ORDER BY n.created_at, n.id
  `); },

  get clubMemberReports() { return db.prepare(`
    SELECT r.club_id, c.name AS club_name, r.status, r.reported_at, r.note_text, r.created_at
    FROM club_member_reports AS r
    LEFT JOIN clubs AS c ON c.id = r.club_id
    WHERE r.member_id = ?
    ORDER BY r.created_at, r.id
  `); },

  get clubViabilitySignals() { return db.prepare(`
    SELECT s.club_id, c.name AS club_name, s.source_stage, s.activity_signal, s.created_at
    FROM club_viability_signals AS s
    LEFT JOIN clubs AS c ON c.id = s.club_id
    WHERE s.member_id = ?
    ORDER BY s.created_at, s.id
  `); },

  // The onboarding steps and where the member stands on each. The held
  // answers are never selected: they carry the claim target and the held
  // claim-evidence rows, which can point at another person's legacy record.
  get onboardingTasks() { return db.prepare(`
    SELECT
      task_type, state, completed_at, birth_date_changes,
      last_attempt_opened_at, created_at, updated_at
    FROM member_onboarding_tasks
    WHERE member_id = ?
    ORDER BY task_type
  `); },

  // The tags that define which items each of the member's galleries shows,
  // and the tags that keep items out of it.
  get galleryTags() { return db.prepare(`
    SELECT mgt.gallery_id, t.tag_display, 'include' AS criterion
    FROM member_gallery_tags AS mgt
    INNER JOIN member_galleries AS g ON g.id = mgt.gallery_id
    INNER JOIN tags AS t ON t.id = mgt.tag_id
    WHERE g.owner_member_id = ?
    UNION ALL
    SELECT mget.gallery_id, t.tag_display, 'exclude' AS criterion
    FROM member_gallery_exclude_tags AS mget
    INNER JOIN member_galleries AS g ON g.id = mget.gallery_id
    INNER JOIN tags AS t ON t.id = mget.tag_id
    WHERE g.owner_member_id = ?
    ORDER BY 1, 3, 2
  `); },

  get galleryExternalLinks() { return db.prepare(`
    SELECT gl.gallery_id, gl.label, gl.url, gl.validated_at, gl.quarantine_reason,
           gl.sort_order, gl.created_at
    FROM gallery_external_links AS gl
    INNER JOIN member_galleries AS g ON g.id = gl.gallery_id
    WHERE g.owner_member_id = ?
    ORDER BY gl.gallery_id, gl.sort_order, gl.id
  `); },

  // What others, and the system, did to the member's record or to something of
  // theirs, as the action and when it happened. Entries the member made themselves are their own actions
  // and are not repeated here. The actor, reason, metadata and category are
  // never selected: they name who acted and routinely name other people.
  get auditActionsAbout() { return db.prepare(`
    SELECT action_type, occurred_at
    FROM audit_entries
    WHERE ((entity_type = 'member' AND entity_id = ?) OR ${auditNamesMember('metadata_json', '?')})
      AND actor_member_id IS NOT ?
    ORDER BY occurred_at, id
  `); },
};

// Member fields the payment flows read and write: the honor flags that supply a
// blank donation's default note, and the member-level Stripe Customer identity a
// recurring donation establishes.
export const memberBilling = {
  // Where a payment notice goes. A restricted member is included: the
  // restriction withdraws privileges, and their card is still being charged.
  get findPayerContact() { return db.prepare(`
    SELECT login_email
    FROM members_active
    WHERE id = ?
      AND is_deceased = 0
      AND personal_data_purged_at IS NULL
  `); },

  get findDonorProfile() { return db.prepare(`
    SELECT id, slug, login_email, real_name, stripe_customer_id
    FROM members_active
    WHERE id = ?
      AND is_deceased = 0
  `); },

  // Whether the donor's account has ended, and by whose act. Reads the base
  // table, because the active view hides exactly the deleted rows it has to see.
  get findAccountEnd() { return db.prepare(`
    SELECT is_deceased, deleted_at, deleted_by
    FROM members
    WHERE id = ?
  `); },

  // The member an operator names by slug when linking a test-clock customer.
  get findStripeIdentityBySlug() { return db.prepare(`
    SELECT id, stripe_customer_id
    FROM members_active
    WHERE slug = ?
      AND is_deceased = 0
  `); },

  // Guarded on IS NULL so the first recurring donation establishes the member's
  // canonical Stripe Customer and a later subscription never re-points it.
  get setStripeCustomerIdIfNull() { return db.prepare(`
    UPDATE members
    SET stripe_customer_id = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND stripe_customer_id IS NULL
  `); },
};

export const payments = {
  get insertPayment() { return db.prepare(`
    INSERT INTO payments (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, payment_type, amount_cents, currency,
      status, descriptor, purchased_tier_status, metadata_json,
      stripe_checkout_session_id, stripe_payment_intent_id, provider_livemode
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  get updateStatus() { return db.prepare(`
    UPDATE payments
    SET status = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // Status change plus the provider event's own creation time. Recording the
  // latter is what lets a later handler recognise an out-of-order delivery: the
  // provider does not guarantee order, so an older event can arrive after a
  // newer one and would otherwise be applied on top of it.
  get updateStatusWithEventTime() { return db.prepare(`
    UPDATE payments
    SET status = ?, last_stripe_event_created = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // What the payer was charged when they chose their own currency, beside the
  // price, which stays in amount_cents and currency.
  get recordChargedAmount() { return db.prepare(`
    UPDATE payments
    SET charged_amount = ?, charged_currency = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  get findById() { return db.prepare(`SELECT * FROM payments WHERE id = ?`); },

  // Every checkout of a member's still waiting to be paid, whatever it is for.
  get listOpenCheckoutsForMember() { return db.prepare(`
    SELECT id, stripe_checkout_session_id AS session_id FROM payments
    WHERE member_id = ? AND status = 'pending' AND stripe_checkout_session_id IS NOT NULL
    ORDER BY id
  `); },

  // Closes a pending checkout the provider has just confirmed expired, from the
  // provider's own reply rather than its webhook. Guarded on pending, so it
  // never moves a row a webhook already settled; the provider event time is
  // left for the webhook that follows, which finds the row closed.
  get cancelPendingReleased() { return db.prepare(`
    UPDATE payments
    SET status = 'canceled', updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'pending'
  `); },

  // The member's one open membership checkout, if any; the partial unique index
  // on pending membership payments allows at most one.
  get findPendingMembershipByMember() { return db.prepare(`
    SELECT * FROM payments
    WHERE member_id = ? AND payment_type = 'membership' AND status = 'pending'
  `); },

  // The member's latest pending one-time gift of this amount and note: the
  // checkout a repeated donate submit goes back to.
  get findPendingDonationForMember() { return db.prepare(`
    SELECT id, stripe_checkout_session_id AS session_id FROM payments
    WHERE member_id = ? AND payment_type = 'donation' AND status = 'pending'
      AND amount_cents = ? AND donation_note IS ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  get findBySessionId() { return db.prepare(`
    SELECT * FROM payments WHERE stripe_checkout_session_id = ?
  `); },

  get findByPaymentIntentId() { return db.prepare(`
    SELECT * FROM payments WHERE stripe_payment_intent_id = ?
  `); },

  // The last thing that happened to a payment's refunds, timed by the
  // provider's own event rather than its arrival. The provider can report one
  // rejection twice; the reports count as one, at the earlier time.
  get latestRefundFact() { return db.prepare(`
    SELECT a.id, a.action_type, MIN(COALESCE(e.stripe_created, a.occurred_at)) AS happened_at
    FROM audit_entries a
    LEFT JOIN stripe_events e ON e.event_id = json_extract(a.metadata_json, '$.stripe_event_id')
    WHERE a.entity_type = 'payment' AND a.entity_id = ?
      AND a.action_type IN (
        'payment.refunded', 'payment.partially_refunded', 'payment.refund_not_returned'
      )
    GROUP BY COALESCE(json_extract(a.metadata_json, '$.stripe_refund_id'), a.id)
    ORDER BY happened_at DESC, a.action_type = 'payment.refund_not_returned' DESC, a.id DESC
    LIMIT 1
  `); },

  get findByStripeInvoiceId() { return db.prepare(`
    SELECT * FROM payments WHERE stripe_invoice_id = ?
  `); },

  // A later payment event against an invoice already recorded restates the
  // amount paid so far rather than reporting a fresh charge, so the recorded
  // amount moves to the restated one. Status is untouched: the money already
  // settled and the transition ledger records status changes only.
  get updateChargeAmountWithEventTime() { return db.prepare(`
    UPDATE payments
    SET amount_cents = ?, last_stripe_event_created = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // Backfills the intent id on a row inserted before Stripe created the
  // PaymentIntent (Stripe may defer intent creation until the buyer pays), and
  // on a subscription charge booked from an invoice, whose settling intent the
  // invoice-payment event names. Guarded on IS NULL so a bound row is never
  // re-pointed at another intent.
  get setPaymentIntentIdIfNull() { return db.prepare(`
    UPDATE payments
    SET stripe_payment_intent_id = ?, updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND stripe_payment_intent_id IS NULL
  `); },

  // Compliance cleanup: payments whose creation is older than the retention
  // window and still carry member-linking PII. member_id IS NOT NULL is the
  // not-yet-anonymized marker, so the scan is idempotent (anonymizing nulls it).
  get listComplianceExpired() { return db.prepare(`
    SELECT id FROM payments
    WHERE created_at <= ?
      AND member_id IS NOT NULL
    ORDER BY created_at
  `); },

  // Strips the linking fields after the compliance retention window, keeping the
  // anonymized financial record (amount, type, currency, status, date) for
  // aggregate history and referential integrity. What goes is what ties the row
  // to a person: the member id and every provider identifier. The donation note
  // stays, because it is the gift's own meaning rather than a link to the donor;
  // the descriptor stays because it is a neutral label on every payment type and
  // carries no personal data.
  get anonymizeForCompliance() { return db.prepare(`
    UPDATE payments
    SET member_id                  = NULL,
        stripe_payment_intent_id   = NULL,
        stripe_checkout_session_id = NULL,
        stripe_customer_id         = NULL,
        stripe_subscription_id     = NULL,
        stripe_invoice_id          = NULL,
        recurring_subscription_id  = NULL,
        metadata_json              = '{}',
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  get listByMember() { return db.prepare(`
    SELECT id, created_at, payment_type, amount_cents, currency,
           charged_amount, charged_currency,
           status, descriptor, purchased_tier_status,
           donation_note, recurring_subscription_id
    FROM payments
    WHERE member_id = ?
    ORDER BY created_at DESC
  `); },

  // Every payment created inside the reconciliation window, with the provider
  // references the comparison matches on. Anonymised rows are excluded: their
  // provider references were deliberately cleared at the retention boundary, so
  // they would otherwise read as a ledger mismatch forever.
  // Each row names the event its registration is for, when it settles one.
  get listForReconciliation() { return db.prepare(`
    SELECT id, member_id, payment_type, amount_cents, currency, status,
           stripe_payment_intent_id, stripe_subscription_id, stripe_invoice_id,
           recurring_subscription_id, created_at, provider_livemode,
           (SELECT r.event_id FROM registrations r WHERE r.payment_id = payments.id) AS event_id
    FROM payments
    WHERE created_at >= ? AND created_at < ?
      AND member_id IS NOT NULL
    ORDER BY created_at
  `); },

  // One payment by its provider intent, with the payment columns and the
  // anonymised-row exclusion of the windowed read above. The refund pass needs
  // it because a refund can land inside the window against a payment made
  // before it, and the windowed read would never see that payment.
  get findForReconciliationByIntentId() { return db.prepare(`
    SELECT id, member_id, payment_type, amount_cents, currency, status,
           stripe_payment_intent_id, stripe_subscription_id, stripe_invoice_id,
           recurring_subscription_id, created_at, provider_livemode
    FROM payments
    WHERE stripe_payment_intent_id = ?
      AND member_id IS NOT NULL
  `); },

  // Every live donation paid in a range that carries a donor comment, for the
  // treasurer's periodic summary, so a purpose a donor named reaches the officer
  // who handles the money. Placed by when it was paid, because a checkout can be
  // opened in one period and paid in the next, where the opening time would put
  // it in neither summary; a row with no recorded transition falls back to the
  // time it was made. Refunded gifts count: the donor still named a
  // purpose, and the money did arrive. Rehearsal gifts do not, because the
  // summary would present one as a real gift. The donor is named only while
  // their account stands: an erased, deleted or still-onboarding donor reads
  // as no name, while the comment itself is the gift's own meaning and stays.
  get listCommentedDonationsInRange() { return db.prepare(`
    SELECT p.id, p.created_at, p.amount_cents, p.currency, p.donation_note,
           CASE WHEN m.id IS NOT NULL
                 AND m.deleted_at IS NULL
                 AND m.personal_data_purged_at IS NULL
                 AND EXISTS (SELECT 1 FROM members_onboarded mo WHERE mo.id = m.id)
                THEN m.display_name END AS donor_name,
           COALESCE(
             (SELECT MIN(t.transition_at) FROM payment_status_transitions t
               WHERE t.payment_id = p.id AND t.to_status = 'succeeded'),
             p.created_at
           ) AS paid_at
    FROM payments p
    LEFT JOIN members m ON m.id = p.member_id
    WHERE p.payment_type = 'donation'
      AND p.status IN ('succeeded', 'refunded')
      AND p.provider_livemode = 1
      AND p.donation_note IS NOT NULL AND TRIM(p.donation_note) <> ''
      AND paid_at >= ? AND paid_at < ?
    ORDER BY paid_at ASC, p.id ASC
  `); },

  // One-time donation. Distinct from insertPayment because a donation carries the
  // member's note and never carries a purchased tier.
  get insertDonationPayment() { return db.prepare(`
    INSERT INTO payments (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, payment_type, amount_cents, currency,
      status, descriptor, donation_note, metadata_json,
      stripe_checkout_session_id, stripe_payment_intent_id, provider_livemode
    ) VALUES (?, ?, ?, ?, ?, 1, ?, 'donation', ?, ?, 'pending', ?, ?, '{}', ?, ?, ?)
  `); },

  // One annual charge against a recurring donation subscription. Both the FK and
  // the raw Stripe subscription id are set, which is the app discipline the
  // payments table documents for subscription-linked rows. Inserted as pending so
  // the succeeded transition writes a status-transition row like every other
  // status change. The invoice id is a column rather than metadata because it is
  // the row's identity against the provider and is matched on by reconciliation.
  // The payment intent column takes whatever the caller passes; the invoice
  // event names none, so the intent arrives later through
  // setPaymentIntentIdIfNull, because a refund arrives as a charge carrying only
  // its intent: without it no refund of a recurring donation could ever be
  // attributed to its row.
  get insertSubscriptionChargePayment() { return db.prepare(`
    INSERT INTO payments (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, payment_type, amount_cents, currency,
      status, descriptor, donation_note, metadata_json,
      stripe_customer_id, stripe_subscription_id, stripe_invoice_id,
      stripe_payment_intent_id,
      recurring_subscription_id, provider_livemode
    ) VALUES (?, ?, ?, ?, ?, 1, ?, 'donation', ?, ?, 'pending', ?, ?, '{}', ?, ?, ?, ?, ?, ?)
  `); },
};

export const paymentStatusTransitions = {
  get insertTransition() { return db.prepare(`
    INSERT INTO payment_status_transitions (
      id, created_at, created_by,
      payment_id, stripe_event_id, event_type,
      from_status, to_status,
      transition_at, transition_reason_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  // Variant for a subscription-linked charge, which correlates on the invoice and
  // subscription ids rather than a payment intent.
  get insertSubscriptionTransition() { return db.prepare(`
    INSERT INTO payment_status_transitions (
      id, created_at, created_by,
      payment_id, stripe_event_id, stripe_invoice_id, stripe_subscription_id,
      event_type, from_status, to_status,
      transition_at, transition_reason_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },
};

export const recurringDonationSubscriptions = {
  get insertSubscription() { return db.prepare(`
    INSERT INTO recurring_donation_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, stripe_customer_id, stripe_subscription_id, last_stripe_event_id,
      status, amount_cents, currency, billing_interval,
      started_at, status_updated_at, donation_note, provider_livemode
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'active', ?, ?, 'yearly', ?, ?, ?, ?)
  `); },

  // Written when checkout opens, before the member is redirected, so an
  // abandoned recurring gift leaves a trace. Neither provider identifier
  // exists yet; the checkout session is the only handle the row has.
  get insertPendingSubscription() { return db.prepare(`
    INSERT INTO recurring_donation_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, stripe_customer_id, checkout_session_id,
      status, amount_cents, currency, billing_interval,
      started_at, status_updated_at, donation_note
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'incomplete', ?, ?, 'yearly', ?, ?, ?)
  `); },

  // The member's latest recurring gift of this amount and note whose checkout
  // has not completed: the checkout a repeated donate submit goes back to.
  get findIncompleteForMember() { return db.prepare(`
    SELECT id, checkout_session_id AS session_id FROM recurring_donation_subscriptions
    WHERE member_id = ? AND status = 'incomplete' AND amount_cents = ? AND donation_note IS ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `); },

  // Every recurring gift of a member's still at checkout, whatever its amount.
  get listOpenCheckoutsForMember() { return db.prepare(`
    SELECT id, checkout_session_id AS session_id FROM recurring_donation_subscriptions
    WHERE member_id = ? AND status = 'incomplete' AND checkout_session_id IS NOT NULL
    ORDER BY id
  `); },

  // Promotes the row the checkout opened once the provider confirms the
  // subscription. Guarded on the current status so a redelivered created-event
  // cannot re-promote a row that has since moved on, and so the promotion of a
  // row that was already confirmed reports no change rather than silently
  // rewriting live state.
  get promoteFromCheckout() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET status = 'active',
        stripe_subscription_id = ?,
        stripe_customer_id = ?,
        last_stripe_event_id = ?,
        provider_livemode = ?,
        started_at = ?,
        status_updated_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'incomplete'
  `); },

  // Closes out a checkout that expired without completing. Guarded the same
  // way: only an unconfirmed row can be abandoned.
  get markIncompleteAbandoned() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET status = 'canceled',
        canceled_at = ?,
        status_updated_at = ?,
        last_stripe_event_id = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'incomplete'
  `); },

  get findById() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions WHERE id = ?
  `); },

  get findByStripeSubscriptionId() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions WHERE stripe_subscription_id = ?
  `); },

  get findByCheckoutSessionId() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions WHERE checkout_session_id = ?
  `); },

  // An unconfirmed row older than the cutoff means the provider confirmed a
  // subscription we never heard about, or the member abandoned the page and
  // the expiry event never arrived. Either way it needs a human look: the
  // first case is a live subscription charging a card with no local record.
  get listStaleIncomplete() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions
    WHERE status = 'incomplete' AND created_at < ?
    ORDER BY created_at
  `); },

  // Member-facing history lists canceled subscriptions too, so this reads the
  // base table rather than the active view. Unconfirmed rows are excluded: a
  // checkout the member walked away from is not a donation they made.
  get listByMember() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions
    WHERE member_id = ? AND status <> 'incomplete'
    ORDER BY started_at DESC
  `); },

  get listActive() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions_active
    ORDER BY started_at
  `); },

  // One member's live recurring gifts. Read when they ask to delete their
  // account, so the confirmation can say the gift ends with it and the deletion
  // knows what to cancel. The active view is the right surface here: a canceled
  // row is a gift that already ended, and an unconfirmed one is a checkout
  // nobody completed, so neither is something to end.
  get listActiveByMember() { return db.prepare(`
    SELECT * FROM recurring_donation_subscriptions_active
    WHERE member_id = ?
    ORDER BY started_at
  `); },

  // Records that a cancellation was asked for here. The status stays put and only
  // the cancel-intent fields move: Stripe drives the status to canceled, via
  // customer.subscription.deleted.
  //
  // The guard makes the write itself decide the race: two simultaneous submits
  // both pass a service-level check read before the provider call, and only the
  // one whose UPDATE reports a changed row may append to a ledger that documents
  // one row per action. It reads the request time, not the period-end flag,
  // because the provider's own event also sets that flag and can land before the
  // reply to the request that caused it.
  get markCancelRequested() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET is_cancel_at_period_end = 1,
        cancel_requested_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND cancel_requested_at IS NULL
  `); },

  get updateStatus() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET status = ?, status_updated_at = ?, last_stripe_event_id = ?,
        last_stripe_event_created = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // Every mirrored subscription's provider id and status, whatever that is. The invoice
  // reconciliation pass needs the canceled ones too: the platform deliberately
  // books a charge that settles after a donation ended, because the money moved
  // either way, so an invoice against a canceled subscription is one this
  // platform should be holding a payment row for. Reading only the active view
  // here made a paid invoice on an ended donation invisible to both passes. The
  // subscription pass needs the status, to tell a donation ended here and still
  // live at the provider from one this platform never held.
  get listAllStripeIds() { return db.prepare(`
    SELECT stripe_subscription_id, status
    FROM recurring_donation_subscriptions
    WHERE stripe_subscription_id IS NOT NULL
  `); },

  // Advances the out-of-order watermark without moving the status, for an event
  // that was applied but changed nothing: a charge settling on a subscription
  // already active. Without this the row keeps an older watermark and a
  // redelivered failure from earlier in the same billing cycle reads as fresh.
  //
  // The comparison is in the WHERE clause so the write itself is monotonic: an
  // event older than the one already recorded changes no row, whichever order
  // the provider delivers them in.
  get advanceEventWatermark() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET last_stripe_event_id = ?, last_stripe_event_created = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
      AND (last_stripe_event_created IS NULL OR last_stripe_event_created < ?)
  `); },

  // A failed charge both moves the status and advances the failure counter, so
  // the two never drift apart across retries.
  get markPastDue() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET status = 'past_due', status_updated_at = ?, last_stripe_event_id = ?,
        last_stripe_event_created = ?,
        failure_count = failure_count + 1,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // A failed charge older than what the row already reflects: it counts, and
  // moves neither the status nor the out-of-order watermark.
  get countLateFailure() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET failure_count = failure_count + 1,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  get markCanceled() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET status = 'canceled', canceled_at = ?, status_updated_at = ?,
        last_stripe_event_id = ?, last_stripe_event_created = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },

  // An administrator can change the amount or status in the Stripe Dashboard;
  // customer.subscription.updated mirrors whatever Stripe now reports.
  // Everything a provider-reported change can move on the mirror. The
  // cancel-at-period-end flag is here rather than only on the member's own
  // cancellation path because the provider's dashboard can set or clear it too,
  // and a mirror that only ever learns about it from this platform's own writes
  // shows "ending after this period" while the provider goes on renewing.
  // Clearing the flag clears the recorded request with it: the gift is going on,
  // so the member can ask to cancel it again and that is a new request.
  get updateMirroredState() { return db.prepare(`
    UPDATE recurring_donation_subscriptions
    SET amount_cents = ?, status = ?, is_cancel_at_period_end = ?,
        cancel_requested_at = CASE WHEN ? = 1 THEN cancel_requested_at ELSE NULL END,
        status_updated_at = ?,
        last_stripe_event_id = ?, last_stripe_event_created = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ?
  `); },
};

export const reconciliationIssues = {
  // OR IGNORE against the partial unique index on the outstanding discrepancy
  // keys: the insert itself is the idempotency check, so two overlapping
  // reconciliation runs cannot both raise the same issue. `changes` tells the
  // caller whether it won the insert and should therefore raise the audit row
  // and the work-queue item.
  get insertIssueIfAbsent() { return db.prepare(`
    INSERT OR IGNORE INTO reconciliation_issues (
      id, created_at, created_by, updated_at, updated_by, version,
      issue_type, payment_id, stripe_payment_intent_id, stripe_subscription_id,
      stripe_invoice_id, subscription_record_id, status, details_json, expires_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'outstanding', ?, ?)
  `); },

  get findById() { return db.prepare(`
    SELECT * FROM reconciliation_issues WHERE id = ?
  `); },

  get resolveIssue() { return db.prepare(`
    UPDATE reconciliation_issues
    SET status = 'resolved',
        resolved_at = ?, resolved_by_member_id = ?, resolution_notes = ?,
        expires_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'outstanding'
  `); },

  // A resolved issue a run still finds unchanged is still explaining a
  // difference in the books, so its retention starts again from that run.
  get restartResolvedExpiry() { return db.prepare(`
    UPDATE reconciliation_issues
    SET expires_at = ?,
        updated_at = ?, updated_by = ?, version = version + 1
    WHERE id = ? AND status = 'resolved'
  `); },

  get listOutstanding() { return db.prepare(`
    SELECT * FROM reconciliation_issues
    WHERE status = 'outstanding'
    ORDER BY created_at DESC
  `); },

  // Oldest first, because the figure the reader wants from an exceptions queue
  // is how long the worst one has been waiting, and a newest-first list buries
  // it on the last page.
  get listOutstandingOldestFirst() { return db.prepare(`
    SELECT * FROM reconciliation_issues
    WHERE status = 'outstanding'
    ORDER BY created_at ASC
  `); },

  // What was settled since the last digest, and by whom. The requirement asks
  // the summary to carry recently resolved issues as well as open ones: for the
  // reader answerable for the money, seeing that a question was answered, by a
  // named person, on a date, is the segregation-of-duties half of the report.
  get listResolvedSince() { return db.prepare(`
    SELECT i.*, m.slug AS resolved_by_slug
    FROM reconciliation_issues i
    LEFT JOIN members m ON m.id = i.resolved_by_member_id
    WHERE i.status = 'resolved' AND i.resolved_at >= ?
    ORDER BY i.resolved_at DESC
  `); },

  get countOutstanding() { return db.prepare(`
    SELECT COUNT(*) AS c FROM reconciliation_issues WHERE status = 'outstanding'
  `); },

  // The most recently resolved issue carrying the same dedup key as a new
  // finding, keyed exactly as the outstanding dedup index is. The pass compares
  // its recorded figures with the new finding: unchanged, the finding is a
  // carried-forward reconciling item an administrator already explained;
  // changed, it is a new discrepancy.
  get findLatestResolvedByDedupKey() { return db.prepare(`
    SELECT i.id, i.issue_type, i.payment_id, i.details_json, i.resolved_at,
           i.resolution_notes, m.slug AS resolved_by_slug
    FROM reconciliation_issues i
    LEFT JOIN members m ON m.id = i.resolved_by_member_id
    WHERE i.status = 'resolved'
      AND i.issue_type = ?
      AND COALESCE(i.payment_id, '') = COALESCE(?, '')
      AND COALESCE(i.stripe_payment_intent_id, '') = COALESCE(?, '')
      AND COALESCE(i.stripe_subscription_id, '') = COALESCE(?, '')
      AND COALESCE(i.stripe_invoice_id, '') = COALESCE(?, '')
      AND COALESCE(i.subscription_record_id, '') = COALESCE(?, '')
    ORDER BY i.resolved_at DESC, i.id DESC
    LIMIT 1
  `); },

  // One issue with its resolver's handle, in the shape the queue lists, for
  // answering a repeated resolve with who resolved it and when, and for showing
  // an issue whose note was refused when the listed page does not hold it.
  get findByIdWithResolver() { return db.prepare(`
    SELECT i.*, m.slug AS resolved_by_slug
    FROM reconciliation_issues i
    LEFT JOIN members m ON m.id = i.resolved_by_member_id
    WHERE i.id = ?
  `); },

  // Resolved rows past their retention window are cleared by the cleanup pass;
  // an outstanding row is never purged, however old, because it still needs an
  // administrator's decision.
  get deleteExpiredResolved() { return db.prepare(`
    DELETE FROM reconciliation_issues
    WHERE status = 'resolved' AND expires_at IS NOT NULL AND expires_at <= ?
  `); },
};

/** Admin All Payments listing. The filter set is open-ended, so the SQL is
 *  assembled per call rather than kept as one prepared statement with a dozen
 *  always-bound placeholders. */
export interface AdminPaymentFilters {
  paymentType?: string;
  status?: string;
  /** The member ids an admin's member-search handle resolved to. An empty array
   *  means the handle matched no member and the search returns nothing, distinct
   *  from `undefined`, which means no member filter was applied. */
  memberIds?: string[];
  reference?: string;
  createdFrom?: string;
  createdTo?: string;
  /** The event a registration fee was taken for. A payment reaches its event
   *  through the registration that references it; payments stay denormalised. */
  eventId?: string;
}

/** The registration a payment settles, and through it the event. LEFT because
 *  only a registration fee has one: a donation or a membership joins to nothing
 *  and must still appear in the list. The partial unique index on
 *  `registrations.payment_id` is what keeps this join one-to-at-most-one, so it
 *  cannot multiply a payment into several rows. */
const ADMIN_PAYMENT_EVENT_JOIN = `
  LEFT JOIN registrations reg ON reg.payment_id = p.id
  LEFT JOIN events ev ON ev.id = reg.event_id
  LEFT JOIN tags evt ON evt.id = ev.hashtag_tag_id
`;

/**
 * Sort keys the All Payments view offers, mapped to the SQL that orders by them.
 * A whitelist rather than interpolated input: the sort key arrives in the query
 * string, and ORDER BY cannot be parameterised, so an unknown key falls back to
 * the default instead of reaching the statement.
 *
 * Every ordering ends in `p.id` so the sequence is total. Without it, rows
 * tying on the chosen column order arbitrarily between calls, and a tie
 * spanning a page boundary can show the same payment on two pages while another
 * never appears at all.
 */
const ADMIN_PAYMENT_SORTS: Record<string, string> = {
  date_desc: 'p.created_at DESC, p.id DESC',
  date_asc: 'p.created_at ASC, p.id ASC',
  type_desc: 'p.payment_type DESC, p.created_at DESC, p.id DESC',
  type_asc: 'p.payment_type ASC, p.created_at DESC, p.id DESC',
  amount_desc: 'p.amount_cents DESC, p.created_at DESC, p.id DESC',
  amount_asc: 'p.amount_cents ASC, p.created_at DESC, p.id DESC',
  status_desc: 'p.status DESC, p.created_at DESC, p.id DESC',
  status_asc: 'p.status ASC, p.created_at DESC, p.id DESC',
  // A payment with no member sorts last either way rather than leading the
  // ascending page with a block of nulls an administrator has to scroll past.
  member_desc: 'm.display_name IS NULL, m.display_name COLLATE NOCASE DESC, p.created_at DESC, p.id DESC',
  member_asc: 'm.display_name IS NULL, m.display_name COLLATE NOCASE ASC, p.created_at DESC, p.id DESC',
  event_desc: 'ev.title IS NULL, ev.title DESC, p.created_at DESC, p.id DESC',
  event_asc: 'ev.title IS NULL, ev.title ASC, p.created_at DESC, p.id DESC',
  // Ordered on the same value the column displays, which falls back through the
  // provider identifiers to the payment's own id. Sorting on the raw intent
  // alone would scatter every renewal and every unstarted checkout, the two
  // cases that have no intent, into one indistinguishable block.
  reference_desc:
    'COALESCE(p.stripe_payment_intent_id, p.stripe_subscription_id, p.id) DESC, p.id DESC',
  reference_asc:
    'COALESCE(p.stripe_payment_intent_id, p.stripe_subscription_id, p.id) ASC, p.id ASC',
};

export const ADMIN_PAYMENT_DEFAULT_SORT = 'date_desc';

/** Resolves a caller-supplied sort key to its ORDER BY clause, falling back to
 *  the default for anything not on the whitelist. */
export function adminPaymentOrderBy(sort: string | undefined): string {
  return ADMIN_PAYMENT_SORTS[sort ?? ''] ?? ADMIN_PAYMENT_SORTS[ADMIN_PAYMENT_DEFAULT_SORT];
}

export function isAdminPaymentSort(sort: string): boolean {
  return Object.prototype.hasOwnProperty.call(ADMIN_PAYMENT_SORTS, sort);
}

function buildAdminPaymentClauses(f: AdminPaymentFilters): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (f.paymentType) { clauses.push('p.payment_type = ?'); params.push(f.paymentType); }
  if (f.status) { clauses.push('p.status = ?'); params.push(f.status); }
  if (f.memberIds) {
    if (f.memberIds.length === 0) {
      // A member handle that resolved to nobody returns no payments rather than
      // silently dropping the filter and listing every member's.
      clauses.push('1 = 0');
    } else {
      clauses.push(`p.member_id IN (${f.memberIds.map(() => '?').join(', ')})`);
      params.push(...f.memberIds);
    }
  }
  if (f.createdFrom) { clauses.push('p.created_at >= ?'); params.push(f.createdFrom); }
  if (f.createdTo) { clauses.push('p.created_at < ?'); params.push(f.createdTo); }
  if (f.eventId) { clauses.push('reg.event_id = ?'); params.push(f.eventId); }
  if (f.reference) {
    clauses.push(
      '(p.id = ? OR p.stripe_payment_intent_id = ? OR p.stripe_checkout_session_id = ? OR p.stripe_subscription_id = ? OR p.stripe_invoice_id = ?)',
    );
    params.push(f.reference, f.reference, f.reference, f.reference, f.reference);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function queryAdminPayments(
  filters: AdminPaymentFilters,
  limit: number,
  offset: number,
  sort?: string,
): Record<string, unknown>[] {
  const { where, params } = buildAdminPaymentClauses(filters);
  return db.prepare(`
    SELECT p.*,
           -- No payer link for a payment with no member, or for a payer still
           -- onboarding, who is never named on an admin page.
           CASE WHEN ${notPendingSql('m')} THEN m.slug END AS member_slug,
           CASE WHEN ${notPendingSql('m')} THEN m.display_name END AS member_display_name,
           ev.id AS event_id, ev.title AS event_title, ev.status AS event_status,
           evt.tag_normalized AS event_tag
    FROM payments p
    LEFT JOIN members m ON m.id = p.member_id
    ${ADMIN_PAYMENT_EVENT_JOIN}
    ${where}
    ORDER BY ${adminPaymentOrderBy(sort)}
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as Record<string, unknown>[];
}

/** The events that actually have payments against them, for the list's event
 *  filter. Derived from the payments themselves rather than the whole event
 *  catalogue, so the filter never offers an option that returns nothing. */
export function listAdminPaymentEventOptions(): Record<string, unknown>[] {
  return db.prepare(`
    SELECT DISTINCT ev.id AS event_id, ev.title AS event_title, ev.start_date AS start_date
    FROM payments p
    INNER JOIN registrations reg ON reg.payment_id = p.id
    INNER JOIN events ev ON ev.id = reg.event_id
    ORDER BY ev.start_date DESC, ev.title ASC
  `).all() as Record<string, unknown>[];
}

/** Admin payment detail by primary key. Distinct from the reference filter,
 *  which matches several provider-id columns and would resolve a value that
 *  collides with another row's provider id to the wrong payment. */
export function findAdminPaymentById(paymentId: string): Record<string, unknown> | undefined {
  return db.prepare(`
    SELECT p.*,
           CASE WHEN ${notPendingSql('m')} THEN m.slug END AS member_slug,
           ev.id AS event_id, ev.title AS event_title, ev.status AS event_status,
           evt.tag_normalized AS event_tag
    FROM payments p
    LEFT JOIN members m ON m.id = p.member_id
    ${ADMIN_PAYMENT_EVENT_JOIN}
    WHERE p.id = ?
  `).get(paymentId) as Record<string, unknown> | undefined;
}

export function countAdminPayments(filters: AdminPaymentFilters): number {
  const { where, params } = buildAdminPaymentClauses(filters);
  // Carries the same joins as the listing even though it selects no column from
  // them: the event filter's clause names the registration, and a count built
  // over a narrower FROM would disagree with the rows the page then shows.
  const row = db.prepare(`
    SELECT COUNT(*) AS total
    FROM payments p
    LEFT JOIN members m ON m.id = p.member_id
    ${ADMIN_PAYMENT_EVENT_JOIN}
    ${where}
  `).get(...params) as { total: number };
  return row.total;
}

export function queryReconciliationIssues(
  status: 'outstanding' | 'resolved' | null,
  limit: number,
  offset: number,
  // Newest first suits someone checking what just came in; oldest first is what
  // the person answerable for the money needs, because the figure that matters
  // on an exceptions queue is how long the worst one has been waiting. An order
  // cannot be parameterised into a prepared statement, so this is a boolean the
  // caller has already narrowed rather than a string reaching the SQL.
  oldestFirst = false,
): Record<string, unknown>[] {
  const where = status ? 'WHERE r.status = ?' : '';
  const params = status ? [status] : [];
  const order = oldestFirst
    ? 'ORDER BY r.created_at ASC, r.id ASC'
    : 'ORDER BY r.created_at DESC, r.id DESC';
  return db.prepare(`
    SELECT r.*, m.slug AS resolved_by_slug
    FROM reconciliation_issues r
    LEFT JOIN members m ON m.id = r.resolved_by_member_id
    ${where}
    ${order}
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as Record<string, unknown>[];
}

/** The moment the oldest unresolved discrepancy was raised, or null when there
 *  are none. One figure, so the page can lead with how long the longest-waiting
 *  money question has been open rather than making someone page to the end of
 *  the list to find out. */
export function oldestOutstandingReconciliationIssueAt(): string | null {
  const row = db.prepare(`
    SELECT MIN(created_at) AS oldest FROM reconciliation_issues
    WHERE status = 'outstanding'
  `).get() as { oldest: string | null };
  return row.oldest;
}

export function countReconciliationIssues(status: 'outstanding' | 'resolved' | null): number {
  const where = status ? 'WHERE status = ?' : '';
  const params = status ? [status] : [];
  const row = db.prepare(`
    SELECT COUNT(*) AS total FROM reconciliation_issues ${where}
  `).get(...params) as { total: number };
  return row.total;
}

export const recurringDonationSubscriptionTransitions = {
  get insertTransition() { return db.prepare(`
    INSERT INTO recurring_donation_subscription_transitions (
      id, created_at, created_by,
      recurring_subscription_id, member_id,
      stripe_event_id, stripe_subscription_id, stripe_invoice_id,
      event_type, lifecycle_event_code,
      old_status, new_status, occurred_at, reason_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `); },

  // Whether a charge the provider raised after the given time has collected on
  // this gift, judged by the provider's event times rather than arrival order.
  get findChargeSucceededAfter() { return db.prepare(`
    SELECT 1
    FROM recurring_donation_subscription_transitions AS t
    INNER JOIN stripe_events AS e ON e.event_id = t.stripe_event_id
    WHERE t.recurring_subscription_id = ?
      AND t.lifecycle_event_code = 'charge_succeeded'
      AND e.stripe_created > ?
    LIMIT 1
  `); },

  get listBySubscription() { return db.prepare(`
    SELECT * FROM recurring_donation_subscription_transitions
    WHERE recurring_subscription_id = ?
    ORDER BY occurred_at
  `); },
};

export const memberPaymentObligations = {
  // The most recent membership purchase this member started that did not
  // settle, and which they still have nothing to show for. Bounded to one row
  // because the member needs a way back in, not a list of past attempts.
  //
  // A declined attempt inside a live checkout leaves the row pending on
  // purpose, because the buyer may still try another card on the provider's
  // page, and surfacing that as an obligation would nag someone who is
  // mid-purchase. Once that checkout closes unpaid the row reads canceled, as
  // one simply abandoned does, so the declined attempt on the transition ledger
  // is what tells the two apart. A later purchase that went through settles it.
  get lastFailedMembershipPurchase() { return db.prepare(`
    SELECT p.id, p.created_at, p.purchased_tier_status, p.amount_cents, p.currency
    FROM payments AS p
    WHERE p.member_id = ?
      AND p.payment_type = 'membership'
      AND p.purchased_tier_status IS NOT NULL
      AND (
        p.status = 'failed'
        OR (p.status = 'canceled' AND EXISTS (
          SELECT 1 FROM payment_status_transitions AS t
          WHERE t.payment_id = p.id AND t.event_type = 'payment_intent.payment_failed'
        ))
      )
      AND NOT EXISTS (
        SELECT 1 FROM payments AS later
        WHERE later.member_id = p.member_id
          AND later.payment_type = 'membership'
          AND later.status IN ('succeeded', 'refunded')
          AND later.created_at >= p.created_at
      )
    ORDER BY p.created_at DESC, p.id DESC
    LIMIT 1
  `); },

  // A recurring donation the provider could not collect on. Past due rather
  // than canceled: the provider is still retrying on its own dunning schedule,
  // so this clears itself when it collects or gives up. A member whose card
  // expired or changed updates it through the link in the provider's own mail.
  // One the member has already cancelled asks nothing more of them, though it
  // stays past due until the provider's own event records its end.
  get pastDueRecurringDonation() { return db.prepare(`
    SELECT id, amount_cents, currency, failure_count
    FROM recurring_donation_subscriptions
    WHERE member_id = ? AND status = 'past_due' AND cancel_requested_at IS NULL
    ORDER BY status_updated_at DESC, id DESC
    LIMIT 1
  `); },
};

export const paymentMoneyHistory = {
  // Everything that moved money on a payment after it settled, for the admin
  // detail page.
  //
  // A partial refund and a dispute never touch the payment row
  // by design: the status machine is monotonic and only a full refund reaches
  // the terminal state. The audit ledger is therefore the only place that
  // history exists, and without it the detail page shows a settled payment at
  // its full original amount with nothing to say money went back.
  //
  // Two arms because these events key on different entities. A refund is
  // recorded against the payment itself; a dispute is recorded against the
  // provider's dispute object and names the payment only in its metadata, so it
  // is reached by the intent id instead. UNION rather than OR so each arm can
  // use its own index. A rejected payout is not here: a payout carries many
  // payments, names none of them, and is read in the audit log viewer. Nor is a
  // canceled checkout, where no money was ever taken.
  get forPayment() { return db.prepare(`
    SELECT occurred_at, action_type, reason_text, metadata_json
    FROM audit_entries
    WHERE entity_type = 'payment' AND entity_id = ?
      AND action_type IN (
        'payment.refunded', 'payment.partially_refunded', 'payment.refund_not_returned'
      )
    UNION ALL
    SELECT occurred_at, action_type, reason_text, metadata_json
    FROM audit_entries
    WHERE category = 'payments'
      AND action_type IN (
        'payment.dispute_opened', 'payment.dispute_updated', 'payment.dispute_closed',
        'payment.dispute_funds_withdrawn', 'payment.dispute_funds_reinstated'
      )
      AND json_extract(metadata_json, '$.stripe_payment_intent_id') = ?
    ORDER BY occurred_at ASC
  `); },
};

/** The All Payments filters a period total honours beside its date range, so
 *  a total shown under a filtered list counts the rows that list selects. */
export type PeriodTotalFilters = Omit<AdminPaymentFilters, 'createdFrom' | 'createdTo'>;

/** The WHERE clauses a period total shares with the All Payments listing: the
 *  range plus whatever filters the reader chose. Built per call because the
 *  filter set is open-ended, the same as the listing's own query. */
function periodTotalClauses(
  fromIso: string,
  toIso: string,
  filters: PeriodTotalFilters,
): { where: string; params: unknown[] } {
  const { where, params } = buildAdminPaymentClauses({
    ...filters,
    createdFrom: fromIso,
    createdTo: toIso,
  });
  return { where: where.replace(/^WHERE /, ''), params };
}

/**
 * Settled money over a range, grouped by what it was for and by its currency.
 * The one definition every surface's money figure uses, so the health page's
 * rolling window, the All Payments totals and each nightly report count the
 * same way.
 *
 * A fully refunded payment counts here, not just a succeeded one. The money
 * genuinely arrived and then genuinely went back, so it belongs in both the
 * received column and the returned column. Counting the refund without the
 * receipt would drive the net figure below zero and report the organization
 * as having paid out money it never took.
 *
 * Real money only. Production is proven with the provider in test mode before
 * it goes live, so rehearsal charges sit in this same table; a total that swept
 * them in would overstate what the organization actually took. A row predating
 * the mode column reads NULL and is excluded for the same reason it is never
 * badged as real: it cannot be shown to be real money. The excluded rows are
 * counted separately so the exclusion is disclosed rather than silent.
 */
export function queryPeriodGrossByType(
  fromIso: string,
  toIso: string,
  filters: PeriodTotalFilters = {},
): Array<{ payment_type: string; currency: string; n: number; total_cents: number }> {
  const { where, params } = periodTotalClauses(fromIso, toIso, filters);
  return db.prepare(`
    SELECT p.payment_type, p.currency,
           COUNT(*)            AS n,
           SUM(p.amount_cents) AS total_cents
    FROM payments p
    ${ADMIN_PAYMENT_EVENT_JOIN}
    WHERE p.status IN ('succeeded', 'refunded')
      AND p.provider_livemode = 1
      AND ${where}
    GROUP BY p.payment_type, p.currency
    ORDER BY p.payment_type, p.currency
  `).all(...params) as Array<{ payment_type: string; currency: string; n: number; total_cents: number }>;
}

/** What the totals above left out, so the report can say so on its face. A
 *  reader who is told the figure covers real money only, and how many rows that
 *  set aside, can act on it; one shown a silently reduced total cannot. */
export function queryPeriodExcludedFromTotals(
  fromIso: string,
  toIso: string,
  filters: PeriodTotalFilters = {},
): Array<{ mode: string; n: number }> {
  const { where, params } = periodTotalClauses(fromIso, toIso, filters);
  return db.prepare(`
    SELECT CASE WHEN p.provider_livemode IS NULL THEN 'unknown' ELSE 'test' END AS mode,
           COUNT(*) AS n
    FROM payments p
    ${ADMIN_PAYMENT_EVENT_JOIN}
    WHERE p.status IN ('succeeded', 'refunded')
      AND (p.provider_livemode IS NULL OR p.provider_livemode = 0)
      AND ${where}
    GROUP BY mode
  `).all(...params) as Array<{ mode: string; n: number }>;
}

/** Every refund, and every refund the bank rejected, on a payment in the range,
 *  flat and in the order they happened at the provider, which does not promise
 *  to deliver them in that order, for the service to aggregate.
 *  Deliberately not summed here: the provider reports a cumulative refunded
 *  figure per charge, so a partial refund followed by a full one produces two
 *  audit rows describing overlapping money, and adding them would overstate what
 *  went back. Deciding that is a business rule and belongs above this layer.
 *  Real money only, matching the gross query: netting a rehearsal refund against
 *  real gross would understate revenue as surely as counting a rehearsal charge
 *  would overstate it. */
export function queryPeriodRefundFacts(
  fromIso: string,
  toIso: string,
  filters: PeriodTotalFilters = {},
): Array<{
  id: string; payment_type: string; currency: string; amount_cents: number;
  action_type: string; refunded_amount_cents: number | null;
  rejected_refund_id: string | null; rejected_amount_cents: number | null;
}> {
  const { where, params } = periodTotalClauses(fromIso, toIso, filters);
  return db.prepare(`
    SELECT p.id, p.payment_type, p.currency, p.amount_cents,
           a.action_type,
           json_extract(a.metadata_json, '$.refunded_amount_cents') AS refunded_amount_cents,
           json_extract(a.metadata_json, '$.stripe_refund_id') AS rejected_refund_id,
           json_extract(a.metadata_json, '$.amount_cents') AS rejected_amount_cents
    FROM audit_entries a
    JOIN payments p ON p.id = a.entity_id
    LEFT JOIN stripe_events se ON se.event_id = json_extract(a.metadata_json, '$.stripe_event_id')
    ${ADMIN_PAYMENT_EVENT_JOIN}
    WHERE a.entity_type = 'payment'
      AND a.action_type IN (
        'payment.refunded', 'payment.partially_refunded', 'payment.refund_not_returned'
      )
      AND p.provider_livemode = 1
      AND ${where}
    ORDER BY COALESCE(se.stripe_created, a.occurred_at), a.action_type = 'payment.refund_not_returned', a.id
  `).all(...params) as Array<{
    id: string; payment_type: string; currency: string; amount_cents: number;
    action_type: string; refunded_amount_cents: number | null;
    rejected_refund_id: string | null; rejected_amount_cents: number | null;
  }>;
}

export const stripeEvents = {
  // Idempotency primitive: PRIMARY KEY (event_id) makes INSERT OR IGNORE a
  // no-op on redelivery. A mutating handler claims the id INSIDE the same
  // transaction as the state change it guards and short-circuits on changes=0,
  // so a processing failure rolls the claim back and the provider's redelivery
  // re-runs the whole unit cleanly. A no-op path (a duplicate, or an event type
  // with no handler) records the id outside any transaction, for the
  // received-event trail.
  get insertEventOrIgnore() { return db.prepare(`
    INSERT OR IGNORE INTO stripe_events
      (event_id, created_at, event_type, stripe_created, processed_at)
    VALUES (?, ?, ?, ?, ?)
  `); },

  get findByEventId() { return db.prepare(`
    SELECT * FROM stripe_events WHERE event_id = ?
  `); },

  // The most recent delivery this platform actually processed. The admin health
  // view reads it to answer "are webhooks arriving at all", which a failure
  // count cannot: an endpoint the provider has disabled produces no failures
  // and no successes, and silence is the symptom.
  get lastProcessedAt() { return db.prepare(`
    SELECT MAX(processed_at) AS last_processed_at FROM stripe_events
  `); },
};

export const stripeWebhookFailures = {
  // Increment-in-place, so the row count is bounded by the clock rather than by
  // whatever is POSTing at the public endpoint. ON CONFLICT keys on the
  // (bucket_start, reason) primary key: the first rejection in a bucket inserts
  // it, every later one adds to it.
  get recordFailure() { return db.prepare(`
    INSERT INTO stripe_webhook_failures
      (bucket_start, reason, failure_count, first_seen_at, last_seen_at,
       last_event_type, last_event_id, expires_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    ON CONFLICT(bucket_start, reason) DO UPDATE SET
      failure_count   = failure_count + 1,
      last_seen_at    = excluded.last_seen_at,
      -- Keeps the last identified delivery rather than blanking it: a later
      -- unparseable rejection in the same bucket should not erase the event id
      -- an earlier one managed to state.
      last_event_type = COALESCE(excluded.last_event_type, last_event_type),
      last_event_id   = COALESCE(excluded.last_event_id, last_event_id)
  `); },

  // One row per reason over the window, so a reason with no failures reads as
  // absent and the service can render it as zero rather than omitting it.
  //
  // The event id comes from a correlated subquery rather than MAX(), because
  // MAX() over an id column returns the alphabetically greatest one and a
  // provider event id is random, not ordered. Taken as a second aggregate it
  // would also be free to come from a different bucket than MAX(last_seen_at),
  // and the two are rendered side by side as though they describe one delivery.
  // Ordering by last_seen_at and skipping rows that never carried an id gives
  // the id of the most recent identified failure, which is the one an
  // administrator would look up.
  //
  // The window start binds twice: once for the outer scan and once inside the
  // subquery, which cannot see the outer WHERE.
  get countsInWindow() { return db.prepare(`
    SELECT f.reason,
           SUM(f.failure_count) AS n,
           MAX(f.last_seen_at)  AS last_seen_at,
           (SELECT g.last_event_id
              FROM stripe_webhook_failures g
             WHERE g.reason = f.reason
               AND g.bucket_start >= ?
               AND g.last_event_id IS NOT NULL
             -- No id column here: the primary key is (bucket_start, reason) and
             -- reason is already fixed by the clause above, so bucket_start is
             -- what makes this order total.
             ORDER BY g.last_seen_at DESC, g.bucket_start DESC
             LIMIT 1)          AS last_event_id
    FROM stripe_webhook_failures f
    WHERE f.bucket_start >= ?
    GROUP BY f.reason
  `); },

  get deleteExpired() { return db.prepare(`
    DELETE FROM stripe_webhook_failures WHERE expires_at <= ?
  `); },
};

export const sesEvents = {
  // Idempotency primitive: PRIMARY KEY (message_id) makes INSERT OR IGNORE a
  // no-op on SNS redelivery. The feedback service inserts first inside its
  // transaction and short-circuits on changes=0, so a redelivered bounce or
  // complaint does not re-flip status or append duplicate audit rows.
  //
  // The mail identifier and the outbox row it resolved to travel with the claim,
  // because they are facts about the notification being recorded and there is no
  // second write to this row: it is inserted once and never updated.
  get insertEventOrIgnore() { return db.prepare(`
    INSERT OR IGNORE INTO ses_events
      (message_id, created_at, event_type, processed_at, recipient_count,
       mail_message_id, outbox_email_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `); },

  // Feedback volume over a recent window, one row per notification type, so the
  // health view can express bounces and complaints as a share of what was sent
  // in the same window. Summed over recipients rather than counted over rows:
  // the idempotency claim guarantees one row per processed notification, and one
  // notification can name several bounced addresses, so counting rows reports
  // fewer bounces than actually happened.
  get countByTypeSince() { return db.prepare(`
    SELECT event_type, SUM(recipient_count) AS n
    FROM ses_events
    WHERE created_at >= ?
    GROUP BY event_type
  `); },
};

// Symbolic-grammar observational layer (loaded by freestyle/loaders/26_load_symbolic_grammar.py).
// Each statement returns full rows keyed by column name; symbolicGrammarService
// maps them to its typed structures at read time.
export const symbolicGrammar = {
  get equivalenceClusters() { return db.prepare(`SELECT * FROM symbolic_equivalence_clusters`); },
  get movementArchetypes()  { return db.prepare(`SELECT * FROM symbolic_movement_archetypes`); },
  get topologyGroups()      { return db.prepare(`SELECT * FROM symbolic_topology_groups`); },
  get modifierGroups()      { return db.prepare(`SELECT * FROM symbolic_modifier_groups`); },
  get glossaryCrosslinks()  { return db.prepare(`SELECT * FROM symbolic_glossary_crosslinks`); },
};

let helperTransactionOpen = false;

// SQLite ends the transaction itself on some failures, a full disk among them.
// Rolling back again would throw, and that error would hide the real one.
function rollbackHelperTransaction(): void {
  try {
    if (db.inTransaction) db.exec('ROLLBACK');
  } finally {
    helperTransactionOpen = false;
  }
}

function isThenable(value: unknown): value is Promise<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function transaction<T>(work: () => T, timeoutMs = TRANSACTION_TIMEOUT_MS): T {
  if (helperTransactionOpen) {
    throw new Error('Nested transactions are not supported by the db.ts transaction helper.');
  }

  const startedAt = Date.now();

  db.exec('BEGIN IMMEDIATE');
  helperTransactionOpen = true;

  try {
    const result = work();

    if (isThenable(result)) {
      rollbackHelperTransaction();
      throw new TypeError(
        'db.ts transaction callbacks must be synchronous and must not return a Promise.',
      );
    }

    if (Date.now() - startedAt > timeoutMs) {
      rollbackHelperTransaction();
      throw new Error(`SQLite transaction exceeded ${timeoutMs}ms timeout.`);
    }

    db.exec('COMMIT');
    helperTransactionOpen = false;

    return result;
  } catch (error) {
    if (helperTransactionOpen) {
      rollbackHelperTransaction();
    }

    throw error;
  }
}

/**
 * Run `work` inside a transaction that is always rolled back, and return what
 * it computed. For reading the state a set of writes would produce without
 * keeping any of them: the onboarding wizard replays the answers a prospective
 * member holds through the same writers that will apply them at completion,
 * reads the result, and leaves the database as it was. Nothing persists,
 * whether `work` returns or throws.
 */
export function rehearse<T>(work: () => T): T {
  if (helperTransactionOpen) {
    throw new Error('Nested transactions are not supported by the db.ts transaction helper.');
  }
  db.exec('BEGIN IMMEDIATE');
  helperTransactionOpen = true;
  try {
    const result = work();
    if (isThenable(result)) {
      throw new TypeError(
        'db.ts rehearse callbacks must be synchronous and must not return a Promise.',
      );
    }
    return result;
  } finally {
    rollbackHelperTransaction();
  }
}

let savepointSeq = 0;

/**
 * Run `work` under a savepoint inside the open helper transaction: a throw
 * undoes only what `work` wrote, then propagates, and the surrounding
 * transaction carries on. Lets one step of a larger transaction fail alone.
 */
export function savepoint<T>(work: () => T): T {
  if (!helperTransactionOpen) {
    throw new Error('savepoint() must run inside an open transaction.');
  }
  const name = `sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = work();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    // The savepoint is already gone when SQLite ended the whole transaction.
    if (db.inTransaction) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
    }
    throw error;
  }
}

/** Whether the db.ts transaction helper currently has a transaction open. */
export function inTransaction(): boolean {
  return helperTransactionOpen;
}

// ---------------------------------------------------------------------------
// Copy of the production database
// ---------------------------------------------------------------------------
//
// The copy builder runs in a process whose connection here is opened on a
// fresh, empty file, with the snapshot it copies from attached beside it under
// the schema name `snapshot`. Every statement below reads the snapshot and
// writes the fresh file; none reaches the live database, which the builder
// only ever reads through a backup. Table and column names come from the
// column register and are checked against a plain identifier shape before they
// are spliced into SQL.

const COPY_SNAPSHOT_SCHEMA = 'snapshot';
const COPY_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function copyIdent(name: string): string {
  if (!COPY_IDENTIFIER.test(name)) {
    throw new Error(`production copy: '${name}' is not a plain table or column name`);
  }
  return `"${name}"`;
}

// A row that names a payment-provider object by its identifier: a payout,
// dispute, refund or payment intent, recorded under a provider entity type.
const COPY_PROVIDER_ENTITY_ROW = `entity_type LIKE 'stripe\\_%' ESCAPE '\\'`;

// A provider identifier replaced by a placeholder naming the row it sits on,
// for a column a unique index reads as a value: one shared placeholder, or a
// cleared value, would make rows told apart only by it identical. NULL stays
// NULL, so a row that named nothing still names nothing.
function copyPerRowPlaceholder(column: string): string {
  return `CASE WHEN ${copyIdent(column)} IS NULL THEN NULL ELSE '${PROVIDER_ID_PLACEHOLDER}:' || id END`;
}

/**
 * The value a copy writes for each column the register marks `rewrite`, as an
 * expression over the snapshot row. The register states why for each one; a
 * test holds the two in step, so a rewrite in one has an expression here.
 */
export const PRODUCTION_COPY_REWRITES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  audit_entries: {
    entity_id: `CASE WHEN ${COPY_PROVIDER_ENTITY_ROW} THEN '${PROVIDER_ID_PLACEHOLDER}' ELSE entity_id END`,
    metadata_json: 'copy_strip_provider_ids(metadata_json)',
  },
  members: {
    password_hash: `CASE WHEN password_hash IS NULL THEN NULL ELSE '${NEVER_VERIFYING_PASSWORD_HASH}' END`,
  },
  outbox_emails: {
    // Unsent rows are left behind by the row filter, so every row reaching the
    // copy was sent and keeps its recipient.
    recipient_email: 'recipient_email',
    body_text: `CASE WHEN template_key IN (${TOKEN_LINK_TEMPLATE_SQL}) THEN NULL ELSE body_text END`,
  },
  payment_status_transitions: {
    metadata_json: 'copy_strip_provider_ids(metadata_json)',
  },
  payments: {
    metadata_json: 'copy_strip_provider_ids(metadata_json)',
  },
  reconciliation_issues: {
    // Per row, so outstanding issues told apart only by these stay distinct
    // under the dedup index.
    stripe_payment_intent_id: copyPerRowPlaceholder('stripe_payment_intent_id'),
    stripe_subscription_id: copyPerRowPlaceholder('stripe_subscription_id'),
    stripe_invoice_id: copyPerRowPlaceholder('stripe_invoice_id'),
    details_json: 'copy_strip_provider_ids(details_json)',
  },
  recurring_donation_subscription_transitions: {
    stripe_subscription_id: `'${PROVIDER_ID_PLACEHOLDER}'`,
    metadata_json: 'copy_strip_provider_ids(metadata_json)',
  },
  recurring_donation_subscriptions: {
    status: `CASE WHEN status IN ('active', 'past_due') THEN 'canceled' ELSE status END`,
  },
  system_config: {
    value_json: `CASE WHEN config_key = 'post_cutover' THEN '0' ELSE value_json END`,
  },
  system_job_runs: {
    details_json: 'copy_strip_provider_ids(details_json)',
  },
  work_queue_items: {
    entity_id: `CASE WHEN ${COPY_PROVIDER_ENTITY_ROW} THEN '${PROVIDER_ID_PLACEHOLDER}' ELSE entity_id END`,
    detail_text: `CASE WHEN ${COPY_PROVIDER_ENTITY_ROW} THEN NULL ELSE detail_text END`,
  },
};

/** Rows a copy leaves behind, per table: only rows matching the filter are copied. */
export const PRODUCTION_COPY_ROW_FILTERS: Readonly<Record<string, string>> = {
  // An unsent message is not copied, so nothing in a copy can deliver it.
  outbox_emails: `status = 'sent'`,
};

/**
 * What must be absent from a finished copy, each as a condition that counts
 * the offending rows. The builder refuses to finish while any count is above
 * zero. JSON columns are checked separately, value by value.
 */
export const PRODUCTION_COPY_RESIDUE_CHECKS: ReadonlyArray<{ label: string; table: string; offending: string }> = [
  { label: 'a password hash that could verify', table: 'members',
    offending: `password_hash IS NOT NULL AND password_hash <> '${NEVER_VERIFYING_PASSWORD_HASH}'` },
  { label: 'an unsent message', table: 'outbox_emails', offending: `status <> 'sent'` },
  { label: 'a sent body carrying a one-time link', table: 'outbox_emails',
    offending: `body_text IS NOT NULL AND (template_key IN (${TOKEN_LINK_TEMPLATE_SQL})
      OR body_text LIKE '%/verify?t=%' OR body_text LIKE '%/password/reset?t=%'
      OR body_text LIKE '%/verify/%' OR body_text LIKE '%/password/reset/%')` },
  { label: 'a provider object named in the audit log', table: 'audit_entries',
    offending: `${COPY_PROVIDER_ENTITY_ROW} AND entity_id <> '${PROVIDER_ID_PLACEHOLDER}'` },
  { label: 'a provider object named in the work queue', table: 'work_queue_items',
    offending: `${COPY_PROVIDER_ENTITY_ROW} AND (entity_id <> '${PROVIDER_ID_PLACEHOLDER}' OR detail_text IS NOT NULL)` },
  { label: 'a provider object named on a reconciliation issue', table: 'reconciliation_issues',
    offending: ['stripe_payment_intent_id', 'stripe_subscription_id', 'stripe_invoice_id']
      .map((c) => `(${c} IS NOT NULL AND ${c} <> '${PROVIDER_ID_PLACEHOLDER}:' || id)`).join(' OR ') },
  { label: 'a subscription still billing', table: 'recurring_donation_subscriptions',
    offending: `status IN ('active', 'past_due')` },
  { label: 'a subscription ledger row naming a provider subscription',
    table: 'recurring_donation_subscription_transitions',
    offending: `stripe_subscription_id <> '${PROVIDER_ID_PLACEHOLDER}'` },
  { label: 'a cutover marker reading complete', table: 'system_config',
    offending: `config_key = 'post_cutover' AND value_json <> '0'` },
];

export interface CopySnapshotObject {
  type: 'table' | 'index' | 'view' | 'trigger';
  name: string;
  tbl_name: string;
  sql: string;
}

export const productionCopy = {
  /** Tables, indexes, views and triggers in the connection's own file. */
  countOwnSchemaObjects(): number {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM main.sqlite_master`).get() as { n: number };
    return row.n;
  },

  attachSnapshot(path: string): void {
    db.prepare(`ATTACH DATABASE ? AS ${COPY_SNAPSHOT_SCHEMA}`).run(path);
  },

  detachSnapshot(): void {
    db.exec(`DETACH DATABASE ${COPY_SNAPSHOT_SCHEMA}`);
  },

  /**
   * Every object the snapshot's schema defines, in the order it was created,
   * leaving out the engine's own internal tables and its automatic indexes,
   * which carry no SQL and are rebuilt by their tables.
   */
  listSnapshotObjects(): CopySnapshotObject[] {
    return db.prepare(`
      SELECT type, name, tbl_name, sql
      FROM ${COPY_SNAPSHOT_SCHEMA}.sqlite_master
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      ORDER BY rowid
    `).all() as CopySnapshotObject[];
  },

  listSnapshotColumns(table: string): string[] {
    return (db.prepare(`SELECT name FROM pragma_table_info(?, ?) ORDER BY cid`)
      .all(table, COPY_SNAPSHOT_SCHEMA) as { name: string }[]).map((r) => r.name);
  },

  /** Run one object's definition, as the snapshot wrote it, in the fresh file. */
  createObject(sql: string): void {
    db.exec(sql);
  },

  /**
   * Foreign keys are off while tables load in an order that ignores them, and
   * checked in full once everything is in.
   */
  setForeignKeys(on: boolean): void {
    db.pragma(`foreign_keys = ${on ? 'ON' : 'OFF'}`);
  },

  registerFunctions(): void {
    db.function('copy_strip_provider_ids', { deterministic: true }, (json: unknown) =>
      stripProviderIds(json === null || json === undefined ? null : String(json)));
  },

  /** What the public snapshot's register calls: the site's own test of a club description. */
  registerSnapshotFunctions(): void {
    db.function('description_names_people', { deterministic: true }, (text: unknown) =>
      (descriptionMentionsIndividuals(String(text ?? '')) ? 1 : 0));
  },

  /** Copy one table's rows; each column takes the expression the plan gives it. */
  copyTable(table: string, columns: ReadonlyArray<{ name: string; expression: string }>, rowFilter: string | null): number {
    const names = columns.map((c) => copyIdent(c.name)).join(', ');
    const values = columns.map((c) => c.expression).join(', ');
    const where = rowFilter ? ` WHERE ${rowFilter}` : '';
    const info = db.prepare(
      `INSERT INTO main.${copyIdent(table)} (${names}) SELECT ${values} FROM ${COPY_SNAPSHOT_SCHEMA}.${copyIdent(table)}${where}`,
    ).run();
    return info.changes;
  },

  /** The whole load commits once, so a failure leaves no partly loaded copy. */
  inOneTransaction(work: () => void): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      work();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  },

  appendCopyMarker(id: string, at: string, valueJson: string, reason: string): void {
    db.prepare(`
      INSERT INTO system_config (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
    `).run(id, at, PRODUCTION_COPY_CONFIG_KEY, valueJson, at, reason);
  },

  countRows(table: string, condition: string | null): number {
    const where = condition ? ` WHERE ${condition}` : '';
    const row = db.prepare(`SELECT COUNT(*) AS n FROM main.${copyIdent(table)}${where}`).get() as { n: number };
    return row.n;
  },

  countNonNull(table: string, column: string): number {
    const row = db.prepare(
      `SELECT COUNT(*) AS n FROM main.${copyIdent(table)} WHERE ${copyIdent(column)} IS NOT NULL`,
    ).get() as { n: number };
    return row.n;
  },

  /** One column's values, read a row at a time so a large table is not held whole. */
  iterateColumn(table: string, column: string): IterableIterator<{ value: string | null }> {
    return db.prepare(`SELECT ${copyIdent(column)} AS value FROM main.${copyIdent(table)}`)
      .iterate() as IterableIterator<{ value: string | null }>;
  },

  integrityCheck(): string[] {
    return (db.pragma('integrity_check') as { integrity_check: string }[]).map((r) => r.integrity_check);
  },

  foreignKeyViolations(): number {
    return (db.pragma('foreign_key_check') as unknown[]).length;
  },

  /** Fold the write-ahead log in, so the finished copy is one self-contained file. */
  settleToSingleFile(): void {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
  },
};
