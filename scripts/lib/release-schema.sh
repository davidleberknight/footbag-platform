#!/usr/bin/env bash
# shellcheck shell=bash
# release-schema.sh -- what the release says about the database's schema, read
# from the checkout on the workstation. Defines and runs nothing.
#
# The code deploy sends both to the host half, which compares them with the
# database it already holds: it never builds, ships or changes a database, and
# neither does anything here, which reads only the committed schema files and
# builds a throwaway database from schema.sql in a temporary directory.

# The table-and-column rows the host half compares, one "table|column" per line,
# sorted. Kept identical to the query the host half and the entry point's
# container read run, so the two sides compare like with like.
RELEASE_SCHEMA_FP_QUERY="SELECT m.name || '|' || p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' ORDER BY 1;"

# release_schema_fp <repo-root>
# Prints the fingerprint of a database built from the release's schema.sql.
# Returns 1, with the reason on stderr, when there is no sqlite3, no schema.sql,
# or it does not build: a fingerprint nobody could take is never sent as empty.
release_schema_fp() {
  local schema="$1/database/schema.sql" dir out rc=0
  command -v sqlite3 >/dev/null 2>&1 || { echo "no sqlite3 on this workstation to build ${schema} with" >&2; return 1; }
  [[ -f "$schema" ]] || { echo "${schema} is missing" >&2; return 1; }
  dir="$(mktemp -d)"
  if ! out="$(sqlite3 "${dir}/expected.db" < "$schema" 2>&1 >/dev/null)"; then
    rm -rf -- "$dir"; echo "${schema} did not build: ${out##*$'\n'}" >&2; return 1
  fi
  out="$(sqlite3 "${dir}/expected.db" "$RELEASE_SCHEMA_FP_QUERY" 2>&1)" || rc=$?
  rm -rf -- "$dir"
  if (( rc != 0 )) || [[ -z "$out" ]]; then echo "${schema} built no tables: ${out##*$'\n'}" >&2; return 1; fi
  printf '%s\n' "$out"
}

# release_baseline_sum <repo-root>
# Prints the sha256 of the release's frozen schema baseline, or nothing when the
# release carries none.
release_baseline_sum() {
  local baseline="$1/database/baseline-schema.sql"
  [[ -f "$baseline" ]] || return 0
  sha256sum "$baseline" | cut -d' ' -f1
}
