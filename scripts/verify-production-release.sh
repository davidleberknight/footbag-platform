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
# Before go-live, CI that has not finished warns rather than refuses.
#
# Usage: bash scripts/verify-production-release.sh [--ci-green]
#   --ci-green  Refuse unfinished CI before go-live too.
#
# Exit: 0 the tree may ship; 1 refused; 2 a bad argument; 3 not proved, because
# a test seam stood in for gh, so every rule may have passed but CI was not asked.

set -euo pipefail

case "${1:-}" in
  -h|--help) sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
if [[ "${1:-}" == "--ci-green" ]]; then CI_GREEN=(--ci-green); shift; fi
[[ -z "${1:-}" ]] || { cr_error "unknown argument '$1'. This script takes only --ci-green."; exit 2; }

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

if (( GATE_OK )) && [[ -n "${FOOTBAG_GH_BIN:-}" ]]; then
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
