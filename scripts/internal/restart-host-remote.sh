#!/usr/bin/env bash
# Root-side body of scripts/restart-host.sh. Never run directly: it runs as root
# because the wrapper pipes it into sudo, after the password line on the same
# stdin stream.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS"; cat scripts/lib/closing-report-remote.sh \
#       scripts/lib/host-db-lock-remote.sh scripts/lib/stack-readiness-remote.sh \
#       scripts/internal/restart-host-remote.sh; } \
#     | ssh REMOTE 'sudo -k -S -p "" timeout 960 bash'
#
# It takes the host's database operation lock before anything else and holds it
# until the stack has answered ready. A restore, a deploy or a rebuild keeps the
# app stopped while it replaces the database, and an app started under it would
# take writes into the copy about to be replaced, so a restart is refused then.
#
# It reports its problems with crr_error and ends with crr_finish, so the
# wrapper lists them in its own closing report. A restart that does not come
# back healthy names each failed container and stops the stack, as the deploys
# do, rather than leaving Docker restarting it.
#
# A restart is judged on the outcome, not on systemctl's exit status: the unit
# reports active the moment compose has spawned the containers, while the web
# container is still inside its start period and nginx is still gated on it. So
# after the restart this waits, with the readiness wait every half that starts
# the stack shares (scripts/lib/stack-readiness-remote.sh, sent ahead of this
# body), until the unit is active, every container is running and healthy, and
# the application's readiness endpoint answers from inside the web container.
# The session runs under a bound just past the unit's stop and start limits and
# that wait together, so nothing on the host can hold it open longer.
#
# Optional shell variables, overridable so this body also runs standalone for
# its tests:
#   ENV_PATH     the host env file compose reads (default /srv/footbag/env)
# and one a sender may set on the stream:
#   LOCK_WAIT_SECS  how long to wait for the lock before refusing (default 0).
#                A sender whose own earlier session was cut off sets it, because
#                that session can go on running here and hold the lock until it
#                ends. Its session bound then has to cover the wait too.
set -euo pipefail

LOCK_WAIT_SECS="${LOCK_WAIT_SECS:-0}"
if (( LOCK_WAIT_SECS > 0 )); then
  # Only waits: the lock is let go again here, and host_db_lock below takes it
  # or reports who holds it. flock exits 1 only when the wait ran out; any other
  # failure prints its own reason and is host_db_lock's to report.
  flock -w "$LOCK_WAIT_SECS" "$HOST_DB_LOCK_FILE" true \
    || [[ $? != 1 ]] || echo "    the host is still held after waiting ${LOCK_WAIT_SECS}s"
fi
host_db_lock "app restart" || exit 1

ENV_PATH="${ENV_PATH:-/srv/footbag/env}"
[[ -r "$ENV_PATH" ]] || { echo "ERROR: $ENV_PATH not readable." >&2; exit 1; }

STACK_COMPOSE=(docker compose --env-file "$ENV_PATH"
  -f /srv/footbag/docker/docker-compose.yml -f /srv/footbag/docker/docker-compose.prod.yml)

echo "== systemctl restart footbag"
# A restart systemd reports failed can still leave the containers compose had
# already started, each restarting without limit, so it is stopped here as a
# failed wait is, never left to end the half under errexit.
if ! systemctl restart footbag; then
  "${STACK_COMPOSE[@]}" ps --all >&2 </dev/null || true
  stack_stop_failed
  crr_error "systemctl restart footbag failed; the stack is stopped, and systemctl status footbag says why"
  crr_finish
fi

if ! stack_wait_ready; then
  echo "ERROR: the stack did not come back healthy after the restart: ${STACK_READY_REASON}." >&2
  echo "       Containers as compose reports them:" >&2
  "${STACK_COMPOSE[@]}" ps --all >&2 </dev/null || true
  systemctl status footbag --no-pager -l >&2 || true
  # Names each failed container and stops the stack, so a container that cannot
  # come up is not restarted by Docker without limit: the same stop every half
  # that starts the stack uses.
  stack_stop_failed
  crr_error "the stack did not come back healthy after the restart: ${STACK_READY_REASON}"
  crr_finish
fi

echo "    footbag active, every container the crash-loop breaker does not hold down running and healthy, readiness answering"
crr_finish
