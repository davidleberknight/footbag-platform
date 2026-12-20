#!/usr/bin/env bash
# cutover-marker.sh
#
# Reads and moves the cutover marker, which lives in two places at once.
#
# At cutover the live database becomes the source of truth for content, and the
# destructive database-replacing deploy is refused from then on. That fact is
# recorded twice, because neither record covers both failure cases:
#
#   - FOOTBAG_CUTOVER_COMPLETE=1 in the host env file. Readable when the
#     database is not, which is what keeps a disaster rebuild possible at all.
#   - a system_config row with config_key 'post_cutover' in the database.
#     Travels with any copy of that database, so a restored snapshot stays
#     protected on whatever machine it lands.
#
# scripts/internal/deploy-rebuild-cutover-guard.sh reads both and refuses when
# they disagree, because one set without the other says the cutover was recorded
# half way and which half decides whether the host is protected. This script is
# how they stop disagreeing: it moves both together, in one act, so an operator
# cannot set one and forget the other.
#
# Why a script and not two typed commands: the reversal is the part that gets
# done wrong under pressure. The config table is append-only, so reversing the
# database marker means appending a superseding row rather than deleting or
# editing the one that is there, and an operator reaching for DELETE at 2am
# leaves a database that reads pre-cutover while its history says otherwise.
#
# Runs ON the host, as root (it writes the host env file and the live database).
#
# Usage:
#   scripts/cutover-marker.sh --status
#   scripts/cutover-marker.sh --set complete
#   scripts/cutover-marker.sh --set reversed
#   scripts/cutover-marker.sh --set complete --dry-run
#
# From a workstation, scripts/cutover-marker-host.sh runs this over the shared
# wire. That run takes the typed APPLY at the operator's own terminal and passes
# --confirmed-at-workstation, which skips the prompt below. The flag is honoured
# only when stdin is not a terminal, so a person at an interactive host shell is
# always prompted, and it is a flag rather than an environment variable, so
# nothing exported in a shell can stand in for the confirmation. The flag guards
# against a mistaken run, not against root on the host, who can pass it with
# stdin redirected or write both records directly; sudo on a host is already an
# administrator's route.
#
# Overrides, for the tests and for a non-standard host layout:
#   ENV_PATH   path to the host env file   (default /srv/footbag/env)
#   DB_PATH    path to the live database   (default: FOOTBAG_DB_PATH from the
#                                           env file, else /srv/footbag/db/footbag.db)
set -euo pipefail

MARKER_ENV_PATH="${ENV_PATH:-/srv/footbag/env}"
ACTION=""
DRY_RUN="no"
CONFIRMED_AT_WORKSTATION="no"
# One word for every confirmation in the tree. The direction comes from --set and
# is stated in full, with its consequences, immediately before the prompt; it was
# once also encoded in the phrase, which meant an operator had two phrases to look
# up here and a different pair in every other script.
CONFIRM_WORD="APPLY"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --status)   ACTION="status" ;;
    --set)      shift; ACTION="set-${1:-}" ;;
    --dry-run)  DRY_RUN="yes" ;;
    --confirmed-at-workstation) CONFIRMED_AT_WORKSTATION="yes" ;;
    -h|--help)  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"; exit 0 ;;
    *)          echo "ERROR: unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

case "$ACTION" in
  status|set-complete|set-reversed) ;;
  "")  echo "ERROR: one of --status or --set complete|reversed is required." >&2; exit 2 ;;
  *)   echo "ERROR: --set takes 'complete' or 'reversed'." >&2; exit 2 ;;
esac

# The workstation flag stands for a confirmation already typed elsewhere. At an
# interactive host shell nothing was typed elsewhere, so the flag is refused there
# rather than allowed to shorten the prompt a person in front of it should answer.
if [[ "$CONFIRMED_AT_WORKSTATION" == "yes" && -t 0 ]]; then
  echo "ERROR: --confirmed-at-workstation is for scripts/cutover-marker-host.sh, which" >&2
  echo "       asks for the confirmation at the operator's terminal. Run this without" >&2
  echo "       it at an interactive shell and answer the prompt. Neither marker was moved." >&2
  exit 2
fi

