#!/usr/bin/env bash
# =============================================================================
# deploy-to-aws.sh
#
# AWS staging deploy orchestrator. Composes:
#   scripts/deploy-local-data.sh   local DB rebuild (full pipeline)
#   scripts/deploy-code.sh         code + images only (no DB, no media)
#   scripts/deploy-rebuild.sh      code + images + DB replacement (+ media w/ -m)
#
# Default with no flags = code-only: ship code + docker images, then run the
# post-deploy smoke checks (no test suite runs); the staging DB and S3 media are left untouched. A DB rebuild + staging
# replace is opt-in via --from-csv (committed CSVs), --all-data or
# --public-data, and the media sync to S3 rides with it unless --no-media is
# given (staging only); with -r it is opt-in via -m / --sync-media.
#
# Mirror is NEVER required at deploy time. Committed seed CSVs carry all
# mirror-extracted data forward. Mirror extraction is an upstream
# legacy_data-owner workflow; deploys consume the resulting CSVs via
# `git pull`.
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# One closing report for the run. The leaves it runs are on the same library, so
# their errors and warnings are listed here, or in the report of the entry point
# that started this, rather than in a report of their own.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

usage() {
  cat <<'USAGE'
Usage: bash deploy_to_aws.sh [flags]                       (recommended)
   or (staging only): < ~/AWS/DEV_TESTER_HOST.txt bash scripts/deploy-to-aws.sh [flags]

That file is a dev-and-tester's own named account's staging sudo password. An
administrator, whose alias connects as the shared footbag account, reads
~/AWS/AWS_OPERATOR.txt instead; a run started without the redirect names the one
it needs.

A production deploy runs only through deploy_to_aws.sh, which asks for the typed
confirmation and takes the host password at the terminal. The leaf scripts refuse
a production target when no terminal is attached, so there is no direct form.

Default (no flags): code-only — ship code + images, run the post-deploy smoke
check (not `npm test`, which is the local unit and integration run — see ALWAYS-ON); the
staging DB and S3 media are left untouched. A DB rebuild + staging replace is
opt-in via --from-csv, --all-data or --public-data, and the media sync rides with it: a
rebuild reseeds curated media and mints new storage keys, so the bytes ship too
or the rows point at objects that are not there. Opt out of the coupled sync with
--no-media (staging only); with -r it is opt-in via -m / --sync-media. A deploy that
ships a database is refused, before the host changes, when that database names
media neither in the bucket nor in the upload. A code-only deploy uploads no
media; scripts/upload-curated-media.sh uploads it alone.

MODES (mutually exclusive)
─────────────────────────────────────────────────────────────────────
  (none)                       Default: code-only. Staging DB + S3 media
                               untouched (same as -k). Add --from-csv,
                               --all-data or --public-data to rebuild +
                               replace the DB.
  -r, --reuse-local-db         Don't rebuild local DB; ship current
                               ./database/footbag.db to staging as-is.
  -k, --keep-staging-db        Don't touch staging DB or media at all. Code
                               still ships. (Now equivalent to no flags.)
  --accept-older-release       With -k on production only: ship a release
                               older than the database, lacking a
                               contraction migration it has had, as an
                               emergency rollback does.
  --launch-release             Production code-only only: the launch deploy.
                               Refuses unless HEAD is the commit of the last
                               tag the cutover log certifies, and pass 3's
                               record still proves it. Other code deploys,
                               fixes after go-live included, omit it.

DATA SOURCE (opt-in DB rebuild; mutually exclusive)
─────────────────────────────────────────────────────────────────────
  --from-csv                   Full clean rebuild of local DB from
                               committed canonical CSVs (drops the DB
                               file, reapplies schema, runs all
                               enrichment phases), then replaces the
                               staging DB. No mirror access. Opt-in: a
                               bare deploy is code-only. Seeds the persona
                               catalog by default on staging; opt out with
                               --no-personas.
  --all-data                   The --from-csv build PLUS the legacy member-data
                               intake, applied into the local build and shipped to
                               the target (the full migration load). Against
                               production this is the go-live cutover and runs only
                               under the typed DB-replace confirmation.
                               Requires the gitignored membership roster AND
                               either the footbag.org dump or a prior
                               intermediate CSV.
  --final-member-load          Production --all-data only. Marks this as the final
                               cutover member load: the intake refuses unless every
                               membership-only person carries a proposed link or a
                               recorded disposition. Production rebuilds before
                               cutover omit it.
  --public-data               Staging only. Rebuild the local DB from the
                               committed public inputs alone (the
                               deploy-local-data.sh --db-only build), then
                               replace the staging DB with it. Needs no
                               private checkout, roster or dump, so it is the
                               rebuild a dev-and-tester runs to land a schema
                               change. What it does NOT carry: the real legacy
                               members, the roster-based enrichment, the
                               account rulings and board flags, and every
                               other member row staging held. Those stay gone
                               until a maintainer's next --all-data rebuild.
                               Seeds personas and syncs media like any rebuild.
  --no-media, --no-personas    Staging only. Opt out of the media sync (+ S3
                               clean wipe) or the persona seed that a
                               rebuild turns on; -W keeps the S3 sync
                               additive.

MODIFIERS
─────────────────────────────────────────────────────────────────────
  -y, --yes                    Accepted and ignored. The per-axis prompts this
                               once answered are gone; the mode flags decide
                               directly. The one remaining destructive
                               confirmation, replacing the production database,
                               is deliberately NOT covered by it.
  -m, --sync-media             Opt in to the S3 media cycle: rebuild curated
                               media from /curated/ and sync it to the bucket.
                               A rebuild does this already; pass it with -r
                               when curated binaries changed. Refused on a
                               code-only deploy, which uploads no media.
  -W, --no-s3-wipe             When media sync runs (-m), skip --delete flag;
                               still sync new bytes additively.
  --seed-test-personas         After the deploy completes, run the persona
                               catalog seed inside the web container. The
                               catalog is code (canonicalPersonas.ts), so this
                               carries a signal only (no JSON payload). The seed
                               makes the target COMPLETE against the catalog,
                               not CURRENT: it adds personas the database is
                               missing and skips every slug it already has, so a
                               persona whose spec changed since that database was
                               seeded keeps its old rows. Deploy a rebuild mode
                               to get a current catalog, or refresh the personas
                               on the host (personaRefreshCli.js --apply). The
                               seed step names any persona it could not seed and
                               fails the deploy. Allowlisted to
                               --target staging only.
  --refresh-test-personas      ON BY DEFAULT for a code-only staging deploy;
                               this flag only states it explicitly. After the
                               deploy completes, rebuilds every persona on the
                               target from its current spec, inside the web
                               container. This is what makes staging CURRENT
                               after a code deploy that changed persona specs;
                               the seed alone cannot, because it skips every slug
                               already present. DESTRUCTIVE: it deletes
                               persona-owned rows, so anything a tester built
                               while acting as a persona is lost, and tier or
                               Active Player grants a persona made to other
                               members are reverted. A database holding no
                               personas is left alone (use --seed-test-personas
                               to introduce them). Skipped automatically for a DB
                               rebuild or -r (both ship a database whose catalog
                               is already current), alongside
                               --seed-test-personas, and for any target but
                               staging. Named explicitly, those same
                               conditions are errors rather than skips.
  --no-refresh-personas        Opt out of the default persona refresh, keeping
                               whatever persona state the target already holds.
  --target staging|production  The environment to deploy to (default: staging).
                               Read by deploy_to_aws.sh; a DEPLOY_TARGET already
                               set in the shell is refused.
  --despite-low-cpu            Deploy to a host whose CPU allowance is nearly
                               spent, which is refused otherwise because the
                               site may not start again. For a site already
                               down. Read by deploy_to_aws.sh.
  -n, --dry-run                Print planned actions; run nothing.
  -h, --help                  Show this message.

Combinations work: `-rmW` = reuse local DB, sync media, additive (no S3 wipe).

ALWAYS-ON
─────────────────────────────────────────────────────────────────────
Code + docker images ship every deploy. The post-deploy smoke check runs every
deploy, against the environment just deployed. A production deploy first checks
the release rules (scripts/verify-production-release.sh previews them): it is
refused unless the tree is clean, HEAD is on the canonical main, and CI's
aggregate check succeeded on every run for that commit, and it is refused on a
SKIP_SMOKE, schema-drift or lock-holder override or a test seam. An earlier
commit of main, a rollback, is allowed with a warning. Staging plays no part in a
production deploy. No deploy runs the test suite: CI's green tick is the proof
for production, and the local ./run_all_tests.sh run is the gate before a
staging deploy. The curator seed step (seed_fh_curator.py against
/curated/**/*.meta.json sidecars) runs unconditionally before any DB ships to
staging.

ENV OVERRIDES
─────────────────────────────────────────────────────────────────────
  SKIP_SMOKE=yes                   Skip post-deploy smoke check (staging only;
                                   production refuses it).
  CURATOR_SEED=no                  Skip the curator seed step (rare; used
                                   when sidecars are known broken and the
                                   operator wants the existing DB curator
                                   rows preserved).

EXAMPLES
─────────────────────────────────────────────────────────────────────
  Routine code update (the default; DB + S3 untouched):
      bash deploy_to_aws.sh

  Full deploy from committed CSVs (rebuild + replace staging DB):
      bash deploy_to_aws.sh --from-csv

  Push the current local DB to staging without rebuilding:
      bash deploy_to_aws.sh -r

  Dry run:
      bash deploy_to_aws.sh -n
USAGE
}

