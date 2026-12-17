-- =============================================================================
-- Footbag.org: SQLite database schema
-- International Footbag Players Association (IFPA) platform
--
-- Required at every connection before any reads or writes:
--   PRAGMA foreign_keys = ON;
--
-- Initialize a fresh database:
--   sqlite3 footbag.db < schema.sql
--
-- All timestamps are stored as ISO-8601 UTC text: 'YYYY-MM-DDTHH:MM:SS.sssZ'
-- Views and triggers that compare timestamps use strftime('%Y-%m-%dT%H:%M:%fZ','now')
-- so that lexical ordering matches chronological ordering. Writers MUST use this
-- same format; mixing space-separated datetime() output breaks sort correctness.
--
-- Standard metadata columns. A mutable domain table, one whose rows record
-- activity on this platform, carries id, created_at, created_by, updated_at,
-- updated_by, version, and deleted_at where the entity soft-deletes. The stamp
-- answers from the row itself when it was created and last changed and by whom;
-- audit_entries holds the account of what each change was, and the two are read
-- together. version counts the updates a row has received, which is what tells a
-- repeated event on a reused row apart from the original: the club membership
-- notification key is built from the affiliation row's id and its version.
--
-- Tables that carry fewer, and why: an append-only ledger keeps created_at and
-- created_by, because its trigger pair blocks UPDATE and DELETE and there is no
-- later change to attribute; an imported or reference catalogue records
-- provenance in its own source columns, which is what says where the material
-- came from; an external-event ingestion store is written once by a webhook
-- handler; a derived cache is recomputed by a background job; a junction table
-- is inserted and deleted rather than edited. scripts/ci/assert_conventions.sh
-- holds that list and fails a table that is neither complete nor declared.

PRAGMA foreign_keys = ON;

-- =============================================================================
-- SECTION 1: TAGS
-- =============================================================================

-- Globally unique hashtag registry used for media tagging and discovery.
-- Standard tags (#event_*, #club_*) are platform-managed identities that link
-- media, events, and clubs. Freeform tags are member-created. Tags are never
-- soft-deleted; uniqueness of tag_normalized is enforced globally (no WHERE clause).
-- Standard tags must not be hard-deleted (application-enforced; see APP-024):
-- the unique index cannot prevent normalized-form reuse if a row is removed.
CREATE TABLE tags (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  tag_normalized TEXT NOT NULL,
  tag_display    TEXT NOT NULL,

  is_standard   INTEGER NOT NULL DEFAULT 0 CHECK (is_standard IN (0,1)),
  standard_type TEXT CHECK (standard_type IN ('event','club')),

  -- An administrator has taken this freeform tag out of circulation. The row
  -- survives rather than being deleted, so its normalized form stays reserved
  -- and the same abusive word cannot be recreated under a new id. Only
  -- is_standard = 0 rows are ever stamped: a club's or event's hashtag is its
  -- address and is permanent (APP-024). The reason lives on the audit row.
  retired_at           TEXT,
  retired_by_member_id TEXT REFERENCES members(id),

  CHECK (tag_normalized = lower(tag_normalized)),
  CHECK (substr(tag_normalized,1,1) = '#'),
  CHECK (retired_at IS NULL OR is_standard = 0)
);

CREATE UNIQUE INDEX ux_tags_normalized ON tags(tag_normalized);

-- =============================================================================
-- SECTION 2: CLUBS
-- =============================================================================

-- Registered footbag clubs with location, contact, and branding information.
-- Uses status-based archival (active/inactive/archived) instead of soft-delete.
-- Each club has a unique hashtag that serves as its canonical media-linking identity.
-- clubs_open excludes archived rows; clubs_active narrows that to active rows
-- for the public directory; clubs_all includes archived for admin queries.
CREATE TABLE clubs (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  city        TEXT NOT NULL,
  region      TEXT,
  country     TEXT NOT NULL,

  external_url              TEXT,
  external_url_validated_at TEXT,
  -- Non-NULL when the boot scan rejected the seeded URL (a Safe Browsing match
  -- or a post-write threat-list change). Public render hides the URL; the
  -- club-edit read still returns it so an operator can replace or remove it.
  external_url_quarantine_reason TEXT,

  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')),
  hashtag_tag_id TEXT NOT NULL REFERENCES tags(id),

  -- The club's optional cover photo, shown at the top of its page and on its
  -- cards. A pointer only: honoured on read only while it is an active,
  -- non-avatar photo that still carries the club's hashtag; otherwise the club
  -- shows no cover. ON DELETE SET NULL so deleting the photo never blocks on,
  -- or deletes, the club that pointed at it.
  cover_media_id TEXT REFERENCES media_items(id) ON DELETE SET NULL
);

-- clubs_open: active and inactive rows (excludes archived clubs). Shared by the
-- public listing queries AND the by-tag detail lookup, so it does NOT filter test
-- fixtures: fixture exclusion is a per-query concern applied only to the listing
-- surfaces (see listActive / listOpen in db.ts), so a fixture's detail page stays
-- reachable by direct link for the dev persona crawl. Admin queries use clubs_all.
CREATE VIEW clubs_open AS
  SELECT * FROM clubs WHERE status IN ('active', 'inactive');

-- clubs_active: active rows only. The public club directory lists active clubs;
-- inactive clubs stay reachable by direct link but drop out of the listings.
CREATE VIEW clubs_active AS
  SELECT * FROM clubs WHERE status = 'active';

-- clubs_all: all rows including archived; use for admin queries and audits
CREATE VIEW clubs_all AS
  SELECT * FROM clubs;

CREATE INDEX        idx_clubs_geo    ON clubs(country, region, city);
CREATE INDEX        idx_clubs_status ON clubs(status);
CREATE UNIQUE INDEX ux_clubs_hashtag ON clubs(hashtag_tag_id);

-- =============================================================================
-- SECTION 3: EVENTS
-- =============================================================================

-- Footbag events with lifecycle (draft → reg_open → closed → completed/canceled),
-- optional sanctioning workflow, payment configuration, and registration controls.
-- The status names the registration lifecycle; results publication is separate.
-- Events use hard-delete; events with results are preserved by
-- application workflow constraints. Each event has a unique hashtag identity.
CREATE TABLE events (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  start_date  TEXT NOT NULL,
  end_date    TEXT NOT NULL,
  city        TEXT NOT NULL,
  region      TEXT,
  country     TEXT NOT NULL,
  host_club_id TEXT REFERENCES clubs(id),

  external_url              TEXT,
  external_url_validated_at TEXT,

  registration_deadline             TEXT,
  is_attendee_registration_open     INTEGER NOT NULL DEFAULT 0 CHECK (is_attendee_registration_open IN (0,1)),
  is_tshirt_size_collected          INTEGER NOT NULL DEFAULT 0 CHECK (is_tshirt_size_collected IN (0,1)),

  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending_approval','reg_open','closed','completed','canceled')),
  registration_status TEXT NOT NULL DEFAULT 'open' CHECK (registration_status IN ('open','closed')),
  reg_opened_at TEXT,

  sanction_status TEXT NOT NULL DEFAULT 'none'
    CHECK (sanction_status IN ('none','pending','approved','rejected')),
  sanction_requested_at           TEXT,
  sanction_requested_by_member_id TEXT REFERENCES members(id),
  sanction_justification          TEXT,
  sanction_decided_at             TEXT,
  sanction_decided_by_member_id   TEXT REFERENCES members(id),
  sanction_decision_reason        TEXT,
  -- The organizer's answers on the sanction request, all shown to the reviewing
  -- administrator. sanction_deviations states where the event differs from the
  -- official competition formats and judging systems; it is required once the
  -- organizer says the event deviates. Every answer is NULL on an event that
  -- never asked for sanction.
  sanction_deviations          TEXT,
  sanction_entry_fee_includes  TEXT,
  sanction_event_frequency     TEXT
    CHECK (sanction_event_frequency IN ('first_time','annual','occasional')),
  sanction_years_held          TEXT,
  sanction_expected_players    INTEGER CHECK (sanction_expected_players >= 0),
  sanction_expected_spectators INTEGER CHECK (sanction_expected_spectators >= 0),
  sanction_permits   TEXT CHECK (sanction_permits IN ('yes','no','not_needed')),
  sanction_insurance TEXT CHECK (sanction_insurance IN ('yes','no','not_needed')),

  -- Set by the administrator's sanction approval; there is no separate payment
  -- approval.
  payment_enabled INTEGER NOT NULL DEFAULT 0 CHECK (payment_enabled IN (0,1)),

  currency             TEXT NOT NULL DEFAULT 'USD',
  competitor_fee_cents INTEGER,
  attendee_fee_cents   INTEGER,

  -- The event's total prize money, NULL when it offers none. Which divisions
  -- offer it is event_disciplines.offers_prize_money.
  prize_money_total_cents INTEGER CHECK (prize_money_total_cents > 0),
  prize_money_currency    TEXT,

  -- Set when the event moves to 'canceled'. The reason is mandatory at
  -- cancellation and is included in the notice sent to every registrant.
  canceled_at            TEXT,
  cancel_reason          TEXT,
  canceled_by_member_id  TEXT REFERENCES members(id),

  -- Set when an organizer of an unsanctioned event says it did not take place,
  -- which meets its results obligation without results. NULL otherwise.
  not_held_at            TEXT,
  not_held_by_member_id  TEXT REFERENCES members(id),

  hashtag_tag_id TEXT NOT NULL REFERENCES tags(id),

  -- The event's optional cover photo, shown at the top of its page and on its
  -- cards. A pointer only: honoured on read only while it is an active,
  -- non-avatar photo that still carries the event's hashtag; otherwise the
  -- event shows no cover. ON DELETE SET NULL so deleting the photo never blocks
  -- on, or deletes, the event that pointed at it.
  cover_media_id TEXT REFERENCES media_items(id) ON DELETE SET NULL,

  CHECK ((prize_money_total_cents IS NULL) = (prize_money_currency IS NULL))
);

CREATE INDEX        idx_events_start_date      ON events(start_date);
CREATE INDEX        idx_events_geo             ON events(country, region, city);
CREATE INDEX        idx_events_status          ON events(status);
CREATE UNIQUE INDEX ux_events_hashtag          ON events(hashtag_tag_id);
CREATE INDEX        idx_events_sanction_status ON events(sanction_status);
CREATE INDEX        idx_events_host_club       ON events(host_club_id);

-- The contested games an organizer picks from when adding a division, one row
-- per game within its discipline. Reference data seeded below and maintained as
-- data, so a change to the list needs no software release. Each flag says
-- whether the game admits that entry size, gender eligibility or class; the
-- event creation form offers only what the game admits.
CREATE TABLE discipline_games (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  discipline_category TEXT NOT NULL
    CHECK (discipline_category IN ('net','freestyle','golf','consecutives','x_square')),
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,

  allows_singles      INTEGER NOT NULL CHECK (allows_singles IN (0,1)),
  allows_doubles      INTEGER NOT NULL CHECK (allows_doubles IN (0,1)),
  allows_open         INTEGER NOT NULL CHECK (allows_open IN (0,1)),
  allows_women        INTEGER NOT NULL CHECK (allows_women IN (0,1)),
  -- Mixed is the doubles entry size with mixed gender, so a game admitting
  -- mixed admits doubles.
  allows_mixed        INTEGER NOT NULL CHECK (allows_mixed IN (0,1)),
  allows_novice       INTEGER NOT NULL CHECK (allows_novice IN (0,1)),
  allows_intermediate INTEGER NOT NULL CHECK (allows_intermediate IN (0,1)),
  allows_open_class   INTEGER NOT NULL CHECK (allows_open_class IN (0,1)),
  allows_masters      INTEGER NOT NULL CHECK (allows_masters IN (0,1)),
  CHECK (allows_singles = 1 OR allows_doubles = 1),
  CHECK (allows_mixed = 0 OR allows_doubles = 1)
);

CREATE UNIQUE INDEX ux_discipline_games_name ON discipline_games(discipline_category, name);

-- The competition categories offered at a specific event, one row per division
-- of a category as played (e.g., Open Singles Net, Women's Doubles Net, Open Routines).
-- A division is structured: its game, its entry size (team_type), its gender
-- eligibility and its class, and registration enforces the partner and gender
-- requirements from those parts. A historical row keeps the name it was run under
-- and leaves a structured part NULL where the source does not say it.
-- No soft-delete: rows are hard-deleted when removed from a draft event.
CREATE TABLE event_disciplines (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  event_id            TEXT NOT NULL REFERENCES events(id),
  name                TEXT NOT NULL,
  -- The IFPA discipline (net, freestyle, golf, consecutives, x_square; a
  -- historical row may carry sideline). Empty only on an aggregate standing that
  -- spans several disciplines; a contested row, and a standing over one
  -- discipline, carry one.
  discipline_category TEXT
    CHECK (discipline_category IN ('net','freestyle','golf','consecutives','x_square','sideline')),
  -- The listed game, or the organizer's own name for a game the list does not
  -- carry; never both.
  game_id          TEXT REFERENCES discipline_games(id),
  custom_game_name TEXT,
  -- Entry size. An organizer chooses singles or doubles; team is the size of a
  -- historical team contest of more than two players, which only the historical
  -- load writes, so the schema refuses it on any row that load did not write.
  team_type TEXT NOT NULL DEFAULT 'singles'
    CHECK (team_type IN ('singles', 'doubles', 'team')),
  -- Enforced at registration: women requires every member on the entry to have
  -- declared female, mixed requires one male and one female member partner.
  gender_eligibility TEXT CHECK (gender_eligibility IN ('open','women','mixed')),
  -- Recorded as entered: class is the competitor's own choice of division.
  division_class TEXT CHECK (division_class IN ('novice','intermediate','open','masters')),
  -- A division offering prize money lets each entrant choose to enter as an
  -- Amateur (registration_discipline_selections.enters_as_amateur).
  offers_prize_money INTEGER NOT NULL DEFAULT 0 CHECK (offers_prize_money IN (0,1)),
  sort_order    INTEGER NOT NULL DEFAULT 0,
  -- 1 when the row ranks competitors over several of the event's contests
  -- (an overall or club standing) rather than in one contest.
  is_aggregate_standing INTEGER NOT NULL DEFAULT 0
    CHECK (is_aggregate_standing IN (0, 1)),
  CHECK (discipline_category IS NOT NULL OR is_aggregate_standing = 1),
  CHECK (game_id IS NULL OR custom_game_name IS NULL),
  CHECK (gender_eligibility IS NOT 'mixed' OR team_type IN ('doubles', 'team')),
  CHECK (team_type <> 'team' OR created_by = 'seed_loader')
);

-- idx_event_disciplines_event dropped (left-prefix redundant with ux_event_discipline_name)
CREATE UNIQUE INDEX ux_event_discipline_name ON event_disciplines(event_id, name);

-- =============================================================================
-- SECTION 4: ACTIVE PLAYER VOUCHES
-- =============================================================================

-- Append-only ledger of vouch actions taken by Tier 2 or Tier 3 members for
-- Tier 0 members. A vouch grants or extends Active Player status only; it never
-- changes membership tier. Vouches against Tier 1, Tier 2, or Tier 3 targets are
-- a no-op at the application layer and must not produce a row here. Each row
-- points (via active_player_grants.related_vouch_id) to the resulting Active
-- Player ledger row when the vouch had effect. UPDATE and DELETE are blocked by
-- triggers. A DB CHECK prevents structurally malformed self-vouch rows.
CREATE TABLE active_player_vouches (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  voucher_member_id TEXT NOT NULL REFERENCES members(id),
  target_member_id  TEXT NOT NULL REFERENCES members(id),

  vouched_at  TEXT NOT NULL,
  reason_text TEXT,

  old_active_player_expires_at TEXT,
  new_active_player_expires_at TEXT,

  -- Structural integrity: a member cannot vouch for themselves.
  CHECK (voucher_member_id <> target_member_id)
);

CREATE TRIGGER trg_active_player_vouches_no_update
BEFORE UPDATE ON active_player_vouches
BEGIN
  SELECT RAISE(ABORT,
    'active_player_vouches is append-only: UPDATE not permitted');
END;

CREATE TRIGGER trg_active_player_vouches_no_delete
BEFORE DELETE ON active_player_vouches
BEGIN
  SELECT RAISE(ABORT,
    'active_player_vouches is append-only: DELETE not permitted');
END;

CREATE INDEX idx_active_player_vouches_target
  ON active_player_vouches(target_member_id, vouched_at);
CREATE INDEX idx_active_player_vouches_voucher
  ON active_player_vouches(voucher_member_id, vouched_at);

-- =============================================================================
-- SECTION 5: VOTES & ELECTIONS
-- =============================================================================

-- An election or issue vote. Captures the ballot type, timing windows
-- (nomination phase, voting phase, options visibility), eligibility rules,
-- and lifecycle status. DB CHECK constraints enforce ordering invariants
-- across nomination and voting windows to protect election integrity.
-- vote_eligibility_snapshot is frozen at vote-open time. Membership tier
-- changes (admin override, governance grant/removal) and Active Player changes
-- during an open vote do NOT revoke eligibility, because the snapshot is
-- authoritative.
-- options_visible_at: when set, options are visible before vote_open_at
-- (application enforces options_visible_at <= vote_open_at).
CREATE TABLE votes (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  vote_type   TEXT NOT NULL CHECK (vote_type IN ('election','issue')),
  ballot_type TEXT NOT NULL CHECK (ballot_type IN ('single_choice','multi_choice')),
  nomination_open_at  TEXT,
  nomination_close_at TEXT,
  vote_open_at        TEXT NOT NULL,
  vote_close_at       TEXT NOT NULL,
  options_visible_at  TEXT,

  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','open','closed','published','canceled')),

  eligibility_rule_json TEXT NOT NULL DEFAULT '{}',
  background_text       TEXT NOT NULL DEFAULT '',

  -- Vote window ordering invariants (election integrity; DB-enforced because
  -- multiple admin paths can write votes).
  CHECK (vote_open_at < vote_close_at),
  CHECK (
    nomination_open_at IS NULL OR nomination_close_at IS NULL
    OR nomination_open_at < nomination_close_at
  ),
  CHECK (
    nomination_close_at IS NULL
    OR nomination_close_at <= vote_open_at
  )
);

CREATE INDEX idx_votes_status     ON votes(status);
CREATE INDEX idx_votes_open_close ON votes(vote_open_at, vote_close_at);

-- Candidate or choice options available for a vote. Immutable once voting opens:
-- INSERT, UPDATE, and DELETE are blocked by triggers for any vote in status
-- open/closed/published/canceled, preventing retroactive changes to cast ballots.
CREATE TABLE vote_options (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  vote_id           TEXT NOT NULL REFERENCES votes(id),
  option_type       TEXT NOT NULL CHECK (option_type IN ('candidate','choice')),
  title             TEXT NOT NULL,
  description       TEXT,
  nominee_member_id TEXT REFERENCES members(id),
  nomination_id     TEXT REFERENCES hof_nominations(id),
  sort_order        INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_vote_options_vote ON vote_options(vote_id);

-- vote_options immutability once voting opens.
-- Blocks INSERT, UPDATE, and DELETE on vote_options when the parent vote
-- has reached status 'open', 'closed', 'published', or 'canceled'.
-- Prevents retroactive option changes from corrupting cast ballots.
-- Kept in DB because election integrity requires this invariant regardless of
-- which code path (admin API, background job, direct SQL) touches the table.
CREATE TRIGGER trg_vote_options_lock_insert
BEFORE INSERT ON vote_options
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN (SELECT status FROM votes WHERE id = NEW.vote_id)
         IN ('open','closed','published','canceled')
    THEN RAISE(ABORT,
      'vote_options: cannot add options after voting has opened')
  END;
END;

CREATE TRIGGER trg_vote_options_lock_update
BEFORE UPDATE ON vote_options
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN NEW.vote_id <> OLD.vote_id
    THEN RAISE(ABORT,
      'vote_options: vote_id is immutable after creation')
    WHEN (SELECT status FROM votes WHERE id = OLD.vote_id)
         IN ('open','closed','published','canceled')
    THEN RAISE(ABORT,
      'vote_options: cannot modify options after voting has opened')
  END;
END;

CREATE TRIGGER trg_vote_options_lock_delete
BEFORE DELETE ON vote_options
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN (SELECT status FROM votes WHERE id = OLD.vote_id)
         IN ('open','closed','published','canceled')
    THEN RAISE(ABORT,
      'vote_options: cannot delete options after voting has opened')
  END;
END;

-- Eligibility snapshot frozen at vote-open time: one row per member per vote,
-- recording whether the member was eligible when voting opened. Immutable after
-- insert; UPDATE and DELETE are blocked by triggers to protect election integrity.
-- Tier changes after vote-open do not alter this snapshot.
CREATE TABLE vote_eligibility_snapshot (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  vote_id       TEXT NOT NULL REFERENCES votes(id),
  member_id     TEXT NOT NULL REFERENCES members(id),
  eligible      INTEGER NOT NULL CHECK (eligible IN (0,1)),
  reason_code   TEXT,
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(vote_id, member_id)
);

CREATE INDEX idx_vote_eligibility_vote ON vote_eligibility_snapshot(vote_id);

CREATE TRIGGER trg_vote_eligibility_no_update
BEFORE UPDATE ON vote_eligibility_snapshot
BEGIN
  SELECT RAISE(ABORT, 'vote_eligibility_snapshot is immutable; frozen at vote open time');
END;

CREATE TRIGGER trg_vote_eligibility_no_delete
BEFORE DELETE ON vote_eligibility_snapshot
BEGIN
  SELECT RAISE(ABORT, 'vote_eligibility_snapshot is immutable; rows may not be deleted');
END;

-- Cast ballots: one row per member per vote, immutable after insert.
-- Each ballot is AES-256-GCM envelope-encrypted with a per-ballot KMS data key.
-- Voter identity (voter_member_id) is stored as plaintext alongside the encrypted
-- ballot. This is intentional: participation fact is not hidden, only content is.
-- UPDATE and DELETE are blocked by triggers to prevent tampering.
CREATE TABLE ballots (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  vote_id         TEXT NOT NULL REFERENCES votes(id),
  -- voter_member_id: plaintext participation metadata (intentional).
  -- ballots is NOT anonymous-ballot storage. Voter identity is co-located
  -- with the encrypted ballot by design. Ballot content confidentiality is provided
  -- by AES-256-GCM encryption; participation fact (who voted) is not hidden.
  voter_member_id TEXT NOT NULL REFERENCES members(id),
  cast_at         TEXT NOT NULL,

  receipt_token_hash         TEXT NOT NULL,
  receipt_token_hash_version INTEGER NOT NULL DEFAULT 1,

  -- AES-256-GCM envelope encryption per ballot.
  -- Each ballot uses a fresh data key from KMS (GenerateDataKey).
  -- All four fields are required to decrypt a ballot during tally operations.
  encrypted_ballot_b64   TEXT NOT NULL,
  encrypted_data_key_b64 TEXT NOT NULL,
  kms_key_id             TEXT NOT NULL,
  encryption_version     INTEGER NOT NULL DEFAULT 1,
  -- AES-GCM nonce (IV), base64-encoded. Required for decryption.
  ballot_nonce_b64       TEXT NOT NULL,
  -- AES-GCM authentication tag, base64-encoded. Required for integrity verification.
  ballot_auth_tag_b64    TEXT NOT NULL,

  UNIQUE(vote_id, voter_member_id),
  UNIQUE(vote_id, receipt_token_hash)
);

CREATE TRIGGER trg_ballots_no_update
BEFORE UPDATE ON ballots
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'ballots is immutable: UPDATE not permitted');
END;

CREATE TRIGGER trg_ballots_no_delete
BEFORE DELETE ON ballots
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'ballots is immutable: DELETE not permitted');
END;

CREATE INDEX idx_ballots_vote  ON ballots(vote_id);
CREATE INDEX idx_ballots_voter ON ballots(voter_member_id);

-- Tally outcome record for a completed vote: one row per vote, written when
-- the tally is finalized and published. Stores publication metadata, a summary,
-- and optionally a full result_json blob. Normalized per-option counts are in
-- vote_result_option_totals; both representations may coexist.
CREATE TABLE vote_results (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  vote_id                      TEXT NOT NULL UNIQUE REFERENCES votes(id),
  published_at                 TEXT,
  published_by_admin_member_id TEXT REFERENCES members(id),
  summary_text                 TEXT,

  -- Optional single-blob JSON tally result per vote.
  -- Complementary to the normalized vote_result_option_totals rows;
  -- the application may populate both or only the normalized form.
  result_json TEXT
);

-- Normalized per-option vote counts for a tally result.
-- One row per option per vote result, complementing the optional result_json
-- blob in vote_results with a structured, queryable breakdown.
CREATE TABLE vote_result_option_totals (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  vote_results_id TEXT NOT NULL REFERENCES vote_results(id),
  option_id       TEXT NOT NULL REFERENCES vote_options(id),
  vote_count      INTEGER NOT NULL DEFAULT 0,
  UNIQUE(vote_results_id, option_id)
);

CREATE INDEX idx_vote_totals_results ON vote_result_option_totals(vote_results_id);

-- =============================================================================
-- SECTION 6: HALL OF FAME
-- =============================================================================

-- Hall of Fame nominations submitted by members each year.
-- vote_id links a nomination to the associated HoF election vote (NULL for
-- legacy nominations that predate the platform). Snapshot fields capture the
-- nominee's name and contact at submission time, ensuring records remain
-- complete even if the member's profile is later changed or GDPR-purged.
-- UNIQUE(nomination_year, nominee_member_id) prevents duplicate nominations per year.
CREATE TABLE hof_nominations (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  nomination_year     INTEGER NOT NULL,
  nominator_member_id TEXT NOT NULL REFERENCES members(id),
  nominee_member_id   TEXT NOT NULL REFERENCES members(id),
  nomination_category TEXT NOT NULL CHECK (nomination_category IN ('player','contributor')),
  nomination_text     TEXT,
  status TEXT NOT NULL DEFAULT 'pending_admin_approval'
    CHECK (status IN ('pending_admin_approval','approved','rejected','withdrawn')),
  decided_by_admin_member_id TEXT REFERENCES members(id),
  decided_at      TEXT,
  decision_reason TEXT,

  vote_id TEXT REFERENCES votes(id),

  -- Snapshot fields: capture nominee identity at submission time.
  -- nominee_member_id provides the FK for platform members but their profile
  -- data (name, contact) can change or be GDPR-purged after nomination.
  -- nominee_snapshot_name is required on new rows (NOT NULL).
  -- For legacy pre-platform rows inserted during data migration, populate
  -- nominee_snapshot_name from the member's real_name at import time.
  -- nominee_snapshot_contact is free text (email, phone, or other); nullable
  -- because some legacy nominees may have no contact record.
  nominee_snapshot_name    TEXT NOT NULL,
  nominee_snapshot_contact TEXT,

  UNIQUE(nomination_year, nominee_member_id)
);

CREATE INDEX idx_hof_nominations_status  ON hof_nominations(status);
CREATE INDEX idx_hof_nominations_year    ON hof_nominations(nomination_year);
CREATE INDEX idx_hof_nominations_nominee ON hof_nominations(nominee_member_id);

-- Supporting affidavit submitted for a Hall of Fame nomination.
-- One affidavit per nomination (UNIQUE on nomination_id). Stores the full
-- affidavit text and submission metadata.
CREATE TABLE hof_affidavits (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  nomination_id          TEXT NOT NULL UNIQUE REFERENCES hof_nominations(id),
  submitted_by_member_id TEXT NOT NULL REFERENCES members(id),
  submitted_at           TEXT NOT NULL,
  affidavit_text         TEXT NOT NULL
);

-- =============================================================================
-- SECTION 7: NEWS
-- =============================================================================

-- Platform news feed items: auto-generated by primary entity workflows (event
-- published, results posted, club created/archived, HoF/BAP grant, vote results),
-- manually authored admin announcements, Community posts (a member's
-- announcement an admin approved for the feed) and blog posts (a member's own
-- post, published on submit when only on the blog). A member post's author may
-- change its title and body while it is shown. Hard-delete only; no soft-delete.
-- entity_type/entity_id link an item to its source entity where applicable.
CREATE TABLE news_items (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  published_at TEXT NOT NULL,
  news_type    TEXT NOT NULL
    -- 'club_archived' fires when an admin archives a club (A_Archive_Club).
    -- 'community_post' is a member's approved announcement in the news feed.
    -- 'blog_post' is a member's approved announcement on the blog, shown with
    -- its author and on no news surface.
    CHECK (news_type IN ('event_published','event_results','club_created','club_archived',
                         'member_honor','vote_results','announcement','community_post',
                         'blog_post','system')),
  title       TEXT NOT NULL,
  -- Markdown as the author pasted it; rendered to HTML only for display.
  body        TEXT NOT NULL DEFAULT '',
  entity_type TEXT,
  entity_id   TEXT,
  is_public   INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0,1)),
  -- The person who wrote the item: the administrator of an announcement, the
  -- member of a Community post or blog post. Null on an automatic item.
  author_member_id TEXT REFERENCES members(id)
);

CREATE INDEX idx_news_published_at ON news_items(published_at);

-- One source entity yields at most one automatic item of each type, however
-- often its flow runs. Authored items are exempt: an administrator may write
-- several posts about one event.
CREATE UNIQUE INDEX idx_news_automatic_one_per_entity
  ON news_items(news_type, entity_type, entity_id)
  WHERE news_type NOT IN ('announcement','community_post','blog_post');

-- =============================================================================
-- SECTION 8: MAILING LISTS & EMAIL
-- =============================================================================

-- Named mailing lists used for broadcasts, newsletters, and system alerts.
-- slug is the natural primary key and the stable reference used by outbox_emails,
-- email_archives, and mailing_list_subscriptions. is_member_manageable controls
-- whether members can self-subscribe/unsubscribe. Seven core lists are seeded
-- at initialization (admin-alerts, all-members, newsletter, board-announcements,
-- event-notifications, technical-updates, active-player-reminders); see Section 23.
CREATE TABLE mailing_lists (
  slug       TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,

  name              TEXT NOT NULL UNIQUE,
  description       TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  is_member_manageable INTEGER NOT NULL DEFAULT 1 CHECK (is_member_manageable IN (0,1)),
  from_identity     TEXT,
  rules_text        TEXT,

  -- Prepended to every outgoing subject as `[prefix] subject` when non-empty.
  -- Capped at 32 characters: a prefix long enough to crowd the subject out of a
  -- mail client's list view defeats the labelling it exists for.
  subject_prefix    TEXT NOT NULL DEFAULT ''
    CHECK (length(subject_prefix) <= 32),

  -- Whether composing to this list is limited to a configured sender population
  -- rather than open to whoever holds the send permission. False on a general
  -- list, whose senders are the administrators. True on a group-backed list,
  -- where the group's own owner maintains the setting.
  restricted_sending INTEGER NOT NULL DEFAULT 0
    CHECK (restricted_sending IN (0,1)),

  -- Where the list's recipients come from, read by the send path when it
  -- resolves an audience. 'subscription': the mailing_list_subscriptions rows,
  -- which members manage themselves. 'group': the named group's current
  -- roster, which stays the single record of who is in the group -- no
  -- subscription row mirrors it, so there is no membership copy to drift.
  -- Subscription rows for a group-backed list carry deliverability state only.
  recipient_source TEXT NOT NULL DEFAULT 'subscription'
    CHECK (recipient_source IN ('subscription','group')),
  source_group_id  TEXT,

  CHECK (recipient_source <> 'group' OR source_group_id IS NOT NULL),
  CHECK (recipient_source <> 'subscription' OR source_group_id IS NULL)
);

