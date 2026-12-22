#!/usr/bin/env bash
# restart-host.sh
#
# Restarts the application stack on a deployed host and proves it came back.
#
# Some changes reach the running containers only through a restart: a rotated
# key installed on the host, a value written into the host env file, the worker's
# recovery sweep. Without a script, each of those runbooks would end in a
# hand-typed `sudo systemctl restart footbag` over ssh, which is a step an
# operator holds in their head, run with no check that the site answered
# afterwards. This is that step as a script.
#
# WHAT IT DOES.
#
#   1. Proves the host it reached records the environment it was asked for.
#   2. On production, states what is about to happen and asks for APPLY.
#   3. Restarts the footbag service, which brings every container down and up
#      again: web, worker, nginx and the image service.
#   4. Waits for the service to be active, every container running and none
#      unhealthy or still starting, and the application's readiness endpoint to
#      answer from inside the web container. Only then does it report success.
#      A worker or image processor the crash-loop breaker holds down is left
#      out, and named in a warning with the command that clears the trip.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default host.
#   - A host that records a different environment, before anything is changed.
#   - A host where a restore, a deploy or a rebuild is running, naming it. The
#     app is stopped then on purpose, and one started under it would take writes
#     into a database about to be replaced.
#   - A production restart nobody confirmed at a terminal. Production is what the
#     public is served, so it asks every time; staging does not, as with a
#     staging deploy.
#
# It does not redeploy, rebuild or migrate anything. A restart that does not
# come back healthy is reported as a failure with the service status attached,
# and nothing is rolled back: there is nothing this run changed to roll back to.
#
# Usage. On staging the host sudo password is read from stdin, line 1, and which
# file holds it follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs. On
# production the password is asked for once at the terminal, or handed on by a
# calling run:
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/restart-host.sh --target staging
#   bash scripts/restart-host.sh --target production
#
# Exit: 0 restarted and ready; 1 failed, not confirmed, or refused after
# looking at the environment; 2 usage error, refused before any work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

REMOTE_HALF="${SCRIPT_DIR}/internal/restart-host-remote.sh"
# Travels first on the stream and defines how the remote half marks the
# problems it meets, which this run lists in its own closing report.
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
# Travels after the report library and defines the host-wide lock the remote half
# takes first, so the app is never started under a restore, deploy or rebuild.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
# Travels just ahead of the remote half and defines the readiness wait it runs,
# the one every half that starts the stack shares.
READINESS_LIB="${SCRIPT_DIR}/lib/stack-readiness-remote.sh"
# The remote session below runs under `timeout 960`, just past the most a restart
# may take: the unit's own limits, 300 s to stop and 360 s to start, then the
# readiness wait's 270 s. Nothing on the host can hold the session open past
# that, and no restart within its own limits is cut off.

TARGET=""

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { echo "restart-host: --target requires an argument" >&2; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) echo "restart-host: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

[[ "$TARGET" == "production" || "$TARGET" == "staging" ]] \
  || { echo "restart-host: --target must be production or staging (got '${TARGET}')" >&2; exit 2; }

# One closing report from here on: every problem the run or the host meets is
# listed once at the end. Sourced after the usage checks, so they keep their
# plain exits.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
die() { cr_die "$*"; }

[[ -r "$REMOTE_HALF" ]] || die "missing remote half: $REMOTE_HALF"
[[ -r "$LOCK_LIB" ]] || die "missing host lock library: $LOCK_LIB"
[[ -r "$READINESS_LIB" ]] || die "missing readiness library: $READINESS_LIB"
[[ -r "$REPORT_LIB" ]] || die "missing remote-half report library: $REPORT_LIB"

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/restart-host.sh --target ${TARGET}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

if [[ "$TARGET" == "production" ]]; then
  echo ""
  echo "About to RESTART the application stack on ${ALIAS}."
  echo "  Every container stops and starts again. The site answers with the"
  echo "  maintenance page for the few seconds that takes, and a form submitted"
  echo "  in that moment may fail."
  echo ""
  confirm_from_tty "Type 'APPLY' to restart production: " "APPLY" \
    || die "not confirmed; nothing was restarted"
fi

echo "== Restarting footbag on ${ALIAS}"
send_restart() {
  {
    printf '%s\n' "$SUDO_PASS"
    cat "$REPORT_LIB" "$LOCK_LIB" "$READINESS_LIB" "$REMOTE_HALF"
  } | ssh "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" timeout 960 bash'
}
# The session carries the sudo password, so only the lines the half marked are
# kept, never its whole output.
if ! cr_run_marked "restart on ${ALIAS}" -- send_restart || (( ${#CR_ERRORS[@]} )); then
  die "the restart on ${ALIAS} was refused or did not come back healthy; its own output above says which"
fi

cr_proved "the ${TARGET} stack restarted: footbag active, every container the crash-loop breaker does not hold down running and healthy, readiness answering"
cr_finish