# -----------------------------------------------------------------------------
# Parse flags. Single-letter shorts can be combined: -ry, -ryW, etc.
# -----------------------------------------------------------------------------
MODE=""              # "" = default, "reuse" = -r, "keep" = -k
YES_TO_ALL="no"
NO_S3_WIPE_FLAG="no"
SYNC_MEDIA_FLAG="no" # -m / --sync-media: opt in to the S3 media cycle
NO_MEDIA_FLAG="no"       # --no-media: opt OUT of a rebuild's media sync
NO_PERSONAS_FLAG="no"    # --no-personas: opt OUT of a rebuild's persona seed
ACCEPT_OLDER_RELEASE="no" # --accept-older-release: a code deploy older than production's database
DRY_RUN="no"
FROM_CSV="no"        # explicit alias for default rebuild source
ALL_DATA="no"        # --from-csv build + member intake applied and shipped (full migration load)
PUBLIC_DATA="no"     # --db-only build from committed public inputs; staging only, no private checkout
FINAL_MEMBER_LOAD="no"  # production --all-data only: the final cutover member load
LAUNCH_RELEASE="no"     # production code-only only: the launch deploy, which ships the last certified tag
# --seed-test-personas: after the deploy completes, seed the canonical persona
#   catalog inside the staging web container. Staging only: production never
#   carries test personas, so the flag is refused for a production target.
#   Signal only, no JSON payload, because the catalog is code.
SEED_TEST_PERSONAS="no"

