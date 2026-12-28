#!/usr/bin/env bash
# archive-edit.sh
#
# The one way the legacy archive changes once its bucket is the source of
# truth. Nothing re-crawls the old site after the cutover and the publisher
# refuses, so a correction (a page fixed, a photograph replaced, a file
# withdrawn) is pulled from the bucket, edited on the workstation, checked, and
# pushed back key by key, each write conditional on the bucket still holding
# exactly what was pulled. Every push writes a report of the versions it
# replaced, and a rollback puts those versions back.
#
# Modes, one per run:
#   publish
#            Everything you changed in one command. Edit any page in place in
#            ~/footbag-project-dev/private/archive-copy, the copy
#            scripts/fetch-archive-copy.sh brings up to date; a page is at the same
#            path as its address in the archive (its front page is index.html
#            there). Every file edited or added since it was downloaded is compared
#            with the live archive; those that differ are checked, every changed
#            line is shown, a typed APPLY is asked for, they are written, and all of
#            them are proved served. One bad file stops the whole set before
#            anything is written. A file at an address the archive does not hold is
#            listed as NEW and added. Hidden files you added and an editor's own
#            files (~, .bak, .swp) are left out and listed; a link, or a kind of
#            file the archive never serves, is refused. A file missing from the copy
#            withdraws nothing. After a proved production publish the pages stay in
#            the copy, now counted as published, and what was published is also kept
#            beside its undo report; after staging they still wait for production.
#            Nothing is asked about the download, because the fetched
#            pages are only compared and are deleted from this computer at the end;
#            the undo report is kept. When a live page changed after it was
#            downloaded, the run names it before anything is written, because the
#            file may then put back something that was removed. Running the same
#            publish again finishes one that was stopped: a file already live is
#            refreshed and proved.
#   publish  --key K --file F
#            The same for one file kept anywhere, which is read and never moved. K
#            must be a page or file the archive already holds. The live page is
#            compared with what the copy's record says was last downloaded and with
#            what this computer published, and named when it is neither.
#   pull    --prefix P | --keys FILE  --dest DIR
#            Download the current objects into DIR/tree and record, per key,
#            the ETag, VersionId, size and content hash in DIR/state/ledger.tsv,
#            plus the whole bucket's key listing for the link check. DIR must
#            be absent or empty (or an unfinished pull of the same selection,
#            which is resumed); it is created mode 700 and may not sit inside
#            the repository, because the archive holds members' contact details.
#   preview  --dest DIR
#            Print the command that serves DIR/tree on 127.0.0.1 in the
#            foreground, for reading the edited pages in a browser.
#   check    --dest DIR [--delete-list FILE]
#            Judge the files added or changed since the pull with
#            check-archive-pages.py, re-encode every added or changed mp4
#            through the platform's own video transcode (refused unless the PATH
#            ffmpeg is production's pinned release) and every jpg and gif
#            through the pinned ffmpeg, and record a check stamp of the content hashes. A pulled
#            file missing from the tree must be on the delete list, and every
#            listed key must have been pulled and removed from the tree.
#   push     --dest DIR [--delete-list FILE]
#            Write the checked changes: changed keys with --if-match on the
#            pulled ETag, new keys with --if-none-match '*', listed deletes with
#            --if-match, each Content-Type from a fixed table. Then invalidate
#            exactly the changed paths and run the edge proof. The versions
#            replaced are written to DIR/state/push-<time>.tsv: what is about to be
#            written before each write, and what was written after it, so a run
#            stopped between the two can still be undone.
#            Before anything is written, every changed line is shown against the
#            version it replaces.
#            A written key stays listed in DIR/state/invalidation-pending.txt
#            until its invalidation and the edge proof both pass, so a push
#            stopped or failed after its writes is finished by pushing again,
#            even when nothing is left to write.
#   rollback --report FILE
#            Only when every key in a push report still has the content that push
#            gave it, or already has the content from before it (any other content
#            refuses the whole rollback, with nothing restored, unless the bucket's
#            history shows the push stopped before writing that key, which is then
#            left alone): copy the replaced
#            version back, or for a key the push created, delete it (a delete
#            marker, so the pushed version stays recoverable), or for a key the push
#            deleted, restore the deleted version. Then invalidate and run the edge
#            proof. Content decides, never the version id a push left, so two
#            pushes of one page can be undone in turn. Each key is listed beside the
#            report before it is restored and stays listed until its invalidation
#            and the edge proof pass, so running the same rollback again finishes a
#            stopped one.
#
# A write whose answer is lost is read back, never assumed refused. The CLI
# retries a call that timed out, so a first try that landed meets its own retry
# as a refusal; recorded as refused, the edit would be live with no report row,
# and a rollback would find nothing to undo. So after any failed put, delete or
# rollback copy, the key is read back. A put landed when the key's ETag is the
# file's MD5, which it is for a single-part put under the bucket's AES256
# encryption; a delete landed when the key reads absent; a rollback landed when
# the key holds the ETag of the version it was rolling back to. Each landed write
# is recorded as if its answer had arrived, and the run goes on. Any other
# read-back is a refusal, and a read-back that itself fails is reported as an
# unknown outcome; both stop the run. A push that recorded no write says so.
#
# What it refuses:
#   - push and rollback unless /footbag/<env>/archive-source reads exactly
#     "bucket" (before the switch nothing changes the bucket, and the
#     publisher refuses every run);
#   - push unless the current tree matches the stamp the last passing check
#     wrote, file by file and delete list included;
#   - any key under _gate/, which holds the Terraform-owned refusal pages;
#   - any key under _capture/, which holds the publish's capture identity record;
#   - any key under mirror/, manifests/ or drill/, the cold copy's frozen crawl,
#     its manifests and the restore drill's folder, which archive keys would
#     land beside and overwrite there;
#   - a delete of a key that was not pulled, or that a page in the pulled tree
#     still links to (pages the pull did not bring down are not scanned);
#   - a whole-bucket sync of any kind: no --delete, no s3 sync;
#   - publish, on staging and production alike, without a typed APPLY at a
#     terminal once the changed lines have been shown;
#   - push and rollback on production without a typed APPLY at a terminal.
#     Staging is for trying a change, so they do not ask there;
#   - any write while the key the edge proof signs with cannot be read.
#
# A named edit (--edit NAME, in place of --dest). The pages are kept in
# ~/footbag-project-dev/private/archive-edits/NAME/<target>, so every mode takes
# --target too. The pull first says what will be downloaded, from where, its full
# path and when it is deleted, and downloads nothing without a typed yes; an
# unfinished pull being resumed does not ask again. Once a push to production has
# passed its edge proof, the pages of that edit are deleted from this computer
# for both environments and the push reports a rollback needs are kept. Pages
# are kept, and the run says why, while they hold a change that was not pushed,
# their push was rolled back, or it was not proved at the edge. A staging push
# keeps its pages until production has the edit. A push of an edit that was
# rolled back is refused.
#
# Usage:
#   scripts/archive-edit.sh publish  --target staging|production
#   scripts/archive-edit.sh publish  --target staging|production --key K --file F
#   scripts/archive-edit.sh pull     --target staging|production --prefix P --dest DIR
#   scripts/archive-edit.sh pull     --target staging|production --keys FILE --dest DIR
#   scripts/archive-edit.sh preview  --dest DIR [--port N]
#   scripts/archive-edit.sh check    --dest DIR [--delete-list FILE]
#   scripts/archive-edit.sh push     --target staging|production --dest DIR [--delete-list FILE]
#   scripts/archive-edit.sh rollback --target staging|production --report FILE
#   scripts/archive-edit.sh pull     --target staging|production --edit NAME --prefix P
#   scripts/archive-edit.sh preview|check|push --target staging|production --edit NAME
#
# Flags:
#   --target staging|production   Target environment (required for the modes
#                              that reach AWS; no default). A pulled directory
#                              records its target and refuses any other.
#   --profile <p>              AWS profile, for Terraform and the AWS CLI alike;
#                              refused in a shell that exports AWS keys, which
#                              Terraform would use instead. Without it, the
#                              identity this run settles and proves.
#   --signing-key <pem>        Passed to the edge proof (default the
#                              environment's own key).
#
# Identifiers come from terraform output in the target environment's tree.
# Credentials are operator credentials, as for the publisher.
#
# Test seams (CI only; operators never set these): FOOTBAG_AWS_BIN and
# FOOTBAG_TERRAFORM_BIN replace the AWS CLI and Terraform,
# ARCHIVE_EDIT_FFMPEG replaces the pinned ffmpeg runner for stills (called as
# "<seam> ffmpeg ARGS"), ARCHIVE_EDIT_TRANSCODE replaces the platform's video
# transcode (called as "<seam> <input> <output.mp4>"), and
# ARCHIVE_EDIT_EDGE_VERIFIER replaces the edge proof.
# Each says so on stderr when in use.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Links resolved, as --dest is, so the refusal of a destination inside the
# repository compares like with like.
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd -P)"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# confirm_from_tty: the shared typed confirmation, read from the terminal.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/project-folder.sh
source "${SCRIPT_DIR}/lib/project-folder.sh"

AWS_BIN="${FOOTBAG_AWS_BIN:-aws}"
TF_BIN="${FOOTBAG_TERRAFORM_BIN:-terraform}"
EDGE_VERIFIER="${ARCHIVE_EDIT_EDGE_VERIFIER:-${SCRIPT_DIR}/verify-archive-edge.sh}"
FFMPEG_CMD=(bash "${SCRIPT_DIR}/ffmpeg-pinned.sh")
[[ -n "${ARCHIVE_EDIT_FFMPEG:-}" ]] && FFMPEG_CMD=("$ARCHIVE_EDIT_FFMPEG")
TRANSCODE_CMD=("${REPO_ROOT}/node_modules/.bin/tsx" "${SCRIPT_DIR}/transcode-curator-video.ts")
[[ -n "${ARCHIVE_EDIT_TRANSCODE:-}" ]] && TRANSCODE_CMD=("$ARCHIVE_EDIT_TRANSCODE")
[[ -n "${ARCHIVE_EDIT_TRANSCODE:-}" ]] && echo "NOTE: using a stand-in for the platform's video transcode; this run proves nothing about how video is encoded." >&2
CHECKER="${SCRIPT_DIR}/check-archive-pages.py"
[[ -n "${FOOTBAG_AWS_BIN:-}" ]] && echo "NOTE: using a stand-in for the AWS CLI; this run proves nothing about the account." >&2
[[ -n "${FOOTBAG_TERRAFORM_BIN:-}" ]] && echo "NOTE: using a stand-in for Terraform; the identifiers this run uses are not the estate's." >&2
[[ -n "${ARCHIVE_EDIT_FFMPEG:-}" ]] && echo "NOTE: using a stand-in for the pinned ffmpeg; this run proves nothing about how media is encoded." >&2
[[ -n "${ARCHIVE_EDIT_EDGE_VERIFIER:-}" ]] && echo "NOTE: using a stand-in for the edge proof; this run proves nothing about what members are served." >&2

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

MODE="${1:-}"
case "$MODE" in
  publish|pull|preview|check|push|rollback) shift ;;
  -h|--help) usage ;;
  *) echo "ERROR: the first argument must be a mode: publish, pull, preview, check, push or rollback" >&2; exit 2 ;;
esac

TARGET_ENV=""
PREFIX=""
PREFIX_SET=0
KEYS_FILE=""
DEST=""
EDIT=""
DELETE_LIST=""
REPORT=""
KEY=""
FILE=""
PORT=8000
AWS_PROFILE_ARG=""
SIGNING_KEY=""
need_value() { [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: $1 requires an argument" >&2; exit 2; }; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) need_value "$@"; TARGET_ENV="$2"; shift 2 ;;
    --prefix) [[ $# -ge 2 ]] || { echo "ERROR: --prefix requires an argument" >&2; exit 2; }; PREFIX="$2"; PREFIX_SET=1; shift 2 ;;
    --keys) need_value "$@"; KEYS_FILE="$2"; shift 2 ;;
    --dest) need_value "$@"; DEST="$2"; shift 2 ;;
    --edit) need_value "$@"; EDIT="$2"; shift 2 ;;
    --delete-list) need_value "$@"; DELETE_LIST="$2"; shift 2 ;;
    --report) need_value "$@"; REPORT="$2"; shift 2 ;;
    --key) need_value "$@"; KEY="$2"; shift 2 ;;
    --file) need_value "$@"; FILE="$2"; shift 2 ;;
    --port) need_value "$@"; PORT="$2"; shift 2 ;;
    --profile) need_value "$@"; AWS_PROFILE_ARG="$2"; shift 2 ;;
    --signing-key) need_value "$@"; SIGNING_KEY="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$MODE" in
  publish|pull|push|rollback)
    if [[ "$TARGET_ENV" != "staging" && "$TARGET_ENV" != "production" ]]; then
      echo "ERROR: --target must be 'staging' or 'production'" >&2
      exit 2
    fi ;;
  *)
    [[ -n "$EDIT" || -z "$TARGET_ENV" ]] || { echo "ERROR: ${MODE} reaches no environment and takes no --target" >&2; exit 2; } ;;
