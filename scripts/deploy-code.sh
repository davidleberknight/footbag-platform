#!/usr/bin/env bash
# deploy-code.sh
#
# Deploys the current working tree to the Lightsail host DEPLOY_TARGET names
# (staging by default; production through deploy_to_aws.sh, behind the release
# gate).
# Code and images only; the live database is never touched.
#
# Prerequisites:
#   - ~/.ssh/config alias "footbag-staging" configured with User footbag.
#     Nothing below passes a login user, a key or a hostname on the command
#     line, so that alias is the only place the connection is defined.
#   - for staging, ./run_all_tests.sh passed on this tree;
#     for production, the release rules (scripts/verify-production-release.sh
#     previews them), which this script checks again itself before it touches
#     the host, refusing on any that fails
#   - The target host already provisioned and serving. This deploy promotes code
#     and images onto a host that is already standing; it creates no instance,
#     no bucket and no credential, so a first-time environment must be built
#     before this script is any use.
#
# Reads sudo password from stdin (line 1). Run via:
#   bash deploy_to_aws.sh -k
# or, for STAGING only, invoke directly with stdin redirected:
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/deploy-code.sh
#
# Which file holds that password follows the account the alias connects as: the
# shared footbag account reads ~/AWS/AWS_OPERATOR.txt and your own named account
# reads ~/AWS/DEV_TESTER_HOST.txt. A run started without the redirect names the one
# it needs.
#
# Production has no direct form, and redirecting a credential file here does not
# make one: this script refuses a production target unless a terminal is attached
# and the typed word was answered for this run, because the confirmation is a
# person rather than a password. A production run reaches this script one of three
# ways, each of which sets the acknowledgement only after its typed APPLY, and
# the host password arrives on stdin each way: through deploy_to_aws.sh, which
# asks for the typed word and takes the password at the terminal in the same
# gate; through scripts/deploy-migrate.sh, which asks for its own typed APPLY
# and then for the password at the terminal; or through scripts/bootstrap-host.sh,
# which hands the acknowledgement to its one --first-install call.
#
# Skip the post-deploy smoke check (staging only; production refuses it). The
# smoke checks the host's public address (CloudFront, or preview), never the
# direct origin IP, so origin enforcement is no reason to skip it:
#   SKIP_SMOKE=yes ...
#
# Always preserves, by excluding each from the promotion's delete pass:
#   /srv/footbag/env
#   /srv/footbag/db, the database directory the containers mount (the deploy
#     refuses any other FOOTBAG_DB_DIR)
#   /srv/footbag/footbag.db and its -wal and -shm sidecars, the older layout
#   /srv/footbag/media, /srv/footbag/data and /srv/footbag/.curated-build
#   /srv/footbag/snapshots, /srv/footbag/deployed-from and
#     /srv/footbag/.release-stamp
#
# Every run ends with one closing report (scripts/lib/closing-report.sh) listing
# every error and warning it met, the host half's included: the remote half
# reports through scripts/lib/closing-report-remote.sh, sent ahead of it on the
# same stream. Run by the orchestrator, the report folds into the one the
# operator's entry point prints.

set -euo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"
# run_post_deploy_smoke.
# shellcheck source=lib/post-deploy-smoke.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/post-deploy-smoke.sh"

# ── Args / help ───────────────────────────────────────────────────────────────

usage() {
  cat <<'EOF'
Usage: bash deploy_to_aws.sh -k
   or (staging only): < ~/AWS/DEV_TESTER_HOST.txt bash scripts/deploy-code.sh

A production deploy runs only through deploy_to_aws.sh, which asks for the typed
confirmation and takes the host password at the terminal. This script refuses a
production target when no terminal is attached.

Reads sudo password from stdin (line 1).

Skip post-deploy direct-IP smoke check (staging only; production refuses it):
  SKIP_SMOKE=yes ...

--first-install --target <env> (passed by scripts/bootstrap-host.sh only): onto a host with no
database and no running service, promote the release, load the images and
install the unit without starting or enabling it, for the restore that follows.

--accept-older-release (through deploy_to_aws.sh -k --accept-older-release): ship a
release older than production's database, lacking a contraction migration it has
had, as an emergency rollback does. Refused by the host without it.
EOF
}

