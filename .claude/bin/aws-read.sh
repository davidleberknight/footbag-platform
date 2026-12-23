#!/usr/bin/env bash
# Runs one AWS CLI read, so Claude can make it without a prompt.
#
#   bash .claude/bin/aws-read.sh <service> <operation> [options]
#
# The permission rules allow this script and keep asking for every bare `aws`
# command. It checks its own arguments, already split by the shell, so quoting,
# pipes and substitutions in the calling command cannot change what it runs.
# It accepts the services this project uses, and in them the operations AWS names
# with a reading verb. Left out by name are reads that return a secret, a
# credential, member data or log content, or that write a file. DNS records can
# show an address that is already public, and some calls carry AWS's small
# per-request charge.
#
# It names a profile and does not prove who that reaches; `sts
# get-caller-identity` is accepted for that. Times are printed in UTC.
#
# Exit status: the AWS CLI's own, or 2 when the call is refused before it runs.
set -euo pipefail

refuse() {
  echo "aws-read: refused: $1. If the task needs it and it returns no secret or member data, say in your message what the aws command does and why, then run it on its own; it will prompt. A change to AWS goes through the scripts/ script that owns it." >&2
  exit 2
}

[ "$#" -ge 2 ] || refuse "give a service and an operation"
CALL="$1 $2"

# The services this project uses. Another is added here when it is needed.
case "$1" in
  sts|cloudwatch|logs|events|cloudtrail|cloudfront|lightsail|s3api|ssm|kms|iam) ;;
  sns|sqs|ses|sesv2|route53|acm|guardduty|budgets|accessanalyzer) ;;
  *) refuse "service '$1' is not on the list" ;;
esac

# AWS names an operation by its verb, and in these services these verbs only read.
case "$2" in
  describe-*|list-*|get-*|head-*|batch-get-*|simulate-*) ;;
  *) refuse "'$CALL' is not named as a read" ;;
esac

# Reads that stay out, by what they return.
case "$CALL" in
  'sts get-caller-identity'|'sts get-access-key-info') ;;
  # A credential or a secret. A distribution carries the origin-verification header.
  'sts '*|'ssm get-parameter'*|'ssm get-access-token'|'kms get-parameters-for-import'|\
  'lightsail get-instance-access-details'|'lightsail get-bucket-access-keys'|\
  'lightsail get-relational-database-master-user-password'|'lightsail get-container-service'*|\
  'cloudfront get-distribution'|'cloudfront get-distribution-config'|'cloudfront list-distributions'*)
    refuse "'$CALL' can return a secret or a credential" ;;
  # Log, event or command content.
  'logs get-log-'*|'logs get-query-results'|'logs describe-queries'|'logs list-anomalies'|\
  'cloudtrail get-query-results'|'ssm list-command'*|'ssm get-command-invocation'|\
  'lightsail get-container-log'|'lightsail get-relational-database-log-events')
    refuse "'$CALL' returns log or command content" ;;
  # People's addresses, and invalidation paths, which carry member ids.
  'cloudfront get-invalidation'*|'sns list-subscriptions'*|'sns get-subscription-attributes'|\
  'sns list-phone-numbers-opted-out'|'sns list-sms-sandbox-phone-numbers'|\
  'sns list-endpoints-by-platform-application'|'sns get-endpoint-attributes'|\
  'ses list-identities'|'ses list-verified-email-addresses'|'sesv2 list-email-identities'|\
  'sesv2 get-contact'*|'sesv2 list-contacts'|'sesv2 list-suppressed-destinations'|\
  'sesv2 get-suppressed-destination'|'sesv2 get-email-address-insights'|\
  'sesv2 get-message-insights'|'sesv2 get-export-job'|'sesv2 get-import-job'|\
  'budgets describe-subscribers-for-notification')
    refuse "'$CALL' can return people's addresses or member ids" ;;
  # These write what they fetch to a file.
  's3api get-object'|'s3api get-object-torrent'|'cloudfront get-function'|'cloudfront get-connection-function')
    refuse "'$CALL' writes a file" ;;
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
  if [ "$PREV" = --profile ] && [ "$arg" != footbag-operator ]; then refuse "profile '$arg'"; fi
  # No option can turn a read into a change, so only the global ones that move the
  # call, load its input, change who makes it or print its signing are refused,
  # each with the shortened spellings the CLI may accept.
  case "$arg" in
    --profile|--profile=footbag-operator) ;;
    --bucket=*) BUCKET="${arg#*=}" ;;
    --e|--en|--end|--end=*|--endp*|--c|--cl|--cli|--cli-*|--ca|--ca-*|--d|--de|--deb*|\
    --p|--pr|--pro*|--no-v*|--no-si*|--no-s|--b|--bu|--buc|--buck|--bucke|--b=*|--bu=*|--buc=*|--buck=*|--bucke=*|\
    --e=*|--en=*|--c=*|--cl=*|--cli=*|--ca=*|--p=*|--pr=*)
      refuse "option '${arg%%=*}' is not accepted" ;;
    -*) ;;
    *) if [ "$PREV" = --bucket ]; then BUCKET="$arg"; fi ;;
  esac
  PREV="$arg"
done

# Object names are listed only in the backup buckets, whose keys are dates.
# Elsewhere a key can identify a member.
case "$CALL" in
  's3api list-objects'*|'s3api list-object-versions'|'s3api list-multipart-uploads'|'s3api list-parts'|\
  's3api head-object'|'s3api get-object-acl'|'s3api get-object-attributes'|'s3api get-object-legal-hold'|\
  's3api get-object-retention'|'s3api get-object-tagging')
    [[ "$BUCKET" =~ ^footbag-(staging|production)-(db-)?snapshots(-[a-z-]+)?$ ]] \
      || refuse "objects are readable here only in a snapshots bucket" ;;
esac

# A redirected endpoint would send signed requests somewhere other than AWS.
unset "${!AWS_ENDPOINT_URL@}"
export AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER='' TZ=UTC

# The profile the operator scripts use, when the shell names none. Set here and
# not through their shared library: a file this script loads could add calls the
# checks above never see, and a tool edit to this folder always asks.
export AWS_PROFILE="${AWS_PROFILE:-footbag-operator}"

read -r SERVICE OPERATION <<<"$CALL"
exec aws "$SERVICE" "$OPERATION" "$@"
