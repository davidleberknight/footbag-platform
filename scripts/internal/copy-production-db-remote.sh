#!/usr/bin/env bash
# Root-side body of scripts/copy-production-db.sh. Never run directly: it runs
# as root because its wrapper pipes it into sudo, and it expects the closing
# report's remote library on the same stream just ahead of it.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS";
#     cat scripts/lib/closing-report-remote.sh scripts/internal/copy-production-db-remote.sh;
#   } | ssh REMOTE 'sudo -k -S -p "" bash'
#
# Builds a copy of this host's live database beside it, in a directory only the
# database's own owner can enter, by running the copy builder once in a
# throwaway web container. The builder takes an online backup, so the live
# database is only read and the site keeps serving. It writes into a build
# file, and only a build that ends on the builder's own "production-copy: ok"
# line replaces the copy: the finished file is moved over the previous one in
# one rename, so a copy is replaced, never patched, and an interrupted or
# refused run leaves the previous copy as it was.
#
# The build file and the builder's snapshot hold member data, and the snapshot
# still holds every credential, so both are removed on every exit, interrupts
# included. The finished copy stays on this host unless it is sent to staging.
#
# With COPY_TO_STAGING=1 on the stream (the wrapper's --to-staging, production
# only), the finished copy is then compressed and uploaded under staging-copy/
# in this host's own snapshot bucket, with its SHA-256 in the object's metadata,
# for restore-db.sh --production-copy to install on staging. The bucket keeps
# that prefix two days. The upload is proved by reading the object back: its
# stored size and recorded digest must equal the file sent. Once it is, the
# finished copy is removed from this host, which then holds no second copy of
# the members' data; an upload that is not proved leaves it in place.
#
# Refuses, before building:
#   - a host with no live database;
#   - less free space than three times the live database's size, which a
#     snapshot, a build and the previous copy can take at once, plus a 512 MB
#     reserve the site keeps for itself;
#   - an upload from any host but production, or to any bucket but
#     production's snapshot bucket.
#
# Test seams, each announced on stderr because a stubbed run proves nothing
# about the estate:
#   COPY_SRV_DIR       the host root in place of /srv/footbag
#   COPY_COMPOSE_BIN   the program run in place of docker
#   COPY_AWS_BIN       the program run in place of the AWS CLI

set -euo pipefail

SRV="${COPY_SRV_DIR:-/srv/footbag}"
COMPOSE_BIN="${COPY_COMPOSE_BIN:-docker}"
AWS_BIN="${COPY_AWS_BIN:-aws}"
COPY_TO_STAGING="${COPY_TO_STAGING:-0}"
[[ -n "${COPY_SRV_DIR:-}" ]] && echo "SYNTHETIC: COPY_SRV_DIR='${COPY_SRV_DIR}' -- this run proves nothing about the estate." >&2
[[ -n "${COPY_COMPOSE_BIN:-}" ]] && echo "SYNTHETIC: COPY_COMPOSE_BIN='${COPY_COMPOSE_BIN}' -- this run proves nothing about the estate." >&2
[[ -n "${COPY_AWS_BIN:-}" ]] && echo "SYNTHETIC: COPY_AWS_BIN='${COPY_AWS_BIN}' -- this run proves nothing about the estate." >&2
PRODUCTION_SNAPSHOT_BUCKET="footbag-production-db-snapshots"

ENV_PATH="${SRV}/env"
COMPOSE_DIR="${SRV}/docker"
DB_DIR="${SRV}/db"
LIVE_DB="${DB_DIR}/footbag.db"
COPY_DIR="${DB_DIR}/production-copy"
BUILD="${COPY_DIR}/build.db"
COPY="${COPY_DIR}/footbag-copy.db"
UPLOAD="${COPY_DIR}/upload.db.gz"

# What the containers see at the host's database directory.
CONTAINER_DB_DIR=/app/db

remove_build_files() {
  local f
  for f in "$BUILD" "$BUILD-wal" "$BUILD-shm" "$BUILD-journal" "$UPLOAD" "$COPY_DIR"/snapshot-*.db*; do
    [[ -e "$f" ]] || continue
    if command -v shred >/dev/null 2>&1; then shred -u "$f"; else rm -f "$f"; fi
  done
}
trap remove_build_files EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

if [[ ! -s "$LIVE_DB" ]]; then
  crr_error "no live database at ${LIVE_DB}, so there is nothing to copy."
  crr_finish
fi

# The host's own record of its environment and snapshot bucket, read before
# anything is built, so an upload that would be refused is refused first.
env_value() { grep -E "^$1=" "$ENV_PATH" 2>/dev/null | tail -n 1 | cut -d= -f2- || [[ $? == 1 ]]; }
if [[ "$COPY_TO_STAGING" == 1 ]]; then
  if [[ "$(env_value FOOTBAG_ENV)" != production ]]; then
    crr_error "this host records FOOTBAG_ENV '$(env_value FOOTBAG_ENV)', not production; a copy goes to staging only from production. Nothing was built."
    crr_finish
  fi
  if [[ "$(env_value BACKUP_S3_BUCKET)" != "$PRODUCTION_SNAPSHOT_BUCKET" ]]; then
    crr_error "this host's snapshot bucket reads '$(env_value BACKUP_S3_BUCKET)', not ${PRODUCTION_SNAPSHOT_BUCKET}; the copy is uploaded only there. Nothing was built."
    crr_finish
  fi
fi

owner="$(stat -c '%u:%g' "$DB_DIR")"
install -d -m 0700 -o "${owner%:*}" -g "${owner#*:}" "$COPY_DIR"
# A build or snapshot an earlier run left behind is never resumed: a copy is
# built whole or not at all.
remove_build_files