# --refresh-test-personas: after a code-only staging deploy, rebuild every
#   persona from its current spec. This is the only way a database that already
#   holds personas picks up a spec edited since it was seeded. On by default,
#   because the failure it prevents is silent: a stale persona reads as a broken
#   feature, and a tester has no way to tell that from a real defect. The cost is
#   bounded by what a refresh deletes, which is persona-owned test scaffolding
#   only. Opt out with --no-refresh-personas. Destructive and staging-only;
#   production refuses it. Signal only, no payload.
REFRESH_TEST_PERSONAS="yes"
REFRESH_ASKED_EXPLICITLY="no"   # distinguishes an operator request from the default
NO_REFRESH_FLAG="no"            # --no-refresh-personas: opt OUT of the default refresh

# Expand combined short flags (e.g. -ryW → -r -y -W) so the case below can
# handle each independently. Duplicated by design in deploy_to_aws.sh: each
# deploy entry point stays standalone with no sourced dependencies.
EXPANDED_ARGS=()
for arg in "$@"; do
  if [[ "$arg" =~ ^-[a-zA-Z]{2,}$ && "$arg" != --* ]]; then
    for ((i = 1; i < ${#arg}; i++)); do
      EXPANDED_ARGS+=("-${arg:$i:1}")
    done
  else
    EXPANDED_ARGS+=("$arg")
  fi
done

set_mode() {
  if [[ -n "$MODE" ]]; then
    cr_error "$1 conflicts with prior mode flag"
    exit 2
  fi
  MODE="$2"
}

for arg in "${EXPANDED_ARGS[@]+"${EXPANDED_ARGS[@]}"}"; do
  case "$arg" in
    -h|--help)             usage; exit 0 ;;
    -r|--reuse-local-db)   set_mode "$arg" "reuse" ;;
    -k|--keep-staging-db)  set_mode "$arg" "keep"  ;;
    -y|--yes)              YES_TO_ALL="yes" ;;
    -W|--no-s3-wipe)       NO_S3_WIPE_FLAG="yes" ;;
    -m|--sync-media)       SYNC_MEDIA_FLAG="yes" ;;
    -n|--dry-run)          DRY_RUN="yes" ;;
    --from-csv)            FROM_CSV="yes" ;;
    --all-data)            ALL_DATA="yes" ;;
    --public-data)         PUBLIC_DATA="yes" ;;
    --final-member-load)   FINAL_MEMBER_LOAD="yes" ;;
    --launch-release)      LAUNCH_RELEASE="yes" ;;
    --seed-test-personas) SEED_TEST_PERSONAS="yes" ;;
    --refresh-test-personas) REFRESH_TEST_PERSONAS="yes"; REFRESH_ASKED_EXPLICITLY="yes" ;;
    --no-refresh-personas) NO_REFRESH_FLAG="yes" ;;
    --no-media)            NO_MEDIA_FLAG="yes" ;;
    --no-personas)         NO_PERSONAS_FLAG="yes" ;;
    --accept-older-release) ACCEPT_OLDER_RELEASE="yes" ;;
    *)
      cr_error "unknown flag '$arg'"
      echo "" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# --from-csv / --all-data / --public-data are valid only with the default rebuild mode.
_rebuild_modes=0
[[ "$FROM_CSV" == "yes" ]]     && _rebuild_modes=$((_rebuild_modes + 1))
[[ "$ALL_DATA" == "yes" ]]     && _rebuild_modes=$((_rebuild_modes + 1))
[[ "$PUBLIC_DATA" == "yes" ]]  && _rebuild_modes=$((_rebuild_modes + 1))
if (( _rebuild_modes > 1 )); then
  cr_error "--from-csv, --all-data, and --public-data are mutually exclusive."
  exit 2
fi
# Any database rebuild, whichever source it builds from.
ANY_REBUILD="no"
(( _rebuild_modes == 1 )) && ANY_REBUILD="yes"
if [[ "$ANY_REBUILD" == "yes" ]]; then
  if [[ "$MODE" == "reuse" ]]; then
    cr_error "--from-csv / --all-data / --public-data conflict with -r/--reuse-local-db (cannot rebuild and reuse simultaneously)."
    exit 2
  fi
  if [[ "$MODE" == "keep" ]]; then
    cr_error "--from-csv / --all-data / --public-data conflict with -k/--keep-staging-db (rebuild has no effect when staging DB is untouched). Use ./run_dev.sh --all-data to rebuild locally without deploying."
    exit 2
  fi
fi

# A database built from public inputs alone is a staging artifact. Production is
# built once, from everything, at the cutover; a public-only build there would
# replace the real members with placeholders.
if [[ "$PUBLIC_DATA" == "yes" &&"${DEPLOY_TARGET:-footbag-staging}" != "footbag-staging" ]]; then
  cr_error "--public-data is staging only. Production's database is built from the full"
  echo "       sources, never from the public inputs alone." >&2
  exit 2
fi

# The final member load is the production cutover load, so the flag that marks it
# means nothing on staging or on any other mode; a mistyped command fails loud
# rather than reading as a cutover that asserted something.
if [[ "$FINAL_MEMBER_LOAD" == "yes" ]] && \
   [[ "${DEPLOY_TARGET:-footbag-staging}" != "footbag-production" || "$ALL_DATA" != "yes" ]]; then
  cr_error "--final-member-load is only meaningful on a production --all-data deploy."
  exit 2
fi

# The launch deploy is the code-only deploy that opens the site, so the flag
# that marks it means nothing on staging, on a rebuild or on a reused database.
if [[ "$LAUNCH_RELEASE" == "yes" ]] && \
   [[ "${DEPLOY_TARGET:-footbag-staging}" != "footbag-production" || "$ANY_REBUILD" == "yes" || "$MODE" == "reuse" ]]; then
  cr_error "--launch-release is only meaningful on a production code-only deploy."
  exit 2
