#!/usr/bin/env bash
# provision-archive-signing-key.sh
#
# Full lifecycle for the archive cookie-signing keypair, so no step of the
# archive bring-up is a hand-typed openssl chain. CloudFront validates the
# archive's signed cookies against a public key Terraform registers; the
# private half signs them and must reach SSM without ever passing through a
# process argument or shell history.
#
#   generate   Create this environment's 2048-bit RSA keypair in the operator
#              key directory (default ~/AWS), named archive-signing-key-<env>
#              .pem and .pub, 0600 on the private half. Refuses to overwrite an
#              existing key: a replaced key invalidates every cookie signed with
#              the old one, so replacing one is a rotation (below), and --force
#              is only for a key that was never registered with CloudFront.
#              Every environment gets its own keypair, because a shared one
#              makes one environment's CloudFront key group validate cookies
#              signed by a key another environment's Parameter Store holds.
#              With --next it creates the rotation's incoming keypair instead,
#              archive-signing-key-<env>-next.pem and .pub, beside the current
#              one.
#   store      Upload the private half to the environment's SSM SecureString,
#              over the placeholder Terraform seeded. The value travels as a
#              file:// reference, never as an argument. Refuses a key that is
#              set.
#   tfvars     Print the archive_signing_public_key and
#              archive_signing_public_key_retiring assignments in the exact
#              heredoc shape terraform.tfvars expects, ready to paste or
#              redirect. A retyped or line-wrapped key passes the PEM-header
#              validation and only fails at apply, which is why this is
#              emitted rather than transcribed. Plain, the current key signs
#              and nothing is retiring; with --rotation, the next key signs and
#              the current one is retiring, so both stay trusted.
#   rotate     Replace the stored private key with the next one, once the
#              typed APPLY is given on a terminal. Refuses unless a real key is
#              stored, and then by whether the platform has published a
#              key-pair id. Where it has, refuses unless that id is the next
#              key's own, read back from CloudFront: a cookie names the key
#              that signed it, so signing with the next key under any other id
#              is refused at the edge. Where it has not, the edge gate is off
#              and the platform signs no archive cookies, so it refuses only
#              unless the next key is registered with CloudFront.
#   promote    After the rotation, make the next keypair the current one,
#              destroying the old private key, which signs nothing any more.
#              Refuses unless Parameter Store holds the next key.
#   status     Report what exists: local keypairs, SSM parameter, and whether
#              the stored key matches the local one. A parameter that does not
#              exist yet is part of the report; one that cannot be read exits 1
#              with AWS's message, since nothing can be said about it.
#   all        generate (if absent), store, then tfvars.
#
# A rotation, in order: generate --next; tfvars --rotation into the values
# file; terraform apply; rotate; deploy; wait one session lifetime (the
# jwt_expiry_hours setting, 24 hours unless an admin changed it: an archive
# cookie expires with the session it was issued beside); promote; tfvars into
# the values file, clearing the retiring key; terraform apply.
#
# The private key never leaves the operator workstation except into SSM, and
# is never printed. Only the public half is ever displayed.
#
# Usage:
#   scripts/provision-archive-signing-key.sh --target staging status
#   scripts/provision-archive-signing-key.sh --target staging --profile <p> all
#   scripts/provision-archive-signing-key.sh --target production --profile <p> store
#   scripts/provision-archive-signing-key.sh --target production generate --next
#   scripts/provision-archive-signing-key.sh --target production tfvars --rotation
#   scripts/provision-archive-signing-key.sh --target production --profile <p> rotate
#   scripts/provision-archive-signing-key.sh --target production --profile <p> promote
#
# Flags:
#   --target staging|production   Target environment (required).
#   --profile <p>              AWS profile; else the identity this workstation's
#                              tooling supplies and proves for the run.
#   --key-dir <path>           Operator key directory (default ~/AWS).
#   --force                    Allow overwriting an existing local keypair that
#                              was never registered with CloudFront.
#   --next                     With generate: the rotation's incoming keypair.
#   --rotation                 With tfvars: the next key signs, the current one
#                              is retiring.
set -euo pipefail

# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-profile.sh"
# shellcheck source=lib/vendor-secret.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/vendor-secret.sh"
# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"

