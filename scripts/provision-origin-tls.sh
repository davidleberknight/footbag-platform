#!/usr/bin/env bash
# scripts/provision-origin-tls.sh -- issues the certificate that encrypts the
# CloudFront-to-origin hop on production, installs its renewal, and proves nginx
# serves it on 443; or reports where that stands.
#
# Why this exists: CloudFront reaches the origin over plain HTTP until the origin
# holds a publicly trusted certificate for a name of its own, origin.<domain>.
# Until then session cookies, payment webhooks and the origin-verify secret
# cross that hop in clear. Let's Encrypt issues that certificate by DNS-01: the
# host writes one TXT record in the zone, through a role that may write that
# record and nothing else. Production only: staging has no name of its own in a
# zone this account controls, so its hop stays plaintext.
#
# A run owns the whole change, in this order:
#   1. the Terraform outputs: the origin's name and the challenge role, both
#      present only once enable_origin_record has created them;
#   2. public DNS: 90000 seconds since the delegation converged, as the cutover
#      log's zone-move section records it, so no validation resolver still
#      holds the legacy nameservers (scripts/lib/delegation-converged.sh); the
#      domain delegated to this tree's own Route 53 zone; the origin name
#      resolving to the host's static address; and its CAA record permitting
#      Let's Encrypt, because DNS-01 and the CAA check read the public answers;
#   3. the role, simulated against IAM: allowed to write the challenge record,
#      list the zones and read its change, and refused on the apex, www, the
#      mail records, any other TXT name, any other type, a request naming no
#      record, another zone and any other zone action; allowed to read and write
#      the certificate copy and use the application key for its secrets alone,
#      while the application role may not read the copy; and its trust naming
#      the host's source-profile user and no one else;
#   4. a typed APPLY at a terminal;
#   5. on the host: certbot from the distribution's own repositories, the
#      profile that reaches the role, a rehearsal issue against Let's Encrypt's
#      staging authority, then the real issue, the renewal timer with the
#      profile in its environment, the hook that reloads nginx on renewal and
#      the hook that writes the certificate's copy to Parameter Store after it,
#      from which a fresh instance's bootstrap restores the certificate with no
#      new issue;
#   6. nginx restarted on a first issue so it renders its 443 listener, the
#      certificate it serves on 443 proved to be the one on disk, and the copy
#      written and read back.
# An issued certificate is never deleted: a later step depends on it, and Let's
# Encrypt limits how often the same name may be issued.
#
# What it does not do: switch CloudFront to https-only, close port 80, or
# rotate the origin-verify secret. Those follow, in that order, once this has
# proved the listener: scripts/set-terraform-gate.sh sets enable_origin_https
# and then close_origin_port_80, and scripts/rotate-origin-verify-secret.sh
# rotates the secret.
#
# --force-renewal proves the renewal path through CloudFront once the hop is
# https-only: certbot renews the certificate now, its deploy hook reloads nginx,
# and the run proves nginx serves the new certificate, not the one it served
# before, and that the health path still answers 200 through CloudFront. It
# spends one of Let's Encrypt's five certificates a week for the name.
#
# What it refuses to do:
#   - Run with any target but production; there is no default.
#   - Act on a host whose recorded FOOTBAG_ENV is not production.
#   - Issue within 90000 seconds of the delegation's convergence, before the
#     zone is delegated to this tree's Route 53 zone, the record resolves and
#     its CAA permits Let's Encrypt, while the role can reach anything beyond
#     the challenge record and the certificate copy, while the application
#     role can read the copy, or while anyone but the host's source-profile
#     user may assume the role.
#   - Force a renewal while CloudFront still reaches the origin over plaintext,
#     or on a host with no certificate that holds.
#   - Issue or renew when the public certificate logs show Let's Encrypt has
#     already issued the five certificates it allows the name in seven days.
#     Logs that cannot be read are a warning.
#   - Issue or renew without a typed APPLY at a terminal, or as anyone but the
#     directly authenticated footbag-operator.
#   - Report success unless nginx serves the certificate on disk.
#
# Usage:
#   < <operator credential file> bash scripts/provision-origin-tls.sh --target production [--status | --force-renewal]
#   bash scripts/provision-origin-tls.sh --target production --dry-run
#
# Flags:
#   --target         production (required)
#   --status         report certbot (installed, or what the host's repositories
#                    offer), the certificate, the renewal timer, what nginx
#                    serves on 443 and whether the Parameter Store copy holds
#                    it; changes nothing, and runs before the origin record
#                    exists too
#   --force-renewal  renew the certificate now and prove the renewal through
#                    CloudFront; only once the hop is https-only
#   --dry-run        print what an issuing run does; connects to nothing
#
# Test seams, each announced on stderr: FOOTBAG_ORIGIN_TLS_AWS_BIN,
# FOOTBAG_ORIGIN_TLS_DIG_BIN, FOOTBAG_ORIGIN_TLS_CURL_BIN, and
# FOOTBAG_ORIGIN_TLS_CUTOVER_LOG with FOOTBAG_ORIGIN_TLS_NOW for the cutover
# log and the clock the 90000-second wait reads.
#
# A re-run on a host already serving a valid certificate re-checks the renewal
# timer and hook, issues nothing, and says so.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/aws-identity.sh
source "${SCRIPT_DIR}/lib/aws-identity.sh"
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"
# shellcheck source=lib/delegation-converged.sh
source "${SCRIPT_DIR}/lib/delegation-converged.sh"

