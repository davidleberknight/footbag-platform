#!/usr/bin/env bash
# publish-archive.sh
#
# The single repeatable way the legacy footbag.org mirror becomes the served
# members-only archive: verify the mirror tree, then sync the CONTENTS of its
# www.footbag.org/ subtree to the archive S3 bucket root and invalidate the
# archive CloudFront distribution. Naming the environment IS the deploy: the
# command publishes. Pass --dry-run to rehearse instead, which prints exactly
# what would change and touches nothing.
#
# DESTRUCTIVE: the sync uses --delete, so bucket keys absent from the mirror
# tree are removed (the reserved _gate/ prefix, which holds the two
# Terraform-owned gate pages, and _capture/, which holds the capture identity
# this script writes after the sync, are excluded from both upload and
# deletion). A
# second pass then removes what the sync structurally cannot: an excluded
# pattern hides a key from the bucket listing as well as from the upload, so
# --delete never sees it, and a pattern added today would otherwise leave
# yesterday's copy served forever. Every gate below still has to pass, so a
# publish that would ship unscanned or unrecognized bytes refuses before it
# uploads anything.
#
# Before go-live only. Until the cutover the crawl is the archive's source and
# this script publishes it; from the cutover the production archive bucket is
# the source of truth, changed only by scripts/archive-edit.sh, and a publish
# would overwrite and --delete every edit made there. The source is recorded in
# the SSM parameter /footbag/<env>/archive-source, which Terraform declares with
# the archive stack and scripts/archive-source-switch.sh moves from "crawl" to
# "bucket" once. Every publish, dry runs included, reads it first and proceeds
# only on exactly "crawl", and reads it again just before the sync, since the
# gates between take minutes. Anything else refuses: "bucket", any other value, a
# parameter that does not exist (it is declared with the archive stack, so its
# absence means the stack is not what this script expects, not that the crawl
# is still the source), and a read that failed, reported with AWS's message.
#
# What it enforces, in order:
#   1. The source is a complete mirror root: the www.footbag.org/ subtree plus
#      the four crawl manifests. The manifests themselves NEVER reach the
#      bucket (sitemap.txt leaks the crawling workstation's filesystem paths);
#      syncing from the www subtree is what keeps them out.
#   1a. The crawl read every page it meant to: its transient_failures.txt
#      exists and lists no URL, the legacy search CGI aside, which fails every
#      fetch and holds nothing to capture. A page whose fetch ran out of
#      retries leaves nothing in the tree, so this list is the only record
#      that a capture is short of it.
#   2. Sanitization gate: every media file (.mp4/.jpg/.gif) must carry its
#      zero-byte .sanitized sidecar, the crawler's marker that the bytes were
#      re-encoded. Bare media files are unscanned bytes and the publish
#      refuses, naming them. Any other media extension on disk is an
#      unconverted crawler leftover and fatal. A file
#      archive-publish-exclusions.txt names is not uploaded, so neither
#      check counts it.
#      The sidecars themselves are crawl bookkeeping and are never uploaded.
#      The capture holds exactly what the archive serves: the crawler's strip
#      (every crawl, settle and video backfill ends with it) deletes every file
#      whose type this publish does not serve or that
#      archive-publish-exclusions.txt names, and settles the pages that linked
#      it. A type that reaches this gate unscanned is therefore a capture that
#      was not settled, or a type nobody has ruled on yet.
#   3. Independent verification of the finished tree, by the mirror's own
#      verifier (legacy_data/legacy_mirror/verify_mirror.sh). The gates above
#      are this script's reading of the capture; that one is the capture's
#      reading of itself, taking its rules from the crawler rather than
#      restating them, and testing the archive's promises against the bytes
#      that will ship instead of against the log of how they were made: no
#      excluded surface survived into the tree, no credential field, no
#      personal detail of the crawling account's owner, no page the site
#      served as its own error, no crawl manifest inside the published
#      subtree. A check it SKIPS is not a check it passed, so a skipped
#      exclusion or personal-detail check refuses the publish; both depend on
#      an input the operator supplies, and a missing one verifies less than it
#      appears to while still reading green. It parses every page, so on a
#      full capture it costs minutes.
#   4. After an applied sync: the landing page (/index.html, the only archive
#      URL the platform ever emits) resolves to a real key; both gate pages
#      survived; no .sanitized or crawl-manifest key exists in the bucket.
#      Then the capture identity is recorded at _capture/identity.txt: the
#      SHA-256 of every published file's key, size and modification time, with
#      the file count and the crawl's own timestamp. Like _gate/, the prefix is
#      never uploaded from the tree nor removed as stale.
#   5. One CloudFront invalidation of /*. Not optional: the edge TTL is a
#      year, so a re-sync without an invalidation serves the old capture
#      indefinitely. The run waits for it to complete before the edge proof.
#   6. Edge verification, always: fetch the landing page through the
#      distribution with a hand-signed CloudFront cookie (custom policy,
#      wildcard resource) and expect 200, plus a random missing key
#      expecting 404, and read the identity record back expecting this
#      publish's identity, which a stale capture or cache cannot pass. A sync and an invalidation both reporting success do
#      not establish that a member can read the archive; only this does. The
#      cookie header travels via a 0600 temp file, never argv.
#
# Identifiers come from terraform output in the target environment's tree;
# nothing is hardcoded. Credentials are OPERATOR credentials (the runtime
# roles are read-only on SSM and have no archive-bucket write access).
#
# Usage:
#   scripts/publish-archive.sh --target staging              # publish, then verify the edge
#   scripts/publish-archive.sh --target staging --dry-run    # rehearse, change nothing
#
# Flags:
#   --target staging|production   Target environment (required).
#   --dry-run                  Print what a publish would change and exit 0.
#
# Escape hatches, each correct by default and rarely passed:
#   --profile <p>              AWS profile; else the identity this run settles
#                              and proves.
#   --mirror-root <path>       Override the mirror root location.
#   --signing-key <pem>        Private key for the edge check (default the
#                              environment's own, ~/AWS/archive-signing-key-<env>.pem).
#
# A production publish stops for a typed APPLY every time, read from the
# terminal, after every source gate has passed and before anything reaches the
# bucket. It replaces what the public archive serves, so it is a production
# deploy: no flag and no environment variable answers it, and a run with no
# terminal is refused. --dry-run asks nothing, because it changes nothing.
#
# Test seams (CI only; operators never set these): FOOTBAG_AWS_BIN and
# FOOTBAG_TERRAFORM_BIN replace the AWS CLI and Terraform, and
# PUBLISH_ARCHIVE_TREE_VERIFIER and PUBLISH_ARCHIVE_EDGE_VERIFIER replace the
# mirror verifier and the edge proof. Each says so on stderr when in use,
# because a run through a stand-in proves nothing about the capture or the
# estate.
#
# There is no flag to wave through unscanned or unrecognized bytes. A file the
# gates refuse is either something the archive should serve, in which case the
# capture is what needs fixing, or something it should not, in which case it
# belongs in archive-publish-exclusions.txt where the decision is recorded once
# and holds for every future publish. A per-run count override recorded nothing
# and silently absorbed a new file whenever an old one disappeared.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# confirm_from_tty: the shared typed confirmation, read from the terminal, which
# an exported accept flag cannot answer because the library assigns it.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