# Arguments are refused rather than ignored. This script took none and parsed
# none, so `--help` ran a full deploy to whatever DEPLOY_TARGET happened to hold.
#
# --first-install is the one it takes, and only scripts/bootstrap-host.sh passes
# it, for a live production rebuilt onto a fresh instance. Such a host gets its
# database back by restore, and the restore's erasure replay has to run before
# the site serves, in a container of the release. So this mode promotes the
# release, loads and verifies the images and installs the unit, and stops there:
# it neither starts nor enables the service and does not wait for readiness,
# which a host without its database could never reach. The host refuses it while
# it holds a database or a running service, so it can never stand in for a code
# deploy.
#
# It names its host with --target, as every operator command does, because its
# caller is not one of the deploy entry points that hand the environment over in
# DEPLOY_TARGET; a DEPLOY_TARGET naming anything else is refused.
#
# --accept-older-release declares a release older than production's database, one
# lacking a contraction migration the database has had, as an emergency rollback
# does. The host refuses such a release without it.
FIRST_INSTALL=0
FIRST_INSTALL_TARGET=""
ACCEPT_OLDER_RELEASE=0
if [[ $# -gt 0 ]]; then
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --accept-older-release)
      if [[ $# -ne 1 ]]; then
        cr_error "--accept-older-release takes no other argument."
        exit 2
      fi
      ACCEPT_OLDER_RELEASE=1
      ;;
    --first-install)
      FIRST_INSTALL=1
      shift
      if [[ "${1:-}" != "--target" || $# -ne 2 ]]; then
        cr_error "--first-install takes exactly --target <staging|production>."
        exit 2
      fi
      FIRST_INSTALL_TARGET="$2"
      # shellcheck source=lib/host-env-remote.sh
      source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"
      require_target "$FIRST_INSTALL_TARGET" staging production || exit 2
      if [[ -n "${DEPLOY_TARGET:-}" && "$DEPLOY_TARGET" != "footbag-${FIRST_INSTALL_TARGET}" ]]; then
        cr_error "DEPLOY_TARGET names '${DEPLOY_TARGET}', but --target names ${FIRST_INSTALL_TARGET}."
        exit 2
      fi
      ;;
    *)
      cr_error "unknown argument '$1'. This script takes none; deploy_to_aws.sh"
      echo "       runs it with the environment named by its own --target." >&2
      usage >&2
      exit 2
      ;;
  esac
fi
if (( FIRST_INSTALL )) && [[ -n "${MIGRATION_SQL:-}" ]]; then
  cr_error "--first-install installs onto a host with no database, so it carries no migration."
  exit 2
fi

if [[ -t 0 ]]; then
  cr_error "must receive sudo password on stdin."
  echo "       Run via: bash deploy_to_aws.sh -k" >&2
  echo "" >&2
  usage >&2
  exit 1
fi

# Consume the password from stdin into a shell variable. This deploy needs to
# feed the password to two separate ssh+sudo invocations (image-load and
# remote-half-execute), which can't share a single stdin pipe. The variable
# is emitted to each ssh via `printf` (a bash builtin: no fork, no argv leak).
# The password is never placed on any process's argv. Same-uid memory access
# (ptrace, gcore) remains a pre-existing risk independent of this convention.
# Tracing is turned off first, whatever the caller asked for: a traced run
# prints every expansion, the password included.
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
[[ -n "$FIRST_INSTALL_TARGET" ]] && REMOTE="footbag-${FIRST_INSTALL_TARGET}"
SKIP_SMOKE="${SKIP_SMOKE:-no}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# Everything this script reads or runs belongs to the checkout it lives in, not to
# wherever the operator happened to be standing. Anchoring the rsync source alone
# left the other half of the same defect: the smoke checks were still resolved
# against the caller's directory, so a run from elsewhere promoted the release and
# then reported a smoke failure that was really a missing file.
cd "$REPO_ROOT"
REMOTE_HALF="${SCRIPT_DIR}/internal/deploy-code-remote.sh"
# Travels ahead of the remote half on the same stream and defines the host-wide
# lock that keeps one database operation at a time on the host.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
# Travels ahead of the remote half on the same stream and defines the function
# that deletes set-aside database copies once they are more than seven days old,
# the newest of each kind once more than thirty.
PRUNE_LIB="${SCRIPT_DIR}/internal/prune-db-copies.sh"
# Travels the same way and declares every host value with its owner, plus the
# sync the remote half calls to write the Terraform-published ones.
HOST_VALUES_LIB="${SCRIPT_DIR}/lib/host-values.sh"
# Travels the same way and defines the comparison the remote half runs before it
# changes anything: the host's sqlite3, docker, Compose plugin and Amazon Linux
# release against the pins sent below, and every package at that release. The
# dnf listing parser travels ahead of it, since the package check reads one.
HOST_TOOL_VERSIONS_LIB="${SCRIPT_DIR}/internal/host-tool-versions-remote.sh"
DNF_PARSER_LIB="${SCRIPT_DIR}/internal/dnf-check-update-remote.sh"
# Travels the same way and defines the read of the host's migration ledger
# against this release's committed migrations, which production checks before
# anything is promoted: new code must not run on a database missing a migration
# it reads.
RELEASE_LEDGER_LIB="${SCRIPT_DIR}/lib/release-ledger-remote.sh"
# shellcheck source=lib/release-migrations.sh
source "${SCRIPT_DIR}/lib/release-migrations.sh"
RELEASE_MIGRATIONS="$(release_migrations_list "$REPO_ROOT")"
# What the release says about the database's schema, compared by the host half
# with the database it holds, before anything is promoted. On production the
# comparison is always taken there, as root, whatever the entry point managed to
# read, so a deploy started from any script, onto a stopped or a running stack,
# meets it; elsewhere only when the entry point handed it on. A migrating deploy
# expects the difference and a first install has no database, so neither takes
# it. A fingerprint that cannot be built is refused, never sent as empty.
# shellcheck source=lib/release-schema.sh
source "${SCRIPT_DIR}/lib/release-schema.sh"
RELEASE_BASELINE_SUM="$(release_baseline_sum "$REPO_ROOT")"
EXPECTED_SCHEMA_FP=""
if [[ -z "${MIGRATION_SQL:-}" && "$FIRST_INSTALL" != 1 ]]; then
  if [[ "$REMOTE" == "footbag-production" ]]; then
    EXPECTED_SCHEMA_FP="$(release_schema_fp "$REPO_ROOT" 2>&1)" \
      || cr_die "the release's schema could not be read for the host's schema check (${EXPECTED_SCHEMA_FP}). Nothing was deployed."
  else
    EXPECTED_SCHEMA_FP="${FOOTBAG_SCHEMA_FP_ON_HOST:-}"
  fi
fi
# Travels only with a pre-live one-off migration (scripts/deploy-migrate.sh sets
# MIGRATION_ONE_OFF): the database-replacing deploy's own cutover guard, which
# reads both cutover markers on the host, so the remote half can refuse a
# one-off on a post-cutover production before anything is promoted.
CUTOVER_GUARD="${SCRIPT_DIR}/internal/deploy-rebuild-cutover-guard.sh"
# Travels with every deploy and defines the production migration preflight the
# remote half runs before promotion: never a copy, and a one-off only pre-live.
MIGRATION_PREFLIGHT_LIB="${SCRIPT_DIR}/lib/migration-preflight-remote.sh"
# Travels with every deploy and defines the readiness wait the remote half runs
# after the restart, the one every half that starts the stack shares.
READINESS_LIB="${SCRIPT_DIR}/lib/stack-readiness-remote.sh"
MIGRATION_ONE_OFF="${MIGRATION_ONE_OFF:-0}"
if [[ "$MIGRATION_ONE_OFF" == "1" && -z "${MIGRATION_SQL:-}" ]]; then
  cr_die "MIGRATION_ONE_OFF is set but no migration was given; run scripts/deploy-migrate.sh"
fi
ONE_OFF_GUARD=/dev/null
if [[ "$MIGRATION_ONE_OFF" == "1" ]]; then
  [[ -r "$CUTOVER_GUARD" ]] || cr_die "missing cutover guard: $CUTOVER_GUARD"
  ONE_OFF_GUARD="$CUTOVER_GUARD"
fi
# Travels first of all and defines how the remote half reports its problems, so
# they land in this run's closing report.
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"

# shellcheck source=lib/terminal.sh
source "${REPO_ROOT}/scripts/lib/terminal.sh"
# shellcheck source=lib/tool-versions.sh
source "${REPO_ROOT}/scripts/lib/tool-versions.sh"

# A production deploy stops for a person, in every mode, including this one.
#
# What this leaf replaces is the release the public is served, so it is gated the
# same way a database replacement is, even though the database is untouched here.
# The first test is a terminal rather than a word or a variable, and the
# distinction is the point: a leaf that accepted an acknowledgement variable
# instead of a terminal would hand anyone able to export it the unattended run
# this refuses. No environment variable can satisfy a terminal, so a scheduled job,
# a continuous-integration runner and an agent session are all refused here by the
# same check, whatever they set. The acknowledgement checked after it is the
# second half, never a replacement: it says the typed word, which lives in the
# entry points, was answered for this run.
#
# First, ahead of every other precondition, because this one decides whether the run
# is allowed to happen at all. Behind the host-key check it would report a missing
# pin file to a caller who was never entitled to run, which names the wrong problem.
#
# Staging is deliberately not gated. It is fed a credential file with nobody at the
# keyboard by design, and its data is disposable.
if [[ "$REMOTE" == "footbag-production" ]] && ! terminal_present; then
  cr_error "a production deploy requires a terminal, and none is attached."
  echo "       Run: bash deploy_to_aws.sh -k" >&2
  echo "       It asks for the typed confirmation and takes the host password at" >&2
  echo "       the terminal. There is no unattended form of a production deploy," >&2
  echo "       and redirecting a credential file in here does not create one:" >&2
  echo "       it supplies a password without supplying a person." >&2
  exit 1
fi

# The second half of the production gate. The terminal says a person is here;
# this says the typed word was answered for THIS run, by deploy_to_aws.sh, by
# scripts/deploy-migrate.sh, or by scripts/bootstrap-host.sh before its first
# install. Each sets it only after its typed APPLY, and none takes it from the
# shell: the first two clear it on entry, and bootstrap-host.sh hands it to its
# one call alone. So running this leaf directly against production, with a
# credential file redirected in, is refused even at a terminal.
if [[ "$REMOTE" == "footbag-production" && "${FOOTBAG_PROD_DEPLOY_ACK:-}" != "1" ]]; then
  cr_error "a production deploy requires the deploy_to_aws.sh confirmation."
  echo "       Run: bash deploy_to_aws.sh -k" >&2
  echo "       It asks for the typed confirmation and threads the acknowledgement" >&2
  echo "       through to this leaf. A migration deploy goes through" >&2
  echo "       scripts/deploy-migrate.sh, which asks for its own." >&2
  exit 1
fi

# The production release rules: a clean tree whose HEAD is on the canonical
# main, CI green on every run for that commit, and no skipped verification or
# safety step. Checked here as well as in deploy_to_aws.sh, however this leaf was
# reached; any rule that fails stops the deploy. Staging is not checked against
# them.
if [[ "$REMOTE" == "footbag-production" ]]; then
  # shellcheck source=lib/production-release-gate.sh
  source "${REPO_ROOT}/scripts/lib/production-release-gate.sh"
  production_release_gate_deploy "$REPO_ROOT" || exit 1
fi

# The pins the host's tools are held to, read before anything is shipped, so a
# list with a placeholder stops the deploy here. Production reads the list at
# the tip of main, which the gate above has just fetched, not this commit's
# copy: the host's tools are stepped independently of code releases, so a
# rollback to an earlier commit must still meet the host where main says it is.
# Staging reads the working tree's list, where a pin change is tried first.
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

# Every migration this checkout's branches have committed, and which were
# contractions, for the host to judge a release older than its ledger.
# Production only, and refused when git cannot read it: an empty history would
# make every migration the release lacks unknown, never safe.
MIGRATION_HISTORY=""
if [[ "$REMOTE" == "footbag-production" ]]; then
  MIGRATION_HISTORY="$(release_migration_history "$REPO_ROOT")" \
    || cr_die "could not read the migration history from git in ${REPO_ROOT}; the host needs it to judge a release older than its database."
fi

# shellcheck source=lib/image-transfer.sh
source "${REPO_ROOT}/scripts/lib/image-transfer.sh"
# shellcheck source=lib/host-pin-preflight.sh
source "${REPO_ROOT}/scripts/lib/host-pin-preflight.sh"

# shellcheck source=lib/ssh-known-hosts.sh
source "${REPO_ROOT}/scripts/lib/ssh-known-hosts.sh"

# shellcheck source=lib/initial-admins.sh
source "${REPO_ROOT}/scripts/lib/initial-admins.sh"

# shellcheck source=lib/terraform-output.sh
source "${REPO_ROOT}/scripts/lib/terraform-output.sh"

# Which account the alias connects as. Read here rather than inherited, because
# the wrapper that resolved it is a different process: this half ships the
# release, so it is this half that has to know whose name is on it.
# shellcheck source=lib/operator-credential.sh
source "${REPO_ROOT}/scripts/lib/operator-credential.sh"

# SSH connection options. The host is verified against the operator's pinned
# host-key file and an unrecognized key fails the deploy, which matters here
# because the sudo password goes out as line one of the SSH stream. See
# scripts/lib/ssh-known-hosts.sh for how the pin is sourced and rebuilt.
# ConnectTimeout fails fast on dead targets. ServerAliveInterval keeps the
# long-running cat-pipe and docker-save streams alive across NAT/idle timeouts,
# and with ServerAliveCountMax ends a session whose host has stopped answering
# after a minute (four unanswered probes fifteen seconds apart) rather than
# leaving it open.
# These options apply to every ssh and rsync-over-ssh invocation; see
# scripts/deploy-rebuild.sh for the parallel set.
require_pinned_known_hosts || exit 1
SSH_OPTS=("${FOOTBAG_SSH_PIN_OPTS[@]}" -o "ConnectTimeout=10" -o "ServerAliveInterval=15" -o "ServerAliveCountMax=4")

# Derive FOOTBAG_ENV from the SSH alias so the remote-half can read the right
# /footbag/{env}/secrets/origin_verify_secret SSM parameter without the
# operator having to hand-edit /srv/footbag/env. Exact match against the
# canonical alias names; substring patterns (e.g. *prod*) silently accept
# aliases like footbag-prod or footbag-prd that are NOT the canonical names.
# The deploy_to_aws.sh wrapper allowlists DEPLOY_TARGET to the same two
# values.
case "$REMOTE" in
  footbag-production) FOOTBAG_ENV="production" ;;
  footbag-staging)    FOOTBAG_ENV="staging"    ;;
  *)
    cr_error "cannot derive FOOTBAG_ENV from REMOTE='$REMOTE'."
    echo "       Expected exactly 'footbag-staging' or 'footbag-production'." >&2
    exit 1
    ;;
