#!/usr/bin/env bash
# =============================================================================
# run_pipeline.sh
#
# Builds the platform DB's historical, club and membership tables from the
# committed CSVs. The canonical CSVs under event_results/canonical_input/ and the
# club seeds under seed/ are the source of truth and are edited by hand; nothing
# here regenerates them, and nothing reads the legacy mirror or dump.
#
# Modes (one is required):
#   csv_only        : canonical bootstrap + QC gate, DB load from the committed
#                     CSVs, phases C-H and V
#   venv            : build or refresh the Python venv below, then stop
#
# Run from: legacy_data/
# Bootstraps and activates a Python venv (.venv) on first run.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$SCRIPT_DIR"

# The mode is required and checked before any work, so a mistyped or missing
# mode never builds the venv or touches the database.
MODE="${1:-}"
if [[ "$MODE" != "csv_only" && "$MODE" != "venv" ]]; then
    echo "Usage: $0 {csv_only|venv}" >&2
    exit 2
fi

# Reuse an existing venv only when it works (VENV_DIR override, or footbag_venv
# / .venv / venv): its interpreter is exactly the pinned version and pip runs in
# it. A venv that exists but does not work, such as one whose interpreter link
# now resolves to a different Python, is rebuilt as .venv rather than trusted.
# Then the hash-pinned requirements are installed and the result is proved.
# The bare `python` calls below run inside this venv, which provides a `python`
# even where the host ships only `python3`.
# shellcheck source=../scripts/lib/python-env.sh
source "${REPO_ROOT}/scripts/lib/python-env.sh"
_venv=""
for candidate in "${VENV_DIR:-}" .venv footbag_venv venv; do
  [ -n "$candidate" ] || continue
  if footbag_venv_healthy "$candidate"; then
    _venv="$candidate"
    break
  fi
  # A venv this script did not build is never removed; .venv, which it does
  # build, comes first in every interpreter lookup, so building it is enough.
  [ -d "$candidate" ] && echo "── Python venv ${candidate} does not work (wrong interpreter or no pip); not using it ──" >&2
done
if [ -z "$_venv" ]; then
  _pin="$(tr -d '[:space:]' < "${REPO_ROOT}/.python-version")"
  _py="python${_pin%.*}"
  # The interpreter is proved before anything is removed, so a machine without
  # the pinned Python keeps whatever .venv it had rather than losing it each run.
  if ! command -v "$_py" >/dev/null 2>&1 \
     || [ "$("$_py" -c 'import platform; print(platform.python_version())')" != "$_pin" ]; then
    echo "ERROR: Python ${_pin} (.python-version) is not available as ${_py}; bash scripts/setup-dev-workstation.sh installs it." >&2
    exit 1
  fi
  echo "── Bootstrapping Python venv (.venv) ──────────────────────────────────"
  rm -rf .venv
  "$_py" -m venv .venv
  _venv=".venv"
fi
"${_venv}/bin/python3" -m pip install --quiet --disable-pip-version-check --require-hashes -r requirements.txt
if ! footbag_venv_healthy "$_venv" requirements.txt; then
  echo "ERROR: ${SCRIPT_DIR}/${_venv} does not satisfy requirements.txt at Python $(cat "${REPO_ROOT}/.python-version") after installing." >&2
  exit 1
fi
. "${_venv}/bin/activate"


# `venv` builds or refreshes the environment above and stops, before any guard
# or stage. This script is the only builder of that environment, so the dev
# launcher and the test runner reach it through here rather than creating it
# themselves, and a fresh clone has it without a hand-typed step.
if [ "$MODE" = "venv" ]; then
  echo "Python venv ready: ${SCRIPT_DIR}/${_venv}"
  exit 0
fi

# The platform DB the load phases mutate can be a restored copy of the live
# database; the in-database post-cutover marker travels with every such copy,
# and a destructive reload would delete admin- and member-authored rows that
# have no committed seed inputs. Refuse up front, before any phase runs.
# Missing DB or missing marker means pre-cutover and is allowed. Invoked with
# the venv python (already active here), like every other stage of this script.
python "${REPO_ROOT}/scripts/lib/db_cutover_guard.py" "${REPO_ROOT}/database/footbag.db"

