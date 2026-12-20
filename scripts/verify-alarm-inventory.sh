#!/usr/bin/env bash
# verify-alarm-inventory.sh -- read that every production alarm Terraform
# declares exists, has a proof, and reads OK, and that nothing else does.
#
# WHY THIS EXISTS.
#
# The alarm proofs of the readiness sitting end with "every alarm is back to
# OK". Read by eye from the console, or as a count of alarms in ALARM, that
# passes over an alarm that was never created (a gate left off, an apply that
# did not run), over every member of a for_each family but the one looked at,
# and over an alarm created by hand that no one maintains. Here the list comes
# from Terraform's own state, each family expanded to its members, and is
# compared name by name with what CloudWatch holds in each region, and each
# name with the proof table scripts/lib/alarm-proofs.tsv, which says how the
# sitting proves it.
#
# WHAT IT DOES, in order:
#
#   1. Reads every aws_cloudwatch_metric_alarm in the production tree's state,
#      by its alarm name, in the region its ARN names.
#   2. Lists the footbag-<target>- alarms CloudWatch holds in us-east-1 and
#      us-west-2, with their states.
#   3. Fails on an alarm Terraform declares that CloudWatch does not hold, one
#      CloudWatch holds that Terraform does not declare, and one with no row in
#      the proof table or a row naming another region.
#   4. Reads the states again every minute, for up to --wait-minutes, until
#      every alarm reads OK, and fails on each that still does not.
#
# It changes nothing. Exit 0 when everything above holds, 1 otherwise, 2 on a
# usage error.
#
# WHAT IT REFUSES.
#
#   - Any target but production: the proof table covers production's alarms.
#   - A state or alarm listing it cannot read: an unread alarm is not an OK one.
#   - A state that declares no alarm, which is a tree not applied, not a pass.
#
# Usage:
#
#   bash scripts/verify-alarm-inventory.sh --target production
#   bash scripts/verify-alarm-inventory.sh --target production --wait-minutes 30
#
# Flags:
#   --target production     required; never defaulted.
#   --wait-minutes <n>      read the states again for up to n minutes until
#                           every alarm reads OK (0, one read).
#
# Test seams (CI only; operators never set these), each announced on stderr:
# VERIFY_ALARM_INVENTORY_AWS_BIN and VERIFY_ALARM_INVENTORY_TERRAFORM_BIN
# replace the two tools; VERIFY_ALARM_INVENTORY_POLL_SECS replaces the minute
# between state reads; VERIFY_ALARM_INVENTORY_TABLE replaces the proof table,
# so a table that drifted (two rows for one alarm) can be judged.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

TARGET=""
WAIT_MINUTES=0
REGIONS=(us-east-1 us-west-2)
TABLE="${VERIFY_ALARM_INVENTORY_TABLE:-${SCRIPT_DIR}/lib/alarm-proofs.tsv}"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --wait-minutes) WAIT_MINUTES="${2:-}"; shift 2 || { cr_error "--wait-minutes requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" production || exit 2
[[ "$WAIT_MINUTES" =~ ^[0-9]+$ ]] \
  || { cr_error "--wait-minutes must be a whole number, not '${WAIT_MINUTES}'"; exit 2; }

AWS_BIN="${VERIFY_ALARM_INVENTORY_AWS_BIN:-aws}"
TF_BIN="${VERIFY_ALARM_INVENTORY_TERRAFORM_BIN:-terraform}"
POLL_SECS="${VERIFY_ALARM_INVENTORY_POLL_SECS:-60}"
for seam in VERIFY_ALARM_INVENTORY_AWS_BIN VERIFY_ALARM_INVENTORY_TERRAFORM_BIN VERIFY_ALARM_INVENTORY_POLL_SECS VERIFY_ALARM_INVENTORY_TABLE; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ ]] || { cr_error "the poll interval must be a whole number of seconds, not '${POLL_SECS}'"; exit 2; }
[[ -r "$TABLE" ]] || cr_die "the proof table ${TABLE} is missing"

aws_profile_ensure || cr_die "no AWS identity is available for the reads"

ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
said() { tail -n 1 "$ERR_FILE"; }

# ── 1. What Terraform declares ───────────────────────────────────────────────
# Lines of "<region>\t<name>". The region is read from each alarm's ARN, since
# the state names no provider alias.
json="$("$TF_BIN" -chdir="${REPO_ROOT}/terraform/${TARGET}" show -json </dev/null 2>"$ERR_FILE")" \
  || cr_die "could not read the ${TARGET} Terraform state: $(said)"
declared="$(jq -r '[.values.root_module? // {} | recurse(.child_modules[]?) | .resources[]?
    | select(.mode == "managed" and .type == "aws_cloudwatch_metric_alarm")
    | .values | "\(.arn | split(":")[3])\t\(.alarm_name)"] | .[]' <<<"$json" 2>"$ERR_FILE" | LC_ALL=C sort)" \
  || cr_die "could not read the alarms from the ${TARGET} Terraform state: $(said)"
