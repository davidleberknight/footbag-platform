#!/usr/bin/env bash
# check-env-health.sh -- read whether an environment is fit for a heavy step:
# its host's CPU burst allowance, and its alarms in ALARM.
#
# WHY THIS EXISTS.
#
# A Lightsail instance is burstable. Once its burst allowance is spent it runs
# at its baseline CPU, and a heavy step started there (a bootstrap, a restore,
# a deploy) crawls, times out and fails, spending more credit as it goes. A
# fresh instance starts with almost none. Separately, an alarm that fires during
# a long run is only email, and a critical one sent while the operator watches a
# terminal reads as noise unless a script stops on it. This read answers both
# from the operator's workstation, through CloudWatch and Lightsail, so it works
# while the host or the site is down, which is when it matters.
#
# WHAT IT DOES, in order:
#
#   1. Reads the instance Terraform names for the target, and its latest
#      BurstCapacityPercentage from Lightsail. Below the minimum (50 unless
#      --min-burst says otherwise) is an error naming the reading. --alarms-only
#      skips this read. With --incident a burst it cannot read is an error and
#      the other reads still run, since a stopped host publishes none.
#   2. Lists the target's CloudWatch alarms in ALARM (names starting
#      footbag-<target>-, in us-east-1). One whose actions include the critical
#      topic is an error; any other is a warning. --wait-minutes waits up to that
#      long for the critical ones to return to OK first, so the read after a
#      deploy can let the deploy's own expected alarms clear.
#   3. With --incident, the reads an incident starts from, every one made from
#      here so they answer while the host cannot be reached: the instance's
#      state and its two Lightsail status checks; whether SES may send for the
#      account, and whether its suppression list covers both bounces and
#      complaints; the state of the environment's two KMS keys; on production,
#      the site certificate's status, renewal and expiry; the age of the newest
#      database snapshot in the snapshot bucket and in its recovery copy; and
#      the CloudFront 5xx rate over the last fifteen minutes; and the address
#      of the AWS Health Dashboard, since on Basic support no API reads the
#      events AWS declares. A read that fails
#      is an error carrying the tool's own message, and the rest still run, so
#      one refused read never hides the others.
#
# It changes nothing. Exit 0 when every read passes (warnings listed), 1
# otherwise, 2 on a usage error, and 4 with --burst-only when the burst
# capacity was read and is too low.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - A burst reading or an alarm listing it cannot get: an unread health is
#     not a healthy one. With --incident an unread burst or alarm listing fails
#     the run at the end rather than stopping it.
#
# Usage:
#
#   bash scripts/check-env-health.sh --target staging
#   bash scripts/check-env-health.sh --target staging --alarms-only --wait-minutes 10
#   bash scripts/check-env-health.sh --target staging --allow-site-down --fresh-instance
#   bash scripts/check-env-health.sh --target production --min-burst 30
#   bash scripts/check-env-health.sh --target production --incident
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --min-burst <0-100>            the lowest burst capacity accepted (50).
#   --alarms-only                  skip the burst read.
#   --burst-only                   read the burst capacity and no alarms: the
#                                  read before a deploy, which may be there to
#                                  fix whatever an alarm reports. Exits 4, not
#                                  1, when it was read and is too low.
#   --report-burst                 with --alarms-only, print the burst capacity
#                                  without judging it: the read after a heavy
#                                  step, which measures what the step spent.
#   --allow-site-down              count the alarms a down site raises (the
#                                  distribution's 5xx and latency, the container
#                                  alarms) as warnings: the read before a rebuild
#                                  or restore, which exists to end them. The
#                                  host's CPU, memory and disk alarms and the
#                                  backup alarms still stop it.
#   --fresh-instance               also count footbag-<target>-db-backup-stale
#                                  and footbag-<target>-db-backup-failing as
#                                  warnings: the read before the bootstrap of a
#                                  fresh instance. Such an instance holds no
#                                  database yet, so its backups cannot run and
#                                  those alarms stay in ALARM until the step
#                                  restores the database they read. Every other
#                                  critical alarm still stops it.
#   --wait-minutes <n>             wait up to n minutes for critical alarms to
#                                  return to OK before judging them (0).
#   --incident                     also make the incident reads in step 3.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# CHECK_ENV_HEALTH_AWS_BIN and CHECK_ENV_HEALTH_TERRAFORM_BIN replace the two
# tools; CHECK_ENV_HEALTH_POLL_SECS sets the wait between alarm reads (30);
# CHECK_ENV_HEALTH_NOW fixes the clock the incident reads judge ages by.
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
# tf_instance_name.
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"

