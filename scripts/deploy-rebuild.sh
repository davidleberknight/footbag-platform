#!/usr/bin/env bash
# ============================================================================
# WARNING: DESTRUCTIVE STAGING / DEV DATABASE DEPLOY
#
# This script ALWAYS BLOWS AWAY the current live database on the target host
# and replaces it with a freshly rebuilt database/footbag.db from your local
# working tree.
#
# It is intended ONLY for the current testing / development phase of this
# project, where staging data is disposable and schema changes are frequent.
#
# DO NOT use this script once the project reaches the point where live data
# on the host must be preserved. At that point, use scripts/deploy-migrate.sh
# instead.
#
# This script preserves only:
#   - /srv/footbag/env
#
# This script intentionally destroys and replaces:
#   - the live SQLite database at the path specified by FOOTBAG_DB_PATH in
#     /srv/footbag/env
#
# If you are not absolutely sure that replacing the host database is correct,
# STOP and do not run this script.
#
# Every run ends with one closing report (scripts/lib/closing-report.sh) listing
# every error and warning it met, the guards' and the host half's included: they
# report through scripts/lib/closing-report-remote.sh, sent ahead of them on the
# same stream. Run by the orchestrator, the report folds into the one the
# operator's entry point prints.
# ============================================================================

set -euo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"
# run_post_deploy_smoke.
# shellcheck source=lib/post-deploy-smoke.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/post-deploy-smoke.sh"

usage() {
  cat <<'USAGE'
Usage (staging only): < ~/AWS/DEV_TESTER_HOST.txt bash scripts/deploy-rebuild.sh

That file is a dev-and-tester's own named account's staging sudo password. An
administrator, whose alias connects as the shared footbag account, reads
~/AWS/AWS_OPERATOR.txt instead; a run started without the redirect names the one
it needs.

A production run has no direct form. It goes through deploy_to_aws.sh, which asks
for the typed confirmation and takes the host password at the terminal; this
script refuses a production target when no terminal is attached.

Internal leaf script. End users should run `bash deploy_to_aws.sh` — the
orchestrator threads the resolved choices to this script via env vars.

Reads sudo password from stdin (line 1).

WARNING:
  This script DESTROYS the current host database and replaces it with a
  freshly rebuilt local database/footbag.db.
  On staging it ALSO wipes the entire S3 media bucket by default (a fresh
  DB seed leaves the old database's media objects with nothing referencing
  them, so the wipe removes them rather than leaving orphans).
  The script refuses to run on non-staging environments unless KEEP_MEDIA=yes.
  Production media wipes are an out-of-band operator procedure.

Env-var overrides (set by the orchestrator; document for direct invocation):
  SKIP_DB_REBUILD=yes
  SKIP_SMOKE=yes
  CURATOR_SEED=no
  KEEP_MEDIA=yes     Skip the S3 media bucket wipe (DB still replaced).
USAGE
}

if [[ -t 0 ]]; then
  cr_error "must receive sudo password on stdin."
  echo "       Run via: bash deploy_to_aws.sh" >&2
  echo "" >&2
  usage >&2
  exit 1
fi

# Consume the password from stdin into a shell variable. This deploy feeds
# the password to two separate ssh+sudo invocations (image-load and
# remote-half-execute), which can't share a single stdin pipe. Each ssh gets
# the password via `printf` (a bash builtin: no fork, no argv leak). The
# password never appears on any process's argv. Tracing is turned off first,
# whatever the caller asked for: a traced run prints every expansion, the
# password included.
set +x
# A credential file whose only line has no trailing newline still holds the
# password: read returns non-zero at the end of input but keeps what it read,
# and under errexit that status alone would end the deploy with no message.
# Input with nothing at all on it still ends the run here. Errexit is lifted
# around the read rather than the line extended, because the credential gate
# admits the intake only as the bare read line.
set +e
IFS= read -r SUDO_PASS
_intake_rc=$?
set -e
(( _intake_rc == 0 )) || [[ -n "$SUDO_PASS" ]]
unset _intake_rc

REMOTE="${DEPLOY_TARGET:-footbag-staging}"
SKIP_DB_REBUILD="${SKIP_DB_REBUILD:-no}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# Everything this script reads, builds or runs belongs to the checkout it lives in,
# not to wherever the operator happened to be standing. Anchoring the rsync source
# alone left the worse half of the same defect here: the database rebuild, the
# media integrity check and the test preflight were all resolved against the
# caller's directory, so a run from a second checkout could build one database and
# ship another.
cd "$REPO_ROOT"
REMOTE_HALF="${SCRIPT_DIR}/internal/deploy-rebuild-remote.sh"
# Travels ahead of the remote half on the same stream and defines the host-wide
# lock that keeps one database operation at a time on the host.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
# Travels ahead of the remote half on the same stream and declares every host
# value with its owner, plus the sync the remote half calls to write the
# Terraform-published ones. Defines data and functions and runs nothing.
HOST_VALUES_LIB="${SCRIPT_DIR}/lib/host-values.sh"
# Travels the same way and defines the comparison the remote half runs before it
# changes anything: the host's sqlite3, docker, Compose plugin and Amazon Linux
# release against the pins sent below. Mirrors deploy-code.sh.
HOST_TOOL_VERSIONS_LIB="${SCRIPT_DIR}/internal/host-tool-versions-remote.sh"
# The dnf listing parser the host check's package check reads with.
DNF_PARSER_LIB="${SCRIPT_DIR}/internal/dnf-check-update-remote.sh"
# shellcheck source=lib/tool-versions.sh
source "${REPO_ROOT}/scripts/lib/tool-versions.sh"
# shellcheck source=lib/image-transfer.sh
source "${REPO_ROOT}/scripts/lib/image-transfer.sh"
# shellcheck source=lib/host-pin-preflight.sh
source "${REPO_ROOT}/scripts/lib/host-pin-preflight.sh"
# Prepended ahead of the remote half in the root ssh stream: refuses the
# database replace once the host's env carries the post-cutover marker
# (FOOTBAG_CUTOVER_COMPLETE=1), before any live mutation. No bypass flag.
CUTOVER_GUARD="${SCRIPT_DIR}/internal/deploy-rebuild-cutover-guard.sh"
# Also prepended, production targets only: refuses the database replace unless
# the SSM production-live marker reads exactly "false" (fail closed), and
# independently when the on-host database already holds real member accounts.
PROD_LIVE_GUARD="${SCRIPT_DIR}/internal/deploy-rebuild-production-live-guard.sh"
# Travels first of all and defines how the guards and the remote half report
# their problems, so they land in this run's closing report.
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
# Travels just ahead of the remote half and defines the readiness wait it runs
# after the restart, the one every half that starts the stack shares.
READINESS_LIB="${SCRIPT_DIR}/lib/stack-readiness-remote.sh"

