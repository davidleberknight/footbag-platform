#!/usr/bin/env bash
# verify-release-candidate.sh -- is this tree the frozen release candidate
# (gate OR26)?
#
# WHY THIS EXISTS.
#
# The final readiness pass runs on one frozen commit: tagged, recorded with its
# tag in the cutover log, through the production release gate, and deployed to
# staging. Asked as one question, each of those is checked by memory; each is
# a fact a script can read, so it is read here and the sitting asks nothing.
#
# What it proves, one row per claim:
#   1. A tag points at HEAD.
#   2. The cutover log has a line naming that tag and HEAD's full SHA.
#   3. The production release gate passes for this tree
#      (scripts/verify-production-release.sh --ci-green, since a frozen
#      candidate is one CI has finished proving).
#   4. Staging's deploy record names HEAD's commit, with no uncommitted path.
#
# Read-only: it reads git, the cutover log and staging's deploy record, and
# runs the release gate, which fetches main and changes nothing else.
#
# Usage:
#   bash scripts/verify-release-candidate.sh
#
# Exit: 0 every claim holds; 1 any claim failed, or an error; 2 a usage error
# (an argument, which this script takes none of).
#
# Test seams (CI only), each announced on stderr:
#   VERIFY_RC_ROOT      the tree whose HEAD and cutover log are read
#   VERIFY_RC_GATE_BIN  replaces scripts/verify-production-release.sh
#   VERIFY_RC_DIAG_BIN  replaces scripts/host-diagnostics.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/release-candidate.sh
source "${SCRIPT_DIR}/lib/release-candidate.sh"

case "${1:-}" in
  -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  "") ;;
  *) cr_error "unknown argument '$1'. This script takes none."; exit 2 ;;
esac

ROOT="${VERIFY_RC_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
GATE_BIN="${VERIFY_RC_GATE_BIN:-${SCRIPT_DIR}/verify-production-release.sh}"
DIAG_BIN="${VERIFY_RC_DIAG_BIN:-${SCRIPT_DIR}/host-diagnostics.sh}"
for seam in VERIFY_RC_ROOT VERIFY_RC_GATE_BIN VERIFY_RC_DIAG_BIN; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the release." >&2
done
LOG="${ROOT}/footbag_private_repo/cutover/CUTOVER_LOG.md"

WORK="$(mktemp -d /tmp/footbag-verify-rc.XXXXXX)"
cr_cleanup rm -rf "$WORK"

failures=0
pass() { printf '  PASS  %-44s %s\n' "$1" "$2"; }
fail() { printf '  FAIL  %-44s %s\n' "$1" "$2"; cr_error "claim $1: $2"; failures=$((failures + 1)); }

HEAD_SHA="$(git -C "$ROOT" rev-parse HEAD)" || cr_die "${ROOT} is not a git checkout with a commit"
echo "Release candidate: ${HEAD_SHA}"

TAGS="$(git -C "$ROOT" tag --points-at HEAD)"
TAG="${TAGS%%$'\n'*}"
if [[ -n "$TAG" ]]; then pass "1 a tag points at HEAD" "$(paste -sd ' ' - <<< "$TAGS")"; else fail "1 a tag points at HEAD" "no tag points at ${HEAD_SHA}"; fi

# HEAD may carry several tags; the candidate's is whichever the log names
# beside the full SHA.
logged="$(rc_logged_tag "$ROOT" "$LOG" --points-at)" || logged=""
[[ -z "$logged" ]] || TAG="$logged"
if [[ ! -r "$LOG" ]]; then
  fail "2 the cutover log names the tag and SHA" "no cutover log at ${LOG}"
elif [[ -n "$logged" ]]; then
  pass "2 the cutover log names the tag and SHA" "${TAG} ${HEAD_SHA}"
else
  fail "2 the cutover log names the tag and SHA" "no line of the cutover log names ${TAG:-a tag} with ${HEAD_SHA}"
fi

rc=0
bash "$GATE_BIN" --ci-green </dev/null > "${WORK}/gate.out" 2>&1 || rc=$?
if (( rc == 0 )); then pass "3 the production release gate passes" "verify-production-release.sh"
else fail "3 the production release gate passes" "verify-production-release.sh exited ${rc}; run it for its reasons"; fi

rc=0
bash "$DIAG_BIN" --target staging git-sha </dev/null > "${WORK}/sha.out" 2>&1 || rc=$?
record="$(grep -E '^commit=' "${WORK}/sha.out" | tail -n 1 || [[ $? == 1 ]])"
commit="$(sed -nE 's/^commit=([0-9a-f]+) .*/\1/p' <<<"$record")"
dirty="$(sed -nE 's/.* dirty=([0-9]+).*/\1/p' <<<"$record")"
if (( rc != 0 )); then
  fail "4 staging runs HEAD, clean" "staging's deploy record could not be read (exit ${rc})"
elif [[ ${#commit} -ge 7 && "$HEAD_SHA" == "$commit"* && "$dirty" == 0 ]]; then
  pass "4 staging runs HEAD, clean" "commit=${commit} dirty=0"
else
  fail "4 staging runs HEAD, clean" "staging records ${record:-no commit}"
fi

if (( failures > 0 )); then
  cr_unproved "the release candidate: ${failures} claim(s) failed"
  cr_finish
fi
echo "RELEASE CANDIDATE OK: ${TAG} at ${HEAD_SHA}, in the cutover log, through the release gate, and deployed to staging."
cr_proved "${TAG} at ${HEAD_SHA} is the frozen release candidate: tagged, logged, through the release gate, and on staging"
cr_finish
