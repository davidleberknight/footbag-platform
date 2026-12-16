#!/usr/bin/env bash
# provision-url-screening-key.sh
#
# Full lifecycle for the Google Safe Browsing API key that screens
# member-submitted links, so no step of arming URL screening is a hand-typed
# aws command. The key is operator-supplied: Terraform owns the parameter shell
# and never the value, and the application reads it from Parameter Store through
# the secrets adapter at the first lookup of the process.
#
#   status     Report, per environment: whether the parameter holds a real key
#              or still holds Terraform's placeholder, what the arming switch
#              declares, and whether the two agree. Prints no key material.
#   store      Write a key into one or both environments' parameters. The value
#              travels as a file:// reference, never as an argument, so it
#              reaches neither shell history nor the process list. Every
#              destination is checked before any is written, so a bad
#              destination stops the run before any write; a write or read-back
#              that fails on the second names the one already keyed and keeps
#              the key file, so a re-run finishes. The key file is shredded
#              once all of them have
#              taken it, unless --keep-key-file with --key-file (a file the
#              script wrote from the prompt is always shredded). A failure
#              leaves the file,
#              because the vault is the only other copy. Fills only Terraform's
#              placeholder, and refuses a key that is set.
#   rotate     Replace a key that is set, in every environment named, once the
#              rotation is confirmed with a typed APPLY on the terminal. Every
#              destination must hold a set key before anything is read or
#              written; the key then travels and is proved as for store.
#
# Write the key file restricted and without a trailing newline, in a shell that
# is not recording history:
#   (umask 077 && printf %s '<key>' > /tmp/sb-key)
# The script refuses a file that is a symlink, is not a regular file, or whose
# mode is not 600 or 400.
#
# One key currently serves both environments, so `--target both` is the ordinary
# way to store: writing one and forgetting the other is the failure this exists
# to prevent. Each environment encrypts under its own KMS key even when the
# plaintext is the same.
#
# Storing a key does NOT turn screening on. That is the arming switch
# url_screening_armed, owned by Terraform and armed with scripts/arming.sh
# --switch url_screening, which owns the values file, the apply and the deploy
# in order. The order matters and this script enforces
# nothing about it, because it cannot: an environment armed with no key fails
# every URL-bearing form, so store first, then arm. `status` shows you both
# halves.
#
# Usage:
#   scripts/provision-url-screening-key.sh status
#   scripts/provision-url-screening-key.sh --profile <p> status
#   scripts/provision-url-screening-key.sh --target both store
#   scripts/provision-url-screening-key.sh --target production store
#   scripts/provision-url-screening-key.sh --target both rotate
#
# store with no --key-file prompts for the key with input hidden, writes its own
# restricted file, and shreds it afterwards. That is the ordinary way to run it:
# nothing about the key reaches the command line, so nothing reaches shell
# history. Pass --key-file only when there is no terminal to prompt on.
#
# Flags:
#   --target staging|production|both   Environment(s) to act on. Default: both.
#   --key-file <path>               File holding the key, no trailing newline.
#                                   Optional; prompts when omitted.
#   --profile <p>                   AWS profile; else the identity this run
#                                   settles and proves.
#   --keep-key-file                 Do not shred the --key-file file after
#                                   storing; a prompted key's file is always
#                                   shredded.
set -euo pipefail

TARGET_ENV="both"
KEY_FILE=""
AWS_PROFILE_ARG=""
KEEP_KEY_FILE=0
PROMPTED_KEY_FILE=0
# Set the moment the key lands in its first environment. It is what tells the
# interrupt handler below which of the two cleanup rules applies, and it has to
# be a global because the write loop's own list of destinations is local to it.
KEY_REACHED_DESTINATION=0
ACTION=""

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot truncate the help text or run past it into the script body.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_ENV="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --key-file)
      KEY_FILE="${2:-}"
      shift 2 || { echo "ERROR: --key-file requires an argument" >&2; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --keep-key-file)
      KEEP_KEY_FILE=1
      shift
      ;;
    -h|--help)
      usage
      ;;
    status|store|rotate)
      ACTION="$1"
      shift
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      usage
      ;;
  esac
done

