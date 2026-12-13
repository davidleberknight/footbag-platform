#!/usr/bin/env bash
# =============================================================================
# deploy-local-data.sh
#
# Orchestrator for local SQLite database preparation. Wraps
# legacy_data/run_pipeline.sh and scripts/reset-local-db.sh into a single
# entry point with explicit modes, safe defaults, and preflight checks.
#
# Does NOT push anything to AWS. Use scripts/deploy-rebuild.sh for that.
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

usage() {
  cat <<'USAGE'
Usage: bash scripts/deploy-local-data.sh <mode> [--dry-run] [--apply-members] [--final-load] [--cutover-clubs]

Modes (exactly one required):
  --soup-to-nuts  Full rebuild from the legacy mirror. Drops the DB file,
                  reapplies schema, regenerates canonical CSVs from the
                  mirror, and reloads with all enrichment phases (C, D, E,
                  F, G) plus phase NET and V. Wipes modern operator tables
                  (members, votes, ballots, news_items, audit_entries, ...).
                  Delegates to scripts/reset-local-db.sh + legacy_data/
                  run_pipeline.sh full.
                  Requires: the footbag_legacy_mirror repo-root symlink wired.

  --from-csv      Rebuild the local DB from existing canonical CSVs. Drops
                  the DB file and reapplies schema (same modern-operator-
                  table wipe as --soup-to-nuts). Does not require mirror
                  access. Runs all enrichment phases. Delegates to
                  scripts/reset-local-db.sh + legacy_data/run_pipeline.sh
                  csv_only.
                  Requires: legacy_data/event_results/canonical_input/*.csv
                            and legacy_data/event_results/seed/mvfp_full/*.csv
                            present.

  --db-only       Fast platform DB rebuild, equivalent to running
                  scripts/reset-local-db.sh directly. Mirror-free: loads the
                  committed seed CSVs and the staged/committed canonical_input,
                  then freestyle, net, clubs, curator, and tag_stats. Skips the
                  run_pipeline.sh mirror regeneration and the phase C/D/E/F/G
                  enrichment. Delegates to scripts/reset-local-db.sh.
                  Use --from-csv if you need phase C/D/E/F/G populated.

  --all-data      The --from-csv build (no mirror) PLUS the legacy member-data
                  intake from the published member CSV in the private checkout:
                  validate and preview the member load (--load --dry-run). By
                  default no member data is applied; a notice says so and the
                  run still succeeds. With --apply-members the intake instead
                  runs the full load (--load --apply): identity reconciliation,
                  QC gate, rollback snapshot, then the reconciled member rows
                  and historical-person links are written to the local DB.
                  Local maintainer machines only — the writers refuse
                  production/staging targets.
                  Requires: the private checkout, its published member CSV
                            (footbag_private_repo/legacy-publish/legacy_members.csv)
                            and the gitignored membership roster
                            (legacy_data/membership/inputs/membership_input_normalized.csv).

  --soup-to-nuts, --from-csv and --all-data each refuse before touching the
  database when the maintainers' private checkout or one of their inputs is
  missing. Without the checkout, ./run_dev.sh --reset builds a development
  database and bash deploy_to_aws.sh --public-data rebuilds staging from the
  committed inputs alone.

  After the build, --soup-to-nuts and --from-csv check read-only that every
  recorded account ruling in the private checkout still fits the rebuilt data
  (run_legacy_members.sh --check-rulings). A ruling that no longer fits is a
  warning naming it, because the next --all-data deploy refuses on it.

  Run this through ./run_dev.sh or deploy_to_aws.sh, the two entry points; a
  direct invocation is refused.

  --help, -h      Show this message.

Options:
  --dry-run       Print what would be executed without running anything.
  --apply-members Apply the member load for real (only with --all-data).
                  Without it the intake stays a validate + dry-run preview.
                  The AWS deploy path passes this flag on any --all-data deploy
                  (the full migration load) to whichever target it deploys.
  --final-load    The final cutover member load (only with --all-data
                  --apply-members): the intake refuses unless every
                  membership-only person carries a proposed link or a recorded
                  disposition. The AWS deploy path passes it on a production
                  --all-data deploy given --final-member-load.
  --cutover-clubs Cutover club set (only with --all-data): exports CLUBS_SEED=no
                  so the dev-convenience clubs seed is skipped and the cutover
                  pre-populated-clubs step is the sole creator of live clubs
                  rows. --all-data now implies this, because that mode IS the
                  cutover build and its club population is the pre-populate
                  cohort whether or not the flag is typed. The flag remains
                  accepted so existing commands keep working, and it stays
                  meaningful as a statement of intent.

This script orchestrates LOCAL DB preparation only. For AWS staging deploy,
see scripts/deploy-rebuild.sh.
USAGE
}

# A refused command line ends the run with 2, before anything is touched.
usage_die() { cr_error "$*"; exit 2; }

if [[ $# -lt 1 ]]; then
  usage
  usage_die "no mode given"
fi

MODE=""
DRY_RUN="no"
APPLY_MEMBERS="no"
FINAL_LOAD="no"
CUTOVER_CLUBS="no"
for arg in "$@"; do
  case "$arg" in
    --soup-to-nuts|--from-csv|--db-only|--all-data)
      if [[ -n "$MODE" ]]; then
        usage_die "only one mode may be specified (got '$MODE' and '$arg')"
      fi
      MODE="$arg"
      ;;
    --dry-run)
      DRY_RUN="yes"
      ;;
    --apply-members)
      APPLY_MEMBERS="yes"
      ;;
    --final-load)
      FINAL_LOAD="yes"
      ;;
    --cutover-clubs)
      CUTOVER_CLUBS="yes"
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      cr_error "unknown argument '$arg'"
      echo "" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$MODE" ]]; then
  cr_error "no mode specified"
  echo "" >&2
  usage >&2
  exit 2
fi

# The two entry points, ./run_dev.sh and the AWS deploy orchestrator, set this
# marker. It routes people to them rather than guarding anything: each entry
# point adds what a bare run of this script would leave out (the persona seed and
# media for a developer, the deploy's own checks for a host).
if [[ "${FOOTBAG_DATA_BUILD_ENTRY:-}" != "run_dev" && "${FOOTBAG_DATA_BUILD_ENTRY:-}" != "deploy" ]]; then
  cr_error "deploy-local-data.sh is not run directly."
  echo "       Rebuild a local database with ./run_dev.sh (--reset, --from-csv, --soup-to-nuts" >&2
  echo "       or --all-data), or deploy one with bash deploy_to_aws.sh." >&2
  exit 2
fi

# --apply-members writes real member data, which only the --all-data intake
# carries; anywhere else it is almost certainly a mistake, so fail loud.
if [[ "$APPLY_MEMBERS" == "yes" && "$MODE" != "--all-data" ]]; then
  usage_die "--apply-members is only meaningful with --all-data"
fi

# --final-load marks the cutover member load, which is an applied intake; on a
# preview or another mode it would assert nothing, so fail loud.
if [[ "$FINAL_LOAD" == "yes" && ( "$MODE" != "--all-data" || "$APPLY_MEMBERS" != "yes" ) ]]; then
  usage_die "--final-load is only meaningful with --all-data --apply-members"
fi

# --cutover-clubs shapes the cutover build, which is the --all-data path;
# anywhere else it is almost certainly a mistake, so fail loud.
if [[ "$CUTOVER_CLUBS" == "yes" && "$MODE" != "--all-data" ]]; then
  usage_die "--cutover-clubs is only meaningful with --all-data"
fi
if [[ "$CUTOVER_CLUBS" == "yes" || "$MODE" == "--all-data" ]]; then
  # Assigned here rather than inherited, and --all-data implies it rather than
  # waiting to be asked. --all-data is the cutover build, its club population is
  # the pre-populate cohort alone, and that is a property of the build rather
  # than of whether an operator remembered a flag. The recorded production
  # command does not pass --cutover-clubs, and without this line it would ship
  # every seeded club including the junk cohort, whose descriptions the public
  # club page renders.
  #
  # Assigning unconditionally also means an exported CLUBS_SEED cannot reach the
  # loader through this path: the value a caller set is overwritten, never read.
  export CLUBS_SEED=no
  echo "== cutover clubs: CLUBS_SEED=no (dev clubs seed skipped; cutover pre-populated clubs only)"
fi

run_or_print() {
  if [[ "$DRY_RUN" == "yes" ]]; then
    echo "    DRY RUN: would run: $*"
    return 0
  fi
  "$@"
}

# Every data rebuild but the development reset and the public-inputs staging
# rebuild reads the maintainers' private checkout, and a build without it is wrong
# in ways nothing afterwards reports. Checked before the first destructive step,
# so a missing input never costs the database it would have replaced.
#   $@  the inputs this mode reads beyond the checkout, as repo-relative paths
require_private_inputs() {
  local missing=()
  [[ -d "${REPO_ROOT}/footbag_private_repo" ]] || missing+=("footbag_private_repo (the maintainers' private checkout)")
  local p
  for p in "$@"; do
    [[ -s "${REPO_ROOT}/${p}" ]] || missing+=("$p")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    cr_error "${MODE} needs inputs this machine does not have (${missing[*]}). Nothing was changed."
    for m in "${missing[@]}"; do echo "  MISSING: $m" >&2; done
    echo "" >&2
    echo "Without the private checkout:" >&2
    echo "  ./run_dev.sh --reset                       builds a development database" >&2
    echo "  bash deploy_to_aws.sh --public-data        rebuilds staging from the committed inputs" >&2
    exit 1
  fi
}

ROSTER_INPUT="legacy_data/membership/inputs/membership_input_normalized.csv"
PUBLISHED_MEMBERS_INPUT="footbag_private_repo/legacy-publish/legacy_members.csv"

run_soup_to_nuts() {
  echo "== deploy-local-data: --soup-to-nuts"
  require_private_inputs "$ROSTER_INPUT"
  local mirror_dir="${REPO_ROOT}/footbag_legacy_mirror"
  if [[ ! -d "$mirror_dir" ]]; then
    cr_error "mirror not found at ${mirror_dir}"
    echo "       The legacy mirror must be present for --soup-to-nuts." >&2
    echo "       Use --from-csv if you do not have the mirror." >&2
    exit 1
  fi
  echo "    Mirror present: $mirror_dir"
  # Three phases so loader 08's canonical reseed runs on an empty slate: an
  # in-place reseed over a populated DB aborts on net_* foreign keys (and the
  # foreign-owned freestyle_records that no pipeline rebuilds).
  #   1. reset-local-db.sh --slate: drop the DB file, reapply schema, seed
  #      legacy_members (the one FK prerequisite loader 08 needs).
  #   2. run_pipeline.sh full: regenerate canonical_input from the mirror and
  #      load canonical + net + clubs + enrichment (phases C-G/H/V) onto the
  #      slate; loader 08 deletes nothing because the slate is empty.
  #   3. reset-local-db.sh --post-canonical: layer the freestyle pipeline, the
  #      full clubs seed, curator content, and tag_stats, idempotently
  #      re-running the loaders run_pipeline.sh already did (every post loader
  #      is DELETE+INSERT or INSERT OR IGNORE). Modern operator tables
  #      (members, votes, ballots, news_items, audit_entries, ...) wiped by the
  #      schema reapply stay empty; nothing here repopulates them.
  run_or_print bash "${SCRIPT_DIR}/reset-local-db.sh" --slate
  ( cd "${REPO_ROOT}/legacy_data" && run_or_print ./run_pipeline.sh full )
  run_or_print bash "${SCRIPT_DIR}/reset-local-db.sh" --post-canonical
}

run_from_csv() {
  echo "== deploy-local-data: --from-csv"
  require_private_inputs "$ROSTER_INPUT"
  local missing=()
  local ci="${REPO_ROOT}/legacy_data/event_results/canonical_input"

  # Only canonical_input is required here. The mvfp_full seed CSVs are built
  # from it at load time (run_pipeline.sh run_db_load_canonical, via script 07),
  # so they are neither required as inputs nor committed.
  for f in events event_disciplines event_results event_result_participants persons; do
    [[ -f "${ci}/${f}.csv" ]] || missing+=("legacy_data/event_results/canonical_input/${f}.csv")
  done

  if [[ ${#missing[@]} -gt 0 ]]; then
    cr_error "csv_only preflight failed. Missing: ${missing[*]}"
    for m in "${missing[@]}"; do echo "  MISSING: $m" >&2; done
    echo "" >&2
    echo "These CSVs are produced by a prior --soup-to-nuts run or obtained" >&2
    echo "from a collaborator." >&2
    exit 1
  fi

  echo "    Canonical CSVs present"

  # run_pipeline.sh csv_only owns the out/canonical bootstrap from the
  # committed canonical_input snapshot, and QC-gates it before the DB load.

  # Same three-phase order as run_soup_to_nuts so loader 08 reseeds an empty
  # slate. csv_only does not regenerate canonical_input (both passes load the
  # committed snapshot), and it does not run phase NET, so the --post-canonical
  # pass rebuilds the net tables (12/13/14) along with freestyle, the full
  # clubs seed, curator content, and tag_stats.
  run_or_print bash "${SCRIPT_DIR}/reset-local-db.sh" --slate
  ( cd "${REPO_ROOT}/legacy_data" && run_or_print ./run_pipeline.sh csv_only )
  run_or_print bash "${SCRIPT_DIR}/reset-local-db.sh" --post-canonical
}

# A source-data fix can remove the person or proposal a recorded account ruling
# was made about, and only the member load reads the rulings, so without this the
# mismatch surfaces at the next --all-data deploy rather than when the data
# changed. A build that ships no member data is still a good build, so a mismatch
# is a warning here; the member load itself refuses on it.
check_account_rulings() {
  local overrides="footbag_private_repo/private_data/stage_a_overrides"
  if [[ ! -s "${REPO_ROOT}/${PUBLISHED_MEMBERS_INPUT}" || ! -d "${REPO_ROOT}/${overrides}" ]]; then
    cr_unproved "the recorded account rulings fit this build: this machine has no published member CSV or no ${overrides}"
    return 0
  fi
  local runner="${REPO_ROOT}/legacy_data/member_data_scripts/run_legacy_members.sh"
  echo "== account rulings: read-only fit check against this build"
  if [[ "$DRY_RUN" == "yes" ]]; then
    run_or_print bash "$runner" --check-rulings
    return 0
  fi
  local log
  log="$(mktemp)"
  cr_cleanup rm -f "$log"
  if bash "$runner" --check-rulings 2>&1 | tee "$log"; then
    cr_proved "every recorded account ruling fits this build"
  else
    cr_warn "the recorded account rulings no longer all fit this build, and the next --all-data deploy will refuse: $(tail -n 1 "$log")"
  fi
}

run_db_only() {
  echo "== deploy-local-data: --db-only"
  # The skip is what --db-only asks for, so it is listed among what the run did
  # not build rather than as a warning, which would make every such build read
  # as having met a problem.
  cr_unproved "the phase C/D/E/F/G enrichment tables: --db-only does not build them; use --from-csv if you need them populated"
  # reset-local-db.sh is mirror-free as of the deploy-script cleanup; it
  # reads committed seed CSVs (legacy_data/seed/clubs.csv,
  # legacy_data/seed/club_members.csv) instead of re-extracting from mirror.
  # It also runs seed_fh_curator.py internally, so seed_curator() is not
  # re-invoked here.
  run_or_print bash "${SCRIPT_DIR}/reset-local-db.sh"
}

run_all_data() {
  echo "== deploy-local-data: --all-data"
  require_private_inputs "$ROSTER_INPUT" "$PUBLISHED_MEMBERS_INPUT"
  local py="${REPO_ROOT}/legacy_data/footbag_venv/bin/python"
  [[ -x "$py" ]] || py="python3"

  # The legacy chain check, read-only, before the first destructive step: the
  # export, the published member CSV, the audited figures and the account rulings
  # must all come from one delivery, or the member load reads a mix and fails only
  # after rows are written. A deploy also refuses a newer pulled delivery; a local
  # rebuild only warns. Uncommitted private changes are refused for production by
  # the deploy entry point, which names the target, before its confirmation.
  local chain_args=()
  [[ "${FOOTBAG_DATA_BUILD_ENTRY:-}" == "deploy" ]] && chain_args+=(--strict)
  # Figures not re-audited for this export only warn, except on the final
  # cutover load, which ships the export production keeps.
  [[ "$FINAL_LOAD" == "yes" ]] && chain_args+=(--final-load)
  echo "== legacy chain: one delivery throughout"
  # Its output is read, so a warning a local rebuild only prints is listed in
  # the closing report rather than left above the rest of the build.
  if ! cr_run "legacy chain" -- "$py" "${REPO_ROOT}/legacy_data/scripts/check_legacy_chain.py" \
      "${chain_args[@]+"${chain_args[@]}"}"; then
    exit 1
  fi

  # The enrichment build, identical to --from-csv (no mirror). This builds the
  # database (historical_persons included) that the member intake reads.
  run_from_csv

  # The legacy member intake, from the published member CSV. The identity
  # reconciliation (Stage A duplicate-account review, Stage B historical-person
  # link proposals, the QC gate, and the honors backfill over those proposals)
  # runs inside the runner's --load path. Without --apply-members this build
  # only previews the load (--load --dry-run) and writes nothing; with it, the
  # full load (--load --apply) snapshots legacy_members for rollback, loads the
  # reconciled members, and applies the proposed historical-person links. The
  # writers refuse production/staging targets, so a real apply can only land on
  # a local database.
  local runner="${REPO_ROOT}/legacy_data/member_data_scripts/run_legacy_members.sh"
  if [[ "$APPLY_MEMBERS" == "yes" ]]; then
    echo "== member intake: reconcile + apply (writes member data to the local DB)"
    if [[ "$FINAL_LOAD" == "yes" ]]; then
      cr_run "member intake" -- run_or_print bash "$runner" --load --apply --final-load
    else
      cr_run "member intake" -- run_or_print bash "$runner" --load --apply
    fi

    echo ""
    echo "NOTE: member data WAS applied to the local database: the reconciled"
    echo "      legacy_members rows are loaded and the historical-person links"
    echo "      written, with a rollback snapshot under"
    echo "      legacy_data/member_data_scripts/out/."
  else
    echo "== member intake: validate + preview (no write)"
    cr_run "member intake preview" -- run_or_print bash "$runner" --load --dry-run

    echo ""
    echo "NOTE: member data was NOT loaded. This build previews the intake"
    echo "      (validate + dry-run). Re-run with --apply-members to run the"
    echo "      identity reconciliation and apply the member data to the local"
    echo "      DB. The AWS deploy path applies it on any --all-data deploy (the"
    echo "      full migration load) to whichever target it deploys."
  fi

  # Read-only data-review reports over the freshly built DB. Neither writes to
  # the DB and neither judges the data (they always exit zero on findings, and
  # non-zero only when a required input is missing); their markdown worklists
  # feed the human data-review pass. The reports directory is gitignored: the
  # worklists carry real names and must never be committed.
  local mds="${REPO_ROOT}/legacy_data/member_data_scripts"
  echo "== data-review reports (read-only)"
  cr_run "member profile crosscheck" -- run_or_print "$py" "${mds}/crosscheck_member_profile_ids.py"
  cr_run "member honors report" -- run_or_print "$py" "${mds}/report_legacy_member_honors.py"
  echo "    Reports written:"
  echo "      legacy_data/reports/member_id_profile_url_crosscheck.md"
  echo "      legacy_data/reports/legacy_member_honors_resolution.md"
}

case "$MODE" in
  --soup-to-nuts) run_soup_to_nuts; check_account_rulings ;;
  --from-csv)     run_from_csv; check_account_rulings ;;
  --db-only)      run_db_only ;;
  --all-data)     run_all_data ;;
esac
cr_finish
