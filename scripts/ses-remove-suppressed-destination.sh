#!/usr/bin/env bash
# ses-remove-suppressed-destination.sh -- take one address the platform sends
# to off an environment's SES account-level suppression list, so mail to it is
# delivered again.
#
# SES puts an address on the account's suppression list when mail to it
# bounces or draws a complaint, and from then on drops every message to it from
# any sender in the account. The platform switches a queue address off when it
# bounces. Once the mailbox behind it is fixed, the address is still suppressed
# at SES until someone removes it, and turning it back on in the platform alone
# would only queue mail SES drops. This script is that removal.
#
# What it does:
#   - Reads the suppression list and finds every entry whose address matches
#     the one given without regard to letter case. SES matches an entry only by
#     its exact spelling, so an entry stored as Queue-Finance@footbag.org is
#     found here and removed by that spelling. No match is reported as nothing
#     to do.
#   - Otherwise states what will change (each stored spelling, the environment,
#     and the reason and time SES recorded), and after the typed confirmation
#     deletes each entry. Then reads the list again and requires no entry to
#     match: that read, not the delete call, is the proof.
#
# What it refuses:
#   - a target it was not given; there is no default.
#   - any address but these, compared without regard to letter case:
#     queue-<finance|membership|platform|sanctioning|freestyle|moderation>@footbag.org;
#     ifpa-treasurer@footbag.org, where the payment reconciliation digest goes;
#     and, with --admin-login, another @footbag.org address that the target's
#     own database reads, in this same run, as the sign-in address of a living
#     administrator. Every other suppressed address stays suppressed, admin@
#     and the other role addresses included: SES stopped it for cause, and the
#     platform never sends to a receive-only role address.
#   - to change anything without the typed confirmation, read from the
#     terminal. --yes stands in for it on staging only: production asks every
#     time, and a run with no terminal is refused there.
#   - to go on after a read that failed.
#
# Usage:
#   bash scripts/ses-remove-suppressed-destination.sh \
#     --target <staging|production> --address <address>
#   bash scripts/ses-remove-suppressed-destination.sh \
#     --target production --address <administrator's address> --admin-login
#   bash scripts/ses-remove-suppressed-destination.sh \
#     --target staging --address <address> --yes
#
# --admin-login reads the target's database through scripts/host-diagnostics.sh,
# so it needs what that script needs: the pinned host keys, and the host's sudo
# password, read from the operator credential file on staging and typed at the
# terminal on production. Only a digest of the address crosses to the host.
#
# Exits 0 when the address is not on the list (removed by this run, or never
# there), 1 when it is still on it or could not be read or removed, and 2 on a
# usage error.
#
# Test seams (CI only; operators never set these), each announced on stderr,
# because a stubbed run proves nothing about the account:
#   SES_SUPPRESSION_AWS_BIN    replaces the AWS CLI
#   SES_SUPPRESSION_DIAG_BIN   replaces scripts/host-diagnostics.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The terminal confirmation and the target guard. Sourcing it also assigns
# ASSUME_YES, so no value exported in the operator's shell can answer the
# confirmation.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""
ADDRESS=""
ADMIN_LOGIN=0
QUEUE_ADDRESS_RE='^queue-(finance|membership|platform|sanctioning|freestyle|moderation)@footbag\.org$'
TREASURER_ADDRESS='ifpa-treasurer@footbag.org'
FOOTBAG_ADDRESS_RE='^[a-z0-9._%+-]+@footbag\.org$'

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    --address) ADDRESS="${2:-}"; shift 2 || { echo "ERROR: --address requires an argument" >&2; exit 2; } ;;
    --admin-login) ADMIN_LOGIN=1; shift ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi
if [[ -z "$ADDRESS" ]]; then
  echo "ERROR: --address is required: the address to take off the list." >&2
  exit 2
fi
# Compared, never sent, in lower case: the list is matched without regard to
# case below, and the delete uses each entry's stored spelling.
ADDRESS="${ADDRESS,,}"
NEEDS_ADMIN_READ=0
if [[ "$ADDRESS" =~ $QUEUE_ADDRESS_RE || "$ADDRESS" == "$TREASURER_ADDRESS" ]]; then
  :
elif (( ADMIN_LOGIN )) && [[ "$ADDRESS" =~ $FOOTBAG_ADDRESS_RE ]]; then
  NEEDS_ADMIN_READ=1
