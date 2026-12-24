#!/usr/bin/env bash
# fetch-public-snapshot.sh
#
# Downloads the public snapshot: a database of the site's public content
# (events, results, clubs, news, records, the freestyle dictionary, curated
# media) with no member's data in it, for running the site on this computer.
# scripts/install-public-snapshot.sh then makes it the local database.
#
# WHAT IT DOES.
#
#   1. Proves the host it reached records itself as staging, and takes the typed
#      APPLY at this terminal.
#   2. Over one ssh session, builds the snapshot on staging from the newest copy
#      of production in AWS. The build keeps only what a visitor who is not
#      signed in can read, and refuses to finish if any member's row, credential
#      or payment identifier is in the result.
#   3. Receives the file on that same session, checks it is whole and is a public
#      snapshot, and puts it at
#      ~/footbag-project-dev/public-site-data/footbag-public.db, replacing the
#      one before it.
#
# WHAT IT NEEDS FIRST. A copy of production in AWS, which is kept for two days:
#   bash scripts/copy-production-db.sh --target production --to-staging
# and a release on staging that includes the snapshot builder.
#
# WHAT IT DOES NOT DO. It runs nothing on production, changes nothing on the
# staging site and its database, stores nothing new in AWS, and does not touch
# the local database. The snapshot is never committed and never published.
#
# Usage. The host sudo password is read from stdin, line 1, from the file that
# follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/fetch-public-snapshot.sh
#
# Flags:
#   -h, --help   This text.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/public-snapshot.sh
source "${SCRIPT_DIR}/lib/public-snapshot.sh"

# The copy of production it reads is staging's, so staging is the only host.
SSH_ALIAS="footbag-staging"
REMOTE_HALF="${SCRIPT_DIR}/internal/build-public-snapshot-remote.sh"
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
for file in "$REMOTE_HALF" "$REMOTE_REPORT_LIB"; do
  [[ -r "$file" ]] || cr_die "missing remote half: ${file}"
done
command -v sqlite3 >/dev/null 2>&1 || cr_die "sqlite3 is not installed; it checks the file that arrives"

DEST="$(public_snapshot_file)"
public_snapshot_folder_ready || cr_die "the download folder cannot be used; nothing was built"

require_ssh_alias "$SSH_ALIAS" || exit 1
require_operator_stdin "scripts/fetch-public-snapshot.sh" "$SSH_ALIAS" staging || exit 1
require_host_is "$SSH_ALIAS" staging || exit 1

echo ""
echo "About to build the public snapshot on ${SSH_ALIAS} from the newest copy of"
echo "production, and save it on this computer as"
echo "  ${DEST}"
if [[ -e "$DEST" ]]; then
  echo "replacing the one fetched $(date -r "$DEST" '+%Y-%m-%d %H:%M')."
fi
echo "It holds public content only. The staging site keeps serving."
echo ""
confirm_from_tty "Type 'APPLY' to build and download it: " "APPLY" \
  || cr_die "not confirmed; nothing was built"

# In the destination folder, so the last step is one rename.
work="$(mktemp -d "$(public_snapshot_dir)/.incoming.XXXXXX")"
cr_cleanup rm -rf -- "$work"

send_build() {
  {
    printf '%s\n' "$SUDO_PASS"
    cat "$REMOTE_REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$SSH_ALIAS" 'sudo -k -S -p "" bash'
}
echo "== building the public snapshot on ${SSH_ALIAS}"
if ! cr_run_marked "snapshot build on ${SSH_ALIAS}" -- send_build > "${work}/stream" || (( ${#CR_ERRORS[@]} )); then
  cr_unproved "the public snapshot: the build was refused or did not finish, and any file fetched before is unchanged"
  cr_finish
fi

read -r want_sha want_bytes < "${work}/stream" || [[ $? == 1 ]]
tail -n +2 "${work}/stream" > "${work}/snapshot.db.gz"
if [[ "$(sha256sum "${work}/snapshot.db.gz" | cut -d' ' -f1)" != "$want_sha" ]]; then
  cr_die "the file did not arrive whole ($(stat -c '%s' "${work}/snapshot.db.gz") of ${want_bytes:-?} bytes); any file fetched before is unchanged. Run this again."
fi
gunzip "${work}/snapshot.db.gz" || cr_die "the file did not decompress; any file fetched before is unchanged"
public_snapshot_check "${work}/snapshot.db" || cr_die "the file is not a public snapshot; any file fetched before is unchanged"

mv -f -- "${work}/snapshot.db" "$DEST"
echo "Saved ${DEST} ($(stat -c '%s' "$DEST") bytes)."
echo "Make it the local database with: bash scripts/install-public-snapshot.sh"
cr_proved "${DEST} arrived whole, is undamaged, and holds no account but the system member's"
cr_unproved "the local database: this run does not change it"
cr_finish
