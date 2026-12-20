#!/usr/bin/env bash
# rotate-jwt-signing-key.sh
#
# Rotates the KMS key that signs every session token, and proves the site came
# back on the new key.
#
# The design rotates this key as a whole new key, for cause, never on a clock,
# and with one key at a time: verification accepts only the current key, so every
# signed-in member is signed out at the switch and signs in again. That is a
# planned flag day, not an overlap, so announce it before running this.
#
# The host reaches the key through its alias, and the alias is what the runtime
# stamps into each token, so the alias moving to a new key needs no change to the
# host and no deploy: a restart is what makes the containers fetch the new public
# key. Terraform owns the key and the alias, so the replacement goes through
# scripts/terraform-apply.sh like any other apply. The key declares
# create_before_destroy, so the new key is created and the alias retargeted before
# the old key is scheduled for deletion, with its thirty-day window during which
# the deletion can still be cancelled.
#
# Before step 1 or 2 it proves the host answers, records the environment asked
# for and accepts the sudo password, because between the replacement and the
# restart the running stack refuses every new login.
#
# Steps (referenced by --from-step, so a failure part-way is resumable without
# replacing the key a second time):
#   1  prove the site answers through CloudFront, then replace the key through
#      scripts/terraform-apply.sh (saved plan, typed APPLY on production,
#      shredded plan), then prove the alias points at a different key that is
#      enabled, RSA_2048 and for signing, with a different public key, and that
#      the old key is pending deletion
#   2  restart the stack through scripts/restart-host.sh, so it loads the new key
#   3  prove the site answers through CloudFront again, then ask you to confirm
#      at the terminal that a session signed in before step 1 is now signed out,
#      at the address the host records it serves, where members sign in
#
# An apply can change the key and then fail. So a run that stops between the
# apply and the restart reads the alias again and says which it is: unchanged,
# start again from step 1; changed, new logins are refused, with the commands
# that finish without replacing the key again; or unreadable, so not known.
#
# What it refuses:
#   - a target it was not given; there is no default
#   - a host it cannot reach, that records another environment or no address, or
#     whose sudo refuses the password, before anything is changed
#   - rotating while the site already fails through CloudFront, because the run
#     could then not tell its own breakage from one it walked into
#   - restarting onto a key the checks above did not prove
#
# What it cannot check, and asks you to confirm instead: that a session from
# before the rotation is refused. Only a real signed-in browser shows that, and
# this script holds no member session. The staging drill proves it with a member
# signed in.
#
# Key identifiers and public keys are compared, never printed.
#
# Usage. The host sudo password is taken once, before anything is changed, and
# handed on to the restart. On staging it is read from stdin, so a staging run
# takes the redirect scripts/restart-host.sh documents. On production it is asked
# for at the terminal. A run resumed at step 3 needs it only to ask the host its
# address: staging's is read from the same file with no redirect, production's is
# asked for.
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/rotate-jwt-signing-key.sh --target staging
#   bash scripts/rotate-jwt-signing-key.sh --target staging --from-step 3
#   bash scripts/rotate-jwt-signing-key.sh --target production
#   bash scripts/rotate-jwt-signing-key.sh --target production --from-step 2
#
# Test seams (CI only; operators never set these), each announced on stderr when
# set: ROTATE_JWT_TF_APPLY and ROTATE_JWT_RESTART replace the two scripts it runs;
# ROTATE_JWT_AWS_BIN, ROTATE_JWT_TERRAFORM_BIN and ROTATE_JWT_CURL_BIN replace
# the tools; FOOTBAG_HOST_SSH_BIN replaces the ssh client that questions the host;
# ROTATE_JWT_PROBE_TRIES shortens the post-restart wait.
#
# Exit: 0 rotated and proved; 1 failed, not confirmed, or refused after
# looking at the environment; 2 usage error, refused before any work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

TARGET=""
FROM_STEP=1

