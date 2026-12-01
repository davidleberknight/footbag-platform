#!/usr/bin/env bash
# verify-final-import.sh -- does the member load on a host hold exactly what the
# build's own files say it must (the cutover's row-count reconciliation)?
#
# WHY THIS EXISTS.
#
# After the final member load the cutover asks three things of the loaded
# database before its snapshot is taken: every difference between the delivered
# member data and the accounts loaded is a named, counted exclusion; key columns
# of the loaded accounts match the data they came from; and the migration ledger
# carries exactly one baseline row naming the schema the database was built from.
# The files that explain the load are on this machine and the loaded database is
# on the host, and production member data never leaves AWS, so each side does
# its own half and only counts and digests cross:
#
#   1. legacy_data/member_data_scripts/reconcile_import_counts.py walks the
#      member intake's own files and proves each stage dropped only what a named
#      file records, then states what the database must hold;
#   2. scripts/host-diagnostics.sh --target <env> import-counts reads what the
#      host's database does hold;
#   3. this script compares the two, and the baseline row with this checkout's
#      database/schema.sql.
#
# Run it from the checkout that ran the load, straight after the deploy: the
# intake's files under legacy_data/member_data_scripts/out/ are that build's,
# and the id digest refuses files from any other build.
#
# WHAT IT REFUSES TO DO.
#
#   - Run without a target. Which host it describes is never defaulted.
#   - Read a database here. The host's own read is the only subject.
#   - Print a member id, name or value: only counts and digests are shown.
#
# Read-only on both sides: the reconciler reads files, and the host read opens
# the database read-only.
#
# Usage:
#   bash scripts/verify-final-import.sh --target production
#
# Exit: 0 every claim holds; 1 any claim failed, or an error; 2 a usage error.
#
# Test seams (CI only), each announced on stderr:
#   VERIFY_IMPORT_RECONCILE_BIN  replaces the reconciler run (an executable)
#   VERIFY_IMPORT_DIAG_BIN       replaces scripts/host-diagnostics.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { cr_error "--target requires an argument"; exit 2; }
      TARGET="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) cr_error "unknown argument '$1'"; exit 2 ;;
  esac
done
require_target "$TARGET" staging production || exit 2

DIAG_BIN="${VERIFY_IMPORT_DIAG_BIN:-${SCRIPT_DIR}/host-diagnostics.sh}"
for seam in VERIFY_IMPORT_RECONCILE_BIN VERIFY_IMPORT_DIAG_BIN; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the ${TARGET} database." >&2
done

WORK="$(mktemp -d /tmp/footbag-verify-import.XXXXXX)"
cr_cleanup rm -rf "$WORK"

failures=0
not_reconciled() {
  echo "IMPORT NOT RECONCILED: $1"
  cr_error "$1"
  failures=$((failures + 1))
}

# 1. What the build's files say the load must have left.
rc=0
if [[ -n "${VERIFY_IMPORT_RECONCILE_BIN:-}" ]]; then
  "$VERIFY_IMPORT_RECONCILE_BIN" </dev/null > "${WORK}/expect.out" 2>&1 || rc=$?
else
  # shellcheck source=lib/python-env.sh
  source "${SCRIPT_DIR}/lib/python-env.sh"
  PY="$(footbag_python pipeline fail)" || cr_die "the legacy-data Python environment is missing; the message above names the paths tried"
  (cd "$REPO_ROOT" && PYTHONDONTWRITEBYTECODE=1 "$PY" -I \
    legacy_data/member_data_scripts/reconcile_import_counts.py) </dev/null > "${WORK}/expect.out" 2>&1 || rc=$?
fi
expect() { sed -nE "s/^EXPECT $1=(.*)$/\\1/p" "${WORK}/expect.out" | tail -n 1; }
if (( rc != 0 )); then
  reason="$(sed -nE 's/^NOT RECONCILED: (.*)$/\1/p' "${WORK}/expect.out" | tail -n 1)"
  if [[ -z "$reason" ]]; then
    reason="the member files of this build could not be reconciled (exit ${rc}); run legacy_data/member_data_scripts/reconcile_import_counts.py for its reasons"
  fi
  not_reconciled "$reason"
  cr_unproved "the ${TARGET} member load: the build side does not reconcile, so nothing was compared"
  cr_finish