REMOTE_HALF="${SCRIPT_DIR}/internal/provision-origin-tls-remote.sh"
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"

AWS_BIN="${FOOTBAG_ORIGIN_TLS_AWS_BIN:-aws}"
DIG_BIN="${FOOTBAG_ORIGIN_TLS_DIG_BIN:-dig}"
CURL_BIN="${FOOTBAG_ORIGIN_TLS_CURL_BIN:-curl}"
LOG_PATH="${FOOTBAG_ORIGIN_TLS_CUTOVER_LOG:-${REPO_ROOT}/footbag_private_repo/cutover/CUTOVER_LOG.md}"
[[ -n "${FOOTBAG_ORIGIN_TLS_AWS_BIN:-}" ]] && echo "SYNTHETIC: FOOTBAG_ORIGIN_TLS_AWS_BIN='${AWS_BIN}' -- this run proves nothing about the estate." >&2
[[ -n "${FOOTBAG_ORIGIN_TLS_DIG_BIN:-}" ]] && echo "SYNTHETIC: FOOTBAG_ORIGIN_TLS_DIG_BIN='${DIG_BIN}' -- not reading public DNS." >&2
[[ -n "${FOOTBAG_ORIGIN_TLS_CURL_BIN:-}" ]] && echo "SYNTHETIC: FOOTBAG_ORIGIN_TLS_CURL_BIN='${CURL_BIN}' -- not reading the site through CloudFront." >&2
[[ -n "${FOOTBAG_ORIGIN_TLS_CUTOVER_LOG:-}" ]] && echo "SYNTHETIC: FOOTBAG_ORIGIN_TLS_CUTOVER_LOG='${LOG_PATH}' -- not the private checkout's cutover log." >&2
[[ -n "${FOOTBAG_ORIGIN_TLS_NOW:-}" ]] && echo "SYNTHETIC: FOOTBAG_ORIGIN_TLS_NOW='${FOOTBAG_ORIGIN_TLS_NOW}' -- not the clock." >&2

# The live origin check, through the same aws as the rest of this run.
ORIGIN_TLS_AWS_BIN="$AWS_BIN"
# shellcheck source=lib/origin-tls.sh
source "${SCRIPT_DIR}/lib/origin-tls.sh"

# Every DNS read here asks the public resolver the shared delegation library
# names, so this script and every other step that waits on the zone move read
# the same answers, not a local cache or the workstation's split view.
RESOLVER="$DELEGATION_RESOLVER"

TARGET="" MODE=issue
usage() {
  sed -n '/^# Usage:/,/^# A re-run/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { echo "provision-origin-tls: --target requires an argument" >&2; exit 2; } ;;
    --status)  MODE=status; shift ;;
    --force-renewal) MODE=renew; shift ;;
    --dry-run) MODE=dry-run; shift ;;
    -h|--help) usage 0 ;;
    *) echo "provision-origin-tls: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done
require_target "$TARGET" production || exit 2

ALIAS="footbag-${TARGET}"
TF_DIR="${REPO_ROOT}/terraform/${TARGET}"
# The region the certificate copy's parameters live in, as the host's other
# installers send it.
AWS_REGION_VAL="${AWS_REGION:-us-east-1}"
COPY_FINGERPRINT_PARAM="/footbag-host/${TARGET}/origin-tls/fingerprint"

