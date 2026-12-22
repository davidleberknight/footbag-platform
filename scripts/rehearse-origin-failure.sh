#!/usr/bin/env bash
# rehearse-origin-failure.sh
#
# The origin-failure rehearsal, as one command.
#
# WHY IT EXISTS.
#
# When the application on the host stops answering, the distribution is meant
# to serve the branded maintenance page with a 503 in place of its own error
# text. That routing is only proved by taking the origin away. By hand it is an
# ssh session, a service stop, a fetch from the workstation and a service start,
# and the step a hand run loses is the last one: a check that fails, or an
# operator who is interrupted, leaves the site down to the public. So this run
# owns the start as well as the stop, and starts the service again on every way
# out, whatever the check found.
#
# WHAT IT PROVES.
#
#   1. With the footbag service stopped on the host, every page path answers
#      503 carrying the maintenance page's heading, not the storage service's
#      XML or the edge's own error text, and the page's own URL answers 200.
#   2. Started again, the stack comes back ready (the same readiness wait
#      scripts/restart-host.sh uses) and every page path answers 200.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default host.
#   - --yes on production. Production asks at the terminal every time, and a
#     run with no terminal is refused before anything is stopped.
#   - A host that records a different environment, before anything is stopped.
#   - A host where a restore, a deploy or a rebuild is running, naming it.
#     Nothing is stopped and nothing is started.
#   - A run where the page object does not answer 200. The outage would then
#     serve the storage service's error on every path, and the page would be
#     put in place first by an apply.
#   - A run where the site root does not answer 200 already. A window or an
#     outage is already up, so stopping the app would prove nothing about it.
#
# WHAT IT NEVER DOES.
#
# Leave the service stopped without saying so. The start is registered before
# the stop is sent, so a stop that half ran, a failed check, an interrupt or a
# hang-up all still start the service, and a start that was itself interrupted is
# sent again, once the host has finished with the first. A start that does not
# come back is an error with a banner naming the command that brings the stack
# back; this run never reports a pass over it. It changes nothing else: no apply,
# no flag, no file on the host.
#
# Usage. On staging the host sudo password is read from stdin, line 1, and which
# file holds it follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs. On
# production the password is asked for once at the terminal, or handed on by a
# calling run, and used for both the stop and the start:
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/rehearse-origin-failure.sh --target staging --yes
#   bash scripts/rehearse-origin-failure.sh --target production
#
# It checks against the target's own distribution domain from terraform output,
# which is the right answer before the custom domain is live and after.
#
# Flags:
#   --target <env>   Required, no default: staging or production.
#   --yes            Accept the confirmation without a terminal. Staging only;
#                    refused on production.
#   -h, --help       Print this header.
#
# Test seams (CI only; operators never set these), each announced on stderr:
#   FOOTBAG_HOST_SSH_BIN            a stand-in for the ssh client, as in every
#                                   script on the host wire.
#   FOOTBAG_MAINT_CURL_CMD          a stand-in for the fetch.
#   ORIGIN_FAILURE_DOMAIN           the domain to check, in place of the
#                                   terraform output read; no AWS identity is
#                                   then needed.
#   ORIGIN_FAILURE_POLL_BOUND_SECS  how long to wait for the site root to
#                                   change state (default 60; 0 polls once).
#   ORIGIN_FAILURE_POLL_SECS        the pause between polls (default 5).
#   ORIGIN_FAILURE_LOCK_WAIT_SECS   how long the start waits for the host to be
#                                   let go (default 360).
#
# Exit: 0 the whole cycle passed and the service is running; 1 a check failed,
# a step failed, the run was not confirmed, or it refused after looking at the
# environment; 2 usage error, refused before any work; 129, 130, 143
# interrupted, with the service started again on the way out.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
SCRIPT_DIR="${REPO_ROOT}/scripts"

# Sourced before the flag loop, because the library assigns the
# accept-without-asking flag unconditionally and --yes must be parsed after it.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

