#!/usr/bin/env bash
# Root-side body for reading or setting one of the platform's runtime kill
# switches on a deployed host. Never run directly: it expects the variable
# assignments its caller emits ahead of this body on the same stdin stream, and
# it runs as root because the caller pipes it into sudo.
#
# One body serves every switch, because how a switch is written is the part that
# must not vary: the append-only insert, the millisecond timestamp, the reason
# quoting and the read-back are the same whether payments or outbound mail is
# being stopped. The caller names the key and owns the wording around it.
#
# Invoked via scripts/payments-pause.sh, scripts/outbound-mail-pause.sh or
# scripts/bulk-send-pause.sh:
#   { printf '%s\n' "$SUDO_PASS";
#     printf 'DB_FILE=%q\n' "$path";
#     printf 'CONFIG_KEY=%q\n' "payments_paused|email_outbox_paused|bulk_send_paused";
#     printf 'ACTION=%q\n' "status|pause|resume";
#     printf 'REASON=%q\n' "$reason";
#     cat scripts/lib/host-db-lock-remote.sh scripts/internal/runtime-pause-remote.sh;
#   } | ssh REMOTE 'sudo -k -S -p "" bash'
#
# The database file and its directory belong to the account the containers run
# as, and the operator's shell cannot reach them, so the body arrives as root.
# Every sqlite3 call then drops to the database file's own owner. In WAL mode an
# open creates the -wal and -shm files beside the database, and a root-owned
# pair left there while the stack is stopped, which is exactly when an incident
# pulls this lever, is a pair the application cannot open on its next start.
# Beyond the row it inserts, this body writes no file anywhere on the host and
# leaves nothing staged for a crash or an interrupt to skip cleaning up.
#
# system_config is append-only, enforced by triggers. Setting the switch is
# therefore an INSERT of a newer effective row, never an UPDATE, and the history
# of every pause and resume stays on the table as its own audit trail. The
# reading is taken from system_config_current, the same view the application
# reads, so what this prints is what the running platform will act on.
#
# Required shell variables (emitted by the caller ahead of this body):
#   DB_FILE     absolute path of the SQLite database
#   CONFIG_KEY  which switch to read or write
#   ACTION      status | pause | resume
#   REASON   free text recorded on the row (ignored by status)
#   ACTOR    member id of an admin member, recorded on the row (optional; a
#            non-admin or unknown id is refused and nothing is written)
#
# A caller on the closing-report library sends scripts/lib/closing-report-remote.sh
# on the same stream just ahead of this body, so every problem met here is marked
# for the caller's closing report and crr_finish ends the run, non-zero when any
# was an error. A caller that does not send it gets the same two calls in plain
# form below: the problem printed as an ERROR line, and the exit status still
# following from it. The SWITCH_PAUSED line on stdout is the read-back every
# caller judges, and is the same either way. A SWITCH_HELD_BY line on stdout names
# the operation holding the host while the switch was written.

set -euo pipefail

if ! declare -F crr_finish >/dev/null; then
  _rp_failed=0
  crr_error() { echo "ERROR: $*" >&2; _rp_failed=1; }
  crr_finish() { exit "$_rp_failed"; }
fi

: "${DB_FILE:?remote half requires DB_FILE}"
: "${CONFIG_KEY:?remote half requires CONFIG_KEY}"
: "${ACTION:?remote half requires ACTION}"
: "${REASON:=set by a runtime-pause script}"
: "${ACTOR:=}"

# The key names a row this body will write, so it is checked against the switches
# that exist rather than passed through. A typo would otherwise insert a
# configuration row nothing reads and report success: the switch would appear to
# have moved while the platform carried on unchanged.
case "$CONFIG_KEY" in
  payments_paused|email_outbox_paused|bulk_send_paused) ;;
  *) crr_error "unknown CONFIG_KEY '$CONFIG_KEY'."; crr_finish ;;
esac

command -v sqlite3 >/dev/null 2>&1 || {
  crr_error "sqlite3 CLI is not installed on this host (apt-get install -y sqlite3)."
  crr_finish
}

if [[ ! -r "$DB_FILE" ]]; then
  crr_error "$DB_FILE does not exist or is unreadable even as root."
  crr_finish
fi

DB_OWNER_UID="$(stat -c %u "$DB_FILE")"
DB_OWNER_GID="$(stat -c %g "$DB_FILE")"

# sqlite3 as the database file's owner. Running as root with a database some
# other account owns, the call drops to that account; otherwise it already runs
# as the owner, or the owner is root, and needs no change.
db_sqlite() {
  if [[ "$(id -u)" == "0" && "$DB_OWNER_UID" != "0" ]]; then
    setpriv --reuid="$DB_OWNER_UID" --regid="$DB_OWNER_GID" --clear-groups -- sqlite3 "$@"
  else
    sqlite3 "$@"
  fi
}

