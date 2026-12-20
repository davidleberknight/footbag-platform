#!/usr/bin/env bash
# mute-expected-alarms.sh -- mute, for one heavy step, the notifications of the
# alarms that step is expected to trip, and lift the mute after it.
#
# WHY THIS EXISTS.
#
# A host rebuild, a restore or a fresh instance's bootstrap takes the site down
# and works the host hard, so the distribution's 5xx and latency alarms, the
# host CPU alarm and the container alarms fire as designed, each mailing the
# operator. A run that mails a dozen expected alarms buries the one that
# matters; alert fatigue is the anti-pattern the Well-Architected guidance on
# actionable alerts names. CloudWatch's one-time alarm mute rule is AWS's
# mechanism for a deployment or maintenance window: it mutes the alarms'
# actions only, so their state stays readable (scripts/check-env-health.sh reads
# it after the step), and when the window ends CloudWatch notifies any alarm
# whose state changed during it.
#
# FAIL CLOSED. A mute is itself a change to alerting, so the account's
# alerting-disabled alarm counts every mute rule created, and each run's mute
# raises one email, which verify-alarm-mail.sh --unexplained matches to the run. This script mutes only once
# it has read that the applied filter catches mute rules; until then, or if any
# read or the mute itself fails, it warns and mutes nothing, so a run is never
# blocked by its mute and never silently unwatched.
#
# WHAT IT DOES.
#
#   --minutes <n>  Creates (or replaces) the one-time mute rule
#                  footbag-<target>-heavy-step, starting now and lasting n
#                  minutes, over the target's alarms of the expected kinds that
#                  exist. The bound is the clean-up for a run stopped part way:
#                  the rule ends on its own.
#   --clear        Deletes that rule, and says when none was in place; a rule
#                  already gone is not an error.
#
# LIFTING AFTER THE ALARMS CLEAR. When a mute ends, CloudWatch compares each
# muted alarm's state with the one it had when the mute began and, where they
# differ, runs the actions of the alarm's current state. A mute begun with the
# alarms OK and lifted while one still reads ALARM therefore mails that alarm
# after all. With --wait-minutes, --clear first reads the muted kinds' states
# and waits, up to that long, for each to read OK, and only then deletes the
# rule. When the wait runs out it deletes the rule anyway and names each alarm
# still not OK: that alarm's mail is then a true signal of a problem the step
# left behind, and alarms kept muted past their step are the worse failure.
# Without --wait-minutes it lifts at once, for a run stopping or interrupted.
#
# Usage:
#
#   bash scripts/mute-expected-alarms.sh --target staging --minutes 120
#   bash scripts/mute-expected-alarms.sh --target staging --clear
#   bash scripts/mute-expected-alarms.sh --target staging --clear --wait-minutes 15
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --minutes <1-600>              mute for this long, starting now.
#   --clear                        lift the mute.
#   --wait-minutes <0-60>          with --clear: wait up to this long for the
#                                  muted alarms to read OK before lifting.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# MUTE_ALARMS_AWS_BIN replaces the AWS CLI; MUTE_ALARMS_NOW replaces the
# current UTC time (yyyy-mm-ddThh:mm); MUTE_ALARMS_POLL_SECS replaces the 30
# seconds between state reads while waiting.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