[[ -n "$ACTION" ]] || { echo "ERROR: name an action: status, store or rotate." >&2; usage; }

# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-profile.sh"
# shellcheck source=lib/vendor-secret.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/vendor-secret.sh"

# Validated by the shared check, then mapped. `both` is an accepted value here
# because one key currently serves both environments, which makes it the
# ordinary case rather than a shortcut.
require_target "$TARGET_ENV" staging production both || exit 2

case "$TARGET_ENV" in
  both) ENVS=(staging production) ;;
  *)    ENVS=("$TARGET_ENV") ;;
esac

AWS_ARGS=()
if [[ -n "$AWS_PROFILE_ARG" ]]; then
  AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile. Nothing here asks the operator to export anything.
  aws_profile_ensure || exit 1
fi

# Terraform seeds every operator-supplied secret shell with this prefix, and the
# live adapter treats a value carrying it as "not configured" rather than
# sending it to Google. Reading it here is what lets status tell an environment
# that was applied but never keyed from one that is genuinely ready.
PLACEHOLDER_PREFIX="TODO-"

param_for() { echo "/footbag/$1/secrets/safe_browsing_api_key"; }
switch_for() { echo "/footbag/$1/app/url_screening_armed"; }
kms_for() { echo "alias/footbag-$1"; }

# Classify the stored value without ever printing it: absent, placeholder, or a
# real key reported only by length.
key_state_for() {
  local env="$1" param value
  param="$(param_for "$env")"
  if ! aws ssm get-parameter --name "$param" "${AWS_ARGS[@]}" >/dev/null 2>&1; then
    echo "absent"
    return
  fi
  value=$(
    aws ssm get-parameter --name "$param" --with-decryption \
      --query 'Parameter.Value' --output text "${AWS_ARGS[@]}" 2>/dev/null
  ) || { echo "unreadable"; return; }
  if [[ -z "$value" ]]; then
    echo "empty"
  elif [[ "$value" == "${PLACEHOLDER_PREFIX}"* ]]; then
    echo "placeholder"
  else
    echo "set:${#value}"
  fi
}

do_status() {
  local env param switch key_state switch_value
  echo "== URL screening key and switch =="
  for env in "${ENVS[@]}"; do
    param="$(param_for "$env")"
    switch="$(switch_for "$env")"
    key_state="$(key_state_for "$env")"
    switch_value=$(
      aws ssm get-parameter --name "$switch" --query 'Parameter.Value' \
        --output text "${AWS_ARGS[@]}" 2>/dev/null
    ) || switch_value="absent"
    echo ""
    echo "  ${env}"
    case "$key_state" in
      absent)
        echo "    key:      parameter ABSENT (${param}); terraform apply creates the shell" ;;
      placeholder)
        echo "    key:      placeholder only; this environment has never been keyed" ;;
      empty)
        echo "    key:      present but EMPTY; store a key before arming" ;;
      unreadable)
        echo "    key:      present but could not be read; check the profile's KMS access" ;;
      set:*)
        echo "    key:      set (${key_state#set:} characters); value not shown" ;;
    esac
    echo "    switch:   url_screening_armed = ${switch_value}"
    if [[ "$switch_value" == "armed" && "$key_state" != set:* ]]; then
      # Deliberately on stdout with the rest of the report: a warning that lands
      # out of position under a pipe is a warning read against the wrong row.
      echo "    WARNING:  armed with no usable key. Every URL-bearing form on this"
      echo "              environment fails until a key is stored and a deploy runs."
    fi
    if [[ "$switch_value" == "dark" && "$key_state" == set:* ]]; then
      echo "    note:     keyed but dark; screening is off until the switch is armed:"
      echo "                scripts/arming.sh --target ${env} --switch url_screening --state armed"
      echo "              That script owns the values file, the apply and the deploy"
      echo "              in order, and refuses to arm without a usable key."
    fi
  done
}

# Shred only where the key actually reached every destination. A failure
# part-way through must leave the file: the vault is the only other copy, and
# destroying an operator's key because the second environment was unreachable
# turns a retry into a trip back to the Google console.
shred_key_file() {
  shred -u "$KEY_FILE" 2>/dev/null || rm -f "$KEY_FILE" 2>/dev/null || true
}

