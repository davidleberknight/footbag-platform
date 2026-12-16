#!/usr/bin/env bash
# deploy_to_aws.sh -- the only workstation-side AWS deploy entry point.
#
# Orchestrates: preflight (tools, ssh alias, this machine's address on the SSH
# allow-list, disk, DB lock), credential pipe, pre-deploy summary, delegation to
# scripts/deploy-to-aws.sh.
#
# Where the host sudo password comes from depends on the target, and the
# difference is the point. Staging reads it exactly once via shell `<`
# redirection, with nobody at the keyboard, from the one file that holds the
# sudo password of the account the alias connects as. Production reads it from the
# operator's terminal, silently, in the same gate that asks for the typed
# confirmation, and has no file to fall back to: the file proves only that its
# reader had filesystem access, which on this workstation is not the same as an
# operator being present and accountable.
#
# Either way the password never appears in any process's argv and never reaches
# disk on its way onward. Forward scripts (orchestrator, leaves) consume stdin and
# read exactly one line from it; none re-reads a file.

set -euo pipefail

# A deploy is started by a person, never by another run, so production's host
# password is typed here and never taken as handed on. Any handoff marker this
# run was started with is dropped before anything runs, so neither this run's
# own acquisition nor any script it starts can read it.
unset FOOTBAG_HOST_PASSWORD_HANDOFF _FOOTBAG_HANDOFF_MARK
# Set by the schema-drift check below and by nothing else: a value carried in
# from the caller's shell would hand the host a comparison nobody made here.
unset FOOTBAG_SCHEMA_FP_ON_HOST

# Anchored to this file's own checkout, not to the caller's directory: the
# orchestrator below is reached by absolute path so a run started from anywhere
# finds it. A relative `scripts/deploy-to-aws.sh` here meant this entry point only
# worked from the repository root, which is the same defect the leaves had on their
# rsync source, and it is the leaves that anchor everything downstream.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ORCHESTRATOR="${SCRIPT_DIR}/scripts/deploy-to-aws.sh"

# Then work in that checkout, for the same reason the leaves do. Anchoring the
# hand-off alone left every preflight below reading the caller's directory, so a
# deploy started from anywhere else still ran -- it just ran without its gates.
# The workstation disk check measured whatever filesystem the caller stood on;
# the database-lock check found no database and passed; and both schema gates are
# conditioned on `[[ -f database/schema.sql ]]`, so the local drift preflight and
# the deployed schema-sync gate that refuses a code-only deploy onto a drifted
# host both self-skipped in silence. A run from the home directory lost exactly
# the gate that exists to stop it.
cd "$SCRIPT_DIR"

# --help / -h short-circuits before any preflight or file read.
for arg in "$@"; do
  case "$arg" in
    --help|-h) exec bash "$ORCHESTRATOR" --help ;;
  esac
done

# One closing report for the whole deploy, sourced after the help hand-off above,
# which runs before anything can go wrong. The orchestrator and the leaves it
# runs are on the same library, so every error and warning any of them meets,
# the host half's included, is listed in this one report, the last thing the
# run prints.
# shellcheck source=scripts/lib/closing-report.sh
source "${SCRIPT_DIR}/scripts/lib/closing-report.sh"

# The verdict says in one word whether the site now runs this release.
# shellcheck source=scripts/lib/deploy-verdict.sh
source "${SCRIPT_DIR}/scripts/lib/deploy-verdict.sh"
cr_verdict_with deploy_verdict

# confirm_from_tty, the shared typed confirmation read from the terminal, for
# the prompts that confirm a change rather than ask a question. Loaded only on
# the paths that ask, as the production gate's library is.
load_confirm() {
  # shellcheck source=scripts/lib/host-env-remote.sh
  declare -F confirm_from_tty >/dev/null || source "${SCRIPT_DIR}/scripts/lib/host-env-remote.sh"
}

# -----------------------------------------------------------------------------
# Which environment. --target names it, as on every operator command, and is
# staging when omitted: that is the deploy run every day, a forgotten flag lands
# on the environment whose data is disposable, and production is protected by
# the typed confirmation below rather than by the absence of a default.
#
# DEPLOY_TARGET is this script's hand-off to the scripts it runs, set here and
# nowhere else. One already exported in the shell is refused rather than
# honoured, because a value left behind by an earlier session would otherwise
# choose the environment with nothing on the command line saying so. --target
# is taken out of the arguments before they are handed on, so the scripts below
# see only the options that are theirs.
# -----------------------------------------------------------------------------
if [[ -n "${DEPLOY_TARGET:-}" ]]; then
  cr_error "DEPLOY_TARGET is set in this shell ('${DEPLOY_TARGET}'). Name the environment"
  echo "       with --target staging or --target production instead; this script sets" >&2
  echo "       DEPLOY_TARGET itself. Run 'unset DEPLOY_TARGET' and re-run." >&2
  exit 2
fi
# MIGRATION_SQL is scripts/deploy-migrate.sh's hand-off to the code deploy, which
# applies it to the target's database. That script runs the code deploy itself,
# never through here, so one already exported in the shell can only be a value
# left behind, and is refused rather than carried to a deploy.
if [[ -n "${MIGRATION_SQL:-}" ]]; then
  cr_error "MIGRATION_SQL is set in this shell. A migration reaches a deploy only through scripts/deploy-migrate.sh."
  echo "       Run 'unset MIGRATION_SQL' and re-run." >&2
  exit 2
fi
TARGET="staging"
PASSTHROUGH_ARGS=()
DESPITE_LOW_CPU=0   # --despite-low-cpu: read here, never passed on.
while [[ $# -gt 0 ]]; do
  case "$1" in
    --despite-low-cpu) DESPITE_LOW_CPU=1; shift ;;
    --target)
      TARGET="${2:-}"
      shift 2 || { cr_error "--target requires an argument"; exit 2; }
      ;;
    # The joined spelling too: left in the arguments it would pass through
    # unread while the run went to the default environment.
    --target=*) TARGET="${1#--target=}"; shift ;;
    *) PASSTHROUGH_ARGS+=("$1"); shift ;;
  esac
done
set -- "${PASSTHROUGH_ARGS[@]+"${PASSTHROUGH_ARGS[@]}"}"
case "$TARGET" in
  staging|production) ;;
  *)
    cr_error "--target must be 'staging' or 'production' (got '${TARGET}')."
    exit 2
    ;;
esac
DEPLOY_TARGET="footbag-${TARGET}"

# -----------------------------------------------------------------------------
# Mode classification (drives mode-aware preflight skips below).
# -----------------------------------------------------------------------------
# Short combined flags (e.g. -rW) expand into their parts so the case below
# matches each independently. Duplicated by design in scripts/deploy-to-aws.sh:
# each deploy entry point stays standalone with no sourced dependencies.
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

MODE_CODE_ONLY=0   # -k / --keep-staging-db (and the bare default): no DB ops at all.
MODE_REUSE=0       # -r / --reuse-local-db: ship current ./database/footbag.db; no rebuild.
DB_REBUILD_INVOLVED=0   # set when --from-csv / --all-data opt into a DB rebuild.
DATA_REBUILD=0     # --from-csv / --all-data: opt-in DB rebuild + replace.
PUBLIC_REBUILD=0   # --public-data: rebuild from committed public inputs only (staging).
SEED_TEST_PERSONAS=0   # --seed-test-personas: opt-in persona-catalog seed after deploy.
# --refresh-test-personas: persona rebuild after deploy. The
# rebuild is ON BY DEFAULT for a code-only staging deploy; this counter tracks
# only whether the operator NAMED it, because the target allowlist below refuses
# an explicit request and the inner script re-checks the target for the default.
REFRESH_TEST_PERSONAS=0
MEDIA_INTENT_NAMED=0   # -W / -m / --no-media / --sync-media / --no-s3-wipe: the
                       # operator has stated what happens to the media bucket.

DRY_RUN_ASKED=0   # -n / --dry-run: the orchestrator runs nothing; checks report, not refuse.

