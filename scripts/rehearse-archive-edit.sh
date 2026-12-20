#!/usr/bin/env bash
# rehearse-archive-edit.sh
#
# Takes one archive page through the whole edit it will live under once the
# bucket is the archive's source of truth, and proves the page ends as it began.
#
# WHY THIS EXISTS.
#
# After the cutover nothing re-crawls the old site, so a correction is pulled,
# edited, checked, pushed and, if it was wrong, rolled back, all against the
# only copy members are served. That path, and the recovery of a page from the
# bucket's own versions, has to work the first time it is needed. This walks it
# on staging with a change no reader can see.
#
# WHAT IT DOES on staging, in order, through archive-edit.sh and
# restore-bucket.sh:
#
#   1. Pulls one page and records its content hash.
#   2. Adds an HTML comment to it, and runs the edit check.
#   3. Pushes it. archive-edit.sh asks for APPLY.
#   4. Dry-runs the recovery from the bucket's versions, and proves it would put
#      back the version the push replaced.
#   5. Rolls the push back. archive-edit.sh asks for APPLY.
#   6. Pulls the page again and proves its hash is the first one.
#
# With --pull-check-only it stops after step 2 and writes nothing to the bucket:
# the one form production accepts, which proves production's archive can be
# pulled and an edit of it passes the check.
#
# The pages carry old members' contact details, so they are pulled into a
# private temporary directory outside the repository and removed at the end.
#
# WHAT IT REFUSES.
#
#   - Production without --pull-check-only.
#   - A run with no terminal, unless --pull-check-only: the push and the
#     rollback each ask for APPLY.
#   - Whatever archive-edit.sh refuses, an archive whose source is not yet the
#     bucket among them.
#
# Once the push has written the page, the rollback runs whatever else fails. If
# the rollback itself does not finish, or the run is interrupted before it, the
# temporary directory is kept and the run ends red naming the command that puts
# the page back.
#
# Usage:
#   bash scripts/rehearse-archive-edit.sh --target staging
#   bash scripts/rehearse-archive-edit.sh --target staging|production --pull-check-only
#
# Flags:
#   --target <env>      required; never defaulted.
#   --pull-check-only   pull a page, edit the copy and check it; change nothing.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# REHEARSE_ARCHIVE_EDIT_SCRIPT and REHEARSE_ARCHIVE_RESTORE_SCRIPT replace
# scripts/archive-edit.sh and scripts/restore-bucket.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target, terminal_present.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""
PULL_CHECK_ONLY=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --pull-check-only) PULL_CHECK_ONLY=1; shift ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if [[ "$TARGET" == "production" ]] && (( ! PULL_CHECK_ONLY )); then
  cr_error "an archive edit is rehearsed on staging only; on production this runs with --pull-check-only, which changes nothing"
  exit 2
fi

EDIT="${REHEARSE_ARCHIVE_EDIT_SCRIPT:-${SCRIPT_DIR}/archive-edit.sh}"
RESTORE="${REHEARSE_ARCHIVE_RESTORE_SCRIPT:-${SCRIPT_DIR}/restore-bucket.sh}"
for seam in REHEARSE_ARCHIVE_EDIT_SCRIPT REHEARSE_ARCHIVE_RESTORE_SCRIPT; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done

if (( ! PULL_CHECK_ONLY )); then
  terminal_present \
    || cr_die "no terminal: the push and the rollback each ask for APPLY. Run it from an interactive shell."
fi

# A news list: a plain page every capture holds, and one no other page needs.
PAGE="news/list_2020/index.html"

umask 077
WORK="$(mktemp -d)"
KEEP=0
PUSH_REPORT=""
finish_work() {
  if (( KEEP )); then
    cr_error "the page ${PAGE} may still carry the rehearsal's comment. Put it back with: bash scripts/archive-edit.sh rollback --target ${TARGET} --report ${PUSH_REPORT}"
    return 0
  fi
  rm -rf -- "$WORK"
}
cr_cleanup finish_work

sha_of() { sha256sum -- "$1" | cut -d' ' -f1; }

KEYS="${WORK}/keys.txt"
printf '%s\n' "$PAGE" > "$KEYS"
DIR="${WORK}/edit"

