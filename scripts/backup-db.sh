#!/usr/bin/env bash
# scripts/backup-db.sh -- routine SQLite backup producer (host-side).
#
# Copies the live SQLite database with `VACUUM INTO`, checks the copy's
# integrity, gzips it, uploads it to the primary snapshots bucket under
# routine/YYYY/MM/DD/ with bounded retry, and emits four CloudWatch metrics:
# BackupAgeMinutes (the db-backup-stale alarm watches it; threshold 15 minutes,
# treat_missing_data=breaching), BackupConsecutiveFailures (the count of
# consecutive failed runs, published on every run and zero on success; the
# db-backup-failing alarm fires at three, so a persistently failing backup
# surfaces even while older snapshots keep the age metric healthy),
# BackupPromotionFailures (the db-backup-promotion-failing alarm watches it, and
# fires only when every run in an hour failed to promote; see the retention
# generations below), and RestoreTestAgeHours (hours since the weekly restore
# test last passed on this host, published once one has; the
# db-restore-test-stale alarm watches it).
#
# Retention generations. Every run writes routine/, which the bucket lifecycle keeps
# for two days. The first run of each hour is additionally copied to hourly/ and
# the first run of each day to daily/, so the history thins with age: fine grain
# for the last two days, hourly for a month, daily for just over a year. The
# copies are server-side, so a promotion moves no bytes out of S3. Without the
# generations the stream is roughly a hundred gigabytes of near-identical full copies
# at any moment and still falls off a cliff at the routine window, which is the
# wrong shape both ways: nobody needs five-minute precision three weeks back, and
# a corruption found after the window has nothing to restore from at all.
#
# "First of the window" is decided by asking S3 whether that window already
# holds a point, so a missed or failed promotion simply happens on the next run
# instead of losing the generation. A promotion that fails raises
# BackupPromotionFailures but never fails the run: the snapshot itself is
# already safe, and failing here would raise the consecutive-failure alarm for
# something the alarm does not mean. It answers to an alarm of its own instead,
# on every run in an hour failing, which is the state where the generations stop
# advancing and the recovery window collapses to the routine/ window alone.
#
# The copy. `VACUUM INTO` writes a consistent snapshot of the database from one
# read transaction, including every committed change still in the write-ahead
# log, so no checkpoint is needed first and none is run: a checkpoint changes
# nothing about what the copy holds, and a reader holding the database open
# blocks it for the whole busy timeout on every run. `.backup` is not used
# because it copies page by page and starts over whenever another process
# commits, so while members are writing it can run indefinitely without
# finishing. Needs sqlite3 3.27 or newer; the host's version is the pinned one.
#
# Only a continuation of the stored history is uploaded. A host rebuilt from a
# day-old disk snapshot boots with a day-old database and this timer running, and
# its upload would otherwise become the newest snapshot, be promoted, replicate
# into the object-locked bucket, and be what the next restore puts back. Each
# upload records, as object metadata, the id and time of the database's newest
# audit row that the testkit can neither write nor delete (LINEAGE_ROWS below);
# a run uploads only if the database still holds the row recorded on the newest
# stored snapshot. Those audit rows are never removed, so a continuation
# always holds it and a stale or foreign copy never does, however many rows its
# own worker writes after boot. A timestamp comparison would not do: a day-old
# database's daily jobs all fall due at once and stamp fresh audit rows within
# minutes. A database deliberately put back (a restore, a rebuild deploy) carries
# a single-use declared-restore marker beside it, written by the script that put
# it there; it lets one upload through, is consumed by it, and expires after six
# hours so a disk snapshot that caught one in flight cannot revive it. The newest
# stored snapshot is read from the bucket, not from local state, because local
# state is exactly what a disk snapshot brings back stale.
#
# A run killed by a signal, including the final backup the service unit takes on
# stop, counts as a failed run, so a backup that is killed every time raises the
# consecutive-failure metric instead of leaving only a journal line.
#
# Every problem a run meets, the ones it rides out included (a retried upload, a
# metric that was not published, a promotion that failed), is listed in one
# closing report at the end of the run on stderr, which the journal keeps, with
# the tool's own message; the exit status says whether any of them failed the
# run (scripts/lib/closing-report.sh, shipped beside this script).
#
# Cross-region DR copies ride the bucket's S3 replication: the five-minute stream
# goes to its own unlocked bucket under Replication Time Control, and the promoted
# hourly and daily generations to the locked one. The pre-cutover snapshot script
# uploads its own artifact to a distinct DR path so routine retention never ages it out.
#
# Invoked by ops/systemd/footbag-backup.timer every 5 minutes. Requires the
# sqlite3 CLI on the host (apt-get install -y sqlite3) and the aws CLI with
# the assumed-role AWS_PROFILE chain configured in /root/.aws.
#
# Env (from /srv/footbag/env via the systemd unit):
#   FOOTBAG_DB_DIR    host dir holding footbag.db   (default /srv/footbag/db)
#   BACKUP_S3_BUCKET  primary snapshots bucket name (required; production
#                     "<prefix>-db-snapshots", staging "<prefix>-snapshots")
#   AWS_PROFILE       assumed-role source profile   (required by the aws CLI)
#   AWS_REGION        bucket + metric region
#   FOOTBAG_ENV       CloudWatch namespace suffix (Footbag/${FOOTBAG_ENV})
#   FOOTBAG_CUTOVER_COMPLETE  1 once the cutover is complete: a newest stored
#                     snapshot with no lineage record is then refused, not
#                     warned about and uploaded over

