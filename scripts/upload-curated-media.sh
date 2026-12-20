#!/usr/bin/env bash
# upload-curated-media.sh -- add the curated media files a bucket lacks, without
# a deploy and without replacing a database.
#
# WHY THIS EXISTS.
#
# A rebuild deploy ships rows naming media files and uploads the files beside
# them. When a file did not arrive, the only upload was another rebuild, which
# replaces the whole database to deliver one picture. This delivers the files
# alone, while the site keeps serving.
#
# WHAT IT DOES, in order:
#
#   1. On production, requires the production-live marker to read exactly
#      "false". Once the site is live its admin pages own this media, and a
#      local build would put back what a curator deleted.
#   2. Checks that every file the local database names is in the local build
#      (.curated-build) or already in the bucket.
#   3. Lists the files the bucket lacks. With none, it says so and finishes.
#   4. Asks for APPLY, then uploads them. It only adds: nothing in the bucket is
#      ever deleted.
#   5. Checks again, against the bucket alone.
#
# The database it reads is the local one. That is the one a site serves only
# while nothing has rebuilt it since the deploy that shipped it.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - Production when it is live, or when that cannot be read.
#   - A local build and bucket that together lack a file the database names.
#   - A run with no terminal to confirm on, or any answer but APPLY.
#
# Usage:
#
#   bash scripts/upload-curated-media.sh --target staging
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# UPLOAD_CURATED_MEDIA_AWS_BIN replaces the aws CLI, UPLOAD_CURATED_MEDIA_DB the
# database, and UPLOAD_CURATED_MEDIA_BUILD_DIR the local build folder.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target, confirm_from_tty.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/media-integrity-gate.sh
source "${SCRIPT_DIR}/lib/media-integrity-gate.sh"

TARGET=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done
require_target "$TARGET" staging production || exit 2

for seam in UPLOAD_CURATED_MEDIA_AWS_BIN UPLOAD_CURATED_MEDIA_DB UPLOAD_CURATED_MEDIA_BUILD_DIR; do
  if [[ -n "${!seam:-}" ]]; then
    echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
  fi
done
AWS_BIN="${UPLOAD_CURATED_MEDIA_AWS_BIN:-aws}"
DB="${UPLOAD_CURATED_MEDIA_DB:-${REPO_ROOT}/database/footbag.db}"
BUILD_DIR="${UPLOAD_CURATED_MEDIA_BUILD_DIR:-${REPO_ROOT}/.curated-build}"

[[ -f "$DB" ]] || cr_die "there is no local database at ${DB}. Nothing was uploaded."
[[ -d "$BUILD_DIR" ]] || cr_die "there is no local media build at ${BUILD_DIR}. Nothing was uploaded."

aws_profile_ensure || cr_die "no AWS identity is available. Nothing was uploaded."

if [[ "$TARGET" == "production" ]]; then
  marker="$("$AWS_BIN" ssm get-parameter --name /footbag/production/app/production_live \
    --region us-east-1 --query 'Parameter.Value' --output text </dev/null 2>&1)" \
    || cr_die "could not read the production-live marker: ${marker}. Nothing was uploaded."
  [[ "$marker" == "false" ]] \
    || cr_die "the production-live marker reads '${marker}', not 'false': production is live or its state is unknown, and its admin pages own this media. Nothing was uploaded."
fi

media_gate_resolve "$REPO_ROOT" "$TARGET" || exit 1

echo "== Checking the local build and s3://${MEDIA_BUCKET} against the local database..."
status=0
media_gate_run "$REPO_ROOT" "$DB" "$BUILD_DIR" || status=$?
case "$status" in
  0) ;;
  1) cr_die "the database names media neither the local build nor the bucket holds, or a bad video link; each is named above. Nothing was uploaded." ;;
  *) cr_die "the media integrity check could not run (exit ${status}). Nothing was uploaded." ;;
esac

# sync_media [--dryrun]: additive always. No form of this call deletes.
sync_media() {
  "$AWS_BIN" s3 sync "${BUILD_DIR}/" "s3://${MEDIA_BUCKET}/" \
    --region "$MEDIA_CHECK_REGION" --size-only "$@" </dev/null
}

pending="$(sync_media --dryrun)" || cr_die "could not compare the local build with the bucket. Nothing was uploaded."

if [[ -z "$pending" ]]; then
  echo "== The bucket already holds every file in the local build."
else
  echo ""
  echo "About to add these files to s3://${MEDIA_BUCKET}. Nothing is deleted, no"
  echo "database changes, and the site keeps serving:"
  printf '%s\n' "$pending"
  confirm_from_tty "Type 'APPLY' to upload them: " "APPLY" || cr_die "not confirmed; nothing was uploaded"
  sync_media || cr_die "the upload failed; some files may have arrived. Run this again to finish."
fi

echo "== Checking s3://${MEDIA_BUCKET} alone against the local database..."
status=0
media_gate_run "$REPO_ROOT" "$DB" || status=$?
case "$status" in
  0) ;;
  1) cr_die "the bucket still lacks media the database names; each file is named above." ;;
  *) cr_die "the media integrity check could not run after the upload (exit ${status}), so whether every file arrived is unknown." ;;
esac
cr_proved "every stored file the local database names is in s3://${MEDIA_BUCKET}"
cr_unproved "that the ${TARGET} site serves that same database: the local one was read"
cr_finish
