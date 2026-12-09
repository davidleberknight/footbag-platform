#!/usr/bin/env bash
# Production write gate. Production is never written by an unattended run: a
# change there takes a typed APPLY at a terminal, through confirm_from_tty in
# scripts/lib/host-env-remote.sh. This holds a new script to that rule from the
# day it is added.
#
# What counts as a writer, judged on the lines a script runs:
#
#   - any script under scripts/ that puts or deletes a stored parameter;
#   - a script that runs on a deployed host, or names its database directory,
#     and opens a database with sqlite3 other than with -readonly or mode=ro.
#
# A writer passes when it calls confirm_from_tty itself, or when
# scripts/ci/production-writes-allowlist.txt names it with its reason: the
# script that asks on its behalf, a typed prompt of its own, or why it cannot
# change production. A line there that matches no unconfirmed writer fails, so
# the list cannot go stale.
#
# What it does not prove: that every path through a script reaches the
# confirmation, nor a write made by a program the script starts in a container.
# It holds the presence of the confirmation; review holds the rest.
#
# Comments and printed text are not runs. A printing line that substitutes a
# command or feeds a pipe is read, because it runs something.
#
# Test seam: PRODUCTION_WRITES_ROOT scans another tree (CI only).

set -euo pipefail

ROOT="${PRODUCTION_WRITES_ROOT:-$(git rev-parse --show-toplevel)}"
if [[ -n "${PRODUCTION_WRITES_ROOT:-}" ]]; then
  echo "SYNTHETIC: scanning ${ROOT}/scripts, not this checkout." >&2
fi
cd "$ROOT"

ALLOWLIST="scripts/ci/production-writes-allowlist.txt"

mapfile -t files < <(find scripts -type f -name '*.sh' -not -path 'scripts/ci/*' 2>/dev/null | sort)
if (( ${#files[@]} == 0 )); then
  echo "FAIL: no shell scripts found under ${ROOT}/scripts, so nothing was checked." >&2
  exit 1
fi

COMMENT_RE='^[0-9]+:[[:space:]]*#'
TEXT_RE='^[0-9]+:[[:space:]]*(echo|printf|cr_[a-z_]+|crr_[a-z_]+|say|die|fail)([[:space:]]|$)'
RUNS_RE='\$\(|\|[[:space:]]*(sqlite3|aws|"\$)'
PARAM_RE='(^|[[:space:]])(put|delete)-parameters?([[:space:]]|$)'
# The argument has to look like a database or a flag, so a message saying that
# sqlite3 is missing is not read as an open.
SQLITE_RE='(^|[^[:alnum:]_./-])sqlite3[[:space:]]+(["'\''-]|\$\{?[A-Za-z_]*(DB|db)|\\$)'
SQLITE_SAFE_RE='sqlite3[[:space:]]+-readonly|mode=ro|command -v sqlite3|sqlite3 --version'
CONFIRM_RE='(^|[;&|!][[:space:]]*|[[:space:]])confirm_from_tty[[:space:]]+["'\'']'

# Lines of file $1 matching regex $2, as <number>:<text>, less comments and
# lines that only print. grep's 1 means no match; anything above is a failure.
run_lines() {
  local line
  local -a found=()
  mapfile -t found < <(grep -nE "$2" "$1" || [[ $? == 1 ]] || echo "0:UNREADABLE")
  for line in ${found[@]+"${found[@]}"}; do
    [[ "$line" == "0:UNREADABLE" ]] && { echo "FAIL: could not read $1" >&2; return 1; }
    [[ "$line" =~ $COMMENT_RE ]] && continue
    [[ "$line" =~ $TEXT_RE && ! "$line" =~ $RUNS_RE ]] && continue
    printf '%s\n' "$line"
  done
}

declare -A allowed=()
problems=0
if [[ -f "$ALLOWLIST" ]]; then
  while IFS=$'\t' read -r path reason; do
    [[ -z "$path" || "$path" == \#* ]] && continue
    if [[ -z "${reason:-}" ]]; then
      echo "FAIL: ${ALLOWLIST}: ${path} carries no reason." >&2
      problems=$((problems + 1))
    fi
    allowed["$path"]=1
  done < "$ALLOWLIST"
fi

writers=0
declare -A unconfirmed=()
for f in "${files[@]}"; do
  hits="$(run_lines "$f" "$PARAM_RE")"
  why="changes a stored parameter"
  if [[ -z "$hits" ]]; then
    if [[ "$f" == *-remote.sh || "$f" == scripts/internal/* ]] || grep -qF '/srv/footbag/db' "$f"; then
      hits="$(run_lines "$f" "$SQLITE_RE" | grep -vE "$SQLITE_SAFE_RE" || [[ $? == 1 ]])"
      why="opens a deployed host's database for writing"
    fi
  fi
  [[ -z "$hits" ]] && continue
  writers=$((writers + 1))
  [[ -n "$(run_lines "$f" "$CONFIRM_RE")" ]] && continue
  unconfirmed["$f"]=1
  [[ -n "${allowed[$f]:-}" ]] && continue
  first="${hits%%$'\n'*}"
  echo "FAIL: ${f}:${first%%:*} ${why} and never calls confirm_from_tty." >&2
  problems=$((problems + 1))
done

for f in "${!allowed[@]}"; do
  if [[ -z "${unconfirmed[$f]:-}" ]]; then
    echo "FAIL: ${ALLOWLIST}: ${f} is not an unconfirmed writer (moved, deleted or now confirmed); delete its line." >&2
    problems=$((problems + 1))
  fi
done

if (( problems )); then
  echo "" >&2
  echo "Ask for a typed APPLY with confirm_from_tty (scripts/lib/host-env-remote.sh)" >&2
  echo "before the write. Where another script asks first, or production cannot be" >&2
  echo "reached, add the script to ${ALLOWLIST} with its reason." >&2
  exit 1
fi
echo "OK: ${#files[@]} scripts scanned; ${writers} write a parameter or a host database, each confirmed or allowlisted (${#allowed[@]})."
