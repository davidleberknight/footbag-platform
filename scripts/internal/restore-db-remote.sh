#!/usr/bin/env bash
# Root-side body of scripts/restore-db.sh. Never run directly: it expects the
# variable assignments its wrapper emits ahead of this body on the same stdin
# stream, and it runs as root because the wrapper pipes it into sudo.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS";
#     printf 'EXPECTED_ENV=%q\n' "$target";
#     printf 'SNAPSHOT_KEY=%q\n' "$key";
#     printf 'RELEASE_MIGRATIONS=%q\n' "$migrations";
#     cat scripts/lib/closing-report-remote.sh \
#         scripts/lib/host-db-lock-remote.sh \
#         scripts/internal/prune-db-copies.sh \
#         scripts/lib/release-ledger-remote.sh \
#         scripts/lib/stack-readiness-remote.sh \
#         scripts/internal/restore-db-remote.sh;
#   } | ssh REMOTE 'sudo -k -S -p "" bash'
#
# The snapshot is pulled by the HOST, not pushed through the operator's pipe.
# The host already holds the assumed-role profile that wrote the snapshot, the
# database is tens of megabytes, and shipping it back out through a workstation
# only to send it in again doubles the transfer and puts a copy of production's
# data on the operator's disk for no gain.
#
# Order matters and is the whole design. Everything that can be checked while
# the site serves refuses BEFORE the service is stopped: a restore that fails
# after the stop is an outage, while one that fails before it is a no-op. What
# can only be checked once writes have stopped (the checkpoint, the content
# check against the database in place, free space, the copy-aside and the final
# backup) refuses after the stop by restarting the service with nothing
# replaced. The snapshot is downloaded,
# decompressed and integrity-checked while the site is still serving, and only a
# snapshot that passed is allowed to reach the point where anything is replaced.
# On production that includes refusing a snapshot that is a copy of production.
#
# The database in place is copied aside first, and the WAL is folded into it
# before that copy is taken. A copy of the main file alone would omit committed
# transactions still sitting in the write-ahead log, which is precisely the
# undo the operator would reach for if the restored snapshot turned out to be
# the wrong one.
#
# Required shell variables (provided by the caller's prepended assignments):
#   EXPECTED_ENV   the environment the operator named; refused unless it equals
#                  the host's own recorded FOOTBAG_ENV
#   SNAPSHOT_KEY   the S3 key of the snapshot to restore
#
# Optional:
#   RELEASE_MIGRATIONS
#                  the committed migrations of the release the wrapper's
#                  checkout carries, so the run can say when the snapshot it
#                  puts back is behind them.
#   ONTO_EMPTY     1 for a host with no database yet (--onto-empty); refused
#                  when a database with any content exists. There is nothing in
#                  place to compare or to back up, so the live content check
#                  and the final backup are skipped.
#   PRODUCTION_COPY
#                  1 to install a copy of production (--production-copy): only
#                  a database the copy builder marked is accepted.
#   BUCKET         the bucket holding that key. Defaults to the host's own
#                  BACKUP_S3_BUCKET. The caller passes it for a cutover
#                  rollback, whose artifact is in the DR bucket rather than
#                  the one this host is configured with.
#   BUCKET_REGION  the region that bucket lives in, passed for a backup bucket
#                  in us-west-2 so the fetch is made there by name. Empty, the
#                  host's own region applies.
#   DRILL          1 for the restore drill: restore into the scratch directory,
#                  validate the data, report, and stop there. The live database,
#                  the backup timer and the service are never touched. A drill
#                  that cannot read the members or payments it restored fails,
#                  because a restore nobody can query is not a restore.
#   AUDIT_SINCE    drill only: a UTC time (YYYY-MM-DDTHH:MM:SSZ). The drill
#                  fails unless the restored copy holds an audit row at or
#                  after it, which proves the snapshot was taken after that.
#   AUDIT_ACTION   drill only, with AUDIT_SINCE: the action_type that row must
#                  carry.
#   PRE_FLIP       1 for a cutover rollback: after the snapshot is in place and
#                  before the erasure replay, pause payments and outbound mail on
#                  the restored copy, and refuse to serve it when either does not
#                  read back paused. Needs PAUSE_BODY_B64.
#   PAUSE_BODY_B64 scripts/internal/runtime-pause-remote.sh, base64 on one line,
#                  the body that writes every pause lever.
#   CONTENT_CHECK  1 once production is live: refuse a snapshot that does not
#                  hold the newest audit row of the database in place, unless
#                  ACCEPT_LOSS_SINCE names that row's time exactly.
#   ACCEPT_LOSS_SINCE
#                  the newest audit time of the database in place, declaring
#                  that the writes after the snapshot are to be discarded; the
#                  final backup holding them is kept in quarantine/.
#   LIVE_DB_DAMAGED
#                  1, with CONTENT_CHECK, for a database in place too damaged
#                  to read or back up: it is not compared, and is uploaded with
#                  its write-ahead log to quarantine/ before it is replaced.
#   RESUME_ERASURE_REPLAY
#                  1 to finish a restore whose erasure replay did not complete:
#                  re-run the replay against the database in place and, only on
#                  its success, clear the pending marker, start the service and
#                  restart the backup timer. Refuses when no replay is pending.
#                  SNAPSHOT_KEY is not needed in this mode.
#
# Erasure replay pending. From the moment the snapshot is about to replace the
# database until the replay reports success, the database in place may hold
# personal data members asked to have erased. That window is marked twice: by a
# flag the exit trap reads, so an exit from inside it never restarts the backup
# timer, and by a file beside the database (.erasure-replay-pending), which
# outlives this process. The file is what keeps the window closed across a
# reboot or a deploy: the backup script refuses to run while it exists, and the
# service unit refuses to start. Both are cleared together, when the replay
# succeeds or when the previous database is put back. A run that leaves them in
# place exits 3, so the workstation half can say so in its own words.
#
# Ships with scripts/internal/prune-db-copies.sh ahead of it on the same stream,
# which defines prune_db_copies; after a restore whose service reports ready,
# that deletes set-aside database copies more than seven days old, the newest of
# each kind once more than thirty.
#
# Ships behind scripts/lib/closing-report-remote.sh too, which defines
# crr_error, crr_warn and crr_finish: every problem this half meets is a marked
# line the workstation half lists in its own closing report. The exit status
# stays this half's own: 3 whenever the erasure replay is left pending, whether
# or not an error was marked on the way there, otherwise non-zero exactly when
# an error was marked.
set -euo pipefail

# Overridable so this body also runs standalone for its tests, which point it at
# a fixture env file, the same seam the deploy guards use. On a host nothing sets
# it and the default is the only path in play.
ENV_PATH="${ENV_PATH:-/srv/footbag/env}"
[[ -r "$ENV_PATH" ]] || { crr_error "$ENV_PATH not readable."; exit 1; }

# The bucket, region, profile and database directory are the host's own, read
# from the file the runtime uses, so a restore can never reach a bucket the
# running service does not itself back up to.
set -a
# shellcheck disable=SC1090
source "$ENV_PATH"
set +a

# The wrapper confirmed the host's identity in an earlier session; this session
# is the one that replaces the database, so it checks again, from the host's
# own record, that it is the environment the operator named. A host whose
# alias was repointed in between is refused before anything is touched.
if [[ -z "${EXPECTED_ENV:-}" || "${FOOTBAG_ENV:-}" != "$EXPECTED_ENV" ]]; then
  crr_error "this host records FOOTBAG_ENV=${FOOTBAG_ENV:-<unset>}, but the restore was sent for ${EXPECTED_ENV:-<no environment>}. Nothing was stopped and nothing was changed."
  exit 1
fi

# One database operation at a time on the host (the lock library sent ahead of
# this half). A drill restores into scratch and changes nothing in place.
if [[ "${DRILL:-0}" != "1" ]]; then
  host_db_lock "database restore" || exit 1
fi

DB_DIR="${FOOTBAG_DB_DIR:-/srv/footbag/db}"
# The release's compose files, which the erasure replay and the readiness probe
# run against. A named test seam, because a test drives this body without a
# release installed at the host's path.
COMPOSE_DIR="${RESTORE_COMPOSE_DIR:-/srv/footbag/docker}"
if [[ -n "${RESTORE_COMPOSE_DIR:-}" ]]; then
  echo "SYNTHETIC: RESTORE_COMPOSE_DIR='${RESTORE_COMPOSE_DIR}' -- this run proves nothing about the estate." >&2
