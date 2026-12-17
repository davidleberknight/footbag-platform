#!/usr/bin/env bash
# Root-side body of scripts/rehearse-origin-failure.sh: the stop. Never run
# directly: it runs as root because the wrapper pipes it into sudo, after the
# password line on the same stdin stream.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS"; cat scripts/lib/closing-report-remote.sh \
#       scripts/internal/origin-failure-stop-remote.sh; } \
#     | ssh REMOTE 'sudo -k -S -p "" timeout 360 bash'
#
# It stops the footbag service, which takes every container down, so the
# distribution meets an origin that does not answer. The stop is judged on the
# outcome, not on systemctl's exit status: the unit must report not active
# afterwards, because a stop that left it active would leave the rehearsal
# probing a site that never went down.
#
# It reports its problems with crr_error and ends with crr_finish, so the
# wrapper lists them in its own closing report. It starts nothing: starting the
# service again is the wrapper's, on every exit, through the same restart body
# scripts/restart-host.sh sends.
#
# systemctl is reached through PATH, so its tests can stand one in.
set -euo pipefail

echo "== systemctl stop footbag"
if ! systemctl stop footbag; then
  crr_error "systemctl stop footbag failed; systemctl status footbag says why"
fi

if systemctl is-active --quiet footbag; then
  crr_error "footbag is still active after the stop, so the origin was never down"
else
  echo "    footbag is not active"
fi
crr_finish
