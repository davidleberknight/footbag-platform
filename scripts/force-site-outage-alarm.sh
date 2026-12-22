#!/usr/bin/env bash
# force-site-outage-alarm.sh -- make production's outage alarms fire on a real
# outage, and clear, before go-live.
#
# WHY THIS EXISTS.
#
# The distribution's 5xx alarm, the outside availability check's alarm and the
# web container's health alarm are the ones that say the site is down. Setting
# their state by hand proves only that a notice is delivered, not that each is
# bound to the distribution, health check and container it should be. Before
# go-live nobody is served by production, so a brief real outage is harmless:
# the web container is stopped, the edge answers 503 for every request, and all
# three alarms must fire; the stack is then restarted and all three must clear.
#
# The database is not touched. Stopping the web container shuts it down the
# way every deploy does, finishing its requests, checkpointing the write-ahead
# log and closing the database; the worker keeps running, and the backup is a
# timer on the host itself, outside the containers, so it carries on.
#
# WHAT IT DOES, in order:
#
#   1. Proves the host records production, the AWS identity is the directly
#      authenticated footbag-operator, and production is not live.
#   2. Reads that the edge answers 200 on /health/ready and that the three
#      alarms exist, and waits for all three to read OK: one still clearing
#      after a deploy or a restart is no fault.
#   3. Asks for APPLY, then stops the web container, through the same root-side
#      half the staging incident drill uses. While a restore, a deploy or a
#      rebuild holds the host it ends here, stopping and starting nothing.
#   4. Requests /health/ready at the edge every few seconds, which keeps the 5xx
#      rate fed, until all three alarms read ALARM or the wait ends.
#   5. Restarts the stack with scripts/restart-host.sh, which asks for APPLY
#      again at the terminal before it touches production.
#   6. Waits for the edge to answer 200 and all three alarms to read OK.
#
# Every way the run ends after the stop and before a proved restart runs the
# restart, so production is never left down by an unfinished run.
#
# WHAT IT REFUSES.
#
#   - Any target but production. Staging's outage is the incident drill's.
#   - A host that does not record production, or an identity other than the
#     directly authenticated footbag-operator.
#   - Production marked live, or a marker that cannot be read: a real outage is
#     made only before launch.
#   - An alarm that does not exist (the 5xx alarm and the availability check
#     are absent while the migration notice is up) or that is still not OK
#     when the wait ends, or an edge not answering 200: a proof over a real
#     fault hides it.
#   - A run with no terminal, or any answer but APPLY.
#
# Usage. The host sudo password is asked for once at the terminal and handed on
# to the restart; the confirmations are typed at the terminal too.
#
#   bash scripts/force-site-outage-alarm.sh --target production
#
# Flags:
#   --target production   required; never defaulted.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# FORCE_SITE_OUTAGE_AWS_BIN, FORCE_SITE_OUTAGE_CURL_BIN and
# FORCE_SITE_OUTAGE_RESTART replace the aws CLI, curl and
# scripts/restart-host.sh; FORCE_SITE_OUTAGE_POLL_SECS and
# FORCE_SITE_OUTAGE_WAIT_MINUTES replace the time between reads (10 seconds)
# and each wait's bound (15 minutes).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target, confirm_from_tty, require_operator_stdin, require_host_is.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# tf_output_read.
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/aws-identity.sh
source "${SCRIPT_DIR}/lib/aws-identity.sh"

REGION="us-east-1"
TARGET=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done
if [[ "$TARGET" == "staging" ]]; then
  cr_error "staging's outage is proved by scripts/incident-drill.sh --target staging; this run is production's"
  exit 2
fi
require_target "$TARGET" production || exit 2

AWS_BIN="${FORCE_SITE_OUTAGE_AWS_BIN:-aws}"
CURL_BIN="${FORCE_SITE_OUTAGE_CURL_BIN:-curl}"
RESTART="${FORCE_SITE_OUTAGE_RESTART:-${SCRIPT_DIR}/restart-host.sh}"
POLL_SECS="${FORCE_SITE_OUTAGE_POLL_SECS:-10}"
WAIT_MINUTES="${FORCE_SITE_OUTAGE_WAIT_MINUTES:-15}"
for seam in FORCE_SITE_OUTAGE_AWS_BIN FORCE_SITE_OUTAGE_CURL_BIN FORCE_SITE_OUTAGE_RESTART \
            FORCE_SITE_OUTAGE_POLL_SECS FORCE_SITE_OUTAGE_WAIT_MINUTES; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ && "$WAIT_MINUTES" =~ ^[0-9]+$ ]] \
  || cr_die "the wait bounds must be whole numbers (seconds ${POLL_SECS}, minutes ${WAIT_MINUTES})"

