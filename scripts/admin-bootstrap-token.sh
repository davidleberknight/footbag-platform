#!/usr/bin/env bash
# admin-bootstrap-token.sh
#
# Full lifecycle for the single-shot administrator bootstrap token, in one
# wrapper so the operator never has to remember raw `aws ssm` commands. It
# makes the first administrator, and adds one when none of the others can
# serve; it takes the role from nobody.
#
#   provision  Generate a fresh token (openssl rand -hex 32) for one member and
#              store it, with that member, the reason and an expiry 24 hours
#              on, as one JSON SecureString at
#              /footbag/<target>/app/bootstrap/admin_token. Print the token
#              ONCE for out-of-band handoff to that member. Refuses to
#              overwrite an existing parameter (a live token means a handoff
#              is already in flight; run cleanup first if it must be replaced).
#              --member <profile name> is the last part of the member's
#              profile address, /members/<profile name>. --reason <text> is
#              kept in the audit record, so it must name no one. Either one
#              left out is asked for on the terminal.
#   status     Report whether the parameter exists, and when its token
#              expires, without reading the token. Present means unclaimed,
#              or the claim succeeded but the app's self-delete failed (the
#              admin.bootstrap_token_delete_failed operational alarm fires
#              in that case; run cleanup). Absent means consumed cleanly or
#              never provisioned. With --wait-minutes <n>, it waits for the
#              claim: while the token is present it says where to submit it
#              and checks again, and it exits 3 if the token is still present
#              after n minutes. A successful claim spends the token, so its
#              absence is the claim's proof.
#   cleanup   Delete the parameter. Use after a successful claim whose
#              self-delete failed, or to abort a pending handoff. Asks for
#              a typed APPLY on a terminal, with no flag to skip it: a
#              pending token is a live credential someone may be about to
#              use, and deleting it cannot be undone.
#
# The app consumes the token at POST /admin/bootstrap-claim: when the member it
# was made for submits it in time, it grants the role atomically and then
# deletes this parameter itself. An expired token is refused there but stays
# stored until cleanup deletes it.
# This script covers provisioning and the failure windows around that flow.
# The token value is written to SSM via a 0600 temp file (cli-input-json)
# so it never appears in process arguments; it is printed to the terminal
# exactly once for the handoff.
#
# Usage:
#   scripts/admin-bootstrap-token.sh --target staging --profile <staging-profile> provision
#   scripts/admin-bootstrap-token.sh --target production --profile <prod-profile> \
#     --member <profile name> --reason '<why, naming no one>' provision
#   scripts/admin-bootstrap-token.sh --target production --profile <prod-profile> status
#   scripts/admin-bootstrap-token.sh --target production --profile <prod-profile> \
#     status --wait-minutes 30
#   scripts/admin-bootstrap-token.sh --target staging --profile <staging-profile> cleanup
#
# Exit: 0 done (status: read, or with --wait-minutes the token is spent);
# 1 a refusal or a failed read; 2 usage; 3 (--wait-minutes) still present.
#
# Test seams: ADMIN_BOOTSTRAP_AWS_BIN replaces the AWS CLI for the parameter
# calls, and ADMIN_BOOTSTRAP_POLL_SECS the seconds between checks while waiting
# (default 15). A run using either says so on stderr, because a stubbed run
# proves nothing about the account.
set -euo pipefail

# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-profile.sh"
# confirm_from_tty: the shared typed confirmation, read from the terminal.
# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"
# shellcheck source=lib/vendor-secret.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/vendor-secret.sh"

