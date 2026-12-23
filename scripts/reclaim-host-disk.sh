#!/usr/bin/env bash
# reclaim-host-disk.sh -- show where a deployed host's disk went, and with
# --apply take back what is safe to take.
#
# WHY THIS EXISTS.
#
# The disk alarm says a host is filling; it does not say with what, and the
# answer an operator types by hand under pressure is the one that does damage:
# `docker system prune -a` on a host whose stack is down deletes the current
# release's images, and an `rm` in the database directory is one character from
# the live database. This script owns the response. It reports the space and
# where it went, and reclaims only what every deploy already reclaims before it
# loads new images, plus the database copies past the time they are kept.
#
# WHAT IT DOES.
#
#   1. Confirms the host behind footbag-<target> records itself as <target>,
#      and with --apply that the newest database backup in the snapshot
#      bucket is at most fifteen minutes old, or removes nothing.
#   2. Reports free space, Docker's images, containers and build cache, the
#      journal's size, and each database copy a deploy or a restore set aside.
#   3. With --apply (production asks for a typed APPLY first): trims the
#      journal to its 1 GB cap, removes dangling images and the build cache, and
#      deletes the set-aside database copies older than seven days, the newest
#      of each kind once older than thirty; then reports free space again.
#
# WHAT IT REFUSES TO TOUCH: a tagged image, so the current release survives a
# stopped stack; any container; the live database and its sidecars; any file
# other than the named copies. Without --apply it changes nothing. With it, it
# refuses while a restore, a deploy or a rebuild is running on the host, since
# those are what set the copies aside and load the images.
#
# Usage. On staging the sudo password is read from stdin, line 1, and which file
# holds it follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs. On
# production the password is asked for once at the terminal:
#
#   bash scripts/reclaim-host-disk.sh --target production
#   bash scripts/reclaim-host-disk.sh --target production --apply
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --apply                        reclaim, rather than only report.
#
# The confirmation is read from the terminal, never from stdin: on staging stdin
# carries the credential file, and a prompt reading it would swallow the password.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# RECLAIM_HOST_DISK_AWS_BIN and RECLAIM_HOST_DISK_TERRAFORM_BIN replace the
# two tools the backup read uses; FOOTBAG_HOST_SSH_BIN replaces the ssh client.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

REMOTE_HALF="${SCRIPT_DIR}/internal/reclaim-host-disk-remote.sh"
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
# Travels after the report library and defines the host-wide lock an applied run
# takes before it removes anything.
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
PRUNE_LIB="${SCRIPT_DIR}/internal/prune-db-copies.sh"

TARGET=""
APPLY=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  [[ $# -ge 2 ]] || { echo "reclaim-host-disk: --target requires a value" >&2; exit 2; }
               TARGET="$2"; shift 2 ;;
    --apply)   APPLY=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "reclaim-host-disk: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
die() { cr_die "$*"; }

for f in "$REMOTE_HALF" "$REPORT_LIB" "$LOCK_LIB" "$PRUNE_LIB"; do
  [[ -r "$f" ]] || die "missing helper: $f"
done

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/reclaim-host-disk.sh --target ${TARGET}" \
  "$ALIAS" "$TARGET" || exit 1
require_host_is "$ALIAS" "$TARGET" || exit 1

# Before anything is removed, the newest database backup must be in the
# snapshot bucket and fresh: the set-aside copies are a way back, and they go
# only while the backups are proved to be landing. Read from S3, not the host,
# and judged by the backup alarm's own fifteen minutes.
if (( APPLY )); then
  AWS_BIN="${RECLAIM_HOST_DISK_AWS_BIN:-aws}"
  TF_OUTPUT_BIN="${RECLAIM_HOST_DISK_TERRAFORM_BIN:-terraform}"
  for seam in RECLAIM_HOST_DISK_AWS_BIN RECLAIM_HOST_DISK_TERRAFORM_BIN; do
    [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
  done
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  # shellcheck source=lib/terraform-output.sh
  source "${SCRIPT_DIR}/lib/terraform-output.sh"
  # shellcheck source=lib/host-snapshot.sh
  source "${SCRIPT_DIR}/lib/host-snapshot.sh"
  aws_profile_ensure || die "no AWS identity is available to read the newest backup"
  tf_dir="$(cd "${SCRIPT_DIR}/.." && pwd)/terraform/${TARGET}"
  tf_output_read "$tf_dir" snapshots_bucket_name && [[ -n "$TF_OUTPUT_VALUE" ]] \
    || die "could not read terraform/${TARGET} output snapshots_bucket_name: ${TF_OUTPUT_ERROR:-empty}; nothing was removed"
  BUCKET="$TF_OUTPUT_VALUE"
  host_newest_backup "$AWS_BIN" "$BUCKET" || die "${HS_ERROR}; nothing was removed"
  [[ -n "$HS_NEWEST_BACKUP" ]] || die "no routine backup in ${BUCKET} since yesterday; nothing was removed"
  backup_epoch="$(date -u -d "$HS_NEWEST_BACKUP" +%s)" \
    || die "the newest backup's time '${HS_NEWEST_BACKUP}' is not a time; nothing was removed"
  backup_age=$(( ( $(date -u +%s) - backup_epoch ) / 60 ))
  (( backup_age <= 15 )) \
    || die "the newest backup in ${BUCKET} is ${backup_age} minutes old, more than 15: restore the backups before removing anything; nothing was removed"
  echo "== newest backup in ${BUCKET}: ${HS_NEWEST_BACKUP} (${backup_age} minutes old)"
fi

if (( APPLY )) && [[ "$TARGET" == "production" ]]; then
  echo ""
  echo "About to reclaim disk on ${ALIAS}: the journal down to 1 GB, dangling"
  echo "images, the build cache, and database copies set aside more than seven days"
  echo "ago (thirty for the newest of each kind). No tagged image, container or live database file is touched."
  echo ""
  confirm_from_tty "Type 'APPLY' to reclaim disk on production: " "APPLY" \
    || die "not confirmed; nothing was removed"
fi

send_reclaim() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'APPLY=%q\n' "$APPLY"
    cat "$REPORT_LIB" "$LOCK_LIB" "$PRUNE_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" timeout 600 bash'
}
# A session that ends non-zero is already an error in the report, with each
# step the host marked, so nothing is claimed for it here.
if cr_run_marked "disk on ${ALIAS}" -- send_reclaim; then
  if (( APPLY )); then
    # The host marks copies it could not delete as a warning, not a failure, so
    # the session still ends clean; they are claimed only without that warning.
    copies_left=0
    for warned in "${CR_WARNINGS[@]+"${CR_WARNINGS[@]}"}"; do
      [[ "$warned" == *"were not all pruned"* ]] && copies_left=1
    done
    if (( copies_left )); then
      cr_proved "disk reclaimed on ${TARGET}: journal, dangling images and build cache; free space shown before and after"
      cr_unproved "the expired database copies on ${TARGET}: not all could be deleted (the warnings above say which)"
    else
      cr_proved "disk reclaimed on ${TARGET}: journal, dangling images, build cache and expired database copies; free space shown before and after"
    fi
  else
    cr_unproved "nothing removed on ${TARGET} (report only; --apply reclaims)"
  fi
fi
cr_finish
