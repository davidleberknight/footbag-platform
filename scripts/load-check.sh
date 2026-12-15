#!/usr/bin/env bash
# load-check.sh
#
# The staging load check, as one command. It is what the go-live gate index
# means by "one representative load run on staging", and it is the measurement
# the origin-latency alarm threshold is calibrated from.
#
# WHY IT EXISTS.
# The CloudFront origin-latency alarm fires on p95 OriginLatency above 2000 ms
# sustained across two five-minute periods, counting only a period with at least
# 10 origin requests, and the origin-spike alarm fires on more than 5,000
# requests in each of two five-minute periods, which is 1,000 a minute.
# Both exist in both environments. A threshold nothing has measured is a
# monitoring precondition the go/no-go walk cannot honestly check, so this
# script produces the baseline both of them rest on.
#
# WHAT IT MEASURES, AND WHY BOTH HALVES ARE NEEDED.
# The client-side half is what a member experiences: latency percentiles and the
# error rate over a real request mix. The CloudWatch half is what the alarm
# itself sees, read at the alarm's own metric, statistic and period. Only the
# second half can calibrate a threshold, because a stopwatch on the operator's
# laptop measures their home connection as well as the platform; only the first
# half can say whether the site was usable while it happened. A run reports both.
#
# PRODUCTION, BEFORE LAUNCH ONLY.
# The readiness run records one load baseline on production itself, the
# instance and distribution the alarms will watch after launch. It runs only
# while the production-live marker reads exactly false, read before the host or
# any address is reached, so no run sends synthetic traffic once members are
# using the site. Production mounts no persona harness, so no session is minted
# there and the signed-in page is left out of the mix; the run says so, and the
# staging run remains the measurement of that page.
#
# WHAT IT REFUSES.
#   - production once it is live, or while its live marker cannot be read or
#     reads anything but false.
#   - a run whose scenario paths do not all answer 200. A baseline averaged over
#     a 404 is not a baseline, and 404s are fast, so the damage is silent.
#
# WHY IT ASKS NOTHING.
# This run writes almost nothing: on staging one persona session is minted,
# which is one audit row, and every other request is a read; on production
# nothing is written at all. The environment it can reach is fixed by --target
# and, on production, by the live marker rather than by a prompt, and a prompt
# typed on every iteration of a twenty-minute measurement stops being read.
#
# The address loaded is the one the target host records it serves, asked of the
# host after it confirms which environment it is, so a run needs that host's sudo
# password. On staging it arrives on stdin, the file the shared rule names for
# the account the alias connects as; a run started without the redirect names
# it. Production's is never filed: the run asks for it once at the terminal. A
# re-read of an earlier window reaches no host and takes no password.
#
# Usage:
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/load-check.sh --target staging
#   bash scripts/load-check.sh --target production
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/load-check.sh --target staging --duration 300 --concurrency 3
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/load-check.sh --target staging --preflight-only
#   scripts/load-check.sh --target staging --read-back-only \
#       --window-start 2026-09-13T04:00:00Z --window-end 2026-09-13T04:20:00Z
#
# Flags:
#   --target <env>            staging, or production before launch (required,
#                             no default).
#   --duration <seconds>      Length of the timed run (default 1200, so the run
#                             covers four consecutive five-minute CloudWatch
#                             periods, which is what the alarm evaluates).
#   --concurrency <n>         Simultaneous request workers (default 5, set to
#                             the association's expected readership rather than
#                             to a stress level).
#   --persona <slug>          Persona to sign in as for the member page
#                             (default t1_paid, an ordinary paid member).
#                             Staging only: production has no personas.
#   --profile <p>             AWS profile; else the identity this run settles
#                             and proves.
#   --settle-seconds <n>      Wait before reading CloudWatch back (default 360).
#                             CloudFront publishes a period some minutes after it
#                             closes, so reading immediately reports a window
#                             that is still filling.
#   --preflight-only          Check every scenario path answers 200 and stop.
#   --read-back-only          Skip the run and re-read a window measured
#                             earlier; requires --window-start and --window-end.
#   --window-start <iso>      UTC instant, e.g. 2026-09-13T04:00:00Z.
#   --window-end <iso>        UTC instant.
#
# Test seams (CI only; operators never set these): FOOTBAG_LOADCHECK_AWS_BIN,
# FOOTBAG_LOADCHECK_TERRAFORM_BIN, FOOTBAG_LOADCHECK_CURL_BIN and
# FOOTBAG_LOADCHECK_DRIVER replace the aws CLI, terraform, curl and the request
# driver. A run using any of them says so on stderr, because this script exists
# to produce a measurement and a stubbed measurement is worth nothing.
#
# Exit: 0 measured, 1 the run or the preflight failed, 2 usage error.
set -euo pipefail