-- Transactional email send queue (outbox pattern). All outbound emails are written
-- here first; a background worker picks up pending rows, delivers them, and updates
-- status. Supports backoff retry with dead-lettering, a manual-review parking
-- status for ambiguous send outcomes (the provider may or may not have
-- delivered, so an automatic retry could duplicate), and an admin pause toggle.
-- body_text for voting confirmation emails contains a plaintext receipt token that
-- MUST be scrubbed by the sender worker after successful delivery (see APP-019).
-- At least one of recipient_email, recipient_member_id, or mailing_list_id
-- must be non-NULL (enforced by CHECK below).
CREATE TABLE outbox_emails (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  idempotency_key TEXT,

  recipient_email     TEXT,
  recipient_member_id TEXT REFERENCES members(id),
  mailing_list_id     TEXT REFERENCES mailing_lists(slug),

  sender_member_id TEXT REFERENCES members(id),
  from_identity    TEXT,

  -- Which sending reputation this message is charged against, decided by the
  -- audience when the row is enqueued rather than inferred later from which
  -- foreign key happens to be set. A one-member send is transactional; a send
  -- to a list, a group roster, or an event's participants is bulk. The drain
  -- names the matching SES configuration set, so a complaint spike on bulk
  -- mail cannot degrade delivery of a password reset.
  stream TEXT NOT NULL DEFAULT 'transactional'
    CHECK (stream IN ('transactional','bulk')),

  subject   TEXT NOT NULL,
  body_text TEXT,
  -- Identifies the registered template that produced this row (stamped by the
  -- email compose service); the admin viewer reads it for type and PII class.
  template_key TEXT,

  -- Whether this message goes out even to a mailbox that has since bounced or
  -- complained. Set for the strict security sends a member asks for themselves
  -- (password reset, email verification, account-change confirmation), which
  -- refusing would either strand them or let an anti-enumeration surface answer
  -- differently for a bounced address. It is recorded here because the fact is
  -- known when the message is enqueued and needed again when it is sent: the
  -- suppression gate runs at both ends, and by drain time nothing else on the
  -- row distinguishes a reset from a routine notification.
  bypasses_suppression INTEGER NOT NULL DEFAULT 0
    CHECK (bypasses_suppression IN (0,1)),

  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed','dead_letter','manual_review')),
  retry_count     INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  last_attempt_at TEXT,
  sent_at         TEXT,
  scheduled_for   TEXT,

  -- The identifier the mail provider returned for this send, and the only thing
  -- that joins a later bounce or complaint back to the message that caused it;
  -- the feedback notification carries the same value. Written on the successful
  -- send path only, so a row that never sent carries none, and neither does one
  -- parked for manual review, its outcome being exactly what is not known. It
  -- records what was sent and confers nothing on a retry: the provider send
  -- carries no idempotency token, which is why an unknowable outcome parks for
  -- an administrator rather than retrying.
  provider_message_id TEXT,

  -- An administrator's disposition of a message that will never be delivered.
  -- 'dead_letter' and 'manual_review' are terminal: the drain has given up, or
  -- cannot tell whether a person received it, and nothing else in the platform
  -- can move the row. Without a disposition those rows hold the health view's
  -- urgent signal for as long as they exist, which trains an administrator to
  -- ignore the one block they most need to read. Reviewing records that a human
  -- looked and judged; it never claims the message was delivered, and the row
  -- keeps its status so the log still says what happened to it.
  reviewed_at           TEXT,
  reviewed_by_member_id TEXT REFERENCES members(id),
  review_note           TEXT,

  CHECK (
    recipient_email     IS NOT NULL
    OR recipient_member_id IS NOT NULL
    OR mailing_list_id     IS NOT NULL
  )
);

CREATE INDEX        idx_outbox_status     ON outbox_emails(status);
CREATE INDEX        idx_outbox_scheduled  ON outbox_emails(status, scheduled_for);
-- The drain selects each stream separately (transactional first, then bulk),
-- so its due-row lookup filters on stream as well as status.
CREATE INDEX        idx_outbox_stream_due ON outbox_emails(status, stream, scheduled_for);
-- The admin health view counts what went out inside its window; without this it
-- reads every row the table has ever held to answer one figure.
CREATE INDEX        idx_outbox_sent       ON outbox_emails(status, sent_at);
-- The feedback handler resolves an inbound bounce or complaint to the send that
-- produced it by this value. Deliberately not unique: the provider issues a
-- fresh identifier per send, but that is its promise to keep rather than one to
-- enforce here, and a repeated value would fail a send rather than reveal it.
CREATE INDEX        idx_outbox_provider_message
  ON outbox_emails(provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE UNIQUE INDEX ux_outbox_idempotency
  ON outbox_emails(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Archive record of bulk email sends (mailing list blasts, event participant
-- emails, announcements). One row per bulk send, capturing sender, subject,
-- body, recipient count, and a reference to the originating list or event.
-- Not a delivery log; records intent and content of each broadcast.
-- Retained indefinitely by decision: this is the account of what the platform
-- said in IFPA's name, and the row names no recipient, so it holds no personal
-- data an erasure request reaches. The sender link is cleared when that member
-- is erased. The per-recipient copies in outbox_emails, which do carry an
-- address and a rendered body, age out on outbox_retention_days instead.
CREATE TABLE email_archives (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  archive_type    TEXT NOT NULL
    CHECK (archive_type IN ('mailing_list','event_participants','announce')),
  mailing_list_id TEXT REFERENCES mailing_lists(slug),
  event_id        TEXT REFERENCES events(id),

  sender_member_id TEXT REFERENCES members(id),
  from_identity    TEXT,
  subject          TEXT NOT NULL,
  body_text        TEXT NOT NULL,
  sent_at          TEXT NOT NULL,
  recipient_count  INTEGER NOT NULL DEFAULT 0,

  CHECK (archive_type <> 'mailing_list'       OR mailing_list_id IS NOT NULL),
  CHECK (archive_type <> 'event_participants' OR event_id IS NOT NULL)
);

CREATE INDEX idx_email_archives_sent  ON email_archives(sent_at);
CREATE INDEX idx_email_archives_event ON email_archives(event_id);

-- A community announcement a member submitted, held for an administrator's
-- decision before anything reaches the announce list or the news feed; a post
-- only on the blog is written approved on submit, with no deciding
-- administrator. While pending the member may change it, or withdraw it,
-- which sets it returned with no deciding administrator. Once approved, the
-- email_archives row it produced is the record of what was sent; this row
-- records the decision. Erasing the member deletes their rows.
CREATE TABLE member_announcements (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  member_id    TEXT NOT NULL REFERENCES members(id),
  -- The submitting form's one-use token: the same form submitted twice
  -- finds the row its first submit wrote.
  submit_token TEXT NOT NULL UNIQUE,
  subject      TEXT NOT NULL,
  body_text    TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','returned')),
  -- The administrator's note to the member when sending it back.
  admin_comment        TEXT,
  decided_by_member_id TEXT REFERENCES members(id),
  decided_at           TEXT,
  -- The send an approval made; null until approved.
  email_archive_id     TEXT REFERENCES email_archives(id),
  -- The sanctioned event this announcement is the after-event summary of,
  -- chosen by one of its organizers; null for an ordinary announcement. Once
  -- approved and sent it meets that sanctioning obligation.
  summary_event_id     TEXT REFERENCES events(id),
  -- Where the member chose to publish it: the announce list, the news feed as
  -- a Community post ('feed'), the blog ('blog'), or the list with one of the
  -- two ('both' with the feed, 'list_blog' with the blog); never the feed and
  -- the blog together. An approval publishes to exactly these places.
  publish_to           TEXT NOT NULL DEFAULT 'list'
    CHECK (publish_to IN ('list','feed','both','blog','list_blog')),
  -- The Community post or blog post an approval or a blog-only submit
  -- produced; null until then, and cleared when an admin deletes the post.
  news_item_id         TEXT REFERENCES news_items(id) ON DELETE SET NULL
);

CREATE INDEX idx_member_announcements_summary_event
  ON member_announcements(summary_event_id) WHERE summary_event_id IS NOT NULL;

-- A member may have one announcement awaiting review at a time.
CREATE UNIQUE INDEX idx_member_announcements_one_pending
  ON member_announcements(member_id) WHERE status = 'pending';

-- One announcement yields at most one Community post.
CREATE UNIQUE INDEX idx_member_announcements_news_item
  ON member_announcements(news_item_id) WHERE news_item_id IS NOT NULL;

CREATE INDEX idx_member_announcements_member
  ON member_announcements(member_id, created_at, id);

-- Admin-editable email subject and body templates keyed by template_key.
-- The email_templates_enabled view exposes only enabled templates. Disabled templates
-- suppress the corresponding automated email type without deleting the content.
CREATE TABLE email_templates (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  template_key     TEXT NOT NULL UNIQUE,
  subject_template TEXT NOT NULL,
  body_template    TEXT NOT NULL,
  is_enabled       INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
  -- Drives how much of a sent message the admin email viewer may reveal:
  -- public/internal bodies show freely, confidential bodies behind a logged
  -- reveal, restricted (token-bearing) bodies never. The compose-service code
  -- registry is the runtime source; this column is the editable override.
  pii_classification TEXT NOT NULL DEFAULT 'confidential'
    CHECK (pii_classification IN ('public','internal','confidential','restricted')),
  updated_by_label TEXT,
  updated_at_label TEXT
);

-- email_templates_enabled: only templates with is_enabled = 1.
-- Setting is_enabled = 0 suppresses the template from automated email flows
-- without deleting the content.
CREATE VIEW email_templates_enabled AS
  SELECT * FROM email_templates WHERE is_enabled = 1;

-- =============================================================================
-- SECTION 9: ADMIN OPERATIONS
-- =============================================================================

-- Admin task queue for items requiring human review or decision across all
-- platform domains (events, media, membership, payments, elections, system).
-- Each item is keyed by task_type, linked to an entity, and resolved or
-- dismissed by an admin. The task type's declaration in the application decides
-- its kind and its area, so neither is stored on the row. Only a Team Alert type
-- emails the admin-alerts mailing list when enqueued; routine items reach
-- administrators through the queue page and the periodic digest.
CREATE TABLE work_queue_items (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  task_type   TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,

  status   TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  opened_at             TEXT NOT NULL,
  resolved_at           TEXT,
  resolved_by_member_id TEXT REFERENCES members(id),
  decision_label        TEXT,
  reason_text           TEXT,
  -- Full member-authored free text for the request (e.g. a contact request),
  -- kept out of the append-only audit ledger so account erasure can clear it.
  -- Scrubbed on PII purge and the deceased contact scrub.
  detail_text           TEXT,
  -- An administrator claims a routine item to signal they are handling it,
  -- which drops the item from every other administrator's periodic digest.
  -- NULL means unclaimed; the claimer is retained after resolution as a record
  -- of who handled the item.
  claimed_by_member_id  TEXT REFERENCES members(id),
  claimed_at            TEXT,
  -- An administrator parks an item they cannot advance yet: it leaves the
  -- working queue, every digest and the escalation sweep, and waits in the
  -- parked listing under the reason they gave. There is no deadline and no
  -- expiry, because a timer would re-present an item with nothing new about it.
  -- It returns when the member answers a question on it, or when any
  -- administrator takes it back by hand.
  --
  -- The status stays 'open' throughout, deliberately. A parked status would hide
  -- the row from the de-duplication probe that stops a second item being raised
  -- for the same matter, and from both close paths.
  parked_at             TEXT,
  parked_by_member_id   TEXT REFERENCES members(id),
  park_reason           TEXT,
  -- When the item was listed in the daily stale-escalation email. Set once and
  -- never cleared, so an item is escalated at most once however long it stays
  -- open, and the escalation sends one email listing every newly stale item
  -- rather than one email per item.
  escalated_at          TEXT
);

-- The one accountable owner of each work-queue area (routing topic). It drives
-- the area line on each queue card and the administrator's "Your Areas" view;
-- it decides nothing about who may act, since every administrator can act on
-- every item, and nothing about who is mailed, since an area's digest goes to
-- its group address and the group's membership is held outside the platform.
-- An area with no row, or with no owner on its row, reads as having no owner.
CREATE TABLE work_queue_topic_owners (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  -- One row per area, keyed by the registry's area key.
  topic TEXT NOT NULL UNIQUE
    CHECK (topic IN ('finance','membership','platform','sanctioning','freestyle','moderation')),
  -- The owning administrator. NULL once an administrator clears the owner.
  -- An owner who has since lost the admin role reads as no owner.
  owner_member_id TEXT REFERENCES members(id)
);

CREATE INDEX idx_work_queue_status ON work_queue_items(status, opened_at, id);
CREATE INDEX idx_work_queue_entity ON work_queue_items(entity_type, entity_id);

-- An administrator's direct question to one member, and that member's answer.
--
-- Every message hangs off the work-queue item that raised the question, so the
-- queue row stays the single record of the matter and the answer returns to the
-- administrator where they were already looking. There is no free-standing
-- composer, which is why work_queue_item_id is required rather than optional.
--
-- The parked item keeps status 'open' while it waits. A fourth status was
-- considered and rejected: eight statements filter status = 'open', and two of
-- them are the de-duplication probe (which would then let a duplicate item be
-- raised for the same member) and the two close paths (which would then refuse
-- to close a parked item at all).
--
-- Content is owner-and-admin private (Sensitivity 4), which is what lets the
-- channel carry a date of birth: it is read in the application and never
-- travels by email, and the member is nudged by a content-free message to their
-- verified login address. The subject, the body and the member's note are all
-- free text written about or by a member, so all three are purgeable and are
-- cleared by account erasure and by the deceased contact scrub. The audit
-- ledger records that a message was sent and answered, carrying the expected
-- answer kind and the body length but never the text, because the ledger is
-- exempt from the purge.
CREATE TABLE member_messages (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  recipient_member_id    TEXT NOT NULL REFERENCES members(id),
  sender_admin_member_id TEXT NOT NULL REFERENCES members(id),
  work_queue_item_id     TEXT NOT NULL REFERENCES work_queue_items(id),

  subject   TEXT,
  body_text TEXT,

  -- What the member is being asked for. 'acknowledge' is a read-and-reply with
  -- an optional note; 'confirm_birth_date' additionally offers the date control
  -- and writes a correction back through the service that owns the field.
  expected_answer_kind TEXT NOT NULL
    CHECK (expected_answer_kind IN ('acknowledge','confirm_birth_date')),

  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','answered')),

  -- The structured half of the answer, null until answered. 'corrected' means
  -- the member changed the value the question was about.
  outcome TEXT CHECK (outcome IN ('acknowledged','confirmed','corrected')),
  note_text TEXT,

  sent_at     TEXT NOT NULL,
  answered_at TEXT,

  -- An answered row carries its outcome and its timestamp, and an unanswered
  -- row carries neither; enforced here so no read has to guess.
  CHECK (
    (status = 'sent'     AND outcome IS NULL     AND answered_at IS NULL) OR
    (status = 'answered' AND outcome IS NOT NULL AND answered_at IS NOT NULL)
  )
);

-- The member's own outstanding-question read, and the administrator's read back
-- from the queue item they sent it from.
CREATE INDEX idx_member_messages_recipient ON member_messages(recipient_member_id, status);
CREATE INDEX idx_member_messages_queue_item ON member_messages(work_queue_item_id);

-- Platform-wide runtime configuration: append-only effective-dated rows.
-- One row per (config_key, effective_start_at) pair. The current effective
-- value for a key is the row with the latest effective_start_at <= now.
-- All rows are immutable once inserted; UPDATE and DELETE are blocked by triggers.
-- Seeded with all required defaults at initialization (see Section 23).
-- Keys with no seed row resolve to a built-in code default at read time (configReader); they do not error.
--
-- Actor attribution: changed_by_member_id is a typed FK to members (admins only).
-- System-seeded rows at initialization use NULL with a documented reason_text
-- explaining the system origin.
--
-- Pricing keys: tier1_price_cents, tier2_price_cents (stored as integer cents,
--   not USD decimals).
CREATE TABLE system_config (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,

  config_key         TEXT NOT NULL,
  value_json         TEXT NOT NULL,
  effective_start_at TEXT NOT NULL,
  reason_text        TEXT NOT NULL,

  -- Typed FK: only admins (or NULL for system-seeded rows) may author config changes.
  changed_by_member_id TEXT REFERENCES members(id),

  UNIQUE (config_key, effective_start_at)
);

-- Immutability: all rows are permanent once inserted.
CREATE TRIGGER trg_system_config_no_update
BEFORE UPDATE ON system_config
BEGIN
  SELECT RAISE(ABORT, 'system_config is append-only: UPDATE not permitted');
END;

CREATE TRIGGER trg_system_config_no_delete
BEFORE DELETE ON system_config
BEGIN
  SELECT RAISE(ABORT, 'system_config is append-only: DELETE not permitted');
END;

CREATE INDEX idx_system_config_actor
  ON system_config(changed_by_member_id)
  WHERE changed_by_member_id IS NOT NULL;

-- system_config_current: the current effective value per config_key.
-- Returns the row with the latest effective_start_at <= now for each key.
-- This is the authoritative read surface for all runtime config lookups.
-- Use this view for all application reads; never query system_config directly
-- unless building admin history UIs or audit reports, or reading a latch-style
-- marker whose correctness must not depend on the reader's clock agreeing with
-- the writer's (the cutover marker, and its two deploy guards). That last case
-- is not a style preference: this view drops any row dated after the reading
-- clock and then answers with the row before it, saying nothing, so a marker
-- written on a host running ahead, or written seconds before a hypervisor time
-- sync steps this clock backward, reads as the value it superseded.
CREATE VIEW system_config_current AS
SELECT s.*
FROM system_config s
WHERE s.effective_start_at = (
  SELECT MAX(s2.effective_start_at)
  FROM system_config s2
  WHERE s2.config_key = s.config_key
    AND s2.effective_start_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

-- Privacy-safe, append-only audit ledger. Records who did what to which entity
-- and when, with structured metadata. IP addresses and user-agent strings are
-- NEVER stored. UPDATE is blocked by a trigger, and so is every DELETE except
-- the daily retention purge of rows older than the retention window.
-- Actor context uses actor_type + actor_member_id (NULL for system actors).
CREATE TABLE audit_entries (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  occurred_at     TEXT NOT NULL,
  actor_type      TEXT NOT NULL DEFAULT 'system'
    CHECK (actor_type IN ('system','member','admin')),
  actor_member_id TEXT REFERENCES members(id),
  action_type     TEXT NOT NULL,
  entity_type     TEXT NOT NULL,
  entity_id       TEXT NOT NULL,
  category        TEXT NOT NULL DEFAULT 'general',
  reason_text     TEXT,
  metadata_json   TEXT NOT NULL DEFAULT '{}',

  -- Whether this row records real business or a rehearsal. Production is
  -- proven before it goes live: the cutover rehearsal, the payment-provider
  -- exercise and the operator bootstrap all write rows into the production
  -- database that must never later be read as real member activity or real
  -- money. Nothing else in the ledger distinguishes them, and the table is
  -- append-only, so an unstamped row could never be corrected afterwards.
  --
  -- 'live' only when the go-live marker positively said so at process start;
  -- 'test' below production and while production is pre-live; 'unknown' when
  -- the marker could not be read. Defaults to 'unknown' rather than 'live' for
  -- the same reason payments.provider_livemode does: a missing value must
  -- never read as real. Admin surfaces label anything that is not 'live'.
  data_origin     TEXT NOT NULL DEFAULT 'unknown'
    CHECK (data_origin IN ('live','test','unknown'))
);

CREATE INDEX idx_audit_occurred_at ON audit_entries(occurred_at);
CREATE INDEX idx_audit_category    ON audit_entries(category);
CREATE INDEX idx_audit_actor_member
  ON audit_entries(actor_member_id)
  WHERE actor_member_id IS NOT NULL;
-- The readers that look up an entity's history or one kind of act.
CREATE INDEX idx_audit_entity      ON audit_entries(entity_type, entity_id);
CREATE INDEX idx_audit_action_type ON audit_entries(action_type);

CREATE TRIGGER trg_audit_no_update
BEFORE UPDATE ON audit_entries
BEGIN
  SELECT RAISE(ABORT, 'audit_entries is immutable; use append only');
END;

-- Only a row past the retention window may be deleted. The window is the
-- configured audit_retention_days, never less than seven years (2555 days),
-- and seven years when the setting is missing or unreadable, so lowering the
-- setting cannot erase recent history.
CREATE TRIGGER trg_audit_no_delete
BEFORE DELETE ON audit_entries
WHEN OLD.occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || MAX(2555, COALESCE(
  (SELECT CAST(value_json AS INTEGER) FROM system_config_current
    WHERE config_key = 'audit_retention_days'), 2555)) || ' days')
BEGIN
  SELECT RAISE(ABORT, 'audit_entries is immutable; only rows past the retention window may be deleted');
END;

-- Append-only ledger of PII erasures. Each row records that an erasure shape
-- was applied to an entity, so a restore from backup can re-apply every
-- erasure before the restored data becomes reachable; an erasure can never be
-- silently undone by routine recovery. Also the authority on which erasure
-- shapes a member row has received: a deceased contact scrub and a full
-- account purge both set members.personal_data_purged_at (the credential
-- CHECK requires it), so the kind discriminator lives here, and a scrubbed
-- row can still be upgraded to a full purge later.
CREATE TABLE erasure_log (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  entity_type  TEXT NOT NULL CHECK (entity_type = 'member'),
  entity_id    TEXT NOT NULL,
  erasure_kind TEXT NOT NULL
    CHECK (erasure_kind IN ('account_pii_purge','deceased_contact_scrub')),

  UNIQUE (entity_type, entity_id, erasure_kind)
);

CREATE TRIGGER trg_erasure_log_no_update
BEFORE UPDATE ON erasure_log
BEGIN
  SELECT RAISE(ABORT, 'erasure_log is immutable; use append only');
END;

CREATE TRIGGER trg_erasure_log_no_delete
BEFORE DELETE ON erasure_log
BEGIN
  SELECT RAISE(ABORT, 'erasure_log is immutable; rows may not be deleted');
END;

-- Which migration files have been applied to this database.
--
-- Before go-live the whole database is replaced on every deploy, so the schema
-- is whatever this file says. After go-live that deploy is forbidden and a
-- migration file is the only way a schema change reaches production, so
-- something has to record which ones ran: otherwise the only way to know what
-- production's schema is, is to read production. A restore makes that worse,
-- because the restored file is at whatever point the snapshot was taken and
-- nothing in it says which migrations it is now missing.
--
-- Written by the migrating deploy inside the same transaction as the migration
-- itself, so a migration that rolls back leaves no claim to have run. The
-- checksum is of the file's bytes, which lets a later deploy tell "already
-- applied" from "a file that has been edited since it was applied" -- the
-- second is an error, because the database no longer matches the file that
-- names its state.
--
-- Deliberately carries none of the usual metadata columns: nothing updates a
-- row here, and the applying deploy is the only writer. applied_by records who
-- applied a migration: the host account the deploy connected as, plus the
-- job-role session name where the run acted as one. The ledger is the permanent
-- record of changes to live member data, so it names who made each one.
--
-- Every build writes one baseline row, filename 'baseline:schema.sql', carrying
-- the checksum of the schema.sql bytes the database was built from, so the chain
-- of migrations that follows is anchored to a known starting point.
CREATE TABLE schema_migrations (
  filename   TEXT PRIMARY KEY,
  checksum   TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  applied_by TEXT
);

-- Execution history for background/scheduled system jobs.
-- Each row records one job run: start time, finish time, outcome, and any
-- error detail. Used for operational monitoring and alerting.
CREATE TABLE system_job_runs (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  job_name    TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','aborted')),
  details_json TEXT NOT NULL DEFAULT '{}',
  last_error   TEXT
);

CREATE INDEX idx_job_runs_job_name ON system_job_runs(job_name, started_at);
-- The health page's run-history table is a newest-first read across every job,
-- which the per-job index above cannot serve because it leads on the job name.
CREATE INDEX idx_job_runs_started  ON system_job_runs(started_at);

-- Infrastructure and operational alarms raised by the platform.
-- Each alarm has a severity level, a lifecycle (active → acknowledged/cleared),
-- and optional admin acknowledgment notes. Used for operational incident tracking.
CREATE TABLE system_alarm_events (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  alarm_type TEXT NOT NULL,
  severity   TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  raised_at  TEXT NOT NULL,
  cleared_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cleared','acknowledged')),
  acknowledged_by_member_id TEXT REFERENCES members(id),
  acknowledged_at           TEXT,
  acknowledgment_note       TEXT,
  details_json              TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_alarm_status ON system_alarm_events(status, severity);
CREATE INDEX idx_alarm_type_raised ON system_alarm_events(alarm_type, raised_at);
-- The alarms page reads newest-first by arrival, which is the platform's own
-- clock rather than the raise time the notification carries.
CREATE INDEX idx_alarm_created ON system_alarm_events(created_at);

-- Idempotency claim for inbound alarm notifications. The notification service
-- redelivers a message whenever it does not see a timely 200, so the same alarm
-- state change can arrive more than once; claiming its message id in the same
-- transaction as the alarm write makes the second delivery a no-op. Parallel to
-- ses_events for SES feedback and stripe_events for payment webhooks.
--
-- Each claim also records the alarm state the notification carried and the time
-- the monitoring service changed it. The queue does not keep order, so an alarm's
-- return to normal can arrive before the alarm itself; a notification older than
-- one already claimed for the same alarm is recognised by these two columns and
-- changes nothing. Both are NULL on a subscription confirmation.
CREATE TABLE sns_alarm_events (
  message_id       TEXT PRIMARY KEY,
  created_at       TEXT NOT NULL,
  alarm_name       TEXT NOT NULL,
  processed_at     TEXT NOT NULL,
  alarm_state      TEXT CHECK (alarm_state IS NULL OR alarm_state IN ('ALARM', 'INSUFFICIENT_DATA', 'OK')),
  state_changed_at TEXT
);
CREATE INDEX idx_sns_alarm_events_name_changed ON sns_alarm_events(alarm_name, state_changed_at);

-- =============================================================================
-- SECTION 10: PAYMENTS
-- =============================================================================
-- Table ordering: recurring_donation_subscriptions is defined first because
-- payments.recurring_subscription_id references it.
--
-- stripe_events: Stripe webhook idempotency store; prevents duplicate
--   processing of redelivered events. Not an audit substitute.
-- recurring_donation_subscriptions: current-state mirror of each Stripe
--   Subscription. Updated on every relevant webhook event.
-- recurring_donation_subscription_transitions: append-only subscription
--   lifecycle audit ledger. UPDATE and DELETE blocked by triggers.
-- payments: Stripe-backed payment record for donations, membership dues,
--   and event registrations. Uses 'succeeded' (not 'completed') to align with
--   Stripe payment_intent vocabulary.
-- payment_status_transitions: append-only payment status-change audit ledger.
--   Application MUST write a transition row in the same transaction as every
--   payments.status change.
--
-- Payment state machine (enforced by DB trigger trg_payments_status_monotonicity):
--   pending → succeeded | failed | canceled
--   succeeded → refunded
--   Same-status no-ops are allowed (idempotent webhook redelivery).
--   No backward transitions are permitted.
--   The trigger lives in the DB because a backward status transition would be
--   silent corruption of a money record, and the guard has to hold whatever
--   writes the row. Today the webhook handler is the only writer; the guard is
--   what keeps that true for any future one.

-- Stripe webhook event idempotency store. One row per received Stripe event_id,
-- preventing duplicate processing on redelivery. The row is claimed inside the
-- transaction that applies the event, so a failure rolls it back and leaves no
-- row for the retry to trip over; a stored row therefore always means processed.
-- Not a substitute for transition audit tables.
CREATE TABLE stripe_events (
  event_id          TEXT PRIMARY KEY,
  created_at        TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  -- Stripe event creation time as ISO-8601 UTC text (converted from Stripe Unix epoch at write time).
  -- Use strftime('%Y-%m-%dT%H:%M:%fZ', stripe_event.created, 'unixepoch') when writing.
  stripe_created    TEXT NOT NULL,
  processed_at      TEXT NOT NULL
);

CREATE INDEX idx_stripe_events_created ON stripe_events(stripe_created);

-- Rejected Stripe webhook deliveries, counted rather than recorded.
--
-- The table above cannot hold these. A rejected signature never yields an event
-- id to key on, because the payload is never parsed; and a handler that throws
-- rolls its claim back by design, so a stored stripe_events row always means
-- processed. Both user stories nonetheless require the admin payments health
-- view to show failure counts over a recent window, so they are counted here.
--
-- One row per five-minute bucket per reason, incremented in place, never one
-- row per delivery. The webhook endpoint is public and unauthenticated by
-- design (the signature IS the authentication), so anything on the internet can
-- POST junk at it and every one of those is a signature rejection. Per-delivery
-- rows would make that a write amplifier pointed at the database holding the
-- money records; buckets size by the clock instead, at most 288 a day per
-- reason whatever the traffic.
--
-- Deliberately minimal, like ses_events and sns_alarm_events: operational
-- telemetry, not a domain entity, so it carries no id/created_by/version
-- metadata. It records no payload, no signature, and no header — nothing an
-- unauthenticated caller supplies is stored beyond the provider's own event id
-- and type on the paths where the payload parsed.
--
-- expires_at is computed at INSERT from reconciliation_expiry_days, the same
-- key and the same daily purge as the reconciliation issues an administrator
-- reviews alongside these.
CREATE TABLE stripe_webhook_failures (
  -- ISO-8601 UTC, truncated to a five-minute boundary.
  bucket_start    TEXT NOT NULL,
  -- signature: the delivery did not verify, which is what a signing secret
  --   rotated on one side only looks like from here.
  -- recoverable: it verified, and processing asked the provider to retry.
  -- error: it verified, and processing failed unexpectedly. This third case
  --   answers 500 rather than 400 and had no counter and no metric at all
  --   before this table existed, so a whole class of failure was invisible.
  reason          TEXT NOT NULL CHECK (reason IN ('signature','recoverable','error')),
  failure_count   INTEGER NOT NULL DEFAULT 0,
  first_seen_at   TEXT NOT NULL,
  last_seen_at    TEXT NOT NULL,
  -- Present only where the payload parsed far enough to state them.
  last_event_type TEXT,
  last_event_id   TEXT,
  expires_at      TEXT NOT NULL,
  PRIMARY KEY (bucket_start, reason)
);

CREATE INDEX idx_stripe_webhook_failures_bucket ON stripe_webhook_failures(bucket_start);
CREATE INDEX idx_stripe_webhook_failures_expiry ON stripe_webhook_failures(expires_at);

-- SES bounce/complaint webhook idempotency store, parallel to stripe_events.
-- One row per inbound SNS messageId, preventing duplicate processing on SNS
-- redelivery. The handler claims the messageId (INSERT OR IGNORE) inside the
-- feedback transaction and short-circuits when the row already exists, so a
-- redelivered bounce/complaint does not re-flip status or append duplicate
-- audit rows. Append-only idempotency record; not a substitute for the
-- audit_entries ledger that records each processed notification.
CREATE TABLE ses_events (
  message_id   TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  -- How many recipients this one notification covered. The mail provider reports
  -- a bounce or complaint per notification, not per address, and a single
  -- notification can name several. Counting rows would report a two-recipient
  -- bounce as one, so the admin health view sums this instead.
  recipient_count INTEGER NOT NULL DEFAULT 1,

  -- The provider's identifier for the original message this notification is
  -- about, read from the notification's mail envelope. It is the same value the
  -- sent outbox row carries, and it is distinct from the primary key above,
  -- which identifies the notification rather than the mail. Kept here in its own
  -- right because the per-recipient outbox copy ages out on the outbox retention
  -- window and this row is the lasting record of what the provider reported.
  mail_message_id TEXT,
  -- The outbox row that identifier resolved to, where one was found. Cleared
  -- rather than blocking when retention removes the per-recipient copy, so the
  -- notification record outlives the message it is about.
  outbox_email_id TEXT REFERENCES outbox_emails(id) ON DELETE SET NULL
);

-- The admin health view scans this table by arrival time to express bounce and
-- complaint volume over its window.
CREATE INDEX idx_ses_events_created ON ses_events(created_at, event_type);
-- The admin email log reads the other direction, asking what feedback a given
-- message received.
CREATE INDEX idx_ses_events_outbox
  ON ses_events(outbox_email_id)
  WHERE outbox_email_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- RECURRING DONATION SUBSCRIPTIONS
-- Current-state mirror of a member's recurring donation subscription in Stripe.
-- One row per active-or-historical subscription; updated on each relevant
-- webhook event. Lifecycle history is in the transitions table below.
--
-- The row is written when checkout opens, not when the provider confirms, so a
-- recurring gift is never invisible locally. That is why the two provider
-- identifiers are nullable and why 'incomplete' exists: at the moment of the
-- redirect there is a checkout session and nothing else, and a member who
-- abandons the page leaves an 'incomplete' row rather than no trace at all.
-- Only an 'incomplete' row may lack the provider identifiers; the CHECK below
-- enforces that, so a confirmed subscription can never be missing them.
-- ---------------------------------------------------------------------------

CREATE TABLE recurring_donation_subscriptions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  member_id TEXT NOT NULL REFERENCES members(id),

  -- Null only while the row is 'incomplete': the provider mints the customer
  -- and the subscription during checkout, so neither exists at the redirect.
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  -- The checkout session the row was opened with. It is the only handle an
  -- abandoned recurring gift has, and it is what checkout.session.expired
  -- matches on to close the row out.
  checkout_session_id    TEXT,
  last_stripe_event_id   TEXT REFERENCES stripe_events(event_id),
  -- Creation time (ISO-8601 UTC) of the provider event that last moved this row.
  -- The provider does not guarantee delivery order, so an event older than the
  -- one already applied must not overwrite the newer state.
  last_stripe_event_created TEXT,

  -- Current state; updated on each relevant webhook event. 'incomplete' is the
  -- opening state, written before the redirect and left behind by an abandoned
  -- checkout; it is excluded from the active view so it never reads as a gift
  -- the member actually made.
  status TEXT NOT NULL CHECK (status IN ('incomplete','active','past_due','canceled')),
  amount_cents     INTEGER NOT NULL,
  currency         TEXT NOT NULL DEFAULT 'USD',
  billing_interval TEXT NOT NULL CHECK (billing_interval IN ('yearly')),
  started_at        TEXT NOT NULL,
  status_updated_at TEXT NOT NULL,

  is_cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (is_cancel_at_period_end IN (0,1)),
  cancel_requested_at     TEXT,
  canceled_at             TEXT,

  -- The words the donor wrote alongside the gift, under the same column name the
  -- payments ledger uses. Permanent: it is the gift's own meaning, most often a
  -- dedication or the fund the donor cares about, so erasure severs the person
  -- from the record rather than removing what they wrote.
  donation_note    TEXT,
  failure_count    INTEGER NOT NULL DEFAULT 0,
  metadata_json    TEXT NOT NULL DEFAULT '{}',

  -- Whether the provider confirmed this subscription in live mode (1) or as a
  -- test-mode rehearsal (0), from the flag on the confirming event. Null on the
  -- opening row, which the provider has not seen yet, and on rows written before
  -- the column existed. The nightly reconciliation compares only rows of the
  -- mode the loaded credential is in, because a live key cannot list test-mode
  -- objects; a null is compared rather than set aside.
  provider_livemode INTEGER
    CHECK (provider_livemode IN (0, 1)),

  CHECK (canceled_at IS NULL OR status = 'canceled'),
  CHECK (cancel_requested_at IS NULL OR is_cancel_at_period_end = 1),
  -- A row the provider is billing must name what it is billing. Without this a
  -- promotion that half-applied would leave a row reading 'active' with no
  -- subscription behind it, which every downstream read would believe.
  -- 'canceled' is deliberately outside the rule in both directions: it is where
  -- an abandoned checkout ends, having never been given the identifiers, and
  -- also where a real subscription ends, still carrying them.
  CHECK (
    status NOT IN ('active', 'past_due')
    OR (stripe_subscription_id IS NOT NULL AND stripe_customer_id IS NOT NULL)
  )
);

-- Both unique indexes tolerate repeated NULLs in SQLite, which is what lets an
-- unconfirmed row exist with no subscription id and a confirmed one exist with
-- no session id (the pre-checkout rows are the only ones carrying a session).
CREATE UNIQUE INDEX ux_recurring_subs_stripe  ON recurring_donation_subscriptions(stripe_subscription_id);
CREATE UNIQUE INDEX ux_recurring_subs_session ON recurring_donation_subscriptions(checkout_session_id);
CREATE INDEX        idx_recurring_subs_member ON recurring_donation_subscriptions(member_id);
CREATE INDEX        idx_recurring_subs_status ON recurring_donation_subscriptions(status);

-- recurring_donation_subscriptions_active: subscriptions that are live for the
-- member. Excludes canceled, and excludes 'incomplete' because a checkout that
-- was opened and never completed is not a donation: showing one on the member's
-- page, or reconciling it against the provider, would both be wrong. Query the
-- table directly for canceled or unconfirmed rows.
CREATE VIEW recurring_donation_subscriptions_active AS
  SELECT * FROM recurring_donation_subscriptions
  WHERE status NOT IN ('canceled', 'incomplete');

-- ---------------------------------------------------------------------------
-- RECURRING DONATION SUBSCRIPTION TRANSITIONS
-- Append-only audit ledger of every subscription lifecycle event (activation,
-- charges, cancellations, updates). One row per event per subscription.
-- UPDATE and DELETE are blocked by triggers.
-- ---------------------------------------------------------------------------

CREATE TABLE recurring_donation_subscription_transitions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  recurring_subscription_id TEXT NOT NULL
    REFERENCES recurring_donation_subscriptions(id),

  -- Denormalized for audit queries without joins
  member_id TEXT NOT NULL REFERENCES members(id),

  stripe_event_id        TEXT REFERENCES stripe_events(event_id),
  stripe_subscription_id TEXT NOT NULL,
  stripe_invoice_id      TEXT,

  -- Raw Stripe event type, e.g. 'customer.subscription.created'
  event_type TEXT NOT NULL,

  -- App-controlled semantic code. Values: 'activated','charge_succeeded',
  -- 'charge_failed','cancel_requested','canceled','updated'.
  lifecycle_event_code TEXT NOT NULL
    CHECK (lifecycle_event_code IN (
      'activated','charge_succeeded','charge_failed',
      'cancel_requested','canceled','updated'
    )),

  -- 'incomplete' appears as an old_status only: it is where a row opened by
  -- checkout starts, and the ledger records the promotion and the abandonment
  -- that lead out of it. Nothing transitions into it, because the row is
  -- inserted in that state rather than moved to it.
  old_status TEXT CHECK (old_status IN ('incomplete','active','past_due','canceled')),
  new_status TEXT CHECK (new_status IN ('active','past_due','canceled')),
  occurred_at     TEXT NOT NULL,
  reason_text     TEXT,
  correlation_key TEXT,
  metadata_json   TEXT NOT NULL DEFAULT '{}'
);

CREATE TRIGGER trg_recurring_sub_transitions_no_update
BEFORE UPDATE ON recurring_donation_subscription_transitions
BEGIN
  SELECT RAISE(ABORT,
    'recurring_donation_subscription_transitions is append-only: UPDATE not permitted');
END;

CREATE TRIGGER trg_recurring_sub_transitions_no_delete
BEFORE DELETE ON recurring_donation_subscription_transitions
BEGIN
  SELECT RAISE(ABORT,
    'recurring_donation_subscription_transitions is append-only: DELETE not permitted');
END;

CREATE INDEX idx_recurring_sub_trans_subscription
  ON recurring_donation_subscription_transitions(recurring_subscription_id, occurred_at);
CREATE INDEX idx_recurring_sub_trans_member
  ON recurring_donation_subscription_transitions(member_id, occurred_at);
CREATE INDEX idx_recurring_sub_trans_stripe_event
  ON recurring_donation_subscription_transitions(stripe_event_id)
  WHERE stripe_event_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- PAYMENTS
-- Stripe-backed payment record for donations, membership dues, and event
-- registrations. recurring_donation_subscriptions must be defined above.
-- ---------------------------------------------------------------------------

-- One row per Stripe payment transaction. Covers one-time donations, membership
-- dues purchases, and event registration fees. Status transitions are enforced
-- by trg_payments_status_monotonicity (forward-only; no backward transitions).
-- 'succeeded' is used in place of the functional term "completed" to align with
-- Stripe payment_intent vocabulary. State machine: pending -> succeeded|failed|canceled;
-- succeeded -> refunded.
CREATE TABLE payments (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  member_id TEXT REFERENCES members(id),

  payment_type TEXT NOT NULL
    CHECK (payment_type IN ('donation','membership','event_registration')),
  amount_cents INTEGER NOT NULL,
  currency     TEXT NOT NULL DEFAULT 'USD',

  -- Status vocabulary: 'succeeded' maps to what the US calls "completed".
  -- This aligns with Stripe payment_intent status vocabulary.
  -- State machine: pending → succeeded|failed|canceled; succeeded → refunded.
  -- Enforced by trg_payments_status_monotonicity (see below).
  status TEXT NOT NULL
    CHECK (status IN ('pending','succeeded','failed','canceled','refunded')),
  descriptor TEXT NOT NULL,

  stripe_payment_intent_id   TEXT UNIQUE,
  stripe_checkout_session_id TEXT,
  stripe_customer_id         TEXT,
  stripe_subscription_id     TEXT,
  -- The provider invoice a per-cycle charge settles. Non-null only for those
  -- charges; it is the identity the one-row-per-invoice guard below keys on.
  stripe_invoice_id          TEXT,
  -- ISO-8601 UTC text (converted from Stripe Unix epoch at write time; see SCH-06).
  last_stripe_event_created  TEXT,

  -- The provider's own live/test mode for this payment, 1 for live money and 0
  -- for a test-mode rehearsal, taken from the flag the provider sets rather than
  -- inferred from an id prefix: test checkout sessions are prefixed but payment
  -- intents are not, and a renewal charge carries no session id at all.
  -- Nullable because a row written before this column existed cannot be
  -- back-derived; admin surfaces render that state as unknown rather than
  -- letting a missing value read as real money.
  provider_livemode INTEGER
    CHECK (provider_livemode IN (0, 1)),

  -- Non-null only for per-cycle charges against a recurring donation subscription.
  -- App discipline: set both this FK and stripe_subscription_id for such payments.
  recurring_subscription_id TEXT
    REFERENCES recurring_donation_subscriptions(id),

  -- Inlined donation detail (NULL for non-donation payments). Permanent, on the
  -- same terms as the subscription column of the same name: the descriptor above
  -- stays a neutral label so this is the only place the donor's words are held.
  donation_note         TEXT,

  -- Inlined membership detail (NULL for non-membership payments)
  purchased_tier_status TEXT
    CHECK (purchased_tier_status IN ('tier1','tier2')),

  metadata_json TEXT NOT NULL DEFAULT '{}',

  CHECK (payment_type <> 'membership' OR purchased_tier_status IS NOT NULL),
  CHECK (recurring_subscription_id IS NULL OR payment_type = 'donation')
);

CREATE INDEX idx_payments_member  ON payments(member_id);
CREATE INDEX idx_payments_created ON payments(created_at);
CREATE INDEX idx_payments_type    ON payments(payment_type);
CREATE INDEX idx_payments_recurring_subscription
  ON payments(recurring_subscription_id)
  WHERE recurring_subscription_id IS NOT NULL;

-- One payment row per provider invoice. The provider reports a single invoice
-- across several payment events, each carrying the cumulative amount paid so
-- far, so a second row for the same invoice books the same money twice. The
-- handler updates the amount on the existing row instead; this makes that
-- invariant structural rather than a discipline the handler could lose.
CREATE UNIQUE INDEX ux_payments_one_row_per_invoice
  ON payments(stripe_invoice_id)
  WHERE stripe_invoice_id IS NOT NULL;

-- At most one in-flight membership purchase per member: a concurrent
-- double-submit fails at insert rather than risking two pending rows that
-- could both complete and double-grant the tier.
CREATE UNIQUE INDEX ux_payments_one_pending_membership
  ON payments(member_id)
  WHERE status = 'pending' AND payment_type = 'membership';

-- Payment status monotonicity guard.
-- Enforces: pending → succeeded|failed|canceled; succeeded → refunded.
-- Same-status no-ops are allowed (idempotent Stripe webhook redelivery).
-- Kept in the DB because webhook handler, admin tools, and refund worker all
-- mutate payments.status independently; the DB guard is the last line of
-- defence against silent backward transitions.
CREATE TRIGGER trg_payments_status_monotonicity
BEFORE UPDATE OF status ON payments
BEGIN
  SELECT CASE
    WHEN OLD.status = NEW.status THEN NULL
    WHEN OLD.status = 'pending'
      AND NEW.status IN ('succeeded','failed','canceled') THEN NULL
    WHEN OLD.status = 'succeeded'
      AND NEW.status = 'refunded' THEN NULL
    ELSE RAISE(ABORT,
      'payments.status transition not permitted; see allowed state machine in data model')
  END;
END;

-- ---------------------------------------------------------------------------
-- PAYMENT STATUS TRANSITIONS
-- Append-only audit ledger of every payment status change.
-- UPDATE and DELETE are blocked by triggers.
-- The application MUST insert a transition row in the same transaction as every
-- payments.status change (see APP-003).
-- ---------------------------------------------------------------------------

CREATE TABLE payment_status_transitions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  payment_id TEXT NOT NULL REFERENCES payments(id),

  stripe_event_id          TEXT REFERENCES stripe_events(event_id),
  stripe_payment_intent_id TEXT,
  stripe_invoice_id        TEXT,
  stripe_subscription_id   TEXT,

  event_type TEXT NOT NULL,

  from_status TEXT
    CHECK (from_status IN ('pending','succeeded','failed','canceled','refunded')),
  to_status TEXT NOT NULL
    CHECK (to_status IN ('pending','succeeded','failed','canceled','refunded')),
  transition_at        TEXT NOT NULL,
  transition_reason_text TEXT,

  correlation_key TEXT,
  metadata_json   TEXT NOT NULL DEFAULT '{}'
);

