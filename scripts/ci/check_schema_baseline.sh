#!/usr/bin/env bash
# check_schema_baseline.sh
#
# Once production is live, every schema change reaches it as a numbered
# migration, so the frozen baseline (database/baseline-schema.sql, the schema
# production's database was built from at the final load) with every migration
# applied in order must build the same schema as database/schema.sql. A change
# to schema.sql with no migration behind it, or a migration with no matching
# schema.sql change, builds two different schemas and is refused here.
#
# Before go-live there is no baseline: every database, production's included,
# is rebuilt from schema.sql, which is then the whole schema, and the check
# passes saying so. The baseline is committed with the release-candidate freeze
# tag (scripts/freeze-schema-baseline.sh makes it), so the release that goes
# live carries it.
#
# Compared structurally, never as text: a column added by ALTER TABLE reads
# differently in sqlite_schema from one written in CREATE TABLE. Tables with
# each column's name, type, not-null, default and primary-key place; foreign
# keys with their columns and actions; indexes with their table, uniqueness,
# partial flag and columns in order; and the names of views and triggers.
# Not compared, because SQLite keeps them only as the text their author wrote,
# formatting and comments included: CHECK constraints, a partial index's WHERE,
# and the bodies of views and triggers. A change to one of those is held to its
# migration by review.
#
# Resolves its own root through git, so a test can stand up a throwaway
# repository and run this inside it; or takes the root as its one argument, a
# directory holding database/, as the release-candidate check passes a commit's
# own files. Needs sqlite3 only when a baseline exists.
#
# Usage: bash scripts/ci/check_schema_baseline.sh [<root>]
set -euo pipefail

ROOT="${1:-$(git rev-parse --show-toplevel)}"
BASELINE="${ROOT}/database/baseline-schema.sql"
SCHEMA="${ROOT}/database/schema.sql"
MIGRATIONS_DIR="${ROOT}/database/migrations"

if [[ ! -f "$BASELINE" ]]; then
  echo "[schema-baseline] pass (no frozen baseline: before go-live, schema.sql is the whole schema)"
  exit 0
fi
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "  FAIL: a frozen baseline exists, and sqlite3 is needed to build it; none is installed." >&2
  exit 1
fi
[[ -f "$SCHEMA" ]] || { echo "  FAIL: database/schema.sql is missing." >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
# A signal ends the run; a handler that only cleaned up would return to it.
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
trap "trap '' HUP INT TERM; exit 129" HUP

FINGERPRINT="
SELECT 'table|' || m.name || '|' || p.name || '|' || p.type || '|' || p.\"notnull\" || '|' || ifnull(p.dflt_value, '') || '|' || p.pk
  FROM sqlite_schema m JOIN pragma_table_info(m.name) p
 WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'
UNION ALL
SELECT 'fk|' || m.name || '|' || f.\"from\" || '|' || f.\"table\" || '|' || ifnull(f.\"to\", '') || '|' || f.on_update || '|' || f.on_delete
  FROM sqlite_schema m JOIN pragma_foreign_key_list(m.name) f
 WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'
UNION ALL
SELECT 'index|' || m.tbl_name || '|' || m.name || '|' || il.\"unique\" || '|' || il.partial || '|'
       || (SELECT group_concat(name, ',') FROM (SELECT name FROM pragma_index_info(m.name) ORDER BY seqno))
  FROM sqlite_schema m JOIN pragma_index_list(m.tbl_name) il ON il.name = m.name
 WHERE m.type = 'index' AND m.name NOT LIKE 'sqlite_%'
UNION ALL
SELECT m.type || '|' || m.name FROM sqlite_schema m WHERE m.type IN ('view', 'trigger')
ORDER BY 1;"

# build <db> <sql file>...: applies each file in order, stopping at the first error.
# Safe mode, as the deploy applies a migration: a file may change only this
# database, never run a program or reach another file.
build() {
  local db="$1" file
  shift
  for file in "$@"; do
    if ! sqlite3 -safe -bail "$db" < "$file" > "${WORK}/build.out" 2>&1; then
      echo "  FAIL: ${file#"${ROOT}/"} did not apply: $(tail -n 1 "${WORK}/build.out")" >&2
      exit 1
    fi
  done
}

shopt -s nullglob
migrations=("$MIGRATIONS_DIR"/*.sql)
shopt -u nullglob
build "${WORK}/replayed.db" "$BASELINE" "${migrations[@]+"${migrations[@]}"}"
build "${WORK}/schema.db" "$SCHEMA"
sqlite3 "${WORK}/replayed.db" "$FINGERPRINT" > "${WORK}/replayed.fp"
sqlite3 "${WORK}/schema.db" "$FINGERPRINT" > "${WORK}/schema.fp"

if ! diff -u --label "baseline + ${#migrations[@]} migration(s)" --label "database/schema.sql" \
     "${WORK}/replayed.fp" "${WORK}/schema.fp" > "${WORK}/diff"; then
  sed -n '3,$p' "${WORK}/diff" | grep -E '^[-+]' | sed 's/^/  /' >&2
  echo "  FAIL: the frozen baseline with every migration applied does not build the schema" >&2
  echo "        database/schema.sql describes (- only in the replay, + only in schema.sql)." >&2
  echo "        Once production is live, a schema change is a numbered migration in" >&2
  echo "        database/migrations/ together with the same change to schema.sql; never edit" >&2
  echo "        database/baseline-schema.sql, which is what production was built from." >&2
  exit 1
fi
echo "[schema-baseline] pass (baseline + ${#migrations[@]} migration(s) build database/schema.sql)"
