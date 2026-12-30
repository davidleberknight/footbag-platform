/**
 * What the public snapshot holds of every table and column.
 *
 * The public snapshot is the database a developer runs the site on after
 * launch: an extract, made on staging from its fresh copy of production, of
 * what an anonymous visitor can read on the site, plus the non-personal
 * configuration a local site needs (design decision "Migrations and
 * Non-production Databases with a Live Production Database", DD §1.18). It
 * holds no account but the system member's, and no contact, credential,
 * payment or members-only field.
 *
 * It is an allowlist. Nothing here has a default: a table or column this file
 * does not name stops the build, and a test fails until someone decides it.
 * Keep what a visitor who is not signed in can read on the site, and anything
 * else, an editor's note on a record included, that holds no personal data,
 * credential, payment or member's private content. If that is unclear, leave it
 * out.
 *
 * - keep: copied as it stands.
 * - clear: written as NULL.
 * - rewrite: written as the given SQL expression, because the column may not be
 *   NULL, or because its value must follow which rows were kept.
 * - rows: which rows are copied; null means all of them.
 *
 * The expressions read the source database, attached as `snapshot`. Inside a
 * subquery every table is written `snapshot.<name>`: a bare name there would
 * read the half-built result instead.
 */

export interface SnapshotTable {
  readonly rows: string | null;
  readonly keep: readonly string[];
  readonly clear?: readonly string[];
  readonly rewrite?: Readonly<Record<string, string>>;
}

export interface LeftOutTable {
  readonly leftOut: string;
}

export type SnapshotEntry = SnapshotTable | LeftOutTable;

export function isInSnapshot(entry: SnapshotEntry): entry is SnapshotTable {
  return !('leftOut' in entry);
}

/**
 * The system configuration key the build marks its result with. Never the key a
 * copy of production carries: that one makes the local reset refuse and limits
 * the development sign-in, because such a copy holds real accounts.
 */
export const PUBLIC_SNAPSHOT_CONFIG_KEY = 'public_snapshot';

/** What stands in for an author or a free-text reason, either of which can name a member. */
const CONSTANT = `'public_snapshot'`;
const AUTHORS = { created_by: CONSTANT, updated_by: CONSTANT };

const SYSTEM_MEMBER = `SELECT m.id FROM snapshot.members m WHERE m.is_system = 1`;

// Each rule below takes the name its table goes by, so one statement of it
// serves both the table's own rows and the references into it.

/** Published events only: a draft, a pending request and a canceled event have no public page. */
const publicEvent = (t: string): string => `${t}.status IN ('reg_open', 'closed', 'completed')`;
const EVENTS = `SELECT ev.id FROM snapshot.events ev WHERE ${publicEvent('ev')}`;

/** An archived club has no public page. */
const publicClub = (t: string): string => `${t}.status IN ('active', 'inactive')`;
const CLUBS = `SELECT cl.id FROM snapshot.clubs cl WHERE ${publicClub('cl')}`;

/** Curator media: a member's own upload stays behind, even one shown publicly. */
const curatorMedia = (t: string): string =>
  `${t}.moderation_status = 'active' AND ${t}.uploader_member_id IN (${SYSTEM_MEMBER})`;
const MEDIA = `SELECT mi.id FROM snapshot.media_items mi WHERE ${curatorMedia('mi')}`;
const GALLERIES = `SELECT mg.id FROM snapshot.member_galleries mg WHERE mg.owner_member_id IN (${SYSTEM_MEMBER})`;

/** A tag goes with what carries it, so a tag only members used is left behind. */
const publicTag = (t: string): string => `(
  ${t}.id IN (SELECT ev.hashtag_tag_id FROM snapshot.events ev WHERE ${publicEvent('ev')})
  OR ${t}.id IN (SELECT cl.hashtag_tag_id FROM snapshot.clubs cl WHERE ${publicClub('cl')})
  OR (${t}.retired_at IS NULL AND (
    ${t}.id IN (SELECT mt.tag_id FROM snapshot.media_tags mt WHERE mt.media_id IN (${MEDIA}))
    OR ${t}.id IN (SELECT gt.tag_id FROM snapshot.member_gallery_tags gt WHERE gt.gallery_id IN (${GALLERIES}))
    OR ${t}.id IN (SELECT gx.tag_id FROM snapshot.member_gallery_exclude_tags gx WHERE gx.gallery_id IN (${GALLERIES})))))`;