TARGET_ENV=""
AWS_PROFILE_ARG=""
KEY_DIR="${HOME}/AWS"
FORCE=0
NEXT=0
ROTATION=0
ACTION=""

# The rotation writes the private key through the shared vendor-secret writer,
# which destroys its temp file when it returns; an interrupt does not return,
# so the sweep covers it. An interrupt exits, and the exit sweeps.
trap secret_file_sweep EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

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
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --key-dir)
      KEY_DIR="${2:-}"
      shift 2 || { echo "ERROR: --key-dir requires an argument" >&2; exit 2; }
      ;;
    --force) FORCE=1; shift ;;
    --next) NEXT=1; shift ;;
    --rotation) ROTATION=1; shift ;;
    generate|store|tfvars|rotate|promote|status|all) ACTION="$1"; shift ;;
    -h|--help) usage ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage ;;
  esac
done

if [[ "$TARGET_ENV" != "staging" && "$TARGET_ENV" != "production" ]]; then
  echo "ERROR: --target must be 'staging' or 'production'" >&2
  exit 2
fi
if [[ -z "$ACTION" ]]; then
  echo "ERROR: an action is required: generate | store | tfvars | rotate | promote | status | all" >&2
  exit 2
fi
if (( NEXT )) && [[ "$ACTION" != "generate" ]]; then
  echo "ERROR: --next belongs to the generate action." >&2
  exit 2
fi
if (( ROTATION )) && [[ "$ACTION" != "tfvars" ]]; then
  echo "ERROR: --rotation belongs to the tfvars action." >&2
  exit 2
fi

# The key file carries the environment, exactly as the parameter name and the
# KMS alias below do. It did not, once, and every action still reported success:
# a second environment's `generate` met the refuse-to-overwrite branch, which
# reads as protective, and `store` and `tfvars` then carried the first
# environment's key onward. The result is one environment's CloudFront key group
# validating cookies signed by a key another environment's Parameter Store holds,
# which is the cross-environment bridge the per-environment secret scoping exists
# to prevent.
PRIVATE_KEY="${KEY_DIR}/archive-signing-key-${TARGET_ENV}.pem"
PUBLIC_KEY="${KEY_DIR}/archive-signing-key-${TARGET_ENV}.pub"
UNSCOPED_PRIVATE_KEY="${KEY_DIR}/archive-signing-key.pem"
# The rotation's incoming keypair, beside the current one until promote.
NEXT_PRIVATE_KEY="${KEY_DIR}/archive-signing-key-${TARGET_ENV}-next.pem"
NEXT_PUBLIC_KEY="${KEY_DIR}/archive-signing-key-${TARGET_ENV}-next.pub"
PARAM_NAME="/footbag/${TARGET_ENV}/secrets/archive_signing_private_key"
# What the deploy syncs into the host as the id every archive cookie names.
KEY_PAIR_ID_PARAM="/footbag/${TARGET_ENV}/app/archive_key_pair_id"
KMS_ALIAS="alias/footbag-${TARGET_ENV}"

# A key from before the filename carried the environment belongs to whichever
# environment it was registered with, and nothing on this workstation records
# which. Guessing either strands a working environment or hands its key to
# another, so every action that would consume a key refuses until the operator
# resolves it by name. Renaming is safe and sufficient: the file's contents are
# what CloudFront and Parameter Store already hold.
refuse_unscoped_key() {
  [[ -e "$PRIVATE_KEY" || ! -e "$UNSCOPED_PRIVATE_KEY" ]] && return 0
  echo "ERROR: no ${PRIVATE_KEY}, but ${UNSCOPED_PRIVATE_KEY} exists." >&2
  echo "That key predates per-environment key filenames and may belong to a" >&2
  echo "different environment; this script cannot tell which, and using it here" >&2
  echo "would make ${TARGET_ENV} trust a key another environment can read." >&2
  echo "" >&2
  echo "Resolve it by name, then re-run:" >&2
  echo "  - if it is ${TARGET_ENV}'s key, rename it to ${PRIVATE_KEY}" >&2
  echo "    (and its .pub alongside), which changes nothing it is registered with;" >&2
  echo "  - otherwise rename it to the environment it does belong to, and run" >&2
  echo "    the generate action here for a key of this environment's own." >&2
  echo "The status action reports whether a local key matches the stored one." >&2
  exit 1
}