else
  echo "ERROR: '${ADDRESS}' is not an address this script takes off the list." >&2
  echo "       Only queue-<finance|membership|platform|sanctioning|freestyle|moderation>@footbag.org," >&2
  echo "       ifpa-treasurer@footbag.org, or with --admin-login a living administrator's" >&2
  echo "       @footbag.org sign-in address is taken off here; any other address stays suppressed." >&2
  exit 2
fi

# One closing report from here on. Sourced after the usage checks, so a usage
# error keeps its plain exit 2.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

AWS_BIN="${SES_SUPPRESSION_AWS_BIN:-aws}"
DIAG_BIN="${SES_SUPPRESSION_DIAG_BIN:-${SCRIPT_DIR}/host-diagnostics.sh}"
if [[ -n "${SES_SUPPRESSION_DIAG_BIN:-}" ]]; then
  echo "NOTE: using a stand-in for the host diagnostics (SES_SUPPRESSION_DIAG_BIN); this run proves nothing about the database." >&2
fi
if [[ -n "${SES_SUPPRESSION_AWS_BIN:-}" ]]; then
  echo "NOTE: using a stand-in for the AWS CLI (SES_SUPPRESSION_AWS_BIN); this run proves nothing about the account." >&2
else
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  aws_profile_ensure || cr_die "the AWS identity for this run could not be settled; nothing was read or changed"
fi

LIST="${TARGET} SES suppression list"

# The administrator read: the target's own database, now. Only the SHA-256 of
# the lower-cased address goes to the host, so the address is in no argv there;
# the host compares it with the digest of each living administrator's
# normalised sign-in address. MATCH (exit 0) and NO MATCH (exit 3) are answers;
# anything else is a read that failed, and a failed read is never a match.
if (( NEEDS_ADMIN_READ )); then
  # Production's host password is never filed, so it is asked for here and
  # handed to the read down a pipe; staging's read opens its own file.
  if [[ "$TARGET" == production ]]; then
    operator_password_acquire "footbag-production" \
      || cr_die "the administrator read needs the production host sudo password; nothing was changed"
  fi
  digest="$(printf '%s' "$ADDRESS" | sha256sum | cut -d' ' -f1)"
  diag_out="$(mktemp "$(_cr_tmp)/ses-admin-read.XXXXXX")"
  diag_rc=0
  # The read decides what this run does next, so its own report goes to a
  # private file rather than into this one: NO MATCH is an answer, and a failed
  # read is refused below with its reason. Its one-line summary of that report
  # is not the reason, so it is passed over when quoting one.
  diag_report="$(mktemp "$(_cr_tmp)/ses-admin-read-report.XXXXXX")"
  if [[ "$TARGET" == production ]]; then
    FOOTBAG_CR_REPORT_TO="$diag_report" FOOTBAG_HOST_PASSWORD_HANDOFF=1 \
      bash "$DIAG_BIN" --target "$TARGET" admin-login-hash "$digest" \
      < <(printf '%s\n' "$SUDO_PASS") >"$diag_out" 2>&1 || diag_rc=$?
  else
    FOOTBAG_CR_REPORT_TO="$diag_report" bash "$DIAG_BIN" --target "$TARGET" admin-login-hash "$digest" \
      </dev/null >"$diag_out" 2>&1 || diag_rc=$?
  fi
  if (( diag_rc == 3 )) && grep -qx 'ADMIN-LOGIN NO MATCH' "$diag_out"; then
    echo "ERROR: ${TARGET}'s database does not read ${ADDRESS} as the sign-in address of a living administrator; nothing was changed." >&2
    cr_unproved "the removal of ${ADDRESS}: not a living administrator's sign-in address on ${TARGET}, and nothing was changed"
    cr_finish_with 1 REFUSED
  fi
  if (( diag_rc != 0 )) || ! grep -qx 'ADMIN-LOGIN MATCH' "$diag_out"; then
    cr_die "${TARGET}'s database could not be read for its administrators (exit ${diag_rc}: $(grep -v -e '^[[:space:]]*$' -e '^==== host-diagnostics\.sh: ' "$diag_out" | tail -n 1 || [[ $? == 1 ]])). Nothing was changed."
  fi
  echo "  ${TARGET}'s database reads ${ADDRESS} as a living administrator's sign-in address"
