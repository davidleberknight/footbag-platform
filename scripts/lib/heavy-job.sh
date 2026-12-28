#!/usr/bin/env bash
# =============================================================================
# scripts/lib/heavy-job.sh
#
# Runs one big memory-heavy job at a time on this machine: a test run, a type check, a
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
# A small job, one whose caller says how much memory it needs, does not wait for that
# slot, so a short test run is not held up by a long browser check. Up to three small
# jobs run side by side. One starts beside another job, big or small, only when the
# memory it needs is free with a gigabyte to spare, development servers and all else
# counted. With no other job running it starts whatever is free, as a big job would.
#
# A job started by another heavy job runs inside its parent's slot. On a CI runner,
# or where the lock tool is not installed, the command simply runs.
#
# Environment:
#   FOOTBAG_HEAVY_JOB_LIMIT  Seconds a job may run once it has the slot, 7200 unless
#                            set, so a hung job cannot hold everything else up.
#                            Waiting for the slot does not count.
#   FOOTBAG_HEAVY_JOB_SMALL_MB  The megabytes a small job needs. Anything but a whole
#                            number leaves the job a big one.
#   FOOTBAG_HEAVY_JOB_LOCK   The lock file, for the tests of this script. The small
#                            slots' are the same path with .small.<n> added.
#   FOOTBAG_HEAVY_JOB_MEMINFO  Where free memory is read, for the tests of this script.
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
MEMINFO="${FOOTBAG_HEAVY_JOB_MEMINFO:-/proc/meminfo}"
[ "$MEMINFO" = /proc/meminfo ] || echo "[heavy-job] NOTE: free memory is read from ${MEMINFO}, not from this machine" >&2

SMALL_SLOTS=3      # small jobs running at once
SPARE_MB=1024      # left free after a small job starts beside another job
GROWING_SECONDS=30 # how long a new job may take to reach the memory it asked for

free_mb() { awk '$1 == "MemAvailable:" { print int($2 / 1024); found = 1 } END { if (!found) print 0 }' "$MEMINFO"; }
held() { [ -e "$1" ] && ! flock -n "$1" true; }
record() { printf 'pid %s since %s%s: %s\n' "$$" "$(date +%H:%M:%S)" "$1" "$(shift; printf '%s' "$*" | cut -c1-120)" >"$LOCK"; }

# Takes a small slot, or sets WHY and fails. A job that has just started has not yet
# used the memory it asked for, so its whole claim still counts against what is free.
take_small_slot() {
  local n file mine="" beside=0 claimed=0 free
  ! held "$BIG_LOCK" || beside=1
  for ((n = 1; n <= SMALL_SLOTS; n++)); do
    file="${BIG_LOCK}.small.${n}"
    if ! held "$file"; then
      mine="${mine:-$file}"
      continue
    fi
    beside=1
    if [ $(($(date +%s) - $(stat -c %Y "$file"))) -lt "$GROWING_SECONDS" ]; then
      claimed=$((claimed + $(awk '{ for (i = 1; i < NF; i++) if ($i == "needing") { print int($(i + 1)); exit } }' "$file")))
    fi
  done
  if [ -z "$mine" ]; then
    WHY="a small-job slot: ${SMALL_SLOTS} small jobs are running"
    return 1
  fi
  free=$(($(free_mb) - claimed))
  if [ "$beside" -eq 1 ] && [ "$free" -lt $((NEEDS + SPARE_MB)) ]; then
    WHY="memory: this job needs ${NEEDS} MB and ${SPARE_MB} MB to spare, ${free} MB is free, and other jobs are running"
    return 1
  fi
  LOCK="$mine"
  exec 9>>"$LOCK"
  flock -n 9
}

if [[ "${FOOTBAG_HEAVY_JOB_SMALL_MB:-}" =~ ^[1-9][0-9]{0,6}$ ]]; then
  NEEDS="$FOOTBAG_HEAVY_JOB_SMALL_MB"
  BIG_LOCK="$LOCK"
  told=0
  # One job at a time decides, so two never count the same free memory.
  exec 8>>"${BIG_LOCK}.small.gate"
  flock 8
  until take_small_slot; do
    flock -u 8
    [ "$told" -eq 1 ] || echo "[heavy-job] waiting for ${WHY}" >&2
    told=1
    sleep 2
    flock 8
  done
  record " needing ${NEEDS} MB" "$@"
  exec 8>&-
  [ "$told" -eq 0 ] || echo "[heavy-job] starting" >&2
else
  exec 9>>"$LOCK"
  if ! flock -n 9; then
    echo "[heavy-job] waiting for the machine's one heavy-job slot, held by: $(cat "$LOCK")" >&2
    flock 9
    echo "[heavy-job] slot free, starting" >&2
  fi
  record "" "$@"
fi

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
