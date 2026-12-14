#!/usr/bin/env bash
# scripts/restore-test.sh -- the weekly restore test (host-side).
#
# A backup is only proved by restoring it. This takes the newest copy in the
# cross-region routine DR bucket (the copy a regional loss would restore from),
# downloads it into a private scratch directory, decompresses it, and checks
# that it opens as a whole database: integrity check clean, foreign keys
# clean, and its newest audit row no more than a day behind the live
# database's. It never touches the live database or the stack, and it deletes
# its scratch copy however it ends.
#
# On success it records the time in a health file beside the database; the
# five-minute backup publishes the age of that file as RestoreTestAgeHours, and
# the db-restore-test-stale alarm breaches when no test has passed for eight
# days, so a test that keeps failing, or a timer that stopped, both page.
#
# Invoked by ops/systemd/footbag-restore-test.timer once a week. Requires the
# sqlite3 CLI and the aws CLI with the assumed-role AWS_PROFILE chain, as the
# backup does.
#
# Env (from /srv/footbag/env via the systemd unit):
#   FOOTBAG_DB_DIR    host dir holding footbag.db (default /srv/footbag/db)
#   BACKUP_S3_BUCKET  primary snapshots bucket; the routine DR bucket is
#                     "<it>-routine-dr" in us-west-2
#   AWS_PROFILE       assumed-role source profile
#
# Test seams: FOOTBAG_RESTORE_TEST_STATE replaces the health file's path;
# FOOTBAG_RESTORE_TEST_DR_REGION replaces us-west-2.

set -uo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

DB_DIR="${FOOTBAG_DB_DIR:-/srv/footbag/db}"
DB_FILE="${DB_DIR}/footbag.db"
STATE_FILE="${FOOTBAG_RESTORE_TEST_STATE:-${DB_DIR}/.last-restore-test-epoch}"
DR_REGION="${FOOTBAG_RESTORE_TEST_DR_REGION:-us-west-2}"
# How far the restored copy's newest audit row may trail the live one's. The
# routine DR stream replicates within minutes, so a day behind means the copy
# a regional loss would restore is not the recent past.
MAX_LAG_SECONDS=86400
# The rows the backup's lineage test counts: real activity, never test fixtures.
LINEAGE_ROWS="action_type NOT GLOB 'testkit.*' AND created_by <> 'dev-shortcuts/personas' AND (actor_member_id IS NULL OR actor_member_id NOT LIKE 'member_persona_%')"

command -v sqlite3 >/dev/null || cr_die "sqlite3 CLI not installed"
command -v aws >/dev/null     || cr_die "aws CLI not installed"
[[ -f "$DB_FILE" ]]           || cr_die "no live database at ${DB_FILE} to compare the restored copy with"
[[ -n "${BACKUP_S3_BUCKET:-}" ]] || cr_die "BACKUP_S3_BUCKET is not set in /srv/footbag/env"

DR_BUCKET="${BACKUP_S3_BUCKET}-routine-dr"

# A run killed outright (a timeout, a reboot) never reaches its cleanup and
# leaves a full copy of the member database beside the live one. The timer runs
# one test at a time, so any scratch directory already here is such a leftover.
for stale in "${DB_DIR}"/.restore-test.*; do
  [[ -d "$stale" ]] || continue
  rm -rf -- "$stale" || cr_warn "could not remove a killed run's scratch copy ${stale}"
done

# The copy lands on the disk the live database writes to, compressed and then
# whole, so it needs room for about twice the live database. A copy that fills
# the disk fails the members' writes, not just this test.
db_kb="$(du -k "$DB_FILE" | cut -f1)" || db_kb=""
avail_kb="$(df -Pk "$DB_DIR" | tail -1 | tr -s ' ' | cut -d' ' -f4)" || avail_kb=""
[[ "$db_kb" =~ ^[0-9]+$ && "$avail_kb" =~ ^[0-9]+$ ]] \
  || cr_die "could not measure the live database or the free space beside it, so the copy could fill the disk the live database writes to"