CREATE TRIGGER trg_payment_transitions_no_update
BEFORE UPDATE ON payment_status_transitions
BEGIN
  SELECT RAISE(ABORT,
    'payment_status_transitions is append-only: UPDATE not permitted');
END;

CREATE TRIGGER trg_payment_transitions_no_delete
BEFORE DELETE ON payment_status_transitions
BEGIN
  SELECT RAISE(ABORT,
    'payment_status_transitions is append-only: DELETE not permitted');
END;

CREATE INDEX idx_payment_transitions_payment
  ON payment_status_transitions(payment_id, transition_at);
CREATE INDEX idx_payment_transitions_stripe_event
  ON payment_status_transitions(stripe_event_id)
  WHERE stripe_event_id IS NOT NULL;
CREATE INDEX idx_payment_transitions_intent
  ON payment_status_transitions(stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;
CREATE INDEX idx_payment_transitions_invoice
  ON payment_status_transitions(stripe_invoice_id, stripe_subscription_id)
  WHERE stripe_invoice_id IS NOT NULL;

-- Payment reconciliation flags raised when a Stripe event cannot be matched
-- to an expected payment record. Tracks outstanding and resolved discrepancies
-- for admin review. expires_at is computed at INSERT (created_at + reconciliation_expiry_days);
-- resolved rows are purged by cleanup job after expiry.
CREATE TABLE reconciliation_issues (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  issue_type               TEXT NOT NULL,
  payment_id               TEXT REFERENCES payments(id),
  stripe_payment_intent_id TEXT,
  stripe_subscription_id   TEXT,
  -- Part of the discrepancy's identity: several renewal invoices on one
  -- subscription are separate discrepancies and each needs its own slot.
  stripe_invoice_id        TEXT,
  -- The local recurring-donation row a discrepancy is about, for the one class
  -- that has no provider identifier to key on: a checkout opened and never
  -- resolved carries no subscription, intent or invoice id, because the whole
  -- point is that the provider never told us what became of it. Without this
  -- column every such discrepancy collapsed onto one slot in the dedup index
  -- below, so a webhook outage that stranded five members' checkouts surfaced
  -- as a single issue naming one of them.
  subscription_record_id   TEXT REFERENCES recurring_donation_subscriptions(id),
  status TEXT NOT NULL DEFAULT 'outstanding' CHECK (status IN ('outstanding','resolved')),
  details_json             TEXT NOT NULL DEFAULT '{}',
  resolved_at              TEXT,
  resolved_by_member_id    TEXT REFERENCES members(id),
  resolution_notes         TEXT,
  expires_at               TEXT
);

CREATE INDEX idx_recon_status ON reconciliation_issues(status);

-- One outstanding issue per distinct discrepancy. The reconciliation pass is
-- specified to be idempotent, and a check-then-insert in application code cannot
-- deliver that on its own: two overlapping runs (the nightly pass and an operator
-- re-running it) both see no existing row and both insert, double-alerting for one
-- discrepancy. This makes the guarantee structural.
--
-- COALESCE rather than the bare columns because SQLite treats NULLs as distinct
-- in a unique index, so a discrepancy with no local payment id (a provider record
-- with no local counterpart, for instance) would never collide with itself and
-- would duplicate on every run.
--
-- Partial on status so a resolved issue stops occupying the slot. A later run
-- that finds the same discrepancy compares it with the latest resolved issue
-- under the same key: with its figures unchanged it is a reconciling item an
-- administrator already explained, and the run carries it forward on its report
-- and on the treasurer's summary, with the resolution note, rather than raising
-- it again; with changed figures it is raised as a new outstanding issue.
CREATE UNIQUE INDEX ux_recon_outstanding_dedup ON reconciliation_issues(
  issue_type,
  COALESCE(payment_id, ''),
  COALESCE(stripe_payment_intent_id, ''),
  COALESCE(stripe_subscription_id, ''),
  COALESCE(stripe_invoice_id, ''),
  COALESCE(subscription_record_id, '')
) WHERE status = 'outstanding';

-- =============================================================================
-- SECTION 11: MEMBERSHIP PRICING (stored in system_config)
-- =============================================================================
-- Membership pricing is stored as config keys in system_config:
--   tier1_price_cents   (integer cents, e.g., 1000 = $10.00)
--   tier2_price_cents   (integer cents, e.g., 5000 = $50.00)
-- Values are stored as integer cents consistent with all payment tables.
-- UI layers convert cents to USD for display.
-- Like all config, pricing is changed by inserting a new row with a new
-- effective_start_at. Past rows are immutable.

-- =============================================================================
-- SECTION 12: MEMBER TIER GRANTS
-- =============================================================================
-- Append-only ledger of lifetime membership tier changes only. Each row is a
-- full before/after snapshot: old_* columns capture state before the change;
-- new_* columns capture state after. The view member_tier_current reads the
-- latest row's new_* values as the authoritative current tier. UPDATE and
-- DELETE are blocked by triggers.
--
-- This ledger MUST NOT carry Active Player, event-attendance, vouch, or
-- club-join provenance; those write to active_player_grants instead. The only
-- source FK retained here is related_payment_id (purchase-origin grants).
--
-- change_type values:
--   grant              new lifetime tier awarded (purchase, HoF/BAP grant, legacy claim)
--   revoke             lifetime tier removed by admin (does not run on refund; see APP-006)
--   correct            admin correction of an erroneous prior row
--   governance_set     Tier 3 governance status assigned; new_underlying_tier_status captures
--                      the underlying tier the member returns to when governance ends
--   governance_removed Tier 3 governance status removed; new_tier_status reverts to
--                      old_underlying_tier_status (which must be set on this row)
--
-- Underlying tier (old_/new_underlying_tier_status) is the membership tier a
-- Tier 3 member returns to when governance ends. It is only ever 'tier1' or
-- 'tier2' (Tier 0 → Tier 3 sets underlying to Tier 1; Tier 0 is never an
-- underlying tier).
--
-- reason_code is a namespaced free-text vocabulary (no DB CHECK; extensible
-- without migration). Documented values:
--   purchase.tier1               Tier 1 IFPA Member purchase
--   purchase.tier2               Tier 2 IFPA Organizer Member purchase
--   honor.hof_tier2_grant        Hall of Fame induction grants Tier 2
--   honor.bap_tier2_grant        Big Add Posse induction grants Tier 2
--   governance.tier3_set         Tier 3 governance assigned
--   governance.tier3_removed     Tier 3 governance removed (reverts to underlying tier)
--   admin.role_grant_tier2       Admin role granted; the role's Tier 2 invariant applied
--   admin.override               Admin manual change (correction, exceptional remediation)
--   admin.correction             Admin correction of a prior data error
--   legacy.claim_tier_grant      Legacy migration claim resolved to a tier assignment
--   legacy.claim_board_grant     Legacy migration claim by a director on the current
--                                board roster at cutover: Tier 3 governance assigned
--   legacy.auto_link_reported_incorrect
--                                The member reported a legacy claim's link as wrong:
--                                the tier and board standing it conferred are reverted
--
-- UPDATE and DELETE are blocked by triggers.

CREATE TABLE member_tier_grants (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  member_id       TEXT NOT NULL REFERENCES members(id),
  actor_member_id TEXT REFERENCES members(id),

  change_type TEXT NOT NULL
    CHECK (change_type IN ('grant','revoke','correct','governance_set','governance_removed')),

  old_tier_status TEXT
    CHECK (old_tier_status IS NULL OR old_tier_status IN ('tier0','tier1','tier2','tier3')),
  new_tier_status TEXT NOT NULL
    CHECK (new_tier_status IN ('tier0','tier1','tier2','tier3')),

  -- Underlying tier is the lifetime tier a Tier 3 governance member returns to
  -- when governance ends. Restricted to 'tier1' or 'tier2' (never tier0/tier3).
  old_underlying_tier_status TEXT
    CHECK (old_underlying_tier_status IS NULL OR old_underlying_tier_status IN ('tier1','tier2')),
  new_underlying_tier_status TEXT
    CHECK (new_underlying_tier_status IS NULL OR new_underlying_tier_status IN ('tier1','tier2')),

  reason_code TEXT NOT NULL,
  reason_text TEXT,

  related_payment_id TEXT REFERENCES payments(id),

  -- governance_set rows must capture the underlying tier so a later
  -- governance_removed row can revert correctly.
  CHECK (
    change_type <> 'governance_set'
    OR new_underlying_tier_status IS NOT NULL
  ),
  -- governance_removed rows must reference the underlying tier being
  -- reverted to.
  CHECK (
    change_type <> 'governance_removed'
    OR old_underlying_tier_status IS NOT NULL
  )
);

CREATE TRIGGER trg_tier_grants_no_update
BEFORE UPDATE ON member_tier_grants
BEGIN
  SELECT RAISE(ABORT,
    'member_tier_grants is append-only: UPDATE not permitted');
END;

CREATE TRIGGER trg_tier_grants_no_delete
BEFORE DELETE ON member_tier_grants
BEGIN
  SELECT RAISE(ABORT,
    'member_tier_grants is append-only: DELETE not permitted');
END;

CREATE INDEX idx_tier_grants_member_type
  ON member_tier_grants(member_id, change_type);
CREATE INDEX idx_tier_grants_payment
  ON member_tier_grants(related_payment_id)
  WHERE related_payment_id IS NOT NULL;
-- Performance: supports the latest_ledger NOT EXISTS correlated subquery in
-- member_tier_current (latest row per member lookup).
CREATE INDEX idx_tier_grants_member_created_id
  ON member_tier_grants(member_id, created_at, id);
CREATE INDEX idx_tier_grants_created
  ON member_tier_grants(created_at);

-- =============================================================================
-- SECTION 12B: ACTIVE PLAYER GRANTS
-- =============================================================================
-- Append-only ledger of Active Player lifecycle changes for Tier 0 members.
-- Active Player is a temporary status that gives a Tier 0 member Tier 1
-- benefits while current. It does not change membership tier. Each row is a
-- full before/after snapshot of Active Player expiry. UPDATE and DELETE are
-- blocked by triggers.
--
-- change_type values:
--   grant     new Active Player period from event attendance, vouch, or one-time club-join
--   extend    Active Player extended by a later qualifying source (no-shorten rule applies)
--   expire    daily expiry job marks Active Player as expired (system-driven)
--   end       Active Player ended because the member became Tier 1, Tier 2, or Tier 3
--   correct   admin correction of an Active Player row
--
-- Source linkage (all nullable) records provenance. At most one of
-- related_registration_id, related_club_affiliation_id, related_vouch_id may
-- be non-NULL on any given row (the others are NULL). related_event_id may
-- accompany related_registration_id for convenience/reporting; rely on
-- related_registration_id as the primary attendance provenance.
--
-- reason_code is a namespaced free-text vocabulary. Documented values:
--   official_event_attendance                Marked-attended at an officially registered event
--   tier2_vouch_active_player                Tier 2 or Tier 3 member vouch
--   club_join_one_time_active_player_grant   First-club-join one-time grant for never-AP Tier 0
--   active_player_expired                    SYS_Check_Active_Player_Expiry expiry write
--   membership_upgrade_ended_active_player   Buyer reached Tier 1 or Tier 2; AP ends
--   tier3_grant_ended_active_player          Tier 0 AP became Tier 3; AP ends
--   admin.override                           Admin manual grant or change
--   admin.correction                         Admin correction of a prior data error
--
-- Idempotency guards:
--   ux_active_player_grants_registration_once  one official_event_attendance grant per registration
--   ux_active_player_grants_vouch_once         one grant per vouch action
--   ux_active_player_club_join_once            one club-join grant per member (lifetime)

CREATE TABLE active_player_grants (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  member_id       TEXT NOT NULL REFERENCES members(id),
  actor_member_id TEXT REFERENCES members(id),

  change_type TEXT NOT NULL
    CHECK (change_type IN ('grant','extend','expire','end','correct')),

  old_active_player_expires_at TEXT,
  new_active_player_expires_at TEXT,

  reason_code TEXT NOT NULL,
  reason_text TEXT,

  related_event_id            TEXT REFERENCES events(id),
  related_registration_id     TEXT REFERENCES registrations(id),
  related_club_id             TEXT REFERENCES clubs(id),
  related_club_affiliation_id TEXT REFERENCES member_club_affiliations(id),
  related_vouch_id            TEXT REFERENCES active_player_vouches(id),

  -- At most one of registration / club-affiliation / vouch may be non-NULL
  -- (structural provenance guard; app is primary validator of pathway consistency).
  CHECK (
    (CASE WHEN related_registration_id     IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN related_club_affiliation_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN related_vouch_id            IS NOT NULL THEN 1 ELSE 0 END)
    <= 1
  )
);

CREATE TRIGGER trg_active_player_grants_no_update
BEFORE UPDATE ON active_player_grants
BEGIN
  SELECT RAISE(ABORT,
    'active_player_grants is append-only: UPDATE not permitted');
END;

CREATE TRIGGER trg_active_player_grants_no_delete
BEFORE DELETE ON active_player_grants
BEGIN
  SELECT RAISE(ABORT,
    'active_player_grants is append-only: DELETE not permitted');
END;

CREATE INDEX idx_active_player_grants_member_created
  ON active_player_grants(member_id, created_at, id);
CREATE INDEX idx_active_player_grants_registration
  ON active_player_grants(related_registration_id)
  WHERE related_registration_id IS NOT NULL;
CREATE INDEX idx_active_player_grants_vouch
  ON active_player_grants(related_vouch_id)
  WHERE related_vouch_id IS NOT NULL;
CREATE INDEX idx_active_player_grants_club_affiliation
  ON active_player_grants(related_club_affiliation_id)
  WHERE related_club_affiliation_id IS NOT NULL;

-- Idempotency: one official_event_attendance grant per registration.
CREATE UNIQUE INDEX ux_active_player_grants_registration_once
  ON active_player_grants(related_registration_id)
  WHERE related_registration_id IS NOT NULL
    AND reason_code = 'official_event_attendance';

-- Idempotency: one grant row per vouch action.
CREATE UNIQUE INDEX ux_active_player_grants_vouch_once
  ON active_player_grants(related_vouch_id)
  WHERE related_vouch_id IS NOT NULL;

-- Idempotency: one lifetime club-join grant per member. The service must
-- additionally verify the member has never previously been an Active Player
-- (no prior grant rows of any kind), since the rule is "never previously
-- Active Player," not just "never used the club grant."
CREATE UNIQUE INDEX ux_active_player_club_join_once
  ON active_player_grants(member_id)
  WHERE reason_code = 'club_join_one_time_active_player_grant';

-- ---------------------------------------------------------------------------
-- active_player_reminder_sent: per-member, per-expiry, per-offset dedup table
-- for the SYS_Check_Active_Player_Expiry daily worker. One row written each
-- time the worker enqueues a reminder email; a repeat run within the same
-- offset window is a no-op. expires_at is the AP grant's
-- new_active_player_expires_at at send time, so a renewal (fresh grant row
-- with a later expires_at) generates a fresh reminder cycle automatically:
-- the (member_id, expires_at, offset_label) key has not been used yet.
-- offset_label values: 'days_1' / 'days_2' for the configured pre-expiry
-- offsets in system_config; 'day_of' for the built-in T+0 reminder.
-- ---------------------------------------------------------------------------
CREATE TABLE active_player_reminder_sent (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE NO ACTION,
  expires_at   TEXT NOT NULL,
  offset_label TEXT NOT NULL
    CHECK (offset_label IN ('days_1','days_2','day_of')),
  sent_at      TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_active_player_reminder_sent
  ON active_player_reminder_sent(member_id, expires_at, offset_label);

CREATE INDEX idx_active_player_reminder_sent_member
  ON active_player_reminder_sent(member_id);

-- Append-only enforcement. The table is a dedup ledger (one row per
-- enqueued reminder, keyed by (member_id, expires_at, offset_label)); any
-- UPDATE or DELETE silently breaks dedup and risks double-sending the
-- member a reminder. Triggers match the pattern at lines 214-227 for
-- active_player_vouches.
CREATE TRIGGER trg_active_player_reminder_sent_no_update
BEFORE UPDATE ON active_player_reminder_sent
BEGIN
  SELECT RAISE(ABORT, 'active_player_reminder_sent rows are immutable (append-only dedup ledger)');
END;

CREATE TRIGGER trg_active_player_reminder_sent_no_delete
BEFORE DELETE ON active_player_reminder_sent
BEGIN
  SELECT RAISE(ABORT, 'active_player_reminder_sent rows are immutable (append-only dedup ledger)');
END;

-- =============================================================================
-- SECTION 13: MEMBER TIER CURRENT VIEW
-- =============================================================================
-- Computed view: derives the current lifetime membership tier for every member
-- from the latest member_tier_grants snapshot row. Membership tiers do not
-- expire; there is no in-view expiry logic and no purchase overlay. Active
-- Player status is a separate concept tracked by member_active_player_current.
-- This is the authoritative read model for membership tier data.
--
-- Output columns:
--   member_id
--   tier_status              one of 'tier0', 'tier1', 'tier2', 'tier3'
--   underlying_tier_status   for Tier 3 governance members, the membership tier
--                            they revert to when governance ends. NULL otherwise.
--
-- Members with no ledger entry default to 'tier0' with NULL underlying tier.

CREATE VIEW member_tier_current AS
WITH latest_ledger AS (
  -- Most recent ledger row per member (latest created_at; id breaks ties).
  SELECT g.*
  FROM member_tier_grants g
  WHERE NOT EXISTS (
    SELECT 1
    FROM member_tier_grants g2
    WHERE g2.member_id = g.member_id
      AND (
        g2.created_at > g.created_at
        OR (g2.created_at = g.created_at AND g2.id > g.id)
      )
  )
)
SELECT
  m.id AS member_id,
  COALESCE(l.new_tier_status, 'tier0') AS tier_status,
  l.new_underlying_tier_status         AS underlying_tier_status
FROM members m
LEFT JOIN latest_ledger l ON l.member_id = m.id;

-- =============================================================================
-- SECTION 13B: MEMBER ACTIVE PLAYER CURRENT VIEW
-- =============================================================================
-- Computed view: derives the current Active Player state for every member from
-- the latest active_player_grants snapshot row plus the member's current
-- membership tier. Active Player applies only to Tier 0 members; for Tier 1+
-- members this view returns is_active_player = 0 even if old AP ledger rows
-- exist (a downgrade back to Tier 0 would resurrect AP from the ledger only if
-- the prior expiry is still in the future).
--
-- Output columns:
--   member_id
--   is_active_player                  1 iff tier_status = 'tier0' AND
--                                     latest AP expiry is in the future
--   active_player_expires_at          latest AP expiry for Tier 0 members; NULL
--                                     for Tier 1+
--   active_player_last_expires_at     the date a Tier 0 member's standing runs
--                                     to, or ran to if it has lapsed; NULL for
--                                     a member who never held it, whose standing
--                                     was ended rather than lapsing, or who is
--                                     Tier 1+
--   latest_active_player_reason_code  reason_code from the latest AP ledger row
--                                     (informational; useful for display)

CREATE VIEW member_active_player_current AS
WITH latest_ap AS (
  -- Most recent AP ledger row per member (latest created_at; id breaks ties).
  SELECT g.*
  FROM active_player_grants g
  WHERE NOT EXISTS (
    SELECT 1
    FROM active_player_grants g2
    WHERE g2.member_id = g.member_id
      AND (
        g2.created_at > g.created_at
        OR (g2.created_at = g.created_at AND g2.id > g.id)
      )
  )
)
SELECT
  m.id AS member_id,
  CASE
    WHEN mt.tier_status = 'tier0'
     AND l.new_active_player_expires_at IS NOT NULL
     AND l.new_active_player_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    THEN 1
    ELSE 0
  END AS is_active_player,
  CASE
    WHEN mt.tier_status = 'tier0' THEN l.new_active_player_expires_at
    ELSE NULL
  END AS active_player_expires_at,
  -- The date the member's Active Player standing runs to, or ran to once it has
  -- lapsed. A grant or extension carries it as the NEW expiry. The daily expiry
  -- job clears the new expiry and moves the date the standing ran out into the
  -- OLD one, so reading only the new column would make a processed lapse
  -- indistinguishable from a member who was never an Active Player, which is
  -- exactly the member the expired badge and the lapsed dashboard item exist for.
  --
  -- The fallback is confined to that one row type. An 'end' row, written when a
  -- member reaches Tier 1, Tier 2 or Tier 3, also clears the new expiry, but the
  -- date it moves into the old column is the one the period WOULD have run to,
  -- which is still in the future. A member who later returns to Tier 0 did not
  -- lapse, and coalescing here would tell them their standing ran out on a day
  -- that has not happened yet. They read as a member with no standing, which is
  -- what they are.
  CASE
    WHEN mt.tier_status <> 'tier0'                  THEN NULL
    WHEN l.new_active_player_expires_at IS NOT NULL THEN l.new_active_player_expires_at
    WHEN l.change_type = 'expire'                   THEN l.old_active_player_expires_at
    ELSE NULL
  END AS active_player_last_expires_at,
  l.reason_code AS latest_active_player_reason_code
FROM members m
JOIN member_tier_current mt ON mt.member_id = m.id
LEFT JOIN latest_ap l        ON l.member_id  = m.id;

-- =============================================================================
-- SECTION 13C: MEMBER MEMBERSHIP STATUS CURRENT VIEW
-- =============================================================================
-- Combined authorization/read model. Single source of truth for the two
-- application gates the platform cares about:
--
--   has_tier1_benefits        feature-gate shorthand for "Tier 1 IFPA Member or
--                             above, OR Tier 0 with current Active Player."
--   is_official_roster_member governance/reporting set: "Tier 1, Tier 2, Tier 3,
--                             or Tier 0 with current Active Player."
--
-- Under current IFPA rules these two predicates are byte-identical. They are
-- retained as separate columns because user stories distinguish the two
-- concepts ("Tier 1 benefits" is the feature-gate label; "Official IFPA Roster"
-- is the governance/reporting label) and they may diverge under a future rule.
-- Do NOT collapse them into one column.
--
-- Row set: an attribute projection over every row in members, soft-deleted and
-- erased accounts included. Each consumer means a different member set: an
-- operational list reads members_active, a published identity reads
-- members_of_record, search reads members_searchable. The caller joins from the
-- surface its own purpose names, which is where the row set is chosen.

CREATE VIEW member_membership_status_current AS
SELECT
  m.id                       AS member_id,
  mt.tier_status             AS tier_status,
  mt.underlying_tier_status  AS underlying_tier_status,
  ap.is_active_player        AS is_active_player,
  ap.active_player_expires_at AS active_player_expires_at,
  CASE
    WHEN mt.tier_status IN ('tier1','tier2','tier3') THEN 1
    WHEN mt.tier_status = 'tier0' AND ap.is_active_player = 1 THEN 1
    ELSE 0
  END AS has_tier1_benefits,
  CASE
    WHEN mt.tier_status IN ('tier1','tier2','tier3') THEN 1
    WHEN mt.tier_status = 'tier0' AND ap.is_active_player = 1 THEN 1
    ELSE 0
  END AS is_official_roster_member
FROM members m
JOIN member_tier_current mt          ON mt.member_id = m.id
LEFT JOIN member_active_player_current ap ON ap.member_id = m.id;

-- =============================================================================
-- SECTION 13D: OFFICIAL IFPA ROSTER CURRENT VIEW
-- =============================================================================
-- Operational roster surface for A_View_Official_Roster_Reports. Includes:
--   - Tier 1, Tier 2, Tier 3 members
--   - Tier 0 members with current Active Player status
-- Excludes:
--   - Soft-deleted members and prospective members (via members_onboarded)
--   - Deceased members (operational roster; HoF/BAP memorial visibility is
--     handled separately at the profile layer)
--   - Tier 0 members without current Active Player status
--
-- This view is not public. Service-layer access is restricted to admin and
-- admin-provisioned Tier 2/Tier 3 organizers only; all access and exports must be
-- audit-logged via audit_entries.

CREATE VIEW official_ifpa_roster_current AS
SELECT
  m.id                        AS member_id,
  m.display_name              AS display_name,
  m.city                      AS city,
  m.region                    AS region,
  m.country                   AS country,
  s.tier_status               AS tier_status,
  s.underlying_tier_status    AS underlying_tier_status,
  s.is_active_player          AS is_active_player,
  s.active_player_expires_at  AS active_player_expires_at,
  m.is_hof                    AS is_hof,
  m.is_bap                    AS is_bap,
  m.is_board                  AS is_board
FROM members_onboarded m
JOIN member_membership_status_current s ON s.member_id = m.id
WHERE s.is_official_roster_member = 1
  AND m.is_deceased = 0;

-- =============================================================================
-- SECTION 14: MEMBERS & AUTHENTICATION
-- =============================================================================
-- Core member record: identity, credentials, profile, privacy controls, tier
-- cache, governance/honor flags, and GDPR PII-purge support.
--
-- password_version: session/JWT invalidation counter. INCREMENT on every
--   password reset or change. All JWTs embedding an older value are invalid.
--   NOT the same as password_hash_version (algorithm tracking only).
-- password_hash_version: hash algorithm/format version. INCREMENT only when
--   the hashing algorithm changes. MUST NOT be used for session invalidation.
-- stripe_customer_id: member-level canonical Stripe Customer identity. Set when
--   a recurring donation is first created. payments.stripe_customer_id is
--   a per-payment snapshot and is not the canonical customer ID.
--
-- login_email, login_email_normalized, password_hash, password_changed_at are
-- nullable to support GDPR/PII purge. A CHECK enforces they are non-NULL for
-- all un-purged members and NULL once personal_data_purged_at is set.
--
-- avatar_media_id: ON DELETE SET NULL ensures that deleting a media item
-- automatically detaches it as the member's avatar without requiring a trigger.

-- Member account: credentials, profile, privacy settings, governance
-- flags (is_admin, is_board, is_hof, is_bap, is_deceased), and GDPR lifecycle.
-- Soft-delete (deleted_at); PII purge nullifies credential and contact fields.
CREATE TABLE members (
  id         TEXT PRIMARY KEY,
  -- Required: every member has a profile URL from registration on, and a PII
  -- purge rewrites it to a placeholder rather than clearing it, so a page can
  -- always link a member it may name.
  slug       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  deleted_by TEXT,

  login_email            TEXT,
  login_email_normalized TEXT,
  email_verified_at      TEXT,
  email_status           TEXT NOT NULL DEFAULT 'ok'
    CHECK (email_status IN ('ok','bounced','complained','suppressed')),

  password_hash         TEXT,
  password_hash_version INTEGER NOT NULL DEFAULT 1,
  password_version      INTEGER NOT NULL DEFAULT 1,
  password_changed_at   TEXT,
  last_login_at         TEXT,

  -- The legal name as two recorded parts rather than one string a reader has to
  -- guess at. The family name is the private matching anchor every claim path
  -- gates on, and deriving it by taking the last word is wrong for a member with
  -- two surnames, a name particle, or a family name written first, so it is
  -- stored rather than inferred.
  --
  -- The family name is required at registration and the given names are
  -- optional; a single-word legal name is recorded as the family name. A legal name that is a single word is common in Indonesia
  -- and parts of southern India and is not an edge case; requiring both parts
  -- would refuse those members outright. There is deliberately no CHECK
  -- enforcing the pair, because the PII purge clears both columns and a
  -- table-level rule would then reject a purged row.
  family_name             TEXT,
  given_names             TEXT,
  -- The two parts assembled, given names first. Kept because the whole-name
  -- matcher and the curated name-variant tables are keyed on whole names, and
  -- because the legacy and historical records this is matched against carry a
  -- single name string and always will.
  real_name               TEXT NOT NULL,
  display_name            TEXT NOT NULL,
  display_name_normalized TEXT NOT NULL,
  bio                     TEXT NOT NULL DEFAULT '',
  city                    TEXT,
  region                  TEXT,
  country                 TEXT,
  gender                  TEXT CHECK (gender IN ('male', 'female', 'undisclosed')),
  phone                   TEXT,
  whatsapp                TEXT,

  email_visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (email_visibility IN ('private','members')),
  phone_visible    INTEGER NOT NULL DEFAULT 0 CHECK (phone_visible IN (0,1)),
  whatsapp_visible INTEGER NOT NULL DEFAULT 0 CHECK (whatsapp_visible IN (0,1)),
  searchable INTEGER NOT NULL DEFAULT 1 CHECK (searchable IN (0,1)),

  -- ON DELETE SET NULL: see section header comment.
  avatar_media_id TEXT REFERENCES media_items(id) ON DELETE SET NULL,

  is_admin    INTEGER NOT NULL DEFAULT 0 CHECK (is_admin    IN (0,1)),
  -- Single unauthenticatable system member (Footbag Hacky). Single-row enforced
  -- by partial UNIQUE index below; alive-without-credentials enforced by the
  -- third branch on the credential CHECK.
  is_system   INTEGER NOT NULL DEFAULT 0 CHECK (is_system   IN (0,1)),
  is_board    INTEGER NOT NULL DEFAULT 0 CHECK (is_board    IN (0,1)),
  is_hof      INTEGER NOT NULL DEFAULT 0 CHECK (is_hof      IN (0,1)),
  -- Most recent Hall of Fame nomination year (nullable; application-managed).
  hof_last_nominated_year INTEGER,
  -- Hall of Fame induction year (nullable; set when is_hof becomes 1).
  -- Named `hof_inducted_year` here (past participle: the member was inducted) and
  -- `hof_induction_year` on `historical_persons` (noun form: the archival HP's
  -- induction-year attribute). The merge in db.ts copies HP.hof_induction_year
  -- onto members.hof_inducted_year at claim time. Intentional naming asymmetry.
  hof_inducted_year       INTEGER,
  is_bap      INTEGER NOT NULL DEFAULT 0 CHECK (is_bap      IN (0,1)),
  -- Big Add Posse induction year (nullable; set when is_bap becomes 1), the
  -- counterpart to hof_inducted_year above and named the same way. Without it
  -- the year of a Big Add Posse induction has nowhere to live for a member with
  -- no linked historical record, which is every member inducted from now on.
  bap_inducted_year       INTEGER,
  is_deceased INTEGER NOT NULL DEFAULT 0 CHECK (is_deceased IN (0,1)),
  -- When the marking was made. No companion note column: the administrator's
  -- reasoning would be free text about a named dead person, sitting where
  -- neither erasure path reaches it and read back by nothing, so the marking
  -- collects none and its audit row carries the structured consequences.
  deceased_at   TEXT,

  -- A protective restriction: set, the account holds no session and cannot
  -- sign in, while its membership, tier and public content stand untouched
  -- until the IFPA board decides under the bylaws' discipline article.
  -- restricted_by is the administrator who restricted it or recorded the
  -- board's suspension. restricted_until is set only by a board suspension, the day
  -- the restriction lifts by itself; an administrator's restriction has none.
  restricted_at      TEXT,
  restricted_by      TEXT REFERENCES members(id),
  restriction_reason TEXT,
  restricted_until   TEXT,

  stripe_customer_id TEXT,

  deletion_requested_at     TEXT,
  deletion_grace_expires_at TEXT,
  personal_data_purged_at   TEXT,

  first_competition_year INTEGER,
  show_competitive_results INTEGER NOT NULL DEFAULT 1 CHECK (show_competitive_results IN (0,1)),
  -- Defaults on, matching its sibling above: the stories say entering a first
  -- competition year is what makes "Competing since" appear, and clearing the
  -- year is how a member hides it. Defaulting off meant a member who entered
  -- the year, including one the onboarding wizard pre-filled from a claimed
  -- historical record, saw nothing until they found a toggle no story mentions.
  show_first_competition_year INTEGER NOT NULL DEFAULT 1 CHECK (show_first_competition_year IN (0,1)),
  show_gender INTEGER NOT NULL DEFAULT 0 CHECK (show_gender IN (0,1)),

  legacy_member_id TEXT REFERENCES legacy_members(legacy_member_id) ON DELETE NO ACTION,
  legacy_user_id   TEXT,
  legacy_email     TEXT,
  ifpa_join_date   TEXT,
  birth_date       TEXT,
  street_address   TEXT,
  postal_code      TEXT,
  legacy_is_admin  INTEGER NOT NULL DEFAULT 0 CHECK (legacy_is_admin IN (0,1)),

  -- Direct FK to the archival historical-person identity this member claims.
  -- NULL = no HP claim. Written at claim time (legacy-account claim that resolves
  -- to a matching HP, or direct HP claim for a competitor with no legacy account).
  -- Partial UNIQUE index below enforces at most one member per HP.
  historical_person_id TEXT REFERENCES historical_persons(person_id) ON DELETE NO ACTION,

  -- When the member ticked the registration box agreeing to uphold the IFPA
  -- Bylaws. NULL only on accounts that never register: personas and the
  -- platform's own account.
  bylaws_agreed_at TEXT,

  -- No restriction detail without a restriction.
  CHECK (restricted_at IS NOT NULL
         OR (restricted_by IS NULL AND restriction_reason IS NULL
             AND restricted_until IS NULL)),

  -- Three-branch credential-state invariant:
  -- (1) live non-system account: is_system=0, all credentials present, not purged
  -- (2) purged non-system row: is_system=0, all credentials NULL, personal_data_purged_at set
  -- (3) system-member account: is_system=1, all credentials NULL, not purged
  -- The is_system gate on branches 1 and 2 ensures a system row can only
  -- match branch 3 (no live-shape or purged-shape system rows).
  -- Pre-credential placeholder rows live in legacy_members, not members.
  CHECK (
    (
      is_system = 0
      AND personal_data_purged_at IS NULL
      AND login_email            IS NOT NULL
      AND login_email_normalized IS NOT NULL
      AND password_hash          IS NOT NULL
      AND password_changed_at    IS NOT NULL
    )
    OR
    (
      is_system = 0
      AND personal_data_purged_at IS NOT NULL
      AND login_email            IS NULL
      AND login_email_normalized IS NULL
      AND password_hash          IS NULL
      AND password_changed_at    IS NULL
    )
    OR
    (
      is_system = 1
      AND personal_data_purged_at IS NULL
      AND login_email            IS NULL
      AND login_email_normalized IS NULL
      AND password_hash          IS NULL
      AND password_changed_at    IS NULL
    )
  )
);

CREATE UNIQUE INDEX ux_members_system
  ON members(is_system)
  WHERE is_system = 1;
CREATE UNIQUE INDEX ux_members_stripe_customer
  ON members(stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;
CREATE UNIQUE INDEX ux_members_email
  ON members(login_email_normalized)
  WHERE personal_data_purged_at IS NULL
    AND login_email_normalized IS NOT NULL;
CREATE INDEX idx_members_display_name ON members(display_name_normalized);
CREATE UNIQUE INDEX ux_members_slug
  ON members(slug)
  WHERE slug IS NOT NULL;
CREATE UNIQUE INDEX ux_members_legacy_id
  ON members(legacy_member_id)
  WHERE legacy_member_id IS NOT NULL;
-- Provisional unique indexes for legacy migration fields; validated at test load.
-- Replace with non-unique indexes + ambiguity handling if uniqueness fails validation.
CREATE UNIQUE INDEX ux_members_legacy_email
  ON members(legacy_email)
  WHERE legacy_email IS NOT NULL;
CREATE UNIQUE INDEX ux_members_legacy_user_id
  ON members(legacy_user_id)
  WHERE legacy_user_id IS NOT NULL;
-- At most one member per historical person (partial: only enforces when set).
-- Excludes soft-deleted and purged rows so a previously-claiming-then-purged member
-- does not block a future claim of the same HP.
CREATE UNIQUE INDEX ux_members_historical_person_id
  ON members(historical_person_id)
  WHERE historical_person_id IS NOT NULL
    AND deleted_at IS NULL
    AND personal_data_purged_at IS NULL;

-- Non-unique lookup index for JOIN predicates of the form
-- `members.historical_person_id = <hp>.person_id AND members.deleted_at IS NULL`.
-- The unique index above can't serve this predicate because its partial
-- condition also requires personal_data_purged_at IS NULL, which JOIN
-- predicates don't include.
CREATE INDEX idx_members_historical_person_id
  ON members(historical_person_id)
  WHERE historical_person_id IS NOT NULL;
CREATE INDEX idx_members_restricted_until
  ON members(restricted_until)
  WHERE restricted_until IS NOT NULL;

-- A decision of the IFPA board, or a committee or person it authorizes, under
-- the bylaws' discipline article, as an administrator recorded it. The platform
-- records the decision and does not run the notice or the hearing. A wrong
-- entry is answered by a later decision, so rows are never updated; they are
-- deleted only by the retention job, a year after the member's personal data
-- is purged, which is the bylaws' window for challenging a decision.
CREATE TABLE membership_discipline_decisions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  member_id     TEXT NOT NULL REFERENCES members(id),
  decided_by    TEXT NOT NULL,
  outcome       TEXT NOT NULL
    CHECK (outcome IN ('suspended','expelled','other_sanction','no_action')),
  notice_date   TEXT NOT NULL,
  hearing_date  TEXT NOT NULL,
  decision_date TEXT NOT NULL,
  suspended_until TEXT,
  reason        TEXT NOT NULL,
  -- The reasons the board's notice gave the member, pasted from the notice.
  notice_reasons  TEXT NOT NULL,
  -- The member's reply as they sent it; NULL when none arrived by the date of
  -- the opportunity to be heard.
  member_response TEXT,

  CHECK ((outcome = 'suspended') = (suspended_until IS NOT NULL))
);

CREATE TRIGGER trg_membership_discipline_decisions_no_update
BEFORE UPDATE ON membership_discipline_decisions
BEGIN
  SELECT RAISE(ABORT,
    'membership_discipline_decisions is append-only: UPDATE not permitted');
END;

CREATE INDEX idx_membership_discipline_decisions_member
  ON membership_discipline_decisions(member_id, decision_date);

-- The keyed hash of each expelled member's login address. Registration refuses
-- an address whose hash is here. The address itself is never stored, and the
-- hash outlives the decision row, because an expulsion does not end.
CREATE TABLE barred_email_hashes (
  email_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);

CREATE TRIGGER trg_barred_email_hashes_no_update
BEFORE UPDATE ON barred_email_hashes
BEGIN
  SELECT RAISE(ABORT,
    'barred_email_hashes is append-only: UPDATE not permitted');
END;

-- members_active: active rows (excludes soft-deleted accounts)
CREATE VIEW members_active AS
  SELECT * FROM members WHERE deleted_at IS NULL;

-- members_onboarded: the live accounts that are members. Membership is an
-- authorization level: an account is pending from email verification until
-- every onboarding task completes, and a prospective member is not yet a
-- member, so no surface that lists, counts, links, finds or mails other people
-- may reach one. Every such read selects from here (or from a view built on
-- it); only the person's own account, session, wizard and claim flows read
-- members_active. Mirrors the service-layer isOnboardingComplete predicate (all
-- three catalog tasks completed). The system member owns the curated content
-- and is a member without ever onboarding, so it is included on is_system.
CREATE VIEW members_onboarded AS
  SELECT * FROM members_active
  WHERE members_active.is_system = 1
     OR (SELECT COUNT(*) FROM member_onboarding_tasks t
          WHERE t.member_id = members_active.id AND t.state = 'completed') = 3;

-- members_all: all rows including soft-deleted; use for admin queries
CREATE VIEW members_all AS
  SELECT * FROM members;

-- members_of_record: the rows whose record still stands, which is what every
-- surface that publishes or defends a member's identity should read. A record
-- stands unless the account was deleted or fully erased; a Hall of Fame or Big
-- Add Posse member's record always stands, because the honor is for life and
-- the honoree goes on being visible as a historical person no matter what
-- happens to their account.
--
-- The test is the erasure ledger, not personal_data_purged_at. Both erasure
-- shapes set that column, because the members credential CHECK requires it
-- whenever credentials are NULL, so it says "the personal data is gone" and
-- never "this record is gone". Reading it as the latter is what used to hide a
-- deceased member's preserved record and an erased honoree's permanent one.
CREATE VIEW members_of_record AS
  SELECT * FROM members
   WHERE is_hof = 1
      OR is_bap = 1
      OR (deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM erasure_log el
                           WHERE el.entity_type = 'member'
                             AND el.entity_id = members.id
                             AND el.erasure_kind = 'account_pii_purge'));

-- members_searchable: the ONLY view that should be queried by the member search
-- endpoint. Built on members_onboarded, so soft-deleted accounts and pending
-- registrants never appear, then filters four more conditions that must exclude
-- a member from search: deceased, opted-out (searchable=0), PII-purged, and
-- unverified (email_verified_at IS NULL), which keeps out registrants who never
-- verified their address. The system member has no address by design, since no
-- one signs in as it, and is searchable like any other member, so it passes the
-- verified-address condition on is_system. Do not add extra WHERE clauses on top
-- of members or the bare table.
CREATE VIEW members_searchable AS
  SELECT * FROM members_onboarded
  WHERE is_deceased = 0
    AND searchable = 1
    AND personal_data_purged_at IS NULL
    AND (email_verified_at IS NOT NULL OR is_system = 1);

-- =============================================================================
-- SECTION 15: MEMBER LINKS
-- =============================================================================

-- External profile URLs for a member (e.g., personal website, social media).
-- Maximum 3 per member (application-enforced; see APP-008). URLs are validated
-- by the application before insertion.
CREATE TABLE member_links (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  member_id    TEXT NOT NULL REFERENCES members(id),
  label        TEXT NOT NULL,
  url          TEXT NOT NULL,
  validated_at TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_member_links_member ON member_links(member_id);

-- =============================================================================
-- SECTION 16: REGISTRATIONS & EVENT RESULTS
-- =============================================================================

-- Division selections for a competitor registration: which event_disciplines rows
-- (each a category's division) a competitor has entered, and for a doubles entry
-- the member chosen as partner.
-- One row per (registration, event_disciplines row) pair.
CREATE TABLE registration_discipline_selections (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  registration_id      TEXT NOT NULL REFERENCES registrations(id),
  discipline_id        TEXT NOT NULL REFERENCES event_disciplines(id),
  partner_member_id    TEXT REFERENCES members(id),
  -- 1 when the competitor enters a prize-money division as an Amateur: no prize
  -- money, the same placing and ranking points.
  enters_as_amateur INTEGER NOT NULL DEFAULT 0 CHECK (enters_as_amateur IN (0,1)),
  UNIQUE(registration_id, discipline_id)
);

CREATE INDEX idx_reg_sel_registration ON registration_discipline_selections(registration_id);
CREATE INDEX idx_reg_sel_discipline   ON registration_discipline_selections(discipline_id);

-- Metadata record for a results file uploaded to an event by an organizer.
-- Tracks who uploaded, when, and from what file. Individual placement rows
-- are in event_result_entries.
CREATE TABLE event_results_uploads (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  event_id              TEXT NOT NULL REFERENCES events(id),
  uploaded_by_member_id TEXT NOT NULL REFERENCES members(id),
  uploaded_at           TEXT NOT NULL,
  original_filename     TEXT,
  notes                 TEXT
);

CREATE INDEX idx_results_uploads_event ON event_results_uploads(event_id);

-- One row per placement within an event_disciplines row. discipline_id is
-- nullable (NULL = tied to no row / general ranking). Placement is deliberately not
-- unique: IFPA competition rules place tied competitors at the same, lower place
-- and skip the next one, so two rows legitimately share a placement. The upload
-- flow validates that a repeated placement is a declared tie.
CREATE TABLE event_result_entries (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  event_id          TEXT NOT NULL REFERENCES events(id),
  -- NULL = tied to no event_disciplines row (general ranking)
  discipline_id     TEXT REFERENCES event_disciplines(id),
  results_upload_id TEXT REFERENCES event_results_uploads(id),

  placement  INTEGER NOT NULL,
  score_text TEXT
);

CREATE INDEX idx_result_entries_event      ON event_result_entries(event_id);
CREATE INDEX idx_result_entries_discipline ON event_result_entries(discipline_id);

-- Registry of historical competitive players imported from the legacy dataset.
-- Populated by the data pipeline (08_load_mvfp_seed_full_to_sqlite.py).
-- event_count IS NULL indicates a minimal stub record auto-assigned by the pipeline.
CREATE TABLE historical_persons (
  person_id            TEXT PRIMARY KEY,
  person_name          TEXT NOT NULL,
  aliases              TEXT,
  legacy_member_id     TEXT REFERENCES legacy_members(legacy_member_id) ON DELETE NO ACTION,
  country              TEXT,
  first_year           INTEGER,
  last_year            INTEGER,
  event_count          INTEGER,
  placement_count      INTEGER,
  bap_member           INTEGER NOT NULL DEFAULT 0,
  bap_nickname         TEXT,
  bap_induction_year   INTEGER,
  hof_member         INTEGER NOT NULL DEFAULT 0,
  hof_induction_year INTEGER,
  is_deceased        INTEGER NOT NULL DEFAULT 0 CHECK (is_deceased IN (0,1)),
  freestyle_sequences      INTEGER,
  freestyle_max_add        REAL,
  freestyle_unique_tricks  INTEGER,
  freestyle_diversity_ratio REAL,
  signature_trick_1    TEXT,
  signature_trick_2    TEXT,
  signature_trick_3    TEXT,
  notes                TEXT,
  source               TEXT,
  source_scope         TEXT
);

CREATE UNIQUE INDEX ux_historical_persons_legacy_member_id
  ON historical_persons(legacy_member_id)
  WHERE legacy_member_id IS NOT NULL;

-- Participants (members or named non-members) for a single result entry.
-- Supports singles (1 row) and team formats (2 rows). member_id is nullable
-- for non-platform participants; display_name is always required.
-- historical_person_id links to the legacy player registry when known.
CREATE TABLE event_result_entry_participants (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  result_entry_id      TEXT NOT NULL REFERENCES event_result_entries(id),
  participant_order    INTEGER NOT NULL,
  member_id            TEXT REFERENCES members(id),
  display_name         TEXT NOT NULL,
  historical_person_id TEXT REFERENCES historical_persons(person_id),
  UNIQUE(result_entry_id, participant_order)
);

CREATE INDEX idx_result_participants_entry  ON event_result_entry_participants(result_entry_id);
CREATE INDEX idx_result_participants_member ON event_result_entry_participants(member_id);
CREATE INDEX idx_result_participants_person ON event_result_entry_participants(historical_person_id);

-- =============================================================================
-- SECTION 17: MEDIA & GALLERIES
-- =============================================================================
-- Photos and video links uploaded by members, organized into galleries.
-- Photo binaries are stored in object storage (S3); the DB stores metadata and
-- S3 keys only. Hard-delete only for both media_items and member_galleries.
--
-- Referential cleanup on delete is handled declaratively:
--   members.avatar_media_id  REFERENCES media_items(id) ON DELETE SET NULL
--
-- Gallery membership is computed at request time by tag-AND match against
-- member_gallery_tags / member_gallery_exclude_tags. Deleting a gallery
-- removes the gallery row and its tag-set rows; member-uploaded media
-- survive the delete and remain reachable via tag-based galleries.
--
-- media_tags and media_flags cascade-delete on media_id.
-- gallery_external_links cascade-deletes on gallery_id.

-- Photo and video media items uploaded by members. Photo fields (s3_key_thumb,
-- s3_key_display) are required for photos; video fields (video_platform, video_id,
-- video_url) are required for videos. Avatars are always photos and are never
-- gallery-assigned (enforced by CHECK constraints).
-- Source registry for curator reference media (DVDs, websites, channels).
-- Provenance attribution for media_items: e.g. tt1, tt_youtube, anz_trikz.
CREATE TABLE media_sources (
  source_id    TEXT PRIMARY KEY,
  source_name  TEXT NOT NULL,
  source_type  TEXT NOT NULL,                   -- 'dvd' | 'website' | 'youtube' | 'vimeo' | 'database' (no CHECK; broad)
  url          TEXT,
  creator      TEXT
);

CREATE TABLE media_items (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  uploader_member_id TEXT NOT NULL REFERENCES members(id),

  media_type TEXT NOT NULL CHECK (media_type IN ('photo','video')),
  is_avatar  INTEGER NOT NULL DEFAULT 0 CHECK (is_avatar IN (0,1)),
  caption    TEXT,
  uploaded_at TEXT NOT NULL,

  -- Photo fields (required when media_type = 'photo')
  s3_key_thumb   TEXT,
  s3_key_display TEXT,
  width_px       INTEGER,
  height_px      INTEGER,

  -- Video fields (required when media_type = 'video')
  -- TikTok and Instagram rows are link-only posts: never embedded.
  video_platform TEXT CHECK (video_platform IN ('youtube','vimeo','tiktok','instagram','s3')),
  video_id       TEXT,
  video_url      TEXT,
  thumbnail_url  TEXT,

  -- Content type of the primary stored/served S3 object: the transcoded video
  -- or the JPEG display rendition. NULL for external URL references
  -- (YouTube/Vimeo) that host no bytes. Open set -- new stored formats extend
  -- the values, so no CHECK constrains it.
  mime_type TEXT,

  moderation_status TEXT NOT NULL DEFAULT 'active'
    CHECK (moderation_status IN ('active','removed_by_admin')),
  moderation_reason TEXT,

  -- Source filename of the uploaded asset. Captured at upload time
  -- (req.file.originalname for member/curator uploads) or set by the
  -- curator seeder from the manifest entry (photo_source / video_source).
  -- Among system-member-owned active rows, this is the stable identifier
  -- used by landing-page services to find a curator slot photo or video
  -- (see ux_media_items_curator_filename).
  source_filename TEXT,

  -- SHA-256 (lowercase hex) of the bytes a member uploaded for a photo, taken
  -- before any processing. With the uploader and source_filename it is the
  -- photo's natural identity: the same upload submitted twice matches it and
  -- reports the first upload, while a different photo under the same filename
  -- does not. NULL on curator rows and on videos, which host no member bytes.
  source_sha256 TEXT,

  -- Curator-reference-media provenance + clip range; populated by the
  -- curator seeder from /curated/{category}/*.meta.json sidecars. NULL on
  -- member-uploaded rows.
  source_id      TEXT REFERENCES media_sources(source_id),
  start_seconds  INTEGER,
  end_seconds    INTEGER,

  -- Optional per-item external URL (e.g. link to original creator page,
  -- source article, related event). User-supplied; validated at the service
  -- boundary (scheme allowlist, length cap, SSRF and SafeBrowsing checks).
  -- validated_at stamps acceptance time so re-validation can be scheduled.
  external_url              TEXT,
  external_url_validated_at TEXT,

  CHECK (media_type <> 'photo'
    OR (s3_key_thumb IS NOT NULL AND s3_key_display IS NOT NULL)),
  CHECK (media_type <> 'video'
    OR (video_platform IS NOT NULL AND video_id IS NOT NULL
        AND (video_url IS NOT NULL OR video_platform = 's3'))),
  -- Avatar integrity: avatars must be photos.
  CHECK (is_avatar = 0 OR media_type = 'photo'),
  -- Clip-range integrity: when both bounds are set, start must precede end;
  -- negative bounds are rejected. NULL bounds are valid (full asset).
  CHECK (start_seconds IS NULL OR start_seconds >= 0),
  CHECK (end_seconds   IS NULL OR end_seconds   >= 0),
  CHECK (start_seconds IS NULL OR end_seconds IS NULL OR start_seconds < end_seconds)
);

-- Named collections of media items owned by a member. Each member may have
-- one default gallery and any number of named galleries. Hard-delete only.
-- Deleting a gallery removes only the gallery row and its own tag-criteria and
-- external-link rows (ON DELETE CASCADE); the media items it displayed survive,
-- because a gallery is a saved tag-query, not a container of media.
CREATE TABLE member_galleries (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  owner_member_id TEXT NOT NULL REFERENCES members(id),
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  is_default      INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),

  -- Item ordering on /media/{gallery_id}. 'upload_desc' (default) preserves
  -- legacy behavior; 'upload_asc' and 'caption_asc' enable ordered series
  -- (e.g. tutorial collections numbered in captions). Editable via the admin
  -- curator gallery UX.
  sort_order      TEXT NOT NULL DEFAULT 'upload_desc'
                  CHECK (sort_order IN ('upload_desc','upload_asc','caption_asc')),

  -- The photo chosen to stand for the gallery on gallery cards and as its
  -- share image. A pointer only: a gallery holds no media, so the choice is
  -- honoured on read only while it is an active, non-avatar photo that still
  -- carries the gallery's hashtags; otherwise the newest such photo stands in.
  -- NULL means use the newest photo. ON DELETE SET NULL so deleting the photo
  -- never blocks on, or deletes, the gallery that pointed at it.
  cover_media_id  TEXT REFERENCES media_items(id) ON DELETE SET NULL,

  -- Hard-delete frees the name immediately, so no partial UNIQUE needed.
  UNIQUE(owner_member_id, name)
);

-- Tag criteria for a named-gallery URL bookmark. The set of tag rows
-- linked to a gallery_id is the AND-criteria for that bookmark: an item
-- matches the bookmark iff it carries every linked tag (per
-- USER_STORIES.md §V_View_Gallery "Gallery built dynamically based on
-- tag matching"). Empty set = bookmark with no criteria; renders empty.
-- Cascade-delete with the parent member_galleries row. tag_id is a
-- foreign key into the existing tags table; the same tags surface that
-- backs media_tags.
CREATE TABLE member_gallery_tags (
  gallery_id TEXT NOT NULL REFERENCES member_galleries(id) ON DELETE CASCADE,
  tag_id     TEXT NOT NULL REFERENCES tags(id),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (gallery_id, tag_id)
);

-- Tags that EXCLUDE an item from the gallery. An item appears iff it
-- carries every tag in member_gallery_tags AND none of the tags in
-- member_gallery_exclude_tags. Use case: "all curated freestyle tricks
-- EXCEPT the dedicated Tricks-of-the-Trade subset, which has its own
-- gallery and would otherwise appear in both."
-- Cascade-deleted with the parent member_galleries row.
CREATE TABLE member_gallery_exclude_tags (
  gallery_id TEXT NOT NULL REFERENCES member_galleries(id) ON DELETE CASCADE,
  tag_id     TEXT NOT NULL REFERENCES tags(id),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (gallery_id, tag_id)
);

-- External URLs associated with a gallery (e.g., links to off-platform albums).
-- Cascade-deleted when the parent gallery is deleted.
CREATE TABLE gallery_external_links (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  -- CASCADE: gallery hard-delete removes all its external links.
  gallery_id TEXT NOT NULL REFERENCES member_galleries(id) ON DELETE CASCADE,
  label      TEXT NOT NULL,
  url        TEXT NOT NULL,
  validated_at TEXT,
  -- Non-NULL when the URL failed verification (a Safe Browsing match) at
  -- data-prep or submit time. Public render skips quarantined rows;
  -- admin UI surfaces them with a warning + remove control. Operator clears
  -- the row by replacing the URL or deleting the link.
  quarantine_reason TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX        idx_media_uploader          ON media_items(uploader_member_id);
CREATE INDEX        idx_media_moderation        ON media_items(moderation_status) WHERE moderation_status = 'active';
CREATE UNIQUE INDEX ux_media_avatar_per_member  ON media_items(uploader_member_id) WHERE is_avatar = 1;
-- Curator slot identity: among an uploader's active rows, the source filename
-- is unique. Landing-page services query system-owned rows by source_filename
-- to find the canonical asset for a slot (e.g. demo loop, headline photo).
-- Member-uploaded rows are also constrained to one active row per filename
-- per uploader, which prevents accidental duplicate uploads.
CREATE UNIQUE INDEX ux_media_items_source_filename_per_uploader
  ON media_items(uploader_member_id, source_filename)
  WHERE source_filename IS NOT NULL
    AND moderation_status = 'active';
-- A media source's video URL identifies one active media item: no two active
-- rows share the same (source_id, video_url) when both are set. The curator seed
-- path upserts by a deterministic (platform, video_url) id, so it never
-- duplicates by construction; this index makes the invariant hold for every
-- other write path too. Member-submitted URL videos leave source_id NULL and are
-- outside the pair, so this never blocks a member submission.
CREATE UNIQUE INDEX ux_media_items_source_video
  ON media_items(source_id, video_url)
  WHERE source_id IS NOT NULL AND video_url IS NOT NULL
    AND moderation_status = 'active';
-- media_items_linkable_video: the read surface for "does this subject have a
-- watchable video". Filters the two conditions that make a video row reachable
-- in a gallery: it is a video, and it is not admin-removed. A curated clip whose
-- video no longer plays is removed from the curated files, not hidden here.
-- Source is deliberately NOT a condition: a member-uploaded clip leaves
-- source_id NULL and is trick media exactly as a curator-published clip is, so a
-- query deciding whether media exists reads this view rather than filtering the
-- bare table, which is how the browse rows and the trick detail page came to
-- disagree. The hashtag-index surfaces are the deliberate exception: they answer
-- the same question from tag usage counts and never read media_items at all.
CREATE VIEW media_items_linkable_video AS
  SELECT * FROM media_items mi
  WHERE mi.media_type = 'video'
    AND mi.moderation_status = 'active';

CREATE UNIQUE INDEX ux_galleries_default_per_member ON member_galleries(owner_member_id) WHERE is_default = 1;
CREATE INDEX        idx_galleries_owner         ON member_galleries(owner_member_id);
CREATE INDEX        idx_gallery_links_gallery   ON gallery_external_links(gallery_id);

-- Lifecycle row for the admin curator video upload path (DD §6.8). The browser
-- PUTs source bytes directly to S3 under a pending/ prefix, then POSTs to
-- /admin/curator/upload/finalize. Finalize verifies both source keys exist and
-- inserts a media_jobs row in 'pending_transcode' state, then HTTP-pushes the
-- row id to the image worker over the internal docker network. The worker
-- claims the row (state -> 'processing'), runs ffmpeg, writes final S3 keys,
-- inserts the corresponding media_items row, deletes the pending sources, and
-- marks the job 'succeeded' (or 'failed' on terminal failure). The worker
-- HTTP-pushes each state transition back to the web container, which fans out
-- to any SSE-connected admin status pages. Every state transition is an HTTP
-- push; the only scan of this table is the expired-lease recovery sweep, run
-- once on worker boot and repeated on a slow reap cycle, which resets rows
-- stuck in 'processing' beyond their lease (state -> 'pending_transcode').
-- The recurring pass exists because a row claimed shortly before a restart
-- holds a live lease at boot, is correctly skipped there, and would otherwise
-- never be revisited when that lease expires.
CREATE TABLE media_jobs (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  -- Discriminator. Only 'curator_video' exists today; other kinds may share
  -- this table later if other media paths move off the synchronous request
  -- chain (e.g. curator_photo for very large stills).
  kind TEXT NOT NULL CHECK (kind IN ('curator_video')),

  state TEXT NOT NULL
    CHECK (state IN ('pending_upload','pending_transcode','processing','succeeded','failed')),

  -- The admin who initiated the job. Used for status-page authorization
  -- (anti-enumeration: another admin gets 404, not 403) and audit trail.
  admin_member_id TEXT NOT NULL REFERENCES members(id),

  -- S3 keys under the configured pending/ prefix. Both populated at sign-time;
  -- both verified to exist at finalize-time; both deleted by the worker on
  -- success. Defensive S3 lifecycle rule on the pending/ prefix expires any
  -- orphans after 24h regardless of row state.
  source_video_key  TEXT,
  source_poster_key TEXT,

  -- Form fields captured at finalize-time and forwarded into the media_items
  -- row on success. tags is a single space-separated string matching the form
  -- submission shape; the worker parses before insert.
  caption          TEXT,
  tags             TEXT NOT NULL DEFAULT '',
  source_filename  TEXT,
  -- The external URL the curator gave the item, validated when the upload was
  -- signed and set on the media_items row when the transcode succeeds.
  external_url     TEXT,

  -- Set when the job reaches 'succeeded', in the same statement that sets the
  -- state. ON DELETE SET NULL preserves the job row if the resulting
  -- media_items row is later deleted, so a succeeded row with no media_id is
  -- one whose item has since been deleted.
  media_id TEXT REFERENCES media_items(id) ON DELETE SET NULL,

  -- Failure metadata. last_error is overwritten on each attempt. retry_count
  -- increments only on retryable failures; reaching MEDIA_JOB_MAX_RETRIES
  -- transitions the job to 'failed' (terminal).
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,

  -- Worker dispatch lease. Set when the worker claims the row (state ->
  -- 'processing'). The recovery sweep (boot and recurring reap) uses
  -- lease_expires_at to distinguish a claim that may still be running from one
  -- whose holder is provably gone; only expired leases are ever reclaimed.
  last_attempted_at TEXT,
  lease_expires_at  TEXT,

  -- Upload window for pending_upload rows. A pending_upload row past it reads
  -- as abandoned; that state is derived when read, never stored.
  expires_at TEXT
);

CREATE INDEX idx_media_jobs_state          ON media_jobs(state, created_at);
CREATE INDEX idx_media_jobs_admin          ON media_jobs(admin_member_id, created_at);
CREATE INDEX idx_media_jobs_lease_recovery ON media_jobs(lease_expires_at)
  WHERE state = 'processing';

-- =============================================================================
-- SECTION 18: CLUBS & EVENTS — LEADERS, ORGANIZERS, ROSTER ACCESS, REGISTRATIONS
-- =============================================================================

-- Club leadership assignments: a flat set of equal co-leaders per club (max 5
-- current; application-enforced). There is no head-leader role; every row is
-- role='co-leader'.
-- Uniqueness invariant (DB-enforced):
--   ux_club_leaders → a member appears at most once per club
-- Max-5 cap is application-enforced; the application MUST reject inserts and
-- club_id reassignments that would exceed 5 current co-leaders per club.
-- A member co-leads at most three clubs, application-enforced by a count
-- before insert: SQLite cannot express "at most three rows per member" as an
-- index.
CREATE TABLE club_leaders (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  club_id    TEXT NOT NULL REFERENCES clubs(id),
  member_id  TEXT NOT NULL REFERENCES members(id),
  role TEXT NOT NULL DEFAULT 'co-leader' CHECK (role IN ('co-leader')),
  added_at TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_club_leaders               ON club_leaders(club_id, member_id);
-- idx_club_leaders_club dropped (left-prefix redundant with ux_club_leaders)
CREATE INDEX idx_club_leaders_member              ON club_leaders(member_id);

-- Leadership a club can actually rely on: rows whose member is a live,
-- non-deceased member who has finished onboarding. A leadership row outlives
-- the member's account by design, so historical leadership stays attributable,
-- which means the raw table answers "who has ever led this club" and this view
-- answers "who leads it now". Every read that means the second one selects from
-- here, the five-leader cap included; without it a club whose only co-leader
-- has died, deleted their account or not yet finished onboarding still reads
-- as led, by someone who cannot act, and never reaches the needs-leader list.
CREATE VIEW club_leaders_current AS
SELECT cl.*
FROM club_leaders AS cl
JOIN members_onboarded AS m ON m.id = cl.member_id
WHERE m.is_deceased = 0;

-- Event organizer assignments: a flat set of equal organizers per event (max 5
-- current; application-enforced). There is no primary organizer; every row is
-- role='organizer'.
-- Uniqueness invariant (DB-enforced):
--   ux_event_organizers → a member appears at most once per event
-- Max-5 cap is application-enforced; the application MUST reject inserts and
-- event_id reassignments that would exceed 5 current organizers per event.
CREATE TABLE event_organizers (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  event_id   TEXT NOT NULL REFERENCES events(id),
  member_id  TEXT NOT NULL REFERENCES members(id),
  role TEXT NOT NULL DEFAULT 'organizer' CHECK (role IN ('organizer')),
  added_at TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_event_organizers        ON event_organizers(event_id, member_id);
-- idx_event_organizers_event dropped (left-prefix redundant with ux_event_organizers)

-- Organizers an event can actually rely on: rows whose member is a live,
-- non-deceased member who has finished onboarding. An organizer row outlives
-- the member's account by design, so historical organizing stays attributable,
-- which means the raw table answers "who has ever organized this event" and
-- this view answers "who runs it now". Every read that means the second one
-- selects from here; without it an event whose only organizer has died,
-- deleted their account or not yet finished onboarding still reads as run, by
-- someone who cannot act, and never reaches the needs-organizer queue.
CREATE VIEW event_organizers_current AS
SELECT eo.*
FROM event_organizers AS eo
JOIN members_onboarded AS m ON m.id = eo.member_id
WHERE m.is_deceased = 0;

-- Member registration for an event (competitor or attendee/supporter).
-- Tracks registration type, payment, status lifecycle, and optional attendance
-- confirmation. One registration per member per event (DB-enforced by UNIQUE index).
CREATE TABLE registrations (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  event_id   TEXT NOT NULL REFERENCES events(id),
  member_id  TEXT NOT NULL REFERENCES members(id),
  registered_at  TEXT NOT NULL,
  registration_type TEXT NOT NULL
    CHECK (registration_type IN ('competitor','attendee_supporter')),
  -- pending: awaiting webhook-confirmed payment or a required routine-music
  -- upload. confirmed: neither is outstanding. canceled: withdrawn by the member,
  -- canceled by an organizer or administrator, or abandoned when the member's
  -- checkout session expired.
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','confirmed','canceled')),
  cancel_reason         TEXT,
  canceled_at           TEXT,
  tshirt_size           TEXT,
  donation_amount_cents INTEGER,
  payment_id            TEXT REFERENCES payments(id),
  attended_at           TEXT,
  attended_marked_by_member_id TEXT REFERENCES members(id),
  -- An entry fee an organizer collected at the event's table: when, and by
  -- whom. payment_id stays null and no amount is kept, because payment records
  -- stay with the payment provider; such a registration is never charged online.
  paid_at_event_at      TEXT,
  paid_at_event_marked_by_member_id TEXT REFERENCES members(id)
);

CREATE UNIQUE INDEX ux_registrations
  ON registrations(event_id, member_id);
CREATE UNIQUE INDEX ux_registrations_payment
  ON registrations(payment_id)
  WHERE payment_id IS NOT NULL;
-- idx_registrations_event dropped (left-prefix redundant with ux_registrations)
CREATE INDEX idx_registrations_member   ON registrations(member_id);
CREATE INDEX idx_registrations_status   ON registrations(event_id, status);
CREATE INDEX idx_registrations_attended
  ON registrations(event_id, attended_at)
  WHERE attended_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- event_registration_reminder_sent: one row each time the daily worker enqueues
-- the pre-event reminder to a confirmed registrant, so a missed day still sends
-- once and a repeat run sends nothing. event_start_date is the event's start
-- date at send time, so an event moved to a new date reminds its registrants
-- again: the (registration_id, event_start_date) key has not been used yet.
-- ---------------------------------------------------------------------------
CREATE TABLE event_registration_reminder_sent (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  registration_id  TEXT NOT NULL REFERENCES registrations(id),
  event_start_date TEXT NOT NULL,
  sent_at          TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_event_registration_reminder_sent
  ON event_registration_reminder_sent(registration_id, event_start_date);

-- Append-only: any UPDATE or DELETE breaks the dedup and risks reminding a
-- registrant twice.
CREATE TRIGGER trg_event_registration_reminder_sent_no_update
BEFORE UPDATE ON event_registration_reminder_sent
BEGIN
  SELECT RAISE(ABORT, 'event_registration_reminder_sent rows are immutable (append-only dedup ledger)');
END;

CREATE TRIGGER trg_event_registration_reminder_sent_no_delete
BEFORE DELETE ON event_registration_reminder_sent
BEGIN
  SELECT RAISE(ABORT, 'event_registration_reminder_sent rows are immutable (append-only dedup ledger)');
END;

-- ---------------------------------------------------------------------------
-- event_results_exceptions: an organizer's request that IFPA excuse one division
-- of a sanctioned event from the results requirement, and the administrator's
-- decision on it. A granted row counts as that division's results in the shared
-- results test. A division holds at most one request waiting or granted; a
-- declined one may be asked again. The rows go with their division or event.
-- ---------------------------------------------------------------------------
CREATE TABLE event_results_exceptions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  discipline_id TEXT NOT NULL REFERENCES event_disciplines(id) ON DELETE CASCADE,
  requested_by_member_id TEXT NOT NULL REFERENCES members(id),
  -- The organizer's reason, shown to the deciding administrator.
  request_reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'granted', 'declined')),
  decided_at           TEXT,
  decided_by_member_id TEXT REFERENCES members(id),
  -- The administrator's reason for a decline, sent to the organizers.
  decline_reason TEXT,
  CHECK ((status = 'requested') = (decided_at IS NULL)),
  CHECK (status = 'declined' OR decline_reason IS NULL)
);

CREATE UNIQUE INDEX ux_event_results_exceptions_live
  ON event_results_exceptions(discipline_id)
  WHERE status IN ('requested', 'granted');
CREATE INDEX idx_event_results_exceptions_event ON event_results_exceptions(event_id);

-- ---------------------------------------------------------------------------
-- event_results_reminder_sent: one row each time the daily worker enqueues a
-- results reminder to an organizer, so each organizer receives each reminder
-- once per event, a missed day still sends and a repeat run sends nothing.
-- reminder is 'due' (before the 20-day deadline; the only one an unsanctioned
-- event gets) or 'overdue' (a sanctioned event, from the day after it).
-- event_id carries no foreign key: an event that took no registrations and has
-- no results may still be deleted, and a reference from this append-only
-- ledger would block that delete.
-- ---------------------------------------------------------------------------
CREATE TABLE event_results_reminder_sent (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  event_id  TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  reminder  TEXT NOT NULL CHECK (reminder IN ('due', 'overdue')),
  sent_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_event_results_reminder_sent
  ON event_results_reminder_sent(event_id, member_id, reminder);

-- Append-only: any UPDATE or DELETE breaks the dedup and risks reminding an
-- organizer twice.
CREATE TRIGGER trg_event_results_reminder_sent_no_update
BEFORE UPDATE ON event_results_reminder_sent
BEGIN
  SELECT RAISE(ABORT, 'event_results_reminder_sent rows are immutable (append-only dedup ledger)');
END;

CREATE TRIGGER trg_event_results_reminder_sent_no_delete
BEFORE DELETE ON event_results_reminder_sent
BEGIN
  SELECT RAISE(ABORT, 'event_results_reminder_sent rows are immutable (append-only dedup ledger)');
END;

-- =============================================================================
-- SECTION 19: ACCOUNT TOKENS
-- =============================================================================

-- Short-lived security tokens for email verification and password reset.
-- Token plaintext is never persisted; only the SHA-256 hash is stored. Multiple outstanding tokens per member per type
-- are allowed (single-use via used_at; validity requires used_at IS NULL AND now < expires_at).
-- The daily SYS_Cleanup_Expired_Tokens job deletes tokens that can no longer do
-- anything, once they have been that way for longer than the configured
-- threshold (token_cleanup_threshold_days): a spent token is aged from used_at,
-- an unspent one from expires_at. The threshold, rather than deleting on the
-- spot, is what leaves an operator a few days in which a member's report that a
-- link did not work can still be answered from the row.
CREATE TABLE account_tokens (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  member_id  TEXT NOT NULL REFERENCES members(id),
  -- token_type maps to the token "purpose" concept.
  token_type TEXT NOT NULL
    CHECK (token_type IN ('email_verify','password_reset')),
  token_hash         TEXT NOT NULL,
  token_hash_version INTEGER NOT NULL DEFAULT 1,
  issued_at  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- used_at: set when the token is consumed (single-use); NULL = not yet consumed.
  used_at    TEXT
);

-- Index strategy: a UNIQUE index on token_hash alone (globally unique per hash)
-- covers the token-validation lookup, and a separate non-unique index on
-- (member_id, token_type) covers per-member token listing. Multiple outstanding
-- tokens per member per type are allowed; the per-member index is non-unique.
CREATE INDEX        idx_account_tokens_active  ON account_tokens(member_id, token_type);
CREATE UNIQUE INDEX ux_account_tokens_hash     ON account_tokens(token_hash);
CREATE INDEX        idx_account_tokens_member  ON account_tokens(member_id);
-- Index on expires_at for background cleanup job (purges expired/consumed tokens).
CREATE INDEX        idx_account_tokens_expires ON account_tokens(expires_at);

-- =============================================================================
-- SECTION 20: MAILING LIST SUBSCRIPTIONS
-- =============================================================================

-- Member subscription status for each mailing list. One row per member per list.
-- Tracks subscription lifecycle including bounces, complaints, and suppressions.
-- Admin role changes affect admin-alerts subscription as a transactional side effect.
CREATE TABLE mailing_list_subscriptions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  mailing_list_id TEXT NOT NULL REFERENCES mailing_lists(slug),
  member_id       TEXT NOT NULL REFERENCES members(id),
  status TEXT NOT NULL DEFAULT 'subscribed'
    CHECK (status IN ('subscribed','unsubscribed','bounced','complained','suppressed')),
  status_updated_at TEXT NOT NULL,
  bounce_detail     TEXT,
  complaint_detail  TEXT
);

CREATE UNIQUE INDEX ux_mailing_list_subscriptions ON mailing_list_subscriptions(mailing_list_id, member_id);
CREATE INDEX        idx_mls_list_status            ON mailing_list_subscriptions(mailing_list_id, status);
CREATE INDEX        idx_mls_member                 ON mailing_list_subscriptions(member_id);

-- =============================================================================
-- SECTION 21: MEDIA FLAGS & TAGS
-- =============================================================================

-- Member-submitted content reports against a media item, routed to admin for
-- review. One flag per (media, reporter) pair. Cascade-deleted when the media
-- item is hard-deleted. Resolved flags record the admin's resolution label and reason.
CREATE TABLE media_flags (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  media_id           TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  reporter_member_id TEXT NOT NULL REFERENCES members(id),
  -- Which published conduct rule the reporter says the item breaks. A closed
  -- set so the queue can be triaged and repeat patterns counted; each value
  -- maps to a rule of the Community Standards the site publishes.
  reason_code TEXT NOT NULL
    CHECK (reason_code IN ('illegal_or_harassing','infringes_rights','impersonation',
                           'false_information','spam','other')),
  -- The reporter's own words, optional except on 'other'. Member free text, so
  -- it is scrubbed on account erasure and never copied to the audit ledger.
  reason_text        TEXT,
  reported_at        TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolved_at                 TEXT,
  resolved_by_admin_member_id TEXT REFERENCES members(id),
  resolution_label            TEXT,
  resolution_reason           TEXT
);

CREATE UNIQUE INDEX ux_media_flags        ON media_flags(media_id, reporter_member_id);
-- idx_media_flags_media dropped (left-prefix redundant with ux_media_flags)
CREATE INDEX        idx_media_flags_status ON media_flags(status) WHERE status = 'open';

-- Tag applications linking a media item to a tag for discovery and organization.
-- One row per (media, tag) pair. Cascade-deleted when the media item is hard-deleted.
-- tag_display is denormalized at insert time from tags.tag_display.
CREATE TABLE media_tags (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  media_id    TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  tag_id      TEXT NOT NULL REFERENCES tags(id),
  tag_display TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_media_tags        ON media_tags(media_id, tag_id);
-- idx_media_tags_media dropped (left-prefix redundant with ux_media_tags)
CREATE INDEX        idx_media_tags_tag   ON media_tags(tag_id);

-- =============================================================================
-- SECTION 22: TAG STATS CACHE
-- =============================================================================
-- Denormalized read cache for tag discovery and browsing on the public /media/browse page.
-- One row per tag, tracking usage_count, distinct_member_count, and last_used_at.
-- distinct_member_count drives the "community tag" threshold (≥2 distinct members).
-- computed_at records the last recomputation. Fully recomputable from source tables;
-- a background job upserts rows. The application owns recomputation cadence.
-- No id or version column: the row is recomputed wholesale by a background job
-- upsert, so it carries no sequence of individual changes to count.
CREATE TABLE tag_stats (
  tag_id TEXT PRIMARY KEY REFERENCES tags(id),

  usage_count           INTEGER NOT NULL DEFAULT 0,
  distinct_member_count INTEGER NOT NULL DEFAULT 0,
  last_used_at          TEXT,

  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  computed_at TEXT NOT NULL
);

-- =============================================================================
-- SECTION 23: REQUIRED SEED DATA
-- =============================================================================
-- These INSERTs are part of schema initialization. A fresh database running
-- this file will have all mandatory defaults in place.
--
-- IMPORTANT — membership pricing defaults: the pricing key values below are placeholders
-- (values in integer cents). Update before going live by calling setConfigValue() through
-- AdminGovernanceService to insert a new row with the correct effective_start_at and values.
--
-- Seed rows use INSERT OR IGNORE, so the seed INSERT statements below are
-- idempotent when re-applied. However, the full schema file is NOT rerunnable on
-- an existing database because CREATE TABLE/VIEW/INDEX/TRIGGER statements are
-- unguarded (no IF NOT EXISTS). system_config seed IDs are stable strings (not
-- UUIDs) so INSERT OR IGNORE seed re-runs remain idempotent without UUID generation.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- MAILING LISTS
-- Seven core lists required for platform operation:
--   admin-alerts            : system notifications to admins; is_member_manageable=0
--   all-members             : opt-outable broadcast list; is_member_manageable=1
--   newsletter              : editorial newsletter; is_member_manageable=1
--   board-announcements     : board communications; is_member_manageable=1
--   event-notifications     : event updates; is_member_manageable=1
--   technical-updates       : platform/technical notices; is_member_manageable=1
--   active-player-reminders : Active Player expiry reminders; is_member_manageable=1
-- The reconciliation digest for the treasurer is not a list: it goes to the
-- fixed IFPA treasurer contact address, which needs no platform account.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO mailing_lists
  (updated_at, slug, name, description, status, is_member_manageable)
VALUES
  (
   '2000-01-01T00:00:00.000Z',
   'admin-alerts', 'Admin Alerts',
   'System notifications sent to all platform administrators. Not member-manageable.',
   'active', 0
  ),

  (
   '2000-01-01T00:00:00.000Z',
   'all-members', 'All Members',
   'Platform-wide broadcast list. Members may unsubscribe.',
   'active', 1
  ),

  (
   '2000-01-01T00:00:00.000Z',
   'newsletter', 'Newsletter',
   'Editorial newsletter. Members may subscribe or unsubscribe.',
   'active', 1
  ),

  (
   '2000-01-01T00:00:00.000Z',
   'board-announcements', 'Board Announcements',
   'Communications from the board of directors. Members may subscribe or unsubscribe.',
   'active', 1
  ),

  (
   '2000-01-01T00:00:00.000Z',
   'event-notifications', 'Event Notifications',
   'Event updates and announcements. Members may subscribe or unsubscribe.',
   'active', 1
  ),

  (
   '2000-01-01T00:00:00.000Z',
   'technical-updates', 'Technical Updates',
   'Platform and technical notices. Members may subscribe or unsubscribe.',
   'active', 1
  ),

  (
   '2000-01-01T00:00:00.000Z',
   'active-player-reminders', 'Active Player Reminders',
   'Reminders sent before and on the day your Active Player status expires. Members may unsubscribe.',
   'active', 1
  );

-- The community announce list. Unlike the seven above it is not written to by
-- the platform on its own behalf: an organizer-tier member composes to it, which
-- is why it carries its own outbound address. Seeded separately so the send path
-- and the member subscription screen both find it from a fresh database.
INSERT OR IGNORE INTO mailing_lists
  (updated_at, slug, name, description, status, is_member_manageable, from_identity)
VALUES
  (
   '2000-01-01T00:00:00.000Z',
   'announce', 'Community Announcements',
   'Announcements from IFPA organizer members: events, projects, and news from the wider footbag community. Members may subscribe or unsubscribe.',
   'active', 1, 'announce@footbag.org'
  );

-- ---------------------------------------------------------------------------
-- SYSTEM CONFIG
-- All operational defaults and pricing. One row per config key, using the
-- platform-epoch effective_start_at of '2000-01-01T00:00:00.000Z'.
-- changed_by_member_id is NULL for all system-seeded rows (no admin actor at init).
-- Seed INSERTs below are idempotent via INSERT OR IGNORE on stable string IDs; the full schema file is not rerunnable on an existing DB.
--
-- Key reference:
--   ballot_retention_days           Ballot retention window before policy cleanup allowed
--   audit_retention_days            Audit log retention window
--   reconciliation_expiry_days      Resolved reconciliation issue TTL
--   email_outbox_paused             0=outbox worker draining, 1=paused (admin toggle)
--   payments_paused                 0=membership purchases open, 1=paused (admin kill-switch)
--   event_registration_reminder_days Days before event start to send registration reminder
--   event_results_reminder_days      Days before the 20-day results deadline to remind organizers
--   member_cleanup_grace_days       Grace days after soft-delete before PII purge job runs
--   unfinished_account_cleanup_days Idle days after which an unfinished account is deleted
--   payment_retention_days          Payment record compliance retention window
--   outbox_retention_days           Age at which a delivered or dead-lettered outbox copy is deleted
--   password_reset_expiry_hours     Password reset token TTL (hours)
--   email_verify_expiry_hours       Email verification token TTL (hours)
--   active_player_duration_days            Active Player grant duration (IFPA-rule-derived)
--   active_player_expiry_reminder_days_1   First Active Player expiry reminder offset (days)
--   active_player_expiry_reminder_days_2   Second Active Player expiry reminder offset (days)
--   vouch_rate_limit_max_per_hour          Max vouch submissions per voucher per window
--   vouch_rate_limit_window_minutes        Fixed window (minutes) for vouch rate limiting
--   outbox_max_retry_attempts       Max email retries before dead-letter queue
--   outbox_poll_interval_seconds    Outbox worker polling interval (seconds)
--   outbox_batch_limit              Messages sent per polling pass (both streams)
--   outbox_bulk_batch_limit         Most of one pass bulk mail may take
--   bounce_rate_alarm_threshold_per_10k      Bulk halt bounce rate (ten-thousandths)
--   complaint_rate_alarm_threshold_per_10k   Bulk halt complaint rate (ten-thousandths)
--   bulk_halt_min_sent_in_window    Sent-message floor before those rates are judged
--   bulk_send_paused                Operator stop for the bulk stream only
--   token_cleanup_threshold_days    Age threshold (days) for expired/consumed token cleanup
--   deceased_cleanup_grace_days     Grace period (days) before PII removal after marked deceased
--   login_rate_limit_max_attempts   Max login attempts per email address and IP address per window; no account is locked
--   login_rate_limit_window_minutes Fixed window (minutes) for login attempt counting
--   login_cooldown_minutes          Minutes that email address and IP address are refused once the limit is reached
--   login_account_rate_limit_max_attempts    Max login attempts per account across all IPs per window (distributed credential-stuffing cap)
--   login_account_rate_limit_window_minutes  Fixed window (minutes) for the per-account login cap
--   register_rate_limit_max_attempts   Max registration attempts per source IP per window
--   register_rate_limit_window_minutes Fixed window (minutes) for registration attempt counting
--   password_reset_rate_limit_max_attempts  Max password reset requests per window
--   password_reset_rate_limit_window_minutes Window for password reset rate limiting
--   password_change_rate_limit_max_attempts  Max authenticated password-change attempts per window
--   password_change_rate_limit_window_minutes Window for password-change rate limiting
--   verify_resend_rate_limit_max_attempts  Max verify-email resend requests per email per window
--   verify_resend_rate_limit_window_minutes Window for verify-email resend rate limiting
--   hp_claim_rate_limit_max_per_member  Max claim confirmations (direct record claim, wizard card confirm) per member per window
--   hp_claim_rate_limit_max_per_ip      Max claim confirmations per source IP per window
--   hp_claim_rate_limit_window_minutes  Fixed window forclaim-confirmation rate limiting
--   jwt_expiry_hours                Main site session JWT lifetime (hours)
--   photo_upload_rate_limit_per_hour Max photos a member may upload per hour, counting each photo
--   photo_upload_max_file_mb        Max size of one member photo in MB (code maximum 25)
--   photo_upload_max_files_per_submit Max photos in one Share Media submit, any uploader (code maximum 20)
--   photo_upload_max_submit_mb      Max total size of one Share Media submit in MB, any uploader (code maximum 250)
--   video_submission_rate_limit_per_hour Max video submissions per member per hour
--   media_flag_rate_limit_per_hour  Max media flags per member per hour
--   club_report_rate_limit_per_hour Max "club no longer active" reports per member per hour
--   profile_edit_rate_limit_per_hour Max profile edits per member per hour
--   purchase_tier_rate_limit_per_hour Max tier-purchase attempts per member per hour
--   donation_rate_limit_per_hour    Max donation checkout attempts per member per hour
--   event_registration_rate_limit_per_hour Max paid event registration checkout attempts per member per hour
--   reconciliation_window_days      Lookback window the nightly reconciliation compares
--   reconciliation_grace_minutes    Age a record must reach before reconciliation judges it
--   reconciliation_summary_interval_days Cadence for reconciliation digest email
--   outbox_retry_base_seconds       Base interval (seconds) for send-failure exponential backoff
--   outbox_throttle_retry_seconds   Retry delay (seconds) when the provider throttles; consumes no attempt
--   media_edit_rate_limit_per_hour  Max edits to a member's own media per hour
--   gallery_write_rate_limit_per_hour Max gallery creates, renames and deletes per member per hour
--   onboarding_birth_date_change_max Max date-of-birth changes a member may make before onboarding completes
--   declared_anchor_rate_limit_max_per_member Max declared former surnames and old emails per member per window
--   declared_anchor_rate_limit_window_minutes Fixed window fordeclared-anchor rate limiting
--   link_help_request_rate_limit_max_per_member Max identity link-help requests per member per window
--   link_help_request_rate_limit_window_minutes Fixed window forlink-help request rate limiting
--   bootstrap_claim_rate_limit_max_per_member Max first-administrator bootstrap claim attempts per member per window
--   bootstrap_claim_rate_limit_max_per_ip     Max bootstrap claim attempts per source IP per window
--   bootstrap_claim_rate_limit_window_minutes Fixed window forbootstrap claim rate limiting
--   member_search_rate_limit_max_per_member   Max member searches per member per window
--   member_search_rate_limit_max_per_ip       Max member searches per source IP per window
--   member_search_rate_limit_window_minutes   Fixed window formember-search rate limiting
--   media_page_size                 Items per page on every paged media surface (12 to 96)
-- Pricing keys:
--   tier1_price_cents               Tier 1 IFPA Member dues (integer cents; $10.00 = 1000)
--   tier2_price_cents               Tier 2 IFPA Organizer Member dues (integer cents; $50.00 = 5000)
--
--   Raising either of these past $75.00 (7500) changes what the organization
--   owes the payer, not just what it charges. A United States charity taking
--   more than $75 where the payer receives something in return must give them a
--   written statement saying how much of it is deductible and what the thing
--   they received is worth. Membership dues are exactly that kind of payment.
--   The threshold is nowhere near today's prices, and nothing in the platform
--   watches for it, so it is recorded beside the number rather than left for
--   whoever raises it to happen to know.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config
  (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
VALUES
  (
   'seed-ballot-retention-days',
   '2000-01-01T00:00:00.000Z',
   'ballot_retention_days', '2555',
   '2000-01-01T00:00:00.000Z',
   'Ballot retention window (~7 years).',
   NULL
  ),

  (
   'seed-audit-retention-days',
   '2000-01-01T00:00:00.000Z',
   'audit_retention_days', '2555',
   '2000-01-01T00:00:00.000Z',
   'Audit log retention window (~7 years).',
   NULL
  ),

  (
   'seed-reconciliation-expiry-days',
   '2000-01-01T00:00:00.000Z',
   'reconciliation_expiry_days', '90',
   '2000-01-01T00:00:00.000Z',
   'Resolved reconciliation issues expire after 90 days.',
   NULL
  ),

  (
   'seed-event-registration-reminder-days',
   '2000-01-01T00:00:00.000Z',
   'event_registration_reminder_days', '7',
   '2000-01-01T00:00:00.000Z',
   'Days before event start to send registration reminder email (default: 7 days).',
   NULL
  ),

  (
   'seed-event-results-reminder-days',
   '2000-01-01T00:00:00.000Z',
   'event_results_reminder_days', '5',
   '2000-01-01T00:00:00.000Z',
   'Days before an event''s 20-day results deadline to remind its organizers (default: 5 days).',
   NULL
  ),

  (
   'seed-member-cleanup-grace-days',
   '2000-01-01T00:00:00.000Z',
   'member_cleanup_grace_days', '90',
   '2000-01-01T00:00:00.000Z',
   'Grace period (days) before PII purge runs after member soft-delete (default: 90 days).',
   NULL
  ),

  (
   'seed-unfinished-account-cleanup-days',
   '2000-01-01T00:00:00.000Z',
   'unfinished_account_cleanup_days', '90',
   '2000-01-01T00:00:00.000Z',
   'Idle days after which an unfinished account (registered, onboarding not finished) is deleted (default: 90 days).',
   NULL
  ),

  (
   'seed-payment-retention-days',
   '2000-01-01T00:00:00.000Z',
   'payment_retention_days', '2555',
   '2000-01-01T00:00:00.000Z',
   'Payment record compliance retention window (~7 years).',
   NULL
  ),

  (
   'seed-outbox-retention-days',
   '2000-01-01T00:00:00.000Z',
   'outbox_retention_days', '90',
   '2000-01-01T00:00:00.000Z',
   'Age at which a per-recipient outbox copy is deleted: from sent_at when delivered, from the last attempt when dead-lettered (default: 90 days).',
   NULL
  ),

  (
   'seed-password-reset-expiry-hours',
   '2000-01-01T00:00:00.000Z',
   'password_reset_expiry_hours', '1',
   '2000-01-01T00:00:00.000Z',
   'Password reset token TTL in hours (default: 1 hour).',
   NULL
  ),

  (
   'seed-email-verify-expiry-hours',
   '2000-01-01T00:00:00.000Z',
   'email_verify_expiry_hours', '24',
   '2000-01-01T00:00:00.000Z',
   'Email verification token TTL in hours (default: 24 hours).',
   NULL
  ),

  (
   'seed-outbox-max-retry-attempts',
   '2000-01-01T00:00:00.000Z',
   'outbox_max_retry_attempts', '5',
   '2000-01-01T00:00:00.000Z',
   'Maximum email send retry attempts before moving to dead-letter queue (default: 5).',
   NULL
  ),

  (
   'seed-outbox-poll-interval-seconds',
   '2000-01-01T00:00:00.000Z',
   'outbox_poll_interval_seconds', '30',
   '2000-01-01T00:00:00.000Z',
   'Outbox worker polling interval in seconds (default: 30).',
   NULL
  ),

  (
   'seed-outbox-batch-limit',
   '2000-01-01T00:00:00.000Z',
   'outbox_batch_limit', '10',
   '2000-01-01T00:00:00.000Z',
   'Messages the outbox worker sends in one polling pass, both streams together (default: 10).',
   NULL
  ),

  (
   'seed-outbox-bulk-batch-limit',
   '2000-01-01T00:00:00.000Z',
   'outbox_bulk_batch_limit', '5',
   '2000-01-01T00:00:00.000Z',
   'The most of one polling pass that bulk mail may take, so a bulk run paces itself and never delays transactional mail (default: 5).',
   NULL
  ),

  (
   'seed-bounce-rate-alarm-threshold-per-10k',
   '2000-01-01T00:00:00.000Z',
   'bounce_rate_alarm_threshold_per_10k', '500',
   '2000-01-01T00:00:00.000Z',
   'Bulk mail stops at or above this bounce rate, in ten-thousandths of messages sent (default: 500, five per cent, the rate at which the provider places an account under review).',
   NULL
  ),

  (
   'seed-complaint-rate-alarm-threshold-per-10k',
   '2000-01-01T00:00:00.000Z',
   'complaint_rate_alarm_threshold_per_10k', '25',
   '2000-01-01T00:00:00.000Z',
   'Bulk mail stops at or above this complaint rate, in ten-thousandths of messages sent (default: 25, a quarter of one per cent, tighter than the provider''s own review point).',
   NULL
  ),

  (
   'seed-bulk-send-paused',
   '2000-01-01T00:00:00.000Z',
   'bulk_send_paused', '0',
   '2000-01-01T00:00:00.000Z',
   'Operator switch stopping the bulk stream only, leaving transactional mail flowing (0 = releasing, 1 = stopped).',
   NULL
  ),

  (
   'seed-bulk-halt-min-sent-in-window',
   '2000-01-01T00:00:00.000Z',
   'bulk_halt_min_sent_in_window', '50',
   '2000-01-01T00:00:00.000Z',
   'Messages that must have been sent inside the health window before the bounce and complaint rates are judged at all, so one bounce against an idle sender cannot stop a run (default: 50).',
   NULL
  ),

  (
   'seed-outbox-sending-lease-seconds',
   '2000-01-01T00:00:00.000Z',
   'outbox_sending_lease_seconds', '600',
   '2000-01-01T00:00:00.000Z',
   'Lease (seconds) before a stranded sending row is reaped back to pending (default: 600).',
   NULL
  ),

  (
   'seed-email-outbox-paused',
   '2000-01-01T00:00:00.000Z',
   'email_outbox_paused', '0',
   '2000-01-01T00:00:00.000Z',
   'Admin pause toggle for the transactional email outbox worker (0 = draining, 1 = paused).',
   NULL
  ),

  (
   'seed-payments-paused',
   '2000-01-01T00:00:00.000Z',
   'payments_paused', '0',
   '2000-01-01T00:00:00.000Z',
   'Admin kill-switch for membership purchases (0 = open, 1 = paused).',
   NULL
  ),

  (
   'seed-token-cleanup-threshold-days',
   '2000-01-01T00:00:00.000Z',
   'token_cleanup_threshold_days', '7',
   '2000-01-01T00:00:00.000Z',
   'Age threshold in days for cleanup job to purge expired or consumed account tokens (default: 7).',
   NULL
  ),

  (
   'seed-deceased-cleanup-grace-days',
   '2000-01-01T00:00:00.000Z',
   'deceased_cleanup_grace_days', '30',
   '2000-01-01T00:00:00.000Z',
   'Grace period in days before PII removal runs after member is marked deceased (default: 30 days).',
   NULL
  );

-- ---------------------------------------------------------------------------
-- SYSTEM CONFIG — ADDITIONAL KEYS
-- Auth/security tokens, rate limits, backup retention.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config
  (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
VALUES
  (
   'seed-login-rate-limit-max-attempts',
   '2000-01-01T00:00:00.000Z',
   'login_rate_limit_max_attempts', '10',
   '2000-01-01T00:00:00.000Z',
   'Max failed login attempts within the window before account lockout (default: 10).',
   NULL
  ),

  (
   'seed-login-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'login_rate_limit_window_minutes', '15',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting login attempts (default: 15).',
   NULL
  ),

  (
   'seed-login-cooldown-minutes',
   '2000-01-01T00:00:00.000Z',
   'login_cooldown_minutes', '30',
   '2000-01-01T00:00:00.000Z',
   'Lockout duration in minutes after login rate-limit threshold exceeded (default: 30).',
   NULL
  ),

  (
   'seed-register-rate-limit-max-attempts',
   '2000-01-01T00:00:00.000Z',
   'register_rate_limit_max_attempts', '10',
   '2000-01-01T00:00:00.000Z',
   'Max registration attempts per source IP within the window (default: 10).',
   NULL
  ),

  (
   'seed-register-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'register_rate_limit_window_minutes', '15',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting registration attempts (default: 15).',
   NULL
  ),

  (
   'seed-login-account-rate-limit-max-attempts',
   '2000-01-01T00:00:00.000Z',
   'login_account_rate_limit_max_attempts', '30',
   '2000-01-01T00:00:00.000Z',
   'Max login attempts per account across all source IPs within the window, capping distributed credential-stuffing of one account (default: 30).',
   NULL
  ),

  (
   'seed-login-account-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'login_account_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for the per-account login cap (default: 60).',
   NULL
  ),

  (
   'seed-password-reset-rate-limit-max-attempts',
   '2000-01-01T00:00:00.000Z',
   'password_reset_rate_limit_max_attempts', '5',
   '2000-01-01T00:00:00.000Z',
   'Max password reset requests per email per window before silent rate-limiting (default: 5).',
   NULL
  ),

  (
   'seed-password-reset-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'password_reset_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting password reset requests per email (default: 60).',
   NULL
  ),

  (
   'seed-password-change-rate-limit-max-attempts',
   '2000-01-01T00:00:00.000Z',
   'password_change_rate_limit_max_attempts', '10',
   '2000-01-01T00:00:00.000Z',
   'Max authenticated password-change attempts per member per window (default: 10).',
   NULL
  ),

  (
   'seed-password-change-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'password_change_rate_limit_window_minutes', '15',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting password-change attempts per member (default: 15).',
   NULL
  ),

  (
   'seed-verify-resend-rate-limit-max-attempts',
   '2000-01-01T00:00:00.000Z',
   'verify_resend_rate_limit_max_attempts', '3',
   '2000-01-01T00:00:00.000Z',
   'Max verify-email resend requests per email per window before silent rate-limiting (default: 3).',
   NULL
  ),

  (
   'seed-verify-resend-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'verify_resend_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting verify-email resend requests per email (default: 60).',
   NULL
  ),

  (
   'seed-hp-claim-rate-limit-max-per-member',
   '2000-01-01T00:00:00.000Z',
   'hp_claim_rate_limit_max_per_member', '5',
   '2000-01-01T00:00:00.000Z',
   'Max claim confirmations (direct record claim, wizard card confirm, cross-source confirm) per requesting member per window (default: 5).',
   NULL
  ),

  (
   'seed-hp-claim-rate-limit-max-per-ip',
   '2000-01-01T00:00:00.000Z',
   'hp_claim_rate_limit_max_per_ip', '10',
   '2000-01-01T00:00:00.000Z',
   'Max claim confirmations per source IP per window (default: 10).',
   NULL
  ),

  (
   'seed-hp-claim-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'hp_claim_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for claim-confirmation rate limiting (default: 60).',
   NULL
  ),

  (
   'seed-jwt-expiry-hours',
   '2000-01-01T00:00:00.000Z',
   'jwt_expiry_hours', '24',
   '2000-01-01T00:00:00.000Z',
   'Main site session JWT lifetime in hours; also governs legacy archive access expiry (default: 24).',
   NULL
  ),

  (
   'seed-photo-upload-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'photo_upload_rate_limit_per_hour', '30',
   '2000-01-01T00:00:00.000Z',
   'Max photos a member may upload per hour, counting each photo; administrators are not limited (default: 30).',
   NULL
  ),

  (
   'seed-photo-upload-max-file-mb',
   '2000-01-01T00:00:00.000Z',
   'photo_upload_max_file_mb', '25',
   '2000-01-01T00:00:00.000Z',
   'Max size of one member photo in megabytes, never above the code maximum of 25; administrators are held to the code maximum (default: 25).',
   NULL
  ),

  (
   'seed-photo-upload-max-files-per-submit',
   '2000-01-01T00:00:00.000Z',
   'photo_upload_max_files_per_submit', '4',
   '2000-01-01T00:00:00.000Z',
   'Max photos in one member Share Media submit, never above the code maximum of 20; administrators are held to the code maximum (default: 4).',
   NULL
  ),

  (
   'seed-photo-upload-max-submit-mb',
   '2000-01-01T00:00:00.000Z',
   'photo_upload_max_submit_mb', '50',
   '2000-01-01T00:00:00.000Z',
   'Max total size of the photos in one member Share Media submit in megabytes, never above the code maximum of 250; administrators are held to the code maximum (default: 50).',
   NULL
  ),

  (
   'seed-avatar-upload-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'avatar_upload_rate_limit_per_hour', '10',
   '2000-01-01T00:00:00.000Z',
   'Max avatar uploads per member per hour (default: 10).',
   NULL
  ),

  (
   'seed-announce-send-rate-limit-per-day',
   '2000-01-01T00:00:00.000Z',
   'announce_send_rate_limit_per_day', '1',
   '2000-01-01T00:00:00.000Z',
   'Max community announcements one organizer member may send per day (default: 1).',
   NULL
  ),

  (
   'seed-profile-edit-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'profile_edit_rate_limit_per_hour', '20',
   '2000-01-01T00:00:00.000Z',
   'Max profile edits per member per hour (default: 20).',
   NULL
  ),

  (
   'seed-purchase-tier-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'purchase_tier_rate_limit_per_hour', '20',
   '2000-01-01T00:00:00.000Z',
   'Max tier-purchase attempts per member per hour (default: 20).',
   NULL
  ),

  (
   'seed-donation-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'donation_rate_limit_per_hour', '20',
   '2000-01-01T00:00:00.000Z',
   'Max donation checkout attempts per member per hour (default: 20).',
   NULL
  ),

  (
   'seed-event-registration-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'event_registration_rate_limit_per_hour', '20',
   '2000-01-01T00:00:00.000Z',
   'Max paid event registration checkout attempts per member per hour (default: 20).',
   NULL
  ),

  (
   'seed-video-submission-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'video_submission_rate_limit_per_hour', '5',
   '2000-01-01T00:00:00.000Z',
   'Max video link submissions per member per hour (default: 5).',
   NULL
  ),

  (
   'seed-media-flag-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'media_flag_rate_limit_per_hour', '10',
   '2000-01-01T00:00:00.000Z',
   'Max media flags per member per hour (admin-configurable; default: 10).',
   NULL
  ),

  (
   'seed-club-report-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'club_report_rate_limit_per_hour', '10',
   '2000-01-01T00:00:00.000Z',
   'Max "club no longer active" reports per member per hour (admin-configurable; default: 10).',
   NULL
  ),

  (
   'seed-curator-write-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'curator_write_rate_limit_per_hour', '60',
   '2000-01-01T00:00:00.000Z',
   'Max curated-media writes per curator per hour (default: 60).',
   NULL
  ),

  (
   'seed-reconciliation-window-days',
   '2000-01-01T00:00:00.000Z',
   'reconciliation_window_days', '7',
   '2000-01-01T00:00:00.000Z',
   'Lookback window in days that the nightly payment reconciliation compares (default: 7).',
   NULL
  ),

  (
   'seed-reconciliation-grace-minutes',
   '2000-01-01T00:00:00.000Z',
   'reconciliation_grace_minutes', '30',
   '2000-01-01T00:00:00.000Z',
   'Minutes a payment or provider record must age before the nightly reconciliation judges it, so ordinary delivery lag is not reported as a discrepancy (default: 30).',
   NULL
  ),

  (
   'seed-reconciliation-summary-interval-days',
   '2000-01-01T00:00:00.000Z',
   'reconciliation_summary_interval_days', '30',
   '2000-01-01T00:00:00.000Z',
   'Cadence in days for the reconciliation digest email to the IFPA treasurer contact address (default: 30).',
   NULL
  ),

  (
   'seed-admin-queue-digest-interval-days',
   '2000-01-01T00:00:00.000Z',
   'admin_queue_digest_interval_days', '1',
   '2000-01-01T00:00:00.000Z',
   'Cadence in days for the admin work-queue digest email of open routine items (default: 1).',
   NULL
  ),

  (
   'seed-admin-queue-stale-escalation-days',
   '2000-01-01T00:00:00.000Z',
   'admin_queue_stale_escalation_days', '3',
   '2000-01-01T00:00:00.000Z',
   'Days an unclaimed routine work-queue item may stay open before a one-time escalation email to all admins (default: 3).',
   NULL
  ),

  (
   'seed-admin-inactivity-alert-days',
   '2000-01-01T00:00:00.000Z',
   'admin_inactivity_alert_days', '180',
   '2000-01-01T00:00:00.000Z',
   'Days without a sign-in before an administrator is surfaced for recruitment follow-up (default: 180).',
   NULL
  ),

  (
   'seed-system-health-window-hours',
   '2000-01-01T00:00:00.000Z',
   'system_health_window_hours', '24',
   '2000-01-01T00:00:00.000Z',
   'Recent window (hours) the admin system-health view aggregates outbound-email and scheduled-job counts over (default: 24).',
   NULL
  ),

  (
   'seed-work-queue-resolve-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'work_queue_resolve_rate_limit_per_hour', '120',
   '2000-01-01T00:00:00.000Z',
   'Max work-queue resolutions per admin per hour (default: 120).',
   NULL
  );

-- ---------------------------------------------------------------------------
-- SYSTEM CONFIG — MEMBERSHIP PRICING KEYS
-- Stored as integer cents consistent with all payment tables.
-- IMPORTANT: Values below are IFPA defaults; update before launch by calling
-- setConfigValue() through AdminGovernanceService with appropriate effective_start_at.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config
  (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
VALUES
  (
   'seed-tier1-price',
   '2000-01-01T00:00:00.000Z',
   'tier1_price_cents', '1000',
   '2000-01-01T00:00:00.000Z',
   'Tier 1 IFPA Member dues: $10.00 USD (IFPA default; stored as integer cents).',
   NULL
  ),

  (
   'seed-tier2-price',
   '2000-01-01T00:00:00.000Z',
   'tier2_price_cents', '5000',
   '2000-01-01T00:00:00.000Z',
   'Tier 2 IFPA Organizer Member dues: $50.00 USD (IFPA default; stored as integer cents).',
   NULL
  );

-- ---------------------------------------------------------------------------
-- SYSTEM CONFIG — ACTIVE PLAYER KEYS
-- Active Player is a temporary status for Tier 0 members. Duration and reminder
-- offsets follow the IFPA Membership Rules (730-day grant; 30-day and 7-day
-- pre-expiry reminder defaults; the day-of expiry notification is built in and
-- not separately configurable).
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config
  (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
VALUES
  (
   'seed-active-player-duration-days',
   '2000-01-01T00:00:00.000Z',
   'active_player_duration_days', '730',
   '2000-01-01T00:00:00.000Z',
   'Active Player duration in days from qualifying event attendance, vouch, or one-time club-join grant.',
   NULL
  ),

  (
   'seed-active-player-expiry-reminder-days-1',
   '2000-01-01T00:00:00.000Z',
   'active_player_expiry_reminder_days_1', '30',
   '2000-01-01T00:00:00.000Z',
   'First Active Player expiry reminder offset in days before expiry (default: 30 days).',
   NULL
  ),

  (
   'seed-active-player-expiry-reminder-days-2',
   '2000-01-01T00:00:00.000Z',
   'active_player_expiry_reminder_days_2', '7',
   '2000-01-01T00:00:00.000Z',
   'Second Active Player expiry reminder offset in days before expiry (default: 7 days).',
   NULL
  );

-- ---------------------------------------------------------------------------
-- SYSTEM CONFIG — VOUCH RATE-LIMIT KEYS
-- Per US §M_Vouch_For_Active_Player vouching submissions are rate-limited per
-- voucher to prevent abuse. Defaults are conservative; admins may tune via
-- AdminGovernanceService.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config
  (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
VALUES
  (
   'seed-vouch-rate-limit-max-per-hour',
   '2000-01-01T00:00:00.000Z',
   'vouch_rate_limit_max_per_hour', '5',
   '2000-01-01T00:00:00.000Z',
   'Max vouch submissions per voucher per window (default: 5).',
   NULL
  ),

  (
   'seed-vouch-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'vouch_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting vouch submissions per voucher (default: 60).',
   NULL
  ),

  (
   'seed-outbox-retry-base-seconds',
   '2000-01-01T00:00:00.000Z',
   'outbox_retry_base_seconds', '60',
   '2000-01-01T00:00:00.000Z',
   'Base interval in seconds for the exponential backoff applied after a definitive send failure (default: 60).',
   NULL
  ),

  (
   'seed-outbox-throttle-retry-seconds',
   '2000-01-01T00:00:00.000Z',
   'outbox_throttle_retry_seconds', '120',
   '2000-01-01T00:00:00.000Z',
   'Delay in seconds applied when the mail provider throttles, which does not consume a retry attempt (default: 120).',
   NULL
  ),

  (
   'seed-media-edit-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'media_edit_rate_limit_per_hour', '15',
   '2000-01-01T00:00:00.000Z',
   'Maximum edits a member may make to their own media per hour (default: 15).',
   NULL
  ),

  (
   'seed-gallery-write-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'gallery_write_rate_limit_per_hour', '30',
   '2000-01-01T00:00:00.000Z',
   'Maximum gallery creates, renames and deletes per member per hour (default: 30).',
   NULL
  ),

  (
   'seed-onboarding-birth-date-change-max',
   '2000-01-01T00:00:00.000Z',
   'onboarding_birth_date_change_max', '3',
   '2000-01-01T00:00:00.000Z',
   'Maximum date-of-birth changes a member may make before onboarding completes (default: 3).',
   NULL
  ),

  (
   'seed-declared-anchor-rate-limit-max-per-member',
   '2000-01-01T00:00:00.000Z',
   'declared_anchor_rate_limit_max_per_member', '10',
   '2000-01-01T00:00:00.000Z',
   'Maximum declared former surnames and old emails a member may add per window (default: 10).',
   NULL
  ),

  (
   'seed-declared-anchor-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'declared_anchor_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting declared-anchor additions (default: 60).',
   NULL
  ),

  (
   'seed-link-help-request-rate-limit-max-per-member',
   '2000-01-01T00:00:00.000Z',
   'link_help_request_rate_limit_max_per_member', '3',
   '2000-01-01T00:00:00.000Z',
   'Maximum identity link-help requests a member may raise per window (default: 3).',
   NULL
  ),

  (
   'seed-link-help-request-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'link_help_request_rate_limit_window_minutes', '1440',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting link-help requests (default: 1440).',
   NULL
  ),

  (
   'seed-bootstrap-claim-rate-limit-max-per-member',
   '2000-01-01T00:00:00.000Z',
   'bootstrap_claim_rate_limit_max_per_member', '5',
   '2000-01-01T00:00:00.000Z',
   'Maximum first-administrator bootstrap claim attempts per member per window (default: 5).',
   NULL
  ),

  (
   'seed-bootstrap-claim-rate-limit-max-per-ip',
   '2000-01-01T00:00:00.000Z',
   'bootstrap_claim_rate_limit_max_per_ip', '5',
   '2000-01-01T00:00:00.000Z',
   'Maximum bootstrap claim attempts per source IP per window (default: 5).',
   NULL
  ),

  (
   'seed-bootstrap-claim-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'bootstrap_claim_rate_limit_window_minutes', '60',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting bootstrap claim attempts (default: 60).',
   NULL
  ),

  (
   'seed-member-search-rate-limit-max-per-member',
   '2000-01-01T00:00:00.000Z',
   'member_search_rate_limit_max_per_member', '30',
   '2000-01-01T00:00:00.000Z',
   'Maximum member searches per member per window (default: 30).',
   NULL
  ),

  (
   'seed-member-search-rate-limit-max-per-ip',
   '2000-01-01T00:00:00.000Z',
   'member_search_rate_limit_max_per_ip', '60',
   '2000-01-01T00:00:00.000Z',
   'Maximum member searches per source IP per window (default: 60).',
   NULL
  ),

  (
   'seed-member-search-rate-limit-window-minutes',
   '2000-01-01T00:00:00.000Z',
   'member_search_rate_limit_window_minutes', '1',
   '2000-01-01T00:00:00.000Z',
   'Fixed window in minutes for counting member searches (default: 1).',
   NULL
  ),

  (
   'seed-group-email-rate-limit-per-hour',
   '2000-01-01T00:00:00.000Z',
   'group_email_rate_limit_per_hour', '30',
   '2000-01-01T00:00:00.000Z',
   'Maximum messages one member may post to one group per hour; an abuse ceiling set well above what a live debate needs (default: 30).',
   NULL
  ),

  (
   'seed-media-page-size',
   '2000-01-01T00:00:00.000Z',
   'media_page_size', '24',
   '2000-01-01T00:00:00.000Z',
   'Items per page on every paged media surface: Browse Media, named galleries and the member-galleries list; valid 12 to 96 (default: 24).',
   NULL
  );

-- ---------------------------------------------------------------------------
-- DISCIPLINE GAMES
-- The starting list of contested games. Every game admits open and women's
-- divisions and all four classes, because a sanctioned event offers Women's and
-- Intermediate divisions alongside Open in every category and class is
-- self-selected. Doubles, and mixed with it, are admitted where the game is
-- played in pairs. IFPA ratifies the list through the published competition
-- rules; a correction is a change to these rows.
-- Columns: id, discipline_category, name, sort_order, then the flags singles,
-- doubles, open, women, mixed, novice, intermediate, open class, masters.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO discipline_games
  (id, created_at, created_by, updated_at, updated_by, version,
   discipline_category, name, sort_order,
   allows_singles, allows_doubles, allows_open, allows_women, allows_mixed,
   allows_novice, allows_intermediate, allows_open_class, allows_masters)
VALUES
  ('game_footbag_net',         '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'net',          'Footbag Net',        1,  1, 1, 1, 1, 1, 1, 1, 1, 1),
  ('game_footbag_golf',        '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'golf',         'Footbag Golf',       1,  1, 1, 1, 1, 1, 1, 1, 1, 1),
  ('game_routines',            '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Routines',           1,  1, 1, 1, 1, 1, 1, 1, 1, 1),
  ('game_30_second_shred',     '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    '30 Second Shred',    2,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_sick_3',              '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Sick 3',             3,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_sick_trick',          '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Sick Trick',         4,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_circle',              '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Circle',             5,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_battle',              '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Battle',             6,  1, 1, 1, 1, 1, 1, 1, 1, 1),
  ('game_last_man_standing',   '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Last Man Standing',  7,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_request',             '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'freestyle',    'Request',            8,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_2_square',            '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'x_square',     '2-Square',           1,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_4_square',            '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'x_square',     '4-Square',           2,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_5_square',            '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'x_square',     '5-Square',           3,  1, 0, 1, 1, 0, 1, 1, 1, 1),
  ('game_timed_consecutives',  '2000-01-01T00:00:00.000Z', 'system', '2000-01-01T00:00:00.000Z', 'system', 1, 'consecutives', 'Timed Consecutives', 1,  1, 1, 1, 1, 1, 1, 1, 1, 1);

-- =============================================================================
-- SECTION 24: LEGACY DATA MIGRATION TABLES
-- =============================================================================

-- Permanent operational table: live club membership for members.
-- Written at legacy claim time, by admin, or by member self-service. Never dropped.
CREATE TABLE member_club_affiliations (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  member_id  TEXT NOT NULL REFERENCES members(id),
  club_id    TEXT NOT NULL REFERENCES clubs(id),
  is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0,1)),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  source     TEXT NOT NULL DEFAULT 'legacy_claim'
    CHECK (source IN ('legacy_claim','admin','member_self_service')),

  UNIQUE(member_id, club_id)
);

CREATE INDEX idx_member_club_affiliations_member ON member_club_affiliations(member_id);
CREATE INDEX idx_member_club_affiliations_club   ON member_club_affiliations(club_id);
-- Three-current-club cap: at most three is_current=1 rows per member.
-- Service-enforced (ClubService count-before-insert, matching the
-- 5-leader-cap pattern). Partial unique index was dropped because
-- SQLite partial unique indexes only enforce N=1.
-- Primary club: at most one is_primary=1 row per member among current affiliations.
CREATE UNIQUE INDEX ux_member_club_affiliations_one_primary
  ON member_club_affiliations(member_id)
  WHERE is_primary = 1 AND is_current = 1;

-- Crowdsource club-viability signals collected on the onboarding wizard's
-- own-affiliation cards and (future) from club-detail and dashboard
-- surfaces. Append-only: one row per member per club per source stage. The
-- crowdsource_club_viability predicate (A_Periodic_Club_Cleanup) aggregates
-- these rows at evaluation time; "not_sure" responses contribute no signal
-- to any gate.
-- A row is either club-keyed (club_id set; feeds the viability gates) or
-- candidate-keyed (club_id NULL; an activity answer about a club candidate
-- that has no live clubs row yet, surfaced on the admin cleanup queue's
-- candidate-flag group). Promoting the candidate stamps club_id onto its
-- candidate-keyed rows, moving them from the second class to the first, so
-- a vote is never counted on both surfaces.
CREATE TABLE club_viability_signals (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  member_id TEXT NOT NULL REFERENCES members(id),
  club_id   TEXT REFERENCES clubs(id),

  -- The onboarding wizard is the only surface that collects activity
  -- signals, and its activity question offers exactly two answers, so the
  -- vocabulary admits nothing another surface or a wider answer set would
  -- write.
  source_stage TEXT NOT NULL
    CHECK (source_stage IN ('stage1a_contact','stage1b_affiliated')),

  activity_signal TEXT NOT NULL
    CHECK (activity_signal IN ('active','not_active')),

  source_entity_type TEXT,
  source_entity_id   TEXT,

  CHECK (
    club_id IS NOT NULL
    OR (source_entity_type = 'legacy_club_candidate' AND source_entity_id IS NOT NULL)
  )
);

CREATE INDEX idx_club_viability_signals_club   ON club_viability_signals(club_id);
CREATE INDEX idx_club_viability_signals_member ON club_viability_signals(member_id);

-- Member-authored club insight notes, collected by the onboarding wizard's
-- club step. The two fixed answers (is this your club, is it still active)
-- cannot express local knowledge such as "this club merged into another one"
-- or "the organizer moved away", so the step also invites free text about the
-- club being asked about or about any club in the member's area. The note is
-- evidence for the admin cleanup queue and renders on that surface only:
-- never on a public page, never on a member-facing one.
--
-- club_id and the source-entity pair are both optional here, unlike the
-- activity signal above: a note about clubs in the member's area belongs to
-- no single club, and is read by area rather than by key. note_text is
-- purgeable and clears on account erasure and on the deceased contact scrub,
-- while the row itself survives so the evidence trail keeps its shape.
CREATE TABLE club_insight_notes (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  member_id TEXT NOT NULL REFERENCES members(id),
  club_id   TEXT REFERENCES clubs(id),

  source_stage TEXT NOT NULL
    CHECK (source_stage IN ('onboarding_club_card','onboarding_club_wrapup')),

  note_text TEXT,

  source_entity_type TEXT,
  source_entity_id   TEXT
);

CREATE INDEX idx_club_insight_notes_club   ON club_insight_notes(club_id);
CREATE INDEX idx_club_insight_notes_member ON club_insight_notes(member_id);

-- A member's report, made from a club's public page, that the club is no
-- longer active. Kept apart from club_viability_signals on purpose: onboarding
-- answers feed the rules that make clubs inactive in bulk, while a report only
-- ever reaches an administrator, through the cleanup queue. One row per member
-- per club: reporting again refiles the same row, and a withdrawal or an
-- administrator's dismissal closes it rather than deleting it.
--
-- reported_at is when the standing report was last filed. A sign of life from
-- anyone else after that moment clears the report, so it is the comparison
-- point, distinct from updated_at, which a withdrawal also moves. note_text is
-- purgeable and clears on account erasure and on the deceased contact scrub;
-- it renders on the admin cleanup queue only.
CREATE TABLE club_member_reports (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  club_id     TEXT NOT NULL REFERENCES clubs(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  status      TEXT NOT NULL DEFAULT 'standing'
    CHECK (status IN ('standing','withdrawn','dismissed')),
  reported_at TEXT NOT NULL,
  note_text   TEXT,

  UNIQUE(club_id, member_id)
);

CREATE INDEX idx_club_member_reports_member ON club_member_reports(member_id);

-- Admin cleanup queue resolution tracking. One row per club per predicate
-- resolution. Prevents resolved or parked items from reappearing in the queue.
CREATE TABLE club_cleanup_resolutions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  club_id        TEXT NOT NULL REFERENCES clubs(id),
  predicate_name TEXT NOT NULL,
  resolution     TEXT NOT NULL
    CHECK (resolution IN ('dismissed','parked','demoted','archived')),
  -- Parking carries no deadline, so there is no date to store: a calendar date
  -- would invent urgency nobody asked for. A parked item is not forgotten. It
  -- keeps its own listing and count, it carries who parked it and why, and it
  -- returns to the working queue by itself once evidence about the club arrives
  -- that postdates the park. Changed evidence, not an elapsed window, is the
  -- reason to look again.
  parked_by_member_id TEXT REFERENCES members(id),
  reason_text    TEXT,

  UNIQUE(club_id, predicate_name)
);

CREATE INDEX idx_club_cleanup_resolutions_club ON club_cleanup_resolutions(club_id);

-- Candidate-keyed cleanup resolutions: parked items and terminal flag
-- dismissals for unpromoted legacy_club_candidates in the admin cleanup
-- queue. Mirrors club_cleanup_resolutions (which is keyed to live clubs and
-- cannot hold candidate rows). One row per candidate per queue-item type
-- (predicate_name), so parking a candidate's wizard-flag item never hides its
-- promotable item, and vice versa. parked_by_member_id powers the "parked by
-- Admin X" annotation the listing shows.
CREATE TABLE candidate_cleanup_resolutions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  candidate_id   TEXT NOT NULL REFERENCES legacy_club_candidates(id),
  predicate_name TEXT NOT NULL,
  resolution     TEXT NOT NULL
    CHECK (resolution IN ('parked','dismissed')),
  parked_by_member_id TEXT REFERENCES members(id),
  reason_text    TEXT,

  UNIQUE(candidate_id, predicate_name)
);

CREATE INDEX idx_candidate_cleanup_resolutions_candidate
  ON candidate_cleanup_resolutions(candidate_id);

-- Concurrent-admin coordination markers for the cleanup queue. A claim is a
-- visible "claimed by Admin X at time T" hint to other admins, never a lock:
-- it does not block anyone, auto-releases when the item is resolved, and
-- goes stale after 30 minutes (staleness is evaluated in the read query;
-- there is no background process). One claim per item; a re-claim refreshes
-- the marker.
CREATE TABLE club_cleanup_claims (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,

  item_type  TEXT NOT NULL CHECK (item_type IN ('club','candidate')),
  item_id    TEXT NOT NULL,
  claimed_by_member_id TEXT NOT NULL REFERENCES members(id),
  claimed_at TEXT NOT NULL,

  UNIQUE(item_type, item_id)
);

-- Permanent operational table: per-member onboarding-wizard task state.
-- One row per (member_id, task_type). Owned by MemberOnboardingService.
-- Rows persist for the life of the member; completed tasks remain in place
-- so the dashboard widget knows what is outstanding versus done.
CREATE TABLE member_onboarding_tasks (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  member_id    TEXT NOT NULL REFERENCES members(id),
  task_type    TEXT NOT NULL
    CHECK (task_type IN ('personal_details','legacy_claim','club_affiliations')),
  state        TEXT NOT NULL DEFAULT 'pending'
    -- Two states only: a task is outstanding until the member answers it.
    -- Every exit from a wizard task is an explicit answer, so there is no
    -- skip, no dismissal, and no paused state to park a task in.
    CHECK (state IN ('pending','completed')),
  completed_at TEXT,
  -- legacy_claim row only. How many times the member changed their date of
  -- birth while onboarding, capped by onboarding_birth_date_change_max so the
  -- date cannot be used to probe old accounts. NULL means none.
  birth_date_changes INTEGER CHECK (birth_date_changes IS NULL OR birth_date_changes >= 0),
  -- legacy_claim row only. When answering "I had one but cannot find it"
  -- opened the one last attempt at the match. Set once, by that answer; the
  -- attempt stays open until the member holds an account or a record or
  -- onboarding completes. NULL means it was never opened.
  last_attempt_opened_at TEXT,
  -- legacy_claim and club_affiliations rows. The answers this step holds that
  -- reach beyond the member's own account (a claim; club cards, activity
  -- answers and notes), kept here as JSON until the last onboarding task is
  -- answered, when one transaction writes them all. A prospective member is
  -- not a member, so nothing they answer may land in a shared table before
  -- then. Cleared when applied. NULL means nothing is held.
  answer_json TEXT,

  UNIQUE(member_id, task_type)
);

CREATE INDEX idx_member_onboarding_tasks_member ON member_onboarding_tasks(member_id);

CREATE TABLE member_declared_anchors (
  id           TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  member_id    TEXT NOT NULL REFERENCES members(id),
  anchor_type  TEXT NOT NULL CHECK (anchor_type IN ('former_surname','old_email')),
  anchor_value TEXT NOT NULL,
  UNIQUE(member_id, anchor_type, anchor_value)
);
CREATE INDEX idx_member_declared_anchors_member ON member_declared_anchors(member_id);

-- Permanent archival table: one row per imported legacy account from the old
-- footbag.org mirror or the legacy webmaster's data dump. Identified by the legacy
-- site's user-account id (legacy_member_id), which is also the external
-- namespace pointer carried by members.legacy_member_id and
-- historical_persons.legacy_member_id. Rows are never deleted. Claim marks
-- (sets claimed_by_member_id + claimed_at) but does not remove the row; PII
-- purge of the claiming member clears both claim fields so the legacy account
-- becomes claimable again. See DD §2.4.
--
-- Tier mapping at claim time: legacy honors (is_hof, is_bap) and any other
-- evidence from the legacy record are evaluated by claim-time service logic,
-- which writes a single member_tier_grants row with reason_code
-- 'legacy.claim_tier_grant'. No permanent legacy-tier columns are retained on
-- this table; the canonical lifetime tier lives in member_tier_grants.
CREATE TABLE legacy_members (
  legacy_member_id TEXT PRIMARY KEY,

  -- Legacy identifiers from the old-site namespace
  legacy_user_id   TEXT,
  -- A legacy account could hold up to three email addresses (a primary plus two
  -- secondary). A claimant's login email and each declared old email match
  -- against all three, so someone who reaches the platform under a secondary
  -- address still links to their legacy record.
  legacy_email     TEXT,
  legacy_email2    TEXT,
  legacy_email3    TEXT,

  -- Profile snapshot from mirror/dump (immutable post-import)
  real_name                TEXT,
  display_name             TEXT,
  display_name_normalized  TEXT,
  city                     TEXT,
  region                   TEXT,
  country                  TEXT,
  bio                      TEXT,
  birth_date               TEXT,
  street_address           TEXT,
  postal_code              TEXT,
  ifpa_join_date           TEXT,
  first_competition_year   INTEGER,

  -- Honor flags from mirror/dump
  is_hof          INTEGER NOT NULL DEFAULT 0 CHECK (is_hof IN (0,1)),
  is_bap          INTEGER NOT NULL DEFAULT 0 CHECK (is_bap IN (0,1)),
  legacy_is_admin INTEGER NOT NULL DEFAULT 0 CHECK (legacy_is_admin IN (0,1)),

  -- Paid-history evidence from the legacy IFPA membership/payment record, read by
  -- the claim-time tier grant. The loader populates them; default 0 means the
  -- account holds no such paid standing (one with only honors grants on honors).
  legacy_ever_paid_tier2 INTEGER NOT NULL DEFAULT 0 CHECK (legacy_ever_paid_tier2 IN (0,1)),
  legacy_ever_paid_tier1_lifetime INTEGER NOT NULL DEFAULT 0 CHECK (legacy_ever_paid_tier1_lifetime IN (0,1)),
  legacy_tier1_annual_active_at_cutover INTEGER NOT NULL DEFAULT 0 CHECK (legacy_tier1_annual_active_at_cutover IN (0,1)),
  -- A director sitting on the legacy Board of Directors roster at cutover, set
  -- only when that roster is current (it carries the CTO seat). The claim reads it
  -- to grant board standing and Tier 3.
  legacy_was_board_at_cutover INTEGER NOT NULL DEFAULT 0 CHECK (legacy_was_board_at_cutover IN (0,1)),

  -- Import audit
  import_source TEXT,                 -- 'legacy_site_data' (member load) | 'system_fixture' (platform-seeded stand-in) | 'test' (test persona)
  imported_at   TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,

  -- Claim state (set on M_Claim_Legacy_Account completion, cleared on PII purge)
  claimed_by_member_id TEXT REFERENCES members(id) ON DELETE NO ACTION,
  claimed_at           TEXT,

  -- Claim invariant: both NULL, or both set
  CHECK (
    (claimed_by_member_id IS NULL     AND claimed_at IS NULL) OR
    (claimed_by_member_id IS NOT NULL AND claimed_at IS NOT NULL)
  )
);

-- At most one live member can own a given legacy account.
CREATE UNIQUE INDEX ux_legacy_members_claimed_by
  ON legacy_members(claimed_by_member_id)
  WHERE claimed_by_member_id IS NOT NULL;

-- Claim-flow lookup indexes: claim matching reads legacy_email (and its two
-- secondary columns) and the date of birth. The legacy_user_id index only
-- keeps old-site usernames unique; usernames are not a claim matching key.
-- The email columns are non-unique: one address may legitimately appear as the
-- primary on one account and a secondary on another, and cross-account email
-- uniqueness (an address must not identify two different legacy accounts) is
-- guaranteed a-priori by the legacy-data validation gate before matching runs,
-- not by the DB. A still-colliding address is the match-time ambiguity backstop:
-- the claim lookup returns multiple rows and surfaces no auto candidate.
CREATE INDEX idx_legacy_members_legacy_email
  ON legacy_members(legacy_email)
  WHERE legacy_email IS NOT NULL;
CREATE INDEX idx_legacy_members_legacy_email2
  ON legacy_members(legacy_email2)
  WHERE legacy_email2 IS NOT NULL;
CREATE INDEX idx_legacy_members_legacy_email3
  ON legacy_members(legacy_email3)
  WHERE legacy_email3 IS NOT NULL;
CREATE UNIQUE INDEX ux_legacy_members_legacy_user_id
  ON legacy_members(legacy_user_id)
  WHERE legacy_user_id IS NOT NULL;
-- Surname-plus-date-of-birth matching reads the accounts carrying one exact date.
CREATE INDEX idx_legacy_members_birth_date
  ON legacy_members(birth_date)
  WHERE birth_date IS NOT NULL;


-- Migration-only staging table: normalized mirror-derived club identities.
-- May be dropped once all bootstrap decisions are finalized and no staging
-- review is pending.
CREATE TABLE legacy_club_candidates (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  legacy_club_key  TEXT NOT NULL,
  display_name     TEXT NOT NULL,
  city             TEXT,
  region           TEXT,
  country          TEXT,
  -- Live-content carry-forward: published onto the clubs row when the
  -- candidate is promoted (description as-is; external_url only after it
  -- passes URL verification). NULL until the enrichment loader supplies
  -- them from the mirror extraction.
  description      TEXT,
  external_url     TEXT,
  confidence_score REAL,
  mapped_club_id   TEXT REFERENCES clubs(id),
  bootstrap_eligible INTEGER NOT NULL DEFAULT 0 CHECK (bootstrap_eligible IN (0,1)),
  classification     TEXT NOT NULL CHECK (classification IN ('pre_populate','onboarding_visible','dormant','junk')),
  -- Terminal cleanup lifecycle, carried on the candidate row itself so that
  -- "every non-junk candidate has reached a terminal state" (the condition
  -- for retiring this table) is checkable from the rows alone. NULL while
  -- the candidate is still live in the admin cleanup queue.
  lifecycle_state    TEXT CHECK (lifecycle_state IN ('archived','junk_confirmed')),
  -- When an admin deliberately promoted this candidate into a live club from
  -- the cleanup queue. It is part of the club's record, and the strongest part:
  -- a person looked at the candidate and decided the club is real. The
  -- viability rules read it exactly as they read an established-at-import
  -- classification, so they never demote a club an admin just created, and a
  -- member who later reports it inactive contradicts the record and reaches an
  -- admin instead of being settled by rule. NULL for a promotion a member
  -- triggered by confirming their own affiliation, which proves the club is
  -- real by producing a live member instead.
  admin_promoted_at  TEXT,

  -- Classification evidence: the substitute-contact marker and the raw rule
  -- inputs below. The derived classification is the only enforcement input the
  -- app reads; the per-rule firing flags are audit provenance that lives in the
  -- classifier's source output, not persisted here.
  contact_signal_substitute_applied INTEGER NOT NULL DEFAULT 0
    CHECK (contact_signal_substitute_applied IN (0,1)),

  -- Rule inputs (years and counts). NULL when the underlying mirror data is absent.
  last_hosted_year                INTEGER,
  max_affiliated_member_last_year INTEGER,
  contact_member_last_year        INTEGER,
  created_year                    INTEGER,
  last_updated_year               INTEGER,
  unique_member_names             INTEGER,
  linkable_member_count           INTEGER,
  ever_hosted INTEGER NOT NULL DEFAULT 0 CHECK (ever_hosted IN (0,1))
);

CREATE UNIQUE INDEX ux_legacy_club_candidates_key
  ON legacy_club_candidates(legacy_club_key);
CREATE INDEX idx_legacy_club_candidates_mapped
  ON legacy_club_candidates(mapped_club_id)
  WHERE mapped_club_id IS NOT NULL;

-- Migration-only staging table: mirror-derived scored person-to-club affiliation suggestions.
-- At least one of historical_person_id or legacy_member_id must be non-NULL.
-- Uniqueness enforced via two partial indexes (not a single UNIQUE) because SQLite
-- treats NULLs as distinct in UNIQUE constraints, which would allow duplicate rows
-- when historical_person_id IS NULL.
-- May be dropped once all affiliation suggestions are resolved.
CREATE TABLE legacy_person_club_affiliations (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  historical_person_id     TEXT REFERENCES historical_persons(person_id),
  legacy_member_id         TEXT REFERENCES legacy_members(legacy_member_id) ON DELETE NO ACTION,
  legacy_club_candidate_id TEXT NOT NULL REFERENCES legacy_club_candidates(id),
  inferred_role            TEXT NOT NULL
    CHECK (inferred_role IN ('member','contact','leader','co-leader')),
  confidence_score         REAL,
  resolution_status        TEXT NOT NULL DEFAULT 'pending'
    CHECK (resolution_status IN (
      'pending','confirmed_current','former_only','not_mine',
      'needs_review','promoted','rejected','superseded'
    )),
  resolved_club_id TEXT REFERENCES clubs(id),
  display_name     TEXT,
  notes            TEXT,

  CHECK(historical_person_id IS NOT NULL OR legacy_member_id IS NOT NULL),
  -- Wizard contract: a row marked 'confirmed_current' MUST carry a
  -- resolved_club_id pointing at the live clubs row. The onboarding wizard
  -- transitions rows from 'pending' to 'confirmed_current' and stamps
  -- resolved_club_id in the same UPDATE (ClubService.confirmAffiliation).
  -- Leadership promotion is the separate ClubService.claimLeadership path
  -- against club_bootstrap_leaders. This CHECK locks the contract at the
  -- schema layer so a future wizard bug can't leave a half-promoted row.
  CHECK (
    resolution_status != 'confirmed_current'
    OR resolved_club_id IS NOT NULL
  )
);

CREATE INDEX idx_legacy_person_club_affiliations_member
  ON legacy_person_club_affiliations(legacy_member_id)
  WHERE legacy_member_id IS NOT NULL;
CREATE INDEX idx_legacy_person_club_affiliations_person
  ON legacy_person_club_affiliations(historical_person_id)
  WHERE historical_person_id IS NOT NULL;
CREATE INDEX idx_legacy_person_club_affiliations_resolution
  ON legacy_person_club_affiliations(resolution_status);
-- Uniqueness by historical_person_id when known.
CREATE UNIQUE INDEX ux_lpca_by_person
  ON legacy_person_club_affiliations(historical_person_id, legacy_club_candidate_id, inferred_role)
  WHERE historical_person_id IS NOT NULL;
-- Uniqueness by legacy_member_id whenever legacy_member_id is present.
-- The original WHERE clause also required historical_person_id IS NULL, which
-- left a gap when both columns were set: ux_lpca_by_person enforced
-- (person, candidate, role) uniqueness but allowed two rows with the same
-- (legacy_member, candidate, role) provided their historical_person_id values
-- differed. Dropping the historical_person_id-IS-NULL clause closes the gap.
CREATE UNIQUE INDEX ux_lpca_by_member
  ON legacy_person_club_affiliations(legacy_member_id, legacy_club_candidate_id, inferred_role)
  WHERE legacy_member_id IS NOT NULL;

-- Operational table (migration-origin): provisional legacy leadership for bootstrapped clubs.
-- Does not grant live club-management permissions.
-- legacy_member_id is NOT NULL: it is the stable identifier that survives deletion of the
-- imported placeholder row after a successful claim.
-- imported_member_id is ON DELETE SET NULL for the same reason.
-- May be dropped only after all rows reach a terminal state (claimed, superseded, rejected).
CREATE TABLE club_bootstrap_leaders (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  club_id            TEXT NOT NULL REFERENCES clubs(id),
  imported_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  claimed_member_id  TEXT REFERENCES members(id),
  legacy_member_id   TEXT NOT NULL,
  role               TEXT NOT NULL CHECK (role IN ('leader','co-leader')),
  confidence_score   REAL,
  status             TEXT NOT NULL DEFAULT 'provisional'
    CHECK (status IN ('provisional','claimed','superseded','rejected')),
  claim_confirmed_at TEXT,
  notes              TEXT,

  UNIQUE(club_id, legacy_member_id, role)
);

CREATE INDEX idx_club_bootstrap_leaders_club   ON club_bootstrap_leaders(club_id);
CREATE INDEX idx_club_bootstrap_leaders_member ON club_bootstrap_leaders(imported_member_id);
CREATE INDEX idx_club_bootstrap_leaders_status ON club_bootstrap_leaders(status);

-- Per-signal evidence rows backing the combination-gate classification of
-- club bootstrap leaders. One row per (bootstrap_leader_id, signal_type).
-- Structural signals participate in the strong/weak/none gates; modifiers
-- are context-only (wizard display + admin sort) and never change the
-- classification.
CREATE TABLE club_bootstrap_leader_signals (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,

  bootstrap_leader_id TEXT NOT NULL REFERENCES club_bootstrap_leaders(id) ON DELETE CASCADE,
  signal_type         TEXT NOT NULL CHECK (signal_type IN (
    'listed_contact','affiliation','hosting','roster','mirror_text',
    'tier_signal','recent_activity','geographic_alignment'
  )),
  signal_payload_json TEXT NOT NULL,
  is_present          INTEGER NOT NULL CHECK (is_present IN (0,1)),
  source              TEXT NOT NULL,

  UNIQUE(bootstrap_leader_id, signal_type)
);

CREATE INDEX idx_club_bootstrap_leader_signals_leader
  ON club_bootstrap_leader_signals(bootstrap_leader_id);

-- =============================================================================
-- NAME-MATCHING UTILITIES (permanent, not migration-only)
-- =============================================================================

-- name_variants
--
-- Name-equivalence pairs that support auto-link matching at claim and
-- registration time. Seeded at migration from mirror-mined pairs (~290 known
-- variants in the legacy HTML). Remains live post-cutover so admins and
-- members may record additional equivalences as they surface.
--
-- Relation semantics: symmetric. Storing ('robert', 'bob') means the two
-- forms are treated as the same name for matching purposes; lookups must
-- check both columns. Do not insert both directions (enforced by the
-- PRIMARY KEY plus the self-pair CHECK).
--
-- Normalization: every inserted value and every lookup input is normalized
-- by the application to NFKC + lowercase + whitespace-collapse + trim before
-- it reaches this table. The table stores only the normalized forms.
--
-- Not prefixed `legacy_*`: this is a permanent name-matching utility, not
-- migration-only staging. Compare with `legacy_club_candidates`, which
-- resolves into `clubs` at State 2 and is archival thereafter. Name variants
-- have no resolution step; the pairs themselves are the permanent artifact.
CREATE TABLE name_variants (
  canonical_normalized TEXT NOT NULL,
  variant_normalized   TEXT NOT NULL,
  source               TEXT NOT NULL DEFAULT 'mirror_mined'
                         CHECK (source IN ('mirror_mined', 'admin_added', 'member_submitted')),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  PRIMARY KEY (canonical_normalized, variant_normalized),
  CHECK (canonical_normalized <> variant_normalized),
  CHECK (length(canonical_normalized) > 0),
  CHECK (length(variant_normalized)   > 0)
);

CREATE INDEX idx_name_variants_variant ON name_variants(variant_normalized);

-- Generic given-name shortenings (Dave/David, Mike/Michael, etc.).
-- Distinct from name_variants: these are not person-specific aliases but
-- universal first-name equivalences applied at matching time.
-- Curated source: inputs/curated/given_name_variants.csv.
CREATE TABLE given_name_variants (
  short_form_normalized TEXT NOT NULL,
  long_form_normalized  TEXT NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  PRIMARY KEY (short_form_normalized, long_form_normalized),
  CHECK (short_form_normalized <> long_form_normalized),
  CHECK (length(short_form_normalized) > 0),
  CHECK (length(long_form_normalized)  > 0)
);

-- =============================================================================
-- FREESTYLE DOMAIN LAYER
-- Additive tables. No existing tables are modified.
-- Canonical results remain authoritative for placements.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- freestyle_records
--
-- Verified or probable per-trick best performances, sourced from the passback
-- records pipeline. Each row is a current record for a specific trick.
--
-- record_type values (passback source):
--   trick_consecutive       — best consecutive completions of the trick
--   trick_consecutive_dex   — best consecutive completions, dex variant
--   trick_consecutive_juggle — best consecutive juggle variant
--
-- confidence → public visibility:
--   verified    — fully public
--   probable    — visible with disclaimer (passback 'medium' maps here)
--   provisional — not surfaced publicly (passback 'low' maps here)
--   disputed    — not surfaced publicly
--
-- person_id is nullable: unresolved players use display_name only.
-- CHECK enforces at least one of person_id or display_name is present.
-- ---------------------------------------------------------------------------
CREATE TABLE freestyle_records (
  id              TEXT PRIMARY KEY,
  record_type     TEXT NOT NULL,
  person_id       TEXT REFERENCES historical_persons(person_id),
  display_name    TEXT,
  trick_name      TEXT,    -- common trick name (e.g. "Alpine Blurry Whirl")
  sort_name       TEXT,    -- canonical structured name (e.g. "Stepping Whirl (op) (ducking)")
  adds_count      INTEGER, -- number of adds on the trick; NULL if not applicable
  value_numeric   REAL,
  value_text      TEXT,
  achieved_date   TEXT,    -- ISO date YYYY-MM-DD (may be approximate; see date_precision)
  date_precision  TEXT NOT NULL DEFAULT 'day'
    CHECK (date_precision IN ('day', 'month', 'year', 'approximate')),
  source          TEXT NOT NULL,
  confidence      TEXT NOT NULL
    CHECK (confidence IN ('verified', 'probable', 'provisional', 'disputed')),
  video_url       TEXT,
  video_timecode  TEXT,    -- e.g. "1:43" timestamp within the video
  notes           TEXT,
  -- Curator review: set while the record name's canonical trick identity is an
  -- open question. The records page shows it as a "Needs curator review" status
  -- and links the record to no trick while it is set. NULL = not under review.
  curator_review_note TEXT,
  superseded_by   TEXT REFERENCES freestyle_records(id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  CHECK (person_id IS NOT NULL OR display_name IS NOT NULL)
);

CREATE INDEX idx_freestyle_records_person
  ON freestyle_records(person_id);
CREATE INDEX idx_freestyle_records_type_confidence
  ON freestyle_records(record_type, confidence);

-- =============================================================================
-- CONSECUTIVE KICKS DOMAIN LAYER
-- Additive tables. No existing tables are modified.
-- Source: legacy_data/inputs/curated/records/consecutives_records.csv
-- =============================================================================

-- ---------------------------------------------------------------------------
-- consecutive_kicks_records
--
-- WFA-sanctioned consecutive kicks records. Covers four sections:
--   Official World Records   — 12 current WFA world records with event details
--   Highest Official Scores  — elite ranked lists (20000+ clubs, timed top-10)
--   World Record Progression — full progression history per record type
--   Milestone Firsts         — first player to reach milestone kick counts
--
-- id is the stable surrogate primary key, so an admin edit path and its audit
-- trail key on an identity that never changes. sort_order is the display
-- position, derived from the source CSV and encoding section+subsection ordering
-- (100s=Singles 20K+, 200s=Timed, 300s=Doubles, 400s=Official WR,
-- 500s–1200s=Progression, 1300s=Milestones); it stays unique but is mutable
-- (an admin may reorder rows), so it is not the identity.
-- ---------------------------------------------------------------------------
CREATE TABLE consecutive_kicks_records (
  id          TEXT PRIMARY KEY,
  sort_order  INTEGER NOT NULL UNIQUE,   -- display position (mutable); formerly the primary key
  section     TEXT NOT NULL,    -- Highest Official Scores | Official World Records | World Record Progression | Milestone Firsts
  subsection  TEXT NOT NULL,
  discipline  TEXT NOT NULL,    -- Open Singles | Women's Singles | Open Doubles | Women's Doubles | etc.
  year        TEXT,             -- year of record (progression rows only)
  rank        INTEGER,          -- rank within subsection (ranked-list rows only)
  player_1    TEXT,
  player_2    TEXT,
  score       INTEGER,          -- kicks count (NULL for some milestone-firsts rows without score)
  note        TEXT,
  event_date  TEXT,             -- ISO or raw text from source
  event_name  TEXT,
  location    TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX idx_consecutive_kicks_section
  ON consecutive_kicks_records(section, sort_order);

-- =============================================================================
-- FREESTYLE TRICK DICTIONARY
-- Loaded by legacy_data/event_results/scripts/17_load_trick_dictionary.py
-- Source: legacy_data/inputs/noise/tricks.csv (74 tricks)
-- Keyed on slug (lowercase-underscore canonical name); separate from freestyle_records.
-- =============================================================================

CREATE TABLE freestyle_tricks (
  slug            TEXT PRIMARY KEY,                -- e.g. 'blurry_whirl'
  canonical_name  TEXT NOT NULL,                   -- e.g. 'blurry whirl'
  adds            TEXT,                            -- numeric ADD value or 'modifier'
  base_trick      TEXT,                            -- immediate base trick name (may equal canonical_name)
  trick_family    TEXT,                            -- family grouping slug (= base_trick for compounds, self for base tricks)
  category        TEXT,                            -- 'dex' | 'body' | 'set' | 'compound' | 'modifier' (no CHECK; broad/inclusive)
  description     TEXT,                            -- from notes column in tricks.csv
  aliases_json    TEXT,                            -- JSON array of alias strings; DEPRECATED — see freestyle_trick_aliases
  notation        TEXT,                            -- Jobs notation (semantic), opaque text from sources
  operational_notation TEXT,                       -- Set-arc operational notation (execution mechanics; FootbagMoves-style). Independent of `notation` (semantic Jobs notation). Curator-authored or curator-reviewed FM-derived. NEVER read by parser; NEVER overrides editorial truth. Renders in the trick-detail "Set notation (operational)" section when populated.
  operational_notation_source TEXT,                -- Free-form curator-authored provenance/citation for operational_notation. Renders as a muted italic line beneath the notation block. Supports three real states (FM curator-reviewed / IFPA-authored / FM alternative-reading) plus ontology-conflict transparency notes (e.g. blur "Blurry Mirage" vs IFPA "Stepping Paradox Mirage"). Omitted entirely from the page when null. NEVER read by parser; presentation-layer only.
  review_status   TEXT NOT NULL DEFAULT 'curated', -- v2.1: 'curated' | 'scraped' | 'expert_reviewed' | 'pending' (no CHECK)
  -- Written by the dictionary loaders and read by nothing. The application does
  -- not consult it, and the admin control that set it was removed once that was
  -- established, because a curator setting it changed nothing a reader saw.
  --
  -- It is NOT the public core set. That set is the twelve Passback foundation
  -- tricks, held in code and used by the mosaic and the atom-versus-compound
  -- rendering decision. This column was filled from a different list with a
  -- different scope: the base dex, body and set primitives, which includes
  -- clipper, guay, pixie and fairy and omits toe stall, clipper stall and orbit.
  -- The two lists answer different questions and are deliberately not reconciled.
  is_core         INTEGER NOT NULL DEFAULT 0,      -- unused by the application; see above
  is_active       INTEGER NOT NULL DEFAULT 1,      -- v2.1: 0 hides from public listings (used for review_status='pending' rows)
  sort_order      INTEGER NOT NULL DEFAULT 0,      -- load order from source CSV
  loaded_at       TEXT NOT NULL,
  updated_at      TEXT,                            -- v2.1: populated by loaders on row update; nullable on first insert

  -- ── UX3 editorial prose + featured-media columns ─────────────────────────
  -- Curator-authored editorial prose backing the universal-shell template
  -- (src/views/freestyle/trick-shell.hbs) UX2-tier rendering. Service-layer
  -- shaping pre-splits prose paragraphs and exposes them via
  -- FreestyleTrickContent.ux2Pilot. All columns nullable; section render gates
  -- on column presence so sparse rows continue to render cleanly. Replaces the
  -- prior service-layer UX2_PILOT_RAW constant.
  short_description    TEXT,                       -- one-sentence elevator pitch rendered in the hero
  execution_summary    TEXT,                       -- plain-English mechanics; multi-paragraph (split by service on \n\n)
  learning_notes       TEXT,                       -- gotchas + progression tips; multi-paragraph
  prerequisite_notes   TEXT,                       -- prereq prose; falls back to "Previous Tricks" anchor when absent
  -- Phonetic respelling for tricks with non-obvious pronunciation (e.g. guay =
  -- "gwhy"). Nullable; rendered as a compact fact chip when present. Recovered
  -- from the legacy footbag.org moves2 Pronunciation field, then curator-expanded.
  pronunciation        TEXT,

  -- ── Curator-set facts that shape the trick page and the browse ────────────
  -- Each is set by a curator on the trick's edit page; NULL is the ordinary
  -- state and changes nothing.
  about_derivatives    TEXT,                       -- one line naming the trick's major higher-ADD derivatives, in the page's opening; NULL = none shown
  about_naming_note    TEXT,                       -- why a community name is kept out of the alias line, in the page's opening; NULL = none shown
  -- The trick this one reverses, by slug. The page shows the reverse-pair
  -- formula, rev(0) plus the base, with the base's own ADD and a link to it.
  -- NULL = this trick is not shown as the reverse of another.
  reverse_pair_base    TEXT,
  -- The public family the browse and the trick page file this trick under,
  -- when it differs from trick_family. It is a slug on the public family list.
  -- trick_family keeps the structural grouping the family filter, related
  -- tricks and family notes read; NULL = the public family is trick_family.
  family_override      TEXT,
  -- What the row is, where it is not a trick a browse should list: a modifier,
  -- an operator, a catch surface, or a row whose role is still under review.
  -- NULL = a trick, listed in the browse views.
  trick_kind           TEXT
    CHECK (trick_kind IS NULL OR trick_kind IN ('modifier', 'operator', 'surface', 'pending-review')),
  -- The one aspect of the trick's definition an open question could still
  -- change: its ADD accounting, its canonical identity, its positional
  -- interpretation, or its exact notation. The trick page shows a short
  -- "Definition under review" notice naming it; every settled fact renders
  -- unchanged. NULL = the definition is settled and no notice shows.
  review_aspect        TEXT
    CHECK (review_aspect IS NULL OR review_aspect IN ('add', 'identity', 'positional', 'notation')),
  -- The terminal trick whose "Tricks that land here" list names this trick, by
  -- slug, and this trick's place in that curated list. The order is authored,
  -- not derived. NULL = not in such a list.
  terminal_cohort          TEXT,
  terminal_cohort_position INTEGER CHECK (terminal_cohort_position IS NULL OR terminal_cohort_position >= 1),
  -- The trick page's Difficulty breakdown, operator by operator, without its
  -- total: the total shown beside it is this row's adds. NULL = no breakdown.
  add_derivation       TEXT,
  -- The operators the trick is built with, as written ("pixie + symposium"). The
  -- page reads it only when the trick has no modifier links, keeping the names
  -- that are registered modifiers. NULL = no fallback modifiers.
  formula_operator     TEXT,
  expanded_notation    TEXT,                       -- the execution notation written out in full, shown under it when it differs; NULL = none
  movement_notation_subtitle  TEXT,                -- a line under the movement notation heading; NULL = none
  execution_notation_subtitle TEXT,                -- a line under the execution notation heading; NULL = none

  -- ── How this row's execution notation was arrived at ─────────────────────
  -- Copied from the ruling the trick was published from, so the claim travels
  -- with the artifact it describes and a published row can be audited without
  -- reading the funnel behind it. Two orthogonal claims: what the notation rests
  -- on, and what was done to produce it. The vocabularies live in a reversible
  -- content module and are validated at the service boundary, the same pair the
  -- adjudication record carries.
  --
  -- All three are NULL on every row that predates the funnel, which is most of
  -- the dictionary: the notation of a trick loaded from a committed file records
  -- no structured provenance, and inventing one would assert a claim nobody
  -- made. operational_notation_source above stays the reader-facing citation
  -- prose and is not replaced by these.
  notation_evidence_basis    TEXT,
  notation_derivation_method TEXT,
  -- The named ratified convention a derivation was made under. It is what makes
  -- the exemplar rule computable: a row derived under a convention is never
  -- independent corroboration for that same convention, and remains ordinary
  -- corroboration for every other. Independence is therefore a relationship
  -- between a row and a convention, computed from these two columns, never
  -- stored as a flag.
  notation_convention_id     TEXT,

  -- ── Who may retire this row ──────────────────────────────────────────────
  -- The producer currently entitled to delete this row, which is not necessarily
  -- whichever process first inserted it: ownership can be transferred between
  -- committed producers when an input moves, and the column records where it
  -- rests now. A producer retires only rows it owns, so no producer's reload can
  -- reach another's rows, and none can reach a curator's.
  --
  -- Three committed producers create trick rows and each owns a different part of
  -- the dictionary, which is why a single committed-or-curator flag cannot gate
  -- retirement: the base dictionary owns a small minority of rows, and a flag
  -- would let its reload delete everything the other two produced.
  --
  -- Enrichment never takes ownership. A producer that updates a row it did not
  -- create leaves this column alone, so the rows the base dictionary creates and
  -- the expert overlay rewrites stay the base dictionary's to retire.
  --
  -- NULL means unclassified, and is the protected default: no producer may retire
  -- a row it cannot prove it owns. A row that cannot be classified with evidence
  -- keeps NULL and simply persists.
  trick_origin_producer TEXT
    CHECK (trick_origin_producer IS NULL OR trick_origin_producer IN
           ('base-dictionary', 'expert-additions', 'footbag-org-pending', 'curator-publication')),

  -- The two claims travel together or not at all: half a provenance says the
  -- notation was accounted for when it was not.
  CHECK ((notation_evidence_basis IS NULL AND notation_derivation_method IS NULL)
         OR (notation_evidence_basis IS NOT NULL AND notation_derivation_method IS NOT NULL)),

  -- The convention belongs to exactly one method and to no other, including a
  -- legacy row that carries no provenance at all. The method is coalesced before
  -- it is compared, because a comparison against NULL yields NULL and a CHECK
  -- that evaluates to NULL passes: written the natural way the constraint would
  -- have a hole exactly where the method is missing.
  CHECK ((COALESCE(notation_derivation_method, '') = 'convention-derivation'
          AND notation_convention_id IS NOT NULL)
         OR (COALESCE(notation_derivation_method, '') <> 'convention-derivation'
             AND notation_convention_id IS NULL)),

  -- A place in a "Tricks that land here" list means nothing without the list.
  CHECK ((terminal_cohort IS NULL) = (terminal_cohort_position IS NULL))
);

CREATE INDEX idx_freestyle_tricks_category      ON freestyle_tricks(category);
CREATE INDEX idx_freestyle_tricks_adds          ON freestyle_tricks(adds);
CREATE INDEX idx_freestyle_tricks_family        ON freestyle_tricks(trick_family);
CREATE INDEX idx_freestyle_tricks_is_active     ON freestyle_tricks(is_active);
CREATE INDEX idx_freestyle_tricks_review_status ON freestyle_tricks(review_status);

-- Public freestyle families: the family roster the dictionary groups tricks under,
-- each family's tier and the teaching text its page reads. Seeded before go-live
-- from the staged curator content, then edited in the family editor. Which tricks
-- belong to a family is not stored here: it is read from each trick's
-- trick_family (or family_override) when a page is shaped.
-- Two levels only: a family is a root (parent_slug NULL) or a branch whose parent
-- is a root family parent. The editor enforces that; the schema keeps the
-- self-parent case out.
CREATE TABLE freestyle_families (
  slug                    TEXT PRIMARY KEY,               -- matches freestyle_tricks.trick_family; never edited
  display_name            TEXT NOT NULL,                  -- the name every page shows
  parent_slug             TEXT REFERENCES freestyle_families(slug), -- NULL = a root family
  tier                    TEXT NOT NULL CHECK (tier IN ('family_parent', 'minor_lineage')),
                                                          -- family_parent = has its own page; minor_lineage = grouped in the browse only
  sort_order              INTEGER NOT NULL,               -- order on the By-family browse; never an identity
  hook                    TEXT,                           -- the line under the family page's title; NULL = none
  description             TEXT,                           -- what the family is, in plain words; NULL = the page's generated sentence
  plain_language_reading  TEXT,                           -- optional one-line reading under the description; NULL = none
  importance              TEXT,                           -- why the family matters; NULL = no section
  how_to_recognize_json   TEXT NOT NULL DEFAULT '[]',     -- JSON array of recognition cues, in order; [] = no section
  related_family_slugs_json TEXT NOT NULL DEFAULT '[]',   -- JSON array of other family slugs, in order; [] = no section
  shared_structure        TEXT,                           -- the structure every member keeps, curator reference only and not shown on public pages; NULL = none
  trick_page_note         TEXT,                           -- the family note on its anchor trick's page; NULL = none
  created_at              TEXT NOT NULL,
  created_by              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  updated_by              TEXT NOT NULL,
  version                 INTEGER NOT NULL DEFAULT 1,
  CHECK (parent_slug IS NULL OR parent_slug <> slug)
);

-- Trick family labels that fold into a family: a trick filed under one of these
-- labels shows under the named family on every public page. A label is never a
-- family's own slug, and folds into one family only (the primary key).
CREATE TABLE freestyle_family_sublabels (
  label        TEXT PRIMARY KEY,                          -- a freestyle_tricks.trick_family value
  family_slug  TEXT NOT NULL REFERENCES freestyle_families(slug),
  created_at   TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX idx_freestyle_family_sublabels_family ON freestyle_family_sublabels(family_slug);

-- Freestyle sets: the sets that begin tricks, each with its own page at
-- /freestyle/sets/<slug> and its entry on the Set Encyclopedia list. Seeded before
-- go-live from the staged curator content, then created and edited in the set
-- editor. The set groups a set_group names, and their text, are page prose kept in
-- code; the editor and the seeder refuse any other group. A set's hashtag is always
-- #set_<slug>, so it is not stored. A set's teaching guide, where it has one, is
-- code too.
CREATE TABLE freestyle_sets (
  slug               TEXT PRIMARY KEY,                    -- lowercase letters, digits, underscores; never edited
  display_name       TEXT NOT NULL,                       -- the name every page shows
  set_group          TEXT NOT NULL,                       -- the encyclopedia group the set is listed under
  sort_order         INTEGER NOT NULL,                    -- order within its group on the list and in sibling navigation; never an identity
  formula            TEXT NOT NULL DEFAULT '',            -- the set's notation; '' = notation pending
  explanation        TEXT NOT NULL,                       -- the plain-language explanation of the set
  related_sets_json  TEXT NOT NULL DEFAULT '[]',          -- JSON array of {"slug","label"} in order; an empty label shows the related set's name
  held_from_list     INTEGER NOT NULL DEFAULT 0 CHECK (held_from_list IN (0, 1)),
                                                          -- 1 = kept off the encyclopedia list while its status is undecided; its page still resolves
  created_at         TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  updated_by         TEXT NOT NULL,
  version            INTEGER NOT NULL DEFAULT 1
);

-- Freestyle glossary terms: the entries of the A to Z glossary at /freestyle/glossary,
-- each with a one-sentence definition. Seeded before go-live from the staged curator
-- content, then added, edited and removed in the glossary editor. The page orders the
-- entries alphabetically when it reads them, so no order is stored.
CREATE TABLE freestyle_glossary_terms (
  slug          TEXT PRIMARY KEY,                -- the anchor suffix: the entry renders at #term-<slug>; never edited
  term          TEXT NOT NULL,                   -- the displayed term, in its established capitalization
  definition    TEXT NOT NULL,                   -- one plain sentence
  aliases_json  TEXT NOT NULL DEFAULT '[]',      -- JSON array of other spellings and abbreviations, in display order
  more_href     TEXT,                            -- the deeper-material link, a path on this site; NULL = none
  more_label    TEXT,                            -- the deeper link's label; set exactly when more_href is set
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  CHECK ((more_href IS NULL) = (more_label IS NULL))
);

-- Modifier reference table — loaded from trick_modifiers.csv, and edited in the
-- modifier editor. It is the single home of each modifier's ADD.
-- Each modifier applies a flat ADD bonus to any base trick. The
-- add_bonus_rotational column is currently set equal to add_bonus for every
-- modifier; the historical rotational-base differential is retired.
-- NOT a duplicate of freestyle_tricks modifier rows — this table carries the ADD rules.
CREATE TABLE freestyle_trick_modifiers (
  slug                  TEXT PRIMARY KEY,          -- e.g. 'blurry'
  modifier_name         TEXT NOT NULL,             -- e.g. 'blurry'
  add_bonus             INTEGER NOT NULL,          -- ADD this modifier adds to a base trick
  add_bonus_rotational  INTEGER NOT NULL,          -- historical rotational column; currently equal to add_bonus for every modifier
  modifier_type         TEXT NOT NULL,             -- 'body' | 'set' | 'rotational-qualifier' (no CHECK; v2.1 expanded for Gyro)
  notes                 TEXT,
  beginner_note         TEXT,                      -- one plain-English sentence shown beside the modifier in a trick page's facts block; NULL = none shown
  browse_group          TEXT,                      -- the browse-by-modifier group the modifier is listed under; the groups and their headings are page prose in code; NULL = the catch-all group
  browse_order          INTEGER,                   -- position within its browse group; NULL = after every positioned modifier
  browse_full_section   INTEGER NOT NULL DEFAULT 0 CHECK (browse_full_section IN (0, 1)),
                                                   -- 1 = a full section of its own in the browse-by-modifier view
  loaded_at             TEXT NOT NULL
);

-- Freestyle operators: what each operator is, as the operators page, the modifier
-- pages and the reference pages state it, and where the operators page lists it.
-- Seeded before go-live from the staged curator content, then added and edited in
-- the operator editor; never deleted. An operator holds no ADD: a modifier's ADD
-- lives only in freestyle_trick_modifiers, and an operator whose slug equals a
-- modifier's describes that modifier. The operators page's groups and their
-- headings are page prose kept in code; the editor and the seeder refuse any other
-- group.
CREATE TABLE freestyle_operators (
  slug                  TEXT PRIMARY KEY,                -- lowercase letters, digits, underscores; never edited
  name                  TEXT NOT NULL,                   -- the name the pages show
  kind                  TEXT NOT NULL CHECK (kind IN ('core', 'set', 'body', 'compound-set', 'compound-body', 'historical-nickname', 'quantifier')),
  definition            TEXT NOT NULL,                   -- one sentence saying what the operator is
  decomposition         TEXT,                            -- the operator's settled decomposition; NULL = none settled
  decomposition_note    TEXT,                            -- a note shown under the decomposition; NULL = none
  worked_examples_json  TEXT NOT NULL DEFAULT '[]',      -- JSON array of worked-example lines, in order
  source_note           TEXT,                            -- where the entry's content comes from; NULL = none shown
  confirmation_pending  INTEGER NOT NULL DEFAULT 0 CHECK (confirmation_pending IN (0, 1)),
                                                         -- 1 = still awaits a curator's confirmation
  page_group            TEXT,                            -- the operators-page group it is listed under; NULL = not listed there
  page_order            INTEGER,                         -- position within its page group; set exactly when page_group is set
  created_at            TEXT NOT NULL,
  created_by            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  updated_by            TEXT NOT NULL,
  version               INTEGER NOT NULL DEFAULT 1,
  CHECK ((page_group IS NULL) = (page_order IS NULL))
);

-- =============================================================================
-- TRICK DICTIONARY v2.1 — provenance, aliases, relations, composition
-- Loaded by scripts 17 (curated), 19 (Red expert review), 20 (footbag.org
-- source links), and 21 (footbag.org pending tricks).
-- =============================================================================

-- v2.1: Source registry. Every loaded trick row is attributed to one or more
-- sources via freestyle_trick_source_links. Examples:
--   'curated-v1'              — original tricks.csv
--   'red-husted-2026-04-20'   — domain expert review email
--   'footbag-org-2026-04'     — scraped from footbag.org/newmoves/list
CREATE TABLE freestyle_trick_sources (
  id            TEXT PRIMARY KEY,
  source_type   TEXT NOT NULL,                     -- 'curated' | 'scraped' | 'expert' | 'imported' (no CHECK)
  source_label  TEXT NOT NULL,                     -- human description
  source_url    TEXT,                              -- when scraped/imported
  retrieved_at  TEXT NOT NULL,
  notes         TEXT
);

-- v2.1: Many-to-many trick↔source. Captures per-source assertions that may
-- diverge from canonical (asserted_adds vs freestyle_tricks.adds). Canonical
-- is authoritative; this table preserves the disagreement for QC and audit.
-- The freestyle trick-dictionary QC loader emits a CSV of all rows where
-- asserted_* differs from canonical.
CREATE TABLE freestyle_trick_source_links (
  trick_slug         TEXT NOT NULL REFERENCES freestyle_tricks(slug),
  source_id          TEXT NOT NULL REFERENCES freestyle_trick_sources(id),
  external_ref       TEXT,                         -- e.g. footbag.org showmove_id, magazine page
  external_url       TEXT,                         -- e.g. http://footbag.org/newmoves/showmove/27
  asserted_adds      INTEGER,                      -- what THIS source claims; NULL = agrees with canonical
  asserted_notation  TEXT,                         -- what THIS source uses; NULL = agrees with canonical
  asserted_category  TEXT,                         -- what THIS source claims; NULL = agrees with canonical
  notes              TEXT,
  PRIMARY KEY (trick_slug, source_id)
);
CREATE INDEX idx_freestyle_trick_source_links_source ON freestyle_trick_source_links(source_id);

-- v2.1: First-class alias table. Replaces the aliases_json column on
-- freestyle_tricks (the column is retained during migration for backwards
-- compat; new code reads this table). alias_type is one of eight classes.
-- Shown by default: 'common' (an established alternate community name for the
-- same movement) and 'structural' (a genuine decomposition or technical name
-- for the same movement: a full-word noun phrase of its real parts that people
-- use or a source prints, e.g. Gyro Torque for mobius). Search-only (resolve
-- and redirect, never shown): 'technical' (an abbreviation, slug form,
-- spelling, hyphenation or word-order variant, or a trivial variant of the
-- canonical name), 'historical' (an older or superseded name or terminology),
-- 'positional' (a side-qualified notation phrase), 'typo' (a misspelling),
-- 'suppressed' (a misleading name that breaks down into a different movement
-- or asserts an equivalence that is not one), and 'ambiguous' (a name whose
-- meaning depends on an open question). alias_display below follows the class:
-- a curator sets it against the class only as a deliberate, reason-carrying
-- exception, and a shown-class alias held hidden while a question is open keeps
-- its class with a display_reason beginning "Pending ruling:".
CREATE TABLE freestyle_trick_aliases (
  alias_slug   TEXT PRIMARY KEY,                   -- normalized alias key, e.g. 'bw'
  alias_text   TEXT NOT NULL,                      -- display form, e.g. 'BW'
  trick_slug   TEXT NOT NULL REFERENCES freestyle_tricks(slug),
  alias_type   TEXT NOT NULL,                      -- semantic class: 'common' | 'historical' | 'technical' | 'structural' | 'typo' | 'suppressed' | 'positional' | 'ambiguous' (no CHECK)
  alias_display INTEGER NOT NULL DEFAULT 1,        -- 1 = eligible for public "Also called" display; 0 = search/redirect only. Search and redirect ignore this gate; they resolve any alias to an active target.
  source_id    TEXT REFERENCES freestyle_trick_sources(id),
  -- Three independent axes, deliberately not one column.
  --
  -- source_id and provenance_note are PROVENANCE: where the evidence for this
  -- alias came from, and what it says. alias_type and alias_display are
  -- PUBLICATION JUDGEMENT, and display_reason explains a judgement set against
  -- the class. alias_origin_producer is AUTHORITY: who owns the row and may
  -- rewrite it. They vary independently. A curator-owned alias may cite the
  -- expert review; a committed alias may cite no source at all. Provenance was
  -- once used as the deletion boundary, which conflated the last two and made a
  -- curator's edit deletable by whichever loader shared its source.
  --
  -- provenance_note and display_reason were one `notes` column carrying both
  -- meanings, so an edit that cleared a stale display reason also erased the
  -- provenance beside it.
  provenance_note TEXT,                            -- descriptive: what the source says this alias is, e.g. 'DLO abbreviation of double leg over'
  display_reason  TEXT,                            -- judgement: why alias_display is set against what alias_type implies
  -- NOT NULL and no default: every writer states who owns the row. A default
  -- would make an unstamped insert silently curator-owned, and curator ownership
  -- is the one value that must never be inferred, because it is the value no
  -- loader may overwrite.
  alias_origin_producer TEXT NOT NULL
    CHECK (alias_origin_producer IN (
      'base-dictionary',      -- the committed base trick dictionary's own aliases
      'expert-additions',     -- the committed expert-review overlay
      'alias-additions',      -- the committed additional-alias input
      'footbag-org-pending',  -- the committed footbag.org intake
      -- Application authority rather than publication: an alias is written and
      -- edited through the application on its own terms, with no publication
      -- event behind it, which is why this is not the trick column's value.
      'curator-application'   -- written through the application; in no committed file
    )),
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_freestyle_trick_aliases_trick ON freestyle_trick_aliases(trick_slug);

-- v2.1: Composition links — which modifiers are baked into a trick's canonical
-- form. Example: 'spinning paradox mirage' → mirage (base) + paradox (order=1)
-- + spinning (order=2). Apply order matters because conventional naming is
-- ordered. ADD math validation against these links is DEFERRED — the loader
-- populates them but does not yet enforce sum(modifier bonuses) + base.adds
-- == trick.adds.
CREATE TABLE freestyle_trick_modifier_links (
  trick_slug    TEXT NOT NULL REFERENCES freestyle_tricks(slug),
  modifier_slug TEXT NOT NULL REFERENCES freestyle_trick_modifiers(slug),
  apply_order   INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (trick_slug, modifier_slug, apply_order)
);
CREATE INDEX idx_freestyle_trick_modifier_links_modifier ON freestyle_trick_modifier_links(modifier_slug);

-- The recovery-alias and team-correction approval tables are retired with the
-- operator review subsystem that filled them. Both fed exports into curated
-- files that are committed and complete: overrides/person_aliases.csv and
-- inputs/team_corrections.csv remain the home for those decisions.

-- =============================================================================
-- EMERGING VOCABULARY ADJUDICATIONS
-- The writable ruling record for observational freestyle names: one row per
-- adjudicated name, carrying the durable decision about what that name IS.
-- Seeded from the committed ruling ledger CSV, and writable afterwards, so a
-- ruling made once the rebuild pipeline retires still has a home.
--
-- What this table is NOT:
--   * It is not the observational row source. The observational corpus is
--     composed from the committed corpus inputs; this table supplies each
--     composed row's ruling. The two counts differ by design and are not
--     nested: a name can carry a ruling and never appear in the corpus, and a
--     corpus name can carry no ruling at all.
--   * It carries no workflow-state column. Public placement (layer, section,
--     publication state) stays a derived projection computed at generation and
--     request time; the durable adjudication fields below already carry the
--     lifecycle, and a second, writable copy of it would drift.
--
-- Publication is expressed by the explicit trick link plus the disposition
-- transition, never by a status column: an adjudication linked to a trick row
-- that is live and reviewed describes a published name, and one linked to a
-- held-out row (is_active=0, review_status='pending') describes a candidate
-- still in the funnel. Reading the live trick row is what tells the two apart.
-- =============================================================================
CREATE TABLE freestyle_ev_adjudications (
  -- Surrogate identity. normalized_name is derived from the submitted name, so
  -- correcting a misspelled submission would otherwise destroy the row's
  -- identity and its history along with it. Seeded rows derive this
  -- deterministically from the ledger so a rebuild reproduces the same ids.
  candidate_id  TEXT PRIMARY KEY,
  -- Recorded order. The rulings are an ordered record, and the generated
  -- projection emits its trick-link map in that order, so dropping the order
  -- would make the migration lossy in a way that shows up as a diff in
  -- generated content rather than as missing data.
  sequence_no   INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,

  -- ── The durable ruling ─────────────────────────────────────────────────
  -- Preserved unchanged in meaning from the ruling ledger. Empty string means
  -- "not recorded" throughout: the ledger records absence that way, and
  -- storing it as NULL instead would make a seeded row and a re-seeded row
  -- compare unequal for no gain.
  submitted_name          TEXT NOT NULL,          -- the name as it was submitted, display form
  normalized_name         TEXT NOT NULL,          -- comparison key; the generator joins the corpus on it
  ev_state                TEXT NOT NULL,          -- 'alias' | 'doctrine' | 'folk' | 'parser' | 'undefined_operator' | 'canonical' | 'authoring' | 'deferred' | 'ready' | 'governance' (no CHECK)
  final_disposition       TEXT NOT NULL,          -- single-letter ledger disposition
  evidence_state          TEXT NOT NULL,          -- what evidence exists for the name (notation, footage, folk report, none)
  object_type             TEXT NOT NULL,          -- what the name denotes: complete trick, operator, observational name, fragment
  blocker_id              TEXT NOT NULL DEFAULT '',  -- open doctrine question, curator decision group, 'source-recovery', or empty
  blocker_subtype         TEXT NOT NULL DEFAULT '',  -- the specific hold within the blocker
  hold_kind               TEXT NOT NULL DEFAULT '',  -- ledger hold classification
  matched_existing_object TEXT NOT NULL DEFAULT '',  -- the object this name was adjudicated to be, when it resolved to one
  match_type              TEXT NOT NULL DEFAULT '',  -- how that match was made (formula identity, alias resolution, positional)
  note                    TEXT NOT NULL DEFAULT '',  -- curator free text; historical, never parsed for meaning
  source                  TEXT NOT NULL DEFAULT '',  -- which corpus the name came from
  confidence              TEXT NOT NULL DEFAULT '',  -- curator confidence in the ruling
  owner                   TEXT NOT NULL DEFAULT '',  -- who owns the next step

  -- Recorded by the ledger and read by no generator. Kept so the migration off
  -- the committed ledger loses nothing: they are the curator's working notes on
  -- why a name failed to resolve and where the residual decision lives.
  proposed_formula        TEXT NOT NULL DEFAULT '',
  failure_class           TEXT NOT NULL DEFAULT '',
  residual_home           TEXT NOT NULL DEFAULT '',

  -- The adjudicated name's trick row, when one exists. NULL is the ordinary
  -- case: most rulings are about names that have no trick row and are never
  -- meant to get one (aliases, folk names, duplicates). Deliberately not
  -- ON DELETE CASCADE and not ON DELETE SET NULL: an adjudication is durable
  -- lexical history, so a trick row cannot be deleted out from under it.
  published_trick_slug    TEXT REFERENCES freestyle_tricks(slug),

  -- ── Notation authoring: the funnel's draft ───────────────────────────────
  -- The execution notation a curator authors for a candidate, held here until
  -- publication creates the canonical row from it. The adjudication is the
  -- authorship record for every candidate however it entered: a corpus name
  -- with no trick row and a held-out database-native row both author here, so
  -- one provenance contract covers both rather than two that drift.
  authored_notation          TEXT,

  -- Provenance is two orthogonal claims, not one class. What the notation rests
  -- on is independent of how it was produced: a notation can rest on a source's
  -- own written notation and be transcribed, or rest on nothing beyond the
  -- platform's structural model and be derived under a named convention.
  -- Collapsing them loses the distinction an audit needs.
  --
  -- Basis, what it rests on: 'source-notation' (a source's own written
  -- notation), 'source-prose' (a source's written description), 'footage'
  -- (observed execution), 'testimony' (an account relayed by a curator, whose
  -- own or another person's), 'platform-structure' (nothing beyond the
  -- platform's model). Deliberately carries no confidence or authority claim;
  -- how good the evidence is, is a different axis from what kind it is.
  notation_evidence_basis    TEXT,
  -- Method, how it was produced: 'transcription' (copied in the source's own
  -- register), 'register-translation' (a source's register rendered into the
  -- platform's vocabulary, the source wording preserved in the note),
  -- 'reconstruction' (worked out from prose or footage), 'convention-derivation'
  -- (derived under a named ratified convention).
  --
  -- Both vocabularies live in a reversible content module and are validated at
  -- the service boundary. They are documented here and not constrained here, so
  -- a ruling that renames a value is an edit to one module rather than a schema
  -- change; the structural invariants below ARE constrained, because they are
  -- what makes the record readable at all.
  notation_derivation_method TEXT,

  -- The named convention a derivation was made under. It is what makes the
  -- exemplar rule computable: a row is independent corroboration for convention
  -- X unless it was itself derived under X. Independence is therefore a
  -- relationship between a row and a convention, never a property of the row,
  -- which is why no independence flag is stored here: a row derived under one
  -- convention is ordinary corroboration for every other.
  notation_convention_id     TEXT,

  -- Curator prose: the citation in the source's own words, the reasoning, the
  -- preserved source register. Never the home of the structured claims above.
  notation_provenance_note   TEXT,
  notation_authored_at       TEXT,
  notation_authored_by       TEXT,

  -- An unauthored row carries no authorship at all, so a half-filled draft
  -- cannot masquerade as provenance for a notation that was never written.
  CHECK (authored_notation IS NOT NULL
         OR (notation_evidence_basis    IS NULL
         AND notation_derivation_method IS NULL
         AND notation_convention_id     IS NULL
         AND notation_provenance_note   IS NULL
         AND notation_authored_at       IS NULL
         AND notation_authored_by       IS NULL)),

  -- An authored notation always says what it rests on and how it was produced.
  -- The prose note stays optional: the structured pair is what the audit reads,
  -- and a curator with nothing to add beyond it should not be made to invent a
  -- sentence.
  CHECK (authored_notation IS NULL
         OR (notation_evidence_basis    IS NOT NULL
         AND notation_derivation_method IS NOT NULL)),

  -- The convention id belongs to exactly one method and to no other, including
  -- an unauthored row whose method is absent. The method is coalesced before it
  -- is compared, because a comparison against NULL yields NULL and a CHECK that
  -- evaluates to NULL passes: written the natural way, this constraint would
  -- have a hole exactly where the method is missing, which is the case it most
  -- needs to catch.
  CHECK ((COALESCE(notation_derivation_method, '') = 'convention-derivation'
          AND notation_convention_id IS NOT NULL)
         OR (COALESCE(notation_derivation_method, '') <> 'convention-derivation'
             AND notation_convention_id IS NULL))
);

-- One ruling per name: the generator joins the corpus to this table on the
-- normalized name, and two rulings for one name would make that join
-- non-deterministic.
CREATE UNIQUE INDEX ux_freestyle_ev_adjudications_normalized
  ON freestyle_ev_adjudications(normalized_name);
CREATE UNIQUE INDEX ux_freestyle_ev_adjudications_sequence
  ON freestyle_ev_adjudications(sequence_no);
CREATE INDEX idx_freestyle_ev_adjudications_trick
  ON freestyle_ev_adjudications(published_trick_slug);

-- =============================================================================
-- Symbolic-grammar observational layer.
-- Pipeline-loaded (DELETE+INSERT) from the committed symbolic-grammar CSVs by
-- freestyle/loaders/26_load_symbolic_grammar.py; symbolicGrammarService reads
-- these at runtime instead of the CSV files. All columns are TEXT (the service
-- treats every value as a string and parses numerics at read time).
-- =============================================================================
CREATE TABLE symbolic_equivalence_clusters (
  cluster_id                  TEXT PRIMARY KEY,
  cluster_label               TEXT,
  symbolic_normalization      TEXT,
  member_trick_slugs          TEXT,
  ifpa_decomposition_variance TEXT,
  add_range                   TEXT,
  anchor_topology_group       TEXT,
  notes                       TEXT,
  review_status               TEXT
);

CREATE TABLE symbolic_movement_archetypes (
  archetype_id          TEXT PRIMARY KEY,
  archetype_label       TEXT,
  uptime_pattern        TEXT,
  midtime_pattern       TEXT,
  downtime_pattern      TEXT,
  anchor_topology_group TEXT,
  anchor_modifier_groups TEXT,
  member_examples       TEXT,
  min_adds              TEXT,
  max_adds              TEXT,
  educational_value     TEXT,
  notes                 TEXT
);

CREATE TABLE symbolic_topology_groups (
  symbolic_group_id      TEXT PRIMARY KEY,
  display_name           TEXT,
  classification_axis    TEXT,
  description            TEXT,
  representative_examples TEXT,
  confidence_level       TEXT,
  source_basis           TEXT,
  review_status          TEXT
);

CREATE TABLE symbolic_modifier_groups (
  symbolic_group_id      TEXT PRIMARY KEY,
  display_name           TEXT,
  classification_axis    TEXT,
  description            TEXT,
  representative_examples TEXT,
  confidence_level       TEXT,
  source_basis           TEXT,
  review_status          TEXT
);

CREATE TABLE symbolic_glossary_crosslinks (
  crosslink_id     TEXT PRIMARY KEY,
  term_a           TEXT,
  term_b           TEXT,
  relationship     TEXT,
  cluster          TEXT,
  source           TEXT,
  notes            TEXT,
  educational_value TEXT
);

-- ---- Legacy-governance-review only: DELETE BEFORE GO-LIVE ----
-- Temporary tables holding the legacy governance export (committees, groups,
-- rosters, group files, elections, issues, derived vote tallies) so the
-- throwaway review screen has something to read. Not real schema: no platform
-- surface reads these, nothing references them by foreign key, and they carry
-- none of the standard id/created_at/created_by/updated_at/updated_by/version
-- metadata because nothing writes to them after the load.
-- Deleted together with src/internal-governance/ and its db.ts statement
-- group, before the production build. See the retirement inventory in
-- GO_LIVE_PLAN (private repo).

-- Committees and informal groups. Source: legacy-export/groups/ifpa_committees.csv.
CREATE TABLE internal_governance_committees (
  committee_id               TEXT PRIMARY KEY,
  committee_valid             INTEGER NOT NULL CHECK (committee_valid IN (0,1)),
  committee_public            INTEGER NOT NULL CHECK (committee_public IN (0,1)),
  committee_name              TEXT,
  committee_owner_id          TEXT,
  subcommittee_of_id          TEXT,
  committee_charter           TEXT,
  committee_email_enabled      INTEGER NOT NULL CHECK (committee_email_enabled IN (0,1)),
  committee_prepend_subject   INTEGER NOT NULL CHECK (committee_prepend_subject IN (0,1)),
  committee_email_subject     TEXT,
  committee_email_restricted  INTEGER NOT NULL CHECK (committee_email_restricted IN (0,1)),
  committee_email_moderated   INTEGER NOT NULL CHECK (committee_email_moderated IN (0,1)),
  committee_email_archived    INTEGER NOT NULL CHECK (committee_email_archived IN (0,1)),
  committee_keyword           TEXT,
  committee_type              TEXT,
  committee_is_official       INTEGER NOT NULL CHECK (committee_is_official IN (0,1)),
  committee_created_at        TEXT,
  committee_modified_at       TEXT
);

-- Committee/group rosters. Source: legacy-export/groups/ifpa_committee_members.csv.
CREATE TABLE internal_governance_committee_members (
  id                        TEXT PRIMARY KEY,
  committee_id               TEXT NOT NULL,
  committee_member_id        TEXT NOT NULL,
  priority                   INTEGER,
  title                      TEXT,
  alias                      TEXT,
  member_name                TEXT,
  is_admin                   INTEGER NOT NULL CHECK (is_admin IN (0,1)),
  privs                      TEXT,
  is_voting                  INTEGER NOT NULL CHECK (is_voting IN (0,1))
);
CREATE INDEX idx_igcm_committee ON internal_governance_committee_members(committee_id);

-- Group/committee file metadata (no file contents). Source:
-- legacy-export/groups/ifpa_group_files.csv. committee_scoped and
-- scope_committee_id are computed by the loader from FileScope alone --
-- never from the private-custody manifest, which is a stale subset (97 of
-- the 214 actually-scoped files) and would mislabel 117 files as unscoped.
CREATE TABLE internal_governance_group_files (
  file_id            TEXT PRIMARY KEY,
  visible             INTEGER NOT NULL CHECK (visible IN (0,1)),
  file_name           TEXT,
  priority            INTEGER,
  owner_id            TEXT,
  group_id            TEXT,
  file_location       TEXT,
  created_at          TEXT,
  modified_at         TEXT,
  committee_scoped     INTEGER NOT NULL CHECK (committee_scoped IN (0,1)),
  scope_committee_id   TEXT,
  description          TEXT
);
CREATE INDEX idx_iggf_group ON internal_governance_group_files(group_id);
CREATE INDEX idx_iggf_scope_committee ON internal_governance_group_files(scope_committee_id);

-- Elections. Source: legacy-export/ifpa/ifpa_elections.csv.
CREATE TABLE internal_governance_elections (
  election_id         TEXT PRIMARY KEY,
  owner_id             TEXT,
  committee_id         TEXT,
  visible              INTEGER NOT NULL CHECK (visible IN (0,1)),
  title                TEXT,
  starts_at            TEXT,
  deadline_at          TEXT,
  description          TEXT,
  created_at           TEXT,
  modified_at          TEXT
);

-- Issues (ballot questions), including the legacy stored per-answer tallies
-- -- shown for reconciliation only, never as authoritative; see
-- internal_governance_issue_vote_tallies. Source: legacy-export/ifpa/ifpa_issues.csv.
-- No ballot-level row (ifpa_issue_votes.csv) is ever loaded into this or any table.
CREATE TABLE internal_governance_issues (
  issue_id            TEXT PRIMARY KEY,
  visible              INTEGER NOT NULL CHECK (visible IN (0,1)),
  election_id          TEXT,
  election_order       INTEGER,
  question             TEXT,
  answer_1 TEXT, answer_2 TEXT, answer_3 TEXT, answer_4 TEXT, answer_5 TEXT,
  answer_6 TEXT, answer_7 TEXT, answer_8 TEXT, answer_9 TEXT, answer_10 TEXT,
  stored_tally_1 INTEGER, stored_tally_2 INTEGER, stored_tally_3 INTEGER,
  stored_tally_4 INTEGER, stored_tally_5 INTEGER, stored_tally_6 INTEGER,
  stored_tally_7 INTEGER, stored_tally_8 INTEGER, stored_tally_9 INTEGER,
  stored_tally_10 INTEGER,
  owner_id             TEXT,
  created_at           TEXT,
  modified_at          TEXT,
  description          TEXT,
  is_election          INTEGER NOT NULL CHECK (is_election IN (0,1))
);

-- Derived vote tallies with the three-way reconciliation (derived ballot
-- count vs. legacy stored tally vs. live-site capture count). The card's
-- explicit bar: the derived figure is shown, disagreement is shown, neither
-- is hidden and the stored tally is never presented as authoritative.
-- Source: legacy-export/derived-vote-tallies/tally_reconciliation.csv.
CREATE TABLE internal_governance_issue_vote_tallies (
  id             TEXT PRIMARY KEY,
  issue_id        TEXT NOT NULL,
  election_id     TEXT,
  question        TEXT,
  answer_index    INTEGER NOT NULL,
  answer_text     TEXT,
  derived_votes   INTEGER,
  stored_tally    INTEGER,
  capture_count   INTEGER,
  status          TEXT
);
CREATE INDEX idx_igivt_issue ON internal_governance_issue_vote_tallies(issue_id);

-- ---- end Legacy-governance-review only ----

-- =============================================================================
-- END OF SCHEMA v0.1
-- =============================================================================