marker_env() {
  # The env file is absent anywhere but the host, and --status is meant to be
  # readable from anywhere: absent means "no value", and the caller falls back to
  # the default path. That was the intent of the suppressed stderr, and `pipefail`
  # defeated it — grep exits 2 on a missing file, the pipeline carried that out,
  # and the command substitution's failure tripped `set -e`, so the script died
  # with status 2 before printing a single line. A refusal with no reason is worse
  # than a wrong answer, and every test supplied an env file, so nothing caught it.
  #
  # A file that exists but cannot be read is a different thing and still says so:
  # the tolerated exit is named rather than swallowed with `|| true`, which would
  # hide a real read error exactly as it hid this one.
  [[ -f "$MARKER_ENV_PATH" ]] || return 0
  local value status=0
  value=$(grep -E "^$1=" "$MARKER_ENV_PATH" | tail -1 | cut -d= -f2-) || status=$?
  if (( status > 1 )); then
    echo "ERROR: $MARKER_ENV_PATH exists but could not be read (grep exit ${status})." >&2
    return "$status"
  fi
  printf '%s\n' "$value"
}

if [[ -n "${DB_PATH:-}" ]]; then
  MARKER_DB_PATH="$DB_PATH"
else
  MARKER_DB_PATH="$(marker_env FOOTBAG_DB_PATH)"
  MARKER_DB_PATH="${MARKER_DB_PATH:-/srv/footbag/db/footbag.db}"
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "ERROR: sqlite3 is unavailable, so the in-database marker cannot be read or" >&2
  echo "       written. Install sqlite3 on the host and retry." >&2
  exit 1
fi

# An absent env file is a host with no marker line. One that exists but cannot be
# read is "unreadable", never "reversed": reversed is the state in which the
# database-replacing rebuild deploy is armed, so a failed read must not report it.
read_env_marker() {
  [[ -f "$MARKER_ENV_PATH" ]] || { echo "reversed"; return; }
  local status=0
  grep -qxF 'FOOTBAG_CUTOVER_COMPLETE=1' "$MARKER_ENV_PATH" || status=$?
  case "$status" in
    0) echo "complete" ;;
    1) echo "reversed" ;;
    *) echo "unreadable" ;;
  esac
}

read_db_marker() {
  if [[ ! -f "$MARKER_DB_PATH" ]]; then
    echo "no-database"
    return
  fi
  if ! sqlite3 "file:${MARKER_DB_PATH}?mode=ro" 'SELECT count(*) FROM sqlite_master;' >/dev/null 2>&1; then
    echo "unreadable"
    return
  fi
  # A FAILED READ IS NOT A STATE, AND THIS IS THE WHOLE POINT OF THE FUNCTION.
  #
  # Discarding the query's stderr and exit status would fall through to the
  # empty-value branch and report "reversed", which is the worst available
  # direction to fail in: "reversed" is the state in which the
  # database-replacing rebuild deploy is ARMED, so a database that could not be
  # read would report that the live member data is not protected. A locked
  # database under load, a path pointing at some other SQLite file, and a schema
  # without this view all produce that, and all look exactly like a genuine
  # pre-cutover host.
  #
  # The probe above cannot stand in for this check. It asks whether the file is
  # a readable SQLite database, which every one of those cases satisfies; the
  # query can still fail afterwards, and between the two the database can also
  # become locked. So the real read reports its own failure.
  #
  # An EMPTY result is different and is a genuine answer: no row means no
  # marker, which is a pre-cutover host, which is reversed. Only a non-zero exit
  # distinguishes the two, and sqlite3's stderr is deliberately not swallowed so
  # the operator sees why.
  # Read the latest recorded marker, not the current-value view.
  #
  # That view answers "what is in effect now", which it decides by discarding any
  # row dated after the reading clock. For scheduled configuration that is the
  # point. For this marker it is a trap: the row is written with the writer's
  # clock and read back by a later process, and if the two clocks disagree by so
  # much as a millisecond in the wrong direction the freshly written row is
  # silently skipped and the view serves the value it just superseded. It does
  # not report anything: a stale answer and a correct one are the same shape.
  #
  # Clocks do disagree. A workstation under WSL2 has its clock stepped backward a
  # second or two whenever the hypervisor's time sync resyncs, and a database
  # copied from another host carries timestamps from that host's clock. Either one
  # turns this read into the previous marker value for the width of the skew.
  #
  # The marker is a latch rather than a schedule: it has no future-dated state and
  # the only question is which row was appended last. Ordering answers that
  # without consulting a clock at all. The tiebreak on rowid is insertion order,
  # for a fixture or a foreign database that lacks the table's uniqueness
  # constraint on (config_key, effective_start_at).
  local value
  if ! value=$(
    sqlite3 "file:${MARKER_DB_PATH}?mode=ro" \
      "SELECT value_json FROM system_config
         WHERE config_key = 'post_cutover'
         ORDER BY effective_start_at DESC, rowid DESC
         LIMIT 1;"
  ); then
    echo "unreadable"
    return
  fi
  # Quotes and padding stripped, as the deploy guard does, so a value the guard
  # reads as present is never reported here as reversed.
  value="${value//[[:space:]\"]/}"
  if [[ "$value" == "1" ]]; then echo "complete"; else echo "reversed"; fi
}