(( avail_kb >= db_kb * 2 )) \
  || cr_die "not enough free space beside the live database for the restored copy: database ${db_kb} KB, free ${avail_kb} KB, need at least $(( db_kb * 2 )) KB"

SCRATCH="$(mktemp -d "${DB_DIR}/.restore-test.XXXXXX")" || cr_die "could not make a scratch directory in ${DB_DIR}"
cr_cleanup rm -rf -- "$SCRATCH"

# The newest object in today's or yesterday's routine/ folder: keys sort by the
# time in their name.
newest=""
for day in "$(date -u +%Y/%m/%d)" "$(date -u -d yesterday +%Y/%m/%d)"; do
  if ! listing="$(aws s3api list-objects-v2 --region "$DR_REGION" --bucket "$DR_BUCKET" \
        --prefix "routine/${day}/" --query 'Contents[].Key' --output text 2>&1)"; then
    cr_die "could not list s3://${DR_BUCKET}/routine/${day}/: ${listing##*$'\n'}"
  fi
  newest="$(tr '\t' '\n' <<< "$listing" | grep -E '/footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz$' | sort | tail -n 1)" || newest=""
  [[ -n "$newest" ]] && break
done
[[ -n "$newest" ]] || cr_die "s3://${DR_BUCKET} holds no routine copy from today or yesterday, so nothing recent can be restored from it"

if ! out="$(aws s3 cp --region "$DR_REGION" --only-show-errors "s3://${DR_BUCKET}/${newest}" "${SCRATCH}/copy.db.gz" 2>&1)"; then
  cr_die "could not download s3://${DR_BUCKET}/${newest}: ${out##*$'\n'}"
fi
gunzip -- "${SCRATCH}/copy.db.gz" 2>"${SCRATCH}/gunzip.err" \
  || cr_die "s3://${DR_BUCKET}/${newest} does not decompress: $(tail -n 1 "${SCRATCH}/gunzip.err")"
copy="${SCRATCH}/copy.db"

integrity="$(sqlite3 -readonly "$copy" 'PRAGMA integrity_check;' 2>&1)" || integrity="check failed: ${integrity##*$'\n'}"
[[ "$integrity" == "ok" ]] || cr_die "the restored copy of ${newest} fails its integrity check: ${integrity%%$'\n'*}"
fk="$(sqlite3 -readonly "$copy" 'PRAGMA foreign_key_check;' 2>&1)" || fk="check failed: ${fk##*$'\n'}"
[[ -z "$fk" ]] || cr_die "the restored copy of ${newest} has foreign-key violations: ${fk%%$'\n'*}"

newest_audit() {
  sqlite3 -readonly "$1" \
    "SELECT COALESCE(CAST(strftime('%s', MAX(occurred_at)) AS INTEGER), 0) FROM audit_entries WHERE ${LINEAGE_ROWS};" 2>&1
}
copy_at="$(newest_audit "$copy")" || cr_die "could not read the restored copy's audit rows: ${copy_at##*$'\n'}"
live_at="$(newest_audit "$DB_FILE")" || cr_die "could not read the live database's audit rows: ${live_at##*$'\n'}"
[[ "$copy_at" =~ ^[0-9]+$ && "$live_at" =~ ^[0-9]+$ ]] \
  || cr_die "the audit times did not read as numbers (copy '${copy_at}', live '${live_at}')"
lag=$(( live_at - copy_at ))
(( lag <= MAX_LAG_SECONDS )) \
  || cr_die "the restored copy ${newest} trails the live database by $(( lag / 3600 )) hours of audit rows, more than a day"

if ! state_err="$( { date -u +%s > "$STATE_FILE"; } 2>&1 )"; then
  cr_die "the restore test passed but its health file ${STATE_FILE} was not written, so the alarm will not see it: ${state_err##*$'\n'}"
fi
cr_proved "s3://${DR_BUCKET}/${newest} restored whole: integrity and foreign keys clean, $(( (lag > 0 ? lag : 0) / 60 )) minutes of audit rows behind the live database"
cr_finish