# The live database's size counts its write-ahead log, which a snapshot folds
# in. The site keeps writing to the same disk throughout, so the room the copy
# needs is three times that size plus a reserve the site keeps for itself.
SITE_RESERVE_KB=$((512 * 1024))
live_files=("$LIVE_DB")
[[ -e "$LIVE_DB-wal" ]] && live_files+=("$LIVE_DB-wal")
live_kb="$(du -kc "${live_files[@]}" | sed -n '$p' | cut -f1)"
free_kb="$(df -Pk "$DB_DIR" | sed -n '2p' | tr -s ' ' | cut -d' ' -f4)"
need_kb=$((3 * live_kb + SITE_RESERVE_KB))
if (( free_kb < need_kb )); then
  crr_error "only ${free_kb} KB free in ${DB_DIR}; the copy needs ${need_kb} KB: three times the live database's ${live_kb} KB, plus ${SITE_RESERVE_KB} KB left for the site."
  crr_finish
fi

echo "== building the copy from ${LIVE_DB}"
# At the lowest CPU and disk priority, so the site it shares the host with
# keeps serving first; and from the deployed image only, never one built or
# pulled here.
build_started=$SECONDS
build_status=0
build_out="$(nice -n 19 ionice -c 3 "$COMPOSE_BIN" compose --env-file "$ENV_PATH" \
    -f "${COMPOSE_DIR}/docker-compose.yml" \
    -f "${COMPOSE_DIR}/docker-compose.prod.yml" \
    run --rm --no-deps --pull never -T \
    -e "FOOTBAG_DB_PATH=${CONTAINER_DB_DIR}/production-copy/build.db" \
    web node dist/runProductionCopy.js --source "${CONTAINER_DB_DIR}/footbag.db" </dev/null 2>&1)" \
  || build_status=$?
[[ -n "$build_out" ]] && printf '%s\n' "$build_out"
echo "COPY_BUILD_SECONDS=$((SECONDS - build_started))"

while IFS= read -r line; do
  crr_error "the copy builder ${line#production-copy: }"
done < <(grep -E '^production-copy: (refused|failed):' <<<"$build_out" || [[ $? == 1 ]])

if (( build_status != 0 )) || ! grep -qx 'production-copy: ok' <<<"$build_out"; then
  crr_error "the copy builder did not finish (exit ${build_status}); the previous copy, if any, is unchanged."
  crr_finish
fi
if [[ ! -s "$BUILD" ]]; then
  crr_error "the copy builder reported success but left no file at ${BUILD}; the previous copy, if any, is unchanged."
  crr_finish
fi

chmod 0600 "$BUILD"
mv -f "$BUILD" "$COPY"
echo "COPY_PATH=${COPY}"
echo "COPY_BYTES=$(stat -c '%s' "$COPY")"

if [[ "$COPY_TO_STAGING" == 1 ]]; then
  # Under the host's runtime role, the same one the backup writes snapshots
  # with; each call bounded, so a stalled transfer cannot hold the session.
  aws_host() {
    AWS_PROFILE="$(env_value AWS_PROFILE)" timeout --foreground --kill-after=10 600 "$AWS_BIN" "$@" </dev/null
  }
  # Named footbag-<UTC time>, as every snapshot is, so a restore reads its age
  # from the key.
  key="staging-copy/footbag-$(date -u +%Y%m%dT%H%M%SZ)-copy.db.gz"
  ( umask 077; gzip -9 -c "$COPY" > "$UPLOAD" )
  up_bytes="$(stat -c '%s' "$UPLOAD")"
  up_sha="$(sha256sum "$UPLOAD" | cut -d' ' -f1)"
  echo "== uploading the copy to s3://${PRODUCTION_SNAPSHOT_BUCKET}/${key}"
  if ! up_out="$(aws_host s3 cp --only-show-errors --metadata "sha256=${up_sha}" \
      "$UPLOAD" "s3://${PRODUCTION_SNAPSHOT_BUCKET}/${key}" 2>&1)"; then
    crr_error "the copy could not be uploaded for staging: $(tail -n 1 <<<"$up_out")"
    crr_finish
  fi
  # The proof is the stored object, not the upload's exit status.
  if ! stored="$(aws_host s3api head-object --bucket "$PRODUCTION_SNAPSHOT_BUCKET" --key "$key" \
      --query '[ContentLength,Metadata.sha256]' --output text 2>&1)"; then
    crr_error "the uploaded copy could not be read back: $(tail -n 1 <<<"$stored")"
    crr_finish
  fi
  read -r stored_bytes stored_sha <<<"$stored"
  if [[ "$stored_bytes" != "$up_bytes" || "$stored_sha" != "$up_sha" ]]; then
    crr_error "the uploaded copy reads back as ${stored_bytes} bytes, sha256 ${stored_sha}; ${up_bytes} bytes, sha256 ${up_sha} was sent."
    crr_finish
  fi
  echo "  uploaded: s3://${PRODUCTION_SNAPSHOT_BUCKET}/${key} (${up_bytes} bytes, sha256 ${up_sha})"
  echo "STAGING_COPY_KEY=${key}"
  # The copy has reached staging, proved by its read-back, so the production
  # host keeps no second full copy of every member's data beside the live one.
  if command -v shred >/dev/null 2>&1; then rm_out="$(shred -u "$COPY" 2>&1)"; else rm_out="$(rm -f "$COPY" 2>&1)"; fi \
    || crr_warn "the copy reached staging, but ${COPY} could not be removed from this host: ${rm_out##*$'\n'}"
  [[ -e "$COPY" ]] || echo "  removed from this host: ${COPY}"
fi
crr_finish