TARGET=""
DURATION=1200
CONCURRENCY=5
PERSONA="t1_paid"
BASE_URL=""
PROFILE=""
SETTLE_SECONDS=360
PREFLIGHT_ONLY=0
READ_BACK_ONLY=0
WINDOW_START=""
WINDOW_END=""

# CloudFront metrics are published in us-east-1 whatever the distribution
# serves, so an operator whose ambient region is elsewhere would otherwise read
# an empty series off a perfectly healthy distribution.
REGION="us-east-1"

# Every instant this script prints or passes is UTC. The AWS CLI renders
# timestamps in the caller's local zone, so an operator in a non-UTC zone would
# otherwise read a period list whose times do not line up with the UTC window
# printed above it, and conclude the run measured the wrong hours.
export TZ=UTC

AWS_BIN="${FOOTBAG_LOADCHECK_AWS_BIN:-aws}"
TERRAFORM_BIN="${FOOTBAG_LOADCHECK_TERRAFORM_BIN:-terraform}"
CURL_BIN="${FOOTBAG_LOADCHECK_CURL_BIN:-curl}"
DRIVER="${FOOTBAG_LOADCHECK_DRIVER:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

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
    --duration)
      DURATION="${2:-}"
      shift 2 || { echo "ERROR: --duration requires an argument" >&2; exit 2; }
      ;;
    --concurrency)
      CONCURRENCY="${2:-}"
      shift 2 || { echo "ERROR: --concurrency requires an argument" >&2; exit 2; }
      ;;
    --persona)
      PERSONA="${2:-}"
      shift 2 || { echo "ERROR: --persona requires an argument" >&2; exit 2; }
      ;;
    --profile)
      PROFILE="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --settle-seconds)
      SETTLE_SECONDS="${2:-}"
      shift 2 || { echo "ERROR: --settle-seconds requires an argument" >&2; exit 2; }
      ;;
    --window-start)
      WINDOW_START="${2:-}"
      shift 2 || { echo "ERROR: --window-start requires an argument" >&2; exit 2; }
      ;;
    --window-end)
      WINDOW_END="${2:-}"
      shift 2 || { echo "ERROR: --window-end requires an argument" >&2; exit 2; }
      ;;
    --preflight-only) PREFLIGHT_ONLY=1; shift ;;
    --read-back-only) READ_BACK_ONLY=1; shift ;;
    --help|-h) usage ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage ;;
  esac
done

# No default target. Which environment takes the traffic is exactly the
# decision this script must not make on an operator's behalf; production is
# further held to before launch by the marker read below.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
require_target "$TARGET" staging production || exit 2

for pair in "DURATION:$DURATION" "CONCURRENCY:$CONCURRENCY" "SETTLE_SECONDS:$SETTLE_SECONDS"; do
  name="${pair%%:*}"
  value="${pair#*:}"
  flag="--$(echo "$name" | tr '[:upper:]_' '[:lower:]-')"
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "ERROR: ${flag} must be a whole number (got '${value}')" >&2
    exit 2
  fi
done

if (( DURATION < 1 )) || (( CONCURRENCY < 1 )); then
  echo "ERROR: --duration and --concurrency must both be at least 1" >&2
  exit 2
fi

if (( READ_BACK_ONLY == 1 )) && { [[ -z "$WINDOW_START" ]] || [[ -z "$WINDOW_END" ]]; }; then
  echo "ERROR: --read-back-only requires --window-start and --window-end" >&2
  exit 2
fi

if [[ -n "$PROFILE" ]]; then
  export AWS_PROFILE="$PROFILE"
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile.
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  aws_profile_ensure || exit 1
fi

if [[ -n "${FOOTBAG_LOADCHECK_AWS_BIN:-}${FOOTBAG_LOADCHECK_TERRAFORM_BIN:-}${FOOTBAG_LOADCHECK_CURL_BIN:-}${FOOTBAG_LOADCHECK_DRIVER:-}" ]]; then
  echo "SYNTHETIC: a test seam is in use -- this run proves nothing about the estate." >&2
fi

# Production takes traffic only before launch. The marker is read before the
# host or any address is reached; only the exact pre-launch value lets the run
# go on, and a failed read is never taken to mean pre-launch. A re-read of an
# earlier window sends no traffic, so it needs no marker.
if [[ "$TARGET" == "production" && "$READ_BACK_ONLY" == "0" ]]; then
  if ! MARKER="$("$AWS_BIN" ssm get-parameter --name /footbag/production/app/production_live \
    --region "$REGION" --query 'Parameter.Value' --output text 2>&1)"; then
    echo "ERROR: could not read the production-live marker: ${MARKER}" >&2
    echo "       A load run reaches production only before launch, and that cannot be" >&2
    echo "       established. Nothing was sent." >&2
    exit 1
  fi
  if [[ "$MARKER" != "false" ]]; then
    echo "ERROR: the production-live marker reads '${MARKER}', not 'false': production is" >&2
    echo "       live or its state is unknown, and synthetic traffic reaches it only" >&2
    echo "       before launch. Nothing was sent." >&2
    exit 1
  fi
  echo "The production-live marker reads 'false': before launch."