# No `-e`: operational failures are handled explicitly so a failed run can bump
# the consecutive-failure counter and raise its metric before exiting non-zero.
set -uo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

DB_DIR="${FOOTBAG_DB_DIR:-/srv/footbag/db}"
DB_FILE="${DB_DIR}/footbag.db"
# Health timestamp: epoch of the last SUCCESSFUL backup (drives BackupAgeMinutes).
STATE_FILE="${FOOTBAG_BACKUP_STATE:-${DB_DIR}/.last-backup-epoch}"
# Consecutive-failure counter, reset to 0 on every success.
FAIL_FILE="${FOOTBAG_BACKUP_FAIL_STATE:-${DB_DIR}/.backup-consecutive-failures}"
# How long the copy waits if its read lock is momentarily busy (a writer
# recovering the log, the application's own checkpoint at shutdown) before it
# counts as a failed run. Matches the application's 30-second transaction cap.
COPY_BUSY_TIMEOUT_MS="${FOOTBAG_BACKUP_BUSY_TIMEOUT_MS:-30000}"
UPLOAD_MAX_ATTEMPTS=3
# Written by a restore or a rebuild deploy that put this database in place on
# purpose; lets one upload through without the lineage check.
DECLARED_RESTORE="${DB_DIR}/.declared-restore"
# The generations searched for the newest stored snapshot, newest-grained first.
LINEAGE_PREFIXES=(routine/ hourly/ daily/)

# A precondition the host does not meet: refused before anything is copied, and
# not counted as a failed backup run.
fail() { cr_die "$*"; }

# Every AWS call is bounded, so a hung connection fails this run, which counts
# it and leaves the timer free for the next one, instead of holding the backup
# until the service manager's own start limit kills it. A call that runs out
# exits 124 and is handled like any other failed call.
BACKUP_AWS_TIMEOUT_SECS="${BACKUP_AWS_TIMEOUT_SECS:-60}"
#
# AWS_ERR_TO names a file for the call's stderr. It is applied to the CLI
# process inside, never as a redirect on a call of this function: a redirect on
# a shell function moves this script's own stderr for as long as the call runs,
# so a stop signalled mid-upload would write the closing report into that file.
aws() {
  local real
  real="$(type -P aws)" || return 127
  # --foreground keeps the call in this script's process group, so a stop
  # signalled to the run (the service manager's, an operator's) reaches it too.
  if [[ -n "${AWS_ERR_TO:-}" ]]; then
    timeout --foreground --kill-after=10 "${BACKUP_AWS_TIMEOUT_SECS}" "$real" "$@" 2>"${AWS_ERR_TO}"
  else
    timeout --foreground --kill-after=10 "${BACKUP_AWS_TIMEOUT_SECS}" "$real" "$@"
  fi
}

put_metric() {
  # Best-effort: a metric-publish failure must not mask the backup outcome. It
  # is still reported with the CLI's own reason, because an alarm fed by a
  # metric that silently stopped arriving reads as healthy or as missing data,
  # and the journal is the only place that says why.
  local err
  if ! err="$(aws cloudwatch put-metric-data \
    --namespace "Footbag/${FOOTBAG_ENV}" \
    --metric-name "$1" --value "$2" --unit None 2>&1 >/dev/null)"; then
    cr_warn "metric $1 was not published: $(tail -n 1 <<<"${err:-no output from the aws CLI}")"
  fi
}

# Adds this run to the consecutive-failure counter and publishes it, leaving the
# new count in FAILURE_COUNT. Never exits, so the cleanup that counts a run a
# signal ended can call it too.
FAILURE_COUNT=0
count_failure() {
  local count=1 prev
  if [[ -f "${FAIL_FILE}" ]]; then
    # An unreadable counter is reported rather than read as zero in silence.
    if prev="$(cat -- "${FAIL_FILE}" 2>&1)"; then
      [[ "${prev}" =~ ^[0-9]+$ ]] && count=$(( prev + 1 ))
    else
      cr_warn "consecutive-failure counter ${FAIL_FILE} could not be read, so this failure counts as the first: ${prev##*$'\n'}"
    fi
  fi
  # A counter that cannot be written still leaves the failure metric to publish,
  # so the write is reported with the shell's reason rather than ending the run.
  local write_err
  if ! write_err="$( { echo "${count}" > "${FAIL_FILE}"; } 2>&1 )"; then
    cr_warn "consecutive-failure counter ${FAIL_FILE} was not written: $(tail -n 1 <<<"${write_err:-no message from the shell}")"
  fi
  put_metric BackupConsecutiveFailures "${count}"
  FAILURE_COUNT="${count}"
}

# Ends the run as a failed backup. cr_finish ends it through the report, whose
# exit status is 1 for the error just recorded.
record_failure() {
  count_failure
  cr_error "backup failed (${FAILURE_COUNT} consecutive): $1"
  cr_finish
}

