#!/usr/bin/env bash
# Root-side body of scripts/rehearse-live-recovery.sh. Never run directly: it
# expects the variable assignments its wrapper emits ahead of this body on the
# same stdin stream, and it runs as root because the wrapper pipes it into sudo.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS";
#     printf 'EXPECTED_ENV=%q\n' staging;
#     printf 'MODE=%q\n' "$mode";
#     cat scripts/lib/closing-report-remote.sh \
#         scripts/lib/host-db-lock-remote.sh \
#         scripts/lib/stack-readiness-remote.sh \
#         scripts/internal/rehearse-live-recovery-remote.sh;
#   } | ssh REMOTE 'sudo -k -S -p "" bash'
#
# It puts the staging host into each state a live production recovery starts
# from, and reads back what each recovery left. The recovery itself is never
# done here: scripts/restore-db.sh does it, exactly as it would on production,
# so what the rehearsal proves is that script and not a copy of it.
#
# Staging only. Every mode refuses a host whose own record is not staging,
# because two of them put an older database, or none, where the live one was.
#
# Modes (MODE):
#   probe        Prints the host's state: whether a database is in place, an
#                erasure replay is pending, the service and the backup timer
#                are active, and every database key under quarantine/ now.
#   backup-now   Runs one backup now and judges it against EXPECT: "taken"
#                needs it to succeed and a snapshot to reach routine/ that it
#                names; "refused" needs it to refuse the database in place for
#                not continuing the stored history, the refusal a host rebuilt
#                from a disk snapshot meets.
#   stage-quiet  The state an ordinary recovery starts from, held still. Stops
#                the service, so no audit row can land between the backup and
#                the restore and make the restore refuse it, takes a backup and
#                proves it in the bucket, and names the newest job run of the
#                database in place, which the restore must keep. The backup
#                timer runs on, as on a live host, so the restore pauses and
#                restarts it as it would there.
#   stage-stale  The state a host rebuilt from a disk snapshot is in. Stops the
#                service and the backup timer, takes a final backup and proves
#                it in the bucket, sets the database in place aside beside it,
#                and puts an older routine snapshot (at least STALE_MINUTES
#                older, holding at least one job run) in its place, without
#                declaring it. Then proves the backup refuses it, and starts the
#                backup timer again: a rebuilt host boots with its timer
#                running and refusing. The service stays stopped until the
#                restore starts it.
#   stage-empty  The state a freshly built host is in. Stops the service and the
#                backup timer, takes a final backup and proves it in the bucket,
#                and sets the database aside, so none is in place.
#   timer-on     Starts the backup timer, as bootstrap's install step does on
#                a fresh host once its database is restored.
#   verify       Reads what a recovery left: the stack ready, the backup timer
#                active, a non-empty database in place, no erasure replay
#                pending, and, per EXPECT_KEPT, what the recovery kept under
#                quarantine/, which is every key there that KNOWN (the probe's
#                listing before it) does not name: "none", or "jobrun:<id>", a
#                kept copy whose newest job run is <id>, which is the database
#                the recovery replaced. A database with no job run is never
#                staged, so "jobrun:none" is refused.
#
# Lines the wrapper reads are printed as REHEARSE_<KEY>=<value>. Every problem
# is a marked line (scripts/lib/closing-report-remote.sh), and the half ends
# with crr_finish, so its exit status is non-zero exactly when one is an error.
#
# Set-aside databases are named footbag.db.pre-restore.<stamp>, the name an
# in-place restore gives its own copy, so the seven-day pruning every restore
# runs removes them with the rest; until then each is the way back.
set -euo pipefail

ENV_PATH="${ENV_PATH:-/srv/footbag/env}"
[[ -r "$ENV_PATH" ]] || { crr_error "$ENV_PATH not readable."; exit 1; }
set -a
# shellcheck disable=SC1090
source "$ENV_PATH"
set +a

if [[ "${EXPECTED_ENV:-}" != "staging" || "${FOOTBAG_ENV:-}" != "staging" ]]; then
  crr_error "the live-recovery rehearsal runs on staging only; this host records FOOTBAG_ENV=${FOOTBAG_ENV:-<unset>} and the run was sent for ${EXPECTED_ENV:-<no environment>}. Nothing was changed."
  exit 1
fi

