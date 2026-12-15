#!/usr/bin/env bash
# accept-dev-tester-onboarding.sh
#
# Run by a dev-and-tester on their own computer, from their clone of the public
# repository, to fetch the sealed onboarding a footbag-operator holder placed in
# their own home on the staging host with scripts/onboard-dev-tester.sh, prove
# where it came from, and put everything in it where the tooling expects it. At
# the end they reach staging only as themselves, through
# scripts/as-dev-tester.sh --account <their name>, with a sudo password nobody
# else has ever known.
#
# The fetch is the one connection made before this machine holds a pin for the
# host, because the pins arrive inside the delivery. It sends nothing secret:
# it logs in with their own key, reads one file and writes nothing on either
# side. The host key it meets is recorded and, once the delivery is proved to
# come from this project's AWS account, checked against the pins inside it.
#
# WHY THIS EXISTS.
#
# The delivery holds a one-time host password, an IAM access key, the account's
# role ARNs and the staging host's pinned keys. Each has one right place on this
# machine, several of those places are files the person already owns, and every
# one of them fails later, and silently, when placed by hand: a profile without
# the session-name line is refused by the job role, a pin line missing its
# bracketed port verifies nothing, a stanza with the wrong user connects as
# somebody else. So this run places each one, shows the change first, proves
# it, and replaces the one-time password before it can be forgotten.
#
# WHAT IT REFUSES TO DO.
#
#   - Open a delivery addressed to another account or environment than the one
#     named, or one whose contents are not exactly the known format. It is read,
#     never run.
#   - Trust a delivery before it is proved issued in this project's AWS account
#     to this person's own IAM user. The proof runs with the delivered key held
#     in memory, before any file on this machine is written, so a delivery that
#     fails it writes nothing and is sent nothing.
#   - Trust a delivery naming a host other than the --host it was fetched from,
#     or a host whose key, met on the fetch, is not among the delivery's pins.
#   - Write a [footbag-operator] section, or change any AWS section but this
#     person's own. The job role's profile is added only where absent, and one
#     that already chains from somebody else is refused.
#   - Use a key pair whose private half is not the public half's own, or copy
#     over one half of a pair already at the path the tooling uses.
#   - Take the job-role profile's word for the grant. The CLI answers it from
#     its session cache, so the grant is proved by a fresh session signed with
#     the new key, and this person's cached sessions are removed when the key
#     changes.
#   - Edit an SSH stanza this machine already carries. A missing one is written.
#   - Leave the one-time password standing, or accept an empty new one.
#   - Leave a copy of the delivery anywhere: it is fetched and opened into
#     mode-600 temp files shredded on every way out, and the copy on the host is
#     removed once everything is proved and the one-time password replaced.
#
#   - Write the staging runtime profile on a machine whose AWS config carries a
#     footbag-operator profile. That name is the administrators' chain there, and
#     a holder onboarding themselves keeps it exactly as it is.
#   - Rewrite the pin file when it already verifies the staging host with the
#     delivered keys, however those lines happen to be written.
#   - Need the private operations checkout. Nothing here, nor in the workstation
#     setup it ends with, reads it.
#
# Every step that changes your setup is shown before it changes anything,
# confirmed with APPLY, and skipped when its outcome is already proven. Two
# follow without a prompt because they only close out what was confirmed:
# writing the acceptance marker beside your key pair, and deleting the
# delivery from the host. So a run that stopped part way is
# finished by running the same command again: the copy on the host stays until
# the last step, so the re-run fetches it again. Once it is gone, a run finds
# nothing to fetch, proves the password it filed still works, and says the
# acceptance is already done. Before it fetches anything it checks
# every tool the staging work needs (age, the pinned AWS CLI and Terraform,
# docker, jq, rsync, sqlite3), with ~/.local/bin first on the path, where the
# workstation setup installs them. It ends behind one APPLY with the full
# workstation setup and its check, both run through the wrapper as you, and an
# evidence block for the onboarding card.
#
# Usage, exactly as the onboarding run printed it for you, address included:
#   bash scripts/accept-dev-tester-onboarding.sh --target staging \
#     --account james_leberknight --host 203.0.113.7
#
# A holder who onboarded themselves runs this on the same machine, exactly as
# anybody else runs it on theirs. It writes no footbag-operator section, edits
# no stanza this machine already carries, and adds the staging runtime profile
# only where none exists, so a machine that already works as footbag-operator
# keeps working that way, and the named identity is reached only through
# scripts/as-dev-tester.sh.
#
# Flags:
#   --target staging          the environment the onboarding is for; required
#   --account <first_last>    your account name, as the holder onboarded you
#   --host <address>          the staging host's address, as the onboarding
#                             printed it. It carries no trust: the delivery must
#                             name the same address, and the key the host shows
#                             must be among the delivery's proven pins
#
# Test seams (CI only; nobody else sets these):
#   ACCEPT_AWS_BIN            replaces the aws CLI
#   ACCEPT_AGE_BIN            replaces age
#   ACCEPT_SSH_BIN            replaces ssh for the connections to the host
#   ACCEPT_SSH_ADD_BIN        replaces ssh-add
#   ACCEPT_SETUP_CMD          replaces the wrapped workstation setup it ends with
#   ACCEPT_PROPAGATION_POLL   seconds between identity polls (5)
#   ACCEPT_PROPAGATION_TRIES  how many polls before giving up (60)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# Where the workstation setup installs the pinned AWS CLI and the Python tools,
# ahead of any older copy elsewhere on the path, for this run and its children.
PATH="${HOME}/.local/bin:${PATH}"
export PATH

# shellcheck source=lib/terminal.sh
source "${SCRIPT_DIR}/lib/terminal.sh"
# confirm_from_tty, and the unconditional assignment of ASSUME_YES.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/secret-file.sh
source "${SCRIPT_DIR}/lib/secret-file.sh"
# shellcheck source=lib/dev-tester-delivery.sh
source "${SCRIPT_DIR}/lib/dev-tester-delivery.sh"
# shellcheck source=lib/aws-credentials-file.sh
source "${SCRIPT_DIR}/lib/aws-credentials-file.sh"
# shellcheck source=lib/aws-identity.sh
source "${SCRIPT_DIR}/lib/aws-identity.sh"
# shellcheck source=lib/ssh-known-hosts.sh
source "${SCRIPT_DIR}/lib/ssh-known-hosts.sh"
# shellcheck source=lib/ssh-alias.sh
source "${SCRIPT_DIR}/lib/ssh-alias.sh"
# shellcheck source=lib/dev-tester-ssh-key.sh
source "${SCRIPT_DIR}/lib/dev-tester-ssh-key.sh"
# shellcheck source=lib/operator-credential.sh
source "${SCRIPT_DIR}/lib/operator-credential.sh"
# shellcheck source=lib/vendor-secret.sh
source "${SCRIPT_DIR}/lib/vendor-secret.sh"
# One closing report listing every error and warning the run met. The library
# owns the exit and signal traps; the cleanup below is registered with it.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

AWS_BIN="${ACCEPT_AWS_BIN:-aws}"
AWS_IDENTITY_BIN="$AWS_BIN"
AGE_BIN="${ACCEPT_AGE_BIN:-age}"
SSH_BIN="${ACCEPT_SSH_BIN:-ssh}"
POLL="${ACCEPT_PROPAGATION_POLL:-5}"
POLL_TRIES="${ACCEPT_PROPAGATION_TRIES:-60}"
SSH_ADD_BIN="${ACCEPT_SSH_ADD_BIN:-ssh-add}"
REMOTE_HALF="${SCRIPT_DIR}/internal/change-own-password-remote.sh"

DEV_TESTER_PROFILE="FootbagDevTester"
STAGING_RUNTIME_PROFILE="footbag-staging-runtime"

TARGET=""
ACCOUNT=""
HOST=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    --account) ACCOUNT="${2:-}"; shift 2 || { echo "ERROR: --account requires an argument" >&2; exit 2; } ;;
    --host) HOST="${2:-}"; shift 2 || { echo "ERROR: --host requires an argument" >&2; exit 2; } ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'. Run the command the onboarding printed." >&2; exit 2 ;;
  esac
done

# ── Arguments ────────────────────────────────────────────────────────────────

if [[ "$TARGET" != "staging" ]]; then
  echo "ERROR: --target staging is required. A dev-and-tester reaches staging only." >&2
  exit 2
fi
if [[ "$ACCOUNT" == "footbag-operator" || "$ACCOUNT" == "footbag" ]]; then
  echo "ERROR: '${ACCOUNT}' is not a person's account. Nothing done." >&2
  exit 2