fi

# One handler, installed once. A second `trap` call replaces the first, so a
# later step adding its own would silently drop this one.
COOKIE_JAR=""
cleanup() {
  local rc=$?
  if [[ -n "$COOKIE_JAR" && -f "$COOKIE_JAR" ]]; then
    shred -u "$COOKIE_JAR" 2>/dev/null || rm -f "$COOKIE_JAR"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

# The address is the one the target host records it serves (its
# PUBLIC_BASE_URL), asked of the host once it has confirmed which environment
# it is, so the traffic lands on the site the host says is its own and on no
# other. A re-read of an earlier window sends no traffic and needs no address,
# so it reaches no host.
ALIAS="footbag-${TARGET}"
if (( READ_BACK_ONLY == 0 )); then
  require_operator_stdin "scripts/load-check.sh --target ${TARGET}" "$ALIAS" "$TARGET" || exit 1
  require_ssh_alias "$ALIAS" || exit 1
  require_host_is "$ALIAS" "$TARGET" || exit 1
  BASE_URL="${HOST_PUBLIC_BASE_URL%/}"
  if [[ -z "$BASE_URL" ]]; then
    echo "ERROR: ${ALIAS} records no PUBLIC_BASE_URL, so there is no address to load." >&2
    echo "       The deploy syncs it from Terraform: deploy ${TARGET}, then re-run." >&2
    exit 1
  fi
fi

if ! DISTRIBUTION_ID="$("$TERRAFORM_BIN" -chdir="${REPO_ROOT}/terraform/${TARGET}" \
  output -raw cloudfront_distribution_id)"; then
  echo "ERROR: Terraform could not read cloudfront_distribution_id (reason above), so the alarm's own metric cannot be read." >&2
  exit 1
fi

# The report outlives the run by design, because the operator reads it
# afterwards, so it is not on the trap. It is reclaimed by the session sweep in
# tests/global-setup.ts instead, which skips anything touched in the last two
# hours: long enough to read, short enough that the reports do not accumulate.
REPORT_DIR="$(mktemp -d -t footbag-loadcheck-XXXXXX)"

# Reads back exactly what the alarms read: OriginLatency at the latency alarm's
# p95, alongside p90 and p99 so a threshold can be argued about, and Requests at
# the origin-spike alarm's Sum, both at the alarms' own five-minute period, over
# the window the run occupied.
read_back() {
  local start="$1" end="$2"

  if [[ -z "$DISTRIBUTION_ID" ]]; then
    echo "ERROR: no distribution id available, so the alarm's own metric was not read." >&2
    return 1
  fi

  echo "What the alarm's metric saw, ${start} to ${end} (five-minute periods):"
  "$AWS_BIN" cloudwatch get-metric-statistics \
    --namespace AWS/CloudFront --metric-name OriginLatency \
    --dimensions "Name=DistributionId,Value=${DISTRIBUTION_ID}" Name=Region,Value=Global \
    --start-time "$start" --end-time "$end" \
    --period 300 --extended-statistics p90 p95 p99 \
    --region "$REGION" --output json > "${REPORT_DIR}/origin-latency.json"

  jq -r '
    (.Datapoints | sort_by(.Timestamp))[]
    | "  \(.Timestamp)  p90 \(.ExtendedStatistics.p90 | floor) ms   p95 \(.ExtendedStatistics.p95 | floor) ms   p99 \(.ExtendedStatistics.p99 | floor) ms"
  ' "${REPORT_DIR}/origin-latency.json"

  local worst
  worst="$(jq -r '[.Datapoints[].ExtendedStatistics.p95] | if length == 0 then "none" else (max | floor | tostring) end' \
    "${REPORT_DIR}/origin-latency.json")"

  "$AWS_BIN" cloudwatch get-metric-statistics \
    --namespace AWS/CloudFront --metric-name Requests \
    --dimensions "Name=DistributionId,Value=${DISTRIBUTION_ID}" Name=Region,Value=Global \
    --start-time "$start" --end-time "$end" \
    --period 300 --statistics Sum \
    --region "$REGION" --output json > "${REPORT_DIR}/requests.json"

  "$AWS_BIN" cloudwatch get-metric-statistics \
    --namespace AWS/CloudFront --metric-name 5xxErrorRate \
    --dimensions "Name=DistributionId,Value=${DISTRIBUTION_ID}" Name=Region,Value=Global \
    --start-time "$start" --end-time "$end" \
    --period 300 --statistics Average \
    --region "$REGION" --output json > "${REPORT_DIR}/5xx-rate.json"

  echo
  echo "  requests in window   $(jq -r '[.Datapoints[].Sum] | add // 0 | floor' "${REPORT_DIR}/requests.json")"
  echo "  worst 5xx rate       $(jq -r '[.Datapoints[].Average] | if length == 0 then 0 else max end' "${REPORT_DIR}/5xx-rate.json")%"
  echo
  if [[ "$worst" == "none" ]]; then
    echo "  highest five-minute p95 origin latency: none (no datapoints)"
    WARNINGS+=("OriginLatency returned no datapoints for ${start} to ${end}, so nothing was measured against the alarm's threshold. CloudFront may not have published the closing period yet; re-read this window later.")
  else
    echo "  highest five-minute p95 origin latency: ${worst} ms"
  fi
  echo "  the deployed alarm fires at 2000 ms, two consecutive periods,"
  echo "  each with at least 10 origin requests."
  echo
}

# Problems the read-back met that do not fail the run, listed once at the end
# so a window that measured nothing never reads like one that measured well.
WARNINGS=()
list_warnings() {
  (( ${#WARNINGS[@]} )) || return 0
  echo "Warnings:"
  local w
  for w in "${WARNINGS[@]}"; do
    echo "  WARNING: ${w}"
  done
  echo
}

if (( READ_BACK_ONLY == 1 )); then
  read_back "$WINDOW_START" "$WINDOW_END"
  list_warnings
  echo "Reports: ${REPORT_DIR}"
  exit 0
fi

# On staging, one session, minted once and reused. Each persona switch writes an
# audit row, so minting per request would put thousands of rows into staging's
# audit log to measure something that does not need them. Production mounts no
# persona harness, so it measures the anonymous paths only.
if [[ "$TARGET" == "staging" ]]; then
  COOKIE_JAR="$(umask 077 && mktemp -t footbag-loadcheck-cookies-XXXXXX)"
  MEMBER_PATH="/members/${PERSONA}"
  if ! "$CURL_BIN" -sS -o /dev/null -c "$COOKIE_JAR" "${BASE_URL}/dev/switch?as=${PERSONA}"; then
    echo "ERROR: could not mint a session for persona '${PERSONA}' at ${BASE_URL}." >&2
    echo "       The persona harness is mounted in staging only, and the personas" >&2
    echo "       must have been seeded: ./deploy_to_aws.sh --seed-test-personas" >&2
    exit 1
  fi
  SCENARIO_ARGS=(--cookie-file "$COOKIE_JAR" --member-path "$MEMBER_PATH")
else
  SCENARIO_ARGS=(--anonymous-only)
  echo "Production has no persona harness, so the signed-in page is not measured;"
  echo "the staging run is the measurement of that page."
fi

run_driver() {
  if [[ -n "$DRIVER" ]]; then
    $DRIVER "$@"
  else
    npx tsx "${SCRIPT_DIR}/loadCheck.ts" "$@"
  fi
}

echo "Load check against ${TARGET}: ${BASE_URL}"
echo "Preflight, one request per scenario path:"
if ! run_driver --base-url "$BASE_URL" "${SCENARIO_ARGS[@]}" --preflight; then
  exit 1
fi
echo

if (( PREFLIGHT_ONLY == 1 )); then
  echo "Preflight only: every scenario path answers 200. Nothing was measured."
  exit 0
fi

WINDOW_START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "Running ${DURATION}s at concurrency ${CONCURRENCY}, from ${WINDOW_START}."
echo

if ! run_driver --base-url "$BASE_URL" "${SCENARIO_ARGS[@]}" --duration "$DURATION" \
  --concurrency "$CONCURRENCY" --out "${REPORT_DIR}/client-side.json"; then
  echo "ERROR: the run failed. Nothing measured." >&2
  exit 1
fi

WINDOW_END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo
echo "Window: ${WINDOW_START} to ${WINDOW_END}"
echo

if (( SETTLE_SECONDS > 0 )); then
  echo "Waiting ${SETTLE_SECONDS}s for CloudFront to publish the closing period."
  sleep "$SETTLE_SECONDS"
  echo
fi

read_back "$WINDOW_START" "$WINDOW_END"
list_warnings

echo "Reports: ${REPORT_DIR}"
echo "Re-read this same window later with:"
echo "  scripts/load-check.sh --target ${TARGET} --read-back-only \\"
echo "    --window-start ${WINDOW_START} --window-end ${WINDOW_END}"
