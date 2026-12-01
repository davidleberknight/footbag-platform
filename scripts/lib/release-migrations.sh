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
