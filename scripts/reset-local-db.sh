#!/usr/bin/env bash
# reset-local-db.sh
# Drops and rebuilds the local SQLite database from schema + full seed pipeline.
# Safe to run repeatedly; destroys all local data each time.
#
# Usage:
#   ./scripts/reset-local-db.sh [--slate|--post-canonical]
#   FOOTBAG_DB_PATH=./custom.db ./scripts/reset-local-db.sh
#
#   (no argument)     the full reset: slate, canonical seed, then the rest.
#   --slate           drop and recreate the database from the schema, with its
#                     system rows, stopping before the canonical seed.
#   --post-canonical  layer freestyle, clubs, curator content and tag stats over
#                     a database the canonical pipeline has already loaded.
#   The local data deploy runs --slate, the pipeline, then --post-canonical.
#
# Inputs:
#   FOOTBAG_DB_PATH        database file (default ./database/footbag.db).
#   CURATOR_SEED=no        skip the curator seed (default yes).
#   FOOTBAG_DB_FOR_DEPLOY=1  the database is being built to ship to a host, so
#                          the fast local outbox poll row is not written.

set -euo pipefail
# shellcheck source=lib/closing-report.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/closing-report.sh"

# The phase is checked before anything else runs, so a typo is refused as a
# usage error rather than after the preflights and the environment build.
case "${1:-all}" in
  --slate|--post-canonical|all) ;;
  *)
    cr_error "unknown argument '${1}'; usage: $(basename "$0") [--slate|--post-canonical]"
    exit 2
    ;;
esac

# Every Python loader runs with its output shown and then read, so an error
# line, a warning line or a skipped row it printed is listed in the closing
# report; a non-zero exit fails the reset there. The loaders mark a row they
# could not take with a bare SKIP, which the shared notice grammar does not match.
LOADER_WARNINGS="${FOOTBAG_NOTICE_GRAMMAR}|(^|[[:space:]])SKIP[: ]"
load() {
  cr_run --warnings "$LOADER_WARNINGS" "$(basename "$1")" -- "${PYTHON}" "$@"
}

