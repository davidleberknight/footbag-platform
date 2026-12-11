#!/usr/bin/env bash
# verify-preflip-write.sh -- prove the application role may write the cutover's
# rollback artifact, and only that, into the locked recovery bucket. Reads only.
#
# WHY THIS EXISTS.
#
# At the cutover the host takes the pre-flip snapshot and writes it, with its
# manifest, under pre-flip/ in the database recovery bucket, as the application
# role (scripts/take-pre-cutover-snapshot.sh). That write happens once, inside
# the freeze window, after the operator has typed the production confirmation.
# If the role cannot make it, the gate fails with AccessDenied at the worst
# moment there is; if the role can write anywhere else in the bucket, it can lay
# an object over a replicated copy. Neither is visible until the write is tried,
# and trying it for real leaves an object Object Lock will not let anyone remove.
# The IAM policy simulator answers the same question with nothing written.
#
# WHAT IT CHECKS, in order:
#
#   1. The application role may put an object under pre-flip/.
#   2. It may not put one under routine/, the replicated stream.
#   3. It may not delete anything under pre-flip/.
#   4. The bucket's own policy holds nothing but denials of plaintext access and
#      of deleting a stored version, which refuses no write. AWS's simulator does not evaluate a bucket policy for a role, so this
#      read is what stands in for it: a policy statement of any other shape
#      could refuse or widen the write, and the simulation would not show it.
#      The CLI always connects over TLS, so a deny of plaintext access does
#      not touch the cutover's write.
#
# WHAT IT REFUSES TO DO.
#
#   - Run for any target but production: only production's tree declares the
#     pre-flip bucket and grant.
#   - Run as any identity but the directly authenticated footbag-operator.
#   - Count a decision IAM did not return, or a call that failed, as either
#     answer: each is the run's error.
#   - Count an implicit or explicit denial as the write being allowed, or any
#     allowance as a refusal.
#   - Change anything.
#
# Usage:
#   bash scripts/verify-preflip-write.sh --target production
#
# Flags:
#   --target production   Required, no default.
#
# Exit: 0 every check proved; 1 any check failed; 2 usage error.
#
# Test seam (CI only; operators never set it): VERIFY_PREFLIP_AWS_BIN replaces
# the aws CLI for the simulation and the bucket read. A run using it says so,
# because a stubbed run proves nothing about the account.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done
if [[ -z "$TARGET" ]]; then
  echo "ERROR: --target is required: production." >&2
  exit 2
fi
if [[ "$TARGET" != production ]]; then
  echo "ERROR: --target ${TARGET}: only production's tree declares the pre-flip bucket and the application role's grant to it, so there is nothing to read on ${TARGET}." >&2
  exit 2
fi

AWS_BIN="${VERIFY_PREFLIP_AWS_BIN:-aws}"
[[ -n "${VERIFY_PREFLIP_AWS_BIN:-}" ]] \
  && echo "== NOTE: VERIFY_PREFLIP_AWS_BIN replaces the aws CLI for this run (${AWS_BIN}); it proves nothing about the account." >&2

aws_profile_ensure || cr_die "no AWS identity; nothing was read"
aws_identity_require_direct_user footbag-operator \
  || cr_die "the pre-flip write is read only as footbag-operator; nothing was read"
[[ "$AWS_IDENTITY_ARN" =~ ^arn:aws:iam::([0-9]{12}):user/ ]] \
  || cr_die "could not read the account from the identity '${AWS_IDENTITY_ARN}'; nothing was read"
ACCOUNT="${BASH_REMATCH[1]}"

ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/footbag-${TARGET}-app-runtime"
BUCKET="footbag-${TARGET}-db-snapshots-dr"
BUCKET_REGION="us-west-2"
# A key no snapshot will ever carry, so the simulated resource names the
# prefix and nothing real.
PROBE="verify-preflip-write-probe"