REGION="us-east-1"
TARGET=""
MIN_BURST=50
ALARMS_ONLY=0
BURST_ONLY=0
REPORT_BURST=0
ALLOW_SITE_DOWN=0
FRESH_INSTANCE=0
WAIT_MINUTES=0
INCIDENT=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --min-burst) MIN_BURST="${2:-}"; shift 2 || { cr_error "--min-burst requires an argument"; exit 2; } ;;
    --alarms-only) ALARMS_ONLY=1; shift ;;
    --burst-only) BURST_ONLY=1; shift ;;
    --report-burst) REPORT_BURST=1; shift ;;
    --allow-site-down) ALLOW_SITE_DOWN=1; shift ;;
    --fresh-instance) FRESH_INSTANCE=1; shift ;;
    --incident) INCIDENT=1; shift ;;
    --wait-minutes) WAIT_MINUTES="${2:-}"; shift 2 || { cr_error "--wait-minutes requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if (( BURST_ONLY && (ALARMS_ONLY || INCIDENT) )); then
  cr_error "--burst-only reads no alarms, so it does not go with --alarms-only or --incident"
  exit 2
fi
if (( REPORT_BURST && ! ALARMS_ONLY )); then
  cr_error "--report-burst goes with --alarms-only; without it the burst capacity is read and judged already"
  exit 2
fi
[[ "$MIN_BURST" =~ ^[0-9]+$ ]] && (( MIN_BURST <= 100 )) \
  || { cr_error "--min-burst must be a whole number from 0 to 100, not '${MIN_BURST}'"; exit 2; }
[[ "$WAIT_MINUTES" =~ ^[0-9]+$ ]] \
  || { cr_error "--wait-minutes must be a whole number, not '${WAIT_MINUTES}'"; exit 2; }

AWS_BIN="${CHECK_ENV_HEALTH_AWS_BIN:-aws}"
TF_OUTPUT_BIN="${CHECK_ENV_HEALTH_TERRAFORM_BIN:-terraform}"
POLL_SECS="${CHECK_ENV_HEALTH_POLL_SECS:-30}"
for seam in CHECK_ENV_HEALTH_AWS_BIN CHECK_ENV_HEALTH_TERRAFORM_BIN CHECK_ENV_HEALTH_POLL_SECS CHECK_ENV_HEALTH_NOW; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ ]] || { cr_error "the poll interval must be a whole number of seconds, not '${POLL_SECS}'"; exit 2; }

aws_profile_ensure || cr_die "no AWS identity is available for the reads"

ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
aws_said() { tail -n 1 "$ERR_FILE"; }