# Without this, an interrupt between the prompt and either outcome would leave a
# live vendor key sitting in a shared temp directory with nothing to collect it.
# The two cleanup rules above decide what happens; this only makes them apply when
# the operator presses ctrl-c rather than only when the script runs to an end.
#
# Which rule applies turns on whether the key has reached an environment yet.
# Before it has, a file this script created from a prompt is a copy nobody asked
# for and it is shredded. After it has, the rule above governs instead: the file
# stays so the run can be retried, because the vault is the only other copy and
# destroying it over an unreachable second environment turns a retry into a trip
# back to the vendor's console.
#
# INT and TERM only, deliberately not EXIT: the ordinary paths already decide
# this for themselves, and an EXIT trap would fight them.
interrupt_key_file() {
  trap '' INT TERM
  if (( PROMPTED_KEY_FILE )) && (( ! KEY_REACHED_DESTINATION )) \
     && [[ -n "$KEY_FILE" && -f "$KEY_FILE" ]]; then
    shred_key_file
    echo "" >&2
    echo "Interrupted before the key reached any environment. The key file this script" >&2
    echo "created was shredded; nothing was stored. Re-run to try again." >&2
  elif (( KEY_REACHED_DESTINATION )); then
    echo "" >&2
    echo "Interrupted after the key reached at least one environment. ${KEY_FILE} is left" >&2
    echo "in place so you can re-run; delete it yourself once every environment is keyed." >&2
  fi
  exit 130
}
trap interrupt_key_file INT TERM

# Refuses, with exit 2, when there is no terminal to prompt for the key on.
# The gate is whether the controlling terminal can actually be opened, not
# whether stdout is one and not whether the device node looks readable.
# Testing stdout refuses a perfectly interactive run whose output happens to
# be piped; testing the permission bits passes in a session with no
# controlling terminal at all, because /dev/tty is a world-readable node
# whose open fails rather than whose mode denies. Only the open tells the
# truth, so attempt one in a subshell.
require_prompt_terminal() {
  if ! (exec 3< /dev/tty) 2>/dev/null; then
    echo "ERROR: no terminal to prompt on, and no --key-file given." >&2
    echo "       Run this interactively, or write the key to a restricted file first:" >&2
    echo "         (umask 077 && printf %s '<key>' > /tmp/sb-key)   # records the key in shell history" >&2
    exit 2
  fi
}

# A shape refusal. A file this script wrote from the prompt holds a key that has
# reached no environment, and the vault holds the key, so it is shredded; a file
# the operator passed is theirs and is left alone.
refuse_key_shape() {
  (( PROMPTED_KEY_FILE )) && shred_key_file
  exit 1
}

