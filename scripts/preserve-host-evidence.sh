#!/usr/bin/env bash
# preserve-host-evidence.sh -- preserve what a suspected compromise of a host
# left behind, before anything is touched.
#
# WHY THIS EXISTS.
#
# The first step of a suspected compromise is to preserve before changing
# anything: a restart, a redeploy or a cleanup destroys exactly what would show
# what happened. Done by hand under pressure, the step is skipped or done half,
# and the natural way to do it, logging in to the host, hands the sudo password
# to the machine under suspicion. This script preserves from outside the host:
# it never connects to it.
#
# WHAT IT DOES, in order:
#
#   1. Reads the instance Terraform names for the target.
#   2. Starts a Lightsail snapshot of it, footbag-<target>-evidence-<UTC time>,
#      first, so the disk is frozen as early as possible.
#   3. While the snapshot is taken, exports every CloudWatch log group under
#      /footbag/<target>/ for the last --hours hours (72 unless given) into
#      --out, one JSON file per group, each event's time, stream and message.
#   4. Waits for the snapshot to complete, then writes MANIFEST.txt in --out:
#      the instance, the snapshot, the window, and each file's event count and
#      SHA-256, so the export can later be shown unchanged.
#
# What it changes: it adds one instance snapshot, and writes --out. It restarts,
# stops and deletes nothing, and changes nothing the site serves, so it asks
# for no confirmation: in an incident it should run at once. Containment (keys,
# IAM, Stripe) is a console step after it.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - An --out that exists, is not absolute, or lies inside this repository:
#     the export holds request logs and member data, which never belong in a
#     public checkout. It is created readable by the operator alone.
#   - A snapshot Lightsail will not start, or one that does not complete.
#   - A log group it cannot read: an unread group is not an empty one.
#
# DELETING A DRILL'S SNAPSHOT (--delete-snapshot).
#
# A drill of this script leaves an evidence snapshot that preserves nothing
# anyone needs, and nothing else ever deletes one: snapshot retention leaves
# evidence alone, as it must after a real incident. --delete-snapshot deletes
# one named evidence snapshot of the target, after a typed APPLY, and reads
# back that Lightsail no longer holds it. It refuses a name that is not
# footbag-<target>-evidence-<UTC time>, so it can reach no other snapshot, and a
# snapshot that does not exist. --yes confirms in advance on staging only: a
# production evidence snapshot is deleted only by a person at the terminal. The
# export folder the run wrote is the operator's and is never touched.
#
# Usage:
#
#   bash scripts/preserve-host-evidence.sh --target production --out /path/to/incident-dir
#   bash scripts/preserve-host-evidence.sh --target production --out /path/to/dir --hours 168
#   bash scripts/preserve-host-evidence.sh --target staging \
#     --delete-snapshot footbag-staging-evidence-20261212T084355Z
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --out <absolute dir>           required to preserve; must not exist yet. The
#                                 directories above it are made when missing.
#   --hours <n>                    how far back the logs are exported (72).
#   --delete-snapshot <name>       delete this evidence snapshot instead.
#   --yes                          with --delete-snapshot on staging, confirm
#                                 without asking.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# PRESERVE_HOST_EVIDENCE_AWS_BIN and PRESERVE_HOST_EVIDENCE_TERRAFORM_BIN replace
# the two tools; PRESERVE_HOST_EVIDENCE_POLL_SECS sets the wait between snapshot
# reads (30); PRESERVE_HOST_EVIDENCE_DELETE_WAIT_SECS how long a deleted
# snapshot may go on reading back (300).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"
# shellcheck source=lib/host-snapshot.sh
source "${SCRIPT_DIR}/lib/host-snapshot.sh"

TARGET=""
OUT=""
HOURS=72
HOURS_GIVEN=0
DELETE_SNAP=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target|--out|--hours|--delete-snapshot)
      [[ $# -ge 2 ]] || { cr_error "$1 requires a value"; exit 2; }
      case "$1" in
        --target) TARGET="$2" ;;
        --out) OUT="$2" ;;
        --hours) HOURS="$2"; HOURS_GIVEN=1 ;;
        --delete-snapshot) DELETE_SNAP="$2" ;;
      esac
      shift 2 ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2

AWS_BIN="${PRESERVE_HOST_EVIDENCE_AWS_BIN:-aws}"
for seam in PRESERVE_HOST_EVIDENCE_AWS_BIN PRESERVE_HOST_EVIDENCE_TERRAFORM_BIN PRESERVE_HOST_EVIDENCE_POLL_SECS PRESERVE_HOST_EVIDENCE_DELETE_WAIT_SECS; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done