STOP_HALF="${SCRIPT_DIR}/internal/origin-failure-stop-remote.sh"
START_HALF="${SCRIPT_DIR}/internal/restart-host-remote.sh"
# Travels first on each stream and defines how a remote half marks the problems
# it meets, which this run lists in its own closing report.
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
# Travels after the report library on both streams and defines the host-wide lock
# each half takes first, so neither runs under a restore, deploy or rebuild.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
# Travels just ahead of the start half and defines the readiness wait it runs.
READINESS_LIB="${SCRIPT_DIR}/lib/stack-readiness-remote.sh"
# The stop session runs under `timeout 360`: the unit's own stop limit is 300 s,
# covering the take-down and the final backup, so the unit's kill lands before
# the session's. The start session runs under 960 s, past the unit's stop and
# start limits and the readiness wait together, as scripts/restart-host.sh sends
# it, and beside that the time it may wait for the lock: by default 360 s, the
# longest a cut-off stop can hold it.

TARGET=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { echo "rehearse-origin-failure: --target requires an argument" >&2; exit 2; } ;;
    --yes)     ASSUME_YES=yes; shift ;;
    -h|--help)
      sed -n '2,/^set -euo pipefail/{/^set -euo pipefail/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "rehearse-origin-failure: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2

if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes is refused for production." >&2
  echo "       This run takes the production site down to the public. It stops for" >&2
  echo "       a typed APPLY at the terminal and no flag supplies it in advance." >&2
  exit 2
fi

POLL_BOUND_SECS="${ORIGIN_FAILURE_POLL_BOUND_SECS:-60}"
POLL_SECS="${ORIGIN_FAILURE_POLL_SECS:-5}"
[[ "$POLL_BOUND_SECS" =~ ^[0-9]+$ && "$POLL_SECS" =~ ^[0-9]+$ ]] || {
  echo "ERROR: ORIGIN_FAILURE_POLL_BOUND_SECS and ORIGIN_FAILURE_POLL_SECS must be whole seconds." >&2
  exit 2
}
if [[ -n "${ORIGIN_FAILURE_POLL_BOUND_SECS:-}" || -n "${ORIGIN_FAILURE_POLL_SECS:-}" ]]; then
  echo "SYNTHETIC: poll bound ${POLL_BOUND_SECS} s, interval ${POLL_SECS} s -- not the operator's defaults." >&2
fi
LOCK_WAIT_SECS="${ORIGIN_FAILURE_LOCK_WAIT_SECS:-360}"
# No leading zero: the shell's arithmetic, here and on the host, reads one as octal.
[[ "$LOCK_WAIT_SECS" =~ ^(0|[1-9][0-9]*)$ ]] || {
  echo "ERROR: ORIGIN_FAILURE_LOCK_WAIT_SECS must be whole seconds, with no leading zero." >&2
  exit 2
}
if [[ -n "${ORIGIN_FAILURE_LOCK_WAIT_SECS:-}" ]]; then
  echo "SYNTHETIC: lock wait ${LOCK_WAIT_SECS} s -- not the operator's default." >&2
fi
CURL_CMD="${FOOTBAG_MAINT_CURL_CMD:-curl}"
if [[ -n "${FOOTBAG_MAINT_CURL_CMD:-}" ]]; then
  echo "SYNTHETIC: fetch command='${CURL_CMD}' -- not reaching the real edge." >&2
fi
if [[ -n "${ORIGIN_FAILURE_DOMAIN:-}" ]]; then
  echo "SYNTHETIC: domain='${ORIGIN_FAILURE_DOMAIN}' -- not read from the ${TARGET} tree." >&2
fi

# One closing report from here on: every problem the run or the host meets is
# listed once at the end. Sourced after the usage checks, so they keep their
# plain exits; the library owns the exit and signal traps, so the start below
# is a registered cleanup.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

[[ -r "$STOP_HALF" ]] || cr_die "missing remote half: $STOP_HALF"
[[ -r "$START_HALF" ]] || cr_die "missing remote half: $START_HALF"
[[ -r "$LOCK_LIB" ]] || cr_die "missing host lock library: $LOCK_LIB"
[[ -r "$READINESS_LIB" ]] || cr_die "missing readiness library: $READINESS_LIB"
[[ -r "$REPORT_LIB" ]] || cr_die "missing remote-half report library: $REPORT_LIB"

# ── Where to check ───────────────────────────────────────────────────────────

