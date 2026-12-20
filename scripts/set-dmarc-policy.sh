#!/usr/bin/env bash
# set-dmarc-policy.sh -- move the footbag.org DMARC policy to another stage,
# through Terraform, and prove Route 53 serves it.
#
# The DMARC rollout is staged: none while the aggregate reports are read, then
# quarantine once they run clean, then reject. The stage is ses_dmarc_policy in
# the production values file, and the _dmarc TXT record is built from it. A
# policy typed into the Route 53 console is put back by the next apply, and a
# value typed into the values file by hand is published by whatever apply comes
# next, unread. This script is the whole operation.
#
# What it does, in order:
#   1. Reads ses_enable_mail_records and ses_dmarc_policy from the values file,
#      the hosted zone id from Terraform's outputs, and the _dmarc TXT record
#      from Route 53 itself.
#   2. Shows the values-file change, asks for a typed APPLY, and writes it
#      through the symlink.
#   3. Applies through scripts/terraform-apply.sh --dns-records-only, which
#      refuses any change that is not a Route 53 record created or updated in
#      place, and asks for its own typed APPLY.
#   4. Reads the _dmarc TXT record back from Route 53 and passes only when it
#      carries the new policy.
#
# What it refuses to do:
#   - Run against anything but production, the only tree that holds the zone.
#   - Write anything while the record does not carry a policy from the values
#     file: before ses_enable_mail_records is true, the record is absent or
#     carries the legacy zone's string, so a policy change could not be read
#     back.
#   - Write anything while Route 53 holds no _dmarc record: the apply would
#     then publish it, and with it whatever else the mail-day apply publishes.
#   - Touch the reporting address or any other part of the record.
#
# A re-run with the policy already served changes nothing and says so. A re-run
# after a stop between the values-file write and the apply finds the file
# holding the policy and applies it.
#
# Usage:
#   bash scripts/set-dmarc-policy.sh --target production --policy quarantine
#
#   --target  production. Required, with no default.
#   --policy  none, quarantine or reject. Required.
#
# Exits 0 when Route 53 serves the _dmarc record with the policy. 2 when an
# argument is refused; 1 when a precondition is refused, a confirmation is
# declined, the apply does not complete, or the read-back does not find the
# policy.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# SET_DMARC_AWS_BIN replaces the AWS CLI for the Route 53 reads,
# SET_DMARC_TFVARS replaces the values file, and SET_DMARC_APPLY_CMD replaces
# scripts/terraform-apply.sh. TF_OUTPUT_BIN passes through to the output read
# and announces itself.

set -euo pipefail

TARGET=""
POLICY=""

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/tfvars-list.sh
source "${REPO_ROOT}/scripts/lib/tfvars-list.sh"

DOMAIN="footbag.org"
RECORD="_dmarc.${DOMAIN}"
VAR_NAME="ses_dmarc_policy"

AWS_BIN="${SET_DMARC_AWS_BIN:-aws}"
APPLY_CMD="${SET_DMARC_APPLY_CMD:-$REPO_ROOT/scripts/terraform-apply.sh}"
for seam in SET_DMARC_AWS_BIN SET_DMARC_TFVARS SET_DMARC_APPLY_CMD; do
  if [[ -n "${!seam:-}" ]]; then
    echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
  fi
done

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --policy)  POLICY="${2:-}"; shift 2 || { cr_error "--policy requires an argument"; exit 2; } ;;
    --help|-h) usage 0 ;;
    *) cr_error "unknown argument '$1'"; exit 2 ;;
  esac
done

# Production only, and still named: the zone exists in one environment, and
# saying which one is the operator's act, not a default.
require_target "$TARGET" production || exit 2

# The same three stages the Terraform variable accepts; anything else would be
# refused by the plan only after the values file was already written.
valid_policy() { [[ "$1" == "none" || "$1" == "quarantine" || "$1" == "reject" ]]; }
if [[ -z "$POLICY" ]]; then
  cr_error "--policy is required: none, quarantine or reject."
  exit 2
fi
if ! valid_policy "$POLICY"; then
  cr_error "--policy must be none, quarantine or reject (got '$POLICY')."
  exit 2
fi

# Every read below parses JSON. Without a parser they would read as empty, and an
# empty answer must never pass for a clean one.
if ! command -v jq >/dev/null 2>&1; then
  cr_die "jq is required to read the Route 53 answer. Nothing has changed."
fi

TF_DIR="terraform/$TARGET"

# ── The values file ─────────────────────────────────────────────────────────
TFVARS_LINK="${SET_DMARC_TFVARS:-$TF_DIR/terraform.tfvars}"
# The shared resolver creates a missing file. Here a missing file means the
# private checkout is not linked, and a new file holding one key would drop
# every other setting the apply needs.
if [[ ! -e "$TFVARS_LINK" ]]; then
  cr_die "$TFVARS_LINK does not exist; link the private checkout (scripts/setup_private_repo.sh) first. Nothing has changed."
