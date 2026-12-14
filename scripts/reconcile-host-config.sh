#!/usr/bin/env bash
# reconcile-host-config.sh
#
# Restores named runtime configuration values on a deployed host to the defaults
# the schema seeds, and says so when they already match.
#
# WHY A HOST NEEDS THIS AT ALL.
#
# Runtime configuration lives in the database, not in the environment file, so a
# rebuild-and-replace deploy carries whatever configuration rows the workstation
# database held. A value meant only for a developer's own machine therefore
# travels to whatever host that deploy lands on. It is the quietest kind of
# defect: nothing fails, no log says anything, and the host simply behaves
# differently from every document describing it until somebody notices the
# symptom and traces it back.
#
# The builder does not write developer-only rows into a database destined for
# a host. That protects each rebuild and cannot reach a host already carrying
# one, because a code deploy does not touch configuration rows. This is the
# scripted correction for that state.
#
# WHAT IT WRITES.
#
# The configuration table is append-only, enforced by database triggers, so a
# correction is a newer effective row rather than an edit. Both rows stay on the
# record with their reasons, which is the point: the history says what the host
# was doing and when that stopped.
#
# The value restored is the one the schema seeds for that key, read from the
# database itself rather than named here. A constant repeated in this script
# would be a second source of truth, and the two would drift without anything
# catching it.
#
# WHAT IT DOES NOT DO.
#
# It does not turn a switch on or off, and it is not the way to change a value
# deliberately. An administrator changing a setting does that through the admin
# surfaces; the two runtime kill switches have their own scripts. This one only
# ever moves a value back to its seeded default, so the worst it can do is undo
# a deliberate change, which --status shows you before --apply writes anything.
#
# Usage (the sudo password is read from stdin, line 1).
#
# Which file holds that password follows the account the alias connects as, and
# each account has its own file per environment, because staging and production
# are separate hosts with separate passwords:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt   ~/AWS/AWS_OPERATOR_PRODUCTION.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A run started without the redirect names the one it needs.
#
#   < ~/AWS/AWS_OPERATOR_PRODUCTION.txt bash scripts/reconcile-host-config.sh --target production --status
#   < ~/AWS/AWS_OPERATOR_PRODUCTION.txt bash scripts/reconcile-host-config.sh --target production --apply --reason "<why>"
#   ... --key <name>   reconcile one named key instead of the default set
#   ... --actor <id>   record who did it on the row
#   ... --yes          accept the confirmation in advance, where no terminal is attached (staging only)
#
# Confirmations are read from the terminal, never from stdin: stdin carries the
# credential file, and a prompt reading it would swallow the password.
#
# Exit: 0 done; 1 failed, not confirmed, or refused after looking at the
# environment; 2 usage error, refused before any work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

REMOTE_HALF="${SCRIPT_DIR}/internal/reconcile-host-config-remote.sh"
# Sent ahead of the half: the lock reports through the report library.
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
DB_FILE_DEFAULT="/srv/footbag/db/footbag.db"

# The keys a host is known to be able to acquire a developer-only value for.
# Deliberately a short, named list rather than every key in the table: this
# script exists to undo a specific class of accident, and reconciling everything
# would silently revert deliberate administrator changes alongside it.
DEFAULT_KEYS="outbox_poll_interval_seconds"

TARGET=""
ACTION=""
REASON=""
ACTOR=""
KEYS=""
DB_FILE="${DB_FILE_DEFAULT}"
# Test seam: FOOTBAG_HOST_DB_FILE names the database file the remote half reads
# and writes, so a suite can drive it against a scratch copy. An operator run
# leaves it unset; the database is always the host's own.
if [[ -n "${FOOTBAG_HOST_DB_FILE:-}" ]]; then
  DB_FILE="$FOOTBAG_HOST_DB_FILE"
  echo "NOTE: using a stand-in database file (FOOTBAG_HOST_DB_FILE): ${DB_FILE}" >&2
fi