# The target's own distribution, and no address typed beside it: a rehearsal
# that stopped one environment's app and checked another address would report
# an outage it never observed.
if [[ -n "${ORIGIN_FAILURE_DOMAIN:-}" ]]; then
  DOMAIN="$ORIGIN_FAILURE_DOMAIN"
else
  aws_profile_ensure || cr_die "no AWS identity is available for the terraform output read; nothing was stopped"
  DOMAIN="$(terraform -chdir="terraform/${TARGET}" output -raw cloudfront_domain)" \
    || cr_die "could not read cloudfront_domain from the ${TARGET} tree (its own message is above); initialise the tree first. Nothing was stopped."
fi
if [[ -z "$DOMAIN" || "$DOMAIN" == "null" ]]; then
  cr_die "the ${TARGET} tree records no cloudfront_domain, so there is no distribution to check; nothing was stopped"
fi

# The page checks are shared with the planned-maintenance scripts, so all of
# them agree on what the branded page looks like from outside. This run counts
# the results for its own gate line.
# shellcheck source=lib/maintenance-page-check.sh
source "${SCRIPT_DIR}/lib/maintenance-page-check.sh"
PASS=0
FAIL=0
mpc_pass() { printf '  ok    %s\n' "$1"; PASS=$((PASS + 1)); }
mpc_fail() { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL + 1)); cr_error "$1"; }

# The reason is printed above by the check itself.
mpc_page_marker "$REPO_ROOT" || cr_die "the maintenance page has no heading to check the outage against; nothing was stopped"

echo "== origin-failure rehearsal: ${TARGET}"
echo "   checking against: ${DOMAIN}"
echo ""
echo "-- preconditions --"
PAGE_STATUS="$(mpc_status "$CURL_CMD" "$DOMAIN" "$MPC_PAGE_PATH")"
if [[ "$PAGE_STATUS" != "200" ]]; then
  cr_error "$MPC_PAGE_PATH answered $PAGE_STATUS, expected 200."
  echo "       The page object is not in the bucket, so the outage would serve the" >&2
  echo "       storage service's error on every path instead of the branded page." >&2
  echo "       Terraform places the object; run the apply first:" >&2
  echo "" >&2
  echo "           bash scripts/terraform-apply.sh --target ${TARGET}" >&2
  exit 1
fi
mpc_pass "$MPC_PAGE_PATH: 200 before the stop"

ROOT_STATUS="$(mpc_status "$CURL_CMD" "$DOMAIN" /)"
if [[ "$ROOT_STATUS" != "200" ]]; then
  cr_error "/ answered $ROOT_STATUS before anything was stopped, expected 200."
  echo "       A maintenance window or an outage is already up, so stopping the app" >&2
  echo "       would prove nothing about the page an outage serves. Settle that" >&2
  echo "       first; nothing was stopped." >&2
  exit 1
fi
mpc_pass "/: 200 before the stop"

# ── The host ─────────────────────────────────────────────────────────────────

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/rehearse-origin-failure.sh --target ${TARGET}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

echo ""
echo "About to STOP the application on ${ALIAS}."
echo "  Every container stops. From then until this run starts the service again,"
echo "  ${TARGET} is down to the public on every hostname the distribution serves,"
echo "  answering with the maintenance page. The run starts the service again"
echo "  whatever its checks find, and on an interrupt."
echo "  The CloudFront 5xx alarm and the site-unavailable alarm are expected to"
echo "  fire, and to clear through their own OK actions once the site is back."
echo ""
confirm_from_tty "Type APPLY to stop the application on ${TARGET}: " "APPLY" \
  || cr_die "not confirmed; nothing was stopped"

# ── The start, registered before the stop ────────────────────────────────────

