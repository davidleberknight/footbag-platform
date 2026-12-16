#!/usr/bin/env bash
# freeze-schema-baseline.sh -- write the frozen schema baseline,
# database/baseline-schema.sql, for the release-candidate freeze.
#
# WHY THIS EXISTS.
#
# Once production is live its database changes only by numbered migration, and
# CI proves that with scripts/ci/check_schema_baseline.sh: the schema
# production was built from, with every migration applied, must build the
# schema database/schema.sql describes. That needs a copy of the schema as it
# stood when production was loaded. This script makes that copy, once, before
# the first release-candidate tag; the release-candidate check (p3-1) then
# refuses any tag that does not carry it byte-identical to schema.sql, so the
# release that goes live carries the schema its database was built from.
#
# A schema fix during the freeze changes schema.sql and the baseline together,
# by hand, in the same commit: every database is still rebuilt then. After
# go-live the baseline is never edited.
#
# Refuses when the baseline already exists (making it again would hide a schema
# change), and when database/schema.sql has uncommitted changes (the copy must be
# of a schema someone can name by commit). Writes one file in this checkout and
# nothing else; committing it is the operator's.
#
# Usage:
#   bash scripts/freeze-schema-baseline.sh
#
# Exit: 0 the baseline was written and is identical to schema.sql; 1 refused
# or failed; 2 a usage error (this script takes no argument).
#
# Test seam (CI only), announced on stderr:
#   FREEZE_BASELINE_ROOT  the checkout whose database/ is read and written
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

case "${1:-}" in
  -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  "") ;;
  *) cr_error "unknown argument '$1'. This script takes none."; exit 2 ;;
esac

ROOT="${FREEZE_BASELINE_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
[[ -n "${FREEZE_BASELINE_ROOT:-}" ]] && echo "SYNTHETIC: FREEZE_BASELINE_ROOT='${ROOT}' -- this run writes no real baseline." >&2
SCHEMA="${ROOT}/database/schema.sql"
BASELINE="${ROOT}/database/baseline-schema.sql"

[[ -f "$SCHEMA" ]] || cr_die "${SCHEMA} does not exist. Nothing was written."
if [[ -e "$BASELINE" ]]; then
  cr_die "database/baseline-schema.sql already exists. It is frozen once; a schema fix during the freeze edits it and schema.sql together, and after go-live it is never edited. Nothing was written."
fi
status="$(git -C "$ROOT" status --porcelain -- database/schema.sql)" \
  || cr_die "git could not read the state of database/schema.sql in ${ROOT}. Nothing was written."
[[ -z "$status" ]] \
  || cr_die "database/schema.sql has uncommitted changes (${status}). Commit them first, so the baseline is a schema a commit names. Nothing was written."

tmp="$(mktemp "${BASELINE}.XXXXXX")"
cr_cleanup rm -f "$tmp"
cp -- "$SCHEMA" "$tmp"
chmod 644 "$tmp"
mv -f -- "$tmp" "$BASELINE"

cmp -s -- "$SCHEMA" "$BASELINE" || cr_die "database/baseline-schema.sql was written but differs from database/schema.sql. Remove it and run this again."
cr_proved "database/baseline-schema.sql is written, byte-identical to database/schema.sql; commit it before the release-candidate tag"
cr_finish
