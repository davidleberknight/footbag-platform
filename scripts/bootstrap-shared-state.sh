#!/usr/bin/env bash
# bootstrap-shared-state.sh
#
# Creates the Terraform state bucket for a brand-new AWS account and moves the
# shared tree's state into it: the one Terraform change that cannot go through
# scripts/terraform-apply.sh, because the backend it would initialize against is
# the bucket this run creates.
#
# WHY THIS EXISTS.
#
# terraform/shared creates the S3 bucket its own state lives in, so a fresh
# account needs two steps: apply once with the backend removed, state kept
# locally, to create the bucket; then restore the backend and migrate the state
# into it. Those steps lived only in a comment in terraform/shared/backend.tf,
# and the moment they are needed is an account rebuild after a disaster or a
# handover, which is exactly when nobody should be improvising Terraform.
#
# WHAT IT DOES.
#
#   1. Reads the bucket, key and region from terraform/shared/backend.tf, the one
#      place they are written.
#   2. Proves the operator identity, then reads where the account stands:
#        state object present      -> already bootstrapped; reports it, changes
#                                     nothing
#        bucket present, no state,
#        local bootstrap state kept -> resumes at the migration
#        bucket present, no state,
#        no local bootstrap state   -> refuses, naming --restore-state: the state
#                                     was lost, not never made
#        no bucket                  -> both steps
#   3. Stages the tree without its backend in a private work area outside the
#      repository, plans to a saved file, shows it, takes a typed APPLY, and
#      applies that exact plan.
#   4. Restores the backend there and migrates the state into the bucket.
#   5. Proves the state object is in the bucket, then removes the local copy.
#
# WHAT IT REFUSES TO DO.
#
#   - Keep state inside the repository. The work area is under your home
#     directory at mode 700, so no state file can be committed by accident.
#   - Remove the local state before the bucket is proven to hold it. Once the
#     bucket exists, that local file is the only record of what was created; a
#     stop part way keeps it, and running this again resumes at the migration.
#   - Create a bucket over one that exists without state. The resources are
#     still there, so the fix is to recover their record, not to create them.
#
# RECOVERING LOST STATE (--restore-state).
#
# The state bucket is versioned, so a state object that was deleted or
# overwritten still has its earlier versions. Recovery is restoring one of them,
# not importing the resources one by one. --restore-state lists the versions,
# takes the newest one that is not a deletion (or the one --version-id names,
# for state that is present but wrong), downloads it to a private temporary file
# shredded on exit, checks it is readable Terraform state (it is this tree's
# because it comes from this tree's own key's history), takes Terraform's own
# lock on the state, refuses if the state changed since the run first read it,
# shows the version's serial and date, takes a typed APPLY, and copies it back as
# the current version, which keeps every other version as history. The lock is
# held until the copy is proven, so no plan or apply runs over the restore; a
# lock someone else holds is refused and left alone. It then proves the bucket's current
# object is the one verified and that a plan of the shared tree shows no changes.
# With no earlier version to restore from it refuses: that is a rebuild for a
# person to decide, not something to attempt by default.
#
# REHEARSING IT (--restore-state --tree staging --drill).
#
# The drill loses staging's state on purpose and gets it back by the recovery
# above. It proves the tree plans with no changes, takes Terraform's own lock on
# the state so nobody can plan or apply while the state is missing, asks for
# APPLY once, and places a delete marker over the state object; the recovery then
# restores the newest version and proves it as it always does. No version is ever
# deleted. A run that fails or is interrupted before the restore removes its own
# marker, by that marker's version id, and its own lock.
#
# It refuses every tree but staging, --yes and --version-id; a state object that
# is already missing; a lock someone else holds; a tree that plans changes; and a
# state that changed between the plan and the lock.
#
# Usage:
#   bash scripts/bootstrap-shared-state.sh
#   bash scripts/bootstrap-shared-state.sh --check
#   bash scripts/bootstrap-shared-state.sh --restore-state
#   bash scripts/bootstrap-shared-state.sh --restore-state --version-id <id>
#   bash scripts/bootstrap-shared-state.sh --restore-state --tree production
#   bash scripts/bootstrap-shared-state.sh --restore-state --tree staging --drill
#
# Flags:
#   --check          Report where the account stands and what would run; change
#                    nothing. Exits 0 when already bootstrapped, 1 otherwise.
#   --restore-state  Restore an earlier version of the shared state object.
#   --tree <name>    With --restore-state, the tree whose state to restore:
#                    shared (the default), identity, staging or production.
#                    Every tree keeps its state in the same versioned bucket,
#                    so recovering any of them is the same restore, read from
#                    that tree's backend file and proved by that tree's plan.
#   --version-id     With --restore-state, the version to restore. Required when
#                    a current state object exists, since then the newest version
#                    is the one in place.
#   --drill          With --restore-state --tree staging, lose the state first
#                    and recover it. Staging only.
#   --yes           Accept the typed confirmation in advance. Refused with
#                    --tree production or --tree identity: a state rollback
#                    there always takes the typed APPLY.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"