# A signal ends the run through the library's exit handling, which runs this
# with the signals ignored, so a second signal cannot cut it short. A run a
# signal ended, the final backup the service unit takes on stop included,
# counts as a failed run.
count_signalled_run() {
  # A signal can land inside a call that named an error file for the CLI, and
  # that file's directory is removed by the time this runs, so the metric call
  # here must not inherit it.
  local signal AWS_ERR_TO=''
  case "$(cr_exit_status)" in
    129) signal=SIGHUP ;;
    130) signal=SIGINT ;;
    143) signal=SIGTERM ;;
    *) return 0 ;;
  esac
  count_failure
  cr_error "backup failed (${FAILURE_COUNT} consecutive): killed by ${signal}"
}
cr_cleanup count_signalled_run

command -v sqlite3 >/dev/null || fail "sqlite3 CLI not installed (apt-get install -y sqlite3)"
command -v aws >/dev/null     || fail "aws CLI not installed"
[[ -f "${DB_FILE}" ]]         || fail "DB file not found: ${DB_FILE}"
[[ -n "${BACKUP_S3_BUCKET:-}" ]] || fail "BACKUP_S3_BUCKET is not set in /srv/footbag/env"
[[ -n "${FOOTBAG_ENV:-}" ]]      || fail "FOOTBAG_ENV is not set"

# A restore that has put a snapshot in place but not yet re-applied the
# erasures it records leaves this marker beside the database. Backing that
# database up would copy personal data a member asked to have erased into the
# snapshot stream, whose promoted generations replicate to an object-locked
# bucket nobody can delete from, and would make it the newest restore point.
# Refused as a failed run, so the consecutive-failure metric rises and the
# pause is visible rather than silent; nothing is uploaded.
[[ -e "${DB_DIR}/.erasure-replay-pending" ]] \
  && record_failure "a restore's erasure replay has not completed (${DB_DIR}/.erasure-replay-pending); refusing to back up. Finish it with scripts/restore-db.sh --target ${FOOTBAG_ENV} --resume-erasure-replay"

WORK_DIR="$(mktemp -d /tmp/footbag-backup.XXXXXX 2>&1)" \
  || record_failure "no working directory could be made for the snapshot: ${WORK_DIR##*$'\n'}"
cr_cleanup rm -rf -- "${WORK_DIR}"

TS=$(date -u +%Y%m%dT%H%M%SZ)
# Derived from TS rather than read from a second clock call, so the key and the
# day prefix cannot disagree. Two calls straddling UTC midnight would file a
# 23:59 snapshot under the next day and promote it as that day's point, after
# which the real first run of the day finds the prefix occupied and skips.
DAY_PREFIX="${TS:0:4}/${TS:4:2}/${TS:6:2}"
SNAP="${WORK_DIR}/footbag-${TS}.db"

# The copy is at most the database and its write-ahead log together, so the
# working directory must hold that much before the copy starts. A copy that
# runs out of space part way fails with a message about the disk, not about
# the backup, and fills the disk the service writes to as it goes.
db_parts=("${DB_FILE}")
[[ -f "${DB_FILE}-wal" ]] && db_parts+=("${DB_FILE}-wal")
db_bytes="$(du -cb "${db_parts[@]}" | tail -n 1 | cut -f1)" || db_bytes=""
free_bytes="$(df -PB1 "${WORK_DIR}" 2>/dev/null | tail -n 1 | tr -s ' ' | cut -d' ' -f4)" || free_bytes=""
[[ "${db_bytes}" =~ ^[0-9]+$ && "${free_bytes}" =~ ^[0-9]+$ ]] \
  || record_failure "could not measure the database (${db_bytes:-unread}) or the free space in ${WORK_DIR} (${free_bytes:-unread}), so the copy was not started"
(( free_bytes > db_bytes )) \
  || record_failure "not enough free space for the copy: the database and its log are ${db_bytes} bytes, ${WORK_DIR} has ${free_bytes} free; nothing was copied"

# 1. Consistent point-in-time copy from one read transaction, write-ahead log
#    included. The busy_timeout pragma prints its value, hence the redirect.
copy_err="$(sqlite3 "${DB_FILE}" "PRAGMA busy_timeout=${COPY_BUSY_TIMEOUT_MS}; VACUUM INTO '${SNAP}';" 2>&1 >/dev/null)" \
  || record_failure "snapshot (VACUUM INTO) failed: ${copy_err##*$'\n'}"

integrity="$(sqlite3 "${SNAP}" "PRAGMA integrity_check;" 2>&1)" \
  || record_failure "snapshot integrity check could not run: ${integrity##*$'\n'}"
[[ "${integrity}" == "ok" ]] || record_failure "snapshot integrity check failed: ${integrity}"

# 2. Lineage: upload only a continuation of the stored history, or a database
#    a restore or rebuild declared it put in place on purpose.
AWS_ERR="${WORK_DIR}/aws.err"
TS_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$'
ID_RE='^[A-Za-z0-9_]+$'
last_aws_error() {
  if [[ -s "${AWS_ERR}" ]]; then
    tail -n 1 -- "${AWS_ERR}"
  else
    printf 'no message from the aws CLI'
  fi
}

