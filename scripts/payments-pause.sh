#!/usr/bin/env bash
# payments-pause.sh
#
# The fast stop for payments. Sets or clears the platform's payments_paused
# runtime switch on a deployed host, and prints what the switch reads
# afterwards.
#
# WHAT IT STOPS, AND WHAT IT DOES NOT.
#
# Paused, the platform refuses to start any new membership purchase, donation
# or event-registration payment:
# the check runs before the eligibility test, before the throttle bucket, and
# before any call reaches the provider, so a paused platform opens no checkout
# session at all. It keeps processing webhooks, which is deliberate. Money
# already in flight when the switch went on still settles, still grants the tier
# it paid for, and still sends its receipt. Stopping that too would take a
# payment from a member and give them nothing.
#
# It is therefore the right lever for "something is wrong, stop taking money"
# and the wrong lever for "the provider itself is the problem". The full stop is
# disarming (scripts/arming.sh --target production --switch payments
# --state dark --profile <prod-profile>), which swaps the live adapter out
# entirely; it takes a few minutes, requires the provider's webhook endpoint be
# disabled first, and is a deploy. Reach for this one first: it is seconds, and
# it is reversible with the same command.
#
# WHY A SCRIPT AND NOT A BUTTON.
#
# The application has no write path to this switch and none is planned. Halting
# live payments is a System Administrator action, not something an application
# administrator does from a browser, and the design says so twice. Without this
# script the switch would be readable and unwritable, and the documented kill
# switch could only be pulled by hand-writing SQL into the production database
# during an incident.
#
# The admin payments-health page shows the switch's state and names this script
# as what clears it, so an administrator who sees a paused platform knows what
# happened and who can undo it.
#
# HOW IT WRITES.
#
# The configuration table is append-only, enforced by database triggers, so each
# pause and each resume inserts a newer effective row rather than overwriting
# the last one. The history of every flip stays on the table, with the reason
# given, as its own audit trail. The value the platform acts on is read back
# from the same view the application reads, so what this prints is what is
# actually in force.
#
# Usage. Production is reached only as the shared footbag account, whose sudo
# password is never filed: the run asks for it once at the terminal.
#
#   bash scripts/payments-pause.sh --target production --status
#   bash scripts/payments-pause.sh --target production --pause  --reason "duplicate charges reported"
#   bash scripts/payments-pause.sh --target production --resume --reason "fixed in 1a2b3c4"
#   ... --yes                staging only: skip the confirmation prompt, for
#                            tests and drills; production asks every time
#   ... --actor <member-id>  record who flipped it, so the platform's own
#                            configuration history answers that question rather
#                            than it falling back to host access logs; an id
#                            that is not an admin member is refused and
#                            nothing is written
#
# Test seam: FOOTBAG_HOST_DB_FILE names the database file to read and write in
# place of the host's own, and the run says so on stderr.
#
# On staging the host sudo password arrives on stdin; on production it is typed
# at the terminal, and nothing secret reaches an argument list on either
# machine.
#
# Exit: 0 done; 1 failed, not confirmed, or refused after looking at the
# environment; 2 usage error, refused before any work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

REMOTE_HALF="${SCRIPT_DIR}/internal/runtime-pause-remote.sh"
# Travels ahead of the half, which holds the host's database operation lock
# through the write when it is free and never waits for it.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
DB_FILE_DEFAULT="/srv/footbag/db/footbag.db"

TARGET=""
ACTION=""
REASON=""
ACTOR=""
ASSUME_YES="no"
DB_FILE="${DB_FILE_DEFAULT}"
# The test seam: a suite names its own database file. Said aloud, because a run
# against a stand-in proves nothing about the host's own database.
if [[ -n "${FOOTBAG_HOST_DB_FILE:-}" ]]; then
  DB_FILE="$FOOTBAG_HOST_DB_FILE"
  echo "NOTE: using a stand-in database file (FOOTBAG_HOST_DB_FILE): ${DB_FILE}" >&2
fi