# A read that fails ends the run with sqlite3's own message, so the caller lists
# why the switch could not be read rather than only that the session failed.
read_state() {
  local out
  if ! out="$(db_sqlite "$DB_FILE" \
      "SELECT COALESCE((SELECT value_json FROM system_config_current
                        WHERE config_key = '${CONFIG_KEY}'), '0');" 2>&1)"; then
    crr_error "could not read ${CONFIG_KEY} from ${DB_FILE}: $(tail -n 1 <<<"$out")"
    crr_finish
  fi
  printf '%s' "$out"
}

before="$(read_state)"

if [[ "$ACTION" == "status" ]]; then
  printf 'SWITCH_PAUSED=%s\n' "$before"
  crr_finish
fi

case "$ACTION" in
  pause)  want=1 ;;
  resume) want=0 ;;
  *) crr_error "unknown ACTION '$ACTION'."; crr_finish ;;
esac

# A restore or a deploy running now may replace the database this row goes into,
# and the switch would silently go back with it. An emergency stop is never
# refused for that, so the lock is held through the write when it is free, and
# when it is not the caller is told who has it. A caller that does not send the
# lock library runs under a lock of its own or takes none.
if declare -F host_db_lock_try >/dev/null && ! host_db_lock_try "runtime switch ${CONFIG_KEY}"; then
  printf 'SWITCH_HELD_BY=%s\n' "$HOST_DB_LOCK_HOLDER"
fi

if [[ "$before" == "$want" ]]; then
  echo "    already in the requested state; no row written" >&2
  printf 'SWITCH_PAUSED=%s\n' "$before"
  crr_finish
fi

# A second-resolution timestamp could collide with an existing row on the
# UNIQUE (config_key, effective_start_at) constraint if the switch were flipped
# twice inside one second. Millisecond resolution matches what the application
# writes and makes that practically impossible; a collision would abort the
# INSERT rather than silently overwriting, which is the safe direction anyway.
now="$(db_sqlite "$DB_FILE" "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now');")"
row_id="pause_$(date -u +%Y%m%dT%H%M%S)_$$"

# SQL string literals cannot span a newline unquoted, and a per-line sed wraps
# quotes around EACH line rather than around the whole value: a reason pasted
# out of an incident thread therefore produced two adjacent literals and a
# syntax error, so the switch silently did not move at the one moment speed
# matters. Newlines and carriage returns collapse to spaces before quoting, and
# the doubling of single quotes is what makes the value injection-safe.
reason_sql="'$(printf '%s' "$REASON" | tr '\n\r' '  ' | sed "s/'/''/g")'"

# The operator's own member id, when they gave one. Recorded so the platform's
# own configuration history can answer who paused payments, rather than that
# question falling back to host access logs outside the application entirely.
if [[ -n "$ACTOR" ]]; then
  actor_sql="'$(printf '%s' "$ACTOR" | tr '\n\r' '  ' | sed "s/'/''/g")'"
else
  actor_sql="NULL"
fi

# Only an admin member may author a configuration row, and the table is
# append-only: a row naming no member can never be removed, and the foreign-key
# check every migrating deploy runs would then fail on it. So a named actor is
# checked before anything is written, and a typo is refused rather than recorded.
if [[ -n "$ACTOR" ]]; then
  if ! actor_out="$(db_sqlite "$DB_FILE" \
      "SELECT 1 FROM members WHERE id = ${actor_sql} AND is_admin = 1;" 2>&1)"; then
    crr_error "could not check actor ${ACTOR} in ${DB_FILE}: $(tail -n 1 <<<"$actor_out")"
    crr_finish
  fi
  if [[ "$actor_out" != "1" ]]; then
    crr_error "actor '${ACTOR}' is not an admin member in this database; no row written."
    crr_finish
  fi
fi

if ! insert_out="$(db_sqlite "$DB_FILE" 2>&1 <<SQL
PRAGMA busy_timeout=15000;
PRAGMA foreign_keys=ON;
INSERT INTO system_config
  (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
VALUES
  ('${row_id}', '${now}', '${CONFIG_KEY}', '${want}', '${now}',
   ${reason_sql}, ${actor_sql});
SQL
)"; then
  crr_error "the ${CONFIG_KEY} row was not written: $(tail -n 1 <<<"$insert_out")"
  crr_finish
fi

after="$(read_state)"
if [[ "$after" != "$want" ]]; then
  crr_error "the switch did not take: wanted ${want}, reads ${after}."
  crr_finish
fi

echo "    wrote ${CONFIG_KEY}=${want} effective ${now}" >&2
printf 'SWITCH_PAUSED=%s\n' "$after"
crr_finish