# shellcheck source=lib/ssh-known-hosts.sh
source "${REPO_ROOT}/scripts/lib/ssh-known-hosts.sh"

# shellcheck source=lib/initial-admins.sh
source "${REPO_ROOT}/scripts/lib/initial-admins.sh"

# shellcheck source=lib/terraform-output.sh
source "${REPO_ROOT}/scripts/lib/terraform-output.sh"

# Named here rather than relied on through the reader above, which sources it
# for its own use: this script calls aws_profile_ensure directly, and a file
# that calls a function should say where it comes from.
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"

# shellcheck source=lib/terminal.sh
source "${REPO_ROOT}/scripts/lib/terminal.sh"

# A production run stops for a person, and two separate things establish that.
#
# The terminal is the load-bearing one. An acknowledgement variable says a word was
# typed somewhere, once, by somebody, and an operator's shell can hold it and export
# it into a direct invocation of this leaf, which is exactly the unattended run the
# gate exists to refuse. Nothing an operator can export satisfies a terminal, so this
# check is the one a scheduled job, a continuous-integration runner and an agent
# session all fail, whatever they set. The ack check further down carries the other
# half: that the wrapper's typed word was answered for THIS run.
#
# First, ahead of every other precondition, because this one decides whether the run
# is allowed to happen at all. Behind the host-key check it would report a missing
# pin file to a caller who was never entitled to run, which names the wrong problem.
if [[ "$REMOTE" == "footbag-production" ]] && ! terminal_present; then
  cr_error "a production deploy requires a terminal, and none is attached."
  echo "       Run: bash deploy_to_aws.sh" >&2
  echo "       It asks for the typed confirmation and takes the host password at the" >&2
  echo "       terminal. There is no unattended form of a production deploy, and" >&2
  echo "       redirecting a credential file in here does not create one: it supplies" >&2
  echo "       a password without supplying a person." >&2
  exit 1
fi

# The production release rules, as in scripts/deploy-code.sh: a clean tree whose
# HEAD is on the canonical main, CI green on every run for that commit, and no
# skipped verification or safety step. Any rule that fails stops the deploy.
# Staging is not checked against them.
if [[ "$REMOTE" == "footbag-production" ]]; then
  # shellcheck source=lib/production-release-gate.sh
  source "${REPO_ROOT}/scripts/lib/production-release-gate.sh"
  production_release_gate_deploy "$REPO_ROOT" || exit 1
fi

# The pins the host's tools are held to, read before anything is built or
# shipped, exactly as deploy-code.sh reads them: production from the list at the
# tip of main, which the gate above has just fetched, because the host is stepped
# independently of code releases; staging from the working tree's list.
if [[ "$REMOTE" == "footbag-production" ]]; then
  production_main_tool_pins "$REPO_ROOT" SQLITE_VERSION DOCKER_ENGINE_HOST COMPOSE_VERSION AMAZON_LINUX_RELEASE || exit 1
  PIN_SQLITE_VERSION="${PRG_MAIN_PINS[SQLITE_VERSION]}"
  PIN_DOCKER_ENGINE="${PRG_MAIN_PINS[DOCKER_ENGINE_HOST]}"
  PIN_COMPOSE_VERSION="${PRG_MAIN_PINS[COMPOSE_VERSION]}"
  PIN_AMAZON_LINUX_RELEASE="${PRG_MAIN_PINS[AMAZON_LINUX_RELEASE]}"
else
  tool_pins_ok SQLITE_VERSION DOCKER_ENGINE_HOST COMPOSE_VERSION AMAZON_LINUX_RELEASE || exit 1
  tool_pin SQLITE_VERSION;       PIN_SQLITE_VERSION="$TOOL_PIN_VALUE"
  tool_pin DOCKER_ENGINE_HOST;   PIN_DOCKER_ENGINE="$TOOL_PIN_VALUE"
  tool_pin COMPOSE_VERSION;      PIN_COMPOSE_VERSION="$TOOL_PIN_VALUE"
  tool_pin AMAZON_LINUX_RELEASE; PIN_AMAZON_LINUX_RELEASE="$TOOL_PIN_VALUE"
fi

# Staging first, said before this leaf first reaches the host. It has no prompt
# of its own; the reminder is fixed and reads nothing about staging.
if [[ "$REMOTE" == "footbag-production" ]]; then
  production_staging_first_reminder
fi

# SSH connection options. Parallel to scripts/deploy-code.sh; see that file
# for the rationale (verification against the pinned host-key file, fail-fast
# on dead targets, keepalives across the long docker-save and rsync streams that
# also end a session whose host has stopped answering).
require_pinned_known_hosts || exit 1
SSH_OPTS=("${FOOTBAG_SSH_PIN_OPTS[@]}" -o "ConnectTimeout=10" -o "ServerAliveInterval=15" -o "ServerAliveCountMax=4")

# Derive FOOTBAG_ENV from the SSH alias; passed to the remote-half so it can
# fetch the matching /footbag/{env}/secrets/origin_verify_secret from SSM.
# Exact match against the canonical alias names; substring patterns
# (e.g. *prod*) silently accept aliases like footbag-prod or footbag-prd
# that are NOT the canonical names. The deploy_to_aws.sh wrapper allowlists
# DEPLOY_TARGET to the same two values, so anything else here is a bug.
case "$REMOTE" in
  footbag-production) FOOTBAG_ENV="production" ;;
  footbag-staging)    FOOTBAG_ENV="staging"    ;;
  *)
    cr_error "cannot derive FOOTBAG_ENV from REMOTE='$REMOTE'."
    echo "       Expected exactly 'footbag-staging' or 'footbag-production'." >&2
    exit 1
    ;;
esac

# The host confirms it is that environment before anything is built or shipped,
# which matters most here: this run replaces the host's database. The remote
# half checks the same record again on the host, but only after the release and
# the images have crossed. The shared library resets SUDO_PASS when sourced, so
# the line already read is carried across it.
_deploy_sudo_pass="$SUDO_PASS"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
SUDO_PASS="$_deploy_sudo_pass"
unset _deploy_sudo_pass
require_host_is "$REMOTE" "$FOOTBAG_ENV" || exit 1

# The infrastructure this tree's Terraform describes is live before its code and
# database are shipped onto it. Mirrors deploy-code.sh.
# shellcheck source=lib/infra-sync.sh
source "${REPO_ROOT}/scripts/lib/infra-sync.sh"
infra_sync_require "$REPO_ROOT" "$FOOTBAG_ENV" || exit 1

# The second half of the production gate, the first being the terminal check above.
#
# The ack stays beside that check rather than being replaced by it, because the two
# carry different information. The terminal says a person is here. This says the
# wrapper's typed word was answered for THIS run: the wrapper clears the variable on
# entry and sets it only after the word is typed. Together they say a person was
# present and that the person agreed.
if [[ "$FOOTBAG_ENV" == "production" && "${FOOTBAG_PROD_DB_REPLACE_ACK:-}" != "1" ]]; then
  cr_error "production database replacement requires the deploy_to_aws.sh confirmation."
  echo "       Run: bash deploy_to_aws.sh — it asks for the typed confirmation and threads" >&2
  echo "       the acknowledgement through to this leaf. There is no non-interactive form" >&2
  echo "       of that confirmation, and setting the variable by hand does not create one." >&2
  exit 1