fi

# The final load ships what the last readiness pass (pass 3) certified, plus
# whatever changed since and was proved the way the change needs: every change
# is proved by re-running exactly the certified steps it made stale. So the load
# goes ahead only when pass 3's record still proves this tree, as the sitting
# judges it from the cutover log: every step's last row ok and current for what
# it runs and reads, and every change since the certified tag read by some step
# or by this load (whose data-quality checks prove its own inputs). A tag counts
# as certified only once the release-candidate check passed on its commit and
# the log records it, so a tag named by hand with no check behind it moves
# nothing. A tag, a log or a tree that cannot be read proves nothing, so it
# refuses too.
if [[ "$FINAL_MEMBER_LOAD" == "yes" ]]; then
  # Test seam (CI only): the tree whose tags, log and changes are read.
  rc_root="${DEPLOY_TO_AWS_RC_ROOT:-$REPO_ROOT}"
  [[ -n "${DEPLOY_TO_AWS_RC_ROOT:-}" ]] \
    && echo "SYNTHETIC: DEPLOY_TO_AWS_RC_ROOT='${rc_root}' -- this run proves nothing about the release." >&2
  # shellcheck source=lib/release-candidate.sh
  source "${SCRIPT_DIR}/lib/release-candidate.sh"
  rc_tag="$(rc_certified_tag "$rc_root" "${rc_root}/footbag_private_repo/cutover/CUTOVER_LOG.md" --merged)" \
    || cr_die "no certified release could be found: the cutover log must name a tag of this history beside its full SHA, and record the release-candidate check (p3-1) ok at that SHA. Nothing was built or deployed."
  rc_env=()
  [[ -n "${DEPLOY_TO_AWS_RC_ROOT:-}" ]] && rc_env=("SITTING_ROOT=${rc_root}")
  cr_run "pass 3 still proves this tree" -- env "${rc_env[@]}" bash "${SCRIPT_DIR}/production-readiness-sitting.sh" \
      --target production --pass 3 --lapsed-since "refs/tags/${rc_tag}" \
    || cr_die "pass 3's record does not prove this tree: re-run each step listed above, or the pass, on this code. Nothing was built or deployed."
  cr_proved "pass 3's record proves this tree: every step current, every change since ${rc_tag} proved"
fi

# The launch ships the last certified release and nothing else: HEAD must be the
# commit of the last tag the cutover log certifies, wherever HEAD sits against
# it, so an older tag left checked out after a newer fix was certified is
# refused. Pass 3's record must still prove it, as for the final load, so a fix
# landed between the final load and the launch has re-run its stale steps.
# Every other production code deploy, a fix after go-live included, takes no
# flag and needs no tag.
if [[ "$LAUNCH_RELEASE" == "yes" ]]; then
  # Test seam (CI only): the tree whose tags, log and changes are read.
  rc_root="${DEPLOY_TO_AWS_RC_ROOT:-$REPO_ROOT}"
  [[ -n "${DEPLOY_TO_AWS_RC_ROOT:-}" ]] \
    && echo "SYNTHETIC: DEPLOY_TO_AWS_RC_ROOT='${rc_root}' -- this run proves nothing about the release." >&2
  # shellcheck source=lib/release-candidate.sh
  source "${SCRIPT_DIR}/lib/release-candidate.sh"
  rc_launch_release "$rc_root" "${rc_root}/footbag_private_repo/cutover/CUTOVER_LOG.md" \
    || cr_die "this is not the release the launch ships: ${RC_LAUNCH_REFUSAL}. Nothing was built or deployed."
  rc_env=()
  [[ -n "${DEPLOY_TO_AWS_RC_ROOT:-}" ]] && rc_env=("SITTING_ROOT=${rc_root}")
  cr_run "pass 3 still proves the launch release" -- env "${rc_env[@]}" bash "${SCRIPT_DIR}/production-readiness-sitting.sh" \
      --target production --pass 3 --lapsed-since "refs/tags/${RC_LAUNCH_TAG}" \
    || cr_die "pass 3's record does not prove the launch release: re-run each step listed above on this code. Nothing was built or deployed."
  cr_proved "this is the launch release: HEAD is ${RC_LAUNCH_TAG}, the last certified tag, and pass 3's record proves it"
fi

# Production has exactly two modes: code-only, and code with a database built in
# this run by --all-data, which is all the data except the test personas, from
# committed inputs. Staging may use any mode. Refused here as well as in
# deploy_to_aws.sh, so a direct invocation of this orchestrator cannot reach one.
if [[ "${DEPLOY_TARGET:-footbag-staging}" == "footbag-production" ]]; then
  if [[ "$FROM_CSV" == "yes" ]]; then
    cr_error "--from-csv alone is not a production mode: production's database is all the"
    echo "       data, member intake included. Use --all-data." >&2
    exit 2
  fi
  if [[ "$MODE" == "reuse" ]]; then
    cr_error "-r/--reuse-local-db is not a production mode: production never ships an existing"
    echo "       local database, which may carry test personas or development settings. Its" >&2
    echo "       database is built in the run, by --all-data." >&2
    exit 2
  fi
  if [[ "$SEED_TEST_PERSONAS" == "yes" || "$REFRESH_ASKED_EXPLICITLY" == "yes" ]]; then
    cr_error "the test personas never reach production. Remove --seed-test-personas and"
    echo "       --refresh-test-personas." >&2
    exit 2
  fi
  if [[ "$NO_MEDIA_FLAG" == "yes" ]]; then
    cr_error "--no-media is not available on production: a database ships with the media it"
    echo "       names. The upload only adds files and deletes nothing." >&2
    exit 2
  fi
  # The typed confirmation lives in the wrapper alone, so a real production run
  # of this file is refused unless the wrapper started it. The parent is read
  # from the process table, which no exported variable can stand in for. A dry
  # run changes nothing and is allowed.
  if [[ "$DRY_RUN" != "yes" ]] \
     && [[ "$(ps -o args= -p "$PPID" 2>/dev/null)" != *deploy_to_aws.sh* ]]; then
    cr_error "a production deploy runs only through deploy_to_aws.sh, which asks for the typed confirmation."
    echo "       Run: bash deploy_to_aws.sh --target production <flags>" >&2
    exit 1
  fi
