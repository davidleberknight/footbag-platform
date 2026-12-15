#!/usr/bin/env bash
# rotate-host-password.sh -- replace the shared host account's sudo password on
# one environment's host, and prove the host accepts the new one and refuses the
# old one.
#
# The shared account (footbag) authorizes sudo with one password per
# environment. The vault holds both. Staging's is also filed in each holder's
# credential file; production's is never filed, and is typed at the terminal.
# Rotating it, for cause or when a holder leaves, is otherwise a hand session on
# the host. This does it over the same sudo wire every host script uses: the
# current password is line one of the ssh stream, the new one travels as a
# shell-quoted assignment behind it, and chpasswd reads it on stdin as root.
# Neither password reaches any command line on either machine.
#
# What it does:
#   1. Takes the current password: on staging from stdin, line 1; on production
#      typed at the terminal (or handed on by a calling run).
#   2. Confirms the host it reached records the environment it was asked for,
#      which also proves the host accepts the current password.
#   3. Asks the operator for the new password, typed twice at the terminal and
#      never shown. Entries that differ, an empty one, or the current password
#      again stop the run with nothing changed.
#   4. Asks the operator to record it in the vault, and the old one, dated, in
#      the entry's notes, before anything changes on the host.
#   5. After the typed APPLY, changes the password in one ssh session.
#   6. Proves the change: the host's sudo accepts the new password and refuses
#      the old one.
#   7. On staging only, replaces the credential file the account's rule selects
#      with the new password, atomically and through any link. Production writes
#      no file.
#
# What it refuses:
#   - a target it was not given; there is no default.
#   - an alias that connects as a named account: a dev-and-tester's own password
#     is theirs to change, through their onboarding, and never from here.
#   - to start without a terminal: the new password is typed only there.
#   - a host that does not record the environment asked for, or does not accept
#     the current password, before anything changes.
#   - a new password that is empty, differs between its two entries, is the
#     current one, or contains a colon (chpasswd splits on it).
#   - to change anything without the typed APPLY. There is no flag to skip it.
#
# If the change or its proof fails, nothing is reverted: the run asks the host
# which password it now accepts and reports that. The vault already holds the
# new password by then, so where the host kept the old one the closing text says
# to restore the old value from the vault notes. A re-run rotates again, which
# is harmless.
#
# Usage. Staging reads the current sudo password from stdin, line 1, out of the
# shared account's credential file; production asks for it at the terminal:
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/rotate-host-password.sh --target staging
#   bash scripts/rotate-host-password.sh --target production
#
# Test seams (CI only; operators never set these), each announced on stderr:
# FOOTBAG_HOST_SSH_BIN replaces the ssh client (scripts/lib/host-env-remote.sh).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/secret-file.sh
source "${SCRIPT_DIR}/lib/secret-file.sh"

TARGET=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2

# One closing report from here on. Sourced after the usage checks, so a usage
# error keeps its plain exit 2.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# The staging file's temp copy, if one is made, is destroyed however the run
# ends; once it has been renamed onto the file this is a no-op.
cr_cleanup secret_file_sweep

ALIAS="footbag-${TARGET}"
REMOTE_HALF="${SCRIPT_DIR}/internal/rotate-host-password-remote.sh"
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote half: $REMOTE_HALF"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"

require_ssh_alias "$ALIAS" || exit 1
require_operator_stdin "scripts/rotate-host-password.sh --target ${TARGET}" "$ALIAS" "$TARGET" || exit 1
if [[ "$OPERATOR_CREDENTIAL_ACCOUNT" != "$OPERATOR_SHARED_ACCOUNT" ]]; then
  cr_die "${ALIAS} connects as '${OPERATOR_CREDENTIAL_ACCOUNT}', a named account; this rotates the shared account ${OPERATOR_SHARED_ACCOUNT}'s password only. Nothing was changed."
fi
# Checked before any session: the new password is typed only at the terminal.
terminal_present \
  || cr_die "no terminal: the new password is typed at the terminal, so this runs from an interactive shell. Nothing was changed."
require_host_is "$ALIAS" "$TARGET" \
  || cr_die "${ALIAS} did not confirm it is ${TARGET} with the current password; nothing was changed"
cr_proved "${ALIAS} records ${TARGET} and accepted the current password"
OLD_PASS="$SUDO_PASS"