esac
if [[ "$MODE" == "publish" ]]; then
  [[ ( -n "$KEY" && -n "$FILE" ) || -z "${KEY}${FILE}" ]] || { echo "ERROR: --key and --file go together; without either, publish takes what you changed in your copy of the archive" >&2; exit 2; }
  [[ -z "${EDIT}${DEST}${KEYS_FILE}${DELETE_LIST}${REPORT}" && "$PREFIX_SET" -eq 0 ]] \
    || { echo "ERROR: publish takes --target, and --key with --file for one file kept elsewhere" >&2; exit 2; }
  EDIT="publish-$(date -u +%Y%m%d-%H%M%S)-$$"
elif [[ -n "${KEY}${FILE}" ]]; then
  echo "ERROR: --key and --file belong to publish" >&2; exit 2
elif [[ "$MODE" == "pull" && "$EDIT" == publish-* ]]; then
  echo "ERROR: a name starting with publish- is kept for the publish command: ${EDIT}" >&2; exit 2
fi
if [[ -n "$EDIT" ]]; then
  [[ "$MODE" != "rollback" ]] || { echo "ERROR: rollback takes --report, not --edit" >&2; exit 2; }
  [[ -z "$DEST" ]] || { echo "ERROR: --edit and --dest each name the folder; give one" >&2; exit 2; }
  if [[ "$TARGET_ENV" != "staging" && "$TARGET_ENV" != "production" ]]; then
    echo "ERROR: --edit needs --target 'staging' or 'production'" >&2; exit 2
  fi
  case "$EDIT" in
    # The other private folders' names, which the list of copies shows beside edits.
    archive-edits|archive-copy|incidents|terraform-state)
      echo "ERROR: --edit cannot be '${EDIT}', which names another private folder" >&2; exit 2 ;;
  esac
  [[ "$EDIT" =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]] \
    || { echo "ERROR: --edit takes a short name of lowercase letters, digits, _ and -: ${EDIT}" >&2; exit 2; }
  EDIT_DIR="$(project_private_root)/archive-edits/${EDIT}"
  DEST="${EDIT_DIR}/${TARGET_ENV}"
fi
case "$MODE" in
  pull)
    [[ -n "$DEST" ]] || { echo "ERROR: pull needs --dest" >&2; exit 2; }
    if [[ "$PREFIX_SET" -eq 1 && -n "$KEYS_FILE" ]] || [[ "$PREFIX_SET" -eq 0 && -z "$KEYS_FILE" ]]; then
      echo "ERROR: pull needs exactly one of --prefix or --keys" >&2; exit 2
    fi ;;
  preview|check|push)
    [[ -n "$DEST" ]] || { echo "ERROR: ${MODE} needs --dest" >&2; exit 2; } ;;
  rollback)
    [[ -n "$REPORT" ]] || { echo "ERROR: rollback needs --report" >&2; exit 2; } ;;
esac
[[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]] || { echo "ERROR: --port must be a port number" >&2; exit 2; }

# The operator's paths are read against the directory they typed them in; the
# rest of the run is anchored on the repository, whatever that directory was.
[[ -z "$EDIT" ]] || project_private_no_links "$DEST" || exit 1
for var in DEST KEYS_FILE DELETE_LIST REPORT SIGNING_KEY FILE; do
  # A named edit's folder is already absolute, and is compared with the private
  # folder as spelled; the home directory itself may be reached through a link.
  [[ "$var" != "DEST" || -z "$EDIT" ]] || continue
  [[ -n "${!var}" ]] && printf -v "$var" '%s' "$(realpath -m -- "${!var}")"
done
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

umask 077
WORK_DIR="$(mktemp -d /tmp/footbag-archive-edit.XXXXXX)"
cr_cleanup rm -rf "${WORK_DIR}"

if [[ -n "$DEST" ]]; then
  TREE="${DEST}/tree"
  STATE="${DEST}/state"
  LEDGER="${STATE}/ledger.tsv"
  BUCKET_KEYS="${STATE}/bucket-keys.txt"
  STAMP="${STATE}/check-stamp.tsv"
  ENCODED="${STATE}/media-encoded.tsv"
  DELETED_LEDGER="${STATE}/deleted.tsv"
fi

# ---- Shared helpers ------------------------------------------------------------

sha_of() { sha256sum -- "$1" | cut -d' ' -f1; }
# The ETag S3 gives a single-part put of this file under AES256 encryption: its
# MD5, quoted, as S3 writes it.
etag_of() { printf '"%s"' "$(md5sum -- "$1" | cut -d' ' -f1)"; }