# ── 1. Burst capacity ────────────────────────────────────────────────────────
# read_burst: sets INSTANCE and BURST_READ, the latest reading, or sets
# BURST_WHY and returns 1.
BURST_READ="" BURST_WHY=""
read_burst() {
  local start end points latest
  tf_instance_name "$TARGET" || { BURST_WHY="could not read the ${TARGET} instance name from Terraform"; return 1; }
  INSTANCE="$TF_INSTANCE_NAME"
  end="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  start="$(date -u -d '-30 minutes' +%Y-%m-%dT%H:%M:%SZ)"
  # Text output, one line per datapoint: timestamp then average. The latest
  # timestamp is the reading; ISO times sort as text.
  points="$("$AWS_BIN" lightsail get-instance-metric-data --region "$REGION" \
      --instance-name "$INSTANCE" --metric-name BurstCapacityPercentage \
      --period 300 --unit Percent --statistics Average \
      --start-time "$start" --end-time "$end" \
      --query 'metricData[].[timestamp,average]' --output text </dev/null 2>"$ERR_FILE")" \
    || { BURST_WHY="could not read the burst capacity of ${INSTANCE}: $(aws_said)"; return 1; }
  latest="$(sort <<<"$points" | awk 'NF == 2 { last = $2 } END { print last }')"
  [[ "$latest" =~ ^[0-9]+(\.[0-9]+)?$ ]] \
    || { BURST_WHY="${INSTANCE} reported no burst capacity in the last 30 minutes, so its headroom is unknown"; return 1; }
  BURST_READ="$(awk -v v="$latest" 'BEGIN { s = sprintf("%.1f", v); sub(/\.0$/, "", s); print s }')"
}
if (( REPORT_BURST )); then
  if read_burst; then
    echo "== ${INSTANCE} burst capacity: ${BURST_READ}%"
    cr_proved "${INSTANCE} burst capacity ${BURST_READ}%, read and not judged"
  else
    cr_unproved "the burst capacity: ${BURST_WHY}"
  fi
fi
if (( ! ALARMS_ONLY )); then
  # A down or stopped host publishes no burst reading, and the incident reads
  # exist for a down host, so in an incident an unread burst is an error and
  # the reads go on; before a heavy step it refuses.
  if ! read_burst; then
    (( INCIDENT )) || cr_die "$BURST_WHY"
    cr_error "$BURST_WHY"
  elif latest="$BURST_READ"; awk -v v="$latest" -v m="$MIN_BURST" 'BEGIN { exit !(v + 0 < m + 0) }'; then
    cr_error "${INSTANCE} has ${latest}% of its CPU burst capacity, below the ${MIN_BURST}% a heavy step needs: it would run at baseline CPU. Let the host idle (take the stack down or cold-restart it if it is busy) and read again."
    (( BURST_ONLY )) && exit 4
  else
    echo "== ${INSTANCE} burst capacity: ${latest}% (at least ${MIN_BURST}% needed)"
    cr_proved "${INSTANCE} burst capacity ${latest}%, at least ${MIN_BURST}%"
  fi
fi

(( BURST_ONLY )) && cr_finish

# ── 2. Alarms in ALARM ───────────────────────────────────────────────────────
CRITICAL_TOPIC=":footbag-${TARGET}-alarms-critical"
CRITICAL=(); OTHERS=()
# The alarms a site that is down raises: what a rebuild or restore exists to
# end. The host's own CPU, memory and disk and the backups are never among them.
site_down_alarm() {
  local p="footbag-${TARGET}-"
  case "$1" in
    "${p}cloudfront-5xx"|"${p}site-unavailable"|"${p}origin-latency"|"${p}origin-spike"|\
    "${p}container-monitor-heartbeat"|"${p}container-unhealthy-"*|"${p}container-crash-"*) return 0 ;;
  esac
  return 1
}
# The alarms a fresh instance raises because it holds no database to back up:
# what its bootstrap ends by restoring one. Matched by exact name, so any other
# backup alarm (a failing promotion) still counts as it is.
fresh_instance_alarm() {
  local p="footbag-${TARGET}-"
  case "$1" in
    "${p}db-backup-stale"|"${p}db-backup-failing") return 0 ;;
  esac
  return 1
}
read_alarms() {
  local listing name actions
  CRITICAL=(); OTHERS=()
  listing="$("$AWS_BIN" cloudwatch describe-alarms --region "$REGION" --state-value ALARM \
      --alarm-name-prefix "footbag-${TARGET}-" \
      --query 'MetricAlarms[].[AlarmName,join(`,`,AlarmActions)]' --output text </dev/null 2>"$ERR_FILE")" \
    || return 1
  while IFS=$'\t' read -r name actions; do
    [[ -n "$name" ]] || continue
    if (( ALLOW_SITE_DOWN )) && site_down_alarm "$name"; then OTHERS+=("$name"); continue; fi
    if (( FRESH_INSTANCE )) && fresh_instance_alarm "$name"; then OTHERS+=("$name"); continue; fi
    if [[ ",${actions}," == *"${CRITICAL_TOPIC},"* ]]; then CRITICAL+=("$name"); else OTHERS+=("$name"); fi
  done <<<"$listing"
}