HAS_MODE=0
for arg in "${EXPANDED_ARGS[@]+"${EXPANDED_ARGS[@]}"}"; do
  case "$arg" in
    -n|--dry-run)               DRY_RUN_ASKED=1 ;;
    -k|--keep-staging-db)       MODE_CODE_ONLY=1; HAS_MODE=1 ;;
    -r|--reuse-local-db)        MODE_REUSE=1;     HAS_MODE=1 ;;
    --from-csv|--all-data)      DATA_REBUILD=1 ;;
    --public-data)              PUBLIC_REBUILD=1 ;;
    --seed-test-personas)      SEED_TEST_PERSONAS=1 ;;
    --refresh-test-personas)    REFRESH_TEST_PERSONAS=1 ;;
    # Whether the operator has said what happens to the media bucket. Any of
    # these answers it, in either direction; the production gate asks only when
    # none of them is present.
    -W|--no-s3-wipe|-m|--sync-media|--no-media) MEDIA_INTENT_NAMED=1 ;;
  esac
done
# Bare deploy (no -k/-r and no --from-csv/--all-data/--public-data) is code-only:
# no DB ops at all. --from-csv / --all-data / --public-data opt into a DB rebuild
# + replace; only then does the DB-touching preflight + prod-replace gate apply.
if (( HAS_MODE == 0 )); then
  if (( DATA_REBUILD == 1 || PUBLIC_REBUILD == 1 )); then
    DB_REBUILD_INVOLVED=1
  else
    MODE_CODE_ONLY=1
  fi
fi

# The maintainers' private checkout is a prerequisite for a deploy that rebuilds
# the database, not an optional convenience. It carries the published member data
# and the recorded human decisions the member intake applies, and a build without
# them is a different database that looks identical afterwards: duplicate accounts
# a human ruled to be two people get fused. That failure raises no error of its
# own, so a rebuild refuses rather
# than degrading, and it refuses here, ahead of the production gate, so a missing
# symlink never costs a typed confirmation or a typed password.
#
# A code-only or reuse deploy runs no member intake and reads nothing from the
# checkout, which is what lets a dev-and-tester, who has no checkout, deploy
# staging. So does --public-data, which builds from the committed inputs alone
# and says at the start and the end of its run what that database lacks. Keyed
# on any rebuild flag that reaches the intake rather than on the settled mode, so
# every combination that could reach it is covered.
PRIVATE_CHECKOUT="${SCRIPT_DIR}/footbag_private_repo"
if (( DATA_REBUILD == 1 )) && [[ ! -d "$PRIVATE_CHECKOUT" ]]; then
  cr_error "the maintainers' private checkout is not reachable: ${PRIVATE_CHECKOUT}"
  echo "Recommendation: clone the private operations repo beside this one and wire it with" >&2
  echo "  bash scripts/setup_private_repo.sh --private-repo <path to that clone>" >&2
  echo "  then re-run. A deploy requires it: the member intake" >&2
  echo "  reads the published member data and the recorded account rulings from it, and a" >&2
  echo "  database built without them is wrong in ways nothing afterwards reports." >&2
  echo "  Without the checkout, a staging rebuild from the public inputs alone is" >&2
  echo "  bash deploy_to_aws.sh --public-data" >&2
  exit 1
fi

# A public-inputs database is a staging artifact, refused for production here,
# ahead of the production gate, so the mistake costs no typed confirmation or
# password. The orchestrator refuses it again for a direct invocation.
if (( PUBLIC_REBUILD == 1 )) && [[ "$DEPLOY_TARGET" != "footbag-staging" ]]; then
  cr_error "--public-data is staging only. Production's database is built from the full"
  echo "       sources, never from the public inputs alone." >&2
  exit 1
fi

# --final-member-load marks the final cutover member load, which only a production
# --all-data deploy performs. Refused anywhere else, ahead of the production gate,
# so a mistyped command costs no typed confirmation; the orchestrator refuses it
# again for a direct invocation.
FINAL_MEMBER_LOAD_ASKED=0
ALL_DATA_ASKED=0
for arg in "${EXPANDED_ARGS[@]+"${EXPANDED_ARGS[@]}"}"; do
  case "$arg" in
    --final-member-load) FINAL_MEMBER_LOAD_ASKED=1 ;;
    --all-data)          ALL_DATA_ASKED=1 ;;
  esac
done
if (( FINAL_MEMBER_LOAD_ASKED == 1 )) && \
   [[ "$DEPLOY_TARGET" != "footbag-production" || "$ALL_DATA_ASKED" -eq 0 ]]; then
  cr_error "--final-member-load is only meaningful on a production --all-data deploy."
  exit 1
fi

# --launch-release marks the launch deploy, which is a production code-only
# deploy. Refused anywhere else here, ahead of the production gate, so a mistyped
# command costs no typed confirmation; the orchestrator refuses it again for a
# direct invocation.
LAUNCH_RELEASE_ASKED=0
for arg in "${EXPANDED_ARGS[@]+"${EXPANDED_ARGS[@]}"}"; do
  [[ "$arg" == --launch-release ]] && LAUNCH_RELEASE_ASKED=1
done
if (( LAUNCH_RELEASE_ASKED == 1 )) && \
   [[ "$DEPLOY_TARGET" != "footbag-production" || "$MODE_CODE_ONLY" -ne 1 ]]; then
  cr_error "--launch-release is only meaningful on a production code-only deploy."
  exit 1
fi

# The legacy chain check, read-only: the export, the published member CSV, the
# audited figures and the account rulings must come from one delivery. The data
# build runs it again before it resets the database; running it here as well means
# a stale chain refuses before the production gate asks for anything.
if (( ALL_DATA_ASKED == 1 )); then
  CHAIN_ARGS=(--strict)
  [[ "$DEPLOY_TARGET" == "footbag-production" ]] && CHAIN_ARGS+=(--require-committed)
  CHAIN_PY="${SCRIPT_DIR}/legacy_data/footbag_venv/bin/python"
  [[ -x "$CHAIN_PY" ]] || CHAIN_PY="python3"
  if ! "$CHAIN_PY" "${SCRIPT_DIR}/legacy_data/scripts/check_legacy_chain.py" "${CHAIN_ARGS[@]}"; then
    exit 1
  fi
fi

# Production has exactly two modes: code-only, and code with a database built in
# this run by --all-data, which is all the data except the test personas, from
# committed inputs. Refused here, ahead of the production gate, so the mistake
# costs no typed confirmation or password; the orchestrator refuses them again
# for a direct invocation. Staging may use any mode.
if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
  for arg in "${EXPANDED_ARGS[@]+"${EXPANDED_ARGS[@]}"}"; do
    case "$arg" in
      --from-csv)
        cr_error "--from-csv alone is not a production mode: production's database is all the"
        echo "       data, member intake included. Use --all-data." >&2
        exit 1 ;;
      -r|--reuse-local-db)
        cr_error "-r/--reuse-local-db is not a production mode: production never ships an existing"
        echo "       local database, which may carry test personas or development settings. Its" >&2
        echo "       database is built in the run, by --all-data." >&2
        exit 1 ;;
    esac
  done
fi

# Set by the production gate below once the operator has typed the host password,
# and read twice afterwards: the credential-file block skips itself for production,
# and the handoff pipes the typed value instead of the file. Declared here so both
# readers are safe under `set -u` on a staging run, where the gate never fires.
PROD_PASSWORD_TYPED=0

# Set by the production gate when it asks what happens to the media bucket, and
# appended to the orchestrator's arguments at the handoff. Declared here so the
# handoff is safe under `set -u` on a staging run, where the gate never fires.
PROD_MEDIA_ARGS=()

