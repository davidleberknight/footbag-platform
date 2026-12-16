#!/usr/bin/env bash
# install-backup-timer.sh
#
# Install and start the footbag-backup systemd pair on a deployed Lightsail
# host: the 5-minute SQLite snapshot producer (footbag-backup.service, which
# runs /srv/footbag/scripts/backup-db.sh; the deploy rsync puts that script
# on the host) and the timer that drives it. The weekly restore-test pair
# (footbag-restore-test.service and its timer) is installed and enabled with
# them. Runs from the operator
# workstation over ssh; the one-time unit install is the only host-side step
# the deploy pipeline does not already cover.
#
# After installation the backup service and the restore test are each started
# once immediately, so a missing
# prerequisite (BACKUP_S3_BUCKET unset in /srv/footbag/env, sqlite3 or aws
# CLI absent) fails loudly here instead of silently on the first timer tick.
#
# Sudo pattern: the shared wire. The sudo password is line one of the ssh
# stdin stream, both unit files follow as base64 assignments, and the root-side
# body is cat'd onto the same stream. Nothing secret reaches an argument list,
# no terminal is involved, and every privileged step runs in one elevated shell.
# The units travel in the pipe rather than by scp, so the host never holds a
# staging directory and there is nothing to clean up after a failure.
#
# Usage. --dry-run needs no password. On staging the sudo password is read from
# stdin, line 1, and which file holds it follows the account the alias connects
# as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs. On
# production the password is asked for once at the terminal, or handed on by a
# calling run such as the bootstrap:
#
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/install-backup-timer.sh --target staging
#   bash scripts/install-backup-timer.sh --target production
#   scripts/install-backup-timer.sh --target staging --dry-run
#
# After the first two scheduled runs emit the BackupAgeMinutes metric, turn the
# backup alarms on with scripts/set-terraform-gate.sh --gate enable_backup_alarm,
# so they go live against flowing data (arming them
# earlier pages immediately: the staleness alarm treats missing data as
# breaching).
set -euo pipefail

# One closing report for the whole run, the host's half included: the remote
# half marks each of its problems on the stream, the first backup run's failure
# and retry lines among them, and the send below folds them into this report.
# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

TARGET=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      # Bounded by the first `set -eu` rather than a line number, so editing
      # the header cannot silently truncate the help text.
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

# Sourced here rather than further down, because the target check below lives in
# it and a validation that runs after half the script has already read the
# target is not a validation.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

require_target "$TARGET" staging production || exit 2

SSH_ALIAS="footbag-$TARGET"

UNIT_SERVICE="ops/systemd/footbag-backup.service"
UNIT_TIMER="ops/systemd/footbag-backup.timer"
# The weekly restore test of the newest DR copy travels with the backup units.
RESTORE_TEST_SERVICE="ops/systemd/footbag-restore-test.service"
RESTORE_TEST_TIMER="ops/systemd/footbag-restore-test.timer"
for unit in "$UNIT_SERVICE" "$UNIT_TIMER" "$RESTORE_TEST_SERVICE" "$RESTORE_TEST_TIMER"; do
  if [[ ! -f "$unit" ]]; then
    echo "ERROR: $unit not found (run from the project root)" >&2
    exit 2
  fi
done

REMOTE_HALF="${SCRIPT_DIR}/internal/install-backup-timer-remote.sh"

if (( DRY_RUN )); then
  echo "== dry run: install footbag-backup units on $TARGET (ssh alias: $SSH_ALIAS) =="
  echo ""
  echo "Would run, in order:"
  if [[ "$TARGET" == "production" ]]; then
    echo "  1. Ask for the sudo password at the terminal, or take it handed on"
  else
    echo "  1. Read the sudo password from stdin, line 1"
  fi
  echo "  2. Pipe it, both unit files as base64 assignments, and the root-side"
  echo "     body (${REMOTE_HALF#"$SCRIPT_DIR"/}) into one ssh session"
  echo "  3. That body installs the backup and restore-test units, reloads systemd,"
  echo "     enables both timers, runs the backup and the restore test once, and"
  echo "     prints the status and journal tail"
  echo ""
  echo "Nothing is staged on the host, so nothing needs cleaning up afterwards."
  echo ""
  echo "Follow-up after two BackupAgeMinutes datapoints:"
  echo "  bash scripts/set-terraform-gate.sh --target $TARGET --gate enable_backup_alarm --state on"
  cr_unproved "anything on the host: a dry run connects to nothing"
  cr_finish
