#!/usr/bin/env bash
# verify-replication.sh
#
# Proves that cross-region replication is delivering objects to the disaster-
# recovery buckets, not merely that it is configured. Read-only: it writes
# nothing anywhere.
#
# The replication alarms say when replication reports failures, and the
# configuration says what should happen. Neither shows that a real object made it
# across. This takes the newest object in each replicated source old enough to
# have finished replicating, and requires the same key to exist in the bucket the
# replication rule names as its destination, with the source reporting the copy
# COMPLETED.
#
# It writes no marker object. A test object written into the source would be
# replicated into the snapshot DR bucket, whose Object Lock retention may make it
# impossible for anyone to remove, and a check that leaves litter in a locked
# bucket is a check nobody can run twice.
#
# What it checks, per environment:
#   production   the snapshot bucket's hourly/ and daily/ tiers in the locked
#                DR bucket, each copy's Object Lock retention read and required
#                at least 60 days ahead, its routine/ stream in the routine DR
#                bucket, the media bucket, the archive bucket, and the state of
#                the alarm that fires when hourly snapshot replication stops
#   staging      the snapshot bucket's routine/ stream in the routine DR bucket,
#                the media bucket and the archive bucket
#
# Each snapshot generation is judged against the rule whose filter names its
# prefix, and its copy must be in the bucket that generation belongs in, so a
# rule pointed at the wrong DR bucket fails rather than passing on whichever
# rule S3 happens to list first.
#
# On both, the delete markers in every database snapshot bucket (the primary
# bucket and each of its DR copies). A delete marker hides
# every version beneath it from an ordinary read, so a backup bucket could read
# empty while every alarm stays healthy. The buckets are versioned, so each
# lifecycle expiry writes a marker by design; a marker is explained only when its
# key falls under one of the bucket's own enabled expiry rules and it came no
# sooner than that rule's days after the snapshot time in the key's name. The
# rules are read from the bucket, not assumed.
#
# The archive bucket exists only while the archive stack is enabled. Where its
# Terraform output is null, which Terraform records by leaving it out of the
# state, the archive is reported as SKIP, by name, on its own line; a skip is
# never counted as a pass.
#
# What it refuses or fails on:
#   - a target it was not given; there is no default
#   - a Terraform output it could not read, or a state whose outputs it could
#     not read: an unreadable state could be hiding an archive that exists and
#     is not replicating
#   - a source bucket with no enabled replication rule
#   - no object old enough to have replicated, because a check with nothing to
#     look at proves nothing and must not report success
#   - a source object not reporting COMPLETED, or its key missing from the
#     destination bucket
#   - a snapshot bucket's versions or lifecycle rules it could not read, or any
#     delete marker its lifecycle rules do not explain
#
# With --inventory it also compares whole key sets, because the newest object
# says nothing about older ones: an object written before its bucket's rule
# existed carries no replication status and is never copied. For every enabled
# rule of every source above, under the rule's prefix, it lists every current
# object in the source and in the rule's destination and fails each settled
# source object whose key is missing from the destination or whose size
# differs. A key older than an expiry the destination's own lifecycle sets for
# it is skipped, since the copy has already been expired there. It also fails
# on a rule filtered by tag or size, which a key comparison cannot judge, on a
# rule with no settled, unexpired object to judge, and on any listing, replication configuration or lifecycle configuration it
# could not read; a destination with no lifecycle configuration expires
# nothing. Up to 20 keys are named per rule, with a count of the rest.
#
# The replication-stopped alarm must read OK. One that reads INSUFFICIENT_DATA
# has never evaluated, and since it treats missing data as breaching that state
# proves nothing either way; the run then ends not proved, never passed.
#
# Exit status:
#   0  every check passed
#   1  a failure or refusal above
#   2  a usage error
#   3  not proved: every other check passed, but the replication-stopped alarm
#      has not evaluated yet; rerun once it has
#
# Usage:
#   bash scripts/verify-replication.sh --target production
#   bash scripts/verify-replication.sh --target staging
#   bash scripts/verify-replication.sh --target <staging|production> --inventory
#
# Test seams (CI only; operators never set these), announced on stderr when set:
# VERIFY_REPLICATION_AWS_BIN and VERIFY_REPLICATION_TERRAFORM_BIN replace the
# two tools; VERIFY_REPLICATION_NOW fixes the clock the lag window is measured
# from.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