die() { echo "payments-pause: $*" >&2; exit 1; }
# A refused invocation, before any work: exit 2, not a failed run.
usage_die() { echo "payments-pause: $*" >&2; exit 2; }

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text. It had: the fixed range
  # stopped two lines short of the end of the header.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an environment name." >&2; exit 2; } ;;
    --status)  ACTION="status"; shift ;;
    --pause)   ACTION="pause";  shift ;;
    --resume)  ACTION="resume"; shift ;;
    --reason)  [[ $# -ge 2 ]] || { echo "ERROR: --reason requires a value." >&2; exit 2; }
               REASON="$2"; shift 2 ;;
    --actor)   [[ $# -ge 2 ]] || { echo "ERROR: --actor requires a value." >&2; exit 2; }
               ACTOR="$2"; shift 2 ;;
    --yes)     ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) usage_die "unknown argument '$1' (try --help)" ;;
  esac
done

[[ -n "$ACTION" ]] || usage_die "one of --status, --pause or --resume is required"
[[ "$TARGET" == "production" || "$TARGET" == "staging" ]] \
  || usage_die "--target must be production or staging (got '${TARGET}')"
# A production change is confirmed at the terminal every time, a pause as much
# as a resume, so nothing unattended writes production. --yes is for staging.
if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi

if [[ "$ACTION" != "status" && -z "$REASON" ]]; then
  # The reason lands on the permanent config row and is the only thing that
  # tells the next person why payments stopped. An incident is exactly when
  # nobody remembers, so it is required rather than defaulted.
  usage_die "--reason is required when pausing or resuming; it is recorded permanently"
fi

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/payments-pause.sh --target ${TARGET} ${ACTION}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

if [[ "$ACTION" != "status" ]]; then
  verb="pause"; [[ "$ACTION" == "resume" ]] && verb="resume"
  echo ""
  if [[ "$ACTION" == "pause" ]]; then
    echo "About to PAUSE payments on ${TARGET}."
    echo "  New purchases, donations and event-registration payments will be"
    echo "  refused immediately."
    echo "  Payments already in flight will still settle, and webhooks keep processing."
    echo "  This does NOT disarm the live adapter; use scripts/arming.sh for that."
  else
    echo "About to RESUME payments on ${TARGET}."
    echo "  New purchases, donations and event-registration payments will be"
    echo "  accepted again immediately."
  fi
  echo "  Reason recorded: ${REASON}"
  echo ""
  # The shared helper honours --yes itself, so the skip and the prompt are one
  # path and the confirmation cannot be answered any way the helper does not allow.
  confirm_from_tty "Type 'APPLY' to ${verb}: " "APPLY" \
    || die "not confirmed; nothing was changed"
fi

result=""
# The remote half writes progress to stderr and only its SWITCH_ lines
# to stdout, so a diagnostic can never be mistaken for the value.
if ! result="$(
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'DB_FILE=%q\n' "$DB_FILE"
    printf 'CONFIG_KEY=%q\n' 'payments_paused'
    printf 'ACTION=%q\n' "$ACTION"
    printf 'REASON=%q\n' "${REASON:-status read}"
    printf 'ACTOR=%q\n' "${ACTOR:-}"
    cat "$LOCK_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
)"; then
  die "the remote step failed; nothing is assumed about the switch state"
fi

state="$(printf '%s\n' "$result" | sed -n 's/^SWITCH_PAUSED=//p' | tail -1)"
[[ -n "$state" ]] || die "the host did not report a switch state"
# Only 1 and 0 mean anything to the platform. Any other stored value is a row
# written wrong, and reporting it as either state would tell the operator
# something the platform is not doing. The value is a flag, not a secret.
[[ "$state" == "0" || "$state" == "1" ]] \
  || die "the switch reads an unexpected value '${state}' (expected 0 or 1); not reporting it as paused or clear"

echo ""
if [[ "$state" == "1" ]]; then
  echo "payments on ${TARGET}: PAUSED"
  echo "  New purchases, donations and event-registration payments are being refused."
  echo "  Webhooks are still processed, so in-flight payments settle normally."
  echo "  Clear it with: scripts/payments-pause.sh --target ${TARGET} --resume --reason '...'"
else
  # "NOT PAUSED" rather than "LIVE", and the qualifier is not pedantry. This lever
  # is one of two switches, and it is the weaker one: it decides whether the
  # platform refuses a checkout, while the arming switch decides whether the live
  # payment adapter boots at all. Before go-live the correct state is this lever
  # clear and payments dark, and a line reading "payments: LIVE / donations are
  # being accepted" describes that state as the opposite of what it is. An operator
  # reading it on a production host would believe real money can move.
  echo "payments on ${TARGET}: NOT PAUSED"
  echo "  This lever is not refusing anything. Whether real money can move is a"
  echo "  separate question, decided by the arming switch: with payments dark the"
  echo "  host runs the stub adapter and a checkout takes no money however this"
  echo "  lever reads. The two together are reported by:"
  echo "    scripts/bringup-status.sh --target ${TARGET}"
  echo "  Pause with: scripts/payments-pause.sh --target ${TARGET} --pause --reason '...'"
fi
warn_switch_held "$result"
echo ""
echo "The admin payments-health page shows this same state at /admin/payments/health."
