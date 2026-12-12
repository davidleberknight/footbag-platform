#!/usr/bin/env bash
# Root-side body of scripts/resync-host-clock.sh. Never run directly: it runs
# as root because the wrapper pipes it into sudo, after the password line and
# its one assignment on the same stdin stream, behind the remote report library.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS"; printf 'APPLY=%q\n' "$APPLY";
#     cat scripts/lib/closing-report-remote.sh \
#         scripts/internal/resync-host-clock-remote.sh; } \
#     | ssh REMOTE 'sudo -k -S -p "" bash'
#
# The host keeps time with chronyd against the Amazon Time Sync Service. It
# first shows the clock's state: whether the system reports it synchronized,
# chronyd's tracking and its sources. With APPLY=1 it then brings the clock
# back:
#
#   - starts chronyd when it is not running (a restart only then, so a healthy
#     daemon keeps its measurements);
#   - steps the clock to the measured time at once (chronyc makestep), rather
#     than slewing it back over hours while signatures and token expiry fail;
#   - waits up to a minute for chronyd to report the clock within half a
#     second, then up to two minutes for the system to report it synchronized.
#     Setting the clock makes the kernel mark it unsynchronized, and the mark
#     clears only at chronyd's next update of the kernel, so a single read
#     straight after the step can say "no" of a clock that is already right.
#
# It changes nothing else: no configuration, no time source, no time zone.
#
# Required shell variables (emitted by the caller ahead of this body):
#   APPLY     1 to resynchronize, 0 to report only
# Optional, overridable so this body also runs standalone for its tests:
#   WAITSYNC_TRIES  how many ten-second waits chronyc makes (default 6)
#   SYNCED_WAIT_SECS  how long to wait for the system to report the clock
#                     synchronized after the step (default 120)
#   SYNCED_POLL_SECS  how often it is asked meanwhile (default 2)
set -euo pipefail

: "${APPLY:?remote half requires APPLY}"
WAITSYNC_TRIES="${WAITSYNC_TRIES:-6}"
SYNCED_WAIT_SECS="${SYNCED_WAIT_SECS:-120}"
SYNCED_POLL_SECS="${SYNCED_POLL_SECS:-2}"
[[ "$APPLY" == 0 || "$APPLY" == 1 ]] || { crr_error "APPLY must be 0 or 1, not '${APPLY}'"; crr_finish; }

# show <label> -- <command...>: one read. A failure is already recorded by
# crr_run as an error carrying the tool's last line, so the run goes on: one
# read that fails hides none of the others.
show() { crr_run --errors '' --warnings '' "$@" || return 0; }
# act <label> -- <command...>: one change. A failure is recorded the same way
# and ends the run, since each change needs the one before it.
act() { crr_run --errors '' --warnings '' "$@" || crr_finish; }

# Whether the system reports the clock synchronized: "yes", or what it said.
synced() {
  local out
  out="$(timedatectl show -p NTPSynchronized --value 2>&1)" || out="unreadable: ${out}"
  printf '%s' "$out"
}
# chronyd's state as systemd reports it. is-active exits non-zero for every
# state but active and prints the state either way.
chronyd_state() {
  local out
  out="$(systemctl is-active chronyd 2>&1)" || [[ -n "$out" ]] || out="unreadable"
  printf '%s' "$out"
}

if ! command -v chronyc >/dev/null 2>&1; then
  crr_error "chronyc is not installed, so this host keeps no time with chronyd and nothing here can resynchronize it"
  crr_finish
fi

echo "== clock before"
show "timedatectl" -- timedatectl
echo "chronyd: $(chronyd_state)"
show "chronyc tracking" -- chronyc tracking
show "chronyc sources" -- chronyc sources

if [[ "$APPLY" == 0 ]]; then
  state="$(synced)"
  if [[ "$state" == yes ]]; then
    echo "== report only: the clock is synchronized; nothing was changed"
  else
    crr_error "the clock is not synchronized (NTPSynchronized=${state}); re-run with --apply to resynchronize it"
  fi
  crr_finish
fi

echo "== resynchronizing"
if [[ "$(chronyd_state)" != active ]]; then
  act "start chronyd" -- systemctl restart chronyd
fi
act "step the clock" -- chronyc makestep
# waitsync <tries> <max correction in s> <max skew in ppm, 0 for any> <interval in s>
act "wait for sync" -- chronyc waitsync "$WAITSYNC_TRIES" 0.5 0 10

echo "== clock after"
show "chronyc tracking" -- chronyc tracking
# The kernel marks a clock it was told to set as unsynchronized until chronyd
# next updates it, every poll of the selected source, so the system's report is
# read until it says yes, within a bound several of those updates long.
waited_from=$SECONDS
state="$(synced)"
while [[ "$state" != yes ]] && (( SECONDS - waited_from < SYNCED_WAIT_SECS )); do
  sleep "$SYNCED_POLL_SECS"
  state="$(synced)"
done
if [[ "$state" == yes ]]; then
  echo "the system reports the clock synchronized, $(( SECONDS - waited_from ))s after the step"
else
  crr_error "after the resync the system still does not report the clock synchronized (NTPSynchronized=${state}), after waiting $(( SECONDS - waited_from ))s"
fi
crr_finish