fi

# Opt-out / opt-in conflicts.
if [[ "$SYNC_MEDIA_FLAG" == "yes" && "$NO_MEDIA_FLAG" == "yes" ]]; then
  cr_error "-m/--sync-media and --no-media are contradictory."
  exit 2
fi
if [[ "$SEED_TEST_PERSONAS" == "yes" && "$NO_PERSONAS_FLAG" == "yes" ]]; then
  cr_error "--seed-test-personas and --no-personas are contradictory."
  exit 2
fi
if [[ "$REFRESH_ASKED_EXPLICITLY" == "yes" && "$NO_REFRESH_FLAG" == "yes" ]]; then
  cr_error "--refresh-test-personas and --no-refresh-personas are contradictory."
  exit 2
fi

# The refresh is on by default, so every condition that makes it inapplicable
# resolves the same two ways: an operator who asked for it by name gets an
# error, because a request must never be silently dropped; the default steps
# aside with a note, because a default must never fail a deploy. Each condition
# is a reason the refresh would do nothing useful or something unwanted.
refresh_off() {  # $1 = reason shown either way
  if [[ "$REFRESH_ASKED_EXPLICITLY" == "yes" ]]; then
    cr_error "--refresh-test-personas $1"
    exit 2
  fi
  if [[ "$REFRESH_TEST_PERSONAS" == "yes" ]]; then
    echo "NOTE: persona refresh skipped: $1" >&2
  fi
  REFRESH_TEST_PERSONAS="no"
}

if [[ "$NO_REFRESH_FLAG" == "yes" ]]; then
  REFRESH_TEST_PERSONAS="no"
fi
if [[ "$NO_PERSONAS_FLAG" == "yes" ]]; then
  refresh_off "conflicts with --no-personas."
fi
# The seed is the gentler operation on the same rows. An operator who named it
# gets what they named.
if [[ "$SEED_TEST_PERSONAS" == "yes" ]]; then
  refresh_off "would rebuild the personas the requested seed only adds to."
fi
# A DB rebuild ships a freshly built database whose persona seed is current by
# construction, so a refresh on top would tear down and rebuild what was just
# built. Reusing the local DB replaces the target's database wholesale for the
# same reason. Excluding both keeps the flag meaning one thing: make the
# personas on the target's EXISTING database match the code just deployed.
if [[ "$ANY_REBUILD" == "yes" ]]; then
  refresh_off "is for code-only deploys; a DB rebuild already ships a current persona catalog."
fi
if [[ "$MODE" == "reuse" ]]; then
  refresh_off "is for code-only deploys; -r/--reuse-local-db replaces the target's database with the local one."
fi
# The staging allowlist. The wrapper refuses a non-staging target when the flag
# is named, but it scans literal flags and cannot see the default, so the
# default is re-checked here — the same defense-in-depth the seed's implicit
# enable already carries.
if [[ "${DEPLOY_TARGET:-footbag-staging}" != "footbag-staging" ]]; then
  refresh_off "is allowlisted to --target staging only."
fi
# The --no-* opt-outs only make sense in the mode that turns the axis on by
# default. --no-media rides any database rebuild, since the media sync follows
# the rebuild that reseeds curated media; --no-personas rides any database
# rebuild too (each seeds personas by default on staging). A stray --no-*
# anywhere else is almost certainly an operator mistake: fail loud.
if [[ "$NO_MEDIA_FLAG" == "yes" && "$ANY_REBUILD" != "yes" ]]; then
  cr_error "--no-media is only meaningful with --from-csv, --all-data, or --public-data (the media sync is off by default otherwise)."
  exit 2
fi
if [[ "$NO_PERSONAS_FLAG" == "yes" && "$ANY_REBUILD" != "yes" ]]; then
  cr_error "--no-personas is only meaningful with --from-csv, --all-data, or --public-data (personas are off by default otherwise)."
  exit 2
fi

# Personas ride along with any staging DB rebuild
# so a freshly rebuilt staging DB is never left without the test catalog. Opt out
# with --no-personas. Staging-only: auto-enable ONLY on staging,
# re-enforcing the wrapper's allowlist (which scans literal --seed-* flags and
# cannot see this implicit enable). The seed runner is idempotent.
if [[ "$ANY_REBUILD" == "yes" ]]; then
  if [[ "${DEPLOY_TARGET:-footbag-staging}" == "footbag-staging" ]]; then
    [[ "$NO_PERSONAS_FLAG" == "yes" ]] || SEED_TEST_PERSONAS="yes"
  else
    echo "NOTE: DB rebuild against non-staging target; persona seed skipped (staging-only)." >&2
  fi
fi