esac

# The host confirms it is that environment before anything is built or shipped.
# The remote half checks the same record again on the host, but only after the
# release and the images have crossed, which is late for a deploy pointed at the
# other environment's host. The shared library resets SUDO_PASS when sourced,
# so the line already read is carried across it.
_deploy_sudo_pass="$SUDO_PASS"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
SUDO_PASS="$_deploy_sudo_pass"
unset _deploy_sudo_pass
require_host_is "$REMOTE" "$FOOTBAG_ENV" || exit 1

# One deploy, one person. This run ships to the host as whoever the alias
# connects as, and makes its AWS calls as whoever the profile resolves to, and
# nothing else compares the two. Both are settled here, before anything is
# built or shipped, so a run that would record one act under two names stops at
# the door rather than part way through. A run acting as footbag-operator is not
# a person on the AWS side and is not held to any host account.
# The lookup's failure is not tolerated, and tolerating it was a defect: it is
# the call that establishes the host half of the comparison, so a swallowed
# failure leaves that half empty and the check below passes on nothing at all,
# having printed an error the run then ignored. A deploy needs ssh and a
# resolvable alias regardless, so there is no case where carrying on is right.
operator_credential_select "$REMOTE" "$FOOTBAG_ENV" || exit 1
aws_profile_ensure || exit 1
dev_tester_identity_agreement_require || exit 1

