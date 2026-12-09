#!/usr/bin/env bash
# shellcheck shell=bash
# release-migrations.sh -- the committed migrations a release carries.
#
# Sourced, never run. A code-only deploy to production must not ship a release
# whose code expects a migration the database has not had, and a restore must
# say when the snapshot it puts back is behind the release. Both need the same
# list from the tree being shipped: each committed migration's filename and the
# checksum of its bytes, which is what the host's migration ledger records.
# Kept here rather than in the deploy so the code deploy itself never names the
# database tree.

# release_migrations_list <repo-root>: one "<filename> <sha256>" line per
# committed migration, in filename order; nothing when there are none.
release_migrations_list() {
  local dir="$1/database/migrations" f
  [[ -d "$dir" ]] || return 0
  for f in "$dir"/*.sql; do
    [[ -f "$f" ]] || continue
    printf '%s %s\n' "$(basename "$f")" "$(sha256sum "$f" | cut -d' ' -f1)"
  done
}

# release_migration_history <repo-root>: one "<filename> contraction" or
# "<filename> additive" line per migration any branch of this checkout has ever
# committed, in filename order. A file is a contraction when any commit gave it
# a "-- CONTRACTION:" line. The host reads this to judge a release older than
# its ledger: running code that predates a contraction reads what the
# contraction removed. Fails, with git's words, when the history cannot be read.
release_migration_history() {
  local root="$1" all contracted name
  all="$(git -C "$root" log --all --format= --name-only -- 'database/migrations/*.sql')" || return 1
  contracted="$(git -C "$root" log --all --format= --name-only -G '^-- CONTRACTION:' -- 'database/migrations/*.sql')" || return 1
  while read -r name; do
    [[ -n "$name" ]] || continue
    if grep -qxF -e "$name" <<< "$contracted"; then
      printf '%s contraction\n' "$(basename "$name")"
    else
      printf '%s additive\n' "$(basename "$name")"
    fi
  done < <(sort -u <<< "$all")
}