fi
TFVARS_PATH="$(resolve_tfvars_target "$TFVARS_LINK" "$REPO_ROOT")" \
  || cr_die "there is no production values file this run can change (the reason is printed above). Nothing has changed."

# tf_scalar <name>: the value of the last top-level `<name> = ...` line, without
# its quotes or a trailing comment; empty when the file has none.
tf_scalar() {
  { grep -E "^[[:space:]]*$1[[:space:]]*=" "$TFVARS_PATH" || [[ $? == 1 ]]; } | tail -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//' \
    | sed -E 's/^"([^"]*)".*$/\1/; t; s/^([^[:space:]#]*).*$/\1/'
}

# The record carries the policy only while the mail records are on; before
# that it is absent or carries the legacy zone's own string.
MAIL_RECORDS="$(tf_scalar ses_enable_mail_records)"
if [[ "$MAIL_RECORDS" != "true" ]]; then
  cr_die "REFUSING: ses_enable_mail_records is not true in the values file, so the $RECORD record does not carry a policy from it yet and a policy change could not be read back. Nothing has changed."
fi
FILE_POLICY="$(tf_scalar "$VAR_NAME")"
[[ -n "$FILE_POLICY" ]] || FILE_POLICY="none"
if ! valid_policy "$FILE_POLICY"; then
  cr_die "REFUSING: $VAR_NAME in the values file is '$FILE_POLICY', which is not none, quarantine or reject. Nothing has changed."
fi

# ── The AWS identity and the zone ───────────────────────────────────────────
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
aws_profile_ensure || cr_die "no AWS identity to read Route 53 and apply production with (the reason is printed above)"

# shellcheck source=lib/terraform-output.sh
source "${REPO_ROOT}/scripts/lib/terraform-output.sh"
if ! tf_output_read "$TF_DIR" route53_zone_id || [[ -z "$TF_OUTPUT_VALUE" ]]; then
  tf_output_explain "$TF_DIR" route53_zone_id
  cr_die "could not read route53_zone_id from $TF_DIR. Nothing has changed."
fi
ZONE_ID="$TF_OUTPUT_VALUE"

# read_live_record: the _dmarc TXT strings Route 53 holds, one per line, each
# string's 255-octet chunks joined. The listing answers the next set in the zone
# when there is no _dmarc set, so the name and type are matched rather than
# trusted. Fails, with the CLI's own words on stderr, when Route 53 cannot be
# read.
read_live_record() {
  local answer
  answer="$("$AWS_BIN" route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
    --start-record-name "$RECORD" --start-record-type TXT --max-items 1 --output json)" \
    || return 1
  printf '%s' "$answer" \
    | jq -r --arg name "${RECORD}." \
        '.ResourceRecordSets[] | select(.Name == $name and .Type == "TXT") | .ResourceRecords[].Value' \
    | sed 's/" "//g; s/^"//; s/"$//'
}