REMOTE_HALF="${SCRIPT_DIR}/internal/incident-drill-stop-remote.sh"
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote half: $REMOTE_HALF"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
[[ -r "$LOCK_LIB" ]] || cr_die "missing host lock library: $LOCK_LIB"

ALARMS=("footbag-${TARGET}-cloudfront-5xx" "footbag-${TARGET}-site-unavailable" "footbag-${TARGET}-container-unhealthy-web")

# ── 1. Who, where, and not live ──────────────────────────────────────────────
terminal_present || cr_die "no terminal: the run asks for APPLY twice. Run it from an interactive shell."
ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/force-site-outage-alarm.sh --target ${TARGET}" "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

aws_profile_ensure || cr_die "no AWS identity is available"
aws_identity_require_direct_user footbag-operator \
  || cr_die "this run acts only as the directly authenticated footbag-operator"

ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
said() { tail -n 1 "$ERR_FILE"; }
aws_q() { "$AWS_BIN" "$@" --region "$REGION" </dev/null 2>"$ERR_FILE"; }

live="$(aws_q ssm get-parameter --name "/footbag/${TARGET}/app/production_live" --query Parameter.Value --output text)" \
  || cr_die "could not read the production-live marker: $(said). A real outage is made only before launch, and that cannot be established. Nothing was stopped."
[[ "$live" == "false" ]] \
  || cr_die "the production-live marker reads '${live}', not 'false': production is live or its state is unknown, and a real outage is made only before launch. Nothing was stopped."

# ── 2. A known start ─────────────────────────────────────────────────────────
tf_output_read "${REPO_ROOT}/terraform/${TARGET}" cloudfront_domain \
  || cr_die "could not read the ${TARGET} distribution domain from Terraform: ${TF_OUTPUT_ERROR}"
DOMAIN="$TF_OUTPUT_VALUE"
[[ -n "$DOMAIN" && "$DOMAIN" != "null" ]] || cr_die "Terraform names no distribution domain for ${TARGET}"

edge_status() {
  local code
  code="$("$CURL_BIN" -s -o /dev/null -w '%{http_code}' --max-time 10 "https://${DOMAIN}/health/ready" </dev/null)" \
    || [[ -n "$code" ]] || code="000"
  printf '%s' "${code:-000}"
}

# states: "<name> <state>" lines for the three alarms, or a failed read.
states() {
  aws_q cloudwatch describe-alarms --alarm-names "${ALARMS[@]}" \
    --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
}
# wait_for <state> <feed-edge>: true once all three alarms read the state,
# within the bound; 1 when the bound runs out, 2 when the alarms cannot be
# read. With feed-edge 1, each pass also requests the edge, so the
# distribution's error rate has requests to count. LAST_STATES and EDGE_LAST
# hold the last reads.
LAST_STATES=""
EDGE_LAST=""
wait_for() {
  local want="$1" feed="$2" deadline
  deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
  while :; do
    (( feed )) && EDGE_LAST="$(edge_status)"
    LAST_STATES="$(states)" || { cr_error "could not read the outage alarms: $(said)"; return 2; }
    [[ "$(awk -v w="$want" '$2 == w' <<<"$LAST_STATES" | wc -l)" -eq "${#ALARMS[@]}" ]] && return 0
    (( $(date +%s) >= deadline )) && return 1
    sleep "$POLL_SECS"
  done
}

# not_ok <states>: the alarms among them not reading OK, "<name> (<state>)" each.
not_ok() { awk 'NF && $2 != "OK" { printf "%s%s (%s)", sep, $1, $2; sep = ", " }' <<<"$1"; }

require_edge_up() {
  local code
  code="$(edge_status)"
  [[ "$code" == "200" ]] || cr_die "https://${DOMAIN}/health/ready answers ${code}, not 200: ${TARGET} is already unhealthy. Nothing was stopped."
}