if [[ -n "$DELETE_SNAP" ]]; then
  if [[ -n "$OUT" ]] || (( HOURS_GIVEN )); then
    cr_error "--delete-snapshot takes no --out or --hours: it deletes a snapshot and preserves nothing"; exit 2
  fi
  if [[ ! "$DELETE_SNAP" =~ ^footbag-${TARGET}-evidence-[0-9]{8}T[0-9]{6}Z$ ]]; then
    cr_error "'${DELETE_SNAP}' is not an evidence snapshot of ${TARGET} (footbag-${TARGET}-evidence-<UTC time>); nothing was deleted"; exit 2
  fi
  if [[ "$ASSUME_YES" == "yes" && "$TARGET" == production ]]; then
    cr_error "--yes is refused for production: a production evidence snapshot is deleted only by a person at the terminal"; exit 2
  fi
  DELETE_WAIT_SECS="${PRESERVE_HOST_EVIDENCE_DELETE_WAIT_SECS:-300}"
  [[ "$DELETE_WAIT_SECS" =~ ^[0-9]+$ ]] || { cr_error "the delete wait must be a whole number of seconds, not '${DELETE_WAIT_SECS}'"; exit 2; }
  aws_profile_ensure || cr_die "no AWS identity is available to read and delete the snapshot"

  # A read that fails for any reason but NotFound is an error, never "absent".
  if ! row="$("$AWS_BIN" lightsail get-instance-snapshot --region us-east-1 \
      --instance-snapshot-name "$DELETE_SNAP" --query 'instanceSnapshot.[state,createdAt]' \
      --output text </dev/null 2>&1)"; then
    if [[ "$row" == *NotFoundException* ]]; then
      cr_die "snapshot ${DELETE_SNAP} does not exist; nothing was deleted"
    fi
    cr_die "could not read snapshot ${DELETE_SNAP}: ${row##*$'\n'}"
  fi
  read -r snap_state snap_created <<<"$row"
  echo "Snapshot ${DELETE_SNAP}: ${snap_state}, taken ${snap_created}."
  echo "Deleting it removes this copy of the ${TARGET} host's disk for good."
  if ! confirm_from_tty "Type 'APPLY' to delete ${DELETE_SNAP}: " "APPLY"; then
    cr_die "not confirmed; nothing was deleted"
  fi
  if ! said="$("$AWS_BIN" lightsail delete-instance-snapshot --region us-east-1 \
      --instance-snapshot-name "$DELETE_SNAP" </dev/null 2>&1)"; then
    cr_die "Lightsail refused to delete ${DELETE_SNAP}: ${said##*$'\n'}"
  fi
  # Lightsail removes a snapshot shortly after accepting the delete; it is
  # gone only once a read says it does not exist.
  waited_from=$SECONDS
  while :; do
    if ! row="$("$AWS_BIN" lightsail get-instance-snapshot --region us-east-1 \
        --instance-snapshot-name "$DELETE_SNAP" --query 'instanceSnapshot.state' \
        --output text </dev/null 2>&1)"; then
      if [[ "$row" == *NotFoundException* ]]; then
        cr_proved "snapshot ${DELETE_SNAP} is deleted: Lightsail no longer holds it"
        cr_finish
      fi
      cr_die "could not read ${DELETE_SNAP} back after the delete: ${row##*$'\n'}"
    fi
    (( SECONDS - waited_from < DELETE_WAIT_SECS )) || break
    sleep "${PRESERVE_HOST_EVIDENCE_POLL_SECS:-10}"
  done
  cr_die "${DELETE_SNAP} still reads back (${row}) $(( SECONDS - waited_from ))s after Lightsail accepted the delete"
fi