ENV_STATE="$(read_env_marker)"
DB_STATE="$(read_db_marker)"

echo "Cutover marker status"
echo "  env file  $MARKER_ENV_PATH"
echo "    FOOTBAG_CUTOVER_COMPLETE: $ENV_STATE"
echo "  database  $MARKER_DB_PATH"
echo "    post_cutover:             $DB_STATE"
if [[ "$ENV_STATE" != "$DB_STATE" && "$ENV_STATE" != "unreadable" && "$DB_STATE" != "no-database" && "$DB_STATE" != "unreadable" ]]; then
  echo "  WARNING: the two disagree. The destructive rebuild deploy refuses in this"
  echo "           state. Run --set complete or --set reversed to bring them together."
fi

if [[ "$ACTION" == "status" ]]; then
  exit 0
fi

TARGET="${ACTION#set-}"

if [[ "$DB_STATE" == "unreadable" ]]; then
  echo "ERROR: $MARKER_DB_PATH is present but unreadable, so its marker cannot be" >&2
  echo "       moved. Repair or replace the database first; moving only the env" >&2
  echo "       file would leave the two disagreeing." >&2
  exit 1
fi
if [[ "$ENV_STATE" == "unreadable" ]]; then
  echo "ERROR: $MARKER_ENV_PATH exists but cannot be read, so its marker line cannot" >&2
  echo "       be moved without risking the file's other lines. Repair its" >&2
  echo "       permissions first. Neither marker was moved." >&2
  exit 1
fi
if [[ "$DB_STATE" == "no-database" ]]; then
  echo "ERROR: no database at $MARKER_DB_PATH, so only half the marker could be" >&2
  echo "       moved. A host with no database is pre-cutover by definition; there" >&2
  echo "       is nothing here to protect yet." >&2
  exit 1
fi

if [[ "$TARGET" == "complete" ]]; then DB_VALUE="1"; else DB_VALUE="0"; fi

echo ""
echo "== Moving both markers to: $TARGET"
if [[ "$DRY_RUN" == "yes" ]]; then
  echo "    (dry run: nothing is written)"
  echo "    env file:  $([[ "$TARGET" == "complete" ]] && echo "append FOOTBAG_CUTOVER_COMPLETE=1" || echo "remove the FOOTBAG_CUTOVER_COMPLETE line")"
  echo "    database:  append a post_cutover row with value '$DB_VALUE'"
  echo "    a real run asks for the typed confirmation: $CONFIRM_WORD"
  exit 0
fi

# A typed phrase per direction. This script ships to the host with the deploy,
# both directions change what the destructive rebuild is allowed to do, and the
# reversal in particular removes that protection outright, so neither direction
# should be one keystroke away. A different phrase each way, so muscle memory
# from one cannot carry an operator through the other. --status and --dry-run
# never reach here.
#
# The prompt refuses a non-TTY stdin, matching the production-live marker it is
# paired with. The reasoning is not about how this script is invoked today but
# about the class of hazard: any caller that redirects a file into a script whose
# prompt reads stdin has the file's first line silently consumed as the answer,
# and an operator credential file is exactly the kind of thing that gets
# redirected into scripts around here. Refusing costs nothing, because moving a
# marker is a deliberate interactive act and is not scriptable in any case.
if [[ "$CONFIRMED_AT_WORKSTATION" == "yes" ]]; then
  echo ""
  echo "Confirmed at the operator's workstation; moving both markers to: $TARGET"
