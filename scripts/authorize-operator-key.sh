#!/usr/bin/env bash
# authorize-operator-key.sh
#
# Adds or withdraws one person's SSH public key on an EXISTING account on a
# deployed host. It creates no account, sets no password, and mints nothing.
#
# WHY THIS EXISTS.
#
# It is the unblocker for a new operator, and it is the only thing that has to
# travel before they can do the rest themselves.
#
# These hosts accept public-key authentication only. So the shared account's
# password, which is legitimately in the vault and held by everyone who holds
# the vault, does NOT get anybody a shell: it authorizes sudo AFTER a login
# rather than granting one. Somebody whose key is not already in an authorized_keys file
# cannot reach anything, which means a newcomer has no way in at all until an
# operator who does have access puts their key somewhere.
#
# The trap is to read the vaulted shared password as a way in and conclude a
# newcomer can provision themselves. They cannot: without a key on the host
# there is no shell to run anything from. This script is what closes that gap.
#
# WHAT IT UNLOCKS, AND WHY THAT IS THE WHOLE POINT.
#
# This is for a new `footbag-operator` holder, who holds the vault and with it
# the shared account's sudo password. The shared `footbag` account is the
# permanent default host route for every holder, so their key on it is standing
# access, not a step on the way to something else. With it they have a shell,
# and their administrative host access is complete: it runs as the shared
# account, with the sudo password the vault holds. Nothing passes between two
# people except a public key, which is not a secret.
#
# A dev-and-tester holds neither the vault nor the shared password, so this is
# not their route and their key never goes on the shared account. Their named
# account and its one-time password reach them sealed to their own public key,
# from scripts/onboard-dev-tester.sh.
#
# ONLY A HOLDER'S KEY BELONGS ON THE SHARED ACCOUNT, AND ONLY WHILE THEY HOLD.
#
# An action taken as the shared account could have been any holder; that is the
# accepted cost of it being the administrative route. The key stays for as long
# as the person holds `footbag-operator` and is withdrawn with --remove when
# they stop.
#
# That withdrawal is the only way it comes off. The offboarding
# (offboard-dev-tester.sh) refuses to retire a named account whose key is also
# on the shared account, precisely so that offboarding a named identity never
# takes a holder's standing route with it; so a departing holder's key on the
# shared account is removed here, deliberately.
#
# WHAT IT REFUSES TO DO.
#
#   - Create an account. That is provision-dev-tester-account.sh, which mints a
#     password and demands a vault record; this one does neither, because it
#     grants no new identity, only a second way into an identity that exists.
#   - Rewrite authorized_keys. It appends, and it verifies afterwards that every
#     key that was there before is still there. A script that rebuilds this file
#     to add one line is how an unrelated operator is locked out by a run that
#     reported success.
#   - Install a key it cannot parse, or a file holding more than one. Both fail
#     later as "Permission denied (publickey)", which reads as the newcomer's
#     problem and is not.
#   - Run without the pinned host-key file. The sudo password is line one of the
#     SSH stream, so a first connection to a substituted host would hand over
#     the credential before anything about that host had been checked.
#   - Remove the only key an account has. Nobody could log in to it afterwards,
#     so the replacement key is authorized first. No flag overrides this.
#
# Exit status:
#   0              done, including a key to add that was already authorized
#   1              refused or failed, including the only key on the account
#   2              bad invocation, or a key that cannot be used
#   3              --remove found the key was not on the account. Nothing was
#                  removed, and the person may still log in with another key.
#   129, 130, 143  interrupted
#
# Usage. On staging the sudo password is read from stdin, line 1, from the file
# that follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs.
# Production's is never filed: the run asks for it once at the terminal.
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/authorize-operator-key.sh \
#       --target staging --account footbag --operator "Robin Fielder" \
#       --key-line "ssh-ed25519 AAAAC3Nza... robin footbag"
#   bash scripts/authorize-operator-key.sh \
#       --target production --account footbag --operator "Robin Fielder" \
#       --key-line "ssh-ed25519 AAAAC3Nza... robin footbag"
#
# Flags:
#   --target <staging|production>  deployed environment; no default, never
#                                  inherited from ambient state
#   --account <name>               the EXISTING account whose authorized_keys is
#                                  edited. For a new holder this is the shared
#                                  `footbag` account. No default: which account
#                                  gains a way in is never guessed.
#   --operator "<Full Name>"       whose key this is. Printed, and named in the
#                                  command that withdraws it.
#   --key-line "<key>"             the key, pasted whole. Preferred: a key
#                                  arrives as a line of text in a mail.
#   --key-file <path>              the same key as a .pub file.
#   --remove                       withdraw the key instead of adding it. Takes
#                                  the same key, and matches on fingerprint, so
#                                  a key written with a different comment is
#                                  still found.
#   --yes                          accept the typed confirmation in advance;
#                                  staging only, refused with --target production

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

TARGET=""
ACCOUNT=""
OPERATOR=""
KEY_FILE=""
KEY_LINE_ARG=""
KEY_TMP=""
REMOVE=0