# =============================================================================
# CURATED-TREE GUARD
# =============================================================================
# Three trees hold hand-authored data that every stage may read and no stage may
# write: the corrections and overrides, the curated pre-1997 intake, and the
# frozen identity lock. CLAUDE.md states that invariant; this makes it
# mechanical, because a correction silently reverted by a rebuild is a failure
# this pipeline has already produced.
#
# Prevention first: the write bit comes off for the duration of the run, so a
# stage that tries to write fails at that instant naming its own path rather
# than succeeding quietly. Detection second: a per-file SHA-256 manifest is
# recompared on the way out, so a write that lands anyway cannot pass unseen.
#
# Prevention rather than detection alone because a handful of identity-lock
# snapshots are gitignored and exist only on the machine that made them. For
# those, a report after the fact would arrive with nothing left to restore.
#
# The EXIT trap restores the recorded modes on every path out, including a
# failed stage, a signal and Ctrl-C, so the operator is never left with a
# read-only tree and nothing to remember.
CURATED_TREES=(
    "${SCRIPT_DIR}/overrides"
    "${SCRIPT_DIR}/inputs/curated"
    "${SCRIPT_DIR}/inputs/identity_lock"
)
CURATED_MODES="$(mktemp -t footbag-curated-modes.XXXXXX)"
CURATED_HASHES_BEFORE="$(mktemp -t footbag-curated-hashes.XXXXXX)"
CURATED_HASHES_AFTER="$(mktemp -t footbag-curated-hashes.XXXXXX)"

curated_present_trees() {
    local t
    for t in "${CURATED_TREES[@]}"; do
        [ -d "$t" ] && printf '%s\n' "$t"
    done
    # Always succeed. A checkout without one of these trees is supported, and
    # under `set -euo pipefail` a trailing failed test would abort the whole
    # run from inside a command substitution, with no output to explain it.
    return 0
}

curated_hashes() {
    local t
    curated_present_trees | while read -r t; do
        find "$t" -type f -print0
    done | LC_ALL=C sort -z | xargs -0 --no-run-if-empty sha256sum
}

curated_lock() {
    local t
    # Mode and path go out as two separately NUL-delimited fields, so no filename
    # can be misread. A space cannot split a mode from a path, and a newline
    # cannot split one record into two, because the only delimiter is a byte that
    # cannot occur in a filename at all.
    #
    # This used to refuse any protected path containing whitespace, on the
    # grounds that mis-parsing is worse than not running. That was the right
    # instinct and the wrong remedy: the curated trees hold hand-authored
    # archival material, and magazine scans and the like legitimately carry
    # spaces, so refusing left the most irreplaceable files in the repository
    # unprotected and blocked every mirror-backed run on the machines that have
    # them. Parsing them correctly is strictly better than refusing to look.
    curated_present_trees | while read -r t; do find "$t" -printf '%m\0%p\0'; done > "$CURATED_MODES"
    curated_hashes > "$CURATED_HASHES_BEFORE"
    curated_present_trees | while read -r t; do chmod -R a-w "$t"; done
    echo "── Curated-tree guard ─────────────────────────────────────────────────"
    echo "  $(wc -l < "$CURATED_HASHES_BEFORE") hand-authored file(s) locked read-only for this run."
}

curated_unlock_and_verify() {
    local rc=$? mode path drift
    # Restore first, unconditionally, so no exit path can leave the trees locked.
    if [ -s "$CURATED_MODES" ]; then
        # `if` rather than `&&`: under `set -e` a trailing false test would end
        # the trap early and leave the rest of the trees locked, which is the
        # one outcome this function exists to make impossible.
        #
        # Two reads per record, matching the two NUL-delimited fields the lock
        # wrote. `IFS=` keeps a leading or trailing space in a filename, which a
        # bare `read` would strip and then restore the mode of a path that does
        # not exist. Pairing the reads with `&&` means a truncated final record
        # ends the loop rather than restoring a mode onto a half-read path.
        while IFS= read -r -d '' mode && IFS= read -r -d '' path; do
            if [ -e "$path" ]; then
                chmod "$mode" "$path"
            fi
        done < "$CURATED_MODES"
    fi
    if [ -s "$CURATED_HASHES_BEFORE" ]; then
        curated_hashes > "$CURATED_HASHES_AFTER"
        if ! drift="$(diff "$CURATED_HASHES_BEFORE" "$CURATED_HASHES_AFTER")"; then
            echo "" >&2
            echo "FATAL: a pipeline stage changed hand-authored data." >&2
            echo "  These trees are read-only inputs. A correction written into one of" >&2
            echo "  them is the only durable home it has; a stage rewriting one destroys" >&2
            echo "  work no rebuild can reproduce. Lines starting '<' were there before" >&2
            echo "  this run, lines starting '>' are what is there now:" >&2
            echo "$drift" >&2
            rm -f "$CURATED_MODES" "$CURATED_HASHES_BEFORE" "$CURATED_HASHES_AFTER"
            exit 1
        fi
    fi
    rm -f "$CURATED_MODES" "$CURATED_HASHES_BEFORE" "$CURATED_HASHES_AFTER"
    return $rc
}

