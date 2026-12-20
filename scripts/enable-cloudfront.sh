#!/usr/bin/env bash
# enable-cloudfront.sh
#
# Turns CloudFront on for one environment, the second Terraform pass every new
# environment takes, end to end: the two values-file lines, the apply, and a
# read-back proving the environment now publishes the address the site is
# served at.
#
# Why it exists. A brand-new environment's first apply leaves CloudFront off,
# because the distribution's custom origin needs a resolvable host name for the
# Lightsail static address and that address does not exist until the first
# apply has made it. The second pass sets enable_cloudfront and
# lightsail_origin_dns together. Typed by hand the pair drifts: one line set and
# not the other, an address copied wrong, a line written and never applied. The
# host bootstrap stops on an environment in that state and names this script.
#
# The origin name is derived from the target, never typed: staging uses the
# static address on nip.io; production uses the origin record the production
# tree declares, origin.<domain_name>.
#
# Staging already on is left alone when its origin line names the derived origin
# and its address is published. With the address missing, an earlier apply never
# finished, so the run applies again without touching the file; with the address
# unreadable it stops. An origin line naming another origin is corrected: a
# staging host rebuilt onto a new static address leaves the old address there.
# Production already on is always left alone: its origin moves only with the
# https-only switch.
#
# What it refuses: a values file it cannot read; a values file holding no
# enable_cloudfront or lightsail_origin_dns line (it never invents one), except
# that production with enable_origin_https on needs no origin line; a
# static address it cannot read from Terraform; a production values file with
# no domain_name.
#
# --check changes nothing. It reads the origin the live distribution actually
# reaches (origin lightsail-origin) and holds it against the one this
# environment should reach now: the static address on nip.io, or on production
# with enable_origin_https on, origin.<domain_name>. A host restore or a fresh
# instance that moved the static address leaves CloudFront asking the old one,
# which answers every visitor with 502 while every host-side check passes. A
# mismatch fails the run and names what corrects it.
#
# --disable is staging's rollback: it turns CloudFront off again, the values-file
# line and the apply together, so the operator never hand-edits the file. Only
# the enable_cloudfront value changes; the origin line stays, so turning it back
# on reaches the same origin. Done is proved by the published address being gone
# (the apply deletes /footbag/staging/app/public_base_url with the distribution),
# and a run that finds the file already off with the address still published
# finishes the earlier disable rather than refusing. Once the apply has started
# the file is left saying false, whatever the outcome, because the apply may
# already have destroyed part of the distribution. It refuses production:
# production's distribution carries the live DNS and the site's address, so there
# is no scripted rollback there. It refuses --check beside it.
#
# Usage:
#   bash scripts/enable-cloudfront.sh --target staging
#   bash scripts/enable-cloudfront.sh --target production
#   bash scripts/enable-cloudfront.sh --target production --check
#   bash scripts/enable-cloudfront.sh --target staging --disable
#
# Flags:
#   --target staging|production  Environment to change (required, no default).
#   --yes                        Accept the typed confirmation without asking.
#   --check                      Read the live origin and compare; change nothing.
#   --disable                    Staging only: turn CloudFront off and prove the
#                                published address is gone.
#   --tfvars <path>              CI only; operators never set this. Runs against
#                                a scratch values file and stops before the
#                                apply.
#
# Test seams (each announced on stderr):
#   ENABLE_CLOUDFRONT_TERRAFORM  replaces scripts/terraform-apply.sh
#   ENABLE_CLOUDFRONT_STATIC_IP  replaces the Terraform read of the static address
#   ENABLE_CLOUDFRONT_AWS_BIN    replaces the aws CLI for the read-backs and for
#                                --check's distribution read
#   TF_OUTPUT_BIN                replaces terraform for --check's read of the
#                                distribution id
#
# Exit: 0 enabled (or already on), disabled (or already off), or for --check the
# live origin is the right one; 1 refused, failed or a mismatch; 2 usage error,
# including --disable on production or beside --check.
set -euo pipefail

