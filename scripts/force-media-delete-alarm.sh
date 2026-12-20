#!/usr/bin/env bash
# force-media-delete-alarm.sh -- make the member-media mass-delete alarm fire on
# a real bulk delete, and clear, before go-live.
#
# WHY THIS EXISTS.
#
# Members' photos and videos live in one bucket, and an alarm fires when more
# objects are deleted from it in five minutes than one member's account
# deletion could explain: the sign of a fault or a misused credential sweeping
# the bucket. Setting the alarm's state by hand proves only that its notice is
# delivered, not that the bucket's delete events reach the rule the alarm
# counts. Deleting more throwaway objects than the threshold, under the drill/
# folder no member owns, is the real trigger and is harmless, and the run then
# removes every version of them from the bucket and from its backup copy, so
# nothing of the drill is left to restore or to bill. A multi-object delete is
# used, the call a sweep would make, so the proof also shows that each object
# in one call is counted.
#
# WHAT IT DOES, in order:
#
#   1. Requires the directly authenticated footbag-operator identity.
#   2. Reads the alarm footbag-<target>-media-mass-delete: it must read OK, and
#      its threshold sets how many objects the drill deletes (one more).
#   3. Asks for APPLY, then writes that many tiny objects under
#      drill/media-delete-<run id>/ in footbag-<target>-media and deletes them
#      in one multi-object delete.
#   4. Waits for the alarm to read ALARM.
#   5. Removes every version and delete marker of the drill folder from the
#      bucket, and, once replication has carried them there, from the backup
#      copy footbag-<target>-media-dr (the operator is the one principal the
#      backup lets remove a version).
#   6. Waits for the alarm to read OK, if it fired.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - An identity other than the directly authenticated footbag-operator.
#   - An alarm that does not exist, has no threshold, or is not OK before the
#     run.
#   - A run with no terminal to confirm on, or any answer but APPLY.
#
# Usage:
#
#   bash scripts/force-media-delete-alarm.sh --target staging
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# FORCE_MEDIA_DELETE_ALARM_AWS_BIN replaces the aws CLI;
# FORCE_MEDIA_DELETE_ALARM_POLL_SECS and FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES
# replace the time between reads (30 seconds) and each wait's bound (15
# minutes).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target, confirm_from_tty.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/aws-identity.sh
source "${SCRIPT_DIR}/lib/aws-identity.sh"

MAIN_REGION="us-east-1"
DR_REGION="us-west-2"
TARGET=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done
require_target "$TARGET" staging production || exit 2

AWS_BIN="${FORCE_MEDIA_DELETE_ALARM_AWS_BIN:-aws}"
POLL_SECS="${FORCE_MEDIA_DELETE_ALARM_POLL_SECS:-30}"
WAIT_MINUTES="${FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES:-15}"
for seam in FORCE_MEDIA_DELETE_ALARM_AWS_BIN FORCE_MEDIA_DELETE_ALARM_POLL_SECS FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ && "$WAIT_MINUTES" =~ ^[0-9]+$ ]] \
  || cr_die "the wait bounds must be whole numbers (seconds ${POLL_SECS}, minutes ${WAIT_MINUTES})"

aws_profile_ensure || cr_die "no AWS identity is available"
aws_identity_require_direct_user footbag-operator \
  || cr_die "this run acts only as the directly authenticated footbag-operator"

WORK="$(mktemp -d)"
cr_cleanup rm -rf -- "$WORK"
ERR_FILE="${WORK}/aws.err"
said() { tail -n 1 "$ERR_FILE"; }
aws_q() { "$AWS_BIN" "$@" </dev/null 2>"$ERR_FILE"; }

ALARM="footbag-${TARGET}-media-mass-delete"
MAIN="footbag-${TARGET}-media"
DR="footbag-${TARGET}-media-dr"

# ── Preconditions ────────────────────────────────────────────────────────────
# alarm_state: "<state> <threshold>", or "None None" when the alarm is absent.
alarm_state() {
  aws_q cloudwatch describe-alarms --alarm-names "$ALARM" --region "$MAIN_REGION" \
    --query 'MetricAlarms[0].[StateValue,Threshold]' --output text
}
before="$(alarm_state)" || cr_die "could not read the alarm ${ALARM}: $(said). Nothing was written."
read -r state threshold <<<"$before"
[[ -n "${state:-}" && "$state" != "None" ]] \
  || cr_die "the alarm ${ALARM} does not exist: apply the ${TARGET} tree first. Nothing was written."
