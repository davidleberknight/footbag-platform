/**
 * Test data factories.
 *
 * Each factory inserts one row with sensible defaults and returns the inserted ID.
 * Pass overrides to customize only the fields you care about.
 *
 * Cleanup: the temp DB is dropped in afterAll for the whole file, so per-row
 * cleanup is only needed when a test mutates shared state that a later test reads.
 * For mutation tests, use a fresh per-test DB or wrap in a transaction and roll back.
 */
import { createHash, randomUUID } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';
import { signJwtLocalSync } from './signJwt';
import { DAY_MS } from './clock';
import { STAGED_MODIFIER_BROWSE } from '../../freestyle/inputs/curator_content/freestyleOperators';

// Membership / identity / club row builders are defined once in the
// testkit subtree (the only src location permitted to compile SQL
// inline) so the persona harness and these test fixtures share a single
// row-building code path. Re-exported here so existing test imports of
// `../fixtures/factories` keep resolving unchanged.
import {
  insertMember,
  setOnboardingHeldAnswer,
  insertTag,
  insertFreeformTag,
  attachMediaTag,
  insertLegacyMember,
  insertHistoricalPerson,
  insertClub,
  insertClubLeader,
  insertClubBootstrapLeader,
  insertClubBootstrapLeaderSignal,
  insertMemberClubAffiliation,
  insertClubMemberReport,
  insertMemberLink,
  insertErasureLog,
  insertPersonaNamedGallery,
  insertPayment,
  insertRecurringDonationSubscription,
  insertMemberTierGrant,
  insertActivePlayerGrant,
  insertAuditEntry,
  insertWorkQueueItem,
  insertWorkQueueTopicOwner,
  insertMemberMessage,
  completeOnboarding,
  insertOnboardingTask,
  insertMailingListSubscription,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertNameVariant,
  insertGivenNameVariant,
  insertPaymentStatusTransition,
  insertActivePlayerReminderSent,
  insertCandidateCleanupResolution,
  insertClubCleanupClaim,
  createMemberAtTier,
  createTier0WithActivePlayer,
  createTier3WithUnderlying,
  insertMemberDeclaredAnchor,
  insertStripeEvent,
  insertStripeWebhookFailure,
  insertClubCleanupResolution,
  insertEvent,
  insertDiscipline,
  insertEventOrganizer,
  insertRegistration,
  insertRegistrationDisciplineSelection,
  insertEventRegistrationReminderSent,
  insertEventResultsReminderSent,
  insertEventResultsException,
  insertSystemJobRun,
  insertReconciliationIssue,
  insertMemberAnnouncement,
  insertNewsItem,
} from '../../src/testkit/personaRowBuilders';

export {
  insertMember,
  setOnboardingHeldAnswer,
  insertTag,
  insertFreeformTag,
  attachMediaTag,
  insertLegacyMember,
  insertHistoricalPerson,
  insertClub,
  insertClubLeader,
  insertClubBootstrapLeader,
  insertClubBootstrapLeaderSignal,
  insertMemberClubAffiliation,
  insertClubMemberReport,
  insertMemberLink,
  insertErasureLog,
  insertPersonaNamedGallery,
  insertPayment,
  insertRecurringDonationSubscription,
  insertMemberTierGrant,
  insertActivePlayerGrant,
  insertAuditEntry,
  insertWorkQueueItem,
  insertWorkQueueTopicOwner,
  insertMemberMessage,
  completeOnboarding,
  insertOnboardingTask,
  insertMailingListSubscription,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertNameVariant,
  insertGivenNameVariant,
  insertPaymentStatusTransition,
  insertActivePlayerReminderSent,
  insertCandidateCleanupResolution,
  insertClubCleanupClaim,
  createMemberAtTier,
  createTier0WithActivePlayer,
  createTier3WithUnderlying,
  insertMemberDeclaredAnchor,
  insertStripeEvent,
  insertStripeWebhookFailure,
  insertClubCleanupResolution,
  insertEvent,
  insertDiscipline,
  insertEventOrganizer,
  insertRegistration,
  insertRegistrationDisciplineSelection,
  insertEventRegistrationReminderSent,
  insertEventResultsReminderSent,
  insertEventResultsException,
  insertSystemJobRun,
  insertReconciliationIssue,
  insertMemberAnnouncement,
  insertNewsItem,
};

export type {
  MemberOverrides,
  TagOverrides,
  LegacyMemberOverrides,
  HistoricalPersonOverrides,
  ClubOverrides,
  ClubBootstrapLeaderRole,
  ClubBootstrapLeaderStatus,
  ClubBootstrapLeaderOverrides,
  ClubBootstrapLeaderSignalType,
  ClubBootstrapLeaderSignalOverrides,
  MemberClubAffiliationOverrides,
  MemberLinkOverrides,
  PaymentOverrides,
  MemberTierString,
  MemberTierChangeType,
  MemberTierGrantOverrides,
  ActivePlayerChangeType,
  ActivePlayerGrantOverrides,
  OnboardingTaskType,
  OnboardingTaskState,
  MailingListSubscriptionStatus,
  MailingListSubscriptionOverrides,
  LegacyClubCandidateClassification,
  LegacyClubCandidateOverrides,
  LegacyPersonClubAffiliationOverrides,
  NameVariantOverrides,
  GivenNameVariantOverrides,
  PaymentStatusTransitionOverrides,
  ActivePlayerReminderSentOverrides,
  CandidateCleanupResolutionOverrides,
  ClubCleanupClaimOverrides,
  AuditEntryOverrides,
  CreateMemberAtTierOpts,
  CreateTier0WithActivePlayerOpts,
  CreateTier3WithUnderlyingOpts,
  MemberDeclaredAnchorOverrides,
  StripeEventOverrides,
  StripeWebhookFailureOverrides,
  ClubCleanupResolutionOverrides,
  EventOverrides,
  DisciplineOverrides,
  EventOrganizerOverrides,
  RegistrationOverrides,
  RegistrationDisciplineSelectionOverrides,
  SystemJobRunOverrides,
  ReconciliationIssueOverrides,
  MemberAnnouncementOverrides,
  NewsItemOverrides,
} from '../../src/testkit/personaRowBuilders';

// Default timestamps are one second before the insert, read per call, for the
// reasons the row builders give: readers compare stored times with the clock,
// a fixed date falls outside every window that ends now, and a seeded row must
// be strictly earlier than anything the code under test then writes.
function nowIso(): string {
  return new Date(Date.now() - 1000).toISOString();
}
const SYS = 'system';

let _counter = 0;
// Counter for in-process ordering plus a UUID tail for cross-process
// uniqueness: e2e spec processes share one live stack database, and a bare
// counter restarts at 0001 in every process, so deterministic ids collide the
// moment two processes (or a retried spec in a fresh worker) seed the same
// table. Mirrors the uid shape in src/testkit/personaRowBuilders.ts.
function uid(): string {
  return `${(++_counter).toString().padStart(4, '0')}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

// ── Session JWT helper ──────────────────────────────────────────────────────
//
// Mints a JWT using the same LocalJwtAdapter keypair the app middleware verifies
// against. Tests that set `.set('Cookie', '__Host-footbag_session=...')` should call
// this helper with the member's id + role + password_version.
//
// The target member row must already exist in the test DB: the middleware
// does a DB lookup and rejects unknown sub ids. Default passwordVersion=1
// matches insertMember's default.

export interface TestSessionJwtOpts {
  memberId: string;
  role?: 'admin' | 'member';
  passwordVersion?: number;
  kid?: string;
  ttlSeconds?: number;
  // Whether the session was minted for a member. Defaults to true, the session
  // a member gets at sign-in; false stands for one minted mid-onboarding.
  member?: boolean;
}

export function createTestSessionJwt(opts: TestSessionJwtOpts): string {
  const keypairPath = process.env.JWT_LOCAL_KEYPAIR_PATH;
  if (!keypairPath) {
    throw new Error('JWT_LOCAL_KEYPAIR_PATH must be set (setTestEnv does this).');
  }
  return signJwtLocalSync(
    keypairPath,
    {
      sub: opts.memberId,
      role: opts.role ?? 'member',
      passwordVersion: opts.passwordVersion ?? 1,
      member: opts.member ?? true,
    },
    {
      kid: opts.kid,
      ttlSeconds: opts.ttlSeconds,
    },
  );
}

// ── Results upload ────────────────────────────────────────────────────────────

export function insertResultsUpload(
  db: BetterSqlite3.Database,
  eventId: string,
  memberId: string,
  o: { id?: string; filename?: string } = {},
): string {
  const id = o.id ?? `upload-test-${uid()}`;
  db.prepare(`
    INSERT INTO event_results_uploads (
      id, event_id, uploaded_by_member_id, uploaded_at,
      original_filename, created_at, created_by, updated_at, updated_by, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, eventId, memberId, nowIso(), o.filename ?? 'results.csv', nowIso(), SYS, nowIso(), SYS);
  return id;
}

// ── Result entry ──────────────────────────────────────────────────────────────

