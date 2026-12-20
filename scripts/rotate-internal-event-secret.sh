#!/usr/bin/env bash
# rotate-internal-event-secret.sh
#
# Replaces INTERNAL_EVENT_SECRET on a deployed host with a fresh value, then
# restarts the stack so every container loads it, and proves the stack came
# back.
#
# The secret authenticates the channel inside the host between the web
# container and the workers. The deploy seeds it once, generated on the host,
# and it lives only in the host env file: it never reaches Parameter Store,
# CloudFront or any public surface. Rotating it, for cause, was otherwise a
# hand edit of that root-owned file followed by a redeploy; this is that step as
# a script.
#
# What it does:
#   1. Proves the host it reached records the environment it was asked for.
#   2. On production, states what is about to happen and asks for APPLY.
#   3. In one root session, replaces the INTERNAL_EVENT_SECRET line of
#      /srv/footbag/env with a value generated on the host (openssl rand -hex
#      32): a copy is written beside the file with only that line changed, set
#      to 600 root:root, and renamed over it, so the line is never absent. The
#      value is never printed and never leaves the host.
#   4. Restarts the stack through scripts/restart-host.sh, which proves every
#      container came back healthy. Until then the running containers keep the
#      old value together, so the channel keeps working. On production the
#      restart asks for its own APPLY, and the site shows the maintenance page
#      for the few seconds it takes.
#
# What it refuses:
#   - a target it was not given; there is no default.
#   - a host that does not record the environment asked for, before anything
#     changes.
#   - an env file without exactly one INTERNAL_EVENT_SECRET line, changing
#     nothing: the deploy seeds it, so deploy first.
#   - a host where a deploy, restore or rebuild is running, changing nothing.
#   - to change production without the typed APPLY. There is no flag to skip it.
#
# A run whose restart fails leaves the new value in the env file and says so;
# restart with scripts/restart-host.sh. A re-run rotates again, which is
# harmless: every run's value is new.
#
# Usage. Staging reads the host sudo password from stdin, line 1, from the file
# the account the alias connects as keeps; production asks for it at the
# terminal, once, and hands it to the restart:
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/rotate-internal-event-secret.sh --target staging
#   bash scripts/rotate-internal-event-secret.sh --target production
#
# Test seams (CI only; operators never set these), each announced on stderr:
# FOOTBAG_HOST_SSH_BIN replaces the ssh client (scripts/lib/host-env-remote.sh),
# and ROTATE_INTERNAL_EVENT_SECRET_RESTART replaces scripts/restart-host.sh.
#
# Exit: 0 rotated and the stack proved healthy; 1 failed, not confirmed, or
# refused after looking at the environment; 2 usage error, refused before any
# work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2

# One closing report from here on: every problem this run, the host's half or
# the restart meets is listed once at the end. Sourced after the usage checks,
# so they keep their plain exits.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

ALIAS="footbag-${TARGET}"
REMOTE_HALF="${SCRIPT_DIR}/internal/rotate-internal-event-secret-remote.sh"
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
# Travels after the report library and defines the host-wide lock the half takes
# first, so it never rewrites the env file beside a deploy that is doing so too.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
[[ -r "$LOCK_LIB" ]] || cr_die "missing host lock library: $LOCK_LIB"
[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote half: $REMOTE_HALF"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"

RESTART="${ROTATE_INTERNAL_EVENT_SECRET_RESTART:-${SCRIPT_DIR}/restart-host.sh}"
if [[ -n "${ROTATE_INTERNAL_EVENT_SECRET_RESTART:-}" ]]; then
  echo "NOTE: using a stand-in for scripts/restart-host.sh (ROTATE_INTERNAL_EVENT_SECRET_RESTART); this run's restart proves nothing about any host." >&2
fi

require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/rotate-internal-event-secret.sh --target ${TARGET}" "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" \
  || cr_die "${ALIAS} did not confirm it is ${TARGET}; nothing was changed"

if [[ "$TARGET" == "production" ]]; then
  echo ""
  echo "About to replace INTERNAL_EVENT_SECRET on ${ALIAS} with a new value made on"
  echo "the host, then restart the application stack so every container loads it."
  echo "  The restart asks for APPLY again, and the site answers with the"
  echo "  maintenance page for the few seconds it takes."
  echo ""
  confirm_from_tty "Type 'APPLY' to replace the secret: " "APPLY" \
    || cr_die "not confirmed; nothing was changed"
fi

echo "== Replacing INTERNAL_EVENT_SECRET on ${ALIAS}"
send_rotate() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'HOST_ENV_PATH=%q\n' "$HOST_ENV_PATH_DEFAULT"
    cat "$REMOTE_REPORT_LIB" "$LOCK_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
}
# The session carries the sudo password, so only the lines the half marked are
# kept, never its whole output.
if ! cr_run_marked "secret replacement on ${ALIAS}" -- send_rotate || (( ${#CR_ERRORS[@]} )); then
  cr_die "the replacement on ${ALIAS} did not finish; its marked lines above say whether ${HOST_ENV_PATH_DEFAULT} changed. Nothing was restarted."
fi
cr_proved "${HOST_ENV_PATH_DEFAULT} on ${ALIAS} holds a new INTERNAL_EVENT_SECRET, 600 root:root (the host half's checks)"

# A child run, never wrapped, because on production it asks for its own APPLY at
# the terminal; its problems reach this run's closing report through
# FOOTBAG_CR_REPORT_TO. The password goes down a pipe, with the handoff marker
# on production, where the child would otherwise ask for it again.
echo ""
echo "== Restarting the ${TARGET} stack, so every container loads the new value"
restart_rc=0
if [[ "$TARGET" == "production" ]]; then
  printf '%s\n' "$SUDO_PASS" \
    | FOOTBAG_CR_REPORT_TO="$FOOTBAG_CR_REPORT_TO" FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$RESTART" --target "$TARGET" \
    || restart_rc=$?
else
  printf '%s\n' "$SUDO_PASS" \
    | FOOTBAG_CR_REPORT_TO="$FOOTBAG_CR_REPORT_TO" bash "$RESTART" --target "$TARGET" \
    || restart_rc=$?
fi
if (( restart_rc != 0 )); then
  cr_die "the restart failed (exit ${restart_rc}). ${HOST_ENV_PATH_DEFAULT} already holds the new value, so containers that start from now on load it; restart with: bash scripts/restart-host.sh --target ${TARGET}"
fi
cr_proved "the ${TARGET} stack restarted onto the new value and came back healthy (scripts/restart-host.sh)"

echo ""
echo "== ${TARGET}: INTERNAL_EVENT_SECRET is replaced and the stack runs on it =="
cr_finish
