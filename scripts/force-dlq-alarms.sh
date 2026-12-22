#!/usr/bin/env bash
# force-dlq-alarms.sh -- make the two notification-feed dead-letter queue
# alarms fire on a real message, and clear, before go-live.
#
# WHY THIS EXISTS.
#
# Each feed queue (the email feedback feed and the alarm feed) moves a message
# the worker failed five times to its dead-letter queue, and an alarm fires on
# the first message there. Setting the alarm's state by hand proves only that
# its notice is delivered, not that the alarm watches the queue that fills. A
# message put on each dead-letter queue is the real trigger and is harmless:
# nothing reads those queues, so the marker is never processed, and this run
# deletes it again. A marker left behind would hold its alarm in ALARM for the
# fourteen days the queue keeps it, so every way the run ends deletes it.
#
# WHAT IT DOES, in order:
#
#   1. Requires the directly authenticated footbag-operator identity.
#   2. Reads each dead-letter queue, footbag-<target>-ses-feedback-feed-dlq and
#      footbag-<target>-alarm-feed-dlq, and its alarm.
#   3. Asks for APPLY, then puts one marker message, unique to this run, on
#      each queue.
#   4. Waits for both alarms to read ALARM.
#   5. Deletes the two markers, and only them: any other message it receives
#      while looking is made visible again at once.
#   6. Waits for both alarms to read OK.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - An identity other than the directly authenticated footbag-operator.
#   - A dead-letter queue holding any message already, visible or in flight:
#     those are real failures, and a proof run over them would hide them.
#   - An alarm that does not exist, or that is not OK before the run.
#   - A run with no terminal to confirm on, or any answer but APPLY.
#
# Usage:
#
#   bash scripts/force-dlq-alarms.sh --target production
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# FORCE_DLQ_ALARMS_AWS_BIN replaces the aws CLI; FORCE_DLQ_ALARMS_POLL_SECS and
# FORCE_DLQ_ALARMS_WAIT_MINUTES replace the time between reads (30 seconds) and
# each wait's bound (15 minutes).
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

REGION="us-east-1"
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

AWS_BIN="${FORCE_DLQ_ALARMS_AWS_BIN:-aws}"
POLL_SECS="${FORCE_DLQ_ALARMS_POLL_SECS:-30}"
WAIT_MINUTES="${FORCE_DLQ_ALARMS_WAIT_MINUTES:-15}"
for seam in FORCE_DLQ_ALARMS_AWS_BIN FORCE_DLQ_ALARMS_POLL_SECS FORCE_DLQ_ALARMS_WAIT_MINUTES; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ && "$WAIT_MINUTES" =~ ^[0-9]+$ ]] \
  || cr_die "the wait bounds must be whole numbers (seconds ${POLL_SECS}, minutes ${WAIT_MINUTES})"

aws_profile_ensure || cr_die "no AWS identity is available"
aws_identity_require_direct_user footbag-operator \
  || cr_die "this run acts only as the directly authenticated footbag-operator"

ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
said() { tail -n 1 "$ERR_FILE"; }
aws_q() { "$AWS_BIN" "$@" --region "$REGION" </dev/null 2>"$ERR_FILE"; }

QUEUES=("footbag-${TARGET}-ses-feedback-feed-dlq" "footbag-${TARGET}-alarm-feed-dlq")
declare -A URL=()

# ── Preconditions ────────────────────────────────────────────────────────────
for q in "${QUEUES[@]}"; do
  URL[$q]="$(aws_q sqs get-queue-url --queue-name "$q" --query QueueUrl --output text)" \
    || cr_die "could not find the queue ${q}: $(said). Nothing was sent."
  depth="$(aws_q sqs get-queue-attributes --queue-url "${URL[$q]}" \
      --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed \
      --query 'Attributes.[ApproximateNumberOfMessages,ApproximateNumberOfMessagesNotVisible,ApproximateNumberOfMessagesDelayed]' --output text)" \
    || cr_die "could not read the depth of ${q}: $(said). Nothing was sent."
  read -r visible inflight delayed <<<"$depth"
  [[ "$visible" == "0" && "$inflight" == "0" && "$delayed" == "0" ]] \
    || cr_die "${q} already holds messages (${visible:-?} visible, ${inflight:-?} in flight, ${delayed:-?} delayed): those are real failures to read first, and a proof over them would hide them. Nothing was sent."
done

# states: "<name> <state>" lines for both alarms, or a failed read.
states() {
  aws_q cloudwatch describe-alarms --alarm-names "${QUEUES[@]}" \
    --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
}
before="$(states)" || cr_die "could not read the dead-letter alarms: $(said). Nothing was sent."
for q in "${QUEUES[@]}"; do
  state="$(awk -v n="$q" '$1 == n { print $2 }' <<<"$before")"
  [[ -n "$state" ]] || cr_die "the alarm ${q} does not exist: apply the ${TARGET} tree with the feed queues on. Nothing was sent."
  [[ "$state" == "OK" ]] || cr_die "the alarm ${q} reads ${state}, not OK, before the run: a proof needs it to change. Nothing was sent."
