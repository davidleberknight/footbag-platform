#!/usr/bin/env bash
# fetch-archive-copy.sh
#
# Brings this computer's copy of production's Legacy Archive up to date, moving
# only what changed. Production's archive is the source of truth; the copy is
# where a person edits its pages, in place, and
# scripts/archive-edit.sh publish finds what they changed.
#
#   bash scripts/fetch-archive-copy.sh
#
# Run as the operator, or by an invited developer under their own name, through
# the dev-and-tester job role:
#   bash scripts/as-dev-tester.sh --account <your_name> \
#     bash scripts/fetch-archive-copy.sh [--prefix <key-prefix>]
# Either way the trail names who fetched, and nothing on production is written.
#
# What each run does with a file:
#   changed or new on production, not edited here    downloaded
#   edited here, unchanged on production             kept, listed as waiting
#   edited here, and changed on production too       kept, and named in a warning
#   gone from production, not edited here            removed
#   gone from production, edited here                kept, and named in a warning
#   a new file of yours                              kept, listed as waiting
# So a second run moves nothing. A run that stopped is finished by running it
# again. To drop an edit, delete the file and run this.
#
# The first run on a computer that holds the old site's own copy moves each file out
# of it once its content is proved to be production's, and downloads only the rest,
# so nothing is held twice. A file that is not proved stays there. From a copy on
# another disk the files are copied instead. The old site's copy is marked as moved
# from, and scripts/backup-legacy-mirror.sh then refuses to back it up.
#
# Where the copy is: ~/footbag-project-dev/private/archive-copy, mode 700. Fixed,
# never inside the checkout: a copy inside it is one `git add` away from a commit,
# and the pages carry old member contact details. Its hidden .footbag-copy folder
# records what was downloaded, which is how an edit is known; leave it there.
# scripts/private-copies.sh lists the copy and deletes it.
#
# What it refuses to do:
#   - Run as any identity but footbag-operator or a named session of the
#     FootbagDevTester role, proved by sts get-caller-identity.
#   - Make the copy without a typed yes. The first fetch says how much it brings,
#     from where and to where, and asks at the terminal; no flag answers. Bringing
#     a copy up to date asks nothing.
#   - Download more than 50 MB of files that the old site's copy on this computer
#     holds at the same size but that could not be proved the same. It stops before
#     any download and names them.
#   - Start, on any run, when the disk lacks room for what is new to it.
#   - Overwrite or delete a file that was edited here.
#   - Change anything when the listing fails, matches nothing, or, for the whole
#     archive, holds no front page.
#   - Write the copy inside the repository checkout.
#
# Usage:
#   bash scripts/fetch-archive-copy.sh                       # the whole archive
#   bash scripts/fetch-archive-copy.sh --prefix newsletters/ # one part of it
#
# Flags:
#   --prefix <p>   Bring only the files whose address begins with <p> up to date.
#                  Everything else in the copy is left as it is. Letters, digits
#                  and . _ - / only, no leading slash and no `..`.
#   -h, --help     This text.
#
# Test seams (CI only; nobody else sets these): FOOTBAG_AWS_BIN replaces the AWS
# CLI for the listing and the download, and FETCH_ARCHIVE_CAPTURE_DIR names
# another folder as the old site's copy. The run says so on stderr, because a run
# through a stand-in proves nothing about the archive. The identity proof has its
# own seams in the shared identity library.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot truncate the help text or run past it into the script body.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-2}"
}

PREFIX=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      PREFIX="${2:-}"
      shift 2 || { echo "ERROR: --prefix requires an argument" >&2; exit 2; }
      [[ -n "$PREFIX" ]] || { echo "ERROR: --prefix requires a non-empty argument" >&2; exit 2; }
      ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage 2 ;;
  esac
done

# The prefix becomes a path under the copy's root, where .. climbs out of it.
if [[ -n "$PREFIX" ]]; then
  if [[ ! "$PREFIX" =~ ^[A-Za-z0-9._-][A-Za-z0-9._/-]*$ || "$PREFIX" == *..* ]]; then
    echo "ERROR: --prefix must be letters, digits and . _ - / only, with no leading slash and no '..': ${PREFIX}" >&2
    exit 2
  fi
fi

# The AWS identity this run uses, proved rather than inherited.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/project-folder.sh
source "${SCRIPT_DIR}/lib/project-folder.sh"
# Every refusal and every problem the tools print is listed once in the closing
# report at the end; the exit status follows from it.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