fi
DB_FILE="${DB_DIR}/footbag.db"
# A copy a killed restore left on its way into place. The host lock is held, so
# no other restore owns one.
if [[ "${DRILL:-0}" != "1" ]]; then
  rm -f "${DB_FILE}".incoming.*
fi
MARKER="${DB_DIR}/.erasure-replay-pending"
# The exit status of a run that leaves the erasure replay pending. Distinct from
# every other failure, because it is the one that leaves backups paused and the
# site held down until an operator finishes the job.
PENDING_EXIT=3

work=""
backup_timer_paused=0
erasure_replay_pending=0
placeholder_created=0
cleanup() {
  local rc=$?
  # A copy that was on its way into place and never got there.
  rm -f "${DB_FILE:-/nonexistent}.incoming.$$"
  # The empty placeholder this run made for --onto-empty, while nothing has
  # replaced it: left behind, the next bootstrap would read the host as holding
  # a database. Only an empty file is removed, and never inside the pending
  # window, where the file at the path is a restored snapshot.
  if (( placeholder_created )) && [[ "$erasure_replay_pending" != "1" && -f "$DB_FILE" && ! -s "$DB_FILE" ]]; then
    rm -f "$DB_FILE" \
      || crr_warn "could not remove the empty placeholder ${DB_FILE}. It holds nothing, and the next --onto-empty restore takes it as empty."
  fi
  # Shredded before removal: the scratch directory holds a full copy of the
  # member database, and a deleted file's blocks otherwise stay readable.
  if [[ -n "$work" ]]; then
    local shred_out=""
    shred_out="$(find "$work" -type f -exec shred -u {} + 2>&1)" \
      || crr_warn "the scratch copy of the database in ${work} was not shredded before removal: ${shred_out##*$'\n'}"
    rm -rf "$work"
  fi
  # Inside the pending window the backup timer stays stopped, whatever ended
  # the run. A backup taken now would copy personal data members asked to have
  # erased into the snapshot stream, whose promoted generations replicate to an
  # object-locked bucket nobody can delete from, and would become the newest
  # restore point. The marker file keeps the backup script and the service
  # refusing after this process is gone; this is the operator's notice of it.
  if [[ "$erasure_replay_pending" == "1" ]]; then
    echo "" >&2
    echo "ERASURE REPLAY PENDING on $(hostname). Backups are PAUSED and the site is" >&2
    echo "STOPPED; neither will run while ${MARKER} exists." >&2
    echo "Once the database at ${DB_FILE} is the one to serve, finish from a" >&2
    echo "workstation with:" >&2
    echo "  bash scripts/restore-db.sh --target ${FOOTBAG_ENV:-<environment>} --resume-erasure-replay" >&2
    exit "$PENDING_EXIT"
  fi
  # Otherwise restart the backup timer on EVERY exit path, success or failure,
  # including an interrupt part-way through the restore. A timer left stopped is
  # a silent loss of the five-minute recovery point, and nothing would surface
  # it until the stale-backup alarm breached fifteen minutes later.
  # A timer that will not start again is an error, not a footnote: a run that
  # would otherwise have ended well ends failed, so backups are not left
  # stopped behind a successful report.
  if [[ "$backup_timer_paused" == "1" ]]; then
    local out=""
    if ! out="$(systemctl start footbag-backup.timer 2>&1)"; then
      crr_error "could not restart footbag-backup.timer, so backups are STOPPED: ${out##*$'\n'}"
      (( rc == 0 )) && exit 1
    fi
  fi
}
# EXIT alone runs the cleanup once, and an interrupt or a termination becomes
# an exit so the run stops where it was rather than resuming after the cleanup
# has restarted the timer.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# A dropped connection hangs the session up; it ends the run the same way.
trap 'exit 129' HUP

# Written before the snapshot replaces anything, so even a crash between the
# replacement and the replay leaves the window marked. The flag is raised only
# once the file exists; a marker that cannot be written is a refusal while
# nothing has been replaced yet.
mark_replay_pending() {
  if ! printf 'snapshot=%s\nbucket=%s\nsince=%s\nbackup_timer_paused=%s\n' \
         "$SNAPSHOT_KEY" "$BUCKET" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$backup_timer_paused" \
         > "$MARKER"; then
    return 1
  fi
  erasure_replay_pending=1
}

# The file goes first and the flag only after it, so a marker that cannot be
# removed still exits as pending rather than restarting the backups.
clear_replay_pending() {
  rm -f "$MARKER"
  erasure_replay_pending=0
}

# A restored database is never a continuation of the stored history: the stop
# above ran one more backup after the snapshot was chosen, so even "the newest"
# is older than what the bucket now holds, and the backup script uploads only a
# continuation. This marker tells it the break was intended. It lets one upload
# through, which spends it, and expires after six hours, so a disk snapshot that
# caught it unspent cannot bring it back. Written once the replay has
# succeeded, since the backup refuses anyway until then. A marker that cannot be
# written is an error, not a refusal: the restore has already happened, and the
# backups refusing it is what the error explains.
DECLARED_RESTORE="${DB_DIR}/.declared-restore"
DECLARED_RESTORE_TTL_SECONDS=21600
declare_restore() {
  local now out
  now="$(date -u +%s)"
  if ! out="$( { printf 'since=%s\nby=%s\nexpires=%s\n' \
        "$(date -u -d "@${now}" +%Y-%m-%dT%H:%M:%SZ)" "restore-db.sh (${SNAPSHOT_KEY:-resumed erasure replay})" \
        "$(( now + DECLARED_RESTORE_TTL_SECONDS ))" > "$DECLARED_RESTORE"; } 2>&1 )"; then
    crr_error "could not write ${DECLARED_RESTORE} (${out##*$'\n'}), so the backups will refuse this restored database as not continuing the stored history. Fix the cause and run this restore again with the same snapshot: on a live production it keeps the database in place under quarantine/ and declares itself."
    return 1
  fi
  echo "    declared this restore to the backups (${DECLARED_RESTORE}, valid six hours)"
}

# Re-applies the erasures the database in place records as due, in a throwaway
# container because the stack is stopped: --no-deps so it starts nothing else,
# --rm so it leaves nothing behind. Compose files are absolute because this half
# runs over ssh with no working directory of its own, and the service unit's
# relative form would resolve against root's home instead.
#
# Judged on the replay's own "erasure-replay: ok" line, not on the exit status
# alone: a container that exits 0 without reaching the replay's verdict has not
# re-applied anything, and the status would call that a success.
run_erasure_replay() {
  local replay_status=0 replay_out
  replay_out="$(docker compose --env-file "${ENV_PATH}" \
       -f "${COMPOSE_DIR}/docker-compose.yml" \
       -f "${COMPOSE_DIR}/docker-compose.prod.yml" \
       run --rm --no-deps -T web node dist/runErasureReplay.js </dev/null 2>&1)" || replay_status=$?
  [[ -n "$replay_out" ]] && printf '%s\n' "$replay_out"
  (( replay_status == 0 )) && grep -qx 'erasure-replay: ok' <<<"$replay_out"
}

# The readiness wait every half that starts the stack shares, sent ahead of this
# one (scripts/lib/stack-readiness-remote.sh): systemd reporting the unit active
# says only that compose was started; every container running and healthy, and
# the app answering its readiness route from inside the web container, is what
# says the restored database is being served. stack_stop_failed, from the same
# library, stops a stack that did not come up.
STACK_COMPOSE=(docker compose --env-file "${ENV_PATH}"
  -f "${COMPOSE_DIR}/docker-compose.yml" -f "${COMPOSE_DIR}/docker-compose.prod.yml")

# Starts footbag.service, and marks the failure with systemd's own last line
# when it will not start, so a restart that did not happen is never reported
# only as the exit status of a half that went on to say nothing.
start_service() {
  local out=""
  if ! out="$(systemctl start footbag 2>&1)"; then
    crr_error "footbag.service did not start: ${out##*$'\n'}"
    stack_stop_failed
    return 1
  fi
  [[ -n "$out" ]] && printf '%s\n' "$out"
  return 0
}

