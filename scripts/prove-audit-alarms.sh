#!/usr/bin/env bash
# prove-audit-alarms.sh
#
# Proves that the audit trail is watched, not merely kept: each new audit alarm
# fires on a deliberate, harmless trigger and clears again, a GuardDuty sample
# finding and an Access Analyzer finding in each region reach the alarm email,
# the console sign-in-without-MFA pattern matches a real sign-in event, the
# backup-protection pattern matches an object-lock change, and the
# host-snapshot pattern matches each Lightsail call it watches. Run once by a
# footbag-operator holder after the production tree carrying the audit alarms
# and both environments' finding rules are applied and GuardDuty is on.
#
# WHY THIS EXISTS.
#
# An alarm that has never fired is an alarm nobody knows works: a filter pattern
# that matches nothing reads exactly like a quiet account. Each trigger here was
# a hand-typed command on the card that asked for it, with the operator judging
# the console afterwards. Here every trigger is made, judged by the alarm's own
# history, and cleaned up by the run itself.
#
# WHAT IT DOES, in order, all as the directly authenticated footbag-operator:
#   1  read-only: the MFA pattern tested against a captured sign-in event, the
#      backup-protection pattern against an object-lock change on the media
#      backup bucket, and the host-snapshot pattern against each of the four
#      Lightsail calls it watches, each with `logs test-metric-filter`; no
#      sign-in is made, no lock is touched and no snapshot is removed
#   2  re-sets the trail log group's retention to the 90 days it already holds,
#      which changes nothing and fires footbag-production-audit-trail-tampered
#   3  creates and deletes a throwaway IAM policy named footbag-staging-probe-*,
#      which fires footbag-production-iam-write
#   4  creates and deletes a throwaway alarm named footbag-staging-probe-*, which
#      fires footbag-production-alerting-disabled
#   5  creates a throwaway KMS key aliased alias/footbag-staging-probe-*,
#      disables it and schedules its deletion at the 7-day minimum, which fires
#      footbag-production-kms-key-disabled
#   6  creates a throwaway SQS queue named footbag-staging-probe-* whose policy
#      admits any principal, in us-east-1 and again in us-west-2, waits for
#      each region's Access Analyzer to report its queue, then deletes both
#   7  asks GuardDuty for one high-severity sample finding, in us-east-1 and
#      again in us-west-2
#   8  re-sets versioning on footbag-production-media-dr to the Enabled it
#      already reads, which changes nothing and fires
#      footbag-production-backup-protection-changed, then re-sets that
#      bucket's public access block to the four blocks it already reads,
#      which changes nothing and fires footbag-production-backup-access-changed
#   9  waits for each of the six alarms to reach ALARM and then OK, in that
#      order, in its own history after the triggers began, then reads from
#      AWS, for both environments, that each finding rule (GuardDuty and Access Analyzer in
#      each of us-east-1 and us-west-2) handed its topic at least one
#      finding with no failed invocation, that each alarm topic (-alarms, and
#      -alarms-usw2 in us-west-2) counted no failed notification, and that
#      each topic's email subscription is confirmed
#
# WHAT IT REFUSES TO DO.
#
#   - Run as anything but the directly authenticated footbag-operator.
#   - Touch anything not named footbag-staging-probe-*, except the trail log
#     group's retention, which it sets to the value it already reads there and
#     refuses to touch if that value is not 90, and the media backup bucket's
#     versioning, which it sets to the Enabled it already reads and refuses to
#     touch if it reads anything else, and that bucket's public access block,
#     which it sets to the four blocks it already reads and refuses to touch
#     unless all four read on.
#   - Trigger anything while one of the six alarms does not read OK, as after an
#     apply or an earlier run: an alarm already firing cannot show that its
#     trigger raised it. Wait until all six read OK, then run again.
#   - Leave a probe behind. Every probe it created is removed on every exit
#     path, including an interrupt: the policy and alarm deleted, the queues
#     deleted, the key's alias deleted, the key disabled and scheduled for
#     deletion; an alias it could not delete is an error naming it, with the
#     tool's message. A KMS key cannot be
#     deleted sooner than seven days, so it is left pending deletion, disabled,
#     and the closing report names it; that is read from the key's own state,
#     and a key that does not read pending deletion is an error naming it for
#     removal by hand.
#   - Run without a typed APPLY, since steps 2 to 8 change AWS.
#
# The alarms and the queues are account-wide, so the run proves both
# environments' finding routes at once: the GuardDuty and Access Analyzer
# findings reach every environment's alarm topic that carries the rules. Each
# detector and analyzer sees only its own region and publishes only to that
# region's event bus, so the us-west-2 sample finding and queue are what prove
# the backup region's routes.
#
# Usage:
#   bash scripts/prove-audit-alarms.sh --dry-run
#   bash scripts/prove-audit-alarms.sh
#
# Flags:
#   --dry-run   State what a real run would do; read and change nothing.
#   --yes       Accepted only with --dry-run, which asks nothing. A real run
#               changes production's account, so it refuses --yes and asks
#               for the typed APPLY at the terminal every time.
#
# Test seams (CI only; operators never set these), announced on stderr when
# set: PROVE_AUDIT_ALARMS_AWS_BIN replaces the aws CLI;
# PROVE_AUDIT_ALARMS_POLL_SECONDS and PROVE_AUDIT_ALARMS_WAIT_MINUTES replace
# the polling interval and the per-alarm wait.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"