# Production hard-confirm gate. EVERY production deploy through this wrapper
# requires a person at a terminal, whatever the mode. A code-only deploy does not
# touch the database, but it still replaces what the public is served, so no
# automated caller gets to make that change unattended: the confirmation is read
# from the terminal device, and a run with no terminal is refused rather than
# waved through. The database-touching modes add their own warning inside the same
# gate, so a production deploy costs one typed word rather than two, and the host
# password is asked for in the same place so the whole interaction is one stop.
#
# The gate fires here, before any preflight, so the operator sees the warning
# before incidental tools like ssh/jq/sqlite checks consume time.
if [[ "${DEPLOY_TARGET:-footbag-staging}" == "footbag-production" ]]; then
  # A reused local database never reaches this point: production refuses -r
  # above, so the only database-touching production mode is a rebuild.
  PROD_DB_TOUCHING=0
  if (( DB_REBUILD_INVOLVED == 1 )); then
    PROD_DB_TOUCHING=1
  fi
  echo "" >&2
  echo "═══════════════════════════════════════════════════════════════" >&2
  if (( PROD_DB_TOUCHING == 1 )); then
    echo "  PRODUCTION DB-TOUCHING DEPLOY" >&2
  else
    echo "  PRODUCTION DEPLOY" >&2
  fi
  echo "═══════════════════════════════════════════════════════════════" >&2
  echo "  Target:     footbag-production" >&2
  if (( PROD_DB_TOUCHING == 1 )); then
    echo "  Mode:       full rebuild from sources" >&2
  else
    echo "  Mode:       code only — the on-host database is left alone" >&2
  fi
  if (( PROD_DB_TOUCHING == 1 )); then
    echo "  Effect:     The on-host production database will be REPLACED" >&2
    echo "              with the workstation-built file. This is irreversible" >&2
    echo "              without an off-host backup taken before the deploy." >&2
  else
    echo "  Effect:     The running release is replaced. Member data is untouched." >&2
  fi
  echo "═══════════════════════════════════════════════════════════════" >&2
  echo "" >&2
  # Ambient state decides nothing. This acknowledgement is produced here, by the
  # typed word, and handed to the leaf; it is never read from the launching shell.
  # An exported value used to skip the prompt outright, which is the same defect
  # the accept-without-asking flag had: a variable left in a profile or inherited
  # from a parent process stood in for a person typing, on the one operation that
  # destroys the live database.
  unset FOOTBAG_PROD_DB_REPLACE_ACK
  unset FOOTBAG_PROD_DEPLOY_ACK
  # Detect TTY availability via [[ -t ]] tests against fds 0/1/2 BEFORE
  # attempting any read. Reading from /dev/tty can succeed even in
  # subprocess contexts by picking up buffered terminal input from
  # an earlier prompt the operator answered in the parent shell; that
  # makes a read-success/empty-result check unreliable. When none of
  # stdin/stdout/stderr is a TTY (Vitest spawnSync, CI runners, an agent
  # session, systemd units), refuse with a clear message instead of prompting.
  if ! { [[ -t 0 ]] && [[ -t 1 ]] && [[ -t 2 ]]; }; then
    echo "" >&2
    cr_error "a production deploy requires interactive confirmation, but stdin/stdout/stderr are not all TTYs."
    echo "Recommendation: run it from a terminal. There is no non-interactive form of this confirmation." >&2
    exit 1
  fi
  # The release rules, before anything is typed: a tree that fails them is
  # refused without costing a confirmation or a password. After the terminal
  # check, which decides whether the run may happen at all. The leaves this hands
  # off to check again.
  # shellcheck source=scripts/lib/production-release-gate.sh
  source "${SCRIPT_DIR}/scripts/lib/production-release-gate.sh"
  production_release_gate_deploy "$SCRIPT_DIR" || exit 1
  # The launch deploy ships only the last certified tag. Asked here as well as in
  # the orchestrator, so an older release refuses before anything is typed.
  if (( LAUNCH_RELEASE_ASKED == 1 )) \
     && ! rc_launch_release "$SCRIPT_DIR" "${SCRIPT_DIR}/footbag_private_repo/cutover/CUTOVER_LOG.md"; then
    cr_error "this is not the release the launch ships: ${RC_LAUNCH_REFUSAL}."
    exit 1
  fi
  # tty_discard_pending, called before each question below so that a line typed
  # while the run was busy, or pasted with the command, never answers it.
  # shellcheck source=scripts/lib/terminal.sh
  source "${SCRIPT_DIR}/scripts/lib/terminal.sh"
  # What happens to the media bucket, asked here or not at all.
  #
  # A rebuild couples the media sync on, because it reseeds curated media and
  # mints new storage keys, so the bytes have to reach the bucket or the rows it
  # just shipped point at objects that are not there. That sync defaults to
  # removing bucket objects with no local counterpart, and the leaf refuses to do
  # that on anything but staging. The refusal is right and it arrived in the wrong
  # place: at the end of step one, after the whole local database had been
  # rebuilt, and after this gate had already taken a typed word and a password,
  # telling the operator to start over with a flag. An intent nobody stated is a
  # question, so it is asked here, where the answer still costs nothing, and it
  # rides inside the one stop this gate already is. It adds no second password and
  # no second confirmation phrase: the typed word below now covers this answer
  # too, which is why the question comes first.
  #
  # Deleting is deliberately not on the menu. The operator who wants it can say
  # so on the command line, and no prompt default should be able to select it.
  if (( PROD_DB_TOUCHING == 1 && MEDIA_INTENT_NAMED == 0 )); then
    echo "  This rebuild reseeds curated media under new storage keys, so the bytes" >&2
    echo "  need to reach the bucket or the rows it ships point at objects that are" >&2
    echo "  not there. Nothing in the bucket is deleted either way." >&2
    echo "  y skips the upload and leaves the bucket as it is; anything else uploads" >&2
    echo "  the media, adding objects and removing none." >&2
    echo "" >&2
    tty_discard_pending
    printf "  Skip the media upload, leaving the bucket exactly as it is? [y/N] " >&2
    if ! read -r _media </dev/tty 2>/dev/null; then
      echo "" >&2
      cr_error "a production deploy requires interactive confirmation, but no TTY is available."
      exit 1
    fi
    # Asked in the negative so the empty answer is the one that leaves the shipped
    # rows resolvable, and so this prompt defaults to no like every other prompt in
    # this file. Skipping has to be typed.
    if [[ "${_media:-}" =~ ^[Yy]$ ]]; then
      PROD_MEDIA_ARGS=(--no-media)
      echo "  → Media upload skipped. The bucket is left exactly as it is, and any" >&2
      echo "    row shipped under a new storage key will not resolve until those" >&2
      echo "    bytes are uploaded separately." >&2
    else
      PROD_MEDIA_ARGS=(-W)
      echo "  → Media uploaded additively, nothing deleted." >&2
    fi
    echo "" >&2
  fi
  tty_discard_pending
  production_staging_first_reminder
  printf "  Type 'APPLY' to confirm: " >&2
  if ! read -r _ack </dev/tty 2>/dev/null; then
    echo "" >&2
    cr_error "a production deploy requires interactive confirmation, but no TTY is available."
    echo "Recommendation: run it from a terminal. There is no non-interactive form of this confirmation." >&2
    exit 1
  fi
  if [[ "$_ack" != "APPLY" ]]; then
    cr_error "Aborted. Confirmation did not match."
    exit 1
  fi
  echo "  → Confirmed. Proceeding." >&2
  echo "" >&2
  # Thread the confirmed ack through to the leaves: deploy-code.sh refuses a
  # production release without the deploy ack, and deploy-rebuild.sh refuses a
  # production database replacement without the database ack, so a direct leaf
  # invocation cannot bypass this typed confirmation.
  export FOOTBAG_PROD_DEPLOY_ACK=1
  if (( PROD_DB_TOUCHING == 1 )); then
    export FOOTBAG_PROD_DB_REPLACE_ACK=1
  fi

  # The host sudo password is typed for production, never read from a file. The
  # word above proves a person is present; it cannot prove which person, and on a
  # workstation where the credential file is readable those are different
  # properties: anyone who can read that file and reach a terminal could deploy
  # what the public is served. Staging keeps the file read, deliberately, because
  # its data is disposable and typing a password on every staging deploy is
  # friction that buys nothing.
  #
  # Asked for here rather than just before the handoff, so production costs one
  # interaction instead of a word now and a password after every preflight. The
  # cost of that choice is real and small: a later preflight refusal wastes a
  # typed password. The terminal test above has already run, so the read below
  # cannot be satisfied by anything but a person.
  echo "  The production host's sudo password (the vault holds it) runs the deploy's" >&2
  echo "  steps on the host as root. It is typed, never read from a file, for" >&2
  echo "  production." >&2
  # The one shared acquisition every production script uses: a silent read from
  # the terminal device, and an empty answer refused. No handoff marker reaches
  # it: the top of this file drops any this run was started with, and the
  # terminal test above means stdin is the terminal, not a pipe. The value is moved into this wrapper's own variable for the handoff below and
  # the library's copies are cleared, so it is held in one place.
  # shellcheck source=scripts/lib/operator-credential.sh
  source "${SCRIPT_DIR}/scripts/lib/operator-credential.sh"
  if ! operator_password_acquire footbag-production; then
    cr_error "a production deploy will not proceed without the host sudo password typed at the terminal."
    echo "Recommendation: run it from a terminal. There is no file fallback for production." >&2
    exit 1
  fi
  _PROD_SUDO_PASS="$SUDO_PASS"
  unset SUDO_PASS _FOOTBAG_PROD_PASS
  PROD_PASSWORD_TYPED=1
  echo "  → Password captured. It is piped to the deploy and never written down." >&2
  echo "" >&2
