#!/usr/bin/env bash
# scripts/lib/delegation-converged.sh
#
# The wait every step that validates against the footbag.org zone takes after
# the nameservers move: the custom-domain and ses-domain stages of
# production-cutover.sh, and the sender move in ses-sender-cutover.sh.
#
# Certificate and SES validation read the nameserver set resolvers cache: the
# registry's delegation lifetime (3600 seconds) plus the legacy zone's own NS
# lifetime (86400), so 90000 seconds after the delegation converged every
# resolver reads Route 53. Validated earlier, a certificate apply hangs and SES
# can abandon the domain. The convergence time is the one the cutover log's
# zone-move section records, in UTC as YYYY-MM-DDTHH:MMZ; the delegation itself
# is then checked live against a public resolver.
#
# Sourced, never run. Callers are on the closing-report library: each check
# refuses through cr_die, saying "Nothing was changed.", because each runs
# before its caller changes anything.

DELEGATION_WAIT_SECONDS=90000
DELEGATION_RESOLVER="8.8.8.8"

# cutover_log_value <log-path> <row-prefix> <section>
#
# The Value cell of the row whose first cell starts with <row-prefix>, inside
# the cutover log section headed "### <section>."; exit 1 when no such row.
cutover_log_value() {
  awk -v want="$2" -v head="### ${3}." '
    index($0, head) == 1 { inside = 1; next }
    inside && /^#/ { inside = 0 }
    inside && /^[|]/ {
      split($0, cell, "|")
      r = cell[2]; gsub(/^[ \t]+|[ \t]+$/, "", r)
      if (index(r, want) == 1) { v = cell[3]; gsub(/^[ \t]+|[ \t]+$/, "", v); print v; found = 1; exit }
    }
    END { if (!found) exit 1 }
  ' "$1"
}

# delegation_wait_over <log-path> <what-waits> <now-epoch>
#
# Refuses unless the cutover log's "Delegation converged" time (zone-move
# section 4a) is a real UTC time at least DELEGATION_WAIT_SECONDS old.
# <what-waits> names the step in the refusal ("the ses-domain stage").
delegation_wait_over() {
  local log="$1" what="$2" now="$3" cell converged age
  [[ -f "$log" ]] \
    || cr_die "no cutover log at ${log}: ${what} reads the delegation's convergence time there, and the private operations checkout is missing. Nothing was changed."
  cell="$(cutover_log_value "$log" "Delegation converged" 4a)" \
    || cr_die "the cutover log's zone-move section has no 'Delegation converged' row. Nothing was changed."
  [[ "$cell" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$ ]] \
    || cr_die "the cutover log's 'Delegation converged' row reads '${cell:-<empty>}', not a UTC time written as YYYY-MM-DDTHH:MMZ, so how long ago the delegation converged is unknown. Nothing was changed."
  converged="$(date -u -d "$cell" +%s)" \
    || cr_die "the cutover log's 'Delegation converged' time '${cell}' is not a real time. Nothing was changed."
  age=$(( now - converged ))
  (( age >= 0 )) \
    || cr_die "the cutover log's 'Delegation converged' time ${cell} is in the future. Nothing was changed."
  if (( age < DELEGATION_WAIT_SECONDS )); then
    cr_die "the delegation converged at ${cell}, ${age} seconds ago; ${what} waits ${DELEGATION_WAIT_SECONDS} seconds (25 hours) for every resolver's cached nameserver set to expire, so it can run from $(date -u -d "@$(( converged + DELEGATION_WAIT_SECONDS ))" +%FT%RZ). Nothing was changed."
  fi
  echo "  delegation converged: ${cell}, ${age} seconds ago"
}

# delegation_points_at_zone <what-waits> <dig-bin> <zone-ns-json>
#
# Refuses unless the public resolver names exactly the Route 53 zone's own
# nameservers for footbag.org. <zone-ns-json> is Terraform's
# route53_name_servers output, read with -json.
delegation_points_at_zone() {
  local what="$1" dig_bin="$2" zone_json="$3" zone_ns delegated rc=0
  zone_ns="$(jq -r 'if type == "array" then .[] else empty end' <<<"$zone_json" \
    | tr '[:upper:]' '[:lower:]' | sed -E 's/\.$//' | LC_ALL=C sort -u)"
  [[ -n "$zone_ns" ]] || cr_die "Terraform reports no name servers for the footbag.org zone. Nothing was changed."
  delegated="$("$dig_bin" +short +tries=3 +time=3 "@${DELEGATION_RESOLVER}" footbag.org NS)" || rc=$?
  [[ "$rc" == 0 ]] \
    || cr_die "could not ask ${DELEGATION_RESOLVER} who serves footbag.org (dig exit ${rc}: ${delegated}). Nothing was changed."
  delegated="$(sed '/^$/d' <<<"$delegated" | tr '[:upper:]' '[:lower:]' | sed -E 's/\.$//' | LC_ALL=C sort -u)"
  if [[ "$delegated" != "$zone_ns" ]]; then
    cr_error "${DELEGATION_RESOLVER} names $(paste -sd ' ' - <<<"${delegated:-nothing}") for footbag.org; the zone's own are $(paste -sd ' ' - <<<"$zone_ns")"
    cr_die "footbag.org is not delegated to the Route 53 zone, so ${what} cannot validate against it. Nothing was changed."
  fi
  echo "  footbag.org is delegated to the Route 53 zone (${DELEGATION_RESOLVER} agrees)"
}