# Operator credential file must be on stdin (deploy_to_aws.sh wrapper supplies
# it). Reject interactive stdin so we never hang waiting for a password.
if [[ -t 0 ]]; then
  cr_error "must receive sudo password on stdin."
  echo "       Run via: bash deploy_to_aws.sh ..." >&2
  echo "" >&2
  usage >&2
  exit 1
fi

# -----------------------------------------------------------------------------
# There is no per-axis prompt here: the mode flags decide each axis directly,
# so nothing asks.
#
# The destructive confirmation is read before this file runs at all: the root
# entry point stops every production deploy, whatever its mode, and requires a
# word typed at the terminal, refusing outright when no terminal is attached.
# It is deliberately not answerable by a flag or by an environment variable,
# and this file is not the home of that guard.
# -----------------------------------------------------------------------------

# -----------------------------------------------------------------------------
# Resolve the three destructive choices: REBUILD_LOCAL, REPLACE_STAGING, WIPE.
# Bare deploy (no mode flag and no rebuild flag) is code-only: the DB is left
# untouched. A DB rebuild + staging replace is opt-in via --from-csv,
# --all-data or --public-data. -r/-k pre-answer their own way. None of these prompt; the
# WIPE (media) choice below is non-interactive too, using its clean-sync default.
# -----------------------------------------------------------------------------
case "$MODE" in
  reuse)  REBUILD_LOCAL="no";  REPLACE_STAGING="yes"; ;;
  keep)   REBUILD_LOCAL="no";  REPLACE_STAGING="no";  ;;
  "")
    if [[ "$ANY_REBUILD" == "yes" ]]; then
      REBUILD_LOCAL="yes"; REPLACE_STAGING="yes"
    else
      REBUILD_LOCAL="no";  REPLACE_STAGING="no"
    fi
    ;;
esac

# A release older than the database matters only where a code deploy meets a
# database that outlives it: production, code only.
if [[ "$ACCEPT_OLDER_RELEASE" == "yes" && ( "$REPLACE_STAGING" != "no" || "${DEPLOY_TARGET:-footbag-staging}" != "footbag-production" ) ]]; then
  cr_error "--accept-older-release applies only to a production code deploy (--target production, code only)."
  exit 1
fi

# The media sync follows the database rebuild, because they are two halves of one
# artifact. The rebuild runs the curator seeder, which mints content-addressed
# storage keys from the source bytes and writes rows referencing them; shipping
# that database without shipping the bytes installs rows pointing at objects that
# were never uploaded, and every affected image, poster and video 404s from the
# moment the deploy finishes. The rebuild leaf refuses that before it changes the
# host, and the coupling here keeps an ordinary rebuild from meeting the refusal.
# --no-media still opts out on staging, where the bytes are already in place.
if [[ "$REBUILD_LOCAL" == "yes" && "$REPLACE_STAGING" == "yes" && "$NO_MEDIA_FLAG" != "yes" ]]; then
  SYNC_MEDIA_FLAG="yes"
fi

# A code-only deploy uploads nothing, so a media request on one is refused rather
# than dropped: its success would read as the media having arrived.
if [[ "$SYNC_MEDIA_FLAG" == "yes" && "$REPLACE_STAGING" != "yes" ]]; then
  cr_error "-m/--sync-media uploads nothing on a code-only deploy; it needs a mode that ships a database."
  echo "       To upload media alone: bash scripts/upload-curated-media.sh --target <environment>" >&2
  exit 2
fi

# Clean-sync defaults: Y if a DB rebuild is happening (removes S3 objects that
# have no local counterpart). N otherwise (additive sync only).
WIPE_DEFAULT="N"
if [[ "$REBUILD_LOCAL" == "yes" && "$REPLACE_STAGING" == "yes" ]]; then
  WIPE_DEFAULT="Y"
fi

# No media sync (-m not passed) → nothing to wipe.
if [[ "$SYNC_MEDIA_FLAG" != "yes" ]]; then
  WIPE_S3="no"
# -W / --no-s3-wipe pre-answers wipe=N without prompting.
elif [[ "$NO_S3_WIPE_FLAG" == "yes" ]]; then
  WIPE_S3="no"
else
  # Non-interactive: use the clean-sync default (Y when a DB rebuild replaces
  # staging, N otherwise). No prompt; -W / --no-s3-wipe above opts out.
  [[ "$WIPE_DEFAULT" == "Y" ]] && WIPE_S3="yes" || WIPE_S3="no"
fi

# -----------------------------------------------------------------------------
# Plan summary (always shown; doubles as dry-run output).
# -----------------------------------------------------------------------------
echo ""
echo "== Deploy plan"
echo "    target:           ${DEPLOY_TARGET:-footbag-staging}"
echo "    mode:             ${MODE:-default}"
echo "    rebuild local DB: ${REBUILD_LOCAL}"
echo "    replace staging:  ${REPLACE_STAGING}"
echo "    sync media:       ${SYNC_MEDIA_FLAG}"
echo "    clean S3 sync:    ${WIPE_S3}"
echo "    seed personas:    ${SEED_TEST_PERSONAS}"
echo "    refresh personas: ${REFRESH_TEST_PERSONAS}"
echo "    dry run:          ${DRY_RUN}"
echo ""

