#!/usr/bin/env bash
# Root-side body of scripts/deploy-code.sh.
#
# Invoked via:
#   cat - scripts/internal/deploy-code-remote.sh | ssh REMOTE 'sudo -k -S -p "" bash'
#
# (cat - reads operator stdin = password line; cat <file> appends body. ssh
# stdin = password+body. sudo -S consumes the password line; bash inherits
# the rest and runs this body as root.)
#
# Runs as root for the full body; commands are bare (no per-line sudo).
#
# scripts/internal/prune-db-copies.sh travels ahead of this body on the same
# stream and defines prune_db_copies, which runs once the release reports ready.
#
# scripts/lib/closing-report-remote.sh travels ahead of everything else and
# defines crr_error and crr_warn, through which this body reports what the
# operator must see in the caller's closing report; the caller also reads every
# line this body prints in the ERROR: or WARNING: form. The body ends with
# crr_finish, whose status says whether any of those was an error.

set -euo pipefail

LIVE_DIR=/srv/footbag
ENV_PATH=/srv/footbag/env
# The caller sends the directory it uploaded to, because that is the connecting
# account's home and differs per operator. A literal here would promote whatever
# the named account happened to hold, which for anyone but that account is
# somebody else's release, promoted without a word.
#
# Required, with no default, for the same reason FOOTBAG_ENV and the image-layer
# variables below are. A default cannot distinguish a caller that never sent the
# value from one that sent an empty one, so it answers a sender bug by silently
# promoting a directory nobody named: on a shared host that is the rebuild deploy's
# staging tree, holding whatever a previous run left in it, and it would be rsynced
# over the live install with --delete before anything noticed. Refusing costs a
# caller that predates the assignment nothing, because no such caller exists; every
# sender in the tree emits it.
: "${RELEASE_DIR:?RELEASE_DIR must be sent by the calling deploy script}"

# Every rewrite of the host env file below stages a full copy through a temp
# file in the same directory and then renames it into place. The rename removes
# the source name, so the happy path leaves nothing behind — but there are
# dozens of these across a run that takes many minutes, and an interruption
# between the copy and the rename (a dropped connection, a signal, a full disk)
# leaves a complete copy of /srv/footbag/env sitting on the host. That file
# holds the session signing key, the worker channel secret and the origin-verify
# secret. Mode 600 limits who can read it; nothing limits how long it stays, and
# nothing looks for it. The sweep is unconditional on exit for that reason: it
# costs nothing on a clean run and is the only thing that cleans up a dirty one.
backup_timer_paused=0
# Set while the service is down for a migration. A run that ends abnormally in
# that window, on an interrupt or a failing command, would otherwise leave the
# site down with nobody told. The database needs no repair then: a transaction
# that never committed rolls back, so the file is either the pre-migration state
# or the migrated one, and the ledger row inside it says which. Cleared wherever
# the run deliberately leaves the service down or has already restarted it.
service_stopped_for_migration=0
cleanup_env_tempfiles() {
  # On a dropped session the channel is gone, so any write below can fail with a
  # broken pipe, and under errexit that would end this trap before the service
  # starts. A broken pipe is ignored and errexit is off for the rest of the run's
  # exit: only a write to the dead channel is passed over, and every step still
  # checks and reports its own result.
  trap '' PIPE
  set +e
  # Overwritten rather than unlinked: what a stranded temp file holds is the
  # host's entire secret set, and an unlink leaves the blocks readable to anyone
  # who later reaches the disk or an image of it. shred is best-effort on a
  # journalling filesystem and is still strictly better than removing the name
  # alone; the plain removal stays as the fallback so the sweep cannot itself
  # leave the file behind on a host without the tool.
  shred -u /srv/footbag/.env.tmp.* /srv/footbag/.deployed-from.tmp.* 2>/dev/null || \
    rm -f /srv/footbag/.env.tmp.* /srv/footbag/.deployed-from.tmp.* 2>/dev/null || true
  # The service is started before anything is written, so the site comes back
  # however the writes that follow fare.
  local service_start_rc=0
  if [[ "$service_stopped_for_migration" == "1" ]]; then
    systemctl start footbag || service_start_rc=$?
  fi
  # Restart the backup timer on EVERY exit path, success or failure, including an
  # interrupt part-way through a migration. A timer left stopped silently loses
  # the five-minute recovery point and nothing surfaces it until the stale-backup
  # alarm breaches fifteen minutes later.
  if [[ "$backup_timer_paused" == "1" ]]; then
    systemctl start footbag-backup.timer || \
      crr_error "could not restart footbag-backup.timer. Backups are STOPPED; start it by hand."
  fi
  if [[ "$service_stopped_for_migration" == "1" ]]; then
    echo "WARNING: this run ended while the service was stopped for the migration; starting it." >&2
    echo "         The database is as SQLite left it: a transaction that never committed rolled" >&2
    echo "         back, so it holds either the pre-migration state or the migrated one, and its" >&2
    echo "         schema_migrations ledger says which." >&2
    (( service_start_rc == 0 )) || \
      crr_error "could not start the footbag service. The site is DOWN; start it by hand."
  fi
}
trap cleanup_env_tempfiles EXIT
# A signal ends the run through the EXIT trap, never through bash's own
# fatal-signal handling, where a second signal can cut the cleanup short.
trap "trap '' HUP INT TERM; exit 129" HUP
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM

# One database operation at a time on the host (the lock library sent ahead of
# this half): a deploy restarts the service and may migrate, so a restore or a
# rebuild running beside it would interleave with both.
host_db_lock "code deploy" || exit 1

# Appending to a file whose last line carries no newline concatenates onto that
# line, producing one malformed variable and silently losing another. The
# grep -v-based rewrites below are immune, because grep terminates every line it
# emits; the cp-plus-append seeds and the direct appends are not, so each calls
# this first.
#
# A file whose last byte is a newline yields an empty command substitution, so the
# test is false and nothing is written. The explicit `return 0` is load-bearing
# under `set -e`: without it the function's status would be the failed test's.
ensure_final_newline() {
  local f="$1"
  if [[ -s "$f" ]] && [[ -n "$(tail -c1 "$f")" ]]; then
    printf '\n' >> "$f"
  fi
  return 0
}

read_env() {
  awk -F= -v k="$1" '$1==k {sub(/^[^=]*=/,""); print}' "$ENV_PATH" | tail -1
}

# Matches the rebuild half's helper of the same name. Both promotion paths rsync
# over the live install with --delete, so both need to establish that what they
# are about to promote is a release tree rather than an empty or half-transferred
# directory. Checking after the promotion is not a check.
require_path() {
  local label="$1" path="$2"
  if [[ ! -e "$path" ]]; then
    echo "Missing required path: $label ($path)" >&2
    exit 1
  fi
}

# Reconcile the committed per-environment host config into /srv/footbag/env, so
# it is governed by version control instead of an operator remembering to set
# it. Three kinds of value: the host constants (proxy hop count, database
# location, AWS region and runtime profile), container sizing (memory limits,
# image concurrency, video tuning), and the adapter selectors that are a constant
# of a deployed environment rather than an operational choice. A selector an operator could
# legitimately want the other way without a code change is an arming switch,
# owned by Terraform and synced from Parameter Store further down, not a line
# in this file.
#
# The committed file docker/env/<FOOTBAG_ENV>.env is the source of truth: keys
# it lists are set, keys it omits are cleared (so production's omitted video
# knobs fall back to the canonical encoder defaults). Only an allowlist of keys
# is honored and every value is checked. Because this runs on every
# deploy rather than only when a line is absent, a hand edit on the host does
# not survive.
# Both deploy halves apply it from the incoming release tree, once the tree is
# proven to be this run's and before any step reads a host constant, so a host
# built from nothing needs none of these values set by hand. Every value is
# checked before anything is written, so a typo in a committed value fails while
# the stack is still up and the env file untouched. "validate" parses and checks
# without writing.
seed_committed_host_config() {
  local mode="${1:-apply}"
  # Second argument is the tree to read the committed file from: the incoming
  # release, which has not been promoted when this runs.
  local cfg="${2:-$LIVE_DIR}/docker/env/${FOOTBAG_ENV}.env"
  # VIDEO_TRANSCODE_TIMEOUT_MS rides along with FFMPEG_TIMEOUT_SECONDS
  # deliberately: application boot refuses an encoder ceiling at or above the
  # caller deadline, so a committed file able to set one but not the other
  # could produce a config no container will boot with.
  local key_re='^(NGINX|WEB|WORKER|IMAGE)_MEMORY_LIMIT$|^IMAGE_MAX_CONCURRENT$|^VIDEO_X264_(PRESET|THREADS|RC_LOOKAHEAD)$|^VIDEO_MAX_HEIGHT$|^FFMPEG_TIMEOUT_SECONDS$|^VIDEO_TRANSCODE_TIMEOUT_MS$|^VIDEO_MIN_HOST_AVAILABLE_MB$|^MEDIA_STORAGE_ADAPTER$|^SECRETS_ADAPTER$|^JWT_SIGNER$|^ARCHIVE_COOKIE_SIGNER$|^CAPTCHA_ADAPTER$|^TURNSTILE_SITE_KEY$|^TRUST_PROXY$|^FOOTBAG_DB_DIR$|^FOOTBAG_DB_PATH$|^AWS_REGION$|^AWS_PROFILE$'
  local line_re='^(NGINX|WEB|WORKER|IMAGE)_MEMORY_LIMIT=|^IMAGE_MAX_CONCURRENT=|^VIDEO_X264_(PRESET|THREADS|RC_LOOKAHEAD)=|^VIDEO_MAX_HEIGHT=|^FFMPEG_TIMEOUT_SECONDS=|^VIDEO_TRANSCODE_TIMEOUT_MS=|^VIDEO_MIN_HOST_AVAILABLE_MB=|^MEDIA_STORAGE_ADAPTER=|^SECRETS_ADAPTER=|^JWT_SIGNER=|^ARCHIVE_COOKIE_SIGNER=|^CAPTCHA_ADAPTER=|^TURNSTILE_SITE_KEY=|^TRUST_PROXY=|^FOOTBAG_DB_DIR=|^FOOTBAG_DB_PATH=|^AWS_REGION=|^AWS_PROFILE='
  if [[ ! -f "$cfg" ]]; then
    echo "ERROR: host config $cfg is missing; refusing to deploy with unmanaged container sizing and adapter selectors." >&2
    exit 1
  fi
  local adds key val line
  adds=$(mktemp)
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    key="${line%%=*}"; val="${line#*=}"
    key="${key//[[:space:]]/}"
    if [[ ! "$key" =~ $key_re ]]; then
      echo "    WARN: ignoring non-sizing key '$key' in $cfg" >&2
      continue
    fi
    case "$key" in
      *_MEMORY_LIMIT)
        [[ "$val" =~ ^[0-9]+[MG]$ ]] || { echo "ERROR: $cfg: $key='$val' is not a valid memory limit (e.g. 512M)." >&2; rm -f "$adds"; exit 1; } ;;
      IMAGE_MAX_CONCURRENT|VIDEO_X264_THREADS|VIDEO_X264_RC_LOOKAHEAD|VIDEO_MAX_HEIGHT|FFMPEG_TIMEOUT_SECONDS|VIDEO_TRANSCODE_TIMEOUT_MS|VIDEO_MIN_HOST_AVAILABLE_MB)
        [[ "$val" =~ ^[0-9]+$ ]] || { echo "ERROR: $cfg: $key='$val' is not a non-negative integer." >&2; rm -f "$adds"; exit 1; } ;;
      VIDEO_X264_PRESET)
        [[ "$val" =~ ^[a-z]+$ ]] || { echo "ERROR: $cfg: $key='$val' is not a valid x264 preset." >&2; rm -f "$adds"; exit 1; } ;;
      # The three selectors below have exactly one correct value on any
      # deployed host, so the check pins the value rather than the shape: the
      # other value in each pair is a development affordance, and a typo here
      # would otherwise reach a container and fail at boot or, worse, resolve
      # to a working but wrong backend.
      MEDIA_STORAGE_ADAPTER)
        [[ "$val" == "s3" ]] || { echo "ERROR: $cfg: $key='$val'; a deployed host stores media in object storage ('s3')." >&2; rm -f "$adds"; exit 1; } ;;
      SECRETS_ADAPTER)
        [[ "$val" == "live" ]] || { echo "ERROR: $cfg: $key='$val'; a deployed host reads secrets from Parameter Store ('live')." >&2; rm -f "$adds"; exit 1; } ;;
      JWT_SIGNER)
        [[ "$val" == "kms" ]] || { echo "ERROR: $cfg: $key='$val'; a deployed host signs sessions with KMS ('kms')." >&2; rm -f "$adds"; exit 1; } ;;
      # The local signer reads a development key file no host holds.
      ARCHIVE_COOKIE_SIGNER)
        [[ "$val" == "ssm" ]] || { echo "ERROR: $cfg: $key='$val'; a deployed host signs archive cookies with the key in Parameter Store ('ssm')." >&2; rm -f "$adds"; exit 1; } ;;
      CAPTCHA_ADAPTER)
        [[ "$val" =~ ^(live|stub)$ ]] || { echo "ERROR: $cfg: $key='$val' is not 'live' or 'stub'." >&2; rm -f "$adds"; exit 1; } ;;
      # Shape, not value: the site key is issued by Cloudflare and differs per
      # widget, so nothing here can know the right one. What is checkable is
      # that it looks like a Turnstile site key rather than the secret half of
      # the pair, which starts with the same prefix and must never land here.
      TURNSTILE_SITE_KEY)
        [[ "$val" =~ ^0x[A-Za-z0-9_-]{10,}$ ]] || { echo "ERROR: $cfg: $key='$val' is not a Turnstile site key (expected 0x followed by the key body)." >&2; rm -f "$adds"; exit 1; } ;;
      # The host constants. The database location and the profile name each have
      # one correct value, so the check pins it: a different directory would widen
      # the recursive ownership fix below past the database, and a different
      # profile names a credential chain the host was never given.
      TRUST_PROXY)
        [[ "$val" =~ ^[0-9]+$ ]] || { echo "ERROR: $cfg: $key='$val' is not an integer hop count." >&2; rm -f "$adds"; exit 1; } ;;
      FOOTBAG_DB_DIR)
        [[ "$val" == "/srv/footbag/db" ]] || { echo "ERROR: $cfg: $key='$val'; a deployed host keeps its database in /srv/footbag/db." >&2; rm -f "$adds"; exit 1; } ;;
      FOOTBAG_DB_PATH)
        [[ "$val" == "/srv/footbag/db/footbag.db" ]] || { echo "ERROR: $cfg: $key='$val'; the containers open /srv/footbag/db/footbag.db." >&2; rm -f "$adds"; exit 1; } ;;
      AWS_REGION)
        [[ "$val" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]] || { echo "ERROR: $cfg: $key='$val' is not an AWS region." >&2; rm -f "$adds"; exit 1; } ;;
      AWS_PROFILE)
        [[ "$val" == "footbag-${FOOTBAG_ENV}-runtime" ]] || { echo "ERROR: $cfg: $key='$val'; this host's runtime profile is footbag-${FOOTBAG_ENV}-runtime." >&2; rm -f "$adds"; exit 1; } ;;
    esac
    printf '%s=%s\n' "$key" "$val" >> "$adds"
  done < "$cfg"
  # Every later step reads the host constants and none has a fallback, so a
  # committed file that stopped listing one would clear it from the host and
  # fail far from the cause. Refuse here, before anything is written.
  local required
  for required in TRUST_PROXY FOOTBAG_DB_DIR FOOTBAG_DB_PATH AWS_REGION AWS_PROFILE; do
    if ! grep -q "^${required}=" "$adds"; then
      echo "ERROR: $cfg does not set $required, a host constant every deploy needs." >&2
      rm -f "$adds"
      exit 1
    fi
  done
  if [[ "$mode" == "validate" ]]; then
    rm -f "$adds"
    echo "== Validated committed host config for '$FOOTBAG_ENV' from $cfg"
    return 0
  fi
  local tmp
  tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$tmp"; chown root:root "$tmp"
  # `|| [[ $? -eq 1 ]]`, not `|| true`: grep exits 1 when it kept no lines, which
  # is normal here, and 2 on a read or write error, which is not. `|| true`
  # swallowed both, so a failure during this copy installed a truncated env file
  # over the host's full configuration.
  grep -vE "$line_re" "$ENV_PATH" > "$tmp" || [[ $? -eq 1 ]]
  cat "$adds" >> "$tmp"
  rm -f "$adds"
  mv "$tmp" "$ENV_PATH"
  echo "== Reconciled committed host config for '$FOOTBAG_ENV' from $cfg"
}

# Tool-version preflight, before anything on the host changes: the host's
# sqlite3, docker package, Compose plugin and Amazon Linux release must be the
# versions the version list pins, which the sending script read and sent: on
# production the list at the tip of main, on staging the working tree's. The
# comparison is the helper shipped ahead of this half.
if ! host_tool_versions_match; then
  echo "       Nothing was deployed. Re-run scripts/bootstrap-host.sh for this host, or" >&2
  echo "       step its release with scripts/step-amazon-linux.sh, then deploy again." >&2
  exit 1
fi

# Disk-space preflight: rsync of release dir + docker layer churn can land
# 200 MB at peak. Refuse to start if /srv/footbag has under 500 MB free.
# The `|| echo ''` keeps a df failure from aborting the whole script at this line.
# Under pipefail a df that cannot stat the directory, or one built without
# --output, fails the pipeline, fails the assignment and exits with status 1 and
# no message at all, which also made the empty-value branch below unreachable.
# Every other refusal in this script says why; this one said nothing.
SRV_AVAIL_KB=$(df -k --output=avail /srv/footbag 2>/dev/null | tail -1 | tr -d ' ' || echo '')
if [[ -z "$SRV_AVAIL_KB" ]]; then
  echo "WARNING: could not read free space on /srv/footbag; continuing without the" >&2
  echo "         disk preflight. A deploy that runs out of space part-way leaves the" >&2
  echo "         live tree half-promoted." >&2