TARGET=""
TFVARS_OVERRIDE=""
WANT_ASSUME_YES=0
CHECK=0
DISABLE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    --tfvars) TFVARS_OVERRIDE="${2:-}"; shift 2 || { echo "ERROR: --tfvars requires an argument" >&2; exit 2; } ;;
    --yes) WANT_ASSUME_YES=1; shift ;;
    --check) CHECK=1; shift ;;
    --disable) DISABLE=1; shift ;;
    --help|-h) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# The library clears ASSUME_YES when sourced, so only this flag can set it.
(( WANT_ASSUME_YES )) && ASSUME_YES="yes"

require_target "$TARGET" staging production || exit 2
if (( DISABLE && CHECK )); then
  echo "ERROR: --disable and --check conflict: one turns CloudFront off, the other changes nothing." >&2
  exit 2
fi
if (( DISABLE )) && [[ "$TARGET" != staging ]]; then
  echo "ERROR: --disable is staging only. Production's distribution carries the live DNS and the site's address, so there is no scripted rollback there." >&2
  exit 2
fi

TFVARS_PATH="${TFVARS_OVERRIDE:-${REPO_ROOT}/terraform/${TARGET}/terraform.tfvars}"
SYNTHETIC=0
if [[ -n "$TFVARS_OVERRIDE" ]]; then
  SYNTHETIC=1
  echo "SYNTHETIC: values file '${TFVARS_PATH}', stopping before the apply." >&2
fi
TERRAFORM_CMD="${ENABLE_CLOUDFRONT_TERRAFORM:-${SCRIPT_DIR}/terraform-apply.sh}"
[[ -n "${ENABLE_CLOUDFRONT_TERRAFORM:-}" ]] && echo "SYNTHETIC: terraform seam '${TERRAFORM_CMD}' -- no estate is reached." >&2
AWS_BIN="${ENABLE_CLOUDFRONT_AWS_BIN:-aws}"
[[ -n "${ENABLE_CLOUDFRONT_AWS_BIN:-}" ]] && echo "SYNTHETIC: aws seam '${AWS_BIN}' -- the read-back proves nothing about the estate." >&2

[[ -r "$TFVARS_PATH" ]] || cr_die "cannot read ${TFVARS_PATH}: each values file is a symlink into the maintainers' private operations checkout, and this script never invents one"

# One assignment's value, unquoted, or empty when the line is absent.
tfvar() {
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$TFVARS_PATH" | head -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*(#.*)?$//; s/^"(.*)"$/\1/' || [[ $? == 1 ]]
}
# Once production's hop runs https-only its origin is origin.<domain_name>, the
# third-party name is no longer read, and production-cutover.sh's
# nip-io-removal stage takes its line out, so the line is not required there.
for name in enable_cloudfront lightsail_origin_dns; do
  if [[ "$name" == lightsail_origin_dns && "$TARGET" == production && "$(tfvar enable_origin_https)" == "true" ]]; then
    continue
  fi
  grep -qE "^[[:space:]]*${name}[[:space:]]*=" "$TFVARS_PATH" \
    || cr_die "${TFVARS_PATH} holds no ${name} line; add it from terraform/${TARGET}/terraform.tfvars.example rather than letting this script invent it"
done

