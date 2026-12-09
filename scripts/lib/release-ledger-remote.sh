#!/usr/bin/env bash
# shellcheck shell=bash
# release-ledger-remote.sh -- does a database's migration ledger cover a release?
#
# Sent on the stream ahead of a remote half, which calls it; defines and runs
# nothing. The release's migrations arrive as "<filename> <sha256>" lines (from
# scripts/lib/release-migrations.sh on the workstation). The ledger is the
# schema_migrations table, read read-only, so the check cannot change the file
# it judges.

# release_ledger_gaps <db-file> <release-list> [<exempt-filename>]
#
# Prints one line per gap: "missing <filename>" for a release migration the
# ledger does not record, "changed <filename>" for one recorded with other
# bytes. The exempt filename is the migration the caller is about to apply.
# Returns 0 when the ledger was read (gaps or none), 2 when it could not be,
# with sqlite3's words on stderr: an unread ledger is never "no gaps".
release_ledger_gaps() {
  local db="$1" list="$2" exempt="${3:-}" ledger name sum recorded
  [[ -n "$list" ]] || return 0
  if ! ledger="$(sqlite3 -readonly "$db" \
      "SELECT filename || ' ' || checksum FROM schema_migrations;" 2>&1)"; then
    printf '%s\n' "$ledger" >&2
    return 2
  fi
  while read -r name sum; do
    [[ -n "$name" && "$name" != "$exempt" ]] || continue
    recorded="$(awk -v n="$name" '$1 == n { print $2; exit }' <<< "$ledger")"
    if [[ -z "$recorded" ]]; then
      echo "missing ${name}"
    elif [[ "$recorded" != "$sum" ]]; then
      echo "changed ${name}"
    fi
  done <<< "$list"
  return 0
}

# release_ledger_ahead <db-file> <release-list> <history>
#
# The other direction: migrations the ledger records that the release does not
# carry, so the release is older than the database. Additive ones are harmless,
# since older code never reads what they added. Prints one line for each that is
# not: "contraction <filename>" for one the history marks as a contraction,
# "unknown <filename>" for one the history does not hold at all, which is not
# known to be safe. Only numbered names are judged: after go-live a production
# migration is always a numbered, committed file. <history> is
# release_migration_history's output. Returns 0 when the ledger was read, 2 when
# it could not be, with sqlite3's words on stderr.
release_ledger_ahead() {
  local db="$1" list="$2" history="$3" names name kind
  if ! names="$(sqlite3 -readonly "$db" "SELECT filename FROM schema_migrations ORDER BY filename;" 2>&1)"; then
    printf '%s\n' "$names" >&2
    return 2
  fi
  while read -r name; do
    [[ "$name" =~ ^[0-9]{4}_ ]] || continue
    awk -v n="$name" '$1 == n { found = 1 } END { exit !found }' <<< "$list" && continue
    kind="$(awk -v n="$name" '$1 == n { print $2; exit }' <<< "$history")"
    case "$kind" in
      additive) ;;
      contraction) echo "contraction ${name}" ;;
      *) echo "unknown ${name}" ;;
    esac
  done <<< "$names"
  return 0
}
