# shellcheck shell=bash
#
# Compare the stored media a database names with a deployed environment's bucket.
#
# The rows ship with the database and the files reach the bucket by a separate
# upload, so a row whose file never arrived is a broken image on the live site.
# The comparison is therefore made before anything live changes, counting the
# files the run is about to upload, and again once the upload has happened.
#
# Sourced by a script that already has the closing-report, terraform-output and
# aws-profile libraries. Defines functions and runs nothing.
#
#   media_gate_resolve <repo root> <environment>
#     Sets MEDIA_BUCKET, MEDIA_DISTRIBUTION_ID and MEDIA_CHECK_REGION, or
#     reports what could not be read and returns 1.
#
#   media_gate_run <repo root> <database> [upload dir] [replaces yes|no]
#     Runs the checker against the resolved bucket and returns its exit status:
#     0 all present, 1 something absent or a bad video link, anything else no
#     verdict. With an upload dir, a file waiting there counts as present; with
#     replaces=yes the upload deletes whatever the dir lacks, so only files in
#     the dir count.
#
#   media_gate_before_ship <repo root> <database> <sync yes|no> <keep yes|no>
#     The refusal a deploy makes before it touches the host.
#
# Test seam: DEPLOY_MEDIA_CHECK_CMD replaces the checker, announced on stderr.

media_gate_resolve() {
  local root="$1" tree="terraform/$2"

  tf_output_read "${root}/${tree}" media_bucket_name || true
  MEDIA_BUCKET="$TF_OUTPUT_VALUE"
  if [[ -z "$MEDIA_BUCKET" ]]; then
    cr_error "could not read media_bucket_name from ${tree}, so the media cannot be checked."
    tf_output_explain "$tree" media_bucket_name
    return 1
  fi

  # The S3 backend refuses to boot without the distribution it clears deleted
  # files from. The check only reads, so it never clears anything, but it boots
  # the same backend the site runs.
  tf_output_read "${root}/${tree}" cloudfront_distribution_id || true
  MEDIA_DISTRIBUTION_ID="$TF_OUTPUT_VALUE"
  if [[ -z "$MEDIA_DISTRIBUTION_ID" ]]; then
    cr_error "could not read cloudfront_distribution_id from ${tree}, so the media cannot be checked."
    tf_output_explain "$tree" cloudfront_distribution_id
    return 1
  fi

  # The S3 backend needs a region, and the values file the checker loads is a
  # workstation dev file with no reason to carry one, so it comes from the
  # workstation's AWS configuration, readable once the identity is settled.
  # Refused here rather than left to fail the checker's boot, which says nothing
  # about the media.
  aws_profile_ensure || return 1
  MEDIA_CHECK_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region 2>/dev/null || true)}}"
  if [[ -z "$MEDIA_CHECK_REGION" ]]; then
    cr_error "no AWS region is configured, so the media integrity check cannot run."
    echo "       Give the workstation's AWS profile a region, or export AWS_REGION." >&2
    return 1
  fi
}

media_gate_run() {
  local root="$1" db="$2" upload_dir="${3:-}" replaces="${4:-no}"
  local checker="${DEPLOY_MEDIA_CHECK_CMD:-${root}/scripts/check-media-integrity.sh}"
  if [[ -n "${DEPLOY_MEDIA_CHECK_CMD:-}" ]]; then
    echo "SYNTHETIC: media integrity check replaced by DEPLOY_MEDIA_CHECK_CMD=$DEPLOY_MEDIA_CHECK_CMD" >&2
  fi
  # The upload settings are always assigned, so a value left in the caller's
  # shell cannot make an absent file count as present.
  FOOTBAG_DB_PATH="$db" \
    MEDIA_STORAGE_ADAPTER="s3" \
    MEDIA_STORAGE_S3_BUCKET="$MEDIA_BUCKET" \
    CLOUDFRONT_DISTRIBUTION_ID="$MEDIA_DISTRIBUTION_ID" \
    AWS_REGION="$MEDIA_CHECK_REGION" \
    MEDIA_CHECK_UPLOAD_DIR="$upload_dir" \
    MEDIA_CHECK_UPLOAD_REPLACES="$replaces" \
    bash "$checker"
}

media_gate_before_ship() {
  local root="$1" db="$2" sync="$3" keep="$4" status=0 replaces="no"
  if [[ "$sync" == "yes" ]]; then
    [[ "$keep" == "yes" ]] || replaces="yes"
    media_gate_run "$root" "$db" "${root}/.curated-build" "$replaces" || status=$?
  else
    media_gate_run "$root" "$db" || status=$?
  fi
  (( status == 0 )) && return 0

  if (( status != 1 )); then
    cr_error "the media integrity check could not run (exit ${status}), so nothing was deployed."
    echo "       The reason is in the output above." >&2
  elif [[ "$sync" == "yes" ]]; then
    cr_error "the database names media this deploy's upload would not deliver, so nothing was deployed."
    echo "       The check's output above names each file or video link." >&2
  else
    cr_error "the database names media s3://${MEDIA_BUCKET} does not hold, and this deploy skips the upload, so nothing was deployed."
    echo "       The check's output above names each file or video link. Deploy again" >&2
    echo "       with the media upload on (a rebuild without --no-media, or -m)." >&2
  fi
  return 1
}
