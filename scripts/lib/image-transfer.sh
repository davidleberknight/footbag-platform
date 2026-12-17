#!/usr/bin/env bash
# Sends the built Docker images to a deploy target, uploading only what changed.
#
# Sourced by both deploy paths so the two cannot drift apart. The Docker images
# are saved to one archive on the workstation and rsynced onto the copy of the
# archive the previous deploy left in the deploy account's home on the host.
# A layer whose content has not changed is byte-identical in both archives, so
# rsync sends only the new layers (on a routine code deploy, the app code) plus
# its block checksums, instead of the whole archive, which on a slow uplink is
# the difference between minutes and hours.
#
# The host's Docker images are not touched until the archive has fully arrived:
# rsync writes to a temporary file and renames it into place only when the
# transfer completes, so a dropped connection leaves the host as it was, and
# `--partial` lets a retry continue rather than start over. `docker load` then
# reads the arrived archive, and both remote halves still verify the loaded
# RootFS layer DiffIDs against the local ones and refuse to continue on a
# mismatch.
#
# The load retags :latest, and the host's service starts the stack from :latest,
# so a release the host half then refuses would be what the next restart runs.
# So the image ids :latest named before the load are read first, and a load that
# fails, or a host half that refuses before it promotes the release, puts them
# back (restore_images_after_refusal). Once the release is promoted its images
# are the ones the promoted tree needs, and nothing is put back.
#
# Reads SUDO_PASS, REMOTE, REMOTE_HOME and SSH_OPTS from the calling script
# rather than taking them as arguments, so the sudo password never enters an
# argument list. The password travels only on the stdin of the privileged
# sessions, `docker load` and a restore; rsync and the reads carry no secret.

# shellcheck shell=bash

# The processor every deploy target runs. The hosts are x86-64 Lightsail
# instances, and the bootstrap refuses any other. An image is built for the
# processor of the machine that builds it, so a workstation on ARM (an
# Apple-silicon Mac, an ARM virtual machine) builds images the hosts cannot
# start: the deploy would replace the running images, the restart would fail,
# and the host would be left down.
DEPLOY_IMAGE_ARCH="amd64"

# require_images_for_hosts
# Refuses, before anything reaches a host, unless each built image is for the
# hosts' processor. Reads the architecture docker records on the image itself.
require_images_for_hosts() {
  local image arch
  for image in docker-web docker-worker docker-image; do
    arch="$(docker image inspect --format '{{.Architecture}}' "$image" 2>/dev/null)" || {
      echo "ERROR: could not read the architecture of ${image}; nothing was sent to the host." >&2
      return 1
    }
    if [[ "$arch" != "$DEPLOY_IMAGE_ARCH" ]]; then
      echo "ERROR: ${image} was built for ${arch:-an unknown processor}, but the hosts run ${DEPLOY_IMAGE_ARCH}." >&2
      echo "       This workstation's processor is $(uname -m); images built on it cannot start" >&2
      echo "       on the hosts. Nothing was sent. Deploy from an x86-64 Ubuntu machine." >&2
      return 1
    fi
  done
}

# A production build sets INCLUDE_DEV_SHORTCUTS=0 so the images carry no test
# kit, the persona harness that can sign in as any test member. The setting only
# reaches the build through an exported variable, so the built images are read
# back: a production image holding the real test kit is refused before anything
# is sent. DEPLOY_DOCKER_BIN is the test seam for the docker client.
#
# The web image's production strip deletes the kit and then recreates
# dist/testkit holding exactly two no-op stubs, so the app's static imports
# still resolve; the worker and image processor carry no dist/testkit at all.
# So a stripped image's dist/testkit is absent, or holds those two files and
# nothing else, with the stub router. Anything more is the real kit.
# TESTKIT_STRIPPED_TEST takes the directory as its one argument, so the same
# test runs inside an image and, under the suite, against a folder on disk.
# shellcheck disable=SC2016
TESTKIT_STRIPPED_TEST='d="$1"; [ ! -e "$d" ] && exit 0; [ "$(ls -A "$d" | tr "\n" " ")" = "devOutboxCaptureClient.js devRoutes.js " ] && grep -q "devRouter: null" "$d/devRoutes.js"'
require_no_testkit_in_images() {
  local image docker_bin="${DEPLOY_DOCKER_BIN:-docker}" rc
  [[ -n "${DEPLOY_DOCKER_BIN:-}" ]] && echo "NOTE: DEPLOY_DOCKER_BIN is set; the image check reads a stand-in, not the real images." >&2
  for image in docker-web docker-worker docker-image; do
    rc=0
    "$docker_bin" run --rm --network none --entrypoint sh "$image" -c "$TESTKIT_STRIPPED_TEST" sh /app/dist/testkit </dev/null || rc=$?
    case "$rc" in
      0) ;;
      1) echo "ERROR: ${image} holds the test kit in /app/dist/testkit (more than the production build's two no-op stubs), which a production image must not; nothing was sent to the host." >&2; return 1 ;;
      *) echo "ERROR: could not read ${image} to check it holds no test kit (docker exited ${rc}); nothing was sent to the host." >&2; return 1 ;;
    esac
  done
}