fi
if [[ -n "$SRV_AVAIL_KB" ]] && (( SRV_AVAIL_KB < 512000 )); then
  echo "ERROR: /srv/footbag has only ${SRV_AVAIL_KB}K free; need >=500 MB." >&2
  # An age filter does not make `system prune -a` safe: with `-a` it still
  # removes every image no container references, whatever its tag, and this hint
  # fires at the moment before the new images are referenced by anything running.
  # On a host whose stack is down that is the current release. Dangling images and
  # the build cache are what an operator short of disk actually wants back, and neither
  # form can take a tagged image a container holds.
  _reclaim_target="${DEPLOY_TARGET:-footbag-<environment>}"
  echo "Recommendation: on your workstation, bash scripts/reclaim-host-disk.sh --target ${_reclaim_target#footbag-} --apply" >&2
  exit 1
fi

# Assert /srv/footbag/env is owned by root with mode 0600. Mirrors the check
# in scripts/internal/deploy-rebuild-remote.sh; see that file for rationale.
test -f "$ENV_PATH" || { echo "ERROR: $ENV_PATH missing" >&2; exit 1; }
ENV_PERMS=$(stat -c '%U:%G %a' "$ENV_PATH")
if [[ "$ENV_PERMS" != "root:root 600" ]]; then
  echo "ERROR: $ENV_PATH has wrong ownership/mode: '$ENV_PERMS' (expected 'root:root 600')" >&2
  echo "       Fix with:  sudo chown root:root $ENV_PATH && sudo chmod 600 $ENV_PATH" >&2
  exit 1
fi

# Verify the docker-loaded images match what the workstation built. The
# preceding `docker save | ssh | docker load` step is the only path images
# enter the host; a layer mismatch means corruption in the pipe. Compare
# RootFS.Layers (DiffIDs = sha256 of uncompressed layer tars) rather than .Id;
# DiffIDs survive save/load regardless of daemon version skew, while .Id is a
# hash of the image config JSON that each daemon may re-serialize differently.
: "${EXPECTED_WEB_IMAGE_LAYERS:?must be set by deploy-code.sh via cat-pipe}"
: "${EXPECTED_WORKER_IMAGE_LAYERS:?must be set by deploy-code.sh via cat-pipe}"
: "${EXPECTED_IMAGE_IMAGE_LAYERS:?must be set by deploy-code.sh via cat-pipe}"
ACTUAL_WEB_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-web 2>/dev/null || true)
ACTUAL_WORKER_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-worker 2>/dev/null || true)
ACTUAL_IMAGE_IMAGE_LAYERS=$(docker image inspect --format='{{range .RootFS.Layers}}{{.}} {{end}}' docker-image 2>/dev/null || true)
if [[ "$ACTUAL_WEB_IMAGE_LAYERS" != "$EXPECTED_WEB_IMAGE_LAYERS" ]]; then
  echo "ERROR: docker-web layer mismatch after load" >&2
  echo "       expected: $EXPECTED_WEB_IMAGE_LAYERS" >&2
  echo "       actual:   $ACTUAL_WEB_IMAGE_LAYERS" >&2
  exit 1
fi
if [[ "$ACTUAL_WORKER_IMAGE_LAYERS" != "$EXPECTED_WORKER_IMAGE_LAYERS" ]]; then
  echo "ERROR: docker-worker layer mismatch after load" >&2
  echo "       expected: $EXPECTED_WORKER_IMAGE_LAYERS" >&2
  echo "       actual:   $ACTUAL_WORKER_IMAGE_LAYERS" >&2
  exit 1
fi
if [[ "$ACTUAL_IMAGE_IMAGE_LAYERS" != "$EXPECTED_IMAGE_IMAGE_LAYERS" ]]; then
  echo "ERROR: docker-image layer mismatch after load" >&2
  echo "       expected: $EXPECTED_IMAGE_IMAGE_LAYERS" >&2
  echo "       actual:   $ACTUAL_IMAGE_IMAGE_LAYERS" >&2
  exit 1
fi

# The host's own record of which environment it is, checked again here on the
# host; the workstation asked the same question before shipping anything.
# Mirrors deploy-rebuild-remote.sh: a host with no record is refused rather
# than stamped with whatever the workstation sent, because stamping is how a
# first deploy to the other environment's host would record the wrong answer.
: "${FOOTBAG_ENV:?must be set by deploy-code.sh via cat-pipe}"
EXISTING_FOOTBAG_ENV=$(read_env FOOTBAG_ENV)
if [[ -z "$EXISTING_FOOTBAG_ENV" ]]; then
  echo "ERROR: $ENV_PATH records no FOOTBAG_ENV, so this host cannot confirm it is '$FOOTBAG_ENV'." >&2
  echo "       Record it first: bash scripts/set-host-env.sh --target $FOOTBAG_ENV" >&2
  exit 1
elif [[ "$EXISTING_FOOTBAG_ENV" != "$FOOTBAG_ENV" ]]; then
  echo "ERROR: $ENV_PATH has FOOTBAG_ENV='$EXISTING_FOOTBAG_ENV' but workstation expects '$FOOTBAG_ENV'." >&2
  echo "       This is the other environment's host. Nothing was changed." >&2
  exit 1
fi

# Everything from here to the promotion runs before it, deliberately, because the
# promotion is the irreversible half: once the live tree has been replaced there is
# no state in which refusing is still cheap.
#
# What the release tree must actually contain. The sender resolves the directory
# and this half is handed the resolved value, so the two agree by construction even
# when the value is wrong; agreement is not evidence. An empty or half-transferred
# directory promoted with --delete empties the live install, and nothing downstream
# would call that a failure.
require_path "release dir"         "$RELEASE_DIR"
require_path "env file"            "$ENV_PATH"
require_path "service unit source" "$RELEASE_DIR/ops/systemd/footbag.service"
require_path "monitor unit source" "$RELEASE_DIR/ops/systemd/footbag-container-monitor.service"
require_path "monitor timer source" "$RELEASE_DIR/ops/systemd/footbag-container-monitor.timer"
require_path "burst unit source"   "$RELEASE_DIR/ops/systemd/footbag-burst-monitor.service"
require_path "burst timer source"  "$RELEASE_DIR/ops/systemd/footbag-burst-monitor.timer"
require_path "journal retention"   "$RELEASE_DIR/ops/journald/footbag.conf"
require_path "compose file"       "$RELEASE_DIR/docker/docker-compose.yml"
require_path "compose prod file"   "$RELEASE_DIR/docker/docker-compose.prod.yml"

# And that the tree is THIS run's, which existence cannot answer. The sender writes
# the stamp after its upload finishes, so a transfer that died part way leaves a
# directory full of the previous run's files and no matching stamp, and this is
# where that stops. Required rather than defaulted for the same reason the
# directory is: a default would answer a sender that forgot to stamp by promoting
# whatever was lying there.
: "${RELEASE_STAMP:?RELEASE_STAMP must be sent by the calling deploy script}"
# An absent stamp file is an ordinary outcome here rather than an error, and it is
# the one the refusal below has the most to say about, so it is read into an empty
# value and judged there rather than guarded inline.
found_stamp=""
if [[ -r "$RELEASE_DIR/.release-stamp" ]]; then
  found_stamp="$(cat "$RELEASE_DIR/.release-stamp")"
fi
if [[ "$found_stamp" != "$RELEASE_STAMP" ]]; then
  echo "ERROR: ${RELEASE_DIR} does not carry this run's release stamp." >&2
  echo "       Expected '${RELEASE_STAMP}', found '${found_stamp:-none}'." >&2
  echo "       Refusing to promote: this tree was not written by this run, so what" >&2
  echo "       it holds is an earlier release or a transfer that did not finish." >&2
  echo "       Re-run the deploy; the upload rewrites the tree from scratch." >&2
  exit 1
fi

# Apply the committed host config from the incoming tree, now that the tree is
# proven to be this run's and before any step below reads a host constant: the
# parameter preflight and the syncs read the AWS profile and region, and the
# ownership fix reads the database directory. A rejected value exits here with
# the env file untouched and the stack still up.
seed_committed_host_config apply "$RELEASE_DIR"

# The first install onto a host whose database comes back by restore. It installs
# the release and stops short of starting it, so on any other host it would leave
# new code on disk under a stack still running the old: refused unless the host
# has no database and no running service, before anything is promoted. Read once
# the committed config has named the database directory.
FIRST_INSTALL="${FIRST_INSTALL:-0}"
if [[ "$FIRST_INSTALL" == "1" ]]; then
  _fi_db_dir="$(read_env FOOTBAG_DB_DIR)"
  [[ -n "$_fi_db_dir" ]] || _fi_db_dir="/srv/footbag/db"
  if [[ -e "${_fi_db_dir}/footbag.db" ]]; then
    echo "ERROR: --first-install found a database at ${_fi_db_dir}/footbag.db, so this host is" >&2
    echo "       not one whose database comes back by restore. Nothing was promoted." >&2
    echo "       Deploy it with the ordinary code deploy instead." >&2
    exit 1
  fi
  if systemctl is-active --quiet footbag 2>/dev/null; then
    echo "ERROR: --first-install found footbag.service running. Nothing was promoted." >&2
    exit 1
  fi
  [[ -z "${MIGRATION_SQL:-}" ]] || {
    echo "ERROR: --first-install carries no migration; there is no database to apply it to." >&2
    exit 1
  }
  unset _fi_db_dir
  echo "== First install: the release is installed and the service left stopped"
fi

# MEDIA_STORAGE_ADAPTER, SECRETS_ADAPTER, JWT_SIGNER and CAPTCHA_ADAPTER are
# not seeded here. They are constants of a deployed environment, declared in the
# committed docker/env/<FOOTBAG_ENV>.env and reconciled by
# seed_committed_host_config on every deploy, so the committed file is their
# source rather than whoever last edited the host.

# One-shot migration: INTERNAL_EVENT_SECRET seed. Authenticates the docker-
# internal channel between web (`/ipc/job-events`) and worker
# (`/transcode/dispatch`) for the async curator video upload (DD §6.8).
# Generated on the host since the value never reaches CloudFront or any
# public surface; centralizing in SSM would add ops overhead with no security
# gain. docker-compose.prod.yml fails fast if the var is unset, so this seed
# is load-bearing for stack startup. To rotate it, run
# scripts/rotate-internal-event-secret.sh --target <env>, which replaces the
# line in place and restarts the stack; this block only seeds a missing line.
if ! grep -q '^INTERNAL_EVENT_SECRET=' "$ENV_PATH"; then
  echo "== Seeding INTERNAL_EVENT_SECRET into $ENV_PATH (random hex)..."
  generated_secret=$(openssl rand -hex 32)
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  cp "$ENV_PATH" "$env_tmp"
  ensure_final_newline "$env_tmp"
  printf 'INTERNAL_EVENT_SECRET=%s\n' "$generated_secret" >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  unset generated_secret
fi

# SAFE_BROWSING_ADAPTER and HTTP_REACHABILITY_ADAPTER are not seeded here
# either. They are derived from their arming switches further down, in every
# deployed environment rather than on production alone, so the declared switch
# and the running selector cannot disagree. The two-step opt-in that the old
# seed provided still holds and now lives in Terraform: URL screening is seeded
# dark on production, so a key landing in Parameter Store without the switch
# being flipped stays in standby rather than silently in use.

# Reconcile SES_ADAPTER for non-production hosts. src/config/env.ts forces the
# stub adapter on staging and development (so no real mail leaves a
# non-production environment) and refuses any other value at boot, so the
# operator has no legitimate choice here; overwriting corrects a stale host
# value (a non-production host left on the live adapter, say) on the next deploy
# instead of letting the stack crash-loop. Production is derived, not
# hand-owned: the arming-switch sync later in this script writes SES_ADAPTER
# from the declared flag (armed -> live, dark -> stub).
FOOTBAG_ENV_VAL=$(read_env FOOTBAG_ENV)
[[ -n "$FOOTBAG_ENV_VAL" ]] || { echo "ERROR: FOOTBAG_ENV missing from $ENV_PATH" >&2; exit 1; }
if [[ "$FOOTBAG_ENV_VAL" == "staging" || "$FOOTBAG_ENV_VAL" == "development" ]]; then
  echo "== Reconciling SES_ADAPTER=stub into $ENV_PATH (FOOTBAG_ENV=$FOOTBAG_ENV_VAL; non-production must not send real mail)..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v '^SES_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'SES_ADAPTER=%s\n' 'stub' >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
fi
# The captcha adapter is not reconciled here. It is a constant of each deployed
# environment, declared per environment in the committed
# docker/env/<FOOTBAG_ENV>.env and reconciled from there on every deploy, which
# covers production as well rather than leaving it owned by nobody.

# PAYMENT_ADAPTER below production is reconciled, not seeded. There is exactly one
# correct value there: env.ts refuses the live payment SDK anywhere below
# production, so the stub is the only value that boots. Seeding it only when absent
# gave the value two owners, the deploy on a fresh host and whoever last edited the
# host thereafter, and a hand-set `live` would then survive every subsequent deploy
# while being unbootable. The SES adapter above does the same thing for the same
# reason. Production is derived rather than hand-owned either way: the arming-switch
# sync later in this script writes PAYMENT_ADAPTER from the declared flag
# (armed -> live, dark -> stub).
if [[ "$FOOTBAG_ENV_VAL" != "production" ]]; then
  echo "== Reconciling PAYMENT_ADAPTER=stub into $ENV_PATH (FOOTBAG_ENV=$FOOTBAG_ENV_VAL; the live payment SDK is refused below production)..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v '^PAYMENT_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'PAYMENT_ADAPTER=%s\n' 'stub' >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
  # The stub adapter travels with its own signing secret, exactly as the rebuild
  # half does it. Without this a fresh non-production host holds the stub
  # selector and no stub secret, which the runtime refuses to boot, and since the
  # bare deploy invocation is code-only that is what the default command produces.
  # Each host gets its own generated stub webhook signing secret; the constant
  # in the repository is for development and test only.
  if ! grep -q '^STRIPE_WEBHOOK_SECRET_STUB=' "$ENV_PATH"; then
    echo "== Seeding a generated STRIPE_WEBHOOK_SECRET_STUB into $ENV_PATH (preserved if already set)..."
    env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
    chmod 600 "$env_tmp"
    chown root:root "$env_tmp"
    cp "$ENV_PATH" "$env_tmp"
    ensure_final_newline "$env_tmp"
    # Assigned on its own line, not substituted into the printf argument. A
    # command substitution that fails inside an argument does not trip `set -e`,
    # so an absent or erroring openssl wrote the bare prefix and the deploy
    # reported success: every host would then share one guessable value, which is
    # exactly the constant this generated secret exists to avoid.
    stub_secret=$(openssl rand -hex 24)
    [[ -n "$stub_secret" ]] || {
      echo "ERROR: could not generate a webhook stub secret on this host." >&2
      exit 1
    }
    printf 'STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_%s\n' "$stub_secret" >> "$env_tmp"
    unset stub_secret
    mv "$env_tmp" "$ENV_PATH"
  fi
fi

# Preflight every parameter the syncs below hard-require, BEFORE the release
# tree is promoted. Promoting installs a compose file whose ${VAR:?} entries name
# values this deploy has not written yet; if a sync then fails, the host is left
# with a compose file it cannot interpolate, and `up`, `down`, `restart` and even
# `stop` fail at file load. The running containers survive, because their
# environment was captured at create time, so the fault stays invisible until the
# next restart or reboot. Refusing here leaves the previous compose file in place
# and the host exactly as it was.
#
# Existence only: the values themselves are fetched and validated below, at the
# point each is written.
echo "== Preflighting the parameters this deploy requires..."
_pf_env=$(read_env FOOTBAG_ENV)
_pf_profile=$(read_env AWS_PROFILE)
_pf_region=$(read_env AWS_REGION)
[[ -n "$_pf_env" ]] || { echo "ERROR: FOOTBAG_ENV missing from $ENV_PATH" >&2; exit 1; }
[[ -n "$_pf_profile" ]] || { echo "ERROR: AWS_PROFILE missing from $ENV_PATH" >&2; exit 1; }
[[ -n "$_pf_region"  ]] || { echo "ERROR: AWS_REGION missing from $ENV_PATH" >&2; exit 1; }
# The list is the catalogue's: every required value this deploy reads from
# Parameter Store, whichever block below writes it.
for _pf_name in $(host_values_required_parameters); do
  if ! AWS_PROFILE="$_pf_profile" aws ssm get-parameter \
      --region "$_pf_region" \
      --name "/footbag/${_pf_env}/${_pf_name}" >/dev/null 2>&1; then
    echo "ERROR: /footbag/${_pf_env}/${_pf_name} is missing or unreadable." >&2
    echo "       Nothing has been changed on this host. From the workstation run:" >&2
    echo "         cd terraform/${_pf_env} && terraform init -upgrade && terraform apply" >&2
    echo "       then redeploy. Do not restart the stack before that redeploy." >&2
    exit 1
  fi
done
unset _pf_name

# A migrating deploy on production, before anything is promoted: the database
# must be production's own, never a copy, and a pre-live one-off migration needs
# production still before launch (migration_preflight, sent ahead of this half,
# reads both). Refused here, the previous release goes on serving untouched.
if [[ -n "${MIGRATION_SQL:-}" && "$_pf_env" == "production" ]]; then
  echo "== Checking this database may take the migration..."
  _mp_dir="$(read_env FOOTBAG_DB_DIR)"
  [[ -n "$_mp_dir" ]] || _mp_dir="/srv/footbag/db"
  migration_preflight "${_mp_dir}/footbag.db" "$_pf_profile" "$_pf_region" || exit 1
  unset _mp_dir
fi

unset _pf_env _pf_profile _pf_region