# The infrastructure this tree's Terraform describes is live before its code is
# shipped onto it. Checked here, once the identity is settled and before anything
# is built.
# shellcheck source=lib/infra-sync.sh
source "${REPO_ROOT}/scripts/lib/infra-sync.sh"
infra_sync_require "$REPO_ROOT" "$FOOTBAG_ENV" || exit 1

[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote-half: $REMOTE_HALF"
[[ -r "$PRUNE_LIB" ]] || cr_die "missing pruning helper: $PRUNE_LIB"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"
[[ -r "$READINESS_LIB" ]] || cr_die "missing readiness library: $READINESS_LIB"
[[ -r "$LOCK_LIB" ]] || cr_die "missing host lock library: $LOCK_LIB"
command -v docker >/dev/null || cr_die "docker required locally for image build"

HOST_IP=$(ssh -G "$REMOTE" | awk '/^hostname / {print $2}')

# ── Pre-flight ────────────────────────────────────────────────────────────────

# The address goes to stderr, not stdout. ssh-known-hosts.sh records that the
# production origin address is deliberately not public: the host's web port is
# scoped to the CloudFront origin ranges rather than open, so publishing the
# address gives away what that scoping withholds. Deploy stdout is what a wrapper,
# a CI job or an agent session captures; the operator still sees this on a
# terminal.
echo "== Deploy target: $REMOTE ($HOST_IP)" >&2
echo "== Confirming SSH connectivity..."
ssh "${SSH_OPTS[@]}" "$REMOTE" "echo '    SSH OK'" </dev/null

# ── Step 1: Prepare upload directory ─────────────────────────────────────────
#
# The staging directory lives in the connecting account's own home, so it is a
# different path for the shared account and for each dev-and-tester's named
# account. Resolve it once here and use that one value
# for the upload, the transfer and the root-side promotion. The root half cannot
# derive it: it runs as root, so a `~` there names root's home, and a literal
# path there names whichever account the literal was written for. A
# dev-and-tester deploying from their named account then uploads to their own home while root
# promotes the shared account's -- shipping whatever that account last deployed,
# and reporting success. The release stamp below is what proves the promoted tree
# is the one this run wrote. No script names an account's home, which a
# conventions check enforces.
echo "== Preparing remote upload directory..."
REMOTE_HOME="$(ssh "${SSH_OPTS[@]}" "$REMOTE" 'printf %s "$HOME"' </dev/null)"
# Absolute, not merely non-empty. This captures the remote shell's whole stdout,
# so a host whose profile prints a banner or a version-manager line for a
# non-interactive shell returns that text with the path glued to the end of it.
# Emptiness is the case that never happens there; a relative path built from a
# banner is the one that does, and it survives every check downstream because
# both halves are handed the same wrong value and therefore agree.
if [[ -z "$REMOTE_HOME" || "$REMOTE_HOME" != /* ]]; then
  cr_error "could not resolve the home directory of the deploy account on $REMOTE."
  echo "       Refusing rather than guessing: the upload and the promotion must" >&2
  echo "       name the same directory, and a guess that is wrong ships somebody" >&2
  echo "       else's release." >&2
  echo "       Expected an absolute path. A host that prints a banner or a version" >&2
  echo "       manager's output for a non-interactive shell returns that text too;" >&2
  echo "       silence it for non-interactive logins and re-run." >&2
  exit 1
fi
REMOTE_RELEASE_DIR="${REMOTE_HOME}/footbag-release"
echo "    staging directory: ${REMOTE_RELEASE_DIR}"
ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "rm -rf '$REMOTE_RELEASE_DIR' && mkdir -p '$REMOTE_RELEASE_DIR'" </dev/null

# ── Step 2: Rsync deployable files (code only, no database) ──────────────────
#
# The source is $REPO_ROOT, not the working directory. It was `./`, so a run
# started from anywhere but the repository root matched none of the anchored
# includes below, shipped an almost-empty tree, and the remote half then promoted
# it with `rsync -a --delete` -- deleting the live install before anything
# noticed. The docker build below already anchored to $REPO_ROOT, so the two
# halves of this script disagreed about what "here" meant.
echo "== Rsyncing source to host (code only, no database)..."

# backup-db.sh is the one script that ships, because two systemd units invoke it
# by the relative path scripts/backup-db.sh against WorkingDirectory=/srv/footbag:
# the scheduled backup timer's service, and the main unit's post-stop hook that
# takes a snapshot before a destructive stop. Without it both resolve to nothing
# and exit 127, the post-stop one silently because a leading dash ignores it.
# cutover-marker.sh is the second: it writes the host env file and the live
# database, so it runs on the host as root by design, and the cutover runbook
# now invokes it there instead of handing an operator the two writes to type.
# take-pre-cutover-snapshot.sh is the third, and it shipped with nothing until a
# production host read showed why: its remote half invokes it out of the release
# tree and errors "It ships with the deploy", which was not true of either half,
# so the cutover's own rollback-artifact step failed on every host.
# assert-no-erasure-replay-pending.sh is the fourth: the main unit runs it by
# relative path before every start, so a host without it cannot start the site.
# container-monitor.sh is the fifth: its timer runs it every minute, and it
# reports through the closing-report library, so the three library files it
# sources ship with it. The crash-loop breaker runs beside it in the monitor's
# unit and before and after every start of the main unit, so it ships with them.
# burst-monitor.sh runs on its own timer every five minutes and reports through
# the same library, so it ships beside the container monitor.
# restore-test.sh is run by the weekly restore test's timer, so it ships too.
# The CloudWatch agent's installer half is the sixth: the
# deploy re-applies the agent from it whenever its pin or configuration changed.
# The rest of scripts/ is operator tooling that has no business on a host, so the
# directory is included only far enough for rsync to descend into it.
rsync -av --delete -e "ssh ${SSH_OPTS[*]}" \
  --include='/.dockerignore' \
  --include='/docker/***' \
  --include='/src/***' \
  --include='/ifpa/***' \
  --include='/ops/***' \
  --include='/scripts/' \
  --include='/scripts/backup-db.sh' \
  --include='/scripts/cutover-marker.sh' \
  --include='/scripts/take-pre-cutover-snapshot.sh' \
  --include='/scripts/assert-no-erasure-replay-pending.sh' \
  --include='/scripts/container-monitor.sh' \
  --include='/scripts/crash-loop-breaker.sh' \
  --include='/scripts/burst-monitor.sh' \
  --include='/scripts/restore-test.sh' \
  --include='/scripts/lib/' \
  --include='/scripts/lib/closing-report.sh' \
  --include='/scripts/lib/closing-report-remote.sh' \
  --include='/scripts/lib/verdict-banner.sh' \
  --include='/scripts/internal/' \
  --include='/scripts/internal/install-cwagent-remote.sh' \
  --include='/package.json' \
  --include='/package-lock.json' \
  --include='/tsconfig.json' \
  --exclude='*' \
  "$REPO_ROOT/" "$REMOTE:$REMOTE_RELEASE_DIR/" </dev/null

# Stamp the uploaded tree with an identifier only this run knows, and send the same
# value to the root half, which refuses to promote a tree carrying anything else.
#
# Until now the root half checked that five paths existed and nothing more, and the
# code said so itself: the sender resolves the directory and the root half is handed
# the resolved value, so the two agree by construction even when the value is wrong,
# and agreement is not evidence. What that misses is a tree that is real but is not
# this run's: an upload that died part way and left the previous run's files, or a
# directory that exists for any reason other than this run having just written it.
# The stamp is written after the upload for exactly that reason -- an interrupted
# rsync never reaches it, so the tree it leaves behind cannot be promoted.
#
# It is not a lock and does not pretend to be one. Nothing here serialises two
# deploys; this answers "is this tree mine", which is a question a single operator
# can get wrong on their own.
RELEASE_STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}"
ssh "${SSH_OPTS[@]}" "$REMOTE" \
  "printf '%s\n' '$RELEASE_STAMP' > '$REMOTE_RELEASE_DIR/.release-stamp'" </dev/null

# ── Step 3: Build images locally (workstation, where memory is plentiful) ────
# The host (Lightsail nano_3_0, 512 MB) cannot fit a parallel npm ci build;
# any boot-time or deploy-time `compose build` on the host OOMs and wedges
# sshd. So the build happens here instead.
#
# This step needs real memory on the workstation, and "more than the host" is
# not the bar. A second operator hit a V8 heap exhaustion at 957 MB available
# and succeeded at 2.4 GB, so budget 2 GB free as the floor and 3 GB to be
# comfortable. On a machine running a desktop session and a browser, free
# memory rather than installed memory is what decides it.

echo "== Building Docker images locally (workstation)..."
# Build with the base compose only. The prod overlay is runtime-only (mounts,
# memory limits, env that lives in /srv/footbag/env on the host) and would
# fail interpolation here on the workstation. Image content is identical.
#
# Dev/staging images bake `dist/testkit/` and `dist/dev-bootstrap/` (the persona
# harness and the register-allowlist bootstrap); production images set the
# Dockerfile ARG INCLUDE_DEV_SHORTCUTS=0 (overriding the base compose default of
# 1) so those dev/staging-only subtrees are absent from the production container.
# Mirrors the same gate in
# deploy-rebuild.sh.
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
# before anything is sent.
require_images_for_hosts || exit 1
if [[ "$FOOTBAG_ENV" == "production" ]]; then
  require_no_testkit_in_images || exit 1
fi

# Capture layer DiffIDs (RootFS.Layers) for end-to-end integrity verification:
# the remote-half inspects the loaded images and exits non-zero if either layer
# list does not match. Defends against a corrupted docker save | ssh |
# docker load pipe (network truncation, or the host docker daemon restarting
# mid-deploy). Image identity is verified by DiffID (sha256) between build and
# save. DiffIDs are sha256
# of the uncompressed layer tars and survive save/load regardless of daemon
# version skew between workstation and host. .Id is fragile because each
# daemon may re-serialize the image config JSON, producing a benign hash
# difference on identical content.
WEB_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-web 2>/dev/null) || {
  cr_die "docker image inspect failed for docker-web (build did not produce expected image)"
}
WORKER_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-worker 2>/dev/null) || {
  cr_die "docker image inspect failed for docker-worker"
}
IMAGE_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-image 2>/dev/null) || {
  cr_die "docker image inspect failed for docker-image"
}

# ── Step 4: Transfer Docker images to host (rsync of a docker save archive) ──
# Pre-transfer optimization: if the host already has images with identical
# RootFS DiffIDs, skip the transfer entirely, saving even the local archive and
# rsync's checksum pass. When any layer differs, the shared helper sends only
# the changed layers. Operator's footbag user
# is in the host's docker group, so no sudo needed for `docker image inspect`.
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
  # refusal after the load puts the previous images back (see below).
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
  # up. After a deploy that left it down, it deletes the current release's images,
  # and a transfer that then fails mid-stream leaves the host with nothing to
  # restart from. `image prune` without -a takes only dangling images, which is
  # exactly what the previous :latest becomes, and cannot touch a tagged image
  # whatever the container state; `builder prune` takes the build cache. Neither
  # removes a container. A failure is a warning in the closing report carrying
  # the tool's own message, so a host whose disk was not reclaimed is said so at
  # the end rather than once in the middle of the transfer.
  echo "== Reclaiming host disk (journal vacuum + dangling images + build cache)..."
  # Each step runs under the remote report library's crr_run, so a failing one
  # is marked with the tool's own last line and reaches the report that way: the
  # session itself is privileged, so nothing else it prints is written down.
  reclaim_host_disk() {
    {
      printf '%s\n' "$SUDO_PASS"
      cat "$REMOTE_REPORT_LIB"
      printf '%s\n' \
        'crr_run "journal vacuum" -- journalctl --vacuum-size=1G' \
        'crr_run "dangling images" -- docker image prune -f' \
        'crr_run "build cache" -- docker builder prune -af' \
        'crr_finish'
    } | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash'
  }
  cr_tolerate_marked "host disk reclaim on $REMOTE (the deploy continued)" -- reclaim_host_disk
  send_images_to_host
fi

# ── Step 5: Run the remote-as-root deploy via cat-pipe ───────────────────────
# printf emits the password line; the EXPECTED_*_IMAGE_LAYERS assignments give
# the remote-half the layer DiffIDs to verify against the docker-loaded images;
# cat appends the remote-half script body. ssh stdin = password + assignments +
# body. sudo -S consumes the password; bash inherits the rest and runs as
# root. Argv on every hop stays free of secrets. Layer DiffIDs are
# space-separated sha256:[0-9a-f]{64} tokens and contain no shell metacharacters.

# The FOOTBAG_DEV_INITIAL_ADMIN_EMAILS value for the permanent dev/staging
# register-allowlist bootstrap. The shared library owns the path, the parsing
# rules and the production refusal; both deploy wrappers reach it the same way
# so the two cannot drift apart. An empty value is a valid answer and clears the
# env var on staging, so a stale list cannot survive the operator emptying it.
INITIAL_ADMIN_EMAILS_CSV="$(resolve_initial_admin_emails_csv "$REPO_ROOT" "$REMOTE")"
# The list belongs to the maintainers, and its file lives in their private
# checkout. A deploy from a machine without that checkout (a dev-and-tester's)
# has no say in it, so it leaves the host's list exactly as it is rather than
# writing an empty one over it.
INITIAL_ADMIN_MANAGED="no"
initial_admin_list_managed "$REPO_ROOT" && INITIAL_ADMIN_MANAGED="yes"
if [[ "$INITIAL_ADMIN_MANAGED" == "no" && "$REMOTE" != "footbag-production" ]]; then
  echo "== No private checkout here, so the host's initial-admin list is left as it is."
fi

# Deploy provenance. This deploy rsyncs the local working tree, not a tagged
# artifact, so the commit alone does not describe what is running: uncommitted
# edits ship too. Record the commit AND the dirty paths on the host, so "what
# is deployed right now" is a question with an answer afterwards instead of an
# inference from whoever last ran this. The dirty list is capped because it is
# a breadcrumb, not a diff.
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
# Who acted: the host account the alias connected as, settled above, plus the
# job-role session name where this run acts as FootbagDevTester. On production
# every run connects as the shared account, so the record names that account
# and no person, which is the design's accepted cost.
DEPLOY_ACTOR="host=${OPERATOR_CREDENTIAL_ACCOUNT:-unknown}${FOOTBAG_ACTING_AS_PERSON:+ role-session=${FOOTBAG_ACTING_AS_PERSON}}"
DEPLOY_PROVENANCE="commit=$DEPLOY_COMMIT dirty=$DEPLOY_DIRTY_COUNT paths=${DEPLOY_DIRTY_PATHS:-none} actor=${OPERATOR_CREDENTIAL_ACCOUNT:-unknown}${FOOTBAG_ACTING_AS_PERSON:+ actor_session=${FOOTBAG_ACTING_AS_PERSON}}"
echo "== Shipping working tree at commit $DEPLOY_COMMIT with $DEPLOY_DIRTY_COUNT uncommitted path(s)."
if [[ "$DEPLOY_DIRTY_COUNT" != "0" ]]; then
  echo "    uncommitted: ${DEPLOY_DIRTY_PATHS}"
fi

echo "== Running remote-as-root deploy (promote, restart)..."
# The host half's problems are read into this run's closing report: every line it
# marks through the report library sent first on the stream, and every line it
# prints in the ERROR: or WARNING: form. Its exit status still stops this run.
REMOTE_HALF_ERRORS='^[[:space:]]*ERROR:'
REMOTE_HALF_WARNINGS='^[[:space:]]*WARN(ING)?:'
# The half's marked lines, kept so the migration outcome below is read from what
# the host said rather than from a banner a person has to spot.
HALF_MARKS="$(mktemp)"
cr_cleanup rm -f -- "$HALF_MARKS"
send_remote_half() {
{
  printf '%s\n' "$SUDO_PASS"
  printf 'DEPLOY_PROVENANCE=%q\n'            "$DEPLOY_PROVENANCE"
  printf 'EXPECTED_WEB_IMAGE_LAYERS=%q\n'    "$WEB_IMAGE_LAYERS"
  printf 'EXPECTED_WORKER_IMAGE_LAYERS=%q\n' "$WORKER_IMAGE_LAYERS"
  printf 'EXPECTED_IMAGE_IMAGE_LAYERS=%q\n'  "$IMAGE_IMAGE_LAYERS"
  printf 'FOOTBAG_ENV=%q\n'                  "$FOOTBAG_ENV"
  printf 'DEPLOY_TARGET=%q\n'                "$REMOTE"
  # The directory this run actually uploaded to, resolved in step 1 against the
  # connecting account's home. Sent rather than assumed, so the half that
  # promotes it and the half that filled it can never name different paths.
  printf 'RELEASE_DIR=%q\n'                  "$REMOTE_RELEASE_DIR"
  printf 'RELEASE_STAMP=%q\n'                "$RELEASE_STAMP"
  printf 'FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=%q\n' "$INITIAL_ADMIN_EMAILS_CSV"
  printf 'FOOTBAG_DEV_INITIAL_ADMIN_MANAGED=%q\n' "$INITIAL_ADMIN_MANAGED"
  printf 'SEED_TEST_PERSONAS=%q\n'          "${SEED_TEST_PERSONAS:-no}"
  printf 'REFRESH_TEST_PERSONAS=%q\n'       "${REFRESH_TEST_PERSONAS:-no}"
  # Empty on every ordinary code deploy. scripts/deploy-migrate.sh is the only
  # caller that sets it, and the remote half applies it in the one window where
  # the new code is in place and the service is not yet running.
  printf 'MIGRATION_SQL=%q\n'               "${MIGRATION_SQL:-}"
  printf 'MIGRATION_NAME=%q\n'              "${MIGRATION_NAME:-}"
  printf 'MIGRATION_CHECKSUM=%q\n'          "${MIGRATION_CHECKSUM:-}"
  printf 'MIGRATION_ONE_OFF=%q\n'           "$MIGRATION_ONE_OFF"
  # Only scripts/deploy-migrate.sh sets it, from its --skip-rehearsal flag, and
  # only a migrating deploy carries it.
  [[ -n "${MIGRATION_SQL:-}" ]] && printf 'SKIP_REHEARSAL_REASON=%q\n' "${SKIP_REHEARSAL_REASON:-}"
  printf 'CUTOVER_GUARD_SUBJECT=%q\n'       "$( [[ "$MIGRATION_ONE_OFF" == "1" ]] && echo one-off )"
  printf 'DEPLOY_ACTOR=%q\n'                "$DEPLOY_ACTOR"
  printf 'RELEASE_MIGRATIONS=%q\n'          "$RELEASE_MIGRATIONS"
  printf 'MIGRATION_HISTORY=%q\n'           "$MIGRATION_HISTORY"
  printf 'ACCEPT_OLDER_RELEASE=%q\n'        "$ACCEPT_OLDER_RELEASE"
  # The schema the host half holds the database to (empty: no check), and the
  # checksum of the frozen schema baseline this release carries (empty: none),
  # which once production is live it holds to the ledger's baseline row, so the
  # baseline CI replays migrations from is the schema production was built from.
  printf 'EXPECTED_SCHEMA_FP=%q\n'          "$EXPECTED_SCHEMA_FP"
  printf 'RELEASE_BASELINE_SUM=%q\n'        "$RELEASE_BASELINE_SUM"
  printf 'FIRST_INSTALL=%q\n'               "$FIRST_INSTALL"
  printf 'REBOOT_FOLLOWS=%q\n'              "${FOOTBAG_BOOTSTRAP_REBOOT_FOLLOWS:-0}"
  printf 'EXPECTED_SQLITE_VERSION=%q\n'     "$PIN_SQLITE_VERSION"
  printf 'EXPECTED_DOCKER_ENGINE=%q\n'      "$PIN_DOCKER_ENGINE"
  printf 'EXPECTED_COMPOSE_VERSION=%q\n'    "$PIN_COMPOSE_VERSION"
  printf 'EXPECTED_AMAZON_LINUX_RELEASE=%q\n' "$PIN_AMAZON_LINUX_RELEASE"
  # The report library, the pruning helper and the host-value catalogue define
  # data and functions and run nothing, so the remote half can call them: the
  # report functions throughout, the pruner once the new release reports ready,
  # the catalogue's sync where the parameters land.
  cat "$REMOTE_REPORT_LIB" "$ONE_OFF_GUARD" "$LOCK_LIB" "$PRUNE_LIB" "$DNF_PARSER_LIB" "$HOST_TOOL_VERSIONS_LIB" "$HOST_VALUES_LIB" "$RELEASE_LEDGER_LIB" "$MIGRATION_PREFLIGHT_LIB" "$READINESS_LIB" "$REMOTE_HALF"
} | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash' | cr_keep_marked "$HALF_MARKS"
}
# From here the host can be changed, so the verdict can no longer say that
# nothing was deployed if the run stops.
cr_fact host-half-started
host_half_rc=0
cr_run_marked --errors "$REMOTE_HALF_ERRORS" --warnings "$REMOTE_HALF_WARNINGS" \
  "host half on $REMOTE" -- send_remote_half || host_half_rc=$?
if (( host_half_rc != 0 )); then
  # A failed migration was put back before the half ended: whether the database
  # is byte for byte the one it copied first, which a rehearsal of the failure
  # rests on.
  restored_line="$(grep -e '^---FOOTBAG-MIGRATION--- RESTORED ' -- "$HALF_MARKS" | tail -n 1)" || [[ $? == 1 ]]
  if [[ "$restored_line" =~ RESTORED\ ([0-9a-f]{64})\ ([0-9a-f]{64})$ ]]; then
    if [[ "${BASH_REMATCH[1]}" == "${BASH_REMATCH[2]}" ]]; then
      cr_fact migration-restored
      cr_proved "the database restored after the failed migration is byte-identical to the copy taken before it (sha256 ${BASH_REMATCH[1]})"
    else
      cr_error "the database restored after the failed migration differs from the copy taken before it (sha256 ${BASH_REMATCH[2]}, not ${BASH_REMATCH[1]})"
    fi
  elif [[ -n "$restored_line" ]]; then
    cr_unproved "that the restored database matches the copy taken before the migration: a checksum could not be read"
  fi
  # A half that stopped before promoting leaves the release it refused tagged
  # :latest, which the service starts from on its next restart.
  if [[ "${IMAGES_LOADED_THIS_RUN:-0}" == 1 ]]; then
    restore_images_after_refusal "$host_half_rc" "$HALF_MARKS"
  fi
  exit 1
fi
# A skipped migration changed nothing yet succeeds, so a caller that must know a
# migration really ran (a durability rehearsal) tests these facts.
if grep -q -e '^---FOOTBAG-MIGRATION--- APPLIED' -- "$HALF_MARKS"; then
  cr_fact migration-applied
elif grep -q -e '^---FOOTBAG-MIGRATION--- SKIPPED' -- "$HALF_MARKS"; then
  cr_fact migration-skipped
fi
# Whether the migration was rehearsed on a copy of production, or skipped as
# declared, named in the closing report.
rehearsal_line="$(grep -e '^---FOOTBAG-MIGRATION--- REHEARS' -- "$HALF_MARKS" | tail -n 1)" || [[ $? == 1 ]]
case "$rehearsal_line" in
  "---FOOTBAG-MIGRATION--- REHEARSAL-SKIPPED "*)
    cr_proved "the migration ran without a rehearsal on staging, as declared: ${rehearsal_line#---FOOTBAG-MIGRATION--- REHEARSAL-SKIPPED }" ;;
  "---FOOTBAG-MIGRATION--- REHEARSED "*)
    cr_proved "the migration was rehearsed on staging on a copy of production (copy, applied: ${rehearsal_line#---FOOTBAG-MIGRATION--- REHEARSED })" ;;
esac
# A release older than the database, shipped as declared, named in the closing
# report with the migrations it lacks.
older_line="$(grep -e '^---FOOTBAG-RELEASE--- OLDER ' -- "$HALF_MARKS" | tail -n 1)" || [[ $? == 1 ]]
[[ -n "$older_line" ]] \
  && cr_proved "a release older than the database was shipped as declared (--accept-older-release); the database has had: ${older_line#---FOOTBAG-RELEASE--- OLDER }"
# Where the way back from the migration is kept, named in the closing report so
# the operator has it without reading the stream.
pinned_line="$(grep -e '^---FOOTBAG-MIGRATION--- PINNED ' -- "$HALF_MARKS" | tail -n 1)" || [[ $? == 1 ]]
[[ -n "$pinned_line" ]] \
  && cr_proved "the database before the migration is pinned off the host at ${pinned_line#---FOOTBAG-MIGRATION--- PINNED }, kept thirty days (the host half read it back)"

# Nothing is serving yet, so there is nothing to smoke-check and the env file is
# not yet the one a running site reads; the code deploy that follows the restore
# runs both.
if (( FIRST_INSTALL )); then
  echo ""
  echo "Release installed on $REMOTE without starting it. Next, restore the database"
  echo "with its erasure replay, which starts the service:"
  echo "  bash scripts/restore-db.sh --target $FOOTBAG_ENV --onto-empty"
  echo "then run the code deploy, which verifies the site."
  cr_proved "the release and its images were installed on $REMOTE (the host half's checks)"
  cr_unproved "the site: nothing is serving until the restore starts it and the code deploy smoke-checks it"
  cr_fact release-installed
  cr_finish
fi
cr_fact release-live

# ── Step 5: Smoke check ───────────────────────────────────────────────────────
# Smoke runs against the public CloudFront URL, not the direct Lightsail
# origin. The origin is fenced by X-Origin-Verify (returns 444 to anything
# not coming through CloudFront), so direct-IP smoke would always fail under
# the current production-like wiring. The address is the one the host records
# it serves (its PUBLIC_BASE_URL), asked of the host again now, after the deploy:
# the deploy syncs that value from Terraform, so a first deploy is what gives a
# new host its address, and a deploy across a notice-flag flip is what moves it.
# The record is the host's own, needs no Terraform read and so no private
# checkout, and cannot be pointed at another environment's site by a value
# typed or exported here. While the host is given www before www reaches the
# platform, the host's own smoke address (preview) is read instead.
require_host_is "$REMOTE" "$FOOTBAG_ENV" || exit 1
smoke_url="$(post_deploy_smoke_address "$HOST_PUBLIC_BASE_URL" "$HOST_SMOKE_BASE_URL")"

if [[ "$SKIP_SMOKE" == "yes" ]]; then
  echo "== Skipping post-deploy smoke check (SKIP_SMOKE=yes)"
  cr_warn "the post-deploy smoke checks were skipped (SKIP_SMOKE=yes)"
  cr_unproved "the site answering after this deploy: the smoke checks were skipped"
elif [[ -z "$smoke_url" ]]; then
  # A deploy must never complete with smoke silently skipped: a deploy that
  # "succeeds" unverified is false confidence. SKIP_SMOKE=yes is a staging-only
  # override; the release gate refuses it on production.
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

# The host's whole env file, held against Terraform, the committed host config
# and the production-hardening invariants. Smoke proves the site answers; this
# proves it answers with the configuration the estate declares, so a value the
# sync missed or a stale one left behind fails the deploy rather than waiting for
# someone to remember to run the verifier. DEPLOY_VERIFY_HOST_ENV_CMD is the test
# seam for the verifier.
VERIFY_HOST_ENV_CMD="${DEPLOY_VERIFY_HOST_ENV_CMD:-$REPO_ROOT/scripts/verify-host-env.sh}"
if [[ -n "${DEPLOY_VERIFY_HOST_ENV_CMD:-}" ]]; then
  echo "SYNTHETIC: host env verifier replaced by DEPLOY_VERIFY_HOST_ENV_CMD=$DEPLOY_VERIFY_HOST_ENV_CMD" >&2
fi
echo "== Verifying $REMOTE's env file ..."
# The verifier takes the password on its stdin. Production's carries the handoff
# marker, so the verifier takes what this run was given instead of asking at
# the terminal again; staging's verifier reads the line as it always has.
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

echo ""
echo "Deploy complete."
# stderr, for the reason given at the target banner above.
echo "Origin: http://$HOST_IP" >&2
# The one check a curl smoke cannot make: pages loading in a real browser with
# nothing refused by the content security policy and no script errors.
echo "Next: the read-only browser check, npm run test:deployed -- --target ${FOOTBAG_ENV}"
cr_finish
