#!/usr/bin/env bash
# scripts/lib/backup-key.sh -- the time a database backup was taken, read from
# its key.
#
# The backup writes each snapshot under footbag-<UTC timestamp>.db.gz, so the
# key names when it was taken. The restore scripts show that before they
# replace anything, so an operator about to restore sees how much would be lost.
# Defines functions only; runs nothing.

# backup_key_epoch <key>: the epoch the backup was taken; fails on a key that
# carries no timestamp in that form.
backup_key_epoch() {
  local base="${1##*/}"
  [[ "$base" =~ ^footbag-([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z ]] || return 1
  date -u -d "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]} ${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]}" +%s
}

# backup_key_age_line <key> <now-epoch>: "<UTC time>, <h>h <mm>m ago", or a
# statement that the key carries no time.
backup_key_age_line() {
  local taken age
  if ! taken="$(backup_key_epoch "$1")"; then
    printf 'unknown (the key carries no timestamp)'
    return 0
  fi
  age=$(( $2 - taken ))
  (( age < 0 )) && age=0
  printf '%s, %dh %02dm ago' "$(date -u -d "@${taken}" +%Y-%m-%dT%H:%M:%SZ)" $(( age / 3600 )) $(( age % 3600 / 60 ))
}

# The shapes a database key takes, one per writer: the backup's stream and its
# promoted copies, the snapshot a migration pins before it runs, the cutover
# rollback artifact, the production copy made for staging, and the final backup
# a declared-loss restore keeps of the writes it discards. A key of any other shape is refused before anything is fetched,
# so a typo, a path climbing out of its prefix or a key from another kind of
# object never reaches a restore.
BACKUP_KEY_RE='^(routine|hourly|daily)/[0-9]{4}/[0-9]{2}/[0-9]{2}/footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz$'
PRE_FLIP_KEY_RE='^pre-flip/(pre-cutover-[0-9]{8}T[0-9]{6}Z)/(pre-cutover-[0-9]{8}T[0-9]{6}Z)\.db\.gz$'
STAGING_COPY_KEY_RE='^staging-copy/footbag-[0-9]{8}T[0-9]{6}Z-copy\.db\.gz$'
PRE_MIGRATION_KEY_RE='^pre-migration/[A-Za-z0-9][A-Za-z0-9._-]*/footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz$'
DISCARDED_KEY_RE='^quarantine/[0-9]{8}T[0-9]{6}Z/footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz$'

# backup_key_kind <key>: prints backup, pre-migration, discarded, pre-flip or
# staging-copy for a key of that shape; fails on any other. A rollback artifact's folder and
# file carry the same id, as the snapshot script writes them.
backup_key_kind() {
  if [[ "$1" =~ $BACKUP_KEY_RE ]]; then printf 'backup'
  elif [[ "$1" =~ $PRE_MIGRATION_KEY_RE ]]; then printf 'pre-migration'
  elif [[ "$1" =~ $DISCARDED_KEY_RE ]]; then printf 'discarded'
  elif [[ "$1" =~ $PRE_FLIP_KEY_RE && "${BASH_REMATCH[1]}" == "${BASH_REMATCH[2]}" ]]; then printf 'pre-flip'
  elif [[ "$1" =~ $STAGING_COPY_KEY_RE ]]; then printf 'staging-copy'
  else return 1
  fi
}
