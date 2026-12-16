# shellcheck shell=bash
# Post-cutover refusal for the destructive database-replacing deploy.
#
# At cutover the live database becomes the single source of truth for content
# (freestyle content is edited in the running application from then on), and a
# database-replacing deploy would silently destroy those edits. The operator
# records the cutover in two places, and this guard reads both:
#
#   - FOOTBAG_CUTOVER_COMPLETE=1 appended to /srv/footbag/env on the host. It is
#     readable when the database is not, which is what keeps a disaster rebuild
#     possible at all.
#   - a system_config row with config_key 'post_cutover' and value '1' inside the
#     live database. It travels with any copy of that database, so a restored
#     snapshot stays protected on whatever machine it lands, which the env line
#     on one host can never do.
#
# Neither alone covers both cases, so both are kept. Keeping both means they can
# disagree, and a disagreement is never a state to deploy through: it says one
# was set without the other, or one was reversed without the other, and which of
# those it is decides whether this host is protected. The guard refuses and names
# which source says what rather than picking a winner.
#
# Invocation: prepended by scripts/deploy-rebuild.sh into the root ssh stream,
# ahead of the remote half, so it runs on the host as root BEFORE any live
# mutation (database replace, env edits, media wipe, service stop); its non-zero
# exit aborts the whole remote body. It also runs standalone for its tests, which
# point ENV_PATH and DB_PATH at fixture files.
#
# It reports through crr_error and crr_warn, from
# scripts/lib/closing-report-remote.sh, which the caller sends ahead of it on
# the same stream, so a refusal or a fallback lands in the deploy's closing
# report rather than only in the middle of its output.
#
# Rules:
#   - both markers absent          -> allowed (pre-cutover host)
#   - both markers present         -> refused, no bypass flag
#   - one present, one absent      -> refused; reconcile the two first
#   - env file missing             -> that marker reads absent (first bootstrap)
#   - database file missing        -> the env line decides alone. A fresh host has
#                                     no database yet, and a disaster rebuild
#                                     starts by moving the broken one aside.
#   - database unreadable, or no   -> the env line decides alone, with a warning.
#     sqlite3 on the host             Failing closed here would block the rebuild
#                                     in precisely the case it exists for.
#
# There is deliberately no in-band override. An operator who must rebuild a
# post-cutover host clears both markers as root on the host first: removing the
# env line, and appending a superseding post_cutover row of '0' (the config table
# is append-only, so the reversal is a new row, never an edit). Two deliberate
# out-of-band acts, in the operations guide's cutover section.
#
# The same guard also fronts the pre-live one-off migration, which may run on
# production only before the cutover. That caller sets CUTOVER_GUARD_SUBJECT to
# "one-off" on the stream ahead of this file, so a refusal names what was
# refused and gives that caller's way forward. Unset, every message is the
# database-replacing deploy's.

CUTOVER_GUARD_ENV_PATH="${ENV_PATH:-/srv/footbag/env}"
if [[ "${CUTOVER_GUARD_SUBJECT:-}" == "one-off" ]]; then
  CUTOVER_GUARD_REFUSING="refusing the pre-live one-off migration"
else
  CUTOVER_GUARD_REFUSING="refusing the database-replacing deploy"
fi

cutover_guard_env() {
  grep -E "^$1=" "$CUTOVER_GUARD_ENV_PATH" 2>/dev/null | tail -1 | cut -d= -f2-
}

# The host env file's FOOTBAG_DB_PATH is authoritative (the remote half deploys
# against it); the literal default is the last resort for a host with no env
# record yet. An explicit DB_PATH (the standalone fixture runs) wins over both.
if [[ -n "${DB_PATH:-}" ]]; then
  CUTOVER_GUARD_DB_PATH="$DB_PATH"
else
  CUTOVER_GUARD_DB_PATH="$(cutover_guard_env FOOTBAG_DB_PATH)"
  CUTOVER_GUARD_DB_PATH="${CUTOVER_GUARD_DB_PATH:-/srv/footbag/db/footbag.db}"
fi

CUTOVER_GUARD_ENV_MARKER="absent"
if [[ -f "$CUTOVER_GUARD_ENV_PATH" ]] \
  && grep -qxF 'FOOTBAG_CUTOVER_COMPLETE=1' "$CUTOVER_GUARD_ENV_PATH"; then
  CUTOVER_GUARD_ENV_MARKER="present"
fi

# 'unknown' is distinct from 'absent': it means the database could not answer,
# so it gets no vote rather than a silent "no".
CUTOVER_GUARD_DB_MARKER="absent"
if [[ ! -f "$CUTOVER_GUARD_DB_PATH" ]]; then
  CUTOVER_GUARD_DB_MARKER="unknown"
elif ! command -v sqlite3 >/dev/null 2>&1; then
  CUTOVER_GUARD_DB_MARKER="unknown"
  crr_warn "cutover guard: sqlite3 is unavailable on this host, so the in-database cutover marker could not be read; the env-file marker decides alone."
# The probe reads the schema rather than selecting a constant: SQLite opens a
# file lazily, so `SELECT 1` succeeds against a text file without ever touching
# the header, and a corrupt database would read as an empty one.
elif ! sqlite3 "file:${CUTOVER_GUARD_DB_PATH}?mode=ro" 'SELECT count(*) FROM sqlite_master;' >/dev/null 2>&1; then
  CUTOVER_GUARD_DB_MARKER="unknown"
  crr_warn "cutover guard: $CUTOVER_GUARD_DB_PATH is present but unreadable, so the in-database cutover marker could not be read; the env-file marker decides alone. sqlite3 said: $(sqlite3 "file:${CUTOVER_GUARD_DB_PATH}?mode=ro" 'SELECT count(*) FROM sqlite_master;' 2>&1 >/dev/null | tail -n 1)"