send_stop() {
  {
    printf '%s\n' "$SUDO_PASS"
    cat "$REPORT_LIB" "$LOCK_LIB" "$STOP_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" timeout 360 bash'
}
send_start() {
  {
    printf '%s\n' "$SUDO_PASS"
    # A stop or a start this run was interrupted in, or lost its connection to,
    # can still be running on the host and holding the lock.
    printf 'LOCK_WAIT_SECS=%q\n' "$LOCK_WAIT_SECS"
    cat "$REPORT_LIB" "$LOCK_LIB" "$READINESS_LIB" "$START_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" "sudo -k -S -p \"\" timeout $((960 + LOCK_WAIT_SECS)) bash"
}

# Sent once, whether by the normal path or on the way out, and counted as sent
# only once it has returned, well or badly: one an interrupt cut off says nothing
# about the site, so the cleanup sends it again. Never exits, so it can run as a
# cleanup and still record what it found.
START_SENT=0
START_OK=0
start_app() {
  (( START_SENT )) && return 0
  local rc=0
  echo ""
  echo "== Starting footbag on ${ALIAS}"
  # The session carries the sudo password, so only the lines the half marked
  # are kept, never its whole output.
  cr_run_marked "start on ${ALIAS}" -- send_start || rc=$?
  START_SENT=1
  if (( rc == 0 )); then
    START_OK=1
    return 0
  fi
  cr_error "${TARGET} is down: the app was stopped by this run and did not come back"
  {
    echo ""
    echo "########################################################################"
    echo "## ${TARGET^^} IS DOWN: the app was stopped by this run and did not come back."
    echo "##"
    echo "## Every hostname the distribution serves is answering with the"
    echo "## maintenance page. The start's own lines above say which check"
    echo "## failed. Once the cause is settled, bring the stack back with:"
    echo "##"
    echo "##     bash scripts/restart-host.sh --target ${TARGET}"
    echo "########################################################################"
  } >&2
  return 0
}
cr_cleanup start_app

# ── Stop, and check the outage ───────────────────────────────────────────────

# wait_for_root <status>: polls the site root until it answers <status>, up to
# the bound. Leaves the last answer in ROOT_STATUS.
wait_for_root() {
  local want="$1" deadline=$((SECONDS + POLL_BOUND_SECS))
  while :; do
    ROOT_STATUS="$(mpc_status "$CURL_CMD" "$DOMAIN" /)"
    [[ "$ROOT_STATUS" == "$want" ]] && return 0
    (( SECONDS >= deadline )) && return 1
    sleep "$POLL_SECS"
  done
}

echo ""
echo "== Stopping footbag on ${ALIAS}"
STOP_RC=0
cr_run_marked "stop on ${ALIAS}" -- send_stop || STOP_RC=$?
if (( STOP_RC == 4 )); then
  # The half's refusal: another operation holds the host and may have the app
  # down on purpose, so the start this run registered is not its to send.
  START_SENT=1
  cr_die "another operation holds ${ALIAS}, so the rehearsal did not run: nothing was stopped and nothing was started"
elif (( STOP_RC != 0 )); then
  cr_error "the stop on ${ALIAS} did not leave the service stopped; the outage was not checked"
else
  echo ""
  echo "-- checking the outage --"
  if wait_for_root 503; then
    # Every failure is counted and recorded by mpc_fail; the run goes on to
    # start the app whatever the check found.
    mpc_verify "$CURL_CMD" "$DOMAIN" up || [[ $? == 1 ]]
  else
    mpc_fail "/: expected 503 within ${POLL_BOUND_SECS} s of the stop, last answered ${ROOT_STATUS}"
  fi
fi

# ── Start, and check normal service ──────────────────────────────────────────

start_app
if (( START_OK )); then
  echo ""
  echo "-- checking normal service --"
  if wait_for_root 200; then
    mpc_verify "$CURL_CMD" "$DOMAIN" down || [[ $? == 1 ]]
  else
    mpc_fail "/: expected 200 within ${POLL_BOUND_SECS} s of the start, last answered ${ROOT_STATUS}"
  fi
else
  cr_unproved "normal service after the rehearsal: the start did not come back"
fi

echo ""
echo "  passed: ${PASS}   failed: ${FAIL}"
if (( ${#CR_ERRORS[@]} )); then
  echo "GATE: ORIGIN-FAILURE FAIL: ${#CR_ERRORS[@]} problem(s), listed in the closing report"
  cr_finish
fi
echo "GATE: ORIGIN-FAILURE PASS: with the app stopped, every page path served the"
echo "      maintenance page with a 503, and the site came back after the start."
cr_proved "with the app stopped on ${TARGET}, every page path answered 503 carrying the maintenance page and the page URL answered 200"
cr_proved "started again, the ${TARGET} stack came back ready and every page path answered 200"
cr_finish