# The operator chooses the new password and types it twice at the terminal,
# never echoed. Two entries that differ, an empty one, or the current password
# again stop the run with nothing changed.
{
  echo ""
  echo "Choose the new sudo password for ${OPERATOR_SHARED_ACCOUNT} on the ${TARGET} host."
  echo "  Rules: any characters except a colon (:); not empty; not the current password."
  echo "  It is typed twice and never shown."
  echo ""
} > /dev/tty
tty_discard_pending
printf 'New sudo password for %s on the %s host (not shown): ' "$OPERATOR_SHARED_ACCOUNT" "$TARGET" > /dev/tty
NEW_PASS=""
IFS= read -rs NEW_PASS < /dev/tty || NEW_PASS=""
echo "" > /dev/tty
printf 'Type it again (not shown): ' > /dev/tty
TYPED_AGAIN=""
IFS= read -rs TYPED_AGAIN < /dev/tty || TYPED_AGAIN=""
echo "" > /dev/tty
if [[ -z "$NEW_PASS" ]]; then
  TYPED_AGAIN=""
  cr_die "the new password was empty; nothing was changed"
fi
if [[ "$NEW_PASS" != "$TYPED_AGAIN" ]]; then
  NEW_PASS=""
  TYPED_AGAIN=""
  cr_die "the two entries of the new password differ; nothing was changed"
fi
TYPED_AGAIN=""
if [[ "$NEW_PASS" == "$OLD_PASS" ]]; then
  NEW_PASS=""
  cr_die "the new password is the current one; nothing was changed"
fi
# chpasswd reads "account:password" and splits at the colon, so the host half
# refuses one; refused here too, before the vault is edited.
if [[ "$NEW_PASS" == *:* ]]; then
  NEW_PASS=""
  cr_die "the new password contains a colon, which the host's password tool cannot take; choose one without. Nothing was changed"
fi
cr_proved "the new password was typed twice and matched"

# Set once the change has been sent, cleared once the host's answer is known:
# an interrupt in between says which passwords the host may now accept.
SENT=0
say_if_interrupted() {
  (( SENT )) || return 0
  {
    echo "The run stopped after the new password was sent. The host may accept the new"
    echo "password, now in the vault, or the old one, dated in the vault notes."
  } > /dev/tty
}
cr_cleanup say_if_interrupted

# sudo_answers <password>: 0 when the host's sudo accepts it, 1 when it refuses
# it, 255 when the host was not reached, which says nothing about the password.
sudo_answers() {
  local rc=0
  printf '%s\n' "$1" | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" -v' >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    255) return 255 ;;
    *) return 1 ;;
  esac
}

# The vault is written before the host is, so the host never takes a password
# nobody holds.
{
  echo ""
  echo "Record the new password in the vault now, before anything changes on the host:"
  echo "  - in the ${TARGET} host sudo entry, replace the password with the new one;"
  echo "  - move the old password into that entry's notes, dated today. Keep it there"
  echo "    for at least 7 days, and for as long as any manual instance snapshot older"
  echo "    than this rotation exists: a host restored from a snapshot taken before"
  echo "    today accepts only the old password."
  echo ""
} > /dev/tty

echo ""
echo "About to replace the sudo password of ${OPERATOR_SHARED_ACCOUNT} on the ${TARGET} host (${ALIAS})."
if [[ "$TARGET" == "staging" ]]; then
  echo "  Once the host accepts the new password, it replaces the old one in"
  echo "  ${OPERATOR_CREDENTIAL_DISPLAY}. Every other holder of that file needs the new value."
else
  echo "  No file is written: the production password is typed at the terminal, and"
  echo "  the vault already holds the new value."
fi
echo ""
if ! confirm_from_tty "Type 'APPLY' to replace the password: " "APPLY"; then
  NEW_PASS=""
  echo "Not confirmed; nothing was changed on the host. The vault now holds a password" >&2
  echo "the host does not accept: restore the old one, dated in the vault notes." >&2
  cr_unproved "the password rotation: not confirmed, and nothing was changed"
  cr_finish_with 1 ABORTED
fi

