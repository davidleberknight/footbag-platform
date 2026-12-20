#!/usr/bin/env bash
# verify-terraform-parity.sh -- staging and production at parity, each applied
# state matching its tree. Reads only.
#
# WHY THIS EXISTS.
#
# Go-live gate OR18 asks for the staging and production Terraform trees to be
# at parity, every divergence removed or asserted with its reason, and gate
# PC5 asks for that audit to be re-run against the applied state. The trees'
# parity is held on every commit by the conventions gate
# (scripts/ci/check_terraform_parity.sh); what a commit cannot show is whether
# the account still holds what each tree says, since a console edit or an
# unapplied change leaves the code at parity and the estate not. So this run
# takes both halves together: the gate over the trees as they stand here, then
# a read-only plan of every tree of each environment, which must find nothing
# pending.
#
# WHAT IT REFUSES TO DO.
#
#   - Pass while either environment has a change pending or a plan fails,
#     whatever the gate said.
#   - Apply anything, or take a state lock: each plan is the --check of
#     scripts/terraform-apply-all.sh.
#
# Usage:
#   bash scripts/verify-terraform-parity.sh
#
# Exit: 0 parity held and nothing pending in either environment; 1 otherwise;
# 2 usage error.
#
# Test seams (CI only; operators never set them), each announced on stderr:
#   VERIFY_PARITY_GATE       replaces scripts/ci/check_terraform_parity.sh
#   VERIFY_PARITY_APPLY_ALL  replaces scripts/terraform-apply-all.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'; this run takes none" >&2; exit 2 ;;
  esac
done

GATE="${VERIFY_PARITY_GATE:-${SCRIPT_DIR}/ci/check_terraform_parity.sh}"
APPLY_ALL="${VERIFY_PARITY_APPLY_ALL:-${SCRIPT_DIR}/terraform-apply-all.sh}"
[[ -n "${VERIFY_PARITY_GATE:-}" ]] \
  && echo "== NOTE: VERIFY_PARITY_GATE replaces the parity gate for this run (${GATE})." >&2
[[ -n "${VERIFY_PARITY_APPLY_ALL:-}" ]] \
  && echo "== NOTE: VERIFY_PARITY_APPLY_ALL replaces terraform-apply-all.sh for this run (${APPLY_ALL})." >&2

echo "== 1. The two trees at parity"
if cr_run "the parity gate" -- bash "$GATE"; then
  cr_proved "every divergence between the staging and production trees is asserted with its reason"
fi

# Each plan runs unwrapped: a plan's output can carry a secret, so it is never
# kept on disk. Its own problems reach this report through the nested report
# file the library exports.
for target in staging production; do
  echo "== 2. ${target}: every tree applied as written (read-only plan)"
  rc=0
  bash "$APPLY_ALL" --target "$target" --check || rc=$?
  case "$rc" in
    0) cr_proved "${target}: every tree plans empty, so the account holds what the code says" ;;
    3) cr_error "${target}: a tree has changes pending (named above), so the applied state is not the tree the parity gate read; apply it with scripts/terraform-apply-all.sh --target ${target}, or find the drift" ;;
    *) cr_error "${target}: the read-only plan failed (exit ${rc}), so the applied state is unread" ;;
  esac
done

cr_finish