TARGET=""
INVENTORY=0
# Objects younger than this may still be in flight, so they are not judged.
LAG_MINUTES=15

die() { echo "verify-replication: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { echo "verify-replication: --target requires an argument" >&2; exit 2; } ;;
    --inventory) INVENTORY=1; shift ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "verify-replication: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

[[ "$TARGET" == "staging" || "$TARGET" == "production" ]] \
  || { echo "verify-replication: --target must be staging or production (got '${TARGET}')" >&2; exit 2; }

AWS_BIN="${VERIFY_REPLICATION_AWS_BIN:-aws}"
TF_BIN="${VERIFY_REPLICATION_TERRAFORM_BIN:-terraform}"
for seam in VERIFY_REPLICATION_AWS_BIN VERIFY_REPLICATION_TERRAFORM_BIN VERIFY_REPLICATION_NOW; do
  [[ -n "${!seam:-}" ]] && echo "verify-replication: TEST SEAM ${seam} is set; this run proves nothing about the estate." >&2
done

if [[ -z "${VERIFY_REPLICATION_AWS_BIN:-}" ]]; then
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  aws_profile_ensure || exit 1
fi

# Each tool call's stderr lands here, so a read that fails is reported with the
# tool's own last line. Without it an AccessDenied or a throttle reads as the
# condition being checked (no rule, no object, no copy), which sends an
# operator after the wrong cause.
AWS_ERR="$(mktemp)"
INV_DIR=""
trap 'rm -f "$AWS_ERR"; [[ -z "$INV_DIR" ]] || rm -rf "$INV_DIR"' EXIT
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
aws_reason() { tail -n 1 "$AWS_ERR" 2>/dev/null || true; }

tf_output() {
  "$TF_BIN" -chdir="terraform/${TARGET}" output -raw "$1" </dev/null 2>"$AWS_ERR"
}

# Source bucket, prefix, whether the copy must carry an Object Lock, and the
# bucket the copy must land in (empty: whichever the rule names). The snapshot
# bucket replicates each generation through its own rule, so each is checked: a
# daily rule that stopped would leave the longest-lived points with no
# recovery-region copy while hourly/ still passed, and a routine rule that
# stopped would leave a regional loss an hour behind instead of five minutes.
# The hourly and daily destination holds the Object Lock that keeps a database
# copy from being deleted early, so the newest copy's retention is read as well;
# a lock that is configured but not applied protects nothing. The routine copy
# goes to its own unlocked bucket, which keeps two days.
declare -a CHECKS=()
MEDIA_BUCKET="$(tf_output media_bucket_name)" || die "could not read terraform/${TARGET} output media_bucket_name: $(aws_reason)"
CHECKS+=("${MEDIA_BUCKET}|||")
SNAP_BUCKET="$(tf_output snapshots_bucket_name)" || die "could not read terraform/${TARGET} output snapshots_bucket_name: $(aws_reason)"
ROUTINE_DR_BUCKET="$(tf_output routine_dr_bucket_name)" || die "could not read terraform/${TARGET} output routine_dr_bucket_name: $(aws_reason)"
declare -a MARKER_BUCKETS=("$SNAP_BUCKET")
if [[ "$TARGET" == "production" ]]; then
  SNAP_DR_BUCKET="$(tf_output dr_bucket_name)" || die "could not read terraform/${TARGET} output dr_bucket_name: $(aws_reason)"
  CHECKS+=("${SNAP_BUCKET}|hourly/|locked|${SNAP_DR_BUCKET}" "${SNAP_BUCKET}|daily/|locked|${SNAP_DR_BUCKET}")
  MARKER_BUCKETS+=("$SNAP_DR_BUCKET")
fi
CHECKS+=("${SNAP_BUCKET}|routine/||${ROUTINE_DR_BUCKET}")
MARKER_BUCKETS+=("$ROUTINE_DR_BUCKET")
# The newest database copy must stay locked at least this many days ahead. The
# bucket's default retention is 90 days, so a fresh copy reads about 90; below
# 60 means the lock was shortened or the newest copy is far older than it
# should be.
MIN_LOCK_DAYS=60

# Read every output as JSON, then pick the archive's. Terraform keeps no null
# output in its state, so while the archive stack is off the name is absent and
# asking for it alone fails exactly as an unreadable state does. Reading the
# whole set tells the two apart: a failed read refuses, an absent name is the
# stack off. JSON also keeps an empty string distinct from absent.
skipped=""
all_outputs="$("$TF_BIN" -chdir="terraform/${TARGET}" output -json </dev/null 2>"$AWS_ERR")" \
  || die "could not read terraform/${TARGET} outputs: $(aws_reason)"
