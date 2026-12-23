#!/usr/bin/env bash
# Root-side body of scripts/deploy-rebuild.sh.
#
# Invoked via:
#   cat - scripts/internal/deploy-rebuild-remote.sh | ssh REMOTE 'sudo -k -S -p "" bash'
#
# Runs as root for the full body; commands are bare (no per-line sudo).
#
# DESTRUCTIVE: replaces the live SQLite database with the rsync'd copy in
# $RELEASE_DIR. Caller is responsible for ensuring the rebuilt local DB is
# what should land on the host.
#
# scripts/lib/closing-report-remote.sh travels ahead of the guards and this body
# on the same stream and defines crr_error and crr_warn, through which this body
# reports what the operator must see in the caller's closing report; the caller
# also reads every line printed in the ERROR: or WARNING: form. The body ends
# with crr_finish, whose status says whether any of those was an error.

set -euo pipefail

# This body is destructive and must never run without the guard chain that
# the caller prepends into the same shell stream. Each guard sets its own
# handshake as its last act; a direct invocation of this file (a refactor
# mistake or a hand-run copy) has no guard and refuses here.
#
# Both are required, separately. One handshake covering two guards is not a check
# on the guard that does not set it: the caller streams both files in a single
# `cat`, and dropping the cutover guard from that list is exactly the refactor
# mistake this exists to catch, yet it would have left the remaining handshake
# satisfied and the destructive half running on a post-cutover host.
if [[ "${CUTOVER_GUARD_RAN:-}" != "1" ]]; then
  echo "ERROR: the deploy guards did not run in this shell: the post-cutover guard" >&2
  echo "       set no handshake. This remote half must be streamed by" >&2
  echo "       scripts/deploy-rebuild.sh with its guard scripts prepended;" >&2
  echo "       direct invocation is refused." >&2
  exit 1
fi
if [[ "${PROD_LIVE_GUARD_RAN:-}" != "1" ]]; then
  echo "ERROR: the deploy guards did not run in this shell: the production-live guard" >&2
  echo "       set no handshake. This remote half must be streamed by" >&2
  echo "       scripts/deploy-rebuild.sh with its guard scripts prepended;" >&2
  echo "       direct invocation is refused." >&2
  exit 1
fi

LIVE_DIR=/srv/footbag
ENV_PATH=/srv/footbag/env
# The caller sends the directory it uploaded to, because that is the connecting
# account's home and differs per operator. A literal here would promote whatever
# the named account happened to hold, which for anyone but that account is somebody
# else's release, promoted over the live install with its database.
#
# Required, with no default, for the same reason FOOTBAG_ENV and the image-layer
# variables below are. A default cannot distinguish a caller that never sent the
# value from one that sent an empty one, so it answers a sender bug by silently
# promoting a directory nobody named.
: "${RELEASE_DIR:?RELEASE_DIR must be sent by the calling deploy script}"
NEW_DB="$RELEASE_DIR/database/footbag.db"

# The account the application containers run as. It has to match the image's
# runtime user, or the runtime directories end up owned by someone the
# container cannot write as.
readonly APP_UID=1000

# The group that owns the AWS credential files. The containers run unprivileged
# and reach the credentials by joining this group, so its numeric id has to
# match the one the compose files add. Host state, not repository state, so a
# rebuilt host has none until a deploy creates it.
readonly AWSCREDS_GROUP=awscreds
readonly AWSCREDS_GID=1500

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
cleanup_env_tempfiles() {
  # Overwritten rather than unlinked: what a stranded temp file holds is the
  # host's entire secret set, and an unlink leaves the blocks readable to anyone
  # who later reaches the disk or an image of it. shred is best-effort on a
  # journalling filesystem and is still strictly better than removing the name
  # alone; the plain removal stays as the fallback so the sweep cannot itself
  # leave the file behind on a host without the tool.
  shred -u /srv/footbag/.env.tmp.* /srv/footbag/.deployed-from.tmp.* 2>/dev/null || \
    rm -f /srv/footbag/.env.tmp.* /srv/footbag/.deployed-from.tmp.* 2>/dev/null || true
}
# The uploaded database is a full copy of the site's data in the connecting
# account's home. The promotion installs its own root-owned copy, so the upload
# has no use once this run ends, and nothing else removes it: the next deploy by
# the same account wipes the directory, but an account that never deploys again,
# an offboarded dev-and-tester's included, would keep it indefinitely. Removed on
# every exit, success or failure, overwritten first for the same reason as the
# env temp files.
cleanup_staged_db() {
  shred -u "$NEW_DB" "$NEW_DB-wal" "$NEW_DB-shm" 2>/dev/null || \
    rm -f "$NEW_DB" "$NEW_DB-wal" "$NEW_DB-shm" 2>/dev/null || true
}
# A backup timer this run paused is started again on every exit, success or
# failure. A timer left stopped takes no backups, and nothing says so until the
# stale-backup alarm. Starting a timer that already runs again changes nothing.
backup_timer_paused=0
restart_paused_backup_timer() {
  if [[ "$backup_timer_paused" == "1" ]]; then
    systemctl start footbag-backup.timer || \
      crr_error "could not restart footbag-backup.timer. Backups are STOPPED; start it by hand."
  fi
}
trap 'cleanup_env_tempfiles; restart_paused_backup_timer; cleanup_staged_db' EXIT
# A signal ends the run through the EXIT trap, never through bash's own
# fatal-signal handling, where a second signal can cut the cleanup short.
trap "trap '' HUP INT TERM; exit 129" HUP
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM

# One database operation at a time on the host (the lock library sent ahead of
# this half): a rebuild replaces the database, so a restore or a deploy running
# beside it would interleave with the swap.
host_db_lock "database rebuild" || exit 1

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

require_path() {
  local label="$1"
  local path="$2"
  if [[ ! -e "$path" ]]; then
    echo "Missing required path: $label ($path)" >&2
    exit 1
  fi
}