REGION="us-east-1"
TARGET=""
MINUTES=""
CLEAR=0
WAIT_MINUTES=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --minutes) MINUTES="${2:-}"; shift 2 || { cr_error "--minutes requires an argument"; exit 2; } ;;
    --clear) CLEAR=1; shift ;;
    --wait-minutes) WAIT_MINUTES="${2:-}"; shift 2 || { cr_error "--wait-minutes requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if (( CLEAR )); then
  [[ -z "$MINUTES" ]] || { cr_error "--clear and --minutes are exclusive"; exit 2; }
  if [[ -n "$WAIT_MINUTES" ]]; then
    [[ "$WAIT_MINUTES" =~ ^[0-9]+$ ]] && (( 10#$WAIT_MINUTES <= 60 )) \
      || { cr_error "--wait-minutes must be a whole number from 0 to 60, not '${WAIT_MINUTES}'"; exit 2; }
  fi
else
  [[ -z "$WAIT_MINUTES" ]] || { cr_error "--wait-minutes goes with --clear: it is how long to wait before lifting the mute"; exit 2; }
  [[ "$MINUTES" =~ ^[1-9][0-9]*$ ]] && (( MINUTES <= 600 )) \
    || { cr_error "--minutes must be a whole number from 1 to 600 (or pass --clear), not '${MINUTES}'"; exit 2; }
fi

AWS_BIN="${MUTE_ALARMS_AWS_BIN:-aws}"
NOW="${MUTE_ALARMS_NOW:-$(date -u +%Y-%m-%dT%H:%M)}"
POLL_SECS="${MUTE_ALARMS_POLL_SECS:-30}"
for seam in MUTE_ALARMS_AWS_BIN MUTE_ALARMS_NOW MUTE_ALARMS_POLL_SECS; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ ]] || { cr_error "the poll interval must be a whole number of seconds, not '${POLL_SECS}'"; exit 2; }

RULE="footbag-${TARGET}-heavy-step"
ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
aws_said() { tail -n 1 "$ERR_FILE"; }

# The alarms a heavy step is expected to trip, the kinds the mute covers.
# Memory, disk and backup alarms are never among them: a heavy step is not
# expected to trip those, so one that fires is a real problem.
muted_kind() {
  local p="footbag-${TARGET}-"
  case "$1" in
    "${p}cloudfront-5xx"|"${p}site-unavailable"|"${p}origin-latency"|"${p}origin-spike"|"${p}high-cpu"|\
    "${p}container-monitor-heartbeat"|"${p}container-unhealthy-"*|"${p}container-crash-"*)
      return 0 ;;
  esac
  return 1
}