trap curated_unlock_and_verify EXIT
curated_lock

# =============================================================================
# PREFLIGHT
# =============================================================================
run_alias_registry_preflight() {
    echo ""
    echo "── Alias registry preflight ───────────────────────────────────────────"
    if ! python "${SCRIPT_DIR}/pipeline/qc/check_alias_registry.py" --mode preflight; then
        echo "  ERROR: alias registry preflight failed — see out/qc_alias_registry.csv" >&2
        exit 1
    fi
}

# =============================================================================
# PREFLIGHT (csv_only)
#
# Verifies all CSV artifacts that csv_only mode requires are already present.
# They are committed and edited by hand; nothing regenerates them. csv_only
# validates the committed canonical snapshot through the QC gate, then loads
# the seed files into the DB and runs enrichment phases C–H and V. The workbook
# build is a standalone step and does not run here.
#
# Required files:
#   event_results/canonical_input/   — 5 platform-export CSVs
#   membership/inputs/               — membership normalized CSV
#   seed/                            — clubs + club_members CSVs
# (mvfp_full seed CSVs are built from canonical_input at load time, not required here.)
# =============================================================================
run_preflight_csv_only() {
    echo ""
    echo "── csv_only preflight ─────────────────────────────────────────────────"

    local missing=()

    # Canonical platform export (produced by export_canonical_platform.py)
    for f in events event_disciplines event_results event_result_participants persons; do
        [[ -f "event_results/canonical_input/${f}.csv" ]] \
            || missing+=("event_results/canonical_input/${f}.csv")
    done

    # The mvfp_full seed CSVs are not required here: run_db_load_canonical now
    # builds them from canonical_input via script 07 before loading.

    # Membership roster input: real member data, operator-provided and held
    # locally only (gitignored, like the mirror). Not present on a fresh clone.
    [[ -f "membership/inputs/membership_input_normalized.csv" ]] \
        || missing+=("membership/inputs/membership_input_normalized.csv (operator-provided member roster; gitignored, obtain from operator handoff)")

    # Club seed inputs
    [[ -f "seed/clubs.csv"        ]] || missing+=("seed/clubs.csv")
    [[ -f "seed/club_members.csv" ]] || missing+=("seed/club_members.csv")

    if [[ ${#missing[@]} -gt 0 ]]; then
        echo "  ERROR: csv_only preflight failed — missing required files:" >&2
        for f in "${missing[@]}"; do
            echo "    MISSING: $f" >&2
        done
        echo "" >&2
        echo "  How to get each missing input:" >&2
        echo "    - event_results/canonical_input/*.csv and seed/*.csv are committed" >&2
        echo "      files; restore them from git (git checkout -- <path>)." >&2
        echo "    - membership/inputs/membership_input_normalized.csv is the curated IFPA" >&2
        echo "      membership roster (real member data), curated from the IFPA membership" >&2
        echo "      export. It is gitignored and never committed, and cannot be regenerated" >&2
        echo "      from the mirror or the dump; obtain it from the operator." >&2
        echo "  To build without membership/club enrichment, run ./run_dev.sh --reset." >&2
        exit 1
    fi

    echo "  csv_only preflight passed"
    echo "───────────────────────────────────────────────────────────────────────"
    echo ""
}

# =============================================================================
# CANONICAL BOOTSTRAP + QC GATE (csv_only)
#
# Materialize out/canonical/ from the committed canonical_input snapshot and
# validate it through the QC gate. The copy keeps the QC gate, Phase D (which
# reads out/canonical/events.csv), and the DB load all reading the same bytes
# even when a stale out/canonical/ from an earlier run is present. A QC failure
# aborts the pipeline (set -e). The stage2 mirror-support and workbook checks
# self-skip or warn when their inputs are absent, which is the expected state
# on a csv_only build.
# =============================================================================
run_csv_only_canonical_bootstrap_and_qc() {
    echo ""
    echo "── canonical bootstrap (committed snapshot → out/canonical) ───────────"
    mkdir -p out/canonical
    local f
    for f in events event_disciplines event_results event_result_participants persons; do
        cp "event_results/canonical_input/${f}.csv" "out/canonical/${f}.csv"
    done
    echo "  out/canonical refreshed from event_results/canonical_input"
    echo ""
    echo "── QC GATE ────────────────────────────────────────────────────────────"
    # Blocking: a hard QC failure aborts the build unconditionally (the
    # line-numbered alias-registry artifact is out/qc_alias_registry.csv).
    if ! python pipeline/qc/run_qc.py; then
        echo "ERROR: QC gate failed; aborting the build." >&2
        exit 1
    fi
    echo ""
}

# =============================================================================
# PHASE I — Club-members seed load (initial mirror-derived affiliation snapshot)
#
# Loads seed/club_members.csv into the platform DB. Idempotent (INSERT OR
# IGNORE patterns).
#
# Writes:
#   legacy_club_candidates           (mirror-derived initial; later refreshed
#                                     by Phase G's DELETE+INSERT)
#   legacy_person_club_affiliations  (mirror-derived initial; later refreshed
#                                     by Phase G's DELETE+INSERT)
#
# Must run AFTER the canonical DB load (which loads canonical historical_persons
# that load_club_members_seed needs for name-match attempts) and BEFORE
# Phase H (which FKs club_bootstrap_leaders → clubs.id).
#
# Production-vs-dev distinction:
#   load_clubs_seed.py is INTENTIONALLY EXCLUDED from this production
#   pipeline. The production migration architecture is classifier-driven:
#   Phase D (clubs/scripts/02_build_legacy_club_candidates.py) classifies
#   each mirror club into pre_populate / onboarding_visible / dormant /
#   junk; Phase G loads that classification into the DB; Phase H
#   (06_cutover_pre_populated_clubs.py) is the SOLE creator of live
#   `clubs` rows at cutover, and only for the pre_populate-class
#   candidates. Onboarding_visible / dormant / junk
#   candidates remain in `legacy_club_candidates` (staging) until
#   promoted via the onboarding wizard or admin.
#
#   Bulk-loading every seed/clubs.csv row into `clubs` here would defeat
#   that gating: Phase H's INSERT OR IGNORE would no-op against every
#   pre-existing row and the production DB would carry the non-eligible
#   clubs that shouldn't be live yet.
#
#   The dev workflow (scripts/reset-local-db.sh) continues
#   to call load_clubs_seed.py directly for local-browse convenience.
#   Dev DBs intentionally carry every seeded club; production cutover
#   DBs carry only the pre_populate clubs. The divergence is
#   intentional and documented.
# =============================================================================
run_phase_clubs_seed_load() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE I: CLUB-MEMBERS SEED LOAD                     ║"
    echo "╚══════════════════════════════════════════════════════╝"
    # load_clubs_seed.py is excluded here on purpose — see the header
    # comment above. Phase H's 06_cutover_pre_populated_clubs.py is the
    # sole creator of live `clubs` rows in production.
    python scripts/load_club_members_seed.py --db "${REPO_ROOT}/database/footbag.db"
    echo ""
}

# =============================================================================
# DB LOAD (canonical seed)
# =============================================================================
run_db_load_canonical() {
    echo ""
    echo "── DB load: canonical seed ────────────────────────────────────────────"
    # Seed legacy_members before the canonical load so the FK
    # historical_persons.legacy_member_id -> legacy_members is satisfied with
    # foreign-key enforcement on. Idempotent (INSERT OR IGNORE).
    python scripts/load_legacy_members_seed.py --db "${REPO_ROOT}/database/footbag.db"
    # Build the mvfp_full seed CSVs from the committed canonical_input so this
    # no-mirror path produces them itself rather than depending on a prior run
    # having left them on disk.
    python event_results/scripts/07_build_mvfp_seed_full.py
    python event_results/scripts/08_load_mvfp_seed_full_to_sqlite.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --seed-dir "event_results/seed/mvfp_full"
    # Freestyle records are built by the self-contained freestyle pipeline
    # (freestyle/run_freestyle.sh), which lives outside legacy_data/ so it
    # stays independent of the legacy_data/ freeze. The legacy pipeline no longer builds them.
    echo "───────────────────────────────────────────────────────────────────────"
    echo ""
}

# =============================================================================
# PHASE C — Membership enrichment
# Reads:    membership/inputs/membership_input_normalized.csv
#           event_results/canonical_input/persons.csv
# Produces: membership/out/
# =============================================================================
run_phase_c() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE C: MEMBERSHIP ENRICHMENT                      ║"
    echo "╚══════════════════════════════════════════════════════╝"
    python membership/scripts/01_build_membership_enrichment.py
    echo ""
}

# =============================================================================
# PHASE D — Clubs inference pipeline
# Reads:    seed/clubs.csv, seed/club_members.csv
#           membership/out/, event_results/canonical_input/persons.csv
# Produces: clubs/out/
# =============================================================================
# $1  optional: the member CSV the leader signals read their paid-tier context
#     from. The csv_only build passes the published member CSV; without one, the
#     signals carry no tier context.
run_phase_d() {
    local member_tiers_csv="${1:-}"
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE D: CLUBS PIPELINE                             ║"
    echo "╚══════════════════════════════════════════════════════╝"
    python clubs/scripts/01_build_club_person_universe.py
    python clubs/scripts/02_build_legacy_club_candidates.py
    python clubs/scripts/03_build_legacy_person_club_affiliations.py
    # The candidate builder and the affiliations builder are a fixed-point pair:
    # the candidate builder classifies clubs using affiliation-recency signals,
    # while the affiliations builder matches people from the club roster, which is
    # invariant to classification. Re-run the candidate builder so the
    # final categories reflect this run's affiliations. On a clean tree the first
    # pass bootstrapped with empty affiliations; on a populated tree this refresh
    # replaces the previous run's affiliations with the current run's. The
    # affiliations builder then runs again, because the role it gives a club's
    # listed contacts depends on whether the club ended up public. Only that role
    # can change, and the candidate builder does not read it, so the pair is settled.
    python clubs/scripts/02_build_legacy_club_candidates.py
    python clubs/scripts/03_build_legacy_person_club_affiliations.py
    python clubs/scripts/04_build_club_bootstrap_leaders.py
    if [[ -n "$member_tiers_csv" ]]; then
        python clubs/scripts/04a_compute_bootstrap_leader_signals.py --member-tiers-csv "$member_tiers_csv"
    else
        python clubs/scripts/04a_compute_bootstrap_leader_signals.py
    fi
    python clubs/scripts/05_build_club_only_persons.py
    echo ""
}

# =============================================================================
# PHASE E — Provisional persons
# Reads:    membership/out/membership_only_persons.csv
#           clubs/out/club_only_persons.csv
# Produces: persons/provisional/out/
# =============================================================================
run_phase_e() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE E: PROVISIONAL PERSONS                        ║"
    echo "╚══════════════════════════════════════════════════════╝"
    python persons/provisional/scripts/01_build_provisional_persons_master.py
    python persons/provisional/scripts/02_build_provisional_identity_candidates.py
    python persons/provisional/scripts/03_reconcile_provisional_to_historical.py
    python persons/provisional/scripts/04_promote_provisional_to_historical_candidates.py
    echo ""
}