# The schema-drift check, taken here as root before anything is promoted: on
# production every code-only deploy sends it, whatever its entry point read; on
# staging only when the entry point could not take it for want of a running web
# container (a stopped stack, or one crash-looping), which is exactly the host a
# fix or rollback deploy is for. The database is read directly, the same
# table-and-column fingerprint taken with the host's sqlite3, and compared with
# the one the workstation built from schema.sql. A database that cannot be read
# is refused, never taken to match.
#
# On production only what the release needs and the database lacks is refused:
# a database carrying more tables or columns than the release knows is one a
# release older than an additive migration runs on, a rollback that is safe and
# must not wait (the ledger checks below hold contractions to their own rule).
# Elsewhere any difference is refused, since there the remedy is a rebuild.
if [[ -n "${EXPECTED_SCHEMA_FP:-}" ]]; then
  echo "== Checking the database's schema matches this release..."
  _sf_dir="$(read_env FOOTBAG_DB_DIR)"
  [[ -n "$_sf_dir" ]] || _sf_dir="/srv/footbag/db"
  if [[ ! -r "${_sf_dir}/footbag.db" ]] \
     || ! _sf_fp="$(sqlite3 -readonly "${_sf_dir}/footbag.db" "SELECT m.name || '|' || p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' ORDER BY 1;" 2>&1)" \
     || [[ -z "$_sf_fp" ]]; then
    echo "ERROR: could not read the schema of ${_sf_dir}/footbag.db${_sf_fp:+ (${_sf_fp##*$'\n'})}, so it cannot be" >&2
    echo "       shown to match this release. Nothing was promoted." >&2
    exit 1
  fi
  # Rows the release needs that the database lacks, and rows only the database has.
  _sf_missing="$(comm -23 <(sort -u <<< "$EXPECTED_SCHEMA_FP") <(sort -u <<< "$_sf_fp"))"
  _sf_extra="$(comm -13 <(sort -u <<< "$EXPECTED_SCHEMA_FP") <(sort -u <<< "$_sf_fp"))"
  if [[ -n "$_sf_missing" || ( -n "$_sf_extra" && "$(read_env FOOTBAG_ENV)" != "production" ) ]]; then
    echo "ERROR: database/schema.sql differs from the schema of ${_sf_dir}/footbag.db. A code-only" >&2
    echo "       deploy does not reapply the schema, so this code would crash on it. Once production" >&2
    echo "       is live the fix is a numbered migration (scripts/deploy-migrate.sh); before go-live," >&2
    echo "       a rebuild. Nothing was promoted." >&2
    # One table|column per line, no spaces, so each word is one row.
    # shellcheck disable=SC2086
    [[ -z "$_sf_missing" ]] || printf '         the release needs, the database lacks: %s\n' $_sf_missing >&2
    # shellcheck disable=SC2086
    [[ -z "$_sf_extra" ]] || printf '         only the database has: %s\n' $_sf_extra >&2
    exit 1
  fi
  if [[ -n "$_sf_extra" ]]; then
    echo "    the database holds every table and column this release needs, and $(wc -l <<< "$_sf_extra") this release does not know (an earlier release than its migrations)"
  else
    echo "    the database's tables and columns match schema.sql"
  fi
  unset _sf_dir _sf_fp _sf_missing _sf_extra
fi

# Once production is live, the release's frozen schema baseline against the
# baseline row of the database's ledger: CI proves each release's migrations
# from that baseline, which is sound only if it is the schema production was
# built from. A baseline edited, or one missing, would let a schema change past
# CI with no migration behind it. Before launch every database is rebuilt, so
# the check waits for the marker to read anything but exactly "false"; a marker
# or a ledger that cannot be read is refused, never taken to match.
if [[ "$(read_env FOOTBAG_ENV)" == "production" && "${FIRST_INSTALL:-0}" != "1" ]]; then
  if ! _bl_live="$(AWS_PROFILE="$(read_env AWS_PROFILE)" aws ssm get-parameter --region "$(read_env AWS_REGION)" \
      --name /footbag/production/app/production_live --query 'Parameter.Value' --output text 2>&1)"; then
    echo "ERROR: could not read the production-live marker (${_bl_live##*$'\n'}), so this release's schema" >&2
    echo "       baseline cannot be shown to need no check. Nothing was promoted." >&2
    exit 1
  fi
  if [[ "$_bl_live" != "false" ]]; then
    echo "== Checking this release's schema baseline is the one production was built from..."
    _bl_dir="$(read_env FOOTBAG_DB_DIR)"
    [[ -n "$_bl_dir" ]] || _bl_dir="/srv/footbag/db"
    if ! _bl_row="$(sqlite3 -readonly "${_bl_dir}/footbag.db" \
        "SELECT checksum FROM schema_migrations WHERE filename = 'baseline:schema.sql';" 2>&1)"; then
      echo "ERROR: could not read the baseline row of the ledger in ${_bl_dir}/footbag.db (${_bl_row##*$'\n'})." >&2
      echo "       Nothing was promoted." >&2
      exit 1
    fi
    if [[ -z "${RELEASE_BASELINE_SUM:-}" ]]; then
      echo "ERROR: production is live and this release carries no database/baseline-schema.sql, so" >&2
      echo "       no check proved its schema changes came as migrations. Nothing was promoted." >&2
      exit 1
    fi
    if [[ "$_bl_row" != "$RELEASE_BASELINE_SUM" ]]; then
      echo "ERROR: this release's database/baseline-schema.sql (${RELEASE_BASELINE_SUM}) is not the schema" >&2
      echo "       ${_bl_dir}/footbag.db was built from (${_bl_row:-no baseline row}). The baseline is never" >&2
      echo "       edited once production is live. Nothing was promoted." >&2
      exit 1
    fi
    echo "    the release's schema baseline is the one the database was built from"
    unset _bl_dir _bl_row
  fi
  unset _bl_live
fi

# On production, the release's committed migrations against the host's ledger,
# before anything is promoted: new code must not run on a database missing a
# migration it reads, or carrying one with other bytes than the release names.
# A migrating deploy is checked the same way, less the migration it is about to
# apply. A ledger that cannot be read is refused, never taken to cover the
# release. A first install has no database to read.
if [[ "$(read_env FOOTBAG_ENV)" == "production" && "${FIRST_INSTALL:-0}" != "1" && -n "${RELEASE_MIGRATIONS:-}" ]]; then
  echo "== Checking the database's migration ledger covers this release..."
  _rl_dir="$(read_env FOOTBAG_DB_DIR)"
  [[ -n "$_rl_dir" ]] || _rl_dir="/srv/footbag/db"
  _rl_rc=0
  _rl_gaps="$(release_ledger_gaps "${_rl_dir}/footbag.db" "$RELEASE_MIGRATIONS" "${MIGRATION_NAME:-}")" || _rl_rc=$?
  if (( _rl_rc != 0 )); then
    echo "ERROR: could not read the migration ledger in ${_rl_dir}/footbag.db, so it cannot be" >&2
    echo "       shown to cover this release. Nothing was promoted." >&2
    exit 1
  fi
  if [[ -n "$_rl_gaps" ]]; then
    echo "ERROR: this release carries migrations the database has not had as released:" >&2
    printf '%s\n' "$_rl_gaps" | sed 's/^/         /' >&2
    echo "       Apply each with scripts/deploy-migrate.sh first, in order. Nothing was promoted." >&2
    exit 1
  fi
  echo "    every committed migration is recorded, with the bytes this release carries"
  unset _rl_dir _rl_rc _rl_gaps
fi

# On production, the other direction: a release older than the database. Code
# from before a contraction reads the columns or tables it removed, so a ledger
# holding a contraction, or a migration whose history this checkout lacks, that
# the release does not carry is refused unless the operator declared the older
# release (--accept-older-release), as an emergency rollback does. Additive
# migrations the release lacks are harmless and pass.
if [[ "$(read_env FOOTBAG_ENV)" == "production" && "${FIRST_INSTALL:-0}" != "1" ]]; then
  _ra_dir="$(read_env FOOTBAG_DB_DIR)"
  [[ -n "$_ra_dir" ]] || _ra_dir="/srv/footbag/db"
  _ra_rc=0
  _ra_ahead="$(release_ledger_ahead "${_ra_dir}/footbag.db" "${RELEASE_MIGRATIONS:-}" "${MIGRATION_HISTORY:-}")" || _ra_rc=$?
  if (( _ra_rc != 0 )); then
    echo "ERROR: could not read the migration ledger in ${_ra_dir}/footbag.db, so this release" >&2
    echo "       cannot be shown to be no older than the database. Nothing was promoted." >&2
    exit 1
  fi
  if [[ -n "$_ra_ahead" && "${ACCEPT_OLDER_RELEASE:-0}" != "1" ]]; then
    echo "ERROR: this release is older than the database: it lacks migrations the database has had" >&2
    echo "       that older code cannot run beside:" >&2
    printf '%s\n' "$_ra_ahead" | sed 's/^/         /' >&2
    echo "       Deploy a release that carries them. If this is an emergency rollback, re-run with" >&2
    echo "       --accept-older-release, and restore the database the contraction changed from its" >&2
    echo "       pinned pre-migration snapshot if the old code needs it. Nothing was promoted." >&2
    exit 1
  fi
  if [[ -n "$_ra_ahead" ]]; then
    echo "    older release accepted as declared, though the database has had:"
    printf '%s\n' "$_ra_ahead" | sed 's/^/      /'
    echo "---FOOTBAG-RELEASE--- OLDER $(printf '%s' "$_ra_ahead" | tr '\n' ' ')"
  fi
  unset _ra_dir _ra_rc _ra_ahead
fi

# Marked before the first change to the live install: the sender puts the host's
# previous images back after a refusal above this line, and never after it.
echo "---FOOTBAG-RELEASE--- PROMOTING"
echo "== Promoting release (preserving env, DB, media)..."
# deployed-from is excluded for a different reason than the three beside it.
# Those are host state the release must not overwrite; this one is the record of
# which release is running, and it is rewritten at the end of a successful run.
# Without the exclusion the delete pass removes it here and a run that fails
# anywhere between leaves the host with no record at all, which is precisely
# when someone needs to know what is on it.
#
# The exclusion list is a superset of the rebuild half's, deliberately, and must
# stay one. Anything host state rather than release content has to appear here or
# the delete pass removes it as extraneous, because the uploaded tree does not
# carry it. /footbag.db and its sidecars are the case that matters: a host still on
# the older layout keeps its live database at that path, the release tree has no
# such file, and this script's own caller promises in its header that the database
# is always preserved. Without the exclusion that promise is false and the loss is
# silent, because the stack restarts, answers its readiness check, and reports
# success against an empty database. /snapshots holds the pre-cutover rollback
# snapshot, written there so it outlives the next deploy.
rsync -a --delete \
  --exclude=/env --exclude=/db --exclude=/media --exclude=/deployed-from \
  --exclude=/footbag.db --exclude=/footbag.db-wal --exclude=/footbag.db-shm \
  --exclude=/data --exclude=/.curated-build --exclude=/.release-stamp \
  --exclude=/snapshots \
  "$RELEASE_DIR/" "$LIVE_DIR/"
# The promoted release is root's. The database and media directories are the
# app account's and are in use while the stack runs (a code-only deploy does not
# stop it), so the sweep leaves them, and the database files the rsync above
# also excludes, exactly as they are. -h changes a link, never what it points at.
find "$LIVE_DIR" \( -path "$LIVE_DIR/db" -o -path "$LIVE_DIR/media" \
  -o -path "$LIVE_DIR/footbag.db" -o -path "$LIVE_DIR/footbag.db-wal" -o -path "$LIVE_DIR/footbag.db-shm" \) \
  -prune -o -exec chown -h root:root {} +

# Runtime-user migration. The containers run as an unprivileged account
# (uid 1000, the base image's own user) rather than as root, so the two places
# they write and the credential files they read all have to be reachable by
# that account. Every step is idempotent: this runs on every deploy and is a
# no-op once the host is already in the target shape.
#
# The credential files stay root-owned and readable only by a dedicated group
# the containers join; the containers run unprivileged and do not own them.
# Only the containers are in that group, and no operator account gains access
# by being an operator. Group-read is the standard arrangement when a
# root-managed file must be read by an unprivileged service.
echo "== Applying runtime-user ownership (containers run unprivileged)..."
readonly APP_UID=1000
readonly AWSCREDS_GROUP=awscreds
readonly AWSCREDS_GID=1500

if ! getent group "$AWSCREDS_GROUP" >/dev/null 2>&1; then
  echo "    Creating group $AWSCREDS_GROUP (gid $AWSCREDS_GID)"
  groupadd --gid "$AWSCREDS_GID" "$AWSCREDS_GROUP"
fi
# A pre-existing group under this name with a different id would leave the
# container's supplementary group pointing at the wrong thing, and the failure
# would look like unreadable credentials rather than a numbering mismatch.
_actual_gid="$(getent group "$AWSCREDS_GROUP" | cut -d: -f3)"
if [[ "$_actual_gid" != "$AWSCREDS_GID" ]]; then
  echo "ERROR: group $AWSCREDS_GROUP has gid $_actual_gid, expected $AWSCREDS_GID." >&2
  echo "       The compose files add the containers to gid $AWSCREDS_GID; reconcile before deploying." >&2
  exit 1
fi

if [[ -d /root/.aws ]]; then
  chgrp "$AWSCREDS_GROUP" /root/.aws
  chmod 0750 /root/.aws
  for _f in /root/.aws/credentials /root/.aws/config; do
    if [[ -f "$_f" ]]; then
      chown root:"$AWSCREDS_GROUP" "$_f"
      chmod 0640 "$_f"
    fi
  done
fi

# The database directory holds the SQLite file plus its write-ahead log and
# shared-memory sidecars; all three must belong to the running account or the
# first write fails. The media directory is the local storage-adapter backing.
#
# Read from the env file rather than from a shell variable nothing in this process
# assigns, so a host that records a non-default directory is honoured instead of
# silently getting the literal.
#
# FOOTBAG_DB_DIR is the right key and FOOTBAG_DB_PATH is not, which is worth
# stating because the wrong one looks more precise. The compose files mount
# ${FOOTBAG_DB_DIR:-/srv/footbag/db} at /app/db and the container opens a fixed
# filename inside it, so this key is what decides which directory the runtime
# actually uses. FOOTBAG_DB_PATH is a host-side record that on a host still on the
# older layout names a file the running container does not open at all; deriving a
# directory from it there yields /srv/footbag, the live install itself, and the
# chown below would then hand the container account the promoted code, the compose
# files, the systemd unit source and the root-invoked backup script.
_db_dir_from_env="$(read_env FOOTBAG_DB_DIR)"
[[ -n "$_db_dir_from_env" ]] || _db_dir_from_env="/srv/footbag/db"
# Bounded rather than trusted. A recursive chown is destructive in one direction
# only and there is no undo, so a value that would widen it beyond the database
# directory stops the deploy instead of being applied.
case "$_db_dir_from_env" in
  "$LIVE_DIR"|/|"")
    echo "ERROR: FOOTBAG_DB_DIR in ${ENV_PATH} resolves to '${_db_dir_from_env}'," >&2
    echo "       which is the live install or the filesystem root rather than the" >&2
    echo "       database directory. Refusing: the ownership fix below is recursive" >&2
    echo "       and would hand the container account the whole tree." >&2
    exit 1
    ;;
esac
# The database directory is created here when absent, owned by the container
# account. Left absent, compose creates the bind-mount source itself as root,
# and the unprivileged container cannot open or create its database: the stack
# then exits at startup while the service unit still reports active. A freshly
# built host reaches this point with no directory at all.
if [[ ! -d "$_db_dir_from_env" ]]; then
  install -d -o "$APP_UID" -g "$APP_UID" -m 750 "$_db_dir_from_env"
  echo "== Created the database directory $_db_dir_from_env for the container account"
fi
for _d in "$_db_dir_from_env" "${FOOTBAG_MEDIA_DIR:-/srv/footbag/media}"; do
  if [[ -d "$_d" ]]; then
    chown -R "$APP_UID":"$APP_UID" "$_d"
  fi
done
# The markers beside the database are root's: the backup honours a declared
# restore only from a marker root owns, so the app account cannot declare one.
for _marker in .declared-restore .erasure-replay-pending; do
  if [[ -e "${_db_dir_from_env}/${_marker}" ]]; then
    chown root:root "${_db_dir_from_env}/${_marker}"
    chmod 600 "${_db_dir_from_env}/${_marker}"
  fi
done
unset _db_dir_from_env

# Real disk swap on the host. The instances ship with zram swap only, which
# compresses pages in RAM and is close to useless for the incompressible bytes
# video work moves, so without a disk-backed file a memory spike starves the
# host to death (unreachable SSH, hypervisor reboot) instead of degrading.
# Provisioned by the deploy itself so no separate operator step exists to
# forget, and ordered before the service restart so the container budgets the
# sizing seed just applied never run without the valve. Idempotent: an active
# /swapfile is left alone (resizing means swapoff and rm first, deliberately
# manual); the fstab line and sysctl drop-in are written only when absent.
# Swappiness 10: the file is a survival valve, not a performance tier; zram
# keeps its higher priority and still takes compressible pages first.
ensure_swapfile() {
  local size size_mb
  case "$FOOTBAG_ENV" in
    production) size="2G"; size_mb=2048 ;;
    *)          size="1G"; size_mb=1024 ;;
  esac
  if grep -qx /swapfile <<< "$(swapon --show=NAME --noheadings)"; then
    echo "== Swapfile already active"
  else
    # Made only where 500 MB stays free beside it, the room this deploy itself
    # asks for: a host without swap runs, one with a full disk does not.
    local free_mb
    rm -f /swapfile   # an inactive leftover is remade below
    free_mb="$(df -Pm / | awk 'NR == 2 { print $4 }')" || free_mb=""
    if [[ ! "$free_mb" =~ ^[0-9]+$ ]] || (( free_mb < size_mb + 500 )); then
      crr_warn "no ${size} disk swapfile was made: the disk has ${free_mb:-an unreadable number of} MB free and needs $((size_mb + 500)). Free space with scripts/reclaim-host-disk.sh, then deploy again."
      return 0
    fi
    echo "== Provisioning ${size} disk swapfile..."
    if ! { fallocate -l "$size" /swapfile || dd if=/dev/zero of=/swapfile bs=1M count="$size_mb"; }; then
      rm -f /swapfile
      crr_warn "the ${size} disk swapfile could not be written, so this host has no disk swap. Check its disk, then deploy again."
      return 0
    fi
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
  fi
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-footbag-swap.conf
  sysctl -q -p /etc/sysctl.d/99-footbag-swap.conf
}
ensure_swapfile

