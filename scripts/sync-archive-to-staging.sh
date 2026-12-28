#!/usr/bin/env bash
# sync-archive-to-staging.sh
#
# Replaces what staging's Legacy Archive bucket holds with what production's
# holds, inside AWS, then invalidates staging's archive distribution and proves
# the staging edge. Once production is live its archive bucket is the source of
# truth, and staging rehearses against the same capture rather than against
# whatever was last published there by hand.
#
# Why it takes no --target. Its subject is two fixed environments, production
# read and staging written, and the direction is the whole of what it does. A
# flag naming one of them could only ever take one value, and a script that
# accepted the other would be one that writes production from staging.
#
# The copy is server-side. `aws s3 sync` between two s3:// locations copies each
# object with S3's own copy calls, so the bytes move inside S3 and never pass
# through the workstation running this; the capture's pages carry old member
# contact details and have no business landing on a laptop on the way.
#
# It moves only what differs. When staging already matches production, the run
# says so and ends, asking nothing and invalidating nothing.
#
# DESTRUCTIVE on staging: staging ends as production is. A key staging
# holds that production does not is removed (the sync runs with --delete). The
# reserved _gate/ prefix is excluded on both sides: it holds the two gate pages
# Terraform places in each environment, and staging's carry staging's platform
# URL, so production's must never overwrite them and the sync must never delete
# them.
#
# What it enforces, in order:
#   1. The run is the directly authenticated IAM user footbag-operator, proved
#      by sts get-caller-identity. It is the one principal that can both read
#      production's archive and write staging's: the dev-and-tester role may
#      read production's archive but writes no bucket, and the runtime roles
#      reach neither archive.
#   2. Both buckets and staging's distribution come from terraform output in
#      their own trees, and the two buckets differ.
#   3. Production holds a published archive: its landing page exists, and its
#      listing was read and parsed with an index.html row in it. Replacing
#      staging with an empty or unread production would empty staging.
#   4. A typed APPLY, read from the terminal, after the summary of what changes,
#      which names every page this computer published to staging and production
#      does not have, and every one it withdrew from staging alone, since the copy
#      undoes both. --dry-run asks nothing, because it changes nothing.
#   5. After the sync, each key both hold with different content is copied
#      again: `aws s3 sync` takes a same-size key only when production's copy is
#      the newer, so it skips a page edited on staging to the same size. Then
#      staging's keys, sizes and content outside _gate/ equal production's, and
#      both of staging's gate pages are still there. Anything else withholds
#      the invalidation.
#   6. One invalidation of /* on staging's archive distribution, a wait until
#      it completes, then the edge proof,
#      scripts/verify-archive-edge.sh --target staging.
#
# How content is compared without downloading any: equal ETags are equal
# content. Different ETags are not by themselves different content, since the
# ETag of an object written in parts depends on how it was split, so those keys
# are compared by the whole-object checksum S3 stores with each. An object with
# nothing comparable stored is copied again on every run, named as not proved,
# and the run ends with status 3. An object's headers, such as its content type,
# are copied with it but not compared.
#
# A run cut short is finished by running it again, which proves the same outcome.
# From before the first write until the edge proof passes, a marker says so in
# ~/footbag-project-dev/.archive-staging-sync-pending; with it there, a run that finds
# nothing left to copy still invalidates and proves the edge. The marker is this
# computer's, so finish a stopped run on the computer that began it.
#
# Usage:
#   bash scripts/sync-archive-to-staging.sh              # replace staging, then prove it
#   bash scripts/sync-archive-to-staging.sh --dry-run    # list what would change
#
# Flags:
#   --dry-run   Print what a sync would copy and delete, and every key to be copied
#               again for its content, and change nothing.
#   -h, --help  This text.
#
# The edge proof signs with staging's archive signing key,
# ~/AWS/archive-signing-key-staging.pem; an unreadable key is refused before
# anything is copied, since the proof runs after staging has changed.
#
# Test seams (CI only; operators never set these): FOOTBAG_AWS_BIN and
# FOOTBAG_TERRAFORM_BIN replace the AWS CLI and Terraform, and
# SYNC_ARCHIVE_EDGE_VERIFIER replaces the edge proof. Each says so on stderr
# when in use, because a run through a stand-in proves nothing about the estate.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot truncate the help text or run past it into the script body.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-2}"
}

DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage 2 ;;
  esac
done

# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# confirm_from_tty: the shared typed confirmation, read from the terminal, which
# an exported accept flag cannot answer because the library assigns it.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/project-folder.sh
source "${SCRIPT_DIR}/lib/project-folder.sh"
# Every refusal, every tolerated failure and every problem the tools print is
# listed once in the closing report at the end; the exit status follows from it.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

AWS_BIN="${FOOTBAG_AWS_BIN:-aws}"
TF_BIN="${FOOTBAG_TERRAFORM_BIN:-terraform}"
EDGE_VERIFIER="${SYNC_ARCHIVE_EDGE_VERIFIER:-${SCRIPT_DIR}/verify-archive-edge.sh}"
[[ -n "${FOOTBAG_AWS_BIN:-}" ]] && echo "NOTE: using a stand-in for the AWS CLI; this run proves nothing about the account." >&2
[[ -n "${FOOTBAG_TERRAFORM_BIN:-}" ]] && echo "NOTE: using a stand-in for Terraform; the identifiers this run uses are not the estate's." >&2
[[ -n "${SYNC_ARCHIVE_EDGE_VERIFIER:-}" ]] && echo "NOTE: using a stand-in for the edge proof; this run proves nothing about what staging serves." >&2

# The same default the edge proof resolves, so the two cannot disagree about
# which key signs it.
SIGNING_KEY="${HOME}/AWS/archive-signing-key-staging.pem"
if [[ ! -r "$SIGNING_KEY" ]]; then
  echo "       Provision it with scripts/provision-archive-signing-key.sh --target staging." >&2
  cr_die "staging's archive signing key is not readable: ${SIGNING_KEY}"
fi

command -v jq >/dev/null 2>&1 || cr_die "jq is needed to read the bucket listings"

# ---- 1. Identity --------------------------------------------------------------

aws_profile_ensure || cr_die "could not settle the AWS identity this run copies as"
aws_identity_require_direct_user "footbag-operator" \
  || cr_die "this run must be the directly authenticated footbag-operator, the one identity that reads production's archive and writes staging's"

WORK_DIR="$(mktemp -d /tmp/footbag-sync-archive.XXXXXX)"
cr_cleanup rm -rf "${WORK_DIR}"

# ---- 2. Terraform-owned identifiers -------------------------------------------

TF_ERR="${WORK_DIR}/terraform_output.err"
# Terraform's own message is kept, so an unreadable state is reported as that
# rather than as an archive stack that was never applied.
tf_out() {
  "$TF_BIN" -chdir="${REPO_ROOT}/terraform/$1" output -raw "$2" 2>>"$TF_ERR"
}
SOURCE_BUCKET="$(tf_out production archive_bucket_name)" || SOURCE_BUCKET=""
DEST_BUCKET="$(tf_out staging archive_bucket_name)" || DEST_BUCKET=""
DEST_DIST_ID="$(tf_out staging archive_distribution_id)" || DEST_DIST_ID=""
if [[ -z "$SOURCE_BUCKET" || -z "$DEST_BUCKET" || -z "$DEST_DIST_ID" ]]; then
  echo "Both archive stacks must be applied (enable_archive = true in each tree)." >&2
  tf_said="$(grep -v '^[[:space:]]*$' "$TF_ERR" | tail -n 1 || [[ $? == 1 ]])"
  cr_die "archive terraform outputs are empty: ${tf_said:-terraform printed no error}"
fi
if [[ "$SOURCE_BUCKET" == "$DEST_BUCKET" ]]; then
  cr_die "production and staging name the same archive bucket (${SOURCE_BUCKET}); nothing would be copied, and --delete would act on the source"