send_change() {
  {
    printf '%s\n' "$OLD_PASS"
    printf 'RHP_NEW=%q\n' "$NEW_PASS"
    printf 'RHP_ACCOUNT=%q\n' "$OPERATOR_SHARED_ACCOUNT"
    cat "$REMOTE_REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
}
SENT=1
CHANGE_OK=1
cr_run_marked "password change on ${ALIAS}" -- send_change || CHANGE_OK=0

# The verdict is what the host's sudo accepts now, whatever the session above
# reported: a session cut off after chpasswd changed the password as surely as
# one that finished.
RESTORE_VAULT="The vault now holds a password the host does not accept: restore the old one, dated in the vault notes, as the entry's password."
NEW_RC=0
sudo_answers "$NEW_PASS" || NEW_RC=$?
OLD_RC=0
sudo_answers "$OLD_PASS" || OLD_RC=$?
SENT=0
if (( NEW_RC != 0 )); then
  NEW_PASS=""
  OLD_PASS=""
  if (( NEW_RC == 1 && OLD_RC == 0 )); then
    cr_error "the host still accepts the old password and refuses the new one: the password was not changed. ${RESTORE_VAULT}"
  elif (( NEW_RC == 1 && OLD_RC == 1 )); then
    cr_error "${ALIAS}'s sudo accepts neither the new password nor the old one, so the change may have half-applied and no password on record reaches root there. Recover through the break-glass route: bash scripts/host-break-glass.sh --target ${TARGET} --reason \"<why>\". The vault holds the new password and its notes the old one; record whichever the recovery sets."
  else
    cr_error "could not prove which password ${ALIAS} accepts now (the host refused or was not reached). The vault holds the new password and its notes the old one; if the host turns out to accept the old one, restore it as the entry's password."
  fi
  [[ "$TARGET" == "staging" ]] && cr_unproved "${OPERATOR_CREDENTIAL_DISPLAY}: left holding the old password"
  cr_finish
fi
(( CHANGE_OK )) || cr_warn "the change session on ${ALIAS} did not finish cleanly, but the host's sudo accepts the new password"
cr_proved "the ${TARGET} host's sudo accepts the new password for ${OPERATOR_SHARED_ACCOUNT}"
case "$OLD_RC" in
  1) cr_proved "the ${TARGET} host's sudo refuses the old password" ;;
  0) cr_error "the ${TARGET} host's sudo still accepts the old password as well as the new one, so the old one is not retired" ;;
  *) cr_error "the ${TARGET} host was not reached to prove it refuses the old password, so that is not proved" ;;
esac
OLD_PASS=""

# Staging only. Rewritten atomically at the path the link resolves to, so a
# file kept in the private operations checkout stays there and the file is
# never seen half-written: a restricted temp copy in the same directory, then a
# rename onto it.
write_staging_file() {
  local dest dir tmp
  mkdir -p -m 700 -- "$(dirname -- "$OPERATOR_CREDENTIAL_FILE")" || return 1
  dest="$(readlink -f -- "$OPERATOR_CREDENTIAL_FILE")" || return 1
  dir="$(dirname -- "$dest")"
  tmp="$(umask 077 && mktemp "${dir}/.rotate-host-password.XXXXXX")" || return 1
  secret_file_register "$tmp"
  printf '%s\n' "$NEW_PASS" > "$tmp" || return 1
  # The file's own mode when it is one the credential rule accepts, else 600.
  if [[ -e "$dest" ]] && [[ "$(stat -c '%a' -- "$dest" 2>/dev/null)" == 400 ]]; then
    chmod --reference="$dest" -- "$tmp" || return 1
  else
    chmod 600 -- "$tmp" || return 1
  fi
  mv -f -- "$tmp" "$dest"
}

if [[ "$TARGET" == "staging" ]]; then
  if write_staging_file; then
    cr_proved "${OPERATOR_CREDENTIAL_DISPLAY} holds the new password"
  else
    cr_error "${OPERATOR_CREDENTIAL_DISPLAY} could not be replaced; it still holds the old password. Copy the new one from the vault into it (one line, mode 600)."
  fi
fi
NEW_PASS=""

echo ""
echo "Still to do by hand:"
echo "  - keep the old password dated in the vault entry's notes for at least 7 days,"
echo "    and for as long as any manual instance snapshot older than this rotation"
echo "    exists, because a host restored from one accepts only the old password;"
if [[ "$TARGET" == "staging" ]]; then
  echo "  - give the new password to every other holder of ${OPERATOR_CREDENTIAL_DISPLAY},"
  echo "    whose copy now fails."
else
  echo "  - publish the vault version that carries the new password, so every other"
  echo "    holder receives it."
fi
cr_unproved "the vault notes and other holders' copies: only a person can update those"
if (( ${#CR_ERRORS[@]} == 0 )); then
  echo ""
  echo "== ${TARGET}: the shared account's sudo password is replaced and proved =="
fi
cr_finish
