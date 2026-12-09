# shellcheck shell=bash
# release-candidate.sh -- which tag the cutover log records as the release
# candidate.
#
# A tag is the candidate's only where a line of the cutover log names it beside
# the full SHA it points at: a tag alone can be moved, and a SHA alone was
# never certified as anything. Two scripts ask, so this is the one copy of how
# the log is read.

# rc_logged_tag <repo-root> <log> --points-at|--merged
# Prints the tag that points at HEAD, or at HEAD or any commit before it, whose
# log line comes last. Returns 1 when the log names no such tag, 2 when the log
# or the tags could not be read.
rc_logged_tag() {
  local root="$1" log="$2" which="$3" refs tag object peeled line best=0 found=""
  [[ -r "$log" ]] || return 2
  refs="$(git -C "$root" for-each-ref "${which}=HEAD" --format='%(refname:lstrip=2) %(objectname) %(*objectname)' refs/tags)" || return 2
  while read -r tag object peeled; do
    [[ -n "$tag" ]] || continue
    line="$(TAG="$tag" SHA="${peeled:-$object}" awk \
      'index($0, ENVIRON["SHA"]) && index($0, ENVIRON["TAG"]) { n = NR } END { print n + 0 }' "$log")" || return 2
    if (( line > best )); then best="$line"; found="$tag"; fi
  done <<< "$refs"
  [[ -n "$found" ]] || return 1
  printf '%s\n' "$found"
}