DRY_RUN=0
ASSUME_YES=""
FOOTBAG_OPERATOR_USER="footbag-operator"
TRAIL_LOG_GROUP="/footbag/production/cloudtrail"
EXPECTED_RETENTION=90
BACKUP_REGION="us-west-2"
BACKUP_BUCKET="footbag-production-media-dr"
AUDIT_ALARMS=(
  "footbag-production-audit-trail-tampered"
  "footbag-production-iam-write"
  "footbag-production-alerting-disabled"
  "footbag-production-kms-key-disabled"
  "footbag-production-backup-protection-changed"
  "footbag-production-backup-access-changed"
)
# The public access block the run re-sets, in the order the read below lists it.
BACKUP_BLOCKS="True True True True"
MFA_FILTER="footbag-production-console-login-without-mfa"
LOCK_FILTER="footbag-production-backup-protection-changed"
HOST_SNAPSHOT_FILTER="footbag-production-host-snapshot-removed"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes)     ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage 2 ;;
  esac
done

# Every real run changes production's account, so --yes, which would answer the
# typed APPLY in advance, is refused; a dry run reads and changes nothing.
if [[ "$ASSUME_YES" == "yes" ]] && (( ! DRY_RUN )); then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi

if (( DRY_RUN )); then
  cat <<'PLAN'
Dry run. A real run would, as footbag-operator, after a typed APPLY:

  1  test the sign-in-without-MFA pattern against a captured event, the
     backup-protection pattern against an object-lock change, and the
     host-snapshot pattern against each Lightsail call it watches (read-only)
  2  re-set the trail log group's retention to its current 90 days
  3  create and delete a throwaway IAM policy footbag-staging-probe-*
  4  create and delete a throwaway alarm footbag-staging-probe-*
  5  create a throwaway KMS key, disable it, schedule its deletion (7 days)
  6  create a public throwaway SQS queue in us-east-1 and in us-west-2, wait
     for each region's Access Analyzer, delete both
  7  ask GuardDuty for one high-severity sample finding, in us-east-1 and in
     us-west-2
  8  re-set footbag-production-media-dr's versioning to its current Enabled
     and its public access block to its current four blocks
  9  wait for the six audit alarms to reach ALARM and then OK, and read from
     AWS that each environment's finding rules delivered their findings to
     its alarm topics, the us-west-2 ones by way of the us-west-2 alarm topics,
     and that those topics delivered them to confirmed mailboxes

Nothing was read, changed or created.
PLAN
  exit 0
fi

AWS_BIN="${PROVE_AUDIT_ALARMS_AWS_BIN:-aws}"
POLL_SECONDS="${PROVE_AUDIT_ALARMS_POLL_SECONDS:-60}"
WAIT_MINUTES="${PROVE_AUDIT_ALARMS_WAIT_MINUTES:-30}"
for seam in PROVE_AUDIT_ALARMS_AWS_BIN PROVE_AUDIT_ALARMS_POLL_SECONDS PROVE_AUDIT_ALARMS_WAIT_MINUTES; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam} is set; this run proves nothing about the account." >&2
done

# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
# shellcheck source=lib/aws-identity.sh
source "${REPO_ROOT}/scripts/lib/aws-identity.sh"
aws_profile_ensure || cr_die "could not settle the AWS identity this run acts as"
aws_identity_require_direct_user "$FOOTBAG_OPERATOR_USER" || cr_die "this run acts only as the directly authenticated ${FOOTBAG_OPERATOR_USER}"

