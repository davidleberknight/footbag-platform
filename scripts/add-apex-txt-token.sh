#!/usr/bin/env bash
# add-apex-txt-token.sh -- publish providers' domain-verification tokens in the
# footbag.org apex TXT set, through Terraform, and prove Route 53 holds them.
#
# Search Console and Postmaster Tools each prove ownership of footbag.org with a
# string in the apex TXT record set. In the production tree one record owns that
# whole set: the SPF string plus every string in apex_txt_records in the values
# file. A token typed into the Route 53 console is destroyed by the next apply of
# that record, and a token typed into the values file by hand skips the check
# that the file still lists every string the zone serves, so the apply that
# publishes it can silently drop another provider's token. This script is the
# whole operation.
#
# What it does, in order:
#   1. Reads the hosted zone id from Terraform's outputs, the apex TXT set
#      from Route 53 itself, and the names and types the zone serves.
#   2. Compares the strings Route 53 serves, other than SPF, with
#      apex_txt_records in the values file.
#   3. Plans production read-only, with no state lock, and stops before writing
#      or asking anything when the tree holds a change that is not a Route 53
#      record created or updated in place: the apply below would refuse it.
#   4. Shows the values-file change and writes it through the symlink, keeping
#      a copy of what it replaced. Every token given goes in this one write. It
#      asks nothing here: the run's one typed APPLY is the apply's, below.
#   5. Applies through scripts/terraform-apply.sh --dns-records-only, which
#      refuses any change that is not a Route 53 record created or updated in
#      place, shows Terraform's plan, and asks for the typed APPLY. One apply
#      publishes every token. When the apply is declined, refused or fails and
#      Route 53 still serves exactly what it did before, the values file is put
#      back as it was; when Route 53 has changed, or cannot be read, the file
#      keeps the tokens and the closing report says so.
#   6. Reads the apex TXT set back from Route 53 and passes only when every
#      token is in it.
#   7. Runs scripts/verify-zone-mirror.sh against the named capture of the
#      legacy zone and the zone's first name server, with each apex string the
#      values file lists excused as an addition, and each name the zone served
#      before the run (listed from Route 53 in step 1, before anything is
#      written) excused as served beyond the capture, and folds its verdict into
#      the closing report: the whole zone must still answer what the capture
#      holds, and the run must have added no name. Since the move the zone
#      legitimately serves names the legacy zone never had, so the names it
#      already served are reported, not judged.
#
# What it refuses to do:
#   - Run against anything but production, the only tree that holds the zone.
#   - Write anything when the values file and Route 53 disagree about the apex
#     strings: the apply would publish the file's list and drop whatever the
#     zone serves beyond it.
#   - Write or ask anything while production has unapplied changes besides DNS
#     records; bash scripts/terraform-apply-all.sh --target production clears
#     them, reading each plan.
#   - Publish a token that is empty, longer than one TXT string (255
#     characters), carries a quote or a backslash, or is an SPF string; or a
#     Search Console token without Google's google-site-verification= prefix.
#     Each token is checked on its own, and one refused token stops the run
#     before anything is read.
#   - Take the same provider twice in one run, or a --provider without its
#     --token.
#   - Remove or replace a token. Changing which providers are verified is a
#     decision for a person reading their own plan.
#   - Run before footbag.org is delegated to the Route 53 zone. Until then the
#     zone must answer exactly what the legacy zone does, and the mirror check
#     that releases the nameserver change reads an extra apex string as a
#     difference; the provider's own Verify cannot succeed before it either.
#   - Pick a capture for you. Which capture the mirror check compares against
#     must not be inherited from ambient state.
#   - Touch the registrar or the delegation.
#
# A re-run with every token already published changes nothing, says so, and
# runs the mirror check again. A re-run after a stop between the values-file
# write and the apply finds the file holding the tokens beyond what Route 53
# serves, and applies them.
#
# Usage:
#   bash scripts/add-apex-txt-token.sh --target production \
#        --capture <legacy zone capture> \
#        --provider search-console --token "google-site-verification=<value>" \
#        --provider postmaster --token "<the TXT value Postmaster Tools shows>"
#   bash scripts/add-apex-txt-token.sh --target production \
#        --capture <legacy zone capture> \
#        --provider postmaster --token "<the TXT value Postmaster Tools shows>"
#   bash scripts/add-apex-txt-token.sh --target production \
#        --provider search-console --status
#
#   --target    production. Required, with no default.
#   --provider  search-console or postmaster: whose token this is. Required,
#               and repeatable: each --provider is paired with the --token that
#               follows it, in order, and all of them are written and applied
#               together.
#   --token     the whole TXT string the provider shows. One per --provider. A
#               verification token is public, so it may be given on the command
#               line.
#   --capture   the RFC-format capture of the legacy zone the mirror check
#               compares against, in the private checkout's zone-capture
#               evidence. Required when adding tokens.
#   --status    with one --provider search-console and no --token: read only.
#               Passes when Route 53 serves a google-site-verification string
#               at the apex and the values file lists exactly what the zone
#               serves, which keeps Search Console's verification standing.
#
# Exits 0 when Route 53 serves every token in the apex TXT set and the mirror
# check passes. 2 when an argument is refused; 1 when a precondition is
# refused, a confirmation is declined, the apply does not complete, the
# read-back does not find a token, or the mirror check fails.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# ADD_APEX_TXT_AWS_BIN replaces the AWS CLI for the Route 53 reads,
# ADD_APEX_TXT_DIG_BIN replaces dig for the delegation check,
# ADD_APEX_TXT_TFVARS replaces the values file, ADD_APEX_TXT_APPLY_CMD
# replaces scripts/terraform-apply.sh, and ADD_APEX_TXT_VERIFY_CMD replaces
# scripts/verify-zone-mirror.sh. TF_OUTPUT_BIN replaces terraform for the
# output reads and the read-only plan.

