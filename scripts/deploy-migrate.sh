#!/usr/bin/env bash
# ============================================================================
# deploy-migrate.sh
#
# Deploys the working tree AND applies a schema migration to the live database,
# preserving every row already there. This is the data-preserving deploy: the
# path a fix that needs a schema change takes once the host holds data worth
# keeping, which after the cutover is always.
#
# It is deliberately the same orchestration as deploy-code.sh rather than a
# second one. The migration has exactly one safe window — after the new code is
# in place and before the service comes back up — and that window lives inside
# the remote half both scripts share. Forking the orchestration to get at it
# would mean two deploy paths to keep correct, and the second one would be the
# one nobody exercises.
#
# What it does, in order:
#   1. Refuses without a migration file, refuses a file it cannot read or one
#      over 131000 bytes, which must be split, and refuses a host too short of
#      CPU to start the site again.
#   2. Shows the operator the migration and requires them to confirm it.
#   3. Hands the file to the shared deploy, which promotes the code.
#   4. Stops the service, copies the database, applies the migration and its
#      ledger row in one transaction, and checks integrity and foreign keys.
#   5. Restores the copy and restarts if any of that fails. Note what that does
#      NOT undo: the code and images were promoted in step 3, before the
#      migration ran, and nothing reverts them. A failed migration therefore
#      leaves the host running the NEW release against the RESTORED
#      pre-migration database. Recovery is a redeploy of the previous commit or
#      a fix-forward migration. That state is serviceable rather than broken
#      only because migrations are additive and every migration's paired code is
#      required to run correctly against the pre-migration schema: it reads a
#      new column behind a guard, or keeps the feature that needs it dark until
#      the migration has landed.
#   6. Restarts and smokes exactly as an ordinary deploy does.
#
# Each migration is applied at most once. The host records the filename and a
# checksum of its bytes, so naming the same file again is a no-op rather than a
# second ALTER, and naming a file that has been edited since it was applied is
# refused: the database no longer matches the file that claims to describe it,
# and the fix is a new migration rather than a re-run.
#
# When to use:
#   - a schema change (ALTER TABLE, CREATE TABLE, CREATE INDEX) against a
#     database whose rows must survive
#   - an additive backfill against live data
#
# When NOT to use:
#   - code-only changes with no schema change (deploy-code.sh)
#   - a rebuild from seed, where the live data is disposable (deploy-rebuild.sh)
#
# RESTORE DRILL. The safety of this script rests on the pre-migration copy it
# takes, and on a restore path that has been rehearsed rather than assumed. The
# drill is tracked as its own card and is an operator action; run it before
# relying on this script for anything you could not afford to lose.
#
# Staging's sudo password is read from stdin (line 1), like every other operator
# script here, so nothing secret reaches an argument list on either machine.
# Which file holds it follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt
#
# Production's is never filed: the run asks for it once at the terminal, after
# the typed APPLY, and hands it to the code deploy on its stdin.
#
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/deploy-migrate.sh \
#       --target staging --migration change.sql
#   bash scripts/deploy-migrate.sh \
#       --target production --migration change.sql
#
# The production form asks every time and has no unattended form. It requires a
# terminal, and --yes is refused there rather than honoured: this is the one
# deploy that can destroy rows no rebuild can recreate, and what the typed
# confirmation establishes is that a person is present, which no flag can say.
#
# --target is required and has no default: see the refusal below for why.
#
# Every run ends with one closing report (scripts/lib/closing-report.sh). The
# code deploy this reuses runs as a child on the same library, so its errors and
# warnings, the host half's included, are listed in this run's report.
# ============================================================================

set -euo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"
# The migration travels inside the code deploy's host half, so the verdict is the
# deploy's own: whether the release, and the migration with it, is now live.
# shellcheck source=lib/deploy-verdict.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/deploy-verdict.sh"
cr_verdict_with deploy_verdict