die() { echo "rotate-jwt-signing-key: $*" >&2; exit 1; }

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)    TARGET="${2:-}"; shift 2 || { echo "rotate-jwt-signing-key: --target requires an argument" >&2; exit 2; } ;;
    --from-step) FROM_STEP="${2:-}"; shift 2 || { echo "rotate-jwt-signing-key: --from-step requires a step number" >&2; exit 2; } ;;
    -h|--help)   usage 0 ;;
    *) echo "rotate-jwt-signing-key: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

usage_die() { echo "rotate-jwt-signing-key: $*" >&2; exit 2; }
[[ "$TARGET" == "staging" || "$TARGET" == "production" ]] \
  || usage_die "--target must be staging or production (got '${TARGET}')"
[[ "$FROM_STEP" =~ ^[123]$ ]] || usage_die "--from-step must be 1, 2 or 3 (got '${FROM_STEP}')"

TF_APPLY="${ROTATE_JWT_TF_APPLY:-${SCRIPT_DIR}/terraform-apply.sh}"
RESTART="${ROTATE_JWT_RESTART:-${SCRIPT_DIR}/restart-host.sh}"
AWS_BIN="${ROTATE_JWT_AWS_BIN:-aws}"
TF_BIN="${ROTATE_JWT_TERRAFORM_BIN:-terraform}"
CURL_BIN="${ROTATE_JWT_CURL_BIN:-curl}"
PROBE_TRIES="${ROTATE_JWT_PROBE_TRIES:-30}"
for seam in ROTATE_JWT_TF_APPLY ROTATE_JWT_RESTART ROTATE_JWT_AWS_BIN ROTATE_JWT_TERRAFORM_BIN ROTATE_JWT_CURL_BIN ROTATE_JWT_PROBE_TRIES; do
  [[ -n "${!seam:-}" ]] && echo "rotate-jwt-signing-key: TEST SEAM ${seam} is set; this run proves nothing about the estate." >&2
done

# The terminal confirmation helper. Sourcing it also assigns ASSUME_YES, so no
# value exported in the operator's shell can answer the confirmation in step 3.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

if [[ -z "${ROTATE_JWT_AWS_BIN:-}" ]]; then
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  aws_profile_ensure || exit 1
fi

ALIAS="alias/footbag-${TARGET}-jwt"

# Everything the restart needs is settled here, before the key is replaced, so a
# run never stops between the two for want of it: the host answers, records the
# environment asked for, and its sudo accepts the password, which step 2 then
# hands to the restart. The host's own address comes from the same question,
# because a session cookie belongs to the address it was given at and the last
# step sends a person there. A run resumed at step 3 asks only for the address.
HOST="footbag-${TARGET}"
INVOCATION="scripts/rotate-jwt-signing-key.sh --target ${TARGET}"
(( FROM_STEP == 1 )) || INVOCATION+=" --from-step ${FROM_STEP}"
# An exported SUDO_PASS would carry the password into every child's environment.
export -n SUDO_PASS
if (( FROM_STEP <= 2 )); then
  require_ssh_alias "$HOST" || die "no ssh alias for ${HOST}; this run changed nothing"
  require_operator_stdin "$INVOCATION" "$HOST" "$TARGET" \
    || die "no ${TARGET} host sudo password; this run changed nothing"
  require_host_is "$HOST" "$TARGET" \
    || die "${HOST} was not proved ready for the restart; this run changed nothing"
  SITE_URL="${HOST_PUBLIC_BASE_URL%/}"
  [[ -n "$SITE_URL" ]] \
    || die "${HOST} records no PUBLIC_BASE_URL, so there is no address to check the sign-out at; deploy ${TARGET}, which records it, then re-run. This run changed nothing"
else
  host_address_for "$TARGET" || die "could not settle the ${TARGET} address to check the sign-out at"
  SITE_URL="$HOST_ADDRESS"
fi

CF_DOMAIN="$("$TF_BIN" -chdir="terraform/${TARGET}" output -raw cloudfront_domain </dev/null 2>/dev/null)" \
  || die "could not read the cloudfront_domain output of terraform/${TARGET}"
[[ -n "$CF_DOMAIN" ]] || die "terraform/${TARGET} has no cloudfront_domain output"
PROBE_URL="https://${CF_DOMAIN}/health/ready"