fi

# --seed-test-personas is allowlisted to a single deploy
# target: --target staging. Any other target is refused
# before the SSH connection. The persona catalog is code (canonicalPersonas.ts),
# so this flag carries a signal only; there is no .local JSON payload to
# pre-validate. Defense in depth: the testkit import guard still throws when
# FOOTBAG_ENV=production.
if (( SEED_TEST_PERSONAS == 1 )); then
  _persona_target="${DEPLOY_TARGET:-footbag-staging}"
  if [[ "$_persona_target" != "footbag-staging" ]]; then
    cr_error "--seed-test-personas is allowlisted to --target staging only (got '--target ${TARGET}')."
    echo "Recommendation: persona seeding must never reach production or any other environment. Remove the flag, or deploy with --target staging if you intended to seed staging." >&2
    exit 1
  fi
fi

# --refresh-test-personas carries the same staging-only
# allowlist as the seed, and is refused earlier and harder besides: it deletes
# persona-owned rows, so a target confusion would destroy test state rather than
# merely add to it.
if (( REFRESH_TEST_PERSONAS == 1 )); then
  _persona_target="${DEPLOY_TARGET:-footbag-staging}"
  if [[ "$_persona_target" != "footbag-staging" ]]; then
    cr_error "--refresh-test-personas is allowlisted to --target staging only (got '--target ${TARGET}')."
    echo "Recommendation: the persona rebuild deletes persona-owned rows and must never reach production or any other environment. Remove the flag, or deploy with --target staging if you intended to rebuild the staging personas." >&2
    exit 1
  fi
fi

# -----------------------------------------------------------------------------
# Preflight. Each check exits 1 with a one-line Recommendation. Mode-aware:
# skips checks irrelevant to the requested mode. Generic remediation strings;
# no on-disk credential paths are printed.
# -----------------------------------------------------------------------------
need_cmd() {
  local cmd="$1" pkg_hint="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    cr_error "required command not found: $cmd"
    echo "Recommendation: $pkg_hint" >&2
    exit 1
  fi
}

# Universal tools.
need_cmd ssh    "Install OpenSSH client."
need_cmd rsync  "apt-get install -y rsync"

# Every pinned workstation tool at its pin, before any step.
# The release is built on this machine, its images by this Docker engine and its
# database by these tools, so a tool off its pin builds a release the pins do not
# describe, and an engine behind the pin can fail the image export part way. The
# list is the one the setup script verifies, so a clean setup run always passes
# here, and the refusal names that script as the fix.
# shellcheck source=scripts/lib/tool-report.sh
source "${SCRIPT_DIR}/scripts/lib/tool-report.sh"
if ! tool_report node python3 sqlite3 ffmpeg ffprobe jq age docker gitleaks terraform; then
  cr_error "a workstation tool is missing or off its pin (listed above). Run bash scripts/setup-dev-workstation.sh, which installs each at its pin, then re-run the deploy."
  echo "Recommendation: run bash scripts/setup-dev-workstation.sh, then re-run the deploy." >&2
  exit 1
fi
cr_proved "every pinned workstation tool answers at its pin"

# DB-touching modes need (eventually, when prod activates) the aws CLI.
if (( MODE_CODE_ONLY != 1 )); then
  need_cmd aws     "Install AWS CLI v2 (https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)."
fi

# Resolve the deploy target's SSH alias. The leaves derive FOOTBAG_ENV from
# the alias name; an unconfigured alias makes the deploy fail mid-flight with
# 'Could not resolve hostname'. Catch it here.
# Exported, not merely assigned. The legacy member load two scripts down reads
# DEPLOY_TARGET to tell a production load from any other: on production it
# refuses without the recorded account rulings. (Requiring every membership-only
# person to carry a proposed link or a recorded disposition belongs to the final
# cutover load alone, and is turned on by --final-member-load, not by the
# target.) It sees the value only through the environment, and a load that
# cannot see it runs as a development load onto production without raising any
# error.
export DEPLOY_TARGET="${DEPLOY_TARGET:-footbag-staging}"
# Avoid `awk ... exit` here: when awk exits before consuming all of ssh -G's
# output, the upstream `ssh -G` receives SIGPIPE and `set -o pipefail` then
# kills the wrapper with exit 141 before our own error message can print.
RESOLVED_HOST=$(ssh -G "$DEPLOY_TARGET" 2>/dev/null | awk '/^hostname / {print $2}' | tail -1)
if [[ -z "$RESOLVED_HOST" || "$RESOLVED_HOST" == "$DEPLOY_TARGET" ]]; then
  cr_error "SSH alias '$DEPLOY_TARGET' is not configured (or resolves to itself)."
  echo "Recommendation: add the deploy alias stanza to ~/.ssh/config." >&2
  exit 1
fi

# This machine's address against the target's SSH allow-list, before any step.
# Otherwise a new network shows only at the first connection, after the local
# rebuild has run, as a timeout that cannot say whether the address or the host
# is at fault. The check reads the live firewall and changes nothing. Its report
# goes to a private file, so its outcome is recorded once, here, as this
# preflight's state. A check that cannot finish is not a refusal: the firewall is
# the control, and the connection-failure message still explains a later stop.
# stdin is closed to it, so it can never consume the credential pipe.
#
# Test seam (CI only; operators never set this): FOOTBAG_ADDRESS_CHECK_CMD
# replaces the check, and the run says so, because a stand-in proves nothing
# about the firewall.
_addr_target="${DEPLOY_TARGET#footbag-}"
_addr_check=(bash "${SCRIPT_DIR}/scripts/authorize-operator-address.sh")
if [[ -n "${FOOTBAG_ADDRESS_CHECK_CMD:-}" ]]; then
  echo "== NOTE: the SSH allow-list check is a stand-in for this run (${FOOTBAG_ADDRESS_CHECK_CMD}); it proves nothing about the firewall." >&2
  _addr_check=("$FOOTBAG_ADDRESS_CHECK_CMD")
fi
echo "== Preflight: checking this machine's address against the ${_addr_target} SSH allow-list" >&2
echo "    (reads this machine's address and the live firewall; a few seconds)" >&2
_addr_report="$(mktemp)"
_addr_rc=0
# What the check says is shown as it says it, not held until it ends: held, the
# run sat silent for the whole read and looked hung. Only the two lines its
# private report adds are dropped: a marked problem line and a tally claiming
# this run's report lists the problem. This run records the outcome once,
# below, in its own words. The filter runs beside the check rather than after it
# in a pipeline, so the check's own status is the verdict, and it is waited for
# so nothing it prints lands after the lines below.
# The filter is opened on its own descriptor because that is what gives its
# process id to wait on; one attached to the check's redirect sets none.
exec {_addr_fd}> >(grep --line-buffered -v -e '^---FOOTBAG-PROBLEM--- ' \
  -e '; listed in the closing report of the run that started it ====$' >&2)