# ── Resume: finish a restore whose erasure replay did not complete ───────────
if [[ "${RESUME_ERASURE_REPLAY:-0}" == "1" ]]; then
  if [[ ! -e "$MARKER" ]]; then
    crr_error "no erasure replay is pending on $(hostname) (no ${MARKER}). Nothing to resume; nothing was changed."
    exit 1
  fi
  [[ -f "$DB_FILE" ]] || {
    crr_error "no database at ${DB_FILE}. Put the database back before resuming; the marker stays, so backups stay paused and the site stays down."
    exit 1
  }
  # Raised before anything runs, so a failure from here on keeps the timer
  # stopped exactly as the interrupted restore left it.
  erasure_replay_pending=1
  echo "== Resuming the erasure replay on $(hostname)"
  sed 's/^/    /' "$MARKER" || true
  # The timer is restarted on success unless the interrupted restore recorded
  # that it was not running before the restore began.
  grep -qx 'backup_timer_paused=0' "$MARKER" || backup_timer_paused=1
  # The replay is finished only on the file the restore put here. A marker
  # naming no installed file is one the restore wrote and then stopped before
  # replacing anything: the database in place is the one that was always here,
  # so the replay runs on it but no break in the backup history is declared.
  recorded_inode="$(sed -n 's/^installed_inode=//p' "$MARKER" | tail -n 1)"
  recorded_audit="$(sed -n 's/^installed_audit_id=//p' "$MARKER" | tail -n 1)"
  # A run stopped between the rename and the line recording what it installed
  # left only what it wrote before the rename: the inode of the database it was
  # replacing and the newest audit row of the snapshot. A different file at the
  # path is then the snapshot, proved below by that row like any installed file.
  if [[ -z "$recorded_inode" ]]; then
    superseded_inode="$(sed -n 's/^superseded_inode=//p' "$MARKER" | tail -n 1)"
    if [[ -n "$superseded_inode" && "$(stat -c '%i' "$DB_FILE")" != "$superseded_inode" ]]; then
      recorded_inode="$(stat -c '%i' "$DB_FILE")"
      recorded_audit="$(sed -n 's/^snapshot_audit_id=//p' "$MARKER" | tail -n 1)"
      [[ -n "$recorded_audit" ]] || recorded_audit="unrecorded"
      echo "    the restore stopped just after putting the snapshot in place; checking it is that snapshot"
    fi
  fi
  if [[ -n "$recorded_inode" ]]; then
    actual_inode="$(stat -c '%i' "$DB_FILE")"
    [[ "$actual_inode" == "$recorded_inode" ]] || {
      crr_error "${DB_FILE} is not the file the restore put in place (inode ${actual_inode}, the restore's was ${recorded_inode}): something replaced it since. Find out what; the marker stays, so backups stay paused and the site stays down."
      exit 1
    }
    if [[ "$recorded_audit" != "none" ]]; then
      held="$(sqlite3 -readonly "$DB_FILE" "SELECT count(*) FROM audit_entries WHERE id = '${recorded_audit//\'/\'\'}';" 2>&1)" \
        || { crr_error "could not read ${DB_FILE} to check it is the restored database: ${held##*$'\n'}. The marker stays."; exit 1; }
      [[ "$held" == "1" ]] || {
        crr_error "${DB_FILE} does not hold audit row ${recorded_audit}, the newest of the snapshot the restore put in place: it is not that database. Find out what replaced it; the marker stays, so backups stay paused and the site stays down."
        exit 1
      }
    fi
    # A run stopped before it handed the snapshot to the container account
    # left it root's, which the replay's container cannot open. The directory
    # belongs to that account, so the file takes its owner.
    if ! own_out="$( { chown "$(stat -c '%u:%g' "$DB_DIR")" "$DB_FILE" && chmod 600 "$DB_FILE"; } 2>&1)"; then
      crr_error "could not give ${DB_FILE} to the account the service runs as: ${own_out##*$'\n'}. The marker stays."
      exit 1
    fi
  fi
  if ! run_erasure_replay; then
    echo "" >&2
    crr_error "the erasure replay did not complete again; nothing was started."
    exit 1
  fi
  # Declared before the marker goes, so no stop between the two leaves a
  # restored database the backups refuse with nothing declaring it.
  if [[ -n "$recorded_inode" ]]; then
    declare_restore || true
  else
    echo "    the restore stopped before replacing the database, so no break in the backup history is declared"
  fi
  clear_replay_pending
  echo "== Starting the service"
  start_service || exit 1
  if ! stack_wait_ready; then
    crr_error "the service did not become ready (${STACK_READY_REASON}). The erasures are re-applied and backups resume; inspect it with scripts/host-diagnostics.sh."
    systemctl status footbag --no-pager -l >&2 || true
    stack_stop_failed
    exit 1
  fi
  echo ""
  echo "======================================================================"
  echo "  ERASURE REPLAY COMPLETED on $(hostname)"
  echo "  The site is serving and backups resume."
  echo "======================================================================"
  crr_finish
fi

: "${SNAPSHOT_KEY:?remote half requires SNAPSHOT_KEY}"

command -v sqlite3 >/dev/null 2>&1 || { crr_error "sqlite3 CLI not installed on this host."; exit 1; }
command -v aws     >/dev/null 2>&1 || { crr_error "aws CLI not installed on this host."; exit 1; }
# The caller's --bucket wins; the host's own BACKUP_S3_BUCKET is the fallback.
# The cutover rollback artifact lives in the DR bucket, which is not what the
# host is configured with, so without this the flag that exists to reach it was
# accepted, printed, and then dropped before the wire.
BUCKET="${BUCKET:-${BACKUP_S3_BUCKET:-}}"
[[ -n "$BUCKET" ]] || { crr_error "no bucket: pass --bucket, or set BACKUP_S3_BUCKET in $ENV_PATH."; exit 1; }
S3_REGION_ARGS=()
[[ -n "${BUCKET_REGION:-}" ]] && S3_REGION_ARGS=(--region "$BUCKET_REGION")
# A host with no database is restored onto only when the operator said so, and a
# host with one never takes that path: --onto-empty must not be able to stand in
# for the ordinary restore and skip the copy-aside of a real database. The
# placeholder is what lets the rest of this body run unchanged: it is copied
# aside like any database, the snapshot replaces it, and its owner, the
# container account, is the owner the restored file inherits.
ONTO_EMPTY="${ONTO_EMPTY:-0}"
# The container account. A named test seam, because a test drives this body as
# an ordinary user who cannot hand a file to another account.
CONTAINER_OWNER="${RESTORE_CONTAINER_OWNER:-1000:1000}"
if [[ -n "${RESTORE_CONTAINER_OWNER:-}" ]]; then
  echo "SYNTHETIC: RESTORE_CONTAINER_OWNER='${RESTORE_CONTAINER_OWNER}' -- this run proves nothing about the estate." >&2
fi
if [[ "$ONTO_EMPTY" == "1" ]]; then
  # An empty file is the placeholder an earlier --onto-empty run left when it
  # was killed outright, and holds nothing to keep.
  if [[ -e "$DB_FILE" && ( ! -f "$DB_FILE" || -s "$DB_FILE" ) ]]; then
    crr_error "${DB_FILE} exists, so this host is not empty. Nothing was changed. Restore over it with the ordinary restore, without --onto-empty."
    exit 1
  fi
  for side in "${DB_FILE}-wal" "${DB_FILE}-shm"; do
    if [[ -s "$side" ]]; then
      crr_error "${side} exists beside an empty ${DB_FILE}, so this host may hold writes. Nothing was changed."
      exit 1
    fi
  done
  # The erasure replay below runs in a container of the release, and the service
  # it starts is the release's unit. On a host that has neither, the restore
  # would put the database in place, fail the replay, and leave the marker
  # holding a service that does not exist. Refused before anything is created.
  onto_empty_missing=""
  [[ -f "${COMPOSE_DIR}/docker-compose.yml" && -f "${COMPOSE_DIR}/docker-compose.prod.yml" ]] \
    || onto_empty_missing+="the release's compose files in ${COMPOSE_DIR}; "
  systemctl cat footbag.service >/dev/null 2>&1 || onto_empty_missing+="footbag.service; "
  docker image inspect docker-web >/dev/null 2>&1 || onto_empty_missing+="the web image; "
  if [[ -n "$onto_empty_missing" ]]; then
    crr_error "this host does not carry the release the restore runs in: missing ${onto_empty_missing%; }. Install it first without starting it, which scripts/bootstrap-host.sh does with: scripts/deploy-code.sh --first-install. Nothing was changed."
    exit 1
  fi
  install -d -m 750 "$(dirname "$DB_FILE")"
  placeholder_created=1
  install -m 600 /dev/null "$DB_FILE"
  chown "$CONTAINER_OWNER" "$(dirname "$DB_FILE")" "$DB_FILE"
  echo "    No database on this host: created an empty placeholder owned by the container account."