answers_through_cloudfront() {
  local code
  code="$("$CURL_BIN" -s -o /dev/null -w '%{http_code}' --max-time 10 "$PROBE_URL" </dev/null 2>/dev/null)" || code=""
  [[ "$code" == "200" ]]
}

key_meta() {
  "$AWS_BIN" kms describe-key --key-id "$1" --query "$2" --output text </dev/null 2>/dev/null
}

# A digest of the public key the alias resolves to, so two keys are compared
# without either being printed.
public_key_digest() {
  local pem
  pem="$("$AWS_BIN" kms get-public-key --key-id "$1" --query PublicKey --output text </dev/null 2>/dev/null)" || return 1
  [[ -n "$pem" ]] || return 1
  printf '%s' "$pem" | sha256sum | cut -d' ' -f1
}

SIGNING_SHAPE="Enabled RSA_2048 SIGN_VERIFY"
key_shape() {
  key_meta "$1" 'KeyMetadata.[KeyState,KeySpec,KeyUsage]' | tr -s '\t ' ' '
}

# The two commands that finish a replacement already begun: the plain apply
# removes the old key and updates the runtime role's policy without replacing
# the key again, then the restart loads the new one.
finish_commands() {
  echo "      bash scripts/terraform-apply.sh --target ${TARGET}"
  if [[ "$TARGET" == "staging" ]]; then
    echo "      bash scripts/rotate-jwt-signing-key.sh --target staging --from-step 2 \\"
    echo "      < ${OPERATOR_CREDENTIAL_DISPLAY}"
  else
    echo "      bash scripts/rotate-jwt-signing-key.sh --target ${TARGET} --from-step 2"
  fi
}

# stop_after_apply <what-went-wrong>
# Every stop between the apply starting and the restart ends here. An apply can
# move the alias to the new key and fail afterwards, so what the operator does
# next is decided by what the alias shows now, never by the apply's exit alone.
stop_after_apply() {
  local now_key now_shape
  echo "rotate-jwt-signing-key: $1. Nothing was restarted." >&2
  now_key="$(key_meta "$ALIAS" KeyMetadata.KeyId)" || now_key=""
  if [[ -n "$now_key" && "$now_key" == "$old_key" ]]; then
    die "${ALIAS} still points at the old key, so sign-in is unaffected. Fix the cause and re-run from step 1."
  fi
  {
    if [[ -z "$now_key" ]]; then
      echo "  ${ALIAS} could not be read, so whether the key changed is not known. If it"
      echo "  did, new logins are refused until the stack restarts."
      echo "  Do not start the rotation again: that could replace the key a second time."
      echo "  Read the key's state until it answers:"
      echo "      bash scripts/kms-key-status.sh --target ${TARGET}"
      echo "  Once the session signing key reads Enabled, run these two. They are safe"
      echo "  whether or not the key changed, and the last step shows which it was:"
      finish_commands
      exit 1
    fi
    echo "  The key has already changed, so new logins are refused until this is finished."
    echo "  Do not start the rotation again: that would replace the key a second time."
    now_shape="$(key_shape "$now_key")" || now_shape=""
    case "$now_shape" in
      "$SIGNING_SHAPE")
        echo "  Fix the cause above, then run these two:"
        ;;
      "")
        echo "  The new key's state could not be read. Read it until it answers Enabled:"
        echo "      bash scripts/kms-key-status.sh --target ${TARGET}"
        echo "  Then run these two:"
        ;;
      *" RSA_2048 SIGN_VERIFY")
        echo "  The new key is not enabled, and a restart onto it would not bring logins"
        echo "  back. Enable it first:"
        echo "      bash scripts/kms-key-status.sh --target ${TARGET} --cancel-deletion"
        echo "  Then run these two:"
        ;;
      *)
        echo "  The new key is the wrong kind and cannot sign, so a restart onto it would"
        echo "  not bring logins back. Correct aws_kms_key.jwt_signing in"
        echo "  terraform/${TARGET}/kms.tf to an RSA_2048 SIGN_VERIFY key, then run these"
        echo "  two; the first makes the corrected key:"
        ;;
    esac
    finish_commands
  } >&2
  exit 1
}

