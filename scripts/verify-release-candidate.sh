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
#   5. HEAD carries the frozen schema baseline, database/baseline-schema.sql,
#      byte-identical to its database/schema.sql: the release that goes live
#      carries the schema production is built from, against which every later
#      migration is checked. Made by scripts/freeze-schema-baseline.sh; a schema
#      fix before go-live changes both files together. Once a commit carries a
#      migration (production is live), the baseline with its migrations applied
#      must build its schema.sql instead, by scripts/ci/check_schema_baseline.sh.
#
# A pass of this check, recorded in the cutover log as step p3-1 reading ok at
# HEAD's commit, is what makes the tag count as certified: a tag named in the
# log with no recorded pass certifies nothing.
#
# --baseline-only checks claim 5 alone, by the same code, and nothing else:
# no tag, no cutover log, no release gate and no staging read, so it needs no
# credential and reaches nothing outside this checkout. The sitting runs it
# before the staging deploy and the full test gate, so a baseline never frozen
# or never committed stops the pass in seconds rather than after them. It
# certifies nothing: only the full check, recorded as p3-1, does.
#
# Read-only: it reads git, the cutover log and staging's deploy record, and
# runs the release gate, which fetches main and changes nothing else.
#
# Usage:
#   bash scripts/verify-release-candidate.sh
#   bash scripts/verify-release-candidate.sh --baseline-only
#
# Flags:
#   --baseline-only  Check only that HEAD carries the frozen schema baseline
#                    (claim 5).
#
# Exit: 0 every claim checked holds; 1 any claim failed, or an error; 2 a
# usage error (any argument but a single --baseline-only).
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

BASELINE_ONLY=0
case "${1:-}" in
  -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  --baseline-only) BASELINE_ONLY=1 ;;
  "") ;;
  *) cr_error "unknown argument '$1'. This script takes only --baseline-only."; exit 2 ;;
esac
if (( $# > 1 )); then cr_error "unexpected argument '$2'. This script takes only a single --baseline-only."; exit 2; fi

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

# Claims 1 to 4 need the tag, the cutover log, the release gate and staging;
# --baseline-only skips them all.
if (( ! BASELINE_ONLY )); then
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
fi

# Read from the commit, not the working tree: the tag is what ships.
baseline_blob="$(git -C "$ROOT" rev-parse --verify -q "HEAD:database/baseline-schema.sql")" || baseline_blob=""
schema_blob="$(git -C "$ROOT" rev-parse --verify -q "HEAD:database/schema.sql")" || schema_blob=""
if [[ -z "$baseline_blob" ]]; then
  fail "5 the schema baseline is frozen with it" "HEAD has no database/baseline-schema.sql; make it with bash scripts/freeze-schema-baseline.sh and commit it"
elif [[ -z "$(git -C "$ROOT" ls-tree --name-only HEAD database/migrations/ | grep -E '\.sql$' || [[ $? == 1 ]])" ]]; then
  # No migration yet, so nothing is live: the baseline is schema.sql itself.
  if [[ "$baseline_blob" != "$schema_blob" ]]; then
    fail "5 the schema baseline is frozen with it" "database/baseline-schema.sql differs from database/schema.sql at HEAD; before go-live a schema change updates both"
  else
    pass "5 the schema baseline is frozen with it" "database/baseline-schema.sql = database/schema.sql"
  fi
else
  # Production is live and a fix came as a migration: the baseline with HEAD's
  # migrations applied must build HEAD's schema.sql, as CI holds every commit to.
  mkdir -p "${WORK}/head"
  rc=0
  git -C "$ROOT" archive HEAD database | tar -x -C "${WORK}/head" || rc=$?
  (( rc == 0 )) && { bash "${SCRIPT_DIR}/ci/check_schema_baseline.sh" "${WORK}/head" > "${WORK}/baseline.out" 2>&1 || rc=$?; }
  if (( rc == 0 )); then
    pass "5 the schema baseline is frozen with it" "the baseline with HEAD's migrations builds database/schema.sql"
  else
    fail "5 the schema baseline is frozen with it" "the baseline with HEAD's migrations does not build database/schema.sql ($(grep -m1 -E 'FAIL|did not apply' "${WORK}/baseline.out" | sed 's/^ *//' || echo "exit ${rc}"))"
  fi
fi

if (( failures > 0 )); then
  cr_unproved "the release candidate: ${failures} claim(s) failed"
  cr_finish
fi
if (( BASELINE_ONLY )); then
  echo "SCHEMA BASELINE OK at ${HEAD_SHA}; claims 1 to 4 were not checked."
  cr_proved "HEAD ${HEAD_SHA} carries the frozen schema baseline"
  cr_unproved "the release candidate itself: --baseline-only reads no tag, cutover log, release gate or staging deploy"
  cr_finish
fi
echo "RELEASE CANDIDATE OK: ${TAG} at ${HEAD_SHA}, in the cutover log, through the release gate, and deployed to staging."
cr_proved "${TAG} at ${HEAD_SHA} is the frozen release candidate: tagged, logged, through the release gate, and on staging"
cr_finish