DB_DIR="${FOOTBAG_DB_DIR:-/srv/footbag/db}"
DB_FILE="${DB_DIR}/footbag.db"
MARKER="${DB_DIR}/.erasure-replay-pending"
BUCKET="${BACKUP_S3_BUCKET:-}"
COMPOSE_DIR="${REHEARSE_COMPOSE_DIR:-/srv/footbag/docker}"
if [[ -n "${REHEARSE_COMPOSE_DIR:-}" ]]; then
  echo "SYNTHETIC: REHEARSE_COMPOSE_DIR='${REHEARSE_COMPOSE_DIR}' -- this run proves nothing about the estate." >&2
fi
STACK_COMPOSE=(docker compose --env-file "${ENV_PATH}"
  -f "${COMPOSE_DIR}/docker-compose.yml" -f "${COMPOSE_DIR}/docker-compose.prod.yml")
STALE_MINUTES="${STALE_MINUTES:-60}"
# The job runs the backup's lineage judges by, read with its own rule, so the
# rehearsal names the same run the backup refuses over.
JOB_LINEAGE_ROWS="json_extract(details_json, '\$.seededBy') IS NULL AND job_name NOT IN ('SYS_Reconcile_Payments_Nightly', 'SYS_Reconciliation_Digest')"
KEY_RE='footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz'

work="$(mktemp -d)"
cleanup() {
  [[ -n "${work:-}" ]] || return 0
  find "$work" -type f -exec shred -u {} + 2>/dev/null || crr_warn "the scratch copies in ${work} were not shredded before removal"
  rm -rf "$work"
}
trap cleanup EXIT
# A signal ends the run; a handler that only cleaned up would return to it.
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
trap "trap '' HUP INT TERM; exit 129" HUP

say() { printf 'REHEARSE_%s=%s\n' "$1" "$2"; }

# newest_job_run <db>: the newest job run the backup's lineage reads, or none.
newest_job_run() {
  local out
  out="$(sqlite3 -readonly "$1" "SELECT id FROM system_job_runs WHERE ${JOB_LINEAGE_ROWS} ORDER BY started_at DESC, id DESC LIMIT 1;" 2>&1)" \
    || { crr_error "could not read the newest job run of $1: ${out##*$'\n'}"; return 1; }
  printf '%s\n' "${out:-none}"
}

# routine_keys <stamp>: every routine/ key of that UTC day, the one before and
# the one after, oldest first, so a backup that started before midnight and
# was named after it is found. An empty day is an empty listing; any other
# failure is an error.
routine_keys() {
  local day prev next err="${work}/ls.err" out
  day="${1:0:8}"
  prev="$(date -u -d "${day} -1 day" +%Y%m%d)"
  next="$(date -u -d "${day} +1 day" +%Y%m%d)"
  for d in "$prev" "$day" "$next"; do
    if ! out="$(aws s3 ls "s3://${BUCKET}/routine/${d:0:4}/${d:4:2}/${d:6:2}/" 2>"$err")"; then
      [[ -s "$err" ]] && { crr_error "could not list routine/ for ${d}: $(tail -n 1 "$err")"; return 1; }
      out=""
    fi
    printf '%s\n' "$out" | grep -oE "$KEY_RE" | sed "s#^#routine/${d:0:4}/${d:4:2}/${d:6:2}/#" || [[ $? == 1 ]]
  done | sort -t/ -k5
}

# quarantine_keys: every database key under quarantine/, one per line.
quarantine_keys() {
  local err="${work}/q.err" listing
  if ! listing="$(aws s3 ls --recursive "s3://${BUCKET}/quarantine/" 2>"$err")"; then
    [[ -s "$err" ]] && { crr_error "could not list quarantine/: $(tail -n 1 "$err")"; return 1; }
    listing=""
  fi
  printf '%s\n' "$listing" | grep -oE "quarantine/[^ ]+${KEY_RE}\$" || [[ $? == 1 ]]
}

stamp_of() { local k="${1##*/footbag-}"; printf '%s\n' "${k%.db.gz}"; }