# Refuse to run against any environment that smells like staging or production.
# Positive guards only -- no --force or CI=true escape hatch by design. If you
# legitimately need to run on one of these conditions, edit the script with
# informed intent. SEC-DB01.
_GUARD_DB_PATH="${FOOTBAG_DB_PATH:-./database/footbag.db}"
if [[ "${NODE_ENV:-}" == "production" ]] \
  || [[ "${FOOTBAG_ENV:-}" == "production" ]] \
  || [[ "${FOOTBAG_ENV:-}" == "staging" ]] \
  || [[ -z "${_GUARD_DB_PATH}" ]] \
  || [[ "${_GUARD_DB_PATH}" == "/" ]] \
  || [[ "${_GUARD_DB_PATH}" == /srv/footbag/* ]]; then
  cr_error "refusing to reset DB: this script is dev-only (NODE_ENV=${NODE_ENV:-} FOOTBAG_ENV=${FOOTBAG_ENV:-} FOOTBAG_DB_PATH=${_GUARD_DB_PATH})"
  exit 2
fi
unset _GUARD_DB_PATH

if ! command -v sqlite3 &>/dev/null; then
  cr_error "sqlite3 CLI not found. Install it first:"
  echo "  Ubuntu/Debian: bash scripts/setup-dev-workstation.sh"
  echo "  macOS:         brew install sqlite3"
  exit 1
fi

if ! command -v python3 &>/dev/null; then
  cr_die "python3 not found. Install it first: bash scripts/setup-dev-workstation.sh"
fi

# A dev-looking path can still hold a copy of the live database (a restored
# snapshot). The in-database post-cutover marker travels with such copies; the
# shared guard refuses them before the slate step deletes anything. SEC-DB01's
# env/path checks above stay as defense in depth.
cr_run "pre-cutover guard" -- "$(dirname "${BASH_SOURCE[0]}")/internal/assert-db-pre-cutover.sh" "${FOOTBAG_DB_PATH:-./database/footbag.db}"

if [[ "${CURATOR_SEED:-yes}" != "no" ]] && ! command -v ffmpeg &>/dev/null; then
  cr_error "ffmpeg not found, but the curator seed needs it to transcode the demo videos."
  echo "  Ubuntu/Debian: bash scripts/setup-dev-workstation.sh"
  echo "  macOS:         brew install ffmpeg"
  echo "  Or skip the curator seed: CURATOR_SEED=no bash scripts/reset-local-db.sh"
  exit 1
fi

DB_FILE="${FOOTBAG_DB_PATH:-./database/footbag.db}"
SCHEMA="database/schema.sql"
CANONICAL_INPUT_DIR="legacy_data/event_results/canonical_input"
SEED_DIR="legacy_data/event_results/seed/mvfp_full"
CLUBS_SEED_CSV="legacy_data/seed/clubs.csv"
CLUB_MEMBERS_SEED_CSV="legacy_data/seed/club_members.csv"
VENV="scripts/.venv"

# Preflight: required local files. This script does NOT regenerate canonical
# inputs or extract from the mirror; it loads existing committed artifacts. The
# canonical event inputs under legacy_data/event_results/canonical_input/ are
# committed real competitor data, so a fresh clone has them and the preflight
# below passes. The seed CSVs (clubs.csv, club_members.csv) are produced by
# legacy_data/scripts/extract_*.py and committed under legacy_data/seed/.
_missing=()
for _f in "${CANONICAL_INPUT_DIR}/events.csv" \
          "${CANONICAL_INPUT_DIR}/event_disciplines.csv" \
          "${CANONICAL_INPUT_DIR}/event_results.csv" \
          "${CANONICAL_INPUT_DIR}/event_result_participants.csv" \
          "${CANONICAL_INPUT_DIR}/persons.csv" \
          "${CLUBS_SEED_CSV}" \
          "${CLUB_MEMBERS_SEED_CSV}" \
          "${SCHEMA}"; do
  [[ -f "${_f}" ]] || _missing+=("${_f}")
done
if [[ ${#_missing[@]} -gt 0 ]]; then
  cr_error "required local file(s) not present: ${_missing[*]}"
  for _f in "${_missing[@]}"; do echo "  MISSING: ${_f}" >&2; done
  echo "" >&2
  echo "Recommendation:" >&2
  echo "  - The canonical inputs under legacy_data/event_results/canonical_input/ are committed real data; a missing file means an incomplete checkout. Restore them with 'git checkout -- legacy_data/event_results/canonical_input legacy_data/seed'." >&2
  echo "  - Maintainers rebuilding from real data: './run_dev.sh --from-csv'." >&2
  exit 1
fi

# Built or repaired, installed and proved by the shared seeder-environment step.
# shellcheck source=lib/seeder-env.sh
source scripts/lib/seeder-env.sh
seeder_env_ensure "$PWD" || cr_die "the seeder Python environment could not be built or proved (reason above)."

PYTHON="${VENV}/bin/python3"

phase_slate() {
echo "Resetting database: ${DB_FILE}"

# Say what the rebuild costs, with nothing between saying it and doing it. The
# text lives in its own script so a test can run it; reaching it here means
# running the real rebuild, which tests must not do. It prints and never asks:
# this script is invoked non-interactively by the launcher and by the deploy, so
# a prompt would hang them, and a second confirmation beside the positive guards
# above is the thing an operator learns to reach past.
"$(dirname "${BASH_SOURCE[0]}")/internal/print-reset-notice.sh" "${DB_FILE}"

rm -f "${DB_FILE}" "${DB_FILE}-wal" "${DB_FILE}-shm"

# Apply schema
echo "  → Applying schema..."
sqlite3 "${DB_FILE}" < "${SCHEMA}"

# The schema file already carries the result of every migration written so far,
# so a database built from it is not missing them: it is past them. Recording
# them as applied is what stops a later data-preserving deploy re-running an
# ALTER whose column is already there, which would fail and roll the database
# back for no reason. The checksum matches what the migrating deploy computes,
# so a file edited afterwards is still caught.
#
# The baseline row comes first: it anchors the chain to the exact schema.sql
# bytes this database was built from, so a later divergence between this
# database and a fresh build has a fixed point to be measured against.
echo "  → Recording the schema baseline and bundled migrations as already applied..."
_schema_sum="$(sha256sum "${SCHEMA}" | cut -d' ' -f1)"
sqlite3 "${DB_FILE}" "INSERT OR IGNORE INTO schema_migrations (filename, checksum, applied_at, applied_by) VALUES ('baseline:schema.sql', '${_schema_sum}', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'reset-local-db.sh');"
for _migration in database/migrations/*.sql; do
  [[ -e "$_migration" ]] || continue
  _migration_name="$(basename "$_migration")"
  _migration_sum="$(sha256sum "$_migration" | cut -d' ' -f1)"
  sqlite3 "${DB_FILE}" "INSERT OR IGNORE INTO schema_migrations (filename, checksum, applied_at, applied_by) VALUES ('${_migration_name}', '${_migration_sum}', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'reset-local-db.sh');"
done

# Local dev only: poll the email outbox every 2s instead of the 30s production
# default, so a stub-captured email appears at /dev/outbox within a refresh or
# two rather than a half-minute. system_config is append-only; this layers a
# later-effective override row that system_config_current resolves ahead of the
# schema's epoch-seeded default.
#
# Skipped when this database is being built to be shipped. The row lives in the
# file, so a rebuild-and-replace deploy carries it to whatever host it lands on,
# and a host polling every two seconds does fifteen times the work and fifteen
# times the logging for an affordance only a developer watching a local page
# benefits from. Appending a correcting row afterwards would leave both on the
# permanent record for a reader to reconcile; not writing it is cleaner.
#
# The flag is set by the deploy orchestrator around the step that builds the
# database a deploy ships, and by the rebuild deploy for its own direct
# invocation. It is deliberately not set by the local data deploy in between,
# which developers also reach through the launcher and which must keep writing
# this row for them.
if [[ "${FOOTBAG_DB_FOR_DEPLOY:-}" == "1" ]]; then
  echo "  → Skipping the fast local outbox poll interval (database is being built for a host)."
else
  echo "  → Setting fast local outbox poll interval..."
  sqlite3 "${DB_FILE}" "INSERT INTO system_config (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id) VALUES ('cfg_dev_outbox_poll', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'outbox_poll_interval_seconds', '2', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'Local dev fast outbox poll so the captured-email viewer updates promptly', NULL);"
fi

# Seed legacy_members with system fixtures: one row per member id the committed
# club rosters name, plus any id a canonical historical person carries that no
# roster names, each holding only a display name and
# import_source='system_fixture'. The canonical load binds
# historical_persons.legacy_member_id with foreign keys enforced, so these parent
# rows must exist before it, on every build. When the legacy member load runs, it
# updates each fixture its member CSV covers in place and marks it
# 'legacy_site_data'. A fixture it leaves behind is an uncovered row, and a
# production database ships only once each one carries a recorded decision.
echo "  → Seeding legacy_members fixtures from the club rosters and canonical persons..."
load legacy_data/scripts/load_legacy_members_seed.py --db "${DB_FILE}"
}

phase_canonical_seed() {
# Build seed CSVs from canonical input. Script 07 stamps source_scope='CANONICAL'
# on persons, which the /history Players query requires. This replaces the prior
# cp-based shortcut, which dropped source_scope and broke the /history listing.
echo "  → Building seed CSVs from canonical input..."
load legacy_data/event_results/scripts/07_build_mvfp_seed_full.py \
  --input-dir "${CANONICAL_INPUT_DIR}" \
  --output-dir "${SEED_DIR}"

# Load seed CSVs into database. This also seeds the showcase event and the
# Footbag Hacky historical person, which load unconditionally in every
# environment so the system account's identity link resolves.
echo "  → Loading seed data into database..."
load legacy_data/event_results/scripts/08_load_mvfp_seed_full_to_sqlite.py \
  --db "${DB_FILE}" \
  --seed-dir "${SEED_DIR}"
}

phase_post_canonical() {
# Build the freestyle tables via the self-contained freestyle pipeline: records,
# consecutive records, trick dictionary (curated-v1 + Red overlays + footbag.org
# provenance + pending), the notation parser, and QC. Freestyle lives outside
# legacy_data/ so it stays independent of the legacy_data/ freeze; this delegates so the build is
# defined in exactly one place (freestyle/run_freestyle.sh).
echo "  → Building freestyle tables (freestyle/run_freestyle.sh)..."
PYTHON="${PYTHON}" bash freestyle/run_freestyle.sh "${DB_FILE}"

# Seed name_variants (HIGH-confidence only; MEDIUM rows are deferred to a
# review artifact). Required for verify-time auto-link tier1/tier2 matching.
echo "  → Loading name_variants seed..."
load legacy_data/scripts/load_name_variants_seed.py \
  --db "${DB_FILE}" \
  --apply

echo "  → Loading given_name_variants..."
load legacy_data/scripts/load_given_name_variants_to_sqlite.py \
  --db "${DB_FILE}"

# Load club seed data into database (CSV is preflight-required; committed
# and edited by hand under legacy_data/seed/clubs.csv).
echo "  → Loading club seed data into database..."
load legacy_data/scripts/load_clubs_seed.py --db "${DB_FILE}"

# Load club member data into database (CSV is preflight-required; committed
# and edited by hand under legacy_data/seed/club_members.csv).
echo "  → Loading club member data into database..."
load legacy_data/scripts/load_club_members_seed.py --db "${DB_FILE}"

# Club enrichment load. Reads classifier output CSVs from
# legacy_data/clubs/out/ + legacy_data/persons/out/ and DELETE+INSERTs the
# real legacy_club_candidates (with R1-R10 evidence + real classification) +
# legacy_person_club_affiliations (resolution_status='pending').
# Skipped when any required CSV is absent (CI smoke fixtures + fresh clones).
if [[ -f legacy_data/clubs/out/legacy_club_candidates.csv \
   && -f legacy_data/clubs/out/legacy_person_club_affiliations.csv \
   && -f legacy_data/persons/out/persons_master.csv ]]; then
  echo "  → Loading club enrichment..."
  load legacy_data/event_results/scripts/09_load_enrichment_to_sqlite.py \
    --db "${DB_FILE}" \
    --persons-csv      legacy_data/persons/out/persons_master.csv \
    --candidates-csv   legacy_data/clubs/out/legacy_club_candidates.csv \
    --affiliations-csv legacy_data/clubs/out/legacy_person_club_affiliations.csv
else
  echo "  → Skipping club enrichment (classifier CSVs absent)."
fi

# Club-candidate linking: stamp mapped_club_id for every candidate whose clubs row
# exists. In dev (load_clubs_seed.py above created every club in the seed) this
# links every candidate. In prod the script also creates the pre_populate
# clubs rows on first run; here those rows already exist so it only links.
if [[ -f legacy_data/seed/clubs.csv ]]; then
  echo "  → Stamping mapped_club_id for matching candidates..."
  # --apply because the loader defaults to a dry run: it plans, writes its audit
  # and rollback artifacts, and stops. Opting in is the orchestrator's job, and a
  # rebuild that omitted the flag would report success having stamped nothing.
  load legacy_data/clubs/scripts/06_cutover_pre_populated_clubs.py \
    --db "${DB_FILE}" \
    --apply \
    --audit-out legacy_data/clubs/out/club_cutover_audit.csv \
    --rollback-out legacy_data/clubs/out/club_cutover_rollback.sql
else
  echo "  → Skipping mapped_club_id stamping (legacy_data/seed/clubs.csv absent)."
fi

# Event hosts: link each imported event to its host club, or to the host's old
# record when no listed club was made from it. On a full build the pipeline has
# linked them once already, but the enrichment load above replaces every old
# record, and deleting a record clears the link of each event that names it. So
# the links are made here, after the last step that writes old records.
echo "  → Linking events to their host clubs..."
load legacy_data/clubs/scripts/08_resolve_event_host_clubs.py \
  --db "${DB_FILE}" \
  --apply \
  --audit-out legacy_data/clubs/out/event_host_clubs_audit.csv \
  --rollback-out legacy_data/clubs/out/event_host_clubs_rollback.sql

# Club bootstrap leaders: load from
# legacy_data/clubs/out/club_bootstrap_leaders.csv (~51 rows). Depends on
# legacy_club_candidates and historical_persons being loaded by earlier
# steps. Skipped when the CSV is absent (CI smoke fixtures + fresh clones);
# the CSV is owned by the James-track classifier and is not regenerated here.
if [[ -f legacy_data/clubs/out/club_bootstrap_leaders.csv ]]; then
  echo "  → Loading club bootstrap leaders..."
  load legacy_data/clubs/scripts/07_load_bootstrap_leaders.py \
    --db "${DB_FILE}" \
    --apply \
    --audit-out legacy_data/clubs/out/bootstrap_leaders_audit.csv \
    --rollback-out legacy_data/clubs/out/bootstrap_leaders_rollback.sql
else
  echo "  → Skipping club bootstrap leaders (legacy_data/clubs/out/club_bootstrap_leaders.csv absent)."
fi

# Club bootstrap leader signals: load from
# legacy_data/clubs/out/club_bootstrap_leader_signals.csv (~7 signals per
# leader). Depends on club_bootstrap_leaders rows existing (step 2 above);
# the FK chain resolves bootstrap_leader_id by stable_id formula. Skipped
# when the CSV is absent (CI smoke fixtures + fresh clones); the CSV is
# owned by the James-track classifier and is not regenerated here.
if [[ -f legacy_data/clubs/out/club_bootstrap_leader_signals.csv ]]; then
  echo "  → Loading club bootstrap leader signals..."
  load legacy_data/clubs/scripts/07a_load_bootstrap_leader_signals.py \
    --db "${DB_FILE}" \
    --apply \
    --audit-out legacy_data/clubs/out/bootstrap_leader_signals_audit.csv \
    --rollback-out legacy_data/clubs/out/bootstrap_leader_signals_rollback.sql
else
  echo "  → Skipping club bootstrap leader signals (legacy_data/clubs/out/club_bootstrap_leader_signals.csv absent)."
fi

# Seed Footbag Hacky (FH) and all FH-owned curator content: FH member row,
# FH avatar, demo loops, event-pinned curator photos, /curated/freestyle_tricks/
# sidecars, and FH-owned named galleries. Single home for everything FH owns
# (DD §2.8). Gated by CURATOR_SEED (default yes). The deploy orchestrator
# exports CURATOR_SEED=yes by default and CURATOR_SEED=no when
# --no-curator-seed is passed. Local dev with the env unset also defaults to
# yes. The S3 cycle (wipe + rsync) is governed independently by SYNC_MEDIA;
# URL-reference sidecars (YouTube, Vimeo, TikTok, Instagram) need no S3 bytes and reach the live
# site on every DB-bearing deploy (a code-only deploy ships no DB, so no
# curator rows change).
if [[ "${CURATOR_SEED:-yes}" != "no" ]]; then
  echo "  → Seeding FH (Footbag Hacky) and curator content..."
  load scripts/seed_fh_curator.py --db "${DB_FILE}"
  # The media-tag invariant runs inside the freestyle refresh above, before any
  # media exists, so on a reset it sees an empty table. Run it again here, after
  # the only step that writes media rows, and require that there are rows: a
  # violation in what the curator seed produced fails the reset.
  echo "  → Checking the media-tag invariant over the seeded curator media..."
  load freestyle/loaders/25_qc_media_tag_invariant.py --db "${DB_FILE}" --require-items
  # Rows and bytes are written by the same seed but read by different things: the
  # page by row, the browser by file. A row whose file is missing renders a
  # broken card and fails nothing else, so prove every stored-bytes reference and
  # every fixed page slot resolves through the storage the app reads. 1 means
  # files are missing; anything else means the check never reached a verdict.
  # Test seam: RESET_MEDIA_CHECK_CMD replaces the checker, announced on stderr.
  echo "  → Checking that every seeded media row's files are present..."
  MEDIA_CHECK_CMD="${RESET_MEDIA_CHECK_CMD:-scripts/check-media-integrity.sh}"
  if [[ -n "${RESET_MEDIA_CHECK_CMD:-}" ]]; then
    echo "SYNTHETIC: media integrity check replaced by RESET_MEDIA_CHECK_CMD=${RESET_MEDIA_CHECK_CMD}" >&2
    cr_unproved "whether the seeded media resolves: RESET_MEDIA_CHECK_CMD stood in for the checker"
  fi
  MEDIA_CHECK_STATUS=0
  FOOTBAG_DB_PATH="${DB_FILE}" bash "${MEDIA_CHECK_CMD}" || MEDIA_CHECK_STATUS=$?
  if (( MEDIA_CHECK_STATUS == 1 )); then
    cr_error "seeded media rows name files the local media store does not hold, or a video link is off-platform."
    echo "       Missing images, posters or videos will not load. The missing keys and" >&2
    echo "       any video link outside YouTube, Vimeo, TikTok and Instagram are listed" >&2
    echo "       above; fix the sidecar or record named, then re-run this reset." >&2
    exit 1
  elif (( MEDIA_CHECK_STATUS != 0 )); then
    cr_error "the media integrity check could not run (exit ${MEDIA_CHECK_STATUS})."
    echo "       Whether the seeded media resolves is unknown; the reason is above." >&2
    exit 1
  fi
else
  echo "  → Skipping FH/curator seed (CURATOR_SEED=no; --no-curator-seed was passed)."
fi

# Seed email templates from the committed sidecars. Unconditional: the email
# service renders every outbound message from these rows, so a database
# without them cannot send mail. Reconciles the table to the sidecar set.
echo "  → Seeding email templates..."
load scripts/seed_email_templates.py --db "${DB_FILE}"

# Rebuild tag_stats (denormalized tag discovery cache) after all seeders.
# Uses inline Python + SQLite (matching every other seeder step) to avoid
# pulling in the full app env.ts config chain that npx tsx would require.
echo "  → Rebuilding tag stats..."
cr_run --warnings "$LOADER_WARNINGS" "tag stats" -- "${PYTHON}" - "${DB_FILE}" <<'PYEOF'
import sys, sqlite3, datetime
db_path = sys.argv[1]
con = sqlite3.connect(db_path)
con.execute("PRAGMA foreign_keys = ON")
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
rows = con.execute("""
    SELECT mt.tag_id,
           COUNT(*) AS usage_count,
           COUNT(DISTINCT mi.uploader_member_id) AS distinct_member_count,
           MAX(mi.uploaded_at) AS last_used_at
    FROM media_tags mt
    JOIN media_items mi ON mi.id = mt.media_id
    WHERE mi.moderation_status = 'active'
      AND mi.is_avatar = 0
    GROUP BY mt.tag_id
""").fetchall()
con.execute("DELETE FROM tag_stats")
for tag_id, usage_count, distinct_member_count, last_used_at in rows:
    con.execute("""
        INSERT INTO tag_stats (tag_id, usage_count, distinct_member_count, last_used_at, created_at, updated_at, computed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tag_id) DO UPDATE SET
          usage_count = excluded.usage_count,
          distinct_member_count = excluded.distinct_member_count,
          last_used_at = excluded.last_used_at,
          updated_at = excluded.updated_at,
          computed_at = excluded.computed_at
    """, (tag_id, usage_count, distinct_member_count, last_used_at, now, now, now))
con.commit()
con.close()
print(f"    tag_stats rows: {len(rows)}")
PYEOF

# Every event still holds the host it was linked to. Last of the loaders, so a
# step added after the linking that clears or changes a link fails the build.
echo "  → Checking that every event kept its host..."
load legacy_data/clubs/scripts/check_event_host_links.py \
  --db "${DB_FILE}" \
  --audit legacy_data/clubs/out/event_host_clubs_audit.csv

# Sanity check
EVENT_COUNT=$(sqlite3 "${DB_FILE}" "SELECT COUNT(*) FROM events;")
CLUB_COUNT=$(sqlite3 "${DB_FILE}" "SELECT COUNT(*) FROM clubs;")
MEMBER_COUNT=$(sqlite3 "${DB_FILE}" "SELECT COUNT(*) FROM legacy_person_club_affiliations;")
echo "  → Done. ${EVENT_COUNT} events, ${CLUB_COUNT} clubs, ${MEMBER_COUNT} club affiliations in database."
echo "Reset complete: ${DB_FILE}"
}

# Phase dispatch. No argument runs the full standalone reset (slate + canonical
# seed + post), preserving prior behavior for `run_dev --reset`, `--db-only`,
# deploy-rebuild.sh, and direct invocation. The deploy two-pass
# (deploy-local-data.sh --from-csv) calls --slate, then
# run_pipeline.sh (which reseeds canonical loader 08 on the empty slate and
# rebuilds net/clubs/enrichment), then --post-canonical to layer freestyle,
# the full clubs seed, curator content, and tag_stats while idempotently
# refreshing the rest. Splitting it this way keeps loader 08 off an
# already-populated DB, which is what made the in-place reseed abort on the
# net_* foreign keys.
case "${1:-all}" in
  --slate)          phase_slate ;;
  --post-canonical) phase_post_canonical ;;
  all)              phase_slate; phase_canonical_seed; phase_post_canonical ;;
esac
cr_finish
