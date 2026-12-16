# shellcheck shell=bash
# release-candidate.sh -- which tag the cutover log records as the release
# candidate, and which it records as certified.
#
# A tag is the candidate's only where a line of the cutover log names it beside
# the full SHA it points at: a tag alone can be moved, and a SHA alone was
# never certified as anything. It is certified only once the release-candidate
# check has passed on that commit and the sitting has recorded it: a p3-1 row
# of the log reading ok at that SHA. A name with no check behind it certifies
# nothing. Several scripts ask, so this is the one copy of how the log is read.

# rc_logged_tag <repo-root> <log> --points-at|--merged
# Prints the tag that points at HEAD, or at HEAD or any commit before it, whose
# log line comes last. Returns 1 when the log names no such tag, 2 when the log
# or the tags could not be read.
rc_logged_tag() {
  rc_find_tag "$1" "$2" "$3" named
}

# rc_certified_tag <repo-root> <log> --points-at|--merged
# As rc_logged_tag, counting only a tag whose commit also has a p3-1 row of
# the log reading ok, the release-candidate check recorded as passed there.
rc_certified_tag() {
  rc_find_tag "$1" "$2" "$3" certified
}

# rc_last_certified_tag <repo-root> <log>
# Prints the certified tag whose log line comes last among every tag the
# repository holds, wherever it sits against HEAD: the release the launch ships.
# A newer fix certified on a later commit is found even when HEAD is still the
# older one, which is the case this exists to refuse. Returns 1 when the log
# certifies no tag, 2 when the log or the tags could not be read.
rc_last_certified_tag() {
  rc_find_tag "$1" "$2" --all certified
}

# rc_launch_release <repo-root> <log>
# Whether HEAD is the release the launch ships: the commit of the last certified
# tag, and no other. Sets RC_LAUNCH_TAG to that tag and returns 0, or sets
# RC_LAUNCH_REFUSAL to why not and returns 1. A tag, a log or a commit that
# cannot be read proves nothing, so it refuses too. Runs in the caller's shell,
# so the two variables reach it.
RC_LAUNCH_TAG=""
RC_LAUNCH_REFUSAL=""
rc_launch_release() {
  local root="$1" log="$2" rc=0 tagged head
  RC_LAUNCH_TAG=""
  RC_LAUNCH_REFUSAL=""
  RC_LAUNCH_TAG="$(rc_last_certified_tag "$root" "$log")" || rc=$?
  if (( rc == 1 )); then
    RC_LAUNCH_REFUSAL="the cutover log certifies no release-candidate tag: a tag counts once a log line names it beside its full SHA and the release-candidate check (p3-1) is recorded ok at that SHA"
    return 1
  elif (( rc != 0 )); then
    RC_LAUNCH_REFUSAL="the cutover log (${log}) or the tags could not be read, so the release the launch ships cannot be known"
    return 1
  fi
  if ! tagged="$(git -C "$root" rev-parse --verify -q "refs/tags/${RC_LAUNCH_TAG}^{commit}")" \
     || ! head="$(git -C "$root" rev-parse --verify -q HEAD)"; then
    RC_LAUNCH_REFUSAL="the commit of ${RC_LAUNCH_TAG} or of HEAD could not be read"
    return 1
  fi
  if [[ "$tagged" != "$head" ]]; then
    RC_LAUNCH_REFUSAL="HEAD (${head:0:12}) is not the last certified release-candidate tag ${RC_LAUNCH_TAG} (${tagged:0:12}); the launch ships only that tag. Check it out (git checkout ${RC_LAUNCH_TAG}) and launch from it; commits after the tag that change only documentation ship nothing and stay on main. A code fix after the tag is certified with a tag of its own first"
    return 1
  fi
}

rc_find_tag() {
  local root="$1" log="$2" which="$3" need="$4" refs tag object peeled line best=0 found=""
  local -a filter=()
  [[ "$which" == --all ]] || filter=("${which}=HEAD")
  [[ -r "$log" ]] || return 2
  refs="$(git -C "$root" for-each-ref "${filter[@]}" --format='%(refname:lstrip=2) %(objectname) %(*objectname)' refs/tags)" || return 2
  while read -r tag object peeled; do
    [[ -n "$tag" ]] || continue
    line="$(TAG="$tag" SHA="${peeled:-$object}" NEED="$need" awk '
      index($0, ENVIRON["SHA"]) && index($0, ENVIRON["TAG"]) { n = NR }
      index($0, " | production | p3-1 | ") && index($0, " | ok | at " ENVIRON["SHA"] ", ") { checked = 1 }
      END { print (ENVIRON["NEED"] == "certified" && !checked) ? 0 : n + 0 }' "$log")" || return 2
    if (( line > best )); then best="$line"; found="$tag"; fi
  done <<< "$refs"
  [[ -n "$found" ]] || return 1
  printf '%s\n' "$found"
}