require_env() {
  local key="$1"
  local value
  value=$(awk -F= -v k="$key" '$1==k {sub(/^[^=]*=/,""); print}' "$ENV_PATH" | tail -1)
  if [[ -z "$value" ]]; then
    echo "Missing required env var in $ENV_PATH: $key" >&2
    exit 1
  fi
  printf '%s' "$value"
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
# All input reads are file-redirected (never fd 0), preserving the stdin /
# sudo-password discipline of the cat-pipe remote-exec pattern.
# Both deploy halves apply it from the incoming release tree, once the tree is
# proven to be this run's and before any step reads a host constant, so a host
# built from nothing needs none of these values set by hand. Every value is
# checked before anything is written, so a typo in a committed value fails while
# the stack is still up, the database untouched and the env file as it was.
# "validate" parses and checks without writing.
seed_committed_host_config() {
  local mode="${1:-apply}"
  # Second argument is the tree to read the committed file from: the incoming
  # release, which has not been promoted when this runs.
  local cfg="${2:-$LIVE_DIR}/docker/env/${FOOTBAG_ENV}.env"
  # Identical to the code deploy's allowlist, and pinned equal by a test. They
  # had drifted: this half accepted eight keys while the code deploy accepted
  # eleven, so a host stood up by a rebuild never received VIDEO_MAX_HEIGHT and
  # encoded at full source height on an instance sized for 720p, while the
  # verifier checked only the same eight and could not see it.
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
      # one correct value, so the check pins it: a different path would replace a
      # database the containers never open, and a different profile names a
      # credential chain the host was never given.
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
    echo "    Validated committed host config for '$FOOTBAG_ENV' from $cfg"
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
  echo "    Reconciled committed host config for '$FOOTBAG_ENV' from $cfg"
}

compose_cmd() {
  docker compose \
    --env-file "$ENV_PATH" \
    -f "$LIVE_DIR/docker/docker-compose.yml" \
    -f "$LIVE_DIR/docker/docker-compose.prod.yml" \
    "$@"
}

# Masked like every other log read an operator sees (redact_tokens, sent ahead of
# this half).
dump_diagnostics() { print_diagnostics 2>&1 | redact_tokens; }

print_diagnostics() {
  echo "    ---- systemctl status footbag.service ----" >&2
  systemctl status footbag.service --no-pager -l || true

  echo "    ---- journalctl -u footbag.service -n 100 ----" >&2
  journalctl -u footbag.service -n 100 --no-pager || true

  echo "    ---- docker compose ps ----" >&2
  compose_cmd ps || true

  echo "    ---- docker compose logs web ----" >&2
  compose_cmd logs web --tail=100 || true

  echo "    ---- docker compose logs worker ----" >&2
  compose_cmd logs worker --tail=100 || true

  echo "    ---- docker compose logs nginx ----" >&2
  compose_cmd logs nginx --tail=100 || true

  echo "    ---- docker compose logs image ----" >&2
  compose_cmd logs image --tail=100 || true

  echo "    An empty log above means its container is gone; what it logged was shipped:" >&2
  echo "      bash scripts/search-logs.sh --target ${FOOTBAG_ENV:-<environment>} --problems --hours 1" >&2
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

echo "    Preflight checks on host..."
command -v docker >/dev/null  || { echo "docker missing on host"  >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemctl missing on host" >&2; exit 1; }
command -v sqlite3 >/dev/null || { echo "sqlite3 missing on host" >&2; exit 1; }
command -v awk >/dev/null     || { echo "awk missing on host"     >&2; exit 1; }
command -v rsync >/dev/null   || { echo "rsync missing on host"   >&2; exit 1; }

# Disk-space preflight: rsync of release dir + DB replace + docker layer churn
# can land 200-400 MB at peak. Refuse to start if /srv/footbag has under 500 MB
# free; the partial-write failure mode is silent corruption of footbag.db.
# A df that fails, or answers with something other than a number, is an error
# rather than an empty value: an empty value used to skip the check and replace
# the database on a disk nobody had measured.
SRV_DF_OUT=$(df -k --output=avail /srv/footbag 2>&1) || SRV_DF_OUT="exit $?: ${SRV_DF_OUT}"
SRV_AVAIL_KB=$(printf '%s\n' "$SRV_DF_OUT" | tail -1 | tr -d ' ')
if [[ ! "$SRV_AVAIL_KB" =~ ^[0-9]+$ ]]; then
  crr_error "could not measure the free space on /srv/footbag, so nothing was replaced: df said: $(printf '%s\n' "${SRV_DF_OUT:-nothing}" | tail -n 1)"
  exit 1
fi
if (( SRV_AVAIL_KB < 512000 )); then
  echo "ERROR: /srv/footbag has only ${SRV_AVAIL_KB}K free; need >=500 MB." >&2
  # The hint avoids `system prune -a`, and an age filter would not make it
  # safe: with `-a` it still removes every image no container references,
  # whatever its tag, and this hint
  # fires at the moment before the new images are referenced by anything running.
  # On a host whose stack is down that is the current release. Dangling images and
  # the build cache are what an operator short of disk actually wants back, and
  # neither form can take a tagged image a container holds.
  _reclaim_target="${DEPLOY_TARGET:-footbag-<environment>}"
  echo "Recommendation: on your workstation, bash scripts/reclaim-host-disk.sh --target ${_reclaim_target#footbag-} --apply" >&2
  exit 1
fi

require_path "release dir"        "$RELEASE_DIR"
require_path "env file"           "$ENV_PATH"
require_path "uploaded DB"        "$NEW_DB"
require_path "service unit source" "$RELEASE_DIR/ops/systemd/footbag.service"
require_path "monitor unit source" "$RELEASE_DIR/ops/systemd/footbag-container-monitor.service"
require_path "monitor timer source" "$RELEASE_DIR/ops/systemd/footbag-container-monitor.timer"
require_path "burst unit source"   "$RELEASE_DIR/ops/systemd/footbag-burst-monitor.service"
require_path "burst timer source"  "$RELEASE_DIR/ops/systemd/footbag-burst-monitor.timer"
require_path "journal retention"   "$RELEASE_DIR/ops/journald/footbag.conf"
require_path "compose file"        "$RELEASE_DIR/docker/docker-compose.yml"
require_path "compose prod file"   "$RELEASE_DIR/docker/docker-compose.prod.yml"

# And that the tree is THIS run's, which existence cannot answer. The sender writes
# the stamp after its upload finishes, so a transfer that died part way leaves a
# directory full of the previous run's files and no matching stamp. This promotion
# replaces the live database as well as the code, so promoting a tree that is real
# but is not this run's costs the data too. The same block stands in the code half;
# neither remote body can source a library, so it is duplicated deliberately and a
# parity case holds the two together.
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

# uploaded-db-check: begin
# The uploaded database is judged here, before the service stops and before the
# live database is deleted, so an upload that cannot be served leaves the running
# site exactly as it was. The check after the install below cannot do that: by
# then the live database is gone and the service is down. Two questions, asked in
# order so the refusal names the cause: is this the file the workstation sealed
# (its fingerprint, taken after the last local write), and is it a sound database.
# A fingerprint that differs means the transfer or a later local write changed
# it; a matching fingerprint on an unsound file means it left the workstation
# that way.
: "${EXPECTED_DB_SHA256:?EXPECTED_DB_SHA256 must be sent by the calling deploy script}"
found_db_sha256="$(sha256sum "$NEW_DB" | cut -d' ' -f1)"
if [[ "$found_db_sha256" != "$EXPECTED_DB_SHA256" ]]; then
  echo "ERROR: the uploaded database is not the file the workstation sealed for this deploy." >&2
  echo "       Expected fingerprint ${EXPECTED_DB_SHA256}, found ${found_db_sha256}." >&2
  echo "       Refusing to replace the live database; the site is untouched." >&2
  echo "       Re-run the deploy with nothing else holding the local database open." >&2
  exit 1
fi
if ! uploaded_db_check="$(sqlite3 "$NEW_DB" 'PRAGMA integrity_check;' 2>&1)" \
   || [[ "$uploaded_db_check" != "ok" ]]; then
  echo "ERROR: the uploaded database matches the sealed fingerprint but fails its integrity check." >&2
  echo "       sqlite3 said: $(printf '%s\n' "$uploaded_db_check" | head -n 1)" >&2
  echo "       Refusing to replace the live database; the site is untouched." >&2
  exit 1
fi
# uploaded-db-check: end

# Runtime AWS credential files must exist on the host for the source-profile +
# AssumeRole chain. Without these the app cannot assume the runtime role and
# KMS Sign / SES Send fail at request time.
test -f /root/.aws/credentials || { echo "Missing /root/.aws/credentials on the host" >&2; exit 1; }
test -f /root/.aws/config       || { echo "Missing /root/.aws/config on the host"      >&2; exit 1; }

# Assert /srv/footbag/env is owned by root with mode 0600. This file holds
# SESSION_SECRET, the SSM-mirrored X_ORIGIN_VERIFY_SECRET, and AWS profile
# config; a 0644 / non-root state is a credential exposure (a non-root user
# on the host or any local-file-disclosure bug in another service can read
# them). Fail-closed at deploy time so the operator notices and fixes.
ENV_PERMS=$(stat -c '%U:%G %a' "$ENV_PATH")
if [[ "$ENV_PERMS" != "root:root 600" ]]; then
  echo "ERROR: $ENV_PATH has wrong ownership/mode: '$ENV_PERMS' (expected 'root:root 600')" >&2
  echo "       Fix with:  sudo chown root:root $ENV_PATH && sudo chmod 600 $ENV_PATH" >&2
  exit 1
fi

# Verify the docker-loaded images match what the workstation built. The
# preceding `docker save | ssh | docker load` step is the only path images
# enter the host; a layer mismatch means corruption in the pipe (network
# truncation, or the host docker daemon restarting mid-deploy). Image identity
# is verified by DiffID (sha256) between build and save. Fail before promoting
# the release. Compare
# RootFS.Layers (DiffIDs = sha256 of uncompressed layer tars) rather than .Id;
# DiffIDs survive save/load regardless of daemon version skew, while .Id is a
# hash of the image config JSON that each daemon may re-serialize differently.
: "${EXPECTED_WEB_IMAGE_LAYERS:?must be set by deploy-rebuild.sh via cat-pipe}"
: "${EXPECTED_WORKER_IMAGE_LAYERS:?must be set by deploy-rebuild.sh via cat-pipe}"
: "${EXPECTED_IMAGE_IMAGE_LAYERS:?must be set by deploy-rebuild.sh via cat-pipe}"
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
# host. The workstation asked the same question before shipping anything; this
# is the same rule where the change lands. A host with no record is refused
# rather than stamped with whatever the workstation sent: stamping is how a
# first deploy to the other environment's host would record the wrong answer
# and pass every later check. The record is written by the first bring-up step.
: "${FOOTBAG_ENV:?must be set by deploy-rebuild.sh via cat-pipe}"
EXISTING_FOOTBAG_ENV=$(awk -F= '$1=="FOOTBAG_ENV" {sub(/^[^=]*=/,""); print}' "$ENV_PATH" | tail -1)
if [[ -z "$EXISTING_FOOTBAG_ENV" ]]; then
  echo "ERROR: $ENV_PATH records no FOOTBAG_ENV, so this host cannot confirm it is '$FOOTBAG_ENV'." >&2
  echo "       Record it first: bash scripts/set-host-env.sh --target $FOOTBAG_ENV" >&2
  exit 1
elif [[ "$EXISTING_FOOTBAG_ENV" != "$FOOTBAG_ENV" ]]; then
  echo "ERROR: $ENV_PATH has FOOTBAG_ENV='$EXISTING_FOOTBAG_ENV' but workstation expects '$FOOTBAG_ENV'." >&2
  echo "       This is the other environment's host. Nothing was changed." >&2
  exit 1
fi

# Apply the committed host config from the incoming tree, which the release
# checks above have proven is this run's, before any step below reads a host
# constant: the database path, the AWS profile and region the parameter syncs
# use. A rejected value exits here with the env file untouched, the stack still
# up and the database still the old one.
seed_committed_host_config apply "$RELEASE_DIR"

# A host built before the database moved into its own mounted directory kept it
# beside the install. No container has opened that file since the move, so any
# copy still there is stale member data; removing it is idempotent.
rm -f /srv/footbag/footbag.db /srv/footbag/footbag.db-wal /srv/footbag/footbag.db-shm

# MEDIA_STORAGE_ADAPTER, SECRETS_ADAPTER, JWT_SIGNER and CAPTCHA_ADAPTER are
# not seeded here. They are constants of a deployed environment, declared in the
# committed docker/env/<FOOTBAG_ENV>.env and reconciled by
# seed_committed_host_config on every deploy, so the committed file is their
# source rather than whoever last edited the host.

# One-shot migration: INTERNAL_EVENT_SECRET seed. Authenticates the docker-
# internal channel between web and worker for the async curator video upload
# (DD §6.8). Generated locally; never traverses the public surface. To rotate
# it, run scripts/rotate-internal-event-secret.sh --target <env>.
if ! grep -q '^INTERNAL_EVENT_SECRET=' "$ENV_PATH"; then
  echo "    Seeding INTERNAL_EVENT_SECRET into env file (random hex)..."
  ensure_final_newline "$ENV_PATH"
  printf 'INTERNAL_EVENT_SECRET=%s\n' "$(openssl rand -hex 32)" >> "$ENV_PATH"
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
FOOTBAG_ENV_VAL=$(require_env FOOTBAG_ENV)

# The media bucket name is not composed here. It is an identifier
# Terraform creates, published as an app parameter read from the bucket resource
# and synced onto the host further down, so a bucket rename travels with the
# resource instead of relying on every environment's bucket being named by
# construction.
if [[ "$FOOTBAG_ENV_VAL" == "staging" || "$FOOTBAG_ENV_VAL" == "development" ]]; then
  echo "    Reconciling SES_ADAPTER=stub into env file (FOOTBAG_ENV=$FOOTBAG_ENV_VAL; non-production must not send real mail)..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v '^SES_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'SES_ADAPTER=%s\n' 'stub' >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
fi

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
  echo "    Reconciling PAYMENT_ADAPTER=stub into env file (FOOTBAG_ENV=$FOOTBAG_ENV_VAL; the live payment SDK is refused below production)..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v '^PAYMENT_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'PAYMENT_ADAPTER=%s\n' 'stub' >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
  # Each host gets its own generated stub webhook signing secret; the constant
  # in the repository is for development and test only. The whsec_stub_
  # prefix keeps env.ts's production rejection working as a backstop if the
  # value is ever mis-pasted into STRIPE_WEBHOOK_SECRET. Never overwritten: a
  # regenerated secret would silently reject deliveries already configured.
  if ! grep -q '^STRIPE_WEBHOOK_SECRET_STUB=' "$ENV_PATH"; then
    echo "    Seeding a generated STRIPE_WEBHOOK_SECRET_STUB into env file (preserved if already set)..."
    ensure_final_newline "$ENV_PATH"
    printf 'STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_%s\n' "$(openssl rand -hex 24)" >> "$ENV_PATH"
  fi
fi

# NODE_ENV is deliberately NOT required here. Every compose service sets it
# literally rather than interpolating it, so no host env line feeds it and a
# host without one starts perfectly well. Requiring it would refuse a
# first-ever rebuild for a value the stack never reads.
# LOG_LEVEL is intentionally NOT pulled from /srv/footbag/env here. Terraform
# owns the canonical value (aws_ssm_parameter.app_log_level in
# terraform/{env}/ssm.tf); the SSM-sync block below fetches it and writes it
# into /srv/footbag/env. First-deploy bootstrap: the host's env file does not
# need a manual LOG_LEVEL= line ahead of time.
DB_PATH=$(require_env FOOTBAG_DB_PATH)
# PUBLIC_BASE_URL is not required here. The deployed compose overlay needs it,
# and this script writes it: the parameter sync below copies it from Terraform
# with the other published values, before the service is stopped or the
# database replaced, and refuses with the host unchanged if it is missing.
# SESSION_SECRET is intentionally NOT pulled from /srv/footbag/env here.
# Terraform owns the canonical value (random_id.session_secret in
# terraform/{env}/ssm.tf); the SSM-sync block below fetches that value,
# writes it into /srv/footbag/env, and sets SESSION_SECRET_VAL. First-
# deploy bootstrap: the host's /srv/footbag/env does not need a manual
# SESSION_SECRET= line ahead of time.
# JWT_SIGNER and JWT_KMS_KEY_ID are deliberately NOT required here, for the same
# reason SES_ADAPTER is not: this script writes both. The signer is a constant
# of the environment, reconciled from the committed host config above; the key
# identifier is published by Terraform and synced from Parameter Store further
# down. Requiring the identifier at this point would ask a first-ever deploy for
# a value it is itself about to write. The end state is asserted after both
# writers have run.
# SES_ADAPTER is deliberately NOT required here. No environment hand-owns it:
# staging and development have it written a few lines above, and production
# derives it from the arming switches further down, which needs the AWS profile
# resolved first and so cannot run any earlier. Requiring it at this point
# therefore asks for a value this script is itself about to write, which a
# first-ever production deploy cannot satisfy — the env file has no SES_ADAPTER
# line yet, and the deploy refuses before reaching the code that would add it.
# The end state is asserted after the derivation instead, which is the thing
# actually worth guaranteeing.
# SES_FROM_IDENTITY is deliberately NOT required here. Only the live mail
# adapter needs it; compose gives it an empty default, so a host without the
# line starts cleanly on every environment whose adapter is the stub, which is
# all of them below production and production itself while mail is dark.
# Requiring it at this point refused a first-ever staging rebuild for a value
# staging never reads. It is checked after the arming-switch derivation instead,
# where the adapter is known, which is the only point the answer is meaningful.
AWS_REGION_VAL=$(require_env AWS_REGION)
AWS_PROFILE_VAL=$(require_env AWS_PROFILE)

# Defense-in-depth refuse-check (workstation half also gates this). S3 media
# is touched only when SYNC_MEDIA=yes. Without --keep-media that sync deletes
# S3 objects with no local counterpart, so on a non-staging environment the
# script refuses unless --keep-media is passed (additive sync only), whether
# or not a sync is requested. Production media wipes are an out-of-band
# operator procedure.
: "${KEEP_MEDIA:?must be set by deploy-rebuild.sh via cat-pipe}"
if [[ "$FOOTBAG_ENV_VAL" != "staging" && "$KEEP_MEDIA" != "yes" ]]; then
  echo "ERROR: refusing to auto-wipe S3 media on FOOTBAG_ENV=$FOOTBAG_ENV_VAL." >&2
  echo "       Pass --keep-media to rebuild the DB without touching S3." >&2
  echo "       Wiping non-staging media is a deliberate out-of-band operation, run by hand" >&2
  echo "       against the named bucket, never as a side effect of a rebuild." >&2
  exit 1
fi

# This half carries no separate parameter preflight, and that is deliberate
# rather than a divergence from the code half. Every required fetch below runs
# before anything irreversible: before the service is stopped, before the
# database is replaced, and before the release tree is promoted. A missing
# parameter therefore aborts with the host exactly as it was. The code half
# promotes early, so it preflights the same set before its rsync to avoid
# installing a compose file whose values it has not yet written.

# Sync X_ORIGIN_VERIFY_SECRET from SSM to /srv/footbag/env. Both the value
# CloudFront injects (via data.aws_ssm_parameter.origin_verify_secret) and the
# value nginx compares against (rendered into /etc/nginx/nginx.conf by
# docker/nginx/40-render-nginx-conf.sh) must agree, or every CloudFront request
# 444s. The canonical value is generated by the Terraform random_id resource
# in terraform/{staging,production}/ssm.tf; this fetch keeps the host env
# in sync after a `terraform apply -replace=random_id.origin_verify_secret`.
# IAM: AWS_PROFILE source-profile AssumeRoles into app_runtime which holds
# ssm:GetParameter on /footbag/{env}/* and kms:Decrypt on the main key.
ssm_origin_param="/footbag/${FOOTBAG_ENV_VAL}/secrets/origin_verify_secret"
echo "    Syncing X_ORIGIN_VERIFY_SECRET from $ssm_origin_param ..."
ORIGIN_VERIFY_SECRET_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_origin_param" \
    --with-decryption \
    --query 'Parameter.Value' \
    --output text
) || { echo "ERROR: aws ssm get-parameter failed for $ssm_origin_param" >&2; exit 1; }

# Shape check mirrors docker/nginx/40-render-nginx-conf.sh.
if [[ ! "$ORIGIN_VERIFY_SECRET_VAL" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: SSM $ssm_origin_param is not 64 lowercase hex chars (got ${#ORIGIN_VERIFY_SECRET_VAL} chars)." >&2
  if [[ "$ORIGIN_VERIFY_SECRET_VAL" == TODO-* ]]; then
    echo "       SSM still has the bootstrap placeholder. From the workstation run:" >&2
    echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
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

# Sync SESSION_SECRET from SSM to /srv/footbag/env. Mirrors the
# X_ORIGIN_VERIFY_SECRET pattern above: the canonical value is generated
# by the SSM parameter itself: terraform/{env}/ssm.tf declares the shell with
# a placeholder and ignore_changes, and scripts/provision-ssm-secret.sh writes
# the real value out of band so it never enters Terraform state. This fetch
# keeps the host env in sync after a fresh `store`. Rotation invalidates
# every active session (cookie signatures fail under the new secret).
# IAM: same as X_ORIGIN_VERIFY_SECRET; app_runtime holds ssm:GetParameter
# on /footbag/{env}/* and kms:Decrypt on the main key.
ssm_session_param="/footbag/${FOOTBAG_ENV_VAL}/secrets/session_secret"
echo "    Syncing SESSION_SECRET from $ssm_session_param ..."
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
  echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
  echo "       This swaps the placeholder for a random_id-generated 64-hex value, then re-run this deploy." >&2
  exit 1
fi
if [[ "$SESSION_SECRET_VAL" == *'#'* ]]; then
  echo "ERROR: SSM $ssm_session_param contains '#' which breaks systemd EnvironmentFile parsing." >&2
  exit 1
fi
if [[ "${SESSION_SECRET_VAL,,}" == *changeme* ]]; then
  echo "ERROR: SSM $ssm_session_param contains 'changeme'; write a fresh value via scripts/provision-ssm-secret.sh --secret session_secret store." >&2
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

# Sync LOG_LEVEL from SSM to /srv/footbag/env, same pattern as the two secrets
# above but on a plain String parameter (no --with-decryption). It is the one
# knob that decides which lines reach CloudWatch at all: a metric filter counting
# a warn-level line is starved if the host runs quieter, and a debug-level host
# floods the log pipeline. Sourcing it from Parameter Store makes the declared
# value the value that actually runs, instead of whatever a past operator typed
# into the host env file.
ssm_log_level_param="/footbag/${FOOTBAG_ENV_VAL}/app/log_level"
echo "    Syncing LOG_LEVEL from $ssm_log_level_param ..."
LOG_LEVEL_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_log_level_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_log_level_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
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

# Sync the arming switches the same required-parameter way as LOG_LEVEL. Each
# switch declares the arming state of one real-world side (payments, email);
# Terraform owns the value, and every deploy makes the declared value the
# running value. A missing parameter is a hard error: the environment needs
# its terraform apply first.
ssm_payments_armed_param="/footbag/${FOOTBAG_ENV_VAL}/app/payments_armed"
echo "    Syncing PAYMENTS_ARMED from $ssm_payments_armed_param ..."
PAYMENTS_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_payments_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_payments_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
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
echo "    Syncing EMAIL_SEND_ARMED from $ssm_email_send_armed_param ..."
EMAIL_SEND_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_email_send_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_email_send_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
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
echo "    Syncing URL_SCREENING_ARMED from $ssm_url_screening_armed_param ..."
URL_SCREENING_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_url_screening_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_url_screening_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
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
echo "    Syncing REACHABILITY_ARMED from $ssm_reachability_armed_param ..."
REACHABILITY_ARMED_VAL=$(
  AWS_PROFILE="$AWS_PROFILE_VAL" aws ssm get-parameter \
    --region "$AWS_REGION_VAL" \
    --name "$ssm_reachability_armed_param" \
    --query 'Parameter.Value' \
    --output text
) || {
  echo "ERROR: aws ssm get-parameter failed for $ssm_reachability_armed_param" >&2
  echo "       If the parameter does not exist yet, from the workstation run:" >&2
  echo "         bash scripts/terraform-apply.sh --target ${FOOTBAG_ENV_VAL} --init-upgrade" >&2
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
echo "    Deriving link-protection adapters from arming switches: SAFE_BROWSING_ADAPTER=$SAFE_BROWSING_ADAPTER_DERIVED HTTP_REACHABILITY_ADAPTER=$HTTP_REACHABILITY_ADAPTER_DERIVED ..."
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
# stream, so this half and the code-only half cannot sync different sets.
echo "    Syncing the Terraform-published host values..."
host_values_sync_params "$ENV_PATH" "$FOOTBAG_ENV_VAL" "$AWS_PROFILE_VAL" "$AWS_REGION_VAL" || exit 1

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
  echo "    Deriving production adapters from arming switches: SES_ADAPTER=$SES_ADAPTER_DERIVED PAYMENT_ADAPTER=$PAYMENT_ADAPTER_DERIVED ..."
  env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)
  chmod 600 "$env_tmp"
  chown root:root "$env_tmp"
  grep -v -e '^SES_ADAPTER=' -e '^PAYMENT_ADAPTER=' "$ENV_PATH" > "$env_tmp" || [[ $? -eq 1 ]]
  printf 'SES_ADAPTER=%s\n' "$SES_ADAPTER_DERIVED" >> "$env_tmp"
  printf 'PAYMENT_ADAPTER=%s\n' "$PAYMENT_ADAPTER_DERIVED" >> "$env_tmp"
  mv "$env_tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH"
  chown root:root "$ENV_PATH"
  # Assert the end state now that every writer has run. The application refuses
  # to boot without this, so catching an absent value here fails the deploy with
  # a clear cause rather than leaving the stack crash-looping on the host.
  if ! grep -q '^SES_ADAPTER=' "$ENV_PATH"; then
    echo "ERROR: SES_ADAPTER is absent from $ENV_PATH after the arming-switch derivation." >&2
    echo "       The derivation above writes it from app/email_send_armed; if it is missing," >&2
    echo "       that write did not happen and the application will refuse to boot." >&2
    exit 1
  fi
  # The sender identity is required by the live mail adapter and by nothing
  # else, so this is the first point the question has an answer. Asking earlier
  # refuses a dark production, and a stub environment, for a value neither one
  # reads.
  if [[ "$SES_ADAPTER_DERIVED" == "live" ]] && ! grep -qE '^SES_FROM_IDENTITY=.+' "$ENV_PATH"; then
    echo "ERROR: email is armed but $ENV_PATH carries no SES_FROM_IDENTITY." >&2
    echo "       The live mail adapter refuses to boot without it." >&2
    exit 1
  fi

  if [[ "$PAYMENT_ADAPTER_DERIVED" == "stub" ]] && ! grep -q '^STRIPE_WEBHOOK_SECRET_STUB=' "$ENV_PATH"; then
    echo "    Seeding a generated STRIPE_WEBHOOK_SECRET_STUB into env file (dark payments; preserved if already set)..."
    ensure_final_newline "$ENV_PATH"
    printf 'STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_%s\n' "$(openssl rand -hex 24)" >> "$ENV_PATH"
  fi

  # Sync the Stripe webhook signing secrets from Parameter Store. A real
  # value in the parameter is authoritative and overwrites the host line on
  # every deploy, so the secret is never hand-pasted onto a host; while the
  # parameter still holds its bootstrap placeholder the
  # sync leaves any existing host value untouched, so a value installed by
  # the payments activation or rotation script survives deploys until the
  # parameter carries the real secret. The _previous twin carries the
  # outgoing secret during a Stripe secret roll, and is the exception to the
  # leave-alone rule: a placeholder there means no window is open, so the host
  # line is removed.
  sync_stripe_webhook_secret() {
    local env_key="$1" param_suffix="$2"
    local param="/footbag/${FOOTBAG_ENV_VAL}/secrets/${param_suffix}"
    local value
    echo "    Syncing ${env_key} from ${param} ..."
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

# Sync ARCHIVE_URL the same way, from the parameter Terraform writes when the
# archive stack is enabled. Terraform is the only party that knows the served
# hostname, and the address stays out of every committed file, so this is the
# one route that keeps the declared value and the running value the same
# without an operator editing the host env by hand. A MISSING parameter is
# normal rather than an error: an environment with no archive stack simply has
# no archive, and the variable is then cleared so the application hides its
# Legacy Archive card instead of rendering a dead link.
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
echo "    Syncing ARCHIVE_URL from $ssm_archive_url_param ..."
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
echo "    Syncing ARCHIVE_LOGIN_REDIRECT from $ssm_archive_redirect_param ..."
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
# file. Any other deploy leaves the host's line untouched. Unset means a caller
# that predates the distinction, which always wrote it.
: "${FOOTBAG_DEV_INITIAL_ADMIN_MANAGED:=yes}"
if [[ "$FOOTBAG_DEV_INITIAL_ADMIN_MANAGED" != "yes" ]]; then
  echo "    FOOTBAG_DEV_INITIAL_ADMIN_EMAILS left as it is: this deploy carries no say in it."
elif [[ "$FOOTBAG_ENV" == "development" || "$FOOTBAG_ENV" == "staging" ]]; then
  echo "    Updating FOOTBAG_DEV_INITIAL_ADMIN_EMAILS in $ENV_PATH ..."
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

# The secret is on disk in /srv/footbag/env now; nothing below needs it, so
# drop it from the shell environment rather than letting it linger for the
# rest of the run.
unset SESSION_SECRET_VAL

if [[ -z "$DB_PATH" || "$DB_PATH" == "/" ]]; then
  echo "Refusing to deploy with unsafe FOOTBAG_DB_PATH: '$DB_PATH'" >&2
  exit 1
fi

echo "    Runtime DB path from env: $DB_PATH"
echo "    Replacing host DB at $DB_PATH"

# Media upload, ahead of the stop. It only adds objects, so the site still
# serving is unaffected, and an upload that fails ends the deploy with that site
# and its database untouched. SYNC_MEDIA=no leaves the bucket exactly as it is.
# --size-only skips files already there at the same size.
: "${SYNC_MEDIA:?must be set by deploy-rebuild.sh via cat-pipe}"
sync_curated_media() {
  AWS_PROFILE="$AWS_PROFILE_VAL" aws s3 sync \
    --region "$AWS_REGION_VAL" \
    --size-only "$@" \
    "${RELEASE_DIR}/.curated-build/" \
    "s3://${MEDIA_STORAGE_S3_BUCKET_VAL}/" </dev/null
}
if [[ "$SYNC_MEDIA" != "yes" ]]; then
  echo "    Media upload not requested; the bucket is untouched."
else
  if [[ ! -d "${RELEASE_DIR}/.curated-build" ]]; then
    crr_error "the media this deploy was to upload did not arrive with the release, so nothing was replaced."
    exit 1
  fi
  MEDIA_STORAGE_S3_BUCKET_VAL=$(require_env MEDIA_STORAGE_S3_BUCKET)
  echo "    Uploading media to s3://${MEDIA_STORAGE_S3_BUCKET_VAL}/ ..."
  if ! sync_curated_media; then
    crr_error "the media upload to s3://${MEDIA_STORAGE_S3_BUCKET_VAL} failed, so nothing was replaced; its message is above."
    exit 1
  fi
  echo "    Media upload complete."
fi

# Backups are paused before the database is replaced. The timer fires every five
# minutes on its own, and a backup that copied the old database before the
# replace and read the replacement marker after it would store the old data as
# the new history and use the marker up, so every later backup of the new
# database would refuse. Stopping the timer does not stop a backup it already
# started, so that one is waited for, a little past the unit's own four-minute
# limit. A failed last backup is over, and does not hold a deploy that may be
# its fix. All of this comes before the service stops, so a refusal leaves the
# site up.
if systemctl is-active --quiet footbag-backup.timer 2>/dev/null; then
  backup_timer_paused=1
  if ! timer_out="$(systemctl stop footbag-backup.timer 2>&1)"; then
    crr_error "could not stop footbag-backup.timer, so the database was not replaced while a backup may start: $(printf '%s\n' "${timer_out:-systemctl stop footbag-backup.timer exited non-zero}" | tail -n 1)"
    exit 1
  fi
  echo "    Backup timer paused until this deploy ends."
fi
backup_wait_deadline=$(( SECONDS + 270 ))
while :; do
  if ! backup_state="$(systemctl show -p ActiveState --value footbag-backup.service 2>&1)"; then
    crr_error "could not read whether a backup is running, so the database was not replaced: ${backup_state}"
    exit 1
  fi
  case "$backup_state" in
    inactive|failed) break ;;
    activating|active|deactivating|reloading) ;;
    *)
      crr_error "footbag-backup.service reads '${backup_state}', which does not say whether a backup is running, so the database was not replaced."
      exit 1 ;;
  esac
  if (( SECONDS >= backup_wait_deadline )); then
    crr_error "a backup is still running past its own time limit, so the database was not replaced under it; on your workstation, bash scripts/host-diagnostics.sh --target ${FOOTBAG_ENV:-<env>} journal footbag-backup.service 20 says why"
    exit 1
  fi
  echo "    Waiting for the running backup to finish..."
  sleep 5
done

# The database is replaced only under a stopped service: a running application
# writing to the file while it is swapped is how the replace becomes a corrupt
# database. A stop that fails is therefore decided by what it left behind. A
# service still running refuses the replace with systemd's own message; one that
# is not running (a fresh host, where the unit is installed further down) lets
# the replace go ahead and lists the failed stop as a warning.
echo "    Stopping service..."
if ! stop_out="$(systemctl stop footbag 2>&1)"; then
  stop_msg="$(printf '%s\n' "${stop_out:-systemctl stop footbag exited non-zero}" | tail -n 1)"
  if systemctl is-active --quiet footbag; then
    crr_error "footbag.service did not stop, so the database was not replaced under a running service: ${stop_msg}"
    exit 1
  fi
  crr_warn "systemctl stop footbag failed, but the service is not running, so the replace goes ahead: ${stop_msg}"
fi

echo "    Ensuring compose stack is fully down..."
if ! down_out="$(compose_cmd down --remove-orphans 2>&1)"; then
  down_msg="$(printf '%s\n' "${down_out:-docker compose down exited non-zero}" | tail -n 1)"
  if [[ -n "$(compose_cmd ps -q 2>/dev/null)" ]]; then
    crr_error "the compose stack did not come down, so the database was not replaced under running containers: ${down_msg}"
    exit 1
  fi
  crr_warn "docker compose down failed, but no container of the stack is running, so the replace goes ahead: ${down_msg}"
fi
printf '%s\n' "${down_out:-}"

# Objects the new release no longer names are removed only now: the site that was
# still serving during the upload may have been showing them. KEEP_MEDIA=yes
# deletes nothing, and the check above refuses anything else outside staging. The
# DR bucket receives the delete markers by replication.
if [[ "$SYNC_MEDIA" == "yes" && "$KEEP_MEDIA" != "yes" ]]; then
  echo "    Removing stale media from s3://${MEDIA_STORAGE_S3_BUCKET_VAL}/ ..."
  sync_curated_media --delete
fi

# Marked before the live install changes: the sender puts the host's previous
# images back after a refusal above this line, and never after it.
echo "---FOOTBAG-RELEASE--- PROMOTING"
echo "    Promoting release into $LIVE_DIR ..."
# deployed-from is excluded for a different reason than the others. Those are
# host state the release must not overwrite; this one is the record of which
# release is running, rewritten at the end of a successful run. Without the
# exclusion the delete pass removes it here, and a run that fails anywhere
# between leaves the host with no record at all, which is precisely when someone
# needs to know what is on it. /snapshots holds the pre-cutover rollback
# snapshot, written there so it outlives the next deploy.
rsync -a --delete --exclude=/env --exclude=/db --exclude=/media --exclude=/data --exclude=/.curated-build --exclude=/deployed-from --exclude=/.release-stamp --exclude=/snapshots "$RELEASE_DIR/" "$LIVE_DIR/"

echo "    Replacing live DB..."
mkdir -p "$(dirname "$DB_PATH")"
# Installed beside the live file first, so a failed install (a full disk)
# leaves the live database where it was. Then the stale WAL/SHM sidecars go,
# since a stale -wal next to a fresh main file would shadow the new data on
# first open, and the new file is renamed into place.
install -o root -g root -m 600 "$NEW_DB" "${DB_PATH}.incoming.$$"
rm -f "${DB_PATH}-wal" "${DB_PATH}-shm"
mv -f "${DB_PATH}.incoming.$$" "$DB_PATH"
# A rebuilt database continues none of the stored snapshot history, and the
# backup uploads only a continuation, so this deploy declares the replacement:
# the marker lets the first backup of the new database through, which spends
# it, and expires after six hours. Without it every backup after a rebuild
# refuses. The format is the one scripts/backup-db.sh reads.
_declared_now="$(date -u +%s)"
if ! printf 'since=%s\nby=%s\nexpires=%s\n' \
     "$(date -u -d "@${_declared_now}" +%Y-%m-%dT%H:%M:%SZ)" "deploy-rebuild.sh" \
     "$(( _declared_now + 21600 ))" > "$(dirname "$DB_PATH")/.declared-restore"; then
  crr_error "could not write $(dirname "$DB_PATH")/.declared-restore, so the backups will refuse the rebuilt database as not continuing the stored history. Fix the cause and run the deploy again."
fi
chown -R root:root "$LIVE_DIR"

# The release tree is root-owned so the running account cannot rewrite its own
# code, but the recursive chown above also sweeps the runtime directories, and
# those have to belong to the account inside the container: the containers run
# as a non-root user, and SQLite creates its write-ahead log and shared-memory
# sidecars beside the database file, so both the file and its directory must be
# writable by that account or the first open fails outright. The media
# directory is the local storage adapter's backing and has the same
# requirement. Ownership is restored after the sweep rather than set on the
# install above, because the sweep would otherwise undo it.
for _runtime_dir in "$(dirname "$DB_PATH")" "${FOOTBAG_MEDIA_DIR:-/srv/footbag/media}"; do
  if [[ -d "$_runtime_dir" ]]; then
    chown -R "$APP_UID":"$APP_UID" "$_runtime_dir"
  fi
done
# The markers beside the database are root's: the backup honours a declared
# restore only from a marker root owns, so the app account cannot declare one.
for _marker in .declared-restore .erasure-replay-pending; do
  if [[ -e "$(dirname "$DB_PATH")/${_marker}" ]]; then
    chown root:root "$(dirname "$DB_PATH")/${_marker}"
    chmod 600 "$(dirname "$DB_PATH")/${_marker}"
  fi
done

# The credential files stay root-owned and readable only by a dedicated group
# the containers join; the containers run unprivileged and do not own them.
# Without this the containers cannot read them, and the SDK
# quietly falls back to instance metadata and runs as the platform's own
# instance role, which is a different identity with different permissions and
# fails much later and less clearly than a missing file would.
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

# Host survivability, duplicated from the code-only half rather than shared: the
# two remote bodies arrive on the target shell's stdin and cannot source a
# library, which is why every block they have in common is duplicated and pinned
# by a parity test instead. These lived only in the code half, so a host whose
# first deploy was a rebuild had no disk swap and no zram suppression, and the
# committed staging sizing explicitly relies on the swapfile as its residual.
#
# Real disk swap on the host. The instances ship with zram swap only, which
# compresses pages in RAM and is close to useless for the incompressible bytes
# video work moves, so without a disk-backed file a memory spike starves the
# host to death (unreachable SSH, hypervisor reboot) instead of degrading.
# Ordered before the service restart so the containers budgeted by the sizing
# seed just applied never run without the valve. Idempotent: an active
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

if ! test -f "$DB_PATH"; then
  echo "Expected SQLite file at $DB_PATH, but it is not a regular file" >&2
  exit 1
fi

echo "    Verifying copied DB on host..."
grep -qx 'ok' <<< "$(sqlite3 "$DB_PATH" 'PRAGMA integrity_check;')" || {
  echo "Copied DB failed integrity_check on host" >&2
  exit 1
}

echo "    Reinstalling service unit..."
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
# Enable for boot, not merely start. A unit installed and started without
# being enabled runs correctly on a host whose first deploy was a rebuild until
# its first reboot, and then comes back with nothing running. Leaving it disabled asserts the incoherent "run now, but not after a reboot".
systemctl is-enabled --quiet footbag || systemctl enable footbag
# The container monitor has no prerequisite of its own beyond the running
# stack, so every deploy enables it with the stack: a monitor that waits on a
# separate install step is a host that is not watched.
systemctl enable --now footbag-container-monitor.timer
# The burst monitor likewise has no prerequisite on the host and reads no
# database, so every deploy enables it: a rebuilt or fresh instance, which
# starts with almost no burst capacity, is the host whose reading matters most.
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

# No host-side image build: the workstation builds + ships images via
# docker save | docker load before this remote-half runs.

# Container log shipping (awslogs). The prod compose overlay routes every
# container's stdout into the CloudWatch groups the metric filters read; the awslogs
# driver authenticates with the Docker daemon's own credential chain, so dockerd
# is pointed at a least-privilege logs profile that assumes the Terraform-owned
# logs-publisher role. Installed before the compose restart so container
# (re)creation can attach the driver; broken IAM fails loud here rather than
# letting container creation crash-loop the stack. The deploy owns the host
# profile stanza itself (idempotent append; operators never hand-edit
# /root/.aws/config). Neither the profile name, the role ARN, nor the region
# is a secret, so plain assignment is fine.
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

echo "    Restarting service (compose up via systemctl, --no-build)..."
if ! systemctl restart footbag; then
  echo "    ERROR: footbag.service failed to restart. Dumping diagnostics..." >&2
  dump_diagnostics
  exit 1
fi

# A restart returns as soon as compose has spawned the containers, so a
# container that exits immediately on a startup fault still leaves the unit
# looking active. Checking only that leaves the deploy reporting success for a
# stack that serves nothing, and the failure then surfaces as gateway timeouts
# to visitors instead of as a failed deploy. Poll until the application itself
# answers ready, with every container running and healthy, worker and image as
# well as web: a rebuild that leaves either crash-looping would otherwise report
# success. The wait is the shared one, sent ahead of this half
# (scripts/lib/stack-readiness-remote.sh). A stack that does not come up is
# stopped after the diagnostics are taken, so Docker's restart policy does not
# restart a failing container without limit while the site is down anyway.
STACK_COMPOSE=(docker compose --env-file "$ENV_PATH"
  -f "$LIVE_DIR/docker/docker-compose.yml" -f "$LIVE_DIR/docker/docker-compose.prod.yml")
if ! stack_wait_ready; then
  echo "    ERROR: the stack did not become ready: ${STACK_READY_REASON}. Dumping diagnostics, then stopping the stack..." >&2
  dump_diagnostics
  stack_stop_failed
  exit 1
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
# denial naming an unfamiliar account id. Ask the container who it actually is. This
# path carries it for the same reason the code-only path does: every defect the first
# production bring-up found was a guard one deploy path had and the other did not.
_expected_role="footbag-${FOOTBAG_ENV_VAL}-app-runtime"
_identity=$(compose_cmd exec -T web node -e '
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
  dump_diagnostics
  exit 1
fi
echo "    Container AWS identity verified: ${_expected_role}."

systemctl status footbag.service --no-pager -l

# Post-deploy persona-catalog seed, for staging. Runs only when the
# workstation passed SEED_TEST_PERSONAS=yes (set by --seed-test-personas, or
# implicitly by a staging DB rebuild). Signal only: the persona catalog is
# code (dist/testkit/canonicalPersonas.js), so there is no JSON payload and
# no stdin pipe. The seed runner is idempotent (skips existing slugs), so a
# re-run incrementally adds newly-added catalog personas.
#
# Runs inside the web container via `node dist/testkit/personaSeedRunner.js`
# (compiled at build time; no tsx in the runtime image). FOOTBAG_ENV is NOT
# overridden here: the container reads it from /srv/footbag/env per host;
# the testkit import guard throws when FOOTBAG_ENV='production'. The
# deploy_to_aws.sh wrapper also allowlists --seed-test-personas to
# --target staging only.
if [[ "${SEED_TEST_PERSONAS:-no}" == "yes" ]]; then
  # The workstation allows this on staging only; the host refuses it too, from
  # its own recorded environment, so no sender bug can seed another host.
  if [[ "$FOOTBAG_ENV_VAL" != "staging" ]]; then
    crr_error "refusing the persona-catalog seed on a host recording FOOTBAG_ENV=${FOOTBAG_ENV_VAL:-<unset>}: personas are seeded on staging only"
    exit 1
  fi
  echo "    Running persona-catalog seed..."
  if ! compose_cmd exec -T web node dist/testkit/personaSeedRunner.js </dev/null; then
    echo "    ERROR: persona-catalog seed step exited non-zero; aborting the deploy." >&2
    exit 1
  fi
fi

# Record what this deploy actually shipped. Mirrors the code-only remote half:
# the rsync carries the operator's working tree, so the commit on its own can
# understate it and the dirty paths are recorded alongside it. Written last, so
# the file describes a deploy that completed rather than one that started. Not a
# secret: mode 0644, so reading the host to answer "what is running" does not
# need root. This path replaces the database, so it is the deploy after which
# that question is hardest to answer any other way.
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
