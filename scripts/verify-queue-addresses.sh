#!/usr/bin/env bash
# verify-queue-addresses.sh -- the work-queue area addresses in one run.
#
# Each work-queue area has a group address the platform mails its digests to.
# A group that bounced mail before it could receive any is on the SES
# suppression list, and SES then withholds every message to it in silence. For
# each area this takes the address off the list
# (scripts/ses-remove-suppressed-destination.sh) and sends it one message
# (scripts/verify-prod-email.sh), proved by the MessageId SES returns. The
# treasurer's address is taken off the list as well and is sent nothing.
#
# Production only: the groups exist nowhere else. Each removal and each send
# asks for its own typed APPLY at the terminal, and no flag answers them.
#
# An address that cannot be taken off the list is sent nothing; the run goes on
# to the rest and ends non-zero, naming it. Running it again is safe: an
# address already off the list is left alone, and each group gets one more
# test message.
#
# Usage:
#   bash scripts/verify-queue-addresses.sh --target production
#
# Test seams: VERIFY_QUEUE_REMOVE_BIN and VERIFY_QUEUE_SEND_BIN replace the two
# scripts; the run says on stderr when one is in use.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""
usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done
require_target "$TARGET" production || exit 2

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

REMOVE="${VERIFY_QUEUE_REMOVE_BIN:-${SCRIPT_DIR}/ses-remove-suppressed-destination.sh}"
SEND="${VERIFY_QUEUE_SEND_BIN:-${SCRIPT_DIR}/verify-prod-email.sh}"
for seam in VERIFY_QUEUE_REMOVE_BIN VERIFY_QUEUE_SEND_BIN; do
  [[ -z "${!seam:-}" ]] \
    || echo "NOTE: using a stand-in (${seam}); this run proves nothing about production." >&2
done

# Runs one child at the terminal, never captured, since it asks for its own
# APPLY. An interrupted child ends the run; any other failure is returned.
run_child() {
  local rc=0
  bash "$@" || rc=$?
  case "$rc" in 129|130|143) exit "$rc" ;; esac
  return "$rc"
}

# Takes one address off the list. A declined removal exits non-zero without an
# error of its own, so the error is recorded here.
clear_address() {
  local rc=0
  run_child "$REMOVE" --target "$TARGET" --address "$1" || rc=$?
  (( rc == 0 )) && return 0
  cr_error "$1: not proved off the suppression list (exit ${rc}); nothing was sent to it"
  return 1
}

for area in finance membership platform sanctioning freestyle moderation; do
  address="queue-${area}@footbag.org"
  echo ""
  echo "== ${address} =="
  clear_address "$address" || continue
  rc=0
  run_child "$SEND" --profile footbag-production-runtime --read-profile footbag-operator \
    --inbox "$address" || rc=$?
  (( rc == 0 )) || cr_error "${address}: the test message was not proved sent (exit ${rc})"
done

echo ""
echo "== ifpa-treasurer@footbag.org =="
if clear_address ifpa-treasurer@footbag.org && (( ${#CR_ERRORS[@]} == 0 )); then
  cr_proved "all six work-queue area addresses are off the suppression list and were each sent a message, and the treasurer's address is off the list"
fi
cr_finish
