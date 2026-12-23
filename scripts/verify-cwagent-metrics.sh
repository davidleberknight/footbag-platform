#!/usr/bin/env bash
# verify-cwagent-metrics.sh
#
# The check that gates arming the host CPU / memory / disk alarms. Read-only:
# it makes three CloudWatch reads and mutates nothing.
#
# A CloudWatch alarm binds to one exact namespace, metric name and dimension
# set. "The agent is running" does not prove that binding, because the agent can
# publish the same metric names under different dimensions and the alarm still
# watches nothing. These alarms treat missing data as missing, so a wrongly bound
# one sits in INSUFFICIENT_DATA and raises a warning nobody can act on; before
# the missing-data treatment was corrected it sat in OK and reported health it
# had never measured. This script is the proof that was missing.
#
# What it asserts, one row per alarm, each against the live account:
#   cpu_usage_active    cpu=cpu-total          aws_cloudwatch_metric_alarm.high_cpu
#   mem_used_percent    no dimensions at all   aws_cloudwatch_metric_alarm.high_memory
#   disk_used_percent   path=/ fstype=xfs      aws_cloudwatch_metric_alarm.high_disk
#
# Those three combinations mirror the alarm resources named beside them in the
# environment's cloudwatch.tf, and the two move together: a root filesystem that
# is not xfs changes both the alarm dimension and the row here.
#
# It requires a RECENT datapoint rather than the metric merely existing. Listing
# metric names keeps showing a metric for two weeks after its host went quiet, so
# a listing cannot tell a live agent from one that died last Tuesday. Asking for
# datapoints inside a short window proves the binding and the liveness together.
#
# Deliberately not checked: the alarms' own state. State alone proves nothing
# here, and an alarm's state reason is a snapshot from its last transition, which
# on this account is months old on two of them and a hand-set rehearsal string on
# the third.
#
# Usage:
#   scripts/verify-cwagent-metrics.sh --target staging
#   scripts/verify-cwagent-metrics.sh --target production --profile <p>
#
# Flags:
#   --target staging|production  Environment to check (required, no default).
#   --profile <p>                AWS profile; else the identity this run settles
#                                and proves.
#   --window-minutes <n>         How far back to look for a datapoint
#                                (default 15). Widen it only when the agent was
#                                just installed and the first publish is still
#                                in flight.
#   --since <UTC time>           Count only datapoints from this moment on (any
#                                time `date -d` reads, such as
#                                2026-01-01T12:00:00Z), when that is later than
#                                the window's start. A bootstrap passes the
#                                moment it installed the agent: no metric
#                                carries an instance dimension, so datapoints
#                                the replaced host published minutes before
#                                would otherwise pass for the new agent's. It is
#                                rounded up to the next whole minute, because a
#                                one-minute datapoint carries its minute's start
#                                and may hold samples from before it.
#   --containers                Check the container monitor's readings instead,
#                                the binding the container alarms need:
#                                container_monitor_heartbeat with no dimensions,
#                                and container_memory_percent for container=web.
#                                The deploy installs the monitor, so on a host
#                                that has not been deployed these are absent.
#   --origin-cert               Check the origin certificate's reading instead,
#                                the binding the certificate expiry alarm needs:
#                                origin_cert_days_to_expiry with no dimensions.
#                                Production only: staging's hop stays plaintext
#                                and holds no certificate. The container monitor
#                                sends it only once scripts/provision-origin-tls.sh
#                                has issued one, so before issuance it is absent.
#                                Once the expiry alarm exists, it also proves
#                                the alarm watches that reading: the same
#                                namespace and metric, with no dimensions.
#
# Test seam (CI only; operators never set this): CWAGENT_VERIFY_AWS_BIN replaces
# the aws CLI. A run using it says so on stderr, because this script exists to be
# a proof and a stubbed proof is worth nothing.
#
# Exit: 0 every metric checked is arriving, and any of its alarms that exists
# watches it; 1 a metric is missing, an alarm watches something else, or a read
# failed; 2 usage error.
set -euo pipefail

TARGET=""
PROFILE=""
WINDOW_MINUTES=15
SINCE=""
CONTAINERS=0
ORIGIN_CERT=0

# Both environments' stacks are us-east-1, and metrics are region-scoped, so an
# operator whose ambient default region is elsewhere would otherwise get three
# clean failures against a perfectly healthy host.
REGION="us-east-1"