[[ "${threshold:-}" =~ ^[0-9]+(\.[0-9]+)?$ ]] \
  || cr_die "the alarm ${ALARM} has no threshold this run can read ('${threshold:-}'). Nothing was written."
[[ "$state" == "OK" ]] \
  || cr_die "the alarm ${ALARM} reads ${state}, not OK, before the run: a proof needs it to change. Nothing was written."
COUNT=$(( ${threshold%%.*} + 1 ))

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}"
PREFIX="drill/media-delete-${RUN_ID}/"

echo ""
echo "About to write ${COUNT} tiny objects under s3://${MAIN}/${PREFIX} and delete"
echo "them in one call, one more than the alarm's threshold of ${threshold%%.*}."
echo "The alarm ${ALARM} fires and mails its subscribers. The run then removes"
echo "every version of the drill folder from the bucket and its backup copy, and"
echo "waits for the alarm to clear."
confirm_from_tty "Type 'APPLY' to run the drill: " "APPLY" || cr_die "not confirmed; nothing was written"

# ── The drill folder, removed from both buckets on every way out ─────────────
# entries <bucket> <region> <file>: every version and delete marker under the
# drill folder, one {Key, VersionId} object per line.
entries() {
  local out
  out="$(aws_q s3api list-object-versions --bucket "$1" --region "$2" --prefix "$PREFIX" --output json)" || return 1
  jq -c '((.Versions // []) + (.DeleteMarkers // []))[] | {Key, VersionId}' <<<"${out:-{\}}" >"$3"
}

# delete_batches <bucket> <region> <file of {Key[,VersionId]} lines>: one
# multi-object delete per thousand entries. True when S3 reports no error.
delete_batches() {
  local bucket="$1" region="$2" list="$3" batch out errs
  rm -f "${WORK}"/batch.*
  split -l 1000 -d "$list" "${WORK}/batch." || return 1
  for batch in "${WORK}"/batch.*; do
    jq -s '{Objects: ., Quiet: true}' "$batch" >"${WORK}/delete.json"
    out="$(aws_q s3api delete-objects --bucket "$bucket" --region "$region" \
      --delete "file://${WORK}/delete.json" --output json)" || { DEL_ERR="$(said)"; return 1; }
    errs="$(jq '(.Errors // []) | length' <<<"${out:-{\}}")"
    (( errs == 0 )) || { DEL_ERR="$(jq -r '.Errors[0] | "\(.Key): \(.Code) \(.Message)"' <<<"$out") (and $((errs - 1)) more)"; return 1; }
  done
  return 0
}
DEL_ERR=""

# purge <bucket> <region>: remove every version and marker under the drill
# folder, then read the folder back empty.
purge() {
  local bucket="$1" region="$2"
  entries "$bucket" "$region" "${WORK}/purge.jsonl" || { DEL_ERR="could not list it: $(said)"; return 1; }
  if [[ -s "${WORK}/purge.jsonl" ]]; then
    delete_batches "$bucket" "$region" "${WORK}/purge.jsonl" || return 1
  fi
  entries "$bucket" "$region" "${WORK}/after.jsonl" || { DEL_ERR="could not list it again: $(said)"; return 1; }
  [[ ! -s "${WORK}/after.jsonl" ]] || { DEL_ERR="$(wc -l <"${WORK}/after.jsonl") version(s) still listed after the delete"; return 1; }
}

# replicated: true once the backup copy holds every version and delete marker
# the served bucket held under the drill folder before its purge (a replica
# keeps its source's version id), so a purge there leaves nothing for
# replication to bring later.
replicated() {
  entries "$DR" "$DR_REGION" "${WORK}/dr.jsonl" || return 1
  [[ -z "$(comm -23 <(jq -r .VersionId "${WORK}/main-held.jsonl" | sort) <(jq -r .VersionId "${WORK}/dr.jsonl" | sort))" ]]
}