fi

# The address goes to the AWS CLI only in the delete, as --email-address, the
# only way that call takes it short of an input document, so it is in the
# CLI's argv on this workstation. That is acceptable here: the addresses this
# script admits are the platform's published role addresses or an
# administrator's own sign-in address, none of them a secret. It is printed
# only where the statement of the change and the closing report must name it.

# read_matches: sets MATCHES to one line per entry whose address equals the
# one given without regard to case, "<stored spelling><TAB><reason><TAB><time>",
# or returns 1 with LIST_ERROR holding the tool's own last line. The CLI pages
# through the whole list itself.
read_matches() {
  local out err rc=0
  MATCHES=""; LIST_ERROR=""
  err="$(mktemp "$(_cr_tmp)/ses-read-err.XXXXXX")"
  out="$("$AWS_BIN" sesv2 list-suppressed-destinations \
    --query 'SuppressedDestinationSummaries[].[EmailAddress,Reason,LastUpdateTime]' --output text \
    --region us-east-1 </dev/null 2>"$err")" || rc=$?
  if (( rc != 0 )); then
    LIST_ERROR="$(grep -v '^[[:space:]]*$' "$err" | tail -n 1 || [[ $? == 1 ]])"
    [[ -n "$LIST_ERROR" ]] || LIST_ERROR="the AWS CLI exited ${rc} and printed nothing"
    return 1
  fi
  MATCHES="$(ADDR="$ADDRESS" awk -F'\t' 'tolower($1) == ENVIRON["ADDR"]' <<<"$out")"
  return 0
}

echo "== ${LIST}: ${ADDRESS} =="
read_matches || cr_die "${ADDRESS} on the ${LIST} could not be read: ${LIST_ERROR}. Nothing was changed."
if [[ -z "$MATCHES" ]]; then
  echo "${ADDRESS} is not on the ${LIST}; nothing to do."
  cr_proved "${ADDRESS} is not on the ${LIST}; nothing to do"
  cr_finish
fi

echo ""
echo "About to change the ${LIST}:"
echo "  address:          ${ADDRESS}"
while IFS=$'\t' read -r stored reason since; do
  [[ -z "$reason" || "$reason" == "None" ]] && reason="not returned"
  [[ -z "$since" || "$since" == "None" ]] && since="an unread time"
  echo "  SES lists it as:  ${stored}"
  echo "  SES recorded:     ${reason}, since ${since}"
done <<<"$MATCHES"
echo "  change:           remove it from the list, so SES delivers to it again"
echo ""
if ! confirm_from_tty "Type 'APPLY' to remove ${ADDRESS} from the ${LIST}: " "APPLY"; then
  echo "Not confirmed; nothing was changed." >&2
  cr_unproved "the removal of ${ADDRESS}: not confirmed, and nothing was changed"
  cr_finish_with 1 ABORTED
fi

# AWS's own last line from a failed delete, for the error that reports it.
CHANGE_ERR="$(mktemp "$(_cr_tmp)/ses-change-err.XXXXXX")"
aws_said() { grep -v '^[[:space:]]*$' "$CHANGE_ERR" | tail -n 1 || [[ $? == 1 ]]; }
while IFS=$'\t' read -r stored _; do
  if ! "$AWS_BIN" sesv2 delete-suppressed-destination --email-address "$stored" --region us-east-1 \
      </dev/null >/dev/null 2>"$CHANGE_ERR"; then
    cr_die "${stored} could not be removed; it is still on the ${LIST}. AWS answered: $(aws_said)"
  fi
done <<<"$MATCHES"
echo "  delete accepted; reading the list again to prove it"

# The proof: SES's own list holds no entry matching the address in any case.
if ! read_matches; then
  cr_die "the delete was accepted, but ${ADDRESS} on the ${LIST} could not be read back: ${LIST_ERROR}"
fi
if [[ -n "$MATCHES" ]]; then
  cr_die "${ADDRESS} is still on the ${LIST} after the delete was accepted (SES lists $(cut -f1 <<<"$MATCHES" | paste -sd' '))"
fi
echo "  ${ADDRESS} is no longer on the ${LIST}"
cr_proved "${ADDRESS} removed from the ${LIST}; the read-back finds it not on the list"
cr_finish