const TAGS = `SELECT tg.id FROM snapshot.tags tg WHERE ${publicTag('tg')}`;

/** Current records, and the provisional steps the records page shows in one record's progression. */
const publicRecord = (t: string): string =>
  `(${t}.confidence IN ('verified', 'probable') OR (${t}.confidence = 'provisional' AND ${t}.trick_name = 'Unique Fearless'))`;

/**
 * A history page exists for an honoree, a result or a standing record. One that
 * exists only because a member claimed the person is left out: that link is the
 * member's.
 */
const publicPerson = (t: string): string => `${t}.source_scope = 'CANONICAL' AND (${t}.hof_member = 1 OR ${t}.bap_member = 1
  OR ${t}.person_id IN (SELECT rp.historical_person_id FROM snapshot.event_result_entry_participants rp
    JOIN snapshot.event_result_entries re ON re.id = rp.result_entry_id WHERE re.event_id IN (${EVENTS}))
  OR ${t}.person_id IN (SELECT fr.person_id FROM snapshot.freestyle_records fr WHERE fr.confidence IN ('verified', 'probable')))`;
const PERSONS = `SELECT hp.person_id FROM snapshot.historical_persons hp WHERE ${publicPerson('hp')}`;

/** The dictionary shows active tricks, and pending ones marked as pending. */
const publicTrick = (t: string): string => `(${t}.is_active = 1 OR ${t}.review_status = 'pending')`;
const TRICKS = `SELECT ft.slug FROM snapshot.freestyle_tricks ft WHERE ${publicTrick('ft')}`;

/** News the site writes or an administrator posts. A blog or Community post is a member's. */
const OFFICIAL_NEWS = `is_public = 1 AND published_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')
  AND news_type IN ('event_published', 'event_results', 'event_canceled', 'club_created', 'club_archived',
    'member_honor', 'vote_results', 'announcement', 'system')
  AND (entity_type IS NULL OR entity_type <> 'event' OR entity_id IN (${EVENTS}))`;

const onlyIfKept = (column: string, kept: string): string =>
  `CASE WHEN ${column} IN (${kept}) THEN ${column} END`;

/**
 * The settings a local site runs on, key by key, each a public limit, length or
 * price. A key named in neither list fails a test, so a setting added later is
 * decided rather than copied.
 *
 * One list of words rather than quoted names, because a quoted name in source is
 * taken as proof that the site reads that setting, and copying one reads nothing.
 */