MAIN_LEFT=0 DR_LEFT=0
clean_up_drill() {
  local deadline
  if (( MAIN_LEFT )); then
    entries "$MAIN" "$MAIN_REGION" "${WORK}/main-held.jsonl" \
      || cr_error "could not list the drill folder in s3://${MAIN} before removing it: $(said)"
    if purge "$MAIN" "$MAIN_REGION"; then
      MAIN_LEFT=0
      echo "== Removed every version of ${PREFIX} from s3://${MAIN}"
    else
      cr_error "the drill folder s3://${MAIN}/${PREFIX} could not be removed (${DEL_ERR}); no member owns it, and its versions expire in 30 days."
    fi
  fi
  if (( DR_LEFT )); then
    deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
    until replicated || (( $(date +%s) >= deadline )); do sleep "$POLL_SECS"; done
    replicated || cr_error "replication had not carried the whole drill folder to s3://${DR} within ${WAIT_MINUTES} minutes; what arrives later stays there until its versions expire in 30 days."
    if purge "$DR" "$DR_REGION"; then
      DR_LEFT=0
      echo "== Removed every version of ${PREFIX} from s3://${DR}"
    else
      cr_error "the drill folder s3://${DR}/${PREFIX} could not be removed (${DEL_ERR}); no member owns it, and its versions expire in 30 days."
    fi
  fi
}
cr_cleanup clean_up_drill

mkdir "${WORK}/drill"
for (( i = 1; i <= COUNT; i++ )); do printf 'drill %s\n' "$i" >"${WORK}/drill/${i}.txt"; done
MAIN_LEFT=1 DR_LEFT=1
aws_q s3 cp "${WORK}/drill" "s3://${MAIN}/${PREFIX}" --recursive --region "$MAIN_REGION" --only-show-errors \
  || cr_die "could not write the drill objects: $(said)"
entries "$MAIN" "$MAIN_REGION" "${WORK}/written.jsonl" || cr_die "could not list the drill folder: $(said)"
[[ "$(wc -l <"${WORK}/written.jsonl")" -eq "$COUNT" ]] \
  || cr_die "the drill folder holds $(wc -l <"${WORK}/written.jsonl") object(s), not the ${COUNT} written"
echo "== Wrote ${COUNT} objects under s3://${MAIN}/${PREFIX}"

jq -c '{Key}' "${WORK}/written.jsonl" >"${WORK}/keys.jsonl"
delete_batches "$MAIN" "$MAIN_REGION" "${WORK}/keys.jsonl" \
  || cr_die "the multi-object delete of the drill objects failed: ${DEL_ERR}"
echo "== Deleted the ${COUNT} drill objects"

# wait_for <state>: true once the alarm reads it, within the bound.
wait_for() {
  local want="$1" deadline now
  deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
  while :; do
    now="$(alarm_state)" || { cr_error "could not read the alarm ${ALARM}: $(said)"; return 1; }
    [[ "${now%%[[:space:]]*}" == "$want" ]] && return 0
    (( $(date +%s) >= deadline )) && { LAST_STATE="${now%%[[:space:]]*}"; return 1; }
    sleep "$POLL_SECS"
  done
}
LAST_STATE=""

echo "== Waiting up to ${WAIT_MINUTES} minutes for ${ALARM} to read ALARM"
FIRED=0
if wait_for ALARM; then
  FIRED=1
  cr_proved "the ${TARGET} media mass-delete alarm fired on a real multi-object delete of ${COUNT} objects"
else
  cr_error "the alarm ${ALARM} did not reach ALARM within ${WAIT_MINUTES} minutes; it reads ${LAST_STATE}"
fi

clean_up_drill
(( MAIN_LEFT == 0 && DR_LEFT == 0 )) || cr_die "the drill folder could not be removed from both buckets"
cr_proved "nothing of the drill folder ${PREFIX} is left in s3://${MAIN} or its backup copy s3://${DR}"

# An alarm this run never saw fire has nothing to clear from, and reading OK
# would prove nothing.
if (( ! FIRED )); then
  cr_unproved "the ${TARGET} media mass-delete alarm's return to OK: not checked, because it never fired"
  cr_finish
fi
echo "== Waiting up to ${WAIT_MINUTES} minutes for ${ALARM} to read OK"
if wait_for OK; then
  cr_proved "the ${TARGET} media mass-delete alarm cleared once the deletes stopped"
else
  cr_error "the alarm ${ALARM} did not return to OK within ${WAIT_MINUTES} minutes; it reads ${LAST_STATE}"
fi
cr_finish