# =============================================================================
# PHASE F — Persons master
# Reads:    event_results/canonical_input/persons.csv
#           persons/provisional/out/
# Produces: persons/out/persons_master.csv
# =============================================================================
run_phase_f() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE F: PERSONS MASTER                             ║"
    echo "╚══════════════════════════════════════════════════════╝"
    python persons/scripts/05_build_persons_master.py
    # Provisional people exist only from here on, so the QC gate cannot see them:
    # a blocking second run of the same check compares them with the lock.
    python pipeline/qc/check_character_loss_pairs.py --persons-master persons/out/persons_master.csv
    echo ""
}

# =============================================================================
# PHASE G — Enrichment DB load
# Reads:    persons/out/persons_master.csv
#           clubs/out/legacy_club_candidates.csv
#           clubs/out/legacy_person_club_affiliations.csv
# Produces: historical_persons (PROVISIONAL), legacy_club_candidates,
#           legacy_person_club_affiliations rows in footbag.db
# Note:     club_bootstrap_leaders deferred — requires live clubs.id FK
# =============================================================================
run_phase_g() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE G: ENRICHMENT DB LOAD                         ║"
    echo "╚══════════════════════════════════════════════════════╝"
    python event_results/scripts/09_load_enrichment_to_sqlite.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --persons-csv      persons/out/persons_master.csv \
        --candidates-csv   clubs/out/legacy_club_candidates.csv \
        --affiliations-csv clubs/out/legacy_person_club_affiliations.csv
    echo ""
}