set -euo pipefail

TARGET=""
PROVIDERS=()
TOKENS=()
CAPTURE=""
STATUS=0

# A capture named relative to where the operator stood still names that file
# once the run moves to the repository root.
CALLER_DIR="$(pwd)"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/tfvars-list.sh
source "${REPO_ROOT}/scripts/lib/tfvars-list.sh"

DOMAIN="footbag.org"
LIST_NAME="apex_txt_records"
# One character-string in a TXT record holds at most 255 octets, and the values
# file carries each token as one string.
MAX_TOKEN_LENGTH=255

# The public resolver the delegation is judged by: it answers as the world does.
RESOLVER="8.8.8.8"

AWS_BIN="${ADD_APEX_TXT_AWS_BIN:-aws}"
DIG_BIN="${ADD_APEX_TXT_DIG_BIN:-dig}"
APPLY_CMD="${ADD_APEX_TXT_APPLY_CMD:-$REPO_ROOT/scripts/terraform-apply.sh}"
VERIFY_CMD="${ADD_APEX_TXT_VERIFY_CMD:-$REPO_ROOT/scripts/verify-zone-mirror.sh}"
for seam in ADD_APEX_TXT_AWS_BIN ADD_APEX_TXT_DIG_BIN ADD_APEX_TXT_TFVARS ADD_APEX_TXT_APPLY_CMD \
            ADD_APEX_TXT_VERIFY_CMD TF_OUTPUT_BIN; do
  if [[ -n "${!seam:-}" ]]; then
    echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
  fi
done

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)   TARGET="${2:-}";      shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --provider) PROVIDERS+=("${2:-}"); shift 2 || { cr_error "--provider requires an argument"; exit 2; } ;;
    --token)    TOKENS+=("${2:-}");    shift 2 || { cr_error "--token requires an argument"; exit 2; } ;;
    --capture)  CAPTURE="${2:-}";     shift 2 || { cr_error "--capture requires a path"; exit 2; } ;;
    --status)   STATUS=1; shift ;;
    --help|-h)  usage 0 ;;
    *) cr_error "unknown argument '$1'"; exit 2 ;;
  esac
