# shellcheck shell=bash
# public-snapshot.sh -- where the public snapshot is kept and what it must be.
#
# The public snapshot is a database of the site's public content with no
# member's data in it. One script fetches it and another installs it as the
# local database; both read these, so the two cannot come to disagree about the
# file or about what makes it safe to use.
#
# Sourced after host-env-remote.sh and closing-report.sh; runs nothing itself.
#
# Functions (a refusal is printed on stderr and returns 1):
#   public_snapshot_dir            prints the folder the snapshot is kept in
#   public_snapshot_file           prints the snapshot's path
#   public_snapshot_folder_ready   makes that folder, refusing one that is a link
#   public_snapshot_check <db>     true when <db> is an undamaged public snapshot
#                                  holding no account but the system member's

_PUBLIC_SNAPSHOT_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=project-folder.sh
source "${_PUBLIC_SNAPSHOT_LIB_DIR}/project-folder.sh"

public_snapshot_dir() { printf '%s\n' "$(project_folder_root)/public-site-data"; }
public_snapshot_file() { printf '%s\n' "$(public_snapshot_dir)/footbag-public.db"; }

public_snapshot_folder_ready() {
  local dir at
  dir="$(public_snapshot_dir)"
  for at in "$(project_folder_root)" "$dir"; do
    if [[ -L "$at" ]]; then
      echo "ERROR: ${at} is a link; downloads are kept only in real folders" >&2
      return 1
    fi
  done
  mkdir -p -- "$dir"
}

# Read-only, so judging the file cannot change it.
public_snapshot_check() {
  local db="$1" answer
  if ! answer="$(sqlite3 -readonly "$db" "
      SELECT (SELECT group_concat(integrity_check) FROM pragma_integrity_check)
        || '|' || (SELECT COUNT(*) FROM system_config WHERE config_key = 'public_snapshot')
        || '|' || (SELECT COUNT(*) FROM system_config WHERE config_key = 'production_copy')
        || '|' || (SELECT COUNT(*) FROM members WHERE is_system = 1)
        || '|' || (SELECT COUNT(*) FROM members WHERE is_system <> 1);" 2>&1)"; then
    echo "ERROR: ${db} could not be read as a site database: ${answer##*$'\n'}" >&2
    return 1
  fi
  if [[ "$answer" != "ok|1|0|1|0" ]]; then
    echo "ERROR: ${db} is not a usable public snapshot." >&2
    echo "       Expected ok|1|0|1|0, read ${answer} (file intact, snapshot marker," >&2
    echo "       production-copy marker, system member, other members)." >&2
    return 1
  fi
}