# The instances ship with a compressed in-RAM swap device, and the vendor
# generator gives it priority 100 against the disk swapfile's -2. Every page
# therefore goes to the compressed device first and the disk valve provisioned
# above never sees one. On a small host that is the wrong shape twice over: the
# compressed store occupies RAM in proportion to what it holds, so under
# pressure it grows into the memory it is meant to be relieving, and the bytes
# video work moves do not compress, so what it holds is close to what it costs.
# Production has room to spare and never reaches that point, so this is scoped
# to everything else, leaving production on the vendor default.
#
# Disabling is what the vendor generator itself documents: an empty override
# file suppresses the device. Deliberately NOT swapoff, which is why this only
# takes effect at the next boot: the device holds live anonymous pages, and
# paging them back into a host with less free memory than they occupy is the
# exact starvation this exists to prevent.
ensure_zram_disabled() {
  if [[ "$FOOTBAG_ENV" == "production" ]]; then
    return 0
  fi
  if [[ -f /etc/systemd/zram-generator.conf && ! -s /etc/systemd/zram-generator.conf ]]; then
    echo "== Compressed in-RAM swap already suppressed for the next boot"
    return 0
  fi
  echo "== Suppressing the compressed in-RAM swap device (takes effect at next boot)..."
  : > /etc/systemd/zram-generator.conf
  chmod 644 /etc/systemd/zram-generator.conf
}
ensure_zram_disabled
# The suppression waits for a boot, and a deploy never reboots, so a device
# still in use is reported rather than left outstanding without a word. Inside
# a bootstrap, whose own reboot step follows and proves it gone, it is that
# step's to report.
if [[ "$FOOTBAG_ENV" != "production" ]] && grep -q '^/dev/zram' /proc/swaps 2>/dev/null; then
  if [[ "${REBOOT_FOLLOWS:-0}" == "1" ]]; then
    echo "== The compressed in-RAM swap device is still in use: the bootstrap's reboot step, which follows, removes it and proves it gone"
  else
    crr_warn "the compressed in-RAM swap device is still in use and goes only at the next boot: reboot through bash scripts/bootstrap-host.sh --target ${FOOTBAG_ENV}, whose reboot step asks first"
  fi
fi

# Sync X_ORIGIN_VERIFY_SECRET from SSM to /srv/footbag/env. Both the value
# CloudFront injects (via data.aws_ssm_parameter.origin_verify_secret) and the
# value nginx compares against (rendered into /etc/nginx/nginx.conf by
# docker/nginx/40-render-nginx-conf.sh) must agree, or every CloudFront request
# 444s. The canonical value is generated by the Terraform random_id resource
# in terraform/{staging,production}/ssm.tf; this fetch keeps the host env
# in sync after a `terraform apply -replace=random_id.origin_verify_secret`.
# IAM: AWS_PROFILE source-profile AssumeRoles into app_runtime which holds
# ssm:GetParameter on /footbag/{env}/* and kms:Decrypt on the main key.
echo "== Syncing X_ORIGIN_VERIFY_SECRET from SSM to $ENV_PATH..."
FOOTBAG_ENV_VAL=$(read_env FOOTBAG_ENV)
AWS_PROFILE_VAL=$(read_env AWS_PROFILE)
AWS_REGION_VAL=$(read_env AWS_REGION)
[[ -n "$FOOTBAG_ENV_VAL" ]] || { echo "ERROR: FOOTBAG_ENV missing from $ENV_PATH" >&2; exit 1; }
[[ -n "$AWS_PROFILE_VAL" ]] || { echo "ERROR: AWS_PROFILE missing from $ENV_PATH" >&2; exit 1; }
[[ -n "$AWS_REGION_VAL"  ]] || { echo "ERROR: AWS_REGION missing from $ENV_PATH" >&2; exit 1; }

ssm_origin_param="/footbag/${FOOTBAG_ENV_VAL}/secrets/origin_verify_secret"
ORIGIN_VERIFY_SECRET_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_origin_param" \
    --with-decryption \
    --query 'Parameter.Value' \
    --output text
) || { echo "ERROR: aws ssm get-parameter failed for $ssm_origin_param" >&2; exit 1; }