if [[ "$MODE" == dry-run ]]; then
  echo "== dry run: origin TLS on ${ALIAS}"
  echo ""
  echo "Would run, in order:"
  echo "  1. Read origin_hostname, origin_tls_role_arn, lightsail_static_ip and"
  echo "     route53_zone_id from the production Terraform outputs"
  echo "  2. Refuse until 90000 seconds after the delegation converged (the cutover"
  echo "     log's zone-move section); ask ${RESOLVER} for the domain's nameservers"
  echo "     (this tree's Route 53 zone), the origin name's address (the static IP)"
  echo "     and its CAA (letsencrypt.org)"
  echo "  3. Simulate the challenge role: allowed on the challenge TXT record,"
  echo "     refused on the apex, www, MX, another TXT name, another type, another"
  echo "     zone and a request naming no record; allowed on the certificate copy"
  echo "     alone, which the application role may not read; and read its trust"
  echo "  4. Ask for a typed APPLY"
  echo "  5. On the host: install certbot, write the role's profile, issue against"
  echo "     Let's Encrypt's staging authority and then its production one, enable"
  echo "     the renewal timer and install the nginx reload hook"
  echo "  6. Restart nginx on a first issue, prove the certificate it serves on"
  echo "     443 is the one on disk, and write its copy to Parameter Store"
  cr_unproved "anything about the estate: a dry run connects to nothing"
  cr_finish
fi

local_file() { [[ -r "$1" ]] || cr_die "missing ${1#"${REPO_ROOT}/"}"; }
local_file "$REMOTE_HALF"
local_file "$REPORT_LIB"

# ── 1. The Terraform outputs ────────────────────────────────────────────────
# read_output <variable> <output>
# Called directly, never inside $(...), so a refusal ends this run and its
# report rather than a subshell.
read_output() {
  tf_output_read "$TF_DIR" "$2" \
    || cr_die "could not read ${2} from the ${TARGET} Terraform: ${TF_OUTPUT_ERROR:-unknown}; nothing was changed"
  printf -v "$1" '%s' "$TF_OUTPUT_VALUE"
}
echo "== The production Terraform outputs"
read_output ORIGIN_HOST origin_hostname
read_output ROLE_ARN origin_tls_role_arn
read_output STATIC_IP lightsail_static_ip
read_output ZONE_ID route53_zone_id
# --status runs before the record exists too: it then reports what the host's
# own repositories offer for certbot, which is worth knowing before the zone
# moves, and says there is no certificate to read yet.
if [[ -z "$ORIGIN_HOST" || -z "$ROLE_ARN" ]]; then
  if [[ "$MODE" != status ]]; then
    cr_die "the origin record and its challenge role do not exist yet: enable_origin_record is off. It goes on once the zone is authoritative on Route 53; nothing was changed"
  fi
  ORIGIN_HOST="" ROLE_ARN=""
elif ! [[ "$ORIGIN_HOST" =~ ^origin\.[a-z0-9.-]+$ ]]; then
  cr_die "origin_hostname '${ORIGIN_HOST}' is not origin.<domain>; nothing was changed"
