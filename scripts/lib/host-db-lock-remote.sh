#!/usr/bin/env bash
# scripts/lib/host-db-lock-remote.sh -- one database operation at a time on a
# host.
#
# A restore, a code deploy (and the migration it may carry) and a rebuild each
# stop the service and change or replace the database. Two at once on one host,
# two operators or one operator in two terminals, interleave their stops,
# copies and swaps, and the database that ends up in place is neither's. Each
# remote half takes this lock before it touches anything and refuses when it is
# held, naming the run that holds it.
#
# The halves that only start or stop the app take it too: the restart, held until
# the stack answers ready, and the origin-failure rehearsal's stop. An app
# started while one of the operations above has it stopped takes writes into a
# database about to be replaced. So does the rotation of the web-to-worker
# secret, which rewrites the host env file a deploy also rewrites.
#
# The lock is the kernel's (flock) on a file under /run: it is released when the
# process holding it ends, however it ends, and /run is emptied at boot, so no
# lock outlives its run and none ever has to be broken by hand. The file also
# records who holds it, for the refusal to name.
#
# The backup service does not take it. systemd already runs one backup at a
# time, a restore takes its final backup while it holds this lock, and the
# operations stop the backup timer for their own windows.
#
# Sent on the stream ahead of a remote half, after the report library, so
# host_db_lock can report through crr_error. Defines functions only.
#
# Test seam: HOST_DB_LOCK_FILE replaces the lock file's path.

HOST_DB_LOCK_FILE="${HOST_DB_LOCK_FILE:-/run/footbag-db-operation.lock}"

# host_db_lock <operation>: takes the lock for the rest of the calling shell's
# life, or reports who holds it and returns 1.
host_db_lock() {
  local what="$1" holder
  if ! exec {HOST_DB_LOCK_FD}>>"$HOST_DB_LOCK_FILE"; then
    crr_error "could not open the database operation lock ${HOST_DB_LOCK_FILE}; refusing, since another operation could be running. Nothing was changed."
    return 1
  fi
  if ! flock -n "$HOST_DB_LOCK_FD"; then
    holder="$(head -n 1 "$HOST_DB_LOCK_FILE" 2>/dev/null)" || holder=""
    crr_error "another database operation is running on this host (${holder:-holder not recorded}), so this ${what} was refused. Let it finish, or find it with scripts/host-diagnostics.sh. Nothing was changed."
    return 1
  fi
  printf '%s, process %s, started %s\n' "$what" "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$HOST_DB_LOCK_FILE"
}