export const SNAPSHOT_CONFIG_KEYS: readonly string[] = `
  active_player_duration_days active_player_expiry_reminder_days_1 active_player_expiry_reminder_days_2
  admin_inactivity_alert_days admin_queue_digest_interval_days admin_queue_stale_escalation_days
  announce_send_rate_limit_per_day audit_retention_days avatar_upload_rate_limit_per_hour
  ballot_retention_days bootstrap_claim_rate_limit_max_per_ip bootstrap_claim_rate_limit_max_per_member
  bootstrap_claim_rate_limit_window_minutes bounce_rate_alarm_threshold_per_10k bulk_halt_min_sent_in_window
  club_report_rate_limit_per_hour complaint_rate_alarm_threshold_per_10k curator_write_rate_limit_per_hour
  deceased_cleanup_grace_days declared_anchor_rate_limit_max_per_member
  declared_anchor_rate_limit_window_minutes donation_rate_limit_per_hour email_verify_expiry_hours
  event_registration_rate_limit_per_hour event_registration_reminder_days event_results_reminder_days
  gallery_write_rate_limit_per_hour group_email_rate_limit_per_hour hp_claim_rate_limit_max_per_ip
  hp_claim_rate_limit_max_per_member hp_claim_rate_limit_window_minutes hp_claim_view_rate_limit_max_per_ip
  hp_claim_view_rate_limit_max_per_member jwt_expiry_hours link_help_request_rate_limit_max_per_member
  link_help_request_rate_limit_window_minutes login_account_rate_limit_max_attempts
  login_account_rate_limit_window_minutes login_cooldown_minutes login_rate_limit_max_attempts
  login_rate_limit_window_minutes media_edit_rate_limit_per_hour media_flag_rate_limit_per_hour
  media_page_size member_cleanup_grace_days member_search_rate_limit_max_per_ip
  member_search_rate_limit_max_per_member member_search_rate_limit_window_minutes
  onboarding_birth_date_change_max outbox_batch_limit outbox_bulk_batch_limit outbox_max_retry_attempts
  outbox_poll_interval_seconds outbox_retention_days outbox_retry_base_seconds
  outbox_sending_lease_seconds outbox_throttle_retry_seconds password_change_rate_limit_max_attempts
  password_change_rate_limit_window_minutes password_reset_expiry_hours
  password_reset_rate_limit_max_attempts password_reset_rate_limit_window_minutes payment_retention_days
  photo_upload_max_file_mb photo_upload_max_files_per_submit photo_upload_max_submit_mb
  photo_upload_rate_limit_per_hour profile_edit_rate_limit_per_hour purchase_tier_rate_limit_per_hour
  reconciliation_expiry_days reconciliation_grace_minutes reconciliation_summary_interval_days
  reconciliation_window_days register_rate_limit_max_attempts register_rate_limit_window_minutes
  system_health_window_hours tier1_price_cents tier2_price_cents token_cleanup_threshold_days
  unfinished_account_cleanup_days verify_resend_rate_limit_max_attempts verify_resend_rate_limit_window_minutes
  video_submission_rate_limit_per_hour vouch_rate_limit_max_per_hour vouch_rate_limit_window_minutes
  work_queue_resolve_rate_limit_per_hour
`.trim().split(/\s+/);

/** Settings that record how production is being run; the code's own defaults serve a local site. */
export const LEFT_OUT_CONFIG_KEYS: Readonly<Record<string, string>> = {
  bulk_send_paused: 'an operator stop on production',
  email_outbox_paused: 'an operator stop on production',
  payments_paused: 'an operator stop on production',
  payments_declared_mode: 'how production takes payments',
  post_cutover: 'whether production has completed its cutover',
  production_copy: 'the marker of a copy that holds real accounts',
};

// Why a table is left out, each reason stated once.
const MEMBER = "about a member, or a member's own content";
const CREDENTIAL = 'credentials';
const MONEY = 'payments';
const STAFF = 'the administrators\' own work';
const CONTACT = 'mail and the addresses it went to';
const MIGRATED = 'personal records from the old site that no public page shows';
const RUNTIME = "a record of the running site's own operation";