AWS_ERR="$(mktemp)"
cr_cleanup rm -f "$AWS_ERR"
aws_q() { "$AWS_BIN" "$@" 2>"$AWS_ERR"; }
aws_err() { tr '\n' ' ' <"$AWS_ERR"; }
# The topics' delivery counts are read through the same AWS CLI.
ALARM_NOTICE_AWS_BIN="$AWS_BIN"
# shellcheck source=lib/alarm-notice.sh
source "${REPO_ROOT}/scripts/lib/alarm-notice.sh"

STAMP="$(date -u +%Y%m%d%H%M%S)"
PROBE="footbag-staging-probe-${STAMP}"

# ── Precondition: the retention the run will re-set ──────────────────────────
retention="$(aws_q logs describe-log-groups --log-group-name-prefix "$TRAIL_LOG_GROUP" \
  --query "logGroups[?logGroupName=='${TRAIL_LOG_GROUP}'].retentionInDays | [0]" --output text)" \
  || cr_die "could not read the trail log group's retention: $(aws_err)"
[[ "$retention" == "$EXPECTED_RETENTION" ]] \
  || cr_die "the trail log group's retention reads '${retention}', not ${EXPECTED_RETENTION}; refusing to re-set a value this run did not expect. Nothing was changed."

# ── Precondition: the versioning the run will re-set ─────────────────────────
versioning="$(aws_q s3api get-bucket-versioning --bucket "$BACKUP_BUCKET" --region "$BACKUP_REGION" \
  --query Status --output text)" \
  || cr_die "could not read ${BACKUP_BUCKET}'s versioning: $(aws_err)"
[[ "$versioning" == "Enabled" ]] \
  || cr_die "${BACKUP_BUCKET}'s versioning reads '${versioning}', not Enabled; refusing to re-set a value this run did not expect. Nothing was changed."

# ── Precondition: the public access block the run will re-set ────────────────
blocks="$(aws_q s3api get-public-access-block --bucket "$BACKUP_BUCKET" --region "$BACKUP_REGION" \
  --query 'PublicAccessBlockConfiguration.[BlockPublicAcls,IgnorePublicAcls,BlockPublicPolicy,RestrictPublicBuckets]' \
  --output text)" \
  || cr_die "could not read ${BACKUP_BUCKET}'s public access block: $(aws_err)"
blocks="$(tr -s '[:space:]' ' ' <<<"$blocks" | sed 's/ $//')"
[[ "$blocks" == "$BACKUP_BLOCKS" ]] \
  || cr_die "${BACKUP_BUCKET}'s public access block reads '${blocks}', not all four on; refusing to re-set a value this run did not expect. Nothing was changed."

for alarm in "${AUDIT_ALARMS[@]}"; do
  found="$(aws_q cloudwatch describe-alarms --alarm-names "$alarm" \
    --query 'length(MetricAlarms)' --output text)" || cr_die "could not read alarm ${alarm}: $(aws_err)"
  [[ "$found" == "1" ]] || cr_die "alarm ${alarm} does not exist; apply the production tree first. Nothing was changed."
done

# The two alarms that report the application key disabled and the alarm path
# changed must also notify the topic that key does not encrypt, or the change
# they report silences them.
for alarm in footbag-production-kms-key-disabled footbag-production-alerting-disabled; do
  actions="$(aws_q cloudwatch describe-alarms --alarm-names "$alarm" \
    --query 'MetricAlarms[0].AlarmActions' --output text)" || cr_die "could not read alarm ${alarm}'s actions: $(aws_err)"
  [[ "$(tr -s '[:space:]' '\n' <<<"$actions")" == *":footbag-production-alarms-keyless"* ]] \
    || cr_die "alarm ${alarm} does not also notify footbag-production-alarms-keyless, so a disabled application key silences it; apply the production tree first. Nothing was changed."
done

# ── Step 1: the MFA pattern, read-only ───────────────────────────────────────
echo "-- step 1: the sign-in-without-MFA pattern against a captured sign-in event --"
mfa_pattern="$(aws_q logs describe-metric-filters --log-group-name "$TRAIL_LOG_GROUP" \
  --filter-name-prefix "$MFA_FILTER" --query 'metricFilters[0].filterPattern' --output text)" \
  || cr_die "could not read the MFA metric filter: $(aws_err)"
# The shape CloudTrail records for a console sign-in by an IAM user without MFA.
mfa_event='{"eventVersion":"1.08","userIdentity":{"type":"IAMUser","userName":"probe"},"eventSource":"signin.amazonaws.com","eventName":"ConsoleLogin","responseElements":{"ConsoleLogin":"Success"},"additionalEventData":{"MFAUsed":"No"}}'
matches="$(aws_q logs test-metric-filter --filter-pattern "$mfa_pattern" \
  --log-event-messages "$mfa_event" --query 'length(matches)' --output text)" \
  || cr_die "could not test the MFA pattern: $(aws_err)"
