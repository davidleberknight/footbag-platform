#!/usr/bin/env bash
# provision-ssm-secret.sh
#
# Writes a generated opaque secret into one environment's Parameter Store entry,
# so no step of provisioning or rotating it is a hand-typed aws command. These
# are the secrets Terraform declares but deliberately does not hold: the shell
# carries a placeholder and `lifecycle { ignore_changes = [value] }`, and the
# real value is written here instead.
#
# Why the value is not Terraform-generated. A `random_id` result is stored in
# Terraform state in plaintext by construction, so a Terraform-owned secret is a
# secret in the state file. A saved plan committed under an unmatched ignore
# rule published two of these for seven weeks. Encrypting the state harder does
# not reach that; keeping the value out of it does.
#
#   status     Report, for the named environment and secret, whether the
#              parameter holds a real value or still holds Terraform's
#              placeholder. Prints no secret material, only a length. Absent,
#              placeholder, empty and set are answers and exit 0; a parameter
#              this profile cannot read is an error, with the CLI's reason.
#   store      Generate a fresh value and write it over Terraform's
#              placeholder. The value travels as a file:// reference, never as
#              an argument, so it reaches neither shell history nor the process
#              list, and the temporary file is shredded once the write lands.
#   rotate     Replace a real value with a fresh one, the same way, once the
#              rotation is confirmed on the terminal.
#
# Overwriting a parameter that already holds a real value is a rotation, and only
# `rotate` does it: `store` refuses a value that is set. A rotation has
# consequences the caller has to accept out loud, so `rotate` refuses to proceed
# without a typed confirmation on the terminal. Writing over the placeholder is
# first provisioning and needs no confirmation, because there is nothing to lose.
#
# One environment per run, and no `--target both`. Each environment's value is
# independent and must differ, so a mode that wrote one value to both would be
# wrong for every secret this script handles. Rotating two environments is two
# runs, deliberately.
#
# Ends with the closing report (scripts/lib/closing-report.sh) on stderr. A
# temporary file that could only be removed, not shredded, is listed there as a
# warning, and one that could be neither as an error.
#
# Usage:
#   scripts/provision-ssm-secret.sh --target staging --secret session_secret status
#   scripts/provision-ssm-secret.sh --target production --secret session_secret store
#   scripts/provision-ssm-secret.sh --target production --secret session_secret rotate
#
# Flags:
#   --target staging|production        Required. The environment to act on.
#   --secret <name>                 Required. One of the supported names below.
#   --profile <p>                   AWS profile; else the identity this run
#                                   settles and proves.
set -euo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

TARGET_ENV=""
SECRET_NAME=""
AWS_PROFILE_ARG=""
ACTION=""

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot truncate the help text or run past it into the script body.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_ENV="${2:-}"
      shift 2 || { cr_error "--target requires an argument"; exit 2; }
      ;;
    --secret)
      SECRET_NAME="${2:-}"
      shift 2 || { cr_error "--secret requires an argument"; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { cr_error "--profile requires an argument"; exit 2; }
      ;;
    -h|--help)
      usage
      cr_finish
      ;;
    status|store|rotate)
      ACTION="$1"
      shift
      ;;
    *)
      usage >&2
      cr_error "unknown argument '$1'"
      exit 2
      ;;
  esac
done

[[ -n "$ACTION" ]] || { usage >&2; cr_error "name an action: status, store or rotate."; exit 2; }

# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-profile.sh"

require_target "$TARGET_ENV" staging production || { cr_error "--target must name staging or production (see above)"; exit 2; }

# An allowlist rather than a free-form parameter name, and the safety property is
# the point rather than tidiness: a mistyped name must not create a parameter
# Terraform never declared, sitting outside every apply and every inventory,
# holding a live secret nothing reads. Adding a secret here is one line, and it
# belongs to whichever change adds the Terraform shell for it.
case "$SECRET_NAME" in
  session_secret) ;;
  "")
    cr_error "--secret is required. Supported: session_secret."
    exit 2
    ;;
  *)
    echo "A secret Terraform generates, or one an operator pastes from a" >&2
    echo "provider console, is not this script's job." >&2
    cr_error "--secret '$SECRET_NAME' is not one this script provisions. Supported: session_secret."
    exit 2
    ;;
esac

AWS_ARGS=()
if [[ -n "$AWS_PROFILE_ARG" ]]; then
  AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile. Nothing here asks the operator to export anything.
  aws_profile_ensure || cr_die "no AWS identity could be settled for this run (see above)"
fi

PARAM="/footbag/${TARGET_ENV}/secrets/${SECRET_NAME}"
KMS_ALIAS="alias/footbag-${TARGET_ENV}"

# Terraform seeds every operator-supplied secret shell with this prefix. The
# deploy's own shape gate rejects a value carrying it, and the application's
# boot check refuses the placeholder because it is shorter than the
# 32-character minimum. Reading it here is what lets status tell an environment that was
# applied but never provisioned from one that is genuinely ready.
PLACEHOLDER_PREFIX="TODO-"