echo "== Pulling ${PAGE} from the ${TARGET} archive"
bash "$EDIT" pull --target "$TARGET" --keys "$KEYS" --dest "$DIR" </dev/null \
  || cr_die "the page could not be pulled; nothing was changed"
COPY="${DIR}/tree/${PAGE}"
[[ -s "$COPY" ]] || cr_die "the pull left no ${PAGE}; nothing was changed"
BEFORE="$(sha_of "$COPY")"

printf '\n<!-- archive edit rehearsal -->\n' >> "$COPY"
echo "== Checking the edited page"
bash "$EDIT" check --dest "$DIR" </dev/null \
  || cr_die "the edited page did not pass its check; nothing was changed"
cr_proved "${PAGE} was pulled from the ${TARGET} archive and an edit of it passes the check"

if (( PULL_CHECK_ONLY )); then
  cr_unproved "that an edit can be pushed or rolled back: nothing was written to the ${TARGET} archive"
  cr_finish
fi

# push_report: the report this run's push wrote, empty when it wrote no page.
push_report() {
  local f
  for f in "${DIR}"/state/push-*.tsv; do
    [[ -f "$f" && "$f" != *.rollback.tsv ]] || continue
    grep -q "^change"$'\t'"${PAGE}"$'\t' "$f" && { printf '%s' "$f"; return 0; }
  done
  return 0
}

# Half a minute back, so a workstation clock a little ahead of S3's still names
# a time before the push.
AS_OF="$(date -u -d '-30 seconds' +%Y-%m-%dT%H:%M:%SZ)"

echo "== Pushing the edited page"
# Until the push's report says otherwise, an interrupt may have left the page
# changed, so the directory holding that report is kept.
KEEP=1
PUSH_REPORT="${DIR}/state/push-<time>.tsv"
pushed=0
bash "$EDIT" push --target "$TARGET" --dest "$DIR" || pushed=$?
PUSH_REPORT="$(push_report)"
if [[ -z "$PUSH_REPORT" ]]; then
  KEEP=0
  cr_die "the push reports no page written (exit ${pushed}), so there is nothing to roll back"
fi
if (( pushed == 0 )); then
  cr_proved "the edited page was pushed to the ${TARGET} archive"
else
  cr_error "the push failed (exit ${pushed}) after writing the page; it is rolled back below"
fi
REPLACED="$(awk -F'\t' -v k="$PAGE" '$1 == "change" && $2 == k { print $3 }' "$PUSH_REPORT")"

echo "== Dry run: what a restore from the bucket's versions would put back"
restored="${WORK}/restore.txt"
rc=0
bash "$RESTORE" --target "$TARGET" --bucket archive --from-versions --as-of "$AS_OF" \
  --prefix "$(dirname -- "$PAGE")/" --dry-run </dev/null > "$restored" || rc=$?
cat -- "$restored"
if (( rc == 0 )) && [[ -n "$REPLACED" ]] \
   && grep -qE "^[[:space:]]*${PAGE//./\\.}"$'\t'"${REPLACED}"$'\t' "$restored"; then
  cr_proved "a restore from the bucket's versions would put back the version the push replaced (${REPLACED})"
else
  cr_error "the dry run of the restore (exit ${rc}) does not name version ${REPLACED:-unknown} of ${PAGE}, the one the push replaced"
fi

echo "== Rolling the push back"
rolled=0
bash "$EDIT" rollback --target "$TARGET" --report "$PUSH_REPORT" || rolled=$?
(( rolled == 0 )) || cr_error "the rollback failed (exit ${rolled})"

echo "== Pulling the page again to compare"
if bash "$EDIT" pull --target "$TARGET" --keys "$KEYS" --dest "${WORK}/after" </dev/null \
   && [[ "$(sha_of "${WORK}/after/tree/${PAGE}")" == "$BEFORE" ]]; then
  KEEP=0
  cr_proved "${PAGE} in the ${TARGET} archive has the content it started with"
else
  cr_error "${PAGE} in the ${TARGET} archive does not read back with the content it started with"
fi
cr_finish
