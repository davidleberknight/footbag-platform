#!/usr/bin/env bash
# verify-origin-fence.sh -- prove the origin answers only through CloudFront.
#
# WHY THIS EXISTS.
#
# The host's static address and its origin name are public, so CloudFront is not
# the only road to nginx. Three layers close the others: the Lightsail firewall
# admits only CloudFront's own ranges, nginx closes any request that does not
# carry the shared origin header, and Express never sees one that is closed. A
# deploy's smoke proves the front door works; nothing else proved the side doors
# are shut, and a fence that also shut the front door would look the same from
# outside as one that works. So every refusal here stands beside a read that
# must succeed:
#
#   1. Through CloudFront, /health/ready answers 200. Without this the refusals
#      below could be a host that answers nobody.
#   2. From this workstation, straight at the static address on 80 and 443, and
#      at the origin name once it exists, no HTTP answer comes back at all.
#   3. On the host, past the firewall, nginx answers its own liveness path and
#      closes /health/ready without the header and with a wrong one (the
#      origin-fence diagnostic, run through scripts/host-diagnostics.sh). This
#      is what separates a working gate from a firewall standing in front of an
#      open one.
#   4. In Lightsail, the firewall's rules for 80 and 443 admit no IPv6 range.
#      The host is dual-stack and the probes in 2 go to its IPv4 address, so
#      an IPv6 range there would open the origin with every probe still fenced.
#
# WHAT IT REFUSES TO DO.
#
#   - Run without --target, or for any target but staging or production.
#   - Count a timeout, a refused connection or a reset as an answer, or any HTTP
#     status, even an error page, as a refusal: from outside, a fenced origin
#     says nothing at all.
#   - Count a probe that never reached the address, such as a name that does
#     not resolve, as fenced.
#   - Report done when the positive read fails, whatever the refusals said.
#   - Count a firewall whose rules could not be read as admitting no IPv6 range.
#
# It changes nothing anywhere. The host read takes staging's host sudo password
# from the operator credential file, as every host diagnostic does; production's
# is asked for once at the terminal, or handed on by a calling run. The firewall
# read runs as whichever AWS identity the shell carries, or the operator's
# profile when it carries none, and says on stderr which.
#
# Usage:
#   bash scripts/verify-origin-fence.sh --target production
#
# Flags:
#   --target <staging|production>  Required, no default.
#
# Exit: 0 every read proved; 1 any read failed or answered; 2 usage error.
#
# Test seams (CI only), each announced on stderr:
#   VERIFY_ORIGIN_FENCE_CURL_BIN   replaces curl
#   VERIFY_ORIGIN_FENCE_HOST_DIAG  replaces scripts/host-diagnostics.sh
#   TF_OUTPUT_BIN                  replaces terraform (scripts/lib/terraform-output.sh)
#   VERIFY_ORIGIN_FENCE_AWS_BIN    replaces the aws CLI for the firewall read
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"

TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done
require_target "$TARGET" staging production || exit 2

CURL="${VERIFY_ORIGIN_FENCE_CURL_BIN:-curl}"
HOST_DIAG="${VERIFY_ORIGIN_FENCE_HOST_DIAG:-${SCRIPT_DIR}/host-diagnostics.sh}"
[[ -n "${VERIFY_ORIGIN_FENCE_CURL_BIN:-}" ]] \
  && echo "== NOTE: VERIFY_ORIGIN_FENCE_CURL_BIN replaces curl for this run (${CURL})." >&2
[[ -n "${VERIFY_ORIGIN_FENCE_HOST_DIAG:-}" ]] \
  && echo "== NOTE: VERIFY_ORIGIN_FENCE_HOST_DIAG replaces the host diagnostics for this run (${HOST_DIAG})." >&2
[[ "${TF_OUTPUT_BIN:-terraform}" != terraform ]] \
  && echo "== NOTE: TF_OUTPUT_BIN replaces terraform for this run (${TF_OUTPUT_BIN})." >&2
AWS_BIN="${VERIFY_ORIGIN_FENCE_AWS_BIN:-aws}"
[[ -n "${VERIFY_ORIGIN_FENCE_AWS_BIN:-}" ]] \
  && echo "== NOTE: VERIFY_ORIGIN_FENCE_AWS_BIN replaces the aws CLI for this run (${AWS_BIN})." >&2