archive_json="$(jq -c 'if type == "object" then (.archive_bucket_name.value // null) else error("not an object") end' \
  <<<"$all_outputs" 2>/dev/null)" \
  || die "terraform/${TARGET} outputs are not a JSON object of outputs"
if [[ "$archive_json" == "null" ]]; then
  skipped="archive"
elif [[ "$archive_json" =~ ^\"([a-z0-9][a-z0-9.-]*)\"$ ]]; then
  CHECKS+=("${BASH_REMATCH[1]}|||")
else
  die "terraform/${TARGET} output archive_bucket_name is neither null nor a bucket name: ${archive_json}"
fi

now="${VERIFY_REPLICATION_NOW:-$(date -u +%Y-%m-%dT%H:%M:%S)}"
cutoff="$(date -u -d "${now} UTC - ${LAG_MINUTES} minutes" +%Y-%m-%dT%H:%M:%S)"

failures=0
fail() { echo "  FAIL: $*" >&2; failures=$((failures + 1)); }
# What a run could not judge yet, which ends it not proved rather than passed.
unproved=""

if [[ -n "$skipped" ]]; then
  echo "== SKIP: archive bucket not checked: terraform/${TARGET} output archive_bucket_name is null, so the archive stack is off here"
fi

lock_floor="$(date -u -d "${now} UTC + ${MIN_LOCK_DAYS} days" +%Y-%m-%dT%H:%M:%S)"

for check in "${CHECKS[@]}"; do
  IFS='|' read -r src prefix lock want_dest <<<"$check"
  echo "== s3://${src}/${prefix}"

  # A bucket replicating through one rule per prefix is asked for the rule whose
  # filter names this prefix; a whole-bucket source has its one rule.
  rule_query="ReplicationConfiguration.Rules[?Status=='Enabled']"
  [[ -n "$prefix" ]] && rule_query="ReplicationConfiguration.Rules[?Status=='Enabled' && Filter.Prefix=='${prefix}']"
  if ! dest_arn="$("$AWS_BIN" s3api get-bucket-replication --bucket "$src" \
      --query "${rule_query} | [0].Destination.Bucket" \
      --output text </dev/null 2>"$AWS_ERR")"; then
    fail "the replication configuration of ${src} could not be read: $(aws_reason)"
    continue
  fi
  if [[ -z "$dest_arn" || "$dest_arn" == "None" ]]; then
    if [[ -n "$prefix" ]]; then
      fail "${src} has no enabled replication rule for ${prefix}"
    else
      fail "${src} has no enabled replication rule"
    fi
    continue
  fi
  dest="${dest_arn#arn:aws:s3:::}"
  echo "    replicates to ${dest}"
  if [[ -n "$want_dest" && "$dest" != "$want_dest" ]]; then
    fail "${src}/${prefix} replicates to ${dest}, not ${want_dest}"
    continue
  fi

  # Newest key whose LastModified is before the cutoff. ISO timestamps compare
  # correctly as strings on their first nineteen characters.
  key=""
  if ! listing="$("$AWS_BIN" s3api list-objects-v2 --bucket "$src" --prefix "$prefix" \
      --query 'Contents[].[LastModified,Key]' --output text </dev/null 2>"$AWS_ERR")"; then
    fail "s3://${src}/${prefix} could not be listed: $(aws_reason)"
    continue
  fi
  while IFS=$'\t' read -r modified k; do
    [[ -z "${k:-}" || "$modified" == "None" ]] && continue
    if [[ "${modified:0:19}" < "$cutoff" || "${modified:0:19}" == "$cutoff" ]]; then
      key="$k"; newest="$modified"
    fi
  done < <(printf '%s\n' "$listing" | sort)
  if [[ -z "$key" ]]; then
    fail "no object under s3://${src}/${prefix} older than ${LAG_MINUTES} minutes, so nothing proves replication"
    continue
  fi
  echo "    newest settled object: ${key} (${newest})"

  if ! status="$("$AWS_BIN" s3api head-object --bucket "$src" --key "$key" \
      --query ReplicationStatus --output text </dev/null 2>"$AWS_ERR")"; then
    fail "the replication status of ${key} in ${src} could not be read: $(aws_reason)"
  elif [[ "$status" != "COMPLETED" ]]; then
    fail "${key} in ${src} reports replication status '${status:-none}', not COMPLETED"
  fi

  # The copy is read in its own bucket's region, asked of AWS, so the read
  # never rides a redirect through the source region the copy exists to
  # outlive. us-east-1 answers as None.
  dest_region="$("$AWS_BIN" s3api get-bucket-location --bucket "$dest" \
    --query LocationConstraint --output text </dev/null 2>"$AWS_ERR")" || dest_region=""
  [[ "$dest_region" == "None" ]] && dest_region="us-east-1"
  if [[ ! "$dest_region" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]]; then
    fail "the region of ${dest} could not be read, so its copy of ${key} cannot be checked: $(aws_reason)"
    continue
  fi
  # A missing copy is S3's own 404; any other failure is a read that could not
  # be made, reported as such rather than as a lost copy.
  if "$AWS_BIN" s3api head-object --region "$dest_region" --bucket "$dest" --key "$key" </dev/null >/dev/null 2>"$AWS_ERR"; then
    echo "    present in ${dest}"
  elif grep -q -e '(404)' -e 'Not Found' "$AWS_ERR"; then
    fail "${key} is missing from ${dest}"
    continue
  else
    fail "the copy of ${key} in ${dest} could not be read: $(aws_reason)"
    continue
  fi

  [[ "$lock" == "locked" ]] || continue
  # An object with no retention is answered with an error, so the tool's own
  # line is carried on the failure: it says whether the lock is absent or the
  # read was refused.
  retention_said=""
  retention="$("$AWS_BIN" s3api get-object-retention --region "$dest_region" --bucket "$dest" --key "$key" \
    --query 'Retention.[Mode,RetainUntilDate]' --output text </dev/null 2>"$AWS_ERR")" \
    || { retention=""; retention_said=" ($(aws_reason))"; }
  read -r lock_mode lock_until <<<"$retention"
  if [[ "${lock_mode:-}" != "GOVERNANCE" && "${lock_mode:-}" != "COMPLIANCE" ]]; then
    fail "${key} in ${dest} carries no Object Lock retention, so it could be deleted early${retention_said}"
  elif [[ "${lock_until:0:19}" < "$lock_floor" ]]; then
    fail "${key} in ${dest} is locked only until ${lock_until}, less than ${MIN_LOCK_DAYS} days ahead"
  else
    echo "    locked (${lock_mode}) until ${lock_until}"
  fi
done

# Epoch seconds of the snapshot time a key's name carries, or nothing when it
# carries none. The copy taken at launch is named pre-cutover-<time>, every other
# backup footbag-<time>.
key_epoch() {
  [[ "$1" =~ (footbag|pre-cutover)-([0-9]{8})T([0-9]{2})([0-9]{2})([0-9]{2})Z ]] || return 0
  date -u -d "${BASH_REMATCH[2]} ${BASH_REMATCH[3]}:${BASH_REMATCH[4]}:${BASH_REMATCH[5]}" +%s
}

check_delete_markers() {
  local bucket="$1" region rules markers key modified prefix days found best_prefix best_days born died count=0
  echo "== delete markers in s3://${bucket}"
  region="$("$AWS_BIN" s3api get-bucket-location --bucket "$bucket" \
    --query LocationConstraint --output text </dev/null 2>"$AWS_ERR")" || region=""
  [[ "$region" == "None" ]] && region="us-east-1"
  if [[ ! "$region" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]]; then
    fail "the region of ${bucket} could not be read, so its delete markers cannot be checked: $(aws_reason)"
    return 0
  fi
  if ! rules="$("$AWS_BIN" s3api get-bucket-lifecycle-configuration --region "$region" --bucket "$bucket" \
        --query "Rules[?Status=='Enabled' && Expiration.Days != null].[Filter.Prefix, Expiration.Days]" \
        --output text </dev/null 2>"$AWS_ERR")"; then
    fail "could not read the lifecycle rules of ${bucket}, so its delete markers cannot be judged: $(aws_reason)"
    return 0
  fi
  if ! markers="$("$AWS_BIN" s3api list-object-versions --region "$region" --bucket "$bucket" \
        --query 'DeleteMarkers[].[Key, LastModified]' --output text </dev/null 2>"$AWS_ERR")"; then
    fail "could not list the versions of ${bucket}, so a delete marker hiding a backup would go unseen: $(aws_reason)"
    return 0
  fi
  while IFS=$'\t' read -r key modified; do
    [[ -z "${key:-}" || "$key" == "None" ]] && continue
    count=$((count + 1))
    found=0; best_prefix=""; best_days=""
    while IFS=$'\t' read -r prefix days; do
      [[ -z "${days:-}" ]] && continue
      [[ "$prefix" == "None" ]] && prefix=""
      if [[ "$key" == "$prefix"* ]] && (( found == 0 || ${#prefix} > ${#best_prefix} )); then
        found=1; best_prefix="$prefix"; best_days="$days"
      fi
    done <<<"$rules"
    if (( found == 0 )); then
      fail "delete marker on ${key} in ${bucket} (${modified}) falls under no lifecycle expiry rule, so something deleted it"
      continue
    fi
    born="$(key_epoch "$key")"
    if [[ -z "$born" ]]; then
      fail "delete marker on ${key} in ${bucket} (${modified}): the name carries no snapshot time, so lifecycle expiry cannot explain it"
      continue
    fi
    died="$(date -u -d "$modified" +%s 2>/dev/null)" || died=""
    if [[ -z "$died" ]]; then
      fail "delete marker on ${key} in ${bucket} has an unreadable time '${modified}'"
    elif (( died < born + best_days * 86400 )); then
      fail "delete marker on ${key} in ${bucket} (${modified}) came sooner than the ${best_days}-day expiry of '${best_prefix}', so something deleted it"
    fi
  done <<<"$markers"
  echo "    ${count} delete marker(s) checked against the lifecycle rules"
}

for marker_bucket in "${MARKER_BUCKETS[@]}"; do
  check_delete_markers "$marker_bucket"
done

# The alarm that fires when hourly snapshot replication goes silent exists on
# production only, the one environment with an hourly snapshot generation to
# replicate. A copy check
# can pass on an object replicated before the rule stopped, so the alarm's own
# state is read as well: it must exist and must not be firing. It lives in the
# backup region, because S3 publishes the latency metric it watches there.
if [[ "$TARGET" == "production" ]]; then
  stopped_alarm="footbag-production-snapshots-hourly-replication-stopped"
  echo "== alarm ${stopped_alarm} (us-west-2)"
  if ! alarm_state="$("$AWS_BIN" cloudwatch describe-alarms --region us-west-2 --alarm-names "$stopped_alarm" \
      --query 'MetricAlarms[0].StateValue' --output text </dev/null 2>"$AWS_ERR")"; then
    alarm_state="unreadable"
  fi
  case "$alarm_state" in
    unreadable) fail "${stopped_alarm} could not be read: $(aws_reason)" ;;
    OK) echo "    state ${alarm_state}" ;;
    # Never evaluated: the alarm treats missing data as breaching, so this
    # state proves nothing either way.
    INSUFFICIENT_DATA)
      echo "    state ${alarm_state}: never evaluated, so it proves nothing yet"
      unproved="${stopped_alarm} reads INSUFFICIENT_DATA" ;;
    ALARM) fail "${stopped_alarm} is in ALARM: no hourly snapshot has replicated for three hours" ;;
    ""|None) fail "${stopped_alarm} does not exist; apply the production tree" ;;
    *) fail "${stopped_alarm} reports an unexpected state '${alarm_state}'" ;;
  esac