# What a --public-data database lacks, said before the run and again as the last
# thing it prints. The build succeeds and the site works, so nothing else would
# tell the next person on staging why every real member has gone.
public_data_warning() {  # $1 = "will" before the run, "now" after it
  local lead="This deploy will replace"
  [[ "$1" == "now" ]] && lead="Staging now runs"
  {
    echo ""
    echo "=================================================================="
    echo "  WARNING: PUBLIC-INPUTS DATABASE (--public-data)"
    echo "=================================================================="
    if [[ "$1" == "now" ]]; then
      echo "  ${lead} a database built from the committed public inputs only."
    else
      echo "  ${lead} the staging database with one built from the"
      echo "  committed public inputs only."
    fi
    echo "  It is MISSING everything the maintainers' private checkout supplies:"
    echo "    - the real legacy members and their claims (placeholders only)"
    echo "    - the roster-based membership enrichment and club inference"
    echo "    - the recorded account rulings and the board flags"
    echo "    - every other member row staging held before this deploy"
    echo "  Only a maintainer's full rebuild (--all-data) restores them."
    echo "=================================================================="
    echo ""
  } >&2
}
if [[ "$PUBLIC_DATA" == "yes" ]]; then
  public_data_warning will
fi

# -----------------------------------------------------------------------------
# Helpers preserved from prior orchestrator.
# -----------------------------------------------------------------------------
run_step() {
  if [[ "$DRY_RUN" == "yes" ]]; then
    echo "    DRY RUN: would run: $*"
    return 0
  fi
  # Local DB-prep steps must not consume the password from this orchestrator's
  # stdin; redirect from /dev/null so the password remains for exec_step.
  "$@" </dev/null
}

exec_step() {
  if [[ "$DRY_RUN" == "yes" ]]; then
    echo "    DRY RUN: would run: $*"
    if [[ -n "${SKIP_DB_REBUILD:-}" ]]; then
      echo "             with SKIP_DB_REBUILD=$SKIP_DB_REBUILD"
    fi
    if [[ -n "${SYNC_MEDIA:-}" ]]; then
      echo "             with SYNC_MEDIA=$SYNC_MEDIA"
    fi
    if [[ -n "${KEEP_MEDIA:-}" ]]; then
      echo "             with KEEP_MEDIA=$KEEP_MEDIA"
    fi
    cr_unproved "anything about the target: a dry run deploys nothing"
    cr_finish
  fi
  # Inherit this orchestrator's stdin (the password line) and pass it through
  # to the leaf, which forwards via ssh to remote sudo -S. The password
  # remains in unnamed kernel pipes only; never lands in argv or a shell var.
  # The leaf is on the report library too, so its problems are listed in this
  # run's closing report.
  local rc=0
  "$@" || rc=$?
  if (( rc != 0 )); then
    exit "$rc"
  fi
  if [[ "$PUBLIC_DATA" == "yes" ]]; then
    public_data_warning now
    # Also listed in the closing report, which is what the operator reads last:
    # the build succeeds and the site works, so nothing else would say why every
    # real member has gone from staging.
    cr_warn "staging now runs a database built from the committed public inputs only; the real legacy members, the roster enrichment, the account rulings and the board flags stay gone until a maintainer's --all-data rebuild"
  fi
  cr_finish
}

check_canonical_freshness() {
  local ci_dir="${REPO_ROOT}/legacy_data/event_results/canonical_input"
  [[ -d "$ci_dir" ]] || return 0

  # The pipeline inputs and code the canonical CSVs are generated from. A change
  # to any of them that the CSVs were not regenerated after is what this warns of.
  # It is judged from git, not from file times: a checkout, a stash or a branch
  # switch rewrites the times of files whose content did not change, which made
  # a time comparison warn on a tree that was in step.
  local inputs=(
    legacy_data/pipeline
    legacy_data/overrides
    legacy_data/inputs/curated
    legacy_data/inputs/identity_lock
    legacy_data/inputs/canonical_discipline_fixes.csv
  )
  local ci_rel="legacy_data/event_results/canonical_input"
  local dirty inputs_ts ci_ts git_err
  git_err="$(mktemp "$(_cr_tmp)/freshness.XXXXXX")"

  if ! dirty="$(git -C "$REPO_ROOT" status --porcelain -- "${inputs[@]}" 2>"$git_err")" \
    || ! inputs_ts="$(git -C "$REPO_ROOT" log -1 --format=%ct -- "${inputs[@]}" 2>"$git_err")" \
    || ! ci_ts="$(git -C "$REPO_ROOT" log -1 --format=%ct -- "$ci_rel" 2>"$git_err")"; then
    cr_warn "could not tell whether the canonical CSVs are in step with the pipeline inputs: $(tail -n 1 "$git_err")"
    return 0
  fi

  if [[ -n "$dirty" ]]; then
    cr_warn "pipeline inputs or code have uncommitted changes the committed canonical_input CSVs do not reflect; the deploy uses the committed CSVs."
    echo "$dirty" | sed 's/^/    /' >&2
    echo "  Recommendation: regenerate the CSVs upstream (legacy_data owner), or" >&2
    echo "  set the changes aside, before deploying if they matter." >&2
  elif [[ -n "$inputs_ts" && -n "$ci_ts" ]] && (( inputs_ts > ci_ts )); then
    cr_warn "pipeline inputs or code were committed after the canonical_input CSVs were last regenerated; the deploy uses the committed CSVs."
    echo "  Last canonical_input commit:          $(date -d "@${ci_ts}" '+%Y-%m-%d %H:%M:%S')" >&2
    echo "  Last pipeline input or code commit:   $(date -d "@${inputs_ts}" '+%Y-%m-%d %H:%M:%S')" >&2
    echo "  Recommendation: regenerate the CSVs upstream (legacy_data owner)" >&2
    echo "  before deploying if the gap matters." >&2
  fi
}

if [[ "$REBUILD_LOCAL" == "yes" ]]; then
  check_canonical_freshness