# The audit rows that can serve as the lineage record: every row except those
# the testkit writes or the persona rebuild deletes. On staging a code-only
# deploy rebuilds the personas, and the rebuild deletes the persona switch and
# finance-journey rows it wrote, the rows the persona seed wrote under its
# dev-shortcuts/personas marker, and every row a persona member (an id starting
# member_persona_) was the actor of. A record naming such a row would be deleted
# under the next backup, which would then refuse a database that does continue
# the history. The rule excludes every testkit.* action type rather than only
# the ones the rebuild deletes today, so a testkit row added later cannot become
# the record either; excluding a row the rebuild keeps only makes the record an
# older row, which the check still finds.
# Production never holds these rows, so there the record is the newest row, as
# it would be without the rule. The same rule picks the row recorded on the
# upload and the row a refusal names as this database's own newest, so the two
# always agree.
LINEAGE_ROWS="action_type NOT GLOB 'testkit.*' AND created_by <> 'dev-shortcuts/personas' AND (actor_member_id IS NULL OR actor_member_id NOT LIKE 'member_persona_%')"

if ! local_wm="$(sqlite3 "${SNAP}" \
       "SELECT id || char(9) || occurred_at FROM audit_entries WHERE ${LINEAGE_ROWS} ORDER BY occurred_at DESC, id DESC LIMIT 1;" 2>&1)"; then
  record_failure "could not read the newest audit row from the snapshot: ${local_wm##*$'\n'}"
fi
LOCAL_ID=none
LOCAL_AT=none
[[ -n "${local_wm}" ]] && IFS=$'\t' read -r LOCAL_ID LOCAL_AT <<<"${local_wm}"
[[ "${LOCAL_ID}" == none || ( "${LOCAL_ID}" =~ ${ID_RE} && "${LOCAL_AT}" =~ ${TS_RE} ) ]] \
  || record_failure "the snapshot's newest audit row has an unexpected shape (id '${LOCAL_ID}', time '${LOCAL_AT}')"

# The second lineage record: the newest scheduled job run. The audit row above
# moves only when somebody acts, so a database rolled back across a quiet
# stretch still holds the stored row; the worker records a job run every few
# minutes whatever members do, so the newest run on the stored snapshot is one
# such a database lacks. Like the audit row it is checked by being held, not by
# its time: a rolled-back host's worker starts a fresh run as soon as it boots.
# The retention prune removes only runs weeks old, never the newest. Runs the
# staging test kit seeds or deletes are left out. Read from the snapshot copy,
# so the backup still only reads the live database.
JOB_LINEAGE_ROWS="json_extract(details_json, '\$.seededBy') IS NULL AND job_name NOT IN ('SYS_Reconcile_Payments_Nightly', 'SYS_Reconciliation_Digest')"
if ! local_jobs="$(sqlite3 "${SNAP}" \
       "SELECT id FROM system_job_runs WHERE ${JOB_LINEAGE_ROWS} ORDER BY started_at DESC, id DESC LIMIT 1;" 2>&1)"; then
  record_failure "could not read the newest job run from the snapshot: ${local_jobs##*$'\n'}"
fi
LOCAL_JOBS_ID="${local_jobs:-none}"
[[ "${LOCAL_JOBS_ID}" == none || "${LOCAL_JOBS_ID}" =~ ${ID_RE} ]] \
  || record_failure "the snapshot's newest job run has an unexpected id '${LOCAL_JOBS_ID}'"

# The third record: how many members, payments and audit rows the snapshot
# holds, stored with the upload and compared with the newest stored snapshot's.
# The lineage check proves the newest rows survived; this catches the rows
# behind them going, a mass delete the newest row outlived. Audit rows are
# counted by the lineage rule above, since staging's persona rebuild deletes
# the rows the test kit wrote on every code-only deploy. Payments are counted
# twice: all of them, and those of members other than the synthetic personas,
# whose payments the same rebuild deletes. The second is the one compared,
# whenever the stored snapshot carries it. Members are counted twice too: every
# row, and the onboarded members. The second is the one compared, whenever the
# stored snapshot carries it, because the daily cleanup deletes unfinished
# registrations by design, and while the table is small one day's cleanup can
# remove more than a tenth of all rows without any member being lost.
if ! local_counts="$(sqlite3 "${SNAP}" \
       "SELECT (SELECT count(*) FROM members) || char(9) || (SELECT count(*) FROM payments) || char(9) || (SELECT count(*) FROM audit_entries WHERE ${LINEAGE_ROWS}) || char(9) || (SELECT count(*) FROM payments WHERE member_id IS NULL OR member_id NOT LIKE 'member_persona_%') || char(9) || (SELECT count(*) FROM members_onboarded);" 2>&1)"; then
  record_failure "could not count the snapshot's members, payments and audit rows: ${local_counts##*$'\n'}"
fi
IFS=$'\t' read -r LOCAL_MEMBERS LOCAL_PAYMENTS LOCAL_AUDITS LOCAL_LINEAGE_PAYMENTS LOCAL_ONBOARDED <<<"${local_counts}"
[[ "${LOCAL_MEMBERS}" =~ ^[0-9]+$ && "${LOCAL_PAYMENTS}" =~ ^[0-9]+$ && "${LOCAL_AUDITS}" =~ ^[0-9]+$ && "${LOCAL_LINEAGE_PAYMENTS}" =~ ^[0-9]+$ && "${LOCAL_ONBOARDED}" =~ ^[0-9]+$ ]] \
  || record_failure "the snapshot's row counts have an unexpected shape ('${local_counts}')"