export function insertResultEntry(
  db: BetterSqlite3.Database,
  eventId: string,
  // Null is a result the historical load wrote, which no upload produced.
  uploadId: string | null,
  disciplineId: string,
  o: { id?: string; placement?: number; score_text?: string | null } = {},
): string {
  const id = o.id ?? `entry-test-${uid()}`;
  db.prepare(`
    INSERT INTO event_result_entries (id, event_id, results_upload_id, discipline_id, placement, score_text, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, eventId, uploadId, disciplineId, o.placement ?? 1, o.score_text ?? null, nowIso(), SYS, nowIso(), SYS);
  return id;
}

// ── Result entry participant ──────────────────────────────────────────────────

export function insertResultParticipant(
  db: BetterSqlite3.Database,
  resultEntryId: string,
  displayName: string,
  o: { id?: string; participant_order?: number; historical_person_id?: string | null; member_id?: string | null } = {},
): string {
  const id = o.id ?? `part-test-${uid()}`;
  db.prepare(`
    INSERT INTO event_result_entry_participants (id, result_entry_id, participant_order, display_name, historical_person_id, member_id, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, resultEntryId, o.participant_order ?? 1, displayName, o.historical_person_id ?? null, o.member_id ?? null, nowIso(), SYS, nowIso(), SYS);
  return id;
}

// ── Merged historical record ──────────────────────────────────────────────────

/** The old page address of a record merged into the kept person, who must exist. */
export function insertHistoricalPersonRedirect(
  db: BetterSqlite3.Database,
  retiredPersonId: string,
  keptPersonId: string,
): void {
  db.prepare(`
    INSERT INTO historical_person_redirects (retired_person_id, person_id) VALUES (?, ?)
  `).run(retiredPersonId, keptPersonId);
}

// ── Media item ───────────────────────────────────────────────────────────────

export interface MediaItemOverrides {
  id?: string;
  uploader_member_id: string;
  is_avatar?: 0 | 1;
  s3_key_thumb?: string;
  s3_key_display?: string;
  width_px?: number;
  height_px?: number;
  source_filename?: string | null;
  // Hash of the uploaded bytes, which a member photo upload stores and a
  // repeated upload is matched on.
  source_sha256?: string | null;
  caption?: string | null;
  // Upload instant. Browse and gallery reads order on it, so a suite that
  // pins an order sets it per item rather than letting every row share one
  // timestamp.
  uploaded_at?: string;
  // Admin removal takes an item out of every public read while leaving the
  // row in place, which is what a hidden-item test needs to seed.
  moderation_status?: 'active' | 'removed_by_admin';
  // Tag displays to attach, for example `#by_<slug>`, which is what the
  // production upload path stamps and what every uploader-attribution read
  // resolves ownership from.
  tags?: string[];
}

export function insertMediaItem(db: BetterSqlite3.Database, o: MediaItemOverrides): string {
  const id = o.id ?? `media-test-${uid()}`;
  db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      s3_key_thumb, s3_key_display, width_px, height_px, source_filename, mime_type,
      moderation_status, source_sha256
    ) VALUES (?, ?, 'test', ?, 'test', 1, ?, 'photo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), nowIso(),
    o.uploader_member_id,
    o.is_avatar ?? 0,
    o.caption === undefined ? null : o.caption,
    o.uploaded_at ?? nowIso(),
    o.s3_key_thumb   ?? `test/thumb_${id}.jpg`,
    o.s3_key_display ?? `test/display_${id}.jpg`,
    o.width_px  ?? 800,
    o.height_px ?? 600,
    o.source_filename ?? null,
    'image/jpeg',
    o.moderation_status ?? 'active',
    o.source_sha256 ?? null,
  );
  attachMediaTags(db, id, o.tags ?? []);
  // The production upload points the member at their avatar as part of the same
  // transaction, and every profile read resolves the picture through that
  // pointer rather than through is_avatar. A fixture that sets the flag without
  // the pointer is an avatar no surface renders, which is not the state any
  // test means to seed.
  if ((o.is_avatar ?? 0) === 1) {
    db.prepare(`
      UPDATE members SET avatar_media_id = ?, updated_at = ?, updated_by = 'test',
             version = version + 1
       WHERE id = ?
    `).run(id, nowIso(), o.uploader_member_id);
  }
  return id;
}

// ── Video media item ─────────────────────────────────────────────────────────

// A video row on any of the three platforms the grid renders. Each platform
// carries a different combination of video_url and thumbnail_url (an object-store
// clip has a poster and no page URL; a YouTube clip has a watch URL and a
// derived thumbnail; a Vimeo clip has both), so the caller supplies the shape it
// means to exercise rather than the factory guessing one.
export interface VideoMediaItemOverrides {
  id?: string;
  uploader_member_id: string;
  video_platform: 's3' | 'youtube' | 'vimeo' | 'tiktok' | 'instagram';
  video_id: string;
  video_url?: string | null;
  thumbnail_url?: string | null;
  caption?: string | null;
  uploaded_at?: string;
  // A URL-reference row records no pixel dimensions, so null is a real value
  // here rather than a missing one.
  width_px?: number | null;
  height_px?: number | null;
  moderation_status?: 'active' | 'removed_by_admin';
  // Provenance source the clip is attributed to. media_items.source_id is a
  // foreign key, so the media_sources row must already exist; use
  // insertMediaSource for it. NULL (the default) is an unattributed clip.
  source_id?: string | null;
  tags?: string[];
}

export function insertVideoMediaItem(db: BetterSqlite3.Database, o: VideoMediaItemOverrides): string {
  const id = o.id ?? `media-video-test-${uid()}`;
  db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      width_px, height_px, moderation_status, source_id
    ) VALUES (?, ?, 'test', ?, 'test', 1, ?, 'video', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), nowIso(),
    o.uploader_member_id,
    o.caption === undefined ? null : o.caption,
    o.uploaded_at ?? nowIso(),
    o.video_platform,
    o.video_id,
    o.video_url      === undefined ? null : o.video_url,
    o.thumbnail_url  === undefined ? null : o.thumbnail_url,
    o.width_px  === undefined ? 1280 : o.width_px,
    o.height_px === undefined ? 720  : o.height_px,
    o.moderation_status ?? 'active',
    o.source_id ?? null,
  );
  attachMediaTags(db, id, o.tags ?? []);
  return id;
}

// ── Media flag ───────────────────────────────────────────────────────────────

export interface MediaFlagOverrides {
  id?: string;
  media_id: string;
  reporter_member_id: string;
  reason_code?: 'illegal_or_harassing' | 'infringes_rights' | 'impersonation'
              | 'false_information' | 'spam' | 'other';
  reason_text?: string | null;
  reported_at?: string;
  status?: 'open' | 'resolved';
  /** The resolution an administrator records; all null on an open flag. */
  resolved_at?: string | null;
  resolved_by_admin_member_id?: string | null;
  resolution_label?: string | null;
  resolution_reason?: string | null;
}

export function insertMediaFlag(db: BetterSqlite3.Database, o: MediaFlagOverrides): string {
  const id = o.id ?? `mediaflag-test-${uid()}`;
  db.prepare(`
    INSERT INTO media_flags (
      id, created_at, created_by, updated_at, updated_by, version,
      media_id, reporter_member_id, reason_code, reason_text, reported_at, status,
      resolved_at, resolved_by_admin_member_id, resolution_label, resolution_reason
    ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), nowIso(),
    o.media_id,
    o.reporter_member_id,
    o.reason_code ?? 'illegal_or_harassing',
    o.reason_text === undefined ? null : o.reason_text,
    o.reported_at ?? nowIso(),
    o.status ?? 'open',
    o.resolved_at ?? null,
    o.resolved_by_admin_member_id ?? null,
    o.resolution_label ?? null,
    o.resolution_reason ?? null,
  );
  return id;
}

/**
 * One archived broadcast: the record of what the platform said in IFPA's name,
 * naming no recipient. The announce type is the one that needs neither a
 * mailing list nor an event, so it is the default here; the other two carry a
 * CHECK that would refuse a row without theirs.
 */
export interface EmailArchiveOverrides {
  id?: string;
  archive_type?: 'mailing_list' | 'event_participants' | 'announce';
  mailing_list_id?: string | null;
  event_id?: string | null;
  sender_member_id?: string | null;
  from_identity?: string | null;
  subject?: string;
  body_text?: string;
  sent_at?: string;
  recipient_count?: number;
}

export function insertEmailArchive(
  db: BetterSqlite3.Database,
  o: EmailArchiveOverrides = {},
): string {
  const id = o.id ?? `emailarchive-test-${uid()}`;
  db.prepare(`
    INSERT INTO email_archives (
      id, created_at, created_by, updated_at, updated_by, version,
      archive_type, mailing_list_id, event_id,
      sender_member_id, from_identity, subject, body_text, sent_at, recipient_count
    ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), nowIso(),
    o.archive_type ?? 'announce',
    o.mailing_list_id ?? null,
    o.event_id ?? null,
    o.sender_member_id ?? null,
    o.from_identity === undefined ? null : o.from_identity,
    o.subject ?? 'A message to the community',
    o.body_text ?? 'The body of the message as it went out.',
    o.sent_at ?? nowIso(),
    o.recipient_count ?? 0,
  );
  return id;
}



/**
 * A tag's usage record, the denormalized cache every discovery surface reads:
 * a tag with no row here appears in no popular list, no alphabetical index and
 * no highlight, whatever the tags table still says. The production writer is
 * the rebuild pass in HashtagDiscoveryService, which recomputes the whole
 * table; this seeds one row so a test can assert what happens to it.
 */
export interface TagStatOverrides {
  tag_id: string;
  usage_count?: number;
  distinct_member_count?: number;
  last_used_at?: string;
}

export function insertTagStat(db: BetterSqlite3.Database, o: TagStatOverrides): string {
  db.prepare(`
    INSERT INTO tag_stats (
      tag_id, usage_count, distinct_member_count, last_used_at,
      created_at, updated_at, computed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    o.tag_id,
    o.usage_count ?? 1,
    o.distinct_member_count ?? 1,
    o.last_used_at ?? nowIso(),
    nowIso(), nowIso(), nowIso(),
  );
  return o.tag_id;
}

/**
 * One row of the migration ledger. Every build writes a single baseline row,
 * filename 'baseline:schema.sql', carrying the checksum of the schema it was
 * built from, then one row per bundled migration; the scratch databases tests
 * build carry none, so a test about the ledger seeds the rows it needs.
 */
export interface SchemaMigrationOverrides {
  filename: string;
  checksum: string;
  applied_at?: string;
  applied_by?: string | null;
}

export function insertSchemaMigration(db: BetterSqlite3.Database, o: SchemaMigrationOverrides): string {
  db.prepare(`
    INSERT INTO schema_migrations (filename, checksum, applied_at, applied_by) VALUES (?, ?, ?, ?)
  `).run(o.filename, o.checksum, o.applied_at ?? nowIso(), o.applied_by ?? 'reset-local-db.sh');
  return o.filename;
}

// ── TT lesson media ──────────────────────────────────────────────────────────

/**
 * Attach tag rows to a media item, creating each tag on first use. The
 * normalized form is the lowercased display form, matching the tags-table
 * CHECK constraint and the production tagging path.
 *
 * Distinct from the re-exported `attachMediaTag` (singular), which takes an
 * existing tag's id and throws when that tag row is missing; that guard is
 * deliberate for the persona harness. This one is for fixtures that name a tag
 * by its display form and expect it to come into being.
 */
function attachMediaTags(
  db: BetterSqlite3.Database,
  mediaId: string,
  tagDisplays: string[],
): void {
  for (const tagDisplay of tagDisplays) {
    const tagNormalized = tagDisplay.toLowerCase();
    const tagId = `tag-${tagNormalized.replace(/[^a-z0-9]/g, '_')}`;
    db.prepare(`
      INSERT OR IGNORE INTO tags (
        id, created_at, created_by, updated_at, updated_by, version,
        tag_normalized, tag_display
      ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?)
    `).run(tagId, nowIso(), nowIso(), tagNormalized, tagDisplay);

    db.prepare(`
      INSERT INTO media_tags (
        id, created_at, created_by, updated_at, updated_by, version,
        media_id, tag_id, tag_display
      ) VALUES (?, ?, 'test', ?, 'test', 1, ?, ?, ?)
    `).run(`mt-${mediaId}-${tagId}`, nowIso(), nowIso(), mediaId, tagId, tagDisplay);
  }
}

export interface TtLessonOverrides {
  uploader_member_id: string;
  ttNumber: number;
  trickSlug: string;       // first non-meta tag attached to the lesson
  videoId: string;         // YouTube ID
  lessonTitle?: string;    // "Knee Stall", etc.; defaults derived from slug
  source_id?: string;      // 'tt_youtube' by default
  caption?: string;        // overrides the auto-generated TT caption
  extraTags?: string[];    // additional tag displays beyond the sidecar three
  id?: string;
}

/**
 * Insert a YouTube URL-reference media_items row matching the TT-lesson sidecar
 * shape: caption "Footbag Lessons - Tricks of the Trade #{N} - {title}",
 * video_platform='youtube', source_id='tt_youtube'. Tags: #<slug>, #freestyle, #trick.
 */
export function insertTtLesson(db: BetterSqlite3.Database, o: TtLessonOverrides): string {
  const id = o.id ?? `media-tt-${o.ttNumber}-${uid()}`;
  const lessonTitle = o.lessonTitle ?? o.trickSlug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const caption = o.caption ?? `Footbag Lessons - Tricks of the Trade #${o.ttNumber} - ${lessonTitle}`;
  const sourceId = o.source_id ?? 'tt_youtube';

  // Ensure the source row exists (FK to media_sources).
  db.prepare(`
    INSERT OR IGNORE INTO media_sources (source_id, source_name, source_type, url, creator)
    VALUES (?, ?, 'youtube', NULL, NULL)
  `).run(sourceId, sourceId);

  db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      source_id, moderation_status
    ) VALUES (?, ?, 'test', ?, 'test', 1, ?, 'video', 0, ?, ?,
              'youtube', ?, ?, NULL, ?, 'active')
  `).run(
    id, nowIso(), nowIso(),
    o.uploader_member_id,
    caption, nowIso(),
    o.videoId, `https://www.youtube.com/watch?v=${o.videoId}`,
    sourceId,
  );

  // Tag rows: trick slug + #freestyle + #trick (matches sidecar shape).
  attachMediaTags(db, id, [`#${o.trickSlug}`, '#freestyle', '#trick', ...(o.extraTags ?? [])]);

  return id;
}

