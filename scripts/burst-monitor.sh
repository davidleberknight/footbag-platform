#!/usr/bin/env bash
# scripts/burst-monitor.sh -- the host's CPU burst capacity, published for the
# CloudWatch alarm that watches it (host-side).
#
# WHY THIS EXISTS.
#
# A Lightsail instance is burstable: once its burst allowance is spent it runs
# at its baseline CPU, where the site slows and a heavy job (an encode, a
# restore, a deploy's build) crawls and times out. A freshly built instance
# starts with almost none. Lightsail reports the allowance as
# BurstCapacityPercentage, but only through its own API: it does not reach
# CloudWatch, so no CloudWatch alarm can watch it and nothing would say the
# allowance was running out. This script reads it every five minutes and
# publishes it to the environment's own CloudWatch namespace, where the
# burst-capacity alarm watches it through the same alarm topics as every other
# alarm.
#
# WHAT IT DOES, in order:
#
#   1. Reads this host's Lightsail instance name from Parameter Store
#      (/footbag/<env>/app/lightsail_instance_name), which Terraform writes.
#      The host cannot work it out for itself, and a restore names its new
#      instance afresh, so it is read on every run rather than stored.
#   2. Reads the instance's BurstCapacityPercentage over the last half hour,
#      at Lightsail's five-minute grain, and takes the newest datapoint.
#   3. Publishes that figure as BurstCapacityPercentage in Footbag/<env>.
#
# It touches nothing on the host: no database, no backup, no container.
#
# WHAT IT REFUSES.
#
#   - A host whose environment file records no FOOTBAG_ENV: a reading
#     published under no environment reaches no alarm.
#   - To publish anything when a read fails or Lightsail has no reading in the
#     window. The alarm treats missing data as unknown, which is the truth; a
#     guessed figure is not.
#
# Exit 0 when the reading was published, 1 otherwise, with the reason on the
# journal through the closing report.
#
# Invoked by ops/systemd/footbag-burst-monitor.timer every 5 minutes, the grain
# Lightsail reports at. Uses the aws CLI with the host's assumed-role chain in
# /root/.aws, as the backup does.
#
# Env (from /srv/footbag/env via the systemd unit):
#   FOOTBAG_ENV   which environment this host is (Footbag/${FOOTBAG_ENV})
#   AWS_PROFILE   the profile that assumes the application's runtime role
#   AWS_REGION    where the instance, the parameter and the metric live
#
# Test seams (each says on stderr when in use):
#   FOOTBAG_BURST_AWS_BIN  the aws CLI
#   FOOTBAG_BURST_NOW      the current time, in epoch seconds
set -euo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

seam() {
  local name="$1" value="$2"
  [[ -n "$value" ]] && echo "burst-monitor: test seam ${name} in use: ${value}" >&2
  return 0
}
seam FOOTBAG_BURST_AWS_BIN "${FOOTBAG_BURST_AWS_BIN:-}"
seam FOOTBAG_BURST_NOW "${FOOTBAG_BURST_NOW:-}"

AWS_BIN="${FOOTBAG_BURST_AWS_BIN:-aws}"
NOW="${FOOTBAG_BURST_NOW:-$(date +%s)}"
ENV_NAME="${FOOTBAG_ENV:-}"
REGION_ARGS=()
[[ -n "${AWS_REGION:-}" ]] && REGION_ARGS=(--region "$AWS_REGION")

[[ "$ENV_NAME" =~ ^[a-z]+$ ]] \
  || cr_die "FOOTBAG_ENV is '${ENV_NAME}', not an environment name, so there is no namespace to publish to; nothing was read or published"

# Every AWS call is bounded, so a hung connection fails this run and leaves the
# timer free for the next one instead of holding the unit until its own limit.
AWS_TIMEOUT_SECS=60
aws_call() {
  timeout --foreground --kill-after=10 "$AWS_TIMEOUT_SECS" "$AWS_BIN" "$@" </dev/null
}
ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
aws_said() { tail -n 1 "$ERR_FILE"; }

PARAM="/footbag/${ENV_NAME}/app/lightsail_instance_name"
instance="$(aws_call ssm get-parameter "${REGION_ARGS[@]}" --name "$PARAM" \
    --query Parameter.Value --output text 2>"$ERR_FILE")" \
  || cr_die "could not read the instance name from ${PARAM}, so nothing was published: $(aws_said)"
[[ "$instance" =~ ^[A-Za-z0-9._-]+$ ]] \
  || cr_die "${PARAM} holds '${instance}', not an instance name, so nothing was published"

end="$(date -u -d "@${NOW}" +%Y-%m-%dT%H:%M:%SZ)"
start="$(date -u -d "@$(( NOW - 1800 ))" +%Y-%m-%dT%H:%M:%SZ)"
# Text output, one line per datapoint: timestamp then average. The listing is
# not promised in time order; ISO times sort as text, so the last is newest.
points="$(aws_call lightsail get-instance-metric-data "${REGION_ARGS[@]}" \
    --instance-name "$instance" --metric-name BurstCapacityPercentage \
    --period 300 --unit Percent --statistics Average \
    --start-time "$start" --end-time "$end" \
    --query 'metricData[].[timestamp,average]' --output text 2>"$ERR_FILE")" \
  || cr_die "could not read the burst capacity of ${instance}, so nothing was published: $(aws_said)"
# A period still filling is listed with no average, which the CLI prints as
# None; the newest point that carries a reading is the one to publish.
latest="$(sort <<<"$points" | awk 'NF == 2 && $2 ~ /^[0-9]+(\.[0-9]+)?$/ { last = $2 } END { print last }')"
[[ "$latest" =~ ^[0-9]+(\.[0-9]+)?$ ]] \
  || cr_die "${instance} reported no burst capacity between ${start} and ${end}, so nothing was published"

aws_call cloudwatch put-metric-data "${REGION_ARGS[@]}" \
    --namespace "Footbag/${ENV_NAME}" --metric-name BurstCapacityPercentage \
    --value "$latest" --unit Percent >/dev/null 2>"$ERR_FILE" \
  || cr_die "the burst capacity of ${instance} (${latest}%) was not published: $(aws_said)"

cr_proved "${instance} burst capacity ${latest}% published to Footbag/${ENV_NAME}"
cr_finish
