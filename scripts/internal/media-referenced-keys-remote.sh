#!/usr/bin/env bash
# media-referenced-keys-remote.sh -- the media objects the live database still
# describes, read on the host for a media bucket restore.
#
# A media restore must never bring back a file a member erased or deleted: the
# deletion reaches the backups, and a restored backup has to re-apply it before
# the restored data is reachable. The database is the record of which media
# exist, because every member and curator delete removes the item's row, and an
# account deletion removes every item the member owned. So a restore copies back
# only what this half lists, and skips and names the rest.
#
# Two kinds of line go to stdout, between a begin line and an end line that
# carries the counts, so the caller can tell a complete answer from a cut one:
#
#   MEDIA-KEYS-BEGIN
#   KEY<TAB><object key>   each key a media item names: its thumbnail and display
#                          renditions, and a hosted video's object
#   ID<TAB><media id>      each media item, whose objects under
#                          <owner>/detached/<id>-<variant> are all its own,
#                          including any rendition no column names
#   MEDIA-KEYS-END<TAB><keys><TAB><ids>
#
# Read-only: sqlite3 opens the database with -readonly, so the read cannot change
# the file it judges. A database that cannot be read prints no end line and
# exits non-zero, which the caller treats as no answer, never as an empty one.
#
# Ships behind scripts/lib/closing-report-remote.sh on the same stream, which
# defines crr_error and crr_finish: every problem this half meets is a marked
# line the workstation half lists in its own closing report.
#
# Values the caller sends ahead of the body:
#   EXPECTED_ENV   the environment the operator named; refused unless it equals
#                  the host's own recorded FOOTBAG_ENV.
set -euo pipefail

# Overridable so this body also runs standalone for its tests, which point it at
# a fixture env file. On a host nothing sets it and the default is the only path
# in play.
ENV_PATH="${ENV_PATH:-/srv/footbag/env}"
[[ -r "$ENV_PATH" ]] || { crr_error "$ENV_PATH not readable, so the media the database describes cannot be read."; exit 1; }

set -a
# shellcheck disable=SC1090
source "$ENV_PATH"
set +a

if [[ -z "${EXPECTED_ENV:-}" || "${FOOTBAG_ENV:-}" != "$EXPECTED_ENV" ]]; then
  crr_error "this host records FOOTBAG_ENV=${FOOTBAG_ENV:-<unset>}, but the read was sent for ${EXPECTED_ENV:-<no environment>}. Nothing was read."
  exit 1
fi

DB_FILE="${FOOTBAG_DB_DIR:-/srv/footbag/db}/footbag.db"
[[ -r "$DB_FILE" ]] || { crr_error "the database ${DB_FILE} is not readable, so the media it describes cannot be listed."; exit 1; }

command -v sqlite3 >/dev/null || { crr_error "sqlite3 is not installed on this host, so the media the database describes cannot be listed."; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# A signal ends the run; a handler that only cleaned up would return to it.
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
trap "trap '' HUP INT TERM; exit 129" HUP

# The body arrives as root, but the database belongs to the account the
# containers run as. In WAL mode an open can create the -wal and -shm files
# beside the database, and a root-owned pair left there while the stack is
# stopped, which is when a disaster restore runs, is a pair the application
# cannot open on its next start. So sqlite3 runs as the database file's owner,
# and only ever read-only.
DB_OWNER_UID="$(stat -c %u "$DB_FILE")"
DB_OWNER_GID="$(stat -c %g "$DB_FILE")"
db_read() {
  if [[ "$(id -u)" == "0" && "$DB_OWNER_UID" != "0" ]]; then
    setpriv --reuid="$DB_OWNER_UID" --regid="$DB_OWNER_GID" --clear-groups -- sqlite3 -readonly "$@"
  else
    sqlite3 -readonly "$@"
  fi
}

# One read transaction for both lists, so the keys and the ids describe the same
# moment. A hosted video's object key is its video_id; an external video names
# no object here.
if ! db_read -bail -separator $'\t' "$DB_FILE" \
    "BEGIN;
     SELECT 'KEY', k FROM (
       SELECT s3_key_thumb AS k FROM media_items WHERE s3_key_thumb IS NOT NULL AND s3_key_thumb <> ''
       UNION SELECT s3_key_display FROM media_items WHERE s3_key_display IS NOT NULL AND s3_key_display <> ''
       UNION SELECT video_id FROM media_items WHERE video_platform = 's3' AND video_id IS NOT NULL AND video_id <> ''
     );
     SELECT 'ID', id FROM media_items;
     COMMIT;" >"${work}/rows.tsv" 2>"${work}/err"; then
  crr_error "the media in ${DB_FILE} could not be read: $(tail -n 1 "${work}/err")"
  exit 1
fi

n_keys="$(grep -c $'^KEY\t' "${work}/rows.tsv" || [[ $? == 1 ]])"
n_ids="$(grep -c $'^ID\t' "${work}/rows.tsv" || [[ $? == 1 ]])"
echo "MEDIA-KEYS-BEGIN"
cat "${work}/rows.tsv"
printf 'MEDIA-KEYS-END\t%s\t%s\n' "${n_keys:-0}" "${n_ids:-0}"
crr_finish