if [[ "$matches" == "1" ]]; then
  cr_proved "the sign-in-without-MFA pattern matches a captured sign-in without MFA"
else
  cr_error "the sign-in-without-MFA pattern matched ${matches:-nothing} of one captured sign-in without MFA"
fi

# The object-lock change is the one backup-protection trigger the run cannot
# make harmlessly (re-setting a lock configuration is a real write to a locked
# bucket), so the alarm's own pattern is tested against the event CloudTrail
# records for it instead.
lock_pattern="$(aws_q logs describe-metric-filters --log-group-name "$TRAIL_LOG_GROUP" \
  --filter-name-prefix "$LOCK_FILTER" --query 'metricFilters[0].filterPattern' --output text)" \
  || cr_die "could not read the backup-protection metric filter: $(aws_err)"
lock_event="{\"eventVersion\":\"1.08\",\"userIdentity\":{\"type\":\"IAMUser\",\"userName\":\"probe\"},\"eventSource\":\"s3.amazonaws.com\",\"eventName\":\"PutBucketObjectLockConfiguration\",\"awsRegion\":\"${BACKUP_REGION}\",\"requestParameters\":{\"bucketName\":\"${BACKUP_BUCKET}\"}}"
matches="$(aws_q logs test-metric-filter --filter-pattern "$lock_pattern" \
  --log-event-messages "$lock_event" --query 'length(matches)' --output text)" \
  || cr_die "could not test the backup-protection pattern: $(aws_err)"
if [[ "$matches" == "1" ]]; then
  cr_proved "the backup-protection pattern matches an object-lock change on ${BACKUP_BUCKET}"
else
  cr_error "the backup-protection pattern matched ${matches:-nothing} of one captured object-lock change on ${BACKUP_BUCKET}"
fi

# Removing a host's snapshots is a real loss of a recovery path, so the
# host-snapshot alarm is never forced: its pattern is tested against the event
# CloudTrail records for each of its four calls instead.
host_snap_pattern="$(aws_q logs describe-metric-filters --log-group-name "$TRAIL_LOG_GROUP" \
  --filter-name-prefix "$HOST_SNAPSHOT_FILTER" --query 'metricFilters[0].filterPattern' --output text)" \
  || cr_die "could not read the host-snapshot metric filter: $(aws_err)"
for host_event_name in DisableAddOn DeleteAutoSnapshot DeleteInstanceSnapshot DeleteInstance; do
  host_event="{\"eventVersion\":\"1.08\",\"userIdentity\":{\"type\":\"IAMUser\",\"userName\":\"probe\"},\"eventSource\":\"lightsail.amazonaws.com\",\"eventName\":\"${host_event_name}\",\"awsRegion\":\"us-east-1\"}"
  matches="$(aws_q logs test-metric-filter --filter-pattern "$host_snap_pattern" \
    --log-event-messages "$host_event" --query 'length(matches)' --output text)" \
    || cr_die "could not test the host-snapshot pattern: $(aws_err)"
  if [[ "$matches" == "1" ]]; then
    cr_proved "the host-snapshot pattern matches a Lightsail ${host_event_name} call"
  else
    cr_error "the host-snapshot pattern matched ${matches:-nothing} of one Lightsail ${host_event_name} call"
  fi
done

if ! confirm_from_tty "Type 'APPLY' to create the footbag-staging-probe-* probes, re-set the trail log retention to ${EXPECTED_RETENTION} days, re-set ${BACKUP_BUCKET}'s versioning to Enabled and its public access block to all four on, and request a GuardDuty sample finding: " "APPLY"; then
  cr_die "aborted before any change. Nothing was changed."
fi

# ── Precondition: every alarm at rest ────────────────────────────────────────
# Read after the confirmation, which can wait at the terminal for any length of
# time, so the states are the ones the triggers meet. The outcomes are judged
# only from what happens after this.
for alarm in "${AUDIT_ALARMS[@]}"; do
  state="$(aws_q cloudwatch describe-alarms --alarm-names "$alarm" \
    --query 'MetricAlarms[0].StateValue' --output text)" || cr_die "could not read alarm ${alarm}'s state: $(aws_err). Nothing was changed."
  [[ "$state" == "OK" ]] \
    || cr_die "alarm ${alarm} reads '${state}', not OK, so this run could not show that its trigger raised it; wait until all six audit alarms read OK, then run again. Nothing was changed."
