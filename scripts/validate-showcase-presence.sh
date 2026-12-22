#!/usr/bin/env bash
# scripts/validate-showcase-presence.sh -- asserts the permanent showcase
# event and its Footbag Hacky Hall-of-Fame persona are PRESENT, and joined, in
# the target database.
#
# The showcase event (tagged #event_2025_beaver_open) and the "Footbag Hacky"
# historical person are permanent records that ship in every environment,
# production included. They are the only surface linking the Footbag Hacky
# system account to a visible event, result, and historical-person record, so
# a build that dropped them must not reach production. The link is the point, so
# this gate counts the whole chain, from the event under its tag through its
# result and that result's participant to the person, and fails loudly when
# nothing completes it, naming the count at each step so the operator can see
# which one is missing and rebuild. A database it cannot read is reported as
# unread, never as records missing.
#
# The verdict is one GATE: line on stdout, passing or failing, because a host
# this is streamed to sends nothing else back.
#
# Reads FOOTBAG_DB_PATH (default: ./database/footbag.db).
#
# Exit: 0 the chain is there, 1 it is not or could not be read.

set -euo pipefail
# Streamed to a host and run from a process substitution, $0 is not a file and
# there is no checkout to move into; the database then comes from FOOTBAG_DB_PATH,
# and the GATE: line is the whole report, since the report library is not there.
REPORTING=0
if [[ -f "$0" ]]; then
  cd "$(dirname "$0")/.."
  # shellcheck source=scripts/lib/closing-report.sh
  source scripts/lib/closing-report.sh
  REPORTING=1
fi

DB_FILE="${FOOTBAG_DB_PATH:-./database/footbag.db}"

fail_gate() {
  echo "GATE: SHOWCASE-PRESENCE FAIL: $1"
  if (( REPORTING )); then cr_die "$1"; fi
  exit 1
}

if [[ ! -f "${DB_FILE}" ]]; then
  fail_gate "DB not found at ${DB_FILE}"
fi

# Each count adds one step to the one before it, so the first zero is the
# missing link.
SQL="
WITH tag AS (SELECT id FROM tags WHERE tag_normalized = '#event_2025_beaver_open'),
     event AS (SELECT id FROM events WHERE hashtag_tag_id IN (SELECT id FROM tag)),
     result AS (SELECT id FROM event_result_entries WHERE event_id IN (SELECT id FROM event)),
     person AS (SELECT person_id FROM historical_persons WHERE person_name = 'Footbag Hacky')
SELECT (SELECT COUNT(*) FROM person), (SELECT COUNT(*) FROM tag),
       (SELECT COUNT(*) FROM event), (SELECT COUNT(*) FROM result),
       (SELECT COUNT(*) FROM event_result_entry_participants
         WHERE result_entry_id IN (SELECT id FROM result)
           AND historical_person_id IN (SELECT person_id FROM person));"

if ! counts="$(sqlite3 -readonly "${DB_FILE}" "${SQL}")" \
    || [[ ! "${counts}" =~ ^[0-9]+(\|[0-9]+){4}$ ]]; then
  fail_gate "the showcase records could not be read from the database, so nothing was checked"
fi
IFS='|' read -r hacky beaver events results linked <<<"${counts}"

if (( linked == 0 )); then
  fail_gate "showcase records missing (Footbag Hacky rows: ${hacky}; #event_2025_beaver_open tags: ${beaver}; events under that tag: ${events}; results on that event: ${results}; results linked to Footbag Hacky: ${linked}). Rebuild the database so script 08 seeds them."
fi

echo "GATE: SHOWCASE-PRESENCE PASS: showcase event, its result and Footbag Hacky present and linked"
if (( REPORTING )); then
  cr_proved "the showcase event leads through its result to the Footbag Hacky historical person"
  cr_finish
fi
exit 0