needs_aws() {
  AWS_ARGS=()
  if [[ -n "$AWS_PROFILE_ARG" ]]; then
    AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
  else
    # No profile named on the command line, so the identity is the one the
    # shared library settles and proves: whatever this shell already carries,
    # or the operator profile. Operator credentials are what this needs, since
    # the runtime roles are read-only on SSM by design.
    aws_profile_ensure || exit 1
  fi
}

do_generate() {
  local private="$PRIVATE_KEY" public="$PUBLIC_KEY"
  refuse_unscoped_key
  if (( NEXT )); then
    # The incoming key of a rotation sits beside a current one; with none there
    # is nothing to rotate from, and the first key is plain generate's.
    if [[ ! -e "$PRIVATE_KEY" ]]; then
      echo "ERROR: no ${PRIVATE_KEY}, so there is no current key to rotate from." >&2
      echo "       Generate the first key without --next." >&2
      exit 1
    fi
    private="$NEXT_PRIVATE_KEY"
    public="$NEXT_PUBLIC_KEY"
  fi
  if [[ -e "$private" && "$FORCE" -ne 1 ]]; then
    echo "REFUSING: ${private} already exists." >&2
    if (( NEXT )); then
      echo "It is the incoming key of a rotation already under way. Carry that" >&2
      echo "rotation on, or pass --force if this key was never registered with" >&2
      echo "CloudFront." >&2
    else
      echo "Replacing the key invalidates every cookie signed with it, so members" >&2
      echo "holding a valid cookie lose archive access the moment the old public" >&2
      echo "key leaves the key group. Rotate instead, starting with:" >&2
      echo "  $0 --target ${TARGET_ENV} generate --next" >&2
      echo "or pass --force if this key was never registered with CloudFront." >&2
    fi
    exit 1
  fi
  mkdir -p "$KEY_DIR"
  chmod 700 "$KEY_DIR" 2>/dev/null || true
  # umask so the private key is never briefly world-readable between creation
  # and chmod.
  (umask 077 && openssl genrsa -out "$private" 2048 2>/dev/null)
  openssl rsa -pubout -in "$private" -out "$public" 2>/dev/null
  chmod 600 "$private"
  chmod 644 "$public"
  echo "Generated ${private} (0600) and ${public}."
  if (( NEXT )); then
    echo "Next: $0 --target ${TARGET_ENV} tfvars --rotation"
  fi
}

do_store() {
  refuse_unscoped_key
  needs_aws
  if [[ ! -r "$PRIVATE_KEY" ]]; then
    echo "ERROR: ${PRIVATE_KEY} not readable; run the generate action first." >&2
    exit 1
  fi
  # The archive trusts cookies signed by whatever key this parameter holds, so
  # store fills only the placeholder Terraform seeded and never replaces a key
  # that is set; the same key already stored is left as it is.
  vendor_secret_status "$PARAM_NAME" "${AWS_ARGS[@]}"
  case "$VENDOR_SECRET_STATE" in
    placeholder) ;;
    set)
      if ssm_secret_reads_back "$PARAM_NAME" "$(< "$PRIVATE_KEY")" "${AWS_ARGS[@]}"; then
        echo "${PARAM_NAME} already holds this key; nothing to store."
        # Returned, not exited, so the all action goes on to tfvars.
        return 0
      fi
      echo "ERROR: ${PARAM_NAME} already holds a signing key; this run never replaces a key that is set." >&2
      echo "       Nothing was changed. To replace it, rotate it, starting with:" >&2
      echo "         $0 --target ${TARGET_ENV} generate --next" >&2
      exit 1
      ;;
    absent)
      # The parameter shell is Terraform-owned with ignore_changes on value, so
      # it exists, holding a placeholder, once the archive stack is applied.
      echo "ERROR: ${PARAM_NAME} does not exist." >&2
      echo "       Terraform owns the parameter shell; apply the archive stack" >&2
      echo "       (enable_archive = true) before storing the key." >&2
      exit 1
      ;;
    *)
      echo "ERROR: ${PARAM_NAME} could not be read (${VENDOR_SECRET_STATE}): ${VENDOR_SECRET_STATUS_DETAIL}" >&2
      echo "       Nothing was changed." >&2
      exit 1
      ;;
  esac
  # Production's archive trusts cookies signed by this key, so the first store
  # stops for the typed word at a terminal.
  if [[ "$TARGET_ENV" == "production" ]]; then
    echo "This stores the key in ${PRIVATE_KEY} as ${PARAM_NAME} on production."
    if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
      echo "       Nothing has been written." >&2
      exit 1
    fi
  fi
  aws ssm put-parameter \
    --name "$PARAM_NAME" \
    --type SecureString \
    --key-id "$KMS_ALIAS" \
    --value "file://${PRIVATE_KEY}" \
    --overwrite \
    "${AWS_ARGS[@]}" >/dev/null
  # The outcome, not the invocation: the parameter must now hold this key.
  if ! ssm_secret_reads_back "$PARAM_NAME" "$(< "$PRIVATE_KEY")" "${AWS_ARGS[@]}"; then
    echo "ERROR: ${VENDOR_SECRET_ERROR}. The key file is left in place; re-run the store action." >&2
    exit 1
  fi
  echo "Stored the private key in ${PARAM_NAME} (SecureString, ${KMS_ALIAS}), read back and confirmed."
  echo "The application reads it at boot through the secrets adapter, so a"
  echo "running app needs a restart to pick up a replaced value."
}