fi

# ---- 3. Production holds a published archive -----------------------------------

# The landing page is the one archive URL the platform emits, so a bucket
# without it is not a published archive, whatever else it holds.
if ! "$AWS_BIN" s3api head-object --bucket "$SOURCE_BUCKET" --key index.html >/dev/null 2> "${WORK_DIR}/head_source.err"; then
  cr_die "production's archive has no landing page (s3://${SOURCE_BUCKET}/index.html): $(tail -n 1 "${WORK_DIR}/head_source.err"). Replacing staging with it would empty staging; nothing was copied."
fi

count_lines() { grep -c '' "$1" || [[ $? == 1 ]]; }

# Prints a file of keys, indented, up to a limit.
show_keys() {
  local file="$1" limit="$2" count
  count="$(count_lines "$file")"
  head -n "$limit" "$file" | sed 's/^/  /'
  if (( count > limit )); then echo "  ... and $((count - limit)) more"; fi
}

# Writes one "key<TAB>size<TAB>ETag" line per object outside _gate/, sorted by
# key, so two buckets compare as two files. The listing must succeed: a failed
# one is not an empty bucket. It is read as JSON because the CLI then applies
# --query once, to all pages together, and an odd character in a key arrives
# unambiguous. @tsv escapes such a key onto one line, and raw_key undoes that.
list_outside_gate() {
  local bucket="$1" out="$2" raw="${2}.raw"
  if ! "$AWS_BIN" s3api list-objects-v2 --bucket "$bucket" \
      --query 'Contents[].[Key,Size,ETag]' --output json > "$raw" 2> "${raw}.err"; then
    cr_die "could not list s3://${bucket}: $(grep -v '^[[:space:]]*$' "${raw}.err" | tail -n 1 || [[ $? == 1 ]])"
  fi
  jq -r '(. // [])[] | select(.[0] | startswith("_gate/") | not)
         | [.[0], .[1], (.[2] | gsub("\""; ""))] | @tsv' "$raw" 2> "${raw}.err" \
    | LC_ALL=C sort -t $'\t' -k1,1 > "$out" \
    || cr_die "could not read the listing of s3://${bucket}: $(tail -n 1 "${raw}.err")"
}

# Sets RAW_KEY to the key itself from a listing line's escaped form.
raw_key() { printf -v RAW_KEY '%b' "$1"; }

# Writes one object's facts, its stored checksum among them. Run in the
# background, so a failure is left as a file for the caller to find.
head_object() {
  "$AWS_BIN" s3api head-object --bucket "$1" --key "$2" --checksum-mode ENABLED \
    --output json > "$3" 2> "${3}.err" < /dev/null || : > "${3}.failed"
}

# Whether two objects hold the same content: same, differ or unknown. Only a
# FULL_OBJECT checksum is of the bytes whatever the parts were, and an ETag is
# the content's MD5 only for a single-part object under AES256.
CONTENT_VERDICT='
  def sums: if .ChecksumType == "FULL_OBJECT"
    then with_entries(select((.key | startswith("Checksum")) and .key != "ChecksumType"))
    else {} end;
  def md5: .ServerSideEncryption == "AES256" and (.ETag | test("^\"[0-9a-f]{32}\"$"));
  .[0] as $s | .[1] as $d | ($s | sums) as $a | ($d | sums) as $b
  | [$a | keys[] | select($b[.] != null)] as $shared
  | if $s.ContentLength != $d.ContentLength then "differ"
    elif $s.ETag == $d.ETag then "same"
    elif ($shared | length) > 0 then
      (if all($shared[]; $a[.] == $b[.]) then "same" else "differ" end)
    elif ($s | md5) and ($d | md5) then "differ"
    else "unknown" end'