AWS_BIN="${CWAGENT_VERIFY_AWS_BIN:-aws}"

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
      PROFILE="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --window-minutes)
      WINDOW_MINUTES="${2:-}"
      shift 2 || { echo "ERROR: --window-minutes requires an argument" >&2; exit 2; }
      ;;
    --since)
      SINCE="${2:-}"
      shift 2 || { echo "ERROR: --since requires an argument" >&2; exit 2; }
      ;;
    --containers) CONTAINERS=1; shift ;;
    --origin-cert) ORIGIN_CERT=1; shift ;;
    --help|-h) usage ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage ;;
  esac
done

# No default target. Which environment a proof speaks for is exactly the thing
# an operator must not get wrong by omission.
# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"

require_target "$TARGET" staging production || exit 2

if (( CONTAINERS && ORIGIN_CERT )); then
  echo "ERROR: --containers and --origin-cert check different readings; pass one" >&2
  exit 2
fi
if (( ORIGIN_CERT )) && [[ "$TARGET" != production ]]; then
  echo "ERROR: --origin-cert is production only: staging's CloudFront-to-origin hop stays plaintext and holds no origin certificate" >&2
  exit 2
fi

if [[ ! "$WINDOW_MINUTES" =~ ^[0-9]+$ ]] || (( WINDOW_MINUTES < 1 )); then
  echo "ERROR: --window-minutes must be a positive whole number (got '$WINDOW_MINUTES')" >&2
  exit 2
fi
SINCE_EPOCH=""
if [[ -n "$SINCE" ]]; then
  SINCE_EPOCH="$(date -u -d "$SINCE" +%s 2>/dev/null)" || {
    echo "ERROR: --since must be a time date can read (got '$SINCE')" >&2
    exit 2
  }
  SINCE_EPOCH=$(( (SINCE_EPOCH + 59) / 60 * 60 ))
fi

# One closing report from here on, on stderr, so the PASS and FAIL rows on stdout
# stay as the callers that read them expect. Sourced after the usage checks, so a
# usage error keeps its plain exit 2.
# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

if [[ -n "$PROFILE" ]]; then
  export AWS_PROFILE="$PROFILE"
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile.
  # shellcheck source=lib/aws-profile.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-profile.sh"
  aws_profile_ensure || cr_die "the AWS identity for this check could not be settled; nothing was read"
fi

# The agent publishes no instance dimension, so the namespace is the only thing
# separating one host's numbers from another's. Each environment has its own,
# CWAgent/<environment>, matching that tree's local.cwagent_namespace, which its
# alarms and the publisher user's PutMetricData condition read.
NAMESPACE="CWAgent/${TARGET}"

START_EPOCH="$(date -u -d "${WINDOW_MINUTES} minutes ago" +%s)"
if [[ -n "$SINCE_EPOCH" ]] && (( SINCE_EPOCH > START_EPOCH )); then
  START_EPOCH="$SINCE_EPOCH"
fi
START="$(date -u -d "@${START_EPOCH}" +%Y-%m-%dT%H:%M:%SZ)"
END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

PASSED=0
FAILED=0
FAILED_NAMES=""
UNREAD=0
ERR_FILE="$(mktemp "$(_cr_tmp)/aws.XXXXXX")"

# The aws CLI's own last word on the read that just failed.
aws_said() {
  local said
  said="$(grep -v '^[[:space:]]*$' "$ERR_FILE" | tail -n 1 || [[ $? == 1 ]])"
  printf '%s' "${said:-the aws CLI gave no reason}"
}

# One row. Dimension arguments are passed through verbatim, and mem_used_percent
# passes none at all, which is what the agent emits and therefore what the alarm
# must bind to. A read that failed says nothing about the metric, so it is
# counted apart from a metric that was read and had no datapoints.
check_metric() {
  local metric="$1" described="$2"
  shift 2
  local count
  if ! count="$("$AWS_BIN" cloudwatch get-metric-statistics \
      --namespace "$NAMESPACE" --metric-name "$metric" "$@" \
      --start-time "$START" --end-time "$END" \
      --period 60 --statistics SampleCount \
      --query 'length(Datapoints)' --output text \
      --region "$REGION" 2>"$ERR_FILE")" || [[ ! "$count" =~ ^[0-9]+$ ]]; then
    printf '  FAIL  %-20s %-24s could not be read: %s\n' "$metric" "$described" "$(aws_said)"
    cr_error "could not read ${metric} in ${NAMESPACE}: $(aws_said)"
    UNREAD=$(( UNREAD + 1 ))
  elif (( count > 0 )); then
    printf '  PASS  %-20s %-24s %s datapoints\n' "$metric" "$described" "$count"
    PASSED=$(( PASSED + 1 ))
  else
    printf '  FAIL  %-20s %-24s no datapoints\n' "$metric" "$described"
    FAILED=$(( FAILED + 1 ))
    FAILED_NAMES="${FAILED_NAMES} ${metric}"
  fi
}

