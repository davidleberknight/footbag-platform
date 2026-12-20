#!/usr/bin/env bash
# verify-data-rights.sh
#
# Proves on staging that a member can take their data and leave: in a real
# browser, a member linked to a past player downloads their data as a JSON file
# and deletes the account, the old sign-in is then refused, and the player's
# name in an old event result opens the history page instead of the member page.
# The route tests prove each page; only a run against the deployed site shows
# the download, the session and the front door working together.
#
# Staging only. It builds an account on a real past player's record and deletes
# it, through a test sign-in route production does not have, so a production
# run is refused.
#
# What it changes: one old account on staging that nobody had claimed is
# claimed by a test account, which is then deleted. That record stays used
# until staging's database is rebuilt, so each run takes another.
#
# What it refuses or fails on:
#   - a target other than staging; there is no default
#   - a host that does not confirm it is staging
#   - no unclaimed past player left on staging
#   - an account on the record that does not sign in as the test account this
#     run builds: it may be a person's, so nothing is deleted
#   - any of the four checks failing
#
# Usage:
#   bash scripts/verify-data-rights.sh --target staging
#   bash scripts/verify-data-rights.sh --target staging --record <id>
#
#   --record  the old account to use, in place of one this run picks: the id an
#             earlier run printed, to finish a run that stopped before the
#             deletion.
#
# Exits 0 when every check holds, 1 when any fails, 2 on invalid invocation.
#
# Test seams, announced on stderr when set: VERIFY_DATA_RIGHTS_BASE_URL supplies
# the address instead of asking the host, VERIFY_DATA_RIGHTS_DIAGNOSTICS replaces
# scripts/host-diagnostics.sh, and VERIFY_DATA_RIGHTS_BROWSER replaces the
# browser run.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""
RECORD=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    --record)
      [[ "${2:-}" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "ERROR: --record takes an old account's id" >&2; exit 2; }
      RECORD="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

if [[ "$TARGET" == "production" ]]; then
  echo "ERROR: this deletes an account it builds on a past player's record, so it runs on staging only." >&2
  exit 2
fi
require_target "$TARGET" staging || exit 2

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

for seam in VERIFY_DATA_RIGHTS_BASE_URL VERIFY_DATA_RIGHTS_DIAGNOSTICS VERIFY_DATA_RIGHTS_BROWSER; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
DIAGNOSTICS="${VERIFY_DATA_RIGHTS_DIAGNOSTICS:-${SCRIPT_DIR}/host-diagnostics.sh}"
BROWSER=("${REPO_ROOT}/node_modules/.bin/tsx" "${SCRIPT_DIR}/internal/verify-data-rights-browser.ts")
[[ -n "${VERIFY_DATA_RIGHTS_BROWSER:-}" ]] && BROWSER=("$VERIFY_DATA_RIGHTS_BROWSER")

BASE="${VERIFY_DATA_RIGHTS_BASE_URL:-}"
if [[ -z "$BASE" ]]; then
  host_address_for "$TARGET" || cr_die "the staging host did not confirm itself and its address"
  BASE="$HOST_ADDRESS"
fi

if [[ -z "$RECORD" ]]; then
  echo "== Choosing an unclaimed past player on staging"
  listed="$(bash "$DIAGNOSTICS" --target "$TARGET" claimable-player)" \
    || cr_die "no past player could be chosen: ${listed##*$'\n'}"
  RECORD="$(sed -n 's/^CLAIMABLE \([A-Za-z0-9_-]\{1,64\}\)$/\1/p' <<<"$listed")"
  [[ -n "$RECORD" && "$RECORD" != *$'\n'* ]] || cr_die "the host named no past player to use"
fi

echo "== In a browser at ${BASE}, on old account ${RECORD}"
if ! cr_run "the data-rights check on old account ${RECORD}" -- "${BROWSER[@]}" "$BASE" "$RECORD"; then
  cr_error "the data-rights check on old account ${RECORD} failed. If nothing was deleted, finish it with --record ${RECORD}"
  exit 1
fi
cr_proved "a member's data download, account deletion, refused sign-in and history link, in a browser on staging (old account ${RECORD})"
cr_finish
