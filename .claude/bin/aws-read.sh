#!/usr/bin/env bash
# Runs one AWS CLI read from a fixed list, so Claude can make it without a prompt.
#
#   bash .claude/bin/aws-read.sh <service> <operation> [options]
#
# The permission rules allow this script and keep asking for every bare `aws`
# command. It checks its own arguments, already split by the shell, so quoting,
# pipes and substitutions in the calling command cannot change what it runs.
# Service, operation and every option must be listed below in full: the lists say
# what is allowed, so an unknown, new or abbreviated one is refused. Left out on
# purpose are reads that return a secret, a credential, member data or log
# content, and anything that changes state. DNS records can show an address that
# is already public, and some calls carry AWS's small per-request charge.
#
# It names a profile and does not prove who that reaches; `sts
# get-caller-identity` is on the list for that. Times are printed in UTC.
#
# Exit status: the AWS CLI's own, or 2 when the call is refused before it runs.
set -euo pipefail

refuse() {
  echo "aws-read: refused: $1. If the task needs it and it returns no secret or member data, say in your message what the aws command does and why, then run it on its own; it will prompt. A change to AWS goes through the scripts/ script that owns it." >&2
  exit 2
}

[ "$#" -ge 2 ] || refuse "give a service and an operation"
CALL="$1 $2"

case "$CALL" in
  'sts get-caller-identity') ;;
  'cloudwatch describe-alarms'|'cloudwatch describe-alarm-history'|'cloudwatch list-metrics') ;;
  'cloudwatch get-metric-statistics'|'cloudwatch list-dashboards'|'cloudwatch get-dashboard') ;;
  'logs describe-log-groups'|'logs describe-log-streams'|'logs describe-metric-filters') ;;
  'events list-rules'|'events describe-rule') ;;
  'cloudtrail describe-trails'|'cloudtrail get-trail-status'|'cloudtrail get-event-selectors') ;;
  # Not get-distribution, its config or list-distributions: they return the
  # origin-verification header, which is a secret.
  # Not get-invalidation: the paths it returns carry member ids.
  'cloudfront list-invalidations'|'cloudfront list-functions') ;;
  'cloudfront list-public-keys'|'cloudfront list-key-groups') ;;
  'lightsail get-instance-state'|'lightsail get-instance-metric-data'|'lightsail get-static-ips') ;;
  'lightsail get-auto-snapshots'|'lightsail get-operations') ;;
  's3api list-buckets'|'s3api head-bucket'|'s3api get-bucket-location'|'s3api get-bucket-policy') ;;
  's3api get-bucket-versioning'|'s3api get-bucket-encryption'|'s3api get-bucket-replication') ;;
  's3api get-bucket-lifecycle-configuration'|'s3api get-bucket-logging') ;;
  's3api get-public-access-block'|'s3api get-object-lock-configuration') ;;
  's3api list-objects-v2'|'s3api head-object') ;;
  'ssm describe-parameters') ;;
  'kms list-keys'|'kms list-aliases'|'kms describe-key'|'kms get-key-policy') ;;
  'kms get-key-rotation-status') ;;
  'iam list-roles'|'iam get-role'|'iam list-role-policies'|'iam get-role-policy') ;;
  'iam list-attached-role-policies'|'iam list-users'|'iam get-user'|'iam list-user-policies') ;;
  'iam get-user-policy'|'iam list-attached-user-policies'|'iam list-access-keys') ;;
  'iam get-access-key-last-used'|'iam get-policy'|'iam get-policy-version') ;;
  'iam simulate-principal-policy') ;;
  'sns list-topics'|'sns get-topic-attributes') ;;
  'sqs list-queues'|'sqs get-queue-url'|'sqs get-queue-attributes') ;;
  'ses get-send-quota'|'ses get-send-statistics'|'sesv2 list-configuration-sets') ;;
  'route53 list-hosted-zones'|'route53 list-resource-record-sets') ;;
  'acm list-certificates'|'acm describe-certificate') ;;
  'guardduty list-detectors'|'guardduty get-detector') ;;
  *) refuse "'$CALL' is not on the read list" ;;
esac
shift 2

BUCKET=''
PREV=''
for arg in "$@"; do
  # A value may not be a URL: file:// sends a local file, http:// fetches one.
  # A queue is named by its URL, and only the queue option takes one.
  case "$arg" in
    *://*)
      [[ "$PREV" = --queue-url && "$arg" =~ ^https://sqs\.[a-z0-9-]+\.amazonaws\.com/ ]] \
        || refuse "'$arg' is a URL" ;;
  esac
  case "$arg" in
    -*)
      case "${arg%%=*}" in
        --region|--output|--query|--max-items|--page-size|--starting-token|--no-paginate) ;;
        --no-cli-pager|--limit|--filters|--parameter-filters) ;;
        --bucket|--prefix|--key|--delimiter|--start-after|--version-id) ;;
        --alarm-names|--alarm-name-prefix|--alarm-name|--alarm-types|--state-value) ;;
        --history-item-type|--namespace|--metric-name|--dimensions) ;;
        --start-time|--end-time|--period|--statistics|--unit|--scan-by) ;;
        --start-date|--end-date|--dashboard-name|--instance-name|--resource-name) ;;
        --log-group-name|--log-group-name-prefix|--filter-name-prefix|--log-stream-name-prefix|--order-by) ;;
        --descending|--no-descending|--name|--name-prefix|--distribution-id) ;;
        --trail-name|--trail-name-list|--key-id|--policy-name|--role-name|--user-name) ;;
        --access-key-id|--policy-arn|--policy-source-arn|--action-names|--resource-arns) ;;
        --context-entries|--topic-arn|--queue-url|--queue-name|--queue-name-prefix) ;;
        --attribute-names|--hosted-zone-id|--certificate-arn|--detector-id) ;;
        *) refuse "option '${arg%%=*}' is not on the list" ;;
      esac
      case "$arg" in --bucket=*) BUCKET="${arg#*=}" ;; esac ;;
    *) if [ "$PREV" = --bucket ]; then BUCKET="$arg"; fi ;;
  esac
  PREV="$arg"
done

# Object names are listed only in the backup buckets, whose keys are dates.
# Elsewhere a key can identify a member.
case "$CALL" in
  's3api list-objects-v2'|'s3api head-object')
    [[ "$BUCKET" =~ ^footbag-(staging|production)-(db-)?snapshots(-[a-z-]+)?$ ]] \
      || refuse "objects are readable here only in a snapshots bucket" ;;
esac

# A redirected endpoint would send signed requests somewhere other than AWS.
unset "${!AWS_ENDPOINT_URL@}"
export AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER='' TZ=UTC

# The profile the operator scripts use, when the shell names none. Set here and
# not through their shared library: a file this script loads could add calls the
# list above never sees, and a tool edit to this folder always asks.
export AWS_PROFILE="${AWS_PROFILE:-footbag-operator}"

read -r SERVICE OPERATION <<<"$CALL"
exec aws "$SERVICE" "$OPERATION" "$@"