# A key the archive can hold and this script may touch. _gate/ is Terraform's,
# and _capture/ is the publish's record of what the crawl put in the bucket,
# which an edit would falsify. mirror/, manifests/ and drill/ are the cold
# copy's own folders: archive keys replicate to the cold copy's root beside
# them, so an edit there would land over the frozen crawl, its manifest or the
# restore drill's folder.
key_problem() {
  local key="$1"
  case "$key" in
    '') echo "an empty key" ;;
    /*) echo "a key with a leading slash" ;;
    */) echo "a directory marker" ;;
    _gate/*) echo "a key under the reserved _gate/ prefix" ;;
    _capture/*) echo "a key under the reserved _capture/ prefix" ;;
    mirror/*) echo "a key under the reserved mirror/ prefix" ;;
    manifests/*) echo "a key under the reserved manifests/ prefix" ;;
    drill/*) echo "a key under the reserved drill/ prefix" ;;
    *$'\t'*|*$'\n'*) echo "a key holding a tab or line break" ;;
    ..|../*|*/..|*/../*|*//*|.|./*|*/.|*/./*) echo "a key with an empty, '.' or '..' segment" ;;
    *) return 1 ;;
  esac
}

AWS_ARGS=()
IDENTITY_SETTLED=0
settle_identity() {
  # A publish pulls and pushes in one run, as one identity.
  [[ "$IDENTITY_SETTLED" -eq 0 ]] || return 0
  IDENTITY_SETTLED=1
  if [[ -n "$AWS_PROFILE_ARG" ]]; then
    AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
    # Terraform reads the state through the environment, not through a flag, so
    # the named profile is exported and proved, and a shell that exports AWS
    # keys, which Terraform would use instead, is refused before any edit.
    aws_profile_use "$AWS_PROFILE_ARG" \
      "The profile named with --profile is the one identity this run reads the state and edits the archive as." \
      || cr_die "could not settle the AWS identity this run uses"
    return 0
  fi
  aws_profile_ensure || cr_die "could not settle the AWS identity this run uses"
}

TF_DIR="${REPO_ROOT}/terraform/${TARGET_ENV:-none}"
tf_out() { "$TF_BIN" -chdir="$TF_DIR" output -raw "$1" 2>>"${WORK_DIR}/terraform.err"; }
read_bucket() {
  BUCKET="$(tf_out archive_bucket_name)" || BUCKET=""
  if [[ -z "$BUCKET" ]]; then
    tf_said="$(grep -v '^[[:space:]]*$' "${WORK_DIR}/terraform.err" | tail -n 1 || [[ $? == 1 ]])"
    cr_die "the archive bucket name is empty in ${TF_DIR}: ${tf_said:-terraform printed no error}"
  fi
}
read_distribution() {
  DIST_ID="$(tf_out archive_distribution_id)" || DIST_ID=""
  if [[ -z "$DIST_ID" ]]; then
    tf_said="$(grep -v '^[[:space:]]*$' "${WORK_DIR}/terraform.err" | tail -n 1 || [[ $? == 1 ]])"
    cr_die "the archive distribution id is empty in ${TF_DIR}: ${tf_said:-terraform printed no error}"
  fi
}

# Every AWS call runs with stdin closed: most run inside a loop that is reading
# a key list on stdin, which a child that reads stdin would silently consume.
aws_call() { "$AWS_BIN" "$@" < /dev/null; }

aws_said() { grep -v '^[[:space:]]*$' "$1" | tail -n 1 || [[ $? == 1 ]]; }

# Edits are allowed only once the bucket is the source of truth, which the
# cutover records in this parameter. Anything but exactly "bucket" refuses,
# a missing parameter included; a read that failed for another reason is an
# error carrying AWS's message, never taken for an answer.
require_bucket_source() {
  local name="/footbag/${TARGET_ENV}/archive-source" value
  if ! value="$(aws_call ssm get-parameter --name "$name" --query Parameter.Value \
      --output text "${AWS_ARGS[@]}" 2> "${WORK_DIR}/ssm.err")"; then
    if grep -q 'ParameterNotFound' "${WORK_DIR}/ssm.err"; then
      cr_die "REFUSING: ${name} does not exist, so the bucket is not yet the archive's source of truth"
    fi
    cr_die "could not read ${name}: $(aws_said "${WORK_DIR}/ssm.err")"
  fi
  if [[ "$value" != "bucket" ]]; then
    echo "The archive is edited here only after its one-way switch, which" >&2
    echo "scripts/archive-source-switch.sh --target ${TARGET_ENV} makes." >&2
    cr_die "REFUSING: ${name} reads '${value}', not 'bucket'"
  fi
  echo "Archive source: ${name} reads 'bucket'."
}

# Content-Type per extension, fixed, so an edited key is served exactly as the
# published ones are and never as whatever a workstation's type table guesses.
content_type_for() {
  local ext="${1##*.}"
  case "${ext,,}" in
    html|htm) echo "text/html" ;;
    css) echo "text/css" ;;
    jpg) echo "image/jpeg" ;;
    gif) echo "image/gif" ;;
    mp4) echo "video/mp4" ;;
    pdf) echo "application/pdf" ;;
    ics) echo "text/calendar" ;;
    ttf) echo "font/ttf" ;;
    eot) echo "application/vnd.ms-fontobject" ;;
    woff) echo "font/woff" ;;
    woff2) echo "font/woff2" ;;
    ico) echo "image/vnd.microsoft.icon" ;;
    txt) echo "text/plain" ;;
    ps) echo "application/postscript" ;;
    *) return 1 ;;
  esac
}

url_path() {
  python3 -c 'import sys, urllib.parse; print("/" + urllib.parse.quote(sys.argv[1], safe="/"))' "$1"
}

# Production is what members read, so a person confirms every change to it.
# Staging is for trying a change and is not asked about, except by a publish, which
# asks for itself once its changed lines are on the screen.
confirm_change() {
  [[ "$TARGET_ENV" != "staging" ]] || return 0
  confirm_from_tty "$1" "APPLY"
}

# The edge proof signs a member's cookie with this key. Found missing only after
# the writes, it would leave a change live that nothing can prove.
require_signing_key() {
  local key="${SIGNING_KEY:-${HOME}/AWS/archive-signing-key-${TARGET_ENV}.pem}"
  [[ -z "$SIGNING_KEY" && -n "${ARCHIVE_EDIT_EDGE_VERIFIER:-}" ]] && return 0
  [[ -r "$key" ]] || cr_die "REFUSING: the edge proof's signing key cannot be read (${key}), so a change could not be proved; nothing was changed"
}

# The flags this run was given that a command printed for later needs too.
rerun_flags() {
  [[ -z "$AWS_PROFILE_ARG" ]] || printf ' --profile %q' "$AWS_PROFILE_ARG"
  [[ -z "$SIGNING_KEY" ]] || printf ' --signing-key %q' "$SIGNING_KEY"
}

require_pulled() {
  [[ -f "${STATE}/meta" && -f "$LEDGER" && -f "${STATE}/pull-complete" ]] \
    || cr_die "${DEST} holds no finished pull; run pull first"
  PULLED_TARGET="$(sed -n 's/^target=//p' "${STATE}/meta")"
  PULLED_BUCKET="$(sed -n 's/^bucket=//p' "${STATE}/meta")"
}

declare -A LEDGER_ETAG=() LEDGER_VERSION=() LEDGER_SHA=()
load_ledger() {
  local key etag version size sha
  while IFS=$'\t' read -r key etag version size sha; do
    [[ -n "$key" ]] || continue
    LEDGER_ETAG["$key"]="$etag"
    LEDGER_VERSION["$key"]="$version"
    LEDGER_SHA["$key"]="$sha"
  done < "$LEDGER"
  return 0
}

declare -A ALREADY_DELETED=()
load_deleted() {
  local key
  [[ -f "$DELETED_LEDGER" ]] || return 0
  while IFS=$'\t' read -r key _; do
    [[ -n "$key" ]] && ALREADY_DELETED["$key"]=1
  done < "$DELETED_LEDGER"
  return 0
}

# The edit relative to the pull: added and modified files, pulled files missing
# from the tree, and the delete list, each a sorted file of keys in WORK_DIR.
compute_changes() {
  : > "${WORK_DIR}/added.txt"; : > "${WORK_DIR}/modified.txt"; : > "${WORK_DIR}/missing.txt"
  : > "${WORK_DIR}/delete.txt"; : > "${WORK_DIR}/bad-keys.txt"
  declare -A seen=()
  local file key problem
  while IFS= read -r -d '' file; do
    key="${file#"${TREE}/"}"
    seen["$key"]=1
    # A link would upload whatever it points at, wherever that is.
    if [[ -L "$file" ]]; then
      printf '%s: a symbolic link\n' "$key" >> "${WORK_DIR}/bad-keys.txt"
      continue
    fi
    if problem="$(key_problem "$key")"; then
      printf '%s: %s\n' "$key" "$problem" >> "${WORK_DIR}/bad-keys.txt"
      continue
    fi
    if [[ -z "${LEDGER_SHA[$key]+x}" ]]; then
      printf '%s\n' "$key" >> "${WORK_DIR}/added.txt"
    elif [[ "$(sha_of "$file")" != "${LEDGER_SHA[$key]}" ]]; then
      printf '%s\n' "$key" >> "${WORK_DIR}/modified.txt"
    fi
  done < <(find "$TREE" \( -type f -o -type l \) -print0)
  for key in "${!LEDGER_SHA[@]}"; do
    [[ -n "${seen[$key]+x}" ]] || printf '%s\n' "$key" >> "${WORK_DIR}/missing.txt"
  done
  if [[ -n "$DELETE_LIST" ]]; then
    [[ -f "$DELETE_LIST" ]] || cr_die "the delete list is not a file: ${DELETE_LIST}"
    grep -v '^[[:space:]]*$' "$DELETE_LIST" > "${WORK_DIR}/delete.txt" || [[ $? == 1 ]]
  fi
  local f
  for f in added modified missing delete; do LC_ALL=C sort -u -o "${WORK_DIR}/${f}.txt" "${WORK_DIR}/${f}.txt"; done
  cat "${WORK_DIR}/added.txt" "${WORK_DIR}/modified.txt" | LC_ALL=C sort > "${WORK_DIR}/written.txt"
}

delete_list_hash() { sha256sum < "${WORK_DIR}/delete.txt" | cut -d' ' -f1; }

# A delete is only ever of a key the pull brought down (its ETag guards the
# delete) and that the operator has removed from the tree; a pulled file that
# disappeared without being listed is an accident, not a decision.
judge_deletes() {
  local key
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    grep -qxF -- "$key" "${WORK_DIR}/delete.txt" \
      || cr_error "${key} was pulled and is missing from the tree, but is not on the delete list; restore it or list it"
  done < "${WORK_DIR}/missing.txt"
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    if problem="$(key_problem "$key")"; then cr_error "the delete list names ${problem}: ${key}"; continue; fi
    [[ -n "${ALREADY_DELETED[$key]+x}" ]] && continue
    if [[ -z "${LEDGER_SHA[$key]+x}" ]]; then
      cr_error "the delete list names ${key}, which was not pulled; pull it so its ETag guards the delete"
    elif [[ -e "${TREE}/${key}" ]]; then
      cr_error "the delete list names ${key}, which is still in the tree; remove it there too"
    fi
  done < "${WORK_DIR}/delete.txt"
  return 0
}

# ---- pull ----------------------------------------------------------------------

# A selection that matched nothing leaves no folder, so the same command can be
# corrected and run again. A folder goes only when it holds nothing else.
undo_empty_pull() {
  [[ "$1" -eq 0 && ! -s "$LEDGER" ]] || return 0
  rm -f -- "${STATE}/meta" "$LEDGER" "$BUCKET_KEYS"
  rmdir --ignore-fail-on-non-empty -- "$TREE" "$STATE" "$DEST"
  [[ -z "$EDIT" || ! -d "$EDIT_DIR" ]] || rmdir --ignore-fail-on-non-empty -- "$EDIT_DIR"
}

PULLED_KEYS_FROM="the keys file"
# 1 when a publish takes what changed in the copy of the archive.
FROM_COPY=0
do_pull() {
  case "$DEST/" in
    "${REPO_ROOT}/"*) cr_die "REFUSING: ${DEST} is inside the repository; the archive holds members' contact details and must not sit where it could be committed" ;;
  esac
  local selection
  if [[ -n "$KEYS_FILE" ]]; then
    [[ -f "$KEYS_FILE" ]] || cr_die "the keys file is not a file: ${KEYS_FILE}"
    selection="keys:$(grep -v '^[[:space:]]*$' "$KEYS_FILE" | LC_ALL=C sort -u | sha256sum | cut -d' ' -f1)"
  else
    selection="prefix:${PREFIX}"
  fi

  local resume=0
  if [[ -e "$DEST" ]]; then
    if [[ -n "$(ls -A -- "$DEST")" ]]; then
      if [[ -f "${STATE}/meta" && ! -f "${STATE}/pull-complete" ]] \
          && grep -qxF "target=${TARGET_ENV}" "${STATE}/meta" \
          && grep -qxF "selection=${selection}" "${STATE}/meta"; then
        resume=1
        echo "Resuming an unfinished pull of the same selection in ${DEST}."
      elif [[ -n "$EDIT" ]]; then
        cr_die "REFUSING: the edit ${EDIT} already has a folder for ${TARGET_ENV} (${DEST}); use another name"
      else
        cr_die "REFUSING: ${DEST} is not empty; pull into an absent or empty directory"
      fi
    fi
  fi
  if [[ -n "$EDIT" && "$resume" -eq 0 ]]; then
    local what="pages of the old footbag.org archive starting with ${PREFIX:-(any address)}."
    [[ -z "$KEYS_FILE" ]] || what="$(grep -c '[^[:space:]]' "$KEYS_FILE" || [[ $? == 1 ]]) page(s) or file(s) of the old footbag.org archive."
    if [[ "$MODE" != "publish" ]]; then
      project_private_consent "$what" "the ${TARGET_ENV} archive" "$DEST" \
        "by this tool, after the change is live on production and checked." "$EDIT" \
        || cr_die "not agreed; nothing was downloaded"
    fi
    project_private_create "$DEST" || cr_die "could not create ${DEST}; nothing was downloaded"
  fi
  settle_identity
  read_bucket
  if [[ "$resume" -eq 0 ]]; then
    mkdir -p -m 700 -- "$DEST"
    chmod 700 -- "$DEST"
    mkdir -p -m 700 -- "$TREE" "$STATE"
    printf 'target=%s\nbucket=%s\nselection=%s\n' "$TARGET_ENV" "$BUCKET" "$selection" > "${STATE}/meta"
    : > "$LEDGER"
  fi

  echo "Listing s3://${BUCKET} for the link check ..."
  if ! aws_call s3api list-objects-v2 --bucket "$BUCKET" --query 'Contents[].Key' --output json \
      "${AWS_ARGS[@]}" > "${WORK_DIR}/listing.json" 2> "${WORK_DIR}/list.err"; then
    cr_die "the bucket listing failed: $(aws_said "${WORK_DIR}/list.err")"
  fi
  python3 -c '
import json, sys
keys = json.load(open(sys.argv[1])) or []
bad = [k for k in keys if "\n" in k]
if bad:
    sys.exit("a bucket key holds a line break: %r" % bad[0])
sys.stdout.write("".join(k + "\n" for k in keys))
' "${WORK_DIR}/listing.json" > "$BUCKET_KEYS" || cr_die "the bucket listing could not be read"
  echo "Bucket: $(grep -c '' "$BUCKET_KEYS" || [[ $? == 1 ]]) keys."

  local key problem
  : > "${WORK_DIR}/selected.txt"
  if [[ -n "$KEYS_FILE" ]]; then
    while IFS= read -r key; do
      [[ -n "$key" ]] || continue
      if problem="$(key_problem "$key")"; then cr_error "${PULLED_KEYS_FROM} names ${problem}: ${key}"; continue; fi
      if ! grep -qxF -- "$key" "$BUCKET_KEYS"; then
        # From the copy this is a new page, which publish lists as NEW.
        [[ "$FROM_COPY" -eq 1 ]] || cr_error "${PULLED_KEYS_FROM} names ${key}, which the bucket does not hold"
        continue
      fi
      printf '%s\n' "$key" >> "${WORK_DIR}/selected.txt"
    done < <(grep -v '^[[:space:]]*$' "$KEYS_FILE" | LC_ALL=C sort -u)
    if [[ "${#CR_ERRORS[@]}" -gt 0 ]]; then
      undo_empty_pull "$resume"
      cr_die "REFUSING: ${PULLED_KEYS_FROM} names keys this pull cannot fetch; nothing was downloaded"
    fi
  else
    local skipped=0
    while IFS= read -r key; do
      [[ "$key" == "$PREFIX"* ]] || continue
      if key_problem "$key" >/dev/null; then skipped=$((skipped + 1)); continue; fi
      printf '%s\n' "$key" >> "${WORK_DIR}/selected.txt"
    done < "$BUCKET_KEYS"
    [[ "$skipped" -gt 0 ]] && echo "Skipped ${skipped} key(s) this script never edits (_gate/, _capture/, mirror/, manifests/, drill/, directory markers)."
  fi
  local total
  total="$(grep -c '' "${WORK_DIR}/selected.txt" || [[ $? == 1 ]])"
  if [[ "$total" -eq 0 && "$FROM_COPY" -eq 0 ]]; then
    undo_empty_pull "$resume"
    cr_die "REFUSING: the selection matches no editable key"
  fi

  declare -A have=()
  local k _rest
  while IFS=$'\t' read -r k _rest; do [[ -n "$k" ]] && have["$k"]=1; done < "$LEDGER"
  local n=0 out meta etag version size
  while IFS= read -r key; do
    n=$((n + 1))
    if [[ -n "${have[$key]+x}" && -f "${TREE}/${key}" ]]; then continue; fi
    out="${TREE}/${key}"
    mkdir -p -- "$(dirname -- "$out")"
    if ! meta="$(aws_call s3api get-object --bucket "$BUCKET" --key "$key" "$out" \
        --query '[ETag,VersionId,ContentLength]' --output text "${AWS_ARGS[@]}" 2> "${WORK_DIR}/get.err")"; then
      cr_die "downloading ${key} failed after ${n} of ${total}; re-run the same pull to finish: $(aws_said "${WORK_DIR}/get.err")"
    fi
    IFS=$'\t' read -r etag version size <<< "$meta"
    if [[ -z "$version" || "$version" == "None" || "$version" == "null" ]]; then
      cr_die "REFUSING: ${key} has no version id, so the bucket is not versioned and no edit could be rolled back"
    fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$key" "$etag" "$version" "$size" "$(sha_of "$out")" >> "$LEDGER"
  done < "${WORK_DIR}/selected.txt"
  : > "${STATE}/pull-complete"
  echo "Pulled ${total} key(s) into ${TREE}."
  cr_proved "every selected key was downloaded with its ETag and version recorded"
}
mode_pull() { do_pull; cr_finish; }

# ---- preview -------------------------------------------------------------------

mode_preview() {
  [[ -d "$TREE" ]] || cr_die "${DEST} holds no pulled tree; run pull first"
  echo "To read the pulled tree in a browser, run this in its own terminal; it"
  echo "serves only to this machine and stops when you press Ctrl-C:"
  echo ""
  printf '    python3 -m http.server --bind 127.0.0.1 --directory %q %s\n' "$TREE" "$PORT"
  echo ""
  echo "Then open http://127.0.0.1:${PORT}/ (root-relative links resolve as the archive does)."
  cr_finish
}

# ---- check ---------------------------------------------------------------------

media_magic_ok() {
  local file="$1" ext="${1##*.}" head4 at4
  head4="$(head -c 4 -- "$file" | od -An -tx1 | tr -d ' \n')"
  at4="$(head -c 8 -- "$file" | tail -c 4)"
  case "${ext,,}" in
    jpg) [[ "$head4" == ffd8ff* ]] ;;
    gif) [[ "$head4" == 47494638 ]] ;;
    # The inputs the platform's video transcode accepts: MP4 (ftyp), the
    # classic QuickTime atoms, and WebM.
    mp4) [[ "$at4" =~ ^(ftyp|moov|mdat|wide|free|skip|pnot)$ || "$head4" == 1a45dfa3 ]] ;;
    *) return 1 ;;
  esac
}

# The video transcode is the platform's own, the function the image worker
# runs, reached through its command-line entry, so that tightening it once
# tightens every path that turns video into served video; it reads
# FFMPEG_TIMEOUT_SECONDS from the environment, which passes through unchanged.
# It finds ffmpeg on the PATH, so before any video encode the PATH ffmpeg is
# proved to be production's pinned release, by the same check the workstation
# setup uses to decide what to install.
require_video_encoder() {
  if [[ -z "${ARCHIVE_EDIT_TRANSCODE:-}" && ! -x "${TRANSCODE_CMD[0]}" ]]; then
    cr_die "REFUSING: ${TRANSCODE_CMD[0]} is missing, so the platform's video transcode cannot run; install the dependencies with npm ci"
  fi
  # shellcheck source=lib/tool-report.sh
  source "${SCRIPT_DIR}/lib/tool-report.sh"
  if ! tool_report ffmpeg > "${WORK_DIR}/ffmpeg-pin.txt"; then
    local line
    while IFS= read -r line; do
      [[ "$line" == *'[missing]'* ]] && cr_error "${line#*\[missing\] }"
    done < "${WORK_DIR}/ffmpeg-pin.txt"
    cr_die "REFUSING: the ffmpeg on the PATH is not production's pinned release; bash scripts/setup-dev-workstation.sh installs it (scripts/ffmpeg-pinned.sh --install)"
  fi
}

# The sanitising encodes. Video goes through the platform's transcode; stills
# use the archive's own conversion (single frame, JPEG quality about 85) with
# metadata dropped; GIFs a plain round trip, which keeps the animation. Each
# rebuilds the bytes from the picture, which is what strips anything else a
# file carried.
encode_media() {
  local in="$1" out="$2" ext="${1##*.}"
  case "${ext,,}" in
    mp4)
      "${TRANSCODE_CMD[@]}" "$in" "$out" ;;
    jpg)
      "${FFMPEG_CMD[@]}" ffmpeg -nostdin -loglevel error -i "$in" -map_metadata -1 \
        -frames:v 1 -q:v 4 -y "$out" ;;
    gif)
      "${FFMPEG_CMD[@]}" ffmpeg -nostdin -loglevel error -i "$in" -map_metadata -1 -y "$out" ;;
  esac
}

do_check() {
  require_pulled
  load_ledger
  load_deleted
  compute_changes
  if [[ -s "${WORK_DIR}/bad-keys.txt" ]]; then
    while IFS= read -r line; do cr_error "the tree holds ${line}"; done < "${WORK_DIR}/bad-keys.txt"
  fi
  judge_deletes

  local written deleted
  written="$(grep -c '' "${WORK_DIR}/written.txt" || [[ $? == 1 ]])"
  deleted="$(grep -c '' "${WORK_DIR}/delete.txt" || [[ $? == 1 ]])"
  echo "Edit: $(grep -c '' "${WORK_DIR}/added.txt" || [[ $? == 1 ]]) added, $(grep -c '' "${WORK_DIR}/modified.txt" || [[ $? == 1 ]]) changed, ${deleted} to delete."

  local rc=0
  python3 "$CHECKER" --root "$TREE" --bucket-keys "$BUCKET_KEYS" --only "${WORK_DIR}/written.txt" \
    --deleted "${WORK_DIR}/delete.txt" > "${WORK_DIR}/findings.txt" 2> "${WORK_DIR}/checker.err" || rc=$?
  if [[ "$rc" -ge 2 ]]; then
    cr_die "the page checker could not run: $(aws_said "${WORK_DIR}/checker.err")"
  fi
  while IFS= read -r line; do
    [[ -n "$line" ]] && cr_error "$line"
  done < "${WORK_DIR}/findings.txt"
  if [[ "${#CR_ERRORS[@]}" -gt 0 ]]; then
    rm -f -- "$STAMP"
    cr_die "the edit did not pass its check; nothing was encoded and no stamp was written"
  fi

  declare -A encoded=()
  local k s
  if [[ -f "$ENCODED" ]]; then
    while IFS=$'\t' read -r k s; do [[ -n "$k" ]] && encoded["$k"]="$s"; done < "$ENCODED"
  fi
  local key file sha ext n_encoded=0 stage out video_ready=0
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    ext="${key##*.}"
    case "${ext,,}" in jpg|gif|mp4) ;; *) continue ;; esac
    file="${TREE}/${key}"
    sha="$(sha_of "$file")"
    if [[ "${encoded[$key]:-}" == "$sha" ]]; then
      echo "  ${key}: already this run's own encode (content hash matches), not re-encoded"
      continue
    fi
    # A video's input format is judged by the transcode itself, which refuses
    # anything it does not recognise as video.
    if [[ "${ext,,}" == mp4 ]]; then
      [[ "$video_ready" -eq 1 ]] || { require_video_encoder; video_ready=1; }
    else
      media_magic_ok "$file" || { cr_error "${key}: its bytes are not the format its name claims"; continue; }
    fi
    # Under /tmp, which the pinned runner mounts at the same path.
    stage="$(mktemp -d "${WORK_DIR}/encode.XXXXXX")"
    cp -- "$file" "${stage}/in.${ext,,}"
    out="${stage}/out.${ext,,}"
    echo "  encoding ${key} ..."
    # stdin closed: the pinned runner forwards it into the container, and here
    # it is the list of keys this loop is reading.
    if ! encode_media "${stage}/in.${ext,,}" "$out" < /dev/null 2> "${stage}/ffmpeg.err" || [[ ! -s "$out" ]]; then
      cr_error "${key}: the sanitising encode failed: $(aws_said "${stage}/ffmpeg.err")"
      continue
    fi
    media_magic_ok "$out" || { cr_error "${key}: the encode produced bytes that are not a ${ext,,}"; continue; }
    cat -- "$out" > "$file"
    sha="$(sha_of "$file")"
    printf '%s\t%s\n' "$key" "$sha" >> "$ENCODED"
    encoded["$key"]="$sha"
    n_encoded=$((n_encoded + 1))
  done < "${WORK_DIR}/written.txt"
  if [[ "${#CR_ERRORS[@]}" -gt 0 ]]; then
    rm -f -- "$STAMP"
    cr_die "a media file could not be sanitised; no stamp was written"
  fi

  {
    printf 'delete-list\t%s\n' "$(delete_list_hash)"
    while IFS= read -r key; do
      [[ -n "$key" ]] && printf 'file\t%s\t%s\n' "$key" "$(sha_of "${TREE}/${key}")"
    done < "${WORK_DIR}/written.txt"
  } > "$STAMP"
  echo "Check passed: ${written} file(s) to write (${n_encoded} re-encoded), ${deleted} to delete. Stamp: ${STAMP}"
  cr_proved "every added or changed file passed the page checks and every added or changed media file is a sanitising encode"
  # A publish deletes nothing.
  [[ "$MODE" == "publish" ]] || cr_unproved "links from pages the pull did not bring down to any key this edit deletes"
}
mode_check() { do_check; cr_finish; }

# ---- push ----------------------------------------------------------------------

verify_stamp() {
  [[ -f "$STAMP" ]] || cr_die "REFUSING: no passing check is recorded for ${DEST}; run check first"
  local want
  want="$(sed -n 's/^delete-list\t//p' "$STAMP")"
  [[ "$want" == "$(delete_list_hash)" ]] \
    || cr_die "REFUSING: the delete list is not the one the last check passed; run check again with it"
  declare -A stamped=()
  local kind key sha
  while IFS=$'\t' read -r kind key sha; do
    [[ "$kind" == "file" ]] && stamped["$key"]="$sha"
  done < "$STAMP"
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    [[ "${stamped[$key]:-}" == "$(sha_of "${TREE}/${key}")" ]] \
      || cr_die "REFUSING: ${key} has changed since the last passing check; run check again"
  done < "${WORK_DIR}/written.txt"
  return 0
}

# One line per key as it lands, so an interrupted push still leaves a report a
# rollback can use: action, key, version and ETag before, version and ETag after.
record_push() { printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$@" >> "$PUSH_REPORT"; }
# The same facts written down before the write, for a run stopped between the
# write and its line above: action, key, version and ETag before, ETag intended.
# A write known not to have landed is taken back by a refused line.
record_intent() { printf '# intent\t%s\t%s\t%s\t%s\t%s\n' "$@" >> "$PUSH_REPORT"; }
record_refused() { printf '# refused\t%s\n' "$1" >> "$PUSH_REPORT"; }

is_text_key() { local ext="${1##*.}"; case "${ext,,}" in html|htm|css|txt|ics) return 0 ;; *) return 1 ;; esac; }
count_cr() { tr -cd '\r' < "$1" | wc -c | tr -d ' '; }

# The changed lines between two files. A control character is printed as ?, so a
# page cannot write to the terminal and a change to one can still be seen.
print_diff() {
  local rc=0
  diff -a -u --strip-trailing-cr --label "live" --label "yours" -- "$1" "$2" > "${WORK_DIR}/changes.diff" || rc=$?
  [[ "$rc" -le 1 ]] || cr_die "the change to $3 could not be compared; nothing was written"
  LC_ALL=C tr -d '\r' < "${WORK_DIR}/changes.diff" | LC_ALL=C tr '\000-\010\013-\037\177' '?'
}

# Every change as the person will confirm it, against the very version it
# replaces, read from the bucket by its version id.
show_changes() {
  local key old="${WORK_DIR}/replaced"
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    echo ""
    echo "New file ${key}, $(stat -c %s -- "${TREE}/${key}") bytes."
    if is_text_key "$key"; then print_diff /dev/null "${TREE}/${key}" "$key"; fi
  done < "${WORK_DIR}/added.txt"
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    rm -f -- "$old"
    aws_call s3api get-object --bucket "$BUCKET" --key "$key" --version-id "${LEDGER_VERSION[$key]}" "$old" \
        --query ETag --output text "${AWS_ARGS[@]}" > /dev/null 2> "${WORK_DIR}/get.err" \
      || cr_die "the version of ${key} being replaced could not be read, so the change cannot be shown; nothing was written: $(aws_said "${WORK_DIR}/get.err")"
    echo ""
    if ! is_text_key "$key"; then
      echo "Changed file ${key}: $(stat -c %s -- "$old") bytes now, $(stat -c %s -- "${TREE}/${key}") bytes after."
      continue
    fi
    echo "Changes to ${key} (- is live now, + is yours):"
    if [[ "$(count_cr "$old")" != "$(count_cr "${TREE}/${key}")" ]]; then
      echo "  The line endings differ: $(count_cr "$old") Windows line ending(s) live, $(count_cr "${TREE}/${key}") in yours."
    fi
    print_diff "$old" "${TREE}/${key}" "$key"
    [[ -s "${WORK_DIR}/changes.diff" ]] || echo "  Only line endings differ; every line reads the same."
  done < "${WORK_DIR}/modified.txt"
  echo ""
}

update_ledger_row() {
  local key="$1" etag="$2" version="$3" file="$4" tmp
  tmp="${WORK_DIR}/ledger.new"
  awk -F'\t' -v k="$key" '$1 != k' "$LEDGER" > "$tmp"
  printf '%s\t%s\t%s\t%s\t%s\n' "$key" "$etag" "$version" "$(stat -c %s -- "$file")" "$(sha_of "$file")" >> "$tmp"
  cat "$tmp" > "$LEDGER"
}

drop_ledger_row() {
  local key="$1" version="$2"
  awk -F'\t' -v k="$key" '$1 != k' "$LEDGER" > "${WORK_DIR}/ledger.new"
  cat "${WORK_DIR}/ledger.new" > "$LEDGER"
  printf '%s\t%s\n' "$key" "$version" >> "$DELETED_LEDGER"
}

# The record that undoes this run's push, once there is one.
PUSH_REPORT=""
INVALIDATE=()
# What each written key must now be served as: its ETag, or absent.
declare -A EXPECT=()
# Set to 1 only once the invalidation and the edge proof have both passed.
INVALIDATE_PROVED=0
invalidate_and_verify() {
  local what="$1" retry="${2:-retry it}"
  INVALIDATE_PROVED=0
  if [[ "${#INVALIDATE[@]}" -eq 0 ]]; then
    cr_unproved "the edge proof (nothing was written, so nothing was invalidated)"
    return 0
  fi
  read_distribution
  local paths=() p i id
  local -A seen=()
  for p in "${INVALIDATE[@]}"; do
    [[ -n "${seen[$p]+x}" ]] && continue
    seen[$p]=1
    paths+=("$(url_path "$p")")
  done
  # CloudFront takes at most a thousand paths in one request.
  for ((i = 0; i < ${#paths[@]}; i += 1000)); do
    if ! id="$(aws_call cloudfront create-invalidation --distribution-id "$DIST_ID" \
        --paths "${paths[@]:i:1000}" --query 'Invalidation.Id' --output text \
        "${AWS_ARGS[@]}" 2> "${WORK_DIR}/inv.err")"; then
      cr_error "the invalidation failed, so the edge may serve the old bytes for up to a year; ${retry}: $(aws_said "${WORK_DIR}/inv.err")"
      return 0
    fi
    echo "Invalidation created: ${id} ($(( ${#paths[@]} - i < 1000 ? ${#paths[@]} - i : 1000 )) path(s))"
  done
  cr_proved "exactly the ${#paths[@]} path(s) this ${what} wrote were invalidated"
  local edge_args=(--target "$TARGET_ENV")
  [[ -n "$AWS_PROFILE_ARG" ]] && edge_args+=(--profile "$AWS_PROFILE_ARG")
  [[ -n "$SIGNING_KEY" ]] && edge_args+=(--signing-key "$SIGNING_KEY")
  for p in "${!EXPECT[@]}"; do printf '%s\t%s\n' "$p" "${EXPECT[$p]}"; done | LC_ALL=C sort > "${WORK_DIR}/expect-pages.tsv"
  edge_args+=(--expect-pages "${WORK_DIR}/expect-pages.tsv")
  if bash "$EDGE_VERIFIER" "${edge_args[@]}"; then
    cr_proved "a member's signed request reads the archive through the distribution after the ${what}"
    INVALIDATE_PROVED=1
  else
    cr_error "the edge proof failed after the ${what}; the invalidation may still be settling, so ${retry} before investigating"
  fi
}

# The end of a named edit. Once its production push is proved, the pages have no
# further use here, so they go and only the push reports stay. The marker is
# written before the first deletion, so an interrupted one is finished by the
# next push rather than read as pages missing from the edit.
delete_pages() {
  local dir="$1" entry
  : > "${dir}/state/deleting" || return 1
  project_private_remove "${dir}/tree" || return 1
  for entry in "${dir}"/state/*; do
    case "${entry##*/}" in push-*|deleting) continue ;; esac
    [[ -e "$entry" ]] || continue
    project_private_remove "$entry" || return 1
  done
  project_private_remove "${dir}/state/deleting" || return 1
  compgen -G "${dir}/state/push-*.tsv" > /dev/null || project_private_remove "$dir"
}