AWS_BIN="${FOOTBAG_AWS_BIN:-aws}"
[[ -n "${FOOTBAG_AWS_BIN:-}" ]] && echo "NOTE: using a stand-in for the AWS CLI; this run proves nothing about the archive." >&2
CAPTURE_DIR="${FETCH_ARCHIVE_CAPTURE_DIR:-${REPO_ROOT}/legacy_data/legacy_mirror/mirror_footbag_org/www.footbag.org}"
[[ -n "${FETCH_ARCHIVE_CAPTURE_DIR:-}" ]] && echo "NOTE: using a stand-in for the old site's copy: ${FETCH_ARCHIVE_CAPTURE_DIR}" >&2

# Spelled out rather than read from terraform output: the role cannot read
# production's state, and the grant on the role names this same bucket, which
# the production tree names footbag-<environment>-archive.
SOURCE_BUCKET="footbag-production-archive"
COPY_ROOT="$(project_private_root)/archive-copy"
COPY_STATE=(python3 -u "${SCRIPT_DIR}/lib/archive_copy_state.py")
command -v python3 >/dev/null 2>&1 || cr_die "python3 is needed to compare the copy with production"

# ---- 1. Where the copy goes -----------------------------------------------------

# Resolved through any symlink on the way, so a link from the home directory
# into the checkout is caught as well as a home directory inside it. The check
# resolves the deepest folder that already exists and runs before anything is
# created, so a refused run leaves no folder behind inside the checkout.
copy_parent="${COPY_ROOT%/*}"
existing="$copy_parent"
missing=""
while [[ ! -d "$existing" ]]; do
  missing="/${existing##*/}${missing}"
  existing="${existing%/*}"
done
copy_parent_real="$(cd "$existing" && pwd -P)${missing}"
repo_real="$(cd "$REPO_ROOT" && pwd -P)"
if [[ "$copy_parent_real/" == "$repo_real/"* ]]; then
  cr_die "the copy would land inside the repository checkout (${copy_parent_real}); nothing was fetched"
fi
project_private_no_links "${COPY_ROOT}/.footbag-copy" || cr_die "the copy's folder is a link or lies behind one; nothing was fetched"

# ---- 2. Identity --------------------------------------------------------------

aws_profile_ensure || cr_die "could not settle the AWS identity this run fetches as"
if [[ "$AWS_IDENTITY_ARN" == *":user/footbag-operator" ]]; then
  echo "== fetching as footbag-operator" >&2
else
  aws_identity_require_assumed_role "$FOOTBAG_DEV_TESTER_ROLE" \
    || cr_die "the archive copy is fetched as footbag-operator, or as the ${FOOTBAG_DEV_TESTER_ROLE} role through scripts/as-dev-tester.sh"
  echo "== fetching as ${AWS_IDENTITY_SESSION_NAME}" >&2
fi

# ---- 3. What production holds ----------------------------------------------------

WORK_DIR="$(mktemp -d /tmp/footbag-fetch-archive.XXXXXX)"
cr_cleanup rm -rf "${WORK_DIR}"

LIST_ARGS=(s3api list-objects-v2 --bucket "$SOURCE_BUCKET" --query 'Contents[].[Key,Size,ETag]' --output json)
[[ -z "$PREFIX" ]] || LIST_ARGS+=(--prefix "$PREFIX")
LISTING="${WORK_DIR}/listing.json"
if ! "$AWS_BIN" "${LIST_ARGS[@]}" > "$LISTING" 2> "${WORK_DIR}/listing.err"; then
  cr_die "could not list s3://${SOURCE_BUCKET}/${PREFIX}: $(grep -v '^[[:space:]]*$' "${WORK_DIR}/listing.err" | tail -n 1 || [[ $? == 1 ]]); nothing was changed"
fi
"${COPY_STATE[@]}" need --listing "$LISTING" --capture "$CAPTURE_DIR" --copy "$COPY_ROOT" > "${WORK_DIR}/need.txt" 2> "${WORK_DIR}/need.err" \
  || cr_die "the listing of s3://${SOURCE_BUCKET}/${PREFIX} could not be read: $(tail -n 1 "${WORK_DIR}/need.err"); nothing was changed"
read -r LISTED BYTES HERE HERE_BYTES NEW_BYTES HOW < "${WORK_DIR}/need.txt"
if [[ "$LISTED" -eq 0 ]]; then
  cr_die "no key in s3://${SOURCE_BUCKET} begins with '${PREFIX}'; the copy was left as it was"