CHECK_ONLY=0
RESTORE=0
DRILL=0
VERSION_ID=""
TREE_NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --restore-state) RESTORE=1; shift ;;
    --drill) DRILL=1; shift ;;
    --version-id) VERSION_ID="${2:-}"; shift 2 || { echo "ERROR: --version-id requires a version" >&2; exit 2; } ;;
    --tree) TREE_NAME="${2:-}"; shift 2 || { echo "ERROR: --tree requires a tree name" >&2; exit 2; } ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage 2 >&2 ;;
  esac
done

# Test seams: stand-ins for terraform and the AWS CLI, and for where the work
# area lives. A run that uses one says so, because a stubbed run proves nothing
# about the account.
TF_BIN="${BOOTSTRAP_STATE_TF_BIN:-terraform}"
AWS_BIN="${BOOTSTRAP_STATE_AWS_BIN:-aws}"
WORK_ROOT="${BOOTSTRAP_STATE_WORK_ROOT:-${HOME}/.local/share/footbag/terraform-bootstrap}"
for seam in BOOTSTRAP_STATE_TF_BIN BOOTSTRAP_STATE_AWS_BIN BOOTSTRAP_STATE_WORK_ROOT; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam} is set -- this run proves nothing about the account." >&2
done

if [[ " shared identity staging production " != *" ${TREE_NAME:-shared} "* ]]; then
  echo "ERROR: --tree must be shared, identity, staging or production" >&2
  exit 2
fi
if [[ -n "$TREE_NAME" ]] && (( ! RESTORE )); then
  echo "ERROR: --tree is for --restore-state; bootstrapping makes the shared tree only." >&2
  exit 2
fi
TREE_NAME="${TREE_NAME:-shared}"
if (( DRILL )); then
  if (( ! RESTORE )) || [[ "$TREE_NAME" != "staging" ]]; then
    echo "ERROR: --drill runs only as --restore-state --tree staging: no other tree's state is lost on purpose. Nothing changed." >&2
    exit 2
  fi
  if [[ "$ASSUME_YES" == "yes" || -n "$VERSION_ID" ]] || (( CHECK_ONLY )); then
    echo "ERROR: --drill takes no --yes, --version-id or --check: it asks for APPLY and restores the version it removed. Nothing changed." >&2
    exit 2
  fi
fi
# A rollback of production's or the identity roster's state is confirmed by a
# person reading what is about to become current, as an apply of those trees
# is, so --yes does not carry it.
if [[ "$TREE_NAME" == "production" || "$TREE_NAME" == "identity" ]] && [[ "$ASSUME_YES" == "yes" ]]; then
  echo "ERROR: --yes does not carry restoring the ${TREE_NAME} tree's state. A state rollback" >&2
  echo "       there always takes the typed APPLY. Re-run without --yes. Nothing changed." >&2
  exit 2
fi
TREE="terraform/${TREE_NAME}"
WORK="${WORK_ROOT}/shared"

backend_value() {
  grep -m1 -E "^[[:space:]]*$1[[:space:]]*=" "${TREE}/backend.tf" | sed -E 's/.*=[[:space:]]*"([^"]*)".*/\1/'
}
BUCKET="$(backend_value bucket)"
KEY="$(backend_value key)"
REGION="$(backend_value region)"
if [[ -z "$BUCKET" || -z "$KEY" || -z "$REGION" ]]; then
  echo "ERROR: could not read bucket, key and region from ${TREE}/backend.tf. Nothing changed." >&2
  exit 1
