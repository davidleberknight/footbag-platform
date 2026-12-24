#!/usr/bin/env bash
# Root-side body of scripts/fetch-public-snapshot.sh. Never run directly: it
# runs as root on the staging host because its wrapper pipes it into sudo, and
# it expects the closing report's remote library on the same stream just ahead.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS";
#     cat scripts/lib/closing-report-remote.sh scripts/internal/build-public-snapshot-remote.sh;
#   } | ssh REMOTE 'sudo -k -S -p "" bash'
#
# Builds the public snapshot on staging and sends it back on this session:
#
#   1. Downloads the newest copy of production from staging-copy/, the object
#      staging itself is restored from, so the source never holds the personas
#      or anything a tester did on staging. The live database is not touched.
#   2. Runs the builder once in a throwaway web container. The builder refuses
#      any member row, any column nobody decided on, and any credential or
#      payment identifier.
#   3. Writes the result to standard output: one line "<sha256> <bytes>", then
#      exactly that many bytes of gzip. Everything else goes to standard error,
#      so nothing can be mistaken for the file.
#
# The source holds members' personal data, so it sits in a directory only the
# database's owner can enter, and it and the build are destroyed on every exit,
# interrupts included. A run killed outright leaves them for the next run, which
# destroys them before it starts.
#
# Refuses, before building: any host but staging; a second run at the same
# time; no copy of production in the bucket; too little free space; a download
# that is not the object that was uploaded.
#
# Test seams, each announced on stderr because a stubbed run proves nothing
# about the estate:
#   SNAPSHOT_SRV_DIR       the host root in place of /srv/footbag
#   SNAPSHOT_COMPOSE_BIN   the program run in place of docker
#   SNAPSHOT_AWS_BIN       the program run in place of the AWS CLI

set -euo pipefail

# The file goes out on descriptor 3; every message goes to standard error.
exec 3>&1 1>&2

SRV="${SNAPSHOT_SRV_DIR:-/srv/footbag}"
COMPOSE_BIN="${SNAPSHOT_COMPOSE_BIN:-docker}"
AWS_BIN="${SNAPSHOT_AWS_BIN:-aws}"
for seam in SNAPSHOT_SRV_DIR SNAPSHOT_COMPOSE_BIN SNAPSHOT_AWS_BIN; do
  [[ -z "${!seam:-}" ]] || echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done

BUCKET="footbag-production-db-snapshots"
ENV_PATH="${SRV}/env"
COMPOSE_DIR="${SRV}/docker"
DB_DIR="${SRV}/db"
WORK="${DB_DIR}/public-snapshot"
SOURCE="${WORK}/source.db"
BUILD="${WORK}/build.db"

# What the container sees at the host's database directory.
CONTAINER_WORK=/app/db/public-snapshot

env_value() { grep -E "^$1=" "$ENV_PATH" 2>/dev/null | tail -n 1 | cut -d= -f2- || [[ $? == 1 ]]; }

if [[ "$(env_value FOOTBAG_ENV)" != staging ]]; then
  crr_error "this host records FOOTBAG_ENV '$(env_value FOOTBAG_ENV)', not staging; the snapshot is built only there. Nothing was built."
  crr_finish
fi
if [[ ! -d "$DB_DIR" ]]; then
  crr_error "no database directory at ${DB_DIR}. Nothing was built."
  crr_finish
fi

owner="$(stat -c '%u:%g' "$DB_DIR")"
install -d -m 0700 -o "${owner%:*}" -g "${owner#*:}" "$WORK"
# Held until this process ends. Taken before the clean-up below, which would
# otherwise destroy the files of a run still using them.
exec 9<"$WORK"
if ! flock -n 9; then
  crr_error "another run is building the public snapshot on this host. Wait for it to end, then run this again."
  crr_finish
fi