AWS_BIN="${FOOTBAG_AWS_BIN:-aws}"
TF_BIN="${FOOTBAG_TERRAFORM_BIN:-terraform}"
TREE_VERIFIER="${PUBLISH_ARCHIVE_TREE_VERIFIER:-${REPO_ROOT}/legacy_data/legacy_mirror/verify_mirror.sh}"
EDGE_VERIFIER="${PUBLISH_ARCHIVE_EDGE_VERIFIER:-${SCRIPT_DIR}/verify-archive-edge.sh}"
[[ -n "${FOOTBAG_AWS_BIN:-}" ]] && echo "NOTE: using a stand-in for the AWS CLI; this run proves nothing about the account." >&2
[[ -n "${FOOTBAG_TERRAFORM_BIN:-}" ]] && echo "NOTE: using a stand-in for Terraform; the identifiers this run uses are not the estate's." >&2
[[ -n "${PUBLISH_ARCHIVE_TREE_VERIFIER:-}" ]] && echo "NOTE: using a stand-in for the mirror verifier; this run proves nothing about the capture." >&2
[[ -n "${PUBLISH_ARCHIVE_EDGE_VERIFIER:-}" ]] && echo "NOTE: using a stand-in for the edge proof; this run proves nothing about what members are served." >&2

TARGET_ENV=""
DRY_RUN=0
AWS_PROFILE_ARG=""
MIRROR_ROOT="${REPO_ROOT}/legacy_data/legacy_mirror/mirror_footbag_org"
EXCLUSION_LIST="${SCRIPT_DIR}/archive-publish-exclusions.txt"
# Resolved after --target is parsed, because the default carries the environment:
# each environment signs with its own keypair, and a default fixed here would
# hand the edge proof whichever key happened to be provisioned first. A
# production publish signed with staging's key fails its own proof, after the
# upload and the invalidation have already run.
SIGNING_KEY=""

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
    --dry-run) DRY_RUN=1; shift ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --mirror-root)
      MIRROR_ROOT="${2:-}"
      shift 2 || { echo "ERROR: --mirror-root requires an argument" >&2; exit 2; }
      ;;
    --signing-key)
      SIGNING_KEY="${2:-}"
      shift 2 || { echo "ERROR: --signing-key requires an argument" >&2; exit 2; }
      ;;
    -h|--help) usage ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage ;;
  esac
done

if [[ "$TARGET_ENV" != "staging" && "$TARGET_ENV" != "production" ]]; then
  echo "ERROR: --target must be 'staging' or 'production'" >&2
  exit 2
fi

# Every refusal, every tolerated failure and every problem the tools print is
# listed once in the closing report at the end; the exit status follows from it.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

# Same convention as the edge-proof script this one delegates to, so the two
# cannot disagree about which key signs the proof.
: "${SIGNING_KEY:=${HOME}/AWS/archive-signing-key-${TARGET_ENV}.pem}"

# Checked here rather than left to the edge proof at the end. That proof runs
# after the sync and the invalidation, so an unreadable key would fail a publish
# whose bucket is already written and whose cache is already cleared.
if [[ ! -r "$SIGNING_KEY" ]]; then
  echo "       Provision it with scripts/provision-archive-signing-key.sh," >&2
  echo "       or point --signing-key at the operator key directory." >&2
  cr_die "signing key not readable: ${SIGNING_KEY}"
fi

AWS_ARGS=()
if [[ -n "$AWS_PROFILE_ARG" ]]; then
  AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile. Nothing here asks the operator to export anything.
  aws_profile_ensure || cr_die "could not settle the AWS identity this run publishes as"
fi

WORK_DIR="$(mktemp -d /tmp/footbag-publish-archive.XXXXXX)"
cr_cleanup rm -rf "${WORK_DIR}"

# ---- 1. Source preconditions -------------------------------------------------

WWW_ROOT="${MIRROR_ROOT}/www.footbag.org"
if [[ ! -d "$WWW_ROOT" ]]; then
  echo "The mirror root must be the crawler's output directory" >&2
  echo "(repo symlink footbag_legacy_mirror points at it)." >&2
  cr_die "${WWW_ROOT} is missing"
fi
for manifest in sitemap.txt redirect_map.json skipped_videos.json skipped_videos_summary.txt; do
  if [[ ! -f "${MIRROR_ROOT}/${manifest}" ]]; then
    echo "An incomplete mirror root must not be published; re-run the crawler" >&2
    echo "or point --mirror-root at a complete capture." >&2
    cr_die "crawl manifest missing: ${MIRROR_ROOT}/${manifest}"
  fi
done

# ---- 1a. Every page the crawl meant to read was read ---------------------------
#
# A URL whose fetch ran out of retries on a transient failure is marked visited
# and leaves nothing in the tree, so a capture that silently lacks a page looks
# exactly like a complete one. The crawler lists each such URL in
# transient_failures.txt, written at the end of every run and empty when nothing
# is owed; the list is the only record that can tell the two apart. A missing
# list is therefore not an empty one. One URL is never owed: the legacy site's
# search CGI answers every fetch with a server error and holds nothing a capture
# could keep.
TRANSIENT_LIST="${MIRROR_ROOT}/transient_failures.txt"
NEVER_OWED_RE='^https?://www\.footbag\.org/cgi-bin/htsearch([?#].*)?$'
if [[ ! -f "$TRANSIENT_LIST" ]]; then
  echo "The crawler writes transient_failures.txt at the end of every run, empty" >&2
  echo "when nothing is owed. Re-run the crawler or point --mirror-root at a" >&2
  echo "complete capture." >&2
  cr_die "REFUSING: ${TRANSIENT_LIST} is missing, so whether the crawl read every page is unknown. Nothing was uploaded."
fi
OWED_LIST="${WORK_DIR}/owed_urls.txt"
{ grep -v -e '^#' -e '^[[:space:]]*$' "$TRANSIENT_LIST" || [[ $? == 1 ]]; } \
  | { grep -Ev "$NEVER_OWED_RE" || [[ $? == 1 ]]; } > "$OWED_LIST" \
  || cr_die "could not read ${TRANSIENT_LIST}, so whether the crawl read every page is unknown"
OWED_COUNT="$(grep -c '' "$OWED_LIST" || [[ $? == 1 ]])"
if [[ "$OWED_COUNT" -gt 0 ]]; then
  echo "The crawl still owes a successful read of these URLs:" >&2
  head -20 "$OWED_LIST" | sed 's/^/  /' >&2
  if [[ "$OWED_COUNT" -gt 20 ]]; then
    echo "  ... and $((OWED_COUNT - 20)) more" >&2
  fi
  echo "Run the crawler's revisit pass until transient_failures.txt lists none," >&2
  echo "then publish again." >&2
  cr_die "REFUSING: the crawl still owes ${OWED_COUNT} URL(s) a successful read, so the capture is incomplete. Nothing was uploaded."