# Leaves a restricted file holding the key in KEY_FILE, checked for shape.
acquire_key_file() {
  # No --key-file: read the key from the terminal without echoing it, and write
  # the restricted file ourselves. This is the ordinary way to run store. The
  # alternative asks an operator to compose a redirection containing the key,
  # which puts it in shell history and, at the default umask, in a file the rest
  # of the workstation can read.
  #
  # Read from /dev/tty rather than stdin, and refuse when there is no terminal:
  # a caller redirecting a credential file into this script would otherwise have
  # its first line consumed as the key.
  if [[ -z "$KEY_FILE" ]]; then
    require_prompt_terminal
    KEY_FILE=$(mktemp /tmp/footbag-sb-key.XXXXXX)
    chmod 600 "$KEY_FILE"
    PROMPTED_KEY_FILE=1
    printf '%s\n' 'The key is a Google Cloud API key restricted to the Safe Browsing API (Google Cloud console, APIs and Services, Credentials), kept in the vault entry google-safe-browsing.' > /dev/tty
    printf 'Paste the Safe Browsing API key (input hidden), then press enter: ' > /dev/tty
    local typed=""
    IFS= read -rs typed < /dev/tty
    printf '\n' > /dev/tty
    printf %s "$typed" > "$KEY_FILE"
    unset typed
  fi

  # A regular file, and not a symlink. Both matter: -r and -s are true for a
  # directory, whose shape checks all silently pass; and the shred below follows
  # a symlink, so a link pointing at something else would have that file's
  # contents stored as the key and then destroyed.
  if [[ -L "$KEY_FILE" ]]; then
    echo "ERROR: --key-file '$KEY_FILE' is a symlink; pass the file itself." >&2
    exit 1
  fi
  if [[ ! -f "$KEY_FILE" ]]; then
    echo "ERROR: --key-file '$KEY_FILE' is not a regular file." >&2
    exit 1
  fi
  [[ -r "$KEY_FILE" ]] || { echo "ERROR: --key-file '$KEY_FILE' is not readable." >&2; exit 1; }

  # Mode, the same refusal the deploy wrapper applies to the operator credential
  # file. A key sitting at the default umask is readable by every account on the
  # workstation for as long as it exists.
  local mode
  mode=$(stat -c '%a' "$KEY_FILE" 2>/dev/null || echo "unknown")
  if [[ "$mode" != "600" && "$mode" != "400" ]]; then
    echo "ERROR: --key-file '$KEY_FILE' has mode ${mode}; expected 600 or 400." >&2
    echo "       Create it restricted: (umask 077 && printf %s '<key>' > '$KEY_FILE')" >&2
    exit 1
  fi

  # Shape checks, all before any write, so a bad paste is caught here rather
  # than at the first member submission. A trailing newline is the common one:
  # it reaches Google as part of the key and fails authentication.
  if [[ ! -s "$KEY_FILE" ]]; then
    echo "ERROR: --key-file '$KEY_FILE' is empty." >&2
    refuse_key_shape
  fi
  if [[ $(wc -l < "$KEY_FILE") -gt 0 ]]; then
    echo "ERROR: --key-file '$KEY_FILE' contains a newline; the key would be stored with it." >&2
    echo "       Write it restricted and without one, in a shell that is not recording history:" >&2
    echo "         (umask 077 && printf %s '<key>' > '$KEY_FILE')" >&2
    refuse_key_shape
  fi
  if grep -q '[[:space:]]' "$KEY_FILE"; then
    echo "ERROR: --key-file '$KEY_FILE' contains whitespace; a Safe Browsing key has none." >&2
    refuse_key_shape
  fi
  if grep -q "^${PLACEHOLDER_PREFIX}" "$KEY_FILE"; then
    echo "ERROR: --key-file '$KEY_FILE' holds Terraform's placeholder, not a key." >&2
    refuse_key_shape
  fi
}

# check_destinations store|rotate
#
# Every destination is checked before any of them is written, so --target both
# cannot write one environment and then discover the other is unreachable, or
# is in the other state. Store fills only the placeholder Terraform seeded (or
# an empty value) and never replaces a key that is set; rotate replaces only a
# key that is set, so it cannot become a second way to store a first one.
check_destinations() {
  local want="$1" env param state
  for env in "${ENVS[@]}"; do
    param="$(param_for "$env")"
    if ! aws ssm get-parameter --name "$param" "${AWS_ARGS[@]}" >/dev/null 2>&1; then
      echo "ERROR: ${param} is not readable." >&2
      echo "       Either terraform/${env} has not been applied, so the parameter shell" >&2
      echo "       does not exist, or this profile cannot read it. Nothing was written." >&2
      exit 1
    fi
    state="$(key_state_for "$env")"
    case "${want}:${state}" in
      store:placeholder|store:empty|rotate:set:*) ;;
      store:set:*)
        echo "ERROR: ${param} already holds a real key; this run never replaces a key that is set." >&2
        echo "       Nothing was written. To replace it, rotate it:" >&2
        echo "         $0 --target ${TARGET_ENV} rotate" >&2
        exit 1
        ;;
      rotate:placeholder|rotate:empty)
        echo "ERROR: ${param} holds no real key yet (${state}), so there is nothing to rotate." >&2
        echo "       Nothing was written. Store the first one:" >&2
        echo "         $0 --target ${env} store" >&2
        exit 1
        ;;
      *)
        echo "ERROR: ${param} could not be read (${state}). Nothing was written." >&2
        exit 1
        ;;
    esac
  done
}

