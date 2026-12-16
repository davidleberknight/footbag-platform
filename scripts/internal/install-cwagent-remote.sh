#!/usr/bin/env bash
# Root-side body of scripts/install-cwagent-staging.sh.
#
# Invoked via:
#   { printf '%s\n' "$SUDO_PASS";
#     printf 'CWAGENT_AKID=%q\n' "$AKID";
#     printf 'CWAGENT_SAK=%q\n' "$SAK";
#     printf 'CWAGENT_VERSION=%q\n' "$VERSION";
#     printf 'CWAGENT_URL=%q\n' "$URL";
#     printf 'CWAGENT_SHA256=%q\n' "$SHA256";
#     cat scripts/lib/closing-report-remote.sh scripts/internal/install-cwagent-remote.sh;
#   } | ssh REMOTE 'sudo -k -S -p "" bash'
#
# (The first printf sends exactly one password line, which sudo -S consumes; a
# bare cat of the operator's credential file would forward every line of it and
# bash would run any second line as root. The other printf lines emit shell
# variable assignments; the final cat appends the report library and this body.
# bash inherits everything after the password line and runs the assignments and
# this body as root.)
#
# The caller sends scripts/lib/closing-report-remote.sh on the same stream just
# ahead of this body, because a body arriving on stdin cannot source anything.
# Every warning and error this half meets is marked with crr_warn or crr_error,
# so it lands in the caller's own closing report rather than in a list printed
# here that the operator has to find above the caller's last line; crr_finish
# ends the run, non-zero when any was an error. The half keeps its own traps:
# the caller's library is not on this host, and the cleanup registry below is
# what removes the secret key's temp file on an interrupt.
#
# Required shell variables (provided by the caller's prepended assignments):
#   CWAGENT_AKID     AWS access key id for the cwagent IAM user (not with
#                    CWAGENT_KEEP_CREDENTIALS=1, the upgrade, which keeps the
#                    credentials file the host holds and sends no key)
#   CWAGENT_SAK      AWS secret access key for the cwagent IAM user (likewise)
#   CWAGENT_VERSION  the pinned agent version, from ops/tool-versions.env
#   CWAGENT_URL      where that version's package is published
#   CWAGENT_SHA256   the digest the package must match before it is installed
#
# The package is pinned and checked rather than taken from the publisher's
# "latest" address. An unpinned install puts whichever build was current that
# day onto the host, so two hosts built a week apart run different agents, and
# a package nothing compared against a known digest is one a mistaken or
# hostile upload could replace unnoticed. A placeholder or malformed pin is
# refused before anything is downloaded.

set -euo pipefail

# An upgrade keeps the key the host already holds: no key travels, and the
# credentials file is left exactly as it is, so a version bump never turns into
# a rotation nobody asked for.
CWAGENT_KEEP_CREDENTIALS="${CWAGENT_KEEP_CREDENTIALS:-0}"
if [[ "$CWAGENT_KEEP_CREDENTIALS" != "1" ]]; then
  : "${CWAGENT_AKID:?missing CWAGENT_AKID variable in pipe}"
  : "${CWAGENT_SAK:?missing CWAGENT_SAK variable in pipe}"
fi
: "${CWAGENT_VERSION:?missing CWAGENT_VERSION variable in pipe}"
: "${CWAGENT_URL:?missing CWAGENT_URL variable in pipe}"
: "${CWAGENT_SHA256:?missing CWAGENT_SHA256 variable in pipe}"

# Checked here as well as on the workstation, because this body is what
# installs, and a caller that skipped its own check must still not install an
# unverified package.
if [[ "${CWAGENT_VERSION}${CWAGENT_URL}${CWAGENT_SHA256}" == *REPLACE_WITH_* ]]; then
  crr_error "the CloudWatch agent pin is still a placeholder; nothing installed."
  crr_finish