# In an incident an alarm listing it cannot get is an error and the incident
# reads still run, so one refused read never hides the others.
ALARMS_READ=1
if ! read_alarms; then
  (( INCIDENT )) || cr_die "could not list the ${TARGET} alarms in ALARM: $(aws_said)"
  cr_error "could not list the ${TARGET} alarms in ALARM: $(aws_said)"
  ALARMS_READ=0
fi
deadline=$(( $(date -u +%s) + WAIT_MINUTES * 60 ))
while (( ALARMS_READ && ${#CRITICAL[@]} > 0 )) && (( $(date -u +%s) < deadline )); do
  echo "  waiting for ${CRITICAL[*]} to return to OK (until $(date -u -d "@${deadline}" +%H:%M:%SZ))"
  sleep "$POLL_SECS"
  if ! read_alarms; then
    (( INCIDENT )) || cr_die "could not list the ${TARGET} alarms in ALARM: $(aws_said)"
    cr_error "could not list the ${TARGET} alarms in ALARM: $(aws_said)"
    ALARMS_READ=0
  fi
done
for name in "${OTHERS[@]+"${OTHERS[@]}"}"; do
  cr_warn "warning alarm ${name} is in ALARM"
done
for name in "${CRITICAL[@]+"${CRITICAL[@]}"}"; do
  cr_error "critical alarm ${name} is in ALARM: find what it watches before going on"
done
(( ALARMS_READ && ${#CRITICAL[@]} == 0 )) && cr_proved "no critical ${TARGET} alarm is in ALARM"

# ── 3. Incident reads ────────────────────────────────────────────────────────
# Every read here is a fact AWS holds, so it answers while the host is down or
# unreachable, which is when an incident needs it. Each failure is recorded and
# the next read still runs.
TF_DIR="${REPO_ROOT}/terraform/${TARGET}"
NOW_EPOCH="$(date -u -d "${CHECK_ENV_HEALTH_NOW:-now}" +%s)"

# tf_value <output>: sets TF_VAL to the output's value, or records why it could
# not and returns 1. It sets a variable rather than printing, because a
# failure it records inside $(...) would end with that subshell.
tf_value() {
  TF_VAL=""
  if ! tf_output_read "$TF_DIR" "$1"; then
    cr_error "could not read terraform/${TARGET} output $1: $(tail -n 1 <<<"$TF_OUTPUT_ERROR")"
    return 1
  fi
  [[ -n "$TF_OUTPUT_VALUE" ]] || { cr_error "terraform/${TARGET} output $1 is empty"; return 1; }
  TF_VAL="$TF_OUTPUT_VALUE"
}

# Minutes since an ISO time or an epoch second, as the CLI may print either.
minutes_since() {
  local t="$1" e
  if [[ "$t" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then e="${t%%.*}"; else e="$(date -u -d "$t" +%s)" || return 1; fi
  echo $(( (NOW_EPOCH - e) / 60 ))
}

# status_check <instance> <metric>: prints ok or impaired from the latest
# minute's reading, none when there is no reading, or unread:<reason>.
status_check() {
  local points latest
  if ! points="$("$AWS_BIN" lightsail get-instance-metric-data --region "$REGION" \
      --instance-name "$1" --metric-name "$2" --period 60 --unit Count --statistics Maximum \
      --start-time "$(date -u -d "@$(( NOW_EPOCH - 600 ))" +%Y-%m-%dT%H:%M:%SZ)" \
      --end-time "$(date -u -d "@${NOW_EPOCH}" +%Y-%m-%dT%H:%M:%SZ)" \
      --query 'metricData[].[timestamp,maximum]' --output text </dev/null 2>"$ERR_FILE")"; then
    echo "unread:$(aws_said)"
    return 0
  fi
  latest="$(sort <<<"$points" | awk 'NF == 2 { last = $2 } END { print last }')"
  case "$latest" in
    "") echo none ;;
    0|0.0) echo ok ;;
    *) echo impaired ;;
  esac
}

incident_instance() {
  local name state inst sys
  if [[ -z "${INSTANCE:-}" ]]; then
    tf_instance_name "$TARGET" || { cr_error "could not read the ${TARGET} instance name from Terraform"; return 0; }
    INSTANCE="$TF_INSTANCE_NAME"
  fi
  name="$INSTANCE"
  if ! state="$("$AWS_BIN" lightsail get-instance --region "$REGION" --instance-name "$name" \
      --query 'instance.state.name' --output text </dev/null 2>"$ERR_FILE")"; then
    cr_error "could not read the state of ${name}: $(aws_said)"
    return 0
  fi
  [[ "$state" == "running" ]] || { cr_error "${name} is ${state:-in no state AWS reports}, not running"; return 0; }
  # Each status check is a metric Lightsail publishes every minute, 0 passed
  # and 1 failed, read here over the last ten minutes; the metric read works on
  # every CLI version, where the instance read's health option does not.
  inst="$(status_check "$name" StatusCheckFailed_Instance)"
  sys="$(status_check "$name" StatusCheckFailed_System)"
  echo "== ${name}: state ${state}, instance check ${inst}, system check ${sys}"
  if [[ "$sys" == unread:* || "$inst" == unread:* ]]; then
    [[ "$sys" == unread:* ]] && cr_error "could not read ${name}'s system status check: ${sys#unread:}"
    [[ "$inst" == unread:* ]] && cr_error "could not read ${name}'s instance status check: ${inst#unread:}"
    return 0
  fi
  if [[ "$sys" == none || "$inst" == none ]]; then
    cr_warn "${name} reported no status check in the last ten minutes, so whether it is answering is unknown"
    return 0
  fi
  if [[ "$sys" != "ok" ]]; then
    cr_error "${name}'s system status check reads '${sys:-none}', not ok: the fault is AWS's hardware or network under the instance; a stop and start moves it to healthy hardware"
  fi
  if [[ "$inst" != "ok" ]]; then
    cr_error "${name}'s instance status check reads '${inst:-none}', not ok: the instance itself is not answering (its kernel, memory or disk); scripts/restart-host.sh cannot reach it, so reboot it from Lightsail"
  fi
  [[ "$sys" == "ok" && "$inst" == "ok" ]] && cr_proved "${name} is running with both status checks ok"
  return 0
}

incident_ses() {
  local row enabled enforcement suppressed reason covered=1
  # The reasons are joined into one column; an answer without them reads as none.
  if ! row="$("$AWS_BIN" sesv2 get-account --region "$REGION" \
      --query '[SendingEnabled,EnforcementStatus,join(`,`,SuppressionAttributes.SuppressedReasons||`[]`)]' \
      --output text </dev/null 2>"$ERR_FILE")"; then
    cr_error "could not read the SES account: $(aws_said)"
    return 0
  fi
  read -r enabled enforcement suppressed <<<"$row"
  echo "== SES account: sending ${enabled:-unknown}, enforcement ${enforcement:-unknown}, suppression list for ${suppressed:-nothing}"
  case "$enforcement" in
    HEALTHY) ;;
    PROBATION) cr_warn "SES has the account on PROBATION: read the reputation dashboard for the bounce and complaint rates before sending anything more" ;;
    *) cr_error "SES enforcement reads '${enforcement:-none}': AWS has paused or is about to pause sending for the account; it is lifted by replying, in Support Center, to the case AWS opened, with the root cause and the changes already made" ;;
  esac
  # SendingEnabled is the account owner's own switch: an AWS pause leaves it
  # unchanged and shows in the enforcement status above.
  [[ "$enabled" == "True" ]] || cr_error "SES sending is switched off for the account by its owner (SendingEnabled reads '${enabled:-none}')"
  [[ "$enabled" == "True" && "$enforcement" == "HEALTHY" ]] && cr_proved "SES may send for the account, enforcement HEALTHY"
  # SES drops a send to an address that hard-bounced or complained, uncounted
  # toward the account's rates, only while the list covers that reason.
  for reason in BOUNCE COMPLAINT; do
    if [[ ",${suppressed}," != *",${reason},"* ]]; then
      cr_error "the SES account suppression list does not cover ${reason}, so mail to such an address is sent again and counts against the sending reputation; bash scripts/terraform-apply-all.sh --target production sets both reasons"
      covered=0
    fi
  done
  (( covered )) && cr_proved "the SES account suppression list covers BOUNCE and COMPLAINT"
  return 0
}

incident_kms() {
  local output arn state
  for output in kms_key_arn jwt_signing_key_arn; do
    tf_value "$output" || continue
    arn="$TF_VAL"
    if ! state="$("$AWS_BIN" kms describe-key --region "$REGION" --key-id "$arn" \
        --query KeyMetadata.KeyState --output text </dev/null 2>"$ERR_FILE")"; then
      cr_error "could not read the key ${output} names: $(aws_said)"
      continue
    fi
    echo "== KMS key ${output}: ${state}"
    if [[ "$state" == "Enabled" ]]; then
      cr_proved "the KMS key ${output} is Enabled"
    else
      cr_error "the KMS key ${output} is ${state}, not Enabled: nothing it protects can be read or signed until it is"
    fi
  done
  return 0
}

incident_certificate() {
  local arn row status renewal not_after left
  # Staging's certificate is not a Terraform output, so it is read on
  # production only, the environment whose expiry takes the public site down.
  [[ "$TARGET" == "production" ]] || return 0
  tf_value acm_certificate_arn || return 0
  arn="$TF_VAL"
  if ! row="$("$AWS_BIN" acm describe-certificate --region us-east-1 --certificate-arn "$arn" \
      --query 'Certificate.[Status,RenewalSummary.RenewalStatus,NotAfter]' --output text </dev/null 2>"$ERR_FILE")"; then
    cr_error "could not read the site certificate: $(aws_said)"
    return 0
  fi
  read -r status renewal not_after <<<"$row"
  echo "== site certificate: ${status:-unknown}, renewal ${renewal:-none}, expires ${not_after:-unknown}"
  [[ "$status" == "ISSUED" ]] || { cr_error "the site certificate is ${status:-in no status}, not ISSUED"; return 0; }
  case "$renewal" in
    FAILED) cr_error "the site certificate's renewal FAILED: ACM names the reason in RenewalSummary; the usual cause is a validation record gone from DNS" ;;
    PENDING_VALIDATION) cr_warn "the site certificate's renewal is waiting on DNS validation" ;;
  esac
  if left="$(minutes_since "$not_after")"; then
    left=$(( -left / 1440 ))
    if (( left < 14 )); then
      cr_error "the site certificate expires in ${left} days"
    else
      cr_proved "the site certificate is ISSUED and has ${left} days left"
    fi
  else
    cr_error "the site certificate's expiry '${not_after}' could not be read as a time"
  fi
  return 0
}

