#!/usr/bin/env bash
# bulk-send-pause.sh
#
# The stop for a bulk send that is going wrong, and nothing else. Sets or clears
# the platform's bulk_send_paused runtime switch on a deployed host, and prints
# what the switch reads afterwards. The third of the runtime levers, alongside
# scripts/payments-pause.sh and scripts/outbound-mail-pause.sh: same arguments,
# same append-only write, same reversal.
#
# WHAT IT STOPS, AND WHAT IT DOES NOT.
#
# Stopped, the outbox worker keeps draining transactional mail and stops
# releasing bulk mail. Verification links, password resets and receipts carry on
# arriving; the newsletter or announcement stops where it is. Queued bulk
# messages stay pending and go out when the switch is cleared.
#
# This is the lever for "call off the send", which during a staged first send to
# the membership is the thing most likely to be needed in a hurry.
#
# WHY NOT THE OUTBOX PAUSE.
#
# scripts/outbound-mail-pause.sh stops everything, including the verification
# mail somebody is waiting on to finish registering. Reaching for it to stop a
# newsletter strands those people for as long as the pause is held. Use this one
# whenever the problem is the bulk send rather than the mail system.
#
# WHY NOT JUST WAIT FOR THE AUTOMATIC HALT.
#
# The platform stops the bulk stream by itself when the bounce or complaint rate
# climbs, and that halt clears itself when the rate falls back. It answers a
# deliverability problem. It cannot answer "the wrong copy went out" or "that
# went to the wrong list", which are decisions, and a decision needs a switch
# somebody clears deliberately.
#
# WHY A SCRIPT AND NOT A BUTTON.
#
# The application reads this switch and has no write path to it, which is the
# rule both sibling switches follow.
#
# HOW IT WRITES.
#
# The configuration table is append-only, enforced by database triggers, so each
# stop and each release inserts a newer effective row rather than overwriting
# the last one. The history of every flip stays on the table, with the reason
# given, as its own audit trail. The value the platform acts on is read back
# from the same view the application reads, so what this prints is what is
# actually in force.
#
# Usage. Production is reached only as the shared footbag account, whose sudo
# password is never filed: the run asks for it once at the terminal.
#
#   bash scripts/bulk-send-pause.sh --target production --status
#   bash scripts/bulk-send-pause.sh --target production --pause  --reason "wrong list selected"
#   bash scripts/bulk-send-pause.sh --target production --resume --reason "list corrected"
#   ... --yes                staging only: skip the confirmation prompt, for
#                            tests and drills; production asks every time
#   ... --actor <member-id>  record who flipped it, so the platform's own
#                            configuration history answers that question rather
#                            than it falling back to host access logs
#
# Test seam: FOOTBAG_HOST_DB_FILE names the database file to read and write in
# place of the host's own, and the run says so on stderr.
#
# The host sudo password arrives on stdin, as with every other operator script
# here, so nothing secret reaches an argument list on either machine.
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

die() { echo "bulk-send-pause: $*" >&2; exit 1; }
# A refused invocation, before any work: exit 2, not a failed run.
usage_die() { echo "bulk-send-pause: $*" >&2; exit 2; }

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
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
  # tells the next person why the send stopped. Calling one off is exactly when
  # nobody writes it down, so it is required rather than defaulted.
  usage_die "--reason is required when pausing or resuming; it is recorded permanently"
fi

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/bulk-send-pause.sh --target ${TARGET} ${ACTION}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

if [[ "$ACTION" != "status" ]]; then
  verb="pause"; [[ "$ACTION" == "resume" ]] && verb="resume"
  echo ""
  if [[ "$ACTION" == "pause" ]]; then
    echo "About to STOP bulk sending on ${TARGET}."
    echo "  The outbox worker stops releasing bulk mail; queued bulk messages are"
    echo "  kept, not discarded, and go out when you resume."
    echo "  Transactional mail is unaffected: verification, password reset and"
    echo "  receipt messages keep going out throughout."
  else
    echo "About to RESUME bulk sending on ${TARGET}."
    echo "  The worker starts releasing bulk mail again, beginning with everything"
    echo "  queued while it was stopped, at the usual paced rate, unless the automatic"
    echo "  bounce and complaint halt or the outbound-mail pause is holding it."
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
    printf 'CONFIG_KEY=%q\n' 'bulk_send_paused'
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
  echo "bulk sending on ${TARGET}: STOPPED"
  echo "  Bulk messages are being kept; this switch does not hold transactional mail."
  echo "  Clear it with: scripts/bulk-send-pause.sh --target ${TARGET} --resume --reason '...'"
else
  # "NOT PAUSED" rather than "RELEASING": this switch is one of the things that
  # hold bulk mail, and a clear one does not show that any is going out.
  echo "bulk sending on ${TARGET}: NOT PAUSED"
  echo "  This switch is not holding bulk mail. The automatic bounce and complaint halt"
  echo "  or the outbound-mail pause may still be holding it; the admin system-health"
  echo "  page shows both."
  echo "  Stop it with: scripts/bulk-send-pause.sh --target ${TARGET} --pause --reason '...'"
fi
warn_switch_held "$result"
echo ""
echo "The admin system-health page shows this switch too."