fi

aws_profile_ensure || exit 1

# Present, or absent, and nothing else. Only a 404 means absent: a 403 is an
# identity that may not look (another account, or a missing permission), and
# reading that as "no bucket" would send the run off to create one. Anything
# that is neither stops the run with AWS's own words.
s3_probe() {
  local what="$1" err
  shift
  if err="$("$AWS_BIN" s3api "$@" --region "$REGION" 2>&1 >/dev/null)"; then
    return 0
  fi
  if grep -qE '\((404|NoSuchKey|NoSuchBucket|NotFound)\)' <<< "$err"; then
    return 1
  fi
  echo "ERROR: could not tell whether ${what} exists; AWS answered:" >&2
  echo "       ${err}" >&2
  echo "       Check the identity printed above belongs to the account that owns the bucket. Nothing changed." >&2
  exit 1
}
state_in_bucket() { s3_probe "s3://${BUCKET}/${KEY}" head-object --bucket "$BUCKET" --key "$KEY"; }
bucket_exists() { s3_probe "s3://${BUCKET}" head-bucket --bucket "$BUCKET"; }
local_state_kept() { [[ -s "${WORK}/terraform.tfstate" ]]; }

if [[ -n "$VERSION_ID" ]] && (( ! RESTORE )); then
  echo "ERROR: --version-id is for --restore-state." >&2
  exit 2
fi
if (( RESTORE && CHECK_ONLY )); then
  echo "ERROR: --restore-state and --check are separate runs." >&2
  exit 2
fi

echo "Terraform state of the ${TREE_NAME} tree: s3://${BUCKET}/${KEY} (${REGION})"