# served_policy <record>: the p= tag of a single DMARC record; empty when the
# answer is not exactly one DMARC record carrying one.
served_policy() {
  local v
  [[ "$(printf '%s\n' "$1" | sed '/^$/d' | wc -l)" -eq 1 ]] || return 0
  v="$1"
  [[ "$v" == v=DMARC1\;* ]] || return 0
  if [[ "$v" =~ (^|;)[[:space:]]*p=([a-z]+)[[:space:]]*(;|$) ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
  fi
}

LIVE=""
LIVE="$(read_live_record)" \
  || cr_die "could not read the $RECORD record from Route 53 (the CLI's own words are above). Nothing has changed."
if [[ -z "$LIVE" ]]; then
  cr_die "REFUSING: Route 53 holds no $RECORD record in zone $ZONE_ID, so it is not published yet and a policy change could not be read back. Nothing has changed."
fi
LIVE_POLICY="$(served_policy "$LIVE")"

echo "== set DMARC policy on $TARGET =="
echo "  hosted zone:   $ZONE_ID"
echo "  values file:   $TFVARS_PATH"
echo "  served now:    $LIVE"
echo "  file sets:     $VAR_NAME = $FILE_POLICY"
echo "  wanted:        p=$POLICY"
echo ""

if [[ "$FILE_POLICY" == "$POLICY" && "$LIVE_POLICY" == "$POLICY" ]]; then
  echo "Route 53 already serves p=$POLICY and the values file sets it; nothing to do."
  cr_proved "Route 53 serves the $RECORD record with p=$POLICY"
  cr_finish
fi

WRITE_FILE=1
if [[ "$FILE_POLICY" == "$POLICY" ]]; then
  # A stop between the values-file write and the apply: finish the work.
  echo "The values file already sets p=$POLICY, which Route 53 does not serve yet; applying it."
  WRITE_FILE=0
fi

VALUES_TMP=""
VALUES_BACKUP=""
APPLY_STARTED=0
SETTLED=0

# A values file left holding the policy after a stop before the apply would be
# published by the next routine apply, unchecked. So this run's own write is
# undone, and only this run's; from the apply on, what Route 53 holds decides.
restore_values() {
  if [[ -n "$VALUES_BACKUP" && -f "$VALUES_BACKUP" ]]; then
    tfvars_replace "$TFVARS_PATH" < "$VALUES_BACKUP"
    echo "The values file is restored to what it held before this run." >&2
  fi
}
on_unfinished_exit() {
  local status
  status="$(cr_exit_status)"
  (( status != 0 && ! SETTLED )) || return 0
  if (( ! APPLY_STARTED )); then
    restore_values
  else
    echo "The apply had started, so the values file keeps the policy. Re-run the same" >&2
    echo "command: it applies what is left and reads the result back." >&2
  fi
}
cleanup_files() {
  rm -f "${VALUES_TMP:-}" "${VALUES_BACKUP:-}"
}
cr_cleanup cleanup_files
cr_cleanup on_unfinished_exit

if (( WRITE_FILE )); then
  VALUES_TMP="$(mktemp "${TMPDIR:-/tmp}/footbag-dmarc-tfvars.XXXXXX")"
  chmod 600 "$VALUES_TMP"
  set_assignment "$VAR_NAME" "\"$POLICY\"" < "$TFVARS_PATH" > "$VALUES_TMP"

  echo "-- Step 1 of 3: the values file --"
  # diff exits 1 for a difference, which is the case here; 2 is trouble.
  diff -u "$TFVARS_PATH" "$VALUES_TMP" || [[ $? == 1 ]] \
    || cr_die "the values-file change could not be shown, so it is not confirmed. Nothing has changed."
  echo ""
  echo "This sets the $DOMAIN DMARC policy to p=$POLICY. The apply that publishes"
  echo "it follows, with its own plan."
  echo ""
  if ! confirm_from_tty "Type 'APPLY' to write this change to the values file: " "APPLY"; then
    SETTLED=1
    cr_error "Aborted: nothing changed."
    exit 1
  fi
  # Mode 600, like the file it copies: the values file carries operator CIDRs.
  VALUES_BACKUP="$(mktemp "${TMPDIR:-/tmp}/footbag-dmarc-backup.XXXXXX")"
  chmod 600 "$VALUES_BACKUP"
  cat "$TFVARS_PATH" > "$VALUES_BACKUP"
  tfvars_replace "$TFVARS_PATH" < "$VALUES_TMP"
  echo "  Values file written."
fi

echo ""
echo "-- Step 2 of 3: apply the record change --"
APPLY_STARTED=1
apply_rc=0
# Run directly, never through a pipe: the apply asks for its typed APPLY on this
# terminal, and hands its own errors and warnings to this run's report.
bash "$APPLY_CMD" --target "$TARGET" --dns-records-only || apply_rc=$?

echo ""
echo "-- Step 3 of 3: read the $RECORD record back from Route 53 --"
AFTER=""
if ! AFTER="$(read_live_record)"; then
  SETTLED=1
  cr_error "could not read the $RECORD record back from Route 53 (the CLI's own words are above)."
  cr_unproved "that Route 53 serves p=$POLICY; re-run the same command to read it again"
  exit 1
fi
echo "  served now:    $AFTER"

if [[ "$(served_policy "$AFTER")" == "$POLICY" ]]; then
  SETTLED=1
  if (( apply_rc != 0 )); then
    cr_warn "the apply ended with exit $apply_rc, but Route 53 serves p=$POLICY; read the apply's report above."
  fi
  echo "PASS: Route 53 serves the $RECORD record with p=$POLICY."
  cr_proved "Route 53 serves the $RECORD record with p=$POLICY"
  cr_finish
fi

# The policy is not served. When this run wrote the values file and Route 53
# still answers exactly what it did before, the apply changed nothing, so the
# write is undone and the two agree again.
SETTLED=1
if (( WRITE_FILE )) && [[ "$AFTER" == "$LIVE" ]]; then
  restore_values
else
  echo "The values file keeps the policy. Re-run the same command to apply it." >&2
fi
if (( apply_rc != 0 )); then
  cr_error "the apply did not complete (exit $apply_rc), and Route 53 does not serve p=$POLICY."
else
  cr_error "FAIL: the apply completed but Route 53 does not serve p=$POLICY."
fi
exit 1