fi
[[ -f "$DB_FILE" ]] || { crr_error "no database at ${DB_FILE}; nothing to restore over. On a host built from nothing, pass --onto-empty."; exit 1; }

DRILL="${DRILL:-0}"
# The drill's elapsed time is measured from here, the start of the download, to
# the end of its validation: the part of a restore the recovery-time objective
# is spent on.
SECONDS=0

umask 077
work="$(mktemp -d)"

echo "== Fetching s3://${BUCKET}/${SNAPSHOT_KEY}"
aws s3 cp "${S3_REGION_ARGS[@]+"${S3_REGION_ARGS[@]}"}" "s3://${BUCKET}/${SNAPSHOT_KEY}" "${work}/snapshot.fetched" >/dev/null \
  || { crr_error "could not download the snapshot; nothing was changed."; exit 1; }

# Detect compression rather than assume it, matching the local half. This runs
# before the service is stopped and before anything is replaced, so an
# assumption that fails here fails with nothing changed.
if [[ "$(head -c2 "${work}/snapshot.fetched" | od -An -tx1 | tr -d ' \n')" == "1f8b" ]]; then
  gunzip -c "${work}/snapshot.fetched" > "${work}/snapshot.db" \
    || { crr_error "the snapshot did not decompress; nothing was changed."; exit 1; }
else
  mv "${work}/snapshot.fetched" "${work}/snapshot.db"
fi

# Checked while the site is still up. A snapshot that fails here never reaches
# the part of this script that stops anything.
integrity="$(sqlite3 "${work}/snapshot.db" 'PRAGMA integrity_check;' 2>/dev/null || echo 'unreadable')"
if [[ "$integrity" != "ok" ]]; then
  crr_error "the snapshot failed its integrity check (${integrity}). Nothing was stopped and nothing was changed."
  exit 1
fi

# A copy of production never stands in for production. A copy has every
# credential and payment-provider identifier stripped, so putting one in place on
# the production host, or drilling one there, is never a recovery of production's
# data. Refused with no override, before anything is stopped, and so is a
# snapshot whose copy marker cannot be read. Below production a copy is exactly
# what a host is meant to hold.
if [[ "${FOOTBAG_ENV:-}" == "production" ]]; then
  if ! copy_mark="$(sqlite3 -readonly "${work}/snapshot.db" \
      "SELECT COUNT(*) FROM system_config WHERE config_key = 'production_copy';" 2>&1)" \
     || [[ ! "$copy_mark" =~ ^[0-9]+$ ]]; then
    crr_error "could not read whether the snapshot is a copy of production (${copy_mark}). Nothing was stopped and nothing was changed."
    exit 1
  fi
  if (( copy_mark > 0 )); then
    crr_error "the snapshot is a copy of production, not one of production's own snapshots, and a copy is never restored onto production. Nothing was stopped and nothing was changed."
    exit 1
  fi
fi

# The other direction: a run installing a copy of production on staging
# (restore-db.sh --production-copy) accepts only a database the copy builder
# marked. Anything else fetched from production's bucket would be production's
# own data, credentials included, so it is refused before anything is stopped,
# and so is a database whose marker cannot be read.
if [[ "${PRODUCTION_COPY:-0}" == 1 ]]; then
  if ! copy_mark="$(sqlite3 -readonly "${work}/snapshot.db" \
      "SELECT COUNT(*) FROM system_config WHERE config_key = 'production_copy';" 2>&1)" \
     || [[ ! "$copy_mark" =~ ^[0-9]+$ ]]; then
    crr_error "could not read whether the object is a copy of production (${copy_mark}). Nothing was stopped and nothing was changed."
    exit 1
  fi
  if (( copy_mark == 0 )); then
    crr_error "the object is not a copy of production (no production_copy row); an unstripped database never reaches staging. Nothing was changed."
    exit 1
  fi
fi

# Reported, not judged. A row count this script decided was "too low" would be a
# guess about which snapshot the operator meant; a row count they can read is
# the thing that tells them whether this is the one.
#
# Opened read-only, which is not decoration. The sqlite3 CLI opened for writing
# checkpoints a WAL database when it closes, so a reporting query would quietly
# do the job of the explicit checkpoint below, leaving that checkpoint looking
# redundant and its absence looking harmless. A query that exists to describe
# the database must not also modify it.
counts_for() {
  sqlite3 -readonly "$1" "
    SELECT 'members=' || (SELECT COUNT(*) FROM members)
        || ' legacy_members=' || (SELECT COUNT(*) FROM legacy_members)
        || ' historical_persons=' || (SELECT COUNT(*) FROM historical_persons)
        || ' clubs=' || (SELECT COUNT(*) FROM clubs)
        || ' audit_entries=' || (SELECT COUNT(*) FROM audit_entries);
  " 2>/dev/null || echo '(counts unavailable)'
}

echo "    snapshot integrity ok"

# Two more facts about the snapshot, reported and never blocking: a restore must
# work when it is needed, and the database it replaces may be worse. A broken
# foreign key is not corruption, so the integrity check above passes it, and it
# surfaces later as a read returning nothing. A ledger behind the release means
# the code now running reads migrations the restored data has not had.
fk_rows="$(sqlite3 -readonly "${work}/snapshot.db" 'PRAGMA foreign_key_check;' 2>&1)" || fk_rows="check-failed: ${fk_rows}"
if [[ -z "$fk_rows" ]]; then
  echo "    snapshot foreign keys ok"
else
  crr_warn "the snapshot's foreign-key check reported: $(printf '%s\n' "$fk_rows" | head -n 3 | tr '\n' ' ')"
fi
if [[ -n "${RELEASE_MIGRATIONS:-}" ]]; then
  ledger_rc=0
  ledger_gaps="$(release_ledger_gaps "${work}/snapshot.db" "$RELEASE_MIGRATIONS")" || ledger_rc=$?
  if (( ledger_rc != 0 )); then
    crr_warn "could not read the snapshot's migration ledger, so whether it carries this release's migrations is unknown"
  elif [[ -n "$ledger_gaps" ]]; then
    crr_warn "the snapshot is behind this release's migrations ($(printf '%s\n' "$ledger_gaps" | tr '\n' ' ')): the code now running reads changes the restored data has not had; apply them with scripts/deploy-migrate.sh"
  else
    echo "    snapshot ledger carries every migration of this release"
  fi
fi

echo "    snapshot contents:  $(counts_for "${work}/snapshot.db")"
echo "    database in place:  $(counts_for "$DB_FILE")"