if (( FROM_STEP <= 1 )); then
  echo "== step 1: replace the signing key"
  answers_through_cloudfront \
    || die "the site does not answer through CloudFront (${PROBE_URL}) before anything is changed; find out why first, or this run cannot tell its own breakage from that one"
  old_key="$(key_meta "$ALIAS" KeyMetadata.KeyId)" && [[ -n "$old_key" ]] \
    || die "could not read the key ${ALIAS} points at"
  old_digest="$(public_key_digest "$ALIAS")" || die "could not read the public key of ${ALIAS}"

  # stdin is closed for the apply, so nothing in it can read what this run was
  # sent.
  bash "$TF_APPLY" --target "$TARGET" --replace aws_kms_key.jwt_signing </dev/null \
    || stop_after_apply "the replacement did not apply cleanly"

  new_key="$(key_meta "$ALIAS" KeyMetadata.KeyId)" && [[ -n "$new_key" ]] \
    || stop_after_apply "could not read the key ${ALIAS} points at after the apply"
  [[ "$new_key" != "$old_key" ]] \
    || stop_after_apply "${ALIAS} still points at the same key; check the apply above replaced aws_kms_key.jwt_signing"
  shape="$(key_shape "$new_key")" || shape=""
  [[ "$shape" == "$SIGNING_SHAPE" ]] \
    || stop_after_apply "the new key is not an enabled RSA_2048 signing key (reads '${shape:-unreadable}')"
  new_digest="$(public_key_digest "$ALIAS")" || stop_after_apply "could not read the new public key of ${ALIAS}"
  [[ "$new_digest" != "$old_digest" ]] \
    || stop_after_apply "the alias's public key did not change"
  old_state="$(key_meta "$old_key" KeyMetadata.KeyState)" || old_state=""
  [[ "$old_state" == "PendingDeletion" ]] \
    || stop_after_apply "the old key is '${old_state:-unreadable}', not pending deletion"
  echo "    the alias points at a new enabled signing key; the old key is pending deletion"
fi

if (( FROM_STEP <= 2 )); then
  echo "== step 2: restart, so the stack loads the new public key"
  # The password this run holds goes down a pipe. Production's is marked as
  # handed on, so the restart takes it rather than asking again; staging's
  # restart reads its password from stdin anyway.
  restart_rc=0
  if [[ "$TARGET" == "production" ]]; then
    printf '%s\n' "$SUDO_PASS" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$RESTART" --target "$TARGET" || restart_rc=$?
  else
    printf '%s\n' "$SUDO_PASS" | bash "$RESTART" --target "$TARGET" || restart_rc=$?
  fi
  (( restart_rc == 0 )) \
    || die "the restart failed. Until it succeeds the running stack still holds the old public key and refuses every new login: resume with --from-step 2."
fi

echo "== step 3: prove the site answers through CloudFront"
ok=0
for (( i = 1; i <= PROBE_TRIES; i++ )); do
  if answers_through_cloudfront; then ok=1; break; fi
  (( i < PROBE_TRIES )) && sleep 4
done
(( ok )) || die "the site does not answer through CloudFront (${PROBE_URL}) after the restart. A container that cannot load the new key fails its readiness check; read its logs, then resume with --from-step 2."

echo ""
echo "The new signing key is live. One thing this script cannot see: whether a member"
echo "who was signed in before the rotation has now been signed out, as they must be."
echo "  1. Go to the browser where you signed in to ${SITE_URL} before this run."
echo "  2. Reload the page."
echo "  3. If it now shows you signed out, type APPLY. If you are still signed in,"
echo "     type anything else: the rotation has not taken effect."
confirm_from_tty "Signed out? Type 'APPLY' to confirm: " "APPLY" \
  || die "not confirmed. The key is rotated and the site answers; confirm the earlier session is refused, then re-run with --from-step 3."

echo ""
echo "== JWT signing key rotated on ${TARGET}; ${PROBE_URL} answers 200 and an earlier session is signed out =="