fi

# KEEP_MEDIA is threaded by the orchestrator (yes = skip S3 wipe; no = wipe).
# Unset on staging = auto-wipe the S3 media bucket. On non-staging the script
# refuses without KEEP_MEDIA=yes; operator must opt out explicitly. Production
# media wipes are a separate operator procedure run out-of-band, never here.
KEEP_MEDIA="${KEEP_MEDIA:-no}"
if [[ $# -gt 0 ]]; then
  cr_error "deploy-rebuild.sh takes no positional arguments; configure via env vars (see usage)."
  usage >&2
  exit 1
fi

if [[ "$FOOTBAG_ENV" != "staging" && "$KEEP_MEDIA" != "yes" ]]; then
  cr_error "refusing to auto-wipe S3 media on FOOTBAG_ENV=$FOOTBAG_ENV."
  echo "       This script auto-wipes media only on staging. Either:" >&2
  echo "         set KEEP_MEDIA=yes (or pass -W via deploy_to_aws.sh) to rebuild the DB without touching S3, or" >&2
  echo "         use a staging deploy target." >&2
  exit 1
fi

[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote-half: $REMOTE_HALF"
[[ -r "$CUTOVER_GUARD" ]] || cr_die "missing cutover guard: $CUTOVER_GUARD"
[[ -r "$HOST_TOOL_VERSIONS_LIB" ]] || cr_die "missing host tool-version check: $HOST_TOOL_VERSIONS_LIB"
[[ -r "$DNF_PARSER_LIB" ]] || cr_die "missing dnf listing parser: $DNF_PARSER_LIB"
[[ -r "$PROD_LIVE_GUARD" ]] || cr_die "missing production-live guard: $PROD_LIVE_GUARD"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"
[[ -r "$READINESS_LIB" ]] || cr_die "missing readiness library: $READINESS_LIB"
[[ -r "$LOCK_LIB" ]] || cr_die "missing host lock library: $LOCK_LIB"
[[ -r "$HOST_VALUES_LIB" ]] || cr_die "missing host values library: $HOST_VALUES_LIB"
command -v docker >/dev/null || cr_die "docker required locally for image build"

# No `exit` in the awk body, and the last match rather than the first. `exit`
# there closes the pipe while ssh -G is still writing, ssh takes SIGPIPE, and
# pipefail then kills this script with status 141 before the empty-value check
# below can print anything. It survives only because ssh -G's output fits the
# pipe buffer, which makes it a timing bug rather than a dormant one.
HOST_IP=$(ssh -G "$REMOTE" | awk '/^hostname / {print $2}' | tail -1)
LOCAL_DB="$REPO_ROOT/database/footbag.db"

if [[ -z "$HOST_IP" ]]; then
  cr_error "unable to resolve deploy target hostname from ssh config: $REMOTE"
  exit 1
fi

# The staging directory lives in the connecting account's own home, so it is a
# different path for the shared account and for each dev-and-tester's named account.
# Resolve it once here and use that one value for
# the upload and for the root-side promotion, exactly as the code deploy does. The
# root half cannot derive it: it runs as root, so a `~` there names root's home, and
# a literal there names whichever account the literal was written for and locks
# every other account out of this path. The release stamp below is what proves the
# promoted tree, database included, is the one this run wrote. No script names an
# account's home, which a conventions check enforces.
REMOTE_HOME="$(ssh "${SSH_OPTS[@]}" "$REMOTE" 'printf %s "$HOME"' </dev/null)"
# Absolute, not merely non-empty. This captures the remote shell's whole stdout, so
# a host whose profile prints a banner or a version-manager line for a
# non-interactive shell returns that text with the path glued to the end of it.
# Emptiness is the case that never happens; a relative path built from a banner is
# the one that does, and it survives every check downstream because both halves are
# handed the same wrong value and therefore agree.
if [[ -z "$REMOTE_HOME" || "$REMOTE_HOME" != /* ]]; then
  cr_error "could not resolve the home directory of the deploy account on $REMOTE."
  echo "       Refusing rather than guessing: the upload and the promotion must name" >&2
  echo "       the same directory, and a guess that is wrong ships somebody else's" >&2
  echo "       release over the live install, database and all." >&2
  echo "       Expected an absolute path. A host that prints a banner or a version" >&2
  echo "       manager's output for a non-interactive shell returns that text too;" >&2
  echo "       silence it for non-interactive logins and re-run." >&2
  exit 1
fi
REMOTE_RELEASE_DIR="${REMOTE_HOME}/footbag-release"
echo "    staging directory: ${REMOTE_RELEASE_DIR}"

echo "== WARNING: this deploy will REPLACE the live host database from scratch."
# The address goes to stderr, not stdout. ssh-known-hosts.sh records that the
# production origin address is deliberately not public: the host's web port is
# scoped to the CloudFront origin ranges rather than open, so publishing the
# address gives away what that scoping withholds. Deploy stdout is what a wrapper,
# a CI job or an agent session captures; the operator still sees this on a
# terminal.
echo "== Deploy target: $REMOTE ($HOST_IP)" >&2

echo "== Confirming SSH connectivity..."
ssh "${SSH_OPTS[@]}" "$REMOTE" "echo '    SSH OK'" </dev/null

# No test suite runs here. A production deploy ships only a commit whose CI
# check is green, and CI runs the same tests the local run does; a staging
# deploy is preceded by the developer's own ./run_all_tests.sh. The tests never
# touched the database this deploy builds either; the checks on that file are
# further below, and on a production ship they include every data-quality check.

if [[ "$SKIP_DB_REBUILD" != "yes" ]]; then
  echo "== Rebuilding local database from scratch..."
  # Built to be shipped, so the builder leaves out the affordances that only
  # make sense on a developer's own machine. They live in the file and would
  # otherwise travel to the host with it.
  FOOTBAG_DB_FOR_DEPLOY=1 FOOTBAG_DB_PATH="$LOCAL_DB" bash "$REPO_ROOT/scripts/reset-local-db.sh"
else
  echo "== Skipping local DB rebuild (SKIP_DB_REBUILD=yes)"
fi

command -v sqlite3 >/dev/null || {
  cr_die "sqlite3 is required locally"
}

if [[ ! -f "$LOCAL_DB" ]]; then
  cr_die "rebuilt DB not found: $LOCAL_DB"
fi

echo "== Verifying rebuilt local DB..."
grep -qx 'ok' <<< "$(sqlite3 "$LOCAL_DB" 'PRAGMA integrity_check;')" || {
  cr_die "local rebuilt DB failed integrity_check"
}

grep -qx '1' <<< "$(sqlite3 "$LOCAL_DB" \
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_person_club_affiliations';")" || {
  cr_die "local rebuilt DB is missing table legacy_person_club_affiliations"
}

# Prove the outcome rather than the invocation. The build leaves the developer-only
# configuration out when it is told the database is destined for a host, but this
# path also ships a database it did not build (SKIP_DB_REBUILD=yes), and such a
# file carries whatever the developer's own run put in it. The row lives in the
# file and would travel to the host, where every poll costs work and a log line
# for an affordance only a developer watching a local page benefits from.
_dev_only_rows="$(sqlite3 "$LOCAL_DB" \
  "SELECT count(*) FROM system_config WHERE id = 'cfg_dev_outbox_poll';")"
if [[ "${_dev_only_rows}" != "0" ]]; then
  cr_error "$LOCAL_DB carries developer-only configuration and must not be shipped."
  echo "  The fast local outbox poll (system_config id 'cfg_dev_outbox_poll') is in the file." >&2
  echo "  Rebuild through the orchestrator, which builds without it:" >&2
  echo "    bash deploy_to_aws.sh --from-csv" >&2
  exit 1
fi
unset _dev_only_rows

# The shipped database carries whatever the build produced, member intake
# included: --all-data applies the real member rows as part of the full migration
# load. A destructive production database replace runs only under the wrapper's
# typed confirmation (deploy_to_aws.sh), and a production ship also refuses a
# database with no member load or failing any data-quality check, judged below
# once the last seed has written the file.

# Curator seed: refresh media_items rows in the local DB from the
# /curated/**/*.meta.json sidecars, and build the curated media set those rows
# name into .curated-build/. That folder is the ONLY media the deploy ships to
# S3; the local s3-adapter-local store (dev stand-in for the bucket) is never
# shipped. Idempotent (DELETE + INSERT OR REPLACE pattern in seed_fh_curator.py).
# Runs by default so every deploy that ships a DB picks up the latest
# sidecars; CURATOR_SEED=no skips it and the DB still ships.
# .curated-build/ is also the local app's curated store, and the local DB is the
# one the app serves, so the folder is refreshed in place and never removed: the
# library seeds into scratch and mirrors a finished seed over it. The name is
# fixed: the rsync include below is the anchored literal /.curated-build/***, and
# the remote half names the same path three times, including the --delete
# exclude that protects the live tree.
if [[ "${CURATOR_SEED:-yes}" != "no" ]]; then
  echo "== Building curator media from /curated → .curated-build (sidecars → media_items)..."
  # shellcheck source=lib/seeder-env.sh
  source "${REPO_ROOT}/scripts/lib/seeder-env.sh"
  seeder_env_ensure "$REPO_ROOT" || exit 1
  # shellcheck source=lib/curated-media-build.sh
  source "${REPO_ROOT}/scripts/lib/curated-media-build.sh"
  curated_media_build "$REPO_ROOT" "$LOCAL_DB" || exit 1
else
  echo "== Skipping curator seed (CURATOR_SEED=no)"
fi

# Email-template seed: reconcile email_templates against the committed
# /curated/email_templates/ sidecars. Runs here as well as inside the DB
# rebuild so a SKIP_DB_REBUILD=yes deploy still ships the latest template
# wording. Idempotent (key-stable INSERT OR REPLACE + orphan cleanup).
echo "== Seeding email templates from /curated/email_templates..."
_venv="${REPO_ROOT}/scripts/.venv"
# shellcheck source=lib/seeder-env.sh
source "${REPO_ROOT}/scripts/lib/seeder-env.sh"
seeder_env_ensure "$REPO_ROOT" || exit 1
"${_venv}/bin/python3" "${REPO_ROOT}/scripts/seed_email_templates.py" --db "${LOCAL_DB}"

# Production ships only a database that passes every data-quality check and
# carries no development residue, judged here because nothing after this point
# writes the file and nothing before it has reached the host. Staging is held to
# none of it.
if [[ "$REMOTE" == "footbag-production" ]]; then
  # shellcheck source=lib/shipped-db-checks.sh
  source "${REPO_ROOT}/scripts/lib/shipped-db-checks.sh"
  shipped_db_checks "$REPO_ROOT" "$LOCAL_DB" || exit 1
fi

# Seal the database for upload, after the last step that writes it. The upload
# carries the main file only, so every page must be in it: a checkpoint that
# another connection blocks means the file on disk is not the whole database,
# and a copy taken while another process writes it arrives torn. A write that
# lands after the seal changes the fingerprint, which the host half refuses. The integrity check is repeated because the steps since
# the first one wrote the file. The fingerprint goes to the host half, which
# refuses an upload that does not match it before it stops the service.
echo "== Sealing the database for upload..."
_checkpoint="$(sqlite3 "$LOCAL_DB" 'PRAGMA wal_checkpoint(TRUNCATE);')" || {
  cr_die "could not checkpoint $LOCAL_DB before upload"
}
if [[ "${_checkpoint%%|*}" != "0" ]]; then
  cr_die "another process holds $LOCAL_DB open (checkpoint returned ${_checkpoint}); stop it (a dev server or a test run) and re-run the deploy"
fi
grep -qx 'ok' <<< "$(sqlite3 "$LOCAL_DB" 'PRAGMA integrity_check;')" || {
  cr_die "$LOCAL_DB failed integrity_check after the last local write"
}
SHIPPED_DB_SHA256="$(sha256sum "$LOCAL_DB" | cut -d' ' -f1)"

echo "== Preparing remote upload directory..."
ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "rm -rf '$REMOTE_RELEASE_DIR' && mkdir -p '$REMOTE_RELEASE_DIR'" </dev/null

echo "== Rsyncing source to host..."
# /.curated-build/*** ships only when SYNC_MEDIA=yes, which deploy-to-aws.sh sets
# for -m/--sync-media and, unless --no-media, for any rebuild that replaces the
# database. When off or unset (e.g. this script
# invoked directly), RELEASE_DIR carries no /.curated-build and the remote-half
# S3 sync is a no-op, leaving the live bucket untouched. The curator seed step
# (sidecar -> media_items rows) is governed separately by CURATOR_SEED and ships
# with the DB regardless.
RSYNC_INCLUDES=(
  --include='/.dockerignore'
  --include='/docker/***'
  --include='/ifpa/***'
  --include='/src/***'
  --include='/ops/***'
  --include='/scripts/'
  --include='/scripts/backup-db.sh'
  --include='/scripts/cutover-marker.sh'
  --include='/scripts/take-pre-cutover-snapshot.sh'
  --include='/scripts/assert-no-erasure-replay-pending.sh'
  --include='/scripts/container-monitor.sh'
  --include='/scripts/crash-loop-breaker.sh'
  --include='/scripts/burst-monitor.sh'
  --include='/scripts/restore-test.sh'
  --include='/scripts/lib/'
  --include='/scripts/lib/closing-report.sh'
  --include='/scripts/lib/closing-report-remote.sh'
  --include='/scripts/lib/verdict-banner.sh'
  --include='/scripts/internal/'
  --include='/scripts/internal/install-cwagent-remote.sh'
  --include='/package.json'
  --include='/package-lock.json'
  --include='/tsconfig.json'
  --include='/database/'
  --include='/database/footbag.db'
)
if [[ "${SYNC_MEDIA:-no}" == "yes" ]]; then
  RSYNC_INCLUDES+=(
    --include='/.curated-build/***'
  )
fi
rsync -av --delete -e "ssh ${SSH_OPTS[*]}" \
  "${RSYNC_INCLUDES[@]}" \
  --exclude='*' \
  "$REPO_ROOT/" "$REMOTE:$REMOTE_RELEASE_DIR/" </dev/null

# Stamp the uploaded tree with an identifier only this run knows, and send the same
# value to the root half, which refuses to promote a tree carrying anything else.
# Written after the upload, so a transfer that died part way leaves a directory the
# root half will not promote. It matters more here than on the code path: this
# promotion replaces the live database as well as the code, so a tree that is real
# but is not this run's costs the data too. It is not a lock and does not pretend
# to be one; it answers "is this tree mine", which one operator can get wrong alone.
RELEASE_STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}"
ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "printf '%s\n' '$RELEASE_STAMP' > '$REMOTE_RELEASE_DIR/.release-stamp'" </dev/null

# ── Build images locally (workstation, where memory is plentiful) ──────────
# The host (Lightsail nano_3_0, 512 MB) cannot fit a parallel npm ci build.

echo "== Building Docker images locally (workstation)..."
# Build with the base compose only. The prod overlay is runtime-only (mounts,
# memory limits, env that lives in /srv/footbag/env on the host) and would
# fail interpolation here on the workstation. Image content is identical.
#
# Dev/staging images bake `dist/testkit/` and `dist/dev-bootstrap/` (the persona
# harness and the register-allowlist bootstrap); production images set
# INCLUDE_DEV_SHORTCUTS=0 (overriding the base compose default of 1) so those
# dev/staging-only subtrees are absent from the production container.
if [[ "$FOOTBAG_ENV" == "production" ]]; then
  export INCLUDE_DEV_SHORTCUTS=0
fi
# Every value the base compose hard-requires via ${VAR:?} has to be present for
# `docker compose build`, because compose interpolates the whole file before
# building, even though none of these is ever baked into an image. Both are
# runtime-only: the worker-to-web channel secret and the cookie signing key both
# live in /srv/footbag/env on the host and are injected at container start.
# The placeholders are deliberately short and obviously fake, so that if one ever
# did reach a real boot the application's own guards refuse it rather than
# accepting a weak value. Keep this list equal to the ${VAR:?} set in
# docker/docker-compose.yml; a test pins that.
( cd "$REPO_ROOT" \
    && INTERNAL_EVENT_SECRET=build-time-placeholder-unused \
       SESSION_SECRET=build-time-placeholder-unused \
       docker compose \
    -f docker/docker-compose.yml \
    build )

# Images built on another processor cannot start on the hosts, so refuse here,
# before anything is sent. Mirrors deploy-code.sh.
require_images_for_hosts || exit 1
if [[ "$FOOTBAG_ENV" == "production" ]]; then
  require_no_testkit_in_images || exit 1
fi

# Capture layer DiffIDs (RootFS.Layers) for end-to-end integrity verification:
# the remote-half inspects the loaded images and exits non-zero if either layer
# list does not match. DiffIDs are sha256 of the uncompressed layer tars and
# survive save/load regardless of daemon version skew between workstation and
# host. .Id is fragile because each daemon may re-serialize the image config
# JSON, producing a benign hash difference on identical content.
WEB_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-web 2>/dev/null) || {
  cr_die "docker image inspect failed for docker-web (build did not produce expected image)"
}
WORKER_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-worker 2>/dev/null) || {
  cr_die "docker image inspect failed for docker-worker"
}
IMAGE_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-image 2>/dev/null) || {
  cr_die "docker image inspect failed for docker-image"
}

# ── Transfer Docker images to host (rsync of a docker save archive) ────────
# Pre-transfer optimization (mirrors deploy-code.sh): skip the transfer when the
# host already has images with identical RootFS DiffIDs. Operator's footbag
# user is in the host's docker group; no sudo needed for `docker image inspect`.
echo "== Comparing local image RootFS DiffIDs against host..."
REMOTE_WEB_LAYERS=$(ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-web 2>/dev/null" \
  </dev/null || true)
REMOTE_WORKER_LAYERS=$(ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-worker 2>/dev/null" \
  </dev/null || true)
REMOTE_IMAGE_LAYERS=$(ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-image 2>/dev/null" \
  </dev/null || true)
if [[ -n "$WEB_IMAGE_LAYERS" && -n "$WORKER_IMAGE_LAYERS" && -n "$IMAGE_IMAGE_LAYERS" \
   && "$WEB_IMAGE_LAYERS"    == "$REMOTE_WEB_LAYERS" \
   && "$WORKER_IMAGE_LAYERS" == "$REMOTE_WORKER_LAYERS" \
   && "$IMAGE_IMAGE_LAYERS"  == "$REMOTE_IMAGE_LAYERS" ]]; then
  echo "== Image RootFS DiffIDs match host; skipping the Docker image transfer."
else
  # The host's tools are compared with the pins before anything is sent, so a
  # host the host half would refuse for them costs no transfer and no load. A
  # refusal after the load puts the previous images back (see the host half below).
  if ! check_host_pins_before_images; then
    echo "       Nothing was deployed. Re-run scripts/bootstrap-host.sh for this host, or" >&2
    echo "       step its release with scripts/step-amazon-linux.sh, then deploy again." >&2
    exit 1
  fi
  echo "== Transferring Docker images to host (only the changed parts are sent)..."
  # Reclaim host disk before the load. Each deploy loads a fresh :latest and
  # leaves the previous image dangling; left unchecked these orphans and build
  # cache fill the disk until `docker load` fails with "no space left on device".
  # This runs the reclaim automatically rather than leaving it to the operator.
  # Best-effort: a reclaim failure must not abort the deploy.
  #
  # Scoped deliberately, and NOT `docker system prune -af`. That form removes
  # stopped containers first and then every image no container references, so the
  # claim that the running stack's images are kept holds only while the stack is
  # up. This script takes the stack down to rebuild, which is exactly the window
  # where the broad form deletes the current release's images and a transfer
  # failing mid-stream leaves nothing to restart from. `image prune` without -a
  # takes only dangling images, which is what the previous :latest becomes, and
  # cannot touch a tagged image whatever the container state; `builder prune`
  # takes the build cache. Neither removes a container. A failure is a warning in
  # the closing report carrying the tool's own message, so a host whose disk was
  # not reclaimed is said so at the end rather than once in the middle.
  echo "== Reclaiming host disk (journal vacuum + dangling images + build cache)..."
  # Each step runs under the remote report library's crr_run, so a failing one
  # is marked with the tool's own last line and reaches the report that way: the
  # session itself is privileged, so nothing else it prints is written down.
  reclaim_host_disk() {
    {
      printf '%s\n' "$SUDO_PASS"
      cat "$REMOTE_REPORT_LIB"
      printf '%s\n' \
        'crr_run "journal vacuum" -- journalctl --vacuum-time=7d' \
        'crr_run "dangling images" -- docker image prune -f' \
        'crr_run "build cache" -- docker builder prune -af' \
        'crr_finish'
    } | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash'
  }
  cr_tolerate_marked "host disk reclaim on $REMOTE (the deploy continued)" -- reclaim_host_disk
  send_images_to_host
fi

# The FOOTBAG_DEV_INITIAL_ADMIN_EMAILS value for the permanent dev/staging
# register-allowlist bootstrap. The shared library owns the path, the parsing
# rules and the production refusal; both deploy wrappers reach it the same way
# so the two cannot drift apart. An empty value is a valid answer and clears the
# env var on staging, so a stale list cannot survive the operator emptying it.
INITIAL_ADMIN_EMAILS_CSV="$(resolve_initial_admin_emails_csv "$REPO_ROOT" "$REMOTE")"
# The list belongs to the maintainers, and its file lives in their private
# checkout. A deploy from a machine without that checkout has no say in it, so
# it leaves the host's list exactly as it is rather than writing an empty one.
INITIAL_ADMIN_MANAGED="no"
initial_admin_list_managed "$REPO_ROOT" && INITIAL_ADMIN_MANAGED="yes"
if [[ "$INITIAL_ADMIN_MANAGED" == "no" && "$REMOTE" != "footbag-production" ]]; then
  echo "== No private checkout here, so the host's initial-admin list is left as it is."
fi

# Deploy provenance, same shape the code-only path records. This deploy rsyncs
# the local working tree, not a tagged artifact, so the commit alone understates
# what shipped. It matters more here than on the code-only path, not less: this
# is the deploy that replaces the database, so it is the one after which "what is
# running, and what produced this data" is hardest to reconstruct from anything
# else. The dirty list is capped because it is a breadcrumb, not a diff.
DEPLOY_COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
# `sed -n '1,40p'` rather than `head -40`: head closes the pipe the moment it
# has its forty lines, which hands SIGPIPE to cut and to git, and pipefail then
# makes the whole assignment exit 141 and abort the deploy under set -e. It only
# bites when the tree carries more than forty dirty paths, so it lay dormant for
# as long as deploys ran from a nearly clean checkout. sed reads to end of input.
DEPLOY_DIRTY_PATHS="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null | cut -c4- | sed -n '1,40p' | paste -sd, -)"
DEPLOY_DIRTY_COUNT="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
# Past the cap the list is short, and a short list reads exactly like a complete
# one. Whoever reconstructs what produced an artifact has to be told the record
# is partial, not left to notice by counting commas against the dirty total.
if [[ "$DEPLOY_DIRTY_COUNT" -gt 40 ]]; then
  DEPLOY_DIRTY_PATHS="${DEPLOY_DIRTY_PATHS},+$((DEPLOY_DIRTY_COUNT - 40)) more not listed"
fi
# This is the only deploy that reseeds email_templates from the sidecars, so it
# is the only one that can say which wording the environment now holds. Recorded
# beside the commit so the bring-up status view can tell a stale rendering from a
# current one without reading the deployed database.
# shellcheck source=lib/email-template-digest.sh
source "${REPO_ROOT}/scripts/lib/email-template-digest.sh"
EMAIL_TEMPLATE_DIGEST="$(email_template_digest "${REPO_ROOT}/curated/email_templates" || echo unknown)"
# Who acted: the host account the alias connects as, plus the job-role session
# name where this run acts as FootbagDevTester, as scripts/deploy-code.sh records.
DEPLOY_ACTOR_ACCOUNT="$(ssh -G "$REMOTE" 2>/dev/null | awk '/^user / {print $2}' | tail -1)" || DEPLOY_ACTOR_ACCOUNT=""
DEPLOY_PROVENANCE="commit=$DEPLOY_COMMIT dirty=$DEPLOY_DIRTY_COUNT paths=${DEPLOY_DIRTY_PATHS:-none} email_templates=$EMAIL_TEMPLATE_DIGEST actor=${DEPLOY_ACTOR_ACCOUNT:-unknown}${FOOTBAG_ACTING_AS_PERSON:+ actor_session=${FOOTBAG_ACTING_AS_PERSON}}"
echo "== Shipping working tree at commit $DEPLOY_COMMIT with $DEPLOY_DIRTY_COUNT uncommitted path(s)."
if [[ "$DEPLOY_DIRTY_COUNT" != "0" ]]; then
  echo "    uncommitted: ${DEPLOY_DIRTY_PATHS}"
fi

echo "== Running remote-as-root rebuild deploy via cat-pipe..."
# printf emits the password line; the EXPECTED_*_IMAGE_LAYERS assignments give
# the remote-half the layer DiffIDs to verify against the docker-loaded images;
# cat appends the remote-half script body. Layer DiffIDs are space-separated
# sha256:[0-9a-f]{64} tokens and contain no shell metacharacters.
#
# The guards' and the host half's problems are read into this run's closing
# report: every line they mark through the report library sent first on the
# stream, and every line printed in the ERROR: or WARNING: form. Their exit status
# still stops this run.
REMOTE_HALF_ERRORS='^[[:space:]]*ERROR:'
REMOTE_HALF_WARNINGS='^[[:space:]]*WARN(ING)?:'
# The half's marked lines, kept so whether it reached the promotion is read from
# what the host said.
HALF_MARKS="$(mktemp)"
cr_cleanup rm -f -- "$HALF_MARKS"
send_remote_half() {
{
  printf '%s\n' "$SUDO_PASS"
  printf 'RELEASE_DIR=%q\n'                  "$REMOTE_RELEASE_DIR"
  printf 'RELEASE_STAMP=%q\n'                "$RELEASE_STAMP"
  printf 'EXPECTED_DB_SHA256=%q\n'           "$SHIPPED_DB_SHA256"
  printf 'EXPECTED_WEB_IMAGE_LAYERS=%q\n'    "$WEB_IMAGE_LAYERS"
  printf 'EXPECTED_WORKER_IMAGE_LAYERS=%q\n' "$WORKER_IMAGE_LAYERS"
  printf 'EXPECTED_IMAGE_IMAGE_LAYERS=%q\n'  "$IMAGE_IMAGE_LAYERS"
  printf 'FOOTBAG_ENV=%q\n'                  "$FOOTBAG_ENV"
  printf 'KEEP_MEDIA=%q\n'                   "$KEEP_MEDIA"
  printf 'SYNC_MEDIA=%q\n'                   "${SYNC_MEDIA:-no}"
  printf 'CURATOR_SEED=%q\n'                 "${CURATOR_SEED:-yes}"
  printf 'DEPLOY_TARGET=%q\n'                "$REMOTE"
  printf 'FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=%q\n' "$INITIAL_ADMIN_EMAILS_CSV"
  printf 'FOOTBAG_DEV_INITIAL_ADMIN_MANAGED=%q\n' "$INITIAL_ADMIN_MANAGED"
  printf 'SEED_TEST_PERSONAS=%q\n'          "${SEED_TEST_PERSONAS:-no}"
  printf 'DEPLOY_PROVENANCE=%q\n'            "$DEPLOY_PROVENANCE"
  printf 'REBOOT_FOLLOWS=%q\n'               "${FOOTBAG_BOOTSTRAP_REBOOT_FOLLOWS:-0}"
  printf 'EXPECTED_SQLITE_VERSION=%q\n'     "$PIN_SQLITE_VERSION"
  printf 'EXPECTED_DOCKER_ENGINE=%q\n'      "$PIN_DOCKER_ENGINE"
  printf 'EXPECTED_COMPOSE_VERSION=%q\n'    "$PIN_COMPOSE_VERSION"
  printf 'EXPECTED_AMAZON_LINUX_RELEASE=%q\n' "$PIN_AMAZON_LINUX_RELEASE"
  # The guards run first inside the root session: on a post-cutover host, a
  # live-marked production, or a production database holding real members,
  # they exit non-zero before the remote half, so nothing live is touched. The
  # tool-version helper defines one function and runs nothing. The report
  # library goes ahead of them all, because the guards report through it.
  cat "$REMOTE_REPORT_LIB" "$LOCK_LIB" "$CUTOVER_GUARD" "$PROD_LIVE_GUARD" "$DNF_PARSER_LIB" "$HOST_TOOL_VERSIONS_LIB" "$HOST_VALUES_LIB" "$READINESS_LIB" "$REMOTE_HALF"
} | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash' | cr_keep_marked "$HALF_MARKS"
}
# From here the host can be changed, so the verdict can no longer say that
# nothing was deployed if the run stops.
cr_fact host-half-started
host_half_rc=0
cr_run_marked --errors "$REMOTE_HALF_ERRORS" --warnings "$REMOTE_HALF_WARNINGS" \
  "host half on $REMOTE" -- send_remote_half || host_half_rc=$?
if (( host_half_rc != 0 )); then
  # A half or guard that stopped before promoting leaves the release it refused
  # tagged :latest, which the service starts from on its next restart.
  if [[ "${IMAGES_LOADED_THIS_RUN:-0}" == 1 ]]; then
    restore_images_after_refusal "$host_half_rc" "$HALF_MARKS"
  fi
  exit 1
fi
cr_fact release-live

# Smoke runs against the address the host records it serves (its
# PUBLIC_BASE_URL), asked of the host again now, after the deploy synced it from
# Terraform, or its smoke address while it is given www before www reaches the
# platform. Mirrors deploy-code.sh.
require_host_is "$REMOTE" "$FOOTBAG_ENV" || exit 1
smoke_url="$(post_deploy_smoke_address "$HOST_PUBLIC_BASE_URL" "$HOST_SMOKE_BASE_URL")"

if [[ "${SKIP_SMOKE:-no}" == "yes" ]]; then
  echo "== Skipping post-deploy smoke check (SKIP_SMOKE=yes)"
  cr_warn "the post-deploy smoke checks were skipped (SKIP_SMOKE=yes)"
  cr_unproved "the site answering after this deploy: the smoke checks were skipped"
elif [[ -z "$smoke_url" ]]; then
  # A deploy must never complete with smoke silently skipped; SKIP_SMOKE=yes is
  # a staging-only override, refused on production by the release gate.
  cr_error "$REMOTE records no PUBLIC_BASE_URL, so the deploy cannot be"
  echo "       smoke-checked and will not report itself as done." >&2
  echo "       The deploy syncs it from /footbag/$FOOTBAG_ENV/app/public_base_url, which" >&2
  echo "       Terraform publishes once CloudFront is enabled; apply the tree and redeploy." >&2
  exit 1
else
  if ! run_post_deploy_smoke "$smoke_url" "$FOOTBAG_ENV"; then
    echo "Inspect the host logs over the pinned connection: bash scripts/host-diagnostics.sh --target $FOOTBAG_ENV web-logs 200" >&2
    exit 1
  fi
  cr_proved "the route smoke and the security smoke probes passed against $smoke_url"
fi

# Media integrity gate. The rebuild reseeded curated media and minted
# content-addressed storage keys, and the bytes reach the bucket only through
# the media sync. Those are two operations against two systems, and nothing else
# compares them: a row whose object never arrived renders as a 404 on the live
# site with no error anywhere in this deploy. It runs whether or not this deploy
# synced media, because the rows ship with the database either way: a deploy
# without the sync is exactly the one that can ship a new clip whose bytes are
# not in the bucket. The checker resolves every stored-bytes reference through the same
# storage adapter the app uses, so it answers the only question that matters here,
# which is whether the site can actually serve what the database now claims.
#
# The database it reads is the local one this deploy just built and shipped, which
# is byte-identical to the one now installed on the host, so this is a true check
# of the deployed state without needing tooling on the host.
#
# Test seam: DEPLOY_MEDIA_CHECK_CMD replaces the checker, announced on stderr.
MEDIA_CHECK_CMD="${DEPLOY_MEDIA_CHECK_CMD:-$REPO_ROOT/scripts/check-media-integrity.sh}"
if [[ -n "${DEPLOY_MEDIA_CHECK_CMD:-}" ]]; then
  echo "SYNTHETIC: media integrity check replaced by DEPLOY_MEDIA_CHECK_CMD=$DEPLOY_MEDIA_CHECK_CMD" >&2
fi
echo "== Verifying media integrity against the $FOOTBAG_ENV bucket ..."
tf_output_read "$REPO_ROOT/terraform/$FOOTBAG_ENV" media_bucket_name || true
MEDIA_BUCKET="$TF_OUTPUT_VALUE"
if [[ -z "$MEDIA_BUCKET" ]]; then
  cr_error "could not read media_bucket_name from terraform/$FOOTBAG_ENV."
  echo "       The rows this deploy shipped reference objects it cannot verify." >&2
  tf_output_explain "terraform/$FOOTBAG_ENV" media_bucket_name
  echo "" >&2
  echo "       Then re-run the check:" >&2
  echo "         MEDIA_STORAGE_ADAPTER=s3 MEDIA_STORAGE_S3_BUCKET=<bucket> \\" >&2
  echo "           CLOUDFRONT_DISTRIBUTION_ID=<id> AWS_REGION=<region> \\" >&2
  echo "           bash $REPO_ROOT/scripts/check-media-integrity.sh" >&2
  exit 1
fi

# The S3 backend refuses to boot without the distribution it clears deleted
# files from. The check only reads, so it never clears anything, but it boots
# the same backend the site runs.
tf_output_read "$REPO_ROOT/terraform/$FOOTBAG_ENV" cloudfront_distribution_id || true
MEDIA_DISTRIBUTION_ID="$TF_OUTPUT_VALUE"
if [[ -z "$MEDIA_DISTRIBUTION_ID" ]]; then
  cr_error "could not read cloudfront_distribution_id from terraform/$FOOTBAG_ENV."
  echo "       The rows this deploy shipped reference objects it cannot verify." >&2
  tf_output_explain "terraform/$FOOTBAG_ENV" cloudfront_distribution_id
  exit 1
fi

# Forcing the check into S3 mode below makes a region mandatory, and the values
# file it loads is a workstation dev file with no reason to carry one. So resolve
# it from the workstation's AWS configuration, the one the media sync uses, and
# refuse here rather than let the check fail to boot: the boot failure exits 1,
# which is the check's code for objects being absent, so the operator was told
# the rows this deploy shipped were broken when nothing had been compared at all.
# The fallback reads the workstation's own AWS configuration, so the identity
# has to be settled for it to read anything. Cheap to ask again: the library
# answers once per run and every terraform read above has already been through
# it.
aws_profile_ensure || exit 1
MEDIA_CHECK_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region 2>/dev/null || true)}}"
if [[ -z "$MEDIA_CHECK_REGION" ]]; then
  cr_error "no AWS region is configured, so the media integrity check cannot run."
  echo "       The rows this deploy shipped reference objects it cannot verify." >&2
  echo "       Give the workstation's AWS profile a region (or export AWS_REGION)," >&2
  echo "       then re-run the check against the bucket:" >&2
  echo "         FOOTBAG_DB_PATH=$LOCAL_DB MEDIA_STORAGE_ADAPTER=s3 \\" >&2
  echo "           MEDIA_STORAGE_S3_BUCKET=$MEDIA_BUCKET AWS_REGION=<region> \\" >&2
  echo "           CLOUDFRONT_DISTRIBUTION_ID=$MEDIA_DISTRIBUTION_ID \\" >&2
  echo "           bash $REPO_ROOT/scripts/check-media-integrity.sh" >&2
  exit 1
fi

# The verdict is the exit code, and the two failures are different news: 1 is a
# real comparison that found objects absent, anything else is a check that never
# reached one. Treating both as the first is what made a crash read as missing
# media, with a remedy that would not have fixed it.
MEDIA_CHECK_STATUS=0
FOOTBAG_DB_PATH="$LOCAL_DB" \
  MEDIA_STORAGE_ADAPTER="s3" \
  MEDIA_STORAGE_S3_BUCKET="$MEDIA_BUCKET" \
  CLOUDFRONT_DISTRIBUTION_ID="$MEDIA_DISTRIBUTION_ID" \
  AWS_REGION="$MEDIA_CHECK_REGION" \
  bash "$MEDIA_CHECK_CMD" || MEDIA_CHECK_STATUS=$?
if (( MEDIA_CHECK_STATUS == 1 )); then
  cr_error "media integrity check failed against s3://$MEDIA_BUCKET."
  echo "       The live database references objects that are not in the bucket, so" >&2
  echo "       those images, posters or videos will 404, or holds a video link outside" >&2
  echo "       YouTube, Vimeo, TikTok and Instagram; the check's output above says which." >&2
  if [[ "${SYNC_MEDIA:-no}" == "yes" ]]; then
    echo "       This deploy synced media, so the sync itself did not deliver them;" >&2
    echo "       the sync output above says why. Re-run the deploy with the sync." >&2
  else
    echo "       This deploy did not sync media. Re-run it with -m / --sync-media" >&2
    echo "       (it rides a rebuild by default; --no-media turns it off)." >&2
  fi
  exit 1
elif (( MEDIA_CHECK_STATUS != 0 )); then
  cr_error "the media integrity check could not run (exit $MEDIA_CHECK_STATUS)."
  echo "       It reached no verdict, so whether the rows this deploy shipped resolve" >&2
  echo "       in s3://$MEDIA_BUCKET is unknown rather than bad. The reason is in the" >&2
  echo "       output above, and re-running the deploy will not change it." >&2
  exit 1
fi
cr_proved "every stored-bytes reference in the shipped database resolves in s3://$MEDIA_BUCKET"

# The host's whole env file, verified after the deploy. Mirrors deploy-code.sh,
# including the DEPLOY_VERIFY_HOST_ENV_CMD test seam.
VERIFY_HOST_ENV_CMD="${DEPLOY_VERIFY_HOST_ENV_CMD:-$REPO_ROOT/scripts/verify-host-env.sh}"
if [[ -n "${DEPLOY_VERIFY_HOST_ENV_CMD:-}" ]]; then
  echo "SYNTHETIC: host env verifier replaced by DEPLOY_VERIFY_HOST_ENV_CMD=$DEPLOY_VERIFY_HOST_ENV_CMD" >&2
fi
echo "== Verifying $REMOTE's env file ..."
# Production's handoff carries the marker, as in deploy-code.sh, so the
# verifier does not ask at the terminal again.
verify_rc=0
if [[ "$FOOTBAG_ENV" == "production" ]]; then
  FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$VERIFY_HOST_ENV_CMD" --target "$FOOTBAG_ENV" \
    < <(printf '%s\n' "$SUDO_PASS") || verify_rc=$?
else
  printf '%s\n' "$SUDO_PASS" | bash "$VERIFY_HOST_ENV_CMD" --target "$FOOTBAG_ENV" || verify_rc=$?
fi
if (( verify_rc != 0 )); then
  cr_error "$REMOTE's env file failed verification after the deploy; each FAIL above names its fix."
  echo "       The release is live, so fix what failed and deploy again." >&2
  exit 1
fi
cr_proved "$REMOTE's env file passed verification after the deploy"

echo
echo "Deploy complete."
# stderr, for the reason given at the target banner above.
echo "Origin: http://$HOST_IP" >&2
echo "Next: the read-only browser check, npm run test:deployed -- --target ${FOOTBAG_ENV}"
# The one outcome of this deploy an operator must not miss is listed in the
# closing report, the last thing the run prints, rather than as a line after the
# completion message that the report would push off the screen. It is what the
# operator asked for, so it is listed as done, not as a warning.
cr_proved "the live database on $REMOTE was replaced from scratch with this run's build"
cr_finish
