#!/usr/bin/env bash
# private-copies.sh
#
# Shows every private copy this computer holds for the project, and deletes the
# one you name. A private copy is anything a project script downloaded that can
# show real people's details: old-site pages being corrected, or a copy of the
# old site. They are kept in ~/footbag-project-dev/private and nowhere else.
#
# The list gives each copy's name, size and age, marks one over 30 days old, and
# marks one that holds changes nobody published or pushed: the copy of the old
# site (archive-copy), whose age is the time since it was last brought up to
# date, or an archive edit. Nothing is deleted for being old: the work may be
# unfinished. A delete of archive-copy that was stopped leaves it under the name
# archive-copy-being-deleted-<number>, marked in the list; delete that to finish.
#
# Usage:
#   bash scripts/private-copies.sh                  # list them
#   bash scripts/private-copies.sh --delete <name>  # delete one
#
# Flags:
#   --delete <name>   Delete the copy the list shows under that name, after a
#                     typed APPLY at a terminal, and prove it is gone.
#   -h, --help        This text.
#
# What it refuses:
#   - a name the list does not show, or one that is not a plain name;
#   - to delete through a link, or anything outside the private folder;
#   - to delete the copy of the old site while a download into it is running, or when
#     its files changed while the question waited for an answer;
#   - to delete with no terminal to confirm on.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-2}"
}

DELETE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --delete)
      [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: --delete requires a name" >&2; exit 2; }
      DELETE="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$DELETE" in
  */*|.|..|archive-edits)
    echo "ERROR: --delete takes one name from the list: ${DELETE}" >&2
    exit 2 ;;
esac

# shellcheck source=lib/project-folder.sh
source "${SCRIPT_DIR}/lib/project-folder.sh"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

PRIVATE="$(project_private_root)"
OLD_DAYS=30
# What the copy of the old site keeps about itself, by which an edit is known.
COPY_RECORD=".footbag-copy/record.jsonl"
# That copy, and what its name gains while it is being deleted.
SITE_COPY="${PRIVATE}/archive-copy"
GOING_MARK="-being-deleted-"

# Every copy, NUL-separated: each archive edit, then everything else, hidden
# names included. An edits folder that is a link is listed as the link it is,
# and what lies behind it is not this machine's copy.
copies() {
  [[ -d "$PRIVATE" ]] || return 0
  local entry edits="${PRIVATE}/archive-edits"
  shopt -s nullglob dotglob
  if [[ ! -L "$edits" ]]; then
    for entry in "$edits"/*; do printf '%s\0' "$entry"; done
  fi
  for entry in "$PRIVATE"/*; do
    [[ "$entry" == "$edits" && ! -L "$edits" ]] || printf '%s\0' "$entry"
  done
}

file_count() { find "$1" -type f | grep -c '' || [[ $? == 1 ]]; }

# Days since the oldest download in it. An edit records each download in a file
# written once; any other copy is dated by its folder.
age_days() {
  local path="$1" oldest="" at f
  # The old site's copy marks each run that brought all of it up to date.
  for f in "${path}/${COPY_RECORD}" "${path}/${COPY_RECORD%/*}/updated"; do
    [[ ! -f "$f" ]] || oldest="$(stat -c %Y -- "$f")"
  done
  for f in "$path"/*/state/meta; do
    [[ -f "$f" ]] || continue
    at="$(stat -c %Y -- "$f")"
    [[ -n "$oldest" && "$oldest" -le "$at" ]] || oldest="$at"
  done
  [[ -n "$oldest" ]] || oldest="$(stat -c %Y -- "$path")"
  echo $(( ( $(date +%s) - oldest ) / 86400 ))
}

# The environments of an edit whose pages hold a change that was not pushed.
unpushed_in() {
  local path="$1" dir
  for dir in "$path"/staging "$path"/production; do
    [[ -d "$dir" && ! -L "$dir" && ! -f "${dir}/state/deleting" ]] || continue
    if project_edit_unpushed "$dir"; then printf '%s ' "${dir##*/}"; fi
  done
}

# The pages of the old site's copy that were edited or added and are not on
# production, one a line. Fails when they cannot be told apart.
unpublished_in() {
  local list kind key
  list="$(mktemp)"
  if ! python3 "${SCRIPT_DIR}/lib/archive_copy_state.py" edits --copy "$1" > "$list"; then
    rm -f -- "$list"
    return 1
  fi
  while IFS=$'\t' read -r -d '' kind _ key; do
    [[ "$kind" != [ENL] ]] || printf '%s\n' "$key"
  done < "$list"
  rm -f -- "$list"
}