usage() {
  cat <<'USAGE'
Usage: < ~/AWS/DEV_TESTER_HOST.txt bash scripts/deploy-migrate.sh \
         --target staging --migration <file.sql> [options]
       bash scripts/deploy-migrate.sh \
         --target production --migration <file.sql> [options]

A production migrate asks every time and has no unattended form. It needs a
terminal, and --yes is refused rather than honoured there. It asks for the
host sudo password once at the terminal, after the typed APPLY.

  --target <env>      Required, no default. Which host to migrate. Omitted is
                      refused rather than sent to staging, where a migration is
                      skipped and the deploy reports success having done nothing.
  --migration <file>  Required. SQL applied to the live database in one transaction.
                      A bare name resolves against database/migrations/.
  --yes               Skip the confirmation prompt, on STAGING only (for a
                      scripted recovery). Refused on production, which asks
                      every time.
  --skip-rehearsal "<reason>"
                      Production only. Apply a committed migration that was
                      never rehearsed on staging against a copy of production,
                      which the host otherwise refuses. The reason is shown at
                      the confirmation and named in the closing report.
  --despite-low-cpu   Migrate a host whose CPU allowance is nearly spent, which
                      is refused otherwise because the site may not start
                      again. For a site already down.
  -h, --help          This message.

Every environment variable behaves exactly as in scripts/deploy-code.sh, which
this reuses.
USAGE
  exit "${1:-0}"
}

MIGRATION_FILE=""
ASSUME_YES="no"
TARGET=""
# Set only from the flag: one inherited from the shell cannot skip the check.
SKIP_REHEARSAL_REASON=""
DESPITE_LOW_CPU=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)    TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --skip-rehearsal)
      SKIP_REHEARSAL_REASON="${2:-}"; shift 2 || { cr_error "--skip-rehearsal requires a reason"; exit 2; }
      [[ "$SKIP_REHEARSAL_REASON" =~ [^[:space:]] ]] || { cr_error "--skip-rehearsal requires a reason"; exit 2; }
      ;;
    --migration) MIGRATION_FILE="${2:-}"; shift 2 || { cr_error "--migration requires an argument"; exit 2; } ;;
    --yes)       ASSUME_YES="yes"; shift ;;
    --despite-low-cpu) DESPITE_LOW_CPU=1; shift ;;
    -h|--help)   usage 0 ;;
    # Refused here rather than handed on: the code deploy this reuses takes no
    # options of its own, so an unknown one would be refused there, after the
    # SQL had already been shown for confirmation.
    *)           cr_error "unknown argument '$1'"; usage 2 >&2 ;;
  esac
done

# DEPLOY_TARGET is the hand-off to the code deploy this reuses, set below from
# --target and nowhere else. One already exported in the shell is refused, so a
# value left behind by an earlier session cannot choose the host to migrate.
if [[ -n "${DEPLOY_TARGET:-}" ]]; then
  cr_error "DEPLOY_TARGET is set in this shell ('${DEPLOY_TARGET}'). Name the host with"
  echo "       --target instead; this script sets DEPLOY_TARGET itself." >&2
  exit 2
fi