fi
E_LOADED="$(expect loaded)"
E_IDS="$(expect ids_sha256)"
E_DELIVERED="$(expect delivered)"
E_MERGED="$(expect merged_away)"
E_EXCLUDED="$(expect excluded)"
if [[ ! "$E_LOADED" =~ ^[0-9]+$ || ! "$E_IDS" =~ ^[0-9a-f]{64}$ ]]; then
  not_reconciled "the reconciler reported no expected count or id digest"
  cr_finish
fi

# 2. What the host's database holds.
rc=0
bash "$DIAG_BIN" --target "$TARGET" import-counts </dev/null > "${WORK}/host.out" 2>&1 || rc=$?
host() { sed -nE "s/^$1=(.*)$/\\1/p" "${WORK}/host.out" | tail -n 1; }
if (( rc != 0 )); then
  not_reconciled "the ${TARGET} host's counts could not be read (host-diagnostics exited ${rc}); run bash scripts/host-diagnostics.sh --target ${TARGET} import-counts for its reasons"
  cr_unproved "the ${TARGET} member load: the host was not read"
  cr_finish
fi
H_LOADED="$(host 'IMPORT loaded')"
H_IDS="$(host 'IMPORT ids_sha256')"
H_ROWS="$(host 'LEDGER baseline_rows')"
H_SUM="$(host 'LEDGER baseline_checksum')"
if [[ ! "$H_LOADED" =~ ^[0-9]+$ || ! "$H_IDS" =~ ^[0-9a-f]{64}$ || ! "$H_ROWS" =~ ^[0-9]+$ ]]; then
  not_reconciled "the ${TARGET} host did not report its loaded count, id digest and baseline rows"
  cr_unproved "the ${TARGET} member load: the host's reply was incomplete"
  cr_finish
fi

# 3. The comparison.
if [[ "$H_LOADED" != "$E_LOADED" ]]; then
  not_reconciled "${TARGET} holds ${H_LOADED} loaded accounts; the build expects ${E_LOADED}."
fi
if [[ "$H_IDS" != "$E_IDS" ]]; then
  not_reconciled "the loaded account ids on ${TARGET} differ from the build's."
fi
columns="$(sed -nE 's/^EXPECT col ([a-z0-9_]+)=[0-9a-f]{64}$/\1/p' "${WORK}/expect.out")"
[[ -n "$columns" ]] || not_reconciled "the reconciler reported no spot column digest"
while IFS= read -r col; do
  [[ -n "$col" ]] || continue
  if [[ "$(host "IMPORT col ${col}")" != "$(expect "col ${col}")" ]]; then
    not_reconciled "column ${col} on ${TARGET} differs from the build's."
  fi
done <<< "$columns"
if [[ "$H_ROWS" != 1 ]]; then
  not_reconciled "${TARGET} carries ${H_ROWS} schema baseline rows; exactly one is expected."
else
  schema_sum="$(sha256sum "${REPO_ROOT}/database/schema.sql" | cut -d' ' -f1)"
  if [[ "$H_SUM" != "$schema_sum" ]]; then
    not_reconciled "the schema baseline on ${TARGET} is not this checkout's database/schema.sql."
  fi
fi

if (( failures > 0 )); then
  cr_unproved "the ${TARGET} member load: ${failures} claim(s) failed"
  cr_finish
fi
echo "IMPORT RECONCILED: ${H_LOADED} old accounts loaded on ${TARGET}: ${E_DELIVERED} delivered, ${E_MERGED} merged away, ${E_EXCLUDED} excluded by named rule; ids, spot columns and the schema baseline row match."
cr_proved "the ${TARGET} member load holds exactly the accounts and spot values the build's files account for, with one baseline row for this schema"
cr_finish