# The newest routine snapshot in a bucket, under today's and yesterday's day
# prefixes, so a read just after midnight still finds the last one.
incident_snapshot_age() {
  local label="$1" bucket="$2" limit="$3" day newest="" listing age
  for day in "$(date -u -d "@${NOW_EPOCH}" +%Y/%m/%d)" "$(date -u -d "@$(( NOW_EPOCH - 86400 ))" +%Y/%m/%d)"; do
    if ! listing="$("$AWS_BIN" s3api list-objects-v2 --bucket "$bucket" --prefix "routine/${day}/" \
        --query 'Contents[].LastModified' --output text </dev/null 2>"$ERR_FILE")"; then
      cr_error "could not list the ${label} s3://${bucket}/routine/${day}/: $(aws_said)"
      return 0
    fi
    listing="$(tr '\t' '\n' <<<"$listing" | grep -v '^None$' | sort | tail -n 1 || [[ $? == 1 ]])"
    [[ -n "$listing" && "$listing" > "$newest" ]] && newest="$listing"
  done
  if [[ -z "$newest" ]]; then
    cr_error "no routine snapshot in the ${label} since yesterday (s3://${bucket}/routine/)"
    return 0
  fi
  age="$(minutes_since "$newest")" || { cr_error "the ${label}'s newest time '${newest}' is not a time"; return 0; }
  echo "== newest snapshot in the ${label}: ${newest} (${age} minutes old)"
  if (( age > limit )); then
    cr_error "the newest snapshot in the ${label} is ${age} minutes old, more than ${limit}"
  else
    cr_proved "the ${label} holds a snapshot ${age} minutes old, within ${limit}"
  fi
  return 0
}

