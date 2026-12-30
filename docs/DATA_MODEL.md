# Footbag Website Modernization Project -- Data Model
**Schema file:** `database/schema.sql`

---

## Table of Contents

- [1. Design Philosophy](#1-design-philosophy)
- [2. Schema Conventions](#2-schema-conventions)
  - [Standard columns](#standard-columns)
  - [Soft-delete columns](#soft-delete-columns)
  - [Enum values](#enum-values)
  - [Boolean columns](#boolean-columns)
  - [Foreign keys](#foreign-keys)
  - [Actor column convention](#actor-column-convention)
  - [Index naming](#index-naming)
- [3. DB-Enforced vs App-Enforced Rules](#3-db-enforced-vs-app-enforced-rules)
  - [DB-enforced (schema layer)](#db-enforced-schema-layer)
  - [App-enforced (application layer)](#app-enforced-application-layer)
- [4. Domain Overview](#4-domain-overview)
  - [4.1 Tags](#41-tags)
  - [4.2 Clubs](#42-clubs)
  - [4.3 Events](#43-events)
  - [4.4 Active Player Vouches](#44-active-player-vouches)
  - [4.5 Votes & Elections](#45-votes--elections)
  - [4.6 Hall of Fame](#46-hall-of-fame)
  - [4.7 News](#47-news)
  - [4.8 Mailing Lists & Email](#48-mailing-lists--email)
  - [4.9 Admin Operations](#49-admin-operations)
  - [4.10 Payments](#410-payments)
  - [4.11 System Configuration & Pricing](#411-system-configuration--pricing)
  - [4.12 Member Tier Grants](#412-member-tier-grants)
  - [4.13 Member Tier Current View](#413-member-tier-current-view)
  - [4.13a Active Player Grants](#413a-active-player-grants)
  - [4.13b Active Player Current View](#413b-active-player-current-view)
  - [4.13c Membership Status Current View](#413c-membership-status-current-view)
  - [4.13d Official IFPA Roster Current View](#413d-official-ifpa-roster-current-view)
  - [4.14 Members & Authentication](#414-members--authentication)
  - [4.14b Legacy Members](#414b-legacy-members)
  - [4.14c Account Restriction and Membership Discipline](#414c-account-restriction-and-membership-discipline)
  - [4.15 Member Links](#415-member-links)
  - [4.16 Registrations & Event Results](#416-registrations--event-results)
  - [4.17 Media & Galleries](#417-media--galleries)
  - [4.18 Club Leaders & Event Organizers](#418-club-leaders--event-organizers)
  - [4.19 Account Tokens](#419-account-tokens)
  - [4.20 Mailing List Subscriptions](#420-mailing-list-subscriptions)
  - [4.21 Media Flags & Tags](#421-media-flags--tags)
  - [4.22 Tag Stats Cache](#422-tag-stats-cache)
  - [4.23 Seed Data](#423-seed-data)
  - [4.24 Member Club Affiliations](#424-member-club-affiliations)
  - [4.25 Club Viability Signals](#425-club-viability-signals)
  - [4.26 Club Cleanup Resolutions](#426-club-cleanup-resolutions)
  - [4.27 Migration Staging and Bootstrap Tables](#427-migration-staging-and-bootstrap-tables)
  - [4.28 Name-matching utilities](#428-name-matching-utilities)
  - [4.29 Member Onboarding Tasks](#429-member-onboarding-tasks)
  - [4.30 Member Declared Anchors](#430-member-declared-anchors)
  - [4.31 Pipeline-produced canonical content](#431-pipeline-produced-canonical-content-out-of-this-enumeration)
  - [4.32 Groups & Group Affiliations](#432-groups--group-affiliations)
- [5. View Reference](#5-view-reference)
  - [Computed views](#computed-views)
  - [Semantic filter views](#semantic-filter-views)
  - [Multi-condition search view](#multi-condition-search-view)
  - [Admin full-rowset views](#admin-full-rowset-views)
- [6. Application-Enforced Integrity & Workflow Rules](#6-application-enforced-integrity--workflow-rules)
  - [APP-001 — Foreign key enforcement per connection](#app-001--foreign-key-enforcement-per-connection)
  - [APP-002 — ISO-8601 T-format timestamps](#app-002--iso-8601-t-format-timestamps)
  - [APP-003 — Payment status dual-write](#app-003--payment-status-dual-write)
  - [APP-004 — Payment state machine validation](#app-004--payment-state-machine-validation)
  - [APP-005 — Subscription lifecycle dual-write](#app-005--subscription-lifecycle-dual-write)
  - [APP-006 — Stripe success gating](#app-006--stripe-success-gating)
  - [APP-007 — Membership pricing config updates](#app-007--membership-pricing-config-updates)
  - [APP-008 — Max 3 member external links](#app-008--max-3-member-external-links)
  - [APP-009 — Video embeds (no per-gallery cap)](#app-009--video-embeds-no-per-gallery-cap)
  - [APP-010 — Max 5 club leaders](#app-010--max-5-club-leaders)
  - [APP-011 — Max 5 event organizers](#app-011--max-5-event-organizers)
  - [APP-012 — Updated-at and updated-by stamping on FK-detached rows (optional)](#app-012--updated-at-and-updated-by-stamping-on-fk-detached-rows-optional)
  - [APP-013 — Competitor registration division-selection completeness](#app-013--competitor-registration-division-selection-completeness)
  - [APP-014 — Vote option visibility timing](#app-014--vote-option-visibility-timing)
  - [APP-014a — Vote eligibility canonical tier strings](#app-014a--vote-eligibility-canonical-tier-strings)
  - [APP-015 — Admin role prerequisites and side effects](#app-015--admin-role-prerequisites-and-side-effects)
  - [APP-016 — Membership tier and Active Player source linkage discipline](#app-016--membership-tier-and-active-player-source-linkage-discipline)
  - [APP-018 — Reconciliation issue expiry](#app-018--reconciliation-issue-expiry)
  - [APP-019 — Ballot receipt token scrubbing](#app-019--ballot-receipt-token-scrubbing)
  - [APP-020 — Tag stats recomputation](#app-020--tag-stats-recomputation)
  - [APP-021 — Seed data required on fresh DB](#app-021--seed-data-required-on-fresh-db)
  - [APP-022 — PII purge anonymized-stub workflow](#app-022--pii-purge-anonymized-stub-workflow)
  - [APP-023 — Tally authorization (can-tally-votes equivalent)](#app-023--tally-authorization-can-tally-votes-equivalent)
  - [APP-024 — Standard tags must not be hard-deleted](#app-024--standard-tags-must-not-be-hard-deleted)
- [7. Retained DB Triggers](#7-retained-db-triggers)
  - [Append-only / immutability triggers (28)](#append-only--immutability-triggers-28)
  - [Vote options lock triggers (3)](#vote-options-lock-triggers-3)
  - [State machine trigger (1)](#state-machine-trigger-1)
- [8. SQLite Runtime Requirements](#8-sqlite-runtime-requirements)
  - [Foreign key enforcement (CRITICAL)](#foreign-key-enforcement-critical)
  - [WAL mode (recommended)](#wal-mode-recommended)
  - [Timestamp format](#timestamp-format)
- [9. Clarifications](#9-clarifications)
  - [9.1 Schema Naming Conventions](#91-schema-naming-conventions)
  - [9.2 Lifecycle / Deletion Strategy](#92-lifecycle--deletion-strategy)
  - [9.3 Timestamp Storage Contract (Prominent Clarification)](#93-timestamp-storage-contract-prominent-clarification)
  - [9.4 Intentional Exceptions / Not a Bug](#94-intentional-exceptions--not-a-bug)

---

## 1. Design Philosophy

This schema is intentionally minimal for a volunteer-maintained SQLite project.

**Core principle:** the database enforces structural integrity; the application enforces workflow, business rules, and limits.

- **Declarative first.** Use `PRIMARY KEY`, `FOREIGN KEY`, `UNIQUE`, `NOT NULL`, and `CHECK` constraints before reaching for triggers. Partial `UNIQUE` indexes encode important structural invariants (one current avatar per member, etc.) declaratively.

- **Triggers only for genuine integrity guards.** Triggers remain for append-only/immutability invariants on tables where a missed write or an accidental UPDATE/DELETE would corrupt auditable history that cannot be reconstructed (ballots, audit log, tier grants, transition ledgers, system config). The payment status state machine trigger is retained because multiple independent code paths mutate `payments.status`; a DB guard is the last line of defence regardless of which path runs.

- **Application owns policy.** Count caps (max 3 member links, max 5 gallery videos, max 5 leaders/organizers), workflow state machines (subscription lifecycle), transaction ordering (dual-write, payment gating), and side effects (cache sync, email, mailing list) all live in the application layer and are documented in §6.

- **Minimal view surface.** Views are defined only when they provide a semantic filter, a multi-condition search surface, or a computed projection from effective-dated or history data. Identity aliases over physical tables are not used; the table name itself serves as the direct query surface for unrestricted access.

- **Soft-delete pattern.** Tables with `deleted_at` provide a `_active` view that filters deleted rows and an `_all` view for admin queries. Tables without soft-delete use the bare table name as the query surface; semantic filter views are named with explicit suffixes (e.g., `clubs_open`, `recurring_donation_subscriptions_active`). **`clubs` is an explicit exception:** it uses status-based archival (`status = 'archived'`) instead of `deleted_at`; see the Clubs section.

- **Timestamps.** All timestamps are `TEXT` in ISO-8601 UTC format: `YYYY-MM-DDTHH:MM:SS.sssZ`. This format sorts lexically and chronologically identically, enabling correct `MAX()` and `WHERE … <= now` comparisons in views and triggers. Writers **must** use `strftime('%Y-%m-%dT%H:%M:%fZ','now')` (not `datetime('now')`, which produces a space-separated format that breaks sort ordering).

---

## 2. Schema Conventions

### Standard columns

Every mutable domain table, meaning a table whose rows record activity on this platform, carries:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | `TEXT PRIMARY KEY` | Application-generated UUID |
| `created_at` | `TEXT NOT NULL` | ISO-8601 UTC insertion timestamp |
| `created_by` | `TEXT NOT NULL` | Actor ID (member ID or system identifier) |
| `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC last-update timestamp |
| `updated_by` | `TEXT NOT NULL` | Actor ID of last updater |
| `version` | `INTEGER NOT NULL DEFAULT 1` | Count of updates the row has received; increment on every UPDATE. Tells a repeated event on a reused row apart from the original, which is what keys the club membership notification, per the Transaction Model decision in DESIGN_DECISIONS |

Append-only tables omit `updated_at`, `updated_by`, and `version` because they are never updated. A trigger pair blocking UPDATE and DELETE is what makes a table one of them, and the immutability-trigger inventory in the triggers section is the list. Tables whose rows arrive from an import, an external service, or a derived computation carry the metadata columns their writer sets, which is fewer, and record provenance in their own source columns; the intentional-exceptions section names those families.

### Soft-delete columns

Tables with soft-delete carry `deleted_at TEXT` and `deleted_by TEXT`. The `_active` view filters `WHERE deleted_at IS NULL`. Soft-deleted rows are never physically removed; use the `_all` view for admin queries.

> **Exception; Clubs:** `clubs` does **not** carry `deleted_at` or `deleted_by`. Club archival sets `status = 'archived'`. The `clubs_open` view filters `WHERE status IN ('active', 'inactive')`; `clubs_all` includes archived rows. See the Clubs section.

### Enum values

All enumerated string columns use `CHECK (col IN (…))` constraints. This catches invalid values at insert/update time with a clear error.

### Boolean columns

SQLite has no native boolean type. All boolean columns use `is_*` prefix: `INTEGER NOT NULL DEFAULT 0 CHECK (col IN (0,1))`.

Exception: columns that directly mirror an external system's field name (e.g., Stripe) retain the external naming semantics but apply the `is_` prefix (e.g., `is_cancel_at_period_end`).

### Foreign keys

Foreign keys reference the physical table directly by its bare name. Nullable FKs use `ON DELETE SET NULL` where the referencing column being NULL is a valid "detached" state (e.g., `members.avatar_media_id`). Hard-reference FKs use `ON DELETE CASCADE` where appropriate (e.g., `media_flags.media_id ON DELETE CASCADE`).

### Actor column convention

Two actor column patterns are used and are intentionally distinct:

- **Free-form actor** (`created_by`, `updated_by`): `TEXT NOT NULL`. Accepts member UUIDs or system process identifiers (e.g., `'system'`, `'job:active_player_expiry'`). No FK because system actors are not rows in `members`. Used on all standard metadata columns.
- **Typed member FK** (`*_member_id` role columns): `TEXT REFERENCES members(id)`. Used when the actor must be a specific, queryable platform member. Nullable where system-initiated actions are possible.

### Index naming

| Type | Prefix | Example |
|------|--------|---------|
| Non-unique index | `idx_` | `idx_members_tier` |
| Unique index | `ux_` | `ux_members_email`, `ux_clubs_hashtag` |
| Trigger | `trg_` | `trg_ballots_no_update` |

---

## 3. DB-Enforced vs App-Enforced Rules

### DB-enforced (schema layer)

| Mechanism | Examples |
|-----------|---------|
| `PRIMARY KEY` | Row identity uniqueness |
| `NOT NULL` | Required fields |
| `UNIQUE` / partial `UNIQUE` index | One avatar per member, email uniqueness for un-purged members |
| `CHECK` | Enum values, boolean shape, conditional NOT NULL (PII purge invariant) |
| `FOREIGN KEY` + `ON DELETE SET NULL` | Avatar/gallery detachment on media delete |
| `FOREIGN KEY` + `ON DELETE CASCADE` | Media flags/tags cascade-delete with media |
| Immutability triggers | Append-only tables: audit log, ballots, eligibility snapshot, tier grants, payment/subscription transitions, system_config |
| State machine trigger | `payments.status` forward-only transitions |

### App-enforced (application layer)

All rules in §6. Key items:

- Count caps: 3 member links, 5 gallery videos, 5 club leaders, 5 event organizers
- Config writes: INSERT a new `system_config` row; never UPDATE existing rows
- Payment dual-write: update `payments.status` and insert `payment_status_transitions` in the same transaction
- Subscription dual-write: same pattern for `recurring_donation_subscriptions` + transitions
- Stripe success gating: only write tier grants / confirmed registrations after payment succeeds
- Subscription lifecycle state machine
- Admin role prerequisites and anti-lockout
- Competitor registration division-selection min-cardinality
- ISO-8601 T-format timestamp enforcement for all writers
- `PRAGMA foreign_keys = ON` on every connection

---

## 4. Domain Overview

### 4.1 Tags

**Table:** `tags`

Tags are globally unique normalized strings prefixed with `#`. The `UNIQUE INDEX ux_tags_normalized` enforces uniqueness for all existing rows with no `WHERE` clause.

Standard tags (`is_standard = 1`) follow platform patterns:
- Events: `#event_{year}_{event_slug}`; a World Footbag Championships takes the short form `#event_{year}_worlds_{host_country}`, set out in the user stories' "Hashtags and Slugs" section
- Clubs: `#club_{country}_{city}_{own_name}`, the own name only where the club has one, set out in the user stories' "Hashtags and Slugs" section

Freeform tags follow the same slug rule as every hashtag, set out in the user stories' "Hashtags and Slugs" section: folded to the letters a to z, digits and underscores, at most 100 characters, with text that has no a to z form refused. An administrator can retire an abusive one: `retired_at` and `retired_by_member_id` record the act, the tag is detached from every media item and gallery criterion that named it, and it can never be applied again.

The event tag/key pattern is exact and underscore-based. Documentation and route contracts must not assume hyphen/underscore rewrites, aliasing, or fuzzy matching.

The `tag_normalized` column stores the lowercased form. Standard tags are lowercase in both columns; `tag_display` keeps a member's own capitalization for free-text tags only.

**Standard-tag permanence:** Standard tags are permanent identities and must not be hard-deleted. The global unique index enforces extant-row uniqueness, but permanent reservation of standard-tag normalized forms across time is workflow/application-enforced (see APP-024). No tag row is ever deleted. `retired_at` and `retired_by_member_id` mark a freeform tag an administrator has taken out of circulation, and the row survives precisely so its normalized form stays reserved and cannot be recreated under a new id.

### 4.2 Clubs

**Table:** `clubs`  
**Views:** `clubs_open` (active and inactive), `clubs_active` (active only; the public directory surface), `clubs_all` (including archived)

Clubs do **not** use soft-delete. `deleted_at` and `deleted_by` are **not** present on `clubs`. Club archival sets `status = 'archived'`. `clubs_open` filters `WHERE status IN ('active', 'inactive')`; `clubs_active` filters `WHERE status = 'active'`; `clubs_all` includes archived rows.

Each club has a unique `hashtag_tag_id` (enforced by `UNIQUE INDEX ux_clubs_hashtag`). This hashtag is the canonical club identifier for gallery auto-linking. `clubs.cover_media_id` names the club's optional cover photo, honoured only while that photo is active and still carries the club's hashtag; NULL shows none.

`clubs.kick_days` (in week order, such as `mon,thu`), `kick_time` (`HH:MM`) and `kick_place` say when and where the club kicks, and `time_zone` names the zone the time is local to, such as `Pacific/Auckland`. Each is NULL when not given; a time requires a day and a zone (a table CHECK).

### 4.3 Events

**Tables:** `events`, `event_disciplines`

Events use hard-delete (US `EO_Delete_Event`; DD §2.3). An event is removed immediately and permanently on deletion only if it never took a registration, has no result rows, has no after-event summary and sent no participant email, and is neither awaiting sanction approval nor completed; any other event is canceled instead, so its record survives. `event_disciplines` uses hard-delete (rows removed from draft events are gone immediately).

`events.host_club_id REFERENCES clubs(id)` is the canonical optional relationship for the `hostClub` display field. It represents the club publicly associated with hosting the event. It is nullable because some imported historical events may not have a confidently known host club. Public pages must derive `hostClub` from this relationship only when present. They must not infer a host club from organizer membership, tags, or other heuristics.

`events.host_legacy_club_candidate_id` names the old club record that hosted an imported event while that record is not a listed club, and no page shows it as the host. When the record becomes a club, or is joined to one, or an administrator names a listed club as the event's host, the event moves to `host_club_id` and this column is cleared, so an event never carries both (a table CHECK). Deleting the old record clears it.

`events.cover_media_id` names the event's optional cover photo, honoured only while that photo is active and still carries the event's hashtag; NULL shows none.

`events.start_time` (on the first day) and `events.end_time` (on the last day) are `HH:MM` local to `events.time_zone`, a zone name such as `Pacific/Auckland`. All are NULL when not given, as on every imported event; a time requires the zone (a table CHECK). The zone also decides the event's own date today, for its registration cutoff and its last day; an event with no zone uses UTC.

`events.not_held_at` and `events.not_held_by_member_id` record an organizer's "Event Not Held" on an unsanctioned event that ended with no results: when, and who. Set, they meet the event's results obligation; NULL on every other event. An attendance mark or a results upload sets both back to NULL.

`discipline_category` carries the top-level family, which IFPA calls the discipline (a branch of the sport); the column name is internal and never shown. A new `event_disciplines` row takes one of `net`, `freestyle`, `golf`, `consecutives` and `x_square`; a historical row keeps the family the legacy data recorded, which is `sideline` for its X-Square and consecutives rows (legacy `other` values normalize to `sideline`). An aggregate standing (an overall or club standing, which ranks competitors over several of an event's contests rather than in one contest) is marked by `is_aggregate_standing` and is never a family of its own: a standing over one discipline keeps that discipline's family, and a cross-discipline standing has no family, so its `discipline_category` is NULL, which the schema allows only on an aggregate standing. An aggregate standing is listed after every contested row and counts toward no discipline's career statistics or partnerships. A row's game is held in its own column against a seeded vocabulary per discipline: 2-Square, 4-Square and 5-Square under x_square; Timed Consecutives under consecutives; Routines, Shred 30, Sick 3, Sick Trick, Circle, Battle, Last Man Standing and Request under freestyle; Footbag Net and Footbag Golf under their own disciplines. Untimed consecutive-kick attempts are world records rather than a contested category, so the vocabulary carries the timed form. Historical rows carry the structured parts where those can be inferred confidently; a row with a game and a class is titled from its parts, as a new one is, and any other keeps its original name. IFPA ratifies the vocabulary through the published competition rules, and it is seeded reference data that changes without a software release.

`team_type` encodes the entry size for each `event_disciplines` row: `'singles'` (default), `'doubles'`, or `'team'`, the entry size of a historical team contest, which the schema accepts only on a row the historical load wrote. Gender eligibility is a separate column carrying `'open'`, `'women'`, or `'mixed'`, where `'mixed'` pairs with `'doubles'` (or, on a historical team contest, with `'team'`); a Mixed Doubles division is that pairing. Used at registration time to enforce partner requirements: doubles requires partner info; a `'women'` row requires every member on the entry to have `members.gender` set to `'female'`; a `'mixed'` row requires the two member partners to hold `'male'` and `'female'`; an `'undisclosed'` value is ineligible for either and eligible for `'open'`, which admits anyone. The row's class column carries `'novice'`, `'intermediate'`, `'open'`, or `'masters'`; class is a property of the division, and because class is self-selection in this sport the competitor's choice of class is their choice of division. The gender and class parts of a row name its division within its category.

`discipline_games` is the seeded game list, one row per contested game within its discipline, with a flag for each entry size, gender eligibility and class the game admits; the event creation form offers only what the game admits, and a game admitting mixed admits doubles. A division names a listed game through `game_id`, or an unlisted one through `custom_game_name`, never both; `gender_eligibility` and `division_class` hold its gender and class parts. A historical division leaves any part its source does not state NULL. `offers_prize_money` marks a division in which an entrant may choose to enter as an Amateur, and the event's prize total and its currency sit on `events` (`prize_money_total_cents`, `prize_money_currency`), set together or both NULL. The sanction request's answers are `events` columns beside the sanction status: the deviations from the official formats and judging systems, what the entry fee includes, how often the event is held and in which years, the expected players and spectators, and whether permits and insurance are in place.

#### Event status lifecycle (application-managed)
```
draft → pending_approval → reg_open → closed → completed | canceled
```
A rejected sanction request returns the event to `draft` for revision. The status names the registration lifecycle; results publication is separate, and `reg_opened_at` records when registration opened.

#### Sanction status (application-managed)
```
none → pending → approved | rejected
```
A rejected request can be revised and resubmitted, which returns it to `pending`.

#### Payment state
`payment_enabled` is set by an admin; `competitor_fee_cents` and `attendee_fee_cents` are nullable (free events).

The US uses the term "completed" for a succeeded one-time payment. The schema uses `'succeeded'` to align with Stripe's `payment_intent` vocabulary. See the Payments section.

### 4.4 Active Player Vouches

**Table:** `active_player_vouches`

Append-only ledger of vouch actions taken by Tier 2 or Tier 3 members for Tier 0 members. A vouch grants or extends Active Player status only; it never changes membership tier. Vouches against Tier 1, Tier 2, or Tier 3 targets are a no-op at the application layer and must not produce a row here.

When a vouch has effect, the resulting Active Player ledger row in `active_player_grants` carries `related_vouch_id` pointing back to this row. The `ux_active_player_grants_vouch_once` partial unique index ensures at most one grant row per vouch action.

#### DB-enforced structural constraints
- `CHECK (voucher_member_id <> target_member_id)` prevents a structurally malformed self-vouch row.
- Append-only triggers `trg_active_player_vouches_no_update` and `trg_active_player_vouches_no_delete` block all UPDATE and DELETE.

#### Application responsibilities (app-enforced values/workflow)
- Verify the voucher's effective tier is Tier 2 or Tier 3 before writing a row.
- Verify the target's effective tier is Tier 0 before writing the resulting `active_player_grants` row; for Tier 1+ targets, surface the no-op UI message and do not write a row.
- Apply the no-shorten rule: an older vouch must not shorten an existing later Active Player expiry date.
- Enforce per-voucher rate limiting using `vouch_rate_limit_max_per_hour` and `vouch_rate_limit_window_minutes` from `system_config_current`.
- Audit-log every vouch action and resulting Active Player state change with the reason code `tier2_vouch_active_player`.

### 4.5 Votes & Elections

**Tables:** `votes`, `vote_options`, `vote_eligibility_snapshot`, `ballots`, `vote_results`, `vote_result_option_totals`

#### Eligibility snapshot
`vote_eligibility_snapshot` is written once at vote-open time. UPDATE and DELETE are blocked by DB triggers. Tier expiry during an open vote does not revoke eligibility.

#### Ballots
`ballots` stores encrypted ballots. UPDATE and DELETE are blocked by triggers.

**Ballot encryption (per-ballot AES-256-GCM envelope encryption):** For each ballot submission, the server requests a fresh data key from AWS KMS (`GenerateDataKey`). The ballot payload is encrypted using AES-256-GCM with that key. The following fields are persisted together:
- `encrypted_ballot_b64`; AES-256-GCM ciphertext (base64)
- `ballot_nonce_b64`; AES-GCM nonce/IV (base64); required for decryption
- `ballot_auth_tag_b64`; AES-GCM authentication tag (base64); required for integrity verification
- `encrypted_data_key_b64`; KMS-encrypted data key (base64); decryptable only with the privileged tally role
- `kms_key_id`; KMS CMK identifier

The plaintext data key is never persisted. Decryption is available only during controlled tally operations using a separate IAM role with `kms:Decrypt` permission.

**Participation metadata (intentional, non-anonymous design):** `voter_member_id` is stored as plaintext alongside the encrypted ballot. `ballots` is **not** anonymous-ballot storage. Voter identity (participation fact) is co-located with the encrypted ballot by design. Ballot **content** confidentiality is provided by AES-256-GCM encryption; the participation fact (who voted) is not hidden.

**Receipt tokens:** stored as hashes (`receipt_token_hash`); plaintext tokens are transient and must be scrubbed from `outbox_emails.body_text` after delivery (see APP-019).

**Tally authorization (app-enforced):** Ballot decryption and tally operations must require an authorization check equivalent to a `can_tally_votes` permission. This is enforced in the application auth layer; no schema column models this permission (see APP-023). All decryption operations must be audit-logged.

#### Vote results
`vote_results` holds the tally outcome per vote. `vote_result_option_totals` provides normalized per-option counts. In addition, `result_json` (TEXT, nullable) allows the application to store the full tally result as a single JSON blob per vote. Both representations may coexist; the application is responsible for keeping them consistent if both are populated.

#### Vote window ordering (DB-enforced)
`votes` carries three table-level `CHECK` constraints that protect election integrity:
- `vote_open_at < vote_close_at`; always required.
- `nomination_open_at < nomination_close_at`; when both are non-NULL.
- `nomination_close_at <= vote_open_at`; when nomination phase is used.

These are DB-enforced because multiple admin paths can write `votes` and the invariants are critical for correct ballot acceptance windows.

#### Vote options lock (DB-enforced)
Once a vote reaches status `open`, `closed`, `published`, or `canceled`, the triggers `trg_vote_options_lock_insert`, `trg_vote_options_lock_update`, and `trg_vote_options_lock_delete` block all mutations to `vote_options` for that vote. This prevents retroactive option changes from corrupting already-cast ballots.

#### Vote options visibility
`options_visible_at` in `votes`: when set, vote options are visible from this timestamp. The application enforces `options_visible_at <= vote_open_at` (US §3.7 requirement for admin-configurable early option visibility).

### 4.6 Hall of Fame

**Tables:** `hof_nominations`, `hof_affidavits`

`hof_nominations.vote_id` links a nomination window to the HoF election vote. NULL for legacy/pre-platform nominations. `UNIQUE(nomination_year, nominee_member_id)` prevents duplicate nominations per year.

#### Nominee snapshot fields
`nominee_snapshot_name` (TEXT NOT NULL) and `nominee_snapshot_contact` (TEXT, nullable) capture the nominee's name and contact information **at submission time**. The nominee is identified by `nominee_member_id` FK, but platform member data can change or be GDPR-purged after a nomination is submitted. Snapshot fields ensure HoF records remain complete and human-readable regardless of later member data changes.

- **New nominations:** populate both fields from the member's current `real_name` and contact info at the time of form submission.
- **Legacy/migration rows:** populate `nominee_snapshot_name` from the member record at import time; `nominee_snapshot_contact` may be NULL if no contact data is available.

`idx_hof_nominations_nominee ON hof_nominations(nominee_member_id)` supports "has this member been nominated" lookups (a documented service pattern).

Affidavits are one-per-nomination (`UNIQUE` on `nomination_id`).

### 4.7 News

**Table:** `news_items`

News items are hard-deleted immediately on admin action (US `A_Moderate_News_Item`; DD §2.3). No soft-delete grace period applies.

News items are auto-generated as side effects of primary entity flows (event published, results posted, sanctioned event canceled, club created, HoF/BAP status granted, vote results published). Admins can also create manual announcements. An approved member announcement whose author chose the news feed becomes a Community post, and one whose author chose the blog becomes a blog post; a post only on the blog is published on submit. The author of a Community post or blog post may change its title and body while it is shown; the date, type, linked entity and visibility stay as they were.

An item written by a person records its author, as does an automatic item whose body an administrator has edited, and a Community post records the member announcement it came from. An automatic item is unique per type and source entity, so one event yields at most one item of each type. `source_entity_id` names the entity an automatic item was created for and never changes; an administrator may change the entity the item links to. Deleting an event deletes its items, and deleting a member's account deletes their Community posts and blog posts.

`address_slug` is the date-and-title part of the item's public address, fixed once the item is public. It is unique across the news feed, and per author for blog posts.

`news_type` values map to triggering events:

| Value | Triggering action |
|-------|------------------|
| `event_published` | A free event whose last day has not passed is created, or an event's sanction is granted (approval or the Board's award) |
| `event_results` | An event's results are published for the first time |
| `event_canceled` | A publicly visible sanctioned event is canceled, by an organizer or an administrator |
| `club_created` | New club created on the platform |
| `club_archived` | Admin archives a club (`A_Archive_Club`) |
| `member_honor` | HoF induction, BAP award, or board appointment |
| `vote_results` | Election/vote results published |
| `announcement` | Admin-authored manual announcement |
| `community_post` | A member's announcement approved with the news feed among its places |
| `blog_post` | A member's announcement approved with the blog among its places, shown with its author on the blog and on no news surface |
| `system` | System-generated operational notice |

### 4.8 Mailing Lists & Email

**Tables:** `mailing_lists`, `outbox_emails`, `email_archives`, `email_templates`  
**Views:** `email_templates_enabled`

#### Outbox pattern
All emails are written to `outbox_emails` first; a background worker sends them and updates `status`. The pause-sending switch, set by operator script, prevents new sends without losing queued items. Each row records the `template_key` of the registered template that produced it, stamped by the email service.

`idempotency_key` prevents duplicate sends when the same outbox row is retried.

At least one of `recipient_email`, `recipient_member_id`, or `mailing_list_id` must be non-NULL (enforced by a `CHECK` constraint).

`outbox_emails.stream` records which sending reputation the message is charged against, `transactional` or `bulk`. It is written when the row is enqueued, decided by the audience the caller named, rather than inferred later from which foreign key is set: an event-participant send carries an event and no list, and reading it off the list column would misfile it. The drain names the SES configuration set matching the stream.

`outbox_emails.bypasses_suppression` records whether the message goes out even to a mailbox that has since bounced or complained. It is set for the strict security sends that answer an act on the account's own address (password reset, email verification, account-change confirmation, and the account-exists and barred-registration notices), where refusing would either strand the member or let an anti-enumeration surface answer differently for a bounced address. The suppression gate runs twice, once when the row is written and again when it is sent, because a mailbox can fail in between and a queue held through a pause keeps rows for as long as the hold lasts; by then nothing else on the row distinguishes a reset from a routine notification. A message withheld at send becomes a dead letter carrying the reason, and its body is cleared.

`outbox_emails.provider_message_id` records the identifier the mail provider returned for the send. It is written on the successful-send path only, in the same statement that stamps the row sent, so a row that never sent and a row parked for manual review both carry none. It is what joins a later bounce or complaint to the message that caused it, and it makes no claim about retry safety: the provider send carries no idempotency token, which is why an unknowable outcome parks for an administrator rather than retrying.

#### Voting receipt tokens
The sender worker scrubs `outbox_emails.body_text` (sets it to `NULL`) on every successful delivery of a message that carries a live token, so no token is retained in the outbox after send. Every other message keeps its body until its row is deleted or its recipient erased. The scrub is load-bearing for voting confirmation emails, whose `body_text` carries a plaintext receipt token; the ballot row's `receipt_token_hash` is retained. See APP-019.

#### Email archives
`email_archives` stores a record of bulk sends (mailing list blasts, event participant emails, announcements). `CHECK` constraints enforce that mailing-list sends reference a list and event-participant sends reference an event. Every row is retained indefinitely as the record of what the platform sent in IFPA's name; a row names no recipient, so erasure has nothing in it to reach beyond clearing `sender_member_id`. `send_key` is the idempotency-key prefix the send's outbox rows share, which is how the admin record counts copies sent, bounced and held back while those rows are kept; it is null where none was recorded.

#### Member announcements
`member_announcements` holds each community announcement a member submits: the member, the subject and body as typed, the status (`pending`, `approved` or `returned`), the administrator's comment and who decided and when, the places the member chose to publish it (the announce list, the news feed or the blog, or the announce list with one of the other two), the news item an approved post produced, and the `email_archives` row the approved send produced, and `summary_event_id`, the sanctioned event an organizer marked it as the after-event summary of; an approved row carrying it meets that event's summary obligation. A post only on the blog is written `approved` on submit with no deciding administrator. At most one row per member is pending; the member may change a pending row's text and places, or withdraw it, which sets it `returned` with no deciding administrator. An approval is guarded on the row's `version` the administrator read. The archive row stays the record of what was sent; account erasure deletes the member's rows and closes any open review item.

<< V2 SCOPE >> For a group-backed list these rows are not only a send log: they are the group's discussion, read on the group page per `M_Read_Group_Discussion`. `email_archives.parent_archive_id`, a nullable self-reference, carries the threading: a row with no parent opens a thread and a reply names the message it answers. Only sends to a group-backed list may set it, and a parent must belong to the same list, which the service enforces. The rows are retained indefinitely and are never edited or deleted, so a correction to a group message is a further message rather than a rewrite; account erasure clears `sender_member_id` and leaves the message standing.

#### Email templates
`email_templates` stores admin-editable subject and body templates keyed by `template_key`, each carrying a `pii_classification` (`public` / `internal` / `confidential` / `restricted`) that records how private its content is. The `email_templates_enabled` view exposes only templates where `is_enabled = 1`. Setting `is_enabled = 0` suppresses the corresponding automated email type without deleting the content.

#### Mailing list columns
`mailing_lists.is_member_manageable` controls whether members can self-subscribe/unsubscribe. It also decides whether a bulk send to the list carries the one-click unsubscribe headers: a list members cannot leave through the interface must not offer a mail-client button that leaves it, which is what would otherwise remove an administrator from the operational alert lists. Eight core lists are seeded at initialization; see the Seed Data section.

`mailing_lists.recipient_source` says where a list's recipients come from: `subscription` reads the `mailing_list_subscriptions` rows, and `group` reads the current roster of the group named in `source_group_id`. `CHECK` constraints tie the two columns together, so a group-backed list always names its group and a subscription-backed one never does. << V2 SCOPE >> For a group-backed list the roster is the only record of membership and no subscription row mirrors it; subscription rows on such a list carry deliverability state (`bounced`, `complained`, `suppressed`) rather than membership. Such a list also sends from a no-reply `from_identity`, which is not configurable: the platform takes no inbound mail, and a reachable reply address would put part of a group's record beyond the group's reach. Replies are composed on the group page.

### 4.9 Admin Operations

**Tables:** `work_queue_items`, `work_queue_topic_owners`, `member_messages`, `system_config`, `audit_entries`, `erasure_log`, `schema_migrations`, `system_job_runs`, `system_alarm_events`, `sns_alarm_events`  
**Views:** `system_config_current`

#### Work queue
Admin task queue keyed by `task_type`. Active `task_type` values include `member_contact_request` (member-submitted IFPA-admin contact requests; see `M_Contact_IFPA_Admin` and `A_Resolve_Contact_IFPA_Admin_Request`), `content_report` (a member's report of content that breaks the community standards, raised from the contact form as its own type so that it belongs to the moderation topic), `website_problem_report` (a member's report of a fault on the site, in the platform topic; see `M_Report_Website_Problem` and `A_Resolve_Website_Problem_Report`), `announcement_review` (a member's community announcement held for approval; see `M_Send_Announce_Email`), `member_post_review` (a member's blog post published without review beforehand, or a member's change to their own published post, read afterwards; one open row per post, pointing at the `news_items` row, its `reason_text` recording whether it was published and whether it was edited; see `A_Moderate_News_Item`), `media_flag_review` (an item members have reported; the card points at the takedown queue that owns the decision, and closes with it or when the item is deleted; see `M_Flag_Media` and `A_Moderate_Media`), `needs_organizer` (an event whose last living organizer deleted their account, was marked deceased or was removed by an administrator; the card points at the organizer-reassignment screen that owns the fix), `results_exception_request` (an organizer's request to excuse a division of a sanctioned event from the results requirement, in the sanctioning area; the row points at the event and its `reason_text` holds the request's id; see `EO_Upload_Results`), and the money events an administrator must see: `charge_dispute_review`, `partial_refund_review`, `unattributed_refund`, `payout_failed`, `membership_overcharge_review`, `recurring_donation_charge_declined`, `recurring_donation_paused`, `refund_failed_review`, and `reconciliation_discrepancy`. Each task type is declared once in the application's task-type table, which carries its label, its kind, its what, why and what-to-do text, its topic, the entity types it may point at, how its evidence renders, and the actions an administrator may take on it; the enqueue path refuses a type with no declaration, so no row can exist that the queue has no way to close. Admin notifications are routed by kind: a Team Alert (a security, data-integrity, or administrative-continuity event needing same-day action) emails the admin-alerts mailing list immediately on enqueue; a Someone Is Waiting or Housekeeping item surfaces on the work queue and in a periodic per-administrator digest of the open routine items. An administrator claims an item (`claimed_by_member_id`, `claimed_at`) to drop it from the other administrators' digests; an item left open and unclaimed past the stale threshold escalates once, listed in the day's single escalation email to admin-alerts, and `escalated_at` records that it was. Every such notification names the task type and links to the item, with no sensitive data. For `member_contact_request`, `content_report` and `website_problem_report` rows the full member message is held in the purgeable `detail_text` column (with a short `reason_text` summary preview); account erasure and the deceased contact scrub redact both, so member free text stays off the append-only audit ledger.

`status` carries `open`, `resolved`, and `dismissed`. An item an administrator acted on is `resolved`; one they read and ruled settled without acting is `dismissed`, which is what the internal-review close path writes. A fourth parked value was considered for an item waiting on a member's answer and rejected: eight statements select `status = 'open'`, among them the de-duplication probe that stops a second item being raised for the same member, and both close paths. A parked item would therefore admit a duplicate and then refuse to be closed. An item waiting on a member stays `open` and carries the wait on the message row instead. An administrator setting an item aside records that beside the status too, in `parked_at`, `parked_by_member_id` and `park_reason`, for the same reason a parked status was rejected. A parked item leaves the working list, the digests and the escalation sweep by those columns rather than by its status, and returns when the member answers a question on it or an administrator clears the park.

Items have no time limit: when the member an item is about is erased, or scrubbed as deceased, its `reason_text` is replaced by a placeholder, its `detail_text` and `park_reason` are cleared, and the row stays. The review item of a member's announcement is treated the same way when it holds a note.

#### Work-queue topic owners
`work_queue_topic_owners` records the one accountable owner of each work-queue topic: one row per topic (`finance`, `membership`, `platform`, `sanctioning`, `freestyle`, `moderation`), naming the owning administrator, with the usual stamp columns. Any administrator may change an owner, and every change appends an audit row with the owner before and after. The owner orients the queue page and the dashboard; who receives a topic's digest is the membership of its queue address, held outside the platform. A topic with no row has no owner and its items read as shared.

#### Member messages
`member_messages` carries an administrator's direct question to one member and that member's structured answer. Every message hangs off the work-queue item that raised the question, so the queue row stays the single record of the matter and the answer returns to the administrator where they were already looking; the originating `work_queue_items` id is therefore required, not optional, and there is no free-standing composer. One row per message: recipient member, sending administrator, originating work-queue item, subject, the message body, the expected answer kind (acknowledge, or confirm and correct a date of birth), status, the structured outcome, the member's optional note, and the sent and answered timestamps. The item's own status is untouched by a question: it stays `open` while it waits, and an administrator still decides when it closes. Messages have no time limit: when the recipient is erased, or scrubbed as deceased, the subject, body and note are cleared and the row stays.

The subject, the body and the member's note are owner-and-admin-private content held in purgeable columns: all three are cleared by account erasure and by the deceased contact scrub, each appending an `erasure_log` row, matching `birth_date` handling. The subject is included because an administrator writes it about a member, the same reason the outbound-mail scrub replaces a stored subject. The audit ledger records that a message was sent and answered, carrying the expected answer kind and the body length but never the body, so free text stays off the append-only ledger. Message content never travels by email: the member receives a content-free nudge to their verified login address and reads the message in the application, which is what lets the channel carry a date of birth at all.

#### System config
`system_config` is an append-only effective-dated key-value store. Each row represents the value of a config key from a given `effective_start_at` forward. The current effective value per key is provided by the `system_config_current` view (latest row with `effective_start_at <= now`). Changing a config value means inserting a new row; old rows are immutable (UPDATE and DELETE blocked by triggers).

`system_config_current` is the authoritative read surface for all runtime config lookups. All background jobs and application code MUST use this view for config reads; never query `system_config` directly unless building admin history UIs or audit reports.

Config values are admin-configurable. The numeric limits and time windows listed under Configurable Parameters in the user stories are stored here rather than hardcoded. Background jobs and application code read their thresholds from `system_config_current` at runtime, falling back to a built-in default where a key has no row. See the Seed Data section for the config keys and their default values.

`changed_by_member_id` is a typed FK to `members` (not free-form text). System-seeded rows at initialization use NULL for this field with a documented `reason_text` explaining the system origin.

One key is written by the application rather than seeded or administered: `payments_declared_mode`, appended by the web process at boot only when the deployment's declared arming state differs from the last row recorded, so the payments health page can say since when the declared mode has held. It is an observation with a null author, not a setting, and it has no seed row.

#### Schema migrations
`schema_migrations` records which migration files have been applied to a database. Production is the one database that is never rebuilt, and a migration file is the only way a schema change reaches it; every other database is built whole from `database/schema.sql`. Without this record the only way to know production's schema is to read production, and a restore is worse still, because the restored file is at whatever point the snapshot was taken and nothing in it says which migrations it now lacks.

One row per applied file: its name, a checksum of its bytes, when it was applied, and who applied it (`applied_by`: the host account the deploy connected as, plus the job-role session name where the run acted as one). Migration files are named `NNNN_snake_case_description.sql`, numbered from `0001` with no repeat and no gap, and the deploy applies a numbered file only on top of every lower-numbered one already recorded here. Every build also writes one baseline row, `baseline:schema.sql`, carrying the checksum of the schema it was built from, so the chain is anchored to a known starting point. The row is written inside the same transaction as the migration itself, so a migration that rolls back leaves no claim to have run. The checksum separates "already applied" from "the file has been edited since it was applied"; the second is refused, because the database no longer matches the file that names its state, and the fix is a new migration rather than a re-run. A database built from `schema.sql` records the bundled migrations as already applied, since the schema file already carries their effect, so every migration's schema change is also written into `schema.sql`, and a parity test holds the two in agreement. The schema production was built from is committed as a frozen baseline, `database/baseline-schema.sql`, never edited once production is live; CI replays it with every migration against `schema.sql`, and a production deploy refuses a release whose baseline checksum is not the baseline row recorded here.

#### Job runs
`system_job_runs` holds one row per periodic job per pass: name, start, finish, status, and `details_json`, the result the job returned. Each job's rows are pruned by the retention the job registry declares for it, always keeping the job's last success: 400 days for most jobs, 30 for the frequent media-lease reclaim. For some jobs the result is the record, so their retention follows the record's: the nightly payment reconciliation returns its whole report (window, provider mode compared, rows set aside, per-pass findings, issues raised and resolved, gross totals by category and currency), the admin Financial Reports view reads those rows back rather than keeping a second table of reports, and its rows are kept for `payment_retention_days`. A job that throws leaves a failed row with the error text and no result.

#### Audit log
`audit_entries` is an append-only, privacy-safe ledger. IP addresses and user-agent strings are **never** stored. UPDATE is blocked by a DB trigger, and DELETE is refused for any row inside the `audit_retention_days` window (never less than 2555 days). The daily `SYS_Purge_Audit_Entries` job deletes rows older than that window; its trail is its `system_job_runs` row. Actor context uses `actor_type` + `actor_member_id` (NULL for system actors).

`data_origin` records whether the row came from real business (`live`), a rehearsal (`test`), or a process that could not tell (`unknown`). Rows written while the production-live marker reads anything other than live, such as rehearsals, payment-provider exercises and the operator bootstrap, land in the same production ledger as real activity; the stamp is what stops them reading as real member activity. It is resolved once at process start from the production-live marker and defaults to `unknown`, never `live`, because the ledger is append-only and a wrong stamp can never be corrected.

**`action_type` catalog.** The `action_type` column is application-controlled (no CHECK enum). Every value is a dotted `domain.event` (e.g. `auth.password_change`, `payment.succeeded`); the convention binds every event.

Emitted values, grouped by namespace:

- **`auth.*`**: `login_rate_limited`, `password_change`, `password_change_notification_failed`, `password_reset` (a member's reset; an unfinished account's is not audited), `password_reset_notification_failed`, `reset_link_sent` (an administrator sending a password reset link to a member whose mail a bounce or a spam report stopped, once the mail provider's block on the address is lifted; it holds no address), `register_notification_failed` (named on the operator alarm line only: the account is a registrant, so no row is written), `account_deleted` (an account deleted by its member, or by an administrator, an expulsion included; the metadata records the grace period they were told, how much media and how many galleries went with it, how many upcoming registrations were withdrawn, how many events were left without an organizer, whether a recurring gift was cancelled, and whether the record keeps publishing under an honour), `account_restricted` and `account_restriction_lifted` (an administrator restricting an account, with the reason, or lifting the restriction, with any reason given; a lift by the daily discipline pass when a board suspension ends is written by the system actor).
- **`claim.*`**: `legacy_account` (legacy-account claim completed), `historical_person` (direct historical-record claim completed), `refused` (a claim submit the server-side re-check refused, with the reason and the evidence block), `dispute_opened` (a member filed a dispute over a record somebody else holds, written once per dispute and only for the filing) and `revert_applied` (an administrator upheld a dispute, or undid a member's claims with no dispute open, and cleared every identity link the holder claimed, each named in the row, written with the state change, per A_Review_Member_Link_Help_Requests and A_Override_Member_Data).
- **`legacy.*`**: `anchor_declared` (a former surname or old email added, by anchor id), `auto_link_revert` (a claim taken back; it lists by id each result that credited both the member and the record, and which of the two each was left with: the member where they were registered for that event, otherwise the record; and it names the profile fields it cleared), `historical_person_corrected` (an administrator's correction of a historical-person record, carrying each changed value before and after, and, for a name, how many results and consecutive-kicks records carrying the old name changed with it). Every claim, refusal and answer row carries the claim evidence block described under `M_Claim_Legacy_Account`: email addresses as keyed hashes and anchors by id, never a name or a date of birth.
- **`wizard.*`**: `complete`, `club_affiliations.confirmed`, `club_affiliations.declined`, `club_affiliations.cap_hit`, `club_affiliations.former_only` (a Yes to an old club the person says is not active anymore), `club_affiliations.needs_review` (a confirmed old club waiting for an administrator to settle it), `club_affiliations.promoted` (a leadership card that made its holder a co-leader; one that made them only a member is `confirmed`), `legacy_claim.never_had_account` and `legacy_claim.cannot_find_record` (which of the two non-claiming answers finished the claim task, with the candidates shown, written in the transaction that completes it; two values rather than one carrying the answer in metadata, because the ledger is read back by action type and the members who held an old account and cannot find it are the population an administrator can help, marked nowhere else), `held_answer.dropped` (an answer held during onboarding that could not be applied when completion ran, because the rules refused it or its replay faulted, with the step, the answer kind and the reason; a claim lost this way also writes `claim.refused`, which carries the record chosen, by id, and the claim's evidence; the club-affiliation and promotion rows are written in the completion transaction).
- **`club.*`**: `created`, `member_joined`, `member_left`, `primary_swapped`, `marked_inactive`, `reactivated`, `coleader_stepped_down`, `admin_leader_assigned` and `admin_leader_demoted` (an administrator assigning or demoting a club leader), `promoted_from_candidate` (a candidate club promoted to a real one), `coleader_volunteered` (a member offering to co-lead a club), `auto_demoted` (an administrator applying the cleanup rules, which make inactive a club that met the inactivity predicate), `content_edited` (a leader editing their own club's details: name, description, city, region, external URL and whether it shows, carrying every changed field's value before and after), `content_corrected` (an administrator correcting those details, and the club's country, on behalf of co-leaders who cannot or will not, carrying any reason given and every changed field's value before and after, distinct from the co-leader's own `content_edited` because the surface that reads the ledger is looking for what was done on somebody else's behalf), `hashtag_corrected` (an administrator updating the club's hashtag, which is also its address, with any reason given; members cannot change it, an administrator can), `revived_by_affiliation` and `revived_by_leadership_claim` (an inactive club returning to active because a member affiliated with it or claimed its leadership), `cover_photo_set` and `cover_photo_removed` (a co-leader making a photo the club's cover, recording the photo and the one it replaced, or clearing the cover; the photo itself is unchanged).
- **`tier.*`**: `purchase_grant`, `legacy_claim_grant`, `governance_set`, `governance_removed`, `auto_link_revert` (a claim taken back, written only when the member's tier moved), `admin_override`, `hof_grant` and `bap_grant` (an administrator granting a Hall of Fame or Big Add Posse honour, which carries the Tier 2 membership the honour confers, the badge, and the induction year), `hof_grant_removed` and `bap_grant_removed` (taking back a grant made in error, with the mandatory reason, which clears the badge and its year, unless the member's claimed competition record carries the same honour, and leaves the membership tier alone, because a member may hold that tier for reasons unconnected to the honour; the year cleared is kept).
- **`payment.*`**: `checkout_started`, `donation_checkout_started`, `succeeded`, `refunded`, `canceled`, `partially_refunded`, `attempt_declined` (a card the bank refused; deliberately not named `*_failed`, which is reserved for platform faults that raise the operator alarm), `payout_rejected`, `queue_item_resolved`, `receipt_sent` (the platform queued a member's receipt for a payment that succeeded, once per payment; the per-recipient outbound copy is deleted once it ages past the outbound-copy retention window, so this is the durable record that a gift was acknowledged), `refund_not_returned` (a refund the provider could not return to the card, or reversed; named like `payout_rejected` rather than `*_failed`, which is reserved for platform faults that raise the operator alarm; the payment row keeps its status and the case is put in front of an administrator), `compliance_anonymize_failed`, `reconciliation_issue_raised`, `reconciliation_issue_resolved`, `recurring_donation_activated`, `recurring_donation_updated`, `recurring_donation_canceled`, `recurring_cancel_requested`, `recurring_charge_succeeded`, `recurring_charge_declined`, `recurring_charge_amount_updated`, `recurring_donation_checkout_abandoned` (a recurring-gift checkout the member started and never completed), `dispute_opened`, `dispute_updated`, `dispute_closed`, `dispute_funds_withdrawn` and `dispute_funds_reinstated` (the card-dispute stages the payment provider reports, the last being the money returning when a dispute is won).
- **`active_player.*`**: `grant`, `extend` (a grant that lengthens an existing period rather than opening a new one), `expire`, `end`, `admin_correction` (an administrator correcting an expiry from the member record, the one write allowed to move an expiry earlier, which is how a standing granted in error is taken back).
- **`support.*`**: `contact_request_resolved`, `problem_report_filed`, `problem_report_dismissed` (an admin recording that a member's website problem report became a bug report, or dismissing it; neither notifies the member), `help_request_approved`, `help_request_rejected` (an admin approving or rejecting a member's link-help request, each answer notifying the member; the request itself is its work-queue row, and the member's own submitted payload never enters the metadata, because the ledger is exempt from the PII purge).
- **`member_message.*`**: `sent`, `answered` (an administrator putting a direct question to one member from the work-queue item that raised it, and the member's answer). The metadata carries the expected answer kind, the structured outcome, and the lengths of the question and the note, never their text: the subject, the body and the note are owner-and-admin private and live only in the purgeable columns on `member_messages`.
- **`member.*`**: `profile_updated`, `pii_purged`, `deceased_pii_scrubbed`, `pii_erasure_failed`, `name_corrected` (an administrator correcting a member's recorded legal name and display name from the member record; the metadata carries each changed name before and after, because a correction made on someone else's behalf is reviewable and reversible only from a trail that says what the name actually was, and the surface that reads it is admin-only; it covers the competition record the member holds, by id), `login_email_replaced` (an administrator replacing a member's login email, with the mandatory reason; neither address enters the ledger), `slug_corrected` (an administrator moving a member's profile URL, recorded with the old and the new value; the metadata also records whether the member's uploader tag and player tag moved with them and how many media rows followed each, because that is what keeps their uploads, galleries and player credits resolving), `deceased_marked` and `deceased_reverted` (an administrator recording that a member has died, and removing a marking made in error inside the grace period; marking a sitting director also ends their board standing, on its own `tier.governance_removed` row, and removing the marking does not restore it; the metadata records whether a linked historical record followed, how many future event registrations were withdrawn, and, on a marking, which recurring donations were set to cancel at period end or ended at once, and the same pair carries the affirmative-only flag on an unlinked historical record, where `entity_type` is `historical_person`), `profile_corrected` (an administrator correcting a member's profile on their behalf, carrying any reason given, mandatory when the bio is cleared, and each changed field's value before and after; it is distinct from `profile_updated`, which is the member editing their own record and records field names alone, because a member's edit of their own record is the one change that keeps no values), `discipline_recorded` (an administrator recording the IFPA board's decision under Article X of the bylaws, with the board's reason; the metadata records the decision row, the outcome and its dates, and never who decided or the member's login address).
- **`admin.*`**: `role_granted`, `role_revoked` (steady-state admin-role grant and revoke via A_Manage_Admin_Role), `bootstrap_grant` (production single-shot SSM-token grant, for the first admin or a recovery, with the operator's reason and the ids of the members who already held the role), `dev_register_allowlist_grant` (dev/staging register-allowlist admin bootstrap), `loss_alert_raised` and `loss_alert_dismissed` (the administrator-loss recruitment alert raised and closed via SYS_Detect_Admin_Loss), `loss_alert_failed` (a raise the daily sweep could not complete), `bootstrap_token_delete_failed` (the first-admin grant committed but its single-shot token could not be deleted, so an operator must remove the parameter by hand).
- **`admin.club_cleanup.*`**: enumerated rather than left open, so the inventory can be checked rather than merely read. Club-level resolutions `demote_inactive`, `archive`, `dismiss`, `park`, `promote`; candidate resolutions `candidate_park`, `candidate_dismiss`, `candidate_demote`, `candidate_archive`, `candidate_confirm_junk`, `candidate_promote_dormant`, the last four carrying the classification or lifecycle state before and after; a `dismiss` that closes members' reports lists them by id; rulings on a possible duplicate `duplicate_different` and `duplicate_park`; plus `combine` (one record folded into another, on the record that went, naming the one kept, counting what moved, and listing by id what moved or was dropped), `contact_members` (a leader-recruitment mailing to a club's members), `contact_coleaders` (an administrator's mailing to a club's co-leaders, recording how many it reached) and `delist_residue` (unconfirmed legacy affiliations moved to former-only). The club and candidate action names are interpolated into the value at the call site, so they are not literals the convention gate can see; this list is what a reader and a reviewer check against.
- **`config.*`**: `updated` (an administrator changing a runtime-tunable value from the System Parameters screen, under the `configuration` category, with the old and the new value in the metadata and the administrator's mandatory reason as the entry's own reason), `price_scheduled` (a membership price added to a product's schedule, under the `pricing` category as the pricing section of this document requires, with the old and the new amount in cents and the date the new price starts).
- **`email.*`**: `bounce_recorded` and `complaint_recorded` (a bounce or complaint the mail provider reported against a member's address), `recovery_requested` (a member whose address bounced asked to resume mail to it, which lifts the provider's block and sends a verification link to the same address), `address_recovered` (a bounced member opened that link or completed a password reset, clearing the bounce and turning back on the lists it paused; carries how many), `complaint_withdrawn` (a member who reported a message as spam turned a mailing back on, which withdraws the report; carries the list), `suppression_lift_failed` (the mail provider refused to take a member's address off its suppression list, so nothing on the platform side changed), `recovery_link_failed` (the provider took the address off its list, but the verification link could not be issued or queued, so the member is told to try again), `outbox_retention_cleanup_failed` (the daily pass could not delete the per-recipient outbound copies that had aged past their retention window, so recipient addresses are still held), `unsubscribed_one_click` (a member withdrew one mailing-list subscription through the one-click unsubscribe header on a bulk message, acting from their mail client without a session; carries the subscription's status before and after), `dead_letter_reviewed` (an administrator looked at a message the sender gave up on, one in a terminal failure state that nothing else in the platform can move, and recorded, with an optional note, that it is settled; it asserts nothing about delivery and the message keeps its status), `message_opened` (an administrator opened one message on the email log; carries the message's template, the recipient by member id, whether the message's own text, an example or nothing was shown, and any reason given, never the address or the text).
- **`mailing_list.*`**: `created`, `updated` and `archived` (an administrator creating, editing, or archiving a mailing list; an edit carries each changed field's value before and after; archiving preserves every subscription and every past send and only stops the list being offered), `subscription_adjusted` (the exceptional change an administrator makes to one member's subscription on that member's behalf, or their adding a member to an administrators-only list; carries any reason given and the subscription's status before and after, `none` before for a member who was not on the list, and names the member by id), `broadcast_sent` (a composed message handed to the send path for a list, recording the archive row it was written to and how many copies were queued and suppressed; the subject and the message live on the archive row, not in the ledger), `subscribed` and `unsubscribed` (a member's own choice on their email-preferences screen, recorded only when a row actually moves, carrying the subscription's status before and after, `none` before for a member who held no row; the one-click header withdrawal is recorded as `email.unsubscribed_one_click` instead, because the two are made through different authorities).
- **`announce.*`**: `published` (a member's post only on the blog published on submit, naming its places, the news item and the review item it raised; no member words), `approved` and `returned` (an administrator approving a member's held community announcement, which publishes it to the places the member chose, the announce list, the news feed or both, or sending it back with a note; the row names those places, the archive row the send wrote and the Community post the approval produced, and whether the daily limit was overridden, and neither the member's words nor the administrator's note enters the ledger, which is exempt from the PII purge).
- **`news.*`**: `item.created` (an administrator writing a News item, recording its publication time and the event or club it is about), `item.updated` (an administrator editing a News item's title, body, link or publication time, carrying each changed field's value before and after, because the item may be another administrator's or one the platform wrote), `item.rejected` and `item.restored` (an administrator hiding an item from every public news surface with any reason given, mandatory for a member's post, and showing it again), `item.deleted` (an administrator deleting an item permanently, with any reason given, mandatory for a member's post, recording its type, publication time, linked entity and author by id, and its title and body, a member's post included), `item.author_updated` (a member changing their own Community post or blog post, recording its type and the changed field names only), `member_post_reviewed` (an administrator marking a member post's after-publication review done).
- **`email_template.*`**: `updated` (an admin editing a registered outbound template through the template editor, carrying each changed field's value before and after).
- **`event.*`**: `created` (a member creating an event on the platform, recording its hashtag, its starting status and whether it took the sanctioned path), `details_edited` (an organizer changing the event's own fields, recording each changed field before and after, because the event is a record its organizers all edit), `division_added`, `division_changed` and `division_removed` (an organizer adding, changing or removing a division, recording which division and, on a change, each changed part before and after, and on a removal everything the division held, the entries it took and the id of any results exception request deleted with it), `organizer_assigned` and `organizer_removed` (an organizer adding or removing a co-organizer, or an administrator putting a member in charge of an event or taking them off it with any reason given, each recording which member; the pair exists because an event whose only organizer leaves is otherwise silently unrunnable, and an administrator's assignment is also what closes the queue item that said so), `organizer_stepped_down` (an organizer leaving the event themselves, which the sole organizer cannot), `registration_withdrawn` (a member withdrawing their own registration before the event's registration cutoff, recording which registration), `registration_partner_changed` (a member changing the doubles partners on their own registration, recording the registration and the changed field's name only; where that, a withdrawal, or an organizer or administrator canceling a registration leaves another member's own entry without its partner, a row by whoever acted names each such entry and the partner it had), `registration_status_changed` (an organizer stopping or resuming online registration without changing the event's status, recording the setting before and after), `registration_closed` (an organizer closing the registration window for good, or the deadline job closing it once the cutoff has passed, recording the cutoff date), `registration_canceled` (an organizer or administrator canceling one registration, with the mandatory reason, recording which registration and member), `registration_added` and `registration_corrected` (an organizer or administrator adding a member to the event as a competitor, or changing an entry's divisions, doubles partners, Amateur choices or paid-at-the-event mark, recording which registration and member and the entry's division and partner ids, Amateur choices and paid mark before and after; an administrator's also carries any reason given), `canceled` (an organizer or administrator canceling the event, with the mandatory reason, recording the status it left and how many registrants it reached), `deleted` (an organizer deleting an event that never took a registration, with the mandatory reason, recording its hashtag, its fields, its divisions, its organizers and the news items deleted with it), `participants_emailed` (an organizer emailing the event's confirmed participants, recording the archive row that holds the message and how many it reached), `corrected` and `description_cleared` (an administrator correcting the event's fields, host club, fees or sanction, or clearing its description, with any reason given, mandatory when the sanction is revoked or the description cleared, and each changed value before and after), `division_corrected` (an administrator correcting or removing a division an organizer can no longer change, with any reason given, mandatory when a removed division has entries, the same values, on a change from doubles each partner taken off an entry, and on a removal the entries it took and the id of any results exception request deleted with it), `sanction_requested` (an organizer submitting the sanction request; one sent again after a rejection carries each changed answer before and after), `sanction_approved` and `sanction_rejected` (an administrator's decision, with its note or reason), `sanction_awarded` (an administrator recording a Board-awarded World Championships, citing the decision), `results_uploaded` (an organizer committing a results upload, recording the upload, its row count, any division it added, how many it marked attended, how many participants it accepted without a registration match, any waiting exception request deleted with it, the status before and after, and the file's hash so the same file committed twice is recognised), `attendance_marked` (an organizer marking a confirmed registration attended, by hand or through a results upload, recording the registration, the member and the Active Player expiry before and after), `attendance_corrected` (an administrator marking a registration attended or taking the mark back, with any reason given and the value before and after), `not_held` (an organizer saying an unsanctioned event that ended with no results did not take place, recording its last day), `not_held_cleared` (an attendance mark or a results upload taking that statement back, recording when it was made and by whom), `results_exception_requested` (an organizer asking that a division of a sanctioned event be excused from the results requirement, recording the request, the division and the queue item; the organizer's reason stays on the request), `results_exception_granted` and `results_exception_declined` (an administrator's decision on it, recording the same ids, a decline with its reason), `result_corrected` (an administrator correcting a published result's placement, score, division, a competitor's displayed name or who a competitor is credited to, carrying the published evidence as its reason and each changed value before and after), `result_added` (an administrator adding a result left out of a competition that already has results, with the published evidence and the whole entry and its competitors), `result_removed` (an administrator removing a published result, with the published evidence and the whole entry and its competitors), `discipline_corrected` (an administrator correcting a discipline's sport family or its aggregate-standing mark, with the same evidence and values), `cover_photo_set` and `cover_photo_removed` (an organizer making a photo the event's cover, recording the photo and the one it replaced, or clearing the cover; the photo itself is unchanged).
- **`freestyle.*`**: `trick.updated`, `trick.published`; `trick_alias.created`, `trick_alias.updated`, `trick_alias.deleted`; `trick_modifier_link.created`, `trick_modifier_link.deleted`; `modifier.created`, `modifier.updated`; `family.updated`; `set.created`, `set.updated`; `glossary_term.created`, `glossary_term.updated`, `glossary_term.removed`; `operator.created`, `operator.updated`; `trick_source.created`, `trick_source_link.created`, `trick_source_link.deleted`; `record.created`, `record.updated`; `consecutive_record.created`, `consecutive_record.updated`, `consecutive_record.deleted`; `adjudication_notation.authored` (curation of the freestyle corpus, authoring an execution notation onto an Emerging Vocabulary ruling, and creating a canonical trick from that authored draft, per A_Edit_Freestyle_Trick and its siblings; an update carries each changed field's value before and after, a deletion or removal keeps what was removed, and publishing a trick keeps the curator's choices and its ruling's changed values before and after).
- **`alarm.*`**: `acknowledged` (an admin's acknowledgment via `A_Acknowledge_Alarm`; an alarm's raise and clear are recorded on `system_alarm_events`).
- **`work_queue.*`**: `parked`, `unparked` and `topic_owner_changed` (an administrator setting a work-queue item aside, with any reason given, and returning it to the working queue; the item row keeps only its current park, so these rows are the lasting record of who set work aside, when and why; and an administrator changing a topic's accountable owner, with the owner before and after).
- **`media.*`**: `member_uploaded`, `curated_uploaded`, `member_edited`, `curated_edited`, `member_deleted`, `curated_deleted`, `curated_url_reference_added`, `curated_url_reference_edited`, `curated_url_reference_deleted`, `member_gallery_created`, `curated_gallery_created`, `member_gallery_updated`, `curated_gallery_updated`, `member_gallery_deleted`, `curated_gallery_deleted`, `flagged`, `deleted`, `flag_resolved`, `flag_cleared`, `member_gallery_moderated` (an administrator acting on a member's own named gallery: clearing an abusive name or description, or setting its ordering and tag sets; it carries any reason given, mandatory when a name or description is cleared, and each changed value before and after, and is distinct from `member_gallery_updated`, which is the owner editing their own gallery, because the surface that reads the ledger is looking for what was done on somebody else's behalf), `member_item_moderated` (an administrator clearing the caption of a member's media item, or removing its external link or a hashtag from it, with the mandatory reason and each changed value before and after), `tag_retired` (an administrator taking an abusive freeform hashtag out of circulation, which detaches it from every media item and gallery criterion that named it; the metadata records the tag as stored and as displayed, how many rows were detached, and the media items and galleries by id). A member gallery's own entries name it by a keyed hash of its id, because the id holds the owner's profile address and the gallery's name, and leave out its automatic `#by_` hashtag, which holds the profile address too; a curated gallery's entries keep the plain id. An edit of a curated item or gallery carries each changed field's value before and after, and a deletion keeps its text, tags and source, never the file. A takedown is one action however it was reached, so `deleted` covers both a decided report and an administrator removing an item from a member's record with no report in front of them; its metadata carries `flagsResolved`, which is zero in the second case, and `isAvatar`, because a profile picture and a gallery photo are both photos and the ledger has to tell them apart.
- **`testkit.*`**: `persona_seed`, `persona_switch`, `persona_login`, `persona_refresh` (dev/staging persona-harness audit markers), `finance_demo_run` (the finance persona's journey naming the reconciliation run, the digest run and the digest mail it made, so the persona refresh removes exactly those).

Reserved names for designed surfaces that do not emit yet (account lifecycle, voting and recognition) follow the same convention when they land: `event.needs_organizer_raised`, `event.needs_organizer_resolved`, `vote.cast`, `vote.eligibility_snapshot_taken`, `vote.ballot_tallied`, `hof.nomination_submitted`, `hof.affidavit_submitted`.

This list is the authoritative inventory; new action_types must be added here as part of any code change that introduces a new event type, and the owning service's file-header JSDoc must declare its audit emissions in its Side effects section.

#### Erasure log
`erasure_log` is an append-only ledger of applied PII erasures (UPDATE and DELETE blocked by DB triggers). Each row records one erasure shape applied to one entity: `erasure_kind` is `account_pii_purge` (full anonymization of a deleted account) or `deceased_contact_scrub` (contact-only erasure of a deceased member's record). The ledger serves two purposes. First, any restore from backup re-applies, before restored data becomes reachable, every erasure the restored data shows as due (an account still soft-deleted or still flagged deceased, past its grace window), so an erasure cannot be silently undone by routine recovery (DD §1.2); the ledger rows are rolled back with the snapshot, so the replay works from that restored state rather than from the ledger. Second, it is the authority on which erasure shapes a member row has received, since both shapes must set `personal_data_purged_at` to satisfy the members credential CHECK; a contact-scrubbed row can still receive the full purge, and a fully purged row receives nothing further.

#### Alarms
`system_alarm_events` tracks infrastructure and operational alarms, and one-off notices with no return to normal (AWS Health events, security findings, a backup deleted by hand, any other notification on a feed topic), which acknowledging ends; a notice's `details_json` carries the key of the event or finding it reports, so repeats of it while unacknowledged update one row. `acknowledgment_note` is set alongside `acknowledged_at` when an admin acknowledges an alarm. `sns_alarm_events` claims each inbound alarm-notification message identifier so a redelivery is processed exactly once, parallel to `ses_events` for SES feedback and `stripe_events` for payment webhooks. It also records each notification's alarm state and the time the monitoring service changed it, which is how a notification arriving after a newer one for the same alarm is recognised and ignored. Rows of both tables are kept without a time limit.

### 4.10 Payments

**Tables:** `stripe_events`, `stripe_webhook_failures`, `recurring_donation_subscriptions`, `recurring_donation_subscription_transitions`, `payments`, `payment_status_transitions`, `reconciliation_issues`  
**Views:** `recurring_donation_subscriptions_active`

#### Two payment models (US §1 Global Behaviors)

**One-time payments** (membership dues, event registrations, one-time donations): keyed by Stripe `payment_intent_id`.

```
State machine (DB-enforced by trg_payments_status_monotonicity):
  pending → succeeded | failed | canceled
  succeeded → refunded
```

Same-status no-ops are allowed (idempotent webhook redelivery). No backward transitions. The trigger admits `failed`, but no payment event writes it: a declined attempt leaves the payment `pending`, and an expired checkout makes it `canceled`.

> **Vocabulary note:** The US uses the term "completed" for a successfully processed one-time payment. This schema uses `'succeeded'` to align with Stripe's `payment_intent` status vocabulary and avoid ambiguity with the event `status` value `'completed'`. This is an intentional deviation from US terminology, documented here.

**Recurring donations** (Stripe Subscriptions): keyed by `stripe_subscription_id` + `stripe_invoice_id` once the provider has confirmed the subscription. State management is application-enforced (see APP-005); the DB does not restrict subscription status transitions.

The row is written when checkout opens, before the provider has minted anything, so a recurring gift is never invisible locally and an abandoned checkout leaves a trace. That opening row carries `status = 'incomplete'`, no provider identifiers, and the `checkout_session_id` as its only handle. `customer.subscription.created` promotes it and fills the identifiers in; `checkout.session.expired` closes it out as canceled. A table CHECK enforces that only a row the provider is not billing may lack the identifiers, so a confirmed subscription can never be missing them.

#### Price and amount charged

`amount_cents` and `currency` hold the price, in US dollars, which is also what the provider's objects carry and what reconciliation compares. `charged_amount` and `charged_currency` hold what the payer was charged when they chose another currency at checkout, in that currency's smallest unit, which for a currency without decimal places is the whole unit. Both are null when the payment was made in the price currency, when nothing was paid, and on yearly donation charges, whose settling event does not carry them. They are kept when a payment is anonymized, as the amount and currency are.

#### Provider mode

`payments.provider_livemode` records whether the payment provider handled the charge in live mode (`1`) or test mode (`0`), taken from the flag the provider sets on its own objects rather than inferred from an identifier. Test-mode checkout sessions carry a distinguishing prefix but payment intents do not, and a renewal charge carries no checkout session at all, so no identifier rule can label every row correctly.

The column is nullable, and null means the mode was never recorded: a row written before the column existed cannot be back-derived. Admin surfaces mark test and unknown rows and leave live rows unmarked, so an absent value can never be mistaken for a real charge.

Money totals go further than marking: they count live rows only, and say on their face how many rows were set aside, so a rehearsal charge can neither inflate a reported figure nor disappear from one without explanation.

`recurring_donation_subscriptions.provider_livemode` mirrors the payments column: set from the provider's own flag when `customer.subscription.created` confirms the subscription, null on the opening row and on rows written before the column existed. The nightly reconciliation compares only rows whose recorded mode matches the loaded credential's, since a live key cannot list test-mode objects; rows of the other mode are set aside and counted on the run, and rows whose mode was never recorded are compared.

#### Stripe timestamp fields
`stripe_events.stripe_created` and `payments.last_stripe_event_created` are stored as **ISO-8601 UTC TEXT** (consistent with the schema's universal timestamp convention). Stripe delivers these as Unix epoch integers; the application must convert at write time:

```sql
strftime('%Y-%m-%dT%H:%M:%fZ', stripe_event.created, 'unixepoch')
```

#### Stripe event deduplication
`stripe_events` deduplicates all incoming webhook events by `event_id` (Stripe's globally unique event ID), regardless of payment model. The row is claimed inside the same transaction as the state change it guards, so a handler that throws rolls the claim back and leaves no row: a redelivery then re-runs cleanly rather than being mistaken for a duplicate. A row therefore exists only for an event that was processed, and the table records just the event's identity, type, Stripe creation time, and the moment it was processed. Rows are kept without a time limit. Delivery failures cannot be recorded here: a rejected signature never yields an event id to key on, and a failed handler rolls its claim back. They are counted instead in `stripe_webhook_failures`, a time-bucketed counter table the controller increments on every rejected delivery, which is what the admin payments health view reads. One row per five-minute bucket per reason, incremented in place rather than one row per delivery: the webhook endpoint is public and unauthenticated by design, so per-delivery rows would let anything on the internet inflate the database holding the money records. The same rejection also emits the structured `webhook.delivery_failed` log line feeding the CloudWatch metric filter and its alarm; the table serves the administrator, the metric wakes the operator.

#### Recurring subscriptions view
- `recurring_donation_subscriptions_active`: `WHERE status NOT IN ('canceled', 'incomplete')`. Use for active-subscription queries. `incomplete` is excluded because a checkout that was opened and never completed is not a donation: it must not reach the member's history, the admin surfaces, or the provider comparison.
- Query the bare `recurring_donation_subscriptions` table directly when canceled or unconfirmed subscriptions are relevant (e.g., reactivation, reporting, or the reconciliation sweep for checkouts that resolved neither way).

#### Subscription lifecycle event codes (controlled vocabulary)
`lifecycle_event_code` values in `recurring_donation_subscription_transitions`:

| Code | Meaning |
|------|---------|
| `activated` | Subscription created and active |
| `charge_succeeded` | Billing cycle payment succeeded |
| `charge_failed` | Billing cycle payment failed |
| `cancel_requested` | Member or admin requested cancellation |
| `canceled` | Stripe confirmed cancellation |
| `updated` | Amount or interval changed |

#### Payment dual-write (APP-003, APP-004)
Every `payments.status` change **must** be paired with a `payment_status_transitions` INSERT in the same transaction. The DB does not enforce this pairing; the application must.

#### Reconciliation issues
`expires_at` is set at INSERT using the `reconciliation_expiry_days` config key: `strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+' || reconciliation_expiry_days || ' days')`. It is set again, the same number of days ahead, when the issue is resolved and each time a run carries it forward. The cleanup job deletes rows WHERE `expires_at <= now AND status = 'resolved'`.

The `ux_recon_outstanding_dedup` partial unique index enforces at most one outstanding issue per distinct discrepancy, keyed on `issue_type` plus the three provider references and the local `subscription_record_id`. The references are wrapped in `COALESCE` because SQLite treats NULLs as distinct in a unique index, so a discrepancy carrying no local payment id would otherwise never collide with itself. The local reference is part of the key because one discrepancy class has no provider reference by definition: a recurring checkout that was opened and never resolved carries no subscription, intent or invoice id, which is precisely what the discrepancy says. Without it every such issue collapsed onto one slot, so an outage stranding several members surfaced as a single issue naming one of them. The index is partial on `status = 'outstanding'`, so resolving an issue frees the slot. A discrepancy still present on a later run with the figures it had when resolved is carried forward as a reconciling item, listed on that run's report and the Treasurer's digest with its resolution note, who resolved it and when, and is not raised again; changed figures (amount, currency, local or provider status, provider reference) raise a new issue, and an item the run no longer finds has cleared. This is what makes the reconciliation pass idempotent: a check-then-insert in application code cannot deliver that on its own, because two overlapping runs both read "not present" before either commits.

### 4.11 System Configuration & Pricing

**Table:** `system_config`  
**View:** `system_config_current`

Membership pricing is stored as config keys in the same `system_config` table as all operational parameters:
- `tier1_price_cents` (integer cents, e.g., `1000` = $10.00 USD)
- `tier2_price_cents` (integer cents, e.g., `5000` = $50.00 USD)

Values are stored in integer cents for consistency with payment tables. UI layers convert to USD for display.

Like all config values, pricing is changed by inserting a new row with a new `effective_start_at`. Past rows are immutable. The history of all price changes is directly queryable from `system_config` filtered by pricing keys. There are no separate pricing tables.

Price changes are audit-logged via `audit_entries` with `category = 'pricing'` and old/new values in `metadata_json`.

### 4.12 Member Tier Grants

**Table:** `member_tier_grants`

Append-only ledger of lifetime membership tier changes only. UPDATE and DELETE are blocked by DB triggers. This ledger MUST NOT carry Active Player, event-attendance, vouch, or club-join provenance; those write to `active_player_grants` (§4.13a) instead.

#### `change_type` values

| Value | Meaning |
|-------|---------|
| `grant` | New lifetime tier awarded (purchase, HoF/BAP induction, legacy claim) |
| `revoke` | Lifetime tier removed by admin (does not run on refund; see APP-006) |
| `correct` | Admin correction of an erroneous prior row |
| `governance_set` | Tier 3 governance status assigned; `new_underlying_tier_status` records the lifetime tier the member returns to when governance ends |
| `governance_removed` | Tier 3 governance status removed; `new_tier_status` reverts to `old_underlying_tier_status` (which must be set on this row) |

> **No `extend` or `expire`:** membership tiers do not expire under the current IFPA rules (US §1.2). All temporary lifecycle behavior lives in `active_player_grants` (§4.13a).

#### `reason_code` vocabulary (extensible, no DB CHECK)

| Code | Meaning |
|------|---------|
| `purchase.tier1` | Tier 1 IFPA Member purchase |
| `purchase.tier2` | Tier 2 IFPA Organizer Member purchase |
| `honor.hof_tier2_grant` | Hall of Fame induction grants Tier 2 |
| `honor.bap_tier2_grant` | Big Add Posse induction grants Tier 2 |
| `governance.tier3_set` | Tier 3 governance assigned |
| `governance.tier3_removed` | Tier 3 governance removed (reverts to underlying tier) |
| `admin.role_grant_tier2` | Admin role granted; the role's Tier 2 invariant applied |
| `admin_bootstrap.admin_tier2` | The first administrator, or one added by a recovery, claimed the bootstrap token; same invariant |
| `dev_admin_register_allowlist.admin_tier2` | Development and staging allowlist bootstrap; same invariant |
| `admin.role_tier2_invariant` | A Tier 3 removal or legacy auto-link revert would have left a sitting administrator below Tier 2; the role's Tier 2 granted back in the same transaction |
| `admin.override` | Admin manual change (correction or exceptional remediation) |
| `admin.correction` | Admin correction of a prior data error |
| `legacy.claim_tier_grant` | Legacy migration claim resolved to a tier assignment |
| `legacy.claim_board_grant` | Legacy migration claim by a director on the current board roster at cutover: Tier 3 governance assigned |
| `legacy.auto_link_reported_incorrect` | The member reported a legacy claim's link as wrong: the tier and board standing it conferred are reverted |

#### Underlying tier (Tier 3 reversion)

`old_underlying_tier_status` and `new_underlying_tier_status` capture the lifetime membership tier a Tier 3 governance member returns to when governance ends. Underlying tier is restricted to `tier1` or `tier2` (DB-enforced CHECK). Tier 0 is never an underlying tier: a Tier 0 member who is granted Tier 3 has their underlying tier set to `tier1`, never reverts to Tier 0.

#### Source linkage

The only source FK retained is `related_payment_id` (purchase-origin grants). Vouch, event, and club provenance live exclusively on `active_player_grants`.

| Pattern | Pathway |
|---------|---------|
| `related_payment_id IS NOT NULL` | Purchase-origin (Tier 1 or Tier 2 buy) |
| `related_payment_id IS NULL` | HoF/BAP grant, governance change, admin action, or legacy claim |

#### DB-enforced structural constraints
- `CHECK` on `change_type IN ('grant','revoke','correct','governance_set','governance_removed')`.
- `CHECK` on `new_tier_status IN ('tier0','tier1','tier2','tier3')`.
- `CHECK` on `old_underlying_tier_status` and `new_underlying_tier_status`: NULL or `'tier1'`/`'tier2'`.
- `CHECK` requiring `new_underlying_tier_status NOT NULL` on `governance_set` rows.
- `CHECK` requiring `old_underlying_tier_status NOT NULL` on `governance_removed` rows.
- Append-only triggers `trg_tier_grants_no_update` and `trg_tier_grants_no_delete` block all UPDATE and DELETE.

#### Refund policy

A refund does NOT trigger a `revoke` row. Per APP-006, completed payments are not retroactively altered (`SYS_Process_One_Time_Payments`: no automatic tier or registration changes on refund): the service writes a `payment_status_transitions` row on refund and leaves the lifetime tier untouched. Membership tier persists across refunds.

#### Application responsibilities (APP-016; app-enforced values/workflow)
- Write a single ledger row per real tier change. Use `purchase.tier1` / `purchase.tier2` for buys, `honor.hof_tier2_grant` / `honor.bap_tier2_grant` for HoF/BAP inductions, `governance.tier3_set` / `governance.tier3_removed` for board flag transitions, `admin.override` or `admin.correction` for admin actions, `legacy.claim_tier_grant` for legacy claim resolutions, and `legacy.claim_board_grant` for the `governance_set` row a director's legacy claim writes, so that a revert of the claim clears only the board standing the claim conferred.
- Set `new_underlying_tier_status` on every `governance_set` row: Tier 0 → Tier 3 sets it to `tier1`; Tier 1 → Tier 3 sets it to `tier1`; Tier 2/HoF/BAP → Tier 3 sets it to `tier2`. The DB CHECK enforces NOT NULL; the app enforces the value mapping.
- Set `old_underlying_tier_status` on every `governance_removed` row to the underlying tier in force, the `underlying_tier_status` of the member's current ledger row, which an honor, a claim or the undoing of a claim may have moved since the `governance_set` row that seated them; read that `governance_set` row only where the current row carries none. Set `new_tier_status` to that same underlying value.
- When a Tier 0 Active Player buys Tier 1 or Tier 2, write a `member_tier_grants` row AND an `active_player_grants` row with `change_type = 'end'` and `reason_code = 'membership_upgrade_ended_active_player'` in the same transaction.
- When a Tier 0 Active Player becomes Tier 3, write a `governance_set` row with `new_underlying_tier_status = 'tier1'` AND an `active_player_grants` row with `change_type = 'end'` and `reason_code = 'tier3_grant_ended_active_player'` in the same transaction.
- Audit-log every tier change with old/new values, actor, and reason.

### 4.13 Member Tier Current View

**View:** `member_tier_current`

Derives the current lifetime membership tier for each member from the latest snapshot row in `member_tier_grants`. This is the authoritative read model for membership tier data. Active Player status is a separate concept tracked by `member_active_player_current` (§4.13b).

`member_tier_current` includes a row for every member. Members with no tier ledger entries (including brand-new registrations) are returned with `tier_status = 'tier0'` and `underlying_tier_status = NULL`.

#### Output columns
| Column | Type | Meaning |
|--------|------|---------|
| `member_id` | TEXT | Member primary key |
| `tier_status` | TEXT | One of `'tier0'`, `'tier1'`, `'tier2'`, `'tier3'` |
| `underlying_tier_status` | TEXT | For Tier 3 governance members, the lifetime tier they revert to when governance ends. NULL otherwise. |

#### Tier permanence

Membership tiers do not expire. There is no in-view expiry logic, no purchase-history overlay, and no fallback safety net. The latest ledger row's `new_tier_status` is authoritative.

### 4.13a Active Player Grants

**Table:** `active_player_grants`

Append-only ledger of Active Player lifecycle changes for Tier 0 members. Active Player is a temporary status that gives a Tier 0 member Tier 1 benefits while current. It does not change membership tier. UPDATE and DELETE are blocked by DB triggers.

#### `change_type` values

| Value | Meaning |
|-------|---------|
| `grant` | New Active Player period from event attendance, vouch, or one-time club-join grant |
| `extend` | Active Player extended by a later qualifying source (no-shorten rule applies) |
| `expire` | Daily expiry job marks Active Player expired |
| `end` | Active Player ended because the member became Tier 1, Tier 2, or Tier 3 |
| `correct` | Admin correction of a prior Active Player row |

#### `reason_code` vocabulary (extensible, no DB CHECK)

| Code | Meaning |
|------|---------|
| `official_event_attendance` | Marked-attended at an officially registered event |
| `tier2_vouch_active_player` | Tier 2 or Tier 3 vouch grant or extension |
| `club_join_one_time_active_player_grant` | First-club-join one-time grant for never-AP Tier 0 |
| `active_player_expired` | `SYS_Check_Active_Player_Expiry` expiry write |
| `membership_upgrade_ended_active_player` | Buyer reached Tier 1 or Tier 2; AP ends |
| `tier3_grant_ended_active_player` | Tier 0 AP became Tier 3; AP ends |
| `admin.override` | Admin manual grant or change |
| `admin.correction` | Admin correction of a prior data error |

#### Source linkage

All source FK columns are nullable. At most one of `related_registration_id`, `related_club_affiliation_id`, `related_vouch_id` may be non-NULL on any given row (DB-enforced CHECK). `related_event_id` may accompany `related_registration_id` for convenience and reporting; `related_registration_id` is the primary attendance provenance.

| Source FK | Used by reason code |
|-----------|---------------------|
| `related_registration_id` | `official_event_attendance` |
| `related_vouch_id` | `tier2_vouch_active_player` |
| `related_club_affiliation_id`, `related_club_id` | `club_join_one_time_active_player_grant` |

#### DB-enforced structural constraints
- `CHECK` on `change_type IN ('grant','extend','expire','end','correct')`.
- Provenance CHECK: at most one of registration / club-affiliation / vouch may be non-NULL.
- Append-only triggers `trg_active_player_grants_no_update` and `trg_active_player_grants_no_delete`.
- `ux_active_player_grants_registration_once`: one `official_event_attendance` row per registration.
- `ux_active_player_grants_vouch_once`: one row per vouch action.
- `ux_active_player_club_join_once`: one `club_join_one_time_active_player_grant` row per member (lifetime).

#### Application responsibilities
- Apply the no-shorten rule on every grant or extend: an older qualifying source must not write a row whose `new_active_player_expires_at` is earlier than the existing latest expiry. Compare against the latest row before inserting.
- For the one-time club-join grant, verify the member has never previously been Active Player (no prior grant rows of any kind under any reason code), not merely that they have not previously used the club-grant index. The unique index is the last-line safety net; the service is the primary control.
- Treat vouches against Tier 1, Tier 2, or Tier 3 targets as no-ops: do not write a row to `active_player_grants` and surface the no-op UI message to the voucher.
- When a Tier 0 Active Player member transitions to Tier 1, Tier 2, or Tier 3, write an `end` row in the same transaction as the `member_tier_grants` write (see the Member Tier Grants section's application responsibilities).
- Audit-log every grant, extend, expire, and end action.

### 4.13b Active Player Current View

**View:** `member_active_player_current`

Derives the current Active Player state for each member from the latest snapshot row in `active_player_grants`, gated on the member's current membership tier. Active Player applies only to Tier 0 members; for Tier 1+ members this view returns `is_active_player = 0` regardless of stored AP rows.

#### Output columns
| Column | Type | Meaning |
|--------|------|---------|
| `member_id` | TEXT | Member primary key |
| `is_active_player` | INTEGER | `1` iff `tier_status = 'tier0'` AND latest AP expiry is in the future |
| `active_player_expires_at` | TEXT | Latest AP expiry timestamp for Tier 0 members; NULL for Tier 1+ |
| `latest_active_player_reason_code` | TEXT | Reason code from the latest AP ledger row (informational) |

The view masks AP fields for Tier 1+ members. If a member is downgraded from Tier 1+ back to Tier 0 by admin correction, prior AP ledger rows resurface only if the recorded expiry timestamp remains in the future.

### 4.13c Membership Status Current View

**View:** `member_membership_status_current`

Combined authorization and read model. Single source of truth for the two application gates the platform cares about:

| Column | Predicate |
|--------|-----------|
| `has_tier1_benefits` | Tier 1 / Tier 2 / Tier 3 OR (Tier 0 AND `is_active_player = 1`) |
| `is_official_roster_member` | Tier 1 / Tier 2 / Tier 3 OR (Tier 0 AND `is_active_player = 1`) |

> **Two columns, identical predicate:** under current IFPA rules these two predicates evaluate to the same value. They are retained as separate columns because user stories distinguish "Tier 1 benefits" (feature-gate shorthand) from "Official IFPA Roster" (governance and reporting set), and a future rule revision may diverge them. Do not collapse them into a single column.

Other output columns: `member_id`, `tier_status`, `underlying_tier_status`, `is_active_player`, `active_player_expires_at`.

This view is the canonical join target for any feature gate or roster check. Do not reimplement the predicate inline at the call site. It is an attribute projection: it carries one row for every row in `members`, soft-deleted and erased accounts included. The caller picks the row set by joining from the members surface its own purpose names, `members_onboarded` for an operational list, `members_of_record` for a published identity, `members_searchable` for search. Each consumer means a different one of those, so the row set is the caller's to choose.

### 4.13d Official IFPA Roster Current View

**View:** `official_ifpa_roster_current`

Operational roster surface for `A_View_Official_Roster_Reports`. Joins `members_onboarded` with `member_membership_status_current` and applies four filters:

- `is_official_roster_member = 1`
- `is_deceased = 0`
- `restricted_until IS NULL`, which leaves out a member under a board suspension
- no `expelled` row in `membership_discipline_decisions`, which leaves out an expelled member whose account deletion is still finishing

#### Output columns
`member_id`, `display_name`, `city`, `region`, `country`, `tier_status`, `underlying_tier_status`, `is_active_player`, `active_player_expires_at`, `is_hof`, `is_bap`, `is_board`.

#### Access policy

The Official IFPA Roster is not public. Access is gated at the route by membership tier: Tier 2 (IFPA Organizer Member) and above, which is the grant the IFPA membership rules make for official IFPA event and organizer purposes per US `A_View_Official_Roster_Reports`. Granting the site administrator role grants Tier 2 to a member holding less, and the tier check passes every administrator, so the one gate admits administrators, directors and organizers alike, and membership tier and the administrator role are the whole record of who may look. The roster is served as an on-screen page and stays inside the platform: the governing documents grant access and say nothing about taking a copy, so it is presented for reading rather than handed over as a file.

#### Deceased exclusion rationale

Deceased members are excluded from this operational roster because US `A_Mark_Member_Deceased` removes deceased accounts from active member search and club rosters. HoF and BAP visibility for deceased members on profile and historical surfaces is preserved separately at the profile rendering layer; this operational roster is not the home for memorial visibility.

### 4.13e Active Player Reminder Ledger

**Table:** `active_player_reminder_sent`

Append-only ledger recording that an Active Player expiry notice was sent to a member under a given offset label, either one of the two configured pre-expiry reminders or the built-in notice that the status has ended, so the same notice is not re-sent for the same expiry. Columns: `member_id` (FK to `members`), `expires_at` (the AP expiry the notice concerns), `offset_label` (CHECK: `days_1`, `days_2`, `day_of`), and `sent_at`. Rows are immutable; UPDATE and DELETE are blocked by triggers (see the Retained DB Triggers section).

### 4.14 Members & Authentication

**Table:** `members`  
**Views:** `members_active` (non-deleted), `members_onboarded` (non-deleted members who finished onboarding), `members_all` (all including deleted), `members_searchable`, `members_of_record`

#### Gender field

`gender` (`TEXT`, nullable, `CHECK (gender IN ('male','female','undisclosed'))`): member's competition-eligibility gender. Collected in the onboarding wizard's `personal_details` step alongside date of birth, defaulting to `'undisclosed'` (UI: Male / Female / Prefer not to say; stored `'male'` / `'female'` / `'undisclosed'`) and editable on profile edit; the column stays nullable because gender is used only for gender-specific event eligibility and is declared only to enter such an event, and it is blank for the system account and after the erasure and deceased scrubs. Owner-and-admin by default; a member may opt in via `show_gender` to make it visible to authenticated members on the profile, in member search, and on club rosters, but it is never shown to an unauthenticated visitor and only `'male'` / `'female'` render (`'undisclosed'` publishes nothing) (see DATA_GOVERNANCE §3). Gender-gated divisions require a declared value, read from the gender column of the `event_disciplines` row: a Mixed division requires one `'male'` and one `'female'` partner, a Women's division requires `'female'` from every member on the entry, and `'undisclosed'` is eligible for Open divisions, which admit anyone. Validation is application-enforced when the competitor selects a division.

#### Bylaws agreement

`bylaws_agreed_at` (`TEXT`, nullable): when the member ticked the registration box agreeing to uphold the IFPA Bylaws and to the Terms of Use (V_Register_Account). Registration refuses an unticked box, so every registered account carries it; it is NULL only on accounts that never register, such as the platform's own system account.

#### Authentication columns
- `password_version`: **session/JWT invalidation counter**. Increment on every password reset or change. All JWTs containing an older value are immediately invalid. Do not use for hash algorithm tracking.
- `password_hash_version`: hash algorithm version only. Increment when the hashing algorithm changes. Do not use for session invalidation.

#### Hall of Fame nomination / induction tracking

`hof_last_nominated_year` (`INTEGER`, nullable) stores the **most recent** Hall of Fame nomination year for the member. This preserves useful history across annual rollover/carryover cases without storing a full nomination-year list.

`hof_inducted_year` (`INTEGER`, nullable) stores the Hall of Fame induction year for members with the permanent `is_hof` badge.

`bap_inducted_year` (`INTEGER`, nullable) is its Big Add Posse counterpart, for members with the permanent `is_bap` badge. Both are written by the administrator honour grant alongside the badge, and both are cleared with their badge when a grant made in error is taken back, unless the member's claimed competition record carries the same honour. The Big Add Posse year needs a column of its own because the archival induction year lives on `historical_persons`, which a member inducted today need not be linked to.

`is_hof` remains the permanent Hall of Fame honor flag. Any current-cycle authorization/workflow flag equivalent to `HoF_Nominated` is application-derived from `hof_last_nominated_year` and the active nomination cycle year (US §2.1 / US §3.7).

#### Competition history

- `first_competition_year` (`INTEGER`, nullable): the member's first competition year. Editable on profile edit and wizard personal-details task. When a claim is applied, set to the earliest year the claimed competition record shows if it is blank or later than that year.
- `claim_replaced_first_competition_year` (`INTEGER`, nullable): the year the member gave, set aside when a claimed record's older year replaced it. Undoing the claim puts it back; it is cleared when the member's year is next changed, when the record link clears, and on PII purge.
- `show_first_competition_year` (`INTEGER`, default 1): toggle controlling whether "Competing since {year}" appears on the member's public profile (`M_Edit_Profile`). The toggle is not the only hide mechanism: clearing `first_competition_year` hides the line whatever the toggle says, and the profile read applies no fallback to a linked historical person's `first_year`, so a value the member cleared is not put back by the record they are linked to.
- `show_competitive_results` (`INTEGER`, default 1): controls whether competition results appear on the member's public profile. Own-profile view always shows results to the owner regardless of toggle state.
- `show_gender` (`INTEGER`, default 0): opt-in toggle controlling whether the member's `gender` is shown to authenticated members on the member profile, in member search, and on club rosters. Default 0 keeps gender owner-and-admin only; only explicit member action sets it to 1. Only `'male'` / `'female'` render when set.
- `email_visibility` (`TEXT`, default `'private'`, `CHECK (email_visibility IN ('private','members'))`): controls whether the member's contact email is shown to authenticated members. `'private'` (default) keeps it owner-and-admin only; `'members'` shows it to authenticated members; never shown to unauthenticated visitors. It must be `'members'` for a member to take a club co-leader or event organizer role, and stays so while they co-lead a club or organize an event whose last day has not passed and that is not canceled. Gated in `memberService`.
- `phone_visible` (`INTEGER`, default 0, `CHECK (phone_visible IN (0,1))`): opt-in toggle; when 1, the member's phone is shown to authenticated members. Default 0 keeps it owner-and-admin only.
- `whatsapp_visible` (`INTEGER`, default 0, `CHECK (whatsapp_visible IN (0,1))`): opt-in toggle; when 1, the member's WhatsApp contact is shown to authenticated members. Default 0 keeps it owner-and-admin only.

#### Display name and slug

`display_name` and the derived slug are permanent to the member post-registration; an administrator can correct either, with an optional reason and an audit row. Both constraints are application-enforced at registration and key on the member's recorded `family_name`. The display name must end with it, so a member whose family name is several words is held to the whole of it. The slug is held to that name's final word instead, because a profile URL carries no spaces and a family name of several words could never be contained in one, which would leave the member no slug they could choose. The containment comparison folds the family name and the slug alike to letters and digits, because a slug carries nothing else; a family name that folds to nothing, having no Latin form, is exempt from the rule, and its owner supplies the slug at registration rather than receiving a generated one. Imported `legacy_members` rows are exempt.

#### Legal name

`family_name` and `given_names` (both `TEXT`, nullable) record the member's legal name as two parts, and `real_name` holds them assembled with the given names first. The family name is the private matching anchor every claim path gates on, and deriving it by taking the last word of one string is wrong for a member with two surnames, a name particle, or a family name written first, so it is recorded rather than inferred. `family_name` is required at registration and `given_names` is not: the family name is the anchor every claim path matches on, so it is the part that must always be there. A member whose legal name is a single word, which is ordinary in much of the world, records that one name as their family name and leaves the given names empty; requiring both parts is what would refuse those members. There is deliberately no `CHECK` enforcing either column, because the PII purge clears both and a table-level rule would then reject a purged row. `real_name` is kept because the whole-name matcher and the curated `name_variants` and `given_name_variants` tables are keyed on whole names, and because `legacy_members` and `historical_persons` carry a single name string and are never split; the surname on that side of a comparison is still derived.

#### Stripe identity
`stripe_customer_id` is the member-level canonical Stripe Customer ID (set when a recurring donation is first created). `payments.stripe_customer_id` is a per-payment snapshot and is **not** the canonical ID.

#### Person-identity and legacy-account linkage

Two FK-style columns carry person-identity / legacy-account linkage:

- `historical_person_id` (`TEXT`, nullable, `REFERENCES historical_persons(person_id) ON DELETE NO ACTION`): direct FK to the archival historical-person identity this member claims. NULL = no HP claim. Set when the prospective member completes the onboarding wizard with a held claim; either as a side effect of M_Claim_Legacy_Account (when the claimed legacy account has a matching HP) or as a direct HP claim (competitor with no legacy account claims their historical record). Partial UNIQUE index `ux_members_historical_person_id` enforces at most one live, non-purged member per HP.
- `legacy_member_id` (`TEXT`, nullable, `REFERENCES legacy_members(legacy_member_id) ON DELETE NO ACTION`): pointer into the old footbag.org user-account namespace; also the PK of `legacy_members` (§4.14b). Set at M_Claim_Legacy_Account time. Partial UNIQUE index `ux_members_legacy_id` enforces at most one member per legacy account.

`legacy_user_id` and `legacy_email` also remain as TEXT columns for backward compatibility with fields migrated into `members` at claim time; the canonical source for these is `legacy_members`. Post-claim, the member's row holds its own editable copy per `M_Claim_Legacy_Account` merge rules; the claim leaves the `legacy_members` row unchanged as the permanent archival record.

- `legacy_is_admin`; flag indicating the account held admin status on the legacy site. Retained for admin review and audit context only; never grants live admin privilege.
- `ifpa_join_date`, `birth_date`; profile fields copied from `legacy_members` at claim time (COALESCE / fill-if-empty). The claim leaves the `legacy_members` copy unchanged. `street_address` and `postal_code` are NOT copied: nothing reads them from a member row, so retaining them there would be personal data held with no stated purpose, and they stay on the archival `legacy_members` snapshot. The columns remain on `members` because rows claimed before that rule carry values, and the PII purge and claim-revert scrub must keep clearing them.

#### Credential-state invariant

The `members` table enforces a three-branch credential-state invariant via a `CHECK` constraint:

1. **Live non-system account**; `is_system=0`, `personal_data_purged_at IS NULL`, all credential fields (`login_email`, `login_email_normalized`, `password_hash`, `password_changed_at`) are non-NULL.
2. **Purged non-system row**; `is_system=0`, `personal_data_purged_at IS NOT NULL`, all credential fields are NULL.
3. **System member account**; `is_system=1`, `personal_data_purged_at IS NULL`, all credential fields are NULL. The system member is unauthenticatable by data shape (no email-lookup query can match) and is single-row enforced by a partial UNIQUE on `members(is_system) WHERE is_system=1`. See DD §2.8.

Imported legacy accounts live in `legacy_members` (§4.14b), not as placeholder rows in `members`.

#### PII purge (APP-022)

`login_email`, `login_email_normalized`, `password_hash`, and `password_changed_at` are nullable to support GDPR account purge.

**Anonymized-stub requirement (app-enforced):** When setting `personal_data_purged_at`, the application must produce a complete anonymized retained stub in the same transaction: clear all nullable contact fields (`phone`, `whatsapp`, `legacy_email`, `legacy_user_id`, `street_address`, `postal_code`, `birth_date`); clear both identity-linkage FK pointers (`legacy_member_id`, `historical_person_id`) so person-link dispatchers revert to archival URLs per DD §2.4 rule 5; and overwrite required non-null identity/location fields with anonymized placeholder values as needed to satisfy schema constraints. In the same transaction, clear the claim pointer on the member's `legacy_members` row (set `claimed_by_member_id` and `claimed_at` to NULL) so the legacy account becomes claimable again. Exception: for members with `is_hof = 1` or `is_bap = 1`, preserve `slug`, `display_name`, `display_name_normalized`, `bio`, `country`, `avatar_media_id`, `legacy_member_id` and `historical_person_id`, and leave the claim pointer on their `legacy_members` row in place; other required retained identity/location fields remain anonymized as needed. A Hall of Fame or Big Add Posse honor is for life, so erasure takes the personal data and never withdraws the honoree's record: those columns are what that record publishes, and the archival links are what carry their historical competing name and their competition results. Schema nullability does not enforce the full anonymized-stub shape; this is application-enforced (see APP-022).

`ifpa_join_date` and `legacy_is_admin` may be retained post-purge as non-identifying administrative metadata.

**Deletion timestamps.** `deleted_at` and `deleted_by` are set when the account is deleted, by the member or by an administrator, with `deleted_by` naming whoever acted, alongside `deletion_requested_at` and `deletion_grace_expires_at`. The first two are what every member-facing view filters on; the second two are for the administrator's record, which displays when the request was made and when the grace period ends. The stored expiry is a snapshot of what the member was told, not the deadline the platform acts on: the purge scan recomputes its own cutoff from `deleted_at` and the current `member_cleanup_grace_days`, so an administrator changing that parameter moves the real deadline and the stored value goes stale by design. All four are cleared by nothing; the platform offers no restore, and the row proceeds to the anonymising purge.

Two erasure shapes set `personal_data_purged_at` (the credential CHECK requires it once credentials are NULL). The anonymized-stub requirement above describes the full account purge (`erasure_log` kind `account_pii_purge`). The deceased contact scrub (`deceased_contact_scrub`) clears credentials, contact channels (`phone`, `whatsapp`, `legacy_email`), private address lines (`street_address`, `postal_code`), and demographics (`gender`, `birth_date`) and deletes the member's declared anchors, while preserving identity, locale, honors, and both identity-linkage FKs; the legacy claim is not released. The `erasure_log` kind, not `personal_data_purged_at`, is the authority on which shapes a row has received; a contact-scrubbed row can still receive the full purge.

#### `avatar_media_id`
`ON DELETE SET NULL`: deleting a media item automatically detaches it as the member's avatar without requiring a before-delete trigger.

#### `members_searchable` view
**The member search endpoint MUST query this view.** It applies six exclusion conditions: soft-deleted, deceased, opted-out (`searchable = 0`), PII-purged, unverified (`email_verified_at IS NULL`), and pending (fewer than three completed `member_onboarding_tasks` rows, so an account still in the onboarding wizard is not yet a member and never appears). The `email_verified_at IS NULL` condition keeps out registrants who never verified their address; the system member, which has no address by design, passes it on `is_system = 1`. Do not add extra `WHERE` clauses on top of `members_active` or the bare `members` table for search.

`searchable = 1` means the member is **eligible for authenticated current-member lookup only**. It does not mean publicly discoverable, publicly contactable, or visible on public historical-person pages. Member search is authenticated Tier 0+, anti-enumeration, and never public.

### 4.14b Legacy Members

**Table:** `legacy_members`

Permanent archival table: one row per imported legacy account from the old footbag.org mirror and the legacy data dump. Identified by `legacy_member_id` (PK); the old-site's user-account id, which is the external-namespace pointer also carried by `members.legacy_member_id` and `historical_persons.legacy_member_id`. See DD §2.4 for the three-entity identity model.

**Import population (source-validity filter).** Rows are loaded only for source-valid legacy accounts (`MemberValid > 0` in the source) plus exceptions pulled back by linkage (an otherwise-excluded row referenced by a published result, an honor, or a documented admin-recovery need); mechanically-obvious garbage and invalid rows, together with their PII, never enter this table. Pulled-back exceptions are recorded in import audit metadata. The filter and its counted/validated gate live with the loader in `legacy_data/member_data_scripts/`.

The legacy dump's committee tables record the IFPA Board of Directors. When they are current at the final load (the most recent board change, the CTO seat, is present), they mark each sitting director's imported row, and a director inherits board standing, and with it Tier 3, when claiming that account, like any other legacy standing; administrators maintain board standing afterwards through the governance path.

#### Immutability and claim semantics

- Rows are **never deleted**, except a seeded fixture row the account rulings collapse into another account, which the merge deletes once its references move to the survivor. A `legacy_members` row is the permanent archival record of a legacy account's fields at import time, changed only to clear the personal fields of a person who asks for erasure.
- Rows are **never mutated post-import** for the legacy fields (real_name, display_name, bio, country, honor flags, etc.). Import sets these; nothing else writes them, except to clear the personal fields of a person who asks for erasure.
- **Claim marks, does not remove.** When a prospective member completes the onboarding wizard with a held claim, the application sets `claimed_by_member_id` (FK to `members(id)`) and `claimed_at`. The `legacy_members` row persists. `M_Claim_Legacy_Account` merge rules still govern what fields copy from `legacy_members` to `members` at claim time (COALESCE / OR-merge / fill-if-empty); the member then edits their own copy.
- **Unclaim on PII purge** (DD §2.4 rule 5): when a claiming member is purged, `claimed_by_member_id` and `claimed_at` are cleared (both NULL). The legacy account becomes claimable again. A HoF or BAP honoree is exempt: their claim stays in place.

#### Columns

- `legacy_member_id` (`TEXT`, PK): the old-site user-account id.
- `legacy_user_id`, `legacy_email`, `legacy_email2`, `legacy_email3`: migration metadata from the mirror/dump. A legacy account could hold up to three email addresses; all three participate in M_Claim_Legacy_Account matching as keys only. None is ever mailed, and none is ever a login credential.
- Profile snapshot; `real_name`, `display_name`, `display_name_normalized`, `city`, `region`, `country`, `bio`, `birth_date`, `street_address`, `postal_code`, `ifpa_join_date`, `first_competition_year`.
- Honor flags; `is_hof`, `is_bap` (legacy-source honors; copied to members at claim per the `M_Claim_Legacy_Account` OR-merge rule).
- `legacy_is_admin`; old-site admin flag. Retained for audit; never grants live admin privilege.
- Import audit; `import_source` ('legacy_site_data' | 'system_fixture' | 'test'), `imported_at`, `version`. 'legacy_site_data' marks a row the legacy member load imported from the published member CSV, and is the only authoritative value. 'system_fixture' marks a row the platform seeded rather than imported: the Footbag Hacky system account, and the stand-ins every database build seeds, one per member id the club rosters or the canonical historical persons name, holding an id and a display name so `historical_persons.legacy_member_id` has a parent before the member load. The load updates each stand-in its CSV covers to 'legacy_site_data'; one it leaves uncovered keeps 'system_fixture' and needs a recorded decision before a production database ships, and Footbag Hacky is covered by design. 'test' marks the development and staging test personas, which never ship to production. The column is nullable, but nothing writes NULL.
- Claim state; `claimed_by_member_id` (nullable FK to `members(id)` with `ON DELETE NO ACTION`), `claimed_at`. A CHECK constraint enforces the two-column invariant: both NULL (unclaimed) or both set (claimed).
- Legacy tier-state evidence; derived fields recording the account's standing at cutover, read by the claim-time tier grant (USER_STORIES `M_Claim_Legacy_Account`): `legacy_ever_paid_tier2`, `legacy_ever_paid_tier1_lifetime`, and `legacy_tier1_annual_active_at_cutover` (INTEGER 0/1, paid history), populated by the loader; and `legacy_was_board_at_cutover` (INTEGER 0/1), set for a director sitting on the legacy Board of Directors roster at cutover when that roster is current (it carries the CTO seat). A claim of such an account grants the IFPA Board flag and Tier 3 (reason `legacy.claim_board_grant`); administrators maintain board standing afterwards through the admin HoF / BAP / Board status flow.

#### Indexes

- `ux_legacy_members_claimed_by`; partial UNIQUE on `claimed_by_member_id` where non-NULL. Enforces at most one current member per legacy account.
- `idx_legacy_members_legacy_email` / `idx_legacy_members_legacy_email2` / `idx_legacy_members_legacy_email3`; partial non-unique lookup indexes on the three email columns where non-NULL. Support M_Claim_Legacy_Account email matching. Non-unique because one address may be primary on one account and secondary on another; cross-account email uniqueness is enforced by the §25 G1 validation gate, not the DB.
- `idx_legacy_members_birth_date`; partial non-unique index on `birth_date` where non-NULL. Supports M_Claim_Legacy_Account surname-plus-date-of-birth matching.
- `ux_legacy_members_legacy_user_id`; partial UNIQUE on `legacy_user_id` where non-NULL. Keeps the old-site username unique; usernames are not a claim matching key.

### 4.14c Account Restriction and Membership Discipline

**Columns:** `members.restricted_at`, `members.restricted_by`, `members.restriction_reason`, `members.restricted_until`  
**Tables:** `membership_discipline_decisions`, `barred_email_hashes`

A restriction is a state on the member row (A_Restrict_Member_Account): `restricted_at` set means the account is restricted, with `restricted_by` the administrator who restricted it or recorded the board's suspension, and `restriction_reason` the administrator's reason. `restricted_until` is set only by a board suspension and is the date the restriction lifts by itself; a restriction an administrator sets has none. Session and sign-in reads refuse a restricted row.

`membership_discipline_decisions` records each Article X decision of the IFPA board, or a committee or person it authorizes (A_Record_Membership_Discipline): who decided, the notice, hearing and decision dates, the outcome, the suspension end date, the reason, the reasons given in the notice (`notice_reasons`), the member's response as they sent it (`member_response`, NULL when none arrived), and the recording administrator. `barred_email_hashes` holds the keyed hash of each expelled member's login address, which registration refuses.

#### DB-enforced structural constraints
- `membership_discipline_decisions.outcome` `CHECK IN ('suspended','expelled','other_sanction','no_action')`; `suspended_until` is non-NULL exactly when the outcome is `suspended`.
- `CHECK (restricted_at IS NOT NULL OR (restricted_by IS NULL AND restriction_reason IS NULL AND restricted_until IS NULL))` on `members`: no restriction detail without a restriction.
- `trg_membership_discipline_decisions_no_update` blocks UPDATE: a wrong decision is answered by a later one. DELETE is left to the retention job.
- `trg_barred_email_hashes_no_update` blocks UPDATE.
- `idx_membership_discipline_decisions_member` on `member_id`.

#### Application responsibilities (app-enforced values/workflow)
- Refuse a suspension or expulsion whose decision date is less than 15 days after its notice date, or whose hearing date is less than 5 days before its decision date.
- Store a blank member response as NULL; keep the notice reasons and the response out of the audit row.
- Refuse a restriction or decision on the acting administrator, another administrator, the system account, or a deleted account; refuse an administrator's lift while `restricted_until` is in the future.
- A restriction increments `password_version`, ending every session.
- Hash a barred address with the keyed hash, never storing the address.
- SYS_Apply_Membership_Discipline lifts restrictions whose `restricted_until` has passed and deletes decisions one year after the member's personal data is purged.

### 4.15 Member Links

**Table:** `member_links`

External profile URLs (e.g., personal website, social media). Maximum 3 per member (US §3.2 M_Edit_Profile). The account purge deletes them, an honoree's included; the deceased contact scrub keeps them with the rest of the profile.

**This limit is application-enforced** (see APP-008). The application must reject inserts and `member_id` reassignments that would exceed 3 rows per member.

URLs are validated by the application before insertion (must be `https`, well-formed, not targeting localhost/private addresses).

### 4.16 Registrations & Event Results

**Tables:** `registrations`, `registration_discipline_selections`, `event_registration_reminder_sent`, `event_results_uploads`, `event_result_entries`, `event_results_exceptions`, `event_results_reminder_sent`, `historical_persons`, `historical_person_redirects`, `event_result_entry_participants`

#### Competitor registration completeness (APP-013)
Before a competitor registration reaches `status = 'confirmed'`, the application must ensure at least one `registration_discipline_selections` row exists for that registration. A selection's `enters_as_amateur` records the competitor's choice to enter a prize-money division as an Amateur.

A doubles selection's pairing is derived, never stored: it is matched when the partner's confirmed registration has a selection in the same division naming this registrant. A null `partner_member_id` on a doubles selection means the competitor is looking for a partner.

#### Pre-event reminder ledger
`event_registration_reminder_sent` is an append-only ledger with one row each time the daily worker enqueues the pre-event reminder to a confirmed registrant: `registration_id` (FK to `registrations`), `event_start_date` (the event's start date at send time) and `sent_at`. It is unique on (`registration_id`, `event_start_date`), so a missed day still sends once, a repeat run sends nothing, and an event moved to a new date reminds its registrants again. Rows are immutable; UPDATE and DELETE are blocked by triggers (see the Retained DB Triggers section).

#### Results exceptions
`event_results_exceptions` holds an organizer's request that one division of a sanctioned event be excused from the results requirement, and the administrator's decision: `event_id`, `discipline_id`, `requested_by_member_id`, the organizer's `request_reason`, `status` (`requested`, `granted` or `declined`), `decided_at`, `decided_by_member_id` and, on a decline, the `decline_reason` the organizers are sent. A granted row counts as that division's results in the completeness test the badge, the dashboard item and the results reminders share. A division holds at most one request waiting or granted at a time; a declined one may be asked again. A waiting request is deleted when its division gets results. Rows go with their division or event. Each request is a `results_exception_request` work-queue item in the sanctioning area.

#### Results reminder ledger
`event_results_reminder_sent` is an append-only ledger with one row each time the daily worker enqueues a results reminder to an organizer of an event whose results are still owed: `event_id`, `member_id` (FK to `members`), `reminder` (`due`, before the 20-day deadline and the only one an unsanctioned event receives, or `overdue`, a sanctioned event's from the day after it) and `sent_at`. It is unique on (`event_id`, `member_id`, `reminder`), so each organizer receives each reminder once per event, a missed day still sends, and a repeat run sends nothing. `event_id` carries no foreign key, because an event that took no registrations and has no results may still be deleted. Rows are immutable; UPDATE and DELETE are blocked by triggers (see the Retained DB Triggers section).

#### Registration status
`pending` means the registration is awaiting webhook-confirmed payment, or a required routine-music upload, or both. `confirmed` means neither is outstanding. `canceled` covers a member's own withdrawal, an organizer's or administrator's cancellation, a registration abandoned when its checkout session expired, whose `cancel_reason` is "Checkout expired", and a pending registration the event's own cancellation ended, whose `cancel_reason` is "Event canceled"; `cancel_reason` and `canceled_at` record why and when, and canceled registrations leave participant counts, exports, check-in, and event email.

A member has one registration row per event, used again when a canceled registration comes back. A registration fee's `payments` row records the event and the `registration_type` it is for in `metadata_json`, so a `succeeded` payment keeps counting for that type at that event whatever the member registers as in between, and for no other type. Brought back without a new checkout, the registration's `payment_id` links the member's `succeeded` payment for that type, or else a `pending` one; where there is neither it is cleared, and every other `payments` row stays on record. A fee recorded as paid at the event still counts when the member registers again as the same type, and the record is cleared when they register as the other type.

#### Paid at the event
An organizer who collects an entry fee at the table records it on the registration:
`paid_at_event_at` and `paid_at_event_marked_by_member_id` record when and by whom, and
`payment_id` stays null. Such a registration is confirmed without an online charge, and no
amount is recorded, because payment records stay with the payment provider.

#### Attendance as Active Player source

`registrations.attended_at` is the canonical event-attendance signal for Active Player grants and extensions. When an organizer marks a participant attended in `EO_View_Participants`, or when results upload auto-marks placing competitors in `EO_Upload_Results`, the service writes a row to `active_player_grants` (§4.13a) with `reason_code = 'official_event_attendance'` and `related_registration_id` set. The `ux_active_player_grants_registration_once` partial unique index ensures one Active Player grant per registration.

Attendance never changes membership tier. For Tier 1, Tier 2, or Tier 3 attendees, the service records `registrations.attended_at` but does not write an Active Player row. An administrator can mark or unmark a registration attended (`A_Correct_Event_Data`); unmarking clears `attended_at` and leaves the grant row, which the Active Player expiry correction on the member record remedies.

#### Historical imported people

`historical_persons` stores imported archival identity records sourced from event-data (competition results) and, going forward, mirror club-roster extraction. An administrator corrects the name and country of a record no member holds, and the competition years of any record (`A_Correct_Historical_Person`). The application never deletes a row; the canonical reseed deletes a person that has dropped out of the incoming seed, and only when nothing references it and it carries no administrator-set value. A row may or may not correspond to a current `members` row and may or may not carry a `legacy_member_id` (populated only when the source data named the legacy account).

`historical_persons.is_deceased` (`INTEGER NOT NULL DEFAULT 0`) is an admin-settable, affirmative-only flag (its presence marks a person recognized as deceased; its absence asserts nothing). It is independent of `members.is_deceased`; `A_Mark_Member_Deceased` cascades to it when the member has a linked `historical_person_id`. It is consumed only to keep the record out of every claim offer and to refuse its claim on every self-serve path, including a legacy-account claim that would transitively link it (a living member cannot self-claim a deceased person's identity); no public memorial display is driven by it (deferred to a future story).

`historical_person_redirects` holds one row per duplicate record merged into another player: `retired_person_id`, the removed record's id, and `person_id`, the kept record. The history page reads it when no record has the requested id, so an old link reaches the kept player by permanent redirect. The canonical reseed rebuilds it from the merges ruled in the identity review register, following a chain of merges to the record that remains; a pair not ruled one person never has a row.

Three entity types form the identity model; see DD §2.4:

- `members`; credentialed accounts on this platform.
- `legacy_members` (§4.14b); imported legacy accounts from the old footbag.org site (mirror + legacy data dump).
- `historical_persons`; archival identity records of past participants.

Linkage is expressed via explicit FK pointers (not via shared-column derivation):

- `members.historical_person_id` → `historical_persons(person_id)` (§4.14): a current member claims their archival identity. Set at legacy-claim time when a matching HP exists, or as a direct HP claim for a competitor who had no legacy account.
- `members.legacy_member_id` → `legacy_members(legacy_member_id)` (§4.14, §4.14b): a current member claims an old-site user account.
- `historical_persons.legacy_member_id` → `legacy_members(legacy_member_id)`: archival provenance when the source data named the legacy account. Partial UNIQUE index `ux_historical_persons_legacy_member_id` enforces at most one archival person per legacy account.

Possible row combinations (all legitimate):

- `members` only; new registrant with no legacy account and no historical record.
- `legacy_members` only; imported legacy account that hasn't been claimed and wasn't linked to any historical person.
- `historical_persons` only; imported competitor whose legacy account (if any) isn't known.
- `members` + `historical_persons`; member who claims their archival identity directly (no legacy account).
- `members` + `legacy_members`; member who claims their legacy account; the legacy account had no historical-person link.
- `legacy_members` + `historical_persons`; imported legacy account linked to an archival record, not yet claimed.
- All three; member who claimed a legacy account that was already linked to a historical person.

**Governance note:** Imported `historical_persons` rows are public historical record surfaces only. They do not confer member-account status, searchability, or contactability. The aggregate fields (`event_count` and `placement_count`, which the results load counts from the linked results, and the imported freestyle metrics) are migration-era metadata; not automatic public statistics. Any aggregate field shown publicly must satisfy the historian-value and completeness/caveat requirements in `docs/DATA_GOVERNANCE.md`. When `members.historical_person_id` links a current member to a historical person, the historical public pages must continue to show only historical-record data; the link does not escalate the historical identity into a searchable or contactable current-member account.

#### Results
`event_result_entries.discipline_id` is nullable (NULL = tied to no `event_disciplines` row / general ranking). Placement is deliberately not unique within a division: the IFPA competition rules place tied competitors at the same, lower place and skip the next one, so two entries legitimately share a placement. Well-formedness is enforced where the results are entered, in the upload preview, which accepts a repeated placement only as a declared tie and rejects an accidental duplicate.

#### Result participants and linkage semantics

`event_result_entry_participants.display_name` is the canonical always-renderable participant label for public results.

`event_result_entry_participants.member_id` remains the optional link to a current member row when known.

`event_result_entry_participants.historical_person_id` is the optional link to `historical_persons(person_id)` for imported historical identity when known.

For public rendering:
- always render `display_name`
- expose a participant link only when a supported historical-person-backed or member-backed detail target exists
- otherwise render plain text

#### Public-results clarification
The schema does not define a separate publish/unpublish state for event results. **Public results exist** in application logic only when both of the following are true:
1. the event itself is publicly visible under the public event-status rule, and
2. at least one `event_result_entries` row exists for that event.
If a future version introduces a distinct result-publication workflow, that behavior must be added explicitly to the schema and to the service/view contracts rather than inferred retroactively.

### 4.17 Media & Galleries

**Tables:** `media_items`, `member_galleries`, `member_gallery_tags`, `member_gallery_exclude_tags`, `gallery_external_links`

#### Hard-delete
Both `media_items` and `member_galleries` use **hard-delete only** (no `deleted_at`). Members own their content and can delete it immediately without leaving orphaned rows.

#### Referential cleanup (declarative FK actions)
When a media item is deleted:
- `members.avatar_media_id` → `SET NULL` (avatar detached, member row intact)
- `member_galleries.cover_media_id` → `SET NULL` (the gallery falls back to its newest photo)
- `events.cover_media_id`, `clubs.cover_media_id` → `SET NULL` (no cover until another is uploaded)
- `media_flags` / `media_tags` → `CASCADE` delete (flags and tags removed with the media)

When a gallery is deleted:
- `member_gallery_tags` / `member_gallery_exclude_tags` → `CASCADE` (the gallery's criteria and exclude tag-link rows disappear with it)
- `gallery_external_links` → `CASCADE` delete

Member-uploaded media survives gallery deletion: galleries are saved-search bookmarks over the tag set, not content buckets, so a deleted gallery only loses its tag-link rows. The media itself remains reachable via any other gallery whose criteria still match (every member upload carries the uploader's `#by_<slug>` tag and so always remains in the owner's `#by_<slug>` view).

`media_flags.media_id ON DELETE CASCADE` and `media_tags.media_id ON DELETE CASCADE`: flags and tags are removed when their media is deleted.

`gallery_external_links.gallery_id ON DELETE CASCADE`: external link rows are removed when their gallery is deleted.

#### Video embeds (APP-009)
No per-gallery video count is enforced. Video tiles render as click-to-play facades with lazy-loaded thumbnails (US §3.8 M_Organize_Media_Galleries), so a named gallery can mix any number of videos without a load-time penalty.

#### Partial UNIQUE indexes
- `ux_media_avatar_per_member ON media_items(uploader_member_id) WHERE is_avatar = 1`: at most one avatar photo per member (DB-enforced).
- `ux_media_items_source_filename_per_uploader ON media_items(uploader_member_id, source_filename) WHERE source_filename IS NOT NULL AND source_sha256 IS NULL AND moderation_status = 'active'`: among an uploader's active rows with no upload hash (curated items and avatars), source filename is unique (DB-enforced). A member photo stores `source_sha256`, the hash of the uploaded bytes taken before processing, and is outside this index: different photos may share a filename, and the same upload submitted twice is recognised by its hash, caption, hashtags and link. System-member-owned rows are queried by source filename to resolve curator slots (landing-page demo loops, headline photos), since gallery membership tags are not unique identifiers.
- `ux_galleries_default_per_member ON member_galleries(owner_member_id) WHERE is_default = 1`: at most one default gallery per member (DB-enforced).

#### Avatar integrity CHECKs
- `CHECK (is_avatar = 0 OR media_type = 'photo')`: avatars must be photos (DB-enforced).
- Avatars (`is_avatar = 1`) carry exactly one `media_tags` row: the uploader marker `#by_<owner_slug>` (e.g., `#by_footbag_hacky` for the FH avatar). No `#curated`, no event/club/freeform tags. The marker names the uploader; every gallery, the owner's personal gallery included, leaves avatars out (US `M_Organize_Media_Galleries`). Enforced by `avatarService.uploadAvatar` and `seed_fh_curator.py seed_item`; verified at smoke time by the avatar tag invariant in `scripts/ci/assert_loader_row_counts.py`.

#### Provenance and clip ranges (curator reference media)

Curator-uploaded reference media (videos/images attributed to the system-member account) shares `media_items` with member-uploaded content, distinguished by `uploader_member_id = system_member_id` and the auto-applied `#curated` tag. Three additional columns on `media_items` carry curator-specific metadata:

- `source_id TEXT NULL REFERENCES media_sources(source_id)`: provenance attribution (DVD title, channel name, creator). NULL for member uploads.
- `start_seconds INTEGER NULL`: optional clip start within the source video. The on-page YouTube or Vimeo player starts there; where it is NULL, it starts at a time written in `video_url`, if any.
- `end_seconds INTEGER NULL`: optional clip end within the source video. The on-page YouTube player stops there; Vimeo's has no end time.

Beyond the curator-specific columns, `media_items.external_url TEXT NULL` plus `external_url_validated_at TEXT NULL` carry an optional user-supplied external link on every media item (admin curator + member uploads). Validated at the service boundary per DD §3.17. `media_items.mime_type TEXT NULL` records the served content type of the stored object (`video/<transcode format>` for transcoded curator video, `image/jpeg` for photo renditions); URL-reference rows leave it NULL.

**Table:** `media_sources`, provenance lookup. Columns: `source_id` (PK), `source_name`, `source_type` (e.g. `'dvd'`, `'website'`, `'youtube'`, `'vimeo'`), `url`, `creator`. `media_items.source_id ON DELETE NO ACTION` (sources are reference data, not deleted in normal flow).

Entity association is hashtag-driven via `media_tags`. An asset tagged `#curated #freestyle #trick #ripwalk` is the canonical trick reference media for the ripwalk trick. The trick page links to a gallery of all videos tagged with the trick (curator-published and member-uploaded), where an editable filter narrows them (for example to `#curated` only).

#### Named-gallery URL bookmarks (`member_gallery_tags`, `member_gallery_exclude_tags`)

A "named gallery" is a stable URL bookmark, not a content bucket. The `member_galleries` row provides the slug, name, description, owner, item ordering (`sort_order`), and cover photo (`cover_media_id`, honoured only while that photo is active and still matches the gallery, so membership is never stored); the row itself does not carry a list of member IDs. Content membership is computed at request time by tag-AND match against `member_gallery_tags`, minus any item that carries a tag in `member_gallery_exclude_tags`.

**`member_galleries.sort_order`:** controls how items render on `/media/{gallery_id}`. Allowed values: `upload_desc` (default; newest upload first), `upload_asc` (oldest first), `caption_asc` (by caption: captions beginning with a number first, in the order of the number's value, then the rest A to Z ignoring letter case and accents; used for ordered series). DB-enforced via `CHECK (sort_order IN (...))`.

**Table:** `member_gallery_tags(gallery_id, tag_id, created_at, created_by)` with composite primary key `(gallery_id, tag_id)`. `gallery_id ON DELETE CASCADE`: criteria rows disappear when the parent gallery is deleted. `tag_id ON DELETE NO ACTION`: tags are reference data shared with `media_tags`.

**Table:** `member_gallery_exclude_tags(gallery_id, tag_id, created_at, created_by)`, same shape and FK behaviour. Carries the gallery's exclude-tag set: items carrying any of these tags are filtered out even when they otherwise match every criteria tag.

**Semantics:** items appear in a named gallery iff they carry every tag linked via `member_gallery_tags` AND no tag linked via `member_gallery_exclude_tags`. Empty criteria → empty gallery. The same `tags` table backs both per-item tagging (`media_tags`) and per-gallery criteria/exclude sets, so a curator who tags media with `#freestyle` automatically affects every gallery whose criteria include `#freestyle`.

**Tag-only gallery membership:** named galleries do not own their content directly; `media_items` carries no gallery FK. Both curator URL-reference content and member uploads surface in a named gallery purely via tag-AND match against the gallery's `member_gallery_tags` set (minus any exclude match). One media item can appear in many galleries, and the same item is reachable through different galleries whose criteria match.

#### Curator video transcode jobs (`media_jobs`)

**Table:** `media_jobs`. Lifecycle row backing the asynchronous interactive admin video upload (DD §6.8 "Asynchronous orchestration"). The row records the full state machine of a single admin upload from sign-time through transcode-complete, plus the metadata captured on the form (caption, tags, source filename, external URL) so the worker can persist the resulting `media_items` row on success. Rows are kept without a time limit.

`kind`: discriminator. Only `'curator_video'` exists today; future variants share this table if other media paths move off the synchronous request chain.

`state`: state machine. Allowed values:
- `pending_upload`: row created at `/admin/curator/upload/sign`; the browser holds presigned PUT URLs and is uploading bytes to S3.
- `pending_transcode`: `/admin/curator/upload/finalize` confirmed both source keys exist and dispatched the job to the worker.
- `processing`: worker has claimed the row via optimistic UPDATE; ffmpeg is running.
- `succeeded`: worker wrote the corresponding `media_items` row, deleted pending sources, and recorded `media_id` on this row.
- `failed`: terminal after the configured max attempts; admin re-uploads to retry.
- `pending_upload` past its TTL (browser closed before `/finalize`) reads as abandoned; abandoned is derived from `expires_at` and never stored.

`source_video_key`, `source_poster_key`: S3 object keys under the configured pending-upload prefix (`pending/<jobId>/source.{ext}` and `/poster.{ext}`). Both deleted by the worker on success; an S3 lifecycle rule expires anything under `pending/` after a day, and its bytes are gone about two days after upload, as defense in depth.

`admin_member_id REFERENCES members(id)`: the admin who initiated the job. Used for owner-scoped status-page lookups (anti-enumeration: another admin's job appears as 404, same as a job that does not exist) and for the audit entry written on `succeeded`.

`media_id REFERENCES media_items(id) ON DELETE SET NULL`: populated when the job reaches `succeeded`. The FK action preserves the `media_jobs` audit trail if the resulting `media_items` row is later deleted. A succeeded row whose media_id is NULL is one whose media item has since been deleted.

`retry_count`, `last_error`: failure metadata. `retry_count` increments only on retryable failures; reaching the configured max transitions the job to `failed` (terminal).

`last_attempted_at`, `lease_expires_at`: dispatch lease. Set when the worker claims the row (state → `processing`). The recovery sweep (`recoverOrphanedProcessingJobs`) compares `lease_expires_at` against the current time to distinguish a claim that may still be running from one whose holder is provably gone; expired-lease rows are reset to `pending_transcode` for re-dispatch. The sweep runs at worker boot and again on a recurring reap cycle, because a row claimed shortly before a restart still holds a live lease at boot and would otherwise never be revisited. This is the only scan of this table. Every other transition is driven by an HTTP push event. A `pending_upload` row past its `expires_at` needs no transition; it reads as abandoned.

`expires_at`: TTL for `pending_upload` rows. Set at `/sign`; a `pending_upload` row past it reads as abandoned.

**CHECK constraints:**
- `state IN ('pending_upload','pending_transcode','processing','succeeded','failed')`
- `kind IN ('curator_video')`

**Indexes:**
- `idx_media_jobs_state ON media_jobs(state, created_at)`; state-bucketed time-ordered listing for operator inspection.
- `idx_media_jobs_admin ON media_jobs(admin_member_id, created_at)`; admin-status-page reads.
- `idx_media_jobs_lease_recovery ON media_jobs(lease_expires_at) WHERE state = 'processing'`; partial index used by the orphan sweep at boot and on each reap cycle.

### 4.18 Club Leaders & Event Organizers

**Tables:** `club_leaders`, `event_organizers`

**Views:** `club_leaders_current`, `event_organizers_current`

#### Club leaders
A club's leadership is a flat set of equal co-leaders (all `role = 'co-leader'`), **max 5 per club** (US §5.2 CL_Manage_CoLeaders). There is no separate head-leader role.

A leadership row outlives the member's account, so that historical leadership stays attributable. The table therefore answers who has ever led a club, and the `club_leaders_current` view answers who leads it now: rows whose member is neither soft-deleted nor deceased and has finished onboarding. Every read meaning current leadership selects from the view, including the needs-leader predicate, the public club page's leadership block, and the co-leader count the cap is enforced against. Reads that must find a row in order to delete it use the table.

DB-enforced structural invariants:
- `ux_club_leaders (club_id, member_id)`: a member appears at most once per club.

**Max-5 cap is application-enforced** (APP-010). The application must reject inserts and `club_id` reassignments that would exceed 5 current co-leaders per club.

- Three-club co-lead cap: a member co-leads at most three clubs, enforced at the service layer (count-before-insert in `ClubService`, matching the 5-leader-cap pattern).

#### Event organizers
An event's organizers are a flat set of equals (all `role = 'organizer'`), **max 5 per event** (US §4.1 EO_Manage_CoOrganizers). There is no primary organizer.

An organizer row outlives the member's account, so that historical organizing stays attributable. The table therefore answers who has ever organized an event, and the `event_organizers_current` view answers who runs it now: rows whose member is neither soft-deleted nor deceased and has finished onboarding. Every read meaning current organizers selects from the view, including the needs-organizer predicate and the admin organizer screen. Reads that must find a row in order to delete it use the table.

DB-enforced structural invariant:
- `ux_event_organizers (event_id, member_id)`: a member appears at most once per event.

**Max-5 cap is application-enforced** (APP-011). The application must reject inserts and `event_id` reassignments that would exceed 5 current organizers per event.

#### Anti-self-removal (event organizers only)
The application must prevent an event organizer from removing themselves if they are the sole organizer (UI hides the button; API validates before delete). DB does not enforce this. Clubs are exempt: a co-leader may step down or leave even as the club's last co-leader, leaving the club leaderless (a tolerated state, US §5.1).

#### Bootstrap leadership

`club_bootstrap_leaders` rows are leadership candidates: contacts a club's old page lists, who have not yet registered. When a candidate registers and confirms (or the first affiliated member accepts leadership during onboarding), the bootstrap row is promoted to a `club_leaders` row when onboarding completes, because only a member leads a club. See the Migration Staging and Bootstrap Tables section.

### 4.19 Account Tokens

**Table:** `account_tokens`

Security tokens for email verification and password reset (`token_type` CHECK: `email_verify`, `password_reset`). Tokens are stored as SHA-256 hashes only; plaintext is never persisted.

- **Email verification tokens** expire after the duration configured in `email_verify_expiry_hours` (default: 24 hours).
- **Password reset tokens** expire after the duration configured in `password_reset_expiry_hours` (default: 1 hour).
- Both TTL values are Administrator-configurable via `system_config_current` (see System Configuration & Pricing).
- **Multiple outstanding tokens are allowed** per member per type. The index `idx_account_tokens_active` on `(member_id, token_type)` is non-unique; it supports lookup performance but does not limit the number of active tokens.
- `token_type` represents the token purpose. Values: `email_verify`, `password_reset`.
- `used_at` records when the token was consumed (single-use); `NULL` means not yet consumed.
- A presented token is valid only when `used_at IS NULL AND now < expires_at`.
- `idx_account_tokens_expires` supports the background cleanup job, which deletes expired or consumed tokens older than the configured threshold (`token_cleanup_threshold_days`).

**Index strategy:** `ux_account_tokens_hash` is a `UNIQUE` index on `token_hash` alone (globally unique per hash), which covers the token-validation lookup. A separate non-unique index on `(member_id, token_type)` covers per-member token listing. Multiple outstanding tokens per member per type are allowed; the per-member index is intentionally non-unique.

### 4.20 Mailing List Subscriptions

**Table:** `mailing_list_subscriptions`

One row per member per list. `status` values: `subscribed`, `unsubscribed`, `bounced`, `complained`, `suppressed`. A member with no row on a list is not on it, except on `active-player-reminders`, which is on until the member turns it off; their first reminder creates the row.

Admin role changes affect mailing list subscriptions as a side effect (APP-015). The admin-alerts list subscription is managed transactionally with `is_admin` changes.

### 4.21 Media Flags & Tags

**Tables:** `media_flags`, `media_tags`

Both tables use `ON DELETE CASCADE` on `media_id`: when media is hard-deleted, its flags and tags are automatically removed. Nothing cascades the other way: `tag_id` carries no cascade, so retiring an abusive tag deletes its `media_tags` rows explicitly, alongside the gallery criteria and exclude rows that named it.

`UNIQUE(media_id, reporter_member_id)` prevents duplicate flags from the same reporter on the same item.

`reason_code` is a closed set (`illegal_or_harassing`, `infringes_rights`, `impersonation`, `false_information`, `spam`, `other`), each value a conduct clause of the published terms of use. `reason_text` holds the reporter's optional description, required only on `other`; it is member free text, so account erasure and the deceased scrub clear it while the report row survives.

`UNIQUE(media_id, tag_id)` prevents duplicate tag applications.

### 4.22 Tag Stats Cache

**Table:** `tag_stats`

Denormalized read cache for the tag browse page (US §1.1). `computed_at` tracks the last recomputation time. Note: `tag_id` is the primary key; `tag_stats` has no `id` or `version` column; it follows a cache/upsert pattern rather than a standard mutable entity pattern.

This is recomputable data; the application owns recomputation cadence and may rebuild from source tables at any time. A background job upserts stats rows. `distinct_member_count` drives the "community tag" threshold: tags used by at least 2 distinct members appear in the All Tags index on the public `/media/browse` landing. Popular-tag discovery on the media browse surface treats a tag as public when it is a community tag or appears on curator/system-published content (so the single-uploader curated catalog surfaces), ranked by usage; a single ordinary member's personal tags stay excluded.

---

### 4.23 Seed Data

**Tables:** `mailing_lists`, `system_config`

Required default rows are included at the end of `schema.sql` (Section 23) and are loaded as part of schema initialization. Seed inserts use `INSERT OR IGNORE`, so **the seed INSERTs are idempotent**, but the full schema file is **not** safe to re-run on an existing database because CREATE statements are unguarded.

**Cross-table seed policy (verification and references):**
- Verify/reference `mailing_lists` seeds by `slug` (the natural primary key).
- Verify/reference `system_config` seeds by `config_key` (the semantic identifier).
- `system_config` seed rows use stable string IDs (e.g., `'seed-vouch-window-days'`) as the UUID primary key, making `INSERT OR IGNORE` re-runs idempotent without UUID generation at initialization time.

#### Mailing lists (required on fresh DB)

`slug` is the primary key. Verify seed presence and references by `slug`.

| slug | name | `is_member_manageable` |
|------|------|------------------------|
| `admin-alerts` | Admin Alerts | `0` (system-managed) |
| `all-members` | All Members | `1` |
| `newsletter` | Newsletter | `1` |
| `board-announcements` | Board Announcements | `1` |
| `event-notifications` | Event Notifications | `1` |
| `technical-updates` | Technical Updates | `1` |
| `active-player-reminders` | Active Player Reminders | `1` |
| `announce` | Community Announcements | `1` |

#### System config defaults

Each row below is a config key and its default value. Seeded keys are written to `system_config` with `effective_start_at = '2000-01-01T00:00:00.000Z'` (platform epoch) and `changed_by_member_id = NULL` (system-seeded), and the `system_config_current` view returns them as the current effective values until a new row is inserted; keys with no seed row resolve to the built-in code fallback shown as their default.

To change any value: INSERT a new row into `system_config` with the desired `value_json`, a new `effective_start_at`, and the acting admin's `changed_by_member_id`. Do not UPDATE existing rows.

| Key | Default | Notes |
|-----|---------|-------|
| `ballot_retention_days` | `2555` | Ballot retention window (~7 years) |
| `audit_retention_days` | `2555` | Audit rows older than this are deleted daily by `SYS_Purge_Audit_Entries`; minimum 2555 (seven years) |
| `reconciliation_expiry_days` | `90` | Resolved reconciliation issue TTL |
| `reconciliation_window_days` | `7` | Lookback window the nightly reconciliation passes compare; the window reaches further back when the last successful run is older than this, so an outage leaves no unexamined period |
| `reconciliation_grace_minutes` | `30` | Age a record must reach before reconciliation judges it; minimum 1 |
| `email_outbox_paused` | `0` | `1` = pause the transactional email outbox worker; set by operator script (DD Arming Switches) |
| `payments_paused` | `0` | `1` = operator kill-switch halting new membership purchases, donations and paid event registrations; the application reads it and has no write path to it, and an operator script sets it |
| `donation_rate_limit_per_hour` | `20` | Max donation checkout attempts per member per hour |
| `event_registration_rate_limit_per_hour` | `20` | Max paid event registration checkout attempts per member per hour |
| `event_registration_reminder_days` | `7` | Days before event start to send reminder |
| `event_results_reminder_days` | `5` | Days before an event's 20-day results deadline to remind its organizers |
| `member_cleanup_grace_days` | `90` | Grace days after soft-delete before PII purge job runs |
| `unfinished_account_cleanup_days` | `90` | Idle days after which an unfinished account is deleted |
| `payment_retention_days` | `2555` | Payment record compliance retention (~7 years) |
| `password_reset_expiry_hours` | `1` | Password reset token TTL (hours) |
| `email_verify_expiry_hours` | `24` | Email verification token TTL (hours) |
| `member_search_rate_limit_max_per_ip` | `60` | Max authenticated member-search queries per source IP per window |
| `member_search_rate_limit_max_per_member` | `30` | Max authenticated member-search queries per member per window |
| `member_search_rate_limit_window_minutes` | `1` | Fixed window (minutes), opened at the first counted attempt, for member-search rate limiting |
| `active_player_duration_days` | `730` | Active Player grant duration in days (IFPA-rule-derived) |
| `active_player_expiry_reminder_days_1` | `30` | First Active Player expiry reminder offset (days before expiry) |
| `active_player_expiry_reminder_days_2` | `7` | Second Active Player expiry reminder offset (days before expiry) |
| `vouch_rate_limit_max_per_hour` | `5` | Max vouch submissions per voucher per window |
| `vouch_rate_limit_window_minutes` | `60` | Sliding window (minutes) for counting vouch submissions per voucher |
| `outbox_max_retry_attempts` | `12` | Max email retry attempts before moving to dead-letter queue |
| `outbox_poll_interval_seconds` | `30` | Outbox worker polling interval (seconds) |
| `outbox_sending_lease_seconds` | `600` | Lease before a stranded `sending` outbox row is reaped back to `pending` (seconds) |
| `outbox_retention_days` | `90` | Age (days) at which a per-recipient outbox copy is deleted: from `sent_at` when delivered, from the last attempt when dead-lettered, from `reviewed_at` when parked for manual review (never while unreviewed) |
| `outbox_batch_limit` | `10` | Messages the outbox worker sends in one polling pass, both streams together |
| `outbox_bulk_batch_limit` | `5` | The most of one polling pass that bulk mail may take, so a bulk run paces itself and never delays transactional mail |
| `outbox_retry_base_seconds` | `60` | Base interval (seconds) for the exponential backoff after a definitive send failure |
| `outbox_throttle_retry_seconds` | `120` | Delay (seconds) when the provider throttles; consumes no retry attempt |
| `token_cleanup_threshold_days` | `7` | Age threshold (days) for cleanup of expired/consumed account tokens |
| `deceased_cleanup_grace_days` | `30` | Grace period (days) before PII removal after member marked deceased |
| `login_rate_limit_max_attempts` | `10` | Max failed login attempts within window before lockout |
| `login_rate_limit_window_minutes` | `15` | Fixed window (minutes), opened at the first counted attempt, for counting failed login attempts |
| `login_cooldown_minutes` | `30` | Lockout duration (minutes) after rate-limit threshold exceeded |
| `register_rate_limit_max_attempts` | `10` | Max registration attempts per source IP per window |
| `register_rate_limit_window_minutes` | `15` | Fixed window (minutes), opened at the first counted attempt, for counting registration attempts |
| `login_account_rate_limit_max_attempts` | `30` | Max login attempts per account across all source IPs per window (distributed credential-stuffing cap) |
| `login_account_rate_limit_window_minutes` | `60` | Fixed window (minutes), opened at the first counted attempt, for the per-account login cap |
| `password_reset_rate_limit_max_attempts` | `5` | Max password reset requests per email per window |
| `password_reset_rate_limit_window_minutes` | `60` | Fixed window (minutes), opened at the first counted attempt, for counting password reset requests |
| `password_change_rate_limit_max_attempts` | `10` | Max authenticated password-change attempts per member per window |
| `password_change_rate_limit_window_minutes` | `15` | Fixed window (minutes), opened at the first counted attempt, for counting password-change attempts per member |
| `verify_resend_rate_limit_max_attempts` | `3` | Max verify-email resend requests per email per window |
| `verify_resend_rate_limit_window_minutes` | `60` | Fixed window (minutes), opened at the first counted attempt, for counting verify-email resend requests |
| `jwt_expiry_hours` | `24` | Session JWT lifetime (hours); governs archive access expiry |
| `photo_upload_rate_limit_per_hour` | `30` | Max photos per member per hour, counting each photo |
| `photo_upload_max_files_per_submit` | `4` | Max photos in one Share Media submit; code maximum 20 |
| `photo_upload_max_file_mb` | `25` | Max size of one photo in megabytes; code maximum 25 |
| `photo_upload_max_submit_mb` | `50` | Max total size of the photos in one submit in megabytes; code maximum 250 |
| `avatar_upload_rate_limit_per_hour` | `10` | Max avatar uploads per member per hour |
| `profile_edit_rate_limit_per_hour` | `20` | Max profile edits per member per hour |
| `purchase_tier_rate_limit_per_hour` | `20` | Max tier-purchase attempts per member per hour |
| `video_submission_rate_limit_per_hour` | `20` | Max video link submissions per member per hour |
| `reconciliation_summary_interval_days` | `30` | Cadence (days) for the reconciliation digest, sent to the IFPA treasurer contact address |
| `admin_queue_digest_interval_days` | `1` | Cadence (days) for the admin work-queue digest of open routine items |
| `admin_queue_stale_escalation_days` | `3` | Days an unclaimed routine work-queue item may stay open before a one-time all-admins escalation |
| `work_queue_topic_route_<topic>` | unset | One switch per work-queue topic (`finance`, `membership`, `platform`, `sanctioning`, `freestyle`, `moderation`): `1` sends that topic's items in a daily digest to its queue address instead of the administrators' own digests; unset or `0` leaves them in the administrators' digests |
| `work_queue_resolve_rate_limit_per_hour` | `120` | Max work-queue resolutions per admin per hour |
| `media_flag_rate_limit_per_hour` | `10` | Max media flags per member per hour |
| `curator_write_rate_limit_per_hour` | `60` | Max curated-media writes per curator per hour |
| `media_edit_rate_limit_per_hour` | `60` | Max edits a member may make to their own media per hour |
| `gallery_write_rate_limit_per_hour` | `30` | Max gallery creates, renames and deletes per member per hour |
| `group_email_rate_limit_per_hour` | `30` | v2, ships with native groups. Maximum messages one member may post to one group per hour; an abuse ceiling set well above what a live debate needs |
| `tier1_price_cents` | `1000` | Tier 1 IFPA Member dues ($10.00 USD default; stored as integer cents) |
| `tier2_price_cents` | `5000` | Tier 2 IFPA Organizer Member dues ($50.00 USD default; stored as integer cents) |
| `admin_inactivity_alert_days` | `180` | Days without a sign-in before an administrator is surfaced for recruitment follow-up |
| `system_health_window_hours` | `24` | Recent window (hours) the admin system-health view aggregates outbound-email and scheduled-job counts over |
| `declared_anchor_rate_limit_max_per_member` | `10` | Max declared-anchor additions per member per window |
| `declared_anchor_rate_limit_window_minutes` | `60` | Fixed window (minutes), opened at the first counted attempt, for declared-anchor writes |
| `link_help_request_rate_limit_max_per_member` | `3` | Max admin link help requests per member per window |
| `link_help_request_rate_limit_window_minutes` | `1440` | Fixed window (minutes), opened at the first counted attempt, for link help requests |
| `onboarding_birth_date_change_max` | `3` | Max date-of-birth changes a member may make before onboarding completes |
| `hp_claim_rate_limit_max_per_member` | `5` | Max claim confirmations (direct record claim, wizard card claim) per requesting member, and per target record, per window |
| `hp_claim_rate_limit_max_per_ip` | `30` | Max claim confirmations per source IP per window (silent) |
| `hp_claim_view_rate_limit_max_per_member` | `60` | Max openings of a record's claim page per requesting member per window, counted apart from claim confirmations |
| `hp_claim_view_rate_limit_max_per_ip` | `60` | Max openings of a record's claim page per source IP per window, counted apart from claim confirmations |
| `hp_claim_rate_limit_window_minutes` | `60` | Fixed window (minutes), opened at the first counted attempt, for claim-confirmation rate limiting |
| `bootstrap_claim_rate_limit_max_per_member` | `5` | Max first-admin bootstrap-claim attempts per member per window |
| `bootstrap_claim_rate_limit_max_per_ip` | `5` | Max first-admin bootstrap-claim attempts per source IP per window (silent) |
| `bootstrap_claim_rate_limit_window_minutes` | `60` | Fixed window (minutes), opened at the first counted attempt, for bootstrap-claim attempts |
| `bulk_send_paused` | `0` | Operator switch stopping the bulk stream only, leaving transactional mail flowing (`0` = not stopped by this switch, `1` = stopped) |
| `bulk_halt_min_sent_in_window` | `500` | Messages that must have been sent inside the health window before bounce and complaint rates are judged at all, so one bounce or complaint against a small number of sends cannot stop a run |
| `bounce_rate_alarm_threshold_per_10k` | `500` | Bulk mail stops at or above this bounce rate, in ten-thousandths of messages sent (5%; the provider advises staying below 2% and reviews an account well above that) |
| `complaint_rate_alarm_threshold_per_10k` | `25` | Bulk mail stops at or above this complaint rate, in ten-thousandths of messages sent (0.25%; the provider advises staying below 0.1% and reviews an account well above that) |
| `announce_send_rate_limit_per_day` | `1` | Max community announcements of one organizer member published per day, whatever their places, counted at approval or, for a post only on the blog, at submit |

#### Membership pricing config keys

Pricing keys are seeded at the published IFPA dues. To change a price, insert a new `system_config` row with the new value and its `effective_start_at`. Values are integer cents; UI layers convert to USD for display.

---

### 4.24 Member Club Affiliations

**Table:** `member_club_affiliations`

Permanent operational table recording live club membership for members. Written at legacy claim time, or by admin or member self-service. Never dropped.

- Three-current-club cap: at most three `is_current = 1` rows per member, enforced at the service layer (count-before-insert in `ClubService`, matching the 5-leader-cap pattern). Joining another club does not convert an earlier one to former. Joining a fourth current club is blocked.
- `is_primary`: designates the member's primary club among current affiliations. The first current club is primary (`is_primary = 1`); each later one is secondary (`is_primary = 0`). At most one primary per member, enforced by `ux_member_club_affiliations_one_primary` (partial unique index on `member_id WHERE is_primary = 1 AND is_current = 1`). When leaving the primary club leaves one or more current affiliations, the earliest-joined of them is promoted to primary in the same transaction, so a member holding any current affiliation always holds exactly one primary. A member holding two or more makes any one primary through the explicit Make Primary control, and the site never moves a primary the member holds.
- `source` enum: `legacy_claim` (written when the onboarding wizard is completed), `admin` (admin-assigned), `member_self_service` (member-initiated after claim).
- A member-club pair is unique (`UNIQUE(member_id, club_id)`); subsequent changes update the existing row.

---

### 4.25 Club Viability Signals

**Table:** `club_viability_signals`

Append-only table recording crowdsourced activity signals for clubs and club candidates. Written only when a prospective member completes the onboarding wizard (answers collected at stages 1A and 1B). One row per member per target per stage.

- `club_id` is nullable. A row is either club-keyed (`club_id` set; feeds the `crowdsource_club_viability` gates) or candidate-keyed (`club_id` NULL; an activity signal about an unpromoted `legacy_club_candidates` row, surfaced on the admin cleanup queue's candidate-flag group). A table CHECK requires candidate-keyed rows to carry `source_entity_type = 'legacy_club_candidate'` with the candidate id in `source_entity_id`. Promoting the candidate stamps the new club id onto its candidate-keyed rows, moving those signals to the live club's gates so a signal never counts on both surfaces.
- `source_stage` enum: `stage1a_contact`, `stage1b_affiliated`. The onboarding wizard is the only surface that collects activity signals, so the vocabulary admits only its two stages.
- `activity_signal` enum: `active`, `not_active`. The wizard's activity question offers exactly these two answers, so every recorded signal feeds the `crowdsource_club_viability` predicate: `active` (S1) and `not_active` (S2/S3).
- `source_entity_type` and `source_entity_id`: traceability to the wizard card. Club-keyed rows carry `legacy_person_club_affiliation` or `club_bootstrap_leader`, or `legacy_club_candidate` for a row that began candidate-keyed and had the club id stamped onto it at promotion; candidate-keyed rows carry `legacy_club_candidate` with the candidate id.
- No `updated_at`/`version`: append-only, except for the promotion stamp on `club_id`. A repeated answer to a card already answered writes no row; the predicate counts one signal per member, taking the member's latest row per target.

**Table:** `club_insight_notes`

Free-text club knowledge a member offers in the onboarding wizard's club step, alongside the two fixed answers. Read by the admin cleanup queue only; the text never renders on a public or member-facing surface. The presence of a note is also an input to the club-viability rules: a club somebody wrote about is never written off by rule, so the sentence reaches a person who can read it.

- `club_id` is nullable and, unlike the activity signal above, so is the source-entity pair: a note may key to a live club, to an unpromoted candidate (`source_entity_type = 'legacy_club_candidate'`), or to nothing at all when the member is writing about clubs in their area rather than one the wizard named. Promoting a candidate stamps the new club id onto its candidate-keyed notes, exactly as it does for the activity signals.
- `source_stage` enum: `onboarding_club_card`, `onboarding_club_wrapup` — the two places the question is asked.
- `note_text` is member-authored personal content: it is cleared on account erasure and on the deceased contact scrub, while the row survives so the evidence trail keeps its shape.

**Table:** `club_member_reports`

A member's report, made from a club's own page, that the club is no longer active (`M_Report_Inactive_Club`). Held apart from `club_viability_signals` because those onboarding answers feed the rules that make clubs inactive in bulk, while a report reaches an administrator only, through the cleanup queue's `member_report` item. Read by the admin cleanup queue only; the reporter and note never render on a public or member-facing surface.

- One row per member per club (`UNIQUE(club_id, member_id)`). Reporting again refiles the same row; a withdrawal or an administrator's dismissal closes it rather than deleting it.
- `status` enum: `standing`, `withdrawn`, `dismissed`. Only a standing report counts.
- `reported_at` is when the standing report was last filed. A sign of life from anyone else after it clears the report, so it is the comparison point, distinct from `updated_at`, which a withdrawal also moves.
- `note_text` is member-authored personal content: it is cleared on account erasure and on the deceased contact scrub, while the row survives.
- A member's report or withdrawal writes no audit row: this table is the record of the member's act, and an audit row on the club would read as the member acting on the club, which the quiet-club rule counts as a sign of life. An administrator's dismissal is audit-logged as a cleanup-queue resolution.

### 4.26 Club Cleanup Resolutions

**Table:** `club_cleanup_resolutions`

Admin resolution tracking for the club cleanup queue. One row per club per predicate (`UNIQUE` constraint on `club_id, predicate_name`). Prevents resolved or parked items from reappearing in the working queue.

- `predicate_name`: identifies which cleanup predicate flagged the item (e.g., `crowdsource_viability`, `leaderless_active`). A ruling on a possible duplicate is stored on the pair's first record, a listed club whenever either is, under `duplicate:` followed by the other record's id and a hash of both names and cities, so `dismissed` (different clubs) and `parked` both stop applying once either name or city changes.
- `resolution` enum: `dismissed`, `parked`, `demoted`, `archived`.
- Parking stores no deadline. A parked item leaves the working queue and appears in the parked listing; it returns to the working queue when evidence about that club is newer than the row's `created_at`, which is the moment of the park.
- `parked_by_member_id`: the parking admin, so the parked listing can name who parked it; the reason rides in `reason_text`.
- UPSERT semantics: re-resolving the same club-plus-predicate overwrites the prior resolution.

**Table:** `candidate_cleanup_resolutions`

Admin park and flag-dismissal tracking for unpromoted `legacy_club_candidates` in the cleanup queue. One row per candidate per queue-item type (`UNIQUE` on `candidate_id, predicate_name`); mirrors `club_cleanup_resolutions`, which is keyed to live clubs and cannot hold candidate rows.

- `predicate_name`: the candidate queue-item type that was resolved (`promotable_candidate`, `candidate_flags`, or the `duplicate:` form described above for two old records of one name). A candidate's promotable item and its wizard-flag item resolve independently; parking one never hides the other.
- `resolution` enum: `parked`, `dismissed`. Parking sets either item type aside with no deadline; dismiss is the terminal resolution of a wizard-flag item only. The other candidate actions (promote, demote, archive) move the candidate itself toward a terminal state.
- `parked_by_member_id`: the parking admin; powers the "parked by Admin X, reason ..." annotation the listing carries.
- Parking stores no deadline. A parked candidate leaves the working queue and appears in the parked listing; it returns to the working queue when evidence about that candidate is newer than the row's `created_at`, which is the moment of the park. An unpromoted candidate has no `clubs` row, so that evidence is the signal and note rows keyed to the candidate itself. It leaves the parked listing only once the working queue has actually taken it back, never on the evidence comparison alone, so a candidate promoted or retired since the park still appears somewhere.
- UPSERT semantics: re-parking the same candidate overwrites the prior row, so a re-park is stamped with the new park moment.

**Table:** `club_cleanup_claims`

Concurrent-admin coordination markers for the cleanup queue (one row per item, `UNIQUE` on `item_type, item_id`). A claim is a visible "claimed by Admin X at time T" hint, never a lock: it does not block another admin's actions.

- `item_type` enum: `club`, `candidate`; with `item_id` it addresses any queue item.
- `claimed_at`: refreshed on re-claim; markers older than 30 minutes are stale and stop rendering (staleness is evaluated in the read query; no background process; stale rows are overwritten by the next claim).
- Auto-release: every resolve, park, dismiss, de-list, and promote action deletes the item's claim row.
- Claims are deliberately un-audited: a claim is a coordination hint, not a resolution.

---

### 4.27 Migration Staging and Bootstrap Tables

Three tables are introduced by the legacy data migration in addition to `member_club_affiliations` (§4.24). All three have explicit drop conditions. None are permanent operational tables.

| Table | Category | Drop condition |
|---|---|---|
| `legacy_club_candidates` | Migration-only staging | After every non-junk candidate has reached a terminal state per `A_Periodic_Club_Cleanup` |
| `legacy_person_club_affiliations` | Migration-only staging | After all affiliation suggestions are resolved |
| `club_bootstrap_leaders` | Operational, migration-origin | After all rows reach terminal state (`claimed`, `superseded`, or `rejected`) |

#### `legacy_club_candidates` — migration-only staging

Mirror-derived normalized club identities. Populated by the mirror-analysis pipeline before cutover, per the club classifier in `legacy_data/clubs/scripts/`. Each row represents one distinct club identity (possibly merged from multiple source legacy entries) with a `legacy_club_key`, location, classification, and the classification evidence.

Columns of design interest:

- `legacy_club_key`: the canonical mirror key for this candidate. When the curator confirms a duplicate pair, the pipeline merges the pair into the keep-key candidate before load; merged-from keys are recorded in the pipeline's override file and outputs, not in a DB column.
- `display_name`, `city`, `region`, `country`: best-of fields from the (possibly merged) candidate, per the field-merge rules the club classifier applies.
- `classification`: enum (`pre_populate`, `onboarding_visible`, `dormant`, `junk`) assigned by the pre-cutover classifier; admin cleanup actions per `A_Periodic_Club_Cleanup` can demote an onboarding-visible candidate to dormant or return a junk candidate to dormant.
- Classification evidence: one 0/1 flag column per named rule (`r1`–`r10`) records exactly which rules fired, alongside `contact_signal_substitute_applied` and the raw rule-input columns (`last_hosted_year`, `last_updated_year`, `contact_member_last_year`, `max_affiliated_member_last_year`, `created_year`, `unique_member_names`, `linkable_member_count`, `ever_hosted`). Persisted so admin can audit the classification rationale without re-running the classifier; there is no `rules_fired`/`evidence_snapshot` JSON column.
- `bootstrap_eligible`: 0/1, set iff `classification = 'pre_populate'`. Leader candidacy is independent: a pre-populated club may carry zero `club_bootstrap_leaders` rows (leadership then defers to activation path 2).
- `mapped_club_id`: FK to `clubs(id)`, populated once the candidate is promoted to a live row or joined to a club already listed, and repointed when that club is combined into another.
- `lifecycle_state`: NULL while the candidate is live in the cleanup queue; `archived` or `junk_confirmed` records a terminal admin decision on the row itself, so the drop condition is checkable from the rows alone.
- `admin_promoted_at`: set when an admin promoted the candidate into a live club from the cleanup queue. Read by the club-viability rules as part of the club's record, so a club an admin created is never made inactive by rule and a later member report of inactivity reaches an admin instead.

May be dropped once every non-junk candidate has reached a terminal state per `A_Periodic_Club_Cleanup`; `events.host_legacy_club_candidate_id` is dropped with it.

#### `legacy_person_club_affiliations` — migration-only staging

Mirror-derived scored person-to-club affiliation suggestions. Each row links a person (by `historical_person_id` and/or `legacy_member_id`) to a `legacy_club_candidates` row with an inferred role (`member`, `contact`, `leader`, `co-leader`), a confidence score, and a resolution status. At least one of `historical_person_id` or `legacy_member_id` must be non-NULL (CHECK enforced).

`resolution_status` semantics:

- `pending` (schema default): the affiliation is inferred from the mirror and has not been confirmed by anyone. All loader-imported rows from the mirror pipeline arrive in this state.
- `confirmed_current`: written when a member who confirmed current affiliation in the wizard (Stage 1A / Stage 1B membership confirmation per `M_Complete_Onboarding_Wizard`) completes it, or when an admin manually confirms. The wizard-driven `former_only`, `not_mine` and `superseded` writes below likewise land when the wizard is completed.
- `former_only`: written in five cases. The member leaves the club, or an administrator removes them from it, which retires every row the roster showed as theirs there; an administrator takes a club's unconfirmed old names off its roster; the full purge of a member's account retires the roster rows it held, those in `needs_review` included, unless a living member now holds them or the member is an honoree; the member says Yes in the wizard, to belonging or to co-leading, for a club they also say is not active anymore, which makes them a member of nothing; or the member says either Yes while already holding three current clubs, so the cap recorded the Yes as a former membership rather than blocking the answer. Each of the last two keeps the member's answer and its activity signal, and the card resolves.
- `not_mine`: the member rejects the inferred affiliation (Stage 1B path 4; Stage 1A path 4 escalates to admin).
- `needs_review`: the member confirmed this club in the wizard, but its record could not become a club of its own because a listed club already has its name or nothing tells their hashtags apart. The answer waits here and is applied when an administrator combines or promotes the record, or a member creating a club takes the record over. An answer whose holder has died or deleted their account is not applied: the row becomes `promoted` with the record's other old names. When two old records are combined, a waiting answer on the record that goes replaces the same person's `pending`, `rejected` or `former_only` row on the record that stays.
- `promoted`: the candidate this row links to has been promoted to a live `clubs` row, and this affiliation has been carried forward to `member_club_affiliations`.
- `rejected`: admin-rejected suggestion.
- `superseded`: the row is no longer the authoritative record of this relationship. Written when an admin combines two old records that both name this person, and when a member confirms a leadership card for the club this row suggests membership of: the leadership claim writes the affiliation and collects the club's activity signal, so the still-open membership suggestion would ask the same question twice.

Uniqueness is enforced via two partial unique indexes rather than a single UNIQUE constraint, because SQLite treats NULLs as distinct in UNIQUE constraints and a single index would silently allow duplicate rows when `historical_person_id` is NULL.

May be dropped once all affiliation suggestions are resolved.

#### `club_bootstrap_leaders` — operational, migration-origin
Leadership candidates for bootstrapped clubs: the contacts a club's old page lists, each asked at sign-up whether they lead it. A row confers nothing and is never shown on a page. `legacy_member_id` is NOT NULL on every row; it is the stable identifier that survives the lifecycle of the imported `legacy_members` row after a successful claim. `imported_member_id` is nullable with `ON DELETE SET NULL` for the same reason. `claimed_member_id` is populated when a prospective member who confirmed the leadership in the wizard completes it, and the row is promoted to `club_leaders`. Classification (strong, weak, or none) per the `M_Complete_Onboarding_Wizard` combination gates is derived at read time from associated `club_bootstrap_leader_signals` rows. The `confidence_score` column is retained as a sortable informational attribute and does not drive classification. May be dropped only after all rows reach a terminal state (`claimed`, `superseded`, or `rejected`).

#### `club_bootstrap_leader_signals` — operational, migration-origin
Per-signal evidence for the combination-gate classification of bootstrap leader candidates (gates per `M_Complete_Onboarding_Wizard`). Each row records that a specific structural signal or modifier fired for a `(member, club)` candidate, captured at pipeline time. Services compute the strong / weak / none classification at read time by checking which structural signals are present on the parent bootstrap row.

`signal_type` values fall into two categories. Structural signals (`listed_contact`, `affiliation`, `hosting`, `roster`, `mirror_text`) drive classification per MP §2 gates. Modifier signals (`tier_signal`, `recent_activity`, `geographic_alignment`) display alongside structural signals in member-facing and admin surfaces but do not change classification.

`signal_payload_json` is free-form structured evidence (a last-year overlap window, a matched contact id, a narrative excerpt) captured by the pipeline emitter. `source` records which pipeline producer wrote the row (for example `legacy_affiliations`, `legacy_candidates`, `mirror_extraction`).

UNIQUE on (`bootstrap_leader_id`, `signal_type`) prevents duplicate evidence for the same signal on the same bootstrap row. Foreign key to `club_bootstrap_leaders(id)` with `ON DELETE CASCADE` so signal rows are removed when the parent bootstrap row is.

May be dropped together with `club_bootstrap_leaders` once all bootstrap rows reach a terminal state.

### 4.28 Name-matching utilities

#### `name_variants` — permanent, not migration-only

Name-equivalence pairs that support claim matching across `legacy_members`, `historical_persons`, and `members` (see `M_Claim_Legacy_Account`). Seeded from mirror-mined pairs (~290) and kept live thereafter, so admins and members may record further equivalences as new name collisions surface. A member-submitted pair takes effect only once an administrator approves it, because a curated variant can surface a claim candidate across a surname difference.

- **Columns**: `canonical_normalized` TEXT, `variant_normalized` TEXT, `source` TEXT with CHECK in (`mirror_mined`, `admin_added`, `member_submitted`), `created_at` TEXT default `strftime('%Y-%m-%dT%H:%M:%fZ','now')`. Composite primary key on (`canonical_normalized`, `variant_normalized`).
- **Symmetric lookup**: storing `('robert', 'bob')` is equivalent to storing `('bob', 'robert')`. Lookups must check both columns. Never insert both directions; the self-pair CHECK and the PRIMARY KEY enforce uniqueness.
- **Normalization is application-side**: every value is NFKC-normalized, lowercased, whitespace-collapsed, and trimmed before it reaches the table. The table stores only the normalized forms. Unicode logic lives in the application to keep SQLite free of UDF registration.
- **No confidence column in v1**: seeded pairs are trusted (curator oversight), admin-added pairs are trusted (admin oversight), member-submitted pairs are distinguished via the `source` column. Per-pair scoring can be added later without breaking existing lookups.

#### Naming-convention note

This table is NOT prefixed `legacy_*`. The `legacy_*` prefix in this schema is reserved for migration-scope staging (`legacy_club_candidates`, `legacy_person_club_affiliations`) or archival data of legacy origin (`legacy_members`). Name-variant pairs are a permanent platform utility that grows over the life of the platform and has no "resolution" step, so the pairs themselves are the permanent artifact and the table is unprefixed. See the Schema Conventions section for the general rule.

### 4.29 Member Onboarding Tasks

**Table:** `member_onboarding_tasks`

Permanent operational state for the per-member onboarding wizard (`MemberOnboardingService`; the `M_Complete_Onboarding_Wizard` user story). Carries one row per (`member_id`, `task_type`) tracking outstanding wizard tasks, created in the transaction that verifies the member's email. The registration flow reads and writes through the service, and the same rows are the membership authorization state: an account is pending until all three are `completed`.

- **Columns**: `id` PK; `member_id` FK to `members(id)`; `task_type` TEXT with CHECK in (`personal_details`, `legacy_claim`, `club_affiliations`); `state` TEXT with CHECK in (`pending`, `completed`); `created_at`, `updated_at` TEXT timestamps; `completed_at` TEXT nullable; on the `legacy_claim` row only, `birth_date_changes` INTEGER nullable (date-of-birth changes made while onboarding, capped by `onboarding_birth_date_change_max`) and `last_attempt_opened_at` TEXT nullable (when the "I had one but cannot find it" answer opened the one last attempt at the match); on the `legacy_claim` and `club_affiliations` rows, `answer_json` TEXT nullable (the answers the step holds until onboarding completes: the claim and its claim-evidence audit entries, or the club cards, activity answers and notes; cleared when applied, and on PII purge and deceased scrub). `first_competition_year` and `show_competitive_results` are not valid task types; year input is bundled into `personal_details`.
- **Two states**: a task is `pending` until the member answers it, then `completed`. Every exit from a wizard task is an explicit answer, so there is nothing to skip, dismiss, or park mid-flow, and the tasks are universal, so none is ever inapplicable.
- **Per-member unique**: `UNIQUE(member_id, task_type)` so the same task is not duplicated for one member.
- **Catalog evolution**: adding a new task type extends the `task_type` CHECK; existing rows are unaffected and the wizard renders the new task at its catalog position.
- **Completion grants membership**: onboarding is complete when all three rows are `completed`, and that transition is what grants member authorization. While any row is `pending` the account is pending: every member capability routes the registrant to the lowest-position outstanding task, which is also the only task they may answer, and the account has no profile page and does not appear in member search. The same transaction writes every held answer that reaches beyond the member's own account (the claim and everything it merges or grants, club affiliations, bootstrap and suggestion statuses, leadership, revival, candidate promotion, activity signals, notes). A held claim no longer available is not applied. The held answers are cleared by completion, and an account's erasure removes its task rows with them.
- **Audit trail**: a task transition writes no `audit_entries` row, because the account is not yet a member's. The completion transaction writes the membership-completion row, the rows for the effects beyond the member's own account, and the claim evidence held on the `legacy_claim` row; the audit_entries subsection carries the `action_type` catalog.

---

### 4.30 Member Declared Anchors

**Table:** `member_declared_anchors`

Former surnames and old email addresses declared by members to broaden the claim-matching surface. Declared anchors are private: visible only to the member and admin.

- **Columns**: `id` PK; standard metadata columns; `member_id` FK to `members(id)`; `anchor_type` TEXT with CHECK in (`former_surname`, `old_email`); `anchor_value` TEXT NOT NULL.
- **`UNIQUE(member_id, anchor_type, anchor_value)`**: prevents duplicate declarations.
- **Add-only**: a member adds anchors and never removes them, so an anchor that helped a match stays visible to an administrator; each addition is audit-logged (`legacy.anchor_declared`, by anchor id).
- **Matching integration**: former surnames join the member's possible surnames for the name key and the surname rule; old emails are matched against all three email columns of every old account. Both are read by the one matching component when the wizard's `legacy_claim` task renders.
- **PII purge**: all of a member's anchors delete when the account's personal data is purged.
- **Anchor additions are rate-limited** per member (`declared_anchor_rate_limit_max_per_member`, default 10 per `declared_anchor_rate_limit_window_minutes`, default 60).

### 4.31 Pipeline-produced canonical content (out of this enumeration)

The freestyle trick dictionary (`freestyle_tricks` and related tables), the cross-discipline records tables (`freestyle_records`, `consecutive_kicks_records`), and the five symbolic-grammar tables (`symbolic_*`) are populated before go-live by the pre-go-live data-load pipelines and read by `FreestyleService`, `ConsecutivesService`, and `SymbolicGrammarService` for the public `/freestyle/*` and `/consecutives` surfaces. After cutover the database is their only source: freestyle and records content is changed through the audited admin curation surfaces, the symbolic tables are frozen and change only through a reviewed database migration (a trick page's educational links are decided from the trick's own fields when it renders). Each table's role is below; column-level detail is in the inline comments in `database/schema.sql`. How the freestyle tables are curated and rendered is in the freestyle maintainer guide, `docs/FREESTYLE.md`. The freestyle taxonomy is governed as reversible/observational and is intentionally not hardened in this document. `given_name_variants` is a name-matching utility alongside the Name-matching utilities section.

Freestyle, records and symbolic tables (nineteen):

- **`freestyle_tricks`** - the trick corpus. Load-bearing columns: `adds` (the ADD
  value; may be numeric, blank, or the literal `modifier`), `review_status` and
  `is_active` (only `is_active = 1` rows render publicly), `trick_family`,
  `base_trick`, `category`, and the editorial-prose fields.
- **`freestyle_trick_aliases`** - first-class aliases, each with a semantic
  class (`alias_type`) and a display flag (`alias_display`). How the two decide
  search and display is in the `freestyle-dictionary-surface` skill.
- **`freestyle_trick_sources`** and **`freestyle_trick_source_links`** - the
  provenance registry and its many-to-many trick-to-source links, which preserve
  per-source assertions that may diverge from canonical.
- **`freestyle_trick_modifiers`** and **`freestyle_trick_modifier_links`** - the
  operator/modifier registry (the single home of each modifier's ADD) and
  its per-trick apply-ordered links.
- **`freestyle_families`** and **`freestyle_family_sublabels`** - the family
  roster (each family's name, parent, tier, display order and the teaching text
  its page shows) and the trick family labels that fold into a family. Which
  tricks belong to a family is read from each trick, never stored here.
- **`freestyle_sets`** - the sets that begin tricks: each set's name,
  encyclopedia group, display order, formula (empty while its notation is
  pending), plain explanation, related sets (each with an optional link label)
  and whether it is held off the encyclopedia list. The set groups and their
  text, and a set's teaching guide, stay in code.
- **`freestyle_operators`** - what each freestyle operator is: its name, kind,
  definition and reference entry, and where the operators page lists it. An
  operator holds no ADD; a modifier's ADD lives in `freestyle_trick_modifiers`.
- **`freestyle_glossary_terms`** - the entries of the public A to Z glossary:
  each term, its one-sentence definition, its other spellings, and an optional
  link to deeper material on this site. The page orders the entries
  alphabetically when it reads them.
- **`freestyle_ev_adjudications`** - the Emerging Vocabulary ruling record: one
  row per adjudicated observational name, carrying what the name is, what it
  resolved to, what evidence exists, what blocks it, and who owns the next step.
  Seeded from the committed ruling ledger and writable afterwards, so a ruling
  made once the rebuild pipeline retires still has a home. It is the ruling
  authority, never the observational row source: the corpus is composed from the
  committed corpus inputs and this table supplies each composed row's ruling, so
  the two counts differ by design. It carries no workflow-state column; public
  placement stays a derived projection, and publication is expressed by the
  nullable `published_trick_slug` link plus the disposition transition, with the
  live trick row deciding whether a linked name is still a candidate.
- **`freestyle_records`** and **`consecutive_kicks_records`** - the world-record
  and consecutive-kicks corpora; world records also carry confidence and
  superseded-by state.
- **The five `symbolic_*` tables** - `symbolic_equivalence_clusters`,
  `symbolic_movement_archetypes`,
  `symbolic_topology_groups`, `symbolic_modifier_groups`, and
  `symbolic_glossary_crosslinks`. The observational symbolic-grammar layer; a
  public research overlay, never the canonical family classification.

---

### 4.32 Groups & Group Affiliations

<< V2 SCOPE >> Ships with native groups in v2; not part of the v1 launch.

**Tables:** `groups`, `group_member_affiliations`

Governance, working-group, and social entities distinct from clubs, per Group Membership in USER_STORIES. One group is planned first: the IFPA Board of Directors; the mechanism is general and an administrator creates any further group as data. A `type = 'board'` roster reflects board standing set by an administrator; no roster confers a flag or a tier.

**`groups`**

- **Columns**: `slug` PK (URL identity); standard metadata columns; `name` NOT NULL; `description`; `notes` (owner-maintained, member-facing); `type` CHECK in (`group`, `committee`, `board`, `panel`, `fellows`); `is_official` INTEGER 0/1; `policy` CHECK in (`public`, `private`); `restrict_membership` INTEGER 0/1 default 1; `email_enabled` INTEGER 0/1 default 0; `state` CHECK in (`active`, `inactive`, `archived`) default `active`; `parent_group_id` FK to `groups(slug)` NULL.
- **One board**: `ux_groups_single_board`, a partial UNIQUE index over `type WHERE type = 'board'`, so a second board group cannot be created. The board group's identity is its type, never a hard-coded slug.
- **`state` is the whole lifecycle** and replaces any separate active flag. `inactive` hides the group from the public directory and keeps everything else; `archived` ends it. Groups are never deleted and do not use the soft-delete (`deleted_at`) pattern, so `state` is the only lifecycle column.
- **Mail**: when `email_enabled = 1` the group has exactly one group-backed `mailing_lists` row naming it through `source_group_id`, sending from a no-reply `from_identity`. Disabling mail archives that list rather than deleting it. See the Mailing Lists & Email section.

**`group_member_affiliations`**

- **Columns**: `id` PK; standard metadata columns; `group_id` FK to `groups(slug)`; `member_id` FK to `members(id)`; `is_current` INTEGER 0/1; `role` CHECK in (`owner`, `member`); `office` TEXT (free text, may be empty); `is_voting` INTEGER 0/1 default 0; `seat_basis` CHECK in (`elected`, `appointed`) NULL; `seat_reference` TEXT (names the election or bylaw provision behind the seat); `term_start` TEXT; `term_end` TEXT NULL; `display_order` INTEGER NULL.
- **`ux_group_affiliations_one_current`**: partial UNIQUE on `(group_id, member_id) WHERE is_current = 1`. A member holds at most one current row per group; ended rows accumulate, because past composition is part of the record.
- **CHECK**: `term_end IS NULL OR term_end >= term_start`.
- **App-enforced**: `seat_reference` is required when `seat_basis` is set, and a group with zero current `role = 'owner'` rows raises the "Group Needs Owner" work-queue item. Neither is expressible as a row-local CHECK.
- **The roster follows standing.** Setting a member's board standing through `A_Grant_HoF_BAP_Board_Status` sets the IFPA Board flag and Tier 3, records the underlying tier for reversion, and adds their current row on the `type = 'board'` roster in the same transaction; clearing it reverts the tier and ends the row (§4.12 Member Tier Grants). The coupling lives in the service rather than a trigger so the flag, the tier row, the roster row, and the audit entry commit together.
- **Standing and voting are independent.** `is_voting` gates ballots only: vote eligibility resolves `voting_members_of_group(group_id)` over current rows where `is_voting = 1`, snapshotted at vote-open (§4.5). A director whose seat is filled by appointment, or elected but not yet seated, carries standing with `is_voting = 0`. Reading membership as enfranchisement is the mistake this column exists to prevent.
- **Nothing is aged out.** Ended rows keep `office`, `seat_basis`, `seat_reference`, and both term dates, so the board's composition on any past date is recoverable. Archiving a group ends its rows and preserves them.

---

## 5. View Reference

Physical tables are the direct query surface for unrestricted access. Views provide filtered, computed, or admin surfaces. Application code should use the semantically appropriate surface per operation.

### Computed views

These derive state from history or effective-dated tables.

| View | Backed by | Logic |
|------|-----------|-------|
| `member_tier_current` | `member_tier_grants` | Derives current lifetime membership tier per member from the latest ledger snapshot. Output: `member_id`, `tier_status`, `underlying_tier_status`. Authoritative tier read model. |
| `member_active_player_current` | `active_player_grants` + `member_tier_current` | Derives current Active Player state for Tier 0 members from the latest AP ledger snapshot. Output: `member_id`, `is_active_player`, `active_player_expires_at`, `latest_active_player_reason_code`. |
| `member_membership_status_current` | `member_tier_current` + `member_active_player_current` | Combined authorization surface. Output: tier, underlying tier, AP fields, `has_tier1_benefits`, `is_official_roster_member`. Canonical join target for feature gates and roster checks. |
| `official_ifpa_roster_current` | `members_onboarded` + `member_membership_status_current` | Operational Official IFPA Roster surface. Filters `is_official_roster_member = 1 AND is_deceased = 0 AND restricted_until IS NULL`, and leaves out an expelled member. Not public; Tier 2 and above, gated at the route, and served on screen only. |
| `club_leaders_current` | `club_leaders` + `members_onboarded` | Leadership a club can rely on: rows whose member is neither soft-deleted nor deceased and has finished onboarding. The table keeps every row, so history stays attributable; this view is what every "who leads it now" read selects from. |
| `event_organizers_current` | `event_organizers` + `members_onboarded` | Organizers an event can rely on: rows whose member is neither soft-deleted nor deceased and has finished onboarding. The table keeps every row, so history stays attributable; this view is what every "who runs it now" read selects from. |
| `system_config_current` | `system_config` | Returns the row with the latest `effective_start_at <= now` per `config_key`. Authoritative read surface for all runtime config lookups. |

### Semantic filter views

These apply a meaningful `WHERE` clause; always understand the filter before using them.

| View | Filter | Use case |
|------|--------|----------|
| `members_active` | `deleted_at IS NULL` | General member lookups (non-deleted accounts) |
| `members_onboarded` | `deleted_at IS NULL AND (is_system = 1 OR three completed onboarding tasks)` | **Every read that lists, counts, links, finds or mails other people.** A registrant still onboarding is not a member; only their own account, session, wizard and claim flows read `members_active`. The system member owns the curated content and is a member without ever onboarding. |
| `members_of_record` | `is_hof = 1 OR is_bap = 1 OR (deleted_at IS NULL AND no account_pii_purge row in erasure_log)` | **Every surface that publishes or defends a member's record.** A record stands unless the account was deleted or fully erased, and an honoree's record always stands. The test is the erasure ledger, not `personal_data_purged_at`, which both erasure shapes set and which means the personal data is gone, never that the record is. |
| `clubs_open` | `status IN ('active','inactive')` | Render club lists and lookups (excludes archived clubs) |
| `clubs_active` | `status = 'active'` | Public club directory listings (index + country pages); inactive clubs stay reachable by direct link |
| `email_templates_enabled` | `is_enabled = 1` | Templates active for automated email flows |
| `recurring_donation_subscriptions_active` | `status NOT IN ('canceled', 'incomplete')` | Active subscription queries |
| `media_items_linkable_video` | `media_type = 'video' AND moderation_status = 'active'` | The only `media_items` read surface for whether a subject has watchable video (the hashtag-index surfaces decide media presence from `tag_stats` usage counts instead). Both the dictionary browse coverage query and the trick detail reference-media query read it, so the two cannot diverge on what counts as media. |

### Multi-condition search view

| View | Filter | Use case |
|------|--------|----------|
| `members_searchable` | `members_onboarded` plus `is_deceased = 0 AND searchable = 1 AND personal_data_purged_at IS NULL AND (email_verified_at IS NOT NULL OR is_system = 1)` | **Member search endpoint only.** Applies six exclusion conditions; `email_verified_at IS NULL` keeps out registrants who never verified their address, and the system member, which has none, passes on `is_system = 1`. |

### Admin full-rowset views

These expose all rows including archived/deleted.

| View | Use case |
|------|----------|
| `members_all` | Admin queries, PII purge workflows, soft-delete management |
| `clubs_all` | Admin queries, audit |

---

## 6. Application-Enforced Integrity & Workflow Rules

These rules are normative. They **must** be implemented in application code. The database does not enforce them.

---

### APP-001 — Foreign key enforcement per connection

**Every SQLite connection must execute `PRAGMA foreign_keys = ON` before any reads or writes.** SQLite disables FK enforcement by default. Setting it in the schema file is not sufficient for connection pools or new connections opened after initialization. Add a startup assertion and integration test to verify this is active.

---

### APP-002 — ISO-8601 T-format timestamps

**All timestamp writers must use `strftime('%Y-%m-%dT%H:%M:%fZ','now')` format (e.g., `2026-02-26T14:30:00.000Z`).** Do not use `datetime('now')`, which produces a space-separated format that breaks lexical sort ordering in time-based views and triggers (for example `member_tier_current`).

---

### APP-003 — Payment status dual-write

**Every `payments.status` change must be paired with a `payment_status_transitions` INSERT in the same transaction.** The DB enforces state machine validity (no backward transitions); the DB does not enforce that a transition row is always written.

---

### APP-004 — Payment state machine validation

The allowed state machine (also enforced by DB trigger):
```
pending → succeeded | failed | canceled
succeeded → refunded
```
Same-status no-ops are allowed (idempotent Stripe webhook redelivery). The application must also validate that the incoming Stripe event matches the expected transition before writing.

---

### APP-005 — Subscription lifecycle dual-write

**Every `recurring_donation_subscriptions.status` change must be paired with a `recurring_donation_subscription_transitions` INSERT in the same transaction.**

Subscription state machine (application-enforced only):
```
→ incomplete (the row written when checkout opens)
incomplete → active | past_due (on customer.subscription.created, taking the status the provider reports)
incomplete → canceled (on checkout.session.expired)
active → past_due (on invoice.payment_failed, unless the row already reflects a later event)
past_due → active (on invoice.paid or invoice.payment_succeeded after failure; the provider raises both for one settlement, and the first to arrive books it)
active | past_due → canceled (on customer.subscription.deleted)
```

---

### APP-006 — Stripe success gating

**Membership-tier grants from paid purchases and confirmed registrations must not be written before payment success is established.** Write `member_tier_grants` rows with `reason_code IN ('purchase.tier1','purchase.tier2')` and `registration.status = 'confirmed'` atomically with the `payments.status = 'succeeded'` update. Never grant access on `'pending'`, `'failed'`, or `'canceled'` payments.

**Refunds preserve membership tier.** When a previously succeeded payment is refunded, the service writes a `payment_status_transitions` row only and does NOT write a `revoke` row to `member_tier_grants`. Membership tier is permanent across refunds (`SYS_Process_One_Time_Payments`: no automatic tier or registration changes on refund).

---

### APP-007 — Membership pricing config updates

**Update membership pricing by scheduling a new price through `adminSystemParametersService`**, which inserts a new row into `system_config` with the chosen `effective_start_at` and the acting administrator's `changed_by_member_id`, and appends the matching `audit_entries` row in the same transaction. Pricing keys are `tier1_price_cents` and `tier2_price_cents`. Values are integer cents. `system_config` is append-only; never UPDATE existing rows. Verify seeded rows by `config_key` before making changes.

---

### APP-008 — Max 3 member external links

**Reject inserts and `member_id` reassignments on `member_links` that would result in more than 3 rows per member.** Source: US §3.2 M_Edit_Profile ("External URLs on profiles (maximum 3)").

---

### APP-009 — Video embeds (no per-gallery cap)

**No per-gallery video count is enforced.** Video tiles render as click-to-play facades with lazy-loaded thumbnails, so a gallery's load time does not degrade with many videos. Source: US §3.8 M_Organize_Media_Galleries.

---

### APP-010 — Max 5 club leaders

**Reject inserts and `club_id` reassignments on `club_leaders` that would result in more than 5 current co-leaders per club.** Source: US §5.2 CL_Manage_CoLeaders (a flat set of up to 5 co-leaders). The DB enforces structural uniqueness (a member appears at most once per club) but not the total count cap.

---

### APP-011 — Max 5 event organizers

**Reject inserts and `event_id` reassignments on `event_organizers` that would result in more than 5 current organizers per event.** Source: US §4.1 EO_Manage_CoOrganizers ("Maximum 5 total organizers per event"). The DB enforces structural uniqueness (one row per member per event) but not the total count cap.

---

### APP-012 — Updated-at and updated-by stamping on FK-detached rows (optional)

When the application explicitly deletes a media item or gallery and wants to record the detachment on affected parent rows, it should stamp `updated_at`/`updated_by`/`version` on those rows in the same transaction (before the delete). The FK `ON DELETE SET NULL` action handles the FK nullification automatically but does not stamp metadata. For detachments that occur silently (e.g., an uploader self-deletes media that a member still references as an avatar), the FK action is sufficient and no stamping is required.

---

### APP-013 — Competitor registration division-selection completeness

**Before a `registrations` row reaches `status = 'confirmed'` for `registration_type = 'competitor'`, at least one `registration_discipline_selections` row must exist for that registration.** Enforce this validation at confirmation time (before the status write), not at insert time (multi-step UI).

---

### APP-014 — Vote option visibility timing

**If `votes.options_visible_at` is set, the application must enforce `options_visible_at <= vote_open_at`.** Source: US §3.7 voting stories.

---

### APP-014a — Vote eligibility canonical tier strings

**Vote eligibility-rule JSON (`votes.eligibility_rule_json`) and the snapshot rows it produces (`vote_eligibility_snapshot`) must use only the canonical membership-tier strings `'tier0'`, `'tier1'`, `'tier2'`, `'tier3'`.** The DB does not CHECK rule-JSON contents; the application is the sole enforcer.

---

### APP-015 — Admin role prerequisites and side effects

Admin grant/revoke is application-only logic:
1. **Tier 2 invariant:** granting `is_admin = 1` grants Tier 2 in the same transaction when the target holds less; a Tier 3 removal or legacy auto-link revert that would leave an administrator below Tier 2 grants it back in the same transaction; an administrator's tier override is a deliberate correction and is applied as chosen (`A_Manage_Admin_Role`), except that a sitting director's tier is not overridden (`A_Override_Member_Data`).
2. **Who may grant/revoke:** only existing admins may manage admin roles. Bootstrap exception: the one member an operator names, signed in and submitting the single-shot token within 24 hours, becomes an admin, whether or not another member holds the role (`A_Bootstrap_First_Admin`).
3. **Anti-lockout:** the last admin may not have `is_admin` removed. Validate before the update.
4. **Mailing list side effect:** write `mailing_list_subscriptions` changes for admin-alert lists in the same transaction as `is_admin` changes.
5. All admin role changes must be audit-logged.

---

### APP-016 — Membership tier and Active Player source linkage discipline

Two ledgers, two discipline rules:

1. **`member_tier_grants` (lifetime tier).** May link to a payment via `related_payment_id`. Must NOT carry vouch, event, registration, club, or club-affiliation provenance. Write rows only for purchase upgrades, HoF/BAP grants, Tier 3 governance set/remove, admin overrides/corrections, or legacy claim resolutions.
2. **`active_player_grants` (Active Player lifecycle).** May link to a registration, event, club, club-affiliation, or vouch via the corresponding `related_*` FK. Must NOT carry payment provenance. Write rows for event attendance, vouch grants/extensions, the one-time club-join grant, system expiry, membership-upgrade end, Tier 3-grant end, and admin actions.

The DB does not CHECK `reason_code` semantics; the application is the primary validator. The DB does enforce the structural provenance rules (at most one source FK on `active_player_grants`; only `related_payment_id` on `member_tier_grants`; the governance shape constraints on `member_tier_grants`) as a last-line safety net.

---

### APP-018 — Reconciliation issue expiry

**Set `reconciliation_issues.expires_at` at insert using the `reconciliation_expiry_days` config key: `strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+' || reconciliation_expiry_days || ' days')`.** Set it again, the same number of days ahead of the current time, when the issue is resolved and each time a run carries it forward. The cleanup job deletes rows WHERE `expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status = 'resolved'`.

---

### APP-019 — Ballot receipt token scrubbing

**After successfully delivering an email that carries a live token, the sender worker sets `outbox_emails.body_text = NULL`, so no token is retained in the outbox after delivery.** This scrub is load-bearing for voting confirmation emails, whose `body_text` carries a plaintext receipt token: the `ballots.receipt_token_hash` is the persistent record, and the plaintext must not be retained after delivery. The schema column is nullable specifically to support this scrub (see DD §5.4).

---

### APP-020 — Tag stats recomputation

**The application/background job runner owns `tag_stats` recomputation cadence.** This is recomputable cache data; the job may rebuild from source tables (`media_tags`, `members`) at any time. The `computed_at` column records the last full recomputation timestamp.

---

### APP-021 — Seed data required on fresh DB

**Schema initialization (`schema.sql`) includes all required seed rows.** Do not skip Section 23 of the schema file. The following tables must have seed rows before the application can function:

- `mailing_lists`: `admin-alerts`, `all-members`, `newsletter`, `announce`, `board-announcements`, `event-notifications`, `technical-updates`, `active-player-reminders` (verify by `slug`); admin notification and member subscription workflows depend on these slugs. The reconciliation digest is not a list: it goes to the fixed IFPA treasurer contact address, so the treasurer receives it without holding any platform account.
- `system_config`: the seeded keys listed in the Seed Data section (verify by `config_key`); the application reads these at startup and during operations. A key with no seed row resolves to its built-in code fallback (per the Seed Data section), so it does not error.

**To verify seed data is present after initialization:**
```sql
SELECT count(*) FROM mailing_lists;     -- expect 8
SELECT count(*) FROM system_config;     -- expect 92
```

**Prefer semantic-key verification for publishable checks/examples:**
```sql
SELECT slug FROM mailing_lists ORDER BY slug;
SELECT config_key, value_json FROM system_config_current ORDER BY config_key;
```

---

### APP-022 — PII purge anonymized-stub workflow

**When applying the full account purge (`erasure_log` kind `account_pii_purge`) to a `members` row, the application MUST produce a complete anonymized retained stub in the same transaction.** The deceased contact scrub also sets `personal_data_purged_at` but preserves identity fields; its shape is defined in the §4.14 PII purge subsection. The full purge, specifically:

1. Clear all nullable contact fields: set `phone = NULL`, `whatsapp = NULL`.
2. For non-HoF/BAP members, overwrite retained non-null identity and location fields with anonymized placeholders as needed (`real_name`, `display_name`, `display_name_normalized`, `city`, `country`) so they do not retain identifiable values.
3. For members where `is_hof = 1` or `is_bap = 1`, preserve `slug`, `display_name`, `display_name_normalized`, `bio`, `country`, `avatar_media_id` and both archival links, and do not release their `legacy_members` claim; continue anonymizing other required retained identity/location fields as needed.
4. Set `login_email = NULL`, `login_email_normalized = NULL`, `password_hash = NULL`, `password_changed_at = NULL` (allowed by schema once `personal_data_purged_at` is set).

This ensures the retained stub row meets data retention and anonymization requirements. The DB CHECK enforces that credential fields are NULL when purged, but the stub shape for non-nullable profile fields is entirely application-enforced.

---

### APP-023 — Tally authorization (can-tally-votes equivalent)

**Ballot decryption and tally operations MUST require an authorization check equivalent to a `can_tally_votes` permission.** This permission is not modeled as a column in `members`; enforcement is the responsibility of the application auth layer.

Requirements:
1. The admin endpoint that initiates tally operations must verify the calling admin has explicit tally authorization before proceeding.
2. Every ballot decryption operation during tally must be audit-logged via `audit_entries` with `action_type`, `actor_member_id`, `entity_type = 'vote'`, and `entity_id = vote_id`.
3. Tally initiation itself (start and complete events) must also be audit-logged.

---

### APP-024 — Standard tags must not be hard-deleted

**Tags with `is_standard = 1` are permanent identities and MUST NOT be hard-deleted.** The `UNIQUE INDEX ux_tags_normalized` enforces uniqueness for existing rows but cannot prevent a deleted tag's normalized form from being recreated under a different `id` if the original row is deleted.

The application must reject any delete request targeting a `tags` row where `is_standard = 1`; the retirement statement carries that refusal in its own `WHERE` clause rather than trusting a caller to check. No `tags` row is deleted at all, whatever its kind: an abusive freeform tag is retired in place, and the surviving row is what holds its normalized form against recreation. Permanent reservation of standard-tag normalized forms (and therefore their redirect and identity semantics) rests on that, and on the application-layer delete discipline that keeps it true.

---

## 7. Retained DB Triggers

The following 32 triggers are intentionally kept in the database. All enforce integrity invariants that would be materially weakened by application-only enforcement (due to multiple write paths, tamper-resistance requirements, or financial-record immutability).

### Append-only / immutability triggers (28)

These prevent UPDATE and DELETE on tables that must be permanent historical records:

| Trigger pair | Table | Reason |
|-------------|-------|--------|
| `trg_vote_eligibility_no_update` / `_no_delete` | `vote_eligibility_snapshot` | Election fairness: snapshot is frozen at vote-open time |
| `trg_ballots_no_update` / `_no_delete` | `ballots` | Ballot tamper resistance |
| `trg_audit_no_update` / `_no_delete` | `audit_entries` | Audit log integrity |
| `trg_erasure_log_no_update` / `_no_delete` | `erasure_log` | Erasure ledger integrity: backup restores re-apply recorded erasures |
| `trg_recurring_sub_transitions_no_update` / `_no_delete` | `recurring_donation_subscription_transitions` | Subscription lifecycle history |
| `trg_payment_transitions_no_update` / `_no_delete` | `payment_status_transitions` | Payment history integrity |
| `trg_tier_grants_no_update` / `_no_delete` | `member_tier_grants` | Membership tier ledger integrity |
| `trg_system_config_no_update` / `_no_delete` | `system_config` | Config history integrity; enables effective-dated audit trail |
| `trg_active_player_vouches_no_update` / `_no_delete` | `active_player_vouches` | Vouch ledger integrity |
| `trg_active_player_grants_no_update` / `_no_delete` | `active_player_grants` | Active Player grant ledger integrity |
| `trg_active_player_reminder_sent_no_update` / `_no_delete` | `active_player_reminder_sent` | Reminder-sent ledger integrity |
| `trg_event_registration_reminder_sent_no_update` / `_no_delete` | `event_registration_reminder_sent` | Pre-event reminder ledger integrity |
| `trg_event_results_reminder_sent_no_update` / `_no_delete` | `event_results_reminder_sent` | Results reminder ledger integrity |
| `trg_membership_discipline_decisions_no_update` | `membership_discipline_decisions` | Discipline decision integrity; deletes are retention |
| `trg_barred_email_hashes_no_update` | `barred_email_hashes` | Barred-address integrity |

### Vote options lock triggers (3)

| Trigger | Table | Reason |
|---------|-------|--------|
| `trg_vote_options_lock_insert` | `vote_options` | Blocks INSERT when parent vote is `open`/`closed`/`published`/`canceled` |
| `trg_vote_options_lock_update` | `vote_options` | Blocks UPDATE when parent vote is open or later |
| `trg_vote_options_lock_delete` | `vote_options` | Blocks DELETE when parent vote is open or later |

These are kept in the DB because election integrity requires the invariant regardless of which code path (admin API, background job, or direct SQL) touches `vote_options`.

### State machine trigger (1)

| Trigger | Table | Reason |
|---------|-------|--------|
| `trg_payments_status_monotonicity` | `payments.status` | Multiple independent code paths (webhook handler, admin tools, refund worker) can mutate payment status; DB guard prevents silent backward transitions regardless of which path runs |

---

## 8. SQLite Runtime Requirements

### Foreign key enforcement (CRITICAL)

```sql
PRAGMA foreign_keys = ON;
```

**Execute this on every connection before any reads or writes.** SQLite disables FK enforcement by default. The `PRAGMA foreign_keys = ON` at the top of `schema.sql` runs once at schema initialization; it does not persist for future connections.

**Implementation checklist:**
- [ ] DB connection factory/initializer executes `PRAGMA foreign_keys = ON` immediately after opening
- [ ] Connection pool hooks run the PRAGMA on every new connection
- [ ] Integration test asserts FK enforcement is active (e.g., attempt an FK violation and verify it is rejected)

### WAL mode (recommended)

```sql
PRAGMA journal_mode = WAL;
```

WAL mode allows concurrent readers during writes and is recommended for web applications. Does not affect schema correctness.

### Prepared statement laziness

Application code calls `db.prepare()` only inside getters or function bodies, never at module top level. The single database module exports statement groups whose properties are getters that compile their SQL on first access against the connection's current schema. Importing the database module against an unmigrated database therefore does not fail at import time; failures surface at the call site of the specific statement.

**Implementation checklist:**
- [ ] No top-level `db.prepare()` calls in any application module
- [ ] Statement-group properties are getters; dynamic-SQL helpers prepare inside their function body
- [ ] A test exercises every statement-group getter against the current schema to recover the boot-time validation that eager prepares used to provide

### Timestamp format

All timestamp strings written to the database must use:
```
YYYY-MM-DDTHH:MM:SS.sssZ
```
Example: `2026-02-26T14:30:00.000Z`

In SQLite expressions: `strftime('%Y-%m-%dT%H:%M:%fZ','now')`

This format is required for lexical ordering to match chronological ordering in the `member_tier_current` view, the `system_config_current` view, and anywhere else time-based comparisons are performed.

---

## 9. Clarifications

This section documents naming conventions, view semantics, lifecycle patterns, and intentional design decisions to make existing patterns easier to understand and maintain.

### 9.1 Schema Naming Conventions

#### Table and view access policy

Physical tables are the direct query surface for unrestricted access. Views provide filtered, computed, or admin surfaces. The table name IS the authoritative reference; foreign keys target the bare table name directly.

#### Common view suffixes

| Suffix | Meaning | Example |
|--------|---------|---------|
| `_all` | All rows including archived/deleted/canceled | `members_all`, `clubs_all` |
| `_active` | Explicit non-deleted/active subset | `members_active`, `recurring_donation_subscriptions_active` |
| `_current` | Computed effective-current projection from a history or effective-dated table. Must never be used as a vanity alias over a flat non-versioned table. | `member_tier_current`, `system_config_current` |
| `_searchable` | Multi-condition search-safe surface | `members_searchable` |
| `_open` | Status-based filter: non-archived subset | `clubs_open` |
| `_enabled` | Boolean-filter subset | `email_templates_enabled` |

#### Object naming conventions

- Tables and views: `snake_case`
- Non-unique indexes: `idx_` prefix
- Unique indexes: `ux_` prefix
- Triggers: `trg_` prefix

#### Column naming conventions (common patterns)

- `*_id`; identifiers / foreign keys
- `*_at`; timestamps
- `*_by`; actor/reference for who created/updated a row
- `*_status`; lifecycle/status value
- `*_type`; type discriminator / category
- `is_*`; boolean columns (`INTEGER NOT NULL DEFAULT 0 CHECK (col IN (0,1))`)

These conventions are intentionally repetitive because they improve discoverability, grep-ability, and consistency across a large schema.

### 9.2 Lifecycle / Deletion Strategy

This schema intentionally uses different lifecycle strategies for different entities. These are not interchangeable and are chosen based on each entity's workflow and data retention needs.

#### Common patterns used

- **Soft-delete**; Rows remain stored but are hidden from default views. Represented by `deleted_at`. The `_active` view applies this filter; `_all` exposes everything. Example: `members`.

- **Status-based archival**; Rows remain stored and are considered archived via a status value (e.g., `status='archived'`). Default views may exclude archived rows. Example: `clubs` (via `clubs_open`).

- **Hard-delete**; Rows may be physically deleted when workflow rules allow it. Workflow restrictions are often enforced in application logic. Example: `events`, `news_items`, `media_items`.

- **Append-only / immutable history**; Rows are never updated or deleted after insert. Triggers enforce immutability. Used for: audit (whose rows past the retention window are deleted by the daily purge), transition history, snapshots, tier grants, system_config.

#### Database vs application responsibility

The database primarily enforces structural integrity: primary keys, foreign keys, unique constraints, check constraints, and selected triggers for critical invariants.

The application enforces workflow and policy rules: authorization/permission checks, state transition orchestration, caps/limits, business process rules, and side effects (notifications, external API workflows, etc.).

Some triggers are intentionally retained for critical safety/integrity invariants even though broader workflow logic is application-managed.

### 9.3 Timestamp Storage Contract (Prominent Clarification)

Timestamps are stored as UTC text in ISO-8601 format using a lexically sortable representation (with `T` separator and `Z` suffix).

This format is relied upon by parts of the schema (including `member_tier_current` and `system_config_current`) that compare timestamps lexically or use operations such as `MAX(...)` on timestamp text values.

Do not change timestamp storage format or timestamp-generation expressions casually. If a change is ever considered, verify that lexical ordering and all dependent view/trigger logic remain equivalent.

### 9.4 Intentional Exceptions / Not a Bug

The schema contains a few patterns that may look inconsistent at first glance but are intentional.

- **`events` and `news_items`**; These domains use hard-delete; there are no `_all` views. The bare table names are the only read surfaces for these domains.

- **`recurring_donation_subscriptions`**; Only an `_active` semantic filter view is defined; the bare table name serves as the full-rowset surface. This is intentional and reflects the preferred query surfaces for this domain.

- **`tag_stats`**; Follows a cache/recomputed-statistics pattern. `tag_id` is the primary key; no `id`, `version`, or mutable metadata columns. Always upserted by background job.

- **`stripe_events`**; External-event ingestion table. Uses `event_id TEXT PRIMARY KEY` (Stripe's event ID) rather than a surrogate UUID. Follows ingestion-oriented semantics that differ from the most common entity-table pattern.

- **`ses_events`**; SES bounce/complaint feed idempotency store, parallel to `stripe_events`. Uses `message_id TEXT PRIMARY KEY` (the inbound SNS MessageId) rather than a surrogate UUID; the feedback handler claims it (INSERT OR IGNORE) inside the feedback transaction so a redelivered notification is processed exactly once. `recipient_count` carries how many addresses that one notification named, because the provider reports per notification and not per address; the admin health view sums it rather than counting rows, which would undercount a multi-recipient bounce. `mail_message_id` carries the provider's identifier for the original message, read from the notification's mail envelope and distinct from the `message_id` primary key, which identifies the report rather than the mail. `outbox_email_id` is the outbox row that identifier resolved to, cleared rather than blocking when retention removes the per-recipient copy, so the notification record outlives the message it is about.

- **`stripe_webhook_failures`**; Rejected-webhook counters, keyed on a composite `(bucket_start, reason)` primary key rather than a surrogate UUID, and carrying no `id`, `version` or mutable metadata. Deliberately counts rather than records: one row per five-minute bucket per reason, incremented in place. The webhook endpoint is public and unauthenticated by design, so a row per delivery would let anything on the internet inflate the database that holds the money records; buckets size by the clock instead, at most 288 a day per reason whatever the traffic. Stores no payload, signature or header, and names an event only where the payload parsed far enough to state one.

- **`mailing_lists`**; Uses `slug TEXT PRIMARY KEY` (the natural key), not a UUID. Intentionally has no `id` column; slug is the stable semantic reference used by all foreign keys into this table. Of the metadata columns it carries `updated_at` alone: the eight core lists are seeded at initialization, in v2 a group-backed list is created by its group's own mail setting, and the audit ledger carries the administrative edits.

- **Append-only ledger/history tables**; Some tables intentionally omit mutable metadata columns (`updated_at`, `updated_by`, `version`) because they are designed to be immutable after insert. The immutability-trigger inventory in the triggers section is the authoritative list: a table belongs to this family when its trigger pair blocks UPDATE and DELETE, and that pair is the test. `system_config` also omits `created_by`, carrying the typed `changed_by_member_id` FK instead, because an administrator or the seed authors every config row.

- **Imported, reference, ingestion, derived, and junction tables**; These carry the metadata columns their writer sets, because their rows record something other than a member or an administrator acting on this platform. The legacy import and the curation scripts populate `legacy_members`, `historical_persons`, `media_sources`, the name-variant tables, the record tables, the freestyle trick catalogue with its modifier, source and alias tables, and the symbolic grouping tables; those rows carry provenance in their own source columns (`source`, `source_scope`, `import_source`, `imported_at`, `provenance_note`, `evidence_class`, `notation_evidence_basis`) and are keyed on natural identifiers. `stripe_events`, `ses_events`, `sns_alarm_events`, and `stripe_webhook_failures` claim an external identifier and are written once by a webhook or feed handler. `tag_stats` is recomputed by a background job. `member_gallery_tags` and `member_gallery_exclude_tags` are link rows the application inserts and deletes. The club cleanup queue's `club_viability_signals`, `club_insight_notes`, `club_cleanup_resolutions`, `candidate_cleanup_resolutions`, and `club_cleanup_claims` hold latest state rather than history: the resolution upserts overwrite `created_at` and `created_by`, so those columns name who resolved the item and when, which is the semantics their own sections describe. `schema_migrations` records the applied migration filenames. The convention gate holds this list mechanically, so a new table either carries the full set or declares itself here and there with its reason.

When evaluating schema consistency, these exceptions should be treated as design choices tied to domain semantics, compatibility, or operational needs rather than as accidental inconsistencies.