destroy_work_files() {
  local f
  for f in "$WORK"/*; do
    [[ -e "$f" ]] || continue
    if command -v shred >/dev/null 2>&1; then shred -u "$f"; else rm -f "$f"; fi
  done
}
trap destroy_work_files EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
destroy_work_files

# Under the host's runtime role, which already reads this prefix to restore
# from it; each call bounded, so a stalled transfer cannot hold the session.
aws_host() {
  AWS_PROFILE="$(env_value AWS_PROFILE)" timeout --foreground --kill-after=10 600 "$AWS_BIN" "$@" </dev/null
}

echo "== finding the newest copy of production"
if ! keys="$(aws_host s3api list-objects-v2 --bucket "$BUCKET" --prefix staging-copy/ \
    --query 'Contents[].Key' --output text 2>&1)"; then
  crr_error "could not list the copies of production: $(tail -n 1 <<<"$keys")"
  crr_finish
fi
# Each key carries its UTC time, so the last in name order is the newest.
key="$(tr '\t ' '\n\n' <<<"$keys" | grep -E '^staging-copy/.+\.db\.gz$' | sort | tail -n 1 || [[ $? == 1 ]])"
if [[ -z "$key" ]]; then
  crr_error "the bucket holds no copy of production. It keeps one for two days: make one with copy-production-db.sh --target production --to-staging, then run this again."
  crr_finish
fi
echo "    ${key}"
if ! stored="$(aws_host s3api head-object --bucket "$BUCKET" --key "$key" \
    --query '[ContentLength,Metadata.sha256]' --output text 2>&1)"; then
  crr_error "could not read the copy's size: $(tail -n 1 <<<"$stored")"
  crr_finish
fi
read -r stored_bytes stored_sha <<<"$stored"

# The compressed copy, the copy itself, the build and the build's write log
# together stay within fifteen times the compressed size, since a database
# compresses about fivefold; the reserve is what the site keeps for itself.
SITE_RESERVE_KB=$((512 * 1024))
need_kb=$((15 * stored_bytes / 1024 + SITE_RESERVE_KB))
free_kb="$(df -Pk "$DB_DIR" | sed -n '2p' | tr -s ' ' | cut -d' ' -f4)"
if (( free_kb < need_kb )); then
  crr_error "only ${free_kb} KB free in ${DB_DIR}; the build needs ${need_kb} KB. Nothing was built."
  crr_finish
fi

umask 077
if ! got="$(aws_host s3 cp --only-show-errors "s3://${BUCKET}/${key}" "${SOURCE}.gz" 2>&1)"; then
  crr_error "could not download the copy of production: $(tail -n 1 <<<"$got")"
  crr_finish
fi
if [[ "$(sha256sum "${SOURCE}.gz" | cut -d' ' -f1)" != "$stored_sha" ]]; then
  crr_error "the download is not the copy that was uploaded (its SHA-256 differs). Run this again."
  crr_finish
fi
if ! gunzip "${SOURCE}.gz"; then
  crr_error "the copy of production did not decompress. Nothing was built."
  crr_finish
fi
chown "$owner" "$SOURCE"

echo "== building the public snapshot"
# At the lowest priority, so the site on this host keeps serving first, and from
# the deployed image only.
build_status=0
build_out="$(nice -n 19 ionice -c 3 "$COMPOSE_BIN" compose --env-file "$ENV_PATH" \
    -f "${COMPOSE_DIR}/docker-compose.yml" \
    -f "${COMPOSE_DIR}/docker-compose.prod.yml" \
    run --rm --no-deps --pull never -T \
    -e "FOOTBAG_DB_PATH=${CONTAINER_WORK}/build.db" \
    web node dist/runPublicSnapshot.js --source "${CONTAINER_WORK}/source.db" </dev/null 2>&1)" \
  || build_status=$?
[[ -z "$build_out" ]] || printf '%s\n' "$build_out"

if grep -q "Cannot find module.*runPublicSnapshot" <<<"$build_out"; then
  crr_error "the release on staging has no snapshot builder: deploy this version to staging, then run this again."
  crr_finish
fi
while IFS= read -r line; do
  crr_error "the snapshot builder ${line#public-snapshot: }"
done < <(grep -E '^public-snapshot: (refused|failed):' <<<"$build_out" || [[ $? == 1 ]])
if (( build_status != 0 )) || ! grep -qx 'public-snapshot: ok' <<<"$build_out" || [[ ! -s "$BUILD" ]]; then
  crr_error "the snapshot builder did not finish (exit ${build_status}); nothing is sent."
  crr_finish
fi

gzip -9 "$BUILD"
echo "== sending $(stat -c '%s' "${BUILD}.gz") bytes"
printf '%s %s\n' "$(sha256sum "${BUILD}.gz" | cut -d' ' -f1)" "$(stat -c '%s' "${BUILD}.gz")" >&3
cat "${BUILD}.gz" >&3
crr_finish