fi

# -----------------------------------------------------------------------------
# Thread the resolved choices to leaf scripts as env vars.
# -----------------------------------------------------------------------------
export CURATOR_SEED="${CURATOR_SEED:-yes}"

# SEED_TEST_PERSONAS: on with --seed-test-personas or with any staging DB
# rebuild, off otherwise. The leaf scripts (deploy-code.sh / deploy-rebuild.sh) thread this signal through
# the SSH cat-pipe env block; the staging-side remote scripts then run the
# persona-catalog seed inside the web container. No JSON payload (the catalog
# is code).
export SEED_TEST_PERSONAS

# REFRESH_TEST_PERSONAS: on by default for a code-only staging deploy, off for a
# DB rebuild, -r, --seed-test-personas, --no-refresh-personas and any target but
# staging. Threaded to the staging-side remote script the same way, which then
# rebuilds every persona inside the web container.
export REFRESH_TEST_PERSONAS

# SYNC_MEDIA: opt-in via -m / --sync-media (default off). When off, the leaf
# scripts skip the curated build + rsync + S3 sync entirely; curated DB rows
# still ship with footbag.db and live S3 bytes are preserved.
export SYNC_MEDIA="${SYNC_MEDIA_FLAG}"

# KEEP_MEDIA: yes means "additive sync only, no --delete." Maps from WIPE_S3
# (inverse semantics preserved from legacy code).
if [[ "$WIPE_S3" == "yes" ]]; then
  export KEEP_MEDIA="no"
else
  export KEEP_MEDIA="yes"
fi

# -----------------------------------------------------------------------------
# Dispatch. Three execution paths:
#   1. -k: code only (no DB, no media).           → deploy-code.sh
#   2. -r or no rebuild: ship current local DB.   → deploy-rebuild.sh (SKIP_DB_REBUILD=yes)
#   3. Default rebuild + replace.                 → deploy-local-data.sh + deploy-rebuild.sh
# -----------------------------------------------------------------------------
if [[ "$REPLACE_STAGING" == "no" ]]; then
  echo "== Step: scripts/deploy-code.sh (code only; staging DB + media untouched)"
  if [[ "$ACCEPT_OLDER_RELEASE" == "yes" ]]; then
    exec_step bash "${SCRIPT_DIR}/deploy-code.sh" --accept-older-release
  else
    exec_step bash "${SCRIPT_DIR}/deploy-code.sh"
  fi
fi

if [[ "$REBUILD_LOCAL" == "no" ]]; then
  echo "== Step: scripts/deploy-rebuild.sh (ship current local DB; SKIP_DB_REBUILD=yes)"
  export SKIP_DB_REBUILD="yes"
  exec_step bash "${SCRIPT_DIR}/deploy-rebuild.sh"
fi

# REBUILD_LOCAL == yes (opt-in via --from-csv / --all-data / --public-data).
#   --from-csv : loads committed canonical_input/*.csv and runs the
#       enrichment phases. run_pipeline.sh csv_only bootstraps
#       legacy_data/out/canonical/ from the canonical_input snapshot and
#       QC-gates it before the DB load, so phase D (which reads
#       out/canonical/events.csv) has its input.
# The database Step 1 builds is the one Step 2 ships, so it is built without the
# affordances that only make sense on a developer's own machine. The flag belongs
# here rather than in deploy-local-data.sh, which developers also reach through
# run_dev.sh: setting it there would strip the fast local outbox poll from every
# developer's own database. Step 2 sets it again for its own direct invocation,
# which this path skips.
export FOOTBAG_DB_FOR_DEPLOY=1
# deploy-local-data.sh runs only from an entry point, and this deploy is one of them.
export FOOTBAG_DATA_BUILD_ENTRY=deploy

if [[ "$ALL_DATA" == "yes" ]]; then
  # --all-data is the full migration load: it applies the member intake into the
  # local build and Step 2 ships that database to the target. A destructive
  # production database replace runs only under the wrapper's typed confirmation,
  # so a production member load is the deliberate go-live cutover, not an
  # accidental deploy.
  if [[ "$FINAL_MEMBER_LOAD" == "yes" ]]; then
    echo "== Step 1 (local DB rebuild + FINAL member load applied): scripts/deploy-local-data.sh --all-data --apply-members --final-load"
    run_step bash "${SCRIPT_DIR}/deploy-local-data.sh" --all-data --apply-members --final-load
  else
    echo "== Step 1 (local DB rebuild + member intake applied): scripts/deploy-local-data.sh --all-data --apply-members"
    run_step bash "${SCRIPT_DIR}/deploy-local-data.sh" --all-data --apply-members
  fi
elif [[ "$PUBLIC_DATA" == "yes" ]]; then
  # The public-inputs build: committed seed and canonical CSVs, freestyle, net,
  # clubs and curated media, with no enrichment phase and no member intake, so
  # nothing here reads the private checkout, the roster or the dump.
  echo "== Step 1 (local DB rebuild, public inputs only): scripts/deploy-local-data.sh --db-only"
  run_step bash "${SCRIPT_DIR}/deploy-local-data.sh" --db-only
else
  echo "== Step 1 (local DB rebuild): scripts/deploy-local-data.sh --from-csv"
  run_step bash "${SCRIPT_DIR}/deploy-local-data.sh" --from-csv
fi
echo ""
echo "== Step 2 (AWS push + DB replace): scripts/deploy-rebuild.sh (SKIP_DB_REBUILD=yes)"
export SKIP_DB_REBUILD="yes"
exec_step bash "${SCRIPT_DIR}/deploy-rebuild.sh"