LINEAGE_SINCE=none
declared=0
if [[ -e "${DECLARED_RESTORE}" ]]; then
  m_since="$(sed -n 's/^since=//p' "${DECLARED_RESTORE}" | head -n 1)"
  m_by="$(sed -n 's/^by=//p' "${DECLARED_RESTORE}" | head -n 1)"
  m_expires="$(sed -n 's/^expires=//p' "${DECLARED_RESTORE}" | head -n 1)"
  # Only a marker this run's own account owns, and nobody else can write, is a
  # declaration: the database directory belongs to the app account, which could
  # otherwise write one and have a database that does not continue the history
  # uploaded as a new lineage.
  m_owner="$(stat -c '%u' "${DECLARED_RESTORE}" 2>/dev/null || echo unknown)"
  m_mode="$(stat -c '%a' "${DECLARED_RESTORE}" 2>/dev/null || echo 777)"
  m_trusted=0
  [[ "${m_owner}" == "$(id -u)" ]] && (( (8#${m_mode} & 8#022) == 0 )) && m_trusted=1
  if (( m_trusted )) && [[ "${m_since}" =~ ${TS_RE} && "${m_expires}" =~ ^[0-9]+$ ]] \
     && (( $(date -u +%s) < m_expires )); then
    declared=1
    LINEAGE_SINCE="${m_since}"
    echo "backup-db: declared restore by ${m_by:-an unnamed script} at ${m_since}; this upload starts a new lineage"
  else
    # Ignored rather than refused: whether this database may be uploaded is then
    # the lineage check's to decide, exactly as if the marker were absent.
    cr_warn "ignoring the declared-restore marker ${DECLARED_RESTORE} (by '${m_by}', since '${m_since}', expires '${m_expires}', owner uid ${m_owner}, mode ${m_mode}): it is expired, malformed, or not this account's alone. The lineage check decides this run."
    rm_err="$( { rm -f "${DECLARED_RESTORE}"; } 2>&1 )" \
      || cr_warn "the ignored marker ${DECLARED_RESTORE} was not removed: ${rm_err##*$'\n'}"
  fi
fi

if (( declared == 0 )); then
  newest=""
  # The newest stored snapshot is the last key in name order. Each key carries
  # the UTC timestamp of the run that wrote it, the same timestamp every key, day
  # folder and promotion window in this script is built from, and
  # scripts/restore-db.sh picks the newest snapshot by key the same way, so the
  # backup checks against the snapshot a restore would put back. S3's upload
  # time is not used: a copy into the hourly and daily generations, or a
  # replication, rewrites it. A host whose clock is wrong is a failure of its
  # own, which no choice of order here could correct.
  for prefix in "${LINEAGE_PREFIXES[@]}"; do
    listing="$(aws s3api list-objects-v2 --bucket "${BACKUP_S3_BUCKET}" --prefix "${prefix}" \
                 --query 'Contents[].Key' --output text 2>"${AWS_ERR}")" \
      || record_failure "could not list ${prefix} in s3://${BACKUP_S3_BUCKET}, so cannot tell whether this database continues the stored history; nothing was uploaded: $(last_aws_error)"
    newest="$(tr '\t' '\n' <<<"${listing}" | { grep -E '\.db\.gz$' || [[ $? == 1 ]]; } | sort | tail -n 1)"
    [[ -n "${newest}" ]] && break
  done

  if [[ -z "${newest}" ]]; then
    echo "backup-db: no stored snapshot yet; this upload starts the history"
  else
    meta="$(aws s3api head-object --bucket "${BACKUP_S3_BUCKET}" --key "${newest}" \
              --query '[Metadata."audit-newest-id", Metadata."audit-newest-at", Metadata."lineage-since", Metadata."jobs-newest-id", Metadata."members-count", Metadata."payments-count", Metadata."audit-count", Metadata."payments-lineage-count", Metadata."members-onboarded-count"]' \
              --output text 2>"${AWS_ERR}")" \
      || record_failure "could not read the lineage record of s3://${BACKUP_S3_BUCKET}/${newest}; nothing was uploaded: $(last_aws_error)"
    IFS=$'\t' read -r S_ID S_AT S_SINCE S_JOBS_ID S_MEMBERS S_PAYMENTS S_AUDITS S_LINEAGE_PAYMENTS S_ONBOARDED <<<"${meta}"
    if [[ "${S_ID:-None}" == None && "${FOOTBAG_CUTOVER_COMPLETE:-}" == 1 ]]; then
      # Once the cutover is complete every snapshot this script uploaded carries
      # the record, so one without it was written by something else.
      record_failure "the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest} carries no lineage record, and since the cutover every backup carries one, so it was not written by this backup; nothing was uploaded. Find out what wrote it before backups resume."
    elif [[ "${S_ID:-None}" == None ]]; then
      cr_warn "the newest stored snapshot ${newest} carries no lineage record, so this run cannot check that the database continues it; uploading, and every later run is checked against this one."
    else
      [[ "${S_SINCE:-None}" == None ]] && S_SINCE=none
      [[ ( "${S_ID}" == none || "${S_ID}" =~ ${ID_RE} ) && ( "${S_SINCE}" == none || "${S_SINCE}" =~ ${TS_RE} ) ]] \
        || record_failure "the lineage record of s3://${BACKUP_S3_BUCKET}/${newest} has an unexpected shape (id '${S_ID}', lineage since '${S_SINCE}'); nothing was uploaded"
      if [[ "${S_ID}" != none ]]; then
        held="$(sqlite3 "${SNAP}" "SELECT count(*) FROM audit_entries WHERE id = '${S_ID}';" 2>&1)" \
          || record_failure "could not look up audit row ${S_ID} in the snapshot: ${held##*$'\n'}"
        [[ "${held}" == "1" ]] \
          || record_failure "this database does not continue the stored history, so it was not uploaded: the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest} records audit row ${S_ID} (${S_AT}), which this database does not hold; its own newest audit row is ${LOCAL_ID} (${LOCAL_AT}). A host rebuilt from a disk snapshot holds an old database: put the newest backup back with scripts/restore-db.sh --target ${FOOTBAG_ENV} (adding --live-recovery once production is live), which keeps this database under quarantine/, declares the restore and lets backups resume."
      fi
      # A snapshot uploaded before this mark existed carries none, and is
      # checked by its audit row alone.
      [[ "${S_JOBS_ID:-None}" == None ]] && S_JOBS_ID=none
      [[ "${S_JOBS_ID}" == none || "${S_JOBS_ID}" =~ ${ID_RE} ]] \
        || record_failure "the lineage record of s3://${BACKUP_S3_BUCKET}/${newest} has an unexpected job-run id '${S_JOBS_ID}'; nothing was uploaded"
      if [[ "${S_JOBS_ID}" != none ]]; then
        held_job="$(sqlite3 "${SNAP}" "SELECT count(*) FROM system_job_runs WHERE id = '${S_JOBS_ID}';" 2>&1)" \
          || record_failure "could not look up job run ${S_JOBS_ID} in the snapshot: ${held_job##*$'\n'}"
        [[ "${held_job}" == "1" ]] \
          || record_failure "this database does not continue the stored history, so it was not uploaded: the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest} records job run ${S_JOBS_ID}, which this database does not hold, though it holds that snapshot's audit row: it was rolled back across a stretch in which no member acted. A host rebuilt from a disk snapshot holds an old database: put the newest backup back with scripts/restore-db.sh --target ${FOOTBAG_ENV} (adding --live-recovery once production is live), which keeps this database under quarantine/, declares the restore and lets backups resume."
      fi
      LINEAGE_SINCE="${S_SINCE}"
      # Payments are never deleted, so their count never falls. Members leave
      # by erasure and audit rows by the retention purge, a few at a time, so
      # either falling by more than a tenth between two backups minutes apart
      # is a mass delete, not a member leaving. A snapshot uploaded before the
      # counts were recorded carries none and is not compared.
      # Compared without the personas' payments when the stored snapshot
      # recorded that count; a snapshot from before it was recorded is
      # compared on all payments, except on staging, whose persona rebuild
      # deletes the personas' payments and would otherwise refuse every backup
      # against that snapshot until a declared restore. There the first upload
      # carrying the count goes through uncompared on payments, and every one
      # after it is compared on the count.
      if [[ "${S_LINEAGE_PAYMENTS:-None}" =~ ^[0-9]+$ ]]; then
        if (( LOCAL_LINEAGE_PAYMENTS < S_LINEAGE_PAYMENTS )); then
          record_failure "this database holds ${LOCAL_LINEAGE_PAYMENTS} payments of members other than the test personas, fewer than the ${S_LINEAGE_PAYMENTS} in the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest}, and payments are never deleted; nothing was uploaded. Find out what removed them; if a restore put this database here on purpose, it declares itself and backups resume."
        fi
      elif [[ "${FOOTBAG_ENV:-}" == "staging" ]]; then
        echo "backup-db: the newest stored snapshot records no count of payments without the test personas', so payments are not compared on this upload"
      elif [[ "${S_PAYMENTS:-None}" =~ ^[0-9]+$ ]] && (( LOCAL_PAYMENTS < S_PAYMENTS )); then
        record_failure "this database holds ${LOCAL_PAYMENTS} payments, fewer than the ${S_PAYMENTS} in the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest}, and payments are never deleted; nothing was uploaded. Find out what removed them; if a restore put this database here on purpose, it declares itself and backups resume."
      fi
      # Compared on onboarded members when the stored snapshot recorded that
      # count; a snapshot from before it was recorded is compared on every row.
      if [[ "${S_ONBOARDED:-None}" =~ ^[0-9]+$ ]]; then
        if (( LOCAL_ONBOARDED * 10 < S_ONBOARDED * 9 )); then
          record_failure "this database holds ${LOCAL_ONBOARDED} onboarded members, more than a tenth fewer than the ${S_ONBOARDED} in the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest}; nothing was uploaded. Find out what removed them; if a restore put this database here on purpose, it declares itself and backups resume."
        fi
      elif [[ "${S_MEMBERS:-None}" =~ ^[0-9]+$ ]] && (( LOCAL_MEMBERS * 10 < S_MEMBERS * 9 )); then
        record_failure "this database holds ${LOCAL_MEMBERS} members, more than a tenth fewer than the ${S_MEMBERS} in the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest}; nothing was uploaded. Find out what removed them; if a restore put this database here on purpose, it declares itself and backups resume."
      fi
      if [[ "${S_AUDITS:-None}" =~ ^[0-9]+$ ]] && (( LOCAL_AUDITS * 10 < S_AUDITS * 9 )); then
        record_failure "this database holds ${LOCAL_AUDITS} audit rows, more than a tenth fewer than the ${S_AUDITS} in the newest stored snapshot s3://${BACKUP_S3_BUCKET}/${newest}; nothing was uploaded. Find out what removed them; if a restore put this database here on purpose, it declares itself and backups resume."
      fi
    fi
  fi
fi
META_JSON="$(printf '{"audit-newest-id":"%s","audit-newest-at":"%s","lineage-since":"%s","jobs-newest-id":"%s","members-count":"%s","payments-count":"%s","audit-count":"%s","payments-lineage-count":"%s","members-onboarded-count":"%s"}' \
  "${LOCAL_ID}" "${LOCAL_AT}" "${LINEAGE_SINCE}" "${LOCAL_JOBS_ID}" "${LOCAL_MEMBERS}" "${LOCAL_PAYMENTS}" "${LOCAL_AUDITS}" "${LOCAL_LINEAGE_PAYMENTS}" "${LOCAL_ONBOARDED}")"

gz_err="$(gzip -9 "${SNAP}" 2>&1)" || record_failure "gzip failed: ${gz_err##*$'\n'}"
gz_err="$(gzip -t "${SNAP}.gz" 2>&1)" \
  || record_failure "the compressed snapshot does not test intact, so it was not uploaded: ${gz_err##*$'\n'}"
LOCAL_SIZE="$(stat -c '%s' "${SNAP}.gz" 2>&1)" \
  || record_failure "could not read the compressed snapshot's size: ${LOCAL_SIZE##*$'\n'}"
KEY="routine/${DAY_PREFIX}/footbag-${TS}.db.gz"

# 3. Upload with bounded retry and exponential backoff (1s, 2s between tries),
#    each wait keeping its first half and randomising its second (equal jitter)
#    so a retry never lines up with another caller that failed at the same time.
#    An attempt counts only once the stored object reads back at the local
#    file's size: a copy that exits 0 and stores nothing, or stores a short
#    object, would otherwise reset the failure alarm with no usable backup.
#    An attempt the retry rides out is still reported, with the CLI's reason.
uploaded=0
for attempt in $(seq 1 "${UPLOAD_MAX_ATTEMPTS}"); do
  if AWS_ERR_TO="${AWS_ERR}" aws s3 cp --only-show-errors --metadata "${META_JSON}" "${SNAP}.gz" "s3://${BACKUP_S3_BUCKET}/${KEY}"; then
    if ! stored_size="$(aws s3api head-object --bucket "${BACKUP_S3_BUCKET}" --key "${KEY}" \
           --query ContentLength --output text 2>"${AWS_ERR}")"; then
      stored_size=""
    fi
    if [[ "${stored_size}" == "${LOCAL_SIZE}" ]]; then
      uploaded=1
      break
    fi
    if [[ -n "${stored_size}" ]]; then
      cr_warn "upload attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS} reported success, but s3://${BACKUP_S3_BUCKET}/${KEY} reads back as ${stored_size}, not ${LOCAL_SIZE} bytes"
    else
      cr_warn "upload attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS} reported success, but s3://${BACKUP_S3_BUCKET}/${KEY} reads back as absent, not ${LOCAL_SIZE} bytes: $(last_aws_error)"
    fi
  else
    cr_warn "upload attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS} failed: $(last_aws_error)"
  fi
  if (( attempt < UPLOAD_MAX_ATTEMPTS )); then
    step_ms=$(( 1000 * 2 ** (attempt - 1) ))
    wait_ms=$(( step_ms / 2 + RANDOM % (step_ms / 2 + 1) ))
    sleep "$(( wait_ms / 1000 )).$(printf '%03d' $(( wait_ms % 1000 )))"
  fi
done
[[ "${uploaded}" -eq 1 ]] || record_failure "S3 upload failed after ${UPLOAD_MAX_ATTEMPTS} attempts"

# The declared restore is spent: the upload just made is now the newest stored
# snapshot, and every later run is checked against it.
if (( declared == 1 )); then
  rm_err="$( { rm -f "${DECLARED_RESTORE}"; } 2>&1 )" \
    || cr_warn "the declared-restore marker ${DECLARED_RESTORE} was used but not removed, so the next run may skip the lineage check too: ${rm_err##*$'\n'}"
fi

# 4. Success: clear the failure counter and refresh the health timestamp.
# A counter left standing makes the next single failure count on top of it and
# raise the failing-backup alarm early, so a failed reset is reported with the
# shell's reason. It does not fail the run: the snapshot is already uploaded.
if ! reset_err="$( { echo "0" > "${FAIL_FILE}"; } 2>&1 )"; then
  cr_warn "consecutive-failure counter ${FAIL_FILE} was not reset: $(tail -n 1 <<<"${reset_err:-no message from the shell}")"
fi
put_metric BackupConsecutiveFailures 0

NOW_EPOCH=$(date -u +%s)
AGE_MINUTES=0
if [[ -f "${STATE_FILE}" ]]; then
  if ! PREV_EPOCH="$(cat -- "${STATE_FILE}" 2>&1)"; then
    cr_warn "health timestamp ${STATE_FILE} could not be read, so the backup age is published as 0: ${PREV_EPOCH##*$'\n'}"
    PREV_EPOCH="${NOW_EPOCH}"
  fi
  if [[ "${PREV_EPOCH}" =~ ^[0-9]+$ ]]; then
    AGE_MINUTES=$(( (NOW_EPOCH - PREV_EPOCH) / 60 ))
    (( AGE_MINUTES < 0 )) && AGE_MINUTES=0
  fi
fi
# The snapshot is already uploaded, so a timestamp that cannot be written is
# reported with the shell's reason and the age metric still goes out.
if ! state_err="$( { echo "${NOW_EPOCH}" > "${STATE_FILE}"; } 2>&1 )"; then
  cr_warn "health timestamp ${STATE_FILE} was not written: $(tail -n 1 <<<"${state_err:-no message from the shell}")"
fi
put_metric BackupAgeMinutes "${AGE_MINUTES}"

# The weekly restore test's age, from the health file it writes on a pass
# (scripts/restore-test.sh), published here so the restore-test alarm hears
# every five minutes rather than once a week. No file means no test has passed
# on this host, and nothing is published: the alarm reads that silence as
# breaching once it is armed.
RESTORE_TEST_STATE="${FOOTBAG_RESTORE_TEST_STATE:-${DB_DIR}/.last-restore-test-epoch}"
if [[ -f "${RESTORE_TEST_STATE}" ]]; then
  rt_epoch="$(cat -- "${RESTORE_TEST_STATE}" 2>&1)" || rt_epoch=""
  if [[ "${rt_epoch}" =~ ^[0-9]+$ ]]; then
    rt_hours=$(( (NOW_EPOCH - rt_epoch) / 3600 ))
    (( rt_hours < 0 )) && rt_hours=0
    put_metric RestoreTestAgeHours "${rt_hours}"
  else
    cr_warn "restore-test health file ${RESTORE_TEST_STATE} does not hold a time (${rt_epoch:0:60}), so RestoreTestAgeHours was not published"
  fi
fi

# 5. Retention generations. Copy this snapshot into hourly/ and daily/ when it is the
#    first of its window. The probe asks S3 rather than keeping local state, so
#    a host rebuild, a clock step, or a skipped run cannot leave a window
#    permanently unfilled: the next run in that window promotes instead.
promotion_failed=0

maybe_promote() {
  local probe_prefix="$1" dest_key="$2" generation="$3" found copied
  if ! found="$(aws s3api list-objects-v2 --bucket "${BACKUP_S3_BUCKET}" \
            --prefix "${probe_prefix}" --max-keys 1 \
            --query 'length(Contents || `[]`)' --output text 2>"${AWS_ERR}")" \
     || [[ ! "${found}" =~ ^[0-9]+$ ]]; then
    cr_warn "${generation} retention probe failed; run left unpromoted: $(last_aws_error)"
    promotion_failed=1
    return
  fi
  # A point already exists for this window; nothing to do.
  [[ "${found}" != "0" ]] && return
  # Server-side copy: the object never leaves S3, so this costs one request.
  #
  # `aws s3api copy-object` rather than the friendlier `aws s3 cp`. Above the
  # CLI's multipart threshold, which a snapshot of this size crosses, `cp`
  # reassembles the object part by part and copies its tags across itself, so it
  # calls s3:GetObjectTagging and s3:PutObjectTagging, neither of which this
  # role grants: it is scoped to reading and writing snapshot objects and
  # nothing else. Below that threshold the same command needs neither, so the
  # failure would arrive the day the database grew rather than the day the code
  # changed. CopyObject carries tags server-side without the caller touching
  # them, so it does the same job inside the permissions the backup already
  # holds, at any size, instead of widening the role to suit a wrapper.
  # The output goes to /dev/null inside a substitution, never as a redirect on
  # the function's call (see aws above).
  if copied="$(AWS_ERR_TO="${AWS_ERR}" aws s3api copy-object --bucket "${BACKUP_S3_BUCKET}" \
       --copy-source "${BACKUP_S3_BUCKET}/${KEY}" \
       --key "${dest_key}" --output text)"; then
    echo "backup-db: promoted to ${dest_key}"
  else
    cr_warn "${generation} promotion failed for ${dest_key}: $(last_aws_error)"
    promotion_failed=1
  fi
}

# TS is YYYYMMDDTHHMMSSZ, so the first 11 characters pin the hour window.
maybe_promote "hourly/${DAY_PREFIX}/footbag-${TS:0:11}" \
              "hourly/${DAY_PREFIX}/footbag-${TS}.db.gz" hourly
maybe_promote "daily/${DAY_PREFIX}/" \
              "daily/${DAY_PREFIX}/footbag-${TS}.db.gz" daily

put_metric BackupPromotionFailures "${promotion_failed}"

echo "backup-db: uploaded s3://${BACKUP_S3_BUCKET}/${KEY} (age since previous: ${AGE_MINUTES}m)"
cr_proved "the snapshot s3://${BACKUP_S3_BUCKET}/${KEY} is stored at its full size"
cr_finish