incident_cloudfront() {
  local id points latest
  tf_value cloudfront_distribution_id || return 0
  id="$TF_VAL"
  # The alarm's own measure: the Average 5xx rate per minute, above 5% is bad.
  if ! points="$("$AWS_BIN" cloudwatch get-metric-statistics --region us-east-1 --namespace AWS/CloudFront \
      --metric-name 5xxErrorRate --dimensions "Name=DistributionId,Value=${id}" Name=Region,Value=Global \
      --start-time "$(date -u -d "@$(( NOW_EPOCH - 900 ))" +%Y-%m-%dT%H:%M:%SZ)" \
      --end-time "$(date -u -d "@${NOW_EPOCH}" +%Y-%m-%dT%H:%M:%SZ)" \
      --period 60 --statistics Average --unit Percent \
      --query 'Datapoints[].[Timestamp,Average]' --output text </dev/null 2>"$ERR_FILE")"; then
    cr_error "could not read the CloudFront 5xx rate: $(aws_said)"
    return 0
  fi
  latest="$(sort <<<"$points" | awk 'NF == 2 { last = $2 } END { print last }')"
  if [[ ! "$latest" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    # No requests in the window gives no datapoint: no data, not no errors.
    cr_warn "CloudFront reported no 5xx rate in the last fifteen minutes, so the edge's view of the site is unknown"
    return 0
  fi
  echo "== CloudFront 5xx rate, latest minute: ${latest}%"
  if awk -v v="$latest" 'BEGIN { exit !(v + 0 > 5) }'; then
    cr_error "CloudFront is answering ${latest}% of requests with a 5xx, above the 5% the alarm fires at"
  else
    cr_proved "CloudFront 5xx rate ${latest}%, at most 5%"
  fi
  return 0
}

if (( INCIDENT )); then
  # Events AWS itself declares are not readable here: the Health API needs a
  # Business or Enterprise support plan, so the dashboard is named instead.
  echo "== AWS-side events: https://health.aws.amazon.com/health/home (the account's own event log)"
  incident_instance
  incident_ses
  incident_kms
  incident_certificate
  # The backup alarm fires at fifteen minutes; the recovery copy is allowed the
  # replication's own fifteen on top.
  tf_value snapshots_bucket_name && incident_snapshot_age "snapshot bucket" "$TF_VAL" 15
  tf_value routine_dr_bucket_name && incident_snapshot_age "recovery copy" "$TF_VAL" 30
  incident_cloudfront
fi
cr_finish