# ── --check: the origin the live distribution reaches ───────────────────────
if (( CHECK )); then
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  # shellcheck source=lib/terraform-output.sh
  source "${SCRIPT_DIR}/lib/terraform-output.sh"
  [[ "${TF_OUTPUT_BIN}" != terraform ]] && echo "SYNTHETIC: terraform output seam '${TF_OUTPUT_BIN}' -- the distribution id is not read from Terraform." >&2
  [[ "$(tfvar enable_cloudfront)" == "true" ]] \
    || cr_die "CloudFront is not on in the ${TARGET} values file, so there is no live origin to check. Turn it on with: bash scripts/enable-cloudfront.sh --target ${TARGET}"
  if [[ -n "${ENABLE_CLOUDFRONT_STATIC_IP:-}" ]]; then
    echo "SYNTHETIC: static address '${ENABLE_CLOUDFRONT_STATIC_IP}' -- not read from Terraform." >&2
    STATIC_IP="$ENABLE_CLOUDFRONT_STATIC_IP"
  else
    tf_output_read "${REPO_ROOT}/terraform/${TARGET}" lightsail_static_ip \
      || cr_die "could not read the ${TARGET} static address from Terraform: ${TF_OUTPUT_ERROR}"
    STATIC_IP="$TF_OUTPUT_VALUE"
  fi
  [[ "$STATIC_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
    || cr_die "the ${TARGET} static address '${STATIC_IP}' is not an IPv4 address"
  if [[ "$TARGET" == production && "$(tfvar enable_origin_https)" == "true" ]]; then
    DOMAIN="$(tfvar domain_name)"
    [[ -n "$DOMAIN" && "$DOMAIN" != TODO* ]] \
      || cr_die "the production values file holds no domain_name, which the origin record is named under"
    WANT="origin.${DOMAIN}"
  else
    WANT="${STATIC_IP}.nip.io"
  fi
  tf_output_read "${REPO_ROOT}/terraform/${TARGET}" cloudfront_distribution_id && [[ -n "$TF_OUTPUT_VALUE" ]] \
    || cr_die "could not read the ${TARGET} distribution id from Terraform: ${TF_OUTPUT_ERROR:-an empty value}"
  DIST_ID="$TF_OUTPUT_VALUE"
  # stderr is kept with the answer: on a failure it is AWS's reason, and on a
  # success anything beside the name fails the exact match below.
  if ! LIVE_ORIGIN="$("$AWS_BIN" cloudfront get-distribution-config --id "$DIST_ID" \
      --query "DistributionConfig.Origins.Items[?Id=='lightsail-origin'].DomainName | [0]" \
      --output text 2>&1)"; then
    cr_die "CloudFront did not return the configuration of distribution ${DIST_ID}: $(tail -n 1 <<<"$LIVE_ORIGIN")"
  fi
  echo "Live origin (lightsail-origin of ${DIST_ID}): ${LIVE_ORIGIN}"
  echo "Expected origin:                     ${WANT}"
  if [[ "$LIVE_ORIGIN" == "$WANT" ]]; then
    cr_proved "${TARGET}'s distribution ${DIST_ID} reaches ${WANT}, the origin it should reach now"
  elif [[ "$TARGET" == staging ]]; then
    cr_error "${TARGET}'s distribution ${DIST_ID} reaches '${LIVE_ORIGIN}', not ${WANT}. Correct it with: bash scripts/enable-cloudfront.sh --target staging"
  elif [[ "$WANT" == *.nip.io && "$(tfvar lightsail_origin_dns)" != "$WANT" ]]; then
    # No script rewrites production's origin line, and none is needed: the
    # static address carries prevent_destroy and a rebuild re-attaches it, so
    # the address the line names cannot change in ordinary operation. Every
    # other drift above and below has its corrector named. Reaching here means
    # someone replaced the address on purpose, which a person explains first.
    cr_error "production's distribution ${DIST_ID} reaches '${LIVE_ORIGIN}', not ${WANT}, and the values file's lightsail_origin_dns ('$(tfvar lightsail_origin_dns)') names the old address too. Production's static address is protected from destruction and a rebuild keeps it, so it has moved only if someone lifted that protection in Terraform: find out who and why before changing anything. Nothing was changed"
  else
    cr_error "production's distribution ${DIST_ID} reaches '${LIVE_ORIGIN}', not ${WANT}, which the values file names. Apply it with: bash scripts/terraform-apply.sh --target production"
  fi
  cr_finish
fi

# written: the lines are in the file and Terraform has not been invoked, so a
# revert restores the world exactly. Once the apply starts, AWS is the outside
# record and the file is left alone, whatever the apply's outcome.
STATE="clean"
restore_unapplied() {
  if [[ "$STATE" == "written" ]]; then
    tfvars_replace "$TFVARS_PATH" < "$TFVARS_BACKUP"
    echo "Put ${TFVARS_PATH} back the way it was found: the apply never started." >&2
  fi
  rm -f "$TFVARS_TMP" "$TFVARS_BACKUP"
}
# The scratch copy the new content is built in, and the backup a revert reads.
begin_values_edit() {
  TFVARS_TMP="$(mktemp "${TMPDIR:-/tmp}/footbag-tfvars.XXXXXX")"
  TFVARS_BACKUP="$(mktemp "${TMPDIR:-/tmp}/footbag-tfvars-orig.XXXXXX")"
  cp "$TFVARS_PATH" "$TFVARS_BACKUP"
  cr_cleanup restore_unapplied
}

# ── The published address, which every path but --check proves itself by ─────
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
PARAM="/footbag/${TARGET}/app/public_base_url"
# Sets PARAM_STATE to absent, present or unreadable, and PARAM_SAID to the
# tool's answer. Only the tool's own not-found is absent: a denied or
# unreachable read says nothing about whether the address is still published.
# Settles the AWS identity itself, so no read runs on a shell that carries none.
read_base_url() {
  if ! aws_profile_ensure; then
    PARAM_STATE="unreadable"
    PARAM_SAID="no AWS identity is available for this read; the reason is above"
  elif PARAM_SAID="$("$AWS_BIN" ssm get-parameter --name "$PARAM" --region us-east-1 \
        --query 'Parameter.Value' --output text 2>&1)"; then
    PARAM_STATE="present"
  elif [[ "$PARAM_SAID" == *"(ParameterNotFound)"* ]]; then
    PARAM_STATE="absent"
  else
    PARAM_STATE="unreadable"
  fi
}

# ── --disable: staging's rollback ───────────────────────────────────────────
if (( DISABLE )); then
  REENABLE="bash scripts/enable-cloudfront.sh --target ${TARGET}"

  if [[ "$(tfvar enable_cloudfront)" == "false" ]]; then
    read_base_url
    case "$PARAM_STATE" in
      absent)
        echo "CloudFront is already off for ${TARGET}: the values file says enable_cloudfront = false and ${PARAM} does not exist. Nothing was changed."
        echo "To turn it back on: ${REENABLE}"
        cr_proved "CloudFront is off for ${TARGET}: the values file says false and ${PARAM} does not exist"
        cr_finish
        ;;
      unreadable)
        cr_die "could not read ${PARAM}, so whether an earlier disable finished is unknown; nothing was changed: $(tail -n 1 <<<"$PARAM_SAID")"
        ;;
    esac
    echo "The ${TARGET} values file already says enable_cloudfront = false, but ${PARAM} still exists:"
    echo "an earlier disable stopped before its apply finished. This applies the ${TARGET} tree to"
    echo "finish it, which destroys ${TARGET}'s distribution. ${TARGET} then stops serving on its"
    echo "CloudFront address, and cannot be deployed until CloudFront is back on (the deploy refuses"
    echo "while ${PARAM} is missing). The values file is not changed."
    if ! confirm_from_tty "Type 'APPLY' to finish disabling CloudFront on ${TARGET}: " "APPLY"; then
      cr_unproved "CloudFront off on ${TARGET}: not confirmed, and nothing was applied"
      cr_finish_with 1 ABORTED
    fi
  else
    begin_values_edit
    # Only the value is replaced; the alignment and any trailing comment stay,
    # and the origin line is left as it is.
    sed -E \
      -e "0,/^[[:space:]]*enable_cloudfront[[:space:]]*=/s/^([[:space:]]*enable_cloudfront[[:space:]]*=[[:space:]]*)[^#[:space:]]*/\\1false/" \
      "$TFVARS_PATH" > "$TFVARS_TMP"
    echo ""
    diff -u "$TFVARS_PATH" "$TFVARS_TMP" || [[ $? == 1 ]]
    echo ""
    echo "This turns CloudFront off for ${TARGET}, then applies the ${TARGET} tree, which destroys"
    echo "${TARGET}'s distribution. ${TARGET} then stops serving on its CloudFront address, and"
    echo "cannot be deployed until CloudFront is back on (the deploy refuses while ${PARAM} is missing)."
    if ! confirm_from_tty "Type 'APPLY' to disable CloudFront on ${TARGET}: " "APPLY"; then
      cr_unproved "CloudFront off on ${TARGET}: not confirmed, and the values file was not changed"
      cr_finish_with 1 ABORTED
    fi
    tfvars_replace "$TFVARS_PATH" < "$TFVARS_TMP"
    STATE="written"
  fi

  if (( SYNTHETIC )) && [[ -z "${ENABLE_CLOUDFRONT_TERRAFORM:-}" ]]; then
    STATE="applied"
    cr_unproved "the apply: synthetic mode stops before it"
    cr_finish
  fi

  STATE="applying"
  # A direct child, never inside cr_run: the apply asks for its typed APPLY at
  # the terminal, and its plan can print values from state that cr_run would
  # keep on disk.
  bash "$TERRAFORM_CMD" --target "$TARGET" \
    || cr_die "the ${TARGET} apply did not succeed; the values file is left saying enable_cloudfront = false, because the apply may have destroyed part of the distribution. Re-run to finish it: bash scripts/enable-cloudfront.sh --target ${TARGET} --disable"
  STATE="applied"

  read_base_url
  case "$PARAM_STATE" in
    absent) cr_proved "CloudFront is off for ${TARGET}: ${PARAM} no longer exists" ;;
    present) cr_error "the apply finished but ${PARAM} still reads '${PARAM_SAID}', so CloudFront is not proved off" ;;
    *) cr_error "the apply finished but ${PARAM} could not be read, so CloudFront is not proved off: $(tail -n 1 <<<"$PARAM_SAID")" ;;
  esac
  echo ""
  echo "To turn it back on: ${REENABLE}"
  cr_finish