if (( RESTORE )); then
  bucket_exists || {
    echo "REFUSING: s3://${BUCKET} does not exist, so there is no version to restore. A fresh" >&2
    echo "         account is bootstrapped by running this script without --restore-state." >&2
    exit 1
  }

  # plan_tree: the tree's own plan against the bucket's state; exits 0 for no
  # changes, 2 for changes, anything else for a plan that failed.
  plan_tree() {
    local var_args=(-var-file="${REPO_ROOT}/${TREE}/terraform.tfvars")
    [[ -e "${TREE}/secrets.auto.tfvars" ]] && var_args+=(-var-file="${REPO_ROOT}/${TREE}/secrets.auto.tfvars")
    "$TF_BIN" -chdir="$TREE" init -input=false >/dev/null || return 1
    "$TF_BIN" -chdir="$TREE" plan -input=false -detailed-exitcode "${var_args[@]}"
  }

  # Every exit shreds the copies of state, and undoes what an unfinished run
  # still holds: its lock, only while the lock there carries this run's own ID,
  # and a drill's marker, by its own version id. Neither undo touches anything
  # this run did not create.
  STATE_COPY=""
  CURRENT_COPY=""
  LOCK_FILE=""
  LOCK_ID=""
  LOCK_HELD=0
  DELETING=0
  MARKER_ID=""
  AWS_ERR=""

  current_version() {
    "$AWS_BIN" s3api head-object --bucket "$BUCKET" --key "$KEY" --region "$REGION" --query VersionId --output text
  }
  # state_now: "absent", or "version <id>" of the current state object. Only
  # AWS's own not-found is absent; any other failure is returned with its words.
  state_now() {
    local id
    if id="$(current_version 2>"$AWS_ERR")"; then printf 'version %s' "$id"; return 0; fi
    if grep -qE '\((404|NoSuchKey|NotFound)\)' "$AWS_ERR"; then printf 'absent'; return 0; fi
    echo "ERROR: could not read the current ${TREE_NAME} state's version; AWS answered: $(tail -n 1 "$AWS_ERR")" >&2
    return 1
  }

  # take_lock <operation>: Terraform's own lock, a conditional create refused
  # when anyone holds it. Without it a plan or apply could start while the state
  # is being replaced. It counts as held from before the write, because a stop
  # or an error part way through it may still have created the lock.
  take_lock() {
    LOCK_FILE="$(mktemp)"
    LOCK_ID="$(cat /proc/sys/kernel/random/uuid)"
    printf '{"ID":"%s","Operation":"%s","Info":"","Who":"bootstrap-shared-state.sh","Version":"","Created":"%s","Path":"%s/%s"}\n' \
      "$LOCK_ID" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$BUCKET" "$KEY" > "$LOCK_FILE"
    LOCK_HELD=1
    if ! "$AWS_BIN" s3api put-object --bucket "$BUCKET" --key "${KEY}.tflock" --region "$REGION" \
         --if-none-match '*' --body "$LOCK_FILE" >/dev/null; then
      echo "REFUSING: the lock on the ${TREE_NAME} state could not be taken, so somebody may be planning or applying it. Nothing changed." >&2
      exit 1
    fi
  }
  # release_lock: removes the lock only when the one in the bucket is this run's.
  release_lock() {
    local found
    (( LOCK_HELD )) || return 0
    if ! "$AWS_BIN" s3api get-object --bucket "$BUCKET" --key "${KEY}.tflock" --region "$REGION" \
         "$LOCK_FILE" >/dev/null 2>"$AWS_ERR"; then
      if grep -qE '\((404|NoSuchKey|NotFound)\)' "$AWS_ERR"; then LOCK_HELD=0; return 0; fi
      echo "ERROR: this run's lock at s3://${BUCKET}/${KEY}.tflock could not be read back, so it was not removed and every ${TREE_NAME} plan may be refused; AWS answered: $(tail -n 1 "$AWS_ERR")" >&2
      return 1
    fi
    found="$(jq -r '.ID // empty' "$LOCK_FILE" 2>/dev/null)" || found=""
    if [[ "$found" != "$LOCK_ID" ]]; then
      echo "The lock at s3://${BUCKET}/${KEY}.tflock is somebody else's, so it is left in place." >&2
      LOCK_HELD=0
      return 0
    fi
    if "$AWS_BIN" s3api delete-object --bucket "$BUCKET" --key "${KEY}.tflock" --region "$REGION" >/dev/null; then
      LOCK_HELD=0
    else
      echo "ERROR: this run's lock at s3://${BUCKET}/${KEY}.tflock could not be removed, so every ${TREE_NAME} plan is refused until it is." >&2
      return 1
    fi
  }
  restore_cleanup() {
    local copy
    for copy in "$STATE_COPY" "$CURRENT_COPY"; do
      [[ -z "$copy" ]] || shred -u "$copy" 2>/dev/null || rm -f "$copy"
    done
    if (( DELETING )); then
      if [[ -n "$MARKER_ID" ]] && "$AWS_BIN" s3api delete-object --bucket "$BUCKET" --key "$KEY" \
           --version-id "$MARKER_ID" --region "$REGION" >/dev/null; then
        echo "The drill stopped before the restore; its delete marker is removed and the ${TREE_NAME} state is as it was." >&2
      else
        echo "ERROR: the drill stopped before the restore and could not undo its deletion, so the ${TREE_NAME} state may be missing." >&2
        echo "       Recover it with: bash scripts/bootstrap-shared-state.sh --restore-state --tree ${TREE_NAME}" >&2
      fi
    fi
    # A lock it could not give back is already reported by name.
    release_lock || true
    rm -f -- ${LOCK_FILE:+"$LOCK_FILE"} ${AWS_ERR:+"$AWS_ERR"}
  }
  trap restore_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  AWS_ERR="$(mktemp)"

  if (( DRILL )); then
    state_in_bucket || {
      echo "REFUSING: s3://${BUCKET}/${KEY} is already missing, which is the real thing and not a drill." >&2
      echo "         Recover it with --restore-state --tree ${TREE_NAME}. Nothing changed." >&2
      exit 1
    }
    DRILLED_VERSION="$(current_version)" && [[ "$DRILLED_VERSION" =~ ^[A-Za-z0-9._-]+$ && "$DRILLED_VERSION" != "null" && "$DRILLED_VERSION" != "None" ]] || {
      echo "REFUSING: the current state has no version id, so a deletion of it could not be recovered. Nothing changed." >&2
      exit 1
    }
    echo "== The ${TREE_NAME} tree must plan with no changes before its state is lost"
    plan_status=0
    plan_tree || plan_status=$?
    if (( plan_status != 0 )); then
      echo "REFUSING: the ${TREE_NAME} tree does not plan with no changes, so a recovery could not be told from drift." >&2
      echo "         Reconcile it through scripts/terraform-apply.sh --target ${TREE_NAME}, then drill. Nothing changed." >&2
      exit 1
    fi

    # Held until the state is back: a plan or apply started while the state is
    # missing would set about creating every resource again.
    take_lock "state recovery drill"
    if [[ "$(current_version)" != "$DRILLED_VERSION" ]]; then
      echo "REFUSING: the ${TREE_NAME} state changed while this run was checking it. Run the drill again. Nothing changed." >&2
      exit 1
    fi

    echo ""
    echo "About to LOSE the ${TREE_NAME} tree's Terraform state on purpose, and recover it."
    echo "  A delete marker goes over s3://${BUCKET}/${KEY}"
    echo "  (version ${DRILLED_VERSION}), then that version is copied back as the current one."
    echo "  No version is deleted, and no ${TREE_NAME} plan or apply can run meanwhile."
    echo ""
    if ! confirm_from_tty "Type 'APPLY' to run the drill: " "APPLY"; then
      echo "Not confirmed; nothing was deleted." >&2
      exit 1
    fi
    DELETING=1
    MARKER_ID="$("$AWS_BIN" s3api delete-object --bucket "$BUCKET" --key "$KEY" --region "$REGION" \
      --query VersionId --output text)" || { MARKER_ID=""; echo "ERROR: the state object could not be deleted." >&2; exit 1; }
    [[ -n "$MARKER_ID" && "$MARKER_ID" != "None" ]] || { MARKER_ID=""; echo "ERROR: AWS named no delete marker for the deletion." >&2; exit 1; }
    if state_in_bucket; then
      echo "ERROR: the state object still reads as present after the delete marker, so there is no loss to recover from." >&2
      exit 1
    fi
    echo "== The state object now reads as missing; recovering it"
  fi

  # What the state is now, so a change while this run checks is caught under the
  # lock. The drill took its own reading and its own lock above.
  STATE_BEFORE=""
  if (( ! DRILL )); then
    STATE_BEFORE="$(state_now)" || { echo "       Nothing changed." >&2; exit 1; }
  fi

  if state_in_bucket && [[ -z "$VERSION_ID" ]]; then
    echo "REFUSING: a current state object exists, so the newest version is the one in place." >&2
    echo "         Name the version to roll back to with --version-id <id>. Nothing changed." >&2
    exit 1
  fi

  # Versions of the key, newest first, delete markers excluded: a delete marker
  # is the deletion being recovered from, never something to restore.
  versions="$("$AWS_BIN" s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --region "$REGION" \
    --query "Versions[?Key=='${KEY}'].[VersionId,LastModified]" --output text 2>/dev/null)" || {
    echo "ERROR: could not list the versions of s3://${BUCKET}/${KEY}. Nothing changed." >&2
    exit 1
  }
  versions="$(printf '%s\n' "$versions" | sed '/^$/d;/^None$/d' | sort -t$'\t' -k2,2r)"
  if [[ -z "$versions" ]]; then
    echo "REFUSING: no earlier version of s3://${BUCKET}/${KEY} exists to restore from. Recovering" >&2
    echo "         the ${TREE_NAME} tree without one is a rebuild for a person to decide. Nothing changed." >&2
    exit 1
  fi
  if [[ -z "$VERSION_ID" ]]; then
    VERSION_ID="$(printf '%s\n' "$versions" | head -1 | cut -f1)"
  elif ! grep -qxF "$VERSION_ID" <<< "$(cut -f1 <<< "$versions")"; then
    echo "REFUSING: ${VERSION_ID} is not a version of s3://${BUCKET}/${KEY}. Nothing changed." >&2
    exit 1
  fi
  if (( DRILL )) && [[ "$VERSION_ID" != "$DRILLED_VERSION" ]]; then
    echo "ERROR: the newest version of the state is ${VERSION_ID}, not ${DRILLED_VERSION}, the one the drill removed." >&2
    exit 1
  fi
  version_date="$(printf '%s\n' "$versions" | awk -F'\t' -v v="$VERSION_ID" '$1 == v { print $2 }')"

  # Downloaded to a private file and shredded on every exit: it is a full copy
  # of state, with every resolved value in the clear.
  STATE_COPY="$(mktemp)"
  CURRENT_COPY="$(mktemp)"
  chmod 600 "$STATE_COPY" "$CURRENT_COPY"
  "$AWS_BIN" s3api get-object --bucket "$BUCKET" --key "$KEY" --version-id "$VERSION_ID" --region "$REGION" \
    "$STATE_COPY" >/dev/null || { echo "ERROR: could not download version ${VERSION_ID}. Nothing changed." >&2; exit 1; }
  if ! jq -e '(.version | type == "number") and (.lineage | type == "string") and (.resources | type == "array")' \
       "$STATE_COPY" >/dev/null 2>&1; then
    echo "REFUSING: version ${VERSION_ID} is not readable Terraform state. Nothing changed." >&2
    exit 1
  fi
  serial="$(jq -r '.serial' "$STATE_COPY")"
  resources="$(jq -r '.resources | length' "$STATE_COPY")"

  # Taken before the question, so what the operator approves is what is there
  # when the copy is made.
  if (( ! DRILL )); then
    take_lock "state restore"
    STATE_LOCKED="$(state_now)" || { echo "       Nothing changed." >&2; exit 1; }
    if [[ "$STATE_LOCKED" != "$STATE_BEFORE" ]]; then
      echo "REFUSING: the ${TREE_NAME} state changed while this run was checking it. Run it again. Nothing changed." >&2
      exit 1
    fi
  fi

  echo ""
  echo "About to make version ${VERSION_ID} the current state of the ${TREE_NAME} tree."
  echo "  written:   ${version_date}"
  echo "  serial:    ${serial}"
  echo "  resources: ${resources}"
  echo "  Every other version stays in the bucket's history."
  echo ""
  # The drill's APPLY covered the loss and the recovery together, so the state is
  # never left missing while a second question waits.
  if (( ! DRILL )) && ! confirm_from_tty "Type 'APPLY' to restore this version: " "APPLY"; then
    echo "Not confirmed; nothing was restored." >&2
    exit 1
  fi
  "$AWS_BIN" s3api copy-object --bucket "$BUCKET" --key "$KEY" --region "$REGION" \
    --copy-source "${BUCKET}/${KEY}?versionId=${VERSION_ID}" >/dev/null \
    || { echo "ERROR: the copy failed; the current state is as it was." >&2; exit 1; }
  # The state is back, so there is no deletion left to undo.
  DELETING=0

  # Proved, not assumed: the bucket's current object must be the version that
  # was verified, byte for byte, and the tree must plan clean against it.
  "$AWS_BIN" s3api get-object --bucket "$BUCKET" --key "$KEY" --region "$REGION" "$CURRENT_COPY" >/dev/null \
    || { echo "ERROR: could not read the current state back after the copy." >&2; exit 1; }
  if ! cmp -s "$STATE_COPY" "$CURRENT_COPY"; then
    echo "ERROR: the current state object is not the version restored. Check the bucket by hand" >&2
    echo "       before any apply of the ${TREE_NAME} tree." >&2
    exit 1
  fi
  # The lock goes only now: the plan takes the same lock for itself.
  release_lock || exit 1
  echo "== Restored. Planning the ${TREE_NAME} tree against it."
  plan_status=0
  plan_tree || plan_status=$?
  case "$plan_status" in
    0) echo "Restored: version ${VERSION_ID} is the current state of the ${TREE_NAME} tree and it plans with no changes." ;;
    2) echo "WARNING: the state is restored, but the ${TREE_NAME} tree plans changes against it: the resources" >&2
       echo "         moved on after this version was written. Read the plan above, then reconcile through" >&2
       echo "         scripts/terraform-apply.sh --target ${TREE_NAME}." >&2
       exit 1 ;;
    *) echo "ERROR: the state is restored, but the ${TREE_NAME} tree did not plan. Fix that before any apply." >&2
       exit 1 ;;
  esac
  exit 0