elif ! { [[ -t 0 ]] && [[ -t 1 ]] && [[ -t 2 ]]; }; then
  echo "" >&2
  echo "ERROR: moving the cutover marker requires an interactive terminal for its" >&2
  echo "       typed confirmation, but stdin/stdout/stderr are not all TTYs." >&2
  echo "       Re-run from an interactive shell. Do NOT redirect a credential file" >&2
  echo "       into this script: its prompt reads stdin. Neither marker was moved." >&2
  exit 1
fi

if [[ "$CONFIRMED_AT_WORKSTATION" != "yes" ]]; then
echo ""
if [[ "$TARGET" == "complete" ]]; then
  echo "This records the cutover as complete, on this host and inside the database."
  echo ""
  echo "From this point the database-replacing rebuild deploy refuses this host and any"
  echo "copy of this database, with no bypass flag, and every destructive seeder and"
  echo "loader refuses alongside it. The reversal exists and is this same script."
else
  echo "This REVERSES the cutover marker, re-arming the destructive rebuild deploy."
  echo ""
  echo "It removes the protection that stops a full-refresh deploy destroying the live"
  echo "database. Do this only for a deliberate disaster rebuild, and only while you"
  echo "accept that the loaded member data is no longer protected by this marker."
fi

echo ""
printf "Type '%s' to continue: " "$CONFIRM_WORD"
read -r TYPED
if [[ "$TYPED" != "$CONFIRM_WORD" ]]; then
  echo "Aborted: confirmation phrase not entered. Neither marker was moved." >&2
  exit 1
fi
fi

# The database first. If it fails the env file is untouched and the two still
# agree; the reverse order would leave the env file ahead of the database on any
# write error, which is the disagreement state the guard refuses.
sqlite3 "$MARKER_DB_PATH" "
  INSERT INTO system_config (id, created_at, config_key, value_json, effective_start_at, reason_text)
  VALUES (
    'cfg_post_cutover_' || strftime('%Y%m%d%H%M%f','now'),
    strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    'post_cutover',
    '$DB_VALUE',
    strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    'Cutover marker moved to $TARGET by cutover-marker.sh'
  );
"
echo "    database:  appended post_cutover = '$DB_VALUE'"

if [[ "$TARGET" == "complete" ]]; then
  if [[ "$(read_env_marker)" != "complete" ]]; then
    printf 'FOOTBAG_CUTOVER_COMPLETE=1\n' >> "$MARKER_ENV_PATH"
  fi
  echo "    env file:  FOOTBAG_CUTOVER_COMPLETE=1 present"
else
  if [[ -f "$MARKER_ENV_PATH" ]]; then
    # Every service on the host starts from this file, so it is never truncated
    # in place: the filtered copy is written beside the file it replaces, given
    # that file's mode (and owner, where this run may set it), and renamed over
    # it, so a failure at any point leaves the original whole. grep exits 1 when
    # the marker was the only line, which is a legitimate empty result; any
    # other failure is a read error and stops the run.
    MARKER_REAL="$(readlink -f "$MARKER_ENV_PATH")"
    MARKER_TMP="$(mktemp "$(dirname "$MARKER_REAL")/.env.cutover.XXXXXX")"
    trap 'rm -f "$MARKER_TMP"' EXIT
    # A signal ends the run; a handler that only cleaned up would return to it.
    trap "trap '' HUP INT TERM; exit 130" INT
    trap "trap '' HUP INT TERM; exit 143" TERM
    trap "trap '' HUP INT TERM; exit 129" HUP
    grep_status=0
    grep -vxF 'FOOTBAG_CUTOVER_COMPLETE=1' "$MARKER_REAL" > "$MARKER_TMP" || grep_status=$?
    if (( grep_status > 1 )); then
      echo "ERROR: $MARKER_ENV_PATH could not be read (grep exit ${grep_status}); it was left" >&2
      echo "       as it was. The database now reads reversed and the env file does not:" >&2
      echo "       repair the file's permissions and re-run --set reversed." >&2
      exit 1
    fi
    chmod --reference="$MARKER_REAL" "$MARKER_TMP"
    if (( EUID == 0 )); then chown --reference="$MARKER_REAL" "$MARKER_TMP"; fi
    mv -f "$MARKER_TMP" "$MARKER_REAL"
  fi
  echo "    env file:  FOOTBAG_CUTOVER_COMPLETE line removed"
fi

echo ""
echo "Both markers now read: $TARGET"
echo "Record the timestamps in the cutover log."