# Writes the key file to every destination and proves each write by reading it
# back, then shreds the local copy once every destination holds it.
write_key_everywhere() {
  local env param kms written=()
  for env in "${ENVS[@]}"; do
    param="$(param_for "$env")"
    kms="$(kms_for "$env")"
    if ! aws ssm put-parameter \
      --name "$param" \
      --type SecureString \
      --key-id "$kms" \
      --value "file://${KEY_FILE}" \
      --overwrite \
      "${AWS_ARGS[@]}" >/dev/null; then
      echo "ERROR: writing ${param} failed." >&2
      if (( ${#written[@]} > 0 )); then
        echo "       Already written: ${written[*]}. Those are keyed; this one is not." >&2
      fi
      echo "       The key file is left in place so you can re-run; delete it yourself" >&2
      echo "       once every environment is keyed." >&2
      exit 1
    fi
    # The outcome, not the invocation: the parameter must now hold this key.
    # The key file stays in place on a failure, as for a failed write.
    if ! ssm_secret_reads_back "$param" "$(< "$KEY_FILE")" "${AWS_ARGS[@]}"; then
      echo "ERROR: ${VENDOR_SECRET_ERROR}." >&2
      if (( ${#written[@]} > 0 )); then
        echo "       Already written: ${written[*]}. Those are keyed; this one is not." >&2
      fi
      echo "       The key file is left in place so you can re-run." >&2
      exit 1
    fi
    written+=("$param")
    KEY_REACHED_DESTINATION=1
    echo "Stored the key in ${param} (SecureString, ${kms}), read back and confirmed."
  done

  # Every destination took it, so the local copy has no remaining purpose. A file
  # this script created from a prompt is always shredded: the operator never
  # asked for it to exist, so leaving it would be a copy nobody knows about.
  if (( ! KEEP_KEY_FILE )) || (( PROMPTED_KEY_FILE )); then
    shred_key_file
    (( PROMPTED_KEY_FILE )) || echo "Shredded ${KEY_FILE}."
  fi
}

do_store() {
  # A key file the operator supplied is checked first, and the terminal when the
  # key is to be typed, neither calling AWS; then every destination; and only
  # then is the key asked for, so a destination refusal never leaves a typed key
  # in the temp directory.
  if [[ -n "$KEY_FILE" ]]; then
    acquire_key_file
    check_destinations store
  else
    require_prompt_terminal
    check_destinations store
    acquire_key_file
  fi
  write_key_everywhere

  echo ""
  echo "The application resolves this lazily on the first lookup of the process,"
  echo "so a running host needs a deploy before it uses the new value."
  echo "Storing a key does not turn screening on: arm it with scripts/arming.sh"
  echo "--switch url_screening, which owns the values file, the apply and the deploy."
  echo "Re-run this script's status action to see both halves."
}

do_rotate() {
  local env

  # Before anything is read, so a rotation that cannot happen asks for no key.
  check_destinations rotate

  if ! terminal_present; then
    echo "ERROR: rotating the key needs a typed confirmation on a terminal, and" >&2
    echo "       there is none here. Nothing was written." >&2
    exit 1
  fi
  echo "Rotating the Safe Browsing API key in: ${ENVS[*]}."
  echo "This replaces the key every URL-bearing form is screened with. Create the"
  echo "new key in the Google Cloud console and record it in the vault first, and"
  echo "delete the old key there only once every host below has restarted."
  if ! confirm_from_tty "Type 'APPLY' to rotate it, anything else to abort: " "APPLY"; then
    echo "Aborted. Nothing was read and nothing was written." >&2
    exit 1
  fi

  acquire_key_file
  write_key_everywhere

  echo ""
  echo "Each running host keeps the old key until its service restarts: the"
  echo "application reads the key once and keeps it for the life of the process."
  echo "Restart each environment rotated (production asks for its sudo password at"
  echo "the terminal; staging's is redirected from its file):"
  for env in "${ENVS[@]}"; do
    if [[ "$env" == "production" ]]; then
      echo "  bash scripts/restart-host.sh --target ${env}"
    else
      echo "  < ~/AWS/AWS_OPERATOR.txt \\"
      echo "    bash scripts/restart-host.sh --target ${env}"
    fi
  done
}

case "$ACTION" in
  status) do_status ;;
  store)  do_store ;;
  rotate) do_rotate ;;
esac