fi

require_operator_stdin "scripts/install-backup-timer.sh --target $TARGET" \
  "$SSH_ALIAS" "$TARGET" || exit 1
# Operator-only preflight: a plain message on a machine without the deploy
# alias (a tester workstation), rather than a raw ssh resolution error at the
# first remote step. It follows the credential guard, as in every sibling
# script, so a run refused for a missing credential says so wherever it runs.
# Below the --dry-run exit, whose contract is a hermetic command plan with no
# host contact and no local ssh-config requirement.
require_ssh_alias "$SSH_ALIAS" || exit 1
require_host_is "$SSH_ALIAS" "$TARGET" || exit 1

REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote half: $REMOTE_HALF"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"

echo "== installing footbag-backup units on $TARGET (ssh alias: $SSH_ALIAS) =="
echo ""

UNIT_SERVICE_B64="$(base64 -w0 < "$UNIT_SERVICE")"
UNIT_TIMER_B64="$(base64 -w0 < "$UNIT_TIMER")"
RESTORE_TEST_SERVICE_B64="$(base64 -w0 < "$RESTORE_TEST_SERVICE")"
RESTORE_TEST_TIMER_B64="$(base64 -w0 < "$RESTORE_TEST_TIMER")"

# The client is the one the host check above used, so the install goes where the
# confirmed session went. Only marked lines are read: the half's output is
# systemd's and the journal's, whose ordinary lines carry words the default
# grammar would take for problems.
send_install() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'UNIT_SERVICE_B64=%q\n' "$UNIT_SERVICE_B64"
    printf 'UNIT_TIMER_B64=%q\n'   "$UNIT_TIMER_B64"
    printf 'RESTORE_TEST_SERVICE_B64=%q\n' "$RESTORE_TEST_SERVICE_B64"
    printf 'RESTORE_TEST_TIMER_B64=%q\n'   "$RESTORE_TEST_TIMER_B64"
    cat "$REMOTE_REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$SSH_ALIAS" 'sudo -k -S -p "" bash'
}
# Judged by both the half's exit and the errors it marked, so a half that marked
# an error and then exited zero still fails here, and no success line follows.
if ! cr_run_marked "unit install on ${SSH_ALIAS}" -- send_install \
     || (( ${#CR_ERRORS[@]} )); then
  echo "" >&2
  echo "Unit install, first backup run or first restore test failed on $SSH_ALIAS; the closing report below names every error." >&2
  echo "Common causes:" >&2
  if [[ "$TARGET" == "production" ]]; then
    echo "  - the password typed or handed on is not the host sudo password" >&2
  else
    echo "  - the credential file's first line is not the host sudo password" >&2
  fi
  echo "  - BACKUP_S3_BUCKET unset in /srv/footbag/env (backup-db.sh refuses to run)" >&2
  echo "  - sqlite3 or aws CLI missing on the host" >&2
  echo "  - /srv/footbag/scripts/backup-db.sh or restore-test.sh absent (no deploy has shipped it yet)" >&2
  cr_unproved "footbag-backup.timer active on ${TARGET} with a first snapshot uploaded"
  cr_finish
fi
cr_proved "footbag-backup.timer is active on ${TARGET} and its first run succeeded (the host half's checks)"
cr_unproved "the backup alarms: they go live only once scripts/set-terraform-gate.sh turns enable_backup_alarm on"
cr_unproved "the restore-test alarm: it goes live only once a restore test has passed and scripts/set-terraform-gate.sh turns enable_restore_test_alarm on"

echo ""
echo "== footbag-backup.timer installed and active on $TARGET =="
echo ""
echo "Next step: after the timer has run at least twice (BackupAgeMinutes flowing"
echo "in CloudWatch namespace Footbag/$TARGET), arm the backup alarms:"
echo "  bash scripts/set-terraform-gate.sh --target $TARGET --gate enable_backup_alarm --state on"
cr_finish
