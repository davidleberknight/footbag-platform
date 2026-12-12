#!/usr/bin/env bash
# resync-host-clock.sh -- show whether a deployed host's clock is synchronized,
# and with --apply bring it back.
#
# WHY THIS EXISTS.
#
# A host whose clock has drifted fails in ways that point everywhere but the
# clock: Stripe refuses webhook signatures as too old, sign-in and account links
# expire early or late, scheduled jobs run at the wrong time, and the backups'
# timestamps stop matching what the alarm expects. The fix typed by hand under
# pressure is a `date -s` or a config edit, which fights the time daemon rather
# than asking it to do its job. This script owns the response: it reads the
# clock the way `host-diagnostics.sh clock` does, and with --apply has chronyd,
# the daemon the host keeps time with, correct it and prove it did.
#
# WHAT IT DOES.
#
#   1. Confirms the host behind footbag-<target> records itself as <target>.
#   2. Reports whether the system says the clock is synchronized, chronyd's
#      state, its tracking and its sources. An unsynchronized clock is an
#      error in the report.
#   3. With --apply (production asks for a typed APPLY first): starts chronyd
#      if it is not running, steps the clock to the measured time at once,
#      waits up to a minute for chronyd to hold it within half a second, and
#      then up to two minutes for the system to report it synchronized, which
#      it does only once chronyd next updates the kernel after the step.
#
# WHAT IT REFUSES TO TOUCH: chronyd's configuration, the time sources, the time
# zone, and every service but chronyd. Without --apply it changes nothing.
#
# Usage (the sudo password is read from stdin, line 1).
#
# Which file holds that password follows the account the alias connects as, and
# each account has its own file per environment, because staging and production
# are separate hosts with separate passwords:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt   ~/AWS/AWS_OPERATOR_PRODUCTION.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A run started without the redirect names the one it needs.
#
#   < ~/AWS/AWS_OPERATOR_PRODUCTION.txt bash scripts/resync-host-clock.sh --target production
#   < ~/AWS/AWS_OPERATOR_PRODUCTION.txt bash scripts/resync-host-clock.sh --target production --apply
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --apply                        resynchronize, rather than only report.
#
# The confirmation is read from the terminal, never from stdin: stdin carries
# the credential file, and a prompt reading it would swallow the password.
#
# Test seam (CI only; operators never set it), announced on stderr:
# FOOTBAG_HOST_SSH_BIN replaces the ssh client.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

REMOTE_HALF="${SCRIPT_DIR}/internal/resync-host-clock-remote.sh"
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"

TARGET=""
APPLY=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  [[ $# -ge 2 ]] || { echo "resync-host-clock: --target requires a value" >&2; exit 2; }
               TARGET="$2"; shift 2 ;;
    --apply)   APPLY=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "resync-host-clock: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
die() { cr_die "$*"; }

for f in "$REMOTE_HALF" "$REPORT_LIB"; do
  [[ -r "$f" ]] || die "missing helper: $f"
done

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/resync-host-clock.sh --target ${TARGET}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

if (( APPLY )) && [[ "$TARGET" == "production" ]]; then
  echo ""
  echo "About to resynchronize the clock on ${ALIAS}: start chronyd if it is"
  echo "stopped, step the clock to the measured time at once, and wait up to a"
  echo "minute for it to hold. A step moves the time the running app sees."
  echo ""
  confirm_from_tty "Type 'APPLY' to resynchronize the clock on production: " "APPLY" \
    || die "not confirmed; nothing was changed"
fi

send_resync() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'APPLY=%q\n' "$APPLY"
    cat "$REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" timeout 300 bash'
}
# A session that ends non-zero is already an error in the report, with each
# step the host marked, so nothing is claimed for it here.
if cr_run_marked "clock on ${ALIAS}" -- send_resync; then
  if (( APPLY )); then
    cr_proved "the clock on ${TARGET} resynchronized by chronyd and read back as synchronized"
  else
    cr_proved "the clock on ${TARGET} reads synchronized; nothing changed (report only)"
  fi
fi
cr_finish
