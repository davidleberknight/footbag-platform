#!/usr/bin/env bash
# outbound-mail-pause.sh
#
# The fast stop for outbound mail. Sets or clears the platform's
# email_outbox_paused runtime switch on a deployed host, and prints what the
# switch reads afterwards. The sibling of scripts/payments-pause.sh: same
# arguments, same append-only write, same reversal.
#
# WHAT IT STOPS, AND WHAT IT DOES NOT.
#
# Paused, the outbox worker stops draining. Nothing is sent and nothing is lost:
# every queued message stays pending, and resuming sends them, except bulk mail
# that the bulk-send pause or the automatic bounce and complaint halt still
# holds. Enqueuing carries on, so a member who registers while mail is paused
# still has their verification email waiting rather than never written at all.
#
# It is therefore the right lever for "stop mail going out while we work out
# what is wrong". Note what that means for anyone mid-registration: their
# verification mail waits with everything else, so a pause held for long enough
# strands them until it is lifted.
#
# WHY THIS AND NOT DISARMING.
#
# Disarming email (scripts/arming.sh --target <env> --switch email --state dark) is NOT a
# pause. A dark production runs the stub sender exactly like staging, so the
# drain keeps going: every queued message is reported delivered, marked sent and
# its body cleared, and none of it is delivered once email is armed again. A
# pause keeps the queue intact and sends it when lifted.
#
# Disarming is also slow: a values-file edit, an apply and a full deploy, so it
# takes minutes rather than seconds, and coming back costs the same again. This
# script is one command and reverses with one. Disarm only to take the provider
# integration itself out of the picture.
#
# WHY A SCRIPT AND NOT A BUTTON.
#
# The application reads this switch and has no write path to it. Halting
# outbound mail is a System Administrator action rather than something an
# application administrator does from a browser, which is the same rule the
# payments switch follows.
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
#   bash scripts/outbound-mail-pause.sh --target production --status
#   bash scripts/outbound-mail-pause.sh --target production --pause  --reason "wrong template went out"
#   bash scripts/outbound-mail-pause.sh --target production --resume --reason "template corrected"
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

die() { echo "outbound-mail-pause: $*" >&2; exit 1; }
# A refused invocation, before any work: exit 2, not a failed run.
usage_die() { echo "outbound-mail-pause: $*" >&2; exit 2; }

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text. It had: the fixed range
  # stopped five lines short and --help ended mid-sentence.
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
  # tells the next person why mail stopped. An incident is exactly when nobody
  # remembers, so it is required rather than defaulted.
  usage_die "--reason is required when pausing or resuming; it is recorded permanently"
fi

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/outbound-mail-pause.sh --target ${TARGET} ${ACTION}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

if [[ "$ACTION" != "status" ]]; then
  verb="pause"; [[ "$ACTION" == "resume" ]] && verb="resume"
  echo ""
  if [[ "$ACTION" == "pause" ]]; then
    echo "About to PAUSE outbound mail on ${TARGET}."
    echo "  The outbox worker stops draining; nothing is sent."
    echo "  Queued messages are kept, not discarded, and go out when you resume."
    echo "  Anyone mid-registration waits for their verification mail until then."
  else
    echo "About to RESUME outbound mail on ${TARGET}."
    echo "  The worker starts draining again, beginning with everything queued"
    echo "  while it was paused, except bulk mail that the bulk-send pause or the"
    echo "  automatic bounce and complaint halt is holding."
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
    printf 'CONFIG_KEY=%q\n' 'email_outbox_paused'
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
  echo "outbound mail on ${TARGET}: PAUSED"
  echo "  The outbox worker is not draining; queued messages are being kept."
  echo "  Clear it with: scripts/outbound-mail-pause.sh --target ${TARGET} --resume --reason '...'"
else
  echo "outbound mail on ${TARGET}: DRAINING"
  # Only this switch was read, and it is not the only thing that holds bulk mail.
  echo "  This switch is not holding any mail. The bulk-send pause or the automatic"
  echo "  bounce and complaint halt may still be holding bulk mail; the admin"
  echo "  system-health page shows both."
  echo "  Stop it with: scripts/outbound-mail-pause.sh --target ${TARGET} --pause --reason '...'"
fi
warn_switch_held "$result"
echo ""
echo "The admin system-health page shows this same state."