fi

if state_in_bucket; then
  echo "  Already bootstrapped: the state object is in the bucket. Nothing to do."
  local_state_kept && echo "  A local bootstrap copy remains at ${WORK}; it is superseded and safe to remove."
  exit 0
fi

APPLY_STEP=1
if bucket_exists; then
  if ! local_state_kept; then
    echo "REFUSING: the bucket exists but holds no state, and no local bootstrap state is kept at ${WORK}." >&2
    echo "         Re-creating it is not the fix; the state was lost, so restore an earlier version" >&2
    echo "         of it with --restore-state. Nothing changed." >&2
    exit 1
  fi
  APPLY_STEP=0
  echo "  The bucket exists and the local bootstrap state is kept: resuming at the migration."
else
  echo "  No bucket yet: apply the shared tree on local state, then migrate the state into the bucket."
fi

if (( CHECK_ONLY )); then
  exit 1
fi

VAR_ARGS=(-var-file="${REPO_ROOT}/${TREE}/terraform.tfvars")
[[ -e "${TREE}/secrets.auto.tfvars" ]] && VAR_ARGS+=(-var-file="${REPO_ROOT}/${TREE}/secrets.auto.tfvars")

# The work area holds state, so it is private, and it survives a stop part way
# on purpose. Only the saved plan is removed on every exit: it is a full copy of
# state and nothing needs it once applied or abandoned.
mkdir -p -m 700 "$WORK"
chmod 700 "$WORK"
PLAN_FILE="${WORK}/bootstrap.plan"
trap 'shred -u "$PLAN_FILE" 2>/dev/null || rm -f "$PLAN_FILE"' EXIT
# A signal ends the run; a handler that only cleaned up would return to it.
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
trap "trap '' HUP INT TERM; exit 129" HUP