fi
if [[ ! "$CWAGENT_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  crr_error "CWAGENT_SHA256 is not a SHA-256 digest; nothing installed."
  crr_finish
fi

# Operator can override per env; defaults match staging. Production install
# should pass these via env (e.g. INSTANCE_NAME=footbag-production-web
# CWAGENT_PROFILE=footbag-production-cwagent bash install-cwagent-remote.sh).
# Mechanical, follows the env-naming convention documented in DD §7.7.
INSTANCE_NAME="${INSTANCE_NAME:-footbag-staging-web}"
# CWAgent/<environment>, the string each tree's alarms and publisher grant read
# (local.cwagent_namespace); the default is staging's, like the two around it.
NAMESPACE="${CWAGENT_NAMESPACE:-CWAgent/staging}"
CWAGENT_PROFILE="${CWAGENT_PROFILE:-footbag-staging-cwagent}"
# The agent's credentials file. A named test seam, because a test drives this
# body as an ordinary user with no /etc to write; announced, since a run against
# another file proves nothing about the host's.
CWAGENT_CREDS="${CWAGENT_CREDS_FILE:-/etc/amazon-cloudwatch-agent.aws/credentials}"
if [[ -n "${CWAGENT_CREDS_FILE:-}" ]]; then
  echo "SYNTHETIC: CWAGENT_CREDS_FILE='${CWAGENT_CREDS_FILE}' -- this run proves nothing about the estate." >&2
fi
# The agent's tree, and how long the outcome check waits. Test seams, each
# announced, because a run against a stand-in tree or a shortened wait proves
# nothing about the host.
AGENT_DIR="${CWAGENT_AGENT_DIR:-/opt/aws/amazon-cloudwatch-agent}"
VERIFY_TIMEOUT_S="${CWAGENT_VERIFY_TIMEOUT_S:-120}"
[[ -n "${CWAGENT_AGENT_DIR:-}" ]] && echo "SYNTHETIC: CWAGENT_AGENT_DIR='${CWAGENT_AGENT_DIR}' -- this run proves nothing about the estate." >&2
[[ -n "${CWAGENT_VERIFY_TIMEOUT_S:-}" ]] && echo "SYNTHETIC: CWAGENT_VERIFY_TIMEOUT_S='${CWAGENT_VERIFY_TIMEOUT_S}' -- the outcome check's wait is shortened." >&2

# Checked before anything is installed: an upgrade that restarted the agent with
# no credential to publish with would stop the host's metrics.
if [[ "$CWAGENT_KEEP_CREDENTIALS" == "1" ]] \
     && ! grep -qE "^[[:space:]]*\[${CWAGENT_PROFILE}\][[:space:]]*$" "$CWAGENT_CREDS" 2>/dev/null; then
  crr_error "an upgrade keeps the host's credentials, and ${CWAGENT_CREDS} holds no [${CWAGENT_PROFILE}] profile. Nothing installed; give the host a key with --rotate."
  crr_finish
fi

# Write stdin to a destination file via a user-owned tmpfile, then promote
# with `install` (avoids piping secrets to a wrapped command's stdin, which
# can leak when sudo creds are cached).
# The temp file is created restricted, trapped, and shredded rather than
# unlinked. One of its callers writes the AWS secret key: with a plain `rm -f`
# and no trap, an `install` that failed on a full or read-only filesystem, or a
# signal between the write and the promote, left that key sitting in /tmp
# indefinitely. The rule names this function as the shape every privileged writer
# should copy, which is why it is worth getting exactly right here.
# Bash keeps ONE handler per signal, so exactly one handler owns cleanup here and
# everything that creates something to clean up registers it. The previous shape
# had this function install its own EXIT INT TERM handler and then clear all three
# on the way out, which replaced and then discarded the package-directory handler
# the install step sets below: a fresh install left its downloaded package
# directory behind on every run, and an interrupt after the first promoted file
# left it behind with nothing watching. A per-function trap cannot coexist with a
# file-level one; a registry can.
CWAGENT_TMPS=()
cwagent_remote_cleanup() {
  local t
  for t in "${CWAGENT_TMPS[@]+"${CWAGENT_TMPS[@]}"}"; do
    [[ -e "$t" ]] || continue
    # Shredded rather than unlinked: one caller writes the AWS secret key, and an
    # `install` that failed on a full or read-only filesystem leaves the value in
    # the temp file.
    shred -u "$t" 2>/dev/null || rm -f "$t"
  done
  if [[ -n "${tmpdir:-}" && -d "${tmpdir:-}" ]]; then
    rm -rf "$tmpdir"
  fi
  return 0
}
# The interrupt handlers only end the run; the exit that follows runs the one
# cleanup. A handler that cleaned up and returned would let bash carry on from
# the next command, so an interrupted install would go on to write the secret
# key and restart the agent with its temp-file registry already swept.
trap cwagent_remote_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

install_via_tmp() {
  local dest="$1"
  local mode="$2"
  local tmp
  tmp=$(umask 077 && mktemp)
  CWAGENT_TMPS+=("$tmp")
  cat > "$tmp"
  install -m "$mode" -o root -g root "$tmp" "$dest"
  shred -u "$tmp" 2>/dev/null || rm -f "$tmp"
}

echo "=== Pre-flight 1: root fstype ==="
fstype=$(findmnt -no FSTYPE /)
echo "  Root fstype: ${fstype}"
if [[ "${fstype}" != "xfs" ]]; then
  crr_warn "root fstype is ${fstype}, not xfs; the disk alarm's fstype dimension in cloudwatch.tf must match before enable_cwagent_alarms = true."
fi

echo
echo "=== Pre-flight 2: IMDS instance-id (informational) ==="
token=$(curl -sf -X PUT 'http://169.254.169.254/latest/api/token' -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' || true)
if [[ -n "${token}" ]]; then
  imds_id=$(curl -sf -H "X-aws-ec2-metadata-token: ${token}" http://169.254.169.254/latest/meta-data/instance-id || echo 'UNKNOWN')
else
  imds_id=$(curl -sf http://169.254.169.254/latest/meta-data/instance-id || echo 'UNKNOWN')
fi
echo "  IMDS instance-id: ${imds_id}"
if [[ "$imds_id" == UNKNOWN || -z "$imds_id" ]]; then
  crr_warn "the instance metadata service did not answer; the instance id is unknown."
fi

echo
echo "=== Step 1: install amazon-cloudwatch-agent ${CWAGENT_VERSION} (rpm) ==="
# The version the installed agent reports about itself, which is the string the
# publisher files the package under. Empty when no agent is installed.
installed_version=""
if rpm -q amazon-cloudwatch-agent >/dev/null 2>&1; then
  installed_version="$("${AGENT_DIR}/bin/amazon-cloudwatch-agent-ctl" -a status 2>/dev/null \
    | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | grep -oE '"[^"]+"$' | tr -d '"' || true)"
fi
if [[ -n "$installed_version" && "$installed_version" == "$CWAGENT_VERSION" ]]; then
  echo "  Already installed at the pinned version: ${installed_version}"
else
  [[ -n "$installed_version" ]] && echo "  Installed version ${installed_version} is not the pinned ${CWAGENT_VERSION}; replacing it."
  # No trap of its own: the file-level handler above removes this directory, and a
  # second handler here would replace that one rather than add to it.
  tmpdir=$(mktemp -d)
  curl -fsSL "$CWAGENT_URL" -o "${tmpdir}/amazon-cloudwatch-agent.rpm"
  # The digest decides, before the package manager sees the file. A mismatch
  # leaves whatever agent was already there untouched.
  if ! printf '%s  %s\n' "$CWAGENT_SHA256" "${tmpdir}/amazon-cloudwatch-agent.rpm" \
       | sha256sum -c --quiet - >/dev/null 2>&1; then
    crr_error "the downloaded agent package does not match the pinned SHA-256; nothing installed. pinned: ${CWAGENT_SHA256}; downloaded: $(sha256sum "${tmpdir}/amazon-cloudwatch-agent.rpm" | cut -d' ' -f1)"
    crr_finish
  fi
  echo "  Package matches the pinned SHA-256."
  # install takes a newer package over an older one; downgrade covers a pin
  # moved backwards, which install alone refuses.
  dnf install -y "${tmpdir}/amazon-cloudwatch-agent.rpm" \
    || dnf downgrade -y "${tmpdir}/amazon-cloudwatch-agent.rpm"
fi

echo
# aggregation_dimensions states the dimension sets this host publishes on,
# rather than leaving them to be whatever tags the installed agent build happens
# to attach. Newer builds add a telegraf `host` tag that older ones did not, and
# an alarm binds to one exact dimension set, so an agent upgrade would otherwise
# unbind every host alarm silently. The three sets listed are exactly what the
# alarms in each environment's cloudwatch.tf match on: cpu-total for processor,
# path plus filesystem type for disk, the container name for the readings the
# container monitor sends, and the empty set for memory and the monitor's
# heartbeat. The host-tagged originals are still published alongside them.
#
# Only the three measurements the alarms and the dashboard read are collected,
# plus the container monitor's readings, which arrive on the StatsD input. That
# input listens on the loopback address only: the containers reach the host on
# its bridge address, never on loopback, so nothing inside them can send it a
# reading. Every custom metric is billed, so collecting others would buy
# diagnostic breadth nobody consumes.
#
# There is deliberately no append_dimensions block. fetch-config's translator
# drops it, so an InstanceId declared there never reaches CloudWatch. Keeping
# one would be worse than useless: an agent version that honoured it
# would add a dimension to every metric at once and unbind all three alarms,
# which treat missing data as missing and would then report insufficient data
# for a host that is publishing normally. Hosts are told apart by namespace,
# which is what the alarms scope by.
echo "=== Step 2: write agent JSON config ==="
install -d -m 0755 -o root -g root "${AGENT_DIR}/etc"
install_via_tmp "${AGENT_DIR}/etc/amazon-cloudwatch-agent.json" 0644 <<JSON
{
  "agent": {
    "region": "us-east-1",
    "metrics_collection_interval": 60,
    "logfile": "/opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log"
  },
  "metrics": {
    "namespace": "$NAMESPACE",
    "aggregation_dimensions": [["cpu"], ["path", "fstype"], ["container"], []],
    "metrics_collected": {
      "statsd": {
        "service_address": "127.0.0.1:8125",
        "metrics_collection_interval": 60,
        "metrics_aggregation_interval": 60
      },
      "cpu": {
        "measurement": ["usage_active"],
        "totalcpu": true
      },
      "mem": {
        "measurement": ["mem_used_percent"]
      },
      "disk": {
        "measurement": ["used_percent"],
        "resources": ["/"],
        "drop_device": true
      }
    }
  }
}
JSON

echo
echo "=== Step 3: dedicated credentials file + common-config.toml ==="
install -d -m 0700 -o root -g root /etc/amazon-cloudwatch-agent.aws
if [[ "$CWAGENT_KEEP_CREDENTIALS" == "1" ]]; then
  echo "  Upgrade: ${CWAGENT_CREDS} kept as it is."
else
install_via_tmp "$CWAGENT_CREDS" 0600 <<CREDS
[$CWAGENT_PROFILE]
aws_access_key_id = $CWAGENT_AKID
aws_secret_access_key = $CWAGENT_SAK
CREDS
fi

install_via_tmp "${AGENT_DIR}/etc/common-config.toml" 0644 <<CC
[credentials]
   shared_credential_file = "/etc/amazon-cloudwatch-agent.aws/credentials"
   shared_credential_profile = "$CWAGENT_PROFILE"
CC

echo
echo "=== Step 3b: install logrotate config ==="
install_via_tmp /etc/logrotate.d/amazon-cloudwatch-agent 0644 <<'LR'
/opt/aws/amazon-cloudwatch-agent/logs/*.log {
    daily
    rotate 4
    size 10M
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
LR
if logrotate_out="$(logrotate --debug /etc/logrotate.d/amazon-cloudwatch-agent 2>&1)"; then
  echo "  logrotate config installed and validated."
else
  crr_warn "logrotate validation of /etc/logrotate.d/amazon-cloudwatch-agent failed: $(printf '%s\n' "$logrotate_out" | tail -n 1)"
fi

echo
echo "=== Step 3c: the drop-in directory holds nothing but this config ==="
# The service's start wrapper translates the JSON above together with every file
# in the drop-in directory, and a drop-in that disagrees with it stops the
# translator outright ("Different values are specified for cpu"), so the agent
# never starts. The one drop-in this installer recognises is the copy the
# agent's fetch-config writes from the JSON above, named after it, which a host
# may still hold from a fetch-config that once succeeded; it is superseded by
# the JSON just written, so it is removed, and the run says so. Any other
# drop-in was put there by something else, so it is not deleted: the run stops
# before the restart and names it, leaving the running agent as it was.
DROPIN_DIR="${AGENT_DIR}/etc/amazon-cloudwatch-agent.d"
OWN_DROPIN="${DROPIN_DIR}/file_amazon-cloudwatch-agent.json"
foreign_dropins=()
for dropin in "${DROPIN_DIR}"/*; do
  [[ -e "$dropin" ]] || continue
  if [[ "$dropin" == "$OWN_DROPIN" ]]; then
    rm -f "$dropin"
    echo "  Removed the superseded fetch-config copy ${dropin}; the JSON just written replaces it."
  else
    foreign_dropins+=("$dropin")
    crr_error "${dropin} was not written by this installer, and the agent merges every drop-in with this config."
  fi
done
if (( ${#foreign_dropins[@]} )); then
  echo "  VERDICT: FAILED -- a drop-in this installer did not write would be merged into the agent's config." >&2
  echo "  Nothing was deleted and the agent was not restarted. Run scripts/diagnose-cwagent.sh to see what it holds." >&2
  crr_finish
fi

echo
echo "=== Step 4: start the agent on the config just written ==="
# The service's start wrapper translates etc/amazon-cloudwatch-agent.json, the
# file written above, on every start, taking the region from the JSON and the
# credentials from the common-config profile, so a restart is what applies the
# config. The agent's fetch-config is not used: in onPremise mode its config
# downloader reads the region only from AWS_REGION or the credentials profile,
# never from the JSON, so it would refuse this host before translating anything,
# and a fetch-config that did succeed would delete the JSON and leave a drop-in
# copy for the next start to merge. The outcome check below decides the run.

# The outcome check reads only what this start produces: the log from here on,
# and a translated config newer than this marker.
LOG="${AGENT_DIR}/logs/amazon-cloudwatch-agent.log"
TOML="${AGENT_DIR}/etc/amazon-cloudwatch-agent.toml"
log_offset="$(stat -c %s "$LOG" 2>/dev/null || echo 0)"
marker="$(mktemp)"
CWAGENT_TMPS+=("$marker")
started_at="$(date +%s)"

# enable as well as start, so the agent comes back after a reboot. Without it a
# restarted host publishes nothing, and the alarms would report insufficient
# data for a machine that is otherwise perfectly healthy.
systemctl enable amazon-cloudwatch-agent
systemctl restart amazon-cloudwatch-agent

echo
echo "=== Step 5: the agent translated its config and is running ==="
# A running service is not a running agent: the unit starts a wrapper that runs
# the config translator first, and a translator that fails leaves the wrapper
# restarting every minute while the service reads active. So the check waits,
# bounded, for the agent binary itself to be the unit's main process with a
# freshly translated config, and fails at once on a translator error.
new_log() { tail -c +"$((log_offset + 1))" "$LOG" 2>/dev/null || true; }
agent_pid() { systemctl show -p MainPID --value amazon-cloudwatch-agent 2>/dev/null || true; }
agent_cmd() { local pid="$1"; [[ -n "$pid" && "$pid" != 0 ]] && ps -o args= -p "$pid" 2>/dev/null | cut -d' ' -f1; }
verdict="" healthy_pid=""
deadline=$(( $(date +%s) + VERIFY_TIMEOUT_S ))
while (( $(date +%s) < deadline )); do
  # Read from a substitution, not a pipe: under pipefail, grep closing the pipe
  # on its first match would turn a found error into a failed test.
  if grep -qE 'Cannot translate JSON|Return exit error' < <(new_log); then
    verdict="the agent's config translator failed"
    break
  fi
  pid="$(agent_pid)"
  if [[ "$(basename "$(agent_cmd "$pid")" 2>/dev/null)" == amazon-cloudwatch-agent \
        && -s "$TOML" && "$TOML" -nt "$marker" ]]; then
    # Healthy once is not healthy: seen again on the next poll with the same
    # process, so a wrapper that is about to fail cannot pass.
    if [[ "$pid" == "$healthy_pid" ]]; then verdict=ok; break; fi
    healthy_pid="$pid"
  else
    healthy_pid=""
  fi
  sleep 1
done
[[ -n "$verdict" ]] || verdict="the agent was not running with a freshly translated config within ${VERIFY_TIMEOUT_S}s"

running_version="$("${AGENT_DIR}/bin/amazon-cloudwatch-agent-ctl" -a status 2>/dev/null \
  | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | grep -oE '"[^"]+"$' | tr -d '"' || true)"
if [[ "$verdict" == ok && "$running_version" != "$CWAGENT_VERSION" ]]; then
  verdict="the agent reports version ${running_version:-unknown}, not the pinned ${CWAGENT_VERSION}"
fi

# The agent's own error and warning lines since this restart, marked for the
# caller's report: an error the agent logged fails the run even where the outcome
# check above passed, because a running agent that is refusing its writes is not
# an installed one. grep finding nothing is the ordinary case, not a failure.
agent_logged_error=0
while IFS= read -r line; do
  case "$line" in
    *' E! '*) crr_error "agent log: ${line}"; agent_logged_error=1 ;;
    *' W! '*) crr_warn "agent log: ${line}" ;;
  esac
done < <(new_log | grep -E ' (E|W)! ' || [[ $? == 1 ]])

if [[ "$verdict" != ok ]]; then
  crr_error "${verdict}."
  echo "  --- agent log since the restart" >&2
  new_log | tail -n 60 | sed 's/^/  /' >&2
  echo "  --- service" >&2
  systemctl status amazon-cloudwatch-agent --no-pager >&2 || true
  echo "  --- journal" >&2
  journalctl -u amazon-cloudwatch-agent --since "@${started_at}" -n 80 --no-pager >&2 || true
fi

echo
echo "=== Closing report ==="
echo "  pinned version:   ${CWAGENT_VERSION}"
echo "  running version:  ${running_version:-unknown}"
echo "  main process:     $(agent_cmd "$(agent_pid)" || true) (pid $(agent_pid), restarts $(systemctl show -p NRestarts --value amazon-cloudwatch-agent 2>/dev/null || echo unknown))"
echo "  translated config: $(stat -c '%y' "$TOML" 2>/dev/null || echo absent)"
echo "  warnings and errors: each is marked above for the caller's closing report"
if [[ "$verdict" != ok ]]; then
  echo "  VERDICT: FAILED -- ${verdict}. The config and credentials written above were left in place." >&2
  crr_finish
fi
if (( agent_logged_error )); then
  echo "  VERDICT: FAILED -- the agent is running, but logged the error(s) marked above. The config and credentials written above were left in place." >&2
  crr_finish
fi
echo "  VERDICT: translated and running; publishing is not proven by this step."

echo
echo "=== Capture for your local operator AWS specifics ==="
echo "  Host:              ${INSTANCE_NAME}"
echo "  Metric namespace:  ${NAMESPACE}"
echo "  Root fstype:       ${fstype}"
echo "  IMDS instance-id:  ${imds_id}"
echo
echo "Verify from the operator workstation. This is the check that gates arming,"
echo "and the alarms stay disarmed until it passes:"
echo "  scripts/verify-cwagent-metrics.sh --target <env>"
echo
echo "It asks for recent datapoints on the exact dimensions the alarms bind to."
echo "These metrics carry no instance dimension, so a listing filtered on one"
echo "returns nothing even from a healthy host."
crr_finish