# The keys a publish folder's pushes wrote or may have written: every recorded
# write, and every one begun that was not then refused.
maybe_written() {
  awk -F'\t' '
    $1 == "# intent" { k[$3] = 1 } $1 == "# refused" { delete k[$2] }
    !/^#/ && NF > 5 { k[$2] = 1 }
    END { for (x in k) print x }' "$1"/state/push-*.tsv | LC_ALL=C sort
}

# Pages an earlier publish left here because it was not proved have no further use
# once every file it wrote is proved by this one. A folder with no push report
# belongs to a publish that has not reached its write, and is left alone, as is one
# that wrote a file this run did not prove. When this run began with something the
# earlier publish wrote still live, or a publish already counted here replaced what
# it wrote, its report joins UNDO_REPORTS, newest first.
clear_older_publishes() {
  local dir report pid key keys unmatched matched proved before after older=() dirs=() i
  # What each page held at the point the undo commands so far would take it back to.
  local -A reached=()
  for key in "${PUB_KEYS[@]}"; do reached["$key"]="${LEDGER_ETAG[$key]:-}"; done
  dirs=("$(project_private_root)"/archive-edits/publish-*/"$TARGET_ENV")
  # A folder is named for when it was made, so this is newest first.
  for ((i = ${#dirs[@]} - 1; i >= 0; i--)); do
    dir="${dirs[i]}"
    [[ "$dir" != "$DEST" && -d "${dir}/tree" ]] || continue
    compgen -G "${dir}/state/push-*.tsv" > /dev/null || continue
    # A publish still running, whose process id ends its folder's name, needs them.
    pid="${dir%/*}"; pid="${pid##*-}"
    # Another program can hold that id since, so the process is looked at by name.
    if [[ "$(ps -o args= -p "$pid" 2>/dev/null)" == *archive-edit.sh* ]]; then continue; fi
    mapfile -t keys < <(maybe_written "$dir")
    proved=1; matched=0; unmatched=0
    for key in ${keys+"${keys[@]}"}; do
      if [[ -z "${PUB_FILE[$key]+x}" ]]; then proved=0; break; fi
      # LEDGER_SHA is what was live as this run began.
      [[ -n "${PUB_LIVE[$key]+x}" && -f "${dir}/tree/${key}" \
         && "$(sha_of "${dir}/tree/${key}")" == "${LEDGER_SHA[$key]:-}" ]] || unmatched=1
    done
    [[ "$proved" -eq 1 ]] || continue
    local mine=()
    for report in "${dir}"/state/push-*.tsv; do
      [[ "$report" == *.rollback.tsv ]] || mine=("$report" ${mine+"${mine[@]}"})
    done
    for report in ${mine+"${mine[@]}"}; do
      # Each page it wrote or was about to, with what the page held before and after.
      while IFS=$'\t' read -r key before after; do
        [[ -n "$after" && "$after" == "${reached[$key]:-}" ]] || continue
        # Put there by it, unless its undo of this page is on record.
        ! awk -F'\t' -v k="$key" '$1 == k { f = 1 } END { exit !f }' "${dir}"/state/push-*.rollback.tsv 2>/dev/null || continue
        matched=1
        reached["$key"]="$before"
      done < <(awk -F'\t' -v OFS='\t' '
        $1 == "# intent" { print $3, $5, $6 }
        !/^#/ && NF > 5  { print $2, $4, $6 }' "$report")
    done
    [[ "$matched" -eq 0 ]] || older+=(${mine+"${mine[@]}"})
    if [[ "$unmatched" -eq 1 && -s "${dir}/state/invalidation-pending.txt" ]]; then
      # Its own content was never seen served, which the list deleted here said.
      : > "${dir}/state/push-unproved"
    fi
    delete_pages "$dir" || cr_error "the pages of an earlier publish could not be deleted: ${dir}"
  done
  UNDO_REPORTS+=(${older+"${older[@]}"})
}

# The keys pushes from this folder wrote.
pushed_keys() {
  local report
  for report in "${STATE}"/push-*.tsv; do
    [[ -f "$report" && "$report" != *.rollback.tsv ]] || continue
    awk -F'\t' '!/^#/ && NF > 5 && $1 != "delete" { print $2 }' "$report"
  done | LC_ALL=C sort -u
}

edit_rolled_back() { compgen -G "$1/state/push-*.rollback.tsv" > /dev/null; }

# True when a push from this folder wrote something. A report is opened before
# the first write, so one that lists no key is a push that changed nothing.
edit_landed() {
  local report
  for report in "$1"/state/push-*.tsv; do
    [[ -f "$report" && "$report" != *.rollback.tsv ]] || continue
    if grep -q -v '^#' "$report"; then return 0; fi
  done
  return 1
}

# Why an edit's pages are still needed here; empty when they are not. A deletion
# already begun was decided when nothing needed them.
still_needed() {
  local dir="$1" env="${1##*/}"
  [[ ! -f "${dir}/state/deleting" ]] || return 0
  if edit_rolled_back "$dir"; then
    echo "its push was rolled back, so the archive does not hold this correction"
  elif project_edit_unpushed "$dir"; then
    echo "it holds a change that was not pushed"
  elif [[ -s "${dir}/state/invalidation-pending.txt" ]]; then
    echo "its push has not been proved at the edge; push it to ${env} again"
  fi
}

# Deletes one environment's pages unless something still needs them, and says
# which. Returns 1 when they stay.
retire_pages() {
  local dir="$1" why
  why="$(still_needed "$dir")"
  if [[ -n "$why" ]]; then
    echo "Kept ${dir}: ${why}."
    cr_unproved "the pages in ${dir} are gone (${why})"
    return 1
  fi
  if ! delete_pages "$dir"; then
    cr_error "the pages in ${dir} were not fully deleted; push again to finish, or delete them with scripts/private-copies.sh --delete ${EDIT}"
    return 1
  fi
  echo "Deleted the downloaded pages in ${dir}; kept any push reports, which undo a change."
  cr_proved "the pages in ${dir} are gone from this computer"
}

finish_edit() {
  [[ -n "$EDIT" ]] || return 0
  # A publish belongs to one environment, and the person's own file is the working
  # copy, so nothing here is kept for later.
  if [[ "$EDIT" == publish-* ]]; then
    retire_pages "$DEST" || return 0
    return 0
  fi
  local production="${EDIT_DIR}/production" staging="${EDIT_DIR}/staging"
  if [[ "$TARGET_ENV" == "staging" ]]; then
    # Production is done when its push landed, still stands, and its pages went.
    if [[ -f "${staging}/state/deleting" ]] \
       || { [[ ! -d "${production}/tree" ]] && edit_landed "$production" && ! edit_rolled_back "$production"; }; then
      retire_pages "$staging" || return 0
    else
      echo "Kept ${staging}, because the same edit still has to go to production."
    fi
    return 0
  fi
  local why
  why="$(still_needed "$production")"
  if [[ -z "$why" ]]; then
    # Production's marker goes down before staging's pages do and comes off last,
    # so an interrupt anywhere between is finished by the next production push.
    : > "${production}/state/deleting" || { cr_error "could not start deleting ${production}; push again to finish"; return 0; }
    if [[ -d "${staging}/tree" || -f "${staging}/state/deleting" ]]; then
      retire_pages "$staging" || [[ $? == 1 ]]
    fi
  fi
  retire_pages "$production" || return 0
}

mode_push() {
  if [[ -n "$EDIT" && -f "${STATE}/deleting" ]]; then
    echo "An earlier push of this edit was proved; finishing the deletion of its pages."
    finish_edit
    cr_finish
  fi
  if [[ -n "$EDIT" ]] && edit_rolled_back "$DEST"; then
    cr_die "REFUSING: a push of this edit was rolled back, so these pages no longer match the archive; pull again under another name, and copy your correction from ${TREE}"
  fi
  require_pulled
  [[ "$PULLED_TARGET" == "$TARGET_ENV" ]] \
    || cr_die "REFUSING: ${DEST} was pulled from ${PULLED_TARGET}, not ${TARGET_ENV}"
  load_ledger
  load_deleted
  compute_changes
  [[ ! -s "${WORK_DIR}/bad-keys.txt" ]] || cr_die "REFUSING: the tree holds keys this script never writes; run check"
  verify_stamp
  judge_deletes
  [[ "${#CR_ERRORS[@]}" -eq 0 ]] || cr_die "REFUSING: the deletes do not match the tree; run check"

  settle_identity
  read_bucket
  [[ "$BUCKET" == "$PULLED_BUCKET" ]] \
    || cr_die "REFUSING: ${DEST} was pulled from s3://${PULLED_BUCKET}, but ${TARGET_ENV}'s archive bucket is s3://${BUCKET}"
  require_bucket_source
  require_signing_key
  read_distribution

  # A key an earlier push from this directory deleted is done only if the
  # bucket still answers that it is absent.
  local key now pending_deletes=()
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    if [[ -z "${ALREADY_DELETED[$key]+x}" ]]; then
      pending_deletes+=("$key")
      continue
    fi
    now="$(current_of "$key")" || cr_die "$(aws_said "${WORK_DIR}/head.err")"
    [[ "$now" == "absent" ]] \
      || cr_die "REFUSING: ${key} was deleted by an earlier push from this directory but exists again; pull afresh"
    echo "  ${key}: already deleted by an earlier push (read back: absent)"
  done < "${WORK_DIR}/delete.txt"
  # Keys an earlier push from this directory wrote whose invalidation and edge
  # proof have not both passed. Each key is listed as it lands, before the
  # ledger moves on, so neither a failed invalidation nor an interrupt leaves a
  # written key that a re-run reads as done and never refreshes at the edge.
  PENDING_INVALIDATION="${STATE}/invalidation-pending.txt"
  local earlier=()
  if [[ -s "$PENDING_INVALIDATION" ]]; then
    mapfile -t earlier < <(grep -v '^$' "$PENDING_INVALIDATION" | sort -u)
    INVALIDATE+=("${earlier[@]}")
    for key in "${earlier[@]}"; do
      EXPECT["$key"]="${LEDGER_ETAG[$key]:-absent}"
    done
  fi
  local retry="push again from ${DEST} to retry it"
  [[ "$EDIT" != publish-* ]] || retry="finish it with: bash scripts/archive-edit.sh push --target ${TARGET_ENV} --edit ${EDIT}$(rerun_flags)"
  [[ "$FROM_COPY" -eq 0 ]] || retry="$(copy_retry)"
  # What a publish found already live is refreshed and proved with the rest.
  for key in "${!PUB_LIVE[@]}"; do
    INVALIDATE+=("$key")
    EXPECT["$key"]="${LEDGER_ETAG[$key]}"
  done
  local n_add n_mod
  n_add="$(grep -c '' "${WORK_DIR}/added.txt" || [[ $? == 1 ]])"
  n_mod="$(grep -c '' "${WORK_DIR}/modified.txt" || [[ $? == 1 ]])"
  if [[ "$n_add" -eq 0 && "$n_mod" -eq 0 && "${#pending_deletes[@]}" -eq 0 ]]; then
    # What an earlier push from here wrote is read back, never assumed: a copy from
    # another environment or a later edit may have replaced it.
    while IFS= read -r key; do
      [[ -n "$key" && -n "${LEDGER_ETAG[$key]+x}" ]] || continue
      now="$(current_of "$key")" || cr_die "$(aws_said "${WORK_DIR}/head.err")"
      [[ "${now#*$'\t'}" == "${LEDGER_ETAG[$key]}" ]] \
        || cr_error "${key}: the archive no longer holds what was pushed from ${DEST}; something replaced it"
    done < <(pushed_keys)
    [[ "${#CR_ERRORS[@]}" -eq 0 ]] || cr_die "REFUSING: pages pushed from here have been replaced since; publish or pull them afresh. Nothing was written"
    if [[ "${#earlier[@]}" -eq 0 ]]; then
      echo "Nothing to push: the tree matches the bucket as last pulled or pushed."
      cr_proved "the tree holds no change the bucket lacks"
      # An earlier push from this folder landed and was proved, or its keys would
      # still be pending above; only its last step was left to do.
      if edit_landed "$DEST"; then finish_edit; fi
      cr_finish
    fi
    echo "Nothing to write: the tree matches the bucket as last pushed. An earlier push"
    echo "from this directory wrote these keys, but their invalidation and edge proof"
    echo "did not both pass:"
    for key in "${earlier[@]}"; do echo "  invalidate  ${key}"; done
    if ! confirm_change "Type APPLY to invalidate those paths on the ${TARGET_ENV} edge: "; then
      cr_die "Not confirmed; nothing was invalidated."
    fi
    invalidate_and_verify push "$retry"
    if [[ "$INVALIDATE_PROVED" -eq 1 ]]; then
      rm -f -- "$PENDING_INVALIDATION"
      finish_edit
    fi
    cr_proved "the tree holds no change the bucket lacks"
    cr_finish
  fi

  show_changes
  echo "About to change s3://${BUCKET} (${TARGET_ENV}):"
  while IFS= read -r key; do [[ -n "$key" ]] && echo "  add     ${key}"; done < "${WORK_DIR}/added.txt"
  while IFS= read -r key; do [[ -n "$key" ]] && echo "  change  ${key}"; done < "${WORK_DIR}/modified.txt"
  for key in ${pending_deletes+"${pending_deletes[@]}"}; do echo "  delete  ${key}"; done
  for key in ${earlier+"${earlier[@]}"}; do echo "  invalidate  ${key} (written by an earlier push, not yet refreshed at the edge)"; done
  echo "Each write is refused by S3 if the key changed since it was pulled. The"
  echo "changed paths are then invalidated at the edge and the edge proof runs."
  local ask="Type APPLY to change the ${TARGET_ENV} archive: "
  [[ "$MODE" != "publish" ]] || ask="Type APPLY to publish $((n_add + n_mod)) file(s) to the ${TARGET_ENV} archive: "
  # A publish is one command from file to live page, so the changed lines above are
  # confirmed on staging too.
  local confirm=confirm_change
  [[ "$EDIT" != publish-* ]] || confirm=confirm_from_tty
  if ! "$confirm" "$ask" "APPLY"; then
    cr_die "Not confirmed; nothing was written, deleted, or invalidated."
  fi

  PUSH_REPORT="${STATE}/push-$(date -u +%Y%m%dT%H%M%SZ).tsv"
  # An earlier report is the only way to undo its push, so it is never replaced.
  ( set -C; printf '# target=%s\n# bucket=%s\n' "$TARGET_ENV" "$BUCKET" > "$PUSH_REPORT" ) 2>/dev/null \
    || cr_die "the push report ${PUSH_REPORT} already exists or cannot be written; nothing was written. Run the same push again"
  local file ctype out etag version stopped=0 said now now_v now_e
  while IFS=$'\t' read -r action key; do
    [[ -n "$key" ]] || continue
    file="${TREE}/${key}"
    ctype="$(content_type_for "$key")" || { cr_error "${key}: no Content-Type for its extension"; stopped=1; break; }
    local cond=()
    if [[ "$action" == "change" ]]; then
      cond=(--if-match "${LEDGER_ETAG[$key]}")
      record_intent change "$key" "${LEDGER_VERSION[$key]}" "${LEDGER_ETAG[$key]}" "$(etag_of "$file")"
    else
      cond=(--if-none-match '*')
      record_intent add "$key" "-" "-" "$(etag_of "$file")"
    fi
    if ! out="$(aws_call s3api put-object --bucket "$BUCKET" --key "$key" --body "$file" \
        --content-type "$ctype" "${cond[@]}" --query '[ETag,VersionId]' --output text \
        "${AWS_ARGS[@]}" 2> "${WORK_DIR}/put.err")"; then
      said="$(aws_said "${WORK_DIR}/put.err")"
      if ! now="$(current_of "$key")"; then
        cr_error "${key}: outcome unknown; S3 refused the write (${said}) and the key could not be read back to tell whether it landed: $(aws_said "${WORK_DIR}/head.err")"
        stopped=1; break
      fi
      IFS=$'\t' read -r now_v now_e <<< "$now"
      if [[ "$now" != "absent" && "$now_e" == "$(etag_of "$file")" ]]; then
        echo "  ${key}: the answer to the write was lost (${said}); read back, the key holds this file, so the write landed"
        out="${now_e}"$'\t'"${now_v}"
      elif [[ "$action" == "change" ]]; then
        record_refused "$key"
        cr_error "${key}: not written; S3 refused it, which on a 412 means the key changed since the pull, and read back it does not hold this file: ${said}"
        stopped=1; break
      else
        record_refused "$key"
        cr_error "${key}: not written; S3 refused it, which on a 412 means the key now exists, and read back it does not hold this file: ${said}"
        stopped=1; break
      fi
    fi
    IFS=$'\t' read -r etag version <<< "$out"
    if [[ "$action" == "change" ]]; then
      record_push change "$key" "${LEDGER_VERSION[$key]}" "${LEDGER_ETAG[$key]}" "$version" "$etag"
    else
      record_push add "$key" "-" "-" "$version" "$etag"
    fi
    printf '%s\n' "$key" >> "$PENDING_INVALIDATION"
    update_ledger_row "$key" "$etag" "$version" "$file"
    INVALIDATE+=("$key")
    EXPECT["$key"]="$etag"
    echo "  ${action} ${key}: ${version}"
  done < <(sed 's/^/add\t/' "${WORK_DIR}/added.txt"; sed 's/^/change\t/' "${WORK_DIR}/modified.txt")

  if [[ "$stopped" -eq 0 ]]; then
    for key in ${pending_deletes+"${pending_deletes[@]}"}; do
      record_intent delete "$key" "${LEDGER_VERSION[$key]}" "${LEDGER_ETAG[$key]}" "-"
      if ! out="$(aws_call s3api delete-object --bucket "$BUCKET" --key "$key" \
          --if-match "${LEDGER_ETAG[$key]}" --query 'VersionId' --output text \
          "${AWS_ARGS[@]}" 2> "${WORK_DIR}/del.err")"; then
        said="$(aws_said "${WORK_DIR}/del.err")"
        if ! now="$(current_of "$key")"; then
          cr_error "${key}: outcome unknown; S3 refused the delete (${said}) and the key could not be read back to tell whether it landed: $(aws_said "${WORK_DIR}/head.err")"
          stopped=1; break
        fi
        if [[ "$now" == "absent" ]]; then
          echo "  ${key}: the answer to the delete was lost (${said}); read back, the key is absent, so the delete landed"
          out="-"
        else
          record_refused "$key"
          cr_error "${key}: not deleted; S3 refused it, which on a 412 means the key changed since the pull, and read back it is still there: ${said}"
          stopped=1; break
        fi
      fi
      record_push delete "$key" "${LEDGER_VERSION[$key]}" "${LEDGER_ETAG[$key]}" "$out" "-"
      printf '%s\n' "$key" >> "$PENDING_INVALIDATION"
      drop_ledger_row "$key" "$out"
      INVALIDATE+=("$key")
      EXPECT["$key"]=absent
      echo "  delete ${key}: delete marker ${out}"
    done
  fi
  [[ "$stopped" -eq 0 ]] || echo "Stopped at the first refused key; the keys above it are written and listed in the report." >&2

  echo ""
  echo "Push report (action, key, version before, ETag before, version after, ETag after):"
  if grep -q -v '^#' "$PUSH_REPORT"; then
    grep -v '^#' "$PUSH_REPORT" | sed 's/^/  /'
  else
    echo "  no writes were recorded"
  fi
  # A publish that wrote nothing deletes its report as it ends, so names none.
  if [[ "$MODE" != "publish" || -n "$(maybe_written "$DEST")" ]]; then
    echo "Written to ${PUSH_REPORT}. To undo:"
    printf '  bash scripts/archive-edit.sh rollback --target %s --report %q%s\n' "$TARGET_ENV" "$PUSH_REPORT" "$(rerun_flags)"
  fi
  invalidate_and_verify push "$retry"
  [[ "$INVALIDATE_PROVED" -eq 1 ]] && rm -f -- "$PENDING_INVALIDATION"
  [[ "$stopped" -eq 0 ]] && cr_proved "every change was written conditionally and its new version recorded"
  if [[ "$stopped" -eq 0 && "$INVALIDATE_PROVED" -eq 1 ]]; then
    if [[ "$MODE" == "publish" ]]; then
      UNDO_REPORTS=("$PUSH_REPORT")
      # Compares with this run's own pages, so it comes before they are deleted.
      clear_older_publishes
      keep_published
    fi
    finish_edit
    [[ "$MODE" != "publish" ]] || say_published
  fi
  cr_finish
}

# The last thing a publish prints: where to look, and how to put the old pages back.
say_published() {
  local domain key address report
  domain="$(tf_out archive_domain)" || domain=""
  echo ""
  for key in "${PUB_KEYS[@]}"; do
    # An ETag that is not a fingerprint of the content proves nothing served.
    [[ "${EXPECT[$key]}" != *-* ]] || continue
    address="$(url_path "$key")"
    case "$key" in index.html|*/index.html) address="${address%index.html}" ;; esac
    [[ -z "$domain" ]] || address="https://${domain}${address}"
    echo "The site now serves this page: ${address}"
  done
  for report in ${UNDO_REPORTS+"${UNDO_REPORTS[@]}"}; do
    printf 'To undo: bash scripts/archive-edit.sh rollback --target %s --report %q%s\n' "$TARGET_ENV" "$report" "$(rerun_flags)"
  done
  [[ "${#UNDO_REPORTS[@]}" -lt 2 ]] || echo "This set was published in ${#UNDO_REPORTS[@]} runs, so undoing all of it takes each command above, in that order."
}

# What production now serves stops being an edit: the copy's record takes it as the
# downloaded version, so the next publish leaves it out and the next download may
# replace it. A file edited again since this run read it stays an edit. What was
# published is also kept beside the undo report, because an undo followed by a
# download would otherwise leave it nowhere. This reads the fetched pages, so it
# runs before they are deleted.
keep_published() {
  [[ "$FROM_COPY" -eq 1 && "$TARGET_ENV" == "production" ]] || return 0
  local key into log="${WORK_DIR}/published.log"
  if [[ "${#UNDO_REPORTS[@]}" -gt 0 ]]; then
    into="${UNDO_REPORTS[0]%/state/*}/published"
    if project_private_no_links "$into"; then
      for key in "${PUB_KEYS[@]}"; do
        mkdir -p -- "$(dirname -- "${into}/${key}")" && cp -- "${TREE}/${key}" "${into}/${key}" \
          || cr_warn "${key}: what was published could not also be kept in ${into}"
      done
      echo "What you published is also kept in ${into}"
    else
      cr_warn "what was published could not also be kept in ${into}"
    fi
  fi
  for key in "${PUB_KEYS[@]}"; do
    printf '%s\t%s\t%s\0' "${PUB_SHA[$key]}" "${EXPECT[$key]}" "$key"
  done > "${WORK_DIR}/published.list"
  if ! "${COPY_STATE[@]}" published --copy "$COPY_DIR" --tree "$TREE" < "${WORK_DIR}/published.list" > "$log" 2>&1; then
    cat -- "$log" >&2
    cr_warn "your copy still counts these pages as waiting to publish; bring it up to date with: bash scripts/fetch-archive-copy.sh"
    return 0
  fi
  cat -- "$log" >&2
  cr_harvest --errors '^ERROR: ' --warnings '^WARNING: ' "your copy" "$log"
}

# ---- rollback ------------------------------------------------------------------

# The version and ETag a key currently has, or 'absent' when S3 answers 404
# (no object, or a delete marker on top). Any other failure is an error.
current_of() {
  local key="$1" out
  if out="$(aws_call s3api head-object --bucket "$BUCKET" --key "$key" \
      --query '[VersionId,ETag]' --output text "${AWS_ARGS[@]}" 2> "${WORK_DIR}/head.err")"; then
    printf '%s\n' "$out"
    return 0
  fi
  if grep -qE '\((404|NoSuchKey)\)|Not Found' "${WORK_DIR}/head.err"; then
    echo "absent"
    return 0
  fi
  echo "could not read ${key}: $(aws_said "${WORK_DIR}/head.err")" >&2
  return 1
}

# Whether the version a key has now holds the same content as another version of
# it: 0 when it does, 1 when it does not, 2 when either could not be read. S3 gives
# the copy of a file uploaded in parts a new ETag, so only the content tells that a
# restored copy is the version it was copied from.
same_as_version() {
  local key="$1" now_v="$2" old_v="$3" v n=0
  for v in "$now_v" "$old_v"; do
    n=$((n + 1))
    rm -f -- "${WORK_DIR}/compare.${n}"
    aws_call s3api get-object --bucket "$BUCKET" --key "$key" --version-id "$v" "${WORK_DIR}/compare.${n}" \
      --query ETag --output text "${AWS_ARGS[@]}" > /dev/null 2> "${WORK_DIR}/head.err" || return 2
  done
  cmp -s -- "${WORK_DIR}/compare.1" "${WORK_DIR}/compare.2" || return 1
}

# Whether a key's history shows a write this push meant to make: 0 when it does, 1
# when it does not, 2 when the history could not be read. For a page written, that
# is a version with the ETag; for a page deleted, a delete marker no older than the
# version the push meant to delete.
# ever_landed <key> <action> <ETag written, or version deleted>
ever_landed() {
  local key="$1" action="$2" mark="$3" rc=0
  aws_call s3api list-object-versions --bucket "$BUCKET" --prefix "$key" --output json \
    "${AWS_ARGS[@]}" > "${WORK_DIR}/versions.json" 2> "${WORK_DIR}/head.err" || return 2
  python3 -c '
import json, sys
try:
    path, key, action, mark = sys.argv[1:]
    history = json.load(open(path))
    versions = [v for v in history["Versions"] if v["Key"] == key]
    if action == "delete":
        since = [v["LastModified"] for v in versions if v["VersionId"] == mark][0]
        held = any(m["Key"] == key and m["LastModified"] >= since for m in history.get("DeleteMarkers") or [])
    else:
        held = any(v["ETag"] == mark for v in versions)
except Exception as err:
    sys.stderr.write("the version history could not be read: %r\n" % err)
    sys.exit(2)
sys.exit(0 if held else 1)
' "${WORK_DIR}/versions.json" "$key" "$action" "$mark" 2> "${WORK_DIR}/head.err" || rc=$?
  return "$rc"
}

# An undone publish needs its pages no more; the undo record stays.
clear_undone_publish() {
  local target_dir dir
  target_dir="$(dirname -- "$(dirname -- "$REPORT")")"
  dir="$(project_private_root)/archive-edits/$(basename -- "$(dirname -- "$target_dir")")/${TARGET_ENV}"
  [[ "$dir" == */publish-*/"$TARGET_ENV" && -d "${dir}/tree" && "$dir" -ef "$target_dir" ]] || return 0
  delete_pages "$dir" || cr_error "the pages of the undone publish could not be deleted: ${dir}"
}

mode_rollback() {
  [[ -f "$REPORT" ]] || cr_die "the report is not a file: ${REPORT}"
  local rep_target rep_bucket
  rep_target="$(sed -n 's/^# target=//p' "$REPORT")"
  rep_bucket="$(sed -n 's/^# bucket=//p' "$REPORT")"
  [[ "$rep_target" == "$TARGET_ENV" ]] || cr_die "REFUSING: the report is of a push to '${rep_target}', not ${TARGET_ENV}"
  settle_identity
  read_bucket
  [[ "$BUCKET" == "$rep_bucket" ]] || cr_die "REFUSING: the report names s3://${rep_bucket}, but ${TARGET_ENV}'s archive bucket is s3://${BUCKET}"
  require_bucket_source
  require_signing_key
  read_distribution

  local record="${REPORT%.tsv}.rollback.tsv"
  # Keys whose restore has begun and whose invalidation and edge proof have not
  # both passed. Each is listed before it is restored, so neither a failure nor an
  # interrupt leaves a restored key the edge still serves the old way.
  local pending_file="${REPORT%.tsv}.rollback-pending.txt"
  declare -A rolled=() pending=()
  local k v
  if [[ -f "$record" ]]; then
    while IFS=$'\t' read -r k v; do [[ -n "$k" ]] && rolled["$k"]="$v"; done < "$record"
  fi
  if [[ -f "$pending_file" ]]; then
    while IFS= read -r k; do [[ -n "$k" ]] && pending["$k"]=1; done < "$pending_file"
  fi

  # What the push wrote, and what it was about to write when it stopped. A write
  # it knows was refused is neither.
  awk -F'\t' -v OFS='\t' '
    $1 == "# intent"  { n++; act[n] = $2; key[n] = $3; ov[n] = $4; oe[n] = $5; ne[n] = $6; next }
    $1 == "# refused" { refused[$2] = 1; next }
    /^#/ || NF < 6    { next }
    { landed[$2] = 1; print }
    END { for (i = 1; i <= n; i++)
            if (!(key[i] in landed) && !(key[i] in refused)) print act[i], key[i], ov[i], oe[i], "-", ne[i] }
  ' "$REPORT" > "${WORK_DIR}/report-rows.tsv"

  # Decide every key before changing any, so the operator confirms one plan. The
  # content a key has decides, not its version id: undoing a later push gives the
  # key a new version holding the same content. The version an earlier run of this
  # rollback restored counts too, because S3 gives the copy of a file uploaded in
  # parts a different ETag from the original's.
  : > "${WORK_DIR}/plan.tsv"
  local action key old_v old_e new_v new_e now cur_v cur_e is_old is_new rc left_alone=0
  while IFS=$'\t' read -r action key old_v old_e new_v new_e; do
    now="$(current_of "$key")" || { cr_error "$(aws_said "${WORK_DIR}/head.err")"; continue; }
    IFS=$'\t' read -r cur_v cur_e <<< "$now"
    is_old=0; is_new=0
    if [[ "$now" != "absent" && "${rolled[$key]:-}" == "$cur_v" ]]; then is_old=1; fi
    case "$action" in
      change)
        if [[ "$now" != "absent" && "$cur_e" == "$old_e" ]]; then is_old=1; fi
        if [[ "$now" != "absent" && "$cur_e" == "$new_e" ]]; then is_new=1; fi ;;
      add)
        if [[ "$now" == "absent" ]]; then is_old=1; fi
        if [[ "$now" != "absent" && "$cur_e" == "$new_e" ]]; then is_new=1; fi ;;
      delete)
        if [[ "$now" != "absent" && "$cur_e" == "$old_e" ]]; then is_old=1; fi
        if [[ "$now" == "absent" ]]; then is_new=1; fi ;;
      *) cr_error "the report holds an unknown action '${action}' for ${key}"; continue ;;
    esac
    # A restore an earlier run began may have landed under a new ETag.
    if [[ "$is_old" -eq 0 && "$is_new" -eq 0 && -n "${pending[$key]+x}" && "$action" != "add" && "$now" != "absent" ]]; then
      rc=0; same_as_version "$key" "$cur_v" "$old_v" || rc=$?
      if [[ "$rc" -eq 2 ]]; then
        cr_error "${key}: its content could not be compared with the version it is rolled back to: $(aws_said "${WORK_DIR}/head.err")"
        continue
      fi
      if [[ "$rc" -eq 0 ]]; then is_old=1; fi
    fi
    # A write the push was stopped before is told from one somebody has since
    # changed by the key's own history, which keeps every version it held.
    if [[ "$is_old" -eq 0 && "$is_new" -eq 0 && "$new_v" == "-" ]]; then
      rc=0
      if [[ "$action" == "delete" ]]; then
        ever_landed "$key" delete "$old_v" || rc=$?
      else
        ever_landed "$key" write "$new_e" || rc=$?
      fi
      if [[ "$rc" -eq 2 ]]; then
        cr_error "${key}: its history could not be read to tell whether this push wrote it: $(aws_said "${WORK_DIR}/head.err")"
        continue
      fi
      if [[ "$rc" -eq 1 ]]; then
        echo "  ${key}: left alone; this push stopped before writing it, and something else has changed it since"
        left_alone=$((left_alone + 1))
        continue
      fi
    fi
    if [[ "$is_old" -eq 1 ]]; then
      echo "  ${key}: already as it was before the push (read back: ${cur_v})"
      if [[ -n "${pending[$key]+x}" ]]; then
        [[ -n "${rolled[$key]+x}" ]] || printf '%s\t%s\n' "$key" "$cur_v" >> "$record"
        INVALIDATE+=("$key")
        if [[ "$action" == "add" ]]; then EXPECT["$key"]=absent; else EXPECT["$key"]="$cur_e"; fi
      fi
    elif [[ "$is_new" -eq 1 ]]; then
      printf '%s\t%s\t%s\t%s\t%s\n' "$action" "$key" "$old_v" "$new_e" "$old_e" >> "${WORK_DIR}/plan.tsv"
    elif [[ "$action" == "delete" ]]; then
      cr_error "${key}: not restored; the push deleted it but it exists again (version ${cur_v})"
    elif [[ "$new_v" == "-" ]]; then
      cr_error "${key}: not rolled back; its current version is ${cur_v}, which is not the one this push wrote, so something changed it since"
    else
      cr_error "${key}: not rolled back; its current version is ${cur_v}, not ${new_v}, which this push wrote, so something changed it since"
    fi
  done < "${WORK_DIR}/report-rows.tsv"
  [[ "${#CR_ERRORS[@]}" -eq 0 ]] || cr_die "REFUSING: some keys changed since the push; nothing was rolled back"
  if [[ ! -s "${WORK_DIR}/plan.tsv" && "${#INVALIDATE[@]}" -eq 0 ]]; then
    echo "Nothing to roll back."
    cr_proved "every key this push wrote already reads back as rolled back"
    [[ "$left_alone" -eq 0 ]] || cr_unproved "${left_alone} key(s) this push never wrote, which something else has changed"
    clear_undone_publish
    cr_finish
  fi

  echo ""
  echo "About to roll back s3://${BUCKET} (${TARGET_ENV}):"
  while IFS=$'\t' read -r action key old_v new_e _; do
    case "$action" in
      change) echo "  restore ${key} to version ${old_v}" ;;
      add) echo "  remove  ${key} (a delete marker; the pushed version stays recoverable)" ;;
      delete) echo "  restore ${key} to version ${old_v}, which the push deleted" ;;
    esac
  done < "${WORK_DIR}/plan.tsv"
  for key in ${INVALIDATE+"${INVALIDATE[@]}"}; do echo "  refresh ${key} at the edge (restored by an earlier run, not yet proved there)"; done
  if ! confirm_change "Type APPLY to roll back the ${TARGET_ENV} archive: "; then
    cr_die "Not confirmed; nothing was rolled back or invalidated."
  fi

  local src out stopped=0 said now now_v now_e
  while IFS=$'\t' read -r action key old_v new_e old_e; do
    src="$(url_path "$key")"
    src="${BUCKET}${src}?versionId=${old_v}"
    printf '%s\n' "$key" >> "$pending_file"
    case "$action" in
      change)
        out="$(aws_call s3api copy-object --bucket "$BUCKET" --key "$key" --copy-source "$src" \
          --if-match "$new_e" --query 'VersionId' --output text "${AWS_ARGS[@]}" 2> "${WORK_DIR}/rb.err")" || stopped=1 ;;
      delete)
        out="$(aws_call s3api copy-object --bucket "$BUCKET" --key "$key" --copy-source "$src" \
          --if-none-match '*' --query 'VersionId' --output text "${AWS_ARGS[@]}" 2> "${WORK_DIR}/rb.err")" || stopped=1 ;;
      add)
        out="$(aws_call s3api delete-object --bucket "$BUCKET" --key "$key" \
          --if-match "$new_e" --query 'VersionId' --output text "${AWS_ARGS[@]}" 2> "${WORK_DIR}/rb.err")" || stopped=1
        [[ "$stopped" -eq 1 ]] || out="absent" ;;
    esac
    if [[ "$stopped" -eq 1 ]]; then
      said="$(aws_said "${WORK_DIR}/rb.err")"
      if ! now="$(current_of "$key")"; then
        cr_error "${key}: outcome unknown; S3 refused the rollback (${said}) and the key could not be read back to tell whether it landed: $(aws_said "${WORK_DIR}/head.err")"
        break
      fi
      IFS=$'\t' read -r now_v now_e <<< "$now"
      if [[ "$action" == "add" && "$now" == "absent" ]] \
         || [[ "$action" != "add" && "$now" != "absent" && -n "$old_e" && "$old_e" != "-" && "$now_e" == "$old_e" ]] \
         || { [[ "$action" != "add" && "$now" != "absent" ]] && same_as_version "$key" "$now_v" "$old_v"; }; then
        echo "  ${key}: the answer to the rollback was lost (${said}); read back, the key holds what it is rolled back to, so it landed"
        stopped=0
        if [[ "$action" == "add" ]]; then out="absent"; else out="$now_v"; fi
      else
        cr_error "${key}: not rolled back; S3 refused it, which on a 412 means it changed in the moment since it was read, and read back it does not hold what it is rolled back to: ${said}"
        break
      fi
    fi
    printf '%s\t%s\n' "$key" "$out" >> "$record"
    INVALIDATE+=("$key")
    if [[ "$action" == "add" ]]; then
      EXPECT["$key"]=absent
    else
      EXPECT["$key"]="$old_e"
      # The copy of a file uploaded in parts has an ETag of its own.
      if [[ "$old_e" == *-* ]] && now="$(current_of "$key")" && [[ "${now%%$'\t'*}" == "$out" ]]; then
        EXPECT["$key"]="${now#*$'\t'}"
      fi
    fi
    echo "  ${action} ${key}: rolled back (now ${out})"
  done < "${WORK_DIR}/plan.tsv"
  echo "Rollback record: ${record}"
  invalidate_and_verify rollback "run the same rollback again to retry it"
  if [[ "$INVALIDATE_PROVED" -eq 1 ]]; then
    # A key whose outcome is unknown stays listed for the next run.
    printf '%s\n' "${INVALIDATE[@]}" > "${WORK_DIR}/refreshed.txt"
    grep -vxFf "${WORK_DIR}/refreshed.txt" -- "$pending_file" > "${WORK_DIR}/still-pending.txt" || [[ $? == 1 ]]
    if [[ -s "${WORK_DIR}/still-pending.txt" ]]; then
      cat -- "${WORK_DIR}/still-pending.txt" > "$pending_file"
    else
      rm -f -- "$pending_file"
      if [[ "$stopped" -eq 0 ]]; then clear_undone_publish; fi
    fi
  fi
  [[ "$left_alone" -eq 0 ]] || cr_unproved "${left_alone} key(s) this push never wrote, which something else has changed"
  [[ "$stopped" -eq 0 ]] && cr_proved "every planned key was rolled back conditionally on the version the push wrote"
  cr_unproved "the pulled directory's ledger, which now describes the pushed versions; pull again before a further edit"
  cr_finish
}