if [[ -n "${CWAGENT_VERIFY_AWS_BIN:-}" ]]; then
  echo "SYNTHETIC: aws='${AWS_BIN}' -- this run proves nothing about the estate." >&2
fi

if (( ORIGIN_CERT )); then
  echo "Checking ${TARGET} origin certificate reading in namespace ${NAMESPACE}, from ${START}:"
  check_metric origin_cert_days_to_expiry "no dimensions"
  echo
  if (( UNREAD )); then
    echo "Do not arm the certificate expiry alarm until this passes." >&2
    cr_finish
  fi
  if (( FAILED == 0 )); then
    cr_proved "origin_cert_days_to_expiry is arriving in ${NAMESPACE}"
    # The reading arriving is half the binding; the alarm, once it exists, must
    # watch that same reading, or it pages on missing data for ever while the
    # certificate is fine, or watches a metric nothing sends.
    alarm_name="footbag-${TARGET}-origin-cert-expiry"
    if ! bound="$("$AWS_BIN" cloudwatch describe-alarms --alarm-names "$alarm_name" \
        --query 'MetricAlarms[].[Namespace,MetricName,length(Dimensions)]' --output text \
        --region "$REGION" 2>&1)"; then
      cr_error "could not read the alarm ${alarm_name}: ${bound##*$'\n'}"
      cr_finish
    fi
    if [[ -z "${bound//[[:space:]]/}" ]]; then
      echo "The origin certificate's reading is arriving. Arm its expiry alarm with:"
      echo "  bash scripts/set-terraform-gate.sh --target ${TARGET} --gate enable_origin_cert_alarm --state on"
      cr_finish
    fi
    read -r alarm_ns alarm_metric alarm_dims extra <<<"$bound"
    if [[ "$alarm_ns" == "$NAMESPACE" && "$alarm_metric" == origin_cert_days_to_expiry && "$alarm_dims" == 0 && -z "${extra:-}" ]]; then
      echo "The expiry alarm ${alarm_name} watches the reading that is arriving."
      cr_proved "${alarm_name} watches origin_cert_days_to_expiry in ${NAMESPACE} with no dimensions"
    else
      cr_error "${alarm_name} watches '${bound//$'\t'/ }' (namespace, metric, dimension count), not origin_cert_days_to_expiry in ${NAMESPACE} with no dimensions, so it watches nothing the monitor sends"
    fi
    cr_finish
  fi
  echo "Missing: origin_cert_days_to_expiry. The container monitor sends it only" >&2
  echo "while /etc/letsencrypt/live/origin/fullchain.pem exists on the host:" >&2
  echo "  < <operator credential file> bash scripts/provision-origin-tls.sh \\" >&2
  echo "      --target production --status" >&2
  echo "Do not arm the certificate expiry alarm until this passes." >&2
  cr_error "no recent datapoints in ${NAMESPACE} for: origin_cert_days_to_expiry"
  cr_finish
fi

if (( CONTAINERS )); then
  echo "Checking ${TARGET} container monitor readings in namespace ${NAMESPACE}, from ${START}:"
  check_metric container_monitor_heartbeat "no dimensions"
  check_metric container_memory_percent    "container=web" --dimensions Name=container,Value=web
  echo
  if (( FAILED == 0 && UNREAD == 0 )); then
    echo "The container monitor's readings are arriving. Arm the container alarms with:"
    echo "  bash scripts/set-terraform-gate.sh --target ${TARGET} --gate enable_container_alarms --state on"
    cr_proved "the container monitor's heartbeat and a container=web reading are arriving in ${NAMESPACE}"
    cr_finish
  fi
  if (( FAILED )); then
    echo "Missing:${FAILED_NAMES}. The deploy installs the monitor and re-applies the" >&2
    echo "agent's StatsD input. The monitor's own journal on the host says why:" >&2
    echo "  bash scripts/host-diagnostics.sh --target ${TARGET} journal footbag-container-monitor.service 20" >&2
    cr_error "no recent datapoints in ${NAMESPACE} for:${FAILED_NAMES}"
  fi
  echo "Do not arm the container alarms until this passes." >&2
  cr_finish
fi

echo "Checking ${TARGET} host metrics in namespace ${NAMESPACE}, from ${START}:"
check_metric cpu_usage_active  "cpu=cpu-total"    --dimensions Name=cpu,Value=cpu-total
check_metric mem_used_percent  "no dimensions"
check_metric disk_used_percent "path=/ fstype=xfs" --dimensions Name=path,Value=/ Name=fstype,Value=xfs
echo

