# shellcheck shell=bash
#
# scripts/lib/alpine-served.sh -- which version of an Alpine package the pinned
# base image's repositories serve today.
#
# Why this exists: the digest-pinned base image freezes the base, but `apk add`
# reads Alpine's live branch index, which keeps only the newest build of each
# package. A pinned package version (FFMPEG_VERSION, SQLITE_BUILD_GCC,
# SQLITE_BUILD_MUSL_DEV in ops/tool-versions.env) therefore stops being
# installable on Alpine's schedule, not the maintainer's. The CI installers use
# this to keep testing the code with the version Alpine serves, warning that
# the pin should move, and the local runner uses it to warn the maintainer.
# Moving a pin stays the maintainer's decision.
#
# Sourced, never run.
#
# alpine_served <docker> <base-image> <package> <pinned-version>
#   Sets ALPINE_SERVED to <pinned-version> when the repositories still serve
#   it, otherwise to the newest version they serve, and ALPINE_SERVED_ALL to
#   every version they serve, comma-separated. Returns 1, with nothing set,
#   when the list cannot be read (no network, no docker), so a caller can never
#   mistake an unreadable list for drift.

ALPINE_SERVED=""
ALPINE_SERVED_ALL=""

alpine_served() {
  local docker="$1" base="$2" pkg="$3" pin="$4" served
  ALPINE_SERVED=""
  ALPINE_SERVED_ALL=""
  # `apk policy` lists each version the repositories serve as an indented
  # "  <version>:" line, oldest first (captured from the pinned
  # node:22-alpine base, Alpine 3.24).
  served="$("$docker" run --rm --entrypoint sh "$base" -c \
    "apk update >/dev/null 2>&1; apk policy ${pkg}" 2>/dev/null \
    | sed -n 's/^  \([0-9][^ :]*\):$/\1/p')" || true
  [[ -n "$served" ]] || return 1
  ALPINE_SERVED_ALL="$(paste -sd, <<< "$served" | sed 's/,/, /g')"
  if grep -qxF "$pin" <<< "$served"; then
    ALPINE_SERVED="$pin"
  else
    ALPINE_SERVED="$(tail -1 <<< "$served")"
  fi
  return 0
}

# alpine_drift_warning <package> <pin-key> <pinned-version> <served-version>
#   The one wording of the drift warning, on stderr, and as a GitHub Actions
#   annotation when run there, so a green CI run still shows it.
alpine_drift_warning() {
  local pkg="$1" key="$2" pin="$3" served="$4"
  echo "WARNING: Alpine no longer serves ${pkg} ${pin} (${key} in ops/tool-versions.env); it serves ${served}. This run uses ${served}. Moving the pin is recommended; that is the maintainer's decision." >&2
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
    echo "::warning title=${key} no longer served::Alpine no longer serves ${pkg} ${pin}; this run used ${served}. Moving ${key} is recommended."
  fi
  return 0
}