# ---- publish -------------------------------------------------------------------

COPY_DIR="$(project_private_root)/archive-copy"
COPY_STATE=(python3 -u "${SCRIPT_DIR}/lib/archive_copy_state.py")
# The files of this publish: each address, the file it comes from, and that file's
# content hash. PUB_LIVE holds the addresses the archive already serves as they are.
# PUB_BASE is the ETag of the page as production had it when it was downloaded, for
# a page that was.
PUB_KEYS=()
declare -A PUB_FILE=() PUB_SHA=() PUB_LIVE=() PUB_BASE=()
# The reports that undo this publish, newest first.
UNDO_REPORTS=()

# A publish that wrote nothing leaves nothing: the pages it fetched have no
# further use. One that wrote, or may have, keeps its undo record.
publish_leftovers() {
  [[ -d "$EDIT_DIR" ]] || return 0
  local report
  for report in "${STATE}"/push-*.tsv; do
    [[ -f "$report" ]] || continue
    if awk -F'\t' '
        $1 == "# intent" { open[$3] = 1 } $1 == "# refused" { delete open[$2] }
        !/^#/ && NF > 5 { wrote = 1 }
        END { for (k in open) wrote = 1; exit !wrote }' "$report"; then
      return 0
    fi
  done
  project_private_remove "$EDIT_DIR" || cr_warn "the pages fetched for this publish could not be deleted: ${EDIT_DIR}"
}