export interface MemberSubmittedVideoOverrides {
  uploader_member_id: string;
  videoId: string;                 // YouTube id -> video_url
  source_id?: string | null;       // member submissions leave this NULL (default)
  id?: string;
  caption?: string | null;         // default NULL, matching a bare URL submission
  moderation_status?: string;      // default 'active'
  tags?: string[];                 // tag displays to attach; none by default
}

/**
 * Insert a member-submitted URL-reference video (media_type='video',
 * created_by='member'), mirroring the production insertMemberVideo shape. By
 * default source_id is NULL, matching real member submissions; pass source_id to
 * attribute it to a media source. Pass tags to make the clip discoverable the
 * way a real submission is, for example tagging it with a trick's '#slug'.
 */
export function insertMemberSubmittedVideo(
  db: BetterSqlite3.Database,
  o: MemberSubmittedVideoOverrides,
): string {
  const id = o.id ?? `media-mv-${uid()}`;
  const sourceId = o.source_id === undefined ? null : o.source_id;
  if (sourceId) {
    db.prepare(`
      INSERT OR IGNORE INTO media_sources (source_id, source_name, source_type, url, creator)
      VALUES (?, ?, 'youtube', NULL, NULL)
    `).run(sourceId, sourceId);
  }
  db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      source_id, moderation_status, source_filename
    ) VALUES (?, ?, 'member', ?, 'member', 1, ?, 'video', 0, ?, ?,
              'youtube', ?, ?, NULL, ?, ?, NULL)
  `).run(
    id, nowIso(), nowIso(),
    o.uploader_member_id,
    o.caption === undefined ? null : o.caption, nowIso(),
    o.videoId, `https://www.youtube.com/watch?v=${o.videoId}`,
    sourceId, o.moderation_status ?? 'active',
  );
  attachMediaTags(db, id, o.tags ?? []);
  return id;
}

/**
 * Insert a freestyle_trick_aliases row (alias_slug → trick_slug). Used by TT-view
 * tests to verify alias resolution (e.g. 'neck-catch' → 'neck-stall').
 */