die() { echo "reconcile-host-config: $*" >&2; exit 1; }
# A refused invocation, before any work: exit 2, not a failed run.
usage_die() { echo "reconcile-host-config: $*" >&2; exit 2; }

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || usage_die "--target requires an environment name." ;;
    --status)  ACTION="status"; shift ;;
    --apply)   ACTION="apply"; shift ;;
    --key)     [[ $# -ge 2 ]] || usage_die "--key requires a value."
               KEYS="${KEYS:+$KEYS }$2"; shift 2 ;;
    --reason)  [[ $# -ge 2 ]] || usage_die "--reason requires a value."
               REASON="$2"; shift 2 ;;
    --actor)   [[ $# -ge 2 ]] || usage_die "--actor requires a value."
               ACTOR="$2"; shift 2 ;;
    --yes)     ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) usage_die "unknown argument '$1' (try --help)" ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi

[[ -n "$ACTION" ]] || usage_die "one of --status or --apply is required"

if [[ "$ACTION" == "apply" && -z "$REASON" ]]; then
  # The reason lands on the permanent row and is the only thing telling the next
  # reader why the value moved. A correction with no reason reads, later, like
  # an unexplained configuration change.
  usage_die "--reason is required when applying; it is recorded permanently"
fi

[[ -n "$KEYS" ]] || KEYS="$DEFAULT_KEYS"

# post_cutover is the go-live latch that refuses every destructive rebuild of
# the live database. Its seeded value is pre-live, so restoring it to the seed
# would re-arm those rebuilds; it is moved only by its own cutover scripts.
for key in $KEYS; do
  [[ "$key" != "post_cutover" ]] \
    || usage_die "post_cutover is the go-live latch and is never restored to its seeded value here; nothing was changed"
done

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/reconcile-host-config.sh --target ${TARGET} --${ACTION}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

if [[ "$ACTION" == "apply" ]]; then
  echo ""
  echo "About to restore these configuration values on ${TARGET} to their seeded defaults:"
  for key in $KEYS; do echo "  ${key}"; done
  echo ""
  echo "  A newer effective row is appended per value that differs; nothing is edited."
  echo "  Run --status first if you have not, so you see what will change."
  echo "  Reason recorded: ${REASON}"
  echo ""
  if ! confirm_from_tty "Type 'APPLY' to apply: " "APPLY"; then
    die "not confirmed; nothing was changed"
  fi
fi

result=""
# The remote half writes progress to stderr and only the CONFIG_ lines to
# stdout, so a diagnostic can never be mistaken for a result.
if ! result="$(
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'DB_FILE=%q\n' "$DB_FILE"
    printf 'KEYS=%q\n' "$KEYS"
    printf 'ACTION=%q\n' "$ACTION"
    printf 'REASON=%q\n' "${REASON:-status read}"
    printf 'ACTOR=%q\n' "${ACTOR:-}"
    cat "$REPORT_LIB" "$LOCK_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
)"; then
  die "the remote step failed; nothing is assumed about the host's configuration"
fi

echo ""
printf '%s\n' "$result" | sed -n 's/^CONFIG_OK=/  matches seeded default: /p'
printf '%s\n' "$result" | sed -n 's/^CONFIG_DRIFT=/  DIFFERS from seeded default: /p'
printf '%s\n' "$result" | sed -n 's/^CONFIG_RESTORED=/  restored: /p'

DRIFT="$(printf '%s\n' "$result" | sed -n 's/^CONFIG_DRIFT_FOUND=//p' | tail -1)"
WRITTEN="$(printf '%s\n' "$result" | sed -n 's/^CONFIG_ROWS_WRITTEN=//p' | tail -1)"
[[ -n "$DRIFT" ]] || die "the host did not report a result"

echo ""
if [[ "$ACTION" == "status" ]]; then
  if [[ "$DRIFT" == "1" ]]; then
    echo "configuration on ${TARGET}: DIFFERS from the seeded defaults above."
    echo "  Correct it with: scripts/reconcile-host-config.sh --target ${TARGET} --apply --reason '...'"
  else
    echo "configuration on ${TARGET}: every checked value matches its seeded default."
  fi
else
  echo "configuration on ${TARGET}: ${WRITTEN} value(s) restored."
  echo "  The running application picks a value up on its next read; the outbox"
  echo "  interval is re-read each pass, so it takes effect without a restart."
fi