# The temporary file holding a generated value, and what became of it: shredded,
# removed (only unlinked, its blocks not overwritten) or left.
SECRET_FILE=""
DISPOSED=""
dispose_secret_file() {
  local err
  [[ -n "$SECRET_FILE" && -e "$SECRET_FILE" ]] || return 0
  if err="$(shred -u -- "$SECRET_FILE" 2>&1)"; then
    DISPOSED="shredded"
  elif rm -f -- "$SECRET_FILE" 2>/dev/null && [[ ! -e "$SECRET_FILE" ]]; then
    DISPOSED="removed"
    cr_warn "the temporary file that held the new ${SECRET_NAME} could not be shredded, only removed, so its contents may remain on disk: $(tail -n 1 <<<"${err:-shred printed nothing}")"
  else
    DISPOSED="left"
    cr_error "the temporary file ${SECRET_FILE} holds the new ${SECRET_NAME} and could be neither shredded nor removed; delete it by hand: $(tail -n 1 <<<"${err:-shred printed nothing}")"
  fi
  SECRET_FILE=""
}
# Registered rather than left to the end of the happy path: a generated secret
# that survives an interrupt is a live credential nobody is looking for.
cr_cleanup dispose_secret_file

# Classify the stored value without ever printing it. Sets STATE to absent,
# empty, placeholder, set:<length> or unreadable, and STATE_WHY to the CLI's own
# reason when the read failed. Only ParameterNotFound is absent: any other
# failure (an expired credential, a refused call, a key it cannot decrypt with)
# is unreadable, never taken for a parameter that does not exist. Called
# directly rather than in a command substitution, so the reason survives. The
# decrypting read keeps its stdout, the value, in this shell only, and only its
# stderr, which carries no value, is written to the run's private temp area.
STATE=""
STATE_WHY=""
read_state() {
  local value errf
  STATE=""
  STATE_WHY=""
  errf="$(mktemp "$(_cr_tmp)/ssm-read.XXXXXX")"
  if ! value=$(
    aws ssm get-parameter --name "$PARAM" --with-decryption \
      --query 'Parameter.Value' --output text "${AWS_ARGS[@]}" 2>"$errf"
  ); then
    STATE_WHY="$(tail -n 1 "$errf")"
    STATE_WHY="${STATE_WHY:-the aws CLI printed nothing}"
    rm -f -- "$errf"
    case "$STATE_WHY" in
      *ParameterNotFound*) STATE="absent" ;;
      *) STATE="unreadable" ;;
    esac
    return 0
  fi
  rm -f -- "$errf"
  if [[ -z "$value" ]]; then
    STATE="empty"
  elif [[ "$value" == "${PLACEHOLDER_PREFIX}"* ]]; then
    STATE="placeholder"
  else
    STATE="set:${#value}"
  fi
}

do_status() {
  local state
  read_state
  state="$STATE"
  echo "== ${SECRET_NAME} (${TARGET_ENV}) =="
  echo "  parameter: ${PARAM}"
  case "$state" in
    absent)
      echo "  value:     parameter ABSENT; terraform apply creates the shell" ;;
    placeholder)
      echo "  value:     placeholder only; this environment has never been provisioned" ;;
    empty)
      echo "  value:     present but EMPTY; store a value before deploying" ;;
    unreadable)
      echo "  value:     could not be read; the reason is in the closing report" ;;
    set:*)
      echo "  value:     set (${state#set:} characters); value not shown" ;;
  esac
  if [[ "$state" == unreadable ]]; then
    cr_die "${PARAM} could not be read with this profile, so its state is unknown: ${STATE_WHY}"
  fi
  if [[ "$state" != set:* ]]; then
    echo "  next:      $0 --target ${TARGET_ENV} --secret ${SECRET_NAME} store"
  fi
  cr_proved "${PARAM} read as ${state%%:*}"
}

do_store() {
  local state

  readable_state
  state="$STATE"

  # A real value is in service, and a re-run of first provisioning must never
  # replace it. Replacing one is a rotation, which has its own named action.
  if [[ "$state" == set:* ]]; then
    echo "To replace it, rotate it:" >&2
    echo "  $0 --target ${TARGET_ENV} --secret ${SECRET_NAME} rotate" >&2
    cr_die "${PARAM} already holds a real value; store never replaces a key that is set. Nothing was generated and nothing was written."
  fi

  write_fresh_value
}