fi
[[ "$STATIC_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || cr_die "lightsail_static_ip '${STATIC_IP}' is not an address; nothing was changed"
[[ "$ZONE_ID" =~ ^Z[A-Z0-9]+$ ]] || cr_die "route53_zone_id '${ZONE_ID}' is not a hosted zone id; nothing was changed"
DOMAIN="${ORIGIN_HOST#origin.}"
CHALLENGE="_acme-challenge.${ORIGIN_HOST}"
if [[ -n "$ORIGIN_HOST" ]]; then
  cr_proved "Terraform holds ${ORIGIN_HOST} and its challenge role"
fi

require_ssh_alias "$ALIAS" || cr_die "no usable ssh alias ${ALIAS}"
require_operator_stdin "scripts/provision-origin-tls.sh --target ${TARGET}" "$ALIAS" "$TARGET" \
  || cr_die "no operator credential on standard input"
require_host_is "$ALIAS" "$TARGET" || cr_die "${ALIAS} is not the ${TARGET} host"

send() {
  local mode="$1"
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'MODE=%q\n' "$mode"
    printf 'ORIGIN_HOST=%q\n' "$ORIGIN_HOST"
    printf 'ROLE_ARN=%q\n' "$ROLE_ARN"
    printf 'FOOTBAG_ENV_VAL=%q\n' "$TARGET"
    printf 'AWS_REGION_VAL=%q\n' "$AWS_REGION_VAL"
    printf 'CERTS_THIS_WEEK=%q\n' "$CERTS_THIS_WEEK"
    printf 'CERTS_FREE_AT=%q\n' "$CERTS_FREE_AT"
    cat "$REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
}
LAST_LOG=""
send_reported() {
  local label="$1" mode="$2" rc=0
  LAST_LOG="$(mktemp "$(_cr_tmp)/send.XXXXXX")"
  cr_run_marked "$label" -- _send_into "$LAST_LOG" "$mode" || rc=$?
  return "$rc"
}
_send_into() { local log="$1"; shift; send "$@" | cr_keep_marked "$log"; return "${PIPESTATUS[0]}"; }
marked() { grep -m1 -e "^---FOOTBAG-$1--- " -- "$LAST_LOG" | cut -d' ' -f2- || [[ $? == 1 ]]; }

# ── How many certificates the name has had this week ────────────────────────
# Let's Encrypt issues at most this many for one exact name in seven days, and
# refuses the rest, so a run that would meet that refusal says so first.
CERT_LIMIT=5
# CERTS_THIS_WEEK is the count the public certificate logs show, empty when
# they could not be read (CERTS_WHY then says why); CERTS_FREE_AT, at or over
# the limit, is when the count falls below it. A log that cannot be read does
# not stop a run: Let's Encrypt holds its own limit, and the log's site being
# down must not block an issue.
CERTS_THIS_WEEK="" CERTS_FREE_AT="" CERTS_WHY=""
count_certificates() {
  local raw err now counted fifth
  err="$(mktemp "$(_cr_tmp)/crt.XXXXXX")"
  now="${FOOTBAG_ORIGIN_TLS_NOW:-$(date -u +%s)}"
  if ! raw="$("$CURL_BIN" -sS --fail --retry 2 --max-time 60 -H 'Accept: application/json' \
      "https://crt.sh/?q=${ORIGIN_HOST}&output=json" 2>"$err")"; then
    CERTS_WHY="$(sed '/^[[:space:]]*$/d' "$err" | tail -n 1)"
    CERTS_WHY="${CERTS_WHY:-curl failed and printed no error}"
    return 0
  fi
  [[ -n "${raw//[[:space:]]/}" ]] || raw="[]"
  # A certificate and its pre-certificate are two log entries with one serial.
  if ! counted="$(jq -er --arg host "$ORIGIN_HOST" --argjson now "$now" '
      [ .[] | select(.issuer_name | contains("Let'"'"'s Encrypt"))
            | select((.name_value | split("\n") | unique) == [$host])
            | {serial: .serial_number, at: ((.not_before[0:19] + "Z") | fromdateiso8601)} ]
      | unique_by(.serial) | map(.at) | map(select(. >= $now - 604800)) | sort | reverse
      | "\(length) \(.['"$(( CERT_LIMIT - 1 ))"'] // 0)"' <<<"$raw" 2>"$err")"; then
    CERTS_WHY="their answer did not parse"
    return 0
  fi
  read -r CERTS_THIS_WEEK fifth <<<"$counted"
  if (( CERTS_THIS_WEEK >= CERT_LIMIT )); then
    CERTS_FREE_AT="$(date -u -d "@$(( fifth + 604800 ))" +%Y-%m-%dT%H:%M:%SZ)"
  fi
}
certificates_unread() {
  cr_warn "the certificate logs could not be read (${CERTS_WHY}), so how many certificates Let's Encrypt issued for ${ORIGIN_HOST} this week is not known; its limit is ${CERT_LIMIT}"
}

if [[ "$MODE" == status ]]; then
  echo "== Origin TLS on ${ALIAS} (${ORIGIN_HOST})"
  send_reported "status" status || cr_die "could not read the origin TLS state of ${ALIAS}; nothing was changed"
  cr_proved "status read from ${ALIAS}; nothing was changed"
  if [[ -n "$ORIGIN_HOST" ]]; then
    # The copy a fresh instance restores from, read without its secrets: the
    # fingerprint is a plain parameter.
    echo "== The Parameter Store copy"
    aws_profile_ensure || cr_die "no AWS identity to read the certificate copy; the host's state is above"
    copied="$("$AWS_BIN" ssm get-parameter --name "$COPY_FINGERPRINT_PARAM" \
        --query Parameter.Value --output text --region "$AWS_REGION_VAL" 2>&1)" \
      || cr_die "could not read ${COPY_FINGERPRINT_PARAM}: ${copied##*$'\n'}"
    DISK="$(marked FINGERPRINT-DISK)"
    echo "    ${copied}"
    if [[ "$copied" == none && -z "$DISK" ]]; then
      cr_proved "no origin certificate has been issued yet, and the copy is its placeholder"
    elif [[ -n "$DISK" && "$copied" == "$DISK" ]]; then
      cr_proved "the Parameter Store copy holds the certificate on ${ALIAS} (sha256 ${DISK})"
    else
      cr_warn "the Parameter Store copy holds '${copied}', not the certificate on ${ALIAS} ('${DISK:-none}'), so a fresh instance would not serve it. An issue run on a certificate that holds issues nothing and writes the copy again: < <credential file> bash scripts/provision-origin-tls.sh --target ${TARGET}"
    fi
  fi
  cr_finish
fi

# ── The forced renewal ──────────────────────────────────────────────────────
# Through CloudFront or not at all: before the hop is https-only a renewal
# proves nothing CloudFront does with the certificate, and still spends one of
# the name's five certificates a week.
if [[ "$MODE" == renew ]]; then
  aws_profile_ensure || cr_die "no AWS identity; nothing was changed"
  aws_identity_require_direct_user footbag-operator || cr_die "origin TLS is renewed only as footbag-operator; nothing was changed"
  echo "== The live origin protocol"
  origin_hop_encrypted "$TF_DIR" us-east-1 \
    || cr_die "the forced renewal proves the renewal through CloudFront, so it runs only once the hop is https-only: ${ORIGIN_TLS_REASON}; nothing was changed"
  read_output EDGE_DOMAIN cloudfront_domain
  [[ -n "$EDGE_DOMAIN" ]] || cr_die "the production distribution's domain reads empty in Terraform; nothing was changed"
  cr_proved "CloudFront reaches ${ORIGIN_HOST} https-only"
  count_certificates
  if [[ -z "$CERTS_THIS_WEEK" ]]; then
    certificates_unread
  elif (( CERTS_THIS_WEEK >= CERT_LIMIT )); then
    cr_die "Let's Encrypt has issued ${CERTS_THIS_WEEK} certificates for ${ORIGIN_HOST} in the last 7 days, which is its limit; nothing was changed. Run this again after ${CERTS_FREE_AT}."
  fi
  echo ""
  echo "About to force a renewal of the origin certificate for ${ORIGIN_HOST} on ${ALIAS}:"
  echo "Let's Encrypt issues a new certificate now, which counts against its limit of"
  echo "five for the same name in seven days, and certbot's deploy hook reloads nginx"
  echo "onto it. CloudFront keeps reaching the origin throughout."
  echo ""
  confirm_from_tty "Type 'APPLY' to force the renewal on production: " "APPLY" \
    || cr_die "not confirmed; nothing was changed"
  echo "== Renewing the origin certificate on ${ALIAS}"
  send_reported "forced renewal" renew || cr_die "the forced renewal did not complete on ${ALIAS}; the report above names where it stopped"
  BEFORE="$(marked FINGERPRINT-BEFORE)"
  DISK="$(marked FINGERPRINT-DISK)"
  SERVED="$(marked FINGERPRINT-SERVED)"
  [[ -n "$BEFORE" && -n "$DISK" && -n "$SERVED" ]] \
    || cr_die "the host did not report the certificate served before the renewal, the one on disk and the one served after it"
  [[ "$SERVED" != "$BEFORE" ]] \
    || cr_die "nginx still serves the certificate it served before the renewal (${BEFORE}): the deploy hook did not reload it"
  [[ "$SERVED" == "$DISK" ]] \
    || cr_die "nginx serves a certificate on 443 (${SERVED}) other than the one on disk (${DISK})"
  cr_proved "the served certificate changed from ${BEFORE} to ${SERVED}, the renewed one on disk, valid until $(marked NOT-AFTER)"
  [[ "$(marked FINGERPRINT-COPY)" == "$DISK" ]] \
    || cr_die "the host did not report the Parameter Store copy holding the renewed certificate (${DISK}): the copy hook did not refresh it"
  cr_proved "the Parameter Store copy holds the renewed certificate"
  rc=0
  status="$("$CURL_BIN" -sS -o /dev/null -w '%{http_code}' --max-time 20 "https://${EDGE_DOMAIN}/health/live" 2>&1)" || rc=$?
  if [[ "$rc" != 0 || "$status" != 200 ]]; then
    cr_error "https://${EDGE_DOMAIN}/health/live answered ${status:-nothing} (curl exit ${rc}) after the renewal, so CloudFront is not reaching the origin on the renewed certificate"
  else
    cr_proved "https://${EDGE_DOMAIN}/health/live answered 200 through the https-only hop after the renewal"
  fi
  cr_finish
fi

# ── 2. Public DNS ───────────────────────────────────────────────────────────
# dig_short <variable> <name> <type>
# Called directly, for the same reason as read_output.
dig_short() {
  local out
  out="$("$DIG_BIN" +short +time=5 +tries=2 "@${RESOLVER}" "$2" "$3" 2>&1)" \
    || cr_die "could not ask ${RESOLVER} for the ${3} record of ${2}: ${out##*$'\n'}; nothing was changed"
  printf -v "$1" '%s' "$out"
}
echo "== The delegation, and public DNS for ${ORIGIN_HOST}, as ${RESOLVER} answers"
delegation_wait_over "$LOG_PATH" "the origin certificate's issue" "${FOOTBAG_ORIGIN_TLS_NOW:-$(date -u +%s)}"
tf_output_read "$TF_DIR" route53_name_servers --json \
  || cr_die "could not read route53_name_servers from the ${TARGET} Terraform: ${TF_OUTPUT_ERROR:-unknown}; nothing was changed"
delegation_points_at_zone "the origin certificate's issue" "$DIG_BIN" "$TF_OUTPUT_VALUE"
dig_short addr "$ORIGIN_HOST" A
[[ "$addr" == "$STATIC_IP" ]] \
  || cr_die "${ORIGIN_HOST} resolves to '${addr//$'\n'/ }', not the host's static address ${STATIC_IP}; nothing was changed"
dig_short caa "$ORIGIN_HOST" CAA
grep -qx -- '0 issue "letsencrypt.org"' <<<"$caa" \
  || cr_die "the CAA record of ${ORIGIN_HOST} does not permit Let's Encrypt ('${caa//$'\n'/; }'); the issue would be refused; nothing was changed"
cr_proved "${DOMAIN} is delegated to Route 53, ${ORIGIN_HOST} resolves to ${STATIC_IP} and its CAA permits Let's Encrypt"
cr_proved "the delegation converged at least 90000 seconds ago, so no validation resolver still holds the legacy nameservers"

# ── 3. The role's reach ─────────────────────────────────────────────────────
aws_profile_ensure || cr_die "no AWS identity; nothing was changed"
aws_identity_require_direct_user footbag-operator || cr_die "origin TLS is provisioned only as footbag-operator; nothing was changed"

# simulate <expected> <principal> <verb> <what> <resource> <actions> [context entry...]
# Asks IAM what a live principal may do: every action named, on one resource,
# with the request context given (none when no entry follows). Every result IAM
# returns is judged, and a result missing for any action asked is the run's
# error, so one decision never stands for the others. <actions> is
# space-separated. Any failure to ask is the run's error too.
simulate() {
  local expected="$1" who="$2" verb="$3" what="$4" resource="$5" actions="$6" principal results action decision seen=""
  shift 6
  local -a names context=()
  read -ra names <<<"$actions"
  (( $# )) && context=(--context-entries "$@")
  case "$who" in
    challenge)   principal="$ROLE_ARN" ;;
    application) principal="$APP_ROLE_ARN" ;;
  esac
  results="$("$AWS_BIN" iam simulate-principal-policy \
      --policy-source-arn "$principal" \
      --action-names "${names[@]}" \
      --resource-arns "$resource" \
      ${context[@]+"${context[@]}"} \
      --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text 2>&1)" \
    || cr_die "could not simulate the ${who} role for ${what}: ${results##*$'\n'}; nothing was changed"
  while read -r action decision; do
    [[ -n "$action" ]] || continue
    seen+=" ${action}"
    if [[ "$expected" == allowed ]]; then
      [[ "$decision" == allowed ]] \
        || cr_die "the ${who} role may not ${verb} ${what} (IAM: ${decision} for ${action}); certbot's challenge or its copy would fail; nothing was changed"
    elif [[ "$decision" != implicitDeny && "$decision" != explicitDeny ]]; then
      if [[ "$who" == application ]]; then
        cr_die "the application role may ${verb} ${what} (IAM: ${decision} for ${action}); the origin's private key must be beyond the web application's reach; nothing was changed"
      fi
      cr_die "the challenge role may ${verb} ${what} (IAM: ${decision} for ${action}); its reach is wider than the challenge record and its copy; nothing was changed"
    fi
  done <<<"$results"
  for action in "${names[@]}"; do
    [[ " ${seen} " == *" ${action} "* ]] \
      || cr_die "IAM returned no decision for ${action} on ${what}, so what the ${who} role may do is unproven; nothing was changed"
  done
}
# record <name list> <type list>: the request context of one change to the zone.
record() {
  printf '%s\n' \
    "ContextKeyName=route53:ChangeResourceRecordSetsNormalizedRecordNames,ContextKeyValues=${1},ContextKeyType=stringList" \
    "ContextKeyName=route53:ChangeResourceRecordSetsRecordTypes,ContextKeyValues=${2},ContextKeyType=stringList"
}
ZONE_ARN="arn:aws:route53:::hostedzone/${ZONE_ID}"
WRITE=route53:ChangeResourceRecordSets
change() {
  local expected="$1" names="$2" types="$3" what="${4:-}"
  local -a ctx
  mapfile -t ctx < <(record "$names" "$types")
  simulate "$expected" challenge write "${what:-${types} ${names}}" "$ZONE_ARN" "$WRITE" "${ctx[@]}"
}
echo "== What the challenge role may change in the zone"
change allowed "$CHALLENGE" TXT
change denied "$DOMAIN" A
change denied "www.${DOMAIN}" CNAME
change denied "$DOMAIN" MX
change denied "_acme-challenge.${DOMAIN}" TXT
change denied "$ORIGIN_HOST" A
# One request changing the challenge record and the apex together: a policy
# that matched any one name rather than every name would let it through.
change denied "${CHALLENGE},${DOMAIN}" TXT
# The challenge name under another type, alone and beside TXT: the role's type
# condition holds every type in a request to TXT, not one of them.
change denied "$CHALLENGE" CNAME
change denied "$CHALLENGE" TXT,A "TXT and A ${CHALLENGE} in one request"
# A request carrying neither condition key: ForAllValues alone is satisfied by
# an empty set, so only the policy's Null test refuses it.
simulate denied challenge write "the zone in a request naming no record and no type" "$ZONE_ARN" "$WRITE"
mapfile -t CTX < <(record "$CHALLENGE" TXT)
simulate denied challenge write "TXT ${CHALLENGE} in another hosted zone" \
  "arn:aws:route53:::hostedzone/ZOTHERZONE0000" "$WRITE" "${CTX[@]}"
simulate denied challenge "delete or reshape" "the hosted zone" "$ZONE_ARN" \
  "route53:DeleteHostedZone route53:UpdateHostedZoneComment route53:ChangeTagsForResource"
# What certbot itself calls beside the write: it finds the zone by listing,
# then polls its change until Route 53 reports it in sync.
simulate allowed challenge list "the hosted zones" "*" route53:ListHostedZones
simulate allowed challenge read "the status of its change" "arn:aws:route53:::change/C0000000EXAMPLE" route53:GetChange
cr_proved "the challenge role may write the TXT record ${CHALLENGE}, list the zones and read its change, and was refused the apex, www, MX, another TXT name, the origin record itself, a request pairing the challenge with the apex, another type at the challenge name, a request naming no record, another zone and every other zone action"

# ── 3b. The certificate copy's reach ────────────────────────────────────────
# The copy a fresh instance restores the certificate from: the challenge role
# reads and writes those parameters and uses the application key for their
# secrets only, and the application role cannot read them.
read_output KMS_KEY_ARN kms_key_arn
[[ "$KMS_KEY_ARN" =~ ^arn:aws:kms:([a-z0-9-]+):([0-9]{12}):key/ ]] \
  || cr_die "kms_key_arn '${KMS_KEY_ARN}' is not a KMS key ARN; nothing was changed"
REGION="${BASH_REMATCH[1]}" ACCOUNT="${BASH_REMATCH[2]}"
APP_ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/footbag-${TARGET}-app-runtime"
SOURCE_USER_ARN="arn:aws:iam::${ACCOUNT}:user/footbag-${TARGET}-source-profile"
COPY_ARN="arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/footbag-host/${TARGET}/origin-tls"
echo "== What the challenge and application roles may do with the certificate copy"
for part in fullchain privkey account renewal fingerprint; do
  simulate allowed challenge "read and write" "the copy's ${part}" "${COPY_ARN}/${part}" "ssm:GetParameter ssm:PutParameter"
done
for part in fullchain privkey account; do
  simulate allowed challenge "encrypt and decrypt" "the copy's ${part} under the application key" "$KMS_KEY_ARN" \
    "kms:Encrypt kms:GenerateDataKey kms:Decrypt" \
    "ContextKeyName=kms:EncryptionContext:PARAMETER_ARN,ContextKeyValues=${COPY_ARN}/${part},ContextKeyType=string"
  simulate denied application read "the copy's ${part}" "${COPY_ARN}/${part}" ssm:GetParameter
done
OTHER_SECRET="arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/footbag/${TARGET}/secrets/stripe_secret_key"
simulate denied challenge "read or write" "/footbag/${TARGET}/secrets/stripe_secret_key" "$OTHER_SECRET" "ssm:GetParameter ssm:PutParameter"
simulate denied challenge "decrypt" "another parameter's secret under the application key" "$KMS_KEY_ARN" \
  "kms:Encrypt kms:GenerateDataKey kms:Decrypt" \
  "ContextKeyName=kms:EncryptionContext:PARAMETER_ARN,ContextKeyValues=${OTHER_SECRET},ContextKeyType=string"
simulate denied challenge "use" "the application key outside Parameter Store" "$KMS_KEY_ARN" \
  "kms:Encrypt kms:GenerateDataKey kms:Decrypt"
cr_proved "the challenge role may read and write the five copy parameters and use the application key for the copy's secrets alone, and the application role may not read the copy"

# ── 3c. Who may assume the challenge role ───────────────────────────────────
# The simulation above reads the role's own policies, not its trust. The trust
# must name the host's source-profile user and no one else, or another
# principal could act as the role.
echo "== Who may assume the challenge role"
trust="$("$AWS_BIN" iam get-role --role-name "${ROLE_ARN##*/}" \
    --query 'Role.AssumeRolePolicyDocument' --output json 2>&1)" \
  || cr_die "could not read the challenge role's trust: ${trust##*$'\n'}; nothing was changed"
# Every principal the document can name: an ARN, a wildcard, or the unique id
# IAM leaves in place of a principal deleted since.
named="$(grep -oE '"(arn:aws:[^"]*|\*|AROA[A-Z0-9]+|AIDA[A-Z0-9]+)"' <<<"$trust" || [[ $? == 1 ]])"
principals="$(sort -u <<<"${named//\"/}" | tr '\n' ' ')"
principals="${principals# }"
[[ "$principals" == "${SOURCE_USER_ARN} " ]] \
  || cr_die "the challenge role's trust names '${principals% }', not the host's source-profile user ${SOURCE_USER_ARN} alone; nothing was changed"
if grep -qE '"(Condition|NotPrincipal|Deny|Service|Federated|CanonicalUser)"' <<<"$trust"; then
  cr_die "the challenge role's trust carries a condition, a NotPrincipal, a deny or a principal other than an IAM user, which this check does not read; nothing was changed"
fi
cr_proved "only ${SOURCE_USER_ARN##*/} may assume the challenge role"

# ── 4. The confirmation ─────────────────────────────────────────────────────
echo ""
echo "About to issue the origin certificate for ${ORIGIN_HOST} on ${ALIAS}: certbot is"
echo "installed if missing, a rehearsal is issued from Let's Encrypt's staging authority"
echo "and deleted, the real certificate is issued, renewal is scheduled, and nginx is"
echo "restarted once so it serves the certificate on 443. Port 80 keeps serving"
echo "throughout, and CloudFront still reaches the origin over HTTP until the switch"
echo "to https-only, which is a separate step."
echo ""
confirm_from_tty "Type 'APPLY' to issue the origin certificate on production: " "APPLY" \
  || cr_die "not confirmed; nothing was changed"

# ── 5 and 6. Issue, renew, serve, prove ─────────────────────────────────────
# The count goes to the host, which alone knows whether a certificate would
# really be issued: a re-run on one that holds issues nothing, so it is neither
# refused nor warned about.
count_certificates
echo "== Issuing and serving the origin certificate on ${ALIAS}"
rc=0
send_reported "issue" issue || rc=$?
ISSUED="$(marked ISSUED)"
[[ -z "$CERTS_THIS_WEEK" && "$ISSUED" != existing ]] && certificates_unread
(( rc == 0 )) || cr_die "the origin certificate was not issued and served on ${ALIAS}; the report above names where it stopped"
DISK="$(marked FINGERPRINT-DISK)"
SERVED="$(marked FINGERPRINT-SERVED)"
NOT_AFTER="$(marked NOT-AFTER)"
[[ "$ISSUED" == new || "$ISSUED" == existing ]] || cr_die "the host did not say whether it issued a certificate"
[[ -n "$DISK" && -n "$SERVED" ]] || cr_die "the host did not report both the certificate on disk and the one nginx serves"
[[ "$DISK" == "$SERVED" ]] \
  || cr_die "nginx serves a certificate on 443 (${SERVED}) other than the one on disk (${DISK})"
if [[ "$ISSUED" == new ]]; then
  cr_proved "a certificate for ${ORIGIN_HOST} was issued, valid until ${NOT_AFTER:-an unread date}"
else
  cr_proved "the certificate for ${ORIGIN_HOST} already held, valid until ${NOT_AFTER:-an unread date}; nothing was issued"
fi
cr_proved "nginx serves that certificate on 443 (sha256 ${DISK})"
cr_proved "certbot-renew.timer is enabled, and the reload hook reloaded nginx"
[[ "$(marked FINGERPRINT-COPY)" == "$DISK" ]] \
  || cr_die "the host did not report the Parameter Store copy holding the certificate on disk (${DISK}), so a fresh instance would not serve it"
cr_proved "the Parameter Store copy a fresh instance restores from holds that certificate"
cr_unproved "the hop itself: CloudFront still reaches the origin over HTTP until its origin is switched to https-only"
cr_unproved "the expiry alarm: it goes live once origin_cert_days_to_expiry shows datapoints and enable_origin_cert_alarm is set"
cr_finish