usage() {
  cat <<'EOF'
Usage: < ~/AWS/AWS_OPERATOR.txt bash scripts/authorize-operator-key.sh \
         --target staging --account <name> \
         --operator "<Full Name>" --key-line "<ssh public key>" [--remove]
   or: bash scripts/authorize-operator-key.sh \
         --target production --account <name> \
         --operator "<Full Name>" --key-line "<ssh public key>" [--remove]

The redirected file is the staging HOST sudo password for the account your SSH
alias connects as, not an AWS credential. It differs per account:
AWS_OPERATOR.txt belongs to the shared account, DEV_TESTER_HOST.txt to your
own named account, which exists on staging only. Redirecting the wrong one sends the wrong password to the right host.
Production's password is never filed: the run asks for it once at the terminal.

Adds one person's public key to an EXISTING account's authorized_keys, so a new
footbag-operator holder has a shell on the shared account, which is their
administrative host access. Creates no account and sets no password.

  --target <staging|production>  deployed environment; no default
  --account <name>               the existing account to authorize the key on
  --operator "<Full Name>"       whose key it is
  --key-line "<key>"             the key, pasted whole (preferred)
  --key-file <path>              the same key as a .pub file
  --remove                       withdraw the key rather than add it
  --yes                          accept the typed confirmation in advance;
                                 staging only, refused with --target production

Only a footbag-operator holder's key belongs on the SHARED account. Withdraw it
with --remove when they stop holding footbag-operator.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --account)
      ACCOUNT="${2:-}"
      shift 2 || { echo "ERROR: --account requires an argument" >&2; exit 2; }
      ;;
    --operator)
      OPERATOR="${2:-}"
      shift 2 || { echo "ERROR: --operator requires an argument" >&2; exit 2; }
      ;;
    --key-file)
      KEY_FILE="${2:-}"
      shift 2 || { echo "ERROR: --key-file requires an argument" >&2; exit 2; }
      ;;
    --key-line)
      KEY_LINE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --key-line requires an argument" >&2; exit 2; }
      ;;
    --remove) REMOVE=1; shift ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage >&2; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi

if [[ -z "$ACCOUNT" ]]; then
  echo "ERROR: --account is required and has no default." >&2
  echo "       Which account gains a way in is the whole decision here, so it" >&2
  echo "       is never inferred. For a new footbag-operator holder this is" >&2
  echo "       the shared 'footbag' account." >&2
  exit 2