# True when a publish or a named edit from this computer gave the key this content
# and no undo of it has begun: <key> <etag> <environment, or * for any>. With
# "proved" as a fourth word, only one whose page was then seen being served counts.
published_here() {
  local key="$1" etag="$2" env="$3" proved="${4:-}" report
  for report in "$(project_private_root)"/archive-edits/*/${env}/state/push-*.tsv; do
    [[ -f "$report" && "$report" != *.rollback.tsv ]] || continue
    [[ ! -f "${report%.tsv}.rollback.tsv" && ! -f "${report%.tsv}.rollback-pending.txt" ]] || continue
    [[ -z "$proved" || ! ( -s "${report%/*}/invalidation-pending.txt" || -e "${report%/*}/push-unproved" ) ]] || continue
    if awk -F'\t' -v k="$key" -v e="$etag" '!/^#/ && $2 == k && $6 == e { found = 1 } END { exit !found }' "$report"; then
      return 0
    fi
  done
  return 1
}

copy_retry() {
  printf 'finish it by running the same command again: bash scripts/archive-edit.sh publish --target %s%s' "$TARGET_ENV" "$(rerun_flags)"
}

# Every file changed in the copy since it was downloaded, by its address. All that
# is wrong is named at once, before anything reaches AWS.
read_copy_edits() {
  local kind etag key problem dir missing=0 left=() list="${WORK_DIR}/copy-edits"
  project_private_no_links "${COPY_DIR}/.footbag-copy" || cr_die "REFUSING: your copy of the archive is a link or lies behind one"
  [[ -f "${COPY_DIR}/.footbag-copy/record.jsonl" ]] \
    || cr_die "there is no copy of the archive to publish from yet: make it with bash scripts/fetch-archive-copy.sh, then edit any page in ${COPY_DIR}"
  # A folder that cannot be read would leave a file out of the set, unsaid.
  "${COPY_STATE[@]}" edits --copy "$COPY_DIR" > "$list" 2> "${list}.err" \
    || cr_die "your copy of the archive could not be read in full, so nothing was published: $(aws_said "${list}.err")"
  while IFS=$'\t' read -r -d '' kind etag key; do
    case "$kind" in
      S) left+=("$key"); continue ;;
      M) missing=$((missing + 1)); continue ;;
      L) cr_error "${key} is a link or not a file; put the file itself there"; continue ;;
    esac
    if [[ ! -r "${COPY_DIR}/${key}" ]]; then
      cr_error "${key} is not a file that can be read"
    elif problem="$(key_problem "$key")"; then
      cr_error "${key} is ${problem}, which this script never writes"
    elif ! content_type_for "$key" > /dev/null; then
      cr_error "${key} is not a kind of file the archive serves"
    else
      PUB_KEYS+=("$key")
      PUB_FILE["$key"]="${COPY_DIR}/${key}"
      [[ "$etag" == "-" ]] || PUB_BASE["$key"]="\"${etag}\""
    fi
  done < "$list"
  [[ "${#CR_ERRORS[@]}" -eq 0 ]] || cr_die "REFUSING: fix or take out what is named above; nothing was published"
  if [[ "${#left[@]}" -gt 0 ]]; then
    echo "Left out, because they are an editor's own or hidden files:"
    printf '  %s\n' "${left[@]}"
  fi
  [[ "$missing" -eq 0 ]] || echo "${missing} page(s) are missing from your copy. That withdraws nothing; the next download brings them back."
  # A publish that stopped after writing a page may never have refreshed it at the
  # edge. A download since then takes the page as production's, so it is no longer
  # an edit, and would be left unrefreshed.
  for dir in "$(project_private_root)"/archive-edits/publish-*/"$TARGET_ENV"; do
    [[ -d "${dir}/tree" ]] && compgen -G "${dir}/state/push-*.tsv" > /dev/null || continue
    while IFS= read -r key; do
      [[ -z "${PUB_FILE[$key]+x}" && -f "${dir}/tree/${key}" ]] || continue
      cmp -s -- "${dir}/tree/${key}" "${COPY_DIR}/${key}" || continue
      PUB_KEYS+=("$key")
      PUB_FILE["$key"]="${COPY_DIR}/${key}"
    done < <(maybe_written "$dir")
  done
  if [[ "${#PUB_KEYS[@]}" -eq 0 ]]; then
    echo "Nothing to publish: you have changed nothing in ${COPY_DIR} since it was downloaded or last published to production."
    cr_unproved "what the ${TARGET_ENV} archive holds, which was not read"
    cr_finish
  fi
}