# One alarm against the combination it must watch, from the rows read below. An
# alarm that does not exist yet is counted, since arming creates it; one that
# watches anything else is an error, because it can never fire on this reading.
ALARMS_ABSENT=0
ALARMS_MISBOUND=0
check_alarm() {
  local name="$1" want="${NAMESPACE} $2" row watched
  row="$(grep -F "${name}"$'\t' <<<"$ALARM_ROWS" || [[ $? == 1 ]])"
  if [[ -z "$row" ]]; then
    ALARMS_ABSENT=$(( ALARMS_ABSENT + 1 ))
    return 0
  fi
  watched="${row#*$'\t'}"
  watched="${watched//$'\t'/ }"
  watched="${watched% }"
  if [[ "$watched" != "$want" ]]; then
    ALARMS_MISBOUND=$(( ALARMS_MISBOUND + 1 ))
    cr_error "${name} watches '${watched}' (namespace, metric, dimensions), not '${want}'. Restore it with scripts/terraform-apply.sh --target ${TARGET}"
  fi
}

if (( FAILED == 0 && UNREAD == 0 )); then
  cr_proved "all three host metric combinations have recent datapoints in ${NAMESPACE}"
  # Whether to tell the operator to arm depends on whether they already have.
  # Printing arming instructions at an environment whose alarms have been live
  # for months teaches the reader to skim the last paragraph, and the last
  # paragraph is where a real instruction would go. The alarms are asked for by
  # full name, because the warning alarms' names begin with two of these.
  if ! ALARM_ROWS="$("$AWS_BIN" cloudwatch describe-alarms \
      --alarm-names "footbag-${TARGET}-high-cpu" "footbag-${TARGET}-high-memory" "footbag-${TARGET}-high-disk" \
      --query 'MetricAlarms[].[AlarmName,Namespace,MetricName,join(`","`,sort(Dimensions[].join(`"="`,[Name,Value])))]' \
      --output text --region "$REGION" 2>"$ERR_FILE")"; then
    cr_error "could not read the three host alarms: $(aws_said)"
    cr_finish
  fi
  check_alarm "footbag-${TARGET}-high-cpu"    "cpu_usage_active cpu=cpu-total"
  check_alarm "footbag-${TARGET}-high-memory" "mem_used_percent"
  check_alarm "footbag-${TARGET}-high-disk"   "disk_used_percent fstype=xfs,path=/"

  if (( ALARMS_MISBOUND )); then
    cr_finish
  elif (( ALARMS_ABSENT == 0 )); then
    echo "All three combinations are publishing, and the three alarms exist and"
    echo "are bound to them. Nothing to do."
  else
    echo "All three combinations are publishing. The alarms will bind to real data."
    echo "Arm them with:"
    echo "  scripts/arm-cwagent-alarms.sh --target ${TARGET}"
    echo "which runs this same check first, so there is nothing to remember."
  fi
  cr_finish
fi

# Which failures appear says which fault it is, and the two have completely
# different fixes, so the script names the distinction rather than leaving the
# operator to infer it from three identical FAIL rows. A read that failed is
# evidence of neither, so nothing arriving is concluded only when every read
# answered, and a mismatch only when one metric arrived and another did not.
if (( PASSED == 0 && UNREAD == 0 )); then
  echo "Nothing is arriving in ${NAMESPACE}. The agent is not publishing at all:" >&2
  echo "it is not installed, not running, its credentials are refused, or it is" >&2
  echo "publishing to a different namespace. Check the agent's own log on the" >&2
  echo "host, and confirm the publisher user's PutMetricData grant names" >&2
  echo "${NAMESPACE}; a grant and a config that disagree fail exactly this way." >&2
elif (( PASSED > 0 && FAILED > 0 )); then
  echo "Some combinations are missing:${FAILED_NAMES}" >&2
  echo "The agent is publishing, so this is a dimension mismatch rather than a" >&2
  echo "dead agent. List what the host actually emits and compare it with the" >&2
  echo "alarm dimensions in terraform/${TARGET}/cloudwatch.tf:" >&2
  echo "  aws cloudwatch list-metrics --namespace ${NAMESPACE} --region ${REGION}" >&2
  echo "A root filesystem that is not xfs is the common cause; the alarm" >&2
  echo "dimension and the expectation in this script both move to match it." >&2
fi

echo >&2
echo "Do not arm the alarms until this passes." >&2
(( FAILED == 0 )) || cr_error "no recent datapoints in ${NAMESPACE} for:${FAILED_NAMES}"
cr_finish