describe() {
  local path="$1" age notes="" unpushed
  if [[ -L "$path" ]]; then
    printf '  %s  is a link, which no project script makes\n' "${path##*/}"
    return 0
  fi
  age="$(age_days "$path")"
  if [[ "$path" == "$PRIVATE"/archive-edits/* ]]; then
    if compgen -G "${path}/*/state/deleting" > /dev/null; then notes+="; deletion not finished, push it again to finish"; fi
    if compgen -G "${path}/*/tree" > /dev/null; then
      unpushed="$(unpushed_in "$path")"
      [[ -z "$unpushed" ]] || notes+="; changed but not pushed: ${unpushed% }"
      [[ "$age" -le "$OLD_DAYS" ]] || notes+="; over ${OLD_DAYS} days old"
    else
      if compgen -G "${path}/*/published" > /dev/null; then
        notes+="; your published files, and any report that undoes them"
      else
        notes+="; undo reports only, no pages"
      fi
    fi
  else
    [[ "$path" != "${SITE_COPY}${GOING_MARK}"* ]] || notes+="; deletion not finished, delete it again to finish"
    if [[ -f "${path}/${COPY_RECORD}" ]]; then
      if unpushed="$(unpublished_in "$path")"; then
        [[ -z "$unpushed" ]] || notes+="; $(grep -c '' <<< "$unpushed") page(s) you changed are not published"
      else
        notes+="; could not tell whether it holds changes of yours"
      fi
    fi
    [[ "$age" -le "$OLD_DAYS" ]] || notes+="; over ${OLD_DAYS} days old"
  fi
  printf '  %s  %s file(s), %s day(s) old%s\n' "${path##*/}" "$(file_count "$path")" "$age" "$notes"
}

mapfile -d '' -t FOUND < <(copies)

if [[ -z "$DELETE" ]]; then
  if [[ "${#FOUND[@]}" -eq 0 ]]; then
    echo "No private copies on this computer (${PRIVATE})."
  else
    echo "Private copies on this computer (${PRIVATE}):"
    for path in "${FOUND[@]}"; do describe "$path"; done
    echo "Delete one with: bash scripts/private-copies.sh --delete <name>"
  fi
  cr_proved "every folder under ${PRIVATE} is listed"
  cr_finish
fi

TARGET=""
for path in ${FOUND+"${FOUND[@]}"}; do
  [[ "${path##*/}" == "$DELETE" ]] || continue
  [[ -z "$TARGET" ]] || cr_die "two copies are named ${DELETE}: ${TARGET} and ${path}; nothing was deleted"
  TARGET="$path"
done
[[ -n "$TARGET" ]] || cr_die "there is no private copy named ${DELETE}; nothing was deleted"
project_private_no_links "$TARGET" || cr_die "${TARGET} is a link or lies behind one; nothing was deleted"

# A running download moves files in, and deleting them as they land would lose
# them. Asked before the question and again after it, since one can start meanwhile.
refuse_while_downloading() {
  local state
  [[ -d "${TARGET}/${COPY_RECORD%/*}" ]] || return 0
  state="$(python3 "${SCRIPT_DIR}/lib/archive_copy_state.py" busy --copy "$TARGET")" \
    || cr_die "could not tell whether a download into ${TARGET} is running; nothing was deleted"
  [[ -z "$state" ]] || cr_die "A download into this copy is running. Let it finish, then run this again. Nothing was deleted."
}
refuse_while_downloading
if [[ "$TARGET" == "$SITE_COPY" ]]; then
  # Taken before anything is said about it, so an answer covers only what was described.
  HOLDS="$(python3 "${SCRIPT_DIR}/lib/archive_copy_state.py" holds --copy "$TARGET")" \
    || cr_die "could not tell what ${TARGET} holds; nothing was deleted"
fi

echo "About to delete from this computer:"
echo "  ${TARGET}"
describe "$TARGET"
if [[ -d "${TARGET}/${COPY_RECORD%/*}" ]]; then
  if [[ ! -f "${TARGET}/${COPY_RECORD}" ]] || ! unpublished="$(unpublished_in "$TARGET")"; then
    echo "The record of what was downloaded is missing or damaged, so pages you changed here cannot be listed."
  elif [[ -n "$unpublished" ]]; then
    echo "These pages exist only here, and deleting the copy loses your changes to them:"
    while IFS= read -r page; do printf '  %s\n' "$page"; done <<< "$unpublished"
  fi
  echo "Files moved here from the old site's copy are nowhere else on this computer. Getting this copy back means downloading all $(du -sh --apparent-size -- "$TARGET" | cut -f1) of it from production."
fi
if compgen -G "${TARGET}/*/state/push-*.tsv" > /dev/null; then
  echo "It holds the report(s) that undo a push. Without them, a push is undone"
  echo "from the archive's own versions instead (scripts/restore-bucket.sh)."
fi
if ! confirm_from_tty "Type APPLY to delete it: " "APPLY"; then
  cr_die "Not confirmed; nothing was deleted."
fi
refuse_while_downloading
GOING="$TARGET"
if [[ "$TARGET" == "$SITE_COPY" ]]; then
  # Renamed first, whether or not it records its downloads, so a download that starts
  # during a long delete makes a folder of its own and nothing it moves in is deleted.
  # The rename holds the download's own lock, so none can start just before it.
  GOING="${TARGET}${GOING_MARK}$$"
  python3 "${SCRIPT_DIR}/lib/archive_copy_state.py" set-aside --copy "$TARGET" --to "$GOING" --holds "$HOLDS" \
    || cr_die "${TARGET} could not be set aside for deleting; nothing was deleted"
fi
project_private_remove "$GOING" \
  || cr_die "${GOING} was not fully deleted; finish with: bash scripts/private-copies.sh --delete ${GOING##*/}"
echo "Deleted ${TARGET}."
cr_proved "${TARGET} is gone from this computer"
cr_finish