export function insertFreestyleTrickAlias(
  db: BetterSqlite3.Database,
  alias_slug: string,
  trick_slug: string,
  alias_text?: string,
  opts?: {
    alias_type?: string;
    alias_display?: 0 | 1;
    source_id?: string | null;
    provenance_note?: string | null;
    display_reason?: string | null;
    /** Who owns the row. Defaults to a committed producer, because that is what
     *  almost every alias is and what a curator edit must be shown to take over. */
    alias_origin_producer?: string;
  },
): void {
  db.prepare(`
    INSERT INTO freestyle_trick_aliases (
      alias_slug, alias_text, trick_slug, alias_type, alias_display, source_id,
      provenance_note, display_reason, alias_origin_producer, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    alias_slug,
    alias_text ?? alias_slug.replace(/-/g, ' '),
    trick_slug,
    opts?.alias_type ?? 'common',
    opts?.alias_display ?? 1,
    opts?.source_id ?? null,
    opts?.provenance_note ?? null,
    opts?.display_reason ?? null,
    opts?.alias_origin_producer ?? 'base-dictionary',
    nowIso(),
  );
}

/** Insert a freestyle_trick_sources registry row; returns the source id. */
export function insertFreestyleTrickSource(
  db: BetterSqlite3.Database,
  o: { id?: string; source_type?: string; source_label?: string; source_url?: string | null } = {},
): string {
  const id = o.id ?? `src-${uid()}`;
  db.prepare(`
    INSERT INTO freestyle_trick_sources (id, source_type, source_label, source_url, retrieved_at, notes)
    VALUES (?, ?, ?, ?, ?, NULL)
  `).run(id, o.source_type ?? 'curated', o.source_label ?? 'Curated v1', o.source_url ?? null, nowIso());
  return id;
}

/** Link a trick to a source (freestyle_trick_source_links). */
export function insertFreestyleTrickSourceLink(
  db: BetterSqlite3.Database,
  trick_slug: string,
  source_id: string,
  o: { external_url?: string | null; asserted_adds?: number | null } = {},
): void {
  db.prepare(`
    INSERT INTO freestyle_trick_source_links
      (trick_slug, source_id, external_ref, external_url, asserted_adds, asserted_notation, asserted_category, notes)
    VALUES (?, ?, NULL, ?, ?, NULL, NULL, NULL)
  `).run(trick_slug, source_id, o.external_url ?? null, o.asserted_adds ?? null);
}

// ── Freestyle record ──────────────────────────────────────────────────────────

export interface FreestyleRecordOverrides {
  id?: string;
  record_type?: string;
  person_id?: string | null;
  display_name?: string | null;
  trick_name?: string | null;
  sort_name?: string | null;
  adds_count?: number | null;
  value_numeric?: number;
  achieved_date?: string | null;
  date_precision?: string;
  source?: string;
  confidence?: string;
  video_url?: string | null;
  video_timecode?: string | null;
  notes?: string | null;
  /** Set only for the few records whose canonical trick is under curator review;
   *  the pipeline leaves every other row NULL. */
  curator_review_note?: string | null;
  superseded_by?: string | null;
}

export function insertFreestyleRecord(
  db: BetterSqlite3.Database,
  o: FreestyleRecordOverrides = {},
): string {
  const id = o.id ?? `fr-test-${uid()}`;
  db.prepare(`
    INSERT INTO freestyle_records (
      id, record_type, person_id, display_name,
      trick_name, sort_name, adds_count,
      value_numeric, achieved_date, date_precision,
      source, confidence,
      video_url, video_timecode, notes, curator_review_note,
      superseded_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    o.record_type    ?? 'trick_consecutive',
    o.person_id      ?? null,
    o.display_name   ?? 'Test Player',
    o.trick_name     ?? 'Test Trick',
    o.sort_name      ?? null,
    o.adds_count     ?? null,
    o.value_numeric  ?? 10,
    o.achieved_date  ?? '2024-01-01',
    o.date_precision ?? 'day',
    o.source         ?? 'passback',
    o.confidence     ?? 'probable',
    o.video_url      ?? null,
    o.video_timecode ?? null,
    o.notes          ?? null,
    o.curator_review_note ?? null,
    o.superseded_by  ?? null,
    nowIso(), nowIso(),
  );
  return id;
}

// ── Consecutive Kicks Record ──────────────────────────────────────────────────

export interface ConsecutiveKicksRecordOverrides {
  id?: string;
  sort_order?: number;
  section?: string;
  subsection?: string;
  discipline?: string;
  year?: string | null;
  rank?: number | null;
  player_1?: string | null;
  player_2?: string | null;
  score?: number | null;
  note?: string | null;
  event_date?: string | null;
  event_name?: string | null;
  location?: string | null;
  created_at?: string;
  updated_at?: string;
}

let _sortOrderCounter = 9000;

/** Returns the row's stable surrogate id (the primary key). */
export function insertConsecutiveKicksRecord(
  db: BetterSqlite3.Database,
  o: ConsecutiveKicksRecordOverrides = {},
): string {
  const id = o.id ?? `ckr-test-${uid()}`;
  const sort_order = o.sort_order ?? ++_sortOrderCounter;
  db.prepare(`
    INSERT INTO consecutive_kicks_records
      (id, sort_order, section, subsection, discipline, year, rank,
       player_1, player_2, score, note, event_date, event_name, location,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    sort_order,
    o.section    ?? 'Official World Records',
    o.subsection ?? 'Current Official World Records',
    o.discipline ?? 'Open Singles',
    o.year       ?? null,
    o.rank       ?? null,
    o.player_1   ?? 'Test Player',
    o.player_2   ?? null,
    // An explicit null is kept: the pipeline loads a milestone row with no count.
    o.score === undefined ? 1000 : o.score,
    o.note       ?? null,
    o.event_date ?? null,
    o.event_name ?? null,
    o.location   ?? null,
    o.created_at ?? nowIso(),
    o.updated_at ?? nowIso(),
  );
  return id;
}

// ── Freestyle Trick Dictionary ────────────────────────────────────────────────

export interface FreestyleTrickOverrides {
  slug?:           string;
  canonical_name?: string;
  adds?:           string | null;
  base_trick?:     string | null;
  trick_family?:   string | null;
  category?:       string | null;
  description?:    string | null;
  aliases_json?:   string;
  notation?:       string | null;
  sort_order?:     number;
  review_status?:  string;
  is_active?:      0 | 1;
  // Marks an irreducible dex/body/set primitive. Defaults to 0, the state of
  // every compound row.
  is_core?:        0 | 1;
  // Operational notation column (nullable; default NULL).
  operational_notation?:        string | null;
  // Free-form curator-authored provenance / citation line for
  // operational_notation. Nullable; default NULL.
  operational_notation_source?: string | null;
  pronunciation?:               string | null;
  // How the execution notation was arrived at, copied from the ruling a trick
  // was published from. Null on every row that predates the funnel, which is the
  // default here. Passed through unvalidated so a test can construct a
  // combination the constraints must reject.
  // The producer entitled to retire the row. Null is the protected default, the
  // state every row predating the stamp is in, so a factory row is unowned unless
  // a test says otherwise.
  trick_origin_producer?:       string | null;
  notation_evidence_basis?:     string | null;
  notation_derivation_method?:  string | null;
  notation_convention_id?:      string | null;
  // Curator-authored instructional prose (rendered in the Technique Notes
  // disclosure on trick-detail). All nullable; default NULL.
  short_description?:           string | null;
  execution_summary?:           string | null;
  learning_notes?:              string | null;
  prerequisite_notes?:          string | null;
  // Curator-set page and browse facts, seeded from the staged curator content.
  // NULL on every row the content does not name, which is the default here.
  about_derivatives?:           string | null;
  about_naming_note?:           string | null;
  reverse_pair_base?:           string | null;
  family_override?:             string | null;
  trick_kind?:                  string | null;
  // The aspect of the definition under review; NULL on a settled trick, which
  // is what the pipeline leaves on every row the corrections ledger does not name.
  review_aspect?:               string | null;
  terminal_cohort?:             string | null;
  terminal_cohort_position?:    number | null;
  add_derivation?:              string | null;
  formula_operator?:            string | null;
  expanded_notation?:           string | null;
  movement_notation_subtitle?:  string | null;
  execution_notation_subtitle?: string | null;
}

export function insertFreestyleTrick(
  db: BetterSqlite3.Database,
  o: FreestyleTrickOverrides = {},
): string {
  const slug = o.slug ?? `trick-${uid()}`;
  db.prepare(`
    INSERT INTO freestyle_tricks
      (slug, canonical_name, adds, base_trick, trick_family, category,
       description, aliases_json, notation, sort_order, review_status, is_active, is_core, loaded_at,
       operational_notation, operational_notation_source, pronunciation,
       short_description, execution_summary, learning_notes, prerequisite_notes,
       notation_evidence_basis, notation_derivation_method, notation_convention_id,
       trick_origin_producer,
       about_derivatives, about_naming_note, reverse_pair_base, family_override,
       trick_kind, review_aspect, terminal_cohort, terminal_cohort_position,
       add_derivation, formula_operator, expanded_notation,
       movement_notation_subtitle, execution_notation_subtitle)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    slug,
    o.canonical_name ?? slug.replace(/-/g, ' '),
    o.adds           ?? '3',
    o.base_trick     ?? null,
    o.trick_family   ?? null,
    o.category       ?? 'compound',
    o.description    ?? null,
    o.aliases_json   ?? '[]',
    o.notation       ?? null,
    o.sort_order     ?? 0,
    o.review_status  ?? 'curated',
    o.is_active      ?? 1,
    o.is_core        ?? 0,
    nowIso(),
    o.operational_notation      ?? null,
    o.operational_notation_source ?? null,
    o.pronunciation             ?? null,
    o.short_description         ?? null,
    o.execution_summary         ?? null,
    o.learning_notes            ?? null,
    o.prerequisite_notes        ?? null,
    o.notation_evidence_basis    ?? null,
    o.notation_derivation_method ?? null,
    o.notation_convention_id     ?? null,
    o.trick_origin_producer      ?? null,
    o.about_derivatives          ?? null,
    o.about_naming_note          ?? null,
    o.reverse_pair_base          ?? null,
    o.family_override            ?? null,
    o.trick_kind                 ?? null,
    o.review_aspect              ?? null,
    o.terminal_cohort            ?? null,
    o.terminal_cohort_position   ?? null,
    o.add_derivation             ?? null,
    o.formula_operator           ?? null,
    o.expanded_notation          ?? null,
    o.movement_notation_subtitle ?? null,
    o.execution_notation_subtitle ?? null,
  );
  return slug;
}

// ── Emerging Vocabulary adjudication ─────────────────────────────────────────
//
// One durable ruling about an observational freestyle name. published_trick_slug
// is the optional link to the trick row the name denotes; most rulings have none
// because most adjudicated names are aliases, folk names or duplicates that never
// become a trick row of their own.

export interface FreestyleEvAdjudicationOverrides {
  candidate_id?:            string;
  // Recorded position. Defaults to the next free position so a test that does
  // not care about ordering never has to pick one.
  sequence_no?:             number;
  submitted_name?:          string;
  normalized_name?:         string;
  ev_state?:                string;
  final_disposition?:       string;
  evidence_state?:          string;
  object_type?:             string;
  blocker_id?:              string;
  blocker_subtype?:         string;
  hold_kind?:               string;
  matched_existing_object?: string;
  match_type?:              string;
  note?:                    string;
  source?:                  string;
  confidence?:              string;
  owner?:                   string;
  proposed_formula?:        string;
  failure_class?:           string;
  residual_home?:           string;
  // FK to freestyle_tricks(slug); null (the default) is the ordinary case.
  published_trick_slug?:    string | null;
  // Notation authoring. All null by default: an unauthored ruling is the
  // ordinary state, and the table refuses a half-filled draft. Passed through
  // unvalidated so a test can construct a combination the constraints must
  // reject; the service-boundary vocabulary check is a separate contract.
  authored_notation?:          string | null;
  notation_evidence_basis?:    string | null;
  notation_derivation_method?: string | null;
  notation_convention_id?:     string | null;
  notation_provenance_note?:   string | null;
  notation_authored_at?:       string | null;
  notation_authored_by?:       string | null;
}

export function insertFreestyleEvAdjudication(
  db: BetterSqlite3.Database,
  o: FreestyleEvAdjudicationOverrides = {},
): string {
  const candidateId = o.candidate_id ?? `ev-${uid()}`;
  const submitted   = o.submitted_name ?? `Adjudicated Name ${candidateId}`;
  const nextSeq = (db
    .prepare('SELECT COALESCE(MAX(sequence_no), 0) + 1 AS next FROM freestyle_ev_adjudications')
    .get() as { next: number }).next;
  db.prepare(`
    INSERT INTO freestyle_ev_adjudications
      (candidate_id, sequence_no, created_at, created_by, updated_at, updated_by, version,
       submitted_name, normalized_name, ev_state, final_disposition, evidence_state,
       object_type, blocker_id, blocker_subtype, hold_kind, matched_existing_object,
       match_type, note, source, confidence, owner,
       proposed_formula, failure_class, residual_home, published_trick_slug,
       authored_notation, notation_evidence_basis, notation_derivation_method,
       notation_convention_id, notation_provenance_note,
       notation_authored_at, notation_authored_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?)
  `).run(
    candidateId,
    o.sequence_no ?? nextSeq,
    nowIso(),
    SYS,
    nowIso(),
    SYS,
    1,
    submitted,
    o.normalized_name ?? submitted.toLowerCase().replace(/[^a-z0-9]/g, ''),
    o.ev_state                ?? 'doctrine',
    o.final_disposition       ?? 'C',
    o.evidence_state          ?? 'compositional-name-only',
    o.object_type             ?? 'complete-trick',
    o.blocker_id              ?? '',
    o.blocker_subtype         ?? '',
    o.hold_kind               ?? '',
    o.matched_existing_object ?? '',
    o.match_type              ?? '',
    o.note                    ?? '',
    o.source                  ?? '',
    o.confidence              ?? 'high',
    o.owner                   ?? 'mechanical',
    o.proposed_formula        ?? '',
    o.failure_class           ?? '',
    o.residual_home           ?? '',
    o.published_trick_slug    ?? null,
    o.authored_notation          ?? null,
    o.notation_evidence_basis    ?? null,
    o.notation_derivation_method ?? null,
    o.notation_convention_id     ?? null,
    o.notation_provenance_note   ?? null,
    o.notation_authored_at       ?? null,
    o.notation_authored_by       ?? null,
  );
  return candidateId;
}


// ── Curator media (system-account-owned video tagged for a slot) ─────────────

export interface CuratorVideoOverrides {
  uploaderMemberId: string;
  sourceFilename: string; // e.g. 'demo-freestyle.mp4' — primary slot identity
  slotTag: string;        // e.g. '#demo_freestyle' (must start with '#')
  caption?: string;
  videoKey?: string;      // S3 key stored in video_id (constructURL builds /media-store/{key})
  posterUrl?: string;     // already-constructed CDN URL for the poster
  mediaId?: string;
}

/**
 * Insert a system-account-owned video media_items row tagged with the given
 * slot tag, plus the corresponding tags + media_tags rows. Mirrors the
 * production curator-seed shape so landing-page render code resolves it.
 */
export function insertCuratorVideo(
  db: BetterSqlite3.Database,
  o: CuratorVideoOverrides,
): string {
  const mediaId = o.mediaId ?? `media-curator-${uid()}`;
  const videoKey = o.videoKey ?? `${o.uploaderMemberId}/detached/${mediaId}-video.mp4`;
  const posterUrl = o.posterUrl ?? `/media-store/${o.uploaderMemberId}/detached/${mediaId}-poster-display.jpg`;
  const tagDisplay = o.slotTag;
  const tagNormalized = tagDisplay.toLowerCase();
  const tagId = `tag-${tagNormalized.replace(/[^a-z0-9]/g, '_')}`;

  db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      moderation_status, source_filename, mime_type
    ) VALUES (?, ?, 'seed', ?, 'seed', 1, ?, 'video', 0, ?, ?, 's3', ?, NULL, ?, 'active', ?, ?)
  `).run(
    mediaId, nowIso(), nowIso(),
    o.uploaderMemberId,
    o.caption ?? 'Curator demo video',
    nowIso(),
    videoKey,
    posterUrl,
    o.sourceFilename,
    'video/mp4',
  );

  db.prepare(`
    INSERT OR IGNORE INTO tags (
      id, created_at, created_by, updated_at, updated_by, version,
      tag_normalized, tag_display
    ) VALUES (?, ?, 'seed', ?, 'seed', 1, ?, ?)
  `).run(tagId, nowIso(), nowIso(), tagNormalized, tagDisplay);

  db.prepare(`
    INSERT INTO media_tags (
      id, created_at, created_by, updated_at, updated_by, version,
      media_id, tag_id, tag_display
    ) VALUES (?, ?, 'seed', ?, 'seed', 1, ?, ?, ?)
  `).run(`mt-${mediaId}-${tagId}`, nowIso(), nowIso(), mediaId, tagId, tagDisplay);

  return mediaId;
}

/**
 * Insert a sidecar-backed URL-reference curator media row AND write the
 * matching sidecar JSON file under `<curatedRoot>/<category>/`. Mirrors
 * the seeder's shape so the service's resolveSidecarForRow can find it
 * at edit/delete time. media_id is computed the same way the seeder
 * does (sha1("platform|url")[:24]) so re-running the seeder against the
 * same sidecar produces the same row id.
 */
export interface CuratorUrlReferenceOverrides {
  uploaderMemberId: string;
  curatedRoot: string;
  category: string;
  primarySlug: string;
  videoUrl: string;
  videoPlatform: 'youtube' | 'vimeo';
  videoId: string;
  caption?: string | null;
  thumbnailUrl?: string | null;
  sourceId?: string | null;
  startSeconds?: number | null;
  endSeconds?: number | null;
  tags?: string[];
}

/**
 * Registers a provenance source. `media_items.source_id` is a foreign key into
 * this table, so any row or edit attributing media to a source needs the source
 * to exist first.
 */
export function insertMediaSource(
  db: BetterSqlite3.Database,
  sourceId: string,
  o: { sourceName?: string; sourceType?: string; url?: string | null; creator?: string | null } = {},
): string {
  db.prepare(`
    INSERT OR IGNORE INTO media_sources (source_id, source_name, source_type, url, creator)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    sourceId,
    o.sourceName ?? sourceId,
    o.sourceType ?? 'youtube',
    o.url ?? null,
    o.creator ?? null,
  );
  return sourceId;
}

