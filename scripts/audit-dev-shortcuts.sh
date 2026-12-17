#!/usr/bin/env bash
# scripts/audit-dev-shortcuts.sh -- production-residue gate.
#
# Runs the prefix-queries that detect rows persisted by the permanent
# dev/staging-only mechanisms (the register-allowlist admin bootstrap and the
# test-data persona harness: its grants and audit rows, its member and legacy
# account rows, and their addresses) and the developer-only fast outbox poll.
# None of them belongs in a production database; a non-zero count means
# dev/staging data leaked into prod. Exits 1 if any count > 0, and also if
# any count query cannot be read (an unread count is never taken as zero); a
# production deploy that ships a database runs it on the file it ships.
#
# (The `dev-shortcuts/*` created_by marker namespace it queries is a stable
# historical identifier, kept unchanged so existing rows and tests keep matching.)
#
# Reads FOOTBAG_DB_PATH (default: ./database/footbag.db). Works on any
# environment (dev, staging, production-DB-attached-for-audit); has no
# FOOTBAG_ENV guard.
#
# Usage:
#   ./scripts/audit-dev-shortcuts.sh
#   FOOTBAG_DB_PATH=/path/to/prod.db ./scripts/audit-dev-shortcuts.sh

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

total=0
QUERY_ERRORS=()

# Runs one count query and adds its result to the total. A query that fails
# (a missing table or column, a locked or corrupt file, no sqlite3 binary) or
# answers anything but a plain non-negative integer is recorded as an error
# with sqlite3's own message, never read as zero: an unread count proves
# nothing about the database.
run_count() {
  local label="$1"
  local sql="$2"
  local count
  if ! count=$(sqlite3 -readonly "${DB_FILE}" "${sql}" 2>&1); then
    printf '  %-32s ERROR: %s\n' "${label}:" "${count}" >&2
    QUERY_ERRORS+=("${label}: ${count}")
    return 0
  fi
  if [[ ! "${count}" =~ ^[0-9]+$ ]]; then
    printf '  %-32s ERROR: not a count: %s\n' "${label}:" "${count}" >&2
    QUERY_ERRORS+=("${label}: the query answered '${count}', not a count")
    return 0
  fi
  printf '  %-32s %s\n' "${label}:" "${count}" >&2
  total=$((total + count))
}

echo "dev-shortcuts audit (${DB_FILE}):"

run_count "reason_code dev_admin_*" \
  "SELECT COUNT(*) FROM member_tier_grants WHERE reason_code LIKE 'dev_admin_%';"

run_count "action_type admin.dev_*_grant" \
  "SELECT COUNT(*) FROM audit_entries WHERE action_type LIKE 'admin.dev_%_grant';"

run_count "created_by dev-shortcuts/*" \
  "SELECT COUNT(*) FROM member_tier_grants WHERE created_by LIKE 'dev-shortcuts/%';"

run_count "reason_code dev_persona_seed" \
  "SELECT COUNT(*) FROM member_tier_grants WHERE reason_code = 'dev_persona_seed.tier_grant';"

# Every persona harness audit marker: seed, switch, login and refresh.
run_count "action_type testkit.persona_*" \
  "SELECT COUNT(*) FROM audit_entries WHERE action_type LIKE 'testkit.persona\\_%' ESCAPE '\\';"

# The persona harness's own rows. The system member that owns the curated
# content is permanent production data and never matches: it is excluded by its
# flag, and its legacy account row is stamped as the system fixture, not 'test'.
run_count "members.id member_persona_*" \
  "SELECT COUNT(*) FROM members WHERE id LIKE 'member\\_persona\\_%' ESCAPE '\\' AND is_system = 0;"

run_count "members.login_email personas.test" \
  "SELECT COUNT(*) FROM members WHERE lower(login_email) LIKE '%@personas.test' AND is_system = 0;"

run_count "legacy_members email personas.test" \
  "SELECT COUNT(*) FROM legacy_members WHERE lower(legacy_email) LIKE '%@personas.test' OR lower(legacy_email2) LIKE '%@personas.test' OR lower(legacy_email3) LIKE '%@personas.test';"

run_count "legacy_members import_source test" \
  "SELECT COUNT(*) FROM legacy_members WHERE import_source = 'test';"

run_count "system_config cfg_dev_outbox_poll" \
  "SELECT COUNT(*) FROM system_config WHERE id = 'cfg_dev_outbox_poll';"

# Rows the persona seed makes under its own fixed id prefixes: clubs, events
# and old-site records.
run_count "clubs.id club-test-persona-*" \
  "SELECT COUNT(*) FROM clubs WHERE id LIKE 'club-test-persona-%';"

run_count "events.id event-test-persona-*" \
  "SELECT COUNT(*) FROM events WHERE id LIKE 'event-test-persona-%';"

run_count "historical_persons persona ids" \
  "SELECT COUNT(*) FROM historical_persons WHERE person_id LIKE 'person\\_persona\\_%' ESCAPE '\\' OR legacy_member_id LIKE 'legmem\\_persona\\_%' ESCAPE '\\';"

echo
status=0
if (( total > 0 )); then
  echo "FAIL: ${total} dev-shortcut row(s) detected. Must be zero before production deploy." >&2
  status=1
fi
if (( ${#QUERY_ERRORS[@]} > 0 )); then
  echo "ERROR: ${#QUERY_ERRORS[@]} count query(ies) could not be read, so the database is not proven free of dev-shortcut rows:" >&2
  printf '  - %s\n' "${QUERY_ERRORS[@]}" >&2
  status=1
fi
if (( status == 0 )); then
  echo "OK: zero dev-shortcut rows present."
fi
exit "${status}"