die() { cr_die "$*"; }
# A refusal of the invocation itself, decided from the flags alone: the usage
# status 2, where die's 1 is a refusal made after reading the migration file or
# reaching the host.
refuse_usage() { cr_error "$*"; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Physical, so it compares like for like with the migration file's resolved path
# when the checkout is reached through a symbolic link.
MIGRATIONS_DIR="$(cd "${SCRIPT_DIR}/../database/migrations" 2>/dev/null && pwd -P || true)"

[[ -n "$MIGRATION_FILE" ]] \
  || refuse_usage "--migration is required; use scripts/deploy-code.sh for a code-only deploy"

# A bare name resolves against the migrations directory, so the usual invocation
# names the migration rather than a path into the checkout. A path still works,
# for a one-off written outside the tree.
if [[ "$MIGRATION_FILE" != */* && -n "$MIGRATIONS_DIR" && -r "${MIGRATIONS_DIR}/${MIGRATION_FILE}" ]]; then
  MIGRATION_FILE="${MIGRATIONS_DIR}/${MIGRATION_FILE}"
fi

[[ -r "$MIGRATION_FILE" ]] || die "cannot read migration file '${MIGRATION_FILE}'"
[[ -s "$MIGRATION_FILE" ]] || die "migration file '${MIGRATION_FILE}' is empty"

# Committed versus one-off is decided by where the file is, not how it was
# typed: a path relative to the checkout, or one that climbs out of the
# migrations directory with .., is resolved before the comparison below reads it.
resolved_migration="$(realpath -e -- "$MIGRATION_FILE" 2>&1)" \
  || die "cannot resolve migration file '${MIGRATION_FILE}': ${resolved_migration}"
MIGRATION_FILE="$resolved_migration"

# The code deploy is handed the SQL in one environment variable, and Linux
# refuses to start a program given a single one over 128 KiB, name included.
# Refused here with the way round it, not after the confirmation with a bare
# "Argument list too long".
MIGRATION_MAX_BYTES=131000
migration_bytes="$(wc -c < "$MIGRATION_FILE")"
(( migration_bytes <= MIGRATION_MAX_BYTES )) \
  || die "migration file '${MIGRATION_FILE}' is ${migration_bytes} bytes and the deploy can carry at most ${MIGRATION_MAX_BYTES}. Split it into smaller migrations and deploy them in order. Nothing was deployed."

MIGRATION_SQL="$(cat "$MIGRATION_FILE")"

# The host records what it applied under this name, so the name has to be stable
# and safe to embed in the SQL that writes that record. The character set is
# restricted rather than escaped: a migration filename has no reason to contain
# anything else, and a rejected name is a better outcome than a quoted one.
MIGRATION_NAME="$(basename "$MIGRATION_FILE")"
if ! grep -qE '^[A-Za-z0-9][A-Za-z0-9._-]*$' <<< "$MIGRATION_NAME"; then
  die "migration filename '${MIGRATION_NAME}' must contain only letters, digits, dot, dash and underscore"
fi

# Identifies the exact bytes that were applied. A later deploy naming this file
# again can then tell "already applied" from "edited since it was applied",
# which is a different and much worse situation.
MIGRATION_CHECKSUM="$(sha256sum "$MIGRATION_FILE" | cut -d' ' -f1)"

# The migration is wrapped in one transaction by the remote half, so a file that
# opens, ends or names its own leaves a transaction inside a transaction and
# SQLite refuses it. And it is piped into the sqlite3 shell as root, so a line
# the shell would read as a dot-command runs on the host. Both are caught here,
# where the operator can fix the file, rather than on the host with the service
# already stopped. The file is read by statement through the splitter the
# additive gate uses, so a trigger body's BEGIN and END are not taken for a
# transaction and a COMMIT after another statement on its line is not missed.
if ! migration_problems="$(python3 -I "${SCRIPT_DIR}/lib/sql_statements.py" deploy-check <<< "$MIGRATION_SQL" 2>&1)"; then
  printf '%s\n' "$migration_problems" >&2
  if grep -q 'manages its own transaction' <<< "$migration_problems"; then
    die "migration file must not manage its own transaction: the deploy wraps it in one"
  fi
  die "migration file carries a line the sqlite3 shell would run as a command, not SQL"
fi

# The additive gate, on the file this run ships. Continuous integration runs it
# over database/migrations, which a one-off file outside it never meets, and a
# file edited after its last CI run would reach the host unchecked.
if ! additive_out="$(bash "${SCRIPT_DIR}/ci/check_migrations_additive.sh" --file "$MIGRATION_FILE" 2>&1)"; then
  printf '%s\n' "$additive_out" >&2
  die "${MIGRATION_NAME} is not additive: each statement that drops, renames or rewrites rows declares itself with -- CONTRACTION: or -- DATA CHANGE:, as listed above"
fi

# Named rather than defaulted. The shared deploy defaults its target to staging,
# and staging is rebuilt from scratch and ships with every committed migration
# already recorded as applied: a migration aimed there is skipped, the deploy
# finishes as an ordinary code deploy, and it reports success having changed
# nothing. This path exists for the host whose data must survive, so a run that
# does not say which host it means is refused rather than sent somewhere safe.
# Staging is still accepted, because a staging host restored from a production
# snapshot is where a migration is rehearsed before it reaches production.
case "$TARGET" in
  staging|production) ;;
  *) die "name the host with --target staging or --target production (got '${TARGET}'); this deploy does not default" ;;
esac
export DEPLOY_TARGET="footbag-${TARGET}"

# Production asks every time, and no flag supplies the answer in advance. --yes
# exists for staging, which is fed unattended by design and whose data is
# disposable; on production it is refused rather than honoured, because this is
# the one deploy that can destroy rows no rebuild can recreate and the thing the
# confirmation establishes is that a person is present, which a flag cannot say.
# A run with no terminal is refused outright for the same reason: there is no
# unattended form of this, so a scheduled job, a CI runner or an agent session
# cannot reach it.
if [[ "$DEPLOY_TARGET" == "footbag-production" && "$ASSUME_YES" == "yes" ]]; then
  die "--yes does not apply to a production migration: it asks every time, from the terminal, because a flag cannot establish that somebody is there. Re-run without --yes"
fi
# A rehearsal is production's requirement; staging is where it happens.
if [[ "$DEPLOY_TARGET" != "footbag-production" && -n "$SKIP_REHEARSAL_REASON" ]]; then
  die "--skip-rehearsal applies only to a production migration; staging is where the rehearsal happens"
fi

MIGRATION_ONE_OFF=0
if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
  # A production migration is one of the numbered, committed files, so every
  # host applies the same chain in the same order and the release gate below can
  # vouch for it. The one exception is the pre-live one-off: a file written
  # outside the tree, accepted on production only while production is not live
  # and the cutover has not happened, so the migrating deploy can be proved on
  # production's own database before launch. Those two conditions are read on
  # the host, before anything is promoted, by the remote half; nothing here
  # decides them.
  if [[ -n "$MIGRATIONS_DIR" && "$MIGRATION_FILE" == "${MIGRATIONS_DIR}/"* ]]; then
    [[ "$MIGRATION_NAME" =~ ^[0-9]{4}_[a-z0-9_]+\.sql$ ]] \
      || die "a production migration is named NNNN_snake_case_description.sql; '${MIGRATION_NAME}' is not"
  else
    # Never named like a committed migration: the host records the one-off in
    # its ledger under this name, and a later committed file of the same name
    # would then be refused there as edited bytes.
    [[ ! "$MIGRATION_NAME" =~ ^[0-9]{4}_ ]] \
      || die "a one-off migration outside database/migrations must not be named like a committed one (NNNN_...); rename '${MIGRATION_NAME}'"
    MIGRATION_ONE_OFF=1
  fi
  # The release rules, before the operator is asked to confirm anything, so a
  # tree that may not ship to production costs no typed word. scripts/deploy-code.sh
  # checks them again however it was reached.
  # shellcheck source=lib/production-release-gate.sh
  source "${SCRIPT_DIR}/lib/production-release-gate.sh"
  production_release_gate_deploy "$(cd "${SCRIPT_DIR}/.." && pwd)" || exit 1
fi

# A migrating deploy stops the site and starts it again, and a host with its CPU
# burst allowance spent may not be able to start it. Read before the operator is
# asked to confirm anything. A reading that cannot be taken is not a refusal,
# and stdin is closed to the check so it can never consume the password.
#
# Test seam (CI only; operators never set this): FOOTBAG_CPU_CHECK_CMD replaces
# the check, and the run says so.
cpu_check=(bash "${SCRIPT_DIR}/check-env-health.sh")
if [[ -n "${FOOTBAG_CPU_CHECK_CMD:-}" ]]; then
  echo "== NOTE: the CPU check is a stand-in for this run (${FOOTBAG_CPU_CHECK_CMD}); it proves nothing about the host." >&2
  cpu_check=("$FOOTBAG_CPU_CHECK_CMD")
fi
echo "== Checking the ${TARGET} host has CPU left to restart the site" >&2
# Its problems go to a report of its own, since a low reading is this run's to
# judge below; its own lines still say what it read.
cpu_dir="$(mktemp -d)"
cr_cleanup rm -rf -- "$cpu_dir"
: > "${cpu_dir}/report"
cpu_rc=0
FOOTBAG_CR_REPORT_TO="${cpu_dir}/report" "${cpu_check[@]}" --target "$TARGET" --burst-only --min-burst 20 \
  < /dev/null > "${cpu_dir}/said" 2>&1 || cpu_rc=$?
grep -v -e '^---FOOTBAG-PROBLEM--- ' \
  -e '; listed in the closing report of the run that started it ====$' "${cpu_dir}/said" >&2 || [[ $? == 1 ]]
case "${cpu_rc}:${DESPITE_LOW_CPU}" in
  0:*) cr_proved "the ${TARGET} host has the CPU allowance a restart needs" ;;
  4:0) die "the ${TARGET} host has too little CPU allowance left to be sure of starting the site again, so nothing was deployed and nothing was migrated. Let it recover and run this again. If the site is already down and cannot wait, add --despite-low-cpu." ;;
  4:*) cr_warn "the ${TARGET} host has too little CPU allowance left to be sure of starting the site again" ;;
  *) cr_unproved "the ${TARGET} host's CPU allowance: the check did not finish (exit ${cpu_rc}; its lines above say why)" ;;
esac

# Shown rather than summarised. This is the one deploy step that can destroy
# data no rebuild can recreate, and an operator who has not read the statements
# is not in a position to confirm them.
echo "Target:    ${DEPLOY_TARGET} (${TARGET})"
echo "Migration: ${MIGRATION_NAME}"
echo "Effect:    the working tree is promoted as the new release; the service is"
echo "           stopped; a copy of the database is taken on the host, and off it"
echo "           where the host has its backup service; this SQL and its ledger row"
echo "           are applied in one transaction; integrity and foreign keys are"
echo "           checked, and the copy is restored if any of that fails; the"
echo "           service restarts and the site is smoke-checked."
if [[ -n "$SKIP_REHEARSAL_REASON" ]]; then
  echo "Rehearsal: SKIPPED as declared, so this SQL has not been proved on a copy of"
  echo "           production's data. Reason: ${SKIP_REHEARSAL_REASON}"
fi
echo "The following SQL will be applied to the LIVE database:"
echo "----------------------------------------------------------------------"
printf '%s\n' "$MIGRATION_SQL"
echo "----------------------------------------------------------------------"
echo

if [[ "$ASSUME_YES" != "yes" ]]; then
  # From the terminal, never stdin: stdin carries the sudo password, and a read
  # against it would consume the credential as the answer and echo it on the
  # failed comparison.
  # The tty is probed by opening it, not with `[[ -r /dev/tty ]]`. That test
  # checks the device node's permissions, which pass in a process with no
  # controlling terminal, while the open then fails with "No such device or
  # address" -- so the permission test reports a terminal that is not there and
  # the prompt dies on its own redirection instead of refusing.
  { true >/dev/tty; } 2>/dev/null \
    || die "no terminal available to confirm on, and a production migration has no unattended form; on staging, pass --yes deliberately instead"
  # A line typed while the run was busy, or pasted with the command, is thrown
  # away here, so only what is typed after the prompt answers it.
  # shellcheck source=lib/terminal.sh
  source "${SCRIPT_DIR}/lib/terminal.sh"
  tty_discard_pending
  [[ "$DEPLOY_TARGET" == "footbag-production" ]] && production_staging_first_reminder
  printf 'Type APPLY to continue: ' > /dev/tty
  IFS= read -r reply < /dev/tty
  [[ "$reply" == "APPLY" ]] || die "not confirmed; nothing was deployed and nothing was migrated"
fi

# The shared deploy reads the sudo password from its own stdin, so this hands
# its stdin straight through rather than consuming it here. Run as a child, never
# exec'd into: an exec would end this process without its exit handling, so no
# closing report would print and the code deploy's problems, which the report
# library folds into this run's list, would never be shown. The child keeps the
# terminal, so the production gates it applies still see one.
export MIGRATION_SQL MIGRATION_NAME MIGRATION_CHECKSUM MIGRATION_ONE_OFF
# The declared skip, from the flag only (cleared at the top of this run).
export SKIP_REHEARSAL_REASON
# The code deploy refuses a production release without this acknowledgement.
# It is set only here, after the typed APPLY above (--yes is refused on
# production), and any value inherited from the shell is cleared first, so it
# always says the word was typed for this run.
unset FOOTBAG_PROD_DEPLOY_ACK
if [[ "$DEPLOY_TARGET" == "footbag-production" && "${reply:-}" == "APPLY" ]]; then
  export FOOTBAG_PROD_DEPLOY_ACK=1
fi
deploy_rc=0
if [[ "$DEPLOY_TARGET" == "footbag-production" ]]; then
  # Production's password is never filed: it is asked for once at the terminal
  # (or taken from a calling run that hands it on), after the APPLY, and handed
  # to the code deploy on its stdin. The code deploy reads that line raw, so the
  # call carries no handoff marker.
  # shellcheck source=lib/operator-credential.sh
  source "${SCRIPT_DIR}/lib/operator-credential.sh"
  operator_password_acquire footbag-production \
    || die "no production host sudo password was given; nothing was deployed and nothing was migrated"
  bash "${SCRIPT_DIR}/deploy-code.sh" < <(printf '%s\n' "$SUDO_PASS") || deploy_rc=$?
else
  bash "${SCRIPT_DIR}/deploy-code.sh" || deploy_rc=$?
fi
if (( deploy_rc != 0 )); then
  cr_error "the code deploy carrying ${MIGRATION_NAME} exited ${deploy_rc}"
  exit "$deploy_rc"
fi
cr_finish