# simulate <expected: allowed|denied> <action> <key> <what>
# Every decision IAM returns is judged, and a decision missing for the action
# asked is the run's error, as is a call that fails.
simulate() {
  local expected="$1" action="$2" key="$3" what="$4" out row name decision seen=0
  out="$("$AWS_BIN" iam simulate-principal-policy \
      --policy-source-arn "$ROLE_ARN" \
      --action-names "$action" \
      --resource-arns "arn:aws:s3:::${BUCKET}/${key}" \
      --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text 2>&1)" || {
    cr_error "could not simulate the application role for ${what}: ${out##*$'\n'}"
    return 0
  }
  while IFS= read -r row; do
    [[ -n "$row" ]] || continue
    read -r name decision <<<"$row"
    [[ "$name" == "$action" ]] || continue
    seen=1
    if [[ "$expected" == allowed ]]; then
      if [[ "$decision" == allowed ]]; then
        echo "  OK   ${what}: ${action} allowed"
        cr_proved "the application role may ${what} (${action} on ${key})"
      else
        echo "  FAIL ${what}: ${action} ${decision}"
        cr_error "the application role may not ${what} (IAM: ${decision} for ${action} on ${key}); the cutover's snapshot gate would fail with AccessDenied inside the freeze window"
      fi
    else
      if [[ "$decision" == implicitDeny || "$decision" == explicitDeny ]]; then
        echo "  OK   ${what}: ${action} ${decision}"
        cr_proved "the application role may not ${what} (${action} on ${key}: ${decision})"
      else
        echo "  FAIL ${what}: ${action} ${decision}"
        cr_error "the application role may ${what} (IAM: ${decision} for ${action} on ${key}); its write reaches past the pre-flip prefix"
      fi
    fi
  done <<<"$out"
  (( seen )) || cr_error "IAM returned no decision for ${action} on ${key}, so whether the application role may ${what} is unproven"
}

echo "== The application role (${ROLE_ARN}) against s3://${BUCKET}"
simulate allowed s3:PutObject "pre-flip/${PROBE}/${PROBE}.db.gz" "write the rollback artifact under pre-flip/"
simulate denied s3:PutObject "routine/${PROBE}" "write over the replicated stream under routine/"
simulate denied s3:DeleteObject "pre-flip/${PROBE}/${PROBE}.db.gz" "delete under pre-flip/"

echo "== The bucket's own policy"
policy_err="$(mktemp)"
cr_cleanup rm -f "$policy_err"
if policy="$("$AWS_BIN" s3api get-bucket-policy --bucket "$BUCKET" --region "$BUCKET_REGION" \
      --query Policy --output text 2>"$policy_err")"; then
  # Each statement that is anything but a denial of plaintext access, or of
  # deleting a stored version and nothing else, is named.
  if ! others="$(jq -r '
      [.Statement] | flatten | .[]
      | select(
          (.Effect != "Deny")
          or (
            (.Condition != {"Bool": {"aws:SecureTransport": "false"}})
            and (([.Action] | flatten) != ["s3:DeleteObjectVersion"])
          )
        )
      | (.Sid // "(no Sid)")' <<<"$policy" 2>&1)"; then
    cr_error "the policy of ${BUCKET} did not parse as a policy document: ${others##*$'\n'}"
  elif [[ -n "$others" ]]; then
    echo "  FAIL statements other than a denial of plaintext access or of deleting a version: ${others//$'\n'/, }"
    cr_error "the policy of ${BUCKET} holds statements other than a denial of plaintext access or of deleting a version (${others//$'\n'/, }); the simulator does not evaluate a bucket policy for a role, so their effect on the cutover's write is unproven"
  elif [[ "$(jq '[.Statement] | flatten | length' <<<"$policy")" == 0 ]]; then
    cr_error "the policy of ${BUCKET} holds no statement; the tree declares a denial of plaintext access"
  else
    echo "  OK   only denials of plaintext access or of deleting a version"
    cr_proved "the policy of ${BUCKET} holds only denials of plaintext access or of deleting a version, which a TLS write passes"
  fi
else
  cr_error "could not read the policy of ${BUCKET}: $(tail -n 1 "$policy_err")"
fi

cr_finish
