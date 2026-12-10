#!/usr/bin/env bash
# shellcheck shell=bash
# alarm-notice.sh -- prove from AWS's own records that an alarm's notice went out.
#
# WHY THIS EXISTS.
#
# An alarm's email is proved from AWS's own record, without anyone looking in a
# mailbox: every time an alarm
# changes state, CloudWatch writes an Action item to the alarm's history for each
# topic it published to, saying whether the publish succeeded, and the topic
# counts every delivery that failed, email included. What AWS reports as sent
# counts as delivered. These two reads are that proof, shared by every script
# that raises an alarm on purpose or judges one afterwards.
#
# WHAT IT REFUSES TO DO.
#
#   - Count a notice for an earlier change. Each Action item carries the time of
#     the state change it reports (stateUpdateTimestamp, epoch milliseconds),
#     which is what is compared, as a number: the item's own time can fall after
#     the given time for a change made before it.
#   - Pass a failed publish. Any Action item since the given time whose state is
#     not Succeeded is an error, whichever state it reports.
#   - Read a composite alarm as having no history. The history read names the
#     alarm's own type, which the alarm read reports; without it AWS answers for
#     metric alarms only.
#   - Read an empty metric as no failures when the topic should have published.
#     SNS writes a zero failure count for each period it delivers in, so an empty
#     read after a publish is a read that cannot judge, never a clean one. The
#     one exception is a topic with no subscriber at all, which SNS never counts
#     for because it has nobody to deliver to: it passes, and AN_UNSUBSCRIBED
#     says so, for the caller to require that some other topic reached somebody.
#     A failed read is always an error.
#
# FUNCTIONS. Each returns 0 when proved and 1 otherwise, with AN_REASON saying
# why in one sentence.
#
#   an_change_notified <alarm> <region> <since> <ALARM|OK>
#       An Action item reports a change to that state at or after <since>,
#       published successfully to every topic in the alarm's AlarmActions (for
#       ALARM) or OKActions (for OK). Sets AN_TOPICS to those topics and AN_AT to
#       when such a change had first reached every one of them, in epoch
#       milliseconds.
#   an_topic_clean <topic arn> <since> [published]
#       The topic's NumberOfNotificationsFailed sums to zero since <since>. With
#       "published", the caller knows the topic published in the window, so a
#       read with no datapoints is an error, unless the topic has no subscriber.
#       Sets AN_FAILED to the sum, and AN_UNSUBSCRIBED to 1 when it passed
#       because the topic has no subscriber, else to 0.
#
# <since> is a UTC time (YYYY-MM-DDTHH:MM:SSZ) or epoch milliseconds.
#
# The AWS CLI pages the history read itself (AWS returns at most 100 items a
# call), so every item since <since> is read. The caller settles the identity
# (scripts/lib/aws-profile.sh) before calling.
#
# Test seam: ALARM_NOTICE_AWS_BIN replaces the AWS CLI, announced on stderr.

ALARM_NOTICE_AWS_BIN="${ALARM_NOTICE_AWS_BIN:-aws}"
if [[ "$ALARM_NOTICE_AWS_BIN" != aws ]]; then
  echo "NOTE: alarm notices are read through a stand-in AWS CLI (${ALARM_NOTICE_AWS_BIN}); this run proves nothing about the account." >&2
fi

AN_REASON=""
AN_TOPICS=()
AN_AT=""
AN_TYPE=""
AN_FAILED=""
AN_UNSUBSCRIBED=0