# wait_for_muted_ok: read the muted kinds' states until none reads anything
# but OK, or WAIT_MINUTES pass, and warn by name about each still not OK. An
# alarm deleted since the mute began is simply absent from the read. A read
# that fails ends the wait with a warning: the mute is lifted regardless.
wait_for_muted_ok() {
  local deadline=$(( SECONDS + 10#$WAIT_MINUTES * 60 )) rows name state pending
  while :; do
    if ! rows="$("$AWS_BIN" cloudwatch describe-alarms --region "$REGION" \
         --alarm-name-prefix "footbag-${TARGET}-" \
         --query 'MetricAlarms[].[AlarmName,StateValue]' --output text </dev/null 2>"$ERR_FILE")"; then
      cr_warn "could not read the muted alarms' states, so the mute ${RULE} is lifted without knowing whether any still fires (its mail will say): $(aws_said)"
      return 0
    fi
    pending=()
    while IFS=$'\t' read -r name state; do
      [[ -n "$name" ]] || continue
      if muted_kind "$name" && [[ "$state" != "OK" ]]; then pending+=("${name} (${state})"); fi
    done <<< "$rows"
    if (( ${#pending[@]} == 0 )); then
      echo "== Every muted ${TARGET} alarm reads OK"
      return 0
    fi
    (( SECONDS < deadline )) || break
    echo "== Waiting for ${#pending[@]} muted alarm(s) to read OK: ${pending[*]}"
    sleep "$POLL_SECS"
  done
  cr_warn "the mute ${RULE} is lifted after ${WAIT_MINUTES} minute(s) with muted alarms still not OK, so each now mails as a real alarm left behind by the step: ${pending[*]}"
}

# A mute that could not be made leaves the alarms live, so it only warns; a lift
# that could not be made leaves them silent, so it fails.
if ! aws_profile_ensure; then
  if (( CLEAR )); then
    cr_error "no AWS identity is available, so the mute ${RULE} was not lifted; if it is in place, its alarms stay muted until it expires"
  else
    cr_warn "no AWS identity is available, so nothing was muted"
  fi
  cr_finish
fi

# ── Clear ────────────────────────────────────────────────────────────────────
# The rule is read first, because deleting a rule that does not exist succeeds
# without an error, so the delete alone cannot tell a lifted mute from no mute;
# only the read's own not-found means none was in place. The rule's status
# (SCHEDULED, ACTIVE or EXPIRED, per the GetAlarmMuteRule reference) tells a
# mute still in force from one whose window already ran out. A read that fails
# any other way still leads to the delete, because leaving alarms muted is the
# failure that matters, and the delete succeeds whether or not the rule exists.
if (( CLEAR )); then
  status=""
  read_failed=""
  if ! status="$("$AWS_BIN" cloudwatch get-alarm-mute-rule --region "$REGION" \
       --alarm-mute-rule-name "$RULE" --query Status --output text </dev/null 2>"$ERR_FILE")"; then
    if grep -q 'ResourceNotFound' "$ERR_FILE"; then
      echo "== No mute ${RULE} was in place"
      cr_proved "no mute ${RULE} in place"
      cr_finish
    fi
    read_failed="$(aws_said)"
  fi
  # A window already over mutes nothing, so there is nothing to wait for.
  if [[ -n "$WAIT_MINUTES" && "$status" != "EXPIRED" ]]; then
    wait_for_muted_ok
  fi
  if "$AWS_BIN" cloudwatch delete-alarm-mute-rule --region "$REGION" \
       --alarm-mute-rule-name "$RULE" </dev/null >/dev/null 2>"$ERR_FILE"; then
    if [[ -n "$read_failed" ]]; then
      echo "== Removed the mute ${RULE}; whether it was in force could not be read"
      cr_warn "could not read the mute ${RULE} before removing it, so whether its alarms were muted until now is unknown: ${read_failed}"
      cr_proved "mute ${RULE} removed"
    elif [[ "$status" == "EXPIRED" ]]; then
      echo "== The mute ${RULE} had already expired; removed it"
      cr_proved "mute ${RULE} had already expired, and is removed"
    else
      echo "== Lifted the mute ${RULE}"
      cr_proved "mute ${RULE} lifted"
    fi
  else
    cr_error "could not lift the mute ${RULE}, so its alarms stay muted until it expires: $(aws_said)"
  fi
  cr_finish
fi

# ── Mute ─────────────────────────────────────────────────────────────────────
# The precondition: the applied alerting-disabled filter on the account's trail
# counts mute rules. The trail and its filters live in the production tree.
pattern="$("$AWS_BIN" logs describe-metric-filters --region "$REGION" \
    --log-group-name /footbag/production/cloudtrail \
    --filter-name-prefix footbag-production-alerting-disabled \
    --query 'metricFilters[].filterPattern' --output text </dev/null 2>"$ERR_FILE")" || {
  cr_warn "nothing was muted: the alerting-disabled filter could not be read ($(aws_said)), so a mute could go unseen"
  cr_finish
}
if [[ "$pattern" != *PutAlarmMuteRule* ]]; then
  cr_warn "nothing was muted: the applied alerting-disabled filter does not yet count mute rules; apply the production tree (scripts/terraform-apply.sh --target production) to enable muting"
  cr_finish
fi

# The alarms a heavy step is expected to trip, of those that exist.
names="$("$AWS_BIN" cloudwatch describe-alarms --region "$REGION" \
    --alarm-name-prefix "footbag-${TARGET}-" \
    --query 'MetricAlarms[].AlarmName' --output text </dev/null 2>"$ERR_FILE")" || {
  cr_warn "nothing was muted: the ${TARGET} alarms could not be listed: $(aws_said)"
  cr_finish
}
targets=()
for name in $names; do
  if muted_kind "$name"; then targets+=("$name"); fi
done
if (( ${#targets[@]} == 0 )); then
  cr_warn "nothing was muted: no ${TARGET} alarm of the expected kinds exists"
  cr_finish
fi
list="$(IFS=,; printf '%s' "${targets[*]}")"

if "$AWS_BIN" cloudwatch put-alarm-mute-rule --region "$REGION" --name "$RULE" \
     --description "Muted by the readiness sitting for one heavy step on ${TARGET}" \
     --rule "Schedule={Expression=at(${NOW}),Duration=PT${MINUTES}M}" \
     --mute-targets "AlarmNames=${list}" </dev/null >/dev/null 2>"$ERR_FILE"; then
  echo "== Muted ${#targets[@]} expected ${TARGET} alarm(s) for ${MINUTES} minutes from ${NOW}Z: ${targets[*]}"
  cr_proved "mute ${RULE} over ${#targets[@]} expected alarm(s), ${MINUTES} minutes from ${NOW}Z"
else
  cr_warn "nothing was muted: the mute rule was refused: $(aws_said)"
fi
cr_finish