# Once production is live, a restore never silently goes back in time. The
# snapshot must hold the newest audit row of the database in place, the same
# record the backups judge continuity by; one that does not would discard every
# action members and administrators took after it. Going back deliberately is
# declared by passing the time of that newest row, which the refusal prints:
# an operator cannot accept a loss without reading what is lost, and a write
# landing after they read it changes the time and refuses again. Job runs are
# not compared: the worker records one every few minutes whatever anyone does,
# so the database in place always holds one newer than any snapshot.
# Run twice: here, so a wrong snapshot is refused while the site still serves,
# and again once the service is stopped, when no further row can be written.
LINEAGE_ROWS="action_type NOT GLOB 'testkit.*' AND created_by <> 'dev-shortcuts/personas' AND (actor_member_id IS NULL OR actor_member_id NOT LIKE 'member_persona_%')"
CONTENT_CHECK="${CONTENT_CHECK:-0}"
ACCEPT_LOSS_SINCE="${ACCEPT_LOSS_SINCE:-}"
# Declared by the operator for a database too damaged to read: the content
# check cannot judge it, so it is uploaded as it stands instead.
LIVE_DB_DAMAGED="${LIVE_DB_DAMAGED:-0}"
content_check_failed=""
content_check() {
  local live snap_held lost_rows snap_newest
  content_check_failed=""
  if ! live="$(sqlite3 -readonly "$DB_FILE" \
      "SELECT id || '|' || occurred_at FROM audit_entries WHERE ${LINEAGE_ROWS} ORDER BY occurred_at DESC, id DESC LIMIT 1;" 2>&1)"; then
    content_check_failed="could not read the newest audit row of the database in place (${live##*$'\n'}), so what this restore would discard is unknown"
    return 1
  fi
  [[ -z "$live" ]] && return 0
  LIVE_AUDIT_ID="${live%%|*}"
  LIVE_AUDIT_AT="${live#*|}"
  if ! snap_held="$(sqlite3 -readonly "${work}/snapshot.db" \
      "SELECT COUNT(*) FROM audit_entries WHERE id = '${LIVE_AUDIT_ID//\'/\'\'}';" 2>&1)" \
     || [[ ! "$snap_held" =~ ^[0-9]+$ ]]; then
    content_check_failed="could not look up the newest audit row of the database in place in the snapshot (${snap_held##*$'\n'})"
    return 1
  fi
  (( snap_held > 0 )) && return 0
  snap_newest="$(sqlite3 -readonly "${work}/snapshot.db" \
      "SELECT COALESCE(MAX(occurred_at), 'none') FROM audit_entries WHERE ${LINEAGE_ROWS};" 2>/dev/null)" || snap_newest="unreadable"
  lost_rows="$(sqlite3 -readonly "$DB_FILE" \
      "SELECT COUNT(*) FROM audit_entries WHERE ${LINEAGE_ROWS} AND occurred_at > '${snap_newest//\'/\'\'}';" 2>/dev/null)" || lost_rows="an unknown number of"
  LOSS_SUMMARY="${lost_rows} audit row(s) written between ${snap_newest} (the snapshot's newest) and ${LIVE_AUDIT_AT} (the database in place's newest)"
  if [[ -n "$ACCEPT_LOSS_SINCE" && "$ACCEPT_LOSS_SINCE" == "$LIVE_AUDIT_AT" ]]; then
    return 0
  fi
  if [[ -n "$ACCEPT_LOSS_SINCE" ]]; then
    content_check_failed="--accept-loss-since ${ACCEPT_LOSS_SINCE} does not match the newest audit row of the database in place, which is now ${LIVE_AUDIT_AT}: something was written after the loss was read. This restore would discard ${LOSS_SUMMARY}. To accept that, run it again with --accept-loss-since ${LIVE_AUDIT_AT}"
  else
    content_check_failed="the snapshot is older than the database in place: it does not hold audit row ${LIVE_AUDIT_ID}, so this restore would discard ${LOSS_SUMMARY}. Restore a newer snapshot, or, to go back deliberately, run it again with --accept-loss-since ${LIVE_AUDIT_AT}"
  fi
  return 1
}
LOSS_SUMMARY=""
if [[ "$CONTENT_CHECK" == "1" && "$DRILL" != "1" && "$ONTO_EMPTY" == "1" ]]; then
  # The placeholder was made by this run on a host that held no database, so
  # the restore discards nothing.
  echo "    no database was on this host, so the restore discards nothing"
elif [[ "$CONTENT_CHECK" == "1" && "$DRILL" != "1" && "$LIVE_DB_DAMAGED" == "1" ]]; then
  echo "    declared damaged: the database in place is not compared, and is uploaded as it stands before it is replaced"
elif [[ "$CONTENT_CHECK" == "1" && "$DRILL" != "1" ]]; then
  if ! content_check; then
    crr_error "${content_check_failed}. Nothing was stopped and nothing was changed."
    exit 1
  fi
  if [[ -n "$LOSS_SUMMARY" ]]; then
    echo "    declared loss accepted: ${LOSS_SUMMARY}"
  else
    echo "    the snapshot holds the newest audit row of the database in place"
  fi
fi