# _an_since_ms <since>: prints epoch milliseconds, or fails on anything else.
_an_since_ms() {
  local s
  if [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
    s="$(date -u -d "$1" +%s)" || return 1
    printf '%s' "$(( s * 1000 ))"
  elif [[ "$1" =~ ^[0-9]{13}$ ]]; then
    printf '%s' "$1"
  else
    return 1
  fi
}

# _an_iso <epoch ms>: the UTC time AWS takes as a start date, rounded down.
_an_iso() { date -u -d "@$(( $1 / 1000 ))" +%Y-%m-%dT%H:%M:%SZ; }

# an_alarm_read <alarm> <region> <ALARM|OK>: sets AN_TYPE and AN_TOPICS (the
# topics the alarm publishes that state to).
an_alarm_read() {
  local alarm="$1" region="$2" state="$3" json
  AN_TYPE=""; AN_TOPICS=()
  if ! json="$("$ALARM_NOTICE_AWS_BIN" cloudwatch describe-alarms --region "$region" \
        --alarm-names "$alarm" --alarm-types MetricAlarm CompositeAlarm --output json 2>&1)"; then
    AN_REASON="the alarm ${alarm} could not be read in ${region}: ${json##*$'\n'}"
    return 1
  fi
  if ! AN_TYPE="$(jq -r 'if (.MetricAlarms // [] | length) > 0 then "MetricAlarm"
        elif (.CompositeAlarms // [] | length) > 0 then "CompositeAlarm" else "" end' <<<"$json")"; then
    AN_REASON="the alarm read for ${alarm} was not the JSON AWS returns"
    return 1
  fi
  if [[ -z "$AN_TYPE" ]]; then
    AN_REASON="there is no alarm named ${alarm} in ${region}"
    return 1
  fi
  mapfile -t AN_TOPICS < <(jq -r --arg st "$state" '((.MetricAlarms // []) + (.CompositeAlarms // []))[0]
      | (if $st == "ALARM" then .AlarmActions else .OKActions end) // []
      | .[] | select(startswith("arn:aws:sns:"))' <<<"$json")
  if (( ${#AN_TOPICS[@]} == 0 )); then
    AN_REASON="${alarm} publishes its ${state} state to no topic, so that change sends no notice"
    return 1
  fi
}

an_change_notified() {
  local alarm="$1" region="$2" since="$3" state="$4" since_ms hist rows topic at
  AN_REASON=""; AN_AT=""
  case "$state" in ALARM|OK) ;; *) AN_REASON="the state must be ALARM or OK, not '${state}'"; return 1 ;; esac
  since_ms="$(_an_since_ms "$since")" || { AN_REASON="'${since}' is not a UTC time or epoch milliseconds"; return 1; }
  an_alarm_read "$alarm" "$region" "$state" || return 1
  if ! hist="$("$ALARM_NOTICE_AWS_BIN" cloudwatch describe-alarm-history --region "$region" \
        --alarm-name "$alarm" --alarm-types "$AN_TYPE" --history-item-type Action \
        --start-date "$(_an_iso "$since_ms")" --output json 2>&1)"; then
    AN_REASON="the history of ${alarm} could not be read: ${hist##*$'\n'}"
    return 1
  fi
  # One row per Action item for a change at or after <since>: its state, its
  # topic, the state it reports (empty when the item carries no message) and the
  # change time.
  if ! rows="$(jq -r --argjson since "$since_ms" '.AlarmHistoryItems // [] | .[]
        | (.HistoryData | fromjson) as $d
        | select(($d.stateUpdateTimestamp | tonumber) >= $since)
        | (try ($d.publishedMessage | fromjson | .default | fromjson | .NewStateValue) catch "") as $new
        | [($d.actionState // ""), ($d.notificationResource // ""), ($new // ""), ($d.stateUpdateTimestamp | tostring)]
        | @tsv' <<<"$hist")"; then
    AN_REASON="the history of ${alarm} was not the JSON AWS returns"
    return 1
  fi
  local action resource new ts
  while IFS=$'\t' read -r action resource new ts; do
    [[ -z "$action" ]] && continue
    if [[ "$action" != Succeeded ]]; then
      AN_REASON="${alarm} failed to publish a notice to ${resource:-its topic} (action ${action}) since ${since}"
      return 1
    fi
  done <<<"$rows"
  for topic in "${AN_TOPICS[@]}"; do
    at="$(awk -F'\t' -v t="$topic" -v s="$state" '$1 == "Succeeded" && $2 == t && $3 == s { print $4 }' <<<"$rows" \
      | sort -n | head -n 1)"
    if [[ -z "$at" ]]; then
      AN_REASON="AWS records no delivered ${state} notice for ${alarm} to ${topic} since ${since}"
      return 1
    fi
    # The change counts from when it had reached every topic: a later return
    # to OK must follow that, not an earlier change that missed a topic.
    if [[ -z "$AN_AT" ]] || (( at > AN_AT )); then AN_AT="$at"; fi
  done
}

an_topic_clean() {
  local topic="$1" since="$2" published="${3:-}" since_ms region name start end period json count sum pub subs
  AN_REASON=""; AN_FAILED=""; AN_UNSUBSCRIBED=0
  [[ "$topic" =~ ^arn:aws:sns:([a-z0-9-]+):[0-9]{12}:([A-Za-z0-9_-]+)$ ]] \
    || { AN_REASON="'${topic}' is not an SNS topic ARN"; return 1; }
  region="${BASH_REMATCH[1]}"; name="${BASH_REMATCH[2]}"
  since_ms="$(_an_since_ms "$since")" || { AN_REASON="'${since}' is not a UTC time or epoch milliseconds"; return 1; }
  start="$(_an_iso "$since_ms")"
  end="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # CloudWatch returns at most 1440 datapoints a read: five-minute periods cover
  # four days, hourly ones the 30 days alarm history is kept for.
  period=300
  (( $(date -u +%s) - since_ms / 1000 > 4 * 86400 )) && period=3600
  _an_metric_sum() {
    "$ALARM_NOTICE_AWS_BIN" cloudwatch get-metric-statistics --region "$region" --namespace AWS/SNS \
      --metric-name "$1" --dimensions "Name=TopicName,Value=${name}" --statistics Sum \
      --period "$period" --start-time "$start" --end-time "$end" --output json 2>&1
  }
  if ! json="$(_an_metric_sum NumberOfNotificationsFailed)"; then
    AN_REASON="the failed-notification count of ${topic} could not be read: ${json##*$'\n'}"
    return 1
  fi
  if ! count="$(jq -r '.Datapoints // [] | length' <<<"$json")" \
      || ! sum="$(jq -r '[.Datapoints // [] | .[].Sum] | add // 0' <<<"$json")"; then
    AN_REASON="the failed-notification count of ${topic} was not the JSON AWS returns"
    return 1
  fi
  AN_FAILED="$sum"
  if ! jq -e --argjson s "$sum" -n '$s == 0' >/dev/null; then
    AN_REASON="${topic} reports ${sum} failed notification(s) since ${since}"
    return 1
  fi
  if [[ "$published" == published ]] && (( count == 0 )); then
    if ! json="$("$ALARM_NOTICE_AWS_BIN" sns list-subscriptions-by-topic --region "$region" \
          --topic-arn "$topic" --output json 2>&1)" \
        || ! subs="$(jq -r '.Subscriptions | arrays | length' <<<"$json" 2>/dev/null)" \
        || [[ ! "$subs" =~ ^[0-9]+$ ]]; then
      AN_REASON="the subscriptions of ${topic} could not be read: ${json##*$'\n'}"
      return 1
    fi
    if (( subs == 0 )); then
      AN_UNSUBSCRIBED=1
      return 0
    fi
    if ! json="$(_an_metric_sum NumberOfMessagesPublished)"; then
      AN_REASON="the published count of ${topic} could not be read: ${json##*$'\n'}"
      return 1
    fi
    pub="$(jq -r '[.Datapoints // [] | .[].Sum] | add // 0' <<<"$json")" || pub=""
    if [[ "$pub" =~ ^0(\.0+)?$ ]]; then
      AN_REASON="SNS has not yet counted the notices on ${topic}; check again in five minutes"
    else
      AN_REASON="${topic} published since ${since} but SNS reports no failure count for it, so its deliveries cannot be judged"
    fi
    return 1
  fi
}