before="$(states)" || cr_die "could not read the outage alarms: $(said). Nothing was stopped."
for a in "${ALARMS[@]}"; do
  state="$(awk -v n="$a" '$1 == n { print $2 }' <<<"$before")"
  [[ -n "$state" ]] \
    || cr_die "the alarm ${a} does not exist: the 5xx alarm and the availability check are absent while the migration notice is up, and the container alarms until their gate is on. Nothing was stopped."
done
require_edge_up
unsettled="$(not_ok "$before")"
if [[ -n "$unsettled" ]]; then
  echo "== Waiting up to ${WAIT_MINUTES} minutes for the outage alarms to read OK: ${unsettled}. Nothing has been stopped."
  wait_rc=0
  wait_for OK 0 || wait_rc=$?
  case "$wait_rc" in
    0) ;;
    1) cr_die "the outage alarms did not all read OK within ${WAIT_MINUTES} minutes: $(not_ok "$LAST_STATES"). A proof over a real fault hides it. Nothing was stopped." ;;
    *) cr_die "the outage alarms could not be read while waiting for OK. Nothing was stopped." ;;
  esac
  require_edge_up
fi
echo "== The edge answers 200 and the three outage alarms read OK"

echo ""
echo "About to STOP the web container on ${ALIAS}. Production answers every"
echo "request with 503 until the run restarts it, about ten minutes from now:"
printf '  %s fires and mails its subscribers\n' "${ALARMS[@]}"
echo "The restart asks for APPLY again before it touches production."
confirm_from_tty "Type 'APPLY' to stop the web container: " "APPLY" || cr_die "not confirmed; nothing was stopped"

# ── 3. The outage, always ended ──────────────────────────────────────────────
STOPPED=0
RECOVERED=0
# The password this run holds goes to the restart down a pipe, marked as handed
# on, so the restart takes it rather than asking at the terminal again.
restart() { printf '%s\n' "$SUDO_PASS" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$RESTART" --target "$TARGET"; }
recover_on_exit() {
  (( STOPPED && ! RECOVERED )) || return 0
  echo "== The run ended before the restart was proved; restarting ${TARGET} so it is not left down" >&2
  if restart; then
    RECOVERED=1
  else
    cr_error "the restart on the way out failed; ${TARGET} may still be down. Run: bash scripts/restart-host.sh --target ${TARGET}"
  fi
}
cr_cleanup recover_on_exit

send_stop() {
  {
    printf '%s\n' "$SUDO_PASS"
    cat "$REMOTE_REPORT_LIB" "$LOCK_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
}

STOPPED=1
errors_before=${#CR_ERRORS[@]}
stop_status=0
cr_run_marked "stop the web container on ${ALIAS}" -- send_stop || stop_status=$?
if (( stop_status == 4 )); then
  # The half's refusal: another operation holds the host and may have the app
  # down on purpose, so the restart this run registered is not its to send.
  STOPPED=0
  cr_die "another operation holds ${ALIAS}, so no outage was made: nothing was stopped and nothing was started"
elif (( stop_status != 0 || ${#CR_ERRORS[@]} > errors_before )); then
  cr_die "the web container could not be stopped, so no outage was made"
fi
cr_proved "the web container on ${ALIAS} was stopped and read back as not running"

echo "== Requesting the edge and waiting up to ${WAIT_MINUTES} minutes for all three alarms to read ALARM"
if wait_for ALARM 1; then
  cr_proved "all three outage alarms fired on a real outage (the edge answered ${EDGE_LAST})"
else
  cr_error "the outage alarms did not all reach ALARM within ${WAIT_MINUTES} minutes (the edge answered ${EDGE_LAST}): $(tr '\n' ' ' <<<"$LAST_STATES")"
fi

# ── 4. Recovery ──────────────────────────────────────────────────────────────
echo "== Restarting ${TARGET}"
if restart; then
  RECOVERED=1
  cr_proved "${TARGET} restarted and read back healthy"
else
  cr_die "the restart failed; ${TARGET} may still be down"
fi

echo "== Waiting up to ${WAIT_MINUTES} minutes for the edge to answer 200 and all three alarms to read OK"
if wait_for OK 1 && [[ "$EDGE_LAST" == "200" ]]; then
  cr_proved "all three outage alarms cleared and the edge answers 200"
else
  cr_error "the outage alarms did not all return to OK with the edge answering 200 within ${WAIT_MINUTES} minutes (the edge answered ${EDGE_LAST}): $(tr '\n' ' ' <<<"$LAST_STATES")"
fi
cr_finish