fi

# Region a bucket lives in, asked of AWS; us-east-1 answers as None. Prints
# nothing when the read fails or answers something that is not a region.
bucket_region() {
  local region
  region="$("$AWS_BIN" s3api get-bucket-location --bucket "$1" \
    --query LocationConstraint --output text </dev/null 2>"$AWS_ERR")" || return 0
  [[ "$region" == "None" ]] && region="us-east-1"
  [[ "$region" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]] && echo "$region"
  return 0
}

# Every current object under a prefix, one JSON object per line, following the
# CLI's NextToken until there is none. A page that fails or is not a JSON object
# fails the whole listing, so a refused read is never an empty bucket.
INV_PAGE_ITEMS=1000
inv_list() {
  local bucket="$1" region="$2" prefix="$3" out="$4" page token="" seen=""
  local -a where=() from=()
  [[ -n "$region" ]] && where=(--region "$region")
  : >"$out"
  while :; do
    from=()
    [[ -n "$token" ]] && from=(--starting-token "$token")
    page="$("$AWS_BIN" s3api list-objects-v2 "${where[@]}" --bucket "$bucket" --prefix "$prefix" \
      --max-items "$INV_PAGE_ITEMS" "${from[@]}" --output json </dev/null 2>"$AWS_ERR")" || return 1
    # jq reads empty input as no values and exits 0, so a listing that printed
    # nothing would pass as an empty bucket; JSON output is an object even
    # for an empty listing. A pattern match, not a substitution that strips
    # the spaces: bash takes most of a minute to strip a full page.
    if [[ "$page" != *[![:space:]]* ]]; then
      echo "the listing printed nothing" >"$AWS_ERR"
      return 1
    fi
    jq -c 'if type == "object" then (.Contents // [])[] | {Key, Size, LastModified} else error("the listing is not a JSON object") end' \
      <<<"$page" >>"$out" 2>"$AWS_ERR" || return 1
    token="$(jq -r '.NextToken // empty' <<<"$page")"
    [[ -z "$token" ]] && return 0
    if [[ "$token" == "$seen" ]]; then
      echo "the listing repeated its continuation token" >"$AWS_ERR"
      return 1
    fi
    seen="$token"
  done
}