_addr_filter=$!
FOOTBAG_CR_REPORT_TO="$_addr_report" "${_addr_check[@]}" --target "$_addr_target" --check \
  < /dev/null > /dev/null 2>&"$_addr_fd" || _addr_rc=$?
exec {_addr_fd}>&-
# The filter's own exit: 1 means it had no line to pass on, which is fine.
wait "$_addr_filter" || [[ $? == 1 ]]
rm -f -- "$_addr_report"
case "$_addr_rc" in
  0) cr_proved "this machine's address is on the ${_addr_target} SSH allow-list" ;;
  1)
    cr_error "this machine's address is not on the ${_addr_target} SSH allow-list; the banner above names it and the command that admits it. Nothing was deployed."
    exit 1
    ;;
  *) cr_unproved "whether this machine's address is on the ${_addr_target} SSH allow-list: the check did not finish (exit ${_addr_rc}; its lines above say why)" ;;
esac

# The host's CPU allowance, before any step.
# A deploy stops the site and starts it again, and a host with its burst
# allowance spent may not be able to start it: the deploy then takes the site
# down. The level is the one the burst-capacity alarm fires at. As with the
# address above, a check that cannot finish is not a refusal, and stdin is
# closed to it so it can never consume the credential pipe.
#
# Test seam (CI only; operators never set this): FOOTBAG_CPU_CHECK_CMD replaces
# the check, and the run says so.
_cpu_check=(bash "${SCRIPT_DIR}/scripts/check-env-health.sh")
if [[ -n "${FOOTBAG_CPU_CHECK_CMD:-}" ]]; then
  echo "== NOTE: the CPU check is a stand-in for this run (${FOOTBAG_CPU_CHECK_CMD}); it proves nothing about the host." >&2
  _cpu_check=("$FOOTBAG_CPU_CHECK_CMD")
fi
echo "== Preflight: checking the ${TARGET} host has CPU left to restart the site" >&2
_cpu_report="$(mktemp)"
_cpu_said="$(mktemp)"
_cpu_rc=0
FOOTBAG_CR_REPORT_TO="$_cpu_report" "${_cpu_check[@]}" --target "$TARGET" --burst-only --min-burst 20 \
  < /dev/null > "$_cpu_said" 2>&1 || _cpu_rc=$?
grep -v -e '^---FOOTBAG-PROBLEM--- ' \
  -e '; listed in the closing report of the run that started it ====$' "$_cpu_said" >&2 || [[ $? == 1 ]]
rm -f -- "$_cpu_report" "$_cpu_said"
case "${_cpu_rc}:${DESPITE_LOW_CPU}${DRY_RUN_ASKED}" in
  0:*) cr_proved "the ${TARGET} host has the CPU allowance a restart needs" ;;
  4:00)
    cr_error "the ${TARGET} host has too little CPU allowance left to be sure of starting the site again, so nothing was deployed. Let it recover and run this again. If the site is already down and cannot wait, add --despite-low-cpu."
    exit 1
    ;;
  4:*) cr_warn "the ${TARGET} host has too little CPU allowance left to be sure of starting the site again" ;;
  *) cr_unproved "the ${TARGET} host's CPU allowance: the check did not finish (exit ${_cpu_rc}; its lines above say why)" ;;
esac

# Workstation disk-space preflight: docker save tarballs + sqlite rebuild
# scratch can land 1-2 GB at peak.
WS_AVAIL_KB=$(df -k --output=avail . 2>/dev/null | tail -1 | tr -d ' ')
if [[ -n "$WS_AVAIL_KB" ]] && (( WS_AVAIL_KB < 2097152 )); then
  cr_error "workstation has only ${WS_AVAIL_KB}K free in this directory; need >=2 GB."
  echo "Recommendation: free disk (docker system prune -af; clear caches) and re-run." >&2
  exit 1
fi

# Local DB lock: a stuck `sqlite3` process or another tool holding the DB
# would let reset-local-db.sh's `rm -f` succeed but later loaders see a stale
# WAL. lsof is best-effort; we only fail if it's both available and reports
# active holders.
if (( (DB_REBUILD_INVOLVED == 1) || (MODE_REUSE == 1) )) && command -v lsof >/dev/null 2>&1; then
  if [[ -f database/footbag.db ]]; then
    _lock_holders=$(lsof -F pcR database/footbag.db 2>/dev/null || true)
    if [[ -n "$_lock_holders" ]]; then
      cr_error "database/footbag.db is locked by another process."
      echo "Holders:" >&2
      lsof database/footbag.db >&2 || true
      # Common case: local dev server (`tsx watch src/server.ts`) is running.
      _is_dev_server=0
      if pgrep -af 'tsx watch.*src/server\.ts' >/dev/null 2>&1 \
         || grep -qE '(tsx|src/server\.ts)' <<< "$_lock_holders"; then
        _is_dev_server=1
        echo "" >&2
        echo "Likely cause: local dev server is running (\`tsx watch src/server.ts\`)." >&2
      fi

      # Offer to kill the holders. Honors FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS=1
      # for non-interactive auto-yes (CI / cron). Reads from /dev/tty so the
      # credential-file stdin pipe at the end of this script is untouched.
      _do_kill=0
      if [[ "${FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS:-}" == "1" ]]; then
        echo "  FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS=1 → auto-killing." >&2
        _do_kill=1
      elif [[ -r /dev/tty ]]; then
        echo "  Typing APPLY stops the process(es) listed above (asked first, then forced" >&2
        echo "  after 5 seconds), removes the database's leftover -wal and -shm files, and" >&2
        echo "  the deploy carries on. Anything else stops the deploy, changing nothing." >&2
        load_confirm
        confirm_from_tty "  Type APPLY to stop them and continue: " APPLY && _do_kill=1
      fi

      if (( _do_kill == 1 )); then
        echo "  → Killing lock holder(s)..." >&2
        # 1. Direct holders from lsof (covers any process, dev server or not).
        _holder_pids=$(lsof -t database/footbag.db 2>/dev/null | sort -u || true)
        for _pid in $_holder_pids; do
          kill -TERM "$_pid" 2>/dev/null || true
        done
        # 2. Dev watcher parent (regex bounded; matches only this app's watcher).
        if (( _is_dev_server == 1 )); then
          pkill -TERM -f 'tsx watch.*src/server\.ts' 2>/dev/null || true
        fi
        # Wait up to 5s for clean exit.
        for _i in 1 2 3 4 5; do
          sleep 1
          [[ -z "$(lsof -t database/footbag.db 2>/dev/null || true)" ]] && break
        done
        # Escalate if anyone still holds.
        if [[ -n "$(lsof -t database/footbag.db 2>/dev/null || true)" ]]; then
          for _pid in $_holder_pids; do
            kill -KILL "$_pid" 2>/dev/null || true
          done
          if (( _is_dev_server == 1 )); then
            pkill -KILL -f 'tsx watch.*src/server\.ts' 2>/dev/null || true
          fi
          sleep 1
        fi
        # Clean up stale WAL/SHM left behind by the killed process.
        rm -f database/footbag.db-wal database/footbag.db-shm
        # Re-verify before continuing.
        if [[ -n "$(lsof -t database/footbag.db 2>/dev/null || true)" ]]; then
          cr_error "database/footbag.db is still locked after kill attempt."
          lsof database/footbag.db >&2 || true
          exit 1
        fi
        echo "  → Lock cleared; continuing." >&2
      else
        echo "" >&2
        echo "Aborted. Manual fix:" >&2
        if (( _is_dev_server == 1 )); then
          echo "  pkill -f 'tsx watch.*src/server\\.ts' && rm -f database/footbag.db-wal database/footbag.db-shm" >&2
        else
          echo "  Stop the process(es) listed above, then re-run." >&2
        fi
        # The production release gate refuses this variable, so it is not offered there.
        if [[ "$DEPLOY_TARGET" != "footbag-production" ]]; then
          echo "  Or set FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS=1 to auto-kill on lock conflict." >&2
        fi
        exit 1
      fi
    fi
  fi
