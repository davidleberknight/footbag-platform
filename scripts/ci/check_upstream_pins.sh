#!/usr/bin/env bash
# scripts/ci/check_upstream_pins.sh -- warns when Alpine no longer serves a
# pinned package, so the maintainer learns a pin should move before anything
# breaks.
#
# Why this exists: the digest-pinned base image freezes the base, but Alpine's
# branch index keeps only the newest build of each package, so FFMPEG_VERSION,
# SQLITE_BUILD_GCC and SQLITE_BUILD_MUSL_DEV (ops/tool-versions.env) stop being
# installable on Alpine's schedule. CI keeps testing with what Alpine serves
# (scripts/lib/alpine-served.sh); this tells the maintainer, from the local
# runner, that moving a pin is recommended. Moving it is the maintainer's
# decision. Every other pin comes from a store that keeps old versions (a
# checksummed release address, the npm lockfile, hash-locked pip, an image or
# action pinned by digest), so only these three can be withdrawn this way.
#
# What it refuses to do: fail. It is report-only and always exits 0; a pin
# Alpine no longer serves, or a list it could not read, is a WARNING line,
# which the runner's end-of-run notices collect.
#
# Usage:
#   bash scripts/ci/check_upstream_pins.sh
#
# Test seams, each announced on stderr:
#   FOOTBAG_UPSTREAM_PINS_DOCKER  replaces docker
#   FOOTBAG_TOOL_VERSIONS         a stand-in version list (the reader's own seam)
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=../lib/tool-versions.sh
source "${REPO_ROOT}/scripts/lib/tool-versions.sh"
# shellcheck source=../lib/alpine-served.sh
source "${REPO_ROOT}/scripts/lib/alpine-served.sh"

DOCKER="${FOOTBAG_UPSTREAM_PINS_DOCKER:-docker}"
[[ -n "${FOOTBAG_UPSTREAM_PINS_DOCKER:-}" ]] \
  && echo "SYNTHETIC: FOOTBAG_UPSTREAM_PINS_DOCKER is set -- this run proves nothing about Alpine." >&2

BASE_IMAGE="$(sed -n 's/^FROM \(node:[^ ]*@sha256:[0-9a-f]\{64\}\) AS runtime$/\1/p' \
  "${REPO_ROOT}/docker/image/Dockerfile" | head -1)"
if [[ -z "$BASE_IMAGE" ]]; then
  echo "WARNING: upstream pins not checked: no digest-pinned runtime base found in docker/image/Dockerfile."
  exit 0
fi

echo "→ Checking that Alpine still serves the pinned packages"
drifted=0
unchecked=0
# key, then how its value names the package: FFMPEG_VERSION holds a bare
# version; the compiler pins hold <package>=<version>.
for key in FFMPEG_VERSION SQLITE_BUILD_GCC SQLITE_BUILD_MUSL_DEV; do
  if ! tool_pin "$key" 2>/dev/null; then
    echo "WARNING: upstream pin ${key} not checked: ops/tool-versions.env names no ${key}."
    unchecked=$((unchecked + 1))
    continue
  fi
  if [[ "$key" == FFMPEG_VERSION ]]; then
    pkg=ffmpeg want="$TOOL_PIN_VALUE"
  else
    pkg="${TOOL_PIN_VALUE%%=*}" want="${TOOL_PIN_VALUE#*=}"
  fi
  if ! alpine_served "$DOCKER" "$BASE_IMAGE" "$pkg" "$want"; then
    echo "WARNING: upstream pin ${key} not checked: could not list the ${pkg} versions Alpine serves (is docker running, and the network up?)."
    unchecked=$((unchecked + 1))
    continue
  fi
  if [[ "$ALPINE_SERVED" == "$want" ]]; then
    echo "  ${pkg} ${want}: still served"
  else
    echo "WARNING: Alpine no longer serves ${pkg} ${want} (${key} in ops/tool-versions.env); it serves ${ALPINE_SERVED_ALL}. CI tests with ${ALPINE_SERVED} meanwhile. Moving the pin is recommended."
    drifted=$((drifted + 1))
  fi
done
(( drifted == 0 && unchecked == 0 )) && echo "  every Alpine-built pin is still served"
exit 0
