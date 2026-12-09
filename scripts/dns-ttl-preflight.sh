#!/usr/bin/env bash
# scripts/dns-ttl-preflight.sh -- the T-48h DNS TTL gate before the apex/www flip.
#
# The zone is served by Route 53 and the operator applies every record there
# through Terraform; no DNS action at the cutover belongs to anyone else.
#
# This script OBSERVES and never writes. The gate it serves asks for the 60-second
# TTL on the apex and www to be seen coming out of the authoritative nameservers
# 48 hours before the freeze, with the value recorded, so that the previously
# cached TTL has certainly expired before the records change. Terraform already
# sets that TTL, in both the legacy-mirror state and the alias state, precisely so
# there is no separate drop step to forget -- which is why lowering it here would
# be a second writer for a value Terraform owns, and the collision between a
# hand-applied record and the apply that follows it is the failure the whole
# records-actor posture exists to prevent.
#
#   --phase handover   verify the apex and www TTL as served by the zone's own
#                      nameservers, ahead of the flip at the write-freeze.
#                      Default records: "footbag.org.,www.footbag.org.".
#
# This reads A/AAAA only: the apex and www are the names the flip changes.
#
# The zone is the production Route 53 zone, and both what it holds and who
# serves it are read from production Terraform's outputs: route53_zone_id for
# the record sets, route53_name_servers for the servers asked. Nothing names
# the zone or its servers by environment variable, so a run cannot be pointed
# at a zone other than the one Terraform manages.
#
# Optional:
#   FOOTBAG_DNS_ZONE                 Zone apex (default: footbag.org)
#   FOOTBAG_LEGACY_RECORDS           Comma-separated record names, trailing dot,
#                                    overriding the per-phase default
#   FOOTBAG_DNS_TTL_SECONDS          TTL the gate requires (default: 60)
#   --mock                           Skip every lookup; emit SKIPPED so the
#                                    aggregator can be exercised without network
#
# Test seam (CI only; operators never set it), announced on stderr:
# TF_OUTPUT_BIN replaces terraform for the two output reads.
#
# Exits non-zero when a required TTL is not observed, or a lookup cannot be made.
# Every failure is also listed in the closing report at the end of the run
# (scripts/lib/closing-report.sh), with the tool's own message where a tool
# failed; the GATE: and observed: lines on stdout are what the pre-cutover
# checklist and the cutover log read, and stay as they are.

set -euo pipefail

# Resolved before the move to the repository root below, while this script's own
# path still resolves however it was invoked.
SCRIPT_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_LIB}/closing-report.sh"
cd "$(dirname "$0")/.."

MOCK=0
PHASE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mock) MOCK=1; shift ;;
    --phase)
      [[ $# -ge 2 ]] || { cr_error "--phase needs a value: handover"; exit 2; }
      PHASE="$2"; shift 2 ;;
    *) cr_error "unknown arg: $1"; exit 2 ;;
  esac
done

case "${PHASE}" in
  handover) DEFAULT_RECORDS="footbag.org.,www.footbag.org." ;;
  *) cr_error "--phase handover is required (it is the only phase: the apex/www TTL ahead of the operator's flip on Route 53)"; exit 2 ;;
esac

if [[ "${MOCK}" -eq 1 ]]; then
  # Deliberately not the word PASS. The aggregator harvests the last GATE: line
  # for its summary, so a mock run reporting PASS puts a pass in a checklist that
  # performed no lookup -- and the sentence disclaiming it is inside the same line
  # nobody reads twice. SKIPPED cannot be mistaken for evidence. Not proven
  # rather than a warning: mock mode is what the caller asked for, and the
  # checklist that runs it lists the skipped gate itself.
  printf 'GATE: DNS-TTL SKIPPED: mock mode (no lookup performed; proves nothing about the zone)\n'
  cr_unproved "the apex and www TTL: mock mode performed no lookup"
  cr_finish
fi

ZONE="${FOOTBAG_DNS_ZONE:-footbag.org}"
RECORDS="${FOOTBAG_LEGACY_RECORDS:-${DEFAULT_RECORDS}}"
TTL="${FOOTBAG_DNS_TTL_SECONDS:-60}"

[[ "${TTL}" =~ ^[0-9]+$ ]] \
  || cr_die "FOOTBAG_DNS_TTL_SECONDS must be a whole number of seconds, got '${TTL}'"

# python3 reads the zone's record sets below; without it every record would
# read as unreadable rather than the missing tool being named.
for tool in dig aws python3; do
  command -v "${tool}" >/dev/null 2>&1 || cr_die "${tool} not found in PATH"