else
  # A FAILED QUERY IS 'unknown', NOT 'absent'.
  #
  # The distinction above is the whole design of this block, and discarding this
  # query's stderr and exit status would defeat it: anything that stopped the
  # read succeeding would fall through to the empty value and be recorded as a
  # definite "no marker here". The probe above cannot cover that, because it
  # asks only whether the file is a readable SQLite database,
  # which is satisfied by a database with an older schema, by a path pointing at
  # some other SQLite file, and by a database that is simply locked -- and this
  # runs on a host where the application is using that database.
  #
  # An EMPTY result is a real answer and stays 'absent': no row means no marker,
  # which is a pre-cutover host. Only a non-zero exit distinguishes the two.
  # stderr is discarded on the success path rather than merged, because a merged
  # warning would end up inside the value, and a contaminated value fails the
  # `== "1"` test and lands on 'absent' -- the unsafe direction. The failure path
  # re-runs the query to collect the message, which costs nothing because it only
  # happens when the read has already failed.
  # The latest recorded marker row, not the current-value view. That view drops any
  # row dated after the reading clock and silently answers with the row before it,
  # so a marker written on one host and read on another, or written seconds before
  # a hypervisor time sync steps this clock backward, reads as the value it
  # superseded. Here that is the unsafe direction: a host whose operator has just
  # recorded the cutover would look pre-cutover and this guard would let the
  # database-replacing deploy through. The marker is a latch with no future-dated
  # state, so the newest row by its own write time is the answer, insertion order
  # breaking a tie, and the reading clock is never consulted. Every marker row is
  # appended by the cutover-marker script, one operator run at a time, so write
  # time follows append order.
  if ! CUTOVER_GUARD_DB_VALUE=$(
    sqlite3 "file:${CUTOVER_GUARD_DB_PATH}?mode=ro" \
      "SELECT value_json FROM system_config
         WHERE config_key = 'post_cutover'
         ORDER BY effective_start_at DESC, rowid DESC
         LIMIT 1;" 2>/dev/null
  ); then
    CUTOVER_GUARD_DB_MARKER="unknown"
    CUTOVER_GUARD_DB_ERR=$(
      sqlite3 "file:${CUTOVER_GUARD_DB_PATH}?mode=ro" \
        "SELECT value_json FROM system_config
           WHERE config_key = 'post_cutover'
           ORDER BY effective_start_at DESC, rowid DESC
           LIMIT 1;" 2>&1 >/dev/null
    ) || true
    crr_warn "cutover guard: $CUTOVER_GUARD_DB_PATH is a readable database but its cutover marker could not be read, so it gets no vote; the env-file marker decides alone. sqlite3 said: ${CUTOVER_GUARD_DB_ERR}"
    CUTOVER_GUARD_DB_VALUE=""
  else
    # The value is stored as JSON, so it may arrive quoted, and a hand-edited
    # row may carry padding. Either read as absent would let this deploy through.
    CUTOVER_GUARD_DB_VALUE="${CUTOVER_GUARD_DB_VALUE//[[:space:]\"]/}"
    if [[ "$CUTOVER_GUARD_DB_VALUE" == "1" ]]; then
      CUTOVER_GUARD_DB_MARKER="present"
    fi
  fi
fi

if [[ "$CUTOVER_GUARD_ENV_MARKER" == "present" && "$CUTOVER_GUARD_DB_MARKER" == "absent" ]] \
  || [[ "$CUTOVER_GUARD_ENV_MARKER" == "absent" && "$CUTOVER_GUARD_DB_MARKER" == "present" ]]; then
  crr_error "${CUTOVER_GUARD_REFUSING}: the two cutover markers disagree (env file: $CUTOVER_GUARD_ENV_MARKER, database: $CUTOVER_GUARD_DB_MARKER)."
  echo "       $CUTOVER_GUARD_ENV_PATH marker FOOTBAG_CUTOVER_COMPLETE: $CUTOVER_GUARD_ENV_MARKER" >&2
  echo "       $CUTOVER_GUARD_DB_PATH marker post_cutover: $CUTOVER_GUARD_DB_MARKER" >&2
  echo "       One was set, or reversed, without the other. Which of those it is decides" >&2
  echo "       whether this host is protected, so the guard will not choose for you." >&2
  echo "       Reconcile both markers as root on the host, then retry. Setting the" >&2
  echo "       cutover means the env line plus a post_cutover row of '1'; reversing it" >&2
  echo "       means removing the env line plus appending a superseding row of '0'." >&2
  exit 1
fi

if [[ "$CUTOVER_GUARD_ENV_MARKER" == "present" || "$CUTOVER_GUARD_DB_MARKER" == "present" ]]; then
  crr_error "${CUTOVER_GUARD_REFUSING}: this host is post-cutover."
  if [[ "${CUTOVER_GUARD_SUBJECT:-}" == "one-off" ]]; then
    echo "       A one-off migration runs on production only before launch. Commit it as" >&2
    echo "       database/migrations/NNNN_name.sql and deploy it from the tree." >&2
  else
    echo "       The live database became the source of truth at cutover and a rebuild" >&2
    echo "       deploy would destroy live content edits. Use scripts/deploy-code.sh for" >&2
    echo "       code deploys. There is no bypass flag; a disaster rebuild requires" >&2
    echo "       deliberately clearing both markers as root on the host first." >&2
  fi
  exit 1
fi

# Handshake consumed by the destructive remote half, set only after both marker
# reads above have run and agreed in this same shell stream. The production-live
# guard sets its own, and the remote half requires both, so dropping either guard
# from the caller's stream is refused rather than silently satisfied by the other.
CUTOVER_GUARD_RAN=1