[[ -n "$OUT" ]] || { cr_error "--out is required: the directory the export is written to"; exit 2; }
[[ "$ASSUME_YES" != "yes" ]] || { cr_error "--yes is read only with --delete-snapshot"; exit 2; }
[[ "$HOURS" =~ ^[1-9][0-9]*$ ]] || { cr_error "--hours must be a whole number above 0, not '${HOURS}'"; exit 2; }
[[ "$OUT" == /* ]] || { cr_error "--out must be an absolute path, not '${OUT}'"; exit 2; }
[[ ! -e "$OUT" ]] || { cr_error "--out ${OUT} already exists; name a new directory"; exit 2; }
out_parent="$(realpath -m -- "$(dirname "$OUT")")" \
  || { cr_error "the directory --out sits in, $(dirname "$OUT"), could not be resolved"; exit 2; }
repo_real="$(cd "$REPO_ROOT" && pwd -P)"
if [[ "${out_parent}/" == "${repo_real}/"* ]]; then
  cr_error "--out lies inside this repository; the export holds request logs and member data, so put it in the private operations checkout or another private place"
  exit 2
fi

TF_OUTPUT_BIN="${PRESERVE_HOST_EVIDENCE_TERRAFORM_BIN:-terraform}"
POLL_SECS="${PRESERVE_HOST_EVIDENCE_POLL_SECS:-30}"
[[ "$POLL_SECS" =~ ^[0-9]+$ ]] || { cr_error "the poll interval must be a whole number of seconds, not '${POLL_SECS}'"; exit 2; }

aws_profile_ensure || cr_die "no AWS identity is available for the snapshot and the export"
tf_instance_name "$TARGET" || cr_die "could not read the ${TARGET} instance name from Terraform"
INSTANCE="$TF_INSTANCE_NAME"

ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
aws_said() { tail -n 1 "$ERR_FILE"; }

# ── 1. Start the snapshot ────────────────────────────────────────────────────
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SNAP="footbag-${TARGET}-evidence-${STAMP}"
echo "== starting snapshot ${SNAP} of ${INSTANCE}"
host_snapshot_create "$AWS_BIN" "$INSTANCE" "$SNAP" || cr_die "$HS_ERROR; nothing else was done"

# ── 2. Export the logs while it is taken ─────────────────────────────────────
umask 077
# -p sets the mode of the last directory alone, so each one it makes takes the
# umask; the last must be new.
{ mkdir -p -- "$out_parent" && mkdir -- "$OUT"; } || cr_die "could not create ${OUT}"
end_ms="$(( $(date -u +%s) * 1000 ))"
start_ms="$(( end_ms - HOURS * 3600 * 1000 ))"
declare -a GROUPS_DONE=()
if ! groups="$("$AWS_BIN" logs describe-log-groups --region us-east-1 \
    --log-group-name-prefix "/footbag/${TARGET}/" \
    --query 'logGroups[].logGroupName' --output text </dev/null 2>"$ERR_FILE")"; then
  cr_error "could not list the /footbag/${TARGET}/ log groups: $(aws_said)"
  groups=""
fi
groups="$(tr '\t' '\n' <<<"$groups" | grep -v -e '^$' -e '^None$' || [[ $? == 1 ]])"
[[ -n "$groups" ]] || cr_error "no log group under /footbag/${TARGET}/ was exported"
while IFS= read -r group; do
  [[ -n "$group" ]] || continue
  file="${OUT}/$(tr '/' '_' <<<"${group#/}").json"
  # The CLI follows every page itself and merges them into one array.
  if "$AWS_BIN" logs filter-log-events --region us-east-1 --log-group-name "$group" \
      --start-time "$start_ms" --end-time "$end_ms" \
      --query 'events[].[timestamp,logStreamName,message]' --output json \
      </dev/null >"$file" 2>"$ERR_FILE"; then
    count="$(jq 'length' "$file" 2>"$ERR_FILE")" \
      || { cr_error "the export of ${group} is not a JSON list: $(aws_said)"; continue; }
    echo "    ${group}: ${count} events"
    GROUPS_DONE+=("${group}|${count}|$(sha256sum "$file" | cut -d' ' -f1)|${file##*/}")
  else
    cr_error "could not export ${group}: $(aws_said)"
  fi
done <<<"$groups"

# ── 3. Wait for the snapshot ─────────────────────────────────────────────────
echo "== waiting for ${SNAP} to complete"
if host_snapshot_wait "$AWS_BIN" "$SNAP" 14400 "$POLL_SECS"; then
  cr_proved "snapshot ${SNAP} of ${INSTANCE} is complete"
else
  cr_error "$HS_ERROR"
fi

# ── 4. Manifest ──────────────────────────────────────────────────────────────
{
  echo "target:   ${TARGET}"
  echo "instance: ${INSTANCE}"
  echo "snapshot: ${SNAP} (${HS_STATE:-unknown})"
  echo "window:   $(date -u -d "@$(( start_ms / 1000 ))" +%FT%TZ) to $(date -u -d "@$(( end_ms / 1000 ))" +%FT%TZ)"
  echo ""
  echo "log group | events | sha256 | file"
  for row in "${GROUPS_DONE[@]+"${GROUPS_DONE[@]}"}"; do
    printf '%s\n' "${row//|/ | }"
  done
} >"${OUT}/MANIFEST.txt"
(( ${#GROUPS_DONE[@]} )) && cr_proved "${#GROUPS_DONE[@]} log group(s) exported to ${OUT}, each with its SHA-256 in MANIFEST.txt"
cr_finish
