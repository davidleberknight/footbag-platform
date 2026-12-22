#!/usr/bin/env bash
# verify-alarm-mail.sh -- prove from AWS's records that alarm notices went out,
# and that no alarm fired outside a run that explains it. Read-only.
#
# Alarm mail is proved from AWS's own record, never by a person searching a
# mailbox: each state change writes an Action item to the alarm's
# history for every topic it published to, saying whether the publish succeeded;
# each topic counts the deliveries that failed, email included; and each email
# subscription reads confirmed or pending. What AWS reports as sent counts as
# delivered. This reads those records and changes nothing.
#
# Two checks, either or both in one run:
#
#   --cycle: each named alarm went to ALARM and then back to OK since --since,
#   both changes were published successfully to every topic the alarm names,
#   those topics report no failed notification since then, at least one of them
#   has a subscriber, and every email subscription on the environment's alarm
#   topics is confirmed. A topic nobody is subscribed to yet (the critical one,
#   until the watch group joins it) has no delivery to judge. Proves a test
#   raise (scripts/send-test-alarm.sh) reached everyone it should.
#
#   --unexplained: every change of the named alarms to ALARM since --since falls
#   inside one of the runs in --windows-file. A run's window opens when it
#   started and closes when it finished plus the alarm's own period times its
#   evaluation periods, plus ten minutes for an alarm on the audit trail's
#   metrics. Those count a call only once CloudTrail has delivered it to the log
#   group, which typically takes about five minutes and is not guaranteed, so a
#   slower delivery still reads as unexplained. Proves an alarm a drill was
#   expected to trip came from the drill.
#
# SNS counts a topic's deliveries a few minutes after it publishes, so a
# topic that has published but not yet been counted is read again every
# 30 seconds for up to 10 minutes before that is an error. Every other failed
# check is an error at once.
#
# What it refuses:
#   - an alarm name or prefix outside the environment given (it must start with
#     footbag-<target>-). --unexplained also accepts the three account-wide
#     alarms the production tree declares (footbag-production-iam-write,
#     footbag-production-alerting-disabled and
#     footbag-production-break-glass-host-access) under either target: they
#     watch the whole account, so a staging run can trip them.
#   - a --since that is not a UTC time, a windows file that cannot be read, or a
#     window line that is not "<start> <finish> <label>" in UTC times.
#   - to call a check proved when any read failed: a failed read is an error.
#
# Usage:
#   bash scripts/verify-alarm-mail.sh --target <staging|production> \
#     --since <YYYY-MM-DDTHH:MM:SSZ> [--cycle <alarm>[@<region>]]... \
#     [--cycle-prefix <prefix>[@<region>]]... \
#     [--unexplained <alarm>... --windows-file <file>]
#
#   --target        the environment. Required, with no default.
#   --since         when the run being judged began, in UTC. Required.
#   --cycle         an alarm that must show ALARM then OK since --since, both
#                   notified. Repeatable. The region defaults to us-east-1.
#   --cycle-prefix  every alarm whose name starts with this. Repeatable.
#   --unexplained   the alarms whose changes to ALARM must each fall inside a
#                   run window; takes every following name up to the next flag.
#                   The alarms live in us-east-1.
#   --windows-file  the runs, one per line: "<start> <finish> <label>", both
#                   times UTC. Required with --unexplained.
#
# Exits 0 when everything named is proved, 1 when anything is not or a read
# failed, 2 on a usage error.
#
# Test seams (each announced on stderr): ALARM_NOTICE_AWS_BIN replaces the AWS
# CLI; VERIFY_ALARM_MAIL_RECONFIRM replaces
# scripts/reconfirm-alarm-subscriptions.sh; VERIFY_ALARM_MAIL_POLL_SECONDS and
# VERIFY_ALARM_MAIL_WAIT_SECONDS replace the 30 seconds between reads of a
# topic SNS has not yet counted and the 10 minutes it is waited for.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"