done

# Production only, and still named: the zone exists in one environment, and
# saying which one is the operator's act, not a default.
require_target "$TARGET" production || exit 2

if (( ${#PROVIDERS[@]} == 0 )); then
  cr_error "--provider is required: search-console or postmaster."
  exit 2
fi
for PROVIDER in "${PROVIDERS[@]}"; do
  case "$PROVIDER" in
    search-console|postmaster) ;;
    "") cr_error "--provider is required: search-console or postmaster."; exit 2 ;;
    *)  cr_error "--provider must be search-console or postmaster (got '$PROVIDER')."; exit 2 ;;
  esac
done
# Each provider verifies with one token, so a provider named twice is a typing
# slip, and which of its two tokens was meant is not this run's guess.
if [[ "$(printf '%s\n' "${PROVIDERS[@]}" | LC_ALL=C sort | uniq -d)" != "" ]]; then
  cr_error "--provider $(printf '%s\n' "${PROVIDERS[@]}" | LC_ALL=C sort | uniq -d | head -n 1) is given twice; each provider has one token."
  exit 2
fi

if (( STATUS )); then
  # The values file keeps no provider beside a token, so only Search Console's,
  # which carries Google's fixed prefix, can be told apart in the zone.
  (( ${#TOKENS[@]} == 0 )) || { cr_error "--status reads what the zone serves; it takes no --token."; exit 2; }
  [[ "${PROVIDERS[*]}" == search-console ]] || { cr_error "--status reads the Search Console token only: no other provider's token can be told apart in the zone."; exit 2; }
  [[ -z "$CAPTURE" ]] || { cr_error "--status reads the apex TXT set only; it takes no --capture."; exit 2; }
elif (( ${#TOKENS[@]} == 0 )); then
  cr_error "--token is required: the whole TXT string the provider shows."
  exit 2
elif (( ${#TOKENS[@]} != ${#PROVIDERS[@]} )); then
  cr_error "give one --token for each --provider, in the same order (got ${#PROVIDERS[@]} provider(s) and ${#TOKENS[@]} token(s))."
  exit 2
fi
if (( ! STATUS )); then
for i in "${!TOKENS[@]}"; do
  PROVIDER="${PROVIDERS[$i]}"
  TOKEN="${TOKENS[$i]}"
  if (( ${#TOKEN} > MAX_TOKEN_LENGTH )); then
    cr_error "--token is ${#TOKEN} characters; one TXT string holds at most $MAX_TOKEN_LENGTH."
    exit 2
  fi
  if ! writable_strings "$TOKEN"; then
    cr_error "--token carries a quote or a backslash, which no provider token does."
    exit 2
  fi
  if [[ "$TOKEN" =~ [[:cntrl:]] ]]; then
    cr_error "--token carries a control character, which no provider token does."
    exit 2
  fi
  if [[ -z "$TOKEN" || "$TOKEN" =~ ^[[:space:]] || "$TOKEN" =~ [[:space:]]$ ]]; then
    cr_error "--token is empty, or starts or ends with a space; copy the provider's string exactly."
    exit 2
  fi
  # The SPF string is built by the record itself; a second one in the list would
  # give the domain two SPF policies, which receivers treat as no policy at all.
  if [[ "${TOKEN,,}" == v=spf1* ]]; then
    cr_error "--token is an SPF string; the apex SPF is owned by the record, not by this list."
    exit 2
  fi
  # Google's token is a fixed prefix and a base64url value. Anything else would be
  # published as a string Google never matches, and the domain would never verify.
  if [[ "$PROVIDER" == "search-console" \
        && ! "$TOKEN" =~ ^google-site-verification=[A-Za-z0-9_-]{20,100}$ ]]; then
    cr_error "--token must be the whole string Search Console gives, google-site-verification=<value> (got '$TOKEN')."
    exit 2
  fi
done
if [[ -z "$CAPTURE" ]]; then
  cr_error "--capture is required: the capture of the legacy zone the mirror check compares the zone against."
  exit 2
fi
[[ "$CAPTURE" == /* ]] || CAPTURE="${CALLER_DIR}/${CAPTURE}"
if [[ ! -f "$CAPTURE" || ! -r "$CAPTURE" ]]; then
  cr_die "the capture is not a readable file: $CAPTURE. Nothing has changed."
fi
fi

# Every read below parses JSON. Without a parser they would read as empty, and an
# empty answer must never pass for a clean one.
if ! command -v jq >/dev/null 2>&1; then
  cr_die "jq is required to read the Route 53 answer. Nothing has changed."
fi

TF_DIR="terraform/$TARGET"

# ── The values file ─────────────────────────────────────────────────────────
TFVARS_LINK="${ADD_APEX_TXT_TFVARS:-$TF_DIR/terraform.tfvars}"
# The shared resolver creates a missing file, which suits a script adding its
# first key. Here a missing file means the private checkout is not linked, and
# an empty list written into a new file would drop every string the zone serves.
if [[ ! -e "$TFVARS_LINK" ]]; then
  cr_die "$TFVARS_LINK does not exist; link the private checkout (scripts/setup_private_repo.sh) first. Nothing has changed."
fi
TFVARS_PATH="$(resolve_tfvars_target "$TFVARS_LINK" "$REPO_ROOT")" \
  || cr_die "there is no production values file this run can change (the reason is printed above). Nothing has changed."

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

# ── The delegation ──────────────────────────────────────────────────────────
# One name server per line, lower case, without the trailing dot, sorted.
ns_set() { printf '%s\n' "$1" | sed '/^$/d' | tr '[:upper:]' '[:lower:]' | sed -E 's/\.$//' | LC_ALL=C sort -u; }

if ! tf_output_read "$TF_DIR" route53_name_servers --json; then
  tf_output_explain "$TF_DIR" route53_name_servers
  cr_die "could not read route53_name_servers from $TF_DIR. Nothing has changed."
fi
# jq's own complaint, if the output is not JSON, is shown on stderr; the empty
# set it leaves is then refused below.
ZONE_NS="$(ns_set "$(jq -r 'if type == "array" then .[] else empty end' <<< "$TF_OUTPUT_VALUE")")"
[[ -n "$ZONE_NS" ]] || cr_die "Terraform reports no name servers for the $DOMAIN zone. Nothing has changed."
# The server the mirror check asks, as Terraform lists it first.
FIRST_NS="$(jq -r 'if type == "array" then (.[0] // "") else "" end' <<< "$TF_OUTPUT_VALUE")"

# The world is delegated to the zone when a public resolver hands out exactly
# the zone's own name servers. A failed query is never read as delegated.
delegated_ns=""
delegated_ns="$("$DIG_BIN" +short +tries=3 +time=3 "@${RESOLVER}" "$DOMAIN" NS)" \
  || cr_die "could not ask $RESOLVER who serves $DOMAIN (dig's own words are above). Nothing has changed."
if [[ "$(ns_set "$delegated_ns")" != "$ZONE_NS" ]]; then
  echo "  $RESOLVER names: $(ns_set "$delegated_ns" | paste -sd ' ' -)" >&2
  echo "  the zone's own:  $(paste -sd ' ' - <<< "$ZONE_NS")" >&2
  echo "" >&2
  echo "       Until the nameserver move the zone must answer exactly what the legacy" >&2
  echo "       zone does, and an extra apex string fails the mirror check that releases" >&2
  echo "       the move. Run this once the delegation has converged and that check passed." >&2
  cr_die "REFUSING: $DOMAIN is not yet delegated to the Route 53 zone. Nothing has changed."
fi
echo "  $DOMAIN is delegated to the Route 53 zone ($RESOLVER agrees)."

# read_live_strings: the apex TXT strings Route 53 holds, one per line, each
# string's 255-octet chunks joined. The listing starts at the apex TXT set and
# answers the next set in the zone when there is none, so the name and type are
# matched rather than trusted. Fails, with the CLI's own words on stderr, when
# Route 53 cannot be read.
read_live_strings() {
  local answer
  answer="$("$AWS_BIN" route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
    --start-record-name "$DOMAIN" --start-record-type TXT --max-items 1 --output json)" \
    || return 1
  printf '%s' "$answer" \
    | jq -r --arg name "${DOMAIN}." \
        '.ResourceRecordSets[] | select(.Name == $name and .Type == "TXT") | .ResourceRecords[].Value' \
    | sed 's/" "//g; s/^"//; s/"$//'
}

# The strings other than SPF: the ones apex_txt_records must list.
non_spf() { { grep -viE '^v=spf1( |$)' <<< "$1" || [[ $? == 1 ]]; } | sed '/^$/d'; }

LIVE="" LIVE_OTHER="" FILE_LIST=""
LIVE="$(read_live_strings)" \
  || cr_die "could not read the apex TXT set from Route 53 (the CLI's own words are above). Nothing has changed."
if [[ -z "$LIVE" ]]; then
  cr_die "Route 53 holds no TXT set at $DOMAIN in zone $ZONE_ID, so the record that owns it is not applied. Nothing has changed."
fi
LIVE_OTHER="$(non_spf "$LIVE")"
FILE_LIST="$(top_strings "$LIST_NAME" < "$TFVARS_PATH")"

echo "== add apex TXT token: ${PROVIDERS[*]} on $TARGET =="
echo "  hosted zone:  $ZONE_ID"
echo "  values file:  $TFVARS_PATH"
for i in "${!TOKENS[@]}"; do
  echo "  token:        ${TOKENS[$i]}  (${PROVIDERS[$i]})"
done
echo ""

FILE_SET="$(as_set "$FILE_LIST")"
LIVE_SET="$(as_set "$LIVE_OTHER")"

# --status: Search Console keeps the domain verified while the zone serves its
# token, so the read is that Route 53 serves a google-site-verification string
# and the values file lists exactly what the zone serves, so the next apply
# keeps it. Nothing is written.
if (( STATUS )); then
  ok=1
  # Workspace's token carries the same prefix, so this proves a Google
  # site-verification string is served, not whose it is; the values file is
  # what records that each one is kept.
  if grep -qE '^google-site-verification=[A-Za-z0-9_-]{20,100}$' <<< "$LIVE_SET"; then
    echo "  PASS  Route 53 serves a Google site-verification token at $DOMAIN"
  else
    echo "  FAIL  Route 53 serves no Google site-verification token at $DOMAIN"
    cr_error "Route 53 serves no google-site-verification string in the $DOMAIN apex TXT set"
    ok=0
  fi
  if [[ "$FILE_SET" == "$LIVE_SET" ]]; then
    echo "  PASS  the values file lists exactly what the zone serves"
  else
    echo "  FAIL  the values file and the zone disagree about the apex strings"
    cr_error "$LIST_NAME in the values file and the $DOMAIN apex TXT set disagree, so the next apply would change what the zone serves"
    ok=0
  fi
  if (( ok )); then
    cr_proved "Route 53 serves the Search Console token at $DOMAIN, and the values file keeps it"
  else
    cr_unproved "the Search Console token at $DOMAIN"
  fi
  cr_finish
fi

# The names the zone serves before this run changes anything. Since the move
# the zone legitimately serves names the legacy zone never had (the preview,
# archive and origin names and their certificate validation records), and a
# capture of the legacy zone can never carry them. This run changes only the
# apex text set, so what it must prove is that it added no name and broke no
# captured one: the mirror check excuses exactly these and fails on any other.
BASELINE_SERVED=""
BASELINE_SERVED="$("$AWS_BIN" route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
  --query 'ResourceRecordSets[].[Name,Type]' --output text)" \
  || cr_die "could not list the record sets of $ZONE_ID (the CLI's own words are above). Nothing has changed."
[[ -n "$BASELINE_SERVED" ]] \
  || cr_die "Route 53 lists no record sets in $ZONE_ID, so there is no zone to add a token to. Nothing has changed."

# mirror_check: the whole zone still answers what the legacy capture holds,
# with each apex string the values file now lists excused as an addition, so a
# token added here is not read as a difference while any other one still is,
# and each name the zone served before this run excused as served beyond the
# capture, so only a name this run added fails that direction.
# It reads and never writes. Its findings reach this run's report by name.
mirror_check() {
  local allow=() s name rtype rc=0
  while IFS= read -r s; do
    [[ -n "$s" ]] && allow+=(--allow-apex-txt "$s")
  done < <(top_strings "$LIST_NAME" < "$TFVARS_PATH")
  while read -r name rtype; do
    [[ -n "$name" && -n "$rtype" ]] && allow+=(--allow-served "$name $rtype")
  done <<< "$BASELINE_SERVED"
  echo ""
  echo "-- The mirror check: every name against the capture --"
  cr_run "verify-zone-mirror" -- bash "$VERIFY_CMD" --capture "$CAPTURE" \
    --nameserver "$FIRST_NS" --zone-id "$ZONE_ID" "${allow[@]+"${allow[@]}"}" || rc=$?
  if (( rc == 0 )); then
    cr_proved "the zone answers what the capture $CAPTURE holds, the listed apex strings excused, and this run added no name"
    cr_unproved "the names the zone served beyond the capture before this run: excused here, not judged"
  else
    cr_unproved "that the zone answers what the capture holds (the mirror check failed; its findings are listed above)"
  fi
}

# The tokens this run publishes, and the set the zone and the file must reach.
TOKEN_LIST="$(printf '%s\n' "${TOKENS[@]}")"
WANT_SET="$(as_set "$(printf '%s\n%s\n' "$LIVE_OTHER" "$TOKEN_LIST")")"

if [[ "$LIVE_SET" == "$WANT_SET" && "$FILE_SET" == "$WANT_SET" ]]; then
  echo "Route 53 already serves every token given and the values file lists each; nothing to do."
  cr_proved "Route 53 serves the tokens in the $DOMAIN apex TXT set"
  cr_unproved "that ${PROVIDERS[*]} verified them (each provider's own check reads public DNS)"
  mirror_check
  cr_finish
fi

# The values file may hold exactly what Route 53 serves, or that plus some of
# this run's own tokens, left by a stop between the write and the apply.
# Anything else in either direction is drift: the apply would publish the
# file's list and drop what the zone serves beyond it.
in_first_only() { LC_ALL=C comm -23 <(as_set "$1") <(as_set "$2"); }
if [[ -n "$(in_first_only "$LIVE_SET" "$FILE_SET")" \
      || -n "$(in_first_only "$FILE_SET" "$WANT_SET")" ]]; then
  echo "Strings Route 53 serves, other than SPF:" >&2
  printf '%s\n' "$LIVE_SET" | sed 's/^/    /' >&2
  echo "Strings $LIST_NAME lists in the values file:" >&2
  printf '%s\n' "$FILE_SET" | sed '/^$/d; s/^/    /' >&2
  echo "" >&2
  echo "       An apply now would publish the values file's list and drop what the" >&2
  echo "       zone serves beyond it. Bring $LIST_NAME in line with the zone first." >&2
  cr_die "REFUSING: the values file and Route 53 disagree about the apex TXT strings. Nothing has changed."
fi
# The tokens the values file still lacks: the ones this run writes.
MISSING="$(in_first_only "$TOKEN_LIST" "$FILE_SET")"

# ── What else production holds ──────────────────────────────────────────────
# The apply below takes record changes only and refuses anything else, but only
# after this run has written the values file and asked twice. Asked here first,
# read-only, before anything is written or asked.
# shellcheck source=lib/records-plan.sh
source "${REPO_ROOT}/scripts/lib/records-plan.sh"
cr_cleanup records_plan_cleanup
echo "-- Before anything is written: what production would apply --"
if ! records_plan_read "$TF_OUTPUT_BIN" "$TF_DIR"; then
  cr_die "could not plan $TF_DIR to see what is pending (terraform's own words are above). Nothing has changed."
fi
if [[ -n "$RECORDS_PLAN_OTHER" ]]; then
  echo "Pending in $TF_DIR besides DNS records:" >&2
  printf '%s\n' "$RECORDS_PLAN_OTHER" >&2
  cr_die "production has unapplied changes besides DNS records; run bash scripts/terraform-apply-all.sh --target production first. Nothing has changed."
fi
if [[ -n "$RECORDS_PLAN_RECORD_OTHER" ]]; then
  echo "DNS records production would replace or remove:" >&2
  printf '%s\n' "$RECORDS_PLAN_RECORD_OTHER" >&2
  cr_die "production's plan replaces or removes a DNS record, which this run does not carry; read and apply it with bash scripts/terraform-apply-all.sh --target production first. Nothing has changed."
fi
echo "  Nothing but DNS record edits is pending."
echo ""

VALUES_TMP=""
VALUES_BACKUP=""
APPLY_STARTED=0
SETTLED=0
WRITE_FILE=0
[[ -n "$MISSING" ]] && WRITE_FILE=1

# A values file left holding a token after a stop before the apply would be
# published by the next routine apply, unchecked. So this run's own write is
# undone, and only this run's; from the apply on, what Route 53 holds decides:
# the write is undone only while Route 53 still serves exactly what it did
# before, since a token Route 53 already holds is recorded outside this run.
restore_values() {
  if [[ -n "$VALUES_BACKUP" && -f "$VALUES_BACKUP" ]]; then
    tfvars_replace "$TFVARS_PATH" < "$VALUES_BACKUP"
    echo "The values file is restored to what it held before this run." >&2
    RESTORED=1
  fi
}
RESTORED=0
on_unfinished_exit() {
  local status now=""
  status="$(cr_exit_status)"
  (( status != 0 && ! SETTLED )) || return 0
  if (( ! APPLY_STARTED )); then
    restore_values
  elif now="$(read_live_strings)" && [[ "$(as_set "$(non_spf "$now")")" == "$LIVE_SET" ]]; then
    restore_values
    cr_error "stopped during the apply; Route 53 serves what it did before, so the values file was restored and no token was published."
  else
    cr_error "stopped during the apply, and Route 53 has changed or could not be read, so the values file keeps the tokens. Re-run the same command: it applies what is left and reads the result back."
  fi
}
cleanup_files() {
  rm -f "${VALUES_TMP:-}" "${VALUES_BACKUP:-}"
}
cr_cleanup cleanup_files
cr_cleanup on_unfinished_exit

# The apply asks for the one APPLY at the terminal, so a run with none is
# refused here, before the values file is written, not by the apply after it.
if ! { true >/dev/tty; } 2>/dev/null; then
  cr_die "no terminal, and the apply asks for its APPLY at one. Nothing has changed."
fi

if (( WRITE_FILE )); then
  VALUES_TMP="$(mktemp "${TMPDIR:-/tmp}/footbag-apex-token-tfvars.XXXXXX")"
  chmod 600 "$VALUES_TMP"
  set_assignment "$LIST_NAME" \
    "$(printf '%s\n%s\n' "$FILE_LIST" "$MISSING" | render_list)" \
    < "$TFVARS_PATH" > "$VALUES_TMP"

  echo "-- Step 1 of 3: the values file --"
  # diff exits 1 for a difference, which is the case here; 2 is trouble.
  diff -u "$TFVARS_PATH" "$VALUES_TMP" || [[ $? == 1 ]] \
    || cr_die "the values-file change could not be shown, so it is not confirmed. Nothing has changed."
  echo ""
  echo "This adds the ${PROVIDERS[*]} token(s) to $LIST_NAME, keeping every string"
  echo "Route 53 already serves. The one APPLY comes after Terraform's plan, below;"
  echo "if the apply does not go ahead, the values file is put back as it was."
  echo ""
  # Mode 600, like the file it copies: the values file carries operator CIDRs.
  VALUES_BACKUP="$(mktemp "${TMPDIR:-/tmp}/footbag-apex-token-backup.XXXXXX")"
  chmod 600 "$VALUES_BACKUP"
  cat "$TFVARS_PATH" > "$VALUES_BACKUP"
  tfvars_replace "$TFVARS_PATH" < "$VALUES_TMP"
  echo "  Values file written."
else
  # A stop between the values-file write and the apply: finish the work.
  echo "The values file already lists every token beyond what Route 53 serves; applying it."
fi

echo ""
echo "-- Step 2 of 3: apply the record change --"
APPLY_STARTED=1
apply_rc=0
# Run directly, never through a pipe: the apply asks for its typed APPLY on this
# terminal, and hands its own errors and warnings to this run's report.
bash "$APPLY_CMD" --target "$TARGET" --dns-records-only || apply_rc=$?

echo ""
echo "-- Step 3 of 3: read the apex TXT set back from Route 53 --"
AFTER=""
if ! AFTER="$(read_live_strings)"; then
  SETTLED=1
  cr_error "could not read the apex TXT set back from Route 53 (the CLI's own words are above)."
  cr_unproved "that Route 53 serves the tokens; re-run the same command to read them again"
  exit 1
fi

served_all=1
for i in "${!TOKENS[@]}"; do
  if grep -qxF -- "${TOKENS[$i]}" <<< "$AFTER"; then
    echo "PASS: Route 53 serves the ${PROVIDERS[$i]} token in the $DOMAIN apex TXT set."
  else
    echo "FAIL: Route 53 does not serve the ${PROVIDERS[$i]} token in the $DOMAIN apex TXT set."
    served_all=0
  fi
done

if (( served_all )); then
  SETTLED=1
  if (( apply_rc != 0 )); then
    cr_warn "the apply ended with exit $apply_rc, but Route 53 serves the tokens; read the apply's report above."
  fi
  cr_proved "Route 53 serves the tokens in the $DOMAIN apex TXT set"
  cr_unproved "that ${PROVIDERS[*]} verified them (each provider's own check reads public DNS)"
  mirror_check
  cr_finish
fi

# A token is not served. When this run wrote the values file and Route 53
# still answers exactly what it did before, the apply changed nothing, so the
# write is undone and the two agree again.
SETTLED=1
if (( WRITE_FILE )) && [[ "$(as_set "$(non_spf "$AFTER")")" == "$LIVE_SET" ]]; then
  restore_values
else
  echo "The values file keeps the tokens. Re-run the same command to apply them." >&2
fi
if (( apply_rc != 0 && RESTORED )); then
  cr_error "the apply was declined, refused or failed (exit $apply_rc); Route 53 serves what it did before, so the values file was restored and no token was published."
elif (( apply_rc != 0 )); then
  cr_error "the apply did not complete (exit $apply_rc), and Route 53 does not serve every token; the values file keeps them."
else
  cr_error "FAIL: the apply completed but Route 53 does not serve every token."
fi
exit 1
