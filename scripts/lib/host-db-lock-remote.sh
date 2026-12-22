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
# the stack answers ready, the origin-failure rehearsal's stop, and the stop the
# two outage drills share. An app started while one of the operations above has
# it stopped takes writes into a database about to be replaced. So does the
# rotation of the web-to-worker secret, which rewrites the host env file a deploy
# also rewrites, and an applied disk reclaim, which deletes the database copies
# and images those operations set aside or load.
#
# The runtime pause switches take it only when it is free. They are the emergency
# stop for payments and mail, so nothing holding the host may refuse one; the run
# goes ahead and warns that the database it wrote to may be replaced.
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

# host_db_lock_try <operation>: takes the lock as host_db_lock does, or returns 1
# with who holds it in HOST_DB_LOCK_HOLDER, reporting nothing. For an emergency
# stop, which goes ahead either way and only has to say what it ran beside.
HOST_DB_LOCK_HOLDER=""
host_db_lock_try() {
  local what="$1"
  HOST_DB_LOCK_HOLDER=""
  if ! exec {HOST_DB_LOCK_FD}>>"$HOST_DB_LOCK_FILE"; then
    HOST_DB_LOCK_HOLDER="an operation that could not be ruled out (${HOST_DB_LOCK_FILE} could not be opened)"
    return 1
  fi
  if ! flock -n "$HOST_DB_LOCK_FD"; then
    HOST_DB_LOCK_HOLDER="$(head -n 1 "$HOST_DB_LOCK_FILE" 2>/dev/null)" || HOST_DB_LOCK_HOLDER=""
    HOST_DB_LOCK_HOLDER="${HOST_DB_LOCK_HOLDER:-an operation that did not record its name}"
    return 1
  fi
  printf '%s, process %s, started %s\n' "$what" "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$HOST_DB_LOCK_FILE"
}