do_tfvars() {
  refuse_unscoped_key
  if [[ ! -r "$PUBLIC_KEY" ]]; then
    echo "ERROR: ${PUBLIC_KEY} not readable; run the generate action first." >&2
    exit 1
  fi
  if (( ROTATION )) && [[ ! -r "$NEXT_PUBLIC_KEY" ]]; then
    echo "ERROR: ${NEXT_PUBLIC_KEY} not readable; run generate --next first." >&2
    exit 1
  fi
  echo "# Paste into terraform/${TARGET_ENV}/terraform.tfvars (or redirect this"
  echo "# action's output), replacing both existing assignments:"
  echo 'archive_signing_public_key = <<-EOT'
  if (( ROTATION )); then
    # The next key signs from the deploy after rotate; the current one stays
    # trusted for the cookies it has already signed.
    sed 's/^/  /' "$NEXT_PUBLIC_KEY"
    echo '  EOT'
    echo 'archive_signing_public_key_retiring = <<-EOT'
    sed 's/^/  /' "$PUBLIC_KEY"
    echo '  EOT'
  else
    sed 's/^/  /' "$PUBLIC_KEY"
    echo '  EOT'
    echo 'archive_signing_public_key_retiring = ""'
  fi
}

# pem_fingerprint public|private: the sha256 of the DER public key read from a
# PEM on stdin, so a public key and the private key it belongs to compare
# equal. Empty when stdin holds no key of that kind.
pem_fingerprint() {
  local in=(-pubin) pub
  [[ "$1" == "private" ]] && in=()
  # Input that is not a key of that kind is an answer, empty, not a failure.
  pub="$(openssl pkey "${in[@]}" -pubout 2>/dev/null)" || return 0
  [[ -n "$pub" ]] || return 0
  printf '%s\n' "$pub" | openssl pkey -pubin -outform DER | sha256sum | cut -d' ' -f1
}

# registered_with_cloudfront <fingerprint>: true when some public key
# registered with CloudFront in this account is that key. A key that cannot be
# read ends the run, since it may be the one asked about.
registered_with_cloudfront() {
  local want="$1" ids id encoded
  if ! ids="$(aws cloudfront list-public-keys --query 'PublicKeyList.Items[].Id' \
      --output text "${AWS_ARGS[@]}")"; then
    echo "ERROR: could not list the CloudFront public keys. Nothing was changed." >&2
    exit 1
  fi
  for id in $ids; do
    [[ "$id" == "None" ]] && continue
    if ! encoded="$(aws cloudfront get-public-key --id "$id" \
        --query 'PublicKey.PublicKeyConfig.EncodedKey' --output text "${AWS_ARGS[@]}")"; then
      echo "ERROR: CloudFront public key ${id} could not be read; AWS's message is above." >&2
      echo "       Nothing was changed." >&2
      exit 1
    fi
    if [[ "$(printf '%s\n' "$encoded" | pem_fingerprint public)" == "$want" ]]; then
      return 0
    fi
  done
  return 1
}