# =============================================================================
# PHASE H: Club cutover + bootstrap leaders + event→club linkage
# Step 1: 06_cutover_pre_populated_clubs.py — sets mapped_club_id on the
#         bootstrap-eligible candidates and ensures matching live clubs
#         rows exist (idempotent INSERT OR IGNORE fallback).
# Step 2: 07_load_bootstrap_leaders.py — loads club_bootstrap_leaders from
#         the CSV. Depends on Step 1 (FK club_id → clubs.id via mapped_club_id).
# Step 3: 08_resolve_event_host_clubs.py — resolves events.host_club_id from
#         canonical events.csv host_club text against the live clubs table, or
#         keeps the old record on events.host_legacy_club_candidate_id when
#         the host is not a listed club.
#         Depends on Step 1 (clubs must exist) + the earlier events load
#         (step 08 in event_results/scripts, which inserts host_club_id=NULL).
# Reads:  legacy_club_candidates, seed/clubs.csv, clubs/out/club_bootstrap_leaders.csv,
#         event_results/canonical_input/events.csv, clubs table, events table.
# Writes: clubs (idempotent), legacy_club_candidates.mapped_club_id,
#         club_bootstrap_leaders (DELETE + INSERT), events.host_club_id and
#         events.host_legacy_club_candidate_id (UPDATE).
# =============================================================================
run_phase_h() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE H: CLUB CUTOVER + BOOTSTRAP LEADERS           ║"
    echo "╚══════════════════════════════════════════════════════╝"
    # --apply on every one of these, because each defaults to a dry run. The
    # default is the right way round: these four run against the workstation
    # database that already holds the one-shot member import, so a hand
    # invocation writing by default is the mistake worth making impossible.
    # Opting in is this orchestrator's job and it is done here, once, in the open.
    # Each writes its audit CSV and its rollback SQL to clubs/out/ before it
    # opens a transaction; those two files are what undo a bad club phase
    # without redoing the member load.
    python clubs/scripts/06_cutover_pre_populated_clubs.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --apply \
        --audit-out clubs/out/club_cutover_audit.csv \
        --rollback-out clubs/out/club_cutover_rollback.sql
    python clubs/scripts/07_load_bootstrap_leaders.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --apply \
        --audit-out clubs/out/bootstrap_leaders_audit.csv \
        --rollback-out clubs/out/bootstrap_leaders_rollback.sql
    python clubs/scripts/07a_load_bootstrap_leader_signals.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --apply \
        --audit-out clubs/out/bootstrap_leader_signals_audit.csv \
        --rollback-out clubs/out/bootstrap_leader_signals_rollback.sql
    python clubs/scripts/08_resolve_event_host_clubs.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --apply \
        --audit-out clubs/out/event_host_clubs_audit.csv \
        --rollback-out clubs/out/event_host_clubs_rollback.sql
    echo ""
}

