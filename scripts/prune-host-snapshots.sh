#!/usr/bin/env bash
# prune-host-snapshots.sh -- list the server snapshots taken before a change,
# and with --apply delete the ones more than thirty days old.
#
# WHY THIS EXISTS.
#
# A snapshot taken before a host replacement, a restore or a release step is the
# way back while the change is new. Nothing else ever deletes one, and each is a
# whole copy of a host's disk, the member database included, billed every month.
# Thirty days after the change is proven nobody goes back to it.
#
# WHAT IT LISTS: every manual snapshot of the target's hosts, with its age, its
# size and its kind, read from the name the script that took it gives:
#
#   step          <host>-pre-step-<time>, by step-amazon-linux.sh
#   replacement   <host>-pre-replace-<time>, by bootstrap-host.sh
#   restore       <host>-pre-restore-<time> and <host>-pre-delete-<time>, by
#                 restore-host.sh
#   evidence      <...>evidence<...>, by preserve-host-evidence.sh or by hand
#   by hand       any other name
#
# WHAT IT REFUSES TO DO.
#
#   - Delete evidence, whatever its age: it stays until its incident closes, and
#     preserve-host-evidence.sh --delete-snapshot deletes one by name.
#   - Touch the automatic daily snapshots: Lightsail keeps those apart, and
#     expires them itself.
#   - Delete anything thirty days old or less, or whose age it cannot read.
#   - Delete without a typed APPLY. A snapshot's age is not proof that the change
#     it guarded worked, so the prompt asks the operator to say so.
#
# Usage:
#   bash scripts/prune-host-snapshots.sh --target production
#   bash scripts/prune-host-snapshots.sh --target production --apply
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --apply                        delete, rather than only list.
#   --yes                          with --apply on staging, confirm without
#                                  asking; refused for production.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# PRUNE_HOST_SNAPSHOTS_AWS_BIN replaces the aws tool; PRUNE_HOST_SNAPSHOTS_POLL_SECS
# sets the wait between the reads that prove a snapshot gone (10).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target, confirm_from_tty.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/host-snapshot.sh
source "${SCRIPT_DIR}/lib/host-snapshot.sh"

KEEP_DAYS=30
TARGET=""
APPLY=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { cr_error "$1 requires a value"; exit 2; }
      TARGET="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if [[ "$ASSUME_YES" == "yes" ]]; then
  (( APPLY )) || { cr_error "--yes is read only with --apply"; exit 2; }
  [[ "$TARGET" != production ]] \
    || { cr_error "--yes is refused for production: a person at the terminal says the changes are proven"; exit 2; }
fi

AWS_BIN="${PRUNE_HOST_SNAPSHOTS_AWS_BIN:-aws}"
POLL_SECS="${PRUNE_HOST_SNAPSHOTS_POLL_SECS:-10}"
for seam in PRUNE_HOST_SNAPSHOTS_AWS_BIN PRUNE_HOST_SNAPSHOTS_POLL_SECS; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ ]] || { cr_error "the poll interval must be a whole number of seconds, not '${POLL_SECS}'"; exit 2; }

aws_profile_ensure || cr_die "no AWS identity is available to read the snapshots"

listing="$("$AWS_BIN" lightsail get-instance-snapshots --region us-east-1 \
  --query "instanceSnapshots[?starts_with(fromInstanceName, 'footbag-${TARGET}-')].[name,createdAt,fromInstanceName,sizeInGb]" \
  --output text </dev/null 2>&1)" \
  || cr_die "could not list the snapshots: ${listing##*$'\n'}"

now="$(date -u +%s)"
DUE=()
shown=0
echo "== manual snapshots of the ${TARGET} hosts"
while IFS=$'\t' read -r name created from size; do
  # The query above asks for this already; the check here keeps a snapshot of
  # another environment out whatever the listing returned.
  [[ -n "$name" && "${from:-}" == "footbag-${TARGET}-"* ]] || continue
  shown=$(( shown + 1 ))
  case "${name,,}" in
    *evidence*) kind="evidence" ;;
    *-pre-step-*) kind="step" ;;
    *-pre-replace-*) kind="replacement" ;;
    *-pre-restore-*|*-pre-delete-*) kind="restore" ;;
    *) kind="by hand" ;;
  esac
  if ! epoch="$(date -u -d "$created" +%s 2>/dev/null)"; then
    cr_error "the age of ${name} could not be read ('${created}'), so it is kept"
    continue
  fi
  age=$(( now - epoch ))
  if [[ "$kind" == evidence ]]; then
    fate="kept until its incident closes"
  elif (( age > KEEP_DAYS * 86400 )); then
    fate="past ${KEEP_DAYS} days"
    DUE+=("$name")
  else
    fate="kept"
  fi
  printf '  %-58s %5d days  %4s GB  %-12s %s\n' "$name" "$(( age / 86400 ))" "${size:-?}" "$kind" "$fate"
done <<<"$listing"
(( shown )) || echo "  none"

if (( ${#DUE[@]} == 0 )); then
  cr_proved "no snapshot taken before a change on ${TARGET} is more than ${KEEP_DAYS} days old"
  cr_finish
fi
if (( ! APPLY )); then
  echo ""
  echo "Listed only; nothing was deleted. To delete the ${#DUE[@]} past ${KEEP_DAYS} days:"
  echo "  bash scripts/prune-host-snapshots.sh --target ${TARGET} --apply"
  cr_finish
fi

echo ""
echo "About to delete ${#DUE[@]} snapshot(s) for good:"
printf '  %s\n' "${DUE[@]}"
echo "Confirm only if every change they were taken before has been proven for"
echo "${KEEP_DAYS} days, and none belongs to an open incident."
confirm_from_tty "Type 'APPLY' to delete them: " "APPLY" || cr_die "not confirmed; nothing was deleted"
for name in "${DUE[@]}"; do
  if host_snapshot_delete "$AWS_BIN" "$name" 300 "$POLL_SECS"; then
    cr_proved "snapshot ${name} is deleted: Lightsail no longer holds it"
  else
    cr_error "$HS_ERROR"
  fi
done
cr_finish