do_rotate() {
  local next_fp current_fp published_id published_fp err typed
  refuse_unscoped_key
  needs_aws
  if [[ ! -r "$NEXT_PRIVATE_KEY" || ! -r "$NEXT_PUBLIC_KEY" ]]; then
    echo "ERROR: no next keypair (${NEXT_PRIVATE_KEY}); run generate --next first." >&2
    exit 1
  fi

  # Rotation replaces a key in service, so it starts from one: the first key
  # is store's, and the named rotation path must not become a second way to
  # store one.
  vendor_secret_status "$PARAM_NAME" "${AWS_ARGS[@]}"
  case "$VENDOR_SECRET_STATE" in
    set) ;;
    placeholder|absent)
      echo "ERROR: ${PARAM_NAME} holds no signing key yet (${VENDOR_SECRET_STATE}), so there is" >&2
      echo "       nothing to rotate. Nothing was changed. Store the first one:" >&2
      echo "         $0 --target ${TARGET_ENV} store" >&2
      exit 1
      ;;
    *)
      echo "ERROR: ${PARAM_NAME} could not be read (${VENDOR_SECRET_STATE}): ${VENDOR_SECRET_STATUS_DETAIL}" >&2
      echo "       Nothing was changed." >&2
      exit 1
      ;;
  esac
  if ssm_secret_reads_back "$PARAM_NAME" "$(< "$NEXT_PRIVATE_KEY")" "${AWS_ARGS[@]}"; then
    echo "${PARAM_NAME} already holds the next key; the rotation's write is done."
    echo "Next: deploy, so the host signs with it under its own key-pair id."
    exit 0
  fi

  next_fp="$(pem_fingerprint public < "$NEXT_PUBLIC_KEY")"
  current_fp="$(aws ssm get-parameter --name "$PARAM_NAME" --with-decryption \
    --query 'Parameter.Value' --output text "${AWS_ARGS[@]}" | pem_fingerprint private)"
  if [[ -z "$next_fp" || -z "$current_fp" ]]; then
    echo "ERROR: the next public key or the stored private key is not a usable key." >&2
    echo "       Nothing was changed." >&2
    exit 1
  fi

  # A cookie names the key that signed it, and the deploy takes that name from
  # this parameter. Signing with the next key under any other id is refused at
  # the edge, so the apply that publishes the next key's id comes first.
  if published_id="$(aws ssm get-parameter --name "$KEY_PAIR_ID_PARAM" \
      --query 'Parameter.Value' --output text "${AWS_ARGS[@]}" 2>/dev/null)"; then
    if ! published_fp="$(aws cloudfront get-public-key --id "$published_id" \
        --query 'PublicKey.PublicKeyConfig.EncodedKey' --output text "${AWS_ARGS[@]}" \
        | pem_fingerprint public)"; then
      echo "ERROR: CloudFront key ${published_id}, which ${KEY_PAIR_ID_PARAM} names," >&2
      echo "       could not be read. Nothing was changed." >&2
      exit 1
    fi
    if [[ "$published_fp" != "$next_fp" ]]; then
      echo "ERROR: ${KEY_PAIR_ID_PARAM} names CloudFront key ${published_id}, which is" >&2
      echo "       not the next key. Signing with the next key under that id would be" >&2
      echo "       refused at the edge. Apply the values first:" >&2
      echo "         $0 --target ${TARGET_ENV} tfvars --rotation" >&2
      echo "       into terraform/${TARGET_ENV}/terraform.tfvars, then terraform apply." >&2
      echo "       Nothing was changed." >&2
      exit 1
    fi
    # The key signing today keeps its grace only while it is still trusted.
    # Without it every cookie it signed is already refused, so the rotation is
    # the repair and goes ahead, but the operator has to know.
    if ! registered_with_cloudfront "$current_fp"; then
      echo "WARNING: the key signing today is no longer registered with CloudFront," >&2
      echo "         so every cookie it signed is already refused. The values file" >&2
      echo "         should carry it as archive_signing_public_key_retiring." >&2
    fi
  else
    # The same read again for its reason alone; only absence lets the run on.
    if err="$(aws ssm get-parameter --name "$KEY_PAIR_ID_PARAM" "${AWS_ARGS[@]}" 2>&1 >/dev/null)"; then
      err="the read failed, then succeeded when repeated"
    fi
    if [[ "$err" != *ParameterNotFound* ]]; then
      echo "ERROR: ${KEY_PAIR_ID_PARAM} could not be read: ${err##*$'\n'}" >&2
      echo "       Nothing was changed." >&2
      exit 1
    fi
    # No published id: the edge gate is off and the platform signs no archive
    # cookies, so the only precondition is that the next key is registered.
    if ! registered_with_cloudfront "$next_fp"; then
      echo "ERROR: the next key is not registered with CloudFront. Apply the values" >&2
      echo "       first: $0 --target ${TARGET_ENV} tfvars --rotation, then terraform" >&2
      echo "       apply. Nothing was changed." >&2
      exit 1
    fi
  fi

  if ! terminal_present; then
    echo "ERROR: rotating the key needs a typed confirmation on a terminal, and" >&2
    echo "       there is none here. Nothing was changed." >&2
    exit 1
  fi
  echo "This replaces the archive signing key in ${PARAM_NAME} on ${TARGET_ENV}"
  echo "with ${NEXT_PRIVATE_KEY}. The host keeps signing with the old key until"
  echo "the deploy that follows, which also gives it the next key's id."
  if ! confirm_from_tty "Type APPLY to rotate it: " "APPLY"; then
    echo "       Nothing has been written." >&2
    exit 1
  fi
  if ! vendor_secret_put "$PARAM_NAME" "$KMS_ALIAS" "$(< "$NEXT_PRIVATE_KEY")" 1 "${AWS_ARGS[@]}"; then
    echo "ERROR: ${VENDOR_SECRET_ERROR}." >&2
    exit 1
  fi
  echo "Rotated ${PARAM_NAME} to the next key, read back and confirmed."
  echo ""
  echo "Do not restart the host before the deploy: a restart in between pairs"
  echo "the next key with the old key id, and archive cookies fail until it runs."
  echo ""
  echo "Next:"
  echo "  1. Deploy ${TARGET_ENV}, so the host signs with the next key and names"
  echo "     its id: ./deploy_to_aws.sh --target ${TARGET_ENV}"
  echo "  2. Wait one session lifetime (the jwt_expiry_hours setting, 24 hours unless"
  echo "     an admin changed it): cookies the old key signed expire"
  echo "     with their sessions."
  echo "  3. $0 --target ${TARGET_ENV} --profile <p> promote"
  echo "  4. $0 --target ${TARGET_ENV} tfvars into the values file, which"
  echo "     clears the retiring key, then terraform apply."
}