# The tree without its backend, plus the provider lock so the providers are the
# ones every other run uses. Copied fresh each run so a resume uses current code.
find "$WORK" -maxdepth 1 -name '*.tf' -delete
for f in "${TREE}"/*.tf; do
  [[ "$(basename "$f")" == "backend.tf" ]] && continue
  cp "$f" "${WORK}/"
done
[[ -f "${TREE}/.terraform.lock.hcl" ]] && cp "${TREE}/.terraform.lock.hcl" "${WORK}/"

if (( APPLY_STEP )); then
  echo "== terraform init (local state)"
  "$TF_BIN" -chdir="$WORK" init -input=false
  echo "== terraform plan"
  "$TF_BIN" -chdir="$WORK" plan -input=false -out="$PLAN_FILE" "${VAR_ARGS[@]}"
  if ! confirm_from_tty "Type 'APPLY' to create the shared resources shown above on local state: " "APPLY"; then
    echo "Not confirmed; nothing has been applied." >&2
    exit 1
  fi
  "$TF_BIN" -chdir="$WORK" apply -input=false "$PLAN_FILE"
  if ! bucket_exists; then
    echo "ERROR: the apply finished but s3://${BUCKET} does not answer. The local state is kept at ${WORK};" >&2
    echo "       check the apply output, then run this again." >&2
    exit 1
  fi
fi

echo "== Moving the state into s3://${BUCKET}/${KEY}"
cp "${TREE}/backend.tf" "${WORK}/"
"$TF_BIN" -chdir="$WORK" init -input=false -migrate-state -force-copy

# Proved, not assumed: only once the bucket holds the object is the local copy
# removed, and with it the work area.
if ! state_in_bucket; then
  echo "ERROR: the migration finished but the state object is not in the bucket. The local state is" >&2
  echo "       kept at ${WORK}; run this again to retry the migration." >&2
  exit 1
fi
rm -rf "$WORK"
echo "Bootstrapped: the shared state is in s3://${BUCKET}/${KEY}. Continue with scripts/terraform-apply.sh --target shared --init."
