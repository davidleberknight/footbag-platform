#!/usr/bin/env bash
# verify-dress-rehearsal.sh
#
# Proves, through a CloudFront edge address, that during the dress rehearsal
# www.footbag.org serves the platform and the apex answers 301 to www (gate
# OR15). Read-only: it reads one Terraform output, resolves the distribution's
# name to an edge address, and makes plain HTTPS requests that change nothing.
#
# WHY IT EXISTS.
#
# The rehearsal puts the platform behind the real names before the records
# point there, so it can be walked only by sending the real name to an edge
# address by hand (curl --resolve). Done by hand it was a question at the
# sitting; the answer is two requests whose outcome a script can judge, so it
# is judged here and the sitting asks nothing.
#
# What it proves, one row per claim:
#   1. GET https://www.footbag.org/health/live through the edge: 200 and the
#      platform's own liveness answer ("ok":true), which the migration notice
#      in front of www during the window never gives.
#   1b. GET https://www.footbag.org/ through the edge: 200, no Retry-After, and
#      neither the migration notice nor the maintenance page. The liveness path
#      has an edge behaviour of its own with no function, so it alone cannot
#      show what a visitor to www meets.
#   2. GET https://footbag.org/ through the edge: 301 with a Location of
#      https://www.footbag.org/.
#
# WHAT IT REFUSES.
#
#   - A target other than production, the only environment with the real names.
#   - A Terraform output it cannot read, or an empty cloudfront_domain.
#   - A distribution name that resolves to no IPv4 address.
#
# Usage:
#   scripts/verify-dress-rehearsal.sh --target production --profile footbag-operator
#
# Flags:
#   --target production   Required, no default.
#   --profile <p>         AWS profile the Terraform state is read through; else
#                         the identity this run settles and proves.
#
# Test seams: VERIFY_DRESS_REHEARSAL_CURL_BIN, VERIFY_DRESS_REHEARSAL_TERRAFORM_BIN
# and VERIFY_DRESS_REHEARSAL_DIG_BIN replace curl, Terraform and dig. A run using
# any says so on stderr, because a stubbed run proves nothing about the edge.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

TARGET_ENV=""
AWS_PROFILE_ARG=""
usage() { sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET_ENV="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --profile) AWS_PROFILE_ARG="${2:-}"; shift 2 || { cr_error "--profile requires an argument"; exit 2; } ;;
    -h|--help) usage ;;
    *) cr_error "unknown argument: $1"; usage ;;
  esac
done
[[ "$TARGET_ENV" == production ]] || { cr_error "--target production is required: only production has the real names to rehearse (got '${TARGET_ENV}')"; exit 2; }

CURL_BIN="${VERIFY_DRESS_REHEARSAL_CURL_BIN:-curl}"
TF_BIN="${VERIFY_DRESS_REHEARSAL_TERRAFORM_BIN:-terraform}"
DIG_BIN="${VERIFY_DRESS_REHEARSAL_DIG_BIN:-dig}"
for seam in VERIFY_DRESS_REHEARSAL_CURL_BIN VERIFY_DRESS_REHEARSAL_TERRAFORM_BIN VERIFY_DRESS_REHEARSAL_DIG_BIN; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the edge." >&2
done

if [[ -n "$AWS_PROFILE_ARG" ]]; then
  export AWS_PROFILE="$AWS_PROFILE_ARG"
else
  aws_profile_ensure || cr_die "no AWS identity to read the Terraform state with (the reason is printed above)"
fi

WORK_DIR="$(mktemp -d /tmp/footbag-verify-dress-rehearsal.XXXXXX)"
cr_cleanup rm -rf "$WORK_DIR"

TF_DIR="${REPO_ROOT}/terraform/${TARGET_ENV}"
if ! CLOUDFRONT_DOMAIN="$("$TF_BIN" -chdir="$TF_DIR" output -raw cloudfront_domain 2> "${WORK_DIR}/tf.err")"; then
  cr_die "could not read the Terraform output cloudfront_domain from ${TF_DIR}: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/tf.err" | tail -n 1 || [[ $? == 1 ]])"
fi
[[ -n "$CLOUDFRONT_DOMAIN" ]] || cr_die "cloudfront_domain is empty in ${TF_DIR}: the distribution is not applied"

EDGE="$("$DIG_BIN" +short A "$CLOUDFRONT_DOMAIN" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || [[ $? == 1 ]])"
[[ -n "$EDGE" ]] || cr_die "${CLOUDFRONT_DOMAIN} resolves to no IPv4 edge address"