export const PUBLIC_SNAPSHOT_REGISTER: Readonly<Record<string, SnapshotEntry>> = {
  // Events and results.
  events: {
    rows: publicEvent('events'),
    keep: ['id', 'created_at', 'updated_at', 'version', 'title', 'description', 'start_date', 'end_date',
      'start_time', 'end_time', 'time_zone', 'city', 'region', 'country', 'registration_deadline',
      'is_attendee_registration_open', 'is_tshirt_size_collected', 'status', 'registration_status', 'reg_opened_at',
      'payment_enabled', 'currency', 'competitor_fee_cents', 'attendee_fee_cents', 'prize_money_total_cents',
      'prize_money_currency', 'hashtag_tag_id'],
    clear: ['host_legacy_club_candidate_id', 'sanction_requested_at', 'sanction_requested_by_member_id',
      'sanction_justification', 'sanction_decided_at', 'sanction_decided_by_member_id', 'sanction_decision_reason',
      'sanction_deviations', 'sanction_entry_fee_includes', 'sanction_event_frequency', 'sanction_years_held',
      'sanction_expected_players', 'sanction_expected_spectators', 'sanction_permits', 'sanction_insurance',
      'canceled_at', 'cancel_reason', 'canceled_by_member_id', 'not_held_at', 'not_held_by_member_id'],
    rewrite: {
      ...AUTHORS,
      // A pending or refused request is between the organizer and IFPA.
      sanction_status: `CASE WHEN sanction_status = 'approved' THEN 'approved' ELSE 'none' END`,
      host_club_id: onlyIfKept('host_club_id', CLUBS),
      cover_media_id: onlyIfKept('cover_media_id', MEDIA),
      external_url: `CASE WHEN external_url_validated_at IS NOT NULL THEN external_url END`,
      external_url_validated_at: `CASE WHEN external_url IS NOT NULL THEN external_url_validated_at END`,
    },
  },
  event_disciplines: {
    rows: `event_id IN (${EVENTS})`,
    keep: ['id', 'created_at', 'updated_at', 'version', 'event_id', 'name', 'discipline_category', 'game_id',
      'custom_game_name', 'team_type', 'gender_eligibility', 'division_class', 'offers_prize_money', 'sort_order',
      'is_aggregate_standing'],
    rewrite: {
      // The schema lets only the results loader create a team division, so that
      // one author's name stays.
      created_by: `CASE WHEN created_by = 'seed_loader' THEN created_by ELSE ${CONSTANT} END`,
      updated_by: CONSTANT,
    },
  },
  event_result_entries: {
    rows: `event_id IN (${EVENTS})`,
    keep: ['id', 'created_at', 'updated_at', 'version', 'event_id', 'discipline_id', 'placement', 'score_text'],
    clear: ['results_upload_id'],
    rewrite: AUTHORS,
  },
  event_result_entry_participants: {
    rows: `result_entry_id IN (SELECT re.id FROM snapshot.event_result_entries re WHERE re.event_id IN (${EVENTS}))`,
    keep: ['id', 'created_at', 'updated_at', 'version', 'result_entry_id', 'participant_order', 'display_name'],
    clear: ['member_id'],
    rewrite: { ...AUTHORS, historical_person_id: onlyIfKept('historical_person_id', PERSONS) },
  },
  discipline_games: {
    rows: null,
    keep: ['id', 'created_at', 'updated_at', 'version', 'discipline_category', 'name', 'sort_order', 'allows_singles',
      'allows_doubles', 'allows_open', 'allows_women', 'allows_mixed', 'allows_novice', 'allows_intermediate',
      'allows_open_class', 'allows_masters'],
    rewrite: AUTHORS,
  },

  // Clubs.
  clubs: {
    rows: publicClub('clubs'),
    keep: ['id', 'created_at', 'updated_at', 'version', 'name', 'city', 'region', 'country',
      'kick_days', 'kick_time', 'time_zone', 'status', 'hashtag_tag_id'],
    clear: ['external_url_quarantine_reason'],
    rewrite: {
      ...AUTHORS,
      // The site shows either one, when it names people or their contacts, to members only.
      description: `CASE WHEN description_names_people(description) THEN '' ELSE description END`,
      kick_place: `CASE WHEN description_names_people(kick_place) THEN NULL ELSE kick_place END`,
      cover_media_id: onlyIfKept('cover_media_id', MEDIA),
      external_url: `CASE WHEN external_url_validated_at IS NOT NULL AND external_url_quarantine_reason IS NULL THEN external_url END`,
      external_url_validated_at: `CASE WHEN external_url_quarantine_reason IS NULL THEN external_url_validated_at END`,
    },
  },

  // Historical persons, records and honours.
  historical_persons: {
    rows: publicPerson('historical_persons'),
    keep: ['person_id', 'person_name', 'bap_member', 'bap_nickname', 'bap_induction_year', 'hof_member',
      'hof_induction_year', 'source_scope'],
    clear: ['aliases', 'legacy_member_id', 'first_year', 'last_year', 'event_count', 'placement_count',
      'freestyle_sequences', 'freestyle_max_add', 'freestyle_unique_tricks', 'freestyle_diversity_ratio',
      'signature_trick_1', 'signature_trick_2', 'signature_trick_3', 'notes', 'source'],
    rewrite: {
      // No public page says who has died.
      is_deceased: '0',
      // Once a member claims the person, the history page gives way to their
      // profile, where the country is the member's to show.
      country: `CASE WHEN person_id IN (SELECT m.historical_person_id FROM snapshot.members m WHERE m.is_system = 0) THEN NULL ELSE country END`,
    },
  },
  // An old address of a public history page; one leading to a page left out goes with it.
  historical_person_redirects: {
    rows: `historical_person_redirects.person_id IN (${PERSONS})`,
    keep: ['retired_person_id', 'person_id'],
  },
  freestyle_records: {
    rows: publicRecord('freestyle_records'),
    keep: ['id', 'record_type', 'display_name', 'trick_name', 'sort_name', 'adds_count', 'value_numeric',
      'value_text', 'achieved_date', 'date_precision', 'source', 'confidence', 'video_url', 'video_timecode', 'notes',
      'curator_review_note', 'created_at', 'updated_at'],
    rewrite: {
      person_id: onlyIfKept('person_id', PERSONS),
      superseded_by: onlyIfKept('superseded_by', `SELECT fr.id FROM snapshot.freestyle_records fr WHERE ${publicRecord('fr')}`),
    },
  },
  consecutive_kicks_records: {
    rows: null,
    keep: ['id', 'sort_order', 'section', 'subsection', 'discipline', 'year', 'rank', 'player_1', 'player_2', 'score',
      'note', 'event_date', 'event_name', 'location', 'created_at', 'updated_at'],
  },

  // News.
  news_items: {
    rows: OFFICIAL_NEWS,
    keep: ['id', 'created_at', 'updated_at', 'version', 'published_at', 'news_type', 'title', 'body', 'is_public',
      'address_slug'],
    clear: ['author_member_id'],
    rewrite: {
      ...AUTHORS,
      // Any other entity is a member or a vote, neither of which is here.
      entity_type: `CASE WHEN entity_type IN ('event', 'club') THEN entity_type END`,
      entity_id: `CASE WHEN entity_type IN ('event', 'club') THEN entity_id END`,
      // Read from the type: only these are created for an event or a club, and
      // an item's present link does not say what it was created for.
      source_entity_id: `CASE WHEN news_type IN ('event_published', 'event_results', 'event_canceled',
        'club_created', 'club_archived') THEN source_entity_id END`,
    },
  },

  // Curator media, galleries and tags.
  media_items: {
    rows: curatorMedia('media_items'),
    keep: ['id', 'created_at', 'updated_at', 'version', 'uploader_member_id', 'media_type', 'is_avatar', 'caption',
      'uploaded_at', 's3_key_thumb', 's3_key_display', 'width_px', 'height_px', 'video_platform', 'video_id',
      'video_url', 'thumbnail_url', 'mime_type', 'moderation_status', 'source_filename', 'source_id', 'start_seconds',
      'end_seconds', 'external_url_validated_at'],
    clear: ['moderation_reason', 'source_sha256'],
    rewrite: {
      ...AUTHORS,
      external_url: `CASE WHEN external_url_validated_at IS NOT NULL THEN external_url END`,
    },
  },
  media_sources: {
    rows: null,
    keep: ['source_id', 'source_name', 'source_type', 'url', 'creator'],
  },
  media_tags: {
    rows: `media_id IN (${MEDIA}) AND tag_id IN (${TAGS})`,
    keep: ['id', 'created_at', 'updated_at', 'version', 'media_id', 'tag_id', 'tag_display'],
    rewrite: AUTHORS,
  },
  member_galleries: {
    rows: `owner_member_id IN (${SYSTEM_MEMBER})`,
    keep: ['id', 'created_at', 'updated_at', 'version', 'owner_member_id', 'name', 'description', 'is_default',
      'sort_order'],
    rewrite: { ...AUTHORS, cover_media_id: onlyIfKept('cover_media_id', MEDIA) },
  },
  member_gallery_tags: {
    rows: `gallery_id IN (${GALLERIES}) AND tag_id IN (${TAGS})`,
    keep: ['gallery_id', 'tag_id', 'created_at'],
    rewrite: { created_by: CONSTANT },
  },
  member_gallery_exclude_tags: {
    rows: `gallery_id IN (${GALLERIES}) AND tag_id IN (${TAGS})`,
    keep: ['gallery_id', 'tag_id', 'created_at'],
    rewrite: { created_by: CONSTANT },
  },
  gallery_external_links: {
    rows: `gallery_id IN (${GALLERIES}) AND validated_at IS NOT NULL AND quarantine_reason IS NULL`,
    keep: ['id', 'created_at', 'updated_at', 'version', 'gallery_id', 'label', 'url', 'validated_at', 'sort_order'],
    clear: ['quarantine_reason'],
    rewrite: AUTHORS,
  },
  tags: {
    rows: publicTag('tags'),
    keep: ['id', 'created_at', 'updated_at', 'version', 'tag_normalized', 'tag_display', 'is_standard',
      'standard_type', 'retired_at'],
    clear: ['retired_by_member_id'],
    rewrite: AUTHORS,
  },

  // The freestyle dictionary.
  freestyle_tricks: {
    rows: publicTrick('freestyle_tricks'),
    keep: ['slug', 'canonical_name', 'adds', 'base_trick', 'trick_family', 'category', 'description', 'aliases_json',
      'notation', 'operational_notation', 'operational_notation_source', 'review_status', 'is_core', 'is_active',
      'sort_order', 'loaded_at', 'updated_at', 'short_description', 'execution_summary', 'learning_notes',
      'prerequisite_notes', 'pronunciation', 'about_derivatives', 'about_naming_note', 'reverse_pair_base',
      'family_override', 'trick_kind', 'review_aspect', 'terminal_cohort', 'terminal_cohort_position',
      'add_derivation', 'formula_operator', 'expanded_notation', 'movement_notation_subtitle',
      'execution_notation_subtitle', 'notation_evidence_basis', 'notation_derivation_method',
      'notation_convention_id', 'trick_origin_producer'],
  },
  freestyle_trick_aliases: {
    rows: `trick_slug IN (${TRICKS})`,
    keep: ['alias_slug', 'alias_text', 'trick_slug', 'alias_type', 'alias_display', 'source_id',
      'alias_origin_producer', 'created_at'],
    clear: ['provenance_note', 'display_reason'],
  },
  freestyle_trick_modifiers: {
    rows: null,
    keep: ['slug', 'modifier_name', 'add_bonus', 'add_bonus_rotational', 'modifier_type', 'notes', 'beginner_note',
      'browse_group', 'browse_order', 'browse_full_section', 'loaded_at'],
  },
  freestyle_trick_modifier_links: {
    rows: `trick_slug IN (${TRICKS})`,
    keep: ['trick_slug', 'modifier_slug', 'apply_order'],
  },
  freestyle_trick_sources: {
    rows: null,
    keep: ['id', 'source_type', 'source_label', 'source_url', 'retrieved_at'],
    clear: ['notes'],
  },
  freestyle_trick_source_links: {
    rows: `trick_slug IN (${TRICKS})`,
    keep: ['trick_slug', 'source_id', 'external_ref', 'external_url', 'asserted_adds', 'asserted_notation',
      'asserted_category'],
    clear: ['notes'],
  },
  freestyle_families: {
    rows: null,
    keep: ['slug', 'display_name', 'parent_slug', 'tier', 'sort_order', 'hook', 'description',
      'plain_language_reading', 'importance', 'how_to_recognize_json', 'related_family_slugs_json',
      'trick_page_note', 'created_at', 'updated_at', 'version'],
    clear: ['shared_structure'],
    rewrite: AUTHORS,
  },
  freestyle_family_sublabels: {
    rows: null,
    keep: ['label', 'family_slug', 'created_at', 'updated_at', 'version'],
    rewrite: AUTHORS,
  },
  freestyle_sets: {
    rows: null,
    keep: ['slug', 'display_name', 'set_group', 'sort_order', 'formula', 'explanation', 'related_sets_json',
      'held_from_list', 'created_at', 'updated_at', 'version'],
    rewrite: AUTHORS,
  },
  freestyle_operators: {
    rows: null,
    keep: ['slug', 'name', 'kind', 'definition', 'decomposition', 'decomposition_note', 'worked_examples_json',
      'source_note', 'confirmation_pending', 'page_group', 'page_order', 'created_at', 'updated_at', 'version'],
    rewrite: AUTHORS,
  },
  freestyle_glossary_terms: {
    rows: null,
    keep: ['slug', 'term', 'definition', 'aliases_json', 'more_href', 'more_label', 'created_at', 'updated_at',
      'version'],
    rewrite: AUTHORS,
  },
  symbolic_equivalence_clusters: {
    rows: null,
    keep: ['cluster_id', 'cluster_label', 'symbolic_normalization', 'member_trick_slugs',
      'ifpa_decomposition_variance', 'add_range', 'anchor_topology_group', 'notes', 'review_status'],
  },
  symbolic_glossary_crosslinks: {
    rows: null,
    keep: ['crosslink_id', 'term_a', 'term_b', 'relationship', 'cluster', 'source', 'notes', 'educational_value'],
  },
  symbolic_modifier_groups: {
    rows: null,
    keep: ['symbolic_group_id', 'display_name', 'classification_axis', 'description', 'representative_examples',
      'confidence_level', 'source_basis', 'review_status'],
  },
  symbolic_movement_archetypes: {
    rows: null,
    keep: ['archetype_id', 'archetype_label', 'uptime_pattern', 'midtime_pattern', 'downtime_pattern',
      'anchor_topology_group', 'anchor_modifier_groups', 'member_examples', 'min_adds', 'max_adds',
      'educational_value', 'notes'],
  },
  symbolic_topology_groups: {
    rows: null,
    keep: ['symbolic_group_id', 'display_name', 'classification_axis', 'description', 'representative_examples',
      'confidence_level', 'source_basis', 'review_status'],
  },

  // The one account: the system member, whom curator media belongs to.
  members: {
    rows: 'is_system = 1',
    keep: ['id', 'slug', 'created_at', 'updated_at', 'version', 'password_hash_version', 'password_version',
      'real_name', 'display_name', 'display_name_normalized', 'searchable', 'is_system',
      'show_competitive_results', 'show_first_competition_year', 'show_gender'],
    clear: ['deleted_at', 'deleted_by', 'login_email', 'login_email_normalized', 'email_verified_at', 'password_hash',
      'password_changed_at', 'last_login_at', 'family_name', 'given_names', 'city', 'region', 'country', 'gender',
      'phone', 'whatsapp', 'hof_last_nominated_year', 'hof_inducted_year', 'bap_inducted_year', 'deceased_at',
      'restricted_at', 'restricted_by', 'restriction_reason', 'restricted_until', 'stripe_customer_id',
      'deletion_requested_at', 'deletion_grace_expires_at', 'personal_data_purged_at', 'first_competition_year',
      'claim_replaced_first_competition_year', 'legacy_member_id', 'legacy_user_id', 'legacy_email',
      'ifpa_join_date', 'birth_date', 'street_address', 'postal_code', 'bylaws_agreed_at'],
    rewrite: {
      ...AUTHORS,
      email_status: `'ok'`,
      email_visibility: `'private'`,
      phone_visible: '0',
      whatsapp_visible: '0',
      bio: `''`,
      is_admin: '0',
      is_board: '0',
      is_hof: '0',
      is_bap: '0',
      is_deceased: '0',
      legacy_is_admin: '0',
      avatar_media_id: onlyIfKept('avatar_media_id', MEDIA),
      historical_person_id: onlyIfKept('historical_person_id', PERSONS),
    },
  },

  // Configuration.
  email_templates: {
    rows: null,
    keep: ['id', 'created_at', 'updated_at', 'version', 'template_key', 'subject_template', 'body_template',
      'is_enabled', 'pii_classification'],
    clear: ['updated_by_label', 'updated_at_label'],
    rewrite: AUTHORS,
  },
  given_name_variants: {
    rows: null,
    keep: ['short_form_normalized', 'long_form_normalized', 'created_at'],
  },
  // A list that mirrors an event or club group would name its members' group.
  mailing_lists: {
    rows: `recipient_source = 'subscription'`,
    keep: ['slug', 'updated_at', 'name', 'description', 'status', 'is_member_manageable', 'from_identity',
      'rules_text', 'subject_prefix', 'restricted_sending', 'recipient_source'],
    clear: ['source_group_id'],
  },
  // Which migrations the data already carries, so an install knows what to apply.
  schema_migrations: {
    rows: null,
    keep: ['filename', 'checksum', 'applied_at'],
    clear: ['applied_by'],
  },
  system_config: {
    rows: `config_key IN (${SNAPSHOT_CONFIG_KEYS.map((key) => `'${key}'`).join(', ')})`,
    keep: ['id', 'created_at', 'config_key', 'value_json', 'effective_start_at'],
    clear: ['changed_by_member_id'],
    rewrite: { reason_text: CONSTANT },
  },

  // Rebuilt from the media the snapshot holds once it is loaded, because the
  // stored counts include members' media.
  tag_stats: {
    rows: '0',
    keep: ['tag_id', 'usage_count', 'distinct_member_count', 'last_used_at', 'created_at', 'updated_at',
      'computed_at'],
  },

  account_tokens: { leftOut: CREDENTIAL },
  ballots: { leftOut: CREDENTIAL },
  active_player_grants: { leftOut: MEMBER },
  active_player_reminder_sent: { leftOut: MEMBER },
  active_player_vouches: { leftOut: MEMBER },
  audit_entries: { leftOut: RUNTIME },
  barred_email_hashes: { leftOut: CONTACT },
  candidate_cleanup_resolutions: { leftOut: STAFF },
  club_bootstrap_leader_signals: { leftOut: MIGRATED },
  club_bootstrap_leaders: { leftOut: MIGRATED },
  club_cleanup_claims: { leftOut: STAFF },
  club_cleanup_resolutions: { leftOut: STAFF },
  club_insight_notes: { leftOut: MEMBER },
  club_leaders: { leftOut: MEMBER },
  club_member_reports: { leftOut: MEMBER },
  club_viability_signals: { leftOut: MEMBER },
  email_archives: { leftOut: CONTACT },
  erasure_log: { leftOut: MEMBER },
  event_organizers: { leftOut: MEMBER },
  event_registration_reminder_sent: { leftOut: MEMBER },
  event_results_exceptions: { leftOut: MEMBER },
  event_results_reminder_sent: { leftOut: MEMBER },
  event_results_uploads: { leftOut: MEMBER },
  freestyle_ev_adjudications: { leftOut: STAFF },
  hof_affidavits: { leftOut: MEMBER },
  hof_nominations: { leftOut: MEMBER },
  legacy_club_candidates: { leftOut: MIGRATED },
  legacy_members: { leftOut: MIGRATED },
  legacy_person_club_affiliations: { leftOut: MIGRATED },
  mailing_list_subscriptions: { leftOut: MEMBER },
  media_flags: { leftOut: MEMBER },
  media_jobs: { leftOut: STAFF },
  member_announcements: { leftOut: MEMBER },
  member_club_affiliations: { leftOut: MEMBER },
  member_declared_anchors: { leftOut: MEMBER },
  member_links: { leftOut: MEMBER },
  member_messages: { leftOut: MEMBER },
  member_onboarding_tasks: { leftOut: MEMBER },
  member_tier_grants: { leftOut: MEMBER },
  membership_discipline_decisions: { leftOut: MEMBER },
  name_variants: { leftOut: MIGRATED },
  outbox_emails: { leftOut: CONTACT },
  payment_status_transitions: { leftOut: MONEY },
  payments: { leftOut: MONEY },
  reconciliation_issues: { leftOut: MONEY },
  recurring_donation_subscription_transitions: { leftOut: MONEY },
  recurring_donation_subscriptions: { leftOut: MONEY },
  registration_discipline_selections: { leftOut: MEMBER },
  registrations: { leftOut: MEMBER },
  ses_events: { leftOut: CONTACT },
  sns_alarm_events: { leftOut: RUNTIME },
  stripe_events: { leftOut: MONEY },
  stripe_webhook_failures: { leftOut: MONEY },
  system_alarm_events: { leftOut: RUNTIME },
  system_job_runs: { leftOut: RUNTIME },
  vote_eligibility_snapshot: { leftOut: MEMBER },
  vote_options: { leftOut: MEMBER },
  vote_result_option_totals: { leftOut: MEMBER },
  vote_results: { leftOut: MEMBER },
  votes: { leftOut: MEMBER },
  work_queue_items: { leftOut: STAFF },
  work_queue_topic_owners: { leftOut: STAFF },
};
