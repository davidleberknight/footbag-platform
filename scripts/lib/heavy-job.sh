#!/usr/bin/env bash
# =============================================================================
# scripts/lib/heavy-job.sh
#
# Runs one memory-heavy job at a time on this machine: a test run, a type check, a
# build or a browser test. Each of those is sized to fit a small machine alone, and
# several started together by different sessions exhaust its memory.
#
#   bash scripts/lib/heavy-job.sh <command> [args...]
#
# The command waits for the machine's one slot, then runs, and its exit status is
# returned. This wrapper judges nothing itself, so the command's own report stands.
# The kernel drops the slot when the job ends, however it ends, so a killed job never
# leaves the machine blocked.
#
# A job started by another heavy job runs inside its parent's slot. On a CI runner,
# or where the lock tool is not installed, the command simply runs.
#
# Environment:
#   FOOTBAG_HEAVY_JOB_LIMIT  Seconds a job may run once it has the slot, 7200 unless
#                            set, so a hung job cannot hold everything else up.
#                            Waiting for the slot does not count.
#   FOOTBAG_HEAVY_JOB_LOCK   The lock file, for the tests of this script.
#   FOOTBAG_HEAVY_JOB_HELD   Set by this script for the job it runs. Never set by hand.
# =============================================================================
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: bash scripts/lib/heavy-job.sh <command> [args...]" >&2
  exit 2
fi

if [ -n "${CI:-}" ] || [ -n "${FOOTBAG_HEAVY_JOB_HELD:-}" ] || ! command -v flock >/dev/null 2>&1; then
  exec "$@"
fi

# A fixed folder and never TMPDIR: sessions set that one differently, and each
# would then queue on a lock of its own.
LOCK="${FOOTBAG_HEAVY_JOB_LOCK:-/tmp/footbag-heavy-job-$(id -u).lock}"
LIMIT="${FOOTBAG_HEAVY_JOB_LIMIT:-7200}"

exec 9>>"$LOCK"
if ! flock -n 9; then
  echo "[heavy-job] waiting for the machine's one heavy-job slot, held by: $(cat "$LOCK")" >&2
  flock 9
  echo "[heavy-job] slot free, starting" >&2
fi
printf 'pid %s since %s: %s\n' "$$" "$(date +%H:%M:%S)" "$(printf '%s' "$*" | cut -c1-120)" >"$LOCK"

export FOOTBAG_HEAVY_JOB_HELD=1

# The job and everything it started, except the watcher that asks.
job_tree() {
  ps -eo pid=,ppid= | awk -v root="$$" -v watcher="$1" '
    { parent[$1] = $2 }
    END {
      for (p in parent) {
        for (q = p; q in parent && q != watcher && q != root; q = parent[q]) ;
        if (q == root) print p
      }
    }'
}

# Watches the time limit beside the job. It holds no slot, and it goes when the job
# does. At the limit the whole tree is ended: a child left behind would keep the slot.
(
  exec 9>&-
  rc=0
  timeout --foreground "$LIMIT" tail --pid="$$" -f /dev/null || rc=$?
  [ "$rc" -eq 124 ] || exit 0
  echo "[heavy-job] the job reached its time limit of ${LIMIT}s; stopping it" >&2
  watcher="$BASHPID"
  tree="$(job_tree "$watcher")"
  exec 2>/dev/null
  # Word splitting is wanted: one argument for each process.
  kill -TERM $tree || true
  sleep 30
  kill -KILL $tree || true
) </dev/null >/dev/null &

# Run in the caller's own process group, so Ctrl-C, or a session that ends and kills
# its group, ends the job too.
exec "$@"