echo "Dress rehearsal through edge ${EDGE} (${CLOUDFRONT_DOMAIN})"

# fetch <name> <host> <path>: one GET of https://<host><path> sent to the edge
# address; status in CODE, headers in <name>.headers, body in <name>.body.
CODE=""
fetch() {
  local name="$1" host="$2" path="$3"
  CODE=""
  if ! CODE="$("$CURL_BIN" -sS --max-time 30 --resolve "${host}:443:${EDGE}" \
      -o "${WORK_DIR}/${name}.body" -D "${WORK_DIR}/${name}.raw" -w '%{http_code}' \
      "https://${host}${path}" 2> "${WORK_DIR}/${name}.err")"; then
    cr_error "could not request https://${host}${path} through ${EDGE}: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/${name}.err" | tail -n 1 || [[ $? == 1 ]])"
    CODE="000"
  fi
  touch "${WORK_DIR}/${name}.raw" "${WORK_DIR}/${name}.body"
  tr -d '\r' < "${WORK_DIR}/${name}.raw" > "${WORK_DIR}/${name}.headers"
}

failures=0
pass() { printf '  PASS  %-44s %s\n' "$1" "$2"; }
fail() { printf '  FAIL  %-44s %s\n' "$1" "$2"; cr_error "claim $1: $2"; failures=$((failures + 1)); }

fetch www www.footbag.org /health/live
if [[ "$CODE" == 200 ]] && grep -q '"ok":[[:space:]]*true' "${WORK_DIR}/www.body"; then
  pass "1 www serves the platform" "200 and the platform's liveness answer"
else
  fail "1 www serves the platform" "got ${CODE}, body: $(head -c 120 "${WORK_DIR}/www.body")"
fi

# The liveness path above has its own edge behaviour with no function on it, so
# it answers the platform even while www's pages serve the migration notice or
# the maintenance page. The page a visitor meets is read as well, and judged
# against those two pages' own headings, taken from their sources here.
page_heading() {
  sed -n 's:.*<h1>\(.*\)</h1>.*:\1:p' "$1" | head -n 1
}
NOTICE_HEADING="$(page_heading "${REPO_ROOT}/terraform/production/cloudfront-functions/apex-redirect.js")"
MAINTENANCE_HEADING="$(page_heading "${REPO_ROOT}/terraform/production/maintenance-page/maintenance.html")"
[[ -n "$NOTICE_HEADING" && -n "$MAINTENANCE_HEADING" ]] \
  || cr_die "could not read the notice or maintenance page heading from terraform/production, so www's page cannot be judged"

fetch wwwroot www.footbag.org /
retry_after="$({ grep -i '^retry-after:' "${WORK_DIR}/wwwroot.headers" || [[ $? == 1 ]]; } | tail -n 1)"
if [[ "$CODE" != 200 ]]; then
  fail "1b www's page is the platform's" "got ${CODE}"
elif [[ -n "$retry_after" ]]; then
  fail "1b www's page is the platform's" "200 carrying ${retry_after}"
elif grep -qF "$NOTICE_HEADING" "${WORK_DIR}/wwwroot.body"; then
  fail "1b www's page is the platform's" "it is the migration notice"
elif grep -qF "$MAINTENANCE_HEADING" "${WORK_DIR}/wwwroot.body"; then
  fail "1b www's page is the platform's" "it is the maintenance page"
else
  pass "1b www's page is the platform's" "200, no retry-after, neither the notice nor the maintenance page"
fi

fetch apex footbag.org /
location="$({ grep -i '^location:' "${WORK_DIR}/apex.headers" || [[ $? == 1 ]]; } | tail -n 1 | sed 's/^[^:]*:[[:space:]]*//; s/[[:space:]]*$//')"
if [[ "$CODE" == 301 && "$location" == https://www.footbag.org/ ]]; then
  pass "2 the apex answers 301 to www" "301 ${location}"
else
  fail "2 the apex answers 301 to www" "got ${CODE} ${location:-with no Location}"
fi

if (( failures > 0 )); then
  cr_unproved "the dress rehearsal through ${EDGE}: ${failures} claim(s) failed"
  cr_finish
fi
echo "DRESS REHEARSAL PASSED: www serves the platform and the apex answers 301 to www, through edge ${EDGE}."
cr_proved "www.footbag.org serves the platform and footbag.org answers 301 to www, through CloudFront edge ${EDGE}"
cr_finish