done

echo ""
echo "About to put one marker message on each ${TARGET} dead-letter queue:"
printf '  %s\n' "${QUEUES[@]}"
echo "Each queue's alarm fires and mails its subscribers. The run then deletes"
echo "the markers and waits for both alarms to clear."
confirm_from_tty "Type 'APPLY' to send the markers: " "APPLY" || cr_die "not confirmed; nothing was sent"

# ── The markers, removed on every way out ────────────────────────────────────
MARKER="footbag-dlq-alarm-proof $(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}"
# Each queue whose marker may be there: "sent" once the send is confirmed or the
# marker is received, "unconfirmed" from before the send until then, because a
# send that fails or is interrupted can still have put the message on the queue.
declare -A SENT=()

# delete_marker <queue>: receive until this run's marker is found and delete
# it; any other message received is made visible again at once. True once the
# marker is gone.
delete_marker() {
  local q="$1" url="${URL[$1]}" tries out handle mine found=0
  for (( tries = 0; tries < 10; tries++ )); do
    out="$(aws_q sqs receive-message --queue-url "$url" --max-number-of-messages 10 \
        --visibility-timeout 30 --wait-time-seconds 5 --output json)" || { DEL_ERR="$(said)"; return 1; }
    # One line per message received: its receipt handle, then 1 when its body
    # is this run's marker exactly.
    while IFS=$'\t' read -r handle mine; do
      [[ -n "$handle" ]] || continue
      if [[ "$mine" == "1" ]]; then
        SENT[$q]=sent
        aws_q sqs delete-message --queue-url "$url" --receipt-handle "$handle" \
          || { DEL_ERR="$(said)"; return 1; }
        found=1
      else
        aws_q sqs change-message-visibility --queue-url "$url" --receipt-handle "$handle" --visibility-timeout 0 \
          || cr_error "a message on ${q} that is not this run's marker could not be made visible again, so it is hidden for 30 seconds: $(said)"
      fi
    done < <(jq -r --arg m "$MARKER" '.Messages // [] | .[] | [.ReceiptHandle, (if .Body == $m then "1" else "0" end)] | @tsv' <<<"$out")
    (( found )) && return 0
  done
  DEL_ERR="the marker was not received in ten reads"
  return 1
}
DEL_ERR=""

remove_markers() {
  local q
  for q in "${QUEUES[@]}"; do
    [[ -n "${SENT[$q]:-}" ]] || continue
    if delete_marker "$q"; then
      unset 'SENT[$q]'
      echo "== Deleted this run's marker from ${q}"
    elif [[ "${SENT[$q]}" == "sent" ]]; then
      cr_error "this run's marker is not proved off ${q} (${DEL_ERR}); the alarm stays in ALARM while it is there. Delete the message whose body is '${MARKER}' if it is; this script refuses to run while the queue holds any message."
    else
      cr_error "this run's marker may be on ${q}: its send was not confirmed, and the search for it did not find it (${DEL_ERR}). If the alarm ${q} goes to ALARM, delete the message whose body is '${MARKER}'."
    fi
  done
}
cr_cleanup remove_markers

for q in "${QUEUES[@]}"; do
  SENT[$q]=unconfirmed
  aws_q sqs send-message --queue-url "${URL[$q]}" --message-body "$MARKER" >/dev/null \
    || cr_die "could not put the marker on ${q}: $(said)"
  SENT[$q]=sent
  echo "== Put a marker on ${q}"
done

# wait_for <state>: true once both alarms read it, within the bound.
wait_for() {
  local want="$1" deadline now
  deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
  while :; do
    now="$(states)" || { cr_error "could not read the dead-letter alarms: $(said)"; return 1; }
    [[ "$(awk -v w="$want" '$2 == w' <<<"$now" | wc -l)" -eq "${#QUEUES[@]}" ]] && return 0
    (( $(date +%s) >= deadline )) && { LAST_STATES="$now"; return 1; }
    sleep "$POLL_SECS"
  done
}
LAST_STATES=""

echo "== Waiting up to ${WAIT_MINUTES} minutes for both alarms to read ALARM"
if wait_for ALARM; then
  cr_proved "both ${TARGET} dead-letter alarms fired on a real message"
else
  cr_error "the dead-letter alarms did not both reach ALARM within ${WAIT_MINUTES} minutes: $(tr '\n' ' ' <<<"$LAST_STATES")"
fi

remove_markers
[[ ${#SENT[@]} -eq 0 ]] || cr_die "a marker could not be deleted, so its alarm cannot clear"

echo "== Waiting up to ${WAIT_MINUTES} minutes for both alarms to read OK"
if wait_for OK; then
  cr_proved "both ${TARGET} dead-letter alarms cleared once the markers were gone"
else
  cr_error "the dead-letter alarms did not both return to OK within ${WAIT_MINUTES} minutes: $(tr '\n' ' ' <<<"$LAST_STATES")"
fi
cr_finish