done
STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# ── Cleanup of every probe, registered before each is created ────────────────
POLICY_ARN=""
KEY_ID=""
# Set only once create-alias has succeeded, so cleanup never deletes an alias
# this run did not make.
KEY_ALIAS=""
QUEUE_URL=""
WEST_QUEUE_URL=""
cleanup_probes() {
  if [[ -n "$POLICY_ARN" ]]; then
    "$AWS_BIN" iam delete-policy --policy-arn "$POLICY_ARN" >/dev/null 2>&1 \
      || cr_warn "could not delete the probe IAM policy ${POLICY_ARN}; delete it by hand"
  fi
  "$AWS_BIN" cloudwatch delete-alarms --alarm-names "$PROBE" >/dev/null 2>&1 || true
  if [[ -n "$QUEUE_URL" ]]; then
    "$AWS_BIN" sqs delete-queue --queue-url "$QUEUE_URL" >/dev/null 2>&1 \
      || cr_warn "could not delete the probe queue ${QUEUE_URL}; delete it by hand"
  fi
  if [[ -n "$WEST_QUEUE_URL" ]]; then
    "$AWS_BIN" sqs delete-queue --queue-url "$WEST_QUEUE_URL" --region "$BACKUP_REGION" >/dev/null 2>&1 \
      || cr_warn "could not delete the probe queue ${WEST_QUEUE_URL}; delete it by hand"
  fi
  # An alias can be deleted whatever state its key is in, and outlives a key
  # pending deletion for the whole seven days unless it is deleted here.
  if [[ -n "$KEY_ALIAS" ]]; then
    aws_q kms delete-alias --alias-name "$KEY_ALIAS" >/dev/null \
      || cr_error "could not delete the probe key alias ${KEY_ALIAS}: $(aws_err); delete it by hand"
  fi
  if [[ -n "$KEY_ID" ]]; then
    # Judged by the key's own state, never by these calls' exits: on a run
    # that reached step 5's end the key is already pending deletion and both
    # calls are refused, so they are made only for a key not yet there.
    local state tried=""
    state="$(probe_key_state)"
    if [[ "$state" != "PendingDeletion" ]]; then
      aws_q kms disable-key --key-id "$KEY_ID" >/dev/null || tried+=" disable: $(aws_err);"
      aws_q kms schedule-key-deletion --key-id "$KEY_ID" --pending-window-in-days 7 >/dev/null \
        || tried+=" schedule deletion: $(aws_err);"
      state="$(probe_key_state)"
    fi
    if [[ "$state" == "PendingDeletion" ]]; then
      cr_warn "probe KMS key ${KEY_ID} is disabled and pending deletion; AWS removes it after 7 days"
    else
      cr_error "probe KMS key ${KEY_ID} reads '${state}', not pending deletion;${tried:- } disable it and schedule its deletion at 7 days by hand"
    fi
  fi
}
# The probe key's state, or the read's own error in its place.
probe_key_state() {
  aws_q kms describe-key --key-id "$KEY_ID" --query KeyMetadata.KeyState --output text \
    || echo "unreadable: $(aws_err)"
}
cr_cleanup cleanup_probes

# ── Step 2: the trail log group's retention, re-set to its own value ─────────
echo "-- step 2: re-set the trail log retention to ${EXPECTED_RETENTION} days --"
aws_q logs put-retention-policy --log-group-name "$TRAIL_LOG_GROUP" \
  --retention-in-days "$EXPECTED_RETENTION" || cr_die "could not re-set the trail log retention: $(aws_err)"