fi

# Schema-drift preflight for the one mode that ships a database it did not
# build: -r / --reuse-local-db takes database/footbag.db as it stands and pushes
# it, so a schema.sql that has moved on since that file was last rebuilt means
# shipping a database the deployed code will crash against on the first query
# touching a new column.
#
# It deliberately does NOT gate the rebuild modes. --from-csv, --db-only and
# --all-data all drop the database file and reapply schema.sql
# (see the mode table in scripts/deploy-local-data.sh), so drift in the current
# file is exactly what they are about to fix. Gating them refused a deploy on
# the grounds that it had not yet done the thing it was about to do, and sent
# the operator to run the rebuild by hand first -- by hand, through a script the
# testing rules forbid on a workstation holding real legacy data, when the mode
# they had already chosen would have reached the same rebuild through the
# sanctioned wrapper.
#
# We compare actual column-sets (not mtimes): a crashed pipeline run leaves
# the live DB with a fresh mtime even though its schema is still stale, so
# mtime-based checks pass silently after every failed attempt.
if (( MODE_REUSE == 1 )) \
    && [[ "${FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK:-}" != "1" ]] \
    && [[ -f database/footbag.db ]] && [[ -f database/schema.sql ]]; then
  _drift_tmp_db=$(mktemp -t schema_check.XXXXXX.db)
  # The report library runs this at exit, interrupt included.
  cr_cleanup rm -f "${_drift_tmp_db}" "${_drift_tmp_db}-wal" "${_drift_tmp_db}-shm" "${_drift_tmp_db}.err"
  # Reads the database this mode would ship. A read that fails is reported as an
  # unreadable database with sqlite's own message and stops the run: read as
  # empty, every table in schema.sql would look missing and the operator would be
  # sent to rebuild a database whose real problem is that it cannot be opened.
  _live_read() {  # $1 = query; sets _live_out
    if ! _live_out=$(sqlite3 database/footbag.db "$1" 2>"${_drift_tmp_db}.err"); then
      cr_error "database/footbag.db could not be read, so its schema was not compared with database/schema.sql: $(tail -n 1 "${_drift_tmp_db}.err")"
      exit 1
    fi
  }
  if ! _apply_out=$(sqlite3 "${_drift_tmp_db}" < database/schema.sql 2>&1 >/dev/null); then
    cr_warn "schema-drift preflight could not apply database/schema.sql to a tmp DB, so the drift check was skipped: $(printf '%s\n' "$_apply_out" | tail -n 1)"
  else
    _expected_tables=$(sqlite3 "${_drift_tmp_db}" "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;")
    _live_read "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
    _live_tables="$_live_out"
    _drift_lines=()
    # First pass: report items in schema.sql that are missing from the live DB.
    while IFS= read -r _t; do
      [[ -z "$_t" ]] && continue
      if ! grep -qx "$_t" <<< "${_live_tables}"; then
        _drift_lines+=("  missing table: ${_t}")
        continue
      fi
      _expected_cols=$(sqlite3 "${_drift_tmp_db}" "SELECT name FROM pragma_table_info('${_t}') ORDER BY name;")
      _live_read "SELECT name FROM pragma_table_info('${_t}') ORDER BY name;"
      _live_cols="$_live_out"
      _missing_cols=$(comm -23 <(printf '%s\n' "${_expected_cols}") <(printf '%s\n' "${_live_cols}"))
      if [[ -n "${_missing_cols}" ]]; then
        _cols_str=$(printf '%s\n' "${_missing_cols}" | paste -sd ',' - | sed 's/,/, /g')
        _drift_lines+=("  ${_t}: missing column(s): ${_cols_str}")
      fi
    done <<< "${_expected_tables}"
    # Second pass: bi-directional drift detection. Report items in the live
    # DB that are NOT in schema.sql. Catches the case where schema.sql
    # dropped a column or table but the live DB still carries it (could
    # mean a stale local rebuild, a manually-applied schema patch, or
    # an upstream merge that lost a removal). Code that no longer
    # references the removed item is the silent risk; the loud message
    # here gives the operator a chance to reset before pushing.
    while IFS= read -r _t; do
      [[ -z "$_t" ]] && continue
      if ! grep -qx "$_t" <<< "${_expected_tables}"; then
        _drift_lines+=("  extra table not in schema.sql: ${_t}")
        continue
      fi
      _expected_cols=$(sqlite3 "${_drift_tmp_db}" "SELECT name FROM pragma_table_info('${_t}') ORDER BY name;")
      _live_read "SELECT name FROM pragma_table_info('${_t}') ORDER BY name;"
      _live_cols="$_live_out"
      _extra_cols=$(comm -13 <(printf '%s\n' "${_expected_cols}") <(printf '%s\n' "${_live_cols}"))
      if [[ -n "${_extra_cols}" ]]; then
        _cols_str=$(printf '%s\n' "${_extra_cols}" | paste -sd ',' - | sed 's/,/, /g')
        _drift_lines+=("  ${_t}: extra column(s) not in schema.sql: ${_cols_str}")
      fi
    done <<< "${_live_tables}"
    if (( ${#_drift_lines[@]} > 0 )); then
      cr_error "database/footbag.db schema is out of sync with database/schema.sql."
      echo "       Drift detected between the local DB and the declared schema:" >&2
      for _line in "${_drift_lines[@]}"; do echo "$_line" >&2; done
      echo "" >&2
      echo "       -r / --reuse-local-db ships this database as it stands, without" >&2
      echo "       reapplying schema.sql, so the deployed application would crash on" >&2
      echo "       the first query touching a column the file does not have." >&2
      echo "" >&2
      echo "  Aborted. Rebuild the local database with a mode that reapplies the" >&2
      echo "  schema, then deploy that instead of reusing this file:" >&2
      echo "    bash deploy_to_aws.sh --from-csv        (rebuild from canonical CSVs)" >&2
      echo "    bash deploy_to_aws.sh --all-data        (the same, plus the member intake)" >&2
      echo "" >&2
      echo "  Both drop and rebuild the database before shipping it, so neither needs" >&2
      echo "  a separate reset step first." >&2
      echo "" >&2
      echo "  To rebuild locally without deploying:" >&2
      echo "    ./run_dev.sh --from-csv" >&2
      echo "" >&2
      echo "  Or set FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK=1 to ship this file anyway." >&2
      exit 1
    fi
  fi
  rm -f "${_drift_tmp_db}" "${_drift_tmp_db}-wal" "${_drift_tmp_db}-shm" "${_drift_tmp_db}.err"
fi

# Operator credential source, for staging only. Production has none: its host
# password was typed at the gate above, so there is no file to resolve, nothing to
# check for readability and no mode to enforce. Nothing redirects that read
# either, because a variable that could would leave the typed gate one
# environment variable away from gone, which is precisely the defect the
# inherited database-replacement acknowledgement used to have.
#
# Which file staging reads is not a setting. It follows the account the alias
# connects as, by the shared rule, so an operator who has moved onto their own
# named account changes the alias's `User` line and the deploy follows. That is
# the whole of the switch. Before this rule existed, a deploy from a named
# account piped the shared account's password, connected on the key and then
# failed at sudo on the host, which reads as a broken account or a mistyped
# password and is neither.
OPERATOR_CREDENTIAL_FILE=""
if (( PROD_PASSWORD_TYPED == 0 )); then
  # shellcheck source=scripts/lib/operator-credential.sh
  source "${SCRIPT_DIR}/scripts/lib/operator-credential.sh"
  # The alias IS the deploy target here, and staging is the only environment
  # that reaches this branch.
  require_operator_credential "$DEPLOY_TARGET" staging || exit 1
fi

# Code-only schema-sync (the bare default, or -k). A code-only deploy ships new
# TS but does NOT reapply schema.sql on the host, so code that depends on a
# table or column not yet on the host crashes at runtime. Before go-live the
# remedy is a rebuild; after it, production is never rebuilt, and the remedy is a
# numbered migration through scripts/deploy-migrate.sh. Compare database/schema.sql
# against the schema of the DB the host actually runs on (read-only over SSH;
# key auth, no operator password, no sudo, </dev/null so the credential pipe is
# untouched). Git state is irrelevant — we compare against what is DEPLOYED, not
# what is committed. Fail closed: a schema that cannot be read on either side is
# refused, never taken to match, and a dry run reports it instead. With no running
# web container (a stopped or crash-looping stack, which a fix or rollback deploy
# may be the cure for) the workstation has no route to the database, so the
# comparison is handed to the host half, which reads it as root before anything
# is promoted. On production the code deploy has the host half take it on every
# deploy regardless. Runs after the credential check so the more fundamental credential
# error fires first.
# schema_unread <why>: the check could not be taken; refused, or reported on a dry run.
schema_unread() {
  if (( DRY_RUN_ASKED )); then
    cr_warn "schema-sync check: $1. Dry run: reported, not refused; a real code-only deploy stops here."
  else
    cr_error "schema-sync check: $1, so this code-only deploy cannot be shown to match the deployed schema. Nothing was deployed."
    exit 1
  fi
}
if (( MODE_CODE_ONLY == 1 )) && [[ "${FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK:-}" == "1" ]]; then
  :
elif (( MODE_CODE_ONLY == 1 )) && ! command -v sqlite3 >/dev/null 2>&1; then
  schema_unread "this workstation has no sqlite3 to read database/schema.sql with (bash scripts/setup-dev-workstation.sh installs it)"
elif (( MODE_CODE_ONLY == 1 )) && [[ ! -f database/schema.sql ]]; then
  schema_unread "database/schema.sql is missing"
elif (( MODE_CODE_ONLY == 1 )); then
  # Structural fingerprint: sorted "table|column" rows. Tables only — indexes
  # and triggers don't cause the missing-column crash we guard against.
  _schema_fp_query="SELECT m.name || '|' || p.name
                    FROM sqlite_schema m JOIN pragma_table_info(m.name) p
                    WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'
                    ORDER BY 1;"

  # Expected: build a throwaway DB from schema.sql and fingerprint it.
  _exp_db=$(mktemp -t schema_expect.XXXXXX.db)
  _expected_fp=""
  _exp_err=""
  if _exp_err="$(sqlite3 "${_exp_db}" < database/schema.sql 2>&1 >/dev/null)"; then
    _expected_fp=$(sqlite3 "${_exp_db}" "${_schema_fp_query}" 2>&1) || { _exp_err="$_expected_fp"; _expected_fp=""; }
  fi
  rm -f "${_exp_db}" "${_exp_db}-wal" "${_exp_db}-shm"

  # Actual: the schema of the DB the host runs on. Resolve FOOTBAG_DB_PATH from
  # the deployed DB, from inside the web container.
  #
  # This used to read /srv/footbag/env over a plain ssh to resolve
  # FOOTBAG_DB_PATH, then run the host's sqlite3 against it. Neither half was
  # reachable: the env file is root:root 0600 and the database is 0600 owned by
  # another account, so the remote body exited before it read anything and the
  # check took its "could not read" branch on every single deploy. A guard that
  # cannot fire is worse than none, because its silence reads as agreement.
  #
  # The container is the one route needing no elevation: it already has the path
  # in its environment and the file on a mount, and the operator is in the
  # host's docker group. It has no sqlite3, so the fingerprint is taken with the
  # driver the application itself bundles. Body cat-piped rather than quoted
  # inline, the same way the remote halves travel.
  #
  # This is the one connection this entry point opens itself, and it is pinned
  # like every other privileged connection in the tree. Trust-on-first-connect
  # here would let a substituted host answer the question the gate below acts on,
  # and would write that host into the operator's own known_hosts on the way
  # past. The refusal costs nothing a run would otherwise have had: the deploy
  # this preflight leads into requires the same pin and refuses without it, so a
  # workstation with no pin is stopped either way, and stopping here says so with
  # the helper's own instructions instead of part-way through the hand-off.
  #
  # Sourced here rather than at the top because this is the only place the pin is
  # wanted: the refusals above this point are reached by runs that never open a
  # connection, and a top-level source would make them depend on a file they have
  # no use for.
  # shellcheck source=scripts/lib/ssh-known-hosts.sh
  source "${SCRIPT_DIR}/scripts/lib/ssh-known-hosts.sh"
  require_pinned_known_hosts || exit 1
  _fp_js="scripts/internal/host-db-fingerprint.js"
  # Why the read failed is kept for the warning below, so a skipped check says
  # what stopped it rather than listing every possible cause.
  _fp_msg=""
  if [[ -r "$_fp_js" ]]; then
    _fp_err="$(mktemp)"
    # Exit 20 means only that no web container is running (a restarting one is
    # not), so the database was never asked; every other failure was a read that
    # failed, the fingerprint script's own exits included.
    _fp_rc=0
    _host_fp=$(ssh "${FOOTBAG_SSH_PIN_OPTS[@]}" "$DEPLOY_TARGET" '
      c=$(docker ps --filter "name=web" --filter "status=running" --format "{{.Names}}" 2>/dev/null | head -1)
      [ -n "$c" ] || exit 20
      docker exec -i "$c" node
    ' < "$_fp_js" 2>"$_fp_err") || {
      _fp_rc=$?
      _host_fp="__UNREACHABLE__"
      _fp_msg="exit ${_fp_rc}: $(tail -n 1 "$_fp_err")"
      (( _fp_rc == 20 )) && _fp_msg="no running web container on the host"
    }
    [[ "$_host_fp" != "__UNREACHABLE__" && -z "$_host_fp" ]] && { _host_fp="__UNREACHABLE__"; _fp_msg="the host returned an empty schema"; }
    rm -f "$_fp_err"
  else
    _host_fp="__UNREACHABLE__"
    _fp_msg="$_fp_js is not readable"
  fi

  if [[ -z "$_expected_fp" ]]; then
    schema_unread "database/schema.sql did not build into a schema (${_exp_err##*$'\n'})"
  elif [[ "$_host_fp" == "__UNREACHABLE__" && "${_fp_rc:-0}" == 20 ]]; then
    # The host half takes the comparison as root before it promotes anything.
    export FOOTBAG_SCHEMA_FP_ON_HOST="$_expected_fp"
    echo "== schema-sync: no running web container on '$DEPLOY_TARGET'; the host half compares the schema as root before promoting." >&2
  elif [[ "$_host_fp" == "__UNREACHABLE__" ]]; then
    schema_unread "the deployed DB schema on '$DEPLOY_TARGET' could not be read (${_fp_msg})"
  elif [[ "$_host_fp" != "$_expected_fp" && "$DEPLOY_TARGET" == "footbag-production" ]] \
      && [[ -z "$(comm -23 <(sort -u <<< "$_expected_fp") <(sort -u <<< "$_host_fp"))" ]]; then
    # Production's database holds every table and column this release needs and
    # more: a release older than an additive migration, as a rollback is. Safe to
    # run, and the host half takes the same comparison again before promoting.
    echo "== schema-sync: the database on '$DEPLOY_TARGET' holds every table and column this release needs, and some it does not know (an earlier release than its migrations)." >&2
  elif [[ "$_host_fp" != "$_expected_fp" ]]; then
    echo "" >&2
    cr_warn "database/schema.sql differs from the DB schema deployed on '$DEPLOY_TARGET'."
    echo "         A code-only deploy does NOT reapply schema on the host, so code that depends" >&2
    echo "         on the changed tables/columns will crash at runtime. Before go-live the fix" >&2
    echo "         is a rebuild that ships a fresh schema + DB; once production is live it is" >&2
    echo "         never rebuilt, and the fix is a numbered migration (scripts/deploy-migrate.sh)." >&2
    echo "" >&2
    if (( DRY_RUN_ASKED )); then
      # A dry run deploys nothing, so there is no database decision to refuse
      # for; its job is to show, before anything ships, what a real run would
      # meet. It says so plainly and carries on to the plan.
      echo "  Dry run: reported, not refused. A real code-only deploy stops here until" >&2
      if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
        echo "  production carries this schema (a numbered migration through" >&2
        echo "  scripts/deploy-migrate.sh, or before go-live, --target production --all-data)." >&2
      else
        echo "  staging is rebuilt with this schema (bash deploy_to_aws.sh --all-data by a" >&2
        echo "  maintainer, or --public-data on staging without the private checkout)." >&2
      fi
      echo "" >&2
    elif [[ "${FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT:-}" == "1" ]]; then
      echo "  FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT=1 → proceeding code-only despite schema drift." >&2
    elif (( HAS_MODE == 0 )); then
      # A bare invocation states no intent about the database, so on drift there
      # is no answer this script can supply for the operator. It used to offer a
      # rebuild here with the prompt defaulting to yes, which meant a keystroke
      # meant as "get on with the deploy" re-ran the whole thing as a deploy that
      # replaces the deployed database. Declining was no better: it shipped code
      # against a schema it does not match, which the warning above says will
      # crash at runtime. Neither outcome is one an empty answer should be able
      # to select, so both now require the operator to say which they mean. This
      # is the same refusal the no-terminal branch below already makes, and it is
      # why that branch is no longer a special case.
      cr_error "schema drift detected and this deploy states no intent for the database."
      echo "Choose one explicitly and re-run:" >&2
      if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
        # Production has exactly two modes, code-only and --all-data.
        echo "  bash deploy_to_aws.sh --target production -k" >&2
        echo "                                   ship code only, leaving the deployed DB alone" >&2
        echo "  bash deploy_to_aws.sh --target production --all-data" >&2
        echo "                                   rebuild and REPLACE the deployed DB" >&2
        echo "Once production is live it is never rebuilt: apply the schema change as a" >&2
        echo "numbered migration (scripts/deploy-migrate.sh) instead." >&2
      else
        echo "  bash deploy_to_aws.sh -k         ship code only, leaving the deployed DB alone" >&2
        echo "  bash deploy_to_aws.sh --from-csv rebuild and REPLACE the deployed DB" >&2
        echo "  bash deploy_to_aws.sh --public-data" >&2
        echo "                                   staging, without the private checkout: rebuild" >&2
        echo "                                   from public inputs only and REPLACE the DB" >&2
      fi
      echo "" >&2
      echo "Code-only against a drifted schema is expected to crash at runtime; the rebuild" >&2
      echo "destroys the deployed database. Neither is a safe default, which is why there" >&2
      echo "is no longer one." >&2
      exit 1
    elif [[ -r /dev/tty ]]; then
      # Explicit -k: operator deliberately chose code-only. Confirm, default no.
      echo "  Typing APPLY ships this code onto the deployed database as it is, whose" >&2
      echo "  schema differs from schema.sql; the warning above says where that breaks." >&2
      echo "  Anything else stops the deploy, with nothing deployed." >&2
      load_confirm
      if ! confirm_from_tty "  Type APPLY to deploy code only despite the drift: " APPLY; then
        cr_error "a code-only deploy onto a drifted schema was declined; nothing was deployed."
        if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
          echo "Aborted. Apply the schema change as a numbered migration" >&2
          echo "  (scripts/deploy-migrate.sh), or, before go-live, run a rebuild deploy" >&2
          echo "  (bash deploy_to_aws.sh --target production --all-data)." >&2
        else
          echo "Aborted. Run a rebuild deploy (bash deploy_to_aws.sh --from-csv, or --public-data" >&2
          echo "  on staging without the private checkout), or set" >&2
          echo "  FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT=1 to ship code-only despite drift." >&2
        fi
        exit 1
      fi
    else
      # Non-interactive and not acked: refuse rather than silently ship a crash.
      cr_error "schema drift detected and no TTY to confirm."
      if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
        echo "Recommendation: apply the schema change as a numbered migration" >&2
        echo "  (scripts/deploy-migrate.sh), or, before go-live, run a rebuild deploy" >&2
        echo "  (bash deploy_to_aws.sh --target production --all-data)." >&2
      else
        echo "Recommendation: run a rebuild deploy (bash deploy_to_aws.sh --from-csv, or --public-data" >&2
        echo "  on staging without the private checkout), or set" >&2
        echo "  FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT=1 to ship code-only anyway, or" >&2
        echo "  FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK=1 to skip this check." >&2
      fi
      exit 1
    fi
  fi
fi

# -----------------------------------------------------------------------------
# Pre-deploy summary. No paths, no secrets; just mode + target + host IP.
# Helps the operator catch a wrong DEPLOY_TARGET before the deploy proceeds.
# -----------------------------------------------------------------------------
# To stderr, for the reason both leaves send their own banners there: the
# production origin address is deliberately not public, because the host's web
# port is scoped to the CDN's origin ranges and publishing the address gives away
# what that scoping withholds. Standard output is what a wrapper, a
# continuous-integration job or an agent session captures, and this summary runs
# before the leaves do, so moving only their banners left the address reaching the
# capture anyway through the very first thing an operator runs. The operator still
# sees every line, because a terminal receives both streams.
echo "──────────────────────────────────────────────────────────" >&2
echo "  Deploy mode:    $*" >&2
echo "  Target alias:   $DEPLOY_TARGET" >&2
echo "  Resolved host:  $RESOLVED_HOST" >&2
echo "──────────────────────────────────────────────────────────" >&2

# Hand the host password to the orchestrator on stdin instead of as a positional
# arg. argv-leak hardening: the password never appears in any process's argv on
# the operator workstation, and everything downstream reads exactly one line
# (require_operator_stdin in scripts/lib/host-env-remote.sh), so a typed line and
# a file's first line are interchangeable.
#
# Production sends the typed value through a process substitution, which is a pipe
# on every bash. A here-string is the obvious shorthand and is avoided here because
# its backing store is not guaranteed: bash before 5.1 wrote every here-document to
# a temp file, and 5.1 still falls back to one above a size threshold (measured on
# 5.1.16: a short value gets a pipe, 64 KB gets /tmp/sh-thd.XXXXXX, unlinked but on
# disk). A password is short, so today's bash would keep it in a pipe either way;
# the point is that the guarantee comes from the construct rather than from the
# version and the length, and this is not a value to make that bet about.
# The variable is unset as soon as the orchestrator has returned, so it does not
# outlive the handoff.
#
# The orchestrator runs as a child, never exec'd into: an exec would end this
# process without its exit handling, so the closing report, which lists every
# problem the orchestrator and the leaves met, would never print. The child keeps
# the terminal, so the leaves' production gates still see one.
#
# PROD_MEDIA_ARGS carries the media intent the production gate asked for, appended
# rather than substituted: an operator who named one of the media flags themselves
# never reached that question, so the array is empty and the arguments are exactly
# what they typed.
_orchestrator_rc=0
if (( PROD_PASSWORD_TYPED == 1 )); then
  bash "$ORCHESTRATOR" "$@" "${PROD_MEDIA_ARGS[@]+"${PROD_MEDIA_ARGS[@]}"}" \
    < <(printf '%s\n' "$_PROD_SUDO_PASS") || _orchestrator_rc=$?
  unset _PROD_SUDO_PASS
else
  bash "$ORCHESTRATOR" "$@" "${PROD_MEDIA_ARGS[@]+"${PROD_MEDIA_ARGS[@]}"}" \
    < "$OPERATOR_CREDENTIAL_FILE" || _orchestrator_rc=$?
fi
if (( _orchestrator_rc != 0 )); then
  cr_error "the deploy (scripts/deploy-to-aws.sh) exited ${_orchestrator_rc}"
  exit "$_orchestrator_rc"
fi
cr_finish