# The drill stops here, before anything the host serves is touched. What it
# proves beyond the integrity check is that the restored data answers queries:
# the members and payments are there to count, and the newest audit row says how
# recent the restored point is, which is the recovery point the drill achieved.
if [[ "$DRILL" == "1" ]]; then
  drill_row="$(sqlite3 -readonly "${work}/snapshot.db" "
    SELECT (SELECT COUNT(*) FROM members) || '|'
        || (SELECT COUNT(*) FROM payments) || '|'
        || COALESCE((SELECT MAX(occurred_at) FROM audit_entries), 'none');
  " 2>/dev/null)" || drill_row=""
  if [[ ! "$drill_row" =~ ^[0-9]+\|[0-9]+\|.+$ ]]; then
    crr_error "restore drill FAILED: the restored database did not answer the member, payment and audit queries. It passed its integrity check, but a restore nobody can query is not a restore."
    exit 1
  fi
  IFS='|' read -r drill_members drill_payments drill_newest <<<"$drill_row"
  # A named row the caller knows was written at or after a time: proof that
  # this snapshot was taken after it, not only that some snapshot restores.
  # Both values are held to strict shapes before they reach the query.
  drill_audit=""
  if [[ -n "${AUDIT_SINCE:-}" ]]; then
    if [[ ! "$AUDIT_SINCE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
        || [[ -n "${AUDIT_ACTION:-}" && ! "$AUDIT_ACTION" =~ ^[a-z][a-z0-9_.]*$ ]]; then
      crr_error "restore drill FAILED: the audit check was sent a time '${AUDIT_SINCE}' or an action '${AUDIT_ACTION:-}' of the wrong shape"
      exit 1
    fi
    audit_filter="julianday(occurred_at) >= julianday('${AUDIT_SINCE}')"
    [[ -n "${AUDIT_ACTION:-}" ]] && audit_filter+=" AND action_type = '${AUDIT_ACTION}'"
    drill_audit="$(sqlite3 -readonly "${work}/snapshot.db" "SELECT COUNT(*) FROM audit_entries WHERE ${audit_filter};" 2>&1)" || drill_audit="unreadable: ${drill_audit}"
    if [[ ! "$drill_audit" =~ ^[0-9]+$ ]]; then
      crr_error "restore drill FAILED: the restored database did not answer the audit check: ${drill_audit##*$'\n'}"
      exit 1
    fi
    if (( drill_audit == 0 )); then
      crr_error "restore drill FAILED: s3://${BUCKET}/${SNAPSHOT_KEY} holds no ${AUDIT_ACTION:-audit} row at or after ${AUDIT_SINCE}, so it was taken before that row was written. Newest audit row: ${drill_newest}."
      exit 1
    fi
  fi
  echo ""
  echo "======================================================================"
  echo "  RESTORE DRILL PASSED on $(hostname)"
  echo "  From:          s3://${BUCKET}/${SNAPSHOT_KEY}"
  echo "  Integrity:     ok"
  echo "  Members:       ${drill_members}"
  echo "  Payments:      ${drill_payments}"
  echo "  Newest audit:  ${drill_newest}"
  [[ -n "$drill_audit" ]] && echo "  Audit since:   ${drill_audit} ${AUDIT_ACTION:-audit} row(s) at or after ${AUDIT_SINCE}"
  echo "  Elapsed:       ${SECONDS}s"
  echo "  The live database and the service were not touched; the scratch copy"
  echo "  is shredded as this exits."
  echo "======================================================================"
  crr_finish
fi

# An earlier restore whose replay never completed left its marker, and the
# database in place is that un-replayed snapshot. Restoring over it is allowed,
# since a different snapshot may be the way out, but the window is already open:
# it stays open on every exit except this run's own replay succeeding, and
# putting "the previous database" back puts back one that was never replayed.
# The earlier run's record of whether the timer was running carries forward,
# because the timer is stopped now for a reason this run did not see.
prior_pending=0
# Whether the database in place is the very file that earlier restore put
# there, by the inode it recorded. That file is a snapshot already in the
# bucket, so it needs no final backup, which refuses while the marker exists.
prior_installed_key=""
if [[ -e "$MARKER" ]]; then
  prior_pending=1
  erasure_replay_pending=1
  grep -qx 'backup_timer_paused=0' "$MARKER" || backup_timer_paused=1
  prior_inode="$(sed -n 's/^installed_inode=//p' "$MARKER" | tail -n 1)"
  if [[ -n "$prior_inode" && "$(stat -c '%i' "$DB_FILE" 2>/dev/null)" == "$prior_inode" ]]; then
    prior_installed_key="s3://$(sed -n 's/^bucket=//p' "$MARKER" | tail -n 1)/$(sed -n 's/^snapshot=//p' "$MARKER" | tail -n 1)"
  fi
  echo "    an earlier restore's erasure replay is still pending on this host;"
  echo "    backups stay paused and the site stays down until this one's succeeds"
fi

# Stop the backup timer before anything touches the database. It fires every
# five minutes independently of this script, and footbag-backup.sh opens the
# same file: a run landing inside the critical section either takes a backup of
# a half-replaced database and ships it, or holds the file open and makes the
# checkpoint below report busy. Restarted by the cleanup trap on every exit path.
if systemctl is-active --quiet footbag-backup.timer 2>/dev/null; then
  backup_timer_paused=1
  systemctl stop footbag-backup.timer || {
    crr_error "could not stop footbag-backup.timer. Refusing to restore while a backup may fire into the middle of it; nothing was changed."
    backup_timer_paused=0
    exit 1
  }
  echo "    backup timer paused for the duration"
fi

# Whether the service was running before this restore stopped it, so a refusal
# puts it back exactly as it was. A host whose release was installed without
# starting it, waiting for this restore, had nothing running: started by a
# refusal, it would serve an empty placeholder, and the database the app then
# creates there is one the restore afterwards refuses as not empty.
service_was_active=0
systemctl is-active --quiet footbag 2>/dev/null && service_was_active=1
restart_if_was_active() {
  if (( service_was_active )); then
    # The failure is already marked with systemd's words; this says what it means.
    if ! start_service; then
      echo "       footbag.service was running before this restore and is now STOPPED: the site is down until it starts." >&2
    fi
  else
    echo "       footbag.service was not running before this restore, and is left stopped." >&2
  fi
}

echo "== Stopping the service"
systemctl stop footbag

# Folded in before the copy is taken, for the same reason the migrating deploy
# does it: an unclean stop can leave committed transactions in the WAL, and a
# copy of the main file alone would silently not carry them. This copy is the
# only way back if the restored snapshot turns out to be the wrong one.
# Read the checkpoint's own result, not just sqlite3's exit status. wal_checkpoint
# returns "busy|log|checkpointed" and sets busy=1 when it could NOT complete --
# while still exiting 0. Sending that row to /dev/null and testing only the exit
# status therefore reported success for exactly the failure this guard exists to
# catch, and the copy taken next would silently omit committed transactions still
# in the WAL.
# tail -1 because `PRAGMA busy_timeout` returns a row of its own, so the output
# is two lines and the checkpoint result is the second.
if [[ "$LIVE_DB_DAMAGED" == "1" ]]; then
  # Never checkpointed: a checkpoint writes into the damaged file and truncates
  # its log, which may hold the only copy of rows the file lost. The file and
  # its write-ahead log are copied and uploaded as they stand, together.
  checkpoint_row="0|skipped"
  echo "    declared damaged: no checkpoint; the write-ahead log is kept beside the file"
else
  checkpoint_row="$(sqlite3 "$DB_FILE" 'PRAGMA busy_timeout=5000; PRAGMA wal_checkpoint(TRUNCATE);' 2>/dev/null | tail -1)" || checkpoint_row=""
fi
if [[ -z "$checkpoint_row" || "${checkpoint_row%%|*}" != "0" ]]; then
  crr_error "could not checkpoint the write-ahead log before setting the current database aside (wal_checkpoint returned '${checkpoint_row:-no result}'; a leading 1 means it was busy and did not complete). Refusing to restore over a database whose copy would be incomplete. Restarting the service; nothing was replaced."
  restart_if_was_active
  exit 1
fi

# The second content check, now that the service is stopped and nothing more
# can be written: a row that landed after the first check is caught here.
if [[ "$CONTENT_CHECK" == "1" && "$LIVE_DB_DAMAGED" != "1" && "$ONTO_EMPTY" != "1" ]] && ! content_check; then
  crr_error "${content_check_failed}. Nothing was replaced; restarting the service."
  restart_if_was_active
  exit 1
fi

# Free space for a second copy of the database, checked before anything is
# moved. A cp that runs out of disk mid-write leaves a truncated file, and the
# two cp calls below are the ones standing between a failed restore and a lost
# database. Refusing here costs nothing; refusing later is not an option.
# Guarded like every other risky read here, and for a sharper reason than most:
# the service is already stopped at this point. An unguarded assignment takes
# the command's status under set -e and aborts the script where it stands --
# before this block, and so before the restart below ever runs -- leaving the
# host down with none of the "nothing was replaced" messages every other refusal
# here prints. A measurement that cannot be taken is not permission to proceed.
db_kb="$(du -k "$DB_FILE" | cut -f1)" || db_kb=""
avail_kb="$(df -Pk "$(dirname "$DB_FILE")" | tail -1 | tr -s ' ' | cut -d' ' -f4)" || avail_kb=""
if [[ ! "$db_kb" =~ ^[0-9]+$ || ! "$avail_kb" =~ ^[0-9]+$ ]]; then
  crr_error "could not measure the database or the free space beside it. Refusing the restore rather than copying blind: a cp that runs out of disk leaves a truncated file, and this copy is the only way back. Nothing was replaced; restarting the service."
  restart_if_was_active
  exit 1
fi
if (( avail_kb < db_kb * 2 )); then
  crr_error "not enough free space to copy the database aside: database ${db_kb} KB, free ${avail_kb} KB, need at least $(( db_kb * 2 )) KB. Nothing was replaced; restarting the service."
  restart_if_was_active
  exit 1
fi

superseded="${DB_FILE}.pre-restore.$(date -u +%Y%m%dT%H%M%SZ)"
# Guarded, like every other risky step here. This copy is the only way back if
# the restored snapshot turns out to be the wrong one, so a silent failure would
# remove the fallback at the exact moment the next line destroys the original.
if ! cp -a "$DB_FILE" "$superseded"; then
  crr_error "could not copy the database aside; nothing was replaced. Restarting the service."
  restart_if_was_active
  exit 1
fi
echo "    database in place copied to ${superseded}"
# A damaged file's write-ahead log may hold committed rows its main file lacks,
# and the checkpoint that would fold them in is the step a damaged file refuses.
superseded_wal="${DB_FILE}.pre-restore-wal.${superseded##*.}"
if [[ "$LIVE_DB_DAMAGED" == "1" && -f "${DB_FILE}-wal" ]]; then
  cp -a "${DB_FILE}-wal" "$superseded_wal" \
    || { crr_error "could not copy the damaged database's write-ahead log aside; nothing was replaced. Restarting the service."; restart_if_was_active; exit 1; }
  echo "    its write-ahead log copied to ${superseded_wal}"
fi

# One last backup of the database being replaced, so its newest writes also
# exist off this host. It is not a precondition: the restore stays available
# for the database it exists to replace, a damaged one, whose backup is exactly
# the one that fails, and the design accepts losing at most the writes since
# the last completed backup. A failure is reported, naming the copy above as
# the only place those writes remain.
#
# Once production is live that changes: the copy above is on the same disk as
# the database it copies, so the restore goes ahead only once the database
# being replaced is proved off the host, and it is kept under quarantine/ for
# thirty days whether or not the restore discards an audit row. Either the
# final backup reports success, a routine object newer than the service stop is
# in the bucket, and that object is copied to quarantine/; or the database is
# uploaded to quarantine/ as it stands and the upload's size is read back. The
# second is the path for a database the backup refuses by design (one a host
# rebuilt from a disk snapshot holds, which does not continue the stored
# history, or one restored again after its declaration expired) and for one
# declared damaged, whose write-ahead log goes with it.
SNAPSHOT_BUCKET="${BACKUP_S3_BUCKET:-}"
backup_proof_failed() {
  crr_error "$1 Refusing to replace a database that is not proved off this host. Nothing was replaced; restarting the service."
  restart_if_was_active
  exit 1
}
quarantine_upload() {
  local src="$1" key="$2" local_size stored_size out
  local_size="$(stat -c '%s' "$src")" || backup_proof_failed "could not measure ${src} for its upload."
  out="$(aws s3 cp "$src" "s3://${SNAPSHOT_BUCKET}/${key}" --only-show-errors 2>&1)" \
    || backup_proof_failed "could not upload ${src} to s3://${SNAPSHOT_BUCKET}/${key}: ${out##*$'\n'}"
  stored_size="$(aws s3api head-object --bucket "$SNAPSHOT_BUCKET" --key "$key" --query ContentLength --output text 2>&1)" \
    || backup_proof_failed "could not read back s3://${SNAPSHOT_BUCKET}/${key}: ${stored_size##*$'\n'}"
  [[ "$stored_size" == "$local_size" ]] \
    || backup_proof_failed "s3://${SNAPSHOT_BUCKET}/${key} holds ${stored_size} bytes, not the ${local_size} of ${src}."
  echo "    uploaded and read back: s3://${SNAPSHOT_BUCKET}/${key} (${local_size} bytes)"
}
# The database being replaced, uploaded as it stands, compressed under a key of
# the shape the restore reads, so restore-db.sh --drill can open it. It was
# checkpointed above, so the copy aside is the whole database.
quarantine_as_it_stands() {
  local stamp="$1" gz
  gz="${work}/footbag-${stamp}.db.gz"
  gzip -c "$superseded" > "$gz" || backup_proof_failed "could not compress ${superseded} for its upload."
  quarantine_upload "$gz" "quarantine/${stamp}/footbag-${stamp}.db.gz"
  QUARANTINED="s3://${SNAPSHOT_BUCKET}/quarantine/${stamp}/footbag-${stamp}.db.gz"
}
QUARANTINED=""
if [[ "$ONTO_EMPTY" == "1" ]]; then
  echo "== No final backup: this host held no database"
elif [[ -n "$prior_installed_key" ]]; then
  echo "== No final backup: the database in place is ${prior_installed_key}, put here by the earlier restore and never served"
elif [[ "$CONTENT_CHECK" == "1" && "$LIVE_DB_DAMAGED" == "1" ]]; then
  [[ -n "$SNAPSHOT_BUCKET" ]] || backup_proof_failed "this host's env names no BACKUP_S3_BUCKET, so the damaged database has nowhere to go."
  echo "== Uploading the damaged database as it stands"
  quarantine_prefix="quarantine/$(date -u +%Y%m%dT%H%M%SZ)"
  quarantine_upload "$superseded" "${quarantine_prefix}/footbag.db"
  [[ -f "$superseded_wal" ]] && quarantine_upload "$superseded_wal" "${quarantine_prefix}/footbag.db-wal"
else
  echo "== Taking a final backup of the database being replaced"
  final_from="$(date -u +%Y%m%dT%H%M%SZ)"
  final_start_rc=0
  systemctl start footbag-backup.service || final_start_rc=$?
  final_result="$(systemctl show -p Result --value footbag-backup.service 2>/dev/null)" || final_result="unreadable"
  # Why a live restore cannot rest on the final backup; empty once the backup
  # is proved in the bucket.
  final_unproved=""
  if [[ "$final_result" == "success" && "$final_start_rc" == 0 ]]; then
    echo "    final backup taken"
  elif [[ "$CONTENT_CHECK" == "1" ]]; then
    final_unproved="the final backup ended '${final_result:-unknown}' (start exited ${final_start_rc}; journalctl -u footbag-backup.service says why)"
  else
    crr_warn "the final backup of the database being replaced ended '${final_result:-unknown}' (start exited ${final_start_rc}): its writes since the last completed backup are only in ${superseded} on this host, kept seven days; see journalctl -u footbag-backup.service"
  fi
  if [[ "$CONTENT_CHECK" == "1" ]]; then
    [[ -n "$SNAPSHOT_BUCKET" ]] || backup_proof_failed "this host's env names no BACKUP_S3_BUCKET, so the database being replaced has nowhere to go."
    newest_final=""
    if [[ -z "$final_unproved" ]]; then
      # Keys sort by the time in their name, which the backup takes from its own
      # start; the listing's own times are rewritten by replication. That start
      # can fall on the day after the service stop, so both days are listed.
      # The CLI exits 1 with nothing on stderr for a prefix holding no objects,
      # which is an empty listing; anything on stderr is a failed one.
      list_err="${work}/list.err"
      listing=""
      for final_day in "${final_from:0:8}" "$(date -u -d "${final_from:0:8} +1 day" +%Y%m%d)"; do
        if ! day_listing="$(aws s3 ls "s3://${SNAPSHOT_BUCKET}/routine/${final_day:0:4}/${final_day:4:2}/${final_day:6:2}/" 2>"$list_err")"; then
          if [[ -s "$list_err" ]]; then
            final_unproved="the final backup could not be listed in s3://${SNAPSHOT_BUCKET}/routine/: $(tail -n 1 "$list_err")"
            break
          fi
          day_listing=""
        fi
        listing+="${day_listing}"$'\n'
      done
      if [[ -z "$final_unproved" ]]; then
        newest_final="$(printf '%s\n' "$listing" | grep -oE 'footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz' | sort | tail -n 1)" || newest_final=""
        newest_stamp="${newest_final#footbag-}"
        newest_stamp="${newest_stamp%.db.gz}"
        [[ -n "$newest_stamp" && ! "$newest_stamp" < "$final_from" ]] \
          || final_unproved="no backup in s3://${SNAPSHOT_BUCKET}/routine/ is newer than the service stop at ${final_from} (newest: ${newest_final:-none})"
      fi
    fi
    if [[ -z "$final_unproved" ]]; then
      final_key="s3://${SNAPSHOT_BUCKET}/routine/${newest_stamp:0:4}/${newest_stamp:4:2}/${newest_stamp:6:2}/${newest_final}"
      echo "    final backup proved off the host: ${final_key}"
      # routine/ keeps it two days, less than re-applying members' actions can
      # take, so it is copied to quarantine/, kept thirty, and read back before
      # anything is replaced; the operator is told where.
      kept_key="quarantine/${final_from}/${newest_final}"
      kept_out="$(aws s3api copy-object --bucket "$SNAPSHOT_BUCKET" \
            --copy-source "${SNAPSHOT_BUCKET}/${final_key#"s3://${SNAPSHOT_BUCKET}/"}" --key "$kept_key" 2>&1 >/dev/null)" \
        || backup_proof_failed "could not keep the database being replaced for thirty days: copying ${final_key} to s3://${SNAPSHOT_BUCKET}/${kept_key} was refused: ${kept_out##*$'\n'}."
      kept_size="$(aws s3api head-object --bucket "$SNAPSHOT_BUCKET" --key "$kept_key" --query ContentLength --output text 2>&1)" \
        || backup_proof_failed "could not read back s3://${SNAPSHOT_BUCKET}/${kept_key}: ${kept_size##*$'\n'}."
      [[ "$kept_size" =~ ^[1-9][0-9]*$ ]] \
        || backup_proof_failed "s3://${SNAPSHOT_BUCKET}/${kept_key} reads back as ${kept_size} bytes, so the database being replaced is not kept."
      QUARANTINED="s3://${SNAPSHOT_BUCKET}/${kept_key}"
    else
      echo "    ${final_unproved}"
      echo "== Uploading the database being replaced as it stands instead"
      quarantine_as_it_stands "$final_from"
    fi
    if [[ -n "$LOSS_SUMMARY" ]]; then
      echo "    the ${LOSS_SUMMARY} are kept for thirty days in ${QUARANTINED}; restore it with --drill to read them back"
    else
      echo "    the database being replaced is kept for thirty days in ${QUARANTINED}"
    fi
  fi
fi

# The pending window opens here, before the database is touched: from the next
# line until the replay succeeds, what sits at the database path may hold
# personal data members asked to have erased.
if ! mark_replay_pending; then
  crr_error "could not write ${MARKER}; refusing to replace the database without it, since nothing would then hold backups and the site off if the erasure replay failed. Nothing was replaced; restarting the service."
  restart_if_was_active
  exit 1
fi

# The previous database is back in place. The window closes with it, unless an
# earlier restore's replay was already pending, in which case what came back is
# that un-replayed snapshot and the window stays open.
previous_database_back() {
  if (( prior_pending == 0 )); then
    clear_replay_pending
    restart_if_was_active
  fi
}

# Puts a file in place as the database: copied beside it first and renamed over
# it, so the database in place is never removed before its replacement is
# whole, and a copy that fails leaves it where it was. The sidecars belong to
# the file being replaced, and a WAL left beside a different database is how a
# restore turns into corruption, so they go just before the rename.
swap_in() {
  local incoming="${DB_FILE}.incoming.$$"
  if ! cp -a "$1" "$incoming"; then
    rm -f "$incoming"
    return 1
  fi
  rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
  if ! mv -f "$incoming" "$DB_FILE"; then
    rm -f "$incoming"
    return 1
  fi
}

# Puts the database this run set aside back in place. A declared-damaged one was
# never checkpointed, so its write-ahead log may hold committed rows its main
# file lacks: the log goes back with it.
swap_previous_in() {
  swap_in "$superseded" || return 1
  if [[ -f "$superseded_wal" ]]; then
    cp -a "$superseded_wal" "${DB_FILE}-wal" || return 1
  fi
}

# Recorded before the rename, so a run stopped between the rename and the line
# after it still leaves a resume able to tell the database that was here (its
# inode) from the snapshot (a different inode holding the snapshot's newest
# audit row).
snapshot_audit_id="$(sqlite3 -readonly "${work}/snapshot.db" \
    "SELECT COALESCE((SELECT id FROM audit_entries ORDER BY occurred_at DESC, id DESC LIMIT 1), 'none');" 2>/dev/null)" \
  || snapshot_audit_id="unreadable"
if ! printf 'superseded_inode=%s\nsnapshot_audit_id=%s\n' "$(stat -c '%i' "$DB_FILE")" "$snapshot_audit_id" >> "$MARKER"; then
  crr_error "could not record the database being replaced in ${MARKER}. Nothing was replaced; restarting the service."
  previous_database_back
  exit 1
fi

if ! swap_in "${work}/snapshot.db"; then
  crr_error "could not put the snapshot in place. The database that was here is still in place, and a copy of it is at ${superseded}; restarting."
  previous_database_back
  exit 1
fi

# Which file the pending replay belongs to: the inode the rename gave it and
# the newest audit row the snapshot holds, which the replay never removes. A
# resume finishes the replay only on this file, so one put here by hand in the
# meantime is never declared to the backups as this restore.
installed_audit_id="$(sqlite3 -readonly "$DB_FILE" \
    "SELECT COALESCE((SELECT id FROM audit_entries ORDER BY occurred_at DESC, id DESC LIMIT 1), 'none');" 2>/dev/null)" \
  || installed_audit_id="unreadable"
if ! printf 'installed_inode=%s\ninstalled_audit_id=%s\n' "$(stat -c '%i' "$DB_FILE")" "$installed_audit_id" >> "$MARKER"; then
  crr_error "could not record the restored database in ${MARKER}; putting the previous database back and restarting."
  swap_previous_in || { crr_error "putting the previous database back ALSO failed. It is intact at ${superseded} and must be restored by hand before the service is used."; exit 1; }
  previous_database_back
  exit 1
fi

# The containers run as an unprivileged account, and a database root owns is a
# database the application cannot write.
db_owner="$(stat -c '%u:%g' "$superseded")"
chown "$db_owner" "$DB_FILE"
chmod 600 "$DB_FILE"

# The snapshot is in place but cannot be served: the previous database goes back
# and the run ends. The caller has already marked why.
put_previous_back_and_exit() {
  if ! swap_previous_in; then
    crr_error "putting the previous database back ALSO failed. It is intact at ${superseded} and must be restored by hand before the service is used."
    exit 1
  fi
  chown "$db_owner" "$DB_FILE"
  previous_database_back
  exit 1
}

restored_integrity="$(sqlite3 "$DB_FILE" 'PRAGMA integrity_check;' 2>/dev/null || echo 'unreadable')"
if [[ "$restored_integrity" != "ok" ]]; then
  crr_error "the restored database failed its integrity check in place (${restored_integrity}). Putting the previous database back and restarting."
  put_previous_back_and_exit
fi

# A cutover rollback pauses payments and outbound mail on the restored copy
# before anything can start a service on it. The pre-flip snapshot was taken
# with both levers open, and both are rows in this database, so a pause set
# before the restore did not survive it. Written ahead of the erasure replay,
# so a replay left pending and finished later still starts paused. Each lever is
# written by the same body the pause scripts send, which the caller carries
# here, and must read back paused; a restored copy that cannot be paused is not
# served.
if [[ "${PRE_FLIP:-0}" == "1" ]]; then
  echo "== Pausing payments and outbound mail on the restored database"
  pause_failed=""
  if [[ -z "${PAUSE_BODY_B64:-}" ]]; then
    pause_failed="the pause body did not arrive with this restore"
  else
    for lever in payments_paused email_outbox_paused; do
      pause_status=0
      pause_out="$(DB_FILE="$DB_FILE" CONFIG_KEY="$lever" ACTION=pause \
          REASON="cutover rollback: set by restore-db.sh --pre-flip before the service starts" \
          bash <(base64 -d <<<"$PAUSE_BODY_B64") </dev/null 2>&1)" || pause_status=$?
      if (( pause_status != 0 )) || ! grep -qx 'SWITCH_PAUSED=1' <<<"$pause_out"; then
        pause_failed="${lever} did not read back paused: ${pause_out##*$'\n'}"
        break
      fi
      echo "    ${lever}=1 on the restored database"
    done
  fi
  if [[ -n "$pause_failed" ]]; then
    crr_error "could not pause the restored database (${pause_failed}). A rollback must not start with payments or outbound mail open. Putting the previous database back and restarting."
    put_previous_back_and_exit
  fi
fi

# Re-apply the erasures the restored snapshot records as due, while the stack
# is still down. A snapshot can hold an account that was already soft-deleted,
# or flagged deceased, and past its grace window when the snapshot was taken,
# while the purge that followed, and the ledger row saying it was applied, came
# after it and vanished with the restore. Those conditions come back with the
# snapshot, which is what makes replaying both safe and possible. A deletion
# requested after the snapshot is not in it at all, so neither this replay nor
# the daily retention pass, which reads the same restored state, can recover it.
#
# Fatal, and the site stays stopped: a failed replay leaves erased personal data
# in a database the site would serve, and erasure that fails on any persistent
# surface is not an acceptable state to come back up in. The restored database
# stays in place, the pending marker keeps backups and the service refusing,
# and the exit trap names the one command that finishes the job.
echo "== Re-applying erasures recorded in the restored snapshot"
if ! run_erasure_replay; then
  echo "" >&2
  crr_error "the erasure replay did not complete, so the site has been left STOPPED. The restored database is in place and may carry personal data a member asked to have erased. The database it replaced is at ${superseded}."
  exit 1
fi
# Declared before the marker goes, so no stop between the two leaves a restored
# database the backups refuse with nothing declaring it.
declare_restore || true
clear_replay_pending

echo "== Restarting the service"
start_service || exit 1

# Old copies are pruned only once the restored database is being served: a
# restore that has not come up is one whose operator may still need every copy
# on the host, including the ones a week old.
if ! stack_wait_ready; then
  crr_error "the service did not become ready (${STACK_READY_REASON}). The restored database is in place with its erasures re-applied, and backups resume. The database it replaced is at ${superseded}. Inspect the service with scripts/host-diagnostics.sh; no old copies were pruned."
  systemctl status footbag --no-pager -l >&2 || true
  stack_stop_failed
  exit 1
fi

# A copy of production on staging carries the synthetic personas, so testers
# work as personas and never as the real members the copy holds. Seeded in the
# running web container, as the code deploy's seed is; the runner skips any
# persona already present. A copy left without them is not finished: the site
# stays up, but the run fails, naming the seed's own words.
if [[ "${PRODUCTION_COPY:-0}" == 1 ]]; then
  echo "== Seeding the synthetic personas into the copy"
  seed_status=0
  seed_out="$("${STACK_COMPOSE[@]}" exec -T web node dist/testkit/personaSeedRunner.js </dev/null 2>&1)" || seed_status=$?
  [[ -n "$seed_out" ]] && printf '%s\n' "$seed_out" | sed 's/^/    /'
  if (( seed_status != 0 )); then
    crr_error "the copy is installed and serving, but the persona seed failed (${seed_out##*$'\n'}), so testers have no personas to work as. Re-run the seed with a code-only staging deploy (deploy_to_aws.sh --target staging --seed-test-personas) before anyone uses the copy."
    exit 1
  fi
fi

# A prune that fails costs disk, not data, so it warns and never fails a
# restore that has already succeeded.
if declare -F prune_db_copies >/dev/null; then
  echo "== Pruning old database copies"
  prune_db_copies "$DB_DIR" \
    || crr_warn "pruning old database copies did not complete; some may remain in ${DB_DIR}. The restore itself succeeded."
else
  crr_warn "the copy-pruning helper did not arrive with this body; old database copies in ${DB_DIR} were left alone."
fi

echo ""
echo "======================================================================"
echo "  DATABASE RESTORED on $(hostname)"
echo "  From:     s3://${BUCKET}/${SNAPSHOT_KEY}"
echo "  Contents: $(counts_for "$DB_FILE")"
echo "  Newest audit row: $(sqlite3 "$DB_FILE" 'SELECT MAX(occurred_at) FROM audit_entries;' 2>/dev/null || echo 'unreadable')"
echo "  The database this replaced is at ${superseded}"
echo "  It is the way back for thirty days, or seven once a later restore sets"
echo "  another aside; the first deploy or restore after that deletes it."
if [[ "${PRE_FLIP:-0}" == "1" ]]; then
  echo ""
  echo "  Payments and outbound mail are PAUSED on this database. It predates"
  echo "  the post-load repairs: the first administrator, the co-administrator"
  echo "  grants, the area digest routes and owners, and the deceased flags."
  echo "  Redo them, and reconcile against Stripe and the sent log, before"
  echo "  unpausing either lever or re-arming email."
fi
echo "======================================================================"
echo ""
crr_finish