fi
# Files production no longer lists are removed from the copy, so a listing without
# the front page is not taken for the archive.
if [[ -z "$PREFIX" ]] && ! grep -qF '"index.html"' "$LISTING"; then
  cr_die "the listing of s3://${SOURCE_BUCKET} holds ${LISTED} file(s) and no front page, so it was not read as the archive; nothing was changed"
fi
echo "Production holds ${LISTED} file(s)${PREFIX:+ under ${PREFIX}}."

# ---- 4. The first fetch asks -------------------------------------------------------

size_of() { awk -v b="$1" 'BEGIN { if (b < 1e9) printf "%.1f MB", b / 1e6; else printf "%.1f GB", b / 1e9 }'; }

# Every run checks the room, since one that follows a small first fetch may bring the rest.
existing="$COPY_ROOT"
while [[ ! -d "$existing" ]]; do existing="${existing%/*}"; done
# A file moved on the same disk takes no new space, so only the rest is counted.
free="$(df -Pk "$existing" | awk 'NR == 2 { printf "%.0f", $4 * 1024 }')"
if awk -v b="$NEW_BYTES" -v f="$free" 'BEGIN { exit !(b * 1.02 > f) }'; then
  cr_die "the copy needs $(size_of "$NEW_BYTES") and this disk has less than that free; nothing was fetched"
fi

if [[ ! -f "${COPY_ROOT}/.footbag-copy/record.jsonl" ]]; then
  rest="$(size_of $((BYTES - HERE_BYTES)))"
  if [[ "$HERE" -eq 0 ]]; then
    sources=", all downloaded."
  elif [[ "$HOW" == "move" ]]; then
    sources=". Up to ${HERE} of them ($(size_of "$HERE_BYTES")) are moved, not copied, out of the old site's copy already on this computer (${CAPTURE_DIR}), and the rest (${rest}) are downloaded."
  else
    sources=". Up to ${HERE} of them are copied from the old site's copy on another disk (${CAPTURE_DIR}), taking $(size_of "$HERE_BYTES") here, and the rest (${rest}) are downloaded."
  fi
  project_private_consent \
    "the old footbag.org archive: ${LISTED} file(s), $(size_of "$BYTES")${PREFIX:+, whose address starts with ${PREFIX}}${sources} Later runs bring only what changed." \
    "the production archive" "$COPY_ROOT" \
    "by you, when you no longer need it." "archive-copy" \
    || cr_die "not agreed; nothing was fetched"
fi
project_private_create "$COPY_ROOT" || cr_die "could not create ${COPY_ROOT}; nothing was fetched"

# ---- 5. Bring it up to date --------------------------------------------------------

REFRESH_LOG="${WORK_DIR}/refresh.txt"
refresh_rc=0
"${COPY_STATE[@]}" refresh --copy "$COPY_ROOT" --listing "$LISTING" --capture "$CAPTURE_DIR" \
  --bucket "$SOURCE_BUCKET" --aws "$AWS_BIN" --prefix "$PREFIX" 2>&1 | tee "$REFRESH_LOG" || refresh_rc="${PIPESTATUS[0]}"
cr_harvest --errors '^ERROR: ' --warnings '^WARNING: ' "the copy" "$REFRESH_LOG"
if [[ "$refresh_rc" -ne 0 && "${#CR_ERRORS[@]}" -eq 0 ]]; then
  cr_error "bringing the copy up to date stopped with status ${refresh_rc}: $(tail -n 1 "$REFRESH_LOG")"
fi

# find's exact-mode test rather than stat, whose flags differ between Linux and
# macOS.
if [[ -z "$(find "$COPY_ROOT" -maxdepth 0 -perm 0700)" ]]; then
  cr_error "the copy's folder ${COPY_ROOT} is not mode 700"
fi
[[ "${#CR_ERRORS[@]}" -eq 0 ]] || cr_die "the copy at ${COPY_ROOT} is not complete; run this again to finish it"
HELD="$(sed -n 's/^HELD: //p' "$REFRESH_LOG")"
cr_proved "${HELD} of production's ${LISTED} file(s)${PREFIX:+ under ${PREFIX}} are in ${COPY_ROOT} as production holds them; any other is named above"
echo "The copy is in ${COPY_ROOT}. Edit any page there, then: bash scripts/archive-edit.sh publish --target staging"
cr_finish