done

# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from. The zone read below is what needs
# it, and an observation that reports "no records" because nothing could
# authenticate would read as a zone that is not ready.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_LIB}/aws-profile.sh"
aws_profile_ensure || cr_die "no AWS identity could be established for the zone read; the reason is printed above"

if [[ -n "${TF_OUTPUT_BIN:-}" ]]; then
  echo "SYNTHETIC: TF_OUTPUT_BIN='${TF_OUTPUT_BIN}' -- this run proves nothing about the estate." >&2
fi
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_LIB}/terraform-output.sh"
TF_DIR="terraform/production"

# The zone Terraform manages, by its own output, so the record sets read below
# are the ones the flip will change.
if ! tf_output_read "${TF_DIR}" route53_zone_id || [[ -z "${TF_OUTPUT_VALUE}" ]]; then
  tf_output_explain "${TF_DIR}" route53_zone_id
  cr_die "could not read route53_zone_id from ${TF_DIR}"
fi
ZONE_ID="${TF_OUTPUT_VALUE}"
[[ "${ZONE_ID}" =~ ^Z[A-Z0-9]+$ ]] \
  || cr_die "route53_zone_id '${ZONE_ID}' read from ${TF_DIR} is not a hosted zone id"

ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "${ERR_FILE}"
# The last line a tool wrote to ERR_FILE, or a note that it wrote none.
tool_said() {
  if [[ -s "${ERR_FILE}" ]]; then tail -n 1 -- "${ERR_FILE}"; else printf 'no message'; fi
}

# The gate says "from the authoritative nameservers", so the zone's own servers,
# as Terraform reports them, are what get asked, not whatever the local resolver
# has cached. Every one of them is asked: a zone with a server that answers
# differently, or does not answer at all, is exactly the condition worth
# catching before the flip rather than during it.
if ! tf_output_read "${TF_DIR}" route53_name_servers --json; then
  tf_output_explain "${TF_DIR}" route53_name_servers
  cr_die "could not read route53_name_servers from ${TF_DIR}"
fi
NS_LIST="$(printf '%s' "${TF_OUTPUT_VALUE}" | python3 -c '
import json, sys
value = json.load(sys.stdin)
if isinstance(value, list):
    print(",".join(str(n).rstrip(".") for n in value if str(n).strip()))
' 2>"${ERR_FILE}")" \
  || cr_die "route53_name_servers read from ${TF_DIR} is not a JSON list: $(tool_said)"

[[ -n "${NS_LIST}" ]] \
  || cr_die "Terraform reports no nameservers for the ${ZONE} zone"

fail=0
observed_any=0

# A failed check: its GATE: line on stdout, which the checklist and the cutover
# log read, and the same failure in this run's closing report.
gate_fail() {
  printf 'GATE: DNS-TTL FAIL: %s\n' "$1"
  cr_error "$1"
  fail=1
}

# What Route 53 holds, as opposed to what it serves. This is the half that dig
# cannot answer: an alias is served as an ordinary address record, so a resolver
# sees a TTL that the alias does not own and cannot be asked to change -- Route 53
# takes it from the target. Saying so is the honest result for a name that has
# already flipped, and it is why reading the API here is worth the call. A
# failure leaves the tool's message in ERR_FILE.
classify_record() {
  local name="$1" rtype="$2" sets
  sets=$(aws route53 list-resource-record-sets \
    --hosted-zone-id "${ZONE_ID}" \
    --query "ResourceRecordSets[?Name=='${name}' && Type=='${rtype}']" \
    --output json 2>"${ERR_FILE}") || return 1
  printf '%s' "${sets}" | python3 -c '
import json, sys

sets = json.load(sys.stdin)
if not sets:
    print("absent")
elif len(sets) > 1:
    # More than one set at one name and type means a routing policy is in play and
    # each set carries its own TTL. Reporting it beats picking the first and
    # calling the name verified.
    print("multiple %d" % len(sets))
elif "AliasTarget" in sets[0]:
    print("alias")
else:
    print("simple %s" % sets[0].get("TTL", "none"))
' 2>"${ERR_FILE}"
}

IFS=',' read -ra REC_LIST <<< "${RECORDS}"
IFS=',' read -ra NS_ARR <<< "${NS_LIST}"

