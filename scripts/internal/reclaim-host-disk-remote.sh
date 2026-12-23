#!/usr/bin/env bash
# Root-side body of scripts/reclaim-host-disk.sh. Never run directly: it runs
# as root because the wrapper pipes it into sudo, after the password line and
# its one assignment on the same stdin stream, behind the remote report library,
# the host lock library and the database-copy pruning helper.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS"; printf 'APPLY=%q\n' "$APPLY";
#     cat scripts/lib/closing-report-remote.sh scripts/lib/host-db-lock-remote.sh \
#         scripts/internal/prune-db-copies.sh \
#         scripts/internal/reclaim-host-disk-remote.sh; } \
#     | ssh REMOTE 'sudo -k -S -p "" bash'
#
# It first shows where the disk went: free space on the root and data
# filesystems, Docker's own accounting of images, containers and build cache,
# the journal's size, and every database copy a deploy or a restore set aside.
# With APPLY=1 it then reclaims exactly what a deploy reclaims before it loads
# new images, plus the set-aside database copies past their seven days, and
# shows free space again:
#
#   - the journal, down to the size cap its own setting gives it, never by age:
#     it holds the only record of sign-ins, sudo and backups;
#   - dangling images, which is what each release's previous image becomes;
#   - the build cache;
#   - footbag.db.pre-migration.*, footbag.db.pre-restore.* and
#     footbag.db.pre-restore-wal.* older than seven days, by the timestamp in
#     their names, the newest of each kind once older than thirty
#     (prune-db-copies.sh).
#
# What it never touches: a tagged image, whatever the container state, so the
# current release survives a stack that is down; any container; the live
# database and its sidecars; any other file. `docker system prune -a` is never
# used, because with the stack down it removes the current release's images.
#
# Required shell variables (emitted by the caller ahead of this body):
#   APPLY     1 to reclaim, 0 to report only
# Optional, overridable so this body also runs standalone for its tests:
#   DB_DIR    the database directory (default /srv/footbag/db)
#   DATA_DIR  the data filesystem to report (default /srv/footbag)
set -euo pipefail

: "${APPLY:?remote half requires APPLY}"
DB_DIR="${DB_DIR:-/srv/footbag/db}"
DATA_DIR="${DATA_DIR:-/srv/footbag}"
[[ "$APPLY" == 0 || "$APPLY" == 1 ]] || { crr_error "APPLY must be 0 or 1, not '${APPLY}'"; crr_finish; }

# step <label> -- <command...>: runs one step. A failure is already recorded by
# crr_run as an error carrying the tool's last line, so the run goes on to the
# next step: one read or removal that fails hides none of the others.
step() { crr_run --errors '' --warnings '' "$@" || return 0; }

show_space() {
  echo "== free space ($1)"
  # The data directory gets its own line only when it is a separate filesystem.
  if [[ "$(stat -c %d "$DATA_DIR")" == "$(stat -c %d /)" ]]; then
    step "free space" -- df -h /
  else
    step "free space" -- df -h / "$DATA_DIR"
  fi
}

show_space "before"
echo "== Docker images, containers and build cache"
step "docker accounting" -- docker system df
echo "== journal"
step "journal size" -- journalctl --disk-usage
echo "== database copies set aside by a deploy or a restore (kept seven days, the newest of each kind thirty)"
shopt -s nullglob
copies=("${DB_DIR}"/footbag.db.pre-migration.* "${DB_DIR}"/footbag.db.pre-restore.* "${DB_DIR}"/footbag.db.pre-restore-wal.*)
shopt -u nullglob
if (( ${#copies[@]} )); then
  step "database copies" -- du -h -- "${copies[@]}"
else
  echo "  none"
fi

if [[ "$APPLY" == 0 ]]; then
  echo "== report only: nothing was removed"
  crr_finish
fi

# A restore or a deploy running now set one of these copies aside as its way
# back, or has just loaded the images, so nothing is removed under it.
host_db_lock "disk reclaim" || crr_finish

echo "== reclaiming"
step "journal vacuum" -- journalctl --vacuum-size=1G
step "dangling images" -- docker image prune -f
step "build cache" -- docker builder prune -af
# A copy kept for a reason, or one it could not delete, is already a warning
# from the helper; a copy left in place is disk, not data loss.
prune_db_copies "$DB_DIR" || crr_warn "the database copies in ${DB_DIR} were not all pruned (the reason is above)"
show_space "after"
crr_finish