// A distinct, well-formed YouTube video id (eleven URL-safe characters) per
// seed, so a fixture link passes the site's video-platform check as a real
// one would while staying unique to its case.
export function youTubeIdFor(seed: string): string {
  return createHash('sha1').update(seed).digest('base64url').slice(0, 11);
}

export function insertCuratorUrlReference(
  db: BetterSqlite3.Database,
  o: CuratorUrlReferenceOverrides,
): { mediaId: string; sidecarPath: string; sidecarFilename: string } {
  const tags = o.tags ?? ['#freestyle', '#trick', `#${o.primarySlug}`];
  const userTags = tags.filter((t) => t !== '#curated');

  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const { createHash } = require('crypto') as typeof import('crypto');

  const mediaIdHash = createHash('sha1').update(`${o.videoPlatform}|${o.videoUrl}`).digest('hex').slice(0, 24);
  const mediaId = `media_${mediaIdHash}`;
  const filenameHash = createHash('sha1').update(o.videoUrl).digest('hex').slice(0, 8);
  const sidecarFilename = `${o.primarySlug}_${filenameHash}.meta.json`;

  const categoryDir = path.join(o.curatedRoot, o.category);
  fs.mkdirSync(categoryDir, { recursive: true });
  const sidecarPath = path.join(categoryDir, sidecarFilename);
  const sidecarBody: Record<string, unknown> = {
    videoUrl: o.videoUrl,
    videoPlatform: o.videoPlatform,
  };
  if (o.caption != null) sidecarBody.title = o.caption;
  if (o.sourceId != null) sidecarBody.sourceId = o.sourceId;
  if (o.thumbnailUrl != null && o.videoPlatform === 'vimeo') {
    sidecarBody.thumbnailUrl = o.thumbnailUrl;
  }
  sidecarBody.tags = userTags;
  fs.writeFileSync(sidecarPath, JSON.stringify(sidecarBody, null, 2) + '\n', 'utf-8');

  // The production write path persists provenance and clip bounds on the row,
  // so the fixture does too: a row without them is a shape the application
  // never creates, and reading it back would exercise a case that cannot occur.
  if (o.sourceId != null) {
    db.prepare(`
      INSERT OR IGNORE INTO media_sources (source_id, source_name, source_type, url, creator)
      VALUES (?, ?, 'youtube', NULL, NULL)
    `).run(o.sourceId, o.sourceId);
  }

  db.prepare(`
    INSERT INTO media_items (
      id, created_at, created_by, updated_at, updated_by, version,
      uploader_member_id, media_type, is_avatar, caption, uploaded_at,
      video_platform, video_id, video_url, thumbnail_url,
      source_id, start_seconds, end_seconds,
      moderation_status
    ) VALUES (?, ?, 'seed', ?, 'seed', 1, ?, 'video', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
  `).run(
    mediaId, nowIso(), nowIso(),
    o.uploaderMemberId,
    o.caption ?? null,
    nowIso(),
    o.videoPlatform,
    o.videoId,
    o.videoUrl,
    o.videoPlatform === 'youtube' ? null : (o.thumbnailUrl ?? null),
    o.sourceId ?? null,
    o.startSeconds ?? null,
    o.endSeconds ?? null,
  );

  // Tags including #curated (seeder auto-prepends).
  const finalTags = Array.from(new Set([...userTags, '#curated'])).sort();
  const insertTag = db.prepare(`
    INSERT OR IGNORE INTO tags (
      id, created_at, created_by, updated_at, updated_by, version,
      tag_normalized, tag_display
    ) VALUES (?, ?, 'seed', ?, 'seed', 1, ?, ?)
  `);
  const selectTagId = db.prepare(`SELECT id FROM tags WHERE tag_normalized = ?`);
  const insertMediaTag = db.prepare(`
    INSERT INTO media_tags (
      id, created_at, created_by, updated_at, updated_by, version,
      media_id, tag_id, tag_display
    ) VALUES (?, ?, 'seed', ?, 'seed', 1, ?, ?, ?)
  `);
  for (const tagDisplay of finalTags) {
    const tagNormalized = tagDisplay.toLowerCase();
    const candidateId = `tag-${tagNormalized.replace(/[^a-z0-9]/g, '_')}-${uid()}`;
    insertTag.run(candidateId, nowIso(), nowIso(), tagNormalized, tagDisplay);
    const existing = selectTagId.get(tagNormalized) as { id: string };
    const tagId = existing.id;
    insertMediaTag.run(`mt-${mediaId}-${tagId}-${uid()}`, nowIso(), nowIso(), mediaId, tagId, tagDisplay);
  }

  return { mediaId, sidecarPath, sidecarFilename };
}

// Row in account_tokens: a short-lived, single-use security token. Only the
// hash is ever persisted, so the fixture writes a stand-in hash rather than
// pretending to be the issuer.
//
// The overrides exist because the issuing service can only mint a token that is
// live right now, and the states worth testing are the ones it cannot produce on
// demand: one spent a month ago, one that expired unused, one still valid.
export interface AccountTokenOverrides {
  id?: string;
  token_type?: 'email_verify' | 'password_reset';
  issued_at?: string;
  expires_at?: string;
  used_at?: string | null;
  token_hash?: string;
}

/** One barred-address row, holding the keyed hash an expulsion records. */
export function insertBarredEmailHash(db: BetterSqlite3.Database, emailHash: string): void {
  db.prepare(`
    INSERT INTO barred_email_hashes (email_hash, created_at, created_by) VALUES (?, ?, ?)
  `).run(emailHash, nowIso(), SYS);
}

/** A recorded IFPA board decision on a member, as an administrator records it. */
export function insertMembershipDisciplineDecision(
  db: BetterSqlite3.Database,
  o: {
    member_id: string;
    outcome?: 'suspended' | 'expelled' | 'other_sanction' | 'no_action';
    decision_date?: string;
    suspended_until?: string | null;
    created_by?: string;
    notice_reasons?: string;
    member_response?: string | null;
  },
): string {
  const id = `discipline-test-${uid()}`;
  const outcome = o.outcome ?? 'other_sanction';
  db.prepare(`
    INSERT INTO membership_discipline_decisions (
      id, created_at, created_by, member_id, decided_by, outcome,
      notice_date, hearing_date, decision_date, suspended_until, reason,
      notice_reasons, member_response
    ) VALUES (?, ?, ?, ?, 'IFPA board', ?, '2020-01-01', '2020-01-10', ?, ?, 'Test decision', ?, ?)
  `).run(
    id, nowIso(), o.created_by ?? SYS, o.member_id, outcome,
    o.decision_date ?? '2020-02-01',
    outcome === 'suspended' ? (o.suspended_until ?? '2020-03-01') : null,
    o.notice_reasons ?? 'Test notice reasons',
    o.member_response ?? null,
  );
  return id;
}