# backup_now <taken|refused>: one backup, judged. On "taken" sets BACKUP_KEY to
# the snapshot it wrote.
BACKUP_KEY=""
backup_now() {
  local want="$1" since start_rc=0 result keys key
  since="$(date -u +%Y%m%dT%H%M%SZ)"
  local since_epoch; since_epoch="$(date -u +%s)"
  systemctl start footbag-backup.service >/dev/null 2>&1 || start_rc=$?
  result="$(systemctl show -p Result --value footbag-backup.service 2>&1)" || result="unreadable"
  if [[ "$want" == "refused" ]]; then
    if [[ "$start_rc" == 0 && "$result" == "success" ]]; then
      crr_error "the backup took the database in place, so it does not stand for a host rebuilt from a disk snapshot; the rehearsal cannot go on from it."
      return 1
    fi
    local journal
    journal="$(journalctl -u footbag-backup.service --since "@${since_epoch}" --no-pager 2>&1)" \
      || { crr_error "could not read the backup's journal: ${journal##*$'\n'}"; return 1; }
    if ! grep -q 'does not continue the stored history' <<<"$journal"; then
      crr_error "the backup failed (${result}), but not by refusing the database for not continuing the stored history; on your workstation, bash scripts/host-diagnostics.sh --target staging journal footbag-backup.service 20 says why."
      return 1
    fi
    echo "    the backup refuses the database in place: it does not continue the stored history"
    return 0
  fi
  if [[ "$start_rc" != 0 || "$result" != "success" ]]; then
    crr_error "the backup did not complete (result '${result}', start exited ${start_rc}); on your workstation, bash scripts/host-diagnostics.sh --target staging journal footbag-backup.service 20 says why."
    return 1
  fi
  keys="$(routine_keys "$since")" || return 1
  key=""
  while IFS= read -r k; do
    [[ -n "$k" ]] || continue
    [[ "$(stamp_of "$k")" < "$since" ]] || key="$k"
  done <<<"$keys"
  if [[ -z "$key" ]]; then
    crr_error "the backup reported success, but no snapshot in s3://${BUCKET}/routine/ is from ${since} or later."
    return 1
  fi
  local size
  size="$(aws s3api head-object --bucket "$BUCKET" --key "$key" --query ContentLength --output text 2>&1)" \
    || { crr_error "could not read back s3://${BUCKET}/${key}: ${size##*$'\n'}"; return 1; }
  [[ "$size" =~ ^[1-9][0-9]*$ ]] || { crr_error "s3://${BUCKET}/${key} reads back as ${size} bytes."; return 1; }
  BACKUP_KEY="$key"
  echo "    backup taken and read back: s3://${BUCKET}/${key} (${size} bytes)"
}

# Stops the service and the backup timer, for a staging step that changes the
# database. The restore the wrapper runs next starts the service; it restarts
# only a timer it found running, so the step that stages a state says whether
# the timer runs again.
stop_all() {
  local out
  out="$(systemctl stop footbag-backup.timer 2>&1)" || { crr_error "could not stop footbag-backup.timer: ${out##*$'\n'}"; return 1; }
  out="$(systemctl stop footbag 2>&1)" || { crr_error "could not stop footbag.service: ${out##*$'\n'}"; return 1; }
  echo "    footbag.service and footbag-backup.timer stopped"
}

# Stops the service alone, so the database holds still for an ordinary
# recovery while the backup timer runs on as it would on a live host.
stop_service() {
  local out
  out="$(systemctl stop footbag 2>&1)" || { crr_error "could not stop footbag.service: ${out##*$'\n'}"; return 1; }
  echo "    footbag.service stopped; the backup timer runs on"
}

# Starts the backup timer.
timer_on() {
  local out
  out="$(systemctl start footbag-backup.timer 2>&1)" \
    || { crr_error "could not start footbag-backup.timer, so backups are STOPPED: ${out##*$'\n'}"; return 1; }
  echo "    footbag-backup.timer started"
}

# Sets the database in place aside under the restore's own copy name, its
# write-ahead log folded in first so the copy is the whole database.
ASIDE=""
set_aside() {
  local row
  row="$(sqlite3 "$DB_FILE" 'PRAGMA wal_checkpoint(TRUNCATE);' 2>&1)" \
    || { crr_error "could not checkpoint ${DB_FILE}: ${row##*$'\n'}"; return 1; }
  [[ "$row" == 0\|* ]] || { crr_error "the checkpoint of ${DB_FILE} did not complete ('${row}')."; return 1; }
  ASIDE="${DB_FILE}.pre-restore.$(date -u +%Y%m%dT%H%M%SZ)"
  mv "$DB_FILE" "$ASIDE" || { crr_error "could not set ${DB_FILE} aside as ${ASIDE}."; return 1; }
  rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
  echo "    the database in place is set aside as ${ASIDE}"
}