# =============================================================================
# PHASE V — Name variants DB load (HIGH-confidence only)
# Reads:    inputs/name_variants.csv (generated by build step 2b)
# Produces: name_variants rows in footbag.db (source='mirror_mined')
# Note:     Loader enforces HIGH-only; MEDIUM rows go to a deferred
#           artifact for review and are not inserted.
# =============================================================================
run_phase_v() {
    echo ""
    echo "╔══════════════════════════════════════════════════════╗"
    echo "║  PHASE V: NAME VARIANTS DB LOAD                      ║"
    echo "╚══════════════════════════════════════════════════════╝"
    python scripts/load_name_variants_seed.py \
        --db "${REPO_ROOT}/database/footbag.db" \
        --apply
    python scripts/load_given_name_variants_to_sqlite.py \
        --db "${REPO_ROOT}/database/footbag.db"
    echo ""
}

# =============================================================================
# Main
# =============================================================================
run_alias_registry_preflight

case "$MODE" in
    csv_only)
        # Bootstraps out/canonical from the committed snapshot and QC-gates
        # it, loads the committed seed → DB, then
        # runs all enrichment phases (C–F), enrichment DB load (G), club
        # cutover (H), and name_variants DB load (V).
        run_preflight_csv_only
        run_csv_only_canonical_bootstrap_and_qc
        run_db_load_canonical
        run_phase_clubs_seed_load
        run_phase_c
        run_phase_d "${REPO_ROOT}/footbag_private_repo/legacy-publish/legacy_members.csv"
        run_phase_e
        run_phase_f
        run_phase_g
        run_phase_h
        run_phase_v
        echo ""
        echo "╔══════════════════════════════════════════════════════╗"
        echo "║  CSV-ONLY PIPELINE DONE                            ║"
        echo "╚══════════════════════════════════════════════════════╝"
        ;;

esac