fi
if [[ ! "$ACCOUNT" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  echo "ERROR: '${ACCOUNT}' is not a usable Linux account name." >&2
  exit 2
fi
if [[ -z "$OPERATOR" ]]; then
  echo "ERROR: --operator is required: whose key this is." >&2
  echo "       It is printed with the change and named in the command that" >&2
  echo "       withdraws it. A key nobody is named against" >&2
  echo "       is an access nobody will think to remove." >&2
  exit 2
fi

# ── The key ──────────────────────────────────────────────────────────────────
if [[ -n "$KEY_LINE_ARG" && -n "$KEY_FILE" ]]; then
  echo "ERROR: give --key-line or --key-file, not both." >&2
  exit 2
fi
if [[ -z "$KEY_LINE_ARG" && -z "$KEY_FILE" ]]; then
  echo "ERROR: the key is required: --key-line \"<key>\" or --key-file <path>." >&2
  exit 2
fi

cleanup_local() {
  [[ -n "$KEY_TMP" && -e "$KEY_TMP" ]] && rm -f "$KEY_TMP"
  # An EXIT trap's last command decides the script's exit status in bash, so a
  # trap ending on a false test silently rewrites every refusal below to 1. The
  # argument guards exit 2 by contract, and a caller distinguishing "bad
  # invocation" from "it failed" depends on that.
  return 0
}
trap cleanup_local EXIT
# A signal ends the run; a handler that only cleaned up would return to it.
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
trap "trap '' HUP INT TERM; exit 129" HUP

if [[ -n "$KEY_LINE_ARG" ]]; then
  KEY_TMP="$(mktemp)"
  printf '%s\n' "$KEY_LINE_ARG" > "$KEY_TMP"
  KEY_SOURCE="$KEY_TMP"
else
  if [[ ! -r "$KEY_FILE" ]]; then
    echo "ERROR: cannot read key file '${KEY_FILE}'." >&2
    exit 2
  fi
  KEY_SOURCE="$KEY_FILE"
fi

# A file holding two keys would authorize both, and the second would be
# somebody nobody named. Refused rather than silently obeyed.
KEY_COUNT="$(grep -c '^[[:space:]]*[^#[:space:]]' "$KEY_SOURCE" || true)"
if [[ "$KEY_COUNT" -ne 1 ]]; then
  echo "ERROR: expected exactly one key, found ${KEY_COUNT}." >&2
  echo "       Authorizing a file of keys would grant access to whoever owns" >&2
  echo "       the others, and this script names exactly one person." >&2
  exit 2
fi

if ! KEY_INFO="$(ssh-keygen -l -f "$KEY_SOURCE" 2>&1)"; then
  echo "ERROR: ssh-keygen cannot parse that key." >&2
  echo "       ${KEY_INFO}" >&2
  echo "       An unparseable key installs cleanly and then fails every login" >&2
  echo "       as 'Permission denied (publickey)', which reads as the key" >&2
  echo "       owner's problem rather than a bad paste." >&2
  exit 2
fi
KEY_FINGERPRINT="$(printf '%s\n' "$KEY_INFO" | awk '{print $2}')"
KEY_LINE="$(grep -m1 '^[[:space:]]*[^#[:space:]]' "$KEY_SOURCE")"

# ── The connection ───────────────────────────────────────────────────────────
REMOTE="footbag-${TARGET}"
REMOTE_HALF="${SCRIPT_DIR}/internal/authorize-operator-key-remote.sh"
[[ -r "$REMOTE_HALF" ]] || { echo "ERROR: missing ${REMOTE_HALF}" >&2; exit 1; }

require_operator_stdin "scripts/authorize-operator-key.sh --target ${TARGET} ..." \
  "$REMOTE" "$TARGET" || exit 1
require_ssh_alias "$REMOTE" || exit 1
require_host_ssh_opts || exit 1

SSH_BIN="${FOOTBAG_AUTHKEY_SSH:-ssh}"
[[ -n "${FOOTBAG_AUTHKEY_SSH:-}" ]] && \
  echo "NOTICE: ssh is stubbed via FOOTBAG_AUTHKEY_SSH; this run proves nothing about the host." >&2
HOST_SSH_BIN="$SSH_BIN"
require_host_is "$REMOTE" "$TARGET" || exit 1

MODE="add"
[[ "$REMOVE" -eq 1 ]] && MODE="remove"

echo "== Target host: ${REMOTE}  (${TARGET})"
echo "== Account:     ${ACCOUNT}"
echo "== Key:         ${KEY_INFO}"
echo "== Operator:    ${OPERATOR}"
echo

if [[ "$MODE" == "add" ]]; then
  cat <<EOF
About to authorize ${OPERATOR}'s key on the ${ACCOUNT} account of ${REMOTE}.

They will be able to log in as ${ACCOUNT} and, with that account's sudo
password, to use sudo as it. Anything they do will be recorded against
${ACCOUNT} rather than against them. If ${ACCOUNT} is the shared account, only
a footbag-operator holder's key belongs here: it is their standing default
route, withdrawn with --remove when they stop holding footbag-operator.
EOF
else
  cat <<EOF
About to withdraw ${OPERATOR}'s key from the ${ACCOUNT} account of ${REMOTE}.

They will no longer be able to log in as ${ACCOUNT}. Any other account they
hold on this host is untouched, and so is every other key on this one.
EOF
fi
echo

if ! confirm_from_tty "Type 'APPLY' to continue: " "APPLY"; then
  echo "Declined. Nothing has been changed." >&2
  exit 1
fi

echo "== Applying via cat-pipe (mode: ${MODE})..."
REMOTE_RC=0
{
  printf '%s\n' "$SUDO_PASS"
  printf 'AUTHKEY_MODE=%q\n' "$MODE"
  printf 'AUTHKEY_ACCOUNT=%q\n' "$ACCOUNT"
  printf 'AUTHKEY_OPERATOR=%q\n' "$OPERATOR"
  printf 'AUTHKEY_KEY_LINE=%q\n' "$KEY_LINE"
  printf 'AUTHKEY_FINGERPRINT=%q\n' "$KEY_FINGERPRINT"
  cat "$REMOTE_HALF"
} | "$SSH_BIN" "${HOST_SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash' || REMOTE_RC=$?

# The host half's own status for a key it does not hold. Reported apart from a
# withdrawal: a wrong or superseded key pasted here leaves the person's access
# exactly as it was.
if [[ "$MODE" == "remove" && "$REMOTE_RC" -eq 4 ]]; then
  {
    echo
    echo "Nothing was removed: the key you gave is not authorized on ${ACCOUNT} at ${REMOTE}."
    echo "${OPERATOR} may hold another key there, and could still log in with it."
    echo "Ask which key they use, then run this again with that one."
  } >&2
  exit 3
fi
[[ "$REMOTE_RC" -eq 0 ]] || exit "$REMOTE_RC"

echo
if [[ "$MODE" == "add" ]]; then
  cat <<EOF
Done. ${OPERATOR} can now reach ${REMOTE} as ${ACCOUNT}, which is their
administrative host access: nothing further is needed for it.

This key stays on ${ACCOUNT} for as long as they hold footbag-operator. When
they stop, withdraw it:

  ${OPERATOR_CREDENTIAL_DISPLAY:+< ${OPERATOR_CREDENTIAL_DISPLAY} }bash scripts/authorize-operator-key.sh \\
    --target ${TARGET} --account ${ACCOUNT} --operator "${OPERATOR}" \\
    --key-line "<the same key>" --remove

Offboarding a named identity does not remove it: offboard-dev-tester.sh refuses
to retire a named account whose key is also on ${ACCOUNT}, so a holder's
standing route is never swept away by accident.
EOF
else
  echo "Done. ${OPERATOR}'s key is no longer authorized on ${ACCOUNT}."
  echo "A named account of theirs, if they were onboarded as a dev-and-tester, is untouched."
fi