case "${MODE:-}" in
  probe)
    present=no; [[ -s "$DB_FILE" ]] && present=yes
    pending=no; [[ -e "$MARKER" ]] && pending=yes
    say DB_PRESENT "$present"
    say REPLAY_PENDING "$pending"
    say SERVICE "$(systemctl is-active footbag 2>/dev/null || true)"
    say BACKUP_TIMER "$(systemctl is-active footbag-backup.timer 2>/dev/null || true)"
    say BUCKET "${BUCKET:-none}"
    if [[ -n "$BUCKET" ]]; then
      known="$(quarantine_keys)" || exit 1
      say QUARANTINE "$(printf '%s\n' "$known" | tr '\n' ' ' | sed 's/ *$//')"
    fi
    ;;

  backup-now)
    [[ -n "$BUCKET" ]] || { crr_error "this host's env names no BACKUP_S3_BUCKET."; exit 1; }
    case "${EXPECT:-}" in
      taken)   backup_now taken && say BACKUP_KEY "$BACKUP_KEY" ;;
      refused) backup_now refused ;;
      *) crr_error "backup-now takes EXPECT=taken or EXPECT=refused, not '${EXPECT:-}'."; exit 1 ;;
    esac
    ;;

  timer-on)
    timer_on || exit 1
    ;;

  stage-quiet|stage-stale|stage-empty)
    [[ -n "$BUCKET" ]] || { crr_error "this host's env names no BACKUP_S3_BUCKET."; exit 1; }
    [[ -s "$DB_FILE" ]] || { crr_error "no database in place at ${DB_FILE}; the rehearsal starts from a host that serves one. Nothing was changed."; exit 1; }
    [[ ! -e "$MARKER" ]] || { crr_error "an erasure replay is pending (${MARKER}); finish it with scripts/restore-db.sh --target staging --resume-erasure-replay first. Nothing was changed."; exit 1; }
    host_db_lock "live-recovery rehearsal" || exit 1
    if [[ "$MODE" == "stage-quiet" ]]; then
      stop_service || exit 1
    else
      stop_all || exit 1
    fi
    # The database about to be replaced or set aside goes off the host first,
    # as a live recovery would require.
    backup_now taken || exit 1
    say FINAL_KEY "$BACKUP_KEY"
    if [[ "$MODE" == "stage-quiet" ]]; then
      replaced_run="$(newest_job_run "$DB_FILE")" || exit 1
      if [[ "$replaced_run" == "none" ]]; then
        crr_error "the database in place holds no job run, so nothing could tell the copy a recovery keeps of it from any other. The service is stopped: start it with scripts/restore-db.sh --target staging --rehearse-live --snapshot ${BACKUP_KEY}."
        exit 1
      fi
      say REPLACED_JOB_RUN "$replaced_run"
      echo "    the database in place (newest job run ${replaced_run}) is held still for the restore"
    elif [[ "$MODE" == "stage-empty" ]]; then
      set_aside || exit 1
      say ASIDE "$ASIDE"
      echo "    no database is in place: the host is in the state a fresh instance is in"
    else
      final_stamp="$(stamp_of "$BACKUP_KEY")"
      cutoff="$(date -u -d "${final_stamp:0:4}-${final_stamp:4:2}-${final_stamp:6:2} ${final_stamp:9:2}:${final_stamp:11:2}:${final_stamp:13:2} UTC -${STALE_MINUTES} minutes" +%Y%m%dT%H%M%SZ)"
      stale_key=""
      while IFS= read -r k; do
        [[ -n "$k" ]] || continue
        [[ "$(stamp_of "$k")" > "$cutoff" ]] || stale_key="$k"
      done <<<"$(routine_keys "$final_stamp")"
      [[ -n "$stale_key" ]] || { crr_error "no routine snapshot is ${STALE_MINUTES} minutes or more older than ${BACKUP_KEY}, so there is no older database to stage. The service stays stopped: put it back with scripts/restore-db.sh --target staging."; exit 1; }
      echo "    staging the older snapshot ${stale_key}"
      out="$(aws s3 cp --only-show-errors "s3://${BUCKET}/${stale_key}" "${work}/stale.db.gz" 2>&1)" \
        || { crr_error "could not fetch ${stale_key}: ${out##*$'\n'}. The service stays stopped: put it back with scripts/restore-db.sh --target staging."; exit 1; }
      gunzip -c "${work}/stale.db.gz" > "${work}/stale.db" \
        || { crr_error "could not decompress ${stale_key}. The service stays stopped: put it back with scripts/restore-db.sh --target staging."; exit 1; }
      check="$(sqlite3 -readonly "${work}/stale.db" 'PRAGMA integrity_check;' 2>&1)" || check="${check:-unreadable}"
      [[ "$check" == "ok" ]] || { crr_error "${stale_key} fails its integrity check (${check##*$'\n'}). The service stays stopped: put it back with scripts/restore-db.sh --target staging."; exit 1; }
      stale_run="$(newest_job_run "${work}/stale.db")" || exit 1
      if [[ "$stale_run" == "none" ]]; then
        crr_error "${stale_key} holds no job run, so nothing could tell the copy a recovery keeps of it from any other. Nothing was set aside, and the service is stopped: start it with scripts/restore-db.sh --target staging --rehearse-live --snapshot ${BACKUP_KEY}."
        exit 1
      fi
      set_aside || exit 1
      say ASIDE "$ASIDE"
      owner="$(stat -c '%u:%g' "$DB_DIR")"
      if ! out="$( { cp "${work}/stale.db" "${DB_FILE}.incoming.$$" \
                    && chown "$owner" "${DB_FILE}.incoming.$$" && chmod 600 "${DB_FILE}.incoming.$$" \
                    && mv -f "${DB_FILE}.incoming.$$" "$DB_FILE"; } 2>&1)"; then
        rm -f "${DB_FILE}.incoming.$$"
        crr_error "could not put ${stale_key} in place: ${out##*$'\n'}. No database is in place; the one that was is ${ASIDE}. Put it back with scripts/restore-db.sh --target staging --onto-empty."
        exit 1
      fi
      say STALE_KEY "$stale_key"
      say STALE_JOB_RUN "$stale_run"
      echo "    ${stale_key} is in place, undeclared: the state a host rebuilt from a disk snapshot is in"
      if ! backup_now refused; then
        crr_error "${stale_key} is in place, undeclared, and the service is stopped: put the newest database back with scripts/restore-db.sh --target staging --rehearse-live --snapshot ${BACKUP_KEY}."
        exit 1
      fi
      timer_on || exit 1
    fi
    ;;

  verify)
    [[ -n "$BUCKET" ]] || { crr_error "this host's env names no BACKUP_S3_BUCKET."; exit 1; }
    rc=0
    if stack_wait_ready; then
      echo "    the stack is ready"
    else
      crr_error "the stack is not ready after the recovery: ${STACK_READY_REASON:-no reason given}"; rc=1
    fi
    timer="$(systemctl is-active footbag-backup.timer 2>/dev/null)" || [[ -n "$timer" ]] || timer="unreadable"
    [[ "$timer" == "active" ]] || { crr_error "footbag-backup.timer is ${timer} after the recovery, so backups are STOPPED."; rc=1; }
    [[ -s "$DB_FILE" ]] || { crr_error "no database is in place after the recovery."; rc=1; }
    [[ ! -e "$MARKER" ]] || { crr_error "an erasure replay is still pending (${MARKER})."; rc=1; }
    listing="$(quarantine_keys)" || exit 1
    kept=()
    while IFS= read -r key; do
      [[ -n "$key" ]] || continue
      [[ " ${KNOWN:-} " == *" ${key} "* ]] || kept+=("$key")
    done <<<"$listing"
    case "${EXPECT_KEPT:-}" in
      none)
        if (( ${#kept[@]} )); then
          crr_error "this recovery kept ${kept[*]} under quarantine/, where it replaced no database."; rc=1
        else
          echo "    nothing kept under quarantine/: no database was replaced"
        fi
        ;;
      jobrun:none)
        crr_error "verify takes EXPECT_KEPT=jobrun:<id> naming a job run; a database with none is never staged."
        exit 1
        ;;
      jobrun:?*)
        want="${EXPECT_KEPT#jobrun:}"
        found=""
        for key in "${kept[@]+"${kept[@]}"}"; do
          rm -f "${work}/kept.db.gz" "${work}/kept.db"
          aws s3 cp --only-show-errors "s3://${BUCKET}/${key}" "${work}/kept.db.gz" >/dev/null 2>&1 || continue
          gunzip -c "${work}/kept.db.gz" > "${work}/kept.db" 2>/dev/null || continue
          run="$(newest_job_run "${work}/kept.db")" || continue
          [[ "$run" == "$want" ]] && { found="$key"; break; }
        done
        if [[ -n "$found" ]]; then
          echo "    the database it replaced is kept for thirty days, whole: s3://${BUCKET}/${found} (newest job run ${want})"
          say KEPT "$found"
        else
          crr_error "no copy this recovery kept under quarantine/ is the database it replaced (newest job run ${want}); it kept: ${kept[*]:-nothing}."; rc=1
        fi
        ;;
      *) crr_error "verify takes EXPECT_KEPT=none or jobrun:<id>, not '${EXPECT_KEPT:-}'."; exit 1 ;;
    esac
    (( rc == 0 )) || exit 1
    ;;

  *)
    crr_error "unknown mode '${MODE:-}'; nothing was changed."
    exit 1
    ;;
esac

crr_finish