TARGET=""
AWS_PROFILE_ARG=""
ACTION=""
PRINT_TO_STDOUT="no"
WAIT_MINUTES=""
MEMBER=""
MEMBER_GIVEN="no"
REASON=""
REASON_GIVEN="no"
REASON_MAX=500
CLAIM_HOURS=24

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot truncate the help text or run past it into the script body.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --print-to-stdout)
      PRINT_TO_STDOUT="yes"
      shift
      ;;
    --wait-minutes)
      WAIT_MINUTES="${2:-}"
      shift 2 || { echo "ERROR: --wait-minutes requires an argument" >&2; exit 2; }
      ;;
    --member)
      MEMBER="${2:-}"
      MEMBER_GIVEN="yes"
      shift 2 || { echo "ERROR: --member requires an argument" >&2; exit 2; }
      ;;
    --reason)
      REASON="${2:-}"
      REASON_GIVEN="yes"
      shift 2 || { echo "ERROR: --reason requires an argument" >&2; exit 2; }
      ;;
    provision|status|cleanup)
      ACTION="$1"
      shift
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage
      ;;
  esac
done

if [[ "$TARGET" != "staging" && "$TARGET" != "production" ]]; then
  echo "ERROR: --target must be 'staging' or 'production'" >&2
  exit 2
fi
if [[ -z "$ACTION" ]]; then
  echo "ERROR: an action is required: provision | status | cleanup" >&2
  exit 2
fi
if [[ -n "$WAIT_MINUTES" ]]; then
  [[ "$ACTION" == status ]] || { echo "ERROR: --wait-minutes goes with the status action only" >&2; exit 2; }
  [[ "$WAIT_MINUTES" =~ ^[1-9][0-9]*$ ]] || { echo "ERROR: --wait-minutes takes a whole number of minutes" >&2; exit 2; }
fi