# The archive's name in the deploy account's home on the host. It lives outside
# the release upload directory, which every deploy empties, because it is the
# basis the next deploy's rsync compares against.
DEPLOY_IMAGE_ARCHIVE_NAME="footbag-docker-images.tar"

send_images_to_host() {
  local local_dir local_tar remote_tar size avail need status=0

  if [[ -z "${REMOTE_HOME:-}" || "$REMOTE_HOME" != /* ]]; then
    echo "ERROR: the deploy account's home on $REMOTE is not known; nothing was sent." >&2
    return 1
  fi
  remote_tar="${REMOTE_HOME}/${DEPLOY_IMAGE_ARCHIVE_NAME}"

  local_dir="$(mktemp -d "${TMPDIR:-/tmp}/footbag-docker-images.XXXXXX")"
  # Registered as well as removed below, so an interrupt mid-save leaves no
  # archive behind on the workstation.
  if declare -F cr_cleanup >/dev/null; then cr_cleanup rm -rf -- "$local_dir"; fi
  local_tar="${local_dir}/${DEPLOY_IMAGE_ARCHIVE_NAME}"

  echo "    saving Docker images to a local archive..."
  if ! docker save -o "$local_tar" docker-web docker-worker docker-image; then
    echo "ERROR: docker save failed on this workstation; nothing was sent to $REMOTE." >&2
    rm -rf -- "$local_dir"
    return 1
  fi
  size="$(stat -c %s -- "$local_tar")" || size=0

  # rsync builds the new archive beside the old one before renaming it into
  # place, and `docker load` then unpacks whatever layers the host lacks, so the
  # host needs room for roughly twice the archive. Refusing here is what keeps a
  # full disk from failing the load after the old Docker images were already
  # pruned. POSIX `df -P` output is a fixed format: the fourth field of the
  # second line is the space available, in 1024-byte blocks.
  avail="$(ssh "${SSH_OPTS[@]}" "$REMOTE" "df -Pk ${REMOTE_HOME@Q}" </dev/null \
    | sed -n '2p' | tr -s ' ' | cut -d' ' -f4)" || avail=""
  if [[ ! "$avail" =~ ^[0-9]+$ ]]; then
    echo "ERROR: could not read the free disk space on $REMOTE; nothing was sent." >&2
    rm -rf -- "$local_dir"
    return 1
  fi
  need=$(( size * 2 / 1024 ))
  if (( avail < need )); then
    echo "ERROR: $REMOTE has $(( avail / 1024 )) MB free, but receiving and loading the" >&2
    echo "       Docker images needs about $(( need / 1024 )) MB. Nothing was sent." >&2
    rm -rf -- "$local_dir"
    return 1
  fi

  echo "    sending only the parts of the Docker images $REMOTE does not already have..."
  if ! rsync -z --partial --chmod=F600 --info=progress2,stats1 \
      -e "ssh ${SSH_OPTS[*]}" "$local_tar" "$REMOTE:$remote_tar" </dev/null; then
    echo "ERROR: sending the Docker images to $REMOTE failed; its running release is unchanged." >&2
    echo "       Re-running the deploy continues the transfer where it stopped." >&2
    rm -rf -- "$local_dir"
    return 1
  fi
  rm -rf -- "$local_dir"

  # Read after the disk reclaim, which takes only untagged images, so every id
  # read here still exists when a restore needs it.
  record_previous_images
  IMAGES_LOADED_THIS_RUN=1
  printf '%s\n' "$SUDO_PASS" \
    | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" docker load -i '"${remote_tar@Q}" \
    || status=$?
  if (( status != 0 )); then
    echo "ERROR: docker load on $REMOTE failed (exit $status)." >&2
    # A load that stops part-way can already have retagged some of the images.
    restore_previous_images
    return "$status"
  fi
}

# Reported through the closing report when the caller is on it, and on stderr
# otherwise.
_images_error() {
  if declare -F cr_error >/dev/null; then cr_error "$*"; else echo "ERROR: $*" >&2; fi
}
_images_warn() {
  if declare -F cr_warn >/dev/null; then cr_warn "$*"; else echo "WARNING: $*" >&2; fi
}

# The previous release's image for each name, as name=id; a name the host has
# no :latest for (its first deploy) has no entry, and nothing to put back.
PREVIOUS_IMAGE_IDS=()
# 1 once every name was read, so an empty list means none existed rather than
# none could be read.
PREVIOUS_IMAGES_READ=0
IMAGES_LOADED_THIS_RUN=0

# record_previous_images
# Reads which image each :latest tag on the host names. `image ls -q` lists
# nothing, and succeeds, for a tag the host does not have, so an empty answer is
# docker's own not-found and any failure is a read that failed. The deploy
# account is in the host's docker group, as for the layer comparison, so the
# read needs no password.
record_previous_images() {
  local image out
  PREVIOUS_IMAGE_IDS=()
  PREVIOUS_IMAGES_READ=0
  for image in docker-web docker-worker docker-image; do
    if ! out="$(ssh "${SSH_OPTS[@]}" "$REMOTE" "docker image ls -q --no-trunc ${image}:latest" </dev/null)"; then
      _images_warn "could not read which ${image} image $REMOTE runs before loading this release's, so a refusal of this deploy cannot put it back"
      return 0
    fi
    [[ -z "$out" ]] && continue
    if [[ ! "$out" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      _images_warn "the ${image} image $REMOTE runs read back as '${out}', not an image id, so a refusal of this deploy cannot put it back"
      return 0
    fi
    PREVIOUS_IMAGE_IDS+=("${image}=${out}")
  done
  PREVIOUS_IMAGES_READ=1
}

# restore_previous_images
# Points each :latest tag back at the image it named before this run's load, and
# reads each back. Its failure is an error naming the way back, never silent.
restore_previous_images() {
  local entry body="" said="" rc=0
  if [[ "$PREVIOUS_IMAGES_READ" != 1 ]]; then
    _images_error "the images of the release this run did not deploy stay tagged :latest on $REMOTE, because which images it ran before could not be read; deploy the release that was live again before anything restarts footbag.service"
    return 0
  fi
  (( ${#PREVIOUS_IMAGE_IDS[@]} )) || return 0
  for entry in "${PREVIOUS_IMAGE_IDS[@]}"; do
    body+="docker tag ${entry#*=} ${entry%%=*}:latest || exit 1"$'\n'
    body+="[ \"\$(docker image ls -q --no-trunc ${entry%%=*}:latest)\" = ${entry#*=} ] || exit 1"$'\n'
    said+=" ${entry%%=*}:latest=${entry#*=}"
  done
  { printf '%s\n' "$SUDO_PASS"; printf '%s' "$body"; } \
    | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash' || rc=$?
  if (( rc != 0 )); then
    _images_error "could not put back the images $REMOTE ran before this deploy (exit ${rc}), so its :latest tags may still name the release this run did not deploy; deploy the release that was live again before anything restarts footbag.service. The previous images were:${said}"
    return 0
  fi
  if declare -F cr_proved >/dev/null; then
    cr_proved "$REMOTE's :latest images point again at the ones it ran before this deploy, read back after tagging:${said}"
  fi
  echo "    put back the images $REMOTE ran before this deploy:${said}"
}

# restore_images_after_refusal <host half exit status> <file of its marked lines>
# After a host half that failed: puts the previous images back unless the half
# marked that it was promoting the release. A connection that failed (ssh's own
# 255) leaves unknown whether it got that far, so that is an error instead.
restore_images_after_refusal() {
  local rc="$1" marks="$2" found=0
  [[ "$IMAGES_LOADED_THIS_RUN" == 1 ]] || return 0
  grep -q -e '^---FOOTBAG-RELEASE--- PROMOTING$' -- "$marks" || found=$?
  if (( found == 0 )); then
    return 0
  fi
  if (( found != 1 )); then
    _images_error "could not read whether the host half on $REMOTE promoted the release, so its :latest images were not put back; if nothing was promoted, deploy the release that was live again before anything restarts footbag.service"
    return 0
  fi
  if (( rc == 255 )); then
    _images_error "the connection to $REMOTE failed during the host half, so whether it promoted the release is unknown and its :latest images were not put back; if nothing was promoted, deploy the release that was live again before anything restarts footbag.service"
    return 0
  fi
  restore_previous_images
}