TARGET=""
SINCE=""
CYCLES=()
CYCLE_PREFIXES=()
UNEXPLAINED=()
WINDOWS_FILE=""
UTC_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
# How long after a call the alarms on the audit trail's metrics may first see it:
# twice CloudTrail's typical delivery time to a log group.
TRAIL_DELIVERY_SECONDS=600
# The alarms the production tree declares that watch the whole account rather
# than one environment (IAM writes, alerting turned off, a break-glass host
# access). They live in the production tree, but a staging run trips them too,
# so --unexplained accepts them under either target. Nothing else outside
# footbag-<target>- is accepted, and --cycle never accepts them under staging.
ACCOUNT_WIDE_ALARMS=(
  footbag-production-iam-write
  footbag-production-alerting-disabled
  footbag-production-break-glass-host-access
)

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    --since)  SINCE="${2:-}"; shift 2 || { echo "ERROR: --since requires a UTC time" >&2; exit 2; } ;;
    --cycle)  [[ -n "${2:-}" ]] || { echo "ERROR: --cycle requires an alarm name" >&2; exit 2; }
              CYCLES+=("$2"); shift 2 ;;
    --cycle-prefix)
              [[ -n "${2:-}" ]] || { echo "ERROR: --cycle-prefix requires a prefix" >&2; exit 2; }
              CYCLE_PREFIXES+=("$2"); shift 2 ;;
    --unexplained)
              shift
              while [[ $# -gt 0 && "$1" != --* ]]; do UNEXPLAINED+=("$1"); shift; done
              (( ${#UNEXPLAINED[@]} )) || { echo "ERROR: --unexplained requires at least one alarm name" >&2; exit 2; } ;;
    --windows-file)
              WINDOWS_FILE="${2:-}"; shift 2 || { echo "ERROR: --windows-file requires a file" >&2; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
[[ "$SINCE" =~ $UTC_RE ]] || { echo "ERROR: --since must be a UTC time, YYYY-MM-DDTHH:MM:SSZ" >&2; exit 2; }
if (( ${#CYCLES[@]} + ${#CYCLE_PREFIXES[@]} + ${#UNEXPLAINED[@]} == 0 )); then
  echo "ERROR: name what to prove: --cycle, --cycle-prefix or --unexplained" >&2
  exit 2
fi
if (( ${#UNEXPLAINED[@]} )) && [[ -z "$WINDOWS_FILE" ]]; then
  echo "ERROR: --unexplained judges alarms against run windows, so it needs --windows-file" >&2
  exit 2
fi
if [[ -n "$WINDOWS_FILE" ]] && (( ${#UNEXPLAINED[@]} == 0 )); then
  echo "ERROR: --windows-file is read only with --unexplained" >&2
  exit 2
fi
account_wide() {
  local a
  for a in "${ACCOUNT_WIDE_ALARMS[@]}"; do [[ "$1" == "$a" ]] && return 0; done
  return 1
}
for given in "${UNEXPLAINED[@]+"${UNEXPLAINED[@]}"}"; do
  if [[ "$given" != "footbag-${TARGET}-"* ]] && ! account_wide "$given"; then
    echo "ERROR: '${given}' is not one of ${TARGET}'s alarms; its name must start with footbag-${TARGET}-, or be one of the account-wide alarms: ${ACCOUNT_WIDE_ALARMS[*]}." >&2
    exit 2
  fi
done
for given in "${CYCLES[@]+"${CYCLES[@]}"}" "${CYCLE_PREFIXES[@]+"${CYCLE_PREFIXES[@]}"}"; do
  name="${given%@*}"
  if [[ "$name" != "footbag-${TARGET}-"* ]]; then
    echo "ERROR: '${given}' is not one of ${TARGET}'s alarms; its name must start with footbag-${TARGET}-." >&2
    exit 2
  fi
  if [[ "$given" == *@* ]]; then
    case "${given##*@}" in us-east-1|us-west-2) ;; *) echo "ERROR: '${given}' names a region other than us-east-1 or us-west-2" >&2; exit 2 ;; esac
  fi
done
WINDOWS=()
if [[ -n "$WINDOWS_FILE" ]]; then
  [[ -r "$WINDOWS_FILE" ]] || { echo "ERROR: the windows file '${WINDOWS_FILE}' cannot be read" >&2; exit 2; }
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "${line//[[:space:]]/}" ]] && continue
    read -r w_start w_finish w_label <<<"$line"
    if [[ ! "$w_start" =~ $UTC_RE || ! "$w_finish" =~ $UTC_RE || -z "${w_label:-}" ]]; then
      echo "ERROR: the windows file line '${line}' is not '<start> <finish> <label>' in UTC times" >&2
      exit 2
    fi
    WINDOWS+=("$line")
  done < "$WINDOWS_FILE"
fi

# One closing report from here on. Sourced after the usage checks, so a usage
# error keeps its plain exit 2.
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/alarm-notice.sh
source "${REPO_ROOT}/scripts/lib/alarm-notice.sh"

POLL_SECONDS="${VERIFY_ALARM_MAIL_POLL_SECONDS:-30}"
WAIT_SECONDS="${VERIFY_ALARM_MAIL_WAIT_SECONDS:-600}"
for seam in VERIFY_ALARM_MAIL_POLL_SECONDS VERIFY_ALARM_MAIL_WAIT_SECONDS; do
  [[ -n "${!seam:-}" ]] && echo "NOTE: ${seam} is set (test seam); the wait for SNS's count is not the operator's." >&2
done

aws_profile_ensure || cr_die "the AWS identity for this run could not be settled; nothing was read"

# ── Cycle: ALARM then OK, both notified, topics clean, subscriptions confirmed ─
if (( ${#CYCLES[@]} + ${#CYCLE_PREFIXES[@]} )); then
  # Each alarm as "<name> <region>", prefixes expanded from the account.
  TARGETS=()
  for given in "${CYCLES[@]+"${CYCLES[@]}"}"; do
    region="us-east-1"; [[ "$given" == *@* ]] && region="${given##*@}"
    TARGETS+=("${given%@*} ${region}")
  done
  for given in "${CYCLE_PREFIXES[@]+"${CYCLE_PREFIXES[@]}"}"; do
    region="us-east-1"; [[ "$given" == *@* ]] && region="${given##*@}"
    prefix="${given%@*}"
    matched=""
    if ! matched="$("$ALARM_NOTICE_AWS_BIN" cloudwatch describe-alarms --region "$region" --alarm-name-prefix "$prefix" \
          --alarm-types MetricAlarm CompositeAlarm \
          --query '[MetricAlarms[].AlarmName, CompositeAlarms[].AlarmName][]' --output text 2>&1)"; then
      cr_die "the alarms under ${prefix} could not be listed in ${region}: ${matched##*$'\n'}"
    fi
    [[ -n "${matched//[[:space:]]/}" && "$matched" != None ]] \
      || cr_die "${TARGET} has no alarm in ${region} whose name starts with ${prefix}"
    for name in $matched; do TARGETS+=("${name} ${region}"); done
  done
  mapfile -t TARGETS < <(printf '%s\n' "${TARGETS[@]}" | awk 'NF && !seen[$0]++')

  declare -A TOPICS_SEEN=() TOPICS_OF=() UNSUBSCRIBED=()
  for entry in "${TARGETS[@]}"; do
    read -r alarm region <<<"$entry"
    if ! an_change_notified "$alarm" "$region" "$SINCE" ALARM; then
      cr_error "$AN_REASON"
      continue
    fi
    raised_topics=("${AN_TOPICS[@]}")
    # The return to OK counts only after the raise it ends.
    if ! an_change_notified "$alarm" "$region" "$(( AN_AT + 1 ))" OK; then
      cr_error "$AN_REASON"
      continue
    fi
    all_topics=("${raised_topics[@]}" "${AN_TOPICS[@]}")
    mapfile -t all_topics < <(printf '%s\n' "${all_topics[@]}" | awk 'NF && !seen[$0]++')
    for topic in "${all_topics[@]}"; do TOPICS_SEEN["$topic"]=1; done
    TOPICS_OF["$entry"]="${all_topics[*]}"
    cr_proved "AWS delivered the ALARM and the OK notice for ${alarm} to ${all_topics[*]}"
  done
  # SNS counts a topic's deliveries some minutes after it publishes, so a topic
  # it has not counted yet is read again until the deadline; only then is that
  # an error. Any other answer decides at once.
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  for topic in "${!TOPICS_SEEN[@]}"; do
    while ! an_topic_clean "$topic" "$SINCE" published; do
      if [[ "$AN_REASON" == "SNS has not yet counted"* ]] && (( $(date +%s) < deadline )); then
        echo "  SNS has not yet counted the notices on ${topic}; reading again in ${POLL_SECONDS}s"
        sleep "$POLL_SECONDS"
        continue
      fi
      cr_error "$AN_REASON"
      continue 2
    done
    if (( AN_UNSUBSCRIBED )); then
      UNSUBSCRIBED["$topic"]=1
      echo "  ${topic} has no subscriber, so it had no notice to deliver"
    else
      cr_proved "${topic} reports no failed notification since ${SINCE}"
    fi
  done
  for entry in "${!TOPICS_OF[@]}"; do
    heard=0
    for topic in ${TOPICS_OF["$entry"]}; do
      [[ -n "${UNSUBSCRIBED[$topic]:-}" ]] || heard=1
    done
    (( heard )) || cr_error "no topic ${entry% *} publishes to has a subscriber, so its notices reached nobody"
  done

  # Delivery to a topic reaches only its confirmed subscriptions, so a pending
  # one is an address that received none of these notices. Its report decides
  # this step only, so its own findings go to a private file.
  RECONFIRM="${VERIFY_ALARM_MAIL_RECONFIRM:-${REPO_ROOT}/scripts/reconfirm-alarm-subscriptions.sh}"
  [[ -n "${VERIFY_ALARM_MAIL_RECONFIRM:-}" ]] && echo "NOTE: the subscription status is read through a stand-in (${RECONFIRM}); this run proves nothing about the account." >&2
  sub_report="$(mktemp)"
  cr_cleanup rm -f "$sub_report"
  sub_rc=0
  FOOTBAG_CR_REPORT_TO="$sub_report" bash "$RECONFIRM" --target "$TARGET" --status || sub_rc=$?
  case "$sub_rc" in
    0|4) cr_proved "every email subscription on the ${TARGET} alarm topics is confirmed" ;;
    3)   cr_error "an email subscription on the ${TARGET} alarm topics is still pending confirmation, so its address received none of these notices; scripts/confirm-alarm-subscription.sh --target ${TARGET} walks it" ;;
    *)   cr_error "the email subscriptions on the ${TARGET} alarm topics could not be read (exit ${sub_rc}), so who received the notices is not proved" ;;
  esac
fi

# ── Unexplained: every change to ALARM falls inside a run window ─────────────
if (( ${#UNEXPLAINED[@]} )); then
  since_epoch="$(date -u -d "$SINCE" +%s)"
  for alarm in "${UNEXPLAINED[@]}"; do
    def=""
    if ! def="$("$ALARM_NOTICE_AWS_BIN" cloudwatch describe-alarms --region us-east-1 --alarm-names "$alarm" \
          --alarm-types MetricAlarm CompositeAlarm --output json 2>&1)"; then
      cr_error "the alarm ${alarm} could not be read: ${def##*$'\n'}"
      continue
    fi
    kind="$(jq -r 'if (.MetricAlarms // [] | length) > 0 then "MetricAlarm"
        elif (.CompositeAlarms // [] | length) > 0 then "CompositeAlarm" else "" end' <<<"$def")" || kind=""
    if [[ -z "$kind" ]]; then
      cr_error "there is no alarm named ${alarm} in us-east-1"
      continue
    fi
    # A composite alarm changes with its members, so it adds no wait of its own.
    slack="$(jq -r --argjson trail "$TRAIL_DELIVERY_SECONDS" '(.MetricAlarms // [])[0]
        | if . == null then 0 else ((.Period // 0) * (.EvaluationPeriods // 1))
          + (if (.Namespace // "" | test("^Footbag/[^/]+/Audit$")) then $trail else 0 end) end' <<<"$def")"
    hist=""
    if ! hist="$("$ALARM_NOTICE_AWS_BIN" cloudwatch describe-alarm-history --region us-east-1 --alarm-name "$alarm" \
          --alarm-types "$kind" --history-item-type StateUpdate --start-date "$SINCE" --output json 2>&1)"; then
      cr_error "the history of ${alarm} could not be read: ${hist##*$'\n'}"
      continue
    fi
    if ! changes="$(jq -r '.AlarmHistoryItems // [] | .[]
          | select((.HistoryData | fromjson | .newState.stateValue) == "ALARM") | .Timestamp' <<<"$hist")"; then
      cr_error "the history of ${alarm} was not the JSON AWS returns"
      continue
    fi
    seen=0 outside=0
    while IFS= read -r ts; do
      [[ -z "$ts" ]] && continue
      at="$(date -u -d "$ts" +%s)" || { cr_error "${alarm}: the change time '${ts}' could not be read"; outside=1; continue; }
      (( at >= since_epoch )) || continue
      seen=1
      at_utc="$(date -u -d "@${at}" +%Y-%m-%dT%H:%M:%SZ)"
      fit=""
      for w in "${WINDOWS[@]+"${WINDOWS[@]}"}"; do
        read -r w_start w_finish w_label <<<"$w"
        ws="$(date -u -d "$w_start" +%s)"; wf="$(date -u -d "$w_finish" +%s)"
        if (( at >= ws && at <= wf + slack )); then fit="$w_label (${w_start} to ${w_finish})"; break; fi
      done
      if [[ -n "$fit" ]]; then
        echo "  ${alarm} went to ALARM at ${at_utc}, during ${fit}"
      else
        cr_error "${alarm} went to ALARM at ${at_utc}, outside every run since ${SINCE}; find what caused it"
        outside=1
      fi
    done <<<"$changes"
    if (( ! outside )); then
      if (( seen )); then
        cr_proved "every change of ${alarm} to ALARM since ${SINCE} falls inside a logged run"
      else
        cr_proved "${alarm} has not gone to ALARM since ${SINCE}"
      fi
    fi
  done
fi

cr_finish