if [[ ! "$ORIGIN_VERIFY_SECRET_VAL" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: SSM $ssm_origin_param is not 64 lowercase hex chars (got ${#ORIGIN_VERIFY_SECRET_VAL} chars)." >&2
  if [[ "$ORIGIN_VERIFY_SECRET_VAL" == TODO-* ]]; then
    echo "       SSM still has the bootstrap placeholder. From the workstation run:" >&2
    echo "         cd terraform/${FOOTBAG_ENV_VAL} && terraform init -upgrade && terraform apply" >&2
    echo "       This swaps the placeholder for a random_id-generated 64-hex value, then re-run this deploy." >&2
  fi
  exit 1
fi

env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^X_ORIGIN_VERIFY_SECRET=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'X_ORIGIN_VERIFY_SECRET=%s\n' "$ORIGIN_VERIFY_SECRET_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"
unset ORIGIN_VERIFY_SECRET_VAL

# Sync SESSION_SECRET from SSM to /srv/footbag/env. The parameter is the
# canonical value and Terraform never holds it: the shell is declared in
# terraform/{env}/ssm.tf with a placeholder and ignore_changes, and
# scripts/provision-ssm-secret.sh writes the real value out of band, so it
# stays out of Terraform state. This fetch keeps the host env in sync after
# a fresh `store`.
# A rotation signs no one out: it voids in-flight notices and outstanding
# unsubscribe links and breaks claim-address matching across the rotation.
echo "== Syncing SESSION_SECRET from SSM to $ENV_PATH..."
ssm_session_param="/footbag/${FOOTBAG_ENV_VAL}/secrets/session_secret"
SESSION_SECRET_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_session_param" \
    --with-decryption \
    --query 'Parameter.Value' \
    --output text
) || { echo "ERROR: aws ssm get-parameter failed for $ssm_session_param" >&2; exit 1; }

# Defense-in-depth shape check (the env.ts boot guard at src/config/env.ts
# applies the same rules; we catch them here so a broken SSM value fails
# the deploy loud rather than crash-looping the stack on restart).
if [[ "$SESSION_SECRET_VAL" == TODO-* ]]; then
  echo "ERROR: SSM $ssm_session_param still has the bootstrap placeholder." >&2
  echo "       From the workstation run:" >&2
  echo "         scripts/provision-ssm-secret.sh --target ${FOOTBAG_ENV_VAL} --secret session_secret store" >&2
  echo "       This writes a fresh value over the placeholder, then re-run this deploy." >&2
  exit 1
fi
if [[ "$SESSION_SECRET_VAL" == *'#'* ]]; then
  echo "ERROR: SSM $ssm_session_param contains '#' which breaks systemd EnvironmentFile parsing." >&2
  exit 1
fi
if [[ "${SESSION_SECRET_VAL,,}" == *changeme* ]]; then
  echo "ERROR: SSM $ssm_session_param contains 'changeme'; write a fresh value via scripts/provision-ssm-secret.sh --target ${FOOTBAG_ENV_VAL} --secret session_secret store." >&2
  exit 1
fi
if (( ${#SESSION_SECRET_VAL} < 32 )); then
  echo "ERROR: SSM $ssm_session_param is ${#SESSION_SECRET_VAL} chars; minimum is 32." >&2
  exit 1
fi

env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^SESSION_SECRET=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'SESSION_SECRET=%s\n' "$SESSION_SECRET_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"
unset SESSION_SECRET_VAL

# Sync LOG_LEVEL from SSM, mirroring the rebuild half: Terraform owns the
# canonical value, and every deploy - code-only included - makes the declared
# value the running value. Without this, a code-only deploy after an SSM
# change leaves the host at a stale level, and production's warn floor
# decides whether the CloudWatch metric filters see anything at all. Plain
# String parameter (no --with-decryption); a missing parameter is a hard
# error: the environment needs its terraform apply first.
ssm_log_level_param="/footbag/${FOOTBAG_ENV_VAL}/app/log_level"
echo "== Syncing LOG_LEVEL from $ssm_log_level_param ..."
LOG_LEVEL_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_log_level_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_log_level_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         cd terraform/${FOOTBAG_ENV_VAL} && terraform init -upgrade && terraform apply" >&2
  exit 1
}
if [[ ! "$LOG_LEVEL_VAL" =~ ^(error|warn|info|debug)$ ]]; then
  echo "ERROR: SSM $ssm_log_level_param is '$LOG_LEVEL_VAL'; expected one of error, warn, info, debug." >&2
  exit 1
fi

env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^LOG_LEVEL=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'LOG_LEVEL=%s\n' "$LOG_LEVEL_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

# Sync ARCHIVE_URL from the parameter Terraform writes when the archive stack
# is enabled. Terraform is the only party that knows the served hostname, and
# the address stays out of every committed file, so this is the one route that
# keeps the declared value and the running value the same without an operator
# editing the host env by hand. A MISSING parameter is normal rather than an
# error: an environment with no archive stack simply has no archive, and the
# variable is then cleared so the application hides its Legacy Archive card
# instead of rendering a dead link. Present here as well as in the rebuild
# path, so an archive config change rides either deploy mode.
#
# Missing means ParameterNotFound and nothing else. Any other failure (a
# credential the host cannot use, a throttle, a network fault) says nothing about
# whether the parameter exists, and read as absent it clears the variable on a
# host whose archive is real: an error with the tool's own message instead.
ssm_read_optional() {  # $1 = parameter name; prints its value, or nothing when it does not exist
  local err out rc=0
  err="$(mktemp)"
  out="$(AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$1" \
    --query 'Parameter.Value' \
    --output text 2>"$err")" || rc=$?
  if (( rc != 0 )) && ! grep -q 'ParameterNotFound' "$err"; then
    crr_error "could not read $1 from Parameter Store (exit ${rc}): $(tail -n 1 "$err")"
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  (( rc == 0 )) && printf '%s' "$out"
  return 0
}
ssm_archive_url_param="/footbag/${FOOTBAG_ENV_VAL}/app/archive_url"
echo "== Syncing ARCHIVE_URL from $ssm_archive_url_param ..."
ARCHIVE_URL_VAL="$(ssm_read_optional "$ssm_archive_url_param")" || exit 1
if [[ -n "$ARCHIVE_URL_VAL" && ! "$ARCHIVE_URL_VAL" =~ ^https:// ]]; then
  echo "ERROR: SSM $ssm_archive_url_param is '$ARCHIVE_URL_VAL'; expected an https:// base URL." >&2
  exit 1
fi
if [[ -z "$ARCHIVE_URL_VAL" ]]; then
  echo "    No archive parameter for this environment; ARCHIVE_URL left unset (card hidden)."
fi
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^ARCHIVE_URL=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
if [[ -n "$ARCHIVE_URL_VAL" ]]; then
  printf 'ARCHIVE_URL=%s\n' "$ARCHIVE_URL_VAL" >> "$env_tmp"
fi
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

# Sync ARCHIVE_LOGIN_REDIRECT the same optional way. Terraform publishes the
# parameter exactly where the archive edge does not require signed cookies, so
# the application routes its Legacy Archive card through the platform's
# login-gated redirect there; where the parameter is absent (an edge-gated or
# archive-less environment) the variable is cleared and the application keeps
# the direct-link default.
ssm_archive_redirect_param="/footbag/${FOOTBAG_ENV_VAL}/app/archive_login_redirect"
echo "== Syncing ARCHIVE_LOGIN_REDIRECT from $ssm_archive_redirect_param ..."
ARCHIVE_LOGIN_REDIRECT_VAL="$(ssm_read_optional "$ssm_archive_redirect_param")" || exit 1
if [[ -n "$ARCHIVE_LOGIN_REDIRECT_VAL" && ! "$ARCHIVE_LOGIN_REDIRECT_VAL" =~ ^(0|1|true|false)$ ]]; then
  echo "ERROR: SSM $ssm_archive_redirect_param is '$ARCHIVE_LOGIN_REDIRECT_VAL'; expected 0, 1, true, or false." >&2
  exit 1
fi
if [[ -z "$ARCHIVE_LOGIN_REDIRECT_VAL" ]]; then
  echo "    No archive-login-redirect parameter for this environment; ARCHIVE_LOGIN_REDIRECT left unset (direct link)."
fi
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^ARCHIVE_LOGIN_REDIRECT=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
if [[ -n "$ARCHIVE_LOGIN_REDIRECT_VAL" ]]; then
  printf 'ARCHIVE_LOGIN_REDIRECT=%s\n' "$ARCHIVE_LOGIN_REDIRECT_VAL" >> "$env_tmp"
fi
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

# Sync the arming switches the same required-parameter way (present in both
# deploy halves, so an arming change rides either deploy mode). Each switch
# declares the arming state of one real-world side (payments, email);
# Terraform owns the value, and every deploy makes the declared value the
# running value. A missing parameter is a hard error: the environment needs
# its terraform apply first.
ssm_payments_armed_param="/footbag/${FOOTBAG_ENV_VAL}/app/payments_armed"
echo "== Syncing PAYMENTS_ARMED from $ssm_payments_armed_param ..."
PAYMENTS_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_payments_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_payments_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         cd terraform/${FOOTBAG_ENV_VAL} && terraform init -upgrade && terraform apply" >&2
  exit 1
}
if [[ ! "$PAYMENTS_ARMED_VAL" =~ ^(armed|dark)$ ]]; then
  echo "ERROR: SSM $ssm_payments_armed_param is '$PAYMENTS_ARMED_VAL'; expected 'armed' or 'dark'." >&2
  exit 1
fi
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^PAYMENTS_ARMED=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'PAYMENTS_ARMED=%s\n' "$PAYMENTS_ARMED_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

ssm_email_send_armed_param="/footbag/${FOOTBAG_ENV_VAL}/app/email_send_armed"
echo "== Syncing EMAIL_SEND_ARMED from $ssm_email_send_armed_param ..."
EMAIL_SEND_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_email_send_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_email_send_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         cd terraform/${FOOTBAG_ENV_VAL} && terraform init -upgrade && terraform apply" >&2
  exit 1
}
if [[ ! "$EMAIL_SEND_ARMED_VAL" =~ ^(armed|dark)$ ]]; then
  echo "ERROR: SSM $ssm_email_send_armed_param is '$EMAIL_SEND_ARMED_VAL'; expected 'armed' or 'dark'." >&2
  exit 1
fi
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^EMAIL_SEND_ARMED=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'EMAIL_SEND_ARMED=%s\n' "$EMAIL_SEND_ARMED_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

# Sync the two link-protection switches on the same required-parameter contract.
# The difference from the pair above is what they do below production: money and
# mail are stubbed in a lower environment whatever their switch says, while
# screening and probing a submitted link have no real-world side effect to
# withhold, so these decide in every deployed environment and their selectors
# are derived here for staging exactly as for production.
ssm_url_screening_armed_param="/footbag/${FOOTBAG_ENV_VAL}/app/url_screening_armed"
echo "== Syncing URL_SCREENING_ARMED from $ssm_url_screening_armed_param ..."
URL_SCREENING_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_url_screening_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_url_screening_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         cd terraform/${FOOTBAG_ENV_VAL} && terraform init -upgrade && terraform apply" >&2
  exit 1
}
if [[ ! "$URL_SCREENING_ARMED_VAL" =~ ^(armed|dark)$ ]]; then
  echo "ERROR: SSM $ssm_url_screening_armed_param is '$URL_SCREENING_ARMED_VAL'; expected 'armed' or 'dark'." >&2
  exit 1
fi
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^URL_SCREENING_ARMED=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'URL_SCREENING_ARMED=%s\n' "$URL_SCREENING_ARMED_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

ssm_reachability_armed_param="/footbag/${FOOTBAG_ENV_VAL}/app/reachability_armed"
echo "== Syncing REACHABILITY_ARMED from $ssm_reachability_armed_param ..."
REACHABILITY_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_reachability_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_reachability_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         cd terraform/${FOOTBAG_ENV_VAL} && terraform init -upgrade && terraform apply" >&2
  exit 1
}
if [[ ! "$REACHABILITY_ARMED_VAL" =~ ^(armed|dark)$ ]]; then
  echo "ERROR: SSM $ssm_reachability_armed_param is '$REACHABILITY_ARMED_VAL'; expected 'armed' or 'dark'." >&2
  exit 1
fi
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v '^REACHABILITY_ARMED=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'REACHABILITY_ARMED=%s\n' "$REACHABILITY_ARMED_VAL" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

# Derive the two link-protection selectors from the switches just synced, in
# every deployed environment. The runtime refuses a boot where a switch and its
# selector disagree; deriving here is what makes that refusal unreachable in
# normal operation rather than a routine failure mode.
SAFE_BROWSING_ADAPTER_DERIVED='stub'
[[ "$URL_SCREENING_ARMED_VAL" == "armed" ]] && SAFE_BROWSING_ADAPTER_DERIVED='live'
HTTP_REACHABILITY_ADAPTER_DERIVED='disabled'
[[ "$REACHABILITY_ARMED_VAL" == "armed" ]] && HTTP_REACHABILITY_ADAPTER_DERIVED='live'
echo "== Deriving link-protection adapters from arming switches: SAFE_BROWSING_ADAPTER=$SAFE_BROWSING_ADAPTER_DERIVED HTTP_REACHABILITY_ADAPTER=$HTTP_REACHABILITY_ADAPTER_DERIVED ..."
env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
chmod 600 "$env_tmp"
chown root:root "$env_tmp"
grep -v -e '^SAFE_BROWSING_ADAPTER=' -e '^HTTP_REACHABILITY_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
printf 'SAFE_BROWSING_ADAPTER=%s\n' "$SAFE_BROWSING_ADAPTER_DERIVED" >> "$env_tmp"
printf 'HTTP_REACHABILITY_ADAPTER=%s\n' "$HTTP_REACHABILITY_ADAPTER_DERIVED" >> "$env_tmp"
mv "$env_tmp" "$ENV_PATH"
chmod 600 "$ENV_PATH"
chown root:root "$ENV_PATH"

# Sync every value Terraform publishes for the host, as the catalogue declares
# them: the media bucket, the signing-key alias, both SES configuration sets,
# the snapshot bucket, both feed topics and queues, the sender identity and the
# site's base address. One by-path read, every value checked against its
# declared shape, one atomic rename; a missing required parameter refuses with
# the host unchanged. The catalogue travels ahead of this half on the same
# stream, so this half and the rebuild half cannot sync different sets.
echo "== Syncing the Terraform-published host values..."
host_values_sync_params "$ENV_PATH" "$FOOTBAG_ENV_VAL" "$AWS_PROFILE_VAL" "$AWS_REGION_VAL" || exit 1

# Assert the end state now that both writers have run: the committed host config
# supplies the JWT signer, and the Terraform-published parameter supplies its key
# identifier. Neither is hand-owned any more, and the application refuses to boot
# without either, so failing here names the cause instead of leaving the stack
# crash-looping on the host.
for jwt_var in JWT_SIGNER JWT_KMS_KEY_ID; do
  if ! grep -q "^${jwt_var}=" "$ENV_PATH"; then
    echo "ERROR: ${jwt_var} is absent from $ENV_PATH after every writer has run." >&2
    echo "       The committed docker/env/<env>.env supplies JWT_SIGNER and the" >&2
    echo "       app/jwt_kms_key_id parameter supplies JWT_KMS_KEY_ID; if one is" >&2
    echo "       missing, that write did not happen." >&2
    exit 1
  fi
done
unset jwt_var

# On production the adapters are derived from the arming switches, never
# hand-edited: armed -> live, dark -> stub. This is what makes an arming flip
# ride tfvars + apply + deploy with no host edit, and what makes a dark
# production behave exactly like staging (stub adapters, simulated-email card,
# fake checkout, no real-world side effect). env.ts refuses a flag/adapter
# mismatch at boot as the fail-fast backstop. A dark payment side also gets its
# own generated stub webhook signing secret, as staging does; the constant in
# the repository is for development and test only.
if [[ "$FOOTBAG_ENV_VAL" == "production" ]]; then
  SES_ADAPTER_DERIVED='stub'
  [[ "$EMAIL_SEND_ARMED_VAL" == "armed" ]] && SES_ADAPTER_DERIVED='live'
  PAYMENT_ADAPTER_DERIVED='stub'
  [[ "$PAYMENTS_ARMED_VAL" == "armed" ]] && PAYMENT_ADAPTER_DERIVED='live'
  # Same shape as the SESSION_SECRET checks above, and for the same reason: fail
  # the deploy loud rather than crash-looping the stack on restart. The live
  # mail adapter requires SES_FROM_IDENTITY at boot and the production compose
  # file interpolates it with no default, so arming without it takes production
  # down. Nothing upstream can catch this: a code-only deploy neither writes the
  # value nor checks it, and the host env verifier's mail checks self-neutralise
  # while the host is still dark, so it cannot warn beforehand. This is the last
  # point before the restart at which the value is knowable.
  if [[ "$SES_ADAPTER_DERIVED" == "live" ]] && ! grep -qE '^SES_FROM_IDENTITY=.+' "$ENV_PATH"; then
    echo "ERROR: email is armed but $ENV_PATH carries no SES_FROM_IDENTITY." >&2
    echo "       The live mail adapter requires it at boot and compose supplies no" >&2
    echo "       default, so restarting now would crash-loop production." >&2
    echo "       Terraform owns this value: the deploy syncs it from" >&2
    echo "       app/ses_sender_identity. Apply the environment's tree, then re-run" >&2
    echo "       this deploy. Do not add the line by hand; host values have one owner" >&2
    echo "       each, and a hand edit is overwritten by the next deploy." >&2
    exit 1
  fi
  echo "== Deriving production adapters from arming switches: SES_ADAPTER=$SES_ADAPTER_DERIVED PAYMENT_ADAPTER=$PAYMENT_ADAPTER_DERIVED ..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v -e '^SES_ADAPTER=' -e '^PAYMENT_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'SES_ADAPTER=%s\n' "$SES_ADAPTER_DERIVED" >> "$env_tmp"
  printf 'PAYMENT_ADAPTER=%s\n' "$PAYMENT_ADAPTER_DERIVED" >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
  if [[ "$PAYMENT_ADAPTER_DERIVED" == "stub" ]] && ! grep -q '^STRIPE_WEBHOOK_SECRET_STUB=' "$ENV_PATH"; then
    echo "== Seeding a generated STRIPE_WEBHOOK_SECRET_STUB into env file (dark payments; preserved if already set)..."
    # Generated first, for the reason given at the sibling seed above, and staged
    # through a temp file like every other rewrite in this script. Appending to the
    # live env file was the one exception, and a partial append there corrupts the
    # host's whole secret set in place, with no rename to fall back on.
    stub_secret=$(openssl rand -hex 24)
    [[ -n "$stub_secret" ]] || {
      echo "ERROR: could not generate a webhook stub secret on this host." >&2
      exit 1
    }
    env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
    chmod 600 "$env_tmp"
    chown root:root "$env_tmp"
    cp "$ENV_PATH" "$env_tmp"
    ensure_final_newline "$env_tmp"
    printf 'STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_%s\n' "$stub_secret" >> "$env_tmp"
    unset stub_secret
    mv "$env_tmp" "$ENV_PATH"
    chmod 600 "$ENV_PATH"
    chown root:root "$ENV_PATH"
  fi

  # Sync the Stripe webhook signing secrets from Parameter Store. Mirrors
  # deploy-rebuild-remote.sh: a real value in the parameter is authoritative
  # and overwrites the host line on every deploy, so the secret is never
  # hand-pasted onto a host; while the parameter still holds its bootstrap
  # placeholder the sync leaves any existing host value
  # untouched, so a value installed by the payments activation or rotation
  # script survives deploys until the parameter carries the real secret.
  # The _previous twin carries the outgoing secret during a Stripe secret roll,
  # and is the exception to the leave-alone rule: a placeholder there means no
  # window is open, so the host line is removed.
  sync_stripe_webhook_secret() {
    local env_key="$1" param_suffix="$2"
    local param="/footbag/${FOOTBAG_ENV_VAL}/secrets/${param_suffix}"
    local value
    echo "== Syncing ${env_key} from ${param} ..."
    # A failed read and a placeholder are different facts and must not share a
    # branch. Every other parameter read in this script aborts the deploy when
    # the call fails, and so does this one: swallowing the failure would let a
    # transient throttle or a credentials hiccup leave a stale secret on the host
    # while the adapter went live, and the deploy would report success. Both
    # parameters are declared in this environment's Terraform, so a read that
    # fails here means the call failed, not that there is nothing to read.
    if ! value=$(
      AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
        --region "$AWS_REGION_VAL" \
        --name "$param" \
        --with-decryption \
        --query 'Parameter.Value' \
        --output text 2>/dev/null
    ); then
      echo "ERROR: could not read $param from Parameter Store." >&2
      echo "       Refusing to continue: the host would keep whatever ${env_key} it already has" >&2
      echo "       while the rest of the deploy proceeds, which is how a stale signing secret" >&2
      echo "       survives into an armed host. Fix the credentials or the parameter, then redeploy." >&2
      exit 1
    fi
    if [[ "$value" == TODO-* ]]; then value=""; fi
    # The outgoing twin is the one key the placeholder clears. Completing a
    # rotation returns its parameter to the placeholder before the host push, so
    # a push that failed or was declined would otherwise keep the old secret
    # valid on the host for good. The current secret keeps the leave-alone rule:
    # clearing it would strip a secret activation installed and fail every
    # live delivery.
    if [[ -z "$value" && "$env_key" == "STRIPE_WEBHOOK_SECRET_PREVIOUS" ]]; then
      if grep -q "^${env_key}=" "$ENV_PATH"; then
        env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
        chmod 600 "$env_tmp"
        chown root:root "$env_tmp"
        grep -v "^${env_key}=" "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
        mv "$env_tmp" "$ENV_PATH"
        chmod 600 "$ENV_PATH"
        chown root:root "$ENV_PATH"
        echo "    ${param} is the placeholder: no rotation window is open, so ${env_key} was removed from the host."
      else
        echo "    ${param} is the placeholder and the host holds no ${env_key}; nothing to clear."
      fi
      return 0
    fi
    if [[ -z "$value" ]]; then
      echo "    ${param} still the placeholder; leaving any existing ${env_key} in place."
      return 0
    fi
    if [[ "$value" != whsec_* ]]; then
      echo "ERROR: SSM $param does not look like a Stripe webhook signing secret (whsec_...)." >&2
      exit 1
    fi
    if [[ "$value" == whsec_stub* ]]; then
      echo "ERROR: SSM $param carries a stub-prefixed secret; production must hold a real Stripe endpoint secret." >&2
      exit 1
    fi
    env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
    chmod 600 "$env_tmp"
    chown root:root "$env_tmp"
    grep -v "^${env_key}=" "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
    printf '%s=%s\n' "$env_key" "$value" >> "$env_tmp"
    mv "$env_tmp" "$ENV_PATH"
    chmod 600 "$ENV_PATH"
    chown root:root "$ENV_PATH"
  }
  sync_stripe_webhook_secret STRIPE_WEBHOOK_SECRET stripe_webhook_secret
  sync_stripe_webhook_secret STRIPE_WEBHOOK_SECRET_PREVIOUS stripe_webhook_secret_previous
fi

# Update FOOTBAG_DEV_INITIAL_ADMIN_EMAILS from the allowlist in the operator's
# private operations checkout (passed via cat-pipe). Empty value clears
# the var so removing an email from the file and redeploying correctly drops
# admin from a future registration.
#
# Production refusal: this allowlist is a dev/staging-only shortcut. Production
# first-admin uses the separate single-shot SSM-token claim mechanism, which
# needs no deploy-time env injection. Refuse the value
# unless FOOTBAG_ENV is explicitly 'development' or 'staging'; production OR an
# unset/misspelled FOOTBAG_ENV both trip this guard before anything lands on
# disk. (env.ts also boot-fail-fasts under the same condition; this
# script-level guard catches the misconfiguration earlier.)
: "${FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=}"
if [[ -n "$FOOTBAG_DEV_INITIAL_ADMIN_EMAILS" && "$FOOTBAG_ENV" != "development" && "$FOOTBAG_ENV" != "staging" ]]; then
  echo "ERROR: FOOTBAG_DEV_INITIAL_ADMIN_EMAILS is dev/staging-only but was passed with FOOTBAG_ENV=${FOOTBAG_ENV:-<unset>}." >&2
  echo "       Production first-admin uses a separate SSM-token claim path that requires no deploy-time env injection." >&2
  echo "       Either empty footbag_private_repo/private_data/operator-local/initial-admins.txt" >&2
  echo "       on this workstation before redeploying," >&2
  echo "       or use a workstation that does not have the file present." >&2
  exit 1
fi
# Written only by a deploy from a maintainer's machine, which holds the list's
# file. Any other deploy (a dev-and-tester's) leaves the host's line untouched.
# Unset means a caller that predates the distinction, which always wrote it.
: "${FOOTBAG_DEV_INITIAL_ADMIN_MANAGED:=yes}"
if [[ "$FOOTBAG_DEV_INITIAL_ADMIN_MANAGED" != "yes" ]]; then
  echo "== FOOTBAG_DEV_INITIAL_ADMIN_EMAILS left as it is: this deploy carries no say in it."
elif [[ "$FOOTBAG_ENV" == "development" || "$FOOTBAG_ENV" == "staging" ]]; then
  echo "== Updating FOOTBAG_DEV_INITIAL_ADMIN_EMAILS in $ENV_PATH ..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v '^FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=%s\n' "$FOOTBAG_DEV_INITIAL_ADMIN_EMAILS" >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
  # Defense in depth: drop any legacy FOOTBAG_INITIAL_ADMIN_EMAILS line that
  # may persist from before the rename, so an old key cannot resurrect itself.
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v '^FOOTBAG_INITIAL_ADMIN_EMAILS=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
fi

echo "== Reinstalling systemd service units..."
cp "$LIVE_DIR/ops/systemd/footbag.service" /etc/systemd/system/
# The backup and restore-test units and their timers ship in the same release
# tree and carry their own sandboxing, so they are reinstalled here too: a
# changed one would otherwise sit unapplied on the host until someone remembered
# to copy it by hand. Copying the restore test enables nothing; its install
# script does that.
if [[ -f "$LIVE_DIR/ops/systemd/footbag-backup.service" ]]; then
  cp "$LIVE_DIR/ops/systemd/footbag-backup.service" /etc/systemd/system/
fi
if [[ -f "$LIVE_DIR/ops/systemd/footbag-backup.timer" ]]; then
  cp "$LIVE_DIR/ops/systemd/footbag-backup.timer" /etc/systemd/system/
fi
if [[ -f "$LIVE_DIR/ops/systemd/footbag-restore-test.service" ]]; then
  cp "$LIVE_DIR/ops/systemd/footbag-restore-test.service" /etc/systemd/system/
fi
if [[ -f "$LIVE_DIR/ops/systemd/footbag-restore-test.timer" ]]; then
  cp "$LIVE_DIR/ops/systemd/footbag-restore-test.timer" /etc/systemd/system/
fi
cp "$LIVE_DIR/ops/systemd/footbag-container-monitor.service" /etc/systemd/system/
cp "$LIVE_DIR/ops/systemd/footbag-container-monitor.timer" /etc/systemd/system/
cp "$LIVE_DIR/ops/systemd/footbag-burst-monitor.service" /etc/systemd/system/
cp "$LIVE_DIR/ops/systemd/footbag-burst-monitor.timer" /etc/systemd/system/
systemctl daemon-reload
# How long the system journal is kept, which only journald's own setting
# decides. A restart that fails takes the file away again, so the next deploy
# finds it missing and retries instead of reading the step as done.
journald_dropin=/etc/systemd/journald.conf.d/footbag.conf
if ! cmp -s "$LIVE_DIR/ops/journald/footbag.conf" "$journald_dropin"; then
  install -D -m 0644 -o root -g root "$LIVE_DIR/ops/journald/footbag.conf" "$journald_dropin"
  if systemctl restart systemd-journald && journalctl --flush; then
    echo "== Applied the system journal's retention"
  else
    rm -f "$journald_dropin"
    crr_warn "the system journal did not take its retention setting (systemd-journald did not restart), so the journal keeps its old limits until the next deploy retries"
  fi
fi
# end of the journal retention
# The deploy restarts this unit below, thereby asserting it must be running;
# leaving it disabled would assert the incoherent "run now, but not after a
# reboot". Enabling is idempotent. The backup timer below is enabled only once
# the snapshots bucket is set in the host env file, a prerequisite this main
# unit does not have.
#
# A first install is the exception, and leaves the unit disabled: a reboot before
# the restore would otherwise start the site on a host with no database, which
# creates an empty one the restore then refuses as not empty. The code deploy
# after the restore enables it.
if [[ "$FIRST_INSTALL" != "1" ]]; then
  systemctl is-enabled --quiet footbag || systemctl enable footbag
fi
# The container monitor has no prerequisite of its own, so every install
# enables it, a first install included: a monitor that waits on a separate
# install step is a host that is not watched, and a fresh host whose first
# start fails is the one that most needs watching. It needs no database: while
# the stack is not started it sends only its heartbeat, so it raises nothing
# before the restore starts the site.
systemctl enable --now footbag-container-monitor.timer
# The burst monitor likewise has no prerequisite on the host and reads no
# database, so every install enables it: a fresh instance, which starts with
# almost no burst capacity, is the host whose reading matters most.
systemctl enable --now footbag-burst-monitor.timer
# The backup timer is restarted when it is enabled, and enabled by the deploy
# itself once its one prerequisite holds, the snapshots bucket in the host env
# file, so no host is left without backups waiting on a separate install step.
# The first backup is the proof that the bucket, the database tool and the AWS
# client all work, so it runs now and its failure is this deploy's error. A
# first install, before the restore, leaves it off for the stack's own reason.
if systemctl is-enabled --quiet footbag-backup.timer 2>/dev/null; then
  systemctl restart footbag-backup.timer
  # This deploy may have replaced the backup script and its unit, so one run
  # now proves the replacement still backs up, rather than the next timer tick
  # failing silently until the staleness alarm.
  echo "== Taking one backup to prove the installed backup still works..."
  _backup_start_rc=0
  systemctl start footbag-backup.service || _backup_start_rc=$?
  _backup_result="$(systemctl show -p Result --value footbag-backup.service)"
  # Result is the outcome of the unit's last run, so a start systemd refused
  # leaves an earlier run's success in place: the start's own exit is judged too.
  if (( _backup_start_rc != 0 )) || [[ "$_backup_result" != "success" ]]; then
    crr_error "the backup after this deploy ended '${_backup_result}' (start exited ${_backup_start_rc}), not success; on your workstation, bash scripts/host-diagnostics.sh --target ${FOOTBAG_ENV:-<env>} journal footbag-backup.service 20 says why"
  fi
elif [[ "${FIRST_INSTALL:-0}" != "1" ]]; then
  if [[ -n "$(awk -F= '$1=="BACKUP_S3_BUCKET" {sub(/^[^=]*=/,""); print}' "$ENV_PATH" | tail -1)" ]]; then
    echo "== Enabling the backup timer and taking its first backup..."
    systemctl enable --now footbag-backup.timer
    _backup_start_rc=0
    systemctl start footbag-backup.service || _backup_start_rc=$?
    _backup_result="$(systemctl show -p Result --value footbag-backup.service)"
    if (( _backup_start_rc != 0 )) || [[ "$_backup_result" != "success" ]]; then
      crr_error "the first backup ended '${_backup_result}' (start exited ${_backup_start_rc}), not success; on your workstation, bash scripts/host-diagnostics.sh --target ${FOOTBAG_ENV:-<env>} journal footbag-backup.service 20 says why"
    fi
  else
    crr_warn "the backup timer is not enabled: BACKUP_S3_BUCKET is not set in ${ENV_PATH}, so this host takes no backups"
  fi
fi

# Container log shipping (awslogs), duplicated from the rebuild half rather than
# shared: the two remote bodies arrive on the target shell's stdin and cannot
# source a library, so every block they have in common is duplicated and pinned
# by a parity test instead. This lived only in the rebuild half, which meant a
# host whose first deploy was code-only got containers with no CloudWatch driver
# and no error anywhere — the metric filters and their alarms simply had nothing
# to read.
#
# The prod compose overlay routes every container's stdout into the CloudWatch
# groups the metric filters read; the awslogs driver authenticates with the
# Docker daemon's own credential chain, so dockerd is pointed at a
# least-privilege logs profile that assumes the Terraform-owned logs-publisher
# role. Installed before the compose restart so container (re)creation can
# attach the driver; broken IAM fails loud here rather than letting container
# creation crash-loop the stack. The deploy owns the host profile stanza itself
# (idempotent append; operators never hand-edit /root/.aws/config). Neither the
# profile name, the role ARN, nor the region is a secret, so plain assignment is
# fine.
LOGS_PROFILE="footbag-${FOOTBAG_ENV_VAL}-logs"
LOGS_SOURCE_PROFILE="footbag-${FOOTBAG_ENV_VAL}-source-profile"
if ! grep -qs "^\[profile ${LOGS_PROFILE}\]" /root/.aws/config; then
  LOGS_ACCOUNT_ID=$(aws sts get-caller-identity --profile "$LOGS_SOURCE_PROFILE" --query Account --output text 2>/dev/null) || {
    echo "    ERROR: source profile '$LOGS_SOURCE_PROFILE' cannot resolve the account id;" >&2
    echo "           the host AWS bootstrap is incomplete (it installs that profile)." >&2
    exit 1
  }
  # The directory keeps the containers' credentials group: install -d resets
  # the mode and owner of a directory that already exists, and a root-only
  # directory leaves the containers unable to read their credentials.
  install -d -m 0750 -o root -g "$AWSCREDS_GROUP" /root/.aws
  {
    printf '\n[profile %s]\n' "$LOGS_PROFILE"
    printf 'role_arn = arn:aws:iam::%s:role/footbag-%s-logs-publisher\n' "$LOGS_ACCOUNT_ID" "$FOOTBAG_ENV_VAL"
    printf 'source_profile = %s\n' "$LOGS_SOURCE_PROFILE"
    printf 'region = %s\n' "$AWS_REGION_VAL"
  } >> /root/.aws/config
  echo "    Installed [profile $LOGS_PROFILE] stanza into /root/.aws/config."
fi
if ! aws sts get-caller-identity --profile "$LOGS_PROFILE" >/dev/null 2>&1; then
  echo "    ERROR: AWS profile '$LOGS_PROFILE' cannot assume the logs-publisher role." >&2
  echo "           This script installs the profile stanza itself, so the remaining cause is IAM state:" >&2
  echo "           run terraform apply for this environment (it creates the footbag-${FOOTBAG_ENV_VAL}-logs-publisher" >&2
  echo "           role and the CloudWatch log groups), then re-run this deploy. If the role already" >&2
  echo "           exists, review the [profile $LOGS_PROFILE] stanza in /root/.aws/config for drift." >&2
  exit 1
fi
install -d -m 0755 -o root -g root /etc/systemd/system/docker.service.d
awslogs_dropin_tmp=$(mktemp)
cat > "$awslogs_dropin_tmp" <<DROPIN
[Service]
Environment=AWS_SDK_LOAD_CONFIG=1
Environment=AWS_REGION=${AWS_REGION_VAL}
Environment=AWS_PROFILE=${LOGS_PROFILE}
DROPIN
if ! cmp -s "$awslogs_dropin_tmp" /etc/systemd/system/docker.service.d/awslogs.conf 2>/dev/null; then
  awslogs_dropin_existed=0
  [[ -e /etc/systemd/system/docker.service.d/awslogs.conf ]] && awslogs_dropin_existed=1
  install -m 0644 -o root -g root "$awslogs_dropin_tmp" /etc/systemd/system/docker.service.d/awslogs.conf
  systemctl daemon-reload
  systemctl restart docker
  # A first install is what this step exists to make. A drop-in that differed
  # from the committed one changed the host's container runtime under a running
  # host, so that is listed in the closing report.
  if (( awslogs_dropin_existed )); then
    crr_warn "replaced a dockerd awslogs drop-in that differed from the committed one, and restarted docker on this host."
  else
    echo "== Installed the dockerd awslogs drop-in and restarted docker"
  fi
fi
rm -f "$awslogs_dropin_tmp"

# No host-side image build: the workstation builds + ships images via
# docker save | docker load before this remote-half runs. The systemd unit
# refuses to build (--no-build on ExecStart); compose up uses the already-
# loaded images and fails fast if any image is missing.

# A first install ends here: the release, the images, the env file's synced
# values, the unit and the log driver are all in place, and the restore that
# follows starts the service once its erasure replay has run. Nothing below
# applies to a host with no database: there is no migration, the readiness poll
# could only fail, and the provenance record describes a deploy that served.
if [[ "$FIRST_INSTALL" == "1" ]]; then
  echo "== First install complete: footbag.service installed, not enabled and not started."
  crr_finish
fi

# ── Schema migration, when one was supplied ──────────────────────────────────
#
# Empty on an ordinary code deploy, which is every deploy that changes no
# schema; scripts/deploy-migrate.sh is the only caller that sets it. The work
# happens here rather than in a script of its own because the migration has
# exactly one safe window — after the new code is in place and before the
# service comes back up — and that window exists only inside this file. A
# separate script would have to stop the service, reach in, and hand control
# back, which is two more places for an interrupted deploy to leave the stack
# down.
#
# The database is backed up immediately before the migration, and restored if
# anything about the migration or the integrity check goes wrong. That backup is
# the whole safety story: a migration is the one deploy step that can destroy
# data that no rebuild can recreate.
if [[ -n "${MIGRATION_SQL:-}" ]]; then
  echo "== Applying schema migration..."
  command -v sqlite3 >/dev/null 2>&1 || {
    echo "ERROR: sqlite3 CLI is not installed on this host (apt-get install -y sqlite3)." >&2
    echo "       Refusing to migrate; the service has not been stopped." >&2
    exit 1
  }
  # The migration is piped into the sqlite3 shell as root, so a line the shell
  # would read as a dot-command would run on this host. The sender refuses such
  # a file too, but this body takes its SQL from whoever assembled the stream,
  # so it refuses here as well, before anything is stopped. Any line beginning
  # with a dot is refused, which is stricter than the shell needs.
  if grep -qE '^[[:space:]]*\.' <<< "$MIGRATION_SQL"; then
    echo "ERROR: the migration carries a line the sqlite3 shell would run as a command," >&2
    echo "       not SQL: $(grep -m1 -E '^[[:space:]]*\.' <<< "$MIGRATION_SQL" | cut -c1-80)" >&2
    echo "       Refusing to migrate; the service has not been stopped." >&2
    exit 1
  fi
  # The runtime opens a fixed filename inside the directory the compose files mount
  # at /app/db, so the migration is aimed at that same directory rather than at a
  # path assembled a second way. Read from the env file, because nothing in this
  # process assigns FOOTBAG_DB_DIR and a shell default therefore always won,
  # migrating the literal even on a host that records a different directory.
  #
  # Deliberately not FOOTBAG_DB_PATH, which is the host-side record and on a host
  # still on the older layout names a file the container does not open. Migrating
  # that file would leave the database the application actually reads unmigrated,
  # and say nothing: the run would succeed, write a ledger row and report a clean
  # integrity check against the wrong file.
  _mig_db_dir="$(read_env FOOTBAG_DB_DIR)"
  [[ -n "$_mig_db_dir" ]] || _mig_db_dir="/srv/footbag/db"
  DB_PATH="${_mig_db_dir}/footbag.db"
  unset _mig_db_dir
  [[ -f "$DB_PATH" ]] || {
    echo "ERROR: no database at ${DB_PATH}; nothing to migrate." >&2
    exit 1
  }

  # Everything here is a read, and the service is still up: the application
  # holds the database open, so nothing writes to it until it has been stopped
  # and copied. The ledger table itself is created later, inside the migration's
  # own transaction, where the pre-migration copy already covers it.
  #
  # A migration is named and checksummed, so the host can answer three different
  # questions before it touches anything: never applied (apply it), applied with
  # these exact bytes (skip, and let the code deploy finish), or applied with
  # different bytes (refuse, because the database no longer matches the file
  # claiming to describe it, and applying it again would be guesswork).
  # Both values are interpolated into SQL that runs as root against the live
  # database, so they are checked here rather than trusted. The sender applies the
  # same restriction, but a sender-side check protects only the callers that go
  # through that sender, and this body takes its values from the environment of
  # whoever assembled the stream. Restricted rather than escaped, matching the
  # sender: a migration filename and a hex checksum have no reason to hold anything
  # else, and a refusal is a better outcome than a quoted injection.
  if [[ -n "${MIGRATION_NAME:-}" ]] \
     && ! grep -qE '^[A-Za-z0-9][A-Za-z0-9._-]*$' <<< "$MIGRATION_NAME"; then
    echo "ERROR: migration name '${MIGRATION_NAME}' contains characters this host will" >&2
    echo "       not put into SQL. Letters, digits, dot, dash and underscore only." >&2
    exit 1
  fi
  if [[ -n "${MIGRATION_CHECKSUM:-}" ]] \
     && ! grep -qE '^[A-Fa-f0-9]+$' <<< "$MIGRATION_CHECKSUM"; then
    echo "ERROR: migration checksum is not hexadecimal; refusing to record it." >&2
    exit 1
  fi
  # Who applied it, recorded on the ledger row: the host account the run
  # connected as, plus the job-role session name where it acted as one. Checked
  # for the same reason as the two values above, and restricted to the characters
  # an account name and a session name can hold.
  if [[ -n "${DEPLOY_ACTOR:-}" ]] \
     && ! grep -qE '^[A-Za-z0-9 =+,.@_:-]+$' <<< "$DEPLOY_ACTOR"; then
    echo "ERROR: the deploy actor '${DEPLOY_ACTOR}' contains characters this host will not" >&2
    echo "       put into SQL; refusing to record it." >&2
    exit 1
  fi

  if [[ -n "${MIGRATION_NAME:-}" ]]; then
    # Absent on a database that predates the ledger, which is the ordinary case
    # for the first migration ever applied to it. That is "never applied", not
    # an error, so the table is looked for rather than selected from blindly.
    has_ledger="$(sqlite3 "$DB_PATH" \
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations';" \
      || echo 'read-failed')"
    if [[ "$has_ledger" == "read-failed" ]]; then
      echo "ERROR: could not read ${DB_PATH}; refusing to migrate." >&2
      echo "       The service has not been stopped." >&2
      exit 1
    fi

    recorded_checksum=""
    if [[ -n "$has_ledger" ]]; then
      recorded_checksum="$(sqlite3 "$DB_PATH" \
        "SELECT checksum FROM schema_migrations WHERE filename = '${MIGRATION_NAME}';" \
        || echo 'read-failed')"
      if [[ "$recorded_checksum" == "read-failed" ]]; then
        echo "ERROR: could not read the applied-migration ledger; refusing to migrate." >&2
        echo "       The service has not been stopped." >&2
        exit 1
      fi
    fi

    if [[ -n "$recorded_checksum" ]]; then
      if [[ "$recorded_checksum" == "${MIGRATION_CHECKSUM:-}" ]]; then
        # A banner rather than a line. Skipping is a legitimate outcome, because
        # naming the same file twice is idempotent by design, but it is also the
        # outcome that looks exactly like success while changing nothing. A
        # rehearsal run against a host that already carries the migration reads
        # as proof it works unless the deploy says otherwise loudly enough to
        # survive a long log.
        echo ""
        echo "======================================================================"
        echo "  MIGRATION SKIPPED: ${MIGRATION_NAME}"
        echo "  Host $(hostname) already applied this file, with the same contents."
        echo "  Nothing was changed. If this was a rehearsal, it did NOT execute:"
        echo "  migrate a host before rebuilding it, not after."
        echo "======================================================================"
        echo ""
        echo "---FOOTBAG-MIGRATION--- SKIPPED ${MIGRATION_NAME}"
        MIGRATION_SQL=""
      else
        echo "ERROR: ${MIGRATION_NAME} was already applied to this database, but the file has" >&2
        echo "       changed since (recorded ${recorded_checksum}, now ${MIGRATION_CHECKSUM:-none})." >&2
        echo "       Refusing: the database no longer matches the file that names its state." >&2
        echo "       Write a new migration for the additional change instead." >&2
        exit 1
      fi
    fi

    # A numbered migration lands only on top of every lower-numbered one, so no
    # two hosts can reach the same schema by different orders and none can skip
    # a step. The numbers are four digits from 0001, unique and contiguous in
    # database/migrations (the convention gate holds the directory to that).
    if [[ -n "${MIGRATION_SQL:-}" && "$MIGRATION_NAME" =~ ^([0-9]{4})_ ]]; then
      _mig_number=$((10#${BASH_REMATCH[1]}))
      _mig_applied=""
      if [[ -n "$has_ledger" ]]; then
        _mig_applied="$(sqlite3 "$DB_PATH" \
          "SELECT filename FROM schema_migrations WHERE filename GLOB '[0-9][0-9][0-9][0-9]_*';" \
          || echo 'read-failed')"
        if [[ "$_mig_applied" == "read-failed" ]]; then
          echo "ERROR: could not read the applied-migration ledger; refusing to migrate." >&2
          echo "       The service has not been stopped." >&2
          exit 1
        fi
      fi
      _mig_missing=""
      for (( _k = 1; _k < _mig_number; _k++ )); do
        printf -v _mig_prefix '%04d_' "$_k"
        grep -q "^${_mig_prefix}" <<< "$_mig_applied" || _mig_missing+="${_mig_missing:+, }${_mig_prefix%_}"
      done
      if [[ -n "$_mig_missing" ]]; then
        echo "ERROR: ${MIGRATION_NAME} comes after migrations this database has not applied:" >&2
        echo "       ${_mig_missing}. Apply them first, in order. The service has not been stopped." >&2
        exit 1
      fi
      unset _mig_number _mig_applied _mig_missing _mig_prefix _k
    fi
  fi
fi

# Re-tested because the already-applied check above can clear it, in which case
# this deploy carries on as an ordinary code deploy.
if [[ -n "${MIGRATION_SQL:-}" ]]; then
  # The backup timer fires every five minutes independently of this deploy and
  # opens the same database. A run landing inside the migration either ships a
  # backup of a half-migrated database or holds the file open and makes the
  # checkpoint below report busy. Restarted by the EXIT trap on every path.
  if systemctl is-active --quiet footbag-backup.timer 2>/dev/null; then
    backup_timer_paused=1
    systemctl stop footbag-backup.timer || {
      echo "ERROR: could not stop footbag-backup.timer. Refusing to migrate while a" >&2
      echo "       backup may fire into the middle of it; nothing was migrated." >&2
      backup_timer_paused=0
      exit 1
    }
    echo "    backup timer paused for the duration"
  fi

  # Stopped first: the application holds the database open, and SQLite writes
  # from two directions is how a half-applied migration becomes a corrupt file.
  # The flag is set before the stop, so a stop that fails part-way under set -e
  # still ends through the exit trap's restart rather than leaving the site down.
  service_stopped_for_migration=1
  systemctl stop footbag

  # Every refusal from here on starts the service it stopped. A start that fails
  # after a refusal leaves the site down, so it is an error of its own carrying
  # systemd's message, never swallowed: the refusal's "nothing was migrated" is
  # true and is not the whole state of the host.
  restart_after_refusal() {
    local out
    if ! out="$(systemctl start footbag 2>&1)"; then
      crr_error "the migration was refused and footbag.service did not start again, so the site is DOWN; start it by hand: $(printf '%s\n' "${out:-systemctl start footbag exited non-zero}" | tail -n 1)"
    fi
    service_stopped_for_migration=0
  }

  # pin_pre_migration_snapshot <stamp>: copies the backup the service just took
  # (the newest routine/ key named at or after <stamp>) to pre-migration/, under
  # the migration's name, reads the copy back, and prints its s3:// address. On
  # failure prints why and returns 1. Keys sort by the time in their name, which
  # the backup takes from its own start, and it files itself under that start's
  # day: a stop in the last moments of a UTC day leaves its backup in the next
  # day's folder, so the stop's day and the next are both listed.
  pin_pre_migration_snapshot() {
    local from="$1" bucket region profile day next_day d day_listing listing="" err newest stamp dest out size
    bucket="$(read_env BACKUP_S3_BUCKET)"
    region="$(read_env AWS_REGION)"
    profile="$(read_env AWS_PROFILE)"
    [[ -n "$bucket" ]] || { echo "this host's env names no BACKUP_S3_BUCKET"; return 1; }
    next_day="$(date -u -d "${from:0:8} +1 day" +%Y/%m/%d 2>&1)" \
      || { echo "could not work out the day after the service stop at ${from}: ${next_day##*$'\n'}"; return 1; }
    err="$(mktemp)"
    for d in "${from:0:4}/${from:4:2}/${from:6:2}" "$next_day"; do
      if ! day_listing="$(AWS_PROFILE="$profile" aws s3api list-objects-v2 --region "$region" --bucket "$bucket" \
            --prefix "routine/${d}/" --query 'Contents[].Key' --output text 2>"$err")"; then
        echo "could not list routine/${d}/: $(tail -n 1 "$err")"; rm -f "$err"; return 1
      fi
      listing+="${day_listing}"$'\n'
    done
    rm -f "$err"
    newest="$(tr '\t' '\n' <<<"$listing" | grep -oE 'footbag-[0-9]{8}T[0-9]{6}Z\.db\.gz$' | sort | tail -n 1)" || newest=""
    stamp="${newest#footbag-}"; stamp="${stamp%.db.gz}"
    [[ -n "$stamp" && ! "$stamp" < "$from" ]] \
      || { echo "no backup in routine/${from:0:4}/${from:4:2}/${from:6:2}/ or routine/${next_day}/ is newer than the service stop at ${from} (newest: ${newest:-none})"; return 1; }
    # The folder is the backup's own day, read from its name.
    day="${stamp:0:4}/${stamp:4:2}/${stamp:6:2}"
    local name="${MIGRATION_NAME%.sql}" source_size
    dest="pre-migration/${name:-unnamed}/${newest}"
    # The source's size, read before the copy, is what the copy must match: a
    # non-empty copy of the wrong length is not the snapshot it claims to be.
    source_size="$(AWS_PROFILE="$profile" aws s3api head-object --region "$region" --bucket "$bucket" \
          --key "routine/${day}/${newest}" --query ContentLength --output text 2>&1)" \
      || { echo "could not read the size of routine/${day}/${newest}: ${source_size##*$'\n'}"; return 1; }
    [[ "$source_size" =~ ^[1-9][0-9]*$ ]] \
      || { echo "routine/${day}/${newest} reads as ${source_size} bytes"; return 1; }
    out="$(AWS_PROFILE="$profile" aws s3api copy-object --region "$region" --bucket "$bucket" \
          --copy-source "${bucket}/routine/${day}/${newest}" --key "$dest" 2>&1 >/dev/null)" \
      || { echo "copy to ${dest} refused: ${out##*$'\n'}"; return 1; }
    size="$(AWS_PROFILE="$profile" aws s3api head-object --region "$region" --bucket "$bucket" \
          --key "$dest" --query ContentLength --output text 2>&1)" \
      || { echo "could not read back ${dest}: ${size##*$'\n'}"; return 1; }
    [[ "$size" == "$source_size" ]] \
      || { echo "${dest} reads back as ${size} bytes, not the ${source_size} of the snapshot it copies"; return 1; }
    echo "s3://${bucket}/${dest}"
  }

  # Folded into the main file before the copy is taken. The stop above normally
  # checkpoints as each container takes SIGTERM, but the stop ends in SIGKILL
  # after its timeout, so a container killed there never checkpoints, and the
  # unit's final backup copies the log rather than folding it into the main
  # file. A WAL that outlives the stop holds committed transactions the raw
  # copy below would not carry, and the restore below deletes the WAL
  # on its way to putting the copy back, so those transactions would be lost by
  # the very step meant to preserve them. The copy has to stand on its own.
  # Read the checkpoint's own result, not just sqlite3's exit status.
  # wal_checkpoint returns "busy|log|checkpointed" and sets busy=1 when it could
  # NOT complete -- while still exiting 0. Discarding that row reported success
  # for exactly the failure this guard exists to catch.
  # tail -1 because `PRAGMA busy_timeout` returns a row of its own, so the output
  # is two lines and the checkpoint result is the second.
  checkpoint_row="$(sqlite3 "$DB_PATH" 'PRAGMA busy_timeout=5000; PRAGMA wal_checkpoint(TRUNCATE);' 2>/dev/null | tail -1)" || checkpoint_row=""
  if [[ -z "$checkpoint_row" || "${checkpoint_row%%|*}" != "0" ]]; then
    echo "ERROR: could not checkpoint the write-ahead log before copying the database" >&2
    echo "       (wal_checkpoint returned '${checkpoint_row:-no result}'; a leading 1" >&2
    echo "       means it was busy and did not complete)." >&2
    echo "       Refusing to migrate: a copy taken now could not be restored intact." >&2
    echo "       Nothing was migrated; restarting the service." >&2
    restart_after_refusal
    exit 1
  fi

  # The database is checked before the migration as well as after. The
  # pre-migration copy is only a way back if what it copies is sound: a
  # migration applied on top of a damaged file leaves a copy that restores the
  # damage. Read-only, so the check itself cannot change the file it judges.
  pre_integrity="$(sqlite3 -readonly "$DB_PATH" 'PRAGMA integrity_check;' 2>&1)" || pre_integrity="check-failed: ${pre_integrity}"
  if [[ "$pre_integrity" != "ok" ]]; then
    echo "ERROR: the database failed its integrity check before the migration" >&2
    echo "       ($(printf '%s\n' "$pre_integrity" | head -n 3 | tr '\n' ' '))." >&2
    echo "       Refusing to migrate, and taking no copy of a damaged file. Recover it with" >&2
    echo "       scripts/restore-db.sh from a sound snapshot first. Nothing was migrated;" >&2
    echo "       restarting the service." >&2
    restart_after_refusal
    exit 1
  fi

  # Free space for a second copy, checked before the migration touches anything.
  # A cp that runs out of disk leaves a truncated backup, and this copy is the
  # only way back from a bad migration.
  # Guarded like every other risky read here, and for a sharper reason than
  # most: the service is already stopped at this point. An unguarded assignment
  # takes the command's status under set -e and aborts the script where it
  # stands -- before this block, and so before the restart below ever runs --
  # leaving the host down with none of the "nothing was migrated" messages every
  # other refusal here prints.
  db_kb="$(du -k "$DB_PATH" | cut -f1)" || db_kb=""
  avail_kb="$(df -Pk "$(dirname "$DB_PATH")" | tail -1 | tr -s ' ' | cut -d' ' -f4)" || avail_kb=""
  if [[ ! "$db_kb" =~ ^[0-9]+$ || ! "$avail_kb" =~ ^[0-9]+$ ]]; then
    echo "ERROR: could not measure the database or the free space beside it." >&2
    echo "       Refusing the migration rather than copying blind: this copy is the" >&2
    echo "       only way back from a bad migration." >&2
    echo "       Nothing was migrated; restarting the service." >&2
    restart_after_refusal
    exit 1
  fi
  if (( avail_kb < db_kb * 2 )); then
    echo "ERROR: not enough free space for the pre-migration copy." >&2
    echo "       database ${db_kb} KB, free ${avail_kb} KB, need at least $(( db_kb * 2 )) KB." >&2
    echo "       Nothing was migrated; restarting the service." >&2
    restart_after_refusal
    exit 1
  fi

  migration_backup="${DB_PATH}.pre-migration.$(date -u +%Y%m%dT%H%M%SZ)"
  # Guarded, like every other risky step here. An unguarded failure would leave
  # the migration below running with no copy to restore from.
  if ! cp -a "$DB_PATH" "$migration_backup"; then
    echo "ERROR: could not take the pre-migration copy; nothing was migrated." >&2
    echo "       Restarting the service." >&2
    restart_after_refusal
    exit 1
  fi
  echo "    pre-migration copy at ${migration_backup}"

  # An independent snapshot off this host as well. The copy above shares this
  # host's disk, so a disk or host lost during the migration would take both the
  # database and its only way back. The host's own backup service takes it: the
  # same producer the five-minute timer runs, uploading to the snapshots bucket,
  # and it exits non-zero unless the upload landed. With the service stopped and
  # the log checkpointed, the snapshot is exactly the pre-migration database.
  # Production refuses without it; a staging host without the service warns.
  if systemctl cat footbag-backup.service >/dev/null 2>&1; then
    pin_from="$(date -u +%Y%m%dT%H%M%SZ)"
    if ! systemctl start footbag-backup.service; then
      echo "ERROR: the off-host snapshot before the migration failed (footbag-backup.service)." >&2
      echo "       Refusing to migrate without it; nothing was migrated. Restarting the service." >&2
      echo "       On your workstation, bash scripts/host-diagnostics.sh --target ${FOOTBAG_ENV:-<env>} journal footbag-backup.service 20 says why." >&2
      restart_after_refusal
      exit 1
    fi
    echo "    off-host snapshot taken (footbag-backup.service)"
    # The snapshot lands in routine/, which keeps two days, and a migration's
    # damage can show later than that. So it is copied server-side to
    # pre-migration/, kept thirty days, and the copy is read back; a migration
    # with no pinned way back is refused.
    if ! pinned_key="$(pin_pre_migration_snapshot "$pin_from")"; then
      echo "ERROR: could not pin the pre-migration snapshot under pre-migration/ (${pinned_key##*$'\n'})." >&2
      echo "       Refusing to migrate without it; nothing was migrated. Restarting the service." >&2
      restart_after_refusal
      exit 1
    fi
    echo "    pre-migration snapshot pinned: ${pinned_key}"
    echo "---FOOTBAG-MIGRATION--- PINNED ${pinned_key}"
  elif [[ "$(read_env FOOTBAG_ENV)" == "production" ]]; then
    echo "ERROR: this production host has no footbag-backup.service, so no off-host snapshot" >&2
    echo "       can be taken before the migration. Install it (scripts/install-backup-timer.sh)" >&2
    echo "       and re-run. Nothing was migrated; restarting the service." >&2
    restart_after_refusal
    exit 1
  else
    echo "WARNING: no footbag-backup.service on this host, so the on-host copy above is the" >&2
    echo "         only way back from this migration." >&2
  fi

  # Restores the database only. The release and its images were promoted earlier
  # in this script, before the migration ran, and nothing here reverts them, so
  # the host comes back up running the NEW code against the OLD schema. That is
  # said out loud rather than left for the operator to work out from a healthy
  # looking stack: additive migrations under the expand-and-contract rule leave
  # that state serviceable, and anything else needs a deliberate recovery.
  restore_and_fail() {
    echo "ERROR: $1" >&2
    echo "       Restoring the pre-migration database and restarting." >&2
    # Signals stay held through the restore, which ends the run on every path,
    # so the run is not cut off between removing the live log and the rename.
    if [[ -n "${deferred_signal_status:-}" ]]; then
      echo "       (A hang-up, interrupt or terminate arrived during the migration; it was" >&2
      echo "       held so this restore could finish.)" >&2
    fi
    # Copied beside the live file first and renamed over it, so the live file
    # is never removed before its replacement is whole: a copy that fails
    # leaves the database where it was. The sidecars go just before the rename,
    # because a WAL left beside a different database is how a restore turns
    # into corruption.
    local restoring="${DB_PATH}.restoring.$$"
    if ! cp -a "$migration_backup" "$restoring"; then
      rm -f "$restoring"
      echo "ERROR: restoring the pre-migration database ALSO failed. It is intact at" >&2
      echo "       ${migration_backup} and must be restored by hand. NOT starting the" >&2
      echo "       service: the database in place is the one the failed migration left." >&2
      service_stopped_for_migration=0
      exit 1
    fi
    rm -f "${DB_PATH}-wal" "${DB_PATH}-shm"
    if ! mv -f "$restoring" "$DB_PATH"; then
      echo "ERROR: restoring the pre-migration database ALSO failed at the rename. It is" >&2
      echo "       intact at ${migration_backup} and at ${restoring}, and must be" >&2
      echo "       restored by hand. NOT starting the service." >&2
      service_stopped_for_migration=0
      exit 1
    fi
    # Read before the service can write to the file. A checksum that cannot be
    # read proves nothing and never holds back the restart.
    local kept_sum restored_sum
    kept_sum="$(sha256sum < "$migration_backup" | cut -d' ' -f1)" || kept_sum=unread
    restored_sum="$(sha256sum < "$DB_PATH" | cut -d' ' -f1)" || restored_sum=unread
    echo "---FOOTBAG-MIGRATION--- RESTORED ${kept_sum} ${restored_sum}"
    restart_after_refusal
    echo "" >&2
    echo "       STATE OF THIS HOST: the database is back as it was, but the code" >&2
    echo "       and images are the NEW release, promoted before the migration ran." >&2
    echo "       This host is now running new code against the pre-migration schema." >&2
    echo "       Recover by redeploying the previous commit with scripts/deploy-code.sh," >&2
    echo "       or by fixing the migration and running the migrating deploy again." >&2
    exit 1
  }

  # One transaction, so a statement that fails part-way leaves nothing applied
  # and the file is exactly as it was. The restore below is for the cases a
  # transaction cannot cover, which is why both exist.
  #
  # The ledger row is written inside that same transaction, so the record and
  # the change it describes cannot disagree: a migration that rolls back leaves
  # no claim to have run, and one that commits is never re-applied by a later
  # deploy that names the same file.
  #
  # The ledger table is created here rather than by a migration, because a
  # database predating it cannot use a migration to record migrations. Inside
  # the transaction, so the pre-migration copy already covers it and a failure
  # leaves no half-made table behind.
  migration_ledger_sql=""
  if [[ -n "${MIGRATION_NAME:-}" ]]; then
    migration_ledger_sql="CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        checksum   TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        applied_by TEXT
      );
      INSERT INTO schema_migrations (filename, checksum, applied_at, applied_by)
      VALUES ('${MIGRATION_NAME}', '${MIGRATION_CHECKSUM:-}', strftime('%Y-%m-%dT%H:%M:%fZ','now'), $( [[ -n "${DEPLOY_ACTOR:-}" ]] && printf "'%s'" "$DEPLOY_ACTOR" || printf 'NULL' ));"
  fi

  # From the moment the migration can commit until both checks below have
  # judged it, a hang-up, interrupt or terminate is held rather than acted on.
  # Acting on it there would end the run with the service stopped, and the exit
  # trap would start the site on a database no check has passed. Held, the run
  # finishes the checks: a migration that passes them brings the site back and
  # then ends with the signal's status, and one that fails takes the restore
  # below exactly as it would have without the signal. The first signal's status
  # is the one kept.
  #
  # A dropped session with no terminal usually arrives as a broken pipe rather
  # than a hang-up: the next write fails, and an uncaught broken pipe ends the
  # shell at that write, wherever the run was; the exit trap still runs, but the
  # checks and the restore do not. So in the
  # window a broken pipe is caught and passed over, and errexit is off, because
  # a failed echo would otherwise end the run part-way through the restore with
  # the service stopped; every command in the window is checked explicitly, so
  # errexit decides nothing else there. After the window a broken pipe ends the
  # run as a hang-up does, through the exit trap, which starts the service on
  # the database the checks have passed.
  deferred_signal_status=""
  hold_signals() {
    trap '[[ -n "$deferred_signal_status" ]] || deferred_signal_status=129' HUP
    trap '[[ -n "$deferred_signal_status" ]] || deferred_signal_status=130' INT
    trap '[[ -n "$deferred_signal_status" ]] || deferred_signal_status=143' TERM
    trap ':' PIPE
    set +e
  }
  # The handling the run starts with, at the top of this half, and a broken
  # pipe taken as the hang-up it stands for.
  release_signals() {
    set -e
    trap "trap '' HUP INT TERM PIPE; exit 129" HUP
    trap "trap '' HUP INT TERM PIPE; exit 130" INT
    trap "trap '' HUP INT TERM PIPE; exit 143" TERM
    trap "trap '' HUP INT TERM PIPE; exit 129" PIPE
  }
  hold_signals

  # `.bail on` makes this an actual transaction. Without it the sqlite3 CLI keeps
  # reading after a failed statement and reaches the COMMIT, so a migration that
  # errors part-way through COMMITS what came before it -- the exact opposite of
  # what the surrounding code promises, and the CLI still exits non-zero, so the
  # restore path ran and masked it. A test that only asserts the restore happened
  # passes either way, which is why this survived.
  #
  # `-safe` refuses everything that reaches past this one database: attaching
  # another file, loading an extension, and the shell commands that run
  # programs or write files. It needs SQLite 3.37 or later, which the host's
  # pinned build is.
  #
  # Foreign keys are off while it runs, said outright rather than left to the
  # build's default, and before BEGIN because the setting does nothing inside a
  # transaction: enforced, a migration that rebuilds a referenced table would
  # fail or cascade its delete. The whole database is checked below instead.
  if ! printf '.bail on\nPRAGMA foreign_keys=OFF;\nBEGIN;\n%s\n%s\nCOMMIT;\n' "$MIGRATION_SQL" "$migration_ledger_sql" | sqlite3 -safe "$DB_PATH"; then
    restore_and_fail "the migration SQL failed"
  fi

  integrity="$(sqlite3 "$DB_PATH" 'PRAGMA integrity_check;' || echo 'check-failed')"
  if [[ "$integrity" != "ok" ]]; then
    restore_and_fail "the database failed its integrity check after the migration (${integrity})"
  fi

  # A foreign key the migration broke is not corruption, so the check above
  # passes and the damage surfaces later as a read returning nothing. Checked
  # here, while the previous copy is still one command away.
  #
  # A failed query is not a clean result. `|| true` inside the substitution made
  # the two indistinguishable: both produce an empty string, the restore is
  # skipped, and the banner below reports both checks clean having run neither.
  # Same shape as the integrity check above, which gets this right.
  # `awk 'NR<=5'` rather than `head -5`: head closes its stdin after five lines,
  # sqlite3 takes SIGPIPE, and under pipefail that healthy run would report itself
  # as a failed check and trigger a restore nobody needed.
  fk_violations="$(sqlite3 "$DB_PATH" 'PRAGMA foreign_key_check;' 2>/dev/null \
    | awk 'NR<=5' || echo 'check-failed')"
  if [[ "$fk_violations" == "check-failed" ]]; then
    restore_and_fail "the post-migration foreign-key check could not be run"
  fi
  if [[ -n "$fk_violations" ]]; then
    restore_and_fail "the migration left foreign-key violations: ${fk_violations}"
  fi

  # Both checks passed, so a signal held since the commit is acted on now: the
  # run ends with its status, and the exit trap starts the service on the
  # migrated database those checks have just passed. Reported while a broken
  # pipe is still ignored, so a report nobody can read does not change the exit.
  if [[ -n "$deferred_signal_status" ]]; then
    echo "---FOOTBAG-MIGRATION--- APPLIED ${MIGRATION_NAME:-(unnamed)}"
    crr_error "the run was interrupted while ${MIGRATION_NAME:-the migration} was being applied; the signal was held until the migration passed its integrity and foreign-key checks, and it did, so the service is started on the migrated database. The rest of the deploy (the restart's health checks and what follows) did not run: re-run the deploy to finish it."
    release_signals
    exit "$deferred_signal_status"
  fi
  release_signals

  echo ""
  echo "======================================================================"
  echo "  MIGRATION APPLIED: ${MIGRATION_NAME:-(unnamed)}"
  echo "  Host $(hostname). Integrity check and foreign-key check both clean."
  echo "  Pre-migration copy retained at ${migration_backup}"
  echo "======================================================================"
  echo ""
  echo "---FOOTBAG-MIGRATION--- APPLIED ${MIGRATION_NAME:-(unnamed)}"

  # Whether this counts as a rehearsal: a numbered migration applied on staging
  # to a copy of production. The copy's date is read here; the record itself
  # waits until the site is back up and answering, below.
  if [[ "$(read_env FOOTBAG_ENV)" == "staging" && "${MIGRATION_NAME:-}" =~ ^[0-9]{4}_ ]]; then
    copied_at="$(sqlite3 -readonly "$DB_PATH" \
      "SELECT MAX(json_extract(value_json, '\$.copied_at')) FROM system_config WHERE config_key = 'production_copy';" 2>&1)" \
      || copied_at="unread: ${copied_at##*$'\n'}"
    if [[ ! "$copied_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]]; then
      crr_warn "${MIGRATION_NAME} was applied to a staging database that is not a copy of production (${copied_at:-no copy marker}), so it counts as no rehearsal: production will refuse it until it is applied to a fresh copy (scripts/copy-production-db.sh --to-staging, then restore-db.sh --target staging --production-copy)."
    else
      rehearsal_copied_at="$copied_at"
    fi
  fi
fi

echo "== Restarting service (compose up via systemctl, --no-build)..."
cd "$LIVE_DIR"
# The stack as compose sees it, for the restart's own failure below and the
# readiness wait after it.
STACK_COMPOSE=(docker compose --env-file /srv/footbag/env
  -f docker/docker-compose.yml -f docker/docker-compose.prod.yml)
# A migration staging could not come back from is no rehearsal. Running it again
# on this database applies nothing, so the way on is a fresh copy.
report_rehearsal_unrecorded() {
  [[ -n "${rehearsal_copied_at:-}" ]] || return 0
  crr_error "the rehearsal of ${MIGRATION_NAME} is not recorded, because staging did not come back up after it. A record from an earlier rehearsal of the same file still stands, so do not take production accepting it as proof. Fix the cause, then rehearse it again on a fresh production copy (scripts/copy-production-db.sh --to-staging, then restore-db.sh --target staging --production-copy)."
}
# A restart systemd reports failed can still leave the containers compose had
# already started, each restarting without limit, so it ends the deploy through
# the same stop a failed readiness wait takes, never through errexit. The stop
# is deliberate, so the exit trap must not start the service again afterwards.
if ! systemctl restart footbag; then
  service_stopped_for_migration=0
  echo "    ERROR: the service restart failed." >&2
  systemctl status footbag --no-pager -l >&2 || true
  stack_stop_failed
  crr_error "the service restart failed; the stack is stopped, and the service's status above says why"
  report_rehearsal_unrecorded
  exit 1
fi
service_stopped_for_migration=0
# Backups resume as soon as the service holds the migrated database again, not
# at the end of the health checks and persona steps that follow. The exit trap
# stays the fallback for a run that stops before this line.
if [[ "$backup_timer_paused" == "1" ]]; then
  if systemctl start footbag-backup.timer; then
    backup_timer_paused=0
  else
    crr_error "could not restart footbag-backup.timer after the migration. Backups are STOPPED; start it by hand."
  fi
fi

# Every `compose exec` below reads from /dev/null, and that redirect is
# load-bearing rather than tidiness. This whole script arrives on the remote
# shell's stdin, and `docker compose exec -T` forwards its own stdin into the
# container: without the redirect the first probe swallows the remainder of the
# script, bash reaches end of input, and the deploy exits 0 having silently
# skipped everything below this point.
#
# `docker compose up --detach` exits 0 the moment containers are spawned, and
# nginx is gated on web's healthcheck, so a deploy judged on the start alone
# reports success while the site still answers 502 or 503. The wait is the
# shared one, sent ahead of this half (scripts/lib/stack-readiness-remote.sh):
# the unit active, every container running and healthy (worker and image as
# well as web, since a deploy that leaves either crash-looping would otherwise
# report success), and the app answering its readiness route.
if ! stack_wait_ready; then
  echo "    ERROR: the stack did not become ready: ${STACK_READY_REASON}." >&2
  echo "           Containers as compose reports them:" >&2
  docker compose --env-file /srv/footbag/env \
    -f docker/docker-compose.yml -f docker/docker-compose.prod.yml \
    ps --all >&2 </dev/null || true
  systemctl status footbag --no-pager -l >&2 || true
  # Names each container that failed, so the report says which one to look at,
  # then stops the stack: a container that cannot come up would otherwise be
  # restarted by Docker without limit (every service carries restart:
  # unless-stopped), holding a small host's CPU and memory while the site is
  # down anyway. Stop, not down, keeps each container and its log for the
  # operator to read; the site rests on the maintenance page, and the container
  # monitor keeps reporting the stack unhealthy until it is fixed. The shared
  # readiness library's stop, the one every half that starts the stack uses.
  stack_stop_failed
  report_rehearsal_unrecorded
  exit 1
fi

# The rehearsal record, published with the migration's checksum and the copy's
# date where the production host's migration preflight reads it: production
# refuses a migration with no rehearsal of the same bytes on its own data.
# Written only now, so a migration that leaves staging unable to serve never
# counts as rehearsed.
if [[ -n "${rehearsal_copied_at:-}" ]]; then
  rehearsal_out="$(AWS_PROFILE="$(read_env AWS_PROFILE)" aws ssm put-parameter --region "$(read_env AWS_REGION)" \
      --name "/footbag/staging/app/rehearsals/${MIGRATION_NAME%.sql}" --type String --overwrite \
      --value "${MIGRATION_CHECKSUM:-} ${rehearsal_copied_at} $(date -u +%Y-%m-%dT%H:%M:%SZ)" 2>&1 >/dev/null)" \
    && echo "    rehearsal recorded for production: ${MIGRATION_NAME} on the production copy of ${rehearsal_copied_at}" \
    || crr_warn "could not record the rehearsal of ${MIGRATION_NAME} (${rehearsal_out##*$'\n'}); production will refuse it until this staging migration is recorded. Re-apply it to a fresh production copy."
fi

# The CloudWatch agent is re-applied from this release whenever its pinned
# package or its configuration differs from what this host last had applied, so
# a pin bump or a configuration change reaches every host with its next deploy
# and never needs a separate run. The fingerprint covers the installer half,
# which carries the configuration, and the three agent pins. The installer runs
# in its keep-credentials mode: it installs the pinned package and the
# configuration and restarts the agent, minting nothing, so the host keeps the
# key bootstrap gave it. A host whose agent holds no key yet is left to
# bootstrap's agent step, which installs it with one.
_cwagent_half="$LIVE_DIR/scripts/internal/install-cwagent-remote.sh"
_cwagent_stamp="${CWAGENT_STAMP_FILE:-/etc/amazon-cloudwatch-agent.aws/applied-release.sha256}"
_cwagent_creds="${CWAGENT_CREDS_FILE:-/etc/amazon-cloudwatch-agent.aws/credentials}"
[[ -n "${CWAGENT_STAMP_FILE:-}${CWAGENT_CREDS_FILE:-}" ]] \
  && echo "SYNTHETIC: CWAGENT_STAMP_FILE or CWAGENT_CREDS_FILE set -- the agent check proves nothing about the estate." >&2
_cwagent_profile="footbag-${FOOTBAG_ENV_VAL}-cwagent"
_cwagent_ns="CWAgent/${FOOTBAG_ENV_VAL}"
_cwagent_want="$( { cat "$_cwagent_half"; grep -E '^CWAGENT_(VERSION|URL|SHA256)=' "$LIVE_DIR/ops/tool-versions.env"; } | sha256sum | cut -d' ' -f1)"
if ! grep -qE "^[[:space:]]*\[${_cwagent_profile}\][[:space:]]*$" "$_cwagent_creds" 2>/dev/null; then
  crr_warn "the CloudWatch agent holds no key on this host yet, so this deploy did not re-apply it; bootstrap-host.sh's agent step installs it"
elif [[ "$(cat "$_cwagent_stamp" 2>/dev/null || true)" != "$_cwagent_want" ]]; then
  echo "== Re-applying the CloudWatch agent from this release (its pin or configuration changed)..."
  if ( set -a
       # shellcheck source=/dev/null
       source "$LIVE_DIR/ops/tool-versions.env"
       set +a
       export CWAGENT_KEEP_CREDENTIALS=1 INSTANCE_NAME="footbag-${FOOTBAG_ENV_VAL}-web" \
         CWAGENT_PROFILE="$_cwagent_profile" CWAGENT_NAMESPACE="$_cwagent_ns"
       cat "$LIVE_DIR/scripts/lib/closing-report-remote.sh" "$_cwagent_half" | bash ); then
    printf '%s\n' "$_cwagent_want" > "$_cwagent_stamp"
  else
    crr_error "re-applying the CloudWatch agent failed (its own errors are listed in this report); the host keeps the agent it had, and the next deploy tries again"
  fi
fi

# One burst reading now, so a monitor that cannot run is named by the deploy
# that shipped it rather than by an alarm with no data. A warning, not an error:
# the reading rests on the instance-name parameter and the read grant the
# environment's Terraform apply creates, not on anything this deploy installs,
# so a failed first reading is the apply still to run, never a broken release.
systemctl start footbag-burst-monitor.service \
  || crr_warn "the burst monitor's first reading failed, so no burst capacity is published until it succeeds; its journal says why: bash scripts/host-diagnostics.sh --target ${FOOTBAG_ENV} systemd (the environment's Terraform apply creates the instance-name parameter and the read grant it needs)"

# One container reading now, against the stack this deploy just brought up, so a
# monitor that cannot run fails the deploy that shipped it rather than going
# quiet until its heartbeat alarm fires. Its readings travel by UDP, which
# cannot report an absent listener, so the agent's StatsD input is checked here
# too: on the loopback address, and nowhere a container could also reach.
if systemctl is-enabled --quiet footbag-container-monitor.timer; then
  _monitor_start_rc=0
  systemctl start footbag-container-monitor.service || _monitor_start_rc=$?
  _monitor_result="$(systemctl show -p Result --value footbag-container-monitor.service)"
  if (( _monitor_start_rc != 0 )) || [[ "$_monitor_result" != "success" ]]; then
    crr_error "the container monitor's first reading ended '${_monitor_result}' (start exited ${_monitor_start_rc}), not success; on your workstation, bash scripts/host-diagnostics.sh --target ${FOOTBAG_ENV:-<env>} journal footbag-container-monitor.service 20 says why"
  fi
  # The agent re-apply above restarts the agent, and its StatsD input binds only
  # once the agent is up, so one read straight after the restart finds nothing
  # on a healthy host. The read is polled, bounded, and the bound counts reads
  # rather than the clock. FOOTBAG_STATSD_POLL_LIMIT_S and
  # FOOTBAG_STATSD_POLL_INTERVAL_S are test seams only.
  _statsd_limit="${FOOTBAG_STATSD_POLL_LIMIT_S:-30}"
  _statsd_interval="${FOOTBAG_STATSD_POLL_INTERVAL_S:-1}"
  [[ -n "${FOOTBAG_STATSD_POLL_LIMIT_S:-}${FOOTBAG_STATSD_POLL_INTERVAL_S:-}" ]] \
    && echo "SYNTHETIC: FOOTBAG_STATSD_POLL_LIMIT_S or FOOTBAG_STATSD_POLL_INTERVAL_S set -- the StatsD listener check is not the shipped bound." >&2
  [[ "$_statsd_limit" =~ ^[0-9]+$ ]] || _statsd_limit=30
  [[ "$_statsd_interval" =~ ^[1-9][0-9]*$ ]] || _statsd_interval=1
  _statsd_reads=$(( _statsd_limit / _statsd_interval + 1 ))
  _statsd=""
  while (( _statsd_reads > 0 )); do
    _statsd="$(ss -Hulpn 'sport = :8125' 2>&1)" || _statsd=""
    [[ -n "$_statsd" ]] && break
    _statsd_reads=$(( _statsd_reads - 1 ))
    if (( _statsd_reads > 0 )); then sleep "$_statsd_interval"; fi
  done
  if [[ -z "$_statsd" ]]; then
    crr_error "nothing listens on UDP 8125 after ${_statsd_limit}s, so the container readings are dropped and the container alarms watch nothing: the CloudWatch agent's StatsD input is off on this host. Run scripts/diagnose-cwagent.sh --target ${FOOTBAG_ENV_VAL} to see why, then scripts/install-cwagent-${FOOTBAG_ENV_VAL}.sh --upgrade to re-apply it"
  elif grep -qvE '127\.0\.0\.1:8125' <<<"$_statsd"; then
    crr_error "the CloudWatch agent's StatsD input listens beyond the loopback address: ${_statsd//$'\n'/; }"
  fi
fi

# The containers resolve AWS credentials from the mounted profile. When they cannot
# read it the SDK falls through to instance metadata and runs as the host provider's
# own instance role, in an account that is not ours. That failure boots cleanly, so
# the readiness poll above cannot see it, and it surfaces much later as a permission
# denial naming an unfamiliar account id. Ask the container who it actually is.
_expected_role="footbag-${FOOTBAG_ENV_VAL}-app-runtime"
_identity=$(docker compose --env-file /srv/footbag/env \
      -f docker/docker-compose.yml -f docker/docker-compose.prod.yml \
      exec -T web node -e '
        const { STSClient, GetCallerIdentityCommand } = require("@aws-sdk/client-sts");
        new STSClient({}).send(new GetCallerIdentityCommand({}))
          .then(r => process.stdout.write(r.Arn || ""))
          .catch(e => { process.stderr.write(String(e && e.message)); process.exit(1); });
      ' </dev/null 2>/dev/null) || _identity=""
if [[ "$_identity" != *"assumed-role/${_expected_role}/"* ]]; then
  echo "    ERROR: the web container does not resolve the expected AWS identity." >&2
  echo "           Expected an assumed-role session for ${_expected_role}." >&2
  echo "           Resolved: ${_identity:-<none: the SDK resolved no identity at all>}" >&2
  echo "           The usual cause is the credential files being unreadable inside the" >&2
  echo "           container, after which the SDK falls through to instance metadata and" >&2
  echo "           runs as the host provider's own role in a different account." >&2
  exit 1
fi
echo "    Container AWS identity verified: ${_expected_role}."

# Delete the database copies a migrating deploy or an in-place restore set
# aside, once they are more than seven days old (thirty for the newest of each
# kind). Only here, after the release
# reports ready and runs as the right identity: a deploy that has not come up is
# one whose operator may still need every copy on the host. The function arrives
# ahead of this body on the same stream (scripts/internal/prune-db-copies.sh).
# The directory is the one the compose files mount, read from the env file as
# the migration reads it, since an ordinary code deploy never resolves it
# otherwise. A prune that fails costs disk, not data, so it warns and never
# fails a deploy that has already succeeded.
_prune_db_dir="$(read_env FOOTBAG_DB_DIR)"
[[ -n "$_prune_db_dir" ]] || _prune_db_dir="/srv/footbag/db"
if declare -F prune_db_copies >/dev/null; then
  echo "== Pruning old database copies..."
  prune_db_copies "$_prune_db_dir" \
    || crr_warn "pruning old database copies did not complete; some may remain in ${_prune_db_dir}. The deploy itself succeeded."
else
  crr_warn "the copy-pruning helper did not arrive with this body; old database copies in ${_prune_db_dir} were left alone."
fi
unset _prune_db_dir

systemctl status footbag --no-pager -l

# Post-deploy persona-catalog seed, for staging. Mirrors the same block in
# deploy-rebuild-remote.sh. Runs only when the workstation passed
# SEED_TEST_PERSONAS=yes (set by --seed-test-personas). Signal only: the
# persona catalog is code (dist/testkit/canonicalPersonas.js), so there
# is no JSON payload and no stdin pipe. The seed runner is idempotent (skips
# existing slugs). Runs inside the web container via
# `node dist/testkit/personaSeedRunner.js`. FOOTBAG_ENV is NOT overridden
# here: the container reads it from /srv/footbag/env per host; the testkit
# import guard throws when FOOTBAG_ENV='production'. The deploy_to_aws.sh wrapper
# also allowlists --seed-test-personas to --target staging only.
if [[ "${SEED_TEST_PERSONAS:-no}" == "yes" ]]; then
  # The workstation allows this on staging only; the host refuses it too, from
  # its own recorded environment, so no sender bug can seed another host.
  if [[ "$FOOTBAG_ENV_VAL" != "staging" ]]; then
    crr_error "refusing the persona-catalog seed on a host recording FOOTBAG_ENV=${FOOTBAG_ENV_VAL:-<unset>}: personas are seeded on staging only"
    exit 1
  fi
  echo "== Running persona-catalog seed..."
  if ! docker compose \
      --env-file "$ENV_PATH" \
      -f "$LIVE_DIR/docker/docker-compose.yml" \
      -f "$LIVE_DIR/docker/docker-compose.prod.yml" \
      exec -T \
      web node dist/testkit/personaSeedRunner.js </dev/null; then
    echo "    ERROR: persona-catalog seed step exited non-zero; aborting the deploy." >&2
    exit 1
  fi
fi

# Post-deploy persona rebuild, for staging. Runs only when the workstation
# passed REFRESH_TEST_PERSONAS=yes (set by --refresh-test-personas, which the
# deploy_to_aws.sh wrapper allowlists to --target staging only).
# The seed step above can only ADD personas: it skips every slug already
# present, so a persona whose spec changed in the code just deployed keeps the
# rows it was first seeded with. This step deletes the persona-owned rows and
# rebuilds them from the deployed catalog, which is the only way an existing
# database converges on the code. Signal only: the catalog is code
# (dist/testkit/canonicalPersonas.js), so there is no payload and no stdin pipe.
# Same container entry point and the same FOOTBAG_ENV handling as the seed: the
# container reads it from /srv/footbag/env per host, and the testkit import
# guard throws when FOOTBAG_ENV='production'.
if [[ "${REFRESH_TEST_PERSONAS:-no}" == "yes" ]]; then
  # As for the seed: the host refuses from its own recorded environment.
  if [[ "$FOOTBAG_ENV_VAL" != "staging" ]]; then
    crr_error "refusing the persona rebuild on a host recording FOOTBAG_ENV=${FOOTBAG_ENV_VAL:-<unset>}: it deletes persona-owned rows and runs on staging only"
    exit 1
  fi
  echo "== Rebuilding every persona from its deployed spec (persona-owned rows are deleted)..."
  if ! docker compose \
      --env-file "$ENV_PATH" \
      -f "$LIVE_DIR/docker/docker-compose.yml" \
      -f "$LIVE_DIR/docker/docker-compose.prod.yml" \
      exec -T \
      web node dist/testkit/personaRefreshCli.js --apply </dev/null; then
    echo "    ERROR: persona rebuild step exited non-zero; aborting the deploy." >&2
    exit 1
  fi
fi

# Record what this deploy actually shipped. The rsync carries the operator's
# working tree, so the commit on its own can understate it and the dirty paths
# are recorded alongside it. Written last, so the file describes a deploy that
# completed rather than one that started. Not a secret: mode 0644, so reading
# the host to answer "what is running" does not need root.
if [[ -n "${DEPLOY_PROVENANCE:-}" ]]; then
  provenance_tmp=$(mktemp /srv/footbag/.deployed-from.tmp.XXXXXX)
  printf 'deployed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$provenance_tmp"
  printf '%s\n' "$DEPLOY_PROVENANCE" >> "$provenance_tmp"
  chmod 644 "$provenance_tmp"
  chown root:root "$provenance_tmp"
  mv "$provenance_tmp" /srv/footbag/deployed-from
  echo "== Recorded deploy provenance in /srv/footbag/deployed-from"
fi

crr_finish
