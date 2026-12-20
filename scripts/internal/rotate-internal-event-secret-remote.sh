#!/usr/bin/env bash
# Root-side body of scripts/rotate-internal-event-secret.sh: replaces the
# INTERNAL_EVENT_SECRET line of the host env file with a fresh value generated
# here, on the host.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS";
#     printf 'HOST_ENV_PATH=%q\n' /srv/footbag/env;
#     cat scripts/lib/closing-report-remote.sh \
#         scripts/lib/host-db-lock-remote.sh \
#         scripts/internal/rotate-internal-event-secret-remote.sh;
#   } | ssh <alias> 'sudo -k -S -p "" bash'
#
# The value authenticates the channel between the web container and the
# workers inside the host, so it is made here and never leaves the host: it is
# not on the stream, not in any argument list and never printed.
#
# The env file is never without the line, not even for an instant. A copy is
# written beside it with only that line changed, set to 600 root:root, and
# renamed over it; a rename within one directory replaces the file whole, so a
# reader sees the old file or the new one and nothing between. A file found
# with another mode or owner therefore ends 600 root:root, and a marked warning
# says what it was.
#
# Refuses, changing nothing, an env file without exactly one INTERNAL_EVENT_SECRET
# line: the deploy seeds it, and a file with none or two is not one this run
# can rotate without guessing.
#
# Required shell variable:
#   HOST_ENV_PATH   the host env file

set -euo pipefail

# A deploy rewrites the same file and, as it ends, shreds every copy staged
# beside it, this run's included, so the two never run together.
host_db_lock "secret rotation" || crr_finish

HOST_ENV_PATH="${HOST_ENV_PATH:-}"
if [[ -z "$HOST_ENV_PATH" || ! -f "$HOST_ENV_PATH" ]]; then
  crr_error "the host env file '${HOST_ENV_PATH}' is not there. Nothing was changed."
  crr_finish
fi

lines="$(grep -c '^INTERNAL_EVENT_SECRET=' "$HOST_ENV_PATH")" || [[ $? == 1 ]]
if [[ "$lines" != 1 ]]; then
  crr_error "${HOST_ENV_PATH} holds ${lines:-no} INTERNAL_EVENT_SECRET line(s), not exactly one. The deploy seeds it; deploy first, then rotate. Nothing was changed."
  crr_finish
fi

# The file's mode and owner as found, because the replacement is always 600
# root:root: a file that was anything else is changed by this run, and the
# report says so rather than changing it silently.
mode_before="$(stat -c '%a %U:%G' "$HOST_ENV_PATH")" || mode_before="unreadable"

# Beside the env file, so the rename below stays within one filesystem and is
# atomic. Removed by the trap however the run ends; once renamed it is gone.
env_tmp="$(mktemp "${HOST_ENV_PATH%/*}/.env.tmp.XXXXXX")"
trap 'shred -u "$env_tmp" 2>/dev/null || rm -f "$env_tmp"' EXIT
# A signal ends the run through the EXIT trap, never through bash's own
# fatal-signal handling, where a second signal can cut the cleanup short.
trap "trap '' HUP INT TERM; exit 129" HUP
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
chmod 600 "$env_tmp"
chown root:root "$env_tmp"

# Captured by command substitution, so the value never reaches an argument list.
new_secret="$(openssl rand -hex 32)" || new_secret=""
if [[ ! "$new_secret" =~ ^[0-9a-f]{64}$ ]]; then
  new_secret=""
  crr_error "openssl did not give a 64-character hex value. Nothing was changed."
  crr_finish
fi
old_line="$(grep '^INTERNAL_EVENT_SECRET=' "$HOST_ENV_PATH")"
if [[ "$old_line" == "INTERNAL_EVENT_SECRET=${new_secret}" ]]; then
  new_secret=""
  crr_error "the new value equals the old one. Nothing was changed."
  crr_finish
fi
old_line=""

# Every line copied as it is, the one line replaced. printf is a builtin, so
# the value is written without reaching any argument list.
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" == INTERNAL_EVENT_SECRET=* ]]; then
    printf 'INTERNAL_EVENT_SECRET=%s\n' "$new_secret"
  else
    printf '%s\n' "$line"
  fi
done < "$HOST_ENV_PATH" > "$env_tmp"

# Proved before it replaces anything: the copy carries the new line once, and
# every other line exactly as the file had it. Compared quietly, and the new
# line in the shell rather than with a tool, so nothing of either file is
# printed and the value reaches no argument list.
carried=0
while IFS= read -r line; do
  if [[ "$line" == "INTERNAL_EVENT_SECRET=${new_secret}" ]]; then
    carried=$((carried + 1))
  fi
done < "$env_tmp"
if [[ "$(grep -c '^INTERNAL_EVENT_SECRET=' "$env_tmp")" != 1 ]] \
   || (( carried != 1 )) \
   || ! cmp -s <(grep -v '^INTERNAL_EVENT_SECRET=' "$HOST_ENV_PATH") <(grep -v '^INTERNAL_EVENT_SECRET=' "$env_tmp"); then
  new_secret=""
  crr_error "the rewritten copy of ${HOST_ENV_PATH} did not match the file with only the one line changed. Nothing was changed."
  crr_finish
fi
new_secret=""

mv -f "$env_tmp" "$HOST_ENV_PATH"

mode="$(stat -c '%a %U:%G' "$HOST_ENV_PATH")" || mode="unreadable"
if [[ "$mode" != "600 root:root" ]]; then
  crr_error "${HOST_ENV_PATH} holds the new value but reads '${mode}', not 600 root:root."
elif [[ "$mode_before" != "600 root:root" ]]; then
  crr_warn "${HOST_ENV_PATH} was '${mode_before}' before this run and is now 600 root:root; anything on the host that opened it under the old mode or owner no longer can."
fi
echo "    INTERNAL_EVENT_SECRET replaced in ${HOST_ENV_PATH} (the value is not shown)"
crr_finish