fi
CRAWL_GENERATED="$(sed -n '0,/^# Generated: /s/^# Generated: //p' "$TRANSIENT_LIST")"

# ---- 1b. Exclusion list ------------------------------------------------------
#
# The maintained list of paths the archive keeps locally but never serves. It is
# applied in two places that must agree: as sync exclusions, so the files are not
# uploaded, and against the unscanned-types refusal, so an excluded file is not
# something an operator is asked to accept. Applying it to only one of the two
# either publishes what the list forbids or demands an override for files that
# were never going to be uploaded.
EXCLUDE_PATTERNS=()
if [[ -f "$EXCLUSION_LIST" ]]; then
  while IFS= read -r line; do
    line="${line%%#*}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -n "$line" ]] && EXCLUDE_PATTERNS+=("$line")
  done < "$EXCLUSION_LIST"
fi

path_is_excluded() {
  local candidate="$1" pattern
  for pattern in ${EXCLUDE_PATTERNS+"${EXCLUDE_PATTERNS[@]}"}; do
    # shellcheck disable=SC2053  # glob match is the point
    [[ "$candidate" == $pattern || "${candidate##*/}" == $pattern ]] && return 0
  done
  return 1
}

if [[ ${#EXCLUDE_PATTERNS[@]} -gt 0 ]]; then
  echo "Exclusion list: ${#EXCLUDE_PATTERNS[@]} pattern(s) from ${EXCLUSION_LIST##*/}"
else
  echo "Exclusion list: none (${EXCLUSION_LIST##*/} absent or empty)"
fi

# ---- 2. Terraform-owned identifiers -----------------------------------------

TF_DIR="${REPO_ROOT}/terraform/${TARGET_ENV}"
# Terraform's own message is kept, so an unreadable state is reported as that
# rather than as an archive stack that was never applied.
TF_ERR="${WORK_DIR}/terraform_output.err"
tf_out() {
  "$TF_BIN" -chdir="$TF_DIR" output -raw "$1" 2>>"$TF_ERR"
}
BUCKET="$(tf_out archive_bucket_name)" || BUCKET=""
DIST_ID="$(tf_out archive_distribution_id)" || DIST_ID=""
if [[ -z "$BUCKET" || -z "$DIST_ID" ]]; then
  echo "The archive stack must be applied (enable_archive = true) and" >&2
  echo "'terraform -chdir=${TF_DIR} output archive_bucket_name' non-empty." >&2
  tf_said="$(grep -v '^[[:space:]]*$' "$TF_ERR" | tail -n 1 || [[ $? == 1 ]])"
  cr_die "archive terraform outputs are empty in ${TF_DIR}: ${tf_said:-terraform printed no error}"
fi

# ---- 2a. The crawl must still be the archive's source -------------------------
#
# Read before every gate that reads the capture and before anything reaches the
# bucket, so a publish after the cutover refuses in seconds rather than after
# minutes of verification. Fail closed: only the exact value "crawl" lets the
# run on. Both stacks keep the archive in us-east-1.
#
# Read a second time just before the sync (section 4b): the gates between the
# two reads, the capture verification above all, take minutes, and a switch to
# the bucket made meanwhile must stop the publish before --delete removes the
# edits it allows.
SOURCE_PARAM="/footbag/${TARGET_ENV}/archive-source"
SOURCE_ERR="${WORK_DIR}/archive_source.err"
require_crawl_source() {
  local archive_source source_said
  if archive_source="$("$AWS_BIN" ssm get-parameter --name "$SOURCE_PARAM" --region us-east-1 \
      --query Parameter.Value --output text "${AWS_ARGS[@]}" 2> "$SOURCE_ERR")"; then
    :
  else
    source_said="$(grep -v '^[[:space:]]*$' "$SOURCE_ERR" | tail -n 1 || [[ $? == 1 ]])"
    if [[ "$source_said" == *"(ParameterNotFound)"* ]]; then
      echo "The archive stack declares ${SOURCE_PARAM}; apply terraform/${TARGET_ENV}" >&2
      echo "so the parameter exists before publishing." >&2
      cr_die "REFUSING: ${SOURCE_PARAM} does not exist, so whether the crawl is still the archive's source is unknown. Nothing was uploaded."
    fi
    cr_die "REFUSING: could not read ${SOURCE_PARAM}, so whether the crawl is still the archive's source is unknown: ${source_said:-aws printed no message}. Nothing was uploaded."
  fi
  if [[ "$archive_source" != "crawl" ]]; then
    echo "The ${TARGET_ENV} archive bucket is now the source of truth (${SOURCE_PARAM}" >&2
    echo "reads '${archive_source}'). A publish would overwrite and delete the edits made" >&2
    echo "there. Change the archive with scripts/archive-edit.sh instead." >&2
    cr_die "REFUSING: the archive bucket is the source of truth, not the crawl (${SOURCE_PARAM} reads '${archive_source}'). Nothing was uploaded."
  fi
}
require_crawl_source
echo "Archive source: crawl (${SOURCE_PARAM}), so a publish is still the way the archive changes."

# ---- 3. Sanitization gate ----------------------------------------------------
#
# Both media checks judge only what the sync would upload, as the
# unscanned-types and sanitation gates below do: a file the exclusion list
# keeps out of the bucket is not published, so its missing sidecar or
# unconverted extension refuses nothing, and listing it is what the refusal
# tells the operator to do.

excluded_media=0
UNSANITIZED_LIST="${WORK_DIR}/unsanitized.txt"
: > "$UNSANITIZED_LIST"
while IFS= read -r -d '' media; do
  if path_is_excluded "${media#"${WWW_ROOT}/"}"; then
    excluded_media=$((excluded_media + 1))
    continue
  fi
  [[ -f "${media}.sanitized" ]] || printf '%s\n' "$media" >> "$UNSANITIZED_LIST"
done < <(find "$WWW_ROOT" -type f \( -iname '*.mp4' -o -iname '*.jpg' -o -iname '*.gif' \) -print0)
UNSANITIZED_COUNT="$(wc -l < "$UNSANITIZED_LIST")"

LEFTOVER_LIST="${WORK_DIR}/leftover_media.txt"
find "$WWW_ROOT" -type f \( -iname '*.jpeg' -o -iname '*.png' -o -iname '*.bmp' \
  -o -iname '*.tiff' -o -iname '*.tif' -o -iname '*.webp' -o -iname '*.mov' \
  -o -iname '*.avi' -o -iname '*.mkv' -o -iname '*.webm' -o -iname '*.wmv' \
  -o -iname '*.divx' -o -iname '*.mpg' -o -iname '*.mpeg' -o -iname '*.flv' \
  -o -iname '*.m4v' -o -iname '*.ogv' \) > "${LEFTOVER_LIST}.all" 2> "${WORK_DIR}/find.err" \
  || cr_die "could not read the whole mirror tree, so its media cannot be vouched for: $(tail -n 1 "${WORK_DIR}/find.err")"
: > "$LEFTOVER_LIST"
while IFS= read -r leftover; do
  if path_is_excluded "${leftover#"${WWW_ROOT}/"}"; then
    excluded_media=$((excluded_media + 1))
  else
    printf '%s\n' "$leftover" >> "$LEFTOVER_LIST"
  fi
done < "${LEFTOVER_LIST}.all"
if [[ "$excluded_media" -gt 0 ]]; then
  echo "Exclusion list: ${excluded_media} media file(s) are not published (${EXCLUSION_LIST##*/})."
fi
if [[ -s "$LEFTOVER_LIST" ]]; then
  echo "REFUSING: unconverted media extensions on disk (crawler leftovers);" >&2
  echo "a completed crawl holds only .mp4/.jpg/.gif. Re-run the crawler for:" >&2
  cat "$LEFTOVER_LIST" >&2
  cr_die "unconverted media extensions on disk (crawler leftovers): $(grep -c '' "$LEFTOVER_LIST") file(s)"
fi

if [[ "$UNSANITIZED_COUNT" -gt 0 ]]; then
  echo "REFUSING: ${UNSANITIZED_COUNT} media files lack their .sanitized sidecar" >&2
  echo "(unscanned bytes: the crawler never re-encoded them). Either re-run the" >&2
  echo "crawler so it does, or, if the archive should not serve them, add them to" >&2
  echo "${EXCLUSION_LIST##*/} and publish again:" >&2
  cat "$UNSANITIZED_LIST" >&2
  cr_die "${UNSANITIZED_COUNT} media files lack their .sanitized sidecar"
fi

# ---- 3a. Unrecognized file types ---------------------------------------------
#
# The two checks above know only about media. A file type in neither list is
# invisible to both, and to the crawler's re-encode as well: it is downloaded
# whole, never scanned, never marked, and published without anything having
# looked inside it. That is how a macro-enabled spreadsheet template and a
# 100 MB multi-part archive came to sit in a capture. The re-encode invariant
# exists for exactly those file classes, so anything outside the set below is
# named and refused rather than shipped quietly.
#
# The set is what the archive is made of: pages, the two image formats and the
# one video format the crawler converts to, stylesheets and their fonts,
# published documents, calendar exports and favicons.
#
# Plain text and PostScript are here because the legacy site published content
# in them and nothing else holds it. The text files are competition results,
# among them the full 1995 World Championships fields, which the results
# database records only down to third place. The PostScript files are the
# footbag panel patterns, printable at any size, which their own page tells the
# reader to prefer over the pictures beside them. Neither format can carry a
# macro or an embedded object, which is the reason word-processor and
# spreadsheet documents are withheld instead.
KNOWN_LIST="${WORK_DIR}/unknown_types.txt"
find "$WWW_ROOT" -type f \
  ! -iname '*.html' ! -iname '*.htm' ! -iname '*.jpg' ! -iname '*.gif' \
  ! -iname '*.mp4' ! -iname '*.css' ! -iname '*.pdf' ! -iname '*.ics' \
  ! -iname '*.ttf' ! -iname '*.eot' ! -iname '*.woff' ! -iname '*.woff2' \
  ! -iname '*.ico' ! -iname '*.sanitized' ! -iname '*.txt' ! -iname '*.ps' \
  > "${KNOWN_LIST}.all" 2> "${WORK_DIR}/find.err" \
  || cr_die "could not read the whole mirror tree, so its file types cannot be vouched for: $(tail -n 1 "${WORK_DIR}/find.err")"
# A path the exclusion list keeps out of the bucket is not a file anyone has to
# accept: it is not being published. Dropping them here is what stops the
# refusal from demanding an override for files the sync will never upload.
: > "$KNOWN_LIST"
excluded_unknown=0
while IFS= read -r candidate; do
  rel_candidate="${candidate#"${WWW_ROOT}/"}"
  if path_is_excluded "$rel_candidate"; then
    excluded_unknown=$((excluded_unknown + 1))
  else
    printf '%s\n' "$candidate" >> "$KNOWN_LIST"
  fi
done < "${KNOWN_LIST}.all"
if [[ "$excluded_unknown" -gt 0 ]]; then
  echo "Exclusion list: ${excluded_unknown} unscanned file(s) are not published (${EXCLUSION_LIST##*/})."
fi
UNKNOWN_COUNT="$(wc -l < "$KNOWN_LIST")"
if [[ "$UNKNOWN_COUNT" -gt 0 ]]; then
  echo "REFUSING: ${UNKNOWN_COUNT} files of types nothing has scanned." >&2
  echo "Neither the crawler's re-encode nor the checks above look at these." >&2
  echo "The capture holds only what the archive serves, so these files mean the" >&2
  echo "capture was not settled. Settle it, which strips every type the archive" >&2
  echo "does not serve and settles the pages that linked it:" >&2
  echo "    bash legacy_data/legacy_mirror/create_mirror.sh --settle-for-publication-only" >&2
  echo "A group file that should be kept rather than dropped needs a ruling first," >&2
  echo "in PLACEMENT_RULINGS.csv in the private custody folder." >&2
  echo "A type a browser does display but nothing scanned means the capture needs" >&2
  echo "fixing, not this list." >&2
  cat "$KNOWN_LIST" >&2
  cr_die "${UNKNOWN_COUNT} files of types nothing has scanned"
fi

# ---- 3b. Static-archive sanitization gate ------------------------------------
#
# The crawler sanitizes every page it writes, but a tree can predate that work
# or come from an interrupted run, and none of these defects are visible in a
# sync listing. Each check names a specific, remembered failure:
#
#   Admin-only marker: the legacy templates tag fields shown only to an
#   administrator. A crawl run under an elevated account captures members' home
#   phone numbers and street addresses; publishing that exposes them to every
#   member who can read the archive.
#   Script tag: a frozen archive runs nothing, and the go-live readiness
#   statement says the capture carries no JavaScript. Third-party script
#   references are also insecure content and outbound callouts.
#   Missing character set: served without one, browsers fall back to a legacy
#   encoding and every accented name in the archive turns to mojibake.
#   Absolute legacy-host URL in a stylesheet: resolves only while the old host
#   still answers, is refused as insecure content over TLS, and breaks for good
#   at shutdown.

sanitation_fail=0
# Every sanitation gate below judges only what the publish would actually
# upload. A file the exclusion list keeps out of the bucket cannot leak or break
# anything for a reader, so holding the publish over it refuses a release for a
# file that is not in it. The count of what was skipped is printed rather than
# quietly dropped, so an exclusion list that has grown broad enough to be hiding
# real problems is visible.
report_offenders() {
  local label="$1" listing="$2"
  local published="${listing}.published"
  local count skipped=0 offender rel_offender
  : > "$published"
  if [[ -f "$listing" ]]; then
    while IFS= read -r offender; do
      [[ -n "$offender" ]] || continue
      rel_offender="${offender#"${WWW_ROOT}/"}"
      if path_is_excluded "$rel_offender"; then
        skipped=$((skipped + 1))
      else
        printf '%s\n' "$offender" >> "$published"
      fi
    done < "$listing"
  fi
  if [[ "$skipped" -gt 0 ]]; then
    echo "  (${skipped} file(s) ${label}, not published, so not counted)"
  fi
  count="$(grep -c '' "$published" || [[ $? == 1 ]])"
  if [[ "$count" -gt 0 ]]; then
    echo "REFUSING: ${count} file(s) ${label}." >&2
    head -10 "$published" >&2
    [[ "$count" -gt 10 ]] && echo "  ... and $((count - 10)) more" >&2
    cr_error "${count} file(s) ${label}"
    sanitation_fail=1
  fi
}

# gate_grep <out> <grep args...>
# A grep over the tree whose no-match (exit 1) is the healthy answer. One that
# could not read the tree (exit 2) refuses the publish with grep's own message:
# a sanitation check that could not look is not one that found nothing.
gate_grep() {
  local out="$1" rc=0
  shift
  grep "$@" > "$out" 2> "${WORK_DIR}/grep.err" || rc=$?
  if (( rc > 1 )); then
    cr_error "a sanitation check could not read the tree (grep exit ${rc}): $(tail -n 1 "${WORK_DIR}/grep.err")"
    sanitation_fail=1
  fi
}

ADMIN_MARKED="${WORK_DIR}/admin_marked.txt"
gate_grep "$ADMIN_MARKED" -rl --include='*.html' 'class="admin"' "$WWW_ROOT"
report_offenders "still carry admin-only contact fields" "$ADMIN_MARKED"

SCRIPTED="${WORK_DIR}/scripted.txt"
gate_grep "$SCRIPTED" -rliE '<script[ >]' --include='*.html' "$WWW_ROOT"
report_offenders "still carry a script tag" "$SCRIPTED"

# The charset check applies to HTML. Some captured files are XML stored under a
# .html name: the microsites' RSS feeds and WordPress JSON endpoints, which the
# crawler saves at the path their URL gives it. They carry an XML declaration
# instead of an HTML one and always will, so holding them to the HTML rule would
# refuse every publish for good, and the advice below would send an operator to
# re-run a crawler that cannot change them. They are identified by their own
# first line rather than by path, so a real page can never be waved through.
XML_UNDER_HTML="${WORK_DIR}/xml_under_html.txt"
gate_grep "${XML_UNDER_HTML}.raw" -rn --include='*.html' -m1 -E '^<\?xml' "$WWW_ROOT"
{ grep -F ':1:<?xml' "${XML_UNDER_HTML}.raw" || [[ $? == 1 ]]; } \
  | sed 's/:1:<?xml.*$//' | sort -u > "$XML_UNDER_HTML"

NO_CHARSET="${WORK_DIR}/no_charset.txt"
NO_CHARSET_ALL="${WORK_DIR}/no_charset_all.txt"
gate_grep "$NO_CHARSET_ALL" -rLi 'charset' --include='*.html' "$WWW_ROOT"
if [[ -s "$XML_UNDER_HTML" ]]; then
  grep -xvFf "$XML_UNDER_HTML" "$NO_CHARSET_ALL" > "$NO_CHARSET" || [[ $? == 1 ]]
  echo "Charset check: $(grep -c '' "$XML_UNDER_HTML") XML file(s) stored under an .html name exempted."
else
  cp "$NO_CHARSET_ALL" "$NO_CHARSET"
fi
report_offenders "declare no character set" "$NO_CHARSET"

STALE_CSS="${WORK_DIR}/stale_css.txt"
gate_grep "$STALE_CSS" -rl --include='*.css' 'http://www.footbag.org/' "$WWW_ROOT"
report_offenders "are stylesheets addressing the legacy host" "$STALE_CSS"

if [[ "$sanitation_fail" -ne 0 ]]; then
  echo "" >&2
  echo "Re-run the crawler over this tree so its sanitization passes apply, then" >&2
  echo "publish again. These are not overridable: each one leaks or breaks." >&2
  cr_die "the sanitization gate refused the capture; nothing was uploaded"
fi
echo "Sanitization gate: no admin-only fields, scripts, missing charsets, or legacy-host stylesheet URLs."

# ---- 3c. Independent verification of the finished tree -----------------------
#
# Everything above is this script's own reading of the capture, and it can only
# refuse what it was written to look for. The mirror's verifier reads the same
# tree against the rules the crawler itself holds, so a rule that changes there
# cannot leave a stale copy passing here. It runs last among the source gates
# because it parses every page: the cheap refusals get to fail first.
#
# A skipped check is not a passed check. The excluded-surface and personal-detail
# checks each depend on an input the operator supplies, and when one is missing
# the verifier reports the skip and carries on to a green summary, which is
# precisely the shape of a verification that looks complete while checking less
# than it claims. Those two stand between a reader and material no reader may
# see, so a skip in either refuses the publish. Other checks may legitimately
# skip on a capture that predates what they read; those do not hold the publish,
# but each is listed as a warning in the closing report.
if [[ ! -f "$TREE_VERIFIER" ]]; then
  echo "A publish is not allowed to skip verification of the tree it ships." >&2
  cr_die "the mirror verifier is missing: ${TREE_VERIFIER}"
fi
VERIFY_OUT="${WORK_DIR}/verify_tree.txt"
echo "Verifying the capture with ${TREE_VERIFIER##*/}; this reads every page ..."
if ! bash "$TREE_VERIFIER" --mirror "$MIRROR_ROOT" 2>&1 | tee "$VERIFY_OUT"; then
  echo "" >&2
  echo "Fix the capture (re-run the crawler over it) and publish again." >&2
  cr_harvest --errors '^[[:space:]]*FAIL[[:space:]]|^Error:' --warnings '' "mirror verifier" "$VERIFY_OUT"
  cr_die "REFUSING: the capture did not pass verification. Nothing was uploaded."
fi
cr_harvest --errors '' --warnings '^[[:space:]]*SKIP[[:space:]]' "mirror verifier" "$VERIFY_OUT"
SKIPPED_GUARDS="$(grep -E '^[[:space:]]*SKIP[[:space:]]+(no excluded surface survived|no personal detail of the account owner)' "$VERIFY_OUT" || [[ $? == 1 ]])"
if [[ -n "$SKIPPED_GUARDS" ]]; then
  echo "" >&2
  echo "REFUSING: verification skipped a check that guards what a reader must" >&2
  echo "never see. Supply what it names below and publish again; a check that" >&2
  echo "did not run is not a check that passed:" >&2
  printf '%s\n' "$SKIPPED_GUARDS" >&2
  cr_die "verification skipped a check that guards what a reader must never see"
fi
echo "Capture verification: passed, with both privacy checks run rather than skipped."

# ---- 4. Totals before --------------------------------------------------------

SRC_COUNT="$(find "$WWW_ROOT" -type f ! -name '*.sanitized' | wc -l)"
SRC_BYTES="$(find "$WWW_ROOT" -type f ! -name '*.sanitized' -printf '%s\n' | { total=0; while read -r n; do total=$((total + n)); done; echo "$total"; })"
echo "Source: ${SRC_COUNT} files, ${SRC_BYTES} bytes (sidecars excluded)"

# ---- 4a. Production confirmation ----------------------------------------------
#
# Here, after every source gate and before the first call to AWS, so the operator
# confirms a capture that has already passed and nothing reaches the bucket
# unconfirmed. A dry run changes nothing and asks nothing.
if [[ "$TARGET_ENV" == "production" && "$DRY_RUN" -eq 0 ]]; then
  echo ""
  echo "About to publish to PRODUCTION:"
  echo "  source        ${WWW_ROOT} (${SRC_COUNT} files)"
  echo "  bucket        s3://${BUCKET}, keys absent from the source DELETED"
  echo "  distribution  ${DIST_ID}, the whole cache invalidated (/*)"
  echo "What the public archive serves is replaced by this capture."
  if ! confirm_from_tty "Type APPLY to publish to production: " "APPLY"; then
    cr_die "Not confirmed; nothing was uploaded, deleted, or invalidated."
  fi
fi

# ---- 4b. The crawl is still the source, read again ------------------------------
require_crawl_source

# The listing before the sync feeds only the progress estimate and the dry run's
# reconciliation preview; the post-publish checks that gate the invalidation take
# their own listing after the sync. So a failed listing here is a warning with
# AWS's message, never a silent empty bucket. An empty bucket answers non-zero
# too, which the warning says.
BUCKET_LISTING="${WORK_DIR}/bucket_before.txt"
BUCKET_LISTED=1
if ! "$AWS_BIN" s3 ls "s3://${BUCKET}" --recursive "${AWS_ARGS[@]}" > "$BUCKET_LISTING" 2> "${WORK_DIR}/ls_before.err"; then
  BUCKET_LISTED=0
  ls_said="$(grep -v '^[[:space:]]*$' "${WORK_DIR}/ls_before.err" | tail -n 1 || [[ $? == 1 ]])"
  cr_warn "the bucket listing before the sync failed, so the progress estimate and any reconciliation preview are unreliable (an empty bucket also answers this way): ${ls_said:-aws printed no message}"
fi
echo "Bucket before: $(wc -l < "$BUCKET_LISTING") objects"

# ---- 5. Sync -----------------------------------------------------------------

# How aws s3 sync reports a problem on a line of its own: a transfer that
# failed, a fatal error, or a file it skipped with a warning.
SYNC_ERRORS='^(upload|download|copy|delete) failed:|^fatal error:'
SYNC_WARNINGS='^warning:'
SYNC_ARGS=(
  s3 sync "${WWW_ROOT}/" "s3://${BUCKET}/"
  --exclude "*.sanitized"
  --exclude "_gate/*"
  --exclude "_capture/*"
)
# The maintained list, applied to the upload so an excluded file is never sent.
# It cannot also drive removal: aws s3 sync applies --exclude to the bucket
# listing as well as to the source, so a key one of these patterns matches is
# invisible to --delete, and the same line that keeps a file out of the bucket
# pins whatever an earlier publish already put there. Clearing those is the
# reconciliation pass below.
for pattern in ${EXCLUDE_PATTERNS+"${EXCLUDE_PATTERNS[@]}"}; do
  SYNC_ARGS+=(--exclude "$pattern")
done
# No --size-only: it never uploads an edit that keeps a file's byte length, so
# the archive would go on serving the old page. The default comparison (size and
# modification time) is already a delta, because the mirror crawler gives every
# file it did not change back its original modification time.
SYNC_ARGS+=(
  --delete
  --no-progress
)
# The set of keys this publish means the bucket to hold: every source file that
# is not a sidecar and not excluded. Deletion is decided against this rather
# than delegated to the sync, because the sync cannot see an excluded key.
#
# The same pass records each intended file's size and whole-second modification
# time, the two things the sync compares, and the capture identity is the
# SHA-256 of those lines sorted bytewise. It changes whenever the sync would
# upload or delete a file, without reading the video bytes again.
INTENDED_KEYS="${WORK_DIR}/intended_keys.txt"
IDENTITY_LINES="${WORK_DIR}/identity_lines.txt"
: > "$INTENDED_KEYS"
: > "$IDENTITY_LINES"
find "$WWW_ROOT" -type f ! -name '*.sanitized' -printf '%P\t%s\t%T@\n' > "${WORK_DIR}/source_files.txt"
while IFS=$'\t' read -r rel_key src_size src_mtime; do
  if ! path_is_excluded "$rel_key"; then
    printf '%s\n' "$rel_key" >> "$INTENDED_KEYS"
    printf '%s\t%s\t%s\n' "$rel_key" "$src_size" "${src_mtime%%.*}" >> "$IDENTITY_LINES"
  fi
done < "${WORK_DIR}/source_files.txt"
LC_ALL=C sort -o "$INTENDED_KEYS" "$INTENDED_KEYS"
LC_ALL=C sort -o "$IDENTITY_LINES" "$IDENTITY_LINES"
CAPTURE_IDENTITY="$(sha256sum < "$IDENTITY_LINES" | cut -d' ' -f1)"
CAPTURE_FILES="$(grep -c '' "$IDENTITY_LINES" || [[ $? == 1 ]])"
IDENTITY_FILE="${WORK_DIR}/identity.txt"
printf 'capture %s\nfiles %s\ncrawl-generated %s\n' \
  "$CAPTURE_IDENTITY" "$CAPTURE_FILES" "${CRAWL_GENERATED:-unknown}" > "$IDENTITY_FILE"
echo "Capture identity: ${CAPTURE_IDENTITY} (${CAPTURE_FILES} files, crawl generated ${CRAWL_GENERATED:-unknown})"

# Keys present in the bucket that the intended set does not name. _gate/ holds
# the two Terraform-owned pages and _capture/ the capture identity, written by
# this script after the sync; neither is ever a candidate.
stale_keys_from() {
  local listing="$1" out="$2"
  # An empty listing (a first publish) leaves grep nothing to print, which is
  # its exit 1 and not a failure.
  sed -E 's/^[0-9-]+ [0-9:]+ +[0-9]+ //' "$listing" \
    | { grep -Ev '^(_gate|_capture)/' || [[ $? == 1 ]]; } \
    | LC_ALL=C sort > "${WORK_DIR}/bucket_keys.txt"
  comm -23 "${WORK_DIR}/bucket_keys.txt" "$INTENDED_KEYS" > "$out"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "DRY RUN (--dry-run): listing what a publish would change."
  "$AWS_BIN" "${SYNC_ARGS[@]}" --dryrun "${AWS_ARGS[@]}" 2>&1 | tee "${WORK_DIR}/dryrun.txt" | tail -20
  echo "Dry-run change count: $(wc -l < "${WORK_DIR}/dryrun.txt")"
  # Only the tail is shown, so a problem the sync printed earlier is read here.
  cr_harvest --errors "$SYNC_ERRORS" --warnings "$SYNC_WARNINGS" "s3 sync (dry run)" "${WORK_DIR}/dryrun.txt"
  stale_keys_from "$BUCKET_LISTING" "${WORK_DIR}/stale_dry.txt"
  STALE_DRY="$(wc -l < "${WORK_DIR}/stale_dry.txt")"
  if [[ "$BUCKET_LISTED" -eq 0 ]]; then
    echo "Reconciliation: not previewed; the bucket could not be listed."
    cr_unproved "which stale keys a real run would remove (the bucket could not be listed)"
  elif [[ "$STALE_DRY" -gt 0 ]]; then
    echo "Reconciliation: ${STALE_DRY} key(s) in the bucket that this publish does not"
    echo "intend and the sync cannot reach; a real run removes them:"
    head -20 "${WORK_DIR}/stale_dry.txt"
    if [[ "$STALE_DRY" -gt 20 ]]; then
      echo "  ... and $((STALE_DRY - 20)) more"
    fi
  else
    echo "Reconciliation: nothing stale; the bucket holds only intended keys."
  fi
  echo "DRY RUN complete; nothing was uploaded, deleted, or invalidated."
  cr_proved "the capture passed every source gate (dry run)"
  cr_unproved "the publish itself, the post-publish checks and the edge proof (dry run)"
  cr_finish
fi

# Video is nearly all of the bytes a publish moves, and on a first upload it
# runs for hours. The sync prints one line per finished operation, which is tens
# of thousands of page lines that say nothing about pace, so the terminal gets
# the videos instead: each one as it lands, with the bytes done, the rate since
# the first video started and the time left. Everything else is counted and
# summarized now and then, and every line still goes to the log the later
# steps read.
#
# The videos expected are the ones the bucket lacks at the same size. A video
# the sync re-sends only for a newer modification time is not foreseen, so the
# counter can pass the expected total; it is an estimate, and says so.
declare -A VIDEO_SIZE=()
find "$WWW_ROOT" -type f -iname '*.mp4' -printf '%P\t%s\n' \
  | LC_ALL=C sort > "${WORK_DIR}/videos_local.txt"
while IFS=$'\t' read -r video_key video_bytes; do
  VIDEO_SIZE["$video_key"]="$video_bytes"
done < "${WORK_DIR}/videos_local.txt"
sed -nE 's/^[0-9-]+ [0-9:]+ +([0-9]+) (.*\.[mM][pP]4)$/\2\t\1/p' "$BUCKET_LISTING" \
  | LC_ALL=C sort > "${WORK_DIR}/videos_bucket.txt"
VIDEO_TOTAL=0
VIDEO_TOTAL_BYTES=0
while IFS=$'\t' read -r video_key video_bytes; do
  VIDEO_TOTAL=$((VIDEO_TOTAL + 1))
  VIDEO_TOTAL_BYTES=$((VIDEO_TOTAL_BYTES + video_bytes))
done < <(LC_ALL=C comm -23 "${WORK_DIR}/videos_local.txt" "${WORK_DIR}/videos_bucket.txt")

format_gb() {
  local tenths=$(( $1 / 100000000 ))
  printf '%d.%d GB' $((tenths / 10)) $((tenths % 10))
}

format_duration() {
  local seconds="$1"
  if [[ "$seconds" -ge 3600 ]]; then
    printf '%dh%02dm' $((seconds / 3600)) $((seconds % 3600 / 60))
  else
    printf '%dm' $(( (seconds + 59) / 60 ))
  fi
}

# Reads the sync's output, writes every line to the log, and prints the video
# progress. Time comes from the printf builtin rather than date: this runs once
# per operation, and a fork per page would slow the reader on a full publish.
report_sync_progress() {
  local log="$1" line key now others=0 videos=0 bytes=0 since=0 last_line=0
  local rate_tenths eta
  printf -v last_line '%(%s)T' -1
  while IFS= read -r line; do
    printf '%s\n' "$line" >&3
    printf -v now '%(%s)T' -1
    key="${line##* to s3://"${BUCKET}"/}"
    if [[ "$line" == upload:* && "${key,,}" == *.mp4 ]]; then
      # The first video started no later than the line before it finished.
      [[ "$videos" -eq 0 ]] && since="$last_line"
      videos=$((videos + 1))
      bytes=$((bytes + ${VIDEO_SIZE["$key"]:-0}))
      rate_tenths=$(( bytes * 10 / ((now - since) > 0 ? (now - since) : 1) / 1000000 ))
      eta="?"
      if [[ "$bytes" -gt 0 && "$VIDEO_TOTAL_BYTES" -gt "$bytes" ]]; then
        eta="$(format_duration $(( (VIDEO_TOTAL_BYTES - bytes) * (now - since) / bytes )))"
      fi
      printf '  video %d of about %d  %s of %s  %d.%d MB/s  %s left  %s\n' \
        "$videos" "$VIDEO_TOTAL" "$(format_gb "$bytes")" "$(format_gb "$VIDEO_TOTAL_BYTES")" \
        $((rate_tenths / 10)) $((rate_tenths % 10)) "$eta" "$key"
    else
      others=$((others + 1))
      if [[ $((others % 2000)) -eq 0 ]]; then
        echo "  ${others} page, image and delete operations so far"
      fi
    fi
    last_line="$now"
  done 3> "$log"
}

echo "Applying sync to s3://${BUCKET} ..."
echo "Videos to upload: about ${VIDEO_TOTAL}, $(format_gb "$VIDEO_TOTAL_BYTES")"
SYNC_START="$(date +%s)"
# The terminal shows only the videos, so every problem line the sync printed is
# read back from its log into the closing report.
sync_rc=0
"$AWS_BIN" "${SYNC_ARGS[@]}" "${AWS_ARGS[@]}" 2>&1 | report_sync_progress "${WORK_DIR}/sync.txt" || sync_rc=$?
cr_harvest --errors "$SYNC_ERRORS" --warnings "$SYNC_WARNINGS" "s3 sync" "${WORK_DIR}/sync.txt"
if [[ "$sync_rc" -ne 0 ]]; then
  cr_die "the sync exited ${sync_rc}; NOT invalidating. The sync is safe to repeat: re-run once the cause in the lines above is fixed."
fi
SYNC_SECONDS="$(( $(date +%s) - SYNC_START ))"
echo "Sync complete in ${SYNC_SECONDS}s: $(wc -l < "${WORK_DIR}/sync.txt") operations"

# ---- 5a. Reconcile what the sync could not reach ------------------------------
#
# Runs against a listing taken after the sync, so it sees the bucket the sync
# actually left and never re-deletes what the sync already removed. A key here
# is one an exclusion pattern now matches that an earlier publish had uploaded:
# adding a pattern is what makes it stale, and this is what makes adding one
# take effect on the bucket rather than only on the next upload.
RECONCILE_LISTING="${WORK_DIR}/bucket_reconcile.txt"
"$AWS_BIN" s3 ls "s3://${BUCKET}" --recursive "${AWS_ARGS[@]}" > "$RECONCILE_LISTING" \
  || cr_die "stopped at the reconciliation: the bucket could not be listed after the sync; NOT invalidating. Safe to re-run."
STALE_KEYS="${WORK_DIR}/stale_keys.txt"
stale_keys_from "$RECONCILE_LISTING" "$STALE_KEYS"
STALE_COUNT="$(wc -l < "$STALE_KEYS")"
if [[ "$STALE_COUNT" -gt 0 ]]; then
  echo "Reconciliation: removing ${STALE_COUNT} key(s) the sync cannot reach."
  while IFS= read -r stale_key; do
    [[ -z "$stale_key" ]] && continue
    echo "  removing: ${stale_key}"
    "$AWS_BIN" s3 rm "s3://${BUCKET}/${stale_key}" "${AWS_ARGS[@]}" >/dev/null \
      || cr_die "stopped at the reconciliation: ${stale_key} could not be removed; NOT invalidating. Safe to re-run."
  done < "$STALE_KEYS"
else
  echo "Reconciliation: nothing stale; the bucket holds only intended keys."
fi

# ---- 6. Post-sync verification -----------------------------------------------

fail=0
for key in index.html _gate/denied.html _gate/not-found.html; do
  if ! "$AWS_BIN" s3api head-object --bucket "$BUCKET" --key "$key" "${AWS_ARGS[@]}" >/dev/null 2> "${WORK_DIR}/head.err"; then
    cr_error "expected key missing after sync: ${key}: $(tail -n 1 "${WORK_DIR}/head.err")"
    fail=1
  fi
done
# The reconciliation listing already describes the post-sync bucket, so a fresh
# one is only needed when that pass actually removed something. Listing walks
# every key, which on a tree this size costs minutes rather than seconds, and
# the steady state removes nothing.
AFTER_LISTING="${WORK_DIR}/bucket_after.txt"
if [[ "$STALE_COUNT" -gt 0 ]]; then
  "$AWS_BIN" s3 ls "s3://${BUCKET}" --recursive "${AWS_ARGS[@]}" > "$AFTER_LISTING"
else
  cp "$RECONCILE_LISTING" "$AFTER_LISTING"
fi
echo "Bucket after: $(wc -l < "$AFTER_LISTING") objects"
if grep -q '\.sanitized$' "$AFTER_LISTING"; then
  cr_error ".sanitized sidecar keys present in the bucket"
  fail=1
fi
for manifest in sitemap.txt redirect_map.json skipped_videos.json skipped_videos_summary.txt; do
  # A here-string, not a pipe into `grep -q`. The listing is tens of thousands of
  # lines and these keys sort into the middle of it, so grep found the leak, exited,
  # closed the pipe, and awk died on SIGPIPE with most of the listing still to
  # write; `pipefail` then made that the answer to the `if`. The check failed in
  # exactly the case it exists for, reliably rather than occasionally, and the
  # publish went on to invalidate the CDN and serve a manifest that carries the
  # crawling workstation's filesystem paths.
  if grep -qx "$manifest" <<< "$(awk '{print $4}' "$AFTER_LISTING")"; then
    cr_error "crawl manifest published to the bucket root: ${manifest}"
    fail=1
  fi
done
if [[ "$fail" -ne 0 ]]; then
  cr_die "PUBLISH FAILED verification; NOT invalidating. Investigate before re-running."
fi
cr_proved "the bucket holds the landing page and both gate pages, and no sidecar or crawl manifest"

# ---- 6a. Capture identity --------------------------------------------------------
#
# Written only once the bucket has passed its checks and before the invalidation,
# so the record never names a capture the bucket does not hold, and the edge
# proof below reads this publish's record through the distribution. It holds the
# identity, the file count and the crawl's own timestamp, nothing else.
"$AWS_BIN" s3 cp "$IDENTITY_FILE" "s3://${BUCKET}/_capture/identity.txt" \
  --content-type "text/plain; charset=utf-8" "${AWS_ARGS[@]}" >/dev/null 2> "${WORK_DIR}/identity.err" \
  || cr_die "stopped before the invalidation: the capture identity could not be recorded; NOT invalidating. Safe to re-run: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/identity.err" | tail -n 1 || [[ $? == 1 ]])"
echo "Capture identity recorded at _capture/identity.txt"

# ---- 7. Invalidation ---------------------------------------------------------

INVALIDATION_ID="$("$AWS_BIN" cloudfront create-invalidation --distribution-id "$DIST_ID" \
  --paths "/*" --query 'Invalidation.Id' --output text "${AWS_ARGS[@]}")" \
  || cr_die "stopped at the invalidation: the bucket is published and verified, but the CDN may still serve the old copy. Safe to re-run."
echo "Invalidation created: ${INVALIDATION_ID} (distribution ${DIST_ID})"

# The edge proof reads through the cache, so it waits for the invalidation to
# finish; run while it is in progress, it reads the capture served before.
echo "Waiting for invalidation ${INVALIDATION_ID} to complete ..."
if ! "$AWS_BIN" cloudfront wait invalidation-completed --distribution-id "$DIST_ID" \
    --id "$INVALIDATION_ID" "${AWS_ARGS[@]}" > "${WORK_DIR}/wait.txt" 2>&1; then
  echo "Once it completes, run scripts/verify-archive-edge.sh --target ${TARGET_ENV}." >&2
  cr_die "invalidation ${INVALIDATION_ID} on distribution ${DIST_ID} did not report completed: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/wait.txt" | tail -n 1 || [[ $? == 1 ]]). Wait again with: aws cloudfront wait invalidation-completed --distribution-id ${DIST_ID} --id ${INVALIDATION_ID}"
fi

# ---- 8. Edge verification ----------------------------------------------------
#
# Always. A sync and an invalidation that both report success still leave the
# question a publish exists to answer: can a member actually read the archive
# through the distribution. Only a signed fetch answers it, so it is part of
# publishing rather than something to remember to ask for.

# Delegate to the edge-proof script rather than carrying a second copy of the
# cookie-signing logic: one implementation of the signing means a change to
# the policy shape cannot leave the two disagreeing.
EDGE_ARGS=(--target "$TARGET_ENV" --signing-key "$SIGNING_KEY")
[[ -n "$AWS_PROFILE_ARG" ]] && EDGE_ARGS+=(--profile "$AWS_PROFILE_ARG")
EDGE_ARGS+=(--expect-capture "$CAPTURE_IDENTITY")
if ! bash "$EDGE_VERIFIER" "${EDGE_ARGS[@]}"; then
  echo "If the invalidation just ran, the edge may still be settling; retry" >&2
  echo "before investigating." >&2
  cr_die "edge verification failed after publish"
fi
cr_proved "a member's signed request reads the archive through the distribution"

echo "PUBLISH: ${TARGET_ENV} archive publish complete (${SRC_COUNT} source files, sync ${SYNC_SECONDS}s, invalidation ${INVALIDATION_ID})"
cr_finish