# From two listings, writes the keys both hold whose content differs to
# <out>.differ, and those nothing stored can settle to <out>.unknown.
compare_content() {
  local out="$3" heads="${3}.heads" key n side verdict
  LC_ALL=C join -t $'\t' "$1" "$2" > "${out}.both"
  awk -F '\t' '$2 != $4 { print $1 }' "${out}.both" > "${out}.differ"
  awk -F '\t' '$2 == $4 && $3 != $5 { print $1 }' "${out}.both" > "${out}.ask"
  : > "${out}.unknown"
  [[ -s "${out}.ask" ]] || return 0
  echo "Comparing $(count_lines "${out}.ask") same-size object(s) whose ETags differ by their stored checksums ..."
  rm -rf "$heads"
  mkdir "$heads"
  n=0
  while IFS= read -r key; do
    n=$((n + 1))
    raw_key "$key"
    head_object "$SOURCE_BUCKET" "$RAW_KEY" "${heads}/${n}.production" &
    head_object "$DEST_BUCKET" "$RAW_KEY" "${heads}/${n}.staging" &
    # Eight keys at a time: the archive holds thousands of files large enough
    # to be written in parts, too many to ask about one by one.
    if (( n % 8 == 0 )); then wait; fi
  done < "${out}.ask"
  wait
  n=0
  while IFS= read -r key; do
    n=$((n + 1))
    for side in production staging; do
      if [[ -e "${heads}/${n}.${side}.failed" ]]; then
        cr_die "could not read ${key} on the ${side} side to compare it: $(grep -v '^[[:space:]]*$' "${heads}/${n}.${side}.err" | tail -n 1 || [[ $? == 1 ]]). NOT invalidating; a re-run compares again."
      fi
    done
    verdict="$(jq -rs "$CONTENT_VERDICT" "${heads}/${n}.production" "${heads}/${n}.staging")" \
      || cr_die "could not read what S3 answered about ${key}. NOT invalidating; a re-run compares again."
    case "$verdict" in
      same) ;;
      differ) printf '%s\n' "$key" >> "${out}.differ" ;;
      *) printf '%s\n' "$key" >> "${out}.unknown" ;;
    esac
  done < "${out}.ask"
}

list_outside_gate "$SOURCE_BUCKET" "${WORK_DIR}/source_before.txt"
list_outside_gate "$DEST_BUCKET" "${WORK_DIR}/dest_before.txt"
cut -f1 "${WORK_DIR}/source_before.txt" > "${WORK_DIR}/source_keys.txt"
cut -f1 "${WORK_DIR}/dest_before.txt" > "${WORK_DIR}/dest_keys.txt"
REMOVED_KEYS="${WORK_DIR}/removed_keys.txt"
LC_ALL=C comm -13 "${WORK_DIR}/source_keys.txt" "${WORK_DIR}/dest_keys.txt" > "$REMOVED_KEYS"
SOURCE_COUNT="$(count_lines "${WORK_DIR}/source_before.txt")"
DEST_COUNT="$(count_lines "${WORK_DIR}/dest_before.txt")"
REMOVED_COUNT="$(count_lines "$REMOVED_KEYS")"
ADDED_KEYS="${WORK_DIR}/added_keys.txt"
LC_ALL=C comm -23 "${WORK_DIR}/source_keys.txt" "${WORK_DIR}/dest_keys.txt" > "$ADDED_KEYS"
ADDED_COUNT="$(count_lines "$ADDED_KEYS")"

# The head-object above proves the landing page answers; this proves the listing
# the sync's --delete acts on was read and parsed. An empty listing, or one in a
# shape the parser does not read, would look like an empty production and empty
# staging. Judged before the dry-run branch, so a dry run refuses too.
if [[ "$SOURCE_COUNT" -le 0 ]] || ! grep -q $'^index.html\t' "${WORK_DIR}/source_before.txt"; then
  cr_die "production's listing of s3://${SOURCE_BUCKET} holds ${SOURCE_COUNT} parsed object(s) and no index.html row, though the landing page answers; the listing was not read as a published archive, so nothing was copied."
fi