do_promote() {
  refuse_unscoped_key
  needs_aws
  if [[ ! -r "$NEXT_PRIVATE_KEY" || ! -r "$NEXT_PUBLIC_KEY" ]]; then
    echo "ERROR: no next keypair (${NEXT_PRIVATE_KEY}), so there is nothing to promote." >&2
    exit 1
  fi
  # The local current key must stay the one Parameter Store holds until the
  # rotation's write has landed; promoting earlier would leave no local copy
  # of the key the platform still signs with.
  vendor_secret_status "$PARAM_NAME" "${AWS_ARGS[@]}"
  if [[ "$VENDOR_SECRET_STATE" == "unreadable" ]]; then
    echo "ERROR: ${PARAM_NAME} could not be read: ${VENDOR_SECRET_STATUS_DETAIL##*$'\n'}" >&2
    echo "       Nothing was changed." >&2
    exit 1
  fi
  if ! ssm_secret_reads_back "$PARAM_NAME" "$(< "$NEXT_PRIVATE_KEY")" "${AWS_ARGS[@]}"; then
    echo "ERROR: ${PARAM_NAME} does not hold the next key, so the rotation has not" >&2
    echo "       been written. Run it first: $0 --target ${TARGET_ENV} --profile <p> rotate" >&2
    echo "       Nothing was changed." >&2
    exit 1
  fi
  echo "This makes ${NEXT_PRIVATE_KEY} the current key, ${PRIVATE_KEY},"
  echo "and destroys the old private key there, which signs nothing any more."
  if ! confirm_from_tty "Type APPLY to promote it: " "APPLY"; then
    echo "       Nothing was changed." >&2
    exit 1
  fi
  if [[ -e "$PRIVATE_KEY" ]]; then
    shred -u "$PRIVATE_KEY"
  fi
  mv -f "$NEXT_PRIVATE_KEY" "$PRIVATE_KEY"
  mv -f "$NEXT_PUBLIC_KEY" "$PUBLIC_KEY"
  echo "Promoted: ${PRIVATE_KEY} and ${PUBLIC_KEY} are the key Parameter Store holds."
  echo "Next, once one session lifetime has passed since the rotation's deploy:"
  echo "  $0 --target ${TARGET_ENV} tfvars into the values file, which clears the"
  echo "  retiring key, then terraform apply."
}