fi

if [[ "$TARGET" == "staging" ]]; then
  if [[ -n "${ENABLE_CLOUDFRONT_STATIC_IP:-}" ]]; then
    echo "SYNTHETIC: static address '${ENABLE_CLOUDFRONT_STATIC_IP}' -- not read from Terraform." >&2
    STATIC_IP="$ENABLE_CLOUDFRONT_STATIC_IP"
  else
    # shellcheck source=lib/terraform-output.sh
    source "${SCRIPT_DIR}/lib/terraform-output.sh"
    tf_output_read "${REPO_ROOT}/terraform/${TARGET}" lightsail_static_ip \
      || cr_die "could not read the ${TARGET} static address from Terraform: ${TF_OUTPUT_ERROR}"
    STATIC_IP="$TF_OUTPUT_VALUE"
  fi
  [[ "$STATIC_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
    || cr_die "the ${TARGET} static address '${STATIC_IP}' is not an IPv4 address; has the first apply run?"
  ORIGIN="${STATIC_IP}.nip.io"
else
  DOMAIN="$(tfvar domain_name)"
  [[ -n "$DOMAIN" && "$DOMAIN" != TODO* ]] \
    || cr_die "the production values file holds no domain_name, which the origin record is named under"
  ORIGIN="origin.${DOMAIN}"
fi

# Already on and pointing at this environment's origin: nothing to do. Already
# on but naming another origin, which is what a staging host rebuilt onto a new
# static address leaves behind: the run corrects the origin line the same way.
# Production once on is never corrected here: its working origin moves to
# origin.<domain> only with the https-only switch (enable_origin_https), which
# names that origin itself, and rewriting the line before then would point
# CloudFront at a name that may not exist.
if [[ "$TARGET" == "production" && "$(tfvar enable_cloudfront)" == "true" ]]; then
  echo "CloudFront is already on for production; its origin moves only with enable_origin_https (scripts/set-terraform-gate.sh), so the values file is left alone."
  cr_proved "CloudFront is already enabled in the production values file; the origin line was not changed"
  cr_finish
fi
# The file alone proves nothing: it is written before the apply and keeps saying
# on when the apply fails, so the published address decides.
if [[ "$(tfvar enable_cloudfront)" == "true" && "$(tfvar lightsail_origin_dns)" == "$ORIGIN" ]]; then
  # A scratch values file says nothing about the real environment, so its
  # address is neither asked for nor taken as this run's proof.
  if (( SYNTHETIC )) && [[ -z "${ENABLE_CLOUDFRONT_AWS_BIN:-}" ]]; then
    cr_unproved "CloudFront on for ${TARGET}: synthetic mode does not read ${PARAM}; nothing was changed"
    cr_finish
  fi
  read_base_url
  if [[ "$PARAM_STATE" == unreadable ]]; then
    cr_die "could not read ${PARAM}, so whether an earlier enable finished is unknown; nothing was changed: $(tail -n 1 <<<"$PARAM_SAID")"
  fi
  if [[ "$PARAM_STATE" == present && "$PARAM_SAID" == https://* ]]; then
    echo "CloudFront is already on for ${TARGET} with origin ${ORIGIN}; leaving the values file alone."
    cr_proved "CloudFront is on for ${TARGET}: ${PARAM} = ${PARAM_SAID}, and the values file names origin ${ORIGIN}"
    cr_unproved "that the live distribution reaches that origin; check it with: bash scripts/enable-cloudfront.sh --target ${TARGET} --check"
    cr_finish
  fi
  echo "The ${TARGET} values file already says enable_cloudfront = true with origin ${ORIGIN}, but"
  if [[ "$PARAM_STATE" == absent ]]; then
    echo "${PARAM} does not exist: an earlier enable stopped before its apply finished."
  else
    echo "${PARAM} reads '${PARAM_SAID}', which is not an https address."
  fi
  echo "This applies the ${TARGET} tree to finish it, which creates the distribution and"
  echo "publishes the site's address. The values file is not changed."
  if ! confirm_from_tty "Type 'APPLY' to finish enabling CloudFront on ${TARGET}: " "APPLY"; then
    cr_unproved "CloudFront on ${TARGET}: not confirmed, and nothing was applied"
    cr_finish_with 1 ABORTED
  fi
else
  begin_values_edit

  # Only the value is replaced; the alignment and any trailing comment stay.
  sed -E \
    -e "0,/^[[:space:]]*enable_cloudfront[[:space:]]*=/s/^([[:space:]]*enable_cloudfront[[:space:]]*=[[:space:]]*)[^#[:space:]]*/\\1true/" \
    -e "0,/^[[:space:]]*lightsail_origin_dns[[:space:]]*=/s|^([[:space:]]*lightsail_origin_dns[[:space:]]*=[[:space:]]*)[^#[:space:]]*|\\1\"${ORIGIN}\"|" \
    "$TFVARS_PATH" > "$TFVARS_TMP"

  echo ""
  diff -u "$TFVARS_PATH" "$TFVARS_TMP" || [[ $? == 1 ]]
  echo ""
  echo "This turns CloudFront on for ${TARGET} with origin ${ORIGIN}, then applies the"
  echo "${TARGET} tree, which creates the distribution and publishes the site's address."
  if ! confirm_from_tty "Type 'APPLY' to enable CloudFront on ${TARGET}: " "APPLY"; then
    cr_unproved "CloudFront on ${TARGET}: not confirmed, and the values file was not changed"
    cr_finish_with 1 ABORTED
  fi

  # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
  tfvars_replace "$TFVARS_PATH" < "$TFVARS_TMP"
  STATE="written"
fi

if (( SYNTHETIC )) && [[ -z "${ENABLE_CLOUDFRONT_TERRAFORM:-}" ]]; then
  STATE="applied"
  cr_unproved "the apply: synthetic mode stops before it"
  cr_finish
fi

STATE="applying"
# A direct child, never inside cr_run: the apply asks for its typed APPLY at the
# terminal, and its plan can print values from state that cr_run would keep on
# disk. Its problems reach this run's report through the file the library exports.
bash "$TERRAFORM_CMD" --target "$TARGET" \
  || cr_die "the ${TARGET} apply did not succeed; the values file is left saying enable_cloudfront = true, because the apply may have created part of the distribution"
STATE="applied"

read_base_url
if [[ "$PARAM_STATE" == present && "$PARAM_SAID" == https://* ]]; then
  cr_proved "${TARGET} publishes ${PARAM} = ${PARAM_SAID}"
else
  cr_error "the apply finished but ${PARAM} does not read back as an https address: ${PARAM_SAID##*$'\n'}"
fi
echo ""
echo "Next: re-run the host bootstrap, which now finds the address:"
# Each environment's command as the bootstrap's own usage gives it: staging's
# sudo password redirected from the shared account's file, production's typed
# at the terminal and never filed, so its command redirects nothing.
if [[ "$TARGET" == production ]]; then
  echo "  bash scripts/bootstrap-host.sh --target production"
else
  echo "  < ~/AWS/AWS_OPERATOR.txt bash scripts/bootstrap-host.sh --target ${TARGET}"
fi
cr_finish
