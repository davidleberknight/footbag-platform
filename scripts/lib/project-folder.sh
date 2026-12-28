# shellcheck shell=bash
# project-folder.sh -- the one place a developer's downloads for this project go.
#
# Everything a script downloads for a person to keep lands in
# ~/footbag-project-dev, outside every checkout, so nothing in it can be
# committed and a person knows where to look and what to delete. Public data goes
# in public-site-data/ and anything holding real people's details in private/.
# The path is fixed rather than taken from a variable, so ambient state in a
# shell cannot send private pages somewhere else.
#
# A private copy is written only after the person has been told what it is, where
# it comes from, its full path and when it is deleted, and has typed yes. No flag
# answers that. No folder on the way may be a link: one would send the copy to a
# shared or synced folder, or turn a deletion here into a deletion elsewhere.
#
# Functions (each prints its own refusal on stderr and returns 1):
#   project_private_root               prints the private folder's path
#   project_private_no_links <path>    true when no existing folder from the
#                                      project folder down to <path> is a link
#   project_private_consent <what> <from> <saved-to> <deleted> <name>
#                                      true only after a typed yes
#   project_private_create <path>      the folder, mode 700, and the README
#   project_private_remove <path>      deletes it and proves it gone
#   project_edit_unpushed <dir>        true when an archive edit's pages differ
#                                      from what was last downloaded or pushed

_PROJECT_FOLDER_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# confirm_from_tty: the shared prompt, read from the terminal, refused without one.
# shellcheck source=host-env-remote.sh
source "${_PROJECT_FOLDER_LIB_DIR}/host-env-remote.sh"

project_folder_root() { printf '%s\n' "${HOME}/footbag-project-dev"; }
project_private_root() { printf '%s\n' "${HOME}/footbag-project-dev/private"; }

# The path must be the private folder or inside it, spelled plainly.
_project_private_inside() {
  local path="$1" root
  root="$(project_private_root)"
  case "$path/" in
    */../*|*/./*|*//*) ;;
    "${root}/"*) return 0 ;;
  esac
  echo "ERROR: ${path} is not inside ${root}" >&2
  return 1
}

project_private_no_links() {
  local path="$1" at rest part
  _project_private_inside "$path" || return 1
  at="$(project_folder_root)"
  rest="${path#"$at"}"
  while :; do
    if [[ -L "$at" ]]; then
      echo "ERROR: ${at} is a link; private copies are kept only in real folders" >&2
      return 1
    fi
    rest="${rest#/}"
    [[ -n "$rest" ]] || return 0
    part="${rest%%/*}"
    rest="${rest#"$part"}"
    at="${at}/${part}"
  done
}

project_private_consent() {
  local what="$1" from="$2" saved="$3" deleted="$4" name="$5"
  {
    echo ""
    echo "PRIVATE DOWNLOAD"
    printf '  What:     %s\n' "$what"
    echo "            It can show old members' names, addresses, phone numbers"
    echo "            and email addresses."
    printf '  From:     %s\n' "$from"
    printf '  Saved to: %s\n' "$saved"
    printf '  Deleted:  %s\n' "$deleted"
    printf '            Sooner: bash scripts/private-copies.sh --delete %s\n' "$name"
    echo "  Keep it only on an encrypted disk. Do not copy it elsewhere or commit it."
  } >&2
  # Answered at the terminal only, whatever the caller's own flags say.
  if ! ASSUME_YES="no" confirm_from_tty "Download it to this computer? Type yes or no: " "yes"; then
    echo "ERROR: you did not agree to this download, so nothing is downloaded." >&2
    return 1
  fi
}

project_private_create() {
  local path="$1" root readme
  project_private_no_links "$path" || return 1
  root="$(project_folder_root)"
  readme="${root}/README.txt"
  mkdir -p -- "$root" || return 1
  ( umask 077; mkdir -p -- "$path" ) || return 1
  chmod 700 -- "$(project_private_root)" "$path" || return 1
  [[ -e "$readme" || -L "$readme" ]] || cat > "$readme" <<'EOF'
Downloads for the footbag.org project. No code is kept here, and nothing here
belongs in GitHub.

public-site-data/  Public data for running the site on this computer.
private/           Copies that hold real people's details. Do not copy them
                   elsewhere, commit them or share them.

To see what private/ holds, run this in the footbag-platform folder:
  bash scripts/private-copies.sh
To delete one copy:
  bash scripts/private-copies.sh --delete <name>
EOF
}

project_private_remove() {
  local path="$1"
  project_private_no_links "$path" || return 1
  if [[ "$path" == "$(project_private_root)" ]]; then
    echo "ERROR: refusing to delete the whole private folder" >&2
    return 1
  fi
  rm -rf -- "$path" || return 1
  if [[ -e "$path" || -L "$path" ]]; then
    echo "ERROR: ${path} could not be deleted" >&2
    return 1
  fi
}

project_edit_unpushed() {
  local dir="$1" tree="$1/tree" ledger="$1/state/ledger.tsv" file key sha
  [[ -d "$tree" ]] || return 1
  [[ -f "$ledger" ]] || return 0
  while IFS= read -r -d '' file; do
    key="${file#"${tree}/"}"
    sha="$(sha256sum -- "$file" | cut -d' ' -f1)"
    awk -F'\t' -v k="$key" -v s="$sha" '$1 == k && $5 == s { found = 1 } END { exit !found }' "$ledger" || return 0
  done < <(find "$tree" \( -type f -o -type l \) -print0)
  while IFS=$'\t' read -r key _; do
    [[ -z "$key" || -e "${tree}/${key}" ]] || return 0
  done < "$ledger"
  return 1
}