# Each takes the value as given or typed, leaves it trimmed in MEMBER or REASON,
# and fails, saying why on stderr, when the claim could not use it.
take_member() {
  MEMBER="$(trim "$1")"
  MEMBER="${MEMBER,,}"
  [[ "$MEMBER" =~ ^[a-z0-9]([a-z0-9_]*[a-z0-9])?$ ]] && return 0
  echo "ERROR: the member is a profile name: the last part of the member's profile" >&2
  echo "       address, /members/<profile name>, made of letters, numbers and underscores." >&2
  return 1
}
take_reason() {
  REASON="$(trim "$1")"
  if [[ -z "$REASON" || "$REASON" == *[[:cntrl:]]* ]] || (( ${#REASON} > REASON_MAX )); then
    echo "ERROR: the reason is one line of up to ${REASON_MAX} characters, and cannot be empty." >&2
    return 1
  fi
}
trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  printf '%s' "${s%"${s##*[![:space:]]}"}"
}
if [[ "$MEMBER_GIVEN" == yes || "$REASON_GIVEN" == yes ]] && [[ "$ACTION" != provision ]]; then
  echo "ERROR: --member and --reason go with the provision action only" >&2
  exit 2
fi
if [[ "$MEMBER_GIVEN" == yes ]]; then take_member "$MEMBER" || exit 2; fi
if [[ "$REASON_GIVEN" == yes ]]; then take_reason "$REASON" || exit 2; fi
if [[ "$ACTION" == provision ]] && ! command -v jq >/dev/null; then
  echo "ERROR: jq is needed to build the stored value and is not installed." >&2
  exit 1
fi
# The token is a live admin credential, so stdout, which a wrapper, a CI log or
# an agent transcript may be capturing, carries it only for the suite's stand-in.
# A value of the seam alone is not enough: the stand-in must be named by a path
# and must not resolve to the AWS CLI on PATH, so the seam pointed at the real
# CLI (by name, or by a link or another path to it) cannot print a live token.
if [[ "$PRINT_TO_STDOUT" == "yes" ]]; then
  if [[ -z "${ADMIN_BOOTSTRAP_AWS_BIN:-}" ]]; then
    echo "ERROR: --print-to-stdout is a test seam and needs ADMIN_BOOTSTRAP_AWS_BIN set." >&2
    exit 2
  fi
  seam_resolved="$(readlink -f -- "$ADMIN_BOOTSTRAP_AWS_BIN" 2>/dev/null || true)"
  real_cli="$(command -v aws 2>/dev/null || true)"
  real_resolved=""
  [[ -n "$real_cli" ]] && real_resolved="$(readlink -f -- "$real_cli" 2>/dev/null || true)"
  if [[ "$ADMIN_BOOTSTRAP_AWS_BIN" != */* || -z "$seam_resolved" || "$(basename -- "$seam_resolved")" == aws \
        || ( -n "$real_resolved" && "$seam_resolved" == "$real_resolved" ) ]]; then
    echo "ERROR: --print-to-stdout is a test seam: ADMIN_BOOTSTRAP_AWS_BIN must name a stand-in by its path, not the AWS CLI." >&2
    exit 2
  fi
fi

POLL_SECS="${ADMIN_BOOTSTRAP_POLL_SECS:-15}"
[[ -n "${ADMIN_BOOTSTRAP_POLL_SECS:-}" ]] && echo "NOTE: ADMIN_BOOTSTRAP_POLL_SECS='${POLL_SECS}' replaces the wait between checks; this run proves nothing about the account." >&2
[[ "$POLL_SECS" =~ ^[0-9]+$ ]] || { echo "ERROR: ADMIN_BOOTSTRAP_POLL_SECS must be a whole number" >&2; exit 2; }

PARAM_NAME="/footbag/${TARGET}/app/bootstrap/admin_token"
AWS_BIN="${ADMIN_BOOTSTRAP_AWS_BIN:-aws}"
[[ -n "${ADMIN_BOOTSTRAP_AWS_BIN:-}" ]] && echo "NOTE: using a stand-in for the AWS CLI; this run proves nothing about the account." >&2
AWS_ARGS=()
if [[ -n "$AWS_PROFILE_ARG" ]]; then
  AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
  # A named profile is not a principal: what it reaches is proved below like
  # any other identity.
  export AWS_PROFILE="$AWS_PROFILE_ARG"
fi
# With no profile named, the identity is whatever this shell carries, or the
# operator profile the shared library supplies. Either way it is proved here,
# before the token is read or written.
aws_profile_ensure || exit 1

# True when the parameter exists, false when AWS says it does not. Any other
# failure stops the run: a read that failed is not an absent token, and taking it
# as one would report a pending claim as spent. Only the date the parameter was
# written is asked for, never decrypted, and it is left in PARAM_WRITTEN_AT.
PARAM_WRITTEN_AT=""
param_exists() {
  local out rc=0
  out="$("$AWS_BIN" ssm get-parameter --name "$PARAM_NAME" \
    --query 'Parameter.LastModifiedDate' --output text "${AWS_ARGS[@]}" 2>&1)" || rc=$?
  if (( rc == 0 )); then PARAM_WRITTEN_AT="${out##*$'\n'}"; return 0; fi
  [[ "$out" == *ParameterNotFound* ]] && return 1
  echo "ERROR: ${PARAM_NAME} could not be read on ${TARGET}: ${out##*$'\n'}" >&2
  exit 1
}

# One sentence saying when the stored token expires, worked out from when it
# was written, so the token itself is never read.
expiry_sentence() {
  local written expires when
  # `date` reads an empty string as today, so the shape is checked first.
  if [[ ! "$PARAM_WRITTEN_AT" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]] \
     || ! written="$(date -d "$PARAM_WRITTEN_AT" +%s 2>/dev/null)"; then
    echo "Its expiry could not be read; a token lasts ${CLAIM_HOURS} hours from provisioning."
    return 0
  fi
  expires=$(( written + CLAIM_HOURS * 3600 ))
  when="$(date -u -d "@${expires}" +%Y-%m-%dT%H:%M:%SZ)"
  if (( expires > $(date +%s) )); then
    echo "Its token expires at ${when}."
  else
    echo "Its token expired at ${when} and can no longer be claimed; run cleanup."
  fi
}

case "$ACTION" in
  provision)
    if param_exists; then
      echo "REFUSING: ${PARAM_NAME} already exists on ${TARGET}." >&2
      echo "A live token means a handoff may be in flight. If it must be" >&2
      echo "replaced, run the cleanup action first, then provision again." >&2
      exit 1
    fi
    # The token is a live admin credential shown exactly once, so it has to reach
    # a person rather than whatever happens to be capturing this script's stdout:
    # a CI log, a wrapper, an agent transcript. Writing it to the terminal device
    # means a caller who redirects stdout collects the surrounding prose and never
    # the secret. Checked BEFORE the parameter is written, because a token nobody
    # can read is not a failed run, it is a live credential needing cleanup.
    if [[ "$PRINT_TO_STDOUT" != "yes" ]] && ! { true >/dev/tty; } 2>/dev/null; then
      echo "ERROR: no terminal to display the token on, and --print-to-stdout was not given." >&2
      echo "       This token is shown once and must not land in a captured stream." >&2
      echo "       Re-run from an interactive shell. Nothing has been provisioned." >&2
      exit 1
    fi
    if [[ "$MEMBER_GIVEN" != yes || "$REASON_GIVEN" != yes ]] && ! { true </dev/tty; } 2>/dev/null; then
      echo "ERROR: no terminal to ask for the member and the reason on." >&2
      echo "       Give both --member and --reason. Nothing has been provisioned." >&2
      exit 1
    fi
    if [[ "$MEMBER_GIVEN" != yes ]]; then
      tty_discard_pending
      {
        echo "Which member is this token for? Give the profile name: the last part"
        echo "of the member's profile address, /members/<profile name>."
        printf 'Profile name: '
      } > /dev/tty
      answer=""
      IFS= read -r answer < /dev/tty || true
      take_member "$answer" || { echo "Nothing has been provisioned." >&2; exit 1; }
    fi
    if [[ "$REASON_GIVEN" != yes ]]; then
      tty_discard_pending
      {
        echo "Why is this needed? The answer is kept in the audit record, so it"
        echo "must name no one."
        printf 'Reason: '
      } > /dev/tty
      answer=""
      IFS= read -r answer < /dev/tty || true
      take_reason "$answer" || { echo "Nothing has been provisioned." >&2; exit 1; }
    fi
    TOKEN="$(openssl rand -hex 32)"
    EXPIRES_AT="$(date -u -d "@$(( $(date +%s) + CLAIM_HOURS * 3600 ))" +%Y-%m-%dT%H:%M:%SZ)"
    # jq reads every value on stdin: the token stays out of its arguments, and
    # quotes or backslashes in the reason are escaped rather than breaking it.
    CLAIM_VALUE="$(printf '%s\n' "$TOKEN" "$MEMBER" "$REASON" "$EXPIRES_AT" \
      | jq -Rnc '[inputs] | {token: .[0], member: .[1], reason: .[2], expires_at: .[3]}')"
    TMP_JSON="$(mktemp)"
    trap 'shred -u "$TMP_JSON" 2>/dev/null || true' EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    chmod 600 "$TMP_JSON"
    # Encrypted under the environment's own key, as every SecureString is, never
    # the account's default key.
    printf '%s\n' "$PARAM_NAME" "alias/footbag-${TARGET}" "$CLAIM_VALUE" \
      | jq -Rnc '[inputs] | {Name: .[0], Type: "SecureString", KeyId: .[1], Value: .[2]}' > "$TMP_JSON"
    "$AWS_BIN" ssm put-parameter --cli-input-json "file://${TMP_JSON}" "${AWS_ARGS[@]}" >/dev/null
    # Read back before the token is shown: a token shown for a parameter that
    # does not hold it, for this member and this day, is one nobody can redeem.
    VENDOR_SECRET_AWS_BIN="$AWS_BIN"
    if ! ssm_secret_reads_back "$PARAM_NAME" "$CLAIM_VALUE" "${AWS_ARGS[@]}"; then
      echo "ERROR: ${VENDOR_SECRET_ERROR}. No token is shown. The parameter was written, so run the cleanup action, then provision again." >&2
      exit 1
    fi
    echo "Provisioned ${PARAM_NAME} on ${TARGET}, read back and confirmed."
    [[ "$REASON_GIVEN" == yes ]] && echo "The reason is kept in the audit record, so it must name no one; if it does, run cleanup and provision again."
    echo
    echo "Hand this token to the member at /members/${MEMBER} OUT OF BAND (it is"
    echo "shown only this once; it is not retrievable from this script):"
    echo
    if [[ "$PRINT_TO_STDOUT" == "yes" ]]; then
      echo "  ${TOKEN}"
    else
      printf '  %s\n' "$TOKEN" > /dev/tty
    fi
    echo
    echo "Only that member can use it, once, before ${EXPIRES_AT}. They sign in"
    echo "and submit it at /admin/bootstrap-claim. Afterwards run the status"
    echo "action to verify the parameter self-deleted. If they do not claim it"
    echo "in time, run cleanup, then provision again."
    ;;
  status)
    if [[ -n "$WAIT_MINUTES" ]] && param_exists; then
      # A count of checks rather than a clock, so the bound is the same however
      # long each read takes; with no pause between checks it is one per second
      # of the wait.
      checks=$(( WAIT_MINUTES * 60 / (POLL_SECS > 0 ? POLL_SECS : 1) ))
      # The guidance goes to stderr: a caller that keeps stdout until the step
      # ends (the readiness sitting) would otherwise hide it for the whole wait.
      # The verdict line stays on stdout, where callers read it.
      {
        echo "WAITING: ${PARAM_NAME} is still present on ${TARGET}, so the token is unclaimed."
        expiry_sentence
        echo "Signed in as the member the token was made for, open"
        echo "/admin/bootstrap-claim on ${TARGET} and submit the token printed earlier."
        echo "The claim spends the token; this checks every ${POLL_SECS} seconds for up"
        echo "to ${WAIT_MINUTES} minutes."
      } >&2
      while (( checks > 0 )); do
        sleep "$POLL_SECS"
        checks=$(( checks - 1 ))
        param_exists || break
      done
    fi
    if param_exists; then
      if [[ -n "$WAIT_MINUTES" ]]; then
        echo "PRESENT: ${PARAM_NAME} still exists on ${TARGET} after ${WAIT_MINUTES} minutes."
        expiry_sentence
        echo "The claim has not spent it. If the claim page reported success, the"
        echo "app's self-delete failed: verify the grant in the audit ledger, then"
        echo "run cleanup. Otherwise submit the token and run this again."
        exit 3
      fi
      echo "PRESENT: ${PARAM_NAME} exists on ${TARGET}."
      expiry_sentence
      echo "Either the token is not yet claimed, or the claim succeeded but"
      echo "the app's self-delete failed (in that case the"
      echo "admin.bootstrap_token_delete_failed operational alarm fired;"
      echo "verify the grant in the audit ledger, then run cleanup)."
    else
      echo "ABSENT: ${PARAM_NAME} does not exist on ${TARGET}."
      echo "The token was consumed cleanly or was never provisioned."
    fi
    ;;
  cleanup)
    if ! param_exists; then
      echo "Nothing to do: ${PARAM_NAME} does not exist on ${TARGET}."
      exit 0
    fi
    echo "About to delete ${PARAM_NAME} on ${TARGET}."
    expiry_sentence
    echo "A token handed out and not yet claimed stops working, and the"
    echo "member it was made for then needs a newly provisioned one."
    if ! confirm_from_tty "Type APPLY to delete the bootstrap token: " "APPLY"; then
      echo "Not confirmed; nothing was deleted." >&2
      exit 1
    fi
    "$AWS_BIN" ssm delete-parameter --name "$PARAM_NAME" "${AWS_ARGS[@]}"
    echo "Deleted ${PARAM_NAME} on ${TARGET}. The bootstrap token is dead."
    ;;
esac