[[ -n "$declared" ]] || cr_die "the ${TARGET} Terraform state declares no alarm: the tree has not been applied"

# ── 2. What CloudWatch holds ─────────────────────────────────────────────────
# Lines of "<region>\t<name>\t<state>".
read_live() {
  local region out all=""
  for region in "${REGIONS[@]}"; do
    out="$("$AWS_BIN" cloudwatch describe-alarms --region "$region" \
        --alarm-name-prefix "footbag-${TARGET}-" \
        --query 'MetricAlarms[].[AlarmName,StateValue]' --output text </dev/null 2>"$ERR_FILE")" \
      || { LIVE_ERR="the ${region} alarms could not be listed: $(said)"; return 1; }
    all+="$(awk -v r="$region" 'NF { print r "\t" $1 "\t" $2 }' <<<"$out")"$'\n'
  done
  LIVE="$(sed '/^$/d' <<<"$all" | LC_ALL=C sort)"
}
LIVE=""
LIVE_ERR=""
read_live || cr_die "$LIVE_ERR"
live_names="$(cut -f1,2 <<<"$LIVE" | sed '/^$/d' | LC_ALL=C sort)"

# ── 3. The lists compared, and each name with its proof ──────────────────────
missing="$(LC_ALL=C comm -23 <(printf '%s\n' "$declared") <(printf '%s\n' "$live_names"))"
extra="$(LC_ALL=C comm -13 <(printf '%s\n' "$declared") <(printf '%s\n' "$live_names") | sed '/^$/d')"
while IFS=$'\t' read -r region name; do
  [[ -n "$name" ]] && cr_error "${name} (${region}) is declared in Terraform but CloudWatch does not hold it: apply the ${TARGET} tree"
done <<<"$missing"
while IFS=$'\t' read -r region name; do
  [[ -n "$name" ]] && cr_error "${name} (${region}) is in CloudWatch but Terraform does not declare it: an alarm no one maintains"
done <<<"$extra"

# proof_row <name>: the table rows matching the name, an exact name or a
# prefix ending in *, as "<region>\t<proof>" lines.
proof_rows() {
  awk -F'\t' -v n="$1" '
    /^#/ || NF < 3 { next }
    { p = $1
      if (p ~ /\*$/) { p = substr(p, 1, length(p) - 1); hit = (substr(n, 1, length(p)) == p) }
      else hit = (n == p)
      if (hit) print $2 "\t" $3 }' "$TABLE"
}
unproved=0
while IFS=$'\t' read -r region name; do
  [[ -n "$name" ]] || continue
  rows="$(proof_rows "$name")"
  count="$(sed '/^$/d' <<<"$rows" | wc -l)"
  if (( count != 1 )); then
    cr_error "${name} has ${count} rows in the proof table, not one: say how the sitting proves it"
    unproved=$(( unproved + 1 ))
  elif [[ "$(cut -f1 <<<"$rows")" != "$region" ]]; then
    cr_error "${name}'s proof row names $(cut -f1 <<<"$rows"), but Terraform declares it in ${region}"
    unproved=$(( unproved + 1 ))
  fi
done <<<"$declared"

declared_count="$(wc -l <<<"$declared")"
live_count="$(sed '/^$/d' <<<"$live_names" | wc -l)"
echo "== Terraform declares ${declared_count} alarm(s); CloudWatch holds ${live_count} footbag-${TARGET}- alarm(s)"
[[ -z "$(sed '/^$/d' <<<"$missing$extra")" ]] \
  && cr_proved "the ${declared_count} alarms Terraform declares are the ${live_count} CloudWatch holds, name for name in each region"
(( unproved == 0 )) && cr_proved "every declared alarm has one proof row, in its own region"

# ── 4. Every alarm OK ────────────────────────────────────────────────────────
not_ok() { awk -F'\t' 'NF && $3 != "OK" { print $1 "\t" $2 "\t" $3 }' <<<"$LIVE"; }
deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
while [[ -n "$(not_ok)" ]] && (( $(date +%s) < deadline )); do
  echo "== $(not_ok | wc -l) alarm(s) not yet OK; reading again in ${POLL_SECS}s"
  sleep "$POLL_SECS"
  read_live || cr_die "$LIVE_ERR"
done
bad="$(not_ok)"
if [[ -z "$bad" ]]; then
  cr_proved "all ${live_count} footbag-${TARGET}- alarms read OK"
else
  while IFS=$'\t' read -r region name state; do
    cr_error "${name} (${region}) reads ${state}, not OK$( (( WAIT_MINUTES > 0 )) && printf ', after %s minutes' "$WAIT_MINUTES")"
  done <<<"$bad"
fi
cr_finish