echo "Production archive  s3://${SOURCE_BUCKET}  ${SOURCE_COUNT} objects outside _gate/"
echo "Staging archive     s3://${DEST_BUCKET}  ${DEST_COUNT} objects outside _gate/"
echo "Staging keys production does not hold, to be removed: ${REMOVED_COUNT}"
show_keys "$REMOVED_KEYS" 20
echo "Production keys staging does not hold, to be copied: ${ADDED_COUNT}"
show_keys "$ADDED_KEYS" 20
compare_content "${WORK_DIR}/source_before.txt" "${WORK_DIR}/dest_before.txt" "${WORK_DIR}/before"
DIFFER_COUNT="$(count_lines "${WORK_DIR}/before.differ")"
UNKNOWN_COUNT="$(count_lines "${WORK_DIR}/before.unknown")"
# A dry run exists to be read, so it names every one of these keys.
KEY_LIMIT=20
if [[ "$DRY_RUN" -eq 1 ]]; then KEY_LIMIT="$SOURCE_COUNT"; fi
echo "Keys both hold with different content, to be copied again: ${DIFFER_COUNT}"
show_keys "${WORK_DIR}/before.differ" "$KEY_LIMIT"
echo "Keys both hold whose content cannot be compared, to be copied again: ${UNKNOWN_COUNT}"
show_keys "${WORK_DIR}/before.unknown" "$KEY_LIMIT"