# Production's host password is asked for here, once, before anything is read,
# so a run that cannot have it costs nothing; the host read below is handed it.
# A calling run that already holds it hands it on instead. Staging's diagnostics
# read their own file.
if [[ "$TARGET" == production ]]; then
  operator_password_acquire "footbag-production" \
    || cr_die "the host read needs the production host sudo password; nothing was read"
fi

TF_DIR="terraform/${TARGET}"

tf_output_read "$TF_DIR" cloudfront_domain \
  || cr_die "could not read cloudfront_domain from ${TF_DIR}: ${TF_OUTPUT_ERROR:-no reason given}"
CF_DOMAIN="$TF_OUTPUT_VALUE"
[[ -n "$CF_DOMAIN" ]] || cr_die "${TF_DIR} output cloudfront_domain is empty; apply that tree before reading the fence"
tf_output_read "$TF_DIR" lightsail_static_ip \
  || cr_die "could not read lightsail_static_ip from ${TF_DIR}: ${TF_OUTPUT_ERROR:-no reason given}"
STATIC_IP="$TF_OUTPUT_VALUE"
[[ "$STATIC_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
  || cr_die "${TF_DIR} output lightsail_static_ip is not an IPv4 address: '${STATIC_IP}'"
# The origin name exists only once its record is on; until then it reads empty.
ORIGIN_HOST=""
if tf_output_read "$TF_DIR" origin_hostname; then
  ORIGIN_HOST="$TF_OUTPUT_VALUE"
else
  cr_die "could not read origin_hostname from ${TF_DIR}: ${TF_OUTPUT_ERROR:-no reason given}"
fi

# probe <url> [curl args...]: prints "<http code> <curl exit>".
probe() {
  local url="$1" code rc=0; shift
  code="$("$CURL" -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" "$url")" || rc=$?
  printf '%s %s' "${code:-000}" "$rc"
}

echo "== 1. Through CloudFront (must answer)"
read -r code rc <<<"$(probe "https://${CF_DOMAIN}/health/ready")"
POSITIVE=0
if [[ "$code" == "200" ]]; then
  echo "  OK   https://${CF_DOMAIN}/health/ready answered 200"
  cr_proved "CloudFront serves the origin (https://${CF_DOMAIN}/health/ready answered 200)"
  POSITIVE=1
else
  echo "  FAIL https://${CF_DOMAIN}/health/ready answered ${code} (curl exit ${rc})"
  cr_error "CloudFront did not serve the origin (https://${CF_DOMAIN}/health/ready answered ${code}, curl exit ${rc}), so no refusal below can be told from a host that answers nobody"
fi

echo "== 2. Straight at the origin from here (must not answer)"
DIRECT=("http://${STATIC_IP}/health/ready" "https://${STATIC_IP}/health/ready")
if [[ -n "$ORIGIN_HOST" ]]; then
  DIRECT+=("http://${ORIGIN_HOST}/health/ready" "https://${ORIGIN_HOST}/health/ready")
else
  echo "  (no origin name yet: origin_hostname is empty, so only the static address is read)"
  cr_unproved "the origin name: no origin record yet, so only the static address was read directly"
fi
# A fence shows as one of these curl exits: refused (7), timed out (28), TLS
# handshake failed (35), empty reply (52) or receive failure (56). Any other
# failure, such as a name that does not resolve (6) or a bad URL (3), means the
# probe never reached the origin, so it proves nothing about the fence.
fenced_exit() { [[ "$1" =~ ^(7|28|35|52|56)$ ]]; }
DIRECT_FAILS=0
for url in "${DIRECT[@]}"; do
  read -r code rc <<<"$(probe "$url" -k)"
  if [[ "$code" == "000" ]] && fenced_exit "$rc"; then
    echo "  OK   ${url}: no answer (curl exit ${rc})"
  elif [[ "$code" == "000" ]]; then
    echo "  FAIL ${url}: curl exit ${rc}, not a fenced connection"
    cr_error "the direct probe of ${url} ended with curl exit ${rc}, which is not a fenced connection"
    DIRECT_FAILS=$(( DIRECT_FAILS + 1 ))
  else
    echo "  FAIL ${url}: answered ${code}"
    cr_error "the origin answered a direct request: ${url} gave ${code}"
    DIRECT_FAILS=$(( DIRECT_FAILS + 1 ))
  fi
done
(( DIRECT_FAILS == 0 )) && cr_proved "no direct request to the origin got an answer (${#DIRECT[@]} read)"

echo "== 3. On the host, past the firewall (nginx must close it)"
HOST_OUT="$(mktemp "${TMPDIR:-/tmp}/footbag-origin-fence.XXXXXX")"
cr_cleanup rm -f "$HOST_OUT"
HOST_RC=0
if [[ "$TARGET" == production ]]; then
  FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$HOST_DIAG" --target "$TARGET" origin-fence \
    < <(printf '%s\n' "$SUDO_PASS") >"$HOST_OUT" 2>&1 || HOST_RC=$?
else
  bash "$HOST_DIAG" --target "$TARGET" origin-fence >"$HOST_OUT" 2>&1 || HOST_RC=$?
fi
sed 's/^/  /' "$HOST_OUT"
# The verdict is the diagnostic's own last word and its exit together: either
# alone could be a run cut short.
if (( HOST_RC == 0 )) && grep -qx 'FENCE VERDICT OK' "$HOST_OUT" \
   && ! grep -q '^FENCE FAIL' "$HOST_OUT"; then
  cr_proved "on the host, nginx answers its liveness path and closes a request without the origin header or with a wrong one"
else
  while IFS= read -r line; do
    cr_error "host: ${line#FENCE FAIL }"
  done < <(grep '^FENCE FAIL' "$HOST_OUT" || [[ $? == 1 ]])
  cr_error "the on-host origin gate read did not pass (exit ${HOST_RC})"
fi
# Before the origin name exists nothing need listen on 443; once it does,
# CloudFront reaches the origin there, so an empty listener is a broken origin.
if grep -q '^FENCE NOTE' "$HOST_OUT"; then
  if [[ -n "$ORIGIN_HOST" ]]; then
    cr_error "nothing listens on 443 on the host although the origin name ${ORIGIN_HOST} exists"
  else
    cr_unproved "the TLS listener on the host: nothing listens on 443 yet"
  fi
fi

echo "== 4. The firewall's web ports (must admit no IPv6 range)"
# The host is dual-stack, and every direct probe above goes to its IPv4
# address, so a web port admitting an IPv6 range would leave the origin open
# around CloudFront with every probe still fenced. The rules are read from
# Lightsail, from stdout alone, so a notice the CLI prints beside a
# successful answer never reaches jq.
aws_profile_ensure || cr_die "no AWS identity to read the firewall with"
[[ -n "${AWS_IDENTITY_ARN:-}" ]] || aws_identity_resolve "${AWS_PROFILE:-}" \
  || cr_die "the AWS identity could not be resolved, so the firewall was not read"
tf_instance_name "$TARGET" || cr_die "could not read the ${TARGET} web instance from ${TF_DIR}, so the firewall was not read"
INSTANCE="$TF_INSTANCE_NAME"
PS_CALL=(lightsail get-instance-port-states --region us-east-1 --instance-name "$INSTANCE" --output json)
if ! STATES="$("$AWS_BIN" "${PS_CALL[@]}" 2>/dev/null)"; then
  if PS_ERR="$("$AWS_BIN" "${PS_CALL[@]}" 2>&1 >/dev/null)"; then
    PS_ERR="the read failed, then succeeded when repeated"
  fi
  cr_die "the port-state read of ${INSTANCE} failed: $(tail -n 1 <<<"$PS_ERR")"
fi
V6_OPEN="$(jq -r '
  .portStates[]
  | select(((.protocol // "tcp") | ascii_downcase) as $pr | $pr == "tcp" or $pr == "all")
  | . as $r | (80, 443) as $p | select($r.fromPort <= $p and $r.toPort >= $p)
  | ($r.ipv6Cidrs // [])[] | "\($p)\t\(.)"' <<<"$STATES" 2>&1)" \
  || cr_die "the port-state read of ${INSTANCE} returned nothing that could be parsed: $(tail -n 1 <<<"$V6_OPEN")"
if [[ -z "$V6_OPEN" ]]; then
  echo "  OK   ports 80 and 443 admit no IPv6 range"
  cr_proved "the firewall admits no IPv6 range on 80 or 443 of ${INSTANCE}"
else
  while IFS=$'\t' read -r port range; do
    echo "  FAIL port ${port} admits ${range}"
    cr_error "port ${port} admits the IPv6 range ${range}: the origin is reachable around CloudFront over IPv6"
  done < <(LC_ALL=C sort -u <<<"$V6_OPEN")
fi

(( POSITIVE )) || cr_unproved "the refusals as a fence: the positive read through CloudFront failed"
cr_finish