# Judges one rule's source listing against its destination's. A settled object
# is skipped when an enabled expiry rule of the destination covers its key and
# its age is past that rule's days; a rule filtered by tag or size is not used,
# because which objects it covers cannot be told from a key.
INV_COMPARE='
  ($dst | map({key: .Key, value: .Size}) | from_entries) as $have
  | [$life[0].Rules[]?
      | select(.Status == "Enabled" and (.Expiration.Days | type) == "number"
          and .Filter.Tag == null and .Filter.And == null
          and .Filter.ObjectSizeGreaterThan == null and .Filter.ObjectSizeLessThan == null)
      | {prefix: (.Filter.Prefix // .Prefix // ""), days: .Expiration.Days}] as $expiry
  | [$src[] | select(.LastModified[0:19] <= $cutoff)] as $settled
  | reduce $settled[] as $o ({judged: 0, expired: 0, missing: [], size: []};
      ($now - ($o.LastModified[0:19] + "Z" | fromdateiso8601)) as $age
      | if any($expiry[]; . as $r | ($o.Key | startswith($r.prefix)) and $age > $r.days * 86400) then .expired += 1
        elif ($have | has($o.Key)) | not then .judged += 1 | .missing += [$o.Key]
        elif $have[$o.Key] != $o.Size then .judged += 1 | .size += ["\($o.Key) (\($o.Size) bytes, copy \($have[$o.Key]))"]
        else .judged += 1 end)
  | .young = (($src | length) - ($settled | length))'
INV_NAMED=20

# Names up to INV_NAMED entries of a list in the comparison, then the count of
# the rest.
inv_name() {
  local result="$1" field="$2" label="$3" total
  total="$(jq -r --arg f "$field" '.[$f] | length' <<<"$result")"
  jq -r --arg f "$field" --argjson n "$INV_NAMED" '.[$f][:$n][]' <<<"$result" \
    | sed "s|^|    ${label}: |" >&2
  (( total > INV_NAMED )) && echo "    ... and $((total - INV_NAMED)) more" >&2
  return 0
}

inventory_rule() {
  local src="$1" id="$2" dest_arn="$3" kind="$4" prefix="$5" dest dest_region life result
  local judged missing size expired young
  dest="${dest_arn#arn:aws:s3:::}"
  echo "== inventory: s3://${src}/${prefix} rule '${id}' to ${dest}"
  if [[ "$kind" != "prefix" ]]; then
    fail "${src} rule '${id}' filters on tags or size, so a key comparison cannot judge it"
    return 0
  fi
  dest_region="$(bucket_region "$dest")"
  if [[ -z "$dest_region" ]]; then
    fail "the region of ${dest} could not be read, so its inventory cannot be compared: $(aws_reason)"
    return 0
  fi
  if ! life="$("$AWS_BIN" s3api get-bucket-lifecycle-configuration --region "$dest_region" --bucket "$dest" \
        --output json </dev/null 2>"$AWS_ERR")"; then
    if grep -q '(NoSuchLifecycleConfiguration)' "$AWS_ERR"; then
      life='{"Rules": []}'
    else
      fail "could not read the lifecycle rules of ${dest}, so an expired copy cannot be told from a missing one: $(aws_reason)"
      return 0
    fi
  fi
  printf '%s' "$life" >"${INV_DIR}/life.json"
  if ! inv_list "$src" "" "$prefix" "${INV_DIR}/src.jsonl"; then
    fail "could not list s3://${src}/${prefix}, so its inventory cannot be compared: $(aws_reason)"
    return 0
  fi
  if ! inv_list "$dest" "$dest_region" "$prefix" "${INV_DIR}/dst.jsonl"; then
    fail "could not list s3://${dest}/${prefix}, so its inventory cannot be compared: $(aws_reason)"
    return 0
  fi
  if ! result="$(jq -n -c --slurpfile src "${INV_DIR}/src.jsonl" --slurpfile dst "${INV_DIR}/dst.jsonl" \
        --slurpfile life "${INV_DIR}/life.json" --arg cutoff "$cutoff" --argjson now "$now_epoch" \
        "$INV_COMPARE" 2>"$AWS_ERR")"; then
    fail "could not compare s3://${src}/${prefix} with ${dest}: $(aws_reason)"
    return 0
  fi
  read -r judged missing size expired young < <(jq -r '[.judged, (.missing | length), (.size | length), .expired, .young] | @tsv' <<<"$result")
  echo "    ${judged} settled object(s) judged, ${missing} missing, ${size} size mismatch(es), ${expired} skipped as expired by ${dest}'s lifecycle, ${young} younger than ${LAG_MINUTES} minutes"
  # A rule with nothing judged proves nothing and must not count as a pass.
  if (( judged == 0 )); then
    fail "rule '${id}': no object under s3://${src}/${prefix} older than ${LAG_MINUTES} minutes and not expired in ${dest}, so nothing proves its inventory"
  fi
  if (( missing > 0 )); then
    fail "s3://${src}/${prefix} rule '${id}': ${missing} settled object(s) missing from ${dest}"
    inv_name "$result" missing missing
  fi
  if (( size > 0 )); then
    fail "s3://${src}/${prefix} rule '${id}': ${size} settled object(s) whose size differs in ${dest}"
    inv_name "$result" size "size differs"
  fi
}

if (( INVENTORY )); then
  INV_DIR="$(mktemp -d)"
  now_epoch="$(date -u -d "${now} UTC" +%s)"
  declare -A inv_seen=()
  for check in "${CHECKS[@]}"; do
    IFS='|' read -r src _ <<<"$check"
    [[ -n "${inv_seen[$src]:-}" ]] && continue
    inv_seen[$src]=1
    # Every enabled rule, so a source copied to two places (the archive's
    # replica and the legacy mirror's cold copy) is compared with both.
    # The prefix is the last field, so an empty one cannot shift the others.
    if ! repl="$("$AWS_BIN" s3api get-bucket-replication --bucket "$src" --output json </dev/null 2>"$AWS_ERR")" \
      || ! rules="$(jq -r '.ReplicationConfiguration.Rules[] | select(.Status == "Enabled")
          | [(.ID // "unnamed"), .Destination.Bucket,
             (if (.Filter.Tag // .Filter.And // .Filter.ObjectSizeGreaterThan // .Filter.ObjectSizeLessThan) != null
              then "filtered" else "prefix" end),
             (.Filter.Prefix // .Prefix // "")] | @tsv' <<<"$repl" 2>"$AWS_ERR")"; then
      fail "could not read the replication rules of ${src}, so its inventory cannot be compared: $(aws_reason)"
      continue
    fi
    if [[ -z "$rules" ]]; then
      fail "${src} has no enabled replication rule, so its inventory cannot be compared"
      continue
    fi
    while IFS=$'\t' read -r id dest_arn kind prefix; do
      inventory_rule "$src" "$id" "$dest_arn" "$kind" "${prefix:-}"
    done <<<"$rules"
  done
fi

echo ""
if (( failures > 0 )); then
  die "${failures} replication check(s) failed on ${TARGET}"
fi
if [[ -n "$unproved" ]]; then
  echo "== replication on ${TARGET} not proved; rerun once the alarm has evaluated: ${unproved} =="
  exit 3
fi
inventory_note=""
(( INVENTORY )) && inventory_note=", and every settled object under each rule is in its destination"
if [[ -n "$skipped" ]]; then
  echo "== replication proven on ${TARGET} for every source checked${inventory_note}; SKIPPED: ${skipped} =="
else
  echo "== replication proven on ${TARGET}: every source's newest settled object is in its DR bucket${inventory_note} =="
fi
