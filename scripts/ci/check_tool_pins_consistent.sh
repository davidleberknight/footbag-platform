#!/usr/bin/env bash
# Convention gate (delegated from assert_conventions.sh): the pins in
# ops/tool-versions.env agree with each other.
#
# scripts/bump-tool.sh moves a pin as one change: the version, the download
# address derived from it, the digest of that download, and an image's tag and
# digest together. A hand edit of the list skips all of that, and the shape it
# leaves that nothing else catches is a version that disagrees with its own
# address or tag: the list claims one release while every machine installs
# another, and every check that reads the version reports the claimed one.
#
# Read offline, on every commit:
#   - every <PREFIX>_URL names its version: <PREFIX>_VERSION's value appears in
#     the address. SQLITE_SOURCE_URL carries SQLITE_VERSION in sqlite.org's
#     encoded form (3.51.2 is 3510200).
#   - every <PREFIX>_URL has a digest, <PREFIX>_SHA256 or <PREFIX>_SHA3_256,
#     written as 64 lower-case hex characters.
#   - every <PREFIX>_IMAGE is name:tag@sha256:<64 hex>, and its tag is
#     <PREFIX>_VERSION's value; AMAZONLINUX_IMAGE's tag is AMAZON_LINUX_RELEASE
#     with ".0" after it, the tag the registry publishes for a release.
#   - an address or image with no version to hold it against is refused, so a
#     new pin is covered from the day it is added.
#
# A value beginning REPLACE_WITH_ is a placeholder, which every installer
# already refuses to install, so it is passed over here.
#
# What this cannot see: whether a digest is the right one for its download (the
# installers verify every download against it and refuse a mismatch), and the
# Amazon Linux release's age, which bump-tool.sh holds at seven days unless the
# maintainer takes one early.
set -euo pipefail
ROOT="${CHECK_TOOL_PINS_ROOT:-$(git rev-parse --show-toplevel)}"
if [[ -n "${CHECK_TOOL_PINS_ROOT:-}" ]]; then
  echo "[tool-pins] NOTE: checking a stand-in tree (CHECK_TOOL_PINS_ROOT)." >&2
fi
LIST="${ROOT}/ops/tool-versions.env"
[[ -r "$LIST" ]] || { echo "[tool-pins] FAIL: ops/tool-versions.env is missing." >&2; exit 1; }

declare -A PIN=()
KEYS=()
while IFS='=' read -r key value; do
  [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
  PIN["$key"]="$value"
  KEYS+=("$key")
done < <(grep -E '^[A-Z][A-Z0-9_]*=' "$LIST" || [[ $? == 1 ]])

violations=0
fail() { echo "[tool-pins] FAIL: $*" >&2; violations=$((violations + 1)); }
placeholder() { [[ "$1" == REPLACE_WITH_* ]]; }
hex64() { [[ "$1" =~ ^[0-9a-f]{64}$ ]]; }

addresses=0
images=0
for key in "${KEYS[@]}"; do
  case "$key" in
    *_URL)
      prefix="${key%_URL}"
      url="${PIN[$key]}"
      if [[ "$prefix" == SQLITE_SOURCE ]]; then
        vkey=SQLITE_VERSION
        version="${PIN[$vkey]:-}"
        if [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
          version="$(printf '%d%02d%02d00' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}")"
        elif [[ -n "$version" ]] && ! placeholder "$version"; then
          fail "SQLITE_VERSION '${version}' is not MAJOR.MINOR.PATCH, so ${key} cannot be checked against it."
          continue
        fi
      else
        vkey="${prefix}_VERSION"
        version="${PIN[$vkey]:-}"
      fi
      if [[ -z "$version" ]]; then
        fail "${key} has no ${vkey} to hold its address against."
        continue
      fi
      addresses=$((addresses + 1))
      if ! placeholder "$version" && ! placeholder "$url" && [[ "$url" != *"$version"* ]]; then
        fail "${key} does not name ${vkey} '${PIN[$vkey]}': ${url}"
      fi
      digest_key=""
      [[ -n "${PIN[${prefix}_SHA256]+set}" ]] && digest_key="${prefix}_SHA256"
      [[ -n "${PIN[${prefix}_SHA3_256]+set}" ]] && digest_key="${prefix}_SHA3_256"
      if [[ -z "$digest_key" ]]; then
        fail "${key} has no digest: add ${prefix}_SHA256 or ${prefix}_SHA3_256."
      elif ! placeholder "${PIN[$digest_key]}" && ! hex64 "${PIN[$digest_key]}"; then
        fail "${digest_key} is not 64 lower-case hex characters."
      fi
      ;;
    *_IMAGE)
      prefix="${key%_IMAGE}"
      image="${PIN[$key]}"
      images=$((images + 1))
      placeholder "$image" && continue
      if [[ ! "$image" =~ ^[^:@]+:([^:@]+)@sha256:([0-9a-f]{64})$ ]]; then
        fail "${key} is not name:tag@sha256:<64 hex>: ${image}"
        continue
      fi
      tag="${BASH_REMATCH[1]}"
      if [[ -n "${PIN[${prefix}_VERSION]:-}" ]]; then
        vkey="${prefix}_VERSION"; want="${PIN[$vkey]}"
      elif [[ "$prefix" == AMAZONLINUX && -n "${PIN[AMAZON_LINUX_RELEASE]:-}" ]]; then
        vkey=AMAZON_LINUX_RELEASE; want="${PIN[$vkey]}.0"
      else
        fail "${key} has no version to hold its tag against."
        continue
      fi
      if ! placeholder "$want" && [[ "$tag" != "$want" ]]; then
        fail "${key}'s tag '${tag}' is not ${want}, from ${vkey}."
      fi
      ;;
  esac
done

if (( violations > 0 )); then
  echo "[tool-pins] FAIL (${violations}): move a pin with scripts/bump-tool.sh, which changes" >&2
  echo "       its version, address, digest and image together." >&2
  exit 1
fi
echo "[tool-pins] pass (${addresses} download addresses and ${images} images agree with their versions)"
