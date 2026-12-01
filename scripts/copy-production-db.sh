#!/usr/bin/env bash
# copy-production-db.sh
#
# Builds a copy of a host's live database on that host, with every credential
# and payment-provider identifier removed and everything else kept, member
# personal data included. Once production is live, every non-production
# database is such a copy of production, and every migration is rehearsed on a
# fresh one before it runs on production; before then a copy can be made on
# either host to prove the mechanism.
#
# WHAT IT DOES.
#
#   1. Proves the host it reached records the environment it was asked for.
#   2. On production, states what it does and takes the typed APPLY at this
#      terminal; it refuses to run there without one.
#   3. Over one ssh session, runs the copy builder once in a throwaway web
#      container on the host. The builder takes an online backup of the live
#      database, so the site keeps serving, and builds the copy table by table
#      from it, following the column register. It refuses a snapshot holding
#      any table or column the register does not name, and refuses to finish
#      unless the copy passes its integrity, foreign-key and residue checks.
#   4. Replaces the previous copy on the host in one rename, only after a clean
#      build. A refused or interrupted run leaves the previous copy as it was.
#
# WHAT IT DOES NOT DO. It changes nothing in the live database, and unstripped
# data never leaves the host. Only with --to-staging, and only from production,
# does the stripped copy leave it: uploaded to staging-copy/ in production's
# snapshot bucket, which keeps it two days, for restore-db.sh --production-copy
# to install on staging. Nothing else can read that prefix.
#
# WHAT IT REFUSES.
#
#   - A target it was not given, or a host that records a different one.
#   - On production, a run nobody confirmed at a terminal.
#   - A host with too little free space for a snapshot, a build and the
#     previous copy at once.
#   - --to-staging on any target but production, or from a host whose snapshot
#     bucket is not production's.
#
# Usage. The host sudo password is read from stdin, line 1. Which file holds it
# follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt   ~/AWS/AWS_OPERATOR_PRODUCTION.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/copy-production-db.sh --target staging
#   < ~/AWS/AWS_OPERATOR_PRODUCTION.txt bash scripts/copy-production-db.sh --target production
#   < ~/AWS/AWS_OPERATOR_PRODUCTION.txt bash scripts/copy-production-db.sh --target production --to-staging
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

TARGET=""
TO_STAGING=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --to-staging)
      TO_STAGING=1
      shift
      ;;
    --help|-h)
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1' (try --help)" >&2
      exit 2
      ;;
  esac
done

# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
require_target "$TARGET" staging production || exit 2
if (( TO_STAGING )) && [[ "$TARGET" != production ]]; then
  echo "ERROR: --to-staging is a production run only: a copy goes from production to staging." >&2
  exit 2
fi

SSH_ALIAS="footbag-${TARGET}"
REMOTE_HALF="${SCRIPT_DIR}/internal/copy-production-db-remote.sh"
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote half: $REMOTE_HALF"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"

require_ssh_alias "$SSH_ALIAS" || exit 1
require_operator_stdin "scripts/copy-production-db.sh --target ${TARGET}" \
  "$SSH_ALIAS" "$TARGET" || exit 1
require_host_is "$SSH_ALIAS" "$TARGET" || exit 1

if [[ "$TARGET" == "production" ]]; then
  echo ""
  echo "About to build a copy of production's live database on ${SSH_ALIAS}, in the"
  echo "database directory, replacing any previous copy there. The live database is"
  echo "only read, through an online backup, and the site keeps serving. The copy"
  echo "keeps members' personal data and drops every credential and payment-provider"
  if (( TO_STAGING )); then
    echo "identifier. The finished copy is then uploaded to staging-copy/ in production's"
    echo "snapshot bucket, which keeps it two days, for staging to install."
  else
    echo "identifier. Nothing leaves the host."
  fi
  echo ""
  confirm_from_tty "Type 'APPLY' to build the copy on ${TARGET}: " "APPLY" \
    || cr_die "not confirmed; nothing was built"
fi

echo "== building a copy of the ${TARGET} database on ${SSH_ALIAS} =="
send_copy() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'COPY_TO_STAGING=%q\n' "$TO_STAGING"
    cat "$REMOTE_REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$SSH_ALIAS" 'sudo -k -S -p "" bash'
}
if ! cr_run_marked "copy build on ${SSH_ALIAS}" -- send_copy || (( ${#CR_ERRORS[@]} )); then
  cr_unproved "a copy of the ${TARGET} database: the build was refused or did not finish, and any previous copy is unchanged"
  cr_finish
fi
cr_proved "a copy of the ${TARGET} database is built on ${SSH_ALIAS}, with integrity, foreign keys and every residue check clean (the builder's own checks)"
if (( TO_STAGING )); then
  cr_proved "the copy is uploaded under staging-copy/ in production's snapshot bucket, its stored size and SHA-256 read back equal to the file sent"
  cr_unproved "the copy on staging: install it with restore-db.sh --target staging --production-copy"
else
  cr_unproved "the copy on any other environment: this run moves nothing off ${SSH_ALIAS}"
fi
cr_finish