# ── Step 3: a throwaway IAM policy ───────────────────────────────────────────
echo "-- step 3: create and delete IAM policy ${PROBE} --"
POLICY_ARN="$(aws_q iam create-policy --policy-name "$PROBE" \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"s3:GetObject","Resource":"arn:aws:s3:::footbag-staging-probe-none/*"}]}' \
  --query Policy.Arn --output text)" || cr_die "could not create the probe IAM policy: $(aws_err)"
aws_q iam delete-policy --policy-arn "$POLICY_ARN" || cr_die "could not delete the probe IAM policy: $(aws_err)"
POLICY_ARN=""

# ── Step 4: a throwaway alarm ────────────────────────────────────────────────
echo "-- step 4: create and delete alarm ${PROBE} --"
aws_q cloudwatch put-metric-alarm --alarm-name "$PROBE" --namespace "Footbag/staging/Probe" \
  --metric-name Probe --statistic Sum --period 300 --evaluation-periods 1 --threshold 1 \
  --comparison-operator GreaterThanThreshold || cr_die "could not create the probe alarm: $(aws_err)"
aws_q cloudwatch delete-alarms --alarm-names "$PROBE" || cr_die "could not delete the probe alarm: $(aws_err)"

# ── Step 5: a throwaway KMS key ──────────────────────────────────────────────
echo "-- step 5: create, disable and schedule deletion of a probe KMS key --"
KEY_ID="$(aws_q kms create-key --description "$PROBE" --tags "TagKey=Name,TagValue=${PROBE}" \
  --query KeyMetadata.KeyId --output text)" || cr_die "could not create the probe KMS key: $(aws_err)"
aws_q kms create-alias --alias-name "alias/${PROBE}" --target-key-id "$KEY_ID" \
  || cr_die "could not alias the probe KMS key: $(aws_err)"
KEY_ALIAS="alias/${PROBE}"
aws_q kms disable-key --key-id "$KEY_ID" || cr_die "could not disable the probe KMS key: $(aws_err)"
aws_q kms schedule-key-deletion --key-id "$KEY_ID" --pending-window-in-days 7 >/dev/null \
  || cr_die "could not schedule the probe KMS key's deletion: $(aws_err)"

# ── Step 6: a public throwaway queue in each region, for Access Analyzer ────
# publicise_queue <queue url> [--region <region>]: gives the queue a policy
# that admits any principal, which is what the analyzer reports as external
# access, and sets QUEUE_ARN_READ to the queue's ARN. Run in this shell, never
# in a command substitution, so a refusal ends the run and its cleanup.
publicise_queue() {
  local url="$1" policy
  shift
  QUEUE_ARN_READ="$(aws_q sqs get-queue-attributes --queue-url "$url" "$@" --attribute-names QueueArn \
    --query Attributes.QueueArn --output text)" || cr_die "could not read the probe queue's ARN: $(aws_err)"
  policy="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":\"*\",\"Action\":\"sqs:SendMessage\",\"Resource\":\"${QUEUE_ARN_READ}\"}]}"
  aws_q sqs set-queue-attributes --queue-url "$url" "$@" \
    --attributes "$(jq -cn --arg p "$policy" '{Policy: $p}')" \
    || cr_die "could not make the probe queue public: $(aws_err)"
}
echo "-- step 6: create public queue ${PROBE} for Access Analyzer, in us-east-1 and ${BACKUP_REGION} --"
QUEUE_URL="$(aws_q sqs create-queue --queue-name "$PROBE" --query QueueUrl --output text)" \
  || cr_die "could not create the probe queue: $(aws_err)"
publicise_queue "$QUEUE_URL"
queue_arn="$QUEUE_ARN_READ"
WEST_QUEUE_URL="$(aws_q sqs create-queue --queue-name "$PROBE" --region "$BACKUP_REGION" --query QueueUrl --output text)" \
  || cr_die "could not create the probe queue in ${BACKUP_REGION}: $(aws_err)"
publicise_queue "$WEST_QUEUE_URL" --region "$BACKUP_REGION"
west_queue_arn="$QUEUE_ARN_READ"

# ── Step 7: a GuardDuty sample finding ───────────────────────────────────────
echo "-- step 7: request a GuardDuty sample finding, in us-east-1 and ${BACKUP_REGION} --"
detector="$(aws_q guardduty list-detectors --query 'DetectorIds[0]' --output text)" \
  || cr_die "could not read the GuardDuty detector: $(aws_err)"
[[ -n "$detector" && "$detector" != "None" ]] || cr_die "no GuardDuty detector; run apply-account-baseline.sh --enable-guardduty first"
aws_q guardduty create-sample-findings --detector-id "$detector" \
  --finding-types "UnauthorizedAccess:IAMUser/InstanceCredentialExfiltration.OutsideAWS" \
  || cr_die "could not create the GuardDuty sample finding: $(aws_err)"
west_detector="$(aws_q guardduty list-detectors --region "$BACKUP_REGION" --query 'DetectorIds[0]' --output text)" \
  || cr_die "could not read the ${BACKUP_REGION} GuardDuty detector: $(aws_err)"
[[ -n "$west_detector" && "$west_detector" != "None" ]] \
  || cr_die "no GuardDuty detector in ${BACKUP_REGION}; run apply-account-baseline.sh --enable-guardduty first"
aws_q guardduty create-sample-findings --detector-id "$west_detector" --region "$BACKUP_REGION" \
  --finding-types "UnauthorizedAccess:IAMUser/InstanceCredentialExfiltration.OutsideAWS" \
  || cr_die "could not create the ${BACKUP_REGION} GuardDuty sample finding: $(aws_err)"

# ── Step 8: the media backup bucket's versioning, re-set to its own value ───
echo "-- step 8: re-set ${BACKUP_BUCKET}'s versioning to Enabled --"
aws_q s3api put-bucket-versioning --bucket "$BACKUP_BUCKET" --region "$BACKUP_REGION" \
  --versioning-configuration Status=Enabled \
  || cr_die "could not re-set ${BACKUP_BUCKET}'s versioning: $(aws_err)"
aws_q s3api put-public-access-block --bucket "$BACKUP_BUCKET" --region "$BACKUP_REGION" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true \
  || cr_die "could not re-set ${BACKUP_BUCKET}'s public access block: $(aws_err)"

# ── Step 9: judge every outcome ──────────────────────────────────────────────
echo "-- step 9: waiting for each audit alarm to fire and clear --"
deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
analyzer_query='analyzers[?status==`ACTIVE` && type==`ACCOUNT`].arn | [0]'
analyzer="$(aws_q accessanalyzer list-analyzers --query "$analyzer_query" --output text)" \
  || cr_die "could not read the Access Analyzer: $(aws_err)"
west_analyzer="$(aws_q accessanalyzer list-analyzers --region "$BACKUP_REGION" --query "$analyzer_query" --output text)" \
  || cr_die "could not read the ${BACKUP_REGION} Access Analyzer: $(aws_err)"
[[ -n "$west_analyzer" && "$west_analyzer" != "None" ]] \
  || cr_error "no active account analyzer in ${BACKUP_REGION}; apply the shared tree with apply-account-baseline.sh"
finding_seen=0
west_finding_seen=0
# An alarm fired once its history, read oldest first, holds a change to ALARM,
# and cleared once a change to OK follows it. A failed read says nothing about
# the alarm: it is read again, and reported as a failed read if the wait ends on it.
declare -A fired=() cleared=() unread=()
while :; do
  for alarm in "${AUDIT_ALARMS[@]}"; do
    [[ -n "${cleared[$alarm]:-}" ]] && continue
    if ! states="$(aws_q cloudwatch describe-alarm-history --alarm-name "$alarm" --history-item-type StateUpdate \
        --scan-by TimestampAscending --start-date "$STARTED" \
        --query 'AlarmHistoryItems[].HistorySummary' --output text)"; then
      unread[$alarm]="could not read alarm ${alarm}'s history: $(aws_err)"
      continue
    fi
    unread[$alarm]=""
    [[ "$states" == *"to ALARM"* ]] && fired[$alarm]=1
    [[ "$states" == *"to ALARM"*"to OK"* ]] && cleared[$alarm]=1
  done
  if (( ! finding_seen )); then
    count="$(aws_q accessanalyzer list-findings --analyzer-arn "$analyzer" \
      --filter "{\"resource\":{\"eq\":[\"${queue_arn}\"]}}" --query 'length(findings)' --output text)" || count=0
    [[ "$count" =~ ^[1-9] ]] && finding_seen=1
  fi
  if (( ! west_finding_seen )) && [[ -n "$west_analyzer" && "$west_analyzer" != "None" ]]; then
    count="$(aws_q accessanalyzer list-findings --region "$BACKUP_REGION" --analyzer-arn "$west_analyzer" \
      --filter "{\"resource\":{\"eq\":[\"${west_queue_arn}\"]}}" --query 'length(findings)' --output text)" || count=0
    [[ "$count" =~ ^[1-9] ]] && west_finding_seen=1
  fi
  (( ${#cleared[@]} == ${#AUDIT_ALARMS[@]} && finding_seen && west_finding_seen )) && break
  (( $(date +%s) >= deadline )) && break
  sleep "$POLL_SECONDS"
done

for alarm in "${AUDIT_ALARMS[@]}"; do
  if [[ -n "${cleared[$alarm]:-}" ]]; then
    cr_proved "${alarm} fired on its trigger and cleared"
  elif [[ -n "${unread[$alarm]:-}" ]]; then
    cr_error "${unread[$alarm]}"
  elif [[ -n "${fired[$alarm]:-}" ]]; then
    cr_error "${alarm} fired but did not clear within ${WAIT_MINUTES} minutes"
  else
    cr_error "${alarm} did not fire within ${WAIT_MINUTES} minutes of its trigger"
  fi
done
if (( finding_seen )); then
  cr_proved "Access Analyzer reported the public probe queue"
else
  cr_error "Access Analyzer did not report the public probe queue within ${WAIT_MINUTES} minutes"
fi
if (( west_finding_seen )); then
  cr_proved "the ${BACKUP_REGION} Access Analyzer reported the public probe queue there"
else
  cr_error "the ${BACKUP_REGION} Access Analyzer did not report the public probe queue there within ${WAIT_MINUTES} minutes"
fi

# Delivery is proved from AWS's records, never asked. Both environments carry
# the finding rules, each sending to its own alarm topic: the GuardDuty and the
# Access Analyzer rules in us-east-1 to -alarms, and the us-west-2 GuardDuty and
# Access Analyzer rules to -alarms-usw2. Each rule must have handed at least one finding
# to its topic since the run began, with no failed invocation; each topic must
# count no failed notification, email included; and each topic's mailbox must
# be a confirmed subscription, since a pending one receives nothing. The
# addresses are never printed: the alarm mailbox is the account's recovery
# identity and its value is held in the vault. EventBridge and SNS count a few
# minutes behind, so a count not yet in is read again until the wait is over.
notice_deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))

# events_sum <metric> <rule> <region>: the rule's metric summed since the run
# began; fails on a failed read.
events_sum() {
  local out
  out="$(aws_q cloudwatch get-metric-statistics --region "$3" --namespace AWS/Events --metric-name "$1" \
    --dimensions "Name=RuleName,Value=$2" --statistics Sum --period 300 \
    --start-time "$STARTED" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --output json)" || return 1
  jq -r '[.Datapoints // [] | .[].Sum] | add // 0' <<<"$out"
}

for env in staging production; do
  for entry in "guardduty-findings us-east-1" "access-analyzer-findings us-east-1" \
               "access-analyzer-findings-usw2 ${BACKUP_REGION}" "guardduty-findings-usw2 ${BACKUP_REGION}"; do
    read -r suffix region <<<"$entry"
    rule="footbag-${env}-${suffix}"
    while :; do
      if ! delivered="$(events_sum Invocations "$rule" "$region")" \
          || ! failed="$(events_sum FailedInvocations "$rule" "$region")"; then
        cr_error "could not read ${rule}'s invocations in ${region}: $(aws_err)"
        break
      fi
      if jq -e -n --argjson f "$failed" '$f > 0' >/dev/null; then
        cr_error "${rule} reports ${failed} failed invocation(s) since the run began"
        break
      fi
      if jq -e -n --argjson d "$delivered" '$d >= 1' >/dev/null; then
        cr_proved "${rule} delivered ${delivered} finding(s) to its topic since the run began, none failed"
        break
      fi
      if (( $(date +%s) >= notice_deadline )); then
        cr_error "${rule} delivered no finding since the run began"
        break
      fi
      sleep "$POLL_SECONDS"
    done
  done

  for entry in "alarms us-east-1" "alarms-usw2 ${BACKUP_REGION}"; do
    read -r suffix region <<<"$entry"
    topic="footbag-${env}-${suffix}"
    if ! subs="$(aws_q sns list-subscriptions --region "$region" \
          --query "Subscriptions[?ends_with(TopicArn, ':${topic}')]" --output json)"; then
      cr_error "could not read the ${topic} subscriptions: $(aws_err)"
      continue
    fi
    topic_arn="$(jq -r '.[0].TopicArn // ""' <<<"$subs")"
    emails="$(jq '[.[] | select(.Protocol == "email")] | length' <<<"$subs")"
    pending="$(jq '[.[] | select(.Protocol == "email" and .SubscriptionArn == "PendingConfirmation")] | length' <<<"$subs")"
    if (( emails == 0 )); then
      cr_error "${topic} has no email subscription, so no finding email could reach anyone through it"
      continue
    fi
    (( pending > 0 )) && cr_error "${topic} has an email subscription still pending confirmation"
    while ! an_topic_clean "$topic_arn" "$STARTED" published; do
      if [[ "$AN_REASON" == "SNS has not yet counted"* ]] && (( $(date +%s) < notice_deadline )); then
        sleep "$POLL_SECONDS"
        continue
      fi
      if [[ "$AN_FAILED" =~ ^[0-9.]+$ ]] && jq -e -n --argjson f "$AN_FAILED" '$f > 0' >/dev/null; then
        cr_error "${topic} reports ${AN_FAILED} failed notification(s) since the run began"
      else
        cr_error "$AN_REASON"
      fi
      continue 2
    done
    (( pending == 0 )) && cr_proved "${topic} delivered every notice since the run began to its confirmed mailbox"
  done
done

cr_finish
