#!/usr/bin/env bash
# scripts/verify-production-release.sh -- may this tree ship to production?
#
# The production release rules, asked on demand: would a production deploy of
# this tree be allowed right now? Every production deploy checks the same rules
# (scripts/lib/production-release-gate.sh) and refuses on the same findings, so
# this is a preview of that answer, listing each refusal with what to do about it.
#
# What a production release has, in order:
#   1. The change is committed, pushed to main, and CI's "Type-check and test"
#      check is green on every run for that commit; that green tick is the test
#      proof, since CI and the local run carry the same tests.
#   2. This check passes; then bash deploy_to_aws.sh --target production
#   3. After the deploy, the read-only browser check against production:
#        npm run test:deployed -- --target production
#
# Staging is no part of this: what staging runs, and whether the staging checks
# passed, have no bearing on a production release.
#
# Read-only: it changes nothing anywhere apart from fetching main into this
# repository's origin/main. It never prompts, so it runs where no terminal is
# attached; it reads CI through a signed-in gh, and a question it cannot answer
# is a refusal.
#
# Before go-live, CI that has not finished warns rather than refuses, until the
# cutover log names the first release-candidate tag: from that freeze on, every
# production deploy waits for CI to finish green.
#
# Usage: bash scripts/verify-production-release.sh [--ci-green] [--launch]
#   --ci-green  Refuse unfinished CI before go-live too.
#   --launch    Also ask what the launch deploy (deploy_to_aws.sh --target
#               production --launch-release) asks: that HEAD is the commit of
#               the last tag the cutover log certifies, and that pass 3's record
#               still proves it. Asked before the notice window opens, so a
#               refusal shows before anything is paused or published.
#
# Exit: 0 the tree may ship; 1 refused; 2 a bad argument; 3 not proved, because
# a test seam stood in for gh, so every rule may have passed but CI was not asked.

set -euo pipefail

case "${1:-}" in
  -h|--help) sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# Every refusal and warning the rules raise is listed once at the end, so a
# failure in a long sitting names its reason rather than a bare exit status.
# shellcheck source=scripts/lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=scripts/lib/production-release-gate.sh
source "${REPO_ROOT}/scripts/lib/production-release-gate.sh"

CI_GREEN=()
LAUNCH=0
while (( $# )); do
  case "$1" in
    --ci-green) CI_GREEN=(--ci-green) ;;
    --launch)   LAUNCH=1 ;;
    *) cr_error "unknown argument '$1'. This script takes only --ci-green and --launch."; exit 2 ;;
  esac
  shift
done

# The standalone check honours the test seams, announced, so its suite can drive
# it; the deploys never do.
[[ -n "${FOOTBAG_GH_BIN:-}" ]] \
  && cr_unproved "the CI result: a test seam (FOOTBAG_GH_BIN) stood in for gh"

# The rules leave what they found in PRG_BLOCKERS and PRG_WARNINGS; each becomes
# an error or a warning here, so the exit follows from the list.
if production_release_gate_require "$REPO_ROOT" --allow-seams "${CI_GREEN[@]+"${CI_GREEN[@]}"}"; then
  GATE_OK=1
else
  GATE_OK=0
fi
for blocker in "${PRG_BLOCKERS[@]+"${PRG_BLOCKERS[@]}"}"; do cr_error "$blocker"; done
for warning in "${PRG_WARNINGS[@]+"${PRG_WARNINGS[@]}"}"; do cr_warn "$warning"; done

# The launch deploy's own question, asked the way it asks it, so a release it
# would refuse is found before the notice window opens.
LAUNCH_OK=1
if (( LAUNCH )); then
  if ! rc_launch_release "$REPO_ROOT" "${REPO_ROOT}/footbag_private_repo/cutover/CUTOVER_LOG.md"; then
    cr_error "this is not the release the launch ships: ${RC_LAUNCH_REFUSAL}"
    LAUNCH_OK=0
  elif cr_run "pass 3 still proves the launch release" -- bash "${REPO_ROOT}/scripts/production-readiness-sitting.sh" \
         --target production --pass 3 --lapsed-since "refs/tags/${RC_LAUNCH_TAG}"; then
    cr_proved "the launch release: HEAD is ${RC_LAUNCH_TAG}, the last certified tag, and pass 3's record proves it"
  else
    LAUNCH_OK=0
  fi
fi

if (( ! LAUNCH_OK )); then
  :
elif (( GATE_OK )) && [[ -n "${FOOTBAG_GH_BIN:-}" ]]; then
  # Every rule passed, but CI's answer came from the stand-in, so nothing here
  # says this tree may ship: the run ends not proved, never as a pass a caller
  # could take for the real one.
  echo "SYNTHETIC: the release rules passed with a stand-in for gh; CI was not asked."
  cr_finish_with 3 SYNTHETIC
elif (( GATE_OK )); then
  echo "PASS: this tree may ship to production."
  if (( PRG_CI_GREEN )); then
    cr_proved "this tree may ship to production: it is clean, its origin is ${PRODUCTION_RELEASE_CANONICAL_SLUG}, main contains its HEAD, and CI's \"${PRODUCTION_RELEASE_CI_CHECK}\" check succeeded on every run for that commit"
  else
    cr_proved "this tree may ship to production before go-live: it is clean, its origin is ${PRODUCTION_RELEASE_CANONICAL_SLUG}, and main contains its HEAD"
    cr_unproved "the CI result: the check has not finished for this commit"
  fi
  cr_unproved "that the release works once deployed: after the deploy, npm run test:deployed -- --target production checks it"
elif (( ${#PRG_BLOCKERS[@]} == 0 )); then
  cr_error "the release rules refused this tree without naming a rule"
fi
cr_finish