export function insertAccountToken(
  db: BetterSqlite3.Database,
  memberId: string,
  o: AccountTokenOverrides = {},
): string {
  const id = o.id ?? `tok-test-${uid()}`;
  const issuedAt = o.issued_at ?? nowIso();
  db.prepare(`
    INSERT INTO account_tokens (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, token_type, token_hash, token_hash_version,
      issued_at, expires_at, used_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    id, issuedAt, SYS, issuedAt, SYS,
    memberId,
    o.token_type ?? 'email_verify',
    o.token_hash ?? `hash-${id}`,
    issuedAt,
    // A day after issue: live until a case asks for an expired token.
    o.expires_at ?? new Date(Date.parse(issuedAt) + DAY_MS).toISOString(),
    o.used_at ?? null,
  );
  return id;
}

// ── Active Player vouch ───────────────────────────────────────────────────────
//
// Append-only direct vouch action by Tier 2 / Tier 3 for a Tier 0 target.
// DB CHECK rejects self-vouch (voucher_member_id = target_member_id).

export interface ActivePlayerVouchOverrides {
  id?: string;
  created_at?: string;
  voucher_member_id: string;
  target_member_id: string;
  vouched_at?: string;
  reason_text?: string | null;
  old_active_player_expires_at?: string | null;
  new_active_player_expires_at?: string | null;
}

// ── Freestyle trick modifier + modifier-link helpers ─────────────────────────
//
// Used by the trick-dictionary tests that exercise ?view=modifier and the
// modifier reference table. Both helpers are minimal wrappers over the raw
// schema; they exist so tests don't have to repeat the INSERT shape.

export interface FreestyleTrickModifierOverrides {
  slug:                 string;
  modifier_name?:       string;
  modifier_type?:       string;        // 'set' | 'body' | 'rotational-qualifier'
  add_bonus?:           number;
  add_bonus_rotational?: number;
  notes?:               string | null;
  /** The pipeline seeds this for the modifiers the staged curator content
   *  covers and leaves the rest NULL. */
  beginner_note?:       string | null;
  /** The browse placement defaults to what the pipeline seeds for the slug from
   *  the staged curator content (none, for a slug it does not place). */
  browse_group?:        string | null;
  browse_order?:        number | null;
  browse_full_section?: 0 | 1;
}

export function insertFreestyleTrickModifier(
  db: BetterSqlite3.Database,
  o: FreestyleTrickModifierOverrides,
): void {
  const staged = STAGED_MODIFIER_BROWSE.find((b) => b.slug === o.slug);
  db.prepare(`
    INSERT INTO freestyle_trick_modifiers
      (slug, modifier_name, add_bonus, add_bonus_rotational, modifier_type, notes,
       beginner_note, browse_group, browse_order, browse_full_section, loaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    o.slug,
    o.modifier_name ?? o.slug,
    o.add_bonus ?? 1,
    o.add_bonus_rotational ?? 1,
    o.modifier_type ?? 'body',
    o.notes ?? null,
    o.beginner_note ?? null,
    o.browse_group !== undefined ? o.browse_group : staged?.group ?? null,
    o.browse_order !== undefined ? o.browse_order : staged?.order ?? null,
    o.browse_full_section ?? (staged?.fullSection ? 1 : 0),
    nowIso(),
  );
}

export interface FreestyleFamilyOverrides {
  slug: string;
  display_name?: string;
  parent_slug?: string | null;
  tier?: 'family_parent' | 'minor_lineage';
  sort_order?: number;
  hook?: string | null;
  description?: string | null;
  plain_language_reading?: string | null;
  importance?: string | null;
  how_to_recognize?: readonly string[];
  related_family_slugs?: readonly string[];
  shared_structure?: string | null;
  trick_page_note?: string | null;
}

/** One freestyle family row, stamped as the rebuild seeder stamps it. Defaults to
 *  a root family parent with no teaching text. */
export function insertFreestyleFamily(db: BetterSqlite3.Database, o: FreestyleFamilyOverrides): void {
  const now = nowIso();
  db.prepare(`
    INSERT INTO freestyle_families
      (slug, display_name, parent_slug, tier, sort_order, hook, description,
       plain_language_reading, importance, how_to_recognize_json, related_family_slugs_json,
       shared_structure, trick_page_note, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'curator-content-seed', ?, 'curator-content-seed', 1)
  `).run(
    o.slug,
    o.display_name ?? o.slug.charAt(0).toUpperCase() + o.slug.slice(1).replace(/_/g, ' '),
    o.parent_slug ?? null,
    o.tier ?? 'family_parent',
    o.sort_order ?? 0,
    o.hook ?? null,
    o.description ?? null,
    o.plain_language_reading ?? null,
    o.importance ?? null,
    JSON.stringify(o.how_to_recognize ?? []),
    JSON.stringify(o.related_family_slugs ?? []),
    o.shared_structure ?? null,
    o.trick_page_note ?? null,
    now,
    now,
  );
}

export interface FreestyleSetOverrides {
  slug: string;
  display_name?: string;
  set_group?: string;
  sort_order?: number;
  formula?: string;
  explanation?: string;
  related_sets?: readonly { slug: string; label: string }[];
  held_from_list?: 0 | 1;
}

/** One freestyle set row, stamped as the rebuild seeder stamps it. Defaults to a
 *  true-core set with a formula, a plain explanation and no related sets. */
export function insertFreestyleSet(db: BetterSqlite3.Database, o: FreestyleSetOverrides): void {
  const now = nowIso();
  db.prepare(`
    INSERT INTO freestyle_sets
      (slug, display_name, set_group, sort_order, formula, explanation, related_sets_json,
       held_from_list, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'curator-content-seed', ?, 'curator-content-seed', 1)
  `).run(
    o.slug,
    o.display_name ?? o.slug.charAt(0).toUpperCase() + o.slug.slice(1).replace(/_/g, ' '),
    o.set_group ?? 'true-core',
    o.sort_order ?? 0,
    o.formula ?? 'TOE >',
    o.explanation ?? `A test set named ${o.slug}.`,
    JSON.stringify(o.related_sets ?? []),
    o.held_from_list ?? 0,
    now,
    now,
  );
}

export interface FreestyleOperatorOverrides {
  slug: string;
  name?: string;
  kind?: string;
  definition?: string;
  decomposition?: string | null;
  decomposition_note?: string | null;
  worked_examples?: readonly string[];
  source_note?: string | null;
  confirmation_pending?: 0 | 1;
  page_group?: string | null;
  page_order?: number | null;
}

/** One freestyle operator, stamped as the rebuild seeder stamps it. Defaults to a
 *  body operator named after its slug, with a definition, not on the operators page. */
export function insertFreestyleOperator(db: BetterSqlite3.Database, o: FreestyleOperatorOverrides): void {
  const now = nowIso();
  db.prepare(`
    INSERT INTO freestyle_operators
      (slug, name, kind, definition, decomposition, decomposition_note, worked_examples_json,
       source_note, confirmation_pending, page_group, page_order,
       created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'curator-content-seed', ?, 'curator-content-seed', 1)
  `).run(
    o.slug,
    o.name ?? o.slug.charAt(0).toUpperCase() + o.slug.slice(1).replace(/_/g, ' '),
    o.kind ?? 'body',
    o.definition ?? `A test operator named ${o.slug}.`,
    o.decomposition ?? null,
    o.decomposition_note ?? null,
    JSON.stringify(o.worked_examples ?? []),
    o.source_note ?? null,
    o.confirmation_pending ?? 0,
    o.page_group ?? null,
    o.page_order ?? null,
    now,
    now,
  );
}

export interface FreestyleGlossaryTermOverrides {
  slug: string;
  term?: string;
  definition?: string;
  aliases?: readonly string[];
  more_href?: string | null;
  more_label?: string | null;
}

/** One A to Z glossary entry, stamped as the rebuild seeder stamps it. Defaults to
 *  a term named after its slug, with a definition, no aliases and no deeper link. */
export function insertFreestyleGlossaryTerm(db: BetterSqlite3.Database, o: FreestyleGlossaryTermOverrides): void {
  const now = nowIso();
  db.prepare(`
    INSERT INTO freestyle_glossary_terms
      (slug, term, definition, aliases_json, more_href, more_label,
       created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'curator-content-seed', ?, 'curator-content-seed', 1)
  `).run(
    o.slug,
    o.term ?? o.slug.charAt(0).toUpperCase() + o.slug.slice(1).replace(/-/g, ' '),
    o.definition ?? `A test term named ${o.slug}.`,
    JSON.stringify(o.aliases ?? []),
    o.more_href ?? null,
    o.more_label ?? null,
    now,
    now,
  );
}

/** One trick family label folding into a family. */
export function insertFreestyleFamilySublabel(
  db: BetterSqlite3.Database,
  label: string,
  family_slug: string,
): void {
  const now = nowIso();
  db.prepare(`
    INSERT INTO freestyle_family_sublabels
      (label, family_slug, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, 'curator-content-seed', ?, 'curator-content-seed', 1)
  `).run(label, family_slug, now, now);
}

export function insertFreestyleTrickModifierLink(
  db: BetterSqlite3.Database,
  trick_slug: string,
  modifier_slug: string,
  apply_order: number = 1,
): void {
  db.prepare(`
    INSERT INTO freestyle_trick_modifier_links
      (trick_slug, modifier_slug, apply_order)
    VALUES (?, ?, ?)
  `).run(trick_slug, modifier_slug, apply_order);
}

export function insertActivePlayerVouch(
  db: BetterSqlite3.Database,
  o: ActivePlayerVouchOverrides,
): string {
  const id = o.id ?? `apv-test-${uid()}`;
  db.prepare(`
    INSERT INTO active_player_vouches (
      id, created_at, created_by,
      voucher_member_id, target_member_id,
      vouched_at, reason_text,
      old_active_player_expires_at, new_active_player_expires_at
    ) VALUES (?, ?, 'system', ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    o.created_at ?? nowIso(),
    o.voucher_member_id,
    o.target_member_id,
    o.vouched_at ?? nowIso(),
    o.reason_text ?? null,
    o.old_active_player_expires_at ?? null,
    o.new_active_player_expires_at ?? null,
  );
  return id;
}

// ── Club Viability Signals ───────────────────────────────────────────────────

export interface ClubViabilitySignalOverrides {
  id?: string;
  created_at?: string;
  member_id?: string;
  // Pass null explicitly to insert a candidate-keyed flag row (an activity
  // answer about an unpromoted candidate); omit for the club-keyed default.
  club_id?: string | null;
  source_stage?: string;
  activity_signal?: string;
  source_entity_type?: string | null;
  source_entity_id?: string | null;
}

export function insertClubViabilitySignal(db: BetterSqlite3.Database, o: ClubViabilitySignalOverrides = {}): string {
  const id = o.id ?? `cvs_${uid()}`;
  db.prepare(`
    INSERT INTO club_viability_signals
      (id, created_at, created_by, member_id, club_id,
       source_stage, activity_signal, source_entity_type, source_entity_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, o.created_at ?? nowIso(), SYS,
    o.member_id ?? `mem_${uid()}`,
    'club_id' in o ? o.club_id : `club_${uid()}`,
    o.source_stage ?? 'stage1b_affiliated',
    o.activity_signal ?? 'active',
    o.source_entity_type ?? null,
    o.source_entity_id ?? null,
  );
  return id;
}

export interface ClubInsightNoteOverrides {
  id?: string;
  created_at?: string;
  member_id?: string;
  club_id?: string | null;
  source_stage?: 'onboarding_club_card' | 'onboarding_club_wrapup';
  note_text?: string | null;
  source_entity_type?: string | null;
  source_entity_id?: string | null;
}

// Member-authored club knowledge from the onboarding wizard. club_id is
// optional: a note about the member's area belongs to no club.
export function insertClubInsightNote(db: BetterSqlite3.Database, o: ClubInsightNoteOverrides = {}): string {
  const id = o.id ?? `cin_${uid()}`;
  db.prepare(`
    INSERT INTO club_insight_notes
      (id, created_at, created_by, member_id, club_id,
       source_stage, note_text, source_entity_type, source_entity_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, o.created_at ?? nowIso(), SYS,
    o.member_id ?? `mem_${uid()}`,
    'club_id' in o ? o.club_id : null,
    o.source_stage ?? 'onboarding_club_card',
    // An explicit null is the purged state an account deletion leaves behind:
    // the row survives, its text does not. Presence, not truthiness, decides,
    // so a test can seed that state instead of getting the default note.
    'note_text' in o ? o.note_text : 'A note a member left about this club.',
    o.source_entity_type ?? null,
    o.source_entity_id ?? null,
  );
  return id;
}

// ── Member galleries ───────────────────────────────────────────────────────────

export interface MemberGalleryOverrides {
  id?: string;
  owner_member_id?: string;
  name?: string;
  description?: string;
  is_default?: number;
  sort_order?: string;
  /** The chosen cover photo; NULL (the default) means the newest photo stands in. */
  cover_media_id?: string | null;
  created_at?: string;
  /** The actor on the row. Defaults to the system actor; pass the owner's id for
   *  a gallery the member created themselves. */
  created_by?: string;
  updated_by?: string;
}

// A named gallery (member or curator). Default is_default=0 so it appears on the
// /media/:galleryId surface and in the sitemap. Pass an existing owner_member_id
// (foreign_keys are ON in the test DB).
export function insertMemberGallery(db: BetterSqlite3.Database, o: MemberGalleryOverrides = {}): string {
  const id = o.id ?? `gallery_${uid()}`;
  // A member's own gallery is created and updated by that member, not by the
  // system, and a row a test creates should be a row the application could have
  // created. Callers seeding a member-owned gallery pass the owner; the curator's
  // own galleries keep the system actor, which is what the curator path writes.
  const actor = o.created_by ?? SYS;
  db.prepare(`
    INSERT INTO member_galleries
      (id, created_at, created_by, updated_at, updated_by, version,
       owner_member_id, name, description, is_default, sort_order, cover_media_id)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `).run(
    id, o.created_at ?? nowIso(), actor, o.created_at ?? nowIso(), o.updated_by ?? actor,
    o.owner_member_id ?? `mem_${uid()}`,
    o.name ?? `Gallery ${id}`,
    o.description ?? '',
    o.is_default ?? 0,
    o.sort_order ?? 'upload_desc',
    o.cover_media_id ?? null,
  );
  return id;
}

// One AND-criterion on a named gallery: an item belongs to the gallery only if
// it carries every criterion tag. A personal gallery has exactly one, the
// owner's `#by_<slug>` uploader tag.
export function insertGalleryCriterionTag(
  db: BetterSqlite3.Database,
  galleryId: string,
  tagId: string,
): void {
  db.prepare(`
    INSERT INTO member_gallery_tags (gallery_id, tag_id, created_at, created_by)
    VALUES (?, ?, ?, ?)
  `).run(galleryId, tagId, nowIso(), SYS);
}

// One NOT-criterion on a named gallery: an item carrying this tag is kept out of
// the gallery even when it satisfies every criterion tag.
export function insertGalleryExcludeTag(
  db: BetterSqlite3.Database,
  galleryId: string,
  tagId: string,
): void {
  db.prepare(`
    INSERT INTO member_gallery_exclude_tags (gallery_id, tag_id, created_at, created_by)
    VALUES (?, ?, ?, ?)
  `).run(galleryId, tagId, nowIso(), SYS);
}

// An off-site link rendered beside a gallery. A link is publicly visible only
// once intake has verified it (validated_at stamped) and it carries no
// quarantine reason, so the default here is the verified, unquarantined row.
export interface GalleryExternalLinkOverrides {
  id?: string;
  gallery_id: string;
  label?: string;
  url?: string;
  validated_at?: string | null;
  quarantine_reason?: string | null;
  sort_order?: number;
  created_at?: string;
}

export function insertGalleryExternalLink(
  db: BetterSqlite3.Database,
  o: GalleryExternalLinkOverrides,
): string {
  const id = o.id ?? `gallink-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO gallery_external_links (
      id, created_at, created_by, updated_at, updated_by, version,
      gallery_id, label, url, validated_at, quarantine_reason, sort_order
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `).run(
    id, at, SYS, at, SYS,
    o.gallery_id,
    o.label ?? `Link ${id}`,
    o.url   ?? `https://example.test/${id}`,
    o.validated_at      === undefined ? at   : o.validated_at,
    o.quarantine_reason === undefined ? null : o.quarantine_reason,
    o.sort_order ?? 0,
  );
  return id;
}

// ── Media job (asynchronous curator video pipeline) ──────────────────────────

// The row that tracks one admin-initiated video upload through sign, finalize,
// transcode and publish. The admin who started it is what the status page
// authorizes on, so it is required.
export interface MediaJobOverrides {
  id?: string;
  admin_member_id: string;
  kind?: 'curator_video';
  state?: 'pending_upload' | 'pending_transcode' | 'processing' | 'succeeded' | 'failed';
  created_at?: string;
  created_by?: string;
}

export function insertMediaJob(db: BetterSqlite3.Database, o: MediaJobOverrides): string {
  const id = o.id ?? `mj-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  const by = o.created_by ?? SYS;
  db.prepare(`
    INSERT INTO media_jobs (
      id, created_at, created_by, updated_at, updated_by, version,
      kind, state, admin_member_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    id, at, by, at, by,
    o.kind  ?? 'curator_video',
    o.state ?? 'pending_upload',
    o.admin_member_id,
  );
  return id;
}

// ── Outbox email ───────────────────────────────────────────────────────────────

export interface OutboxEmailOverrides {
  id?: string;
  recipient_email?: string | null;
  recipient_member_id?: string | null;
  mailing_list_id?: string | null;
  subject?: string;
  body_text?: string | null;
  template_key?: string | null;
  status?: 'pending' | 'sending' | 'sent' | 'failed' | 'dead_letter' | 'manual_review';
  last_error?: string | null;
  sent_at?: string | null;
  created_at?: string;
  /** Which sending stream the row is charged to; the column defaults to transactional. */
  stream?: 'transactional' | 'bulk';
  /** When the drain last tried this row, which is what a dead letter ages on. */
  last_attempt_at?: string | null;
  /** An administrator's disposition of a message that will never be delivered. */
  reviewed_at?: string | null;
  reviewed_by_member_id?: string | null;
  review_note?: string | null;
  /** The identifier the mail provider returned for the send; a later bounce or
   *  complaint names the same value, which is how it finds this row. */
  provider_message_id?: string | null;
  /** The key a sender enqueues under so a repeat send mails nothing twice. */
  idempotency_key?: string | null;
}

export interface MailingListOverrides {
  slug?: string;
  name?: string;
  status?: string;
  /** Whether a member may withdraw themselves; the column defaults to 1. */
  is_member_manageable?: 0 | 1;
  /** Where the recipients come from: their own subscriptions, or a group roster. */
  recipient_source?: 'subscription' | 'group';
  source_group_id?: string | null;
  /** The list's outbound alias; null means the platform default sender. */
  from_identity?: string | null;
  /** Prepended to outgoing subjects; the column defaults to empty. */
  subject_prefix?: string;
  /** Whether composing is limited to a configured sender population. */
  restricted_sending?: 0 | 1;
}

/**
 * A mailing list on its own, with no subscriber.
 *
 * The subscription factory creates a list as a side effect, but only a plain
 * subscription-backed one. A group-backed list, and the manageability flag that
 * decides whether its mail may carry an unsubscribe control, need setting
 * directly.
 */
export function insertMailingList(db: BetterSqlite3.Database, o: MailingListOverrides = {}): string {
  const slug = o.slug ?? `list_${uid()}`;
  db.prepare(`
    INSERT INTO mailing_lists (
      slug, updated_at, name, description, status,
      is_member_manageable, recipient_source, source_group_id,
      from_identity, subject_prefix, restricted_sending
    ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    slug, nowIso(),
    o.name ?? slug,
    o.status ?? 'active',
    o.is_member_manageable ?? 1,
    o.recipient_source ?? 'subscription',
    o.source_group_id ?? null,
    o.from_identity ?? null,
    o.subject_prefix ?? '',
    o.restricted_sending ?? 0,
  );
  return slug;
}

export function insertOutboxEmail(db: BetterSqlite3.Database, o: OutboxEmailOverrides = {}): string {
  const id = o.id ?? `outbox_${uid()}`;
  // Stamped now, as the send path stamps a message, so a seeded row sits inside
  // the recent windows the email log and the health pages default to.
  const ts = o.created_at ?? nowIso();
  // A sent message always carries its send time, as marking a row sent stamps
  // it; without one the row would never count among mail sent in a window.
  const sentAt = o.sent_at !== undefined ? o.sent_at : (o.status === 'sent' ? ts : null);
  // The CHECK constraint requires at least one addressing column; default to a
  // recipient_email when the caller supplies none.
  const recipientEmail = o.recipient_email !== undefined ? o.recipient_email
    : (o.recipient_member_id || o.mailing_list_id) ? null : `outbox_${id}@example.com`;
  db.prepare(`
    INSERT INTO outbox_emails (
      id, created_at, created_by, updated_at, updated_by, version,
      recipient_email, recipient_member_id, mailing_list_id,
      subject, body_text, template_key, status, last_error, sent_at,
      stream, last_attempt_at,
      reviewed_at, reviewed_by_member_id, review_note,
      provider_message_id, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, ts, SYS, ts, SYS,
    recipientEmail,
    o.recipient_member_id ?? null,
    o.mailing_list_id ?? null,
    o.subject ?? 'Test email',
    o.body_text ?? null,
    o.template_key ?? null,
    o.status ?? 'pending',
    o.last_error ?? null,
    sentAt,
    o.stream ?? 'transactional',
    o.last_attempt_at ?? null,
    o.reviewed_at ?? null,
    o.reviewed_by_member_id ?? null,
    o.review_note ?? null,
    o.provider_message_id ?? null,
    o.idempotency_key ?? null,
  );
  return id;
}

// ── Recurring donation lifecycle transition ─────────────────────────────────
//
// One row of the append-only ledger of a recurring gift's lifecycle. The
// member is denormalised onto the row, as the webhook writer stores it, so the
// caller passes the subscription and its member together.
export interface RecurringDonationTransitionOverrides {
  id?: string;
  recurring_subscription_id: string;
  member_id: string;
  stripe_event_id?: string | null;
  stripe_subscription_id?: string;
  stripe_invoice_id?: string | null;
  event_type?: string;
  lifecycle_event_code?: 'activated' | 'charge_succeeded' | 'charge_failed'
    | 'cancel_requested' | 'canceled' | 'updated';
  old_status?: 'incomplete' | 'active' | 'past_due' | 'canceled' | null;
  new_status?: 'active' | 'past_due' | 'canceled' | null;
  occurred_at?: string;
  reason_text?: string | null;
  correlation_key?: string | null;
}

export function insertRecurringDonationTransition(
  db: BetterSqlite3.Database,
  o: RecurringDonationTransitionOverrides,
): string {
  const id = o.id ?? `rdst-test-${uid()}`;
  const at = o.occurred_at ?? nowIso();
  db.prepare(`
    INSERT INTO recurring_donation_subscription_transitions (
      id, created_at, created_by,
      recurring_subscription_id, member_id,
      stripe_event_id, stripe_subscription_id, stripe_invoice_id,
      event_type, lifecycle_event_code,
      old_status, new_status, occurred_at, reason_text, correlation_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, at, SYS,
    o.recurring_subscription_id, o.member_id,
    o.stripe_event_id ?? null,
    o.stripe_subscription_id ?? `sub-test-${uid()}`,
    o.stripe_invoice_id ?? null,
    o.event_type ?? 'customer.subscription.created',
    o.lifecycle_event_code ?? 'activated',
    o.old_status === undefined ? 'incomplete' : o.old_status,
    o.new_status === undefined ? 'active' : o.new_status,
    at,
    o.reason_text ?? null,
    o.correlation_key ?? null,
  );
  return id;
}

// ── System config tunable ───────────────────────────────────────────────────
//
// One row in the append-only system_config table. `readIntConfig` and the
// rate-limit buckets read the latest effective value per key through the
// system_config_current view, so effective_start_at defaults to the insert
// time, current at once and later than the schema's seeded rows, and value_json is the raw JSON string (e.g. '2' for an integer cap).

export interface SystemConfigOverrides {
  id?: string;
  config_key: string;
  value_json: string;
  effective_start_at?: string;
  reason_text?: string;
  changed_by_member_id?: string | null;
  created_at?: string;
}

export function insertSystemConfig(db: BetterSqlite3.Database, o: SystemConfigOverrides): string {
  const id = o.id ?? `syscfg_${uid()}`;
  const ts = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO system_config
      (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, ts, o.config_key, o.value_json,
    o.effective_start_at ?? ts,
    o.reason_text ?? 'Test tunable',
    o.changed_by_member_id ?? null,
  );
  return id;
}

// ── Email template ───────────────────────────────────────────────────────────
//
// One email_templates row. Every test DB is pre-seeded with the committed
// sidecar set by createTestDb, so this factory exists for overrides: replacing
// a seeded template's wording or flags for a suite (template_key is UNIQUE, so
// INSERT OR REPLACE on the same key supersedes the seeded row).

export interface EmailTemplateOverrides {
  id?: string;
  template_key: string;
  subject_template?: string;
  body_template?: string;
  is_enabled?: number;
  pii_classification?: 'public' | 'internal' | 'confidential' | 'restricted';
}

export function insertEmailTemplate(db: BetterSqlite3.Database, o: EmailTemplateOverrides): string {
  const id = o.id ?? `emailtpl_${uid()}`;
  db.prepare(`
    INSERT OR REPLACE INTO email_templates
      (id, created_at, created_by, updated_at, updated_by, version,
       template_key, subject_template, body_template, is_enabled, pii_classification)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), SYS, nowIso(), SYS,
    o.template_key,
    o.subject_template ?? `Test subject for ${o.template_key}`,
    o.body_template ?? 'Hello {memberName},\ntest body.',
    o.is_enabled ?? 1,
    o.pii_classification ?? 'internal',
  );
  return id;
}

// ── Platform alarm ───────────────────────────────────────────────────────────
//
// One system_alarm_events row, as the alarm-notification ingest would write it.

export interface SystemAlarmEventOverrides {
  id?: string;
  alarm_type?: string;
  severity?: 'info' | 'warning' | 'critical';
  raised_at?: string;
  cleared_at?: string | null;
  status?: 'active' | 'cleared' | 'acknowledged';
  acknowledged_by_member_id?: string | null;
  acknowledged_at?: string | null;
  acknowledgment_note?: string | null;
  details_json?: string;
}

export function insertSystemAlarmEvent(
  db: BetterSqlite3.Database,
  o: SystemAlarmEventOverrides = {},
): string {
  const id = o.id ?? `alarm_${uid()}`;
  const raisedAt = o.raised_at ?? nowIso();
  db.prepare(`
    INSERT INTO system_alarm_events (
      id, created_at, created_by, updated_at, updated_by, version,
      alarm_type, severity, raised_at, cleared_at, status,
      acknowledged_by_member_id, acknowledged_at, acknowledgment_note, details_json
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, raisedAt, SYS, raisedAt, SYS,
    o.alarm_type ?? 'footbag-test-alarm',
    o.severity ?? 'critical',
    raisedAt,
    o.cleared_at ?? null,
    o.status ?? 'active',
    o.acknowledged_by_member_id ?? null,
    o.acknowledged_at ?? null,
    o.acknowledgment_note ?? null,
    o.details_json ?? '{}',
  );
  return id;
}

// ── SES feedback event ───────────────────────────────────────────────────────
//
// One ses_events row: the idempotency claim the feedback webhook writes per
// processed notification, and the source the health view counts bounce and
// complaint volume from.

export interface SesEventOverrides {
  message_id?: string;
  created_at?: string;
  event_type?: 'bounce' | 'complaint';
  processed_at?: string;
  /** Addresses this one notification covered; the health view sums these
   *  rather than counting rows, because one notification can name several. */
  recipient_count?: number;
  /** The provider's identifier for the message being reported on, distinct from
   *  the notification's own identifier that keys this row. */
  mail_message_id?: string | null;
  /** The outbox row that identifier resolved to, where one was found. */
  outbox_email_id?: string | null;
}

export function insertSesEvent(db: BetterSqlite3.Database, o: SesEventOverrides = {}): string {
  const messageId = o.message_id ?? `sns_${uid()}`;
  const ts = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO ses_events (
      message_id, created_at, event_type, processed_at, recipient_count,
      mail_message_id, outbox_email_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    messageId, ts, o.event_type ?? 'bounce', o.processed_at ?? ts,
    o.recipient_count ?? 1,
    o.mail_message_id ?? null,
    o.outbox_email_id ?? null,
  );
  return messageId;
}

// ── Private-field canaries ───────────────────────────────────────────────────

/**
 * Two members carrying distinctive fake values in every private field a page
 * could leak, so a privacy check can search rendered pages for the value
 * itself rather than for a label.
 *
 * `hidden` keeps every opt-in field switched off and also holds the fields that
 * have no opt-in at all (birth date, declared former surname and old email, a
 * donation dedication, the references and amounts of a one-time and a yearly
 * gift, an administrator's message). `shown` is a Hall of Fame
 * honoree, so it has a public profile, with every contact field opted in to
 * members and a biography and city, which stay members-only even on an
 * honoree's profile. The values are fake and appear nowhere else in any
 * fixture, so a hit is never a coincidence. Who may see each value is decided
 * by the caller, not here.
 */
export interface PrivateFieldCanarySubject {
  id: string;
  slug: string;
  loginEmail: string;
  phone: string;
  whatsapp: string;
  bio: string;
  city: string;
}

export interface PrivateFieldCanaries {
  hidden: PrivateFieldCanarySubject & {
    birthDate: string;
    formerSurname: string;
    oldEmail: string;
    donationNote: string;
    adminMessageBody: string;
    /** The one-time gift that carries the dedication, and a running yearly gift. */
    payment: { reference: string; amountCents: number; intentId: string; checkoutSessionId: string };
    yearlyGift: { reference: string; amountCents: number; subscriptionId: string };
  };
  shown: PrivateFieldCanarySubject;
}

export function seedPrivateFieldCanaries(
  db: BetterSqlite3.Database,
  prefix = 'canary',
): PrivateFieldCanaries {
  const p = prefix.toLowerCase().replace(/[^a-z0-9]/g, '');
  const subject = (kind: 'hidden' | 'shown', digit: string): PrivateFieldCanarySubject => ({
    id: `${p}-${kind}`,
    slug: `${p}_${kind}`,
    loginEmail: `${p}-${kind}-login@example.test`,
    phone: `+1 555 01${digit}4 7731`,
    whatsapp: `+1 555 01${digit}4 7742`,
    bio: `Zqx${p}${kind}bio private biography`,
    city: `Zqx${p}${kind}city`,
  });
  const hidden = {
    ...subject('hidden', '1'),
    birthDate: '1931-02-03',
    formerSurname: `Zqx${p}formersurname`,
    oldEmail: `${p}-old-email@example.test`,
    donationNote: `Zqx${p} donation dedication`,
    adminMessageBody: `Zqx${p} administrator message body`,
    payment: {
      reference: `pay_zqx${p}gift`, amountCents: 731937,
      intentId: `pi_zqx${p}gift`, checkoutSessionId: `cs_zqx${p}gift`,
    },
    yearlyGift: { reference: `rds_zqx${p}yearly`, amountCents: 684953, subscriptionId: `sub_zqx${p}yearly` },
  };
  const shown = subject('shown', '2');

  insertMember(db, {
    id: hidden.id, slug: hidden.slug, real_name: 'Hidden Canary', display_name: 'Hidden Canary',
    login_email: hidden.loginEmail, bio: hidden.bio, city: hidden.city,
    birth_date: hidden.birthDate, whatsapp: hidden.whatsapp, whatsapp_visible: 0,
  });
  insertMember(db, {
    id: shown.id, slug: shown.slug, real_name: 'Shown Canary', display_name: 'Shown Canary',
    login_email: shown.loginEmail, bio: shown.bio, city: shown.city,
    whatsapp: shown.whatsapp, whatsapp_visible: 1, is_hof: 1, hof_inducted_year: 1999,
  });
  // The member row builder has no phone or email-visibility override; these
  // are the same columns the profile edit writes.
  const contact = db.prepare(
    'UPDATE members SET phone = ?, phone_visible = ?, email_visibility = ? WHERE id = ?',
  );
  contact.run(hidden.phone, 0, 'private', hidden.id);
  contact.run(shown.phone, 1, 'members', shown.id);

  insertMemberDeclaredAnchor(db, { member_id: hidden.id, anchor_type: 'former_surname', anchor_value: hidden.formerSurname });
  insertMemberDeclaredAnchor(db, { member_id: hidden.id, anchor_type: 'old_email', anchor_value: hidden.oldEmail });
  insertPayment(db, {
    id: hidden.payment.reference, member_id: hidden.id, payment_type: 'donation', status: 'succeeded',
    amount_cents: hidden.payment.amountCents, donation_note: hidden.donationNote,
    stripe_payment_intent_id: hidden.payment.intentId, stripe_checkout_session_id: hidden.payment.checkoutSessionId,
  });
  insertRecurringDonationSubscription(db, {
    id: hidden.yearlyGift.reference, member_id: hidden.id, amount_cents: hidden.yearlyGift.amountCents,
    stripe_subscription_id: hidden.yearlyGift.subscriptionId,
  });
  const item = insertWorkQueueItem(db, { entity_id: hidden.id, entity_type: 'member' });
  insertMemberMessage(db, {
    recipient_member_id: hidden.id, work_queue_item_id: item,
    subject: 'A question from an administrator', body_text: hidden.adminMessageBody,
  });
  return { hidden, shown };
}