do_rotate() {
  local state typed

  readable_state
  state="$STATE"

  # Nothing to rotate: first provisioning is store's, so the named rotation
  # path cannot quietly become a second way to store.
  if [[ "$state" != set:* ]]; then
    echo "Store the first one:" >&2
    echo "  $0 --target ${TARGET_ENV} --secret ${SECRET_NAME} store" >&2
    cr_die "${PARAM} holds no real value yet, so there is nothing to rotate. Nothing was generated and nothing was written."
  fi

  # Overwriting a real value is a rotation. For the session secret it signs no
  # one out, but it voids in-flight notices and outstanding unsubscribe links,
  # breaks claim-address matching across the rotation, and lets every barred
  # address register again, because the barred list is keyed by this value and
  # cannot be re-keyed, so it is not a thing to discover afterwards.
  if ! (exec 3< /dev/tty) 2>/dev/null; then
    cr_die "${PARAM} already holds a real value, and rotating it needs a typed confirmation on a terminal. There is none here."
  fi
  echo "${PARAM} already holds a value (${state#set:} characters)."
  case "$SECRET_NAME" in
    session_secret)
      echo "Rotating it on ${TARGET_ENV} signs no one out, but voids in-flight notices"
      echo "and outstanding unsubscribe links, breaks claim-address matching across the"
      echo "rotation, and lets every barred (expelled) address register again, because"
      echo "the barred list is keyed by this value and cannot be re-keyed. The host"
      echo "serves the old value until a deploy runs."
      ;;
  esac
  echo "Nothing goes in the vault: the new value is generated here and kept only"
  echo "in Parameter Store, and a lost one is replaced by storing a fresh one."
  tty_discard_pending
  printf "Type 'APPLY' to rotate it, anything else to abort: " > /dev/tty
  IFS= read -r typed < /dev/tty
  if [[ "$typed" != "APPLY" ]]; then
    cr_die "Aborted. Nothing was generated and nothing was written."
  fi

  write_fresh_value
}

# Sets STATE to the destination's state, refusing a parameter this run cannot
# write to or read back. Called directly rather than in a command substitution,
# so its refusals end the run instead of only a subshell.
readable_state() {
  # Check the destination before generating anything. A value minted against a
  # parameter that turns out to be unreachable is a live credential with nowhere
  # to go, and the operator has no way to know whether it landed.
  read_state
  if [[ "$STATE" == "absent" ]]; then
    cr_die "${PARAM} does not exist: terraform/${TARGET_ENV} has not been applied, so the parameter shell is missing. Nothing was generated and nothing was written. (${STATE_WHY})"
  fi
  if [[ "$STATE" == "unreadable" ]]; then
    cr_die "${PARAM} could not be read with this profile, and storing without being able to read back would leave no way to tell whether it worked. Nothing was generated and nothing was written: ${STATE_WHY}"
  fi
}

# Generates a fresh value, writes it and proves the write by reading it back.
write_fresh_value() {
  local state

  # 32 bytes as 64 lowercase hex characters. That clears the application's
  # 32-character floor, carries no '#' (which would end the line early in the
  # systemd EnvironmentFile the deploy writes), and cannot collide with the
  # 'changeme' placeholder any of the guards look for.
  SECRET_FILE=$(mktemp -t footbag-ssm-secret.XXXXXX)
  chmod 600 "$SECRET_FILE"
  openssl rand -hex 32 | tr -d '\n' > "$SECRET_FILE"

  if [[ $(wc -c < "$SECRET_FILE") -ne 64 ]]; then
    cr_die "generated value is not 64 characters; refusing to store it."
  fi

  # The CLI's message stays on the terminal rather than in the report, which a
  # calling run may keep in a file: a refused write is not known never to echo
  # what it was handed.
  if ! aws ssm put-parameter \
    --name "$PARAM" \
    --type SecureString \
    --key-id "$KMS_ALIAS" \
    --value "file://${SECRET_FILE}" \
    --overwrite \
    "${AWS_ARGS[@]}" >/dev/null; then
    cr_die "writing ${PARAM} failed; the aws CLI's own message is above. Nothing was changed."
  fi
  dispose_secret_file

  # Read back rather than trusting the write. The failure this catches is a
  # parameter that took the value under the wrong key, or took a truncated one.
  read_state
  state="$STATE"
  if [[ "$state" != "set:64" ]]; then
    cr_die "wrote ${PARAM} but read it back as '${state}', expected set:64${STATE_WHY:+ (${STATE_WHY})}. Investigate before deploying; the host may now be out of step."
  fi

  echo "Stored a fresh ${SECRET_NAME} in ${PARAM} (SecureString, ${KMS_ALIAS}), 64 characters."
  echo ""
  case "$DISPOSED" in
    shredded)
      echo "The value is not on this host: it went straight from openssl to Parameter"
      echo "Store and the temporary file was shredded. Terraform never sees it, so it"
      echo "is not in state." ;;
    *)
      echo "The value went straight from openssl to Parameter Store, but the temporary"
      echo "file was not shredded; the closing report says what became of it."
      echo "Terraform never sees it, so it is not in state." ;;
  esac
  echo ""
  echo "A running host still holds the previous value. Deploy to pick this one up:"
  echo "  ./deploy_to_aws.sh --target ${TARGET_ENV}"
  cr_proved "${PARAM} holds a fresh 64-character value, read back after the write"
  cr_unproved "the running host: it serves the previous value until a deploy"
}

case "$ACTION" in
  status) do_status ;;
  store)  do_store ;;
  rotate) do_rotate ;;
esac
cr_finish
