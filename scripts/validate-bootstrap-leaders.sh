#!/usr/bin/env bash
# scripts/validate-bootstrap-leaders.sh -- pre-cutover gate G8.
#
# Counts club_bootstrap_leaders rows: the contacts each public club's old page
# lists, who are asked at sign-up whether they lead the club. None at all means
# the club load did not run. The minimum is 1 row; an operator who knows the
# expected count raises it via FOOTBAG_BOOTSTRAP_LEADER_MIN.
#
# Reads FOOTBAG_DB_PATH (default: ./database/footbag.db).

set -euo pipefail
# Streamed to a host and run from a process substitution, $0 is not a file and
# there is no checkout to move into; the database then comes from FOOTBAG_DB_PATH.
if [[ -f "$0" ]]; then
  cd "$(dirname "$0")/.."
fi

DB_FILE="${FOOTBAG_DB_PATH:-./database/footbag.db}"
if [[ ! -f "${DB_FILE}" ]]; then
  echo "DB file not found: ${DB_FILE}" >&2
  exit 1
fi

q() { sqlite3 -readonly "${DB_FILE}" "$1"; }

MIN="${FOOTBAG_BOOTSTRAP_LEADER_MIN:-1}"
total=$(q "SELECT COUNT(*) FROM club_bootstrap_leaders;")

if [[ "${total}" -lt "${MIN}" ]]; then
  printf 'GATE: G8 FAIL: %d club_bootstrap_leaders rows (< minimum %d)\n' "${total}" "${MIN}"
  exit 1
fi

printf 'GATE: G8 PASS: %d club_bootstrap_leaders rows (>= minimum %d)\n' "${total}" "${MIN}"
exit 0