# Pages this computer published to staging that are still there and that
# production does not hold, and pages it withdrew from staging alone: the copy
# undoes both, so the operator is told which. One that cannot be compared with
# production's is named too, since staying silent could lose it.
UNDONE_KEYS="${WORK_DIR}/undone_keys.txt"
cat "$REMOVED_KEYS" "${WORK_DIR}/before.differ" "${WORK_DIR}/before.unknown" | LC_ALL=C sort > "${WORK_DIR}/replaced_keys.txt"
: > "${WORK_DIR}/published_here.txt"
: > "${WORK_DIR}/withdrawn_here.txt"
for report in "${HOME}"/footbag-project-dev/private/archive-edits/*/staging/state/push-*.tsv; do
  [[ -f "$report" && "$report" != *.rollback.tsv ]] || continue
  awk -F '\t' '!/^#/ && NF > 5 { gsub(/"/, "", $6); print $2 "\t" $6 }' "$report" >> "${WORK_DIR}/published_here.txt"
  # A run that died may have withdrawn a page and never said so; what it was about
  # to do is noted first, and only a page now missing from staging is named.
  awk -F '\t' '$1 == "delete" && NF > 5 { print $2 } $1 == "# intent" && $2 == "delete" { print $3 }' \
    "$report" >> "${WORK_DIR}/withdrawn_here.txt"
done
{
  awk -F '\t' 'NR == FNR { here[$1 FS $2] = 1; next } ($1 FS $3) in here { print $1 }' \
    "${WORK_DIR}/published_here.txt" "${WORK_DIR}/dest_before.txt" \
    | LC_ALL=C sort | LC_ALL=C comm -12 - "${WORK_DIR}/replaced_keys.txt"
  LC_ALL=C sort -u "${WORK_DIR}/withdrawn_here.txt" | LC_ALL=C comm -12 - "$ADDED_KEYS"
} | LC_ALL=C sort > "$UNDONE_KEYS"
UNDONE_COUNT="$(count_lines "$UNDONE_KEYS")"
if [[ "$UNDONE_COUNT" -gt 0 ]]; then
  echo "Of these, published to or withdrawn from staging on this computer and not on production, so this UNDOES them: ${UNDONE_COUNT}"
  show_keys "$UNDONE_KEYS" "$UNDONE_COUNT"
fi

PENDING_MARKER="$(project_folder_root)/.archive-staging-sync-pending"
ALREADY_EQUAL=0
if [[ $((ADDED_COUNT + REMOVED_COUNT + DIFFER_COUNT + UNKNOWN_COUNT)) -eq 0 ]]; then
  ALREADY_EQUAL=1
  if [[ ! -e "$PENDING_MARKER" ]]; then
    echo "Nothing to copy: staging's archive already holds what production's holds. Nothing was changed."
    cr_proved "staging's archive already holds production's keys and content outside _gate/ (${SOURCE_COUNT} objects)"
    cr_unproved "what staging's edge serves, which nothing here changed"
    cr_finish
  fi
  echo "Nothing left to copy, but an earlier run stopped before staging's edge was refreshed and proved."
fi

# ---- 4. The sync --------------------------------------------------------------

# How aws s3 sync reports a problem on a line of its own.
SYNC_ERRORS='^(copy|delete) failed:|^fatal error:'
SYNC_WARNINGS='^warning:'
# --copy-props metadata-directive carries each object's content type and the
# other headers the edge serves, and no object tags. Production's capture
# objects carry none, and staging's IAM controls read the tag Terraform puts on
# its own gate pages, so a tag must never arrive on staging by way of a copy.
COPY_ARGS=(--copy-props metadata-directive --no-progress)
SYNC_ARGS=(
  s3 sync "s3://${SOURCE_BUCKET}/" "s3://${DEST_BUCKET}/"
  --exclude "_gate/*"
  --delete
  "${COPY_ARGS[@]}"
)

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "DRY RUN (--dry-run): listing what a sync would copy and delete, beyond the keys to be copied again above."
  dry_rc=0
  "$AWS_BIN" "${SYNC_ARGS[@]}" --dryrun > "${WORK_DIR}/dryrun.txt" 2>&1 || dry_rc=$?
  tail -20 "${WORK_DIR}/dryrun.txt"
  echo "Dry-run operation count: $(grep -c '' "${WORK_DIR}/dryrun.txt" || [[ $? == 1 ]])"
  cr_harvest --errors "$SYNC_ERRORS" --warnings "$SYNC_WARNINGS" "s3 sync (dry run)" "${WORK_DIR}/dryrun.txt"
  if [[ "$dry_rc" -ne 0 ]]; then
    cr_error "the dry-run sync exited ${dry_rc}: $(tail -n 1 "${WORK_DIR}/dryrun.txt")"
  fi
  echo "DRY RUN complete; nothing was copied, deleted, or invalidated."
  cr_proved "production holds a published archive and both buckets could be listed (dry run)"
  cr_unproved "the sync itself, the comparison after it and the staging edge proof (dry run)"
  cr_finish
fi

# What an earlier run copied after a typed APPLY only needs its last steps, so
# nothing is asked again and nothing is copied.
if [[ "$ALREADY_EQUAL" -eq 0 ]]; then
  echo ""
  echo "About to bring staging's Legacy Archive to what production's holds:"
  echo "  from          s3://${SOURCE_BUCKET} (${SOURCE_COUNT} objects outside _gate/)"
  echo "  to            s3://${DEST_BUCKET}, ${REMOVED_COUNT} key(s) production lacks DELETED"
  echo "  copied        ${ADDED_COUNT} key(s) staging lacks"
  echo "  copied again  ${DIFFER_COUNT} key(s) with different content, ${UNKNOWN_COUNT} that cannot be compared"
  [[ "$UNDONE_COUNT" -eq 0 ]] || echo "  UNDONE        ${UNDONE_COUNT} page(s) you changed on staging and not on production, named above"
  echo "  untouched     _gate/ on both sides"
  echo "  distribution  ${DEST_DIST_ID}, the whole cache invalidated (/*)"
  if ! confirm_from_tty "Type APPLY to replace staging's archive: " "APPLY"; then
    cr_die "Not confirmed; nothing was copied, deleted, or invalidated."
  fi

  # Before the first write: a run stopped after it leaves the bucket right and the
  # edge serving old pages, which the next run could not otherwise tell.
  mkdir -p -- "${PENDING_MARKER%/*}" &&: > "$PENDING_MARKER" \
    || cr_die "could not write ${PENDING_MARKER}, which lets a stopped run be finished; nothing was copied"

  echo "Copying inside S3; nothing is downloaded to this machine ..."
  SYNC_START="$(date +%s)"
  sync_rc=0
  "$AWS_BIN" "${SYNC_ARGS[@]}" > "${WORK_DIR}/sync.txt" 2>&1 || sync_rc=$?
  cr_harvest --errors "$SYNC_ERRORS" --warnings "$SYNC_WARNINGS" "s3 sync" "${WORK_DIR}/sync.txt"
  if [[ "$sync_rc" -ne 0 ]]; then
    cr_die "the sync exited ${sync_rc}; NOT invalidating. Re-running finishes the copy."
  fi
  echo "Sync complete in $(( $(date +%s) - SYNC_START ))s: $(grep -c '' "${WORK_DIR}/sync.txt" || [[ $? == 1 ]]) operations"
fi

# ---- 5. Staging now equals production ------------------------------------------

# The outcome, not the invocation: a sync that exited 0 has not shown that
# staging holds production's capture. Keys, sizes and content are compared,
# outside _gate/, and always from fresh listings of both, so an edit made to
# production meanwhile is seen.
read_both_again() {
  list_outside_gate "$SOURCE_BUCKET" "${WORK_DIR}/source_after.txt"
  list_outside_gate "$DEST_BUCKET" "${WORK_DIR}/dest_after.txt"
  compare_content "${WORK_DIR}/source_after.txt" "${WORK_DIR}/dest_after.txt" "${WORK_DIR}/after"
}
read_both_again
COPY_AGAIN="${WORK_DIR}/copy_again.txt"
cat "${WORK_DIR}/after.differ" "${WORK_DIR}/after.unknown" > "$COPY_AGAIN"
if [[ -s "$COPY_AGAIN" ]]; then
  echo "Copying again $(count_lines "$COPY_AGAIN") key(s) the sync left with different or uncomparable content ..."
  copy_rc=0
  # One by one, because a sync filter would read *, ? and [ in a key as a pattern.
  while IFS= read -r key; do
    raw_key "$key"
    "$AWS_BIN" s3 cp "s3://${SOURCE_BUCKET}/${RAW_KEY}" "s3://${DEST_BUCKET}/${RAW_KEY}" \
      "${COPY_ARGS[@]}" >> "${WORK_DIR}/copy_again.log" 2>&1 < /dev/null || copy_rc=$?
  done < "$COPY_AGAIN"
  cr_harvest --errors "$SYNC_ERRORS" --warnings "$SYNC_WARNINGS" "s3 cp" "${WORK_DIR}/copy_again.log"
  if [[ "$copy_rc" -ne 0 ]]; then
    cr_die "copying again exited ${copy_rc}; NOT invalidating. Re-running finishes the copy."
  fi
  read_both_again
fi
SOURCE_COUNT="$(count_lines "${WORK_DIR}/source_after.txt")"
UNKNOWN_COUNT="$(count_lines "${WORK_DIR}/after.unknown")"
fail=0
cut -f1,2 "${WORK_DIR}/source_after.txt" > "${WORK_DIR}/source_sizes.txt"
cut -f1,2 "${WORK_DIR}/dest_after.txt" > "${WORK_DIR}/dest_sizes.txt"
if ! diff "${WORK_DIR}/source_sizes.txt" "${WORK_DIR}/dest_sizes.txt" > "${WORK_DIR}/diff.txt"; then
  echo "Staging differs from production after the sync (< production, > staging):" >&2
  head -20 "${WORK_DIR}/diff.txt" >&2
  cr_error "staging's archive does not match production's after the sync: $(grep -c '^[<>]' "${WORK_DIR}/diff.txt") differing line(s)"
  fail=1
fi
if [[ -s "${WORK_DIR}/after.differ" ]]; then
  echo "Keys whose content still differs from production's:" >&2
  show_keys "${WORK_DIR}/after.differ" 20 >&2
  cr_error "staging's archive does not match production's after the sync: $(count_lines "${WORK_DIR}/after.differ") key(s) hold different content. If production was edited during the run, a re-run copies the edit."
  fail=1
fi
for key in _gate/denied.html _gate/not-found.html; do
  if ! "$AWS_BIN" s3api head-object --bucket "$DEST_BUCKET" --key "$key" >/dev/null 2> "${WORK_DIR}/head.err"; then
    cr_error "staging's gate page is missing after the sync: ${key}: $(tail -n 1 "${WORK_DIR}/head.err")"
    fail=1
  fi
done
if [[ "$fail" -ne 0 ]]; then
  cr_die "SYNC FAILED verification; NOT invalidating. Investigate before re-running."
fi
cr_proved "staging's archive holds exactly production's keys and sizes outside _gate/, and both of staging's gate pages"
cr_proved "$((SOURCE_COUNT - UNKNOWN_COUNT)) of those ${SOURCE_COUNT} objects hold production's content, by ETag or stored checksum"
cr_unproved "the objects' headers, such as the content type: copied with each object, not compared"
if [[ "$UNKNOWN_COUNT" -gt 0 ]]; then
  echo "Copied again, though nothing S3 stores can compare their content:"
  show_keys "${WORK_DIR}/after.unknown" "$UNKNOWN_COUNT"
  cr_unproved "the content of ${UNKNOWN_COUNT} object(s) with no comparable checksum, copied again and listed above, the first being $(head -n 1 "${WORK_DIR}/after.unknown")"
fi

# ---- 6. Invalidation and the edge proof ----------------------------------------

# Not optional: the edge caches for a year, so without it staging goes on
# serving the capture it held before.
INVALIDATION_ID="$("$AWS_BIN" cloudfront create-invalidation --distribution-id "$DEST_DIST_ID" \
  --paths "/*" --query 'Invalidation.Id' --output text 2> "${WORK_DIR}/invalidation.err")" \
  || cr_die "stopped at the invalidation: staging's bucket holds production's capture, but the edge may still serve the old copy: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/invalidation.err" | tail -n 1 || [[ $? == 1 ]]). Safe to re-run."
echo "Invalidation created: ${INVALIDATION_ID} (distribution ${DEST_DIST_ID})"

# The edge proof reads through the cache, so it waits for the invalidation to
# finish; run while it is in progress, it reads what staging served before.
echo "Waiting for invalidation ${INVALIDATION_ID} to complete ..."
if ! "$AWS_BIN" cloudfront wait invalidation-completed --distribution-id "$DEST_DIST_ID" \
    --id "$INVALIDATION_ID" > "${WORK_DIR}/wait.txt" 2>&1; then
  echo "Once it completes, run scripts/verify-archive-edge.sh --target staging." >&2
  cr_die "invalidation ${INVALIDATION_ID} on distribution ${DEST_DIST_ID} did not report completed: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/wait.txt" | tail -n 1 || [[ $? == 1 ]]). Wait again with: aws cloudfront wait invalidation-completed --distribution-id ${DEST_DIST_ID} --id ${INVALIDATION_ID}"
fi

if ! bash "$EDGE_VERIFIER" --target staging --signing-key "$SIGNING_KEY"; then
  echo "If the invalidation just ran, the edge may still be settling; retry" >&2
  echo "scripts/verify-archive-edge.sh --target staging before investigating." >&2
  cr_die "the staging archive edge proof failed after the sync"
fi
cr_proved "staging's archive distribution serves the copied capture"
rm -f -- "$PENDING_MARKER" || cr_warn "could not remove ${PENDING_MARKER}; the next run refreshes staging's edge once more"

if [[ "$UNKNOWN_COUNT" -gt 0 ]]; then
  echo "SYNC: staging's archive was replaced from production's (${SOURCE_COUNT} objects, ${UNKNOWN_COUNT} not proved equal, invalidation ${INVALIDATION_ID})"
  cr_finish_with 3 PENDING
fi
echo "SYNC: staging's archive now holds production's content (${SOURCE_COUNT} objects, invalidation ${INVALIDATION_ID})"
cr_finish