do_status() {
  echo "Environment: ${TARGET_ENV}"
  if [[ -r "$PRIVATE_KEY" ]]; then
    perms=$(stat -c '%a' "$PRIVATE_KEY" 2>/dev/null || echo '?')
    echo "  local private key: present (${PRIVATE_KEY}, mode ${perms})"
  else
    echo "  local private key: ABSENT (${PRIVATE_KEY})"
    if [[ -e "$UNSCOPED_PRIVATE_KEY" ]]; then
      echo "  unscoped key:      ${UNSCOPED_PRIVATE_KEY} exists and is NOT used here;"
      echo "                     rename it to the environment it belongs to (the other"
      echo "                     actions refuse until it is resolved by name)"
    fi
  fi
  [[ -r "$PUBLIC_KEY" ]] \
    && echo "  local public key:  present (${PUBLIC_KEY})" \
    || echo "  local public key:  ABSENT (${PUBLIC_KEY})"

  needs_aws
  local stored_fp local_fp
  vendor_secret_status "$PARAM_NAME" "${AWS_ARGS[@]}"
  case "$VENDOR_SECRET_STATE" in
    absent)
      echo "  SSM parameter:     ABSENT (${PARAM_NAME}); apply the archive stack first"
      ;;
    placeholder)
      echo "  SSM parameter:     present, but still holds the Terraform placeholder; run the store action"
      ;;
    set)
      if ! stored_fp="$(aws ssm get-parameter --name "$PARAM_NAME" --with-decryption \
          --query 'Parameter.Value' --output text "${AWS_ARGS[@]}" | pem_fingerprint private)"; then
        echo "  SSM parameter:     UNREADABLE (${PARAM_NAME})"
        echo "ERROR: ${PARAM_NAME} could not be read; AWS's message is above." >&2
        exit 1
      fi
      if [[ -z "$stored_fp" ]]; then
        echo "  SSM parameter:     present, but holds no usable key"
        return 0
      fi
      echo "  SSM parameter:     present (${PARAM_NAME})"
      if [[ -r "$PRIVATE_KEY" ]]; then
        local_fp="$(pem_fingerprint private < "$PRIVATE_KEY")"
        [[ "$local_fp" == "$stored_fp" ]] \
          && echo "  match:             yes (stored key is the local key)" \
          || echo "  match:             NO - the stored key differs from the local one"
      fi
      ;;
    *)
      echo "  SSM parameter:     UNREADABLE (${PARAM_NAME})"
      echo "ERROR: ${PARAM_NAME} could not be read: ${VENDOR_SECRET_STATUS_DETAIL##*$'\n'}" >&2
      exit 1
      ;;
  esac
}

case "$ACTION" in
  generate) do_generate ;;
  store)    do_store ;;
  tfvars)   do_tfvars ;;
  rotate)   do_rotate ;;
  promote)  do_promote ;;
  status)   do_status ;;
  all)
    [[ -e "$PRIVATE_KEY" ]] && echo "Local keypair present; skipping generate." || do_generate
    do_store
    echo
    do_tfvars
    ;;
esac