fi
if [[ ! "$ACCOUNT" =~ ^[a-z][a-z0-9]*(_[a-z0-9]+)+$ || ${#ACCOUNT} -gt 32 ]]; then
  echo "ERROR: '${ACCOUNT}' is not an account name: firstname_lastname, lower case." >&2
  exit 2
fi
_host_ok=0
if [[ "$HOST" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
  _host_ok=1
  for _o in "${BASH_REMATCH[@]:1:4}"; do (( 10#$_o <= 255 )) || _host_ok=0; done
fi
if (( ! _host_ok )); then
  echo "ERROR: --host <address> is required: the ${TARGET} host's IPv4 address, as the" >&2
  echo "       onboarding printed it in the command it gave you." >&2
  exit 2
fi
unset _host_ok _o
# Every tool the staging work needs, before anything is opened: a machine that
# accepts and then cannot deploy or test has an onboarding nobody can use.
delivery_require_tools "age=${AGE_BIN}" "ssh=${SSH_BIN}" ssh-keygen=ssh-keygen \
  openssl=openssl "aws=${AWS_BIN}" terraform=terraform docker=docker jq=jq \
  rsync=rsync sqlite3=sqlite3 || cr_die "a tool the staging work needs is missing; nothing was changed"
# Present is not enough for two of them. The AWS CLI and Terraform are pinned,
# and each pin is read from the one place that sets it rather than copied here.
# shellcheck source=lib/tool-report.sh
source "${SCRIPT_DIR}/lib/tool-report.sh"
# shellcheck source=lib/tool-versions.sh
source "${SCRIPT_DIR}/lib/tool-versions.sh"
WRONG_VERSIONS=()
tool_pin AWS_CLI_VERSION || cr_die "the AWS CLI pin could not be read; nothing was changed"
AWS_PIN="$TOOL_PIN_VALUE"
if [[ "$("$AWS_BIN" --version 2>&1)" != "aws-cli/${AWS_PIN} "* ]]; then
  WRONG_VERSIONS+=("the AWS CLI is not ${AWS_PIN}, the version the scripts are written for")
fi
TF_PROBLEM="$(_tool_report_check terraform "$REPO_ROOT")"
[[ -z "$TF_PROBLEM" ]] || WRONG_VERSIONS+=("${TF_PROBLEM%% Install*}")
if (( ${#WRONG_VERSIONS[@]} )); then
  cr_error "the right tools are here, at the wrong versions: $(IFS=';'; printf '%s' "${WRONG_VERSIONS[*]}")"
  printf '  - %s\n' "${WRONG_VERSIONS[@]}" >&2
  echo "Nothing was changed on this machine. Install the pinned versions with:" >&2
  echo "  bash scripts/setup-dev-workstation.sh --aws --account ${ACCOUNT}" >&2
  echo "then run this again." >&2
  exit 1
fi

[[ "$AGE_BIN" != "age" ]] && echo "SYNTHETIC: age='${AGE_BIN}' -- nothing is really opened." >&2
[[ "$AWS_BIN" != "aws" ]] && echo "SYNTHETIC: aws='${AWS_BIN}' -- nothing proves an identity." >&2
[[ "$SSH_BIN" != "ssh" ]] && echo "SYNTHETIC: ssh='${SSH_BIN}' -- no host is reached." >&2

if ! terminal_present --with-stdin; then
  cr_error "run this from an interactive terminal. Every step is confirmed by"
  echo "       a typed word, and your new password is typed. Nothing done." >&2
  exit 1
fi

BUNDLE=""
NEW_PASS=""
FETCH_DIR=""
accept_cleanup() {
  NEW_PASS=""
  DELIVERY_HOST_PASSWORD=""
  DELIVERY_AWS_SECRET_ACCESS_KEY=""
  secret_file_sweep
  [[ -n "$FETCH_DIR" ]] && rm -rf -- "$FETCH_DIR"
  FETCH_DIR=""
  return 0
}
# Run once, at exit and on an interrupt, by the closing-report library, which
# ends the run on an interrupt rather than carrying on with the secrets blanked.
cr_cleanup accept_cleanup

step() { printf '\n== %s\n' "$1"; }

NAMED_KEY="${HOME}/.ssh/id_ed25519_${ACCOUNT}"
DELIVERY_NAME="$(delivery_file_name "$ACCOUNT" "$TARGET")"
PIN="${FOOTBAG_KNOWN_HOSTS:-$FOOTBAG_KNOWN_HOSTS_DEFAULT}"

# Every connection after the fetch: to this person's own account, verified
# against the pin file. FOOTBAG_SSH_PIN_OPTS is empty until the pin is proved,
# so nothing uses this before then.
ssh_to_host() {
  "$SSH_BIN" -F /dev/null "${FOOTBAG_SSH_PIN_OPTS[@]}" \
    -o "User=${ACCOUNT}" -o "Port=${DELIVERY_SSH_PORT}" -o "IdentityFile=${NAMED_KEY}" \
    -o "IdentitiesOnly=yes" -o "ControlPath=none" -o "ConnectTimeout=10" \
    "$HOST" "$@"
}

sudo_accepts() {
  # The password is line one of the stream and sudo reads it from there. ssh
  # exits 255 when it never reached the host, which says nothing about the
  # password, so that ends the run here rather than reading as a refusal: a
  # refusal sends the person to ask for a new delivery they do not need.
  local rc=0
  printf '%s\n' "$1" | ssh_to_host 'sudo -k -S -p "" -v' >/dev/null 2>&1 || rc=$?
  if (( rc == 255 )); then
    cr_error "could not reach ${HOST} on port ${DELIVERY_SSH_PORT} as"
    echo "       ${ACCOUNT}. Nothing about your password was decided. Check your" >&2
    echo "       connection, and that your address is on the host's allow-list," >&2
    echo "       then run this again." >&2
    exit 1
  fi
  return "$rc"
}

# ── 1. Your delivery, fetched from your account on the host ──────────────────
#
# Over your own login, with your own key, before this machine holds any pin for
# the host. Nothing secret is sent and nothing is written on the host, so a host
# that is not the real one learns nothing from it. Its key is recorded in a
# known_hosts file of this run's own, which no configuration of this machine's
# can add to, and is checked once the delivery is proved.
#
# The login tries the pair at the path the tooling uses when both halves are
# there, and otherwise every pair in ~/.ssh: the delivery's header, which says
# which pair it was sealed to, is not readable until it has been fetched. The
# client offers each public half first and asks for a passphrase only for the
# one the host accepts. More than five would exhaust the host's tries before
# the right one, so that is refused with what to do instead.

step "Fetching your delivery from ${HOST}"
FETCH_IDS=()
if [[ -f "$NAMED_KEY" && -f "${NAMED_KEY}.pub" ]]; then
  FETCH_IDS=("$NAMED_KEY")
else
  for candidate in "${HOME}"/.ssh/*.pub; do
    [[ -f "$candidate" && -f "${candidate%.pub}" ]] && FETCH_IDS+=("${candidate%.pub}")
  done
fi
if (( ${#FETCH_IDS[@]} == 0 )); then
  cr_error "no key pair in ~/.ssh to log in with. Nothing was changed."
  echo "       The onboarding was sealed to the public key you posted; its private" >&2
  echo "       half must be on this machine." >&2
  exit 1
fi
if (( ${#FETCH_IDS[@]} > 5 )); then
  cr_error "${#FETCH_IDS[@]} key pairs in ~/.ssh, more than the host lets one login try."
  echo "       Copy the pair whose public key you posted to" >&2
  echo "         ${NAMED_KEY} and ${NAMED_KEY}.pub" >&2
  echo "       and run this again. Nothing was changed." >&2
  exit 1
fi
FETCH_DIR="$(umask 077 && mktemp -d)"
FETCH_KH="${FETCH_DIR}/known_hosts"
SEALED="${FETCH_DIR}/${DELIVERY_NAME}"
secret_file_register "$SEALED"
FETCH_SSH=("$SSH_BIN" -F /dev/null -o "User=${ACCOUNT}" -o "Port=${DELIVERY_SSH_PORT}")
for _id in "${FETCH_IDS[@]}"; do
  FETCH_SSH+=(-o "IdentityFile=${_id}")
done
unset _id
FETCH_SSH+=(-o "IdentitiesOnly=yes" -o "PasswordAuthentication=no"
  -o "KbdInteractiveAuthentication=no" -o "ForwardAgent=no" -o "ForwardX11=no"
  -o "ControlPath=none" -o "GlobalKnownHostsFile=/dev/null"
  -o "UserKnownHostsFile=${FETCH_KH}" -o "StrictHostKeyChecking=accept-new"
  -o "UpdateHostKeys=no" -o "CheckHostIP=no" -o "ConnectTimeout=10" "$HOST")
# Exit 4 is the host saying there is no file, which is not a failure to connect.
FETCH_REMOTE="f=\"\$HOME/${DELIVERY_NAME}\"; [ -f \"\$f\" ] || exit 4; cat -- \"\$f\""
set +e
"${FETCH_SSH[@]}" "$FETCH_REMOTE" </dev/null | head -c $(( DELIVERY_MAX_BYTES + 1 )) > "$SEALED"
FETCH_RCS=("${PIPESTATUS[@]}")
set -e
FETCH_SIZE="$(wc -c < "$SEALED")"

if (( FETCH_SIZE > DELIVERY_MAX_BYTES )); then
  cr_error "what ${HOST} returned is larger than any delivery. It is not one,"
  echo "       and nothing was changed. Tell the holder who onboarded you." >&2
  exit 1
fi
case "${FETCH_RCS[0]}" in
  0) ;;
  4)
    # Nothing to fetch: either the acceptance already finished, which removes
    # the copy as its last step, or there was never a delivery. Told apart by
    # proving the outcome: the password this machine filed for the account,
    # accepted by sudo over the pinned connection.
    operator_credential_file_for "$ACCOUNT" "$TARGET" \
      || cr_die "could not resolve ${ACCOUNT}'s credential file on this machine"
    FILED=""
    if [[ -f "$OPERATOR_CREDENTIAL_FILE" ]] && operator_credential_mode_ok "$OPERATOR_CREDENTIAL_FILE" 2>/dev/null; then
      IFS= read -r FILED < "$OPERATOR_CREDENTIAL_FILE" || true
    fi
    if [[ -n "$FILED" ]] \
       && grep -q '^[^#]' <<<"$(ssh-keygen -F "[${HOST}]:${DELIVERY_SSH_PORT}" -f "$PIN" 2>/dev/null)" \
       && FOOTBAG_KNOWN_HOSTS="$PIN" require_pinned_known_hosts 2>/dev/null \
       && sudo_accepts "$FILED"; then
      FILED=""
      echo "  Already accepted: there is nothing to fetch, and sudo on ${HOST} accepts"
      echo "  the password filed in ${OPERATOR_CREDENTIAL_DISPLAY}. Nothing was changed."
      echo "  If the workstation setup did not finish, run it and its check:"
      echo "    bash scripts/as-dev-tester.sh --account ${ACCOUNT} \\"
      echo "      bash scripts/setup-operator-workstation.sh --target ${TARGET}"
      echo "    (and the same with --check)"
      cr_proved "already accepted: nothing to fetch on ${HOST}, and sudo there accepts the password filed for ${ACCOUNT}"
      cr_unproved "the workstation setup and its check: not run by this run"
      cr_finish
    fi
    FILED=""
    cr_error "there is no delivery waiting for you on ${HOST}, and this machine"
    echo "       holds no password your account there accepts. Nothing was changed." >&2
    echo "       Ask the holder who onboards you to run the onboarding, with" >&2
    echo "       --reissue if they already have, then run this again." >&2
    exit 1
    ;;
  255)
    cr_error "could not log in to ${HOST} on port ${DELIVERY_SSH_PORT} as ${ACCOUNT}."
    echo "       Nothing was changed. Check that --host is the address the" >&2
    echo "       onboarding printed. If it is, and the holder has said you are" >&2
    echo "       onboarded, your own address has probably changed: send your" >&2
    echo "       current one to the holder who onboarded you, from" >&2
    echo "         curl -s https://checkip.amazonaws.com" >&2
    exit 1
    ;;
  *)
    cr_error "the fetch from ${HOST} failed (exit ${FETCH_RCS[0]}). Nothing was changed."
    exit 1
    ;;
esac
if (( FETCH_SIZE == 0 )); then
  cr_error "the delivery on ${HOST} is empty. Nothing was changed. Ask the holder"
  echo "       to re-run the onboarding with --reissue." >&2
  exit 1
fi
# The one key the host presented, as algorithm and key, from the file this run
# gave the client. A non-default port is recorded in the bracketed form.
FETCHED_HOST_KEY="$(ssh-keygen -F "[${HOST}]:${DELIVERY_SSH_PORT}" -f "$FETCH_KH" 2>/dev/null \
  | grep -v '^#' | awk 'NF >= 3 {print $2" "$3}' | sort -u)"
if [[ -z "$FETCHED_HOST_KEY" || "$(grep -c . <<<"$FETCHED_HOST_KEY")" != "1" ]]; then
  cr_error "the host's key was not recorded by the fetch, so it cannot be checked"
  echo "       against the delivery. Nothing was changed." >&2
  exit 1
fi
echo "  fetched ${FETCH_SIZE} bytes; the host presented ${FETCHED_HOST_KEY%% *}, checked below"

# ── 2. The key pair the delivery was sealed to ───────────────────────────────

step "Your key pair"
SEALED_TAGS="$(delivery_age_header_tags "$SEALED")"
if [[ -z "$SEALED_TAGS" || "$(grep -c . <<<"$SEALED_TAGS")" != "1" ]]; then
  cr_error "the delivery is not sealed to exactly one SSH key. Ask the holder"
  echo "       who onboards you to run the onboarding again." >&2
  exit 1
fi
pub_tag() { delivery_age_recipient_tag "$(grep -m1 . "$1" 2>/dev/null)" 2>/dev/null || true; }

# require_pair <private> <public>
# Refuses unless the private half is the one the public half belongs to, proved
# by deriving the public key from it. The tag check below reads only the public
# half, and a private file that does not match it is found only when age fails
# to open the delivery, with an error that does not say why. ssh-keygen asks
# for the key's passphrase on the terminal, if it has one, and a key it cannot
# read is refused as unreadable rather than as a mismatch, so the message
# points at the real cause.
require_pair() {
  local derived
  if ! derived="$(ssh-keygen -y -f "$1")" || [[ -z "$derived" ]]; then
    cr_error "ssh-keygen could not read the private key ${1}."
    echo "       A wrong passphrase, a file that is not a private key, or one that" >&2
    echo "       other users can read (ssh-keygen refuses those) all end here." >&2
    echo "       Nothing was copied or opened." >&2
    exit 1
  fi
  if [[ "$(cut -d' ' -f2 <<<"$derived")" != "$(grep -m1 . "$2" | cut -d' ' -f2)" ]]; then
    cr_error "${1} is not the private half of ${2}."
    echo "       Nothing was copied or opened. Move the wrong file aside and re-run." >&2
    exit 1
  fi
}

# One half at the named path without the other is somebody else's file. The
# copy below would skip the half that is there and bring in the other, leaving
# two halves that do not belong together.
if [[ -e "$NAMED_KEY" && ! -e "${NAMED_KEY}.pub" ]] || [[ ! -e "$NAMED_KEY" && -e "${NAMED_KEY}.pub" ]]; then
  cr_error "only one half of the key pair is at the path the tooling uses:"
  echo "         ${NAMED_KEY}      $([[ -e "$NAMED_KEY" ]] && echo present || echo missing)" >&2
  echo "         ${NAMED_KEY}.pub  $([[ -e "${NAMED_KEY}.pub" ]] && echo present || echo missing)" >&2
  echo "       Nothing was copied or opened. Move the one that is there aside, or" >&2
  echo "       put its other half beside it, and re-run." >&2
  exit 1
fi

echo "  Checking that the private half of your SSH key matches the public half."
echo "  If you are now asked to 'Enter passphrase', that is the passphrase of the"
echo "  SSH key file on THIS computer, not any password on staging. A key made by"
echo "  setup-dev-workstation.sh has no passphrase and asks nothing. If yours has"
echo "  one, type it now; to stop being asked, remove it later (the key and its"
echo "  fingerprint stay the same):"
echo "    ssh-keygen -p -f ${NAMED_KEY} -N ''"
if [[ -f "${NAMED_KEY}.pub" ]]; then
  if [[ "$(pub_tag "${NAMED_KEY}.pub")" != "$SEALED_TAGS" ]]; then
    cr_error "${NAMED_KEY} is not the key this delivery was sealed to. Nothing"
    echo "       was moved or opened. Send the holder the public key you meant." >&2
    exit 1
  fi
  require_pair "$NAMED_KEY" "${NAMED_KEY}.pub"
  echo "  ${NAMED_KEY} is the pair this delivery was sealed to"
  OPEN_KEY="$NAMED_KEY"
else
  FOUND=()
  for candidate in "${HOME}"/.ssh/*.pub; do
    [[ -f "$candidate" && -f "${candidate%.pub}" ]] || continue
    [[ "$(pub_tag "$candidate")" == "$SEALED_TAGS" ]] && FOUND+=("${candidate%.pub}")
  done
  if (( ${#FOUND[@]} != 1 )); then
    cr_error "${#FOUND[@]} key pairs in ~/.ssh match the key this delivery was sealed"
    echo "       to; exactly one must. Nothing was moved or opened." >&2
    exit 1
  fi
  require_pair "${FOUND[0]}" "${FOUND[0]}.pub"
  # Copied, never moved. The pair may be the one this machine signs everything
  # else with, and moving it would break each of those without a word; a copy
  # leaves every other use of it as it was. The delivery is opened from where
  # the pair is, and the copy waits until the delivery is proved, so a delivery
  # that fails the proof leaves nothing on this machine.
  echo "  The delivery was sealed to ${FOUND[0]}. The tooling expects that pair at"
  echo "  ${NAMED_KEY}, so both halves are copied there, unchanged, after the"
  echo "  delivery is proved. The original stays where it is, and nothing else that"
  echo "  uses it changes."
  OPEN_KEY="${FOUND[0]}"
fi

# ── 3. Open the delivery ─────────────────────────────────────────────────────

step "Opening the delivery"
BUNDLE="$(umask 077 && mktemp)"
secret_file_register "$BUNDLE"
# age asks for the key's passphrase itself, on the terminal, if it has one.
if ! "$AGE_BIN" -d -i "$OPEN_KEY" -o "$BUNDLE" "$SEALED"; then
  cr_error "age could not open the delivery with ${OPEN_KEY}."
  exit 1
fi
if ! delivery_bundle_parse "$BUNDLE"; then
  cr_error "the delivery is not in the expected format: ${DELIVERY_ERROR}."
  exit 1
fi
secret_file_destroy "$BUNDLE" "$SEALED"
if [[ "$DELIVERY_ACCOUNT" != "$ACCOUNT" || "$DELIVERY_TARGET" != "$TARGET" ]]; then
  cr_error "this delivery is for ${DELIVERY_ACCOUNT} on ${DELIVERY_TARGET}, not ${ACCOUNT} on"
  echo "       ${TARGET}. Nothing was changed." >&2
  exit 1
fi
if ! aws_cred_key_id_looks_valid "$DELIVERY_AWS_ACCESS_KEY_ID" \
   || ! aws_cred_secret_looks_valid "$DELIVERY_AWS_SECRET_ACCESS_KEY" \
   || [[ ! "$DELIVERY_AWS_ACCOUNT_ID" =~ ^[0-9]{12}$ ]] \
   || [[ "$DELIVERY_DEV_TESTER_ROLE_ARN" != "arn:aws:iam::${DELIVERY_AWS_ACCOUNT_ID}:role/${DEV_TESTER_PROFILE}" ]] \
   || [[ "$DELIVERY_STAGING_RUNTIME_ROLE_ARN" != "arn:aws:iam::${DELIVERY_AWS_ACCOUNT_ID}:role/"* ]] \
   || [[ ! "$DELIVERY_HOST_ADDRESS" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
   || [[ ! "$DELIVERY_HOST_PORT" =~ ^[0-9]{1,5}$ ]]; then
  cr_error "a value in the delivery is not the shape it must be. Nothing was"
  echo "       changed; ask the holder to run the onboarding again." >&2
  exit 1
fi
# Anchored to this project's account, not to whatever account the delivery
# names: a delivery is only as trustworthy as the account that issued it, and
# every ARN below is built from the anchor rather than from the delivery.
if [[ "$DELIVERY_AWS_ACCOUNT_ID" != "$FOOTBAG_AWS_ACCOUNT_ID" \
      || "$DELIVERY_DEV_TESTER_ROLE_ARN" != "arn:aws:iam::${FOOTBAG_AWS_ACCOUNT_ID}:role/${DEV_TESTER_PROFILE}" \
      || "$DELIVERY_STAGING_RUNTIME_ROLE_ARN" != "arn:aws:iam::${FOOTBAG_AWS_ACCOUNT_ID}:role/footbag-${TARGET}-app-runtime" ]]; then
  cr_error "REFUSING: this delivery names AWS account ${DELIVERY_AWS_ACCOUNT_ID}, not this project's"
  echo "          ${FOOTBAG_AWS_ACCOUNT_ID}. It was not made by the project's onboarding, and" >&2
  echo "          nothing in it is trusted. Nothing was changed and nothing was sent." >&2
  echo "          Tell the holder who onboards you." >&2
  exit 1
fi
if [[ "$DELIVERY_HOST_ADDRESS" != "$HOST" || "$DELIVERY_HOST_PORT" != "$DELIVERY_SSH_PORT" ]]; then
  cr_error "REFUSING: this delivery names host ${DELIVERY_HOST_ADDRESS} port ${DELIVERY_HOST_PORT}, but it"
  echo "          was fetched from ${HOST} port ${DELIVERY_SSH_PORT}. Nothing was changed. Run the" >&2
  echo "          command exactly as the onboarding printed it." >&2
  exit 1
fi
for _pin in "${DELIVERY_PINS[@]}"; do
  case "$_pin" in
    "${DELIVERY_HOST_ADDRESS} "*|"[${DELIVERY_HOST_ADDRESS}]:${DELIVERY_HOST_PORT} "*) ;;
    *) cr_die "a pin line in the delivery names another host. Nothing changed." ;;
  esac
done
known_hosts_record_line_valid "$TARGET" "$DELIVERY_INSTANCE_RECORD" \
  || cr_die "the delivery's instance record is not one for ${TARGET}. Nothing changed."
echo "  opened: ${ACCOUNT} on ${TARGET}, host ${DELIVERY_HOST_ADDRESS}, key ${DELIVERY_AWS_ACCESS_KEY_ID}"

# ── 4. Where it came from, proved before anything is written ─────────────────
#
# With the delivered key held in memory, never in a file: the key must
# authenticate as this person's own IAM user in this project's account, and a
# fresh session of the job role signed with it must be issued under their name.
# Only the project's administrators can mint a key that does both, so a delivery
# that passes was made by the project's onboarding, and its pins and its host
# address can be trusted from here on. A key minted minutes ago is refused for a
# while, because IAM is eventually consistent, so the proof is polled until it
# resolves or the wait runs out.
#
# The job role is proved by that fresh assume rather than through a role
# profile, which the CLI can answer from a session it cached before an offboard;
# that session would pass and then be refused on real work.

step "Proving the delivery came from this project's AWS account"
WANT_USER_ARN="arn:aws:iam::${FOOTBAG_AWS_ACCOUNT_ID}:user/footbag-dev-testers/${ACCOUNT}"
FRESH_WANT="arn:aws:sts::${FOOTBAG_AWS_ACCOUNT_ID}:assumed-role/${DEV_TESTER_PROFILE}/${ACCOUNT}"
# Runs the CLI on the delivered key alone. Exported inside a subshell, so the
# key reaches the child's environment and no process's argv, and nothing the
# person's shell or AWS files hold can stand in for it.
with_delivered_key() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
    export AWS_ACCESS_KEY_ID="$DELIVERY_AWS_ACCESS_KEY_ID"
    export AWS_SECRET_ACCESS_KEY="$DELIVERY_AWS_SECRET_ACCESS_KEY"
    "$AWS_BIN" "$@" --region us-east-1
  )
}
USER_CALL=(sts get-caller-identity --query Arn --output text)
FRESH_CALL=(sts assume-role --role-arn "$DELIVERY_DEV_TESTER_ROLE_ARN"
  --role-session-name "$ACCOUNT" --query AssumedRoleUser.Arn --output text)
USER_ARN=""
FRESH_ARN=""
for (( try = 0; try <= POLL_TRIES; try++ )); do
  if (( try )); then
    (( try == 1 )) && echo "  waiting for the new key to take effect (up to $(( POLL * POLL_TRIES ))s)"
    sleep "$POLL"
  fi
  USER_ARN="$(with_delivered_key "${USER_CALL[@]}" 2>/dev/null)" || USER_ARN=""
  [[ -z "$USER_ARN" ]] && continue
  # A key that authenticates as anybody else will not become this person's by
  # waiting, so that is judged at once.
  [[ "$USER_ARN" != "$WANT_USER_ARN" ]] && break
  FRESH_ARN="$(with_delivered_key "${FRESH_CALL[@]}" 2>/dev/null)" && break
  FRESH_ARN=""
done
if [[ -n "$USER_ARN" && "$USER_ARN" != "$WANT_USER_ARN" ]]; then
  cr_error "REFUSING: the key in this delivery authenticates as ${USER_ARN},"
  echo "          not ${WANT_USER_ARN}." >&2
  echo "          The delivery was not made by this project's onboarding, and nothing" >&2
  echo "          in it is trusted. Nothing was changed and nothing was sent. Tell" >&2
  echo "          the holder who onboards you." >&2
  exit 1
fi
if [[ -z "$USER_ARN" || "$FRESH_ARN" != "$FRESH_WANT" ]]; then
  if [[ -z "$USER_ARN" ]]; then
    cr_error "the key in this delivery is not honoured by AWS. AWS said:"
    with_delivered_key "${USER_CALL[@]}" 2>&1 >/dev/null | sed 's/^/         /' >&2 || true
  else
    cr_error "a fresh session of ${DEV_TESTER_PROFILE}, signed with your new key, was not"
    echo "       issued as ${FRESH_WANT}." >&2
    if [[ -n "$FRESH_ARN" ]]; then
      echo "       It came back as ${FRESH_ARN}." >&2
    else
      echo "       AWS said:" >&2
      with_delivered_key "${FRESH_CALL[@]}" 2>&1 >/dev/null | sed 's/^/         /' >&2 || true
    fi
  fi
  echo "       A key made minutes ago can take a while longer to be honoured. Wait a" >&2
  echo "       few minutes and run the same command again; nothing was written:" >&2
  echo "         bash scripts/accept-dev-tester-onboarding.sh --target ${TARGET} \\" >&2
  echo "           --account ${ACCOUNT} --host ${HOST}" >&2
  echo "       If it still fails, ask the holder who onboarded you to check your grant." >&2
  exit 1
fi
echo "  your key is ${USER_ARN}"
echo "  a fresh ${DEV_TESTER_PROFILE} session, signed with it: ${FRESH_ARN}"

# ── 5. The host the delivery was fetched from ────────────────────────────────
#
# The pins are now proved, so the key the host presented on the fetch is held to
# them. A key outside them is a host that is not staging answering at its
# address, and nothing is written or sent to it.

step "The host you fetched from"
HOST_KEY_PINNED=0
for _pin in "${DELIVERY_PINS[@]}"; do
  [[ "$_pin" == "[${HOST}]:${DELIVERY_SSH_PORT} "* ]] || continue
  [[ "$(cut -d' ' -f2,3 <<<"$_pin")" == "$FETCHED_HOST_KEY" ]] && HOST_KEY_PINNED=1
done
unset _pin
if (( ! HOST_KEY_PINNED )); then
  cr_error "REFUSING: the host that answered at ${HOST} port ${DELIVERY_SSH_PORT} presented a key that is"
  echo "          not among the staging host's keys this proven delivery carries." >&2
  echo "          Something between you and staging may be intercepting the" >&2
  echo "          connection. Nothing was written and nothing was sent. Tell the" >&2
  echo "          holder who onboards you before running this again." >&2
  exit 1
fi
echo "  its ${FETCHED_HOST_KEY%% *} key is one of staging's pinned keys"

# The pair the delivery was sealed to, copied to the path the tooling uses now
# that the delivery and the host are proved, so a delivery that fails either
# proof leaves nothing on this machine.
if [[ "$OPEN_KEY" != "$NAMED_KEY" ]]; then
  step "Your key pair, where the tooling expects it"
  echo "    ${OPEN_KEY}      -> ${NAMED_KEY}"
  echo "    ${OPEN_KEY}.pub  -> ${NAMED_KEY}.pub"
  if ! confirm_from_tty "Type 'APPLY' to copy the pair: " "APPLY"; then
    cr_error "Not confirmed; nothing copied."
    exit 1
  fi
  cp -n -p -- "$OPEN_KEY" "$NAMED_KEY"
  cp -n -p -- "${OPEN_KEY}.pub" "${NAMED_KEY}.pub"
  chmod 600 -- "$NAMED_KEY"
  [[ -f "$NAMED_KEY" && -f "${NAMED_KEY}.pub" ]] || cr_die "the copy did not land."
  require_pair "$NAMED_KEY" "${NAMED_KEY}.pub"
  echo "  copied"
fi

# A key with a passphrase is asked for it on every connection the staging work
# makes, which is dozens per deploy. An agent holding it for a working day asks
# once. Offered, never done unasked, and only where an agent is running; the
# lifetime means the key leaves the agent on its own.
if [[ -n "${SSH_AUTH_SOCK:-}" ]] && command -v "$SSH_ADD_BIN" >/dev/null 2>&1; then
  AGENT_KEYS="$("$SSH_ADD_BIN" -l 2>/dev/null || true)"
  NAMED_FP="$(ssh-keygen -l -f "${NAMED_KEY}.pub" 2>/dev/null | awk '{print $2}')"
  if [[ -n "$NAMED_FP" ]] && ! grep -qF -- "$NAMED_FP" <<<"$AGENT_KEYS"; then
    echo "  Your SSH agent (the program on this computer that holds unlocked SSH keys)"
    echo "  is running and does not hold this key. This only matters if your key has a"
    echo "  passphrase: adding it for eight hours means the passphrase is asked for"
    echo "  once, rather than on each of the dozens of connections a staging deploy"
    echo "  makes. If your key has no passphrase, either answer is fine."
    if confirm_from_tty "Type 'APPLY' to add it to the agent for eight hours: " "APPLY"; then
      "$SSH_ADD_BIN" -t 8h "$NAMED_KEY" \
        || cr_warn "ssh-add could not add ${NAMED_KEY} to the agent; every connection will ask for its passphrase instead"
    else
      echo "  not added; every connection will ask for the passphrase instead"
    fi
  fi
fi

# ── 6. Your AWS profiles ─────────────────────────────────────────────────────

step "Your AWS profiles"
CRED_FILE="${AWS_SHARED_CREDENTIALS_FILE:-${HOME}/.aws/credentials}"
CONFIG_FILE="${AWS_CONFIG_FILE:-${HOME}/.aws/config}"
CURRENT_KEY="$(aws_cred_current_key_id "$CRED_FILE" "$ACCOUNT")"
DT_SOURCE="$(aws_config_profile_source "$CONFIG_FILE" "$DEV_TESTER_PROFILE" || true)"
if [[ -n "$DT_SOURCE" && "$DT_SOURCE" != "$ACCOUNT" ]]; then
  cr_error "[profile ${DEV_TESTER_PROFILE}] in ${CONFIG_FILE} already chains from"
  echo "       [${DT_SOURCE}], so this machine's job-role profile is somebody else's." >&2
  echo "       It is left alone. Nothing was changed." >&2
  exit 1
fi
RT_PRESENT=0
aws_config_has_profile "$CONFIG_FILE" "$STAGING_RUNTIME_PROFILE" && RT_PRESENT=1
# On a machine that also carries the directly authenticated identity's profile,
# the staging runtime profile is that identity's chain, administrative tooling
# relies on it, and it is never written from here, present or absent: a chain
# through the job role under that name would quietly change what every
# administrator run on this machine acts as. This decides only whether to write
# a file entry, never who anybody is; the profile list is the CLI's own answer.
#
# Fails closed. The files are read directly as well as through the CLI, and a CLI
# that cannot list profiles stops the run: reading that failure as "no
# footbag-operator here" would write a job-role chain over the administrators'
# name on exactly the machine this check protects.
OPERATOR_PROFILE_HERE=0
if aws_cred_has_section "$CRED_FILE" footbag-operator \
   || aws_config_has_profile "$CONFIG_FILE" footbag-operator; then
  OPERATOR_PROFILE_HERE=1
elif ! LISTED_PROFILES="$("$AWS_BIN" configure list-profiles 2>/dev/null)"; then
  cr_error "the AWS CLI could not list this machine's profiles, so whether it"
  echo "       carries the footbag-operator profile cannot be told. No profile was" >&2
  echo "       written. Check ${CONFIG_FILE} and ${CRED_FILE} parse, then run this again." >&2
  exit 1
elif grep -qx 'footbag-operator' <<<"$LISTED_PROFILES"; then
  OPERATOR_PROFILE_HERE=1
fi

# On that same machine the pin file is the administrators' too. A delivery whose
# host keys disagree with lines already pinned there is a stale delivery or a
# rebuilt host, and either way not this run's to settle: replacing the pins would
# change what every administrator connection trusts. Checked here, before any
# file is written, so a refusal leaves the machine exactly as it was. A file with
# no line for the host at all is only missing a pin, and the pin step adds it.
if (( OPERATOR_PROFILE_HERE )); then
  _admin_pins="${FOOTBAG_KNOWN_HOSTS:-$FOOTBAG_KNOWN_HOSTS_DEFAULT}"
  for _pin in "${DELIVERY_PINS[@]}"; do
    _pin_host="${_pin%% *}"
    _pin_key="$(cut -d' ' -f2,3 <<<"$_pin")"
    _pinned="$(ssh-keygen -F "$_pin_host" -f "$_admin_pins" 2>/dev/null | grep -v '^#' || true)"
    if [[ -n "$_pinned" ]] && ! grep -qF -- "$_pin_key" <<<"$_pinned"; then
      cr_error "${_admin_pins} already pins ${_pin_host} with a different key than"
      echo "       this delivery carries. On a machine holding the footbag-operator" >&2
      echo "       profile those pins are the administrators', and this run does not" >&2
      echo "       replace them. No profile or pin was written. If the host was rebuilt," >&2
      echo "       re-pin it as footbag-operator first, then run this again:" >&2
      echo "         bash scripts/install-known-hosts.sh --target ${TARGET}" >&2
      exit 1
    fi
  done
  unset _admin_pins _pin _pin_host _pin_key _pinned
fi
WRITE_RT=0
(( ! RT_PRESENT && ! OPERATOR_PROFILE_HERE )) && WRITE_RT=1

# The CLI keeps each job-role session it is issued in its cache and answers the
# profile from there until the session expires, up to an hour. A re-onboarding
# leaves the profile exactly as it was, so a session cached before an offboard
# would go on being used, and the role refuses every one of those. Only this
# person's job-role sessions are removed, found by the role and session name the
# cache file records; the CLI asks for a fresh one on its next call.
CLI_CACHE="${HOME}/.aws/cli/cache"
clear_cached_sessions() {
  local f cleared=0
  [[ -d "$CLI_CACHE" ]] || return 0
  for f in "$CLI_CACHE"/*.json; do
    [[ -f "$f" ]] || continue
    grep -qF -- "assumed-role/${DEV_TESTER_PROFILE}/${ACCOUNT}\"" "$f" || continue
    secret_file_destroy "$f"
    echo "    removed a cached ${DEV_TESTER_PROFILE} session of ${ACCOUNT}'s: ${f}"
    cleared=1
  done
  (( cleared )) || echo "    no cached ${DEV_TESTER_PROFILE} session of ${ACCOUNT}'s to remove"
}

if (( ! RT_PRESENT && OPERATOR_PROFILE_HERE )); then
  echo "  This machine carries a footbag-operator profile, so [profile ${STAGING_RUNTIME_PROFILE}]"
  echo "  is the administrators' chain here and is not written by this run."
fi
if [[ "$CURRENT_KEY" == "$DELIVERY_AWS_ACCESS_KEY_ID" && -n "$DT_SOURCE" ]] && (( ! WRITE_RT )); then
  echo "  already in place: [${ACCOUNT}] holds ${CURRENT_KEY}, and the job-role profile exists"
else
  echo "  Your AWS command-line settings on this computer. These let the scripts act"
  echo "  as you on AWS, on staging only: your access key, and the profile that"
  echo "  switches from it into the dev-and-tester role. Nothing on AWS changes."
  echo "  In ${CRED_FILE}:"
  if [[ -z "$CURRENT_KEY" ]]; then
    echo "    add [${ACCOUNT}] holding ${DELIVERY_AWS_ACCESS_KEY_ID} (the secret is not shown)"
  elif [[ "$CURRENT_KEY" != "$DELIVERY_AWS_ACCESS_KEY_ID" ]]; then
    echo "    [${ACCOUNT}] now holds ${CURRENT_KEY}, which the onboarding retired; it will"
    echo "    hold ${DELIVERY_AWS_ACCESS_KEY_ID} instead (the secret is not shown)"
  else
    echo "    [${ACCOUNT}] already holds ${CURRENT_KEY}"
  fi
  echo "  In ${CONFIG_FILE}, appended where absent and never edited:"
  if [[ -z "$DT_SOURCE" ]]; then
    echo "    [profile ${DEV_TESTER_PROFILE}]"
    echo "    role_arn          = ${DELIVERY_DEV_TESTER_ROLE_ARN}"
    echo "    source_profile    = ${ACCOUNT}"
    echo "    role_session_name = ${ACCOUNT}"
    echo "    region            = us-east-1"
  fi
  if (( WRITE_RT )); then
    echo "    [profile ${STAGING_RUNTIME_PROFILE}]"
    echo "    role_arn          = ${DELIVERY_STAGING_RUNTIME_ROLE_ARN}"
    echo "    source_profile    = ${DEV_TESTER_PROFILE}"
    echo "    region            = us-east-1"
  fi
  if ! confirm_from_tty "Type 'APPLY' to write them: " "APPLY"; then
    cr_error "Not confirmed; nothing written."
    exit 1
  fi
  if [[ "$CURRENT_KEY" != "$DELIVERY_AWS_ACCESS_KEY_ID" ]]; then
    aws_cred_put "$CRED_FILE" "$ACCOUNT" "$DELIVERY_AWS_ACCESS_KEY_ID" "$DELIVERY_AWS_SECRET_ACCESS_KEY" \
      || cr_die "could not write the credential: ${AWS_CRED_ERROR}"
    clear_cached_sessions
  fi
  if [[ -z "$DT_SOURCE" ]]; then
    aws_config_add_role_profile "$CONFIG_FILE" "$DEV_TESTER_PROFILE" \
      "$DELIVERY_DEV_TESTER_ROLE_ARN" "$ACCOUNT" us-east-1 "$ACCOUNT" \
      || cr_die "could not write [profile ${DEV_TESTER_PROFILE}]: ${AWS_CRED_ERROR}"
  fi
  if (( WRITE_RT )); then
    aws_config_add_role_profile "$CONFIG_FILE" "$STAGING_RUNTIME_PROFILE" \
      "$DELIVERY_STAGING_RUNTIME_ROLE_ARN" "$DEV_TESTER_PROFILE" us-east-1 \
      || cr_die "could not write [profile ${STAGING_RUNTIME_PROFILE}]: ${AWS_CRED_ERROR}"
  fi
  echo "  written"
fi
DELIVERY_AWS_SECRET_ACCESS_KEY=""

# ── 7. The profiles, proved as written ───────────────────────────────────────
#
# The key was proved in memory above; this proves the files now hold it the way
# the tooling reads it, with every ARN anchored to this project's account.

step "Proving your profiles"
aws_identity_require_arn "$ACCOUNT" "$WANT_USER_ARN" \
  || cr_die "[${ACCOUNT}] in the AWS files does not resolve to ${WANT_USER_ARN}"
aws_identity_resolve "$DEV_TESTER_PROFILE" || cr_die "[profile ${DEV_TESTER_PROFILE}] did not resolve"
aws_identity_require_assumed_role "$DEV_TESTER_PROFILE" \
  || cr_die "[profile ${DEV_TESTER_PROFILE}] did not resolve to a ${DEV_TESTER_PROFILE} session"
if [[ "$AWS_IDENTITY_SESSION_NAME" != "$ACCOUNT" ]]; then
  cr_error "the ${DEV_TESTER_PROFILE} session is named '${AWS_IDENTITY_SESSION_NAME}', not ${ACCOUNT}."
  exit 1
fi
if [[ "$AWS_IDENTITY_ARN" != "$FRESH_WANT" ]]; then
  cr_error "[profile ${DEV_TESTER_PROFILE}] resolves to ${AWS_IDENTITY_ARN}, not ${FRESH_WANT}."
  exit 1
fi
echo "  [profile ${DEV_TESTER_PROFILE}] assumes ${DEV_TESTER_PROFILE} as ${ACCOUNT}"

# The chain the staging work runs on, proved where this run wrote it or where it
# already runs through the job role. On a machine whose runtime profile chains
# from footbag-operator, it is that machine's administrative chain: it is left
# as it is, and proving it here would be a fact about somebody else's identity.
RT_ROLE="${DELIVERY_STAGING_RUNTIME_ROLE_ARN##*/}"
RT_SOURCE="$(aws_config_profile_source "$CONFIG_FILE" "$STAGING_RUNTIME_PROFILE" || true)"
if [[ "$RT_SOURCE" == "$DEV_TESTER_PROFILE" ]]; then
  aws_identity_resolve "$STAGING_RUNTIME_PROFILE" || cr_die "[profile ${STAGING_RUNTIME_PROFILE}] did not resolve"
  aws_identity_require_assumed_role "$RT_ROLE" \
    || cr_die "[profile ${STAGING_RUNTIME_PROFILE}] did not resolve to a ${RT_ROLE} session"
  echo "  [profile ${STAGING_RUNTIME_PROFILE}] chains through ${DEV_TESTER_PROFILE} to ${RT_ROLE}"
else
  echo "  [profile ${STAGING_RUNTIME_PROFILE}] chains from [${RT_SOURCE:-nothing}] on this machine,"
  echo "    not through ${DEV_TESTER_PROFILE}, so it is left as it is and not proved here"
fi

# ── 8. The pinned host keys ──────────────────────────────────────────────────

step "The staging host's pinned keys"
# A delivered pin is already in place when the file verifies that host with that
# key, which is what ssh asks; how the line is written (hashed, combined with
# other names, in another order) is not the question. So a pin file that already
# works, an administrator's included, is left byte for byte.
MISSING=()
for _pin in "${DELIVERY_PINS[@]}"; do
  _pin_host="${_pin%% *}"
  _pin_key="$(cut -d' ' -f2,3 <<<"$_pin")"
  if [[ -f "$PIN" ]] \
     && grep -qF -- "$_pin_key" <<<"$(ssh-keygen -F "$_pin_host" -f "$PIN" 2>/dev/null)"; then
    continue
  fi
  MISSING+=("$_pin")
done
unset _pin_host _pin_key
# Beside the pin, the record of which instance its lines were read from, which
# is what lets a later check tell this host from a rebuilt one without the
# Lightsail call the job role is denied. Written with the pins, under the same
# confirmation; on its own when only it is missing.
RECORD_FILE="$(FOOTBAG_KNOWN_HOSTS="$PIN" known_hosts_record_path)"
RECORD_PRESENT=0
[[ -f "$RECORD_FILE" ]] && grep -qxF -- "$DELIVERY_INSTANCE_RECORD" "$RECORD_FILE" && RECORD_PRESENT=1
write_instance_record() {
  FOOTBAG_KNOWN_HOSTS="$PIN" known_hosts_record_write "$TARGET" "$DELIVERY_INSTANCE_RECORD" \
    || cr_die "the instance record ${RECORD_FILE} could not be written"
}
if (( ${#MISSING[@]} == 0 )); then
  echo "  already pinned in ${PIN}"
  if (( RECORD_PRESENT )); then
    echo "  already recorded in ${RECORD_FILE}"
  elif (( OPERATOR_PROFILE_HERE )); then
    # On an administrator's machine the record is theirs, kept by
    # install-known-hosts.sh, and this run does not rewrite it.
    cr_warn "${RECORD_FILE} does not record the instance this delivery's pins were read from; it is the administrators' record and is left as it is. Check it with: bash scripts/install-known-hosts.sh --target ${TARGET} --check"
  else
    echo "  The record of which staging instance those keys belong to, into ${RECORD_FILE}:"
    echo "    ${DELIVERY_INSTANCE_RECORD}"
    if ! confirm_from_tty "Type 'APPLY' to record it: " "APPLY"; then
      cr_error "Not confirmed; nothing written."
      exit 1
    fi
    write_instance_record
  fi
else
  echo "  The staging host's own keys, recorded on this computer so every later"
  echo "  connection can prove it reached the real staging host and not an impostor."
  echo "  They are public keys; nothing secret is written."
  echo "  Into ${PIN}, replacing any older lines for ${DELIVERY_HOST_ADDRESS} and keeping every other host's:"
  printf '    %s\n' "${DELIVERY_PINS[@]}"
  echo "  And into ${RECORD_FILE}, the instance they were read from:"
  echo "    ${DELIVERY_INSTANCE_RECORD}"
  if ! confirm_from_tty "Type 'APPLY' to pin them: " "APPLY"; then
    cr_error "Not confirmed; nothing written."
    exit 1
  fi
  PIN_DIR="$(dirname -- "$PIN")"
  mkdir -p -m 700 -- "$PIN_DIR"
  PIN_TMP="$(umask 077 && mktemp "${PIN_DIR}/.footbag_known_hosts.XXXXXX")"
  secret_file_register "$PIN_TMP"
  # A line is dropped only when one of its host names IS this address, bare or
  # with a port. A substring test would also drop 11.2.3.4 while replacing
  # 1.2.3.4, silently unpinning another host.
  if [[ -f "$PIN" ]]; then
    while IFS= read -r _pin_line; do
      _pin_keep=1
      IFS=',' read -r -a _pin_hosts <<<"${_pin_line%% *}"
      for _pin_host in "${_pin_hosts[@]}"; do
        if [[ "$_pin_host" == "$DELIVERY_HOST_ADDRESS" \
              || "$_pin_host" == "[${DELIVERY_HOST_ADDRESS}]:"* ]]; then
          _pin_keep=0
        fi
      done
      (( _pin_keep )) && printf '%s\n' "$_pin_line" >> "$PIN_TMP"
    done < "$PIN"
    unset _pin_line _pin_keep _pin_hosts _pin_host
  fi
  printf '%s\n' "${DELIVERY_PINS[@]}" >> "$PIN_TMP"
  chmod 600 "$PIN_TMP"
  mv -f -- "$PIN_TMP" "$PIN"
  write_instance_record
fi
if ! grep -q '^[^#]' <<< "$(ssh-keygen -F "$DELIVERY_HOST_ADDRESS" -f "$PIN" 2>/dev/null)" \
   || ! grep -q '^[^#]' <<< "$(ssh-keygen -F "[${DELIVERY_HOST_ADDRESS}]:${DELIVERY_HOST_PORT}" -f "$PIN" 2>/dev/null)"; then
  cr_error "${PIN} does not verify for ${DELIVERY_HOST_ADDRESS} on both ports."
  exit 1
fi
echo "  verified on port 22 and port ${DELIVERY_HOST_PORT}"
FOOTBAG_KNOWN_HOSTS="$PIN"
require_pinned_known_hosts || cr_die "${PIN} is not a usable pin file"

# ── 9. The SSH alias ─────────────────────────────────────────────────────────

ALIAS="footbag-${TARGET}"
SSH_CONFIG="${HOME}/.ssh/config"
step "The ${ALIAS} alias in ${SSH_CONFIG}"
STANZA_TMP="$(umask 077 && mktemp)"
secret_file_register "$STANZA_TMP"
_rc=0
ssh_alias_add_stanza "$SSH_CONFIG" "$ALIAS" "$DELIVERY_HOST_ADDRESS" "$DELIVERY_HOST_PORT" "$STANZA_TMP" || _rc=$?
case "$_rc" in
  0)
    echo "  This machine has no ${ALIAS} stanza. The one added connects as the shared"
    echo "  account by default, which yours cannot log in to; your own account is"
    echo "  reached through the block added above it, only through the wrapper:"
    echo ""
    # diff exits 1 for files that differ, which these do; anything else means
    # the change could not be shown, which is said rather than swallowed.
    _shown_from="$SSH_CONFIG"
    [[ -f "$SSH_CONFIG" ]] || _shown_from=/dev/null
    diff -u "$_shown_from" "$STANZA_TMP" || (( $? == 1 )) \
      || cr_warn "the change to ${SSH_CONFIG} could not be shown before it was asked for"
    unset _shown_from
    echo ""
    if ! confirm_from_tty "Type 'APPLY' to add it: " "APPLY"; then
      cr_error "Not confirmed; nothing written."
      exit 1
    fi
    mkdir -p -m 700 -- "$(dirname -- "$SSH_CONFIG")"
    [[ -e "$SSH_CONFIG" ]] || ( umask 077 && : > "$SSH_CONFIG" )
    cat "$STANZA_TMP" > "$SSH_CONFIG"
    ;;
  2)
    _host="$("$DTSK_SSH_BIN" -G "$ALIAS" </dev/null 2>/dev/null | awk '/^hostname /{print $2}' | tail -1)"
    if [[ "$_host" != "$DELIVERY_HOST_ADDRESS" ]]; then
      cr_error "your ${ALIAS} stanza points at '${_host}', not ${DELIVERY_HOST_ADDRESS}."
      echo "       It is yours and is not edited here. Correct its Hostname and re-run." >&2
      exit 1
    fi
    echo "  already present, pointing at ${DELIVERY_HOST_ADDRESS}; left as it is"
    ;;
  *)
    cr_error "could not read ${SSH_CONFIG}, or the result would not parse."
    exit 1
    ;;
esac
dtsk_ensure_match_block "$SSH_CONFIG" "$ALIAS" "$ACCOUNT" "$DEV_TESTER_PROFILE" \
  || cr_die "${ACCOUNT}'s Match block for ${ALIAS} is not in place"

# ── 10. Your own sudo password ───────────────────────────────────────────────
#
# Written into the credential file before the host changes it, so a run that
# stops in between still holds the new value on disk; a re-run then finds the
# filed password refused and the one-time one still accepted, and changes it
# again. The one file this account's password lives in is chosen by the shared
# rule, never built here.

step "Your sudo password on the ${TARGET} host"
operator_credential_file_for "$ACCOUNT" "$TARGET" \
  || cr_die "could not resolve ${ACCOUNT}'s credential file on this machine"
FILED=""
# A filed password whose file others could read is not read, and a new one is
# chosen below; that is said, with the reason, rather than passed over.
CRED_MODE_ERR="$(mktemp "$(_cr_tmp)/credmode.XXXXXX")"
if [[ -f "$OPERATOR_CREDENTIAL_FILE" ]]; then
  if operator_credential_mode_ok "$OPERATOR_CREDENTIAL_FILE" 2>"$CRED_MODE_ERR"; then
    IFS= read -r FILED < "$OPERATOR_CREDENTIAL_FILE" || true
  else
    cr_warn "${OPERATOR_CREDENTIAL_DISPLAY} was not read: $(grep -v '^[[:space:]]*$' "$CRED_MODE_ERR" | head -n 1)"
  fi
fi
if [[ -n "$FILED" ]] && sudo_accepts "$FILED"; then
  FILED=""
  echo "  already done: sudo accepts the password in ${OPERATOR_CREDENTIAL_DISPLAY}"
else
  FILED=""
  if ! sudo_accepts "$DELIVERY_HOST_PASSWORD"; then
    cr_error "the host refuses the one-time password in your delivery, and there is"
    echo "       no working password filed here. It has been used or replaced. Ask" >&2
    echo "       the holder to re-run the onboarding with --reissue, then run this" >&2
    echo "       again." >&2
    exit 1
  fi
  echo "  The one-time password in your delivery works. You now choose your own"
  echo "  password to replace it. What this password is, exactly:"
  echo "    - It is the password of YOUR OWN Linux account, ${ACCOUNT}, on the"
  echo "      ${TARGET} host. You are not root there: your account is an ordinary one"
  echo "      that may run sudo, and sudo asks for this password."
  echo "    - It is not a root password, not your AWS or GitHub password, not this"
  echo "      computer's login, and not your SSH key's passphrase. It opens nothing"
  echo "      on production."
  echo "    - Any password you like, but not empty. You type it twice, and nothing"
  echo "      is shown as you type."
  echo "    - You do not need to remember it. It is saved in"
  echo "      ${OPERATOR_CREDENTIAL_DISPLAY}, readable by you alone (mode 600), and"
  echo "      every staging script that needs it reads it from there. Nobody else"
  echo "      ever sees it."
  [[ -e "$OPERATOR_CREDENTIAL_FILE" ]] && echo "    - That file holds an older password the host no longer accepts; it is replaced."
  if ! confirm_from_tty "Type 'APPLY' to choose it: " "APPLY"; then
    cr_error "Not confirmed; the one-time password still stands."
    exit 1
  fi
  if ! vendor_secret_read "New password for ${ACCOUNT} on the ${TARGET} host (sudo): "; then
    cr_error "${VENDOR_SECRET_ERROR}"
    exit 1
  fi
  NEW_PASS="$VENDOR_SECRET_VALUE"
  VENDOR_SECRET_VALUE=""
  # Filed before the host changes, so a password the host accepts is always
  # held. Written atomically at the path a link resolves to: a restricted temp
  # copy beside it, renamed onto it, so an interrupted write never leaves the
  # file half-written and a link into another checkout survives.
  mkdir -p -m 700 -- "$(dirname -- "$OPERATOR_CREDENTIAL_FILE")"
  CRED_DEST="$(readlink -f -- "$OPERATOR_CREDENTIAL_FILE")"
  CRED_TMP="$(umask 077 && mktemp "$(dirname -- "$CRED_DEST")/.accept-onboarding.XXXXXX")"
  secret_file_register "$CRED_TMP"
  printf '%s\n' "$NEW_PASS" > "$CRED_TMP"
  chmod 600 -- "$CRED_TMP"
  mv -f -- "$CRED_TMP" "$CRED_DEST"
  {
    printf '%s\n' "$DELIVERY_HOST_PASSWORD"
    printf 'CHPW_NEW=%q\n' "$NEW_PASS"
    cat "$REMOTE_HALF"
  } | ssh_to_host 'sudo -k -S -p "" bash' || {
    cr_error "the host did not change the password. Re-run the same command."
    exit 1
  }
  if ! sudo_accepts "$NEW_PASS"; then
    cr_error "the host does not accept the new password. Re-run the same command."
    exit 1
  fi
  NEW_PASS=""
  echo "  set, proved with sudo, and filed in ${OPERATOR_CREDENTIAL_DISPLAY}"
fi
DELIVERY_HOST_PASSWORD=""

# ── 11. The acceptance marker ────────────────────────────────────────────────
#
# Which pair this account was onboarded with, recorded beside the pair. The only
# reader is setup-dev-workstation.sh --replace-key retired, which sets a pair
# aside for a re-onboarding only when this says it is the one that was accepted,
# so a pair that never reached the host is not mistaken for a retired one. It
# holds a fingerprint, nothing secret; offboarding removes it.
MARKER="${NAMED_KEY}.onboarded"
NAMED_SHA="$(ssh-keygen -l -f "${NAMED_KEY}.pub" 2>/dev/null | awk '{print $2}')"
if [[ -f "$MARKER" && "$(cat "$MARKER")" == "$NAMED_SHA" ]]; then
  :
else
  ( umask 077 && printf '%s\n' "$NAMED_SHA" > "$MARKER" )
fi

# ── 12. The delivery on the host ─────────────────────────────────────────────
#
# Last, because it is what a stopped run is resumed from: everything in it is
# now in place and proved, and its one-time password no longer works. Removed
# over your own pinned login, as you, since it is your file in your home, and
# proved gone.

step "Your delivery on the ${TARGET} host"
if ! ssh_to_host "rm -f -- \"\$HOME/${DELIVERY_NAME}\" && [ ! -e \"\$HOME/${DELIVERY_NAME}\" ]" </dev/null; then
  cr_error "could not remove ~${ACCOUNT}/${DELIVERY_NAME} on ${HOST}. Everything"
  echo "       else is in place. Run the same command again to finish." >&2
  exit 1
fi
echo "  removed from your home there; nothing in it still works"

# ── 13. The workstation, set up and checked as you ───────────────────────────
#
# The rest of what deploying and testing staging needs (the Terraform tree, the
# host address, the checks that prove the login) is the workstation setup's, run
# through the wrapper so it acts as this person on AWS and on the host together.
# As the job role it writes no stanza, no credential file and no administrator
# setting, so on a holder's own machine nothing administrative moves.
step "Your workstation, as ${ACCOUNT}"
if [[ -n "${ACCEPT_SETUP_CMD:-}" ]]; then
  echo "SYNTHETIC: setup='${ACCEPT_SETUP_CMD}' -- the workstation setup is a stand-in." >&2
  SETUP_WRAP=("$ACCEPT_SETUP_CMD")
else
  SETUP_WRAP=(bash "${SCRIPT_DIR}/as-dev-tester.sh" --account "$ACCOUNT"
    bash "${SCRIPT_DIR}/setup-operator-workstation.sh")
fi
SETUP_RC=0
echo "  The full workstation setup, then its check, both as ${ACCOUNT}:"
echo "    bash scripts/as-dev-tester.sh --account ${ACCOUNT} \\"
echo "      bash scripts/setup-operator-workstation.sh --target ${TARGET}"
echo "    (and the same with --check)"
# Run directly, not through the report library's pipe: both ask for a typed
# APPLY on this terminal. The setup failing is a warning, not the verdict: the
# check after it re-proves every outcome the setup exists to produce, and its
# failure is the error that fails this run.
SETUP_RAN=0
if confirm_from_tty "Type 'APPLY' to run them: " "APPLY"; then
  SETUP_RAN=1
  SETUP_SET_RC=0
  "${SETUP_WRAP[@]}" --target "$TARGET" || SETUP_SET_RC=$?
  (( SETUP_SET_RC == 0 )) \
    || cr_warn "the workstation setup exited ${SETUP_SET_RC}; its check, run next, decides whether anything is left to do"
  "${SETUP_WRAP[@]}" --target "$TARGET" --check || SETUP_RC=$?
else
  echo "  not run. Run them yourself when you are ready; they repeat nothing done."
fi

echo ""
echo "---- evidence for the onboarding card ----"
echo "date:          $(date -u +%Y-%m-%d)"
echo "account:       ${ACCOUNT}"
echo "fingerprint:   ${NAMED_SHA}"
echo "access key id: ${DELIVERY_AWS_ACCESS_KEY_ID}"
echo "assumed role:  ${FRESH_ARN}"
echo "------------------------------------------"
echo ""
echo "Done. You reach ${TARGET} only as yourself, through the wrapper:"
echo ""
echo "  bash scripts/as-dev-tester.sh --account ${ACCOUNT} <command>"
echo ""
echo "Tell the holder who onboarded you that this finished, with the block above."
if (( SETUP_RC != 0 )); then
  echo ""
  cr_error "The workstation check above still lists something to do; it says what."
  exit "$SETUP_RC"
fi
cr_proved "the delivery came from this project's account to ${ACCOUNT}, its pins verify ${HOST}, the profiles resolve as ${ACCOUNT}, sudo accepts the filed password, and the copy on the host is gone"
if (( SETUP_RAN )); then
  cr_proved "the workstation check passed as ${ACCOUNT}"
else
  cr_unproved "the workstation setup and its check: not run"
fi
cr_finish