mode_publish() {
  local problem key
  if [[ -n "$FILE" ]]; then
    [[ -f "$FILE" ]] || cr_die "there is no such file: ${FILE}"
    if problem="$(key_problem "$KEY")"; then cr_die "REFUSING: --key names ${problem}: ${KEY}"; fi
    PUB_KEYS=("$KEY")
    PUB_FILE["$KEY"]="$FILE"
    local base
    base="$("${COPY_STATE[@]}" etag --copy "$COPY_DIR" --key "$KEY" 2> "${WORK_DIR}/etag.err")" \
      || cr_die "the record of your copy of the archive could not be read, so nothing was published: $(aws_said "${WORK_DIR}/etag.err")"
    [[ -z "$base" ]] || PUB_BASE["$KEY"]="\"${base}\""
  else
    FROM_COPY=1
    read_copy_edits
  fi
  terminal_present || cr_die "no terminal to confirm on: a publish shows its changes and asks for APPLY"
  settle_identity
  require_bucket_source
  require_signing_key
  read_distribution
  cr_cleanup publish_leftovers

  KEYS_FILE="${WORK_DIR}/publish-keys.txt"
  printf '%s\n' "${PUB_KEYS[@]}" > "$KEYS_FILE"
  PULLED_KEYS_FROM="--key"
  [[ "$FROM_COPY" -eq 0 ]] || PULLED_KEYS_FROM="your copy of the archive"
  do_pull
  load_ledger
  for key in "${PUB_KEYS[@]}"; do
    mkdir -p -- "$(dirname -- "${TREE}/${key}")"
    cat -- "${PUB_FILE[$key]}" > "${TREE}/${key}" || cr_die "${key} could not be read; nothing was published"
    # Of the copy just made, which is what gets published whatever happens next to
    # the file it came from.
    PUB_SHA["$key"]="$(sha_of "${TREE}/${key}")"
  done
  do_check

  # Judged after the check, which re-encodes a picture or video: one published
  # before is only then the same as the live file.
  local changed=() fresh=()
  for key in "${PUB_KEYS[@]}"; do
    if [[ -z "${LEDGER_SHA[$key]+x}" ]]; then fresh+=("$key")
    elif [[ "$(sha_of "${TREE}/${key}")" == "${LEDGER_SHA[$key]}" ]]; then PUB_LIVE["$key"]=1
    else changed+=("$key")
    fi
  done
  echo ""
  echo "Publishing to ${TARGET_ENV}:"
  for key in ${fresh+"${fresh[@]}"}; do echo "  NEW           ${key} (the archive has nothing at this address)"; done
  for key in ${changed+"${changed[@]}"}; do echo "  changed       ${key}"; done
  for key in "${PUB_KEYS[@]}"; do
    [[ -z "${PUB_LIVE[$key]+x}" ]] || echo "  already live  ${key} (refreshed, in case an earlier run stopped before the site was)"
  done

  if [[ "${#PUB_LIVE[@]}" -eq "${#PUB_KEYS[@]}" ]]; then
    # A publish stopped after its write leaves the archive right and the site still
    # serving the old page, so the page is refreshed and read before saying it is.
    echo "Nothing to publish: the ${TARGET_ENV} archive already holds exactly what you have."
    confirm_change "Type APPLY to refresh ${#PUB_KEYS[@]} file(s) on the ${TARGET_ENV} site: " \
      || cr_die "Not confirmed; nothing was invalidated."
    for key in "${PUB_KEYS[@]}"; do
      INVALIDATE+=("$key")
      EXPECT["$key"]="${LEDGER_ETAG[$key]}"
    done
    local retry="run the same publish again to retry it"
    [[ "$FROM_COPY" -eq 0 ]] || retry="$(copy_retry)"
    invalidate_and_verify publish "$retry"
    cr_proved "the ${TARGET_ENV} archive already held every file as you have it"
    if [[ "$INVALIDATE_PROVED" -eq 1 ]]; then
      clear_older_publishes
      keep_published
      say_published
    fi
    cr_finish
  fi

  echo ""
  # A page that is live as it was when you downloaded it holds nothing you have not
  # seen. Nor does staging's when this computer put it there, which is how a page is
  # tried more than once. A file kept elsewhere is never recorded as published in the
  # copy, so for it any publish from this computer counts.
  local stale=() unknown=()
  for key in ${changed+"${changed[@]}"}; do
    if [[ -n "${PUB_BASE[$key]+x}" ]]; then
      [[ "${PUB_BASE[$key]}" != "${LEDGER_ETAG[$key]}" ]] || continue
      if [[ "$FROM_COPY" -eq 0 ]]; then
        ! published_here "$key" "${LEDGER_ETAG[$key]}" '*' || continue
      elif [[ "$TARGET_ENV" == "staging" ]]; then
        ! published_here "$key" "${LEDGER_ETAG[$key]}" staging || continue
      fi
      stale+=("$key")
    else
      ! published_here "$key" "${LEDGER_ETAG[$key]}" '*' || continue
      unknown+=("$key")
    fi
  done
  if [[ "${#stale[@]}" -gt 0 ]]; then
    echo "The live page changed after you last downloaded it. Read the lines marked + and - with care: publishing may undo someone else's change. This is so for:"
    printf '  %s\n' "${stale[@]}"
  fi
  if [[ "${#unknown[@]}" -gt 0 ]]; then
    echo "This computer has no downloaded copy of the live page to compare with, and did not publish it. Read the lines marked + with care: they may put back something that was removed. This is so for:"
    printf '  %s\n' "${unknown[@]}"
  fi
  if [[ "$TARGET_ENV" == "production" ]]; then
    local withdrawn=()
    for key in ${fresh+"${fresh[@]}"}; do
      [[ -z "${PUB_BASE[$key]+x}" ]] || withdrawn+=("$key")
    done
    if [[ "${#withdrawn[@]}" -gt 0 ]]; then
      echo "Production had this page when you last downloaded it and has none now, so publishing puts back something that was removed. This is so for:"
      printf '  %s\n' "${withdrawn[@]}"
    fi
    for key in ${fresh+"${fresh[@]}"} ${changed+"${changed[@]}"}; do
      if published_here "$key" "$(etag_of "${TREE}/${key}")" staging proved; then
        echo "This exact file was published to staging from this computer: ${key}"
      else
        echo "This file was not published to staging from this computer: ${key}"
      fi
    done
  fi
  mode_push
}

case "$MODE" in
  publish) mode_publish ;;
  pull) mode_pull ;;
  preview) mode_preview ;;
  check) mode_check ;;
  push) mode_push ;;
  rollback) mode_rollback ;;
esac