for rec in "${REC_LIST[@]}"; do
  for rtype in A AAAA; do
    if ! shape=$(classify_record "${rec}" "${rtype}"); then
      gate_fail "$(printf 'cannot read %s %s from zone %s: %s' "${rec}" "${rtype}" "${ZONE_ID}" "$(tool_said)")"
      continue
    fi

    case "${shape}" in
      absent)
        # The mirrored records carry no IPv6 at either name, so an absent AAAA is
        # the expected state and not a finding. Both names carry an A record in
        # every state this gate runs in, the legacy mirror and the alias alike, so
        # an absent A is a name the flip would leave unserved.
        if [[ "${rtype}" == AAAA ]]; then
          continue
        fi
        gate_fail "$(printf '%s A is not in zone %s, so no TTL can be served for it; the gate requires %s' "${rec}" "${ZONE_ID}" "${TTL}")"
        continue
        ;;
      multiple*)
        gate_fail "$(printf '%s %s has %s record sets; each carries its own TTL and this check assumes one' \
          "${rec}" "${rtype}" "${shape#multiple }")"
        continue
        ;;
      alias)
        printf 'note: %s %s is an ALIAS, so it has no TTL of its own; the value served below is inherited from its target\n' \
          "${rec}" "${rtype}"
        ;;
    esac

    for ns in "${NS_ARR[@]}"; do
      # dig's exit status is kept rather than swallowed, because an unreachable
      # nameserver is not a quiet one. dig writes ";; communications error to
      # <addr>: timed out" and ";; no servers could be reached" to STDOUT, not to
      # stderr, and exits non-zero. Swallowing the status and reading field two
      # of that notice yielded the word "communications" as the served TTL, so a
      # dead nameserver was reported as a TTL mismatch and sent the operator to
      # the zone's records to fix a problem that was not there. Found by running
      # this gate against the real zone, where one of four delegated nameservers
      # was down. Its last notice line goes into the failure, as dig's own word
      # on why.
      dig_status=0
      answer=$(dig "@${ns}" +noall +answer "${rec}" "${rtype}" 2>"${ERR_FILE}") || dig_status=$?
      if (( dig_status != 0 )); then
        dig_said="$(printf '%s\n' "${answer}" | sed -n 's/^;; *//p' | tail -n 1)"
        [[ -n "${dig_said}" ]] || dig_said="$(tool_said)"
        gate_fail "$(printf '%s %s could not be looked up on %s (dig exit %d: %s): that is a nameserver reachability failure, not a TTL value' \
          "${rec}" "${rtype}" "${ns}" "${dig_status}" "${dig_said}")"
        continue
      fi
      # Comment lines are dropped before the field is taken, so no part of dig's
      # own diagnostics can be mistaken for an answer. sed rather than grep -v,
      # because grep exits 1 when it filters everything out and pipefail would
      # turn that into a script-killing failure on exactly the input this guards.
      served=$(printf '%s' "${answer}" | sed '/^;/d' | sed -E 's/[[:space:]]+/ /g' | cut -d' ' -f2 | head -1)
      if [[ -z "${served}" ]]; then
        gate_fail "$(printf '%s %s returned no answer from %s' "${rec}" "${rtype}" "${ns}")"
        continue
      fi
      # A TTL is a number. Anything else means the answer was not an answer, and
      # the gate says so rather than comparing a word against the required value.
      if ! [[ "${served}" =~ ^[0-9]+$ ]]; then
        gate_fail "$(printf '%s %s from %s produced no numeric TTL (got %s): treat it as a failed lookup, not a TTL mismatch' \
          "${rec}" "${rtype}" "${ns}" "${served}")"
        continue
      fi
      observed_any=1
      # The observed value is printed for every name and every server whether it
      # passes or fails: this line is what the cutover log keeps as the record
      # that the TTL was seen, and when it was.
      printf 'observed: %s %s ttl=%s from %s (required %s)\n' "${rec}" "${rtype}" "${served}" "${ns}" "${TTL}"
      if [[ "${served}" != "${TTL}" ]]; then
        gate_fail "$(printf '%s %s served ttl %s from %s, gate requires %s' \
          "${rec}" "${rtype}" "${served}" "${ns}" "${TTL}")"
      fi
    done
  done
done

if [[ "${observed_any}" -eq 0 && "${fail}" -eq 0 ]]; then
  gate_fail "$(printf 'no A or AAAA record was observed for %s; the gate cannot pass on an empty result' "${RECORDS}")"
fi

if [[ "${fail}" -ne 0 ]]; then
  cr_unproved "the apex and www TTL: the gate failed on the records listed above"
  cr_finish
fi

printf 'GATE: DNS-TTL PASS: every checked record served ttl %s from all %d authoritative nameservers\n' \
  "${TTL}" "${#NS_ARR[@]}"
cr_proved "every checked record served ttl ${TTL} from all ${#NS_ARR[@]} authoritative nameservers"
cr_finish
