#!/usr/bin/env bash
# authorize-operator-address.sh
#
# Puts an operator's address on the SSH allow-list for one environment, or takes
# it off, and proves against the live firewall that it worked.
#
# WHY THIS EXISTS.
#
# An address reaches a host only when two things agree: the values file that
# Terraform builds the firewall from, and the firewall itself. An edit without
# an apply changes nothing, and a change made in the console without an edit is
# undone by the next apply, run by anybody for any reason. So this owns both
# halves: it brings the file to the intended state, applies, and then reads the
# firewall back, because an apply exiting zero says Terraform was satisfied
# with its plan, which is a different claim from the address now reaching, or no
# longer reaching, the host.
#
# WHAT IT PROVES.
#
# Both SSH ports take the administrators' list, 22 and 2222, and the deploy
# connects on 2222, so both are read. An add is done when the file carries the
# entry and every one of those ports admits the whole address. A removal is
# done when the file no longer carries it and neither port carries it. A
# dev-and-tester's addresses are admitted on staging's port 2222 alone, port 22
# being the administrators' only, so --dev-tester reads and judges 2222 alone. A read that fails,
# answers nothing, cannot be parsed, or finds no rule for a port is unknown,
# and unknown is never reported as done in either direction.
#
# WHO RUNS IT.
#
# The `footbag-operator` IAM user, on both environments. A FootbagDevTester
# session is refused: the values file holds the administrators' entries, and
# the job role is denied writing the dev-and-tester parameters.
#
# TWO KINDS OF ENTRY.
#
# The administrators' addresses live in the values file and are edited here as
# described above. Each dev-and-tester's staging addresses live in a parameter
# of their own, /footbag-ops/staging/dev-testers/<account>, as a comma-separated
# list of single hosts, which the staging Terraform joins to the administrators'
# list. --dev-tester writes the whole list, replacing what was there, or deletes
# that one parameter, applies staging's firewall alone (terraform-apply.sh
# --firewall-only), and proves the result; it never opens the values file, so
# nothing a dev-and-tester's onboarding or offboarding does can touch an
# administrator's entry. A failed apply puts the parameter back as it was
# while the firewall's SSH ports still admit what they did before; once the
# firewall has changed or cannot be read, the parameter keeps the change and the
# closing report says so. A removal, or a new list that drops an address, says
# which other holder still admits that address when one does, and that is
# not a failure: that person's own entry is gone. Onboarding and offboarding are
# the only callers.
#
# THE WHOLE RULE SET.
#
# --verify-firewall reads the live firewall and holds every SSH rule to what
# the Terraform builds from the values file: port 22 admits exactly the
# administrators' list and the Lightsail browser-SSH alias, which stays as the
# way back in; port 2222 admits exactly that list, joined on staging with each
# dev-and-tester's addresses, and no alias; neither admits every address; and
# no other port carries one of those addresses or the alias. It is how a
# browser-SSH loosening made in the console is found, and proved gone. It
# changes nothing.
#
# WHAT IT REFUSES TO DO.
#
#   - Replace the list. It edits exactly the one entry and leaves every other
#     line of the list and of the file as it was, because a rewrite that drops
#     somebody else's address locks out an operator who had nothing to do with
#     this run and reports success while doing it.
#   - Add an entry nobody can attribute. Every address in that file names whose
#     it is, and the file's own policy is that an unattributable entry is
#     removed rather than kept, so `--for` is required on an add.
#   - Edit a list it cannot read with certainty: a `//` or `/*` comment, list
#     syntax inside a comment, a carriage return, an escape, or a layout other
#     than one entry per line or the whole list on the assignment line. Each is
#     refused with the reason, and the file is left for a person to tidy.
#   - Take one entry off a line whose trailing comment names more than one
#     entry, which would leave that comment attributing an address that is no
#     longer there, or re-attach it to a neighbour.
#   - Accept an address that is not a canonical IPv4 range, or 0.0.0.0/0,
#     which opens SSH to the internet.
#   - Remove the last address. An allow-list emptied of everybody admits nobody,
#     and the way back in is then the Lightsail access path rather than this.
#   - Accept --yes on production, or ask twice there. Production's one
#     confirmation is the apply's typed APPLY, asked after Terraform's plan
#     shows what the firewall will become, and no flag answers it. The values
#     file is written (its diff shown first) before that APPLY; when the apply
#     is declined, refused or fails and the firewall's SSH ports still admit
#     what they did before, the file is put back as it was. When the firewall
#     has changed or cannot be read, the file keeps the change and the closing
#     report says so. A run with no terminal is refused before anything is
#     written. Staging's apply asks nothing, so staging asks once, here.
#
# Usage:
#   bash scripts/authorize-operator-address.sh --target staging \
#     --address 203.0.113.7/32 --for '<account>; <where>'
#   bash scripts/authorize-operator-address.sh --target staging \
#     --address 203.0.113.7/32 --remove
#   bash scripts/authorize-operator-address.sh --target staging \
#     --target production --address 203.0.113.7/32 --for '<account>; <where>'
#   bash scripts/authorize-operator-address.sh --target staging \
#     --list-for <account>
#   bash scripts/authorize-operator-address.sh --target staging \
#     --dev-tester <account> --address 203.0.113.7/32 [--address 198.51.100.8/32] \
#     [--for '<account>; <where>']
#   bash scripts/authorize-operator-address.sh --target staging \
#     --dev-tester <account> --remove
#   bash scripts/authorize-operator-address.sh --target staging --check
#   bash scripts/authorize-operator-address.sh --target production \
#     --verify-firewall
#
# Flags:
#   --target <staging|production>  deployed environment; no default. Given
#                                  twice (staging and production), the run is
#                                  one run per target in the order given, each
#                                  with its own diff, APPLY, apply and proof;
#                                  the first that does not end cleanly stops
#                                  the run and its exit is the run's. Not with
#                                  --dev-tester, and --yes is then refused
#   --address <cidr>               the address, with or without a /32. With
#                                  --dev-tester it repeats, one per address the
#                                  person connects from, and the set given
#                                  replaces the one their parameter holds
#   --for '<account>; <where>'     whose address it is, account name first
#                                  (firstname_lastname); required to add one
#   --remove                       take it off instead of putting it on
#   --list-for <account>           print, one per line, each address whose
#                                  attribution names that account first, as an
#                                  add writes it ('<account>; <where>'). Reads
#                                  the values file only and changes nothing; it
#                                  is how an administrator's entries are found
#   --check                        say whether the address this machine connects
#                                  from (checkip.amazonaws.com) reaches the host:
#                                  reads the live firewall, changes nothing. Any
#                                  identity that can read the firewall may run
#                                  it; a refusal prints the command that admits
#                                  the address. A deploy runs it first, so a new
#                                  network stops the run in seconds, not part-way
#   --verify-firewall              say whether the live firewall's SSH rules are
#                                  exactly what the values file (and, on staging,
#                                  the dev-and-tester addresses) declares: reads
#                                  only, changes nothing, takes no other flag but
#                                  --target
#   --dev-tester <account>        act on that dev-and-tester's own address
#                                  parameter instead of the values file
#                                  (staging only; --for, when given, becomes the
#                                  parameter's description)
#   --yes                          accept staging's typed confirmation in
#                                  advance (staging only; production's one
#                                  confirmation is the apply's)
#   -h, --help                     this text
#
# Exit: 0 applied and proven, or already true on both sides; 1 refused or
# unproven; 2 usage error. With --check: 0 the address reaches the deploy's SSH
# port, 1 it does not, 3 it could not be told (a read failed). With
# --verify-firewall: 0 the firewall matches, 1 it does not, 3 it could not be
# told (a read failed).
#
# Test seams (CI only; operators never set these):
#   AUTHORIZE_ADDRESS_AWS_BIN        replaces the aws CLI used for the live read
#   AUTHORIZE_ADDRESS_FETCH          replaces the checkip read of this machine's
#                                    address (--check)
#   AUTHORIZE_ADDRESS_APPLY_CMD      replaces the apply this hands off to
#   AUTHORIZE_ADDRESS_TERRAFORM_BIN  replaces the terraform used to syntax-check
#                                    the rewritten file
#   TFVARS_OVERRIDE                  the values file to read and write
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
  exit "${1:-0}"
}

# One closing report for the whole run, the apply's problems included, with the
# exit status following from it. The library owns the exit and signal traps, so
# the restore and the temp-file removal below are registered with it.
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
# The containment test, from the library that already owns it: an address is
# covered by a range rather than equal to a string.
# shellcheck source=lib/egress-allowlist.sh
source "${REPO_ROOT}/scripts/lib/egress-allowlist.sh"

AWS_BIN="${AUTHORIZE_ADDRESS_AWS_BIN:-aws}"
AWS_IDENTITY_BIN="$AWS_BIN"
APPLY_CMD="${AUTHORIZE_ADDRESS_APPLY_CMD:-${SCRIPT_DIR}/terraform-apply.sh}"
TERRAFORM_BIN="${AUTHORIZE_ADDRESS_TERRAFORM_BIN:-terraform}"
# The instance-name read goes through the same binary, so one seam stands in for both.
TF_OUTPUT_BIN="$TERRAFORM_BIN"

# Named as literals rather than read from the profile the shared library owns:
# a check taking the name from the same place the credential came from is not a
# check.
FOOTBAG_OPERATOR_USER="footbag-operator"
TFVAR_NAME="operator_cidrs"
# The ports whose rule takes the operator list. A test holds this to the
# Terraform, so a port added there without being added here fails the build.
SSH_PORTS=(22 2222)
# The staging ports whose rule takes the dev-and-tester addresses. Port 22
# admits the administrators only, so a dev-and-tester's address is judged on
# these alone. A test holds this to the staging Terraform as well.
DEV_TESTER_SSH_PORTS=(2222)

TARGET=""
ADDRESS_RAW=""
# Every --address given, in order. Only a dev-and-tester's run takes more than
# one; the values file is edited one entry at a time.
ADDRESS_RAWS=()
ATTRIBUTION=""
REMOVE=0
LIST_FOR=""
CHECK=0
VERIFY_FIREWALL=0
# Set by --dev-tester: the account whose own address parameter this run writes
# or deletes, instead of editing the values file.
DEV_TESTER=""
# Where each dev-and-tester's staging address lives, one parameter per person.
# The staging Terraform reads this path and joins what it finds to the
# administrators' list; nothing else writes it.
DEV_TESTER_PATH="/footbag-ops/staging/dev-testers"

# A flag's value never starts with a double dash. Taking one as the value
# swallows the next flag: `--for --yes` would attribute an address to "--yes"
# and silently drop the confirmation the operator meant to give.
flag_value() {
  if [[ -z "${2:-}" || "${2:-}" == --* ]]; then
    echo "ERROR: $1 needs a value." >&2
    exit 2
  fi
}

# Every --target given, in order, and the arguments as typed, so a run naming
# both environments can run itself once per target.
TARGETS=()
ALL_ARGS=("$@")
while (( $# )); do
  case "$1" in
    --target) flag_value "$1" "${2:-}"; TARGET="$2"; TARGETS+=("$2"); shift 2 ;;
    --address) flag_value "$1" "${2:-}"; ADDRESS_RAW="$2"; ADDRESS_RAWS+=("$2"); shift 2 ;;
    --for) flag_value "$1" "${2:-}"; ATTRIBUTION="$2"; shift 2 ;;
    --remove) REMOVE=1; shift ;;
    --list-for) flag_value "$1" "${2:-}"; LIST_FOR="$2"; shift 2 ;;
    --check) CHECK=1; shift ;;
    --verify-firewall) VERIFY_FIREWALL=1; shift ;;
    --dev-tester) flag_value "$1" "${2:-}"; DEV_TESTER="$2"; shift 2 ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage 2 ;;
  esac
done

# ── Both environments in one run ─────────────────────────────────────────────
# Named more than once (--target staging --target production), the run is this
# script run once per target, in the order given. Each shows its own diff, asks
# for its own APPLY, applies and proves its own firewall, exactly as a run
# naming one target does; one typed word never carries a second environment.
# The first target that does not end cleanly stops the run, so a refused or
# failed change on one never goes on to the next. Each run's problems and
# proofs are listed in this run's closing report.
if (( ${#TARGETS[@]} > 1 )); then
  for t in "${TARGETS[@]}"; do
    require_target "$t" staging production || exit 2
  done
  TWICE="$(printf '%s\n' "${TARGETS[@]}" | sort | uniq -d | head -n 1)"
  if [[ -n "$TWICE" ]]; then
    echo "ERROR: --target ${TWICE} is given twice." >&2
    exit 2
  fi
  if [[ -n "$DEV_TESTER" ]]; then
    echo "ERROR: --dev-tester is staging only, so it takes one --target." >&2
    exit 2
  fi
  # Refused before the first run rather than by the production run, which
  # would otherwise come after staging had already been changed.
  if [[ "$ASSUME_YES" == "yes" ]] && grep -qx production <<< "$(printf '%s\n' "${TARGETS[@]}")"; then
    echo "ERROR: --yes does not carry a production change. The apply asks at the" >&2
    echo "       terminal on production whatever this is told. Re-run without --yes;" >&2
    echo "       staging then asks for its own APPLY too." >&2
    exit 2
  fi
  OTHER_ARGS=()
  i=0
  while (( i < ${#ALL_ARGS[@]} )); do
    if [[ "${ALL_ARGS[$i]}" == --target ]]; then
      i=$(( i + 2 ))
      continue
    fi
    OTHER_ARGS+=("${ALL_ARGS[$i]}")
    i=$(( i + 1 ))
  done
  for (( n = 0; n < ${#TARGETS[@]}; n++ )); do
    t="${TARGETS[$n]}"
    echo ""
    echo "======== ${t} ($(( n + 1 )) of ${#TARGETS[@]}) ========"
    rc=0
    # Run directly, not through cr_run: each run asks for its APPLY on this
    # terminal, and production's apply asks there too. Its own report is folded
    # into this one through nested mode.
    bash "${SCRIPT_DIR}/$(basename "${BASH_SOURCE[0]}")" --target "$t" \
      ${OTHER_ARGS[@]+"${OTHER_ARGS[@]}"} || rc=$?
    if (( rc != 0 )); then
      NOT_RUN="${TARGETS[*]:n+1}"
      cr_error "the ${t} run ended with exit ${rc}${NOT_RUN:+, so ${NOT_RUN} was not run}."
      exit "$rc"
    fi
  done
  cr_finish
fi

require_target "$TARGET" staging production || exit 2

# The check reads, so it takes nothing that names a change: an address of its
# own would answer a question about some other machine.
if (( CHECK )); then
  if [[ -n "$ADDRESS_RAW" || -n "$ATTRIBUTION" || -n "$LIST_FOR" || -n "$DEV_TESTER" \
        || "$ASSUME_YES" == "yes" ]] || (( REMOVE )); then
    echo "ERROR: --check only reads this machine's own address, and takes no --address," >&2
    echo "       --for, --remove, --list-for, --dev-tester or --yes." >&2
    exit 2
  fi
fi

# The verify judges the whole rule set against the declared one, so anything
# that names an address or a change would be a different question.
if (( VERIFY_FIREWALL )); then
  if [[ -n "$ADDRESS_RAW" || -n "$ATTRIBUTION" || -n "$LIST_FOR" || -n "$DEV_TESTER" \
        || "$ASSUME_YES" == "yes" ]] || (( REMOVE || CHECK )); then
    echo "ERROR: --verify-firewall only reads the firewall, and takes no --address," >&2
    echo "       --for, --remove, --list-for, --dev-tester, --check or --yes." >&2
    exit 2
  fi
fi

if [[ -n "$LIST_FOR" ]]; then
  if [[ -n "$ADDRESS_RAW" || -n "$ATTRIBUTION" ]] || (( REMOVE )); then
    echo "ERROR: --list-for only reads, and takes no --address, --for or --remove." >&2
    exit 2
  fi
  if [[ ! "$LIST_FOR" =~ ^[a-z][a-z0-9]*(_[a-z0-9]+)+$ ]]; then
    echo "ERROR: '${LIST_FOR}' is not an account name (firstname_lastname)." >&2
    exit 2
  fi
fi

if [[ -n "$DEV_TESTER" ]]; then
  if [[ "$TARGET" != "staging" ]]; then
    echo "ERROR: --dev-tester is staging only. A dev-and-tester has no production access." >&2
    exit 2
  fi
  if [[ -n "$LIST_FOR" ]]; then
    echo "ERROR: --dev-tester and --list-for do not combine." >&2
    exit 2
  fi
  if [[ ! "$DEV_TESTER" =~ ^[a-z][a-z0-9]*(_[a-z0-9]+)+$ ]]; then
    echo "ERROR: '${DEV_TESTER}' is not an account name (firstname_lastname)." >&2
    exit 2
  fi
  if (( REMOVE )) && [[ -n "$ADDRESS_RAW" ]]; then
    echo "ERROR: --dev-tester --remove takes no --address: it removes whatever that" >&2
    echo "       account's own parameter holds, so nothing has to be remembered." >&2
    exit 2
  fi
elif (( ${#ADDRESS_RAWS[@]} > 1 )); then
  echo "ERROR: --address is given once here. The values file is edited one entry at" >&2
  echo "       a time, so each entry carries its own attribution; only --dev-tester" >&2
  echo "       takes several." >&2
  exit 2
fi

if [[ "$TARGET" == "production" && "$ASSUME_YES" == "yes" ]]; then
  echo "ERROR: --yes does not carry a production change. Production's one" >&2
  echo "       confirmation is the apply's typed APPLY after Terraform's plan," >&2
  echo "       and no flag answers it. Re-run without --yes." >&2
  exit 2
fi

# ── The address ──────────────────────────────────────────────────────────────

# canonical_cidr <text>
# Sets CANON to the range in its one written form, or prints why not and
# returns 1. Octets 0-255 with no leading zeros, a prefix 1-32, and no bits set
# beyond the prefix: 203.0.113.7/24 names a host inside a range rather than the
# range, and the firewall stores the range, so the file and the firewall would
# disagree about the same entry. A bare address is that one host.
canonical_cidr() {
  local text="$1" addr bits octet
  CANON=""
  [[ "$text" == */* ]] || text="${text}/32"
  addr="${text%%/*}"
  bits="${text#*/}"
  if [[ ! "$addr" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]]; then
    echo "'${text}' is not an IPv4 address: four numbers 0-255, no leading zeros."
    return 1
  fi
  for octet in "${BASH_REMATCH[@]:1:4}"; do
    if (( octet > 255 )); then
      echo "'${text}' has an octet above 255."
      return 1
    fi
  done
  if [[ ! "$bits" =~ ^(0|[1-9][0-9]?)$ ]] || (( bits > 32 )); then
    echo "'${text}' has a prefix length that is not 0-32."
    return 1
  fi
  if (( bits == 0 )); then
    echo "'${text}' is every address there is. SSH is never open to the world."
    return 1
  fi
  local ip_int mask
  ip_int="$(egress_ip_to_int "$addr")" || { echo "'${text}' could not be read."; return 1; }
  mask=$(( (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF ))
  if (( (ip_int & mask) != ip_int )); then
    local net=$(( ip_int & mask ))
    echo "'${text}' has bits set past its /${bits} prefix. The range is" \
      "$(( (net >> 24) & 255 )).$(( (net >> 16) & 255 )).$(( (net >> 8) & 255 )).$(( net & 255 ))/${bits}."
    return 1
  fi
  CANON="${addr}/${bits}"
  return 0
}

ADDRESS=""
# A dev-and-tester's addresses in canonical form, each once, in the order given.
ADDRESSES=()
if [[ -z "$LIST_FOR" ]] && (( ! CHECK && ! VERIFY_FIREWALL )) && ! { [[ -n "$DEV_TESTER" ]] && (( REMOVE )); }; then
  if [[ -z "$ADDRESS_RAW" ]]; then
    echo "ERROR: --address names the address to authorize or remove." >&2
    exit 2
  fi
  for raw in "${ADDRESS_RAWS[@]}"; do
    if ! WHY="$(canonical_cidr "$raw")"; then
      echo "ERROR: ${WHY}" >&2
      echo "       A range that is wider than you meant admits more than you meant." >&2
      exit 2
    fi
    canonical_cidr "$raw" >/dev/null
    # A dev-and-tester's entry is one host. The staging Terraform admits nothing
    # wider from a parameter, so a range written here would be silently dropped.
    if [[ -n "$DEV_TESTER" && "$CANON" != */32 ]]; then
      echo "ERROR: a dev-and-tester's address is a single host (a.b.c.d/32), not ${CANON}." >&2
      exit 2
    fi
    [[ " ${ADDRESSES[*]-} " == *" ${CANON} "* ]] || ADDRESSES+=("$CANON")
  done
  ADDRESS="${ADDRESSES[0]}"
fi

if [[ -z "$LIST_FOR" && -z "$DEV_TESTER" ]] && (( ! REMOVE && ! CHECK && ! VERIFY_FIREWALL )); then
  ATTRIBUTION="${ATTRIBUTION#\#}"
  ATTRIBUTION="${ATTRIBUTION#"${ATTRIBUTION%%[![:space:]]*}"}"
  if [[ -z "$ATTRIBUTION" ]]; then
    echo "ERROR: --for names whose address this is, and is required to add one." >&2
    echo "       The values file's policy is that every entry says whose it is," >&2
    echo "       and that an entry nobody can attribute is removed rather than" >&2
    echo "       kept because it is already there." >&2
    echo "       For example: --for '<account>; home'" >&2
    exit 2
  fi
  # The attribution becomes a comment inside the list. A line break would put
  # the rest of it on a line of its own, where it could read as an entry, and
  # list syntax inside a comment is what a list parser mistakes for the list.
  if [[ "$ATTRIBUTION" =~ [[:cntrl:]] || "$ATTRIBUTION" == *[\[\]\"]* ]]; then
    echo "ERROR: --for may not carry a line break, a control character, a bracket" >&2
    echo "       or a double quote. It becomes a comment inside the list." >&2
    exit 2
  fi
  # The account name comes first because that is the only form --list-for and
  # the address audits find. An entry labelled by first name alone is on the
  # firewall but invisible to every read that asks whose it is, so a departure
  # or an audit would miss it.
  if [[ ! "$ATTRIBUTION" =~ ^[a-z][a-z0-9]*(_[a-z0-9]+)+[[:space:]]*\;[[:space:]]*[^[:space:]] ]]; then
    echo "ERROR: --for must start with the account name (firstname_lastname), then" >&2
    echo "       a semicolon and where the address is, for example" >&2
    echo "       --for 'jane_doe; home'. --list-for and the address audits find an" >&2
    echo "       entry only by that account name." >&2
    exit 2
  fi
fi

# ── Seams, said out loud ─────────────────────────────────────────────────────

[[ "$AWS_BIN" != "aws" ]] && \
  echo "== NOTE: the AWS binary is stubbed for this run; it proves nothing about the firewall." >&2
[[ -n "${AUTHORIZE_ADDRESS_APPLY_CMD:-}" ]] && \
  echo "== NOTE: the apply is replaced for this run (${APPLY_CMD})." >&2
[[ -n "${AUTHORIZE_ADDRESS_TERRAFORM_BIN:-}" ]] && \
  echo "== NOTE: the terraform syntax check is replaced for this run (${TERRAFORM_BIN})." >&2
[[ -n "${TFVARS_OVERRIDE:-}" ]] && \
  echo "== NOTE: the values file is replaced for this run (${TFVARS_OVERRIDE})." >&2
FETCH_CMD="${AUTHORIZE_ADDRESS_FETCH:-}"
[[ -n "$FETCH_CMD" ]] && \
  echo "== NOTE: this machine's address is a stand-in for this run (${FETCH_CMD})." >&2

# ── The live firewall ────────────────────────────────────────────────────────
#
# Defined here, ahead of both paths that use them: the dev-and-tester path below
# never opens the values file, so these cannot sit after it.

# live_read
# Reads the instance's port states into LIVE_<port>, one range per line, for
# every SSH port. Returns 1 with LIVE_WHY set when anything cannot be read:
# the call failing, an empty or unparseable answer, or a port with no rule at
# all. Run in this shell, never in a pipeline or a substitution, so what it
# learned and why it failed both survive.
live_read() {
  local states port ranges
  # Read from stdout alone, so a warning the CLI prints on stderr beside a
  # successful answer is never handed to jq; the error text is fetched by
  # reading again only when the read failed.
  local -a call=(lightsail get-instance-port-states
    --region us-east-1 --instance-name "$INSTANCE" --output json)
  LIVE_WHY=""
  if ! states="$("$AWS_BIN" "${call[@]}" 2>/dev/null)"; then
    states="$("$AWS_BIN" "${call[@]}" 2>&1 >/dev/null)" || true
    LIVE_WHY="the port-state read failed: ${states}"
    return 1
  fi
  if [[ -z "$states" ]] || ! jq -e '.portStates | type == "array"' >/dev/null 2>&1 <<<"$states"; then
    LIVE_WHY="the port-state read returned nothing that could be parsed"
    return 1
  fi
  for port in "${SSH_PORTS[@]}"; do
    if ! ranges="$(jq -r --argjson p "$port" '
        [ .portStates[]
          | select(((.protocol // "tcp") | ascii_downcase) as $pr | $pr == "tcp" or $pr == "all")
          | select(.fromPort <= $p and .toPort >= $p) ]
        | if length == 0 then "NORULE" else (map(.cidrs // []) | add | .[]) end
      ' <<<"$states" 2>/dev/null)"; then
      LIVE_WHY="the rule for port ${port} could not be parsed"
      return 1
    fi
    if [[ "$ranges" == "NORULE" ]]; then
      LIVE_WHY="no rule on port ${port} at all"
      return 1
    fi
    printf -v "LIVE_${port}" '%s' "$ranges"
  done
  return 0
}

# covering <ranges> -- prints the first range at least as wide as the address
# that contains it, or nothing. Returns 2 when a range cannot be read.
covering() {
  local ranges="$1" want_bits="${ADDRESS#*/}" base="${ADDRESS%%/*}" cidr bits rc
  while IFS= read -r cidr; do
    [[ -z "$cidr" ]] && continue
    bits="${cidr#*/}"; [[ "$cidr" == */* ]] || bits=32
    [[ "$bits" =~ ^[0-9]+$ ]] || return 2
    (( bits <= want_bits )) || continue
    rc=0; egress_cidr_contains "$cidr" "$base" || rc=$?
    (( rc == 2 )) && return 2
    if (( rc == 0 )); then printf '%s' "$cidr"; return 0; fi
  done <<<"$ranges"
  return 0
}

# exact <ranges> -- true when the address itself is one of the ranges.
exact() {
  local cidr
  while IFS= read -r cidr; do
    [[ -z "$cidr" ]] && continue
    [[ "$cidr" == */* ]] || cidr="${cidr}/32"
    [[ "$cidr" == "$ADDRESS" ]] && return 0
  done <<<"$1"
  return 1
}

# ssh_snapshot: what each SSH port admits, as last read, one sorted line per port.
ssh_snapshot() {
  local port var
  for port in "${SSH_PORTS[@]}"; do
    var="LIVE_${port}"
    printf '%s:%s\n' "$port" "$(sed '/^$/d' <<<"${!var}" | sort | paste -sd, -)"
  done
}

live_or_die() {
  if ! live_read; then
    cr_error "the live firewall on ${INSTANCE} could not be read: ${LIVE_WHY}."
    echo "       Unknown is not the same as absent or admitted, so nothing is" >&2
    echo "       reported as done. ${1}" >&2
    exit 1
  fi
}

# admitted_everywhere / present_anywhere, over every SSH port.
admitted_everywhere() {
  local port var cover
  for port in "${SSH_PORTS[@]}"; do
    var="LIVE_${port}"
    cover="$(covering "${!var}")" || { echo "ERROR: a live range on port ${port} cannot be read." >&2; exit 1; }
    [[ -n "$cover" ]] || return 1
  done
  return 0
}
present_anywhere() {
  local port var
  for port in "${SSH_PORTS[@]}"; do
    var="LIVE_${port}"
    exact "${!var}" && return 0
  done
  return 1
}
# still_covered prints a live range, other than the address itself, that still
# admits it on some port.
still_covered() {
  local port var cover others bare
  # The address as the firewall may also write it, with no prefix length.
  bare="${ADDRESS%/32}"
  for port in "${SSH_PORTS[@]}"; do
    var="LIVE_${port}"
    others="$(grep -vxF -e "$ADDRESS" -e "$bare" <<<"${!var}" || true)"
    cover="$(covering "$others")" || { echo "ERROR: a live range on port ${port} cannot be read." >&2; exit 1; }
    if [[ -n "$cover" ]]; then printf '%s on port %s' "$cover" "$port"; return 0; fi
  done
  return 1
}
# whose <cidr> -- sets WHOSE to who holds a range: the comment the values file
# carries for it, and any dev-and-tester whose own parameter holds it, since the
# staging firewall admits both and a removal report that named only the first
# would leave the second looking like nobody's. Run in this shell, not in a
# substitution, so a failed owner lookup reaches the closing report.
WHOSE=""
whose() {
  local i note="not declared in the values file"
  for i in "${!E_CANON[@]}"; do
    [[ "${E_CANON[$i]}" == "$1" ]] && { note="${E_NOTE[$i]:-(no attribution)}"; break; }
  done
  DEV_TESTER_OWNERS=""
  [[ "$TARGET" == "staging" ]] && dev_tester_owners "$1"
  if [[ -n "$DEV_TESTER_OWNERS" ]]; then
    WHOSE="${note}; and the dev-and-tester address of ${DEV_TESTER_OWNERS}"
  else
    WHOSE="$note"
  fi
}

# ── Dev-and-tester addresses ─────────────────────────────────────────────────

# dev_tester_owners <cidr> -- sets DEV_TESTER_OWNERS to every dev-and-tester,
# comma-separated, whose own parameter lists exactly that address. Empty when
# none does or the path cannot be read; a read that fails is a warning in the
# closing report carrying the client's reason, so an empty answer is never
# mistaken for "nobody else holds it". Run in this shell, not in a substitution,
# so that warning survives.
DEV_TESTER_OWNERS=""
dev_tester_owners() {
  local listing err
  local -a call=(ssm get-parameters-by-path --region us-east-1
    --path "$DEV_TESTER_PATH" --output json)
  DEV_TESTER_OWNERS=""
  # Read from stdout alone, so a notice the CLI prints on stderr beside a
  # successful answer is never handed to jq; the error text is fetched by
  # reading again only when the read failed.
  if ! listing="$("$AWS_BIN" "${call[@]}" 2>/dev/null)"; then
    if err="$("$AWS_BIN" "${call[@]}" 2>&1 >/dev/null)"; then
      err="the read failed, then succeeded when repeated"
    fi
    cr_warn "the dev-and-tester addresses under ${DEV_TESTER_PATH} could not be read, so who else holds $1 is unknown: $(tail -n 1 <<<"$err")"
    return 0
  fi
  if ! DEV_TESTER_OWNERS="$(jq -r --arg a "$1" --arg p "${DEV_TESTER_PATH}/" '
      [ .Parameters[]?
        | select(.Value | split(",") | any(. == $a or . + "/32" == $a))
        | .Name | ltrimstr($p) ] | join(", ")
    ' <<<"$listing" 2>&1)"; then
    # jq's own message, when the answer was not the JSON asked for.
    cr_warn "the dev-and-tester addresses under ${DEV_TESTER_PATH} could not be parsed, so who else holds $1 is unknown: $(tail -n 1 <<<"$DEV_TESTER_OWNERS")"
    DEV_TESTER_OWNERS=""
  fi
  return 0
}

# split_list <comma-separated addresses> -- one per line, each with its /32.
split_list() {
  local entry
  local -a entries=()
  IFS=',' read -r -a entries <<<"$1"
  for entry in ${entries[@]+"${entries[@]}"}; do
    [[ -z "$entry" ]] && continue
    [[ "$entry" == */* ]] || entry="${entry}/32"
    printf '%s\n' "$entry"
  done
}

# ── The check ────────────────────────────────────────────────────────────────
#
# Whether this machine can reach the host, answered from the live firewall
# rather than inferred from a connection that timed out: a timeout looks the
# same whether the address is not admitted or the host is down, and the message
# that lists both sends an operator on a new network looking in the wrong place.
# The firewall is the control; this only says which side of it the run is on.
#
# Admitted means the deploy's port, 2222, admits the address, because that is
# the one every routine connection uses. A read that fails is unknown, exit 3,
# and is never reported as admitted or as refused.

check_unknown() {
  echo "ERROR: could not tell whether this machine's address reaches ${TARGET}: $1" >&2
  cr_unproved "whether this machine's address is on the ${TARGET} SSH allow-list: $1"
  cr_finish_with 3 UNKNOWN
}

# The verify's own unknown: a read it cannot trust leaves the firewall neither
# matching nor not, so it ends on the same status as the check's.
verify_unknown() {
  echo "ERROR: could not tell whether the ${TARGET} firewall matches what is declared: $1" >&2
  cr_unproved "whether the ${TARGET} firewall's SSH rules match the values file: $1"
  cr_finish_with 3 UNKNOWN
}

if (( CHECK )); then
  # The identity first: without one the firewall cannot be read, so nothing
  # else is worth asking, and this machine's address is not looked up at all.
  aws_profile_ensure || check_unknown "no AWS identity to read the firewall with"
  [[ -n "${AWS_IDENTITY_ARN:-}" ]] || aws_identity_resolve "${AWS_PROFILE:-}" \
    || check_unknown "the AWS identity could not be resolved"

  if [[ -n "$FETCH_CMD" ]]; then
    HERE="$("$FETCH_CMD" 2>&1)" || check_unknown "the address read failed: $(tail -n 1 <<<"$HERE")"
  else
    HERE="$(curl -fsS --max-time 10 https://checkip.amazonaws.com 2>&1)" \
      || check_unknown "checkip.amazonaws.com did not answer: $(tail -n 1 <<<"$HERE")"
  fi
  HERE="${HERE//[[:space:]]/}"
  WHY="$(canonical_cidr "$HERE")" || check_unknown "checkip answered something that is not an address: ${WHY}"
  canonical_cidr "$HERE" >/dev/null
  [[ "$CANON" == */32 ]] || check_unknown "checkip answered a range, ${CANON}, not one address"
  ADDRESS="$CANON"
  HERE="${ADDRESS%/32}"

  # The instance is the one the deploy's alias reaches: the address the alias
  # names, matched in one listing that also carries the host's state. That is
  # the host the connection goes to, and it takes one call where reading the
  # name from Terraform's state took most of the check's time. When the alias
  # names no address, or the listing matches nothing, the name Terraform records
  # is read instead, and the state is asked of that instance.
  INSTANCE=""; STATE=""
  ALIAS_ADDR="$(ssh -G "footbag-${TARGET}" 2>/dev/null | grep '^hostname ' | tail -1 | cut -d' ' -f2)" \
    || ALIAS_ADDR=""
  if [[ "$ALIAS_ADDR" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
      && LISTING="$("$AWS_BIN" lightsail get-instances --region us-east-1 --output json 2>/dev/null)"; then
    MATCH="$(jq -r --arg ip "$ALIAS_ADDR" '
        [ .instances[]? | select(.publicIpAddress == $ip) ][0]
        | if . == null then "" else "\(.name)\t\(.state.name // "")" end
      ' <<<"$LISTING" 2>/dev/null)" || MATCH=""
    if [[ -n "$MATCH" ]]; then
      INSTANCE="${MATCH%%$'\t'*}"
      STATE="${MATCH#*$'\t'}"
    fi
  fi
  if [[ -z "$INSTANCE" ]]; then
    tf_instance_name "$TARGET" || check_unknown "the ${TARGET} instance name could not be read from Terraform"
    INSTANCE="$TF_INSTANCE_NAME"
    # The host's own state, so a refusal and a stopped host are never confused.
    # Informative only: the verdict is the firewall's.
    STATE="$("$AWS_BIN" lightsail get-instance --region us-east-1 --instance-name "$INSTANCE" \
      --output json 2>/dev/null | jq -r '.instance.state.name // empty' 2>/dev/null)" || STATE=""
  fi
  STATE="${STATE:-in an unknown state}"
  live_read || check_unknown "the live firewall on ${INSTANCE} could not be read: ${LIVE_WHY}"

  COVER_2222="$(covering "$LIVE_2222")" || check_unknown "a live range on port 2222 cannot be read"
  COVER_22="$(covering "$LIVE_22")" || check_unknown "a live range on port 22 cannot be read"

  if [[ -n "$COVER_2222" ]]; then
    echo "== this machine's address ${HERE} reaches ${INSTANCE} (${STATE}): port 2222 admits it through ${COVER_2222}." >&2
    cr_proved "this machine's address ${HERE} is on the ${TARGET} SSH allow-list (port 2222, through ${COVER_2222})"
    cr_finish
  fi

  if [[ -n "$COVER_22" ]]; then
    PORTS_SAID="admits it on port 22 only, and the deploy connects on 2222"
  else
    PORTS_SAID="drops SSH on ports 22 and 2222 from this address"
  fi
  {
    echo ""
    echo "################################################################"
    echo "## REFUSED: THIS MACHINE'S ADDRESS IS NOT ON THE ${TARGET} SSH ALLOW-LIST"
    echo "##   This machine:  ${HERE}  (checkip.amazonaws.com)"
    echo "##   Host:          ${INSTANCE}, ${STATE}; its firewall"
    echo "##                  ${PORTS_SAID}"
    echo "##   Nothing ran on the host. To admit this address:"
    case "${AWS_IDENTITY_ARN:-}" in
      *":assumed-role/${FOOTBAG_DEV_TESTER_ROLE}/"?*)
        echo "##     ask a ${FOOTBAG_OPERATOR_USER} holder to re-run your onboarding"
        echo "##     with --address ${HERE}/32 (it replaces your address list)"
        ;;
      *)
        echo "##     bash scripts/authorize-operator-address.sh --target ${TARGET} \\"
        echo "##       --address ${HERE}/32 --for '<you>; <where>'"
        ;;
    esac
    echo "################################################################"
    echo ""
  } >&2
  cr_error "this machine's address ${HERE} is not on the ${TARGET} SSH allow-list"
  cr_finish_with 1 REFUSED
fi

if [[ -n "$DEV_TESTER" ]]; then
  if [[ "$ATTRIBUTION" =~ [[:cntrl:]] ]]; then
    echo "ERROR: --for may not carry a line break or a control character." >&2
    exit 2
  fi
  # Written by onboarding and offboarding, which are the directly authenticated
  # identity's work. The job role is denied writing these parameters, so a run
  # under it is refused here rather than by AWS halfway through.
  aws_profile_use "$FOOTBAG_OPERATOR_PROFILE" \
    "A dev-and-tester's address is written by onboarding and offboarding, as the directly authenticated identity." \
    || exit 1
  aws_identity_require_direct_user "$FOOTBAG_OPERATOR_USER" || exit 1

  # The instance as Terraform records it, which a restore from snapshot renames.
  tf_instance_name "$TARGET" || exit 1
  INSTANCE="$TF_INSTANCE_NAME"
  PARAM="${DEV_TESTER_PATH}/${DEV_TESTER}"
  # Every read of the live firewall on this path, before the apply and after
  # it, is over the ports that admit a dev-and-tester.
  SSH_PORTS=("${DEV_TESTER_SSH_PORTS[@]}")

  # What the parameter holds now. Absent is a fact; a read that fails for any
  # other reason is unknown, and unknown is never treated as absent.
  CURRENT=""
  READ_ERR=""
  if ! CURRENT="$("$AWS_BIN" ssm get-parameter --region us-east-1 --name "$PARAM" \
        --query Parameter.Value --output text 2>/dev/null)"; then
    READ_ERR="$("$AWS_BIN" ssm get-parameter --region us-east-1 --name "$PARAM" \
        --query Parameter.Value --output text 2>&1 >/dev/null || true)"
    if [[ "$READ_ERR" == *ParameterNotFound* ]]; then
      CURRENT=""
    else
      echo "ERROR: could not read ${PARAM}: ${READ_ERR}" >&2
      echo "       Nothing has been changed." >&2
      exit 1
    fi
  fi

  # Its description too, so a restore after a failed apply puts back the
  # attribution as well as the address. A description that cannot be read is
  # only a missing note, never a reason to stop, so it is a warning carrying the
  # client's reason: a restore that then drops the attribution is explained.
  CURRENT_DESC=""
  if [[ -n "$CURRENT" ]]; then
    DESC_CALL=(ssm describe-parameters --region us-east-1
      --parameter-filters "Key=Name,Values=${PARAM}"
      --query 'Parameters[0].Description' --output text)
    if ! CURRENT_DESC="$("$AWS_BIN" "${DESC_CALL[@]}" 2>/dev/null)"; then
      if DESC_ERR="$("$AWS_BIN" "${DESC_CALL[@]}" 2>&1 >/dev/null)"; then
        DESC_ERR="the read failed, then succeeded when repeated"
      fi
      cr_warn "the description of ${PARAM} could not be read, so a restore would put back the address without its attribution: $(tail -n 1 <<<"$DESC_ERR")"
      CURRENT_DESC=""
    fi
    [[ "$CURRENT_DESC" == "None" ]] && CURRENT_DESC=""
  fi

  # What the parameter lists now, each with its /32, so it compares with what
  # this run was given.
  CURRENT_ADDRESSES=()
  while IFS= read -r entry; do
    [[ -n "$entry" ]] && CURRENT_ADDRESSES+=("$entry")
  done < <(split_list "$CURRENT")

  if (( REMOVE )); then
    if [[ -z "$CURRENT" ]]; then
      echo "Already absent: ${DEV_TESTER} has no staging address parameter. Nothing to do."
      cr_proved "${PARAM} does not exist (read just now)"
      cr_finish
    fi
    ADDRESSES=(${CURRENT_ADDRESSES[@]+"${CURRENT_ADDRESSES[@]}"})
  fi
  NEW_VALUE="$(IFS=','; printf '%s' "${ADDRESSES[*]-}")"

  echo "-- ${DEV_TESTER}'s staging SSH addresses --"
  echo "    parameter: ${PARAM}"
  echo "    now:       ${CURRENT:-(none)}"
  if (( REMOVE )); then
    echo "    after:     (none)"
  else
    echo "    after:     ${NEW_VALUE}"
  fi
  echo "    ports:     ${SSH_PORTS[*]}"

  live_or_die "Nothing has been changed."
  # What the SSH ports admit before anything is written, so a failed apply can
  # tell whether the firewall already carries the change.
  DT_BEFORE_SSH="$(ssh_snapshot)"

  # every_address_admitted -- true when each of this run's addresses is admitted
  # on every SSH port of the live firewall last read.
  every_address_admitted() {
    local one
    for one in "${ADDRESSES[@]}"; do
      ADDRESS="$one"
      admitted_everywhere || return 1
    done
    return 0
  }

  # report_dropped <cidr>...: says of each address this run took off the
  # parameter whether the firewall last read still admits it. The person's own
  # entry is gone; whether the address still reaches the host is decided by
  # whoever else holds it. Named, so it is never mistaken for this account still
  # having access of its own.
  report_dropped() {
    local one
    for one in "$@"; do
      ADDRESS="$one"
      if present_anywhere || COVER="$(still_covered)"; then
        dev_tester_owners "$ADDRESS"
        OTHERS="$DEV_TESTER_OWNERS"
        echo "    ${ADDRESS} is still admitted, because another entry"
        if [[ -n "$OTHERS" ]]; then
          echo "    holds it: the dev-and-tester address of ${OTHERS}."
        else
          echo "    holds it: the administrators' list in the values file, which this run"
          echo "    does not change."
        fi
      else
        echo "    ${ADDRESS} is no longer admitted on ports ${SSH_PORTS[*]}"
      fi
    done
  }

  # The same set is the same list whatever order it was given in.
  sorted_set() { printf '%s\n' "$@" | sort -u | tr '\n' ' '; }
  if (( ! REMOVE )) \
     && [[ "$(sorted_set ${CURRENT_ADDRESSES[@]+"${CURRENT_ADDRESSES[@]}"})" == "$(sorted_set "${ADDRESSES[@]}")" ]] \
     && every_address_admitted; then
    echo ""
    echo "Already authorized: ${PARAM} holds ${NEW_VALUE} and the firewall admits"
    echo "each of them on every SSH port. Nothing to do."
    cr_proved "${PARAM} holds ${NEW_VALUE} and the live firewall admits each on ports ${SSH_PORTS[*]}"
    cr_finish
  fi

  echo ""
  if (( REMOVE )); then
    echo "This deletes ${PARAM}, applies staging's firewall alone, and then reads it"
  else
    echo "This writes ${NEW_VALUE} to ${PARAM}, replacing what it holds, applies"
    echo "staging's firewall alone, and then reads it"
  fi
  echo "back. The values file and every administrator's entry are not touched. The"
  echo "apply replaces staging's firewall rule set, so every staging port closes for"
  echo "a few seconds and reopens."
  echo ""
  if ! confirm_from_tty "Type 'APPLY' to change ${DEV_TESTER}'s staging address: " "APPLY"; then
    echo "Not confirmed; nothing was changed." >&2
    exit 1
  fi

  # From the write until the apply has succeeded, a failure puts the parameter
  # back as it was, but only while the live firewall's SSH ports still admit
  # exactly what they did before the write. Until then the parameter is this
  # run's own change and nothing outside has recorded it, so undoing it is safe
  # and leaves no half-made change pending for whoever applies staging next.
  # Once the firewall has changed, or cannot be read, it may carry the change,
  # and a restore would make the parameter disagree with it (a removed address
  # put back, for the next staging apply to re-admit), so the parameter keeps
  # the change and the closing report says so.
  # A restore that fails is an error in the closing report with the client's own
  # reason, since it leaves a change pending that the next staging apply would
  # carry out.
  RESTORE_PENDING=0
  restore_parameter() {
    local out kept
    (( RESTORE_PENDING )) || return 0
    RESTORE_PENDING=0
    if (( REMOVE )); then kept="${PARAM} stays deleted"; else kept="${PARAM} keeps ${NEW_VALUE}"; fi
    if ! live_read; then
      cr_error "the firewall could not be read afterwards (${LIVE_WHY}), so ${kept}. Re-run this to pick up where it stopped."
      return 0
    fi
    if [[ "$(ssh_snapshot)" != "$DT_BEFORE_SSH" ]]; then
      cr_error "the firewall has changed since the run began, so ${kept}. Re-run this to pick up where it stopped."
      return 0
    fi
    if [[ -n "$CURRENT" ]]; then
      local -a restore_desc=()
      [[ -n "$CURRENT_DESC" ]] && restore_desc=(--description "$CURRENT_DESC")
      if out="$("$AWS_BIN" ssm put-parameter --region us-east-1 --name "$PARAM" --type String \
          --value "$CURRENT" --overwrite ${restore_desc[@]+"${restore_desc[@]}"} 2>&1 >/dev/null)"; then
        echo "== ${PARAM} restored to ${CURRENT}." >&2
      else
        cr_error "could not restore ${PARAM} to ${CURRENT}; set it back before the next staging apply: $(tail -n 1 <<<"$out")"
      fi
    else
      if out="$("$AWS_BIN" ssm delete-parameter --region us-east-1 --name "$PARAM" 2>&1 >/dev/null)"; then
        echo "== ${PARAM} removed again." >&2
      else
        cr_error "could not remove ${PARAM}; delete it before the next staging apply: $(tail -n 1 <<<"$out")"
      fi
    fi
    return 0
  }
  cr_cleanup restore_parameter

  RESTORE_PENDING=1
  if (( REMOVE )); then
    if ! "$AWS_BIN" ssm delete-parameter --region us-east-1 --name "$PARAM" >/dev/null; then
      RESTORE_PENDING=0
      echo "ERROR: could not delete ${PARAM}. Nothing was applied." >&2
      exit 1
    fi
  else
    declare -a DESC=()
    [[ -n "$ATTRIBUTION" ]] && DESC=(--description "$ATTRIBUTION")
    if ! "$AWS_BIN" ssm put-parameter --region us-east-1 --name "$PARAM" --type String \
          --value "$NEW_VALUE" --overwrite ${DESC[@]+"${DESC[@]}"} >/dev/null; then
      RESTORE_PENDING=0
      echo "ERROR: could not write ${PARAM}. Nothing was applied." >&2
      exit 1
    fi
  fi

  # The apply is held to exactly this person's addresses: the old ones that are
  # not kept go out and the new ones come in, so a values file on this machine
  # that disagrees with the live firewall cannot drop an administrator's address
  # on the way through.
  declare -a FIREWALL_NAMES=() DROPPED=()
  if (( REMOVE )); then
    for one in "${ADDRESSES[@]}"; do FIREWALL_NAMES+=(--firewall-remove "$one"); done
  else
    for one in "${ADDRESSES[@]}"; do FIREWALL_NAMES+=(--firewall-add "$one"); done
    for one in ${CURRENT_ADDRESSES[@]+"${CURRENT_ADDRESSES[@]}"}; do
      [[ " ${ADDRESSES[*]} " == *" ${one} "* ]] && continue
      FIREWALL_NAMES+=(--firewall-remove "$one")
      DROPPED+=("$one")
    done
  fi
  echo "== Applying staging's firewall"
  # Run directly, not through cr_run, because the apply may ask on the terminal;
  # its own problems reach this run's report through the library's nested mode.
  if ! bash "$APPLY_CMD" --target "$TARGET" --firewall-only "${FIREWALL_NAMES[@]}"; then
    cr_die "the firewall apply did not complete; ${PARAM} is put back only if the firewall still admits what it did before."
  fi
  RESTORE_PENDING=0

  echo "== Reading the firewall back"
  live_or_die "The apply ran, so the firewall may or may not carry the change."
  if (( REMOVE )); then
    echo "    ${PARAM} is gone."
    report_dropped "${ADDRESSES[@]}"
  else
    for one in "${ADDRESSES[@]}"; do
      ADDRESS="$one"
      if ! admitted_everywhere; then
        cr_error "${INSTANCE} does not admit ${ADDRESS} on every SSH port."
        echo "       The parameter holds it and the apply reported success, so the" >&2
        echo "       staging Terraform did not carry it. Check the plan's warnings." >&2
        exit 1
      fi
      echo "    ${ADDRESS} is admitted on ports ${SSH_PORTS[*]}"
    done
    report_dropped ${DROPPED[@]+"${DROPPED[@]}"}
  fi
  echo ""
  echo "Done, and proved against the firewall rather than the parameter."
  cr_proved "the live firewall on ${INSTANCE}, read back after the apply, agrees with ${PARAM}"
  cr_finish
fi

# ── The identity ─────────────────────────────────────────────────────────────

# A listing reads the values file and nothing else, so it asks no identity.
if [[ -n "$LIST_FOR" ]]; then
  :
elif (( VERIFY_FIREWALL )); then
  # The verify only reads, so any identity that can read the firewall may run
  # it, as for the check.
  aws_profile_ensure || verify_unknown "no AWS identity to read the firewall with"
  [[ -n "${AWS_IDENTITY_ARN:-}" ]] || aws_identity_resolve "${AWS_PROFILE:-}" \
    || verify_unknown "the AWS identity could not be resolved"
elif [[ "$TARGET" == "production" ]]; then
  aws_profile_use "$FOOTBAG_OPERATOR_PROFILE" \
    "The job role is denied production's firewall, so only the directly authenticated identity can change it." \
    || exit 1
  aws_identity_require_direct_user "$FOOTBAG_OPERATOR_USER" || exit 1
else
  aws_profile_ensure || exit 1
  [[ -n "${AWS_IDENTITY_ARN:-}" ]] || aws_identity_resolve "${AWS_PROFILE:-}" || exit 1
  case "$AWS_IDENTITY_ARN" in
    *":user/${FOOTBAG_OPERATOR_USER}") ;;
    *":assumed-role/${FOOTBAG_DEV_TESTER_ROLE}/"?*)
      # The values file holds the administrators' entries. A dev-and-tester's
      # own address is a parameter that onboarding writes, so a session of the
      # job role has no business in this file and is refused before it is read.
      echo "ERROR: this run is a ${FOOTBAG_DEV_TESTER_ROLE} session (${AWS_IDENTITY_ARN##*/})." >&2
      echo "       The values file holds the administrators' entries and is changed only" >&2
      echo "       by the ${FOOTBAG_OPERATOR_USER} IAM user. A dev-and-tester's address is" >&2
      echo "       set by onboarding; a footbag-operator holder re-runs it for a new one." >&2
      exit 1
      ;;
    *)
      echo "ERROR: this run is acting as ${AWS_IDENTITY_ARN}." >&2
      echo "       Staging's allow-list is changed by the ${FOOTBAG_OPERATOR_USER} IAM user," >&2
      echo "       and this is not it." >&2
      exit 1
      ;;
  esac
fi

# The instance as Terraform records it, which a restore from snapshot renames. A
# listing reads the values file alone, so it needs no Terraform either.
if [[ -z "$LIST_FOR" ]]; then
  if ! tf_instance_name "$TARGET"; then
    (( VERIFY_FIREWALL )) && verify_unknown "the ${TARGET} instance name could not be read from Terraform"
    exit 1
  fi
  INSTANCE="$TF_INSTANCE_NAME"
fi

# A values file that cannot be read leaves a verify with nothing to hold the
# firewall to, which is unknown rather than a mismatch; every other run that
# meets one is refused.
values_unreadable() {
  (( VERIFY_FIREWALL )) && verify_unknown "$1"
  exit 1
}

# ── The values file ──────────────────────────────────────────────────────────

TFVARS_LINK="${TFVARS_OVERRIDE:-${REPO_ROOT}/terraform/${TARGET}/terraform.tfvars}"
if [[ ! -e "$TFVARS_LINK" ]]; then
  echo "ERROR: ${TFVARS_LINK} does not exist." >&2
  echo "       Each environment's values file is a symlink into the private" >&2
  echo "       operations checkout, which is a prerequisite for operations work." >&2
  values_unreadable "${TFVARS_LINK} does not exist"
fi
TFVARS_PATH="$(readlink -f "$TFVARS_LINK")"
if [[ -z "$TFVARS_PATH" || ! -f "$TFVARS_PATH" ]]; then
  echo "ERROR: ${TFVARS_LINK} does not resolve to a file (dangling symlink)." >&2
  values_unreadable "${TFVARS_LINK} does not resolve to a file"
fi
case "$TFVARS_PATH" in
  "$REPO_ROOT"/*)
    if ! git -C "$REPO_ROOT" check-ignore -q "$TFVARS_PATH" 2>/dev/null; then
      echo "ERROR: ${TFVARS_PATH} is inside this repository and git does not ignore it." >&2
      echo "       This file carries operator addresses; writing it where git can" >&2
      echo "       pick it up is how those get committed." >&2
      exit 1
    fi
    ;;
esac

# parse_list <file>
# Reads the list and prints what it holds, one record per line, tab-separated:
#   META <first line> <last line>
#   ENTRY <line> <value> <entries on that line> <trailing comment>
# or a single ERROR record naming why it could not be read with certainty.
# Quote-aware, so a comment character inside an entry is not a comment, and a
# bracket inside a comment is refused rather than taken for the end of the list.
parse_list() {
  VAR_NAME="$TFVAR_NAME" awk '
    function fail(msg) { print "ERROR\t" msg; err = 1; exit }
    function scan(s, ln,    i, n, c, inq, val, note, here, j, rest) {
      n = length(s); inq = 0; val = ""; note = ""; here = 0
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (inq) {
          if (c == "\"") { inq = 0; E++; ev[E] = val; el[E] = ln; here++; val = "" }
          else if (c == "\\") fail("an escape inside an entry on line " ln)
          else val = val c
          continue
        }
        if (c == "\"") { inq = 1; continue }
        if (c == "#") { note = substr(s, i); break }
        if (c == "/" && (substr(s, i + 1, 1) == "/" || substr(s, i + 1, 1) == "*"))
          fail("a // or /* comment on line " ln ", which this does not read")
        if (c == "]") {
          state = "done"
          rest = substr(s, i + 1)
          if (rest !~ /^[ \t]*(#.*)?$/) fail("text after the closing bracket on line " ln)
          if (rest ~ /#/) note = substr(rest, index(rest, "#"))
          break
        }
        if (c == "[") fail("a nested list on line " ln)
        if (c == "," || c == " " || c == "\t") continue
        fail("text in the list that is not an entry, on line " ln)
      }
      if (inq) fail("an entry that does not close on line " ln)
      sub(/[ \t]+$/, "", note)
      if (note ~ /[\[\]"]/) fail("list syntax inside the comment on line " ln)
      if (here > 0) for (j = E - here + 1; j <= E; j++) { ec[j] = here; en[j] = note }
    }
    BEGIN { state = "seek"; E = 0 }
    {
      line = $0
      if (state == "seek") {
        if (line ~ ("^[ \t]*" ENVIRON["VAR_NAME"] "[ \t]*=")) {
          if (found) fail("more than one " ENVIRON["VAR_NAME"] " assignment")
          found = 1; start = NR
          if (index(line, "\r")) fail("a carriage return on line " NR)
          rest = substr(line, index(line, "=") + 1)
          if (rest !~ /^[ \t]*\[/) fail("the assignment does not open a list on line " NR)
          state = "list"
          scan(substr(rest, index(rest, "[") + 1), NR)
          if (state == "done") end = NR
        }
        next
      }
      if (state == "list") {
        if (index(line, "\r")) fail("a carriage return on line " NR)
        scan(line, NR)
        if (state == "done") end = NR
      }
    }
    END {
      if (err) exit 1
      if (!found) { print "ERROR\tno " ENVIRON["VAR_NAME"] " assignment"; exit 1 }
      if (state != "done") { print "ERROR\tthe list is never closed"; exit 1 }
      print "META\t" start "\t" end
      for (j = 1; j <= E; j++) print "ENTRY\t" el[j] "\t" ev[j] "\t" ec[j] "\t" en[j]
    }
  ' "$1"
}

if ! grep -qE "^[[:space:]]*${TFVAR_NAME}[[:space:]]*=" "$TFVARS_PATH"; then
  echo "ERROR: no ${TFVAR_NAME} assignment in ${TFVARS_LINK}." >&2
  echo "       Add one rather than letting this script invent it: a firewall" >&2
  echo "       rule written into a file whose shape was guessed is a rule" >&2
  echo "       nobody declared. Nothing done." >&2
  values_unreadable "no ${TFVAR_NAME} assignment in ${TFVARS_LINK}"
fi

PARSED="$(parse_list "$TFVARS_PATH" || true)"
if [[ "$PARSED" == ERROR* || -z "$PARSED" ]]; then
  echo "ERROR: the ${TFVAR_NAME} list in ${TFVARS_LINK} cannot be read with certainty:" >&2
  echo "       ${PARSED#ERROR$'\t'}" >&2
  echo "       Nothing done. Tidy that by hand, then re-run." >&2
  values_unreadable "the ${TFVAR_NAME} list in ${TFVARS_LINK} cannot be read with certainty"
fi

LIST_START="$(awk -F'\t' '$1=="META"{print $2}' <<<"$PARSED")"
LIST_END="$(awk -F'\t' '$1=="META"{print $3}' <<<"$PARSED")"

# Every entry, in canonical form, with its line and the comment it carries.
declare -a E_LINE=() E_CANON=() E_COUNT=() E_NOTE=()
while IFS=$'\t' read -r kind line value count note; do
  [[ "$kind" == "ENTRY" ]] || continue
  if ! WHY="$(canonical_cidr "$value")"; then
    echo "ERROR: the values file carries an entry this cannot read: ${WHY}" >&2
    echo "       Nothing done. Correct it by hand, then re-run." >&2
    exit 1
  fi
  canonical_cidr "$value" >/dev/null
  E_LINE+=("$line"); E_CANON+=("$CANON"); E_COUNT+=("$count"); E_NOTE+=("$note")
done <<<"$PARSED"

# Entries nobody can attribute are reported, never removed by this: whose they
# are is a question for a person, and a removal on a guess can lock somebody out.
for i in "${!E_CANON[@]}"; do
  if [[ -z "${E_NOTE[$i]}" ]]; then
    cr_warn "${E_CANON[$i]} on line ${E_LINE[$i]} names nobody. The file's policy is that every entry says whose it is; attribute or remove it by hand."
  fi
done

# The listing: every entry whose attribution names the account first, exactly
# as an add writes it. Matched on the account name followed by the separator,
# so jane_doe does not match jane_doe_smith, and a first name alone ("Jane;")
# matches nobody's account.
if [[ -n "$LIST_FOR" ]]; then
  for i in "${!E_CANON[@]}"; do
    [[ "${E_NOTE[$i]}" =~ ^#[[:space:]]*"${LIST_FOR}"[[:space:]]*\; ]] && printf '%s\n' "${E_CANON[$i]}"
  done
  cr_unproved "the live firewall: a listing reads the values file only"
  cr_finish
fi

# ── The firewall verify ──────────────────────────────────────────────────────
#
# Every SSH rule held to what the Terraform builds, as sets, so an extra range
# fails as surely as a missing one. A rule is an SSH rule when it is TCP (or
# every protocol) and its port range covers 22 or 2222, so a wide range opened
# by hand is judged as what it admits on those ports.

if (( VERIFY_FIREWALL )); then
  # What the values file declares, each entry once.
  OPERATOR_SET=""
  for c in ${E_CANON[@]+"${E_CANON[@]}"}; do OPERATOR_SET+="${c}"$'\n'; done
  OPERATOR_SET="$(printf '%s' "$OPERATOR_SET" | LC_ALL=C sort -u)"

  # On staging, port 2222 also takes each dev-and-tester's addresses, and the
  # Terraform admits only a canonical single host from them; anything else is
  # left out by it, so it is not expected here either.
  DEV_SET=""
  if [[ "$TARGET" == "staging" ]]; then
    DT_CALL=(ssm get-parameters-by-path --region us-east-1 --path "$DEV_TESTER_PATH" --output json)
    if ! DT_LISTING="$("$AWS_BIN" "${DT_CALL[@]}" 2>/dev/null)"; then
      if DT_ERR="$("$AWS_BIN" "${DT_CALL[@]}" 2>&1 >/dev/null)"; then
        DT_ERR="the read failed, then succeeded when repeated"
      fi
      verify_unknown "the dev-and-tester addresses under ${DEV_TESTER_PATH} could not be read: $(tail -n 1 <<<"$DT_ERR")"
    fi
    DT_ROWS="$(jq -r '.Parameters | if type == "array" then .[] | "\(.Name)\t\(.Value)" else error("no parameter list") end' \
      <<<"$DT_LISTING" 2>&1)" \
      || verify_unknown "the dev-and-tester addresses under ${DEV_TESTER_PATH} could not be parsed: $(tail -n 1 <<<"$DT_ROWS")"
    while IFS=$'\t' read -r dt_name dt_value; do
      [[ -z "$dt_name" ]] && continue
      IFS=',' read -r -a dt_entries <<<"$dt_value"
      for entry in ${dt_entries[@]+"${dt_entries[@]}"}; do
        if [[ "$entry" == */32 ]] && canonical_cidr "$entry" >/dev/null && [[ "$CANON" == "$entry" ]]; then
          DEV_SET+="${entry}"$'\n'
        else
          cr_warn "${dt_name} holds '${entry}', which is not a single host; the staging Terraform leaves it out. Re-run that person's onboarding to correct it."
        fi
      done
    done <<<"$DT_ROWS"
    DEV_SET="$(printf '%s' "$DEV_SET" | LC_ALL=C sort -u)"
  fi

  # The port states, read from stdout alone so a notice the CLI prints beside
  # a successful answer never reaches jq.
  PS_CALL=(lightsail get-instance-port-states --region us-east-1 --instance-name "$INSTANCE" --output json)
  if ! STATES="$("$AWS_BIN" "${PS_CALL[@]}" 2>/dev/null)"; then
    if PS_ERR="$("$AWS_BIN" "${PS_CALL[@]}" 2>&1 >/dev/null)"; then
      PS_ERR="the read failed, then succeeded when repeated"
    fi
    verify_unknown "the port-state read of ${INSTANCE} failed: $(tail -n 1 <<<"$PS_ERR")"
  fi
  if [[ -z "$STATES" ]] || ! jq -e '.portStates | type == "array"
        and all(.[]; (.fromPort | type) == "number" and (.toPort | type) == "number")' \
        >/dev/null 2>&1 <<<"$STATES"; then
    verify_unknown "the port-state read of ${INSTANCE} returned nothing that could be parsed"
  fi

  SSH_RULE='((((.protocol // "tcp") | ascii_downcase) as $pr | $pr == "tcp" or $pr == "all")
    and ((.fromPort <= 22 and .toPort >= 22) or (.fromPort <= 2222 and .toPort >= 2222)))'

  # ssh_admits <port> -- what the live rules admit on that port, one
  # "range<TAB>cidr" or "alias<TAB>name" per line, sorted, each once.
  ssh_admits() {
    jq -r --argjson p "$1" '
      [ .portStates[]
        | select(((.protocol // "tcp") | ascii_downcase) as $pr | $pr == "tcp" or $pr == "all")
        | select(.fromPort <= $p and .toPort >= $p) ]
      | [ (.[] | (.cidrs // [])[] | if test("/") then . else . + "/32" end | "range\t" + .),
          (.[] | (.ipv6Cidrs // [])[] | "range\t" + .),
          (.[] | (.cidrListAliases // [])[] | "alias\t" + .) ]
      | .[]' <<<"$STATES" | LC_ALL=C sort -u
  }

  for port in 22 2222; do
    EXPECTED="$(
      { [[ -n "$OPERATOR_SET" ]] && sed 's/^/range\t/' <<<"$OPERATOR_SET"
        [[ "$port" == 2222 && -n "$DEV_SET" ]] && sed 's/^/range\t/' <<<"$DEV_SET"
        [[ "$port" == 22 ]] && printf 'alias\tlightsail-connect\n'
        true; } | LC_ALL=C sort -u
    )"
    ACTUAL="$(ssh_admits "$port")" || verify_unknown "the rule for port ${port} could not be parsed"
    while IFS=$'\t' read -r kind value; do
      [[ -z "$kind" ]] && continue
      if [[ "$kind" == range && "$value" == */0 ]]; then
        cr_error "port ${port} admits every address (${value}): SSH is open to the internet."
      elif [[ "$kind" == alias ]]; then
        cr_error "port ${port} admits the ${value} alias, which belongs on port 22 alone."
      else
        cr_error "port ${port} admits ${value}, which nothing declares for it."
      fi
    done < <(LC_ALL=C comm -13 <(printf '%s\n' "$EXPECTED") <(printf '%s\n' "$ACTUAL"))
    while IFS=$'\t' read -r kind value; do
      [[ -z "$kind" ]] && continue
      if [[ "$kind" == alias ]]; then
        cr_error "port ${port} lacks the ${value} alias, the Lightsail browser-SSH way back in."
      else
        cr_error "port ${port} does not admit ${value}, which is declared for it."
      fi
    done < <(LC_ALL=C comm -23 <(printf '%s\n' "$EXPECTED") <(printf '%s\n' "$ACTUAL"))
  done

  # Every other rule: none may carry an SSH address or the alias.
  OTHERS="$(jq -r "
      .portStates[] | select(${SSH_RULE} | not)
      | (if .fromPort == .toPort then \"\(.fromPort)\" else \"\(.fromPort)-\(.toPort)\" end) as \$where
      | ((.cidrs // [])[] | if test(\"/\") then . else . + \"/32\" end | \"\(\$where)\trange\t\(.)\"),
        ((.cidrListAliases // [])[] | \"\(\$where)\talias\t\(.)\")" <<<"$STATES")" \
    || verify_unknown "the rules on the other ports could not be parsed"
  while IFS=$'\t' read -r where kind value; do
    [[ -z "$where" ]] && continue
    if [[ "$kind" == alias && "$value" == lightsail-connect ]]; then
      cr_error "port ${where} admits the ${value} alias, which belongs on port 22 alone."
    elif [[ "$kind" == range ]] && grep -qxF -e "$value" <<<"${OPERATOR_SET}"$'\n'"${DEV_SET}"; then
      cr_error "port ${where} admits the SSH address ${value}, which belongs on the SSH ports alone."
    fi
  done <<<"$OTHERS"

  if (( ${#CR_ERRORS[@]} )); then
    echo "       The Terraform builds the firewall from the values file, so an apply of" >&2
    echo "       the ${TARGET} tree (scripts/terraform-apply.sh --target ${TARGET}) puts it back." >&2
    cr_unproved "that the ${TARGET} firewall matches the values file: it does not"
    cr_finish
  fi
  echo "== ${INSTANCE}: ports 22 and 2222 admit exactly what is declared, and no other port carries an SSH address or the alias." >&2
  cr_proved "the live firewall on ${INSTANCE}: port 22 admits exactly the values file's list and the lightsail-connect alias, port 2222 exactly $( [[ "$TARGET" == staging ]] && echo "that list and the dev-and-tester addresses" || echo "that list"), neither admits every address, and no other port carries one of them or the alias"
  cr_finish
fi

FILE_MATCHES=()
for i in "${!E_CANON[@]}"; do
  [[ "${E_CANON[$i]}" == "$ADDRESS" ]] && FILE_MATCHES+=("$i")
done
if (( ${#FILE_MATCHES[@]} > 1 )); then
  echo "ERROR: ${ADDRESS} appears ${#FILE_MATCHES[@]} times in ${TFVARS_LINK}." >&2
  echo "       Which of them is meant is not something to guess. Nothing done." >&2
  exit 1
fi

echo "-- the SSH allow-list for ${TARGET} --"
echo "    instance:  ${INSTANCE}"
echo "    address:   ${ADDRESS}"
echo "    ports:     ${SSH_PORTS[*]}"

live_or_die "Nothing has been changed."

# ── What has to happen ───────────────────────────────────────────────────────
#
# The file and the firewall are asked separately, because they disagree in
# exactly the cases that matter. EDIT says the file must change; APPLY says the
# firewall must be brought to the file.

EDIT=0
APPLY=0
FILE_HAS=0; (( ${#FILE_MATCHES[@]} )) && FILE_HAS=1

if (( ! REMOVE )); then
  if (( FILE_HAS )) && admitted_everywhere; then
    echo ""
    echo "Already authorized: the values file carries ${ADDRESS} and the firewall"
    echo "admits it on every SSH port. Nothing to do."
    cr_proved "the values file carries ${ADDRESS} and the live firewall admits it on ports ${SSH_PORTS[*]}"
    cr_finish
  fi
  # Added whenever the file does not carry it, including when the firewall
  # already admits it: a console change or somebody else's wider range is
  # not a declared entry of this person's, and the next apply undoes the first
  # while the second ends when its owner leaves.
  (( FILE_HAS )) || EDIT=1
  APPLY=1
else
  if (( ! FILE_HAS )) && ! present_anywhere; then
    if COVER="$(still_covered)"; then
      whose "${COVER%% on port*}"
      cr_error "${ADDRESS} is not an entry of its own, but the firewall still admits it through ${COVER}, whose entry reads: ${WHOSE}."
      echo "       Removing an entry cannot end that. Their access has NOT ended." >&2
      exit 1
    fi
    echo ""
    echo "Already absent: neither the values file nor the firewall carries ${ADDRESS}"
    echo "on any SSH port. Nothing to do."
    cr_proved "neither the values file nor the live firewall carries ${ADDRESS} on ports ${SSH_PORTS[*]}"
    cr_finish
  fi
  (( FILE_HAS )) && EDIT=1
  APPLY=1
fi

# ── The edit ─────────────────────────────────────────────────────────────────

TFVARS_TMP=""
cleanup() { [[ -n "$TFVARS_TMP" && -e "$TFVARS_TMP" ]] && rm -f -- "$TFVARS_TMP"; return 0; }
cr_cleanup cleanup

if (( EDIT )); then
  # A literal /tmp rather than TMPDIR, so a caller cannot redirect the staging
  # copy of a values file into a checkout.
  TFVARS_TMP="$(mktemp /tmp/footbag-operator-cidrs.XXXXXX)"
  chmod 600 "$TFVARS_TMP"

  START_HAS_ENTRIES=0; END_HAS_ENTRIES=0
  for i in "${!E_LINE[@]}"; do
    [[ "${E_LINE[$i]}" == "$LIST_START" ]] && START_HAS_ENTRIES=1
    [[ "${E_LINE[$i]}" == "$LIST_END" ]] && END_HAS_ENTRIES=1
  done
  SINGLE_LINE=0; (( LIST_START == LIST_END )) && SINGLE_LINE=1
  if (( ! SINGLE_LINE )) && (( START_HAS_ENTRIES || END_HAS_ENTRIES )); then
    echo "ERROR: the ${TFVAR_NAME} list puts entries on its opening or closing line and" >&2
    echo "       across other lines too. This edits one entry per line, or the whole" >&2
    echo "       list on the assignment line, and nothing in between. Nothing done." >&2
    exit 1
  fi

  if (( REMOVE )); then
    k="${FILE_MATCHES[0]}"
    if (( ${#E_CANON[@]} <= 1 )); then
      echo "ERROR: removing ${ADDRESS} would empty ${TFVAR_NAME}, leaving a firewall" >&2
      echo "       that admits nobody on the SSH ports. Add another operator's address" >&2
      echo "       first, or accept that the Lightsail access path is the only way in" >&2
      echo "       and do it deliberately rather than as a side effect of a departure." >&2
      exit 1
    fi
    if (( E_COUNT[k] > 1 )) && [[ -n "${E_NOTE[$k]}" ]]; then
      echo "ERROR: ${ADDRESS} shares line ${E_LINE[$k]} with another entry, under one" >&2
      echo "       comment: ${E_NOTE[$k]}" >&2
      echo "       Taking it off would leave that comment attributing an address that is" >&2
      echo "       gone, or move it onto the entry beside it. Put each entry on a line of" >&2
      echo "       its own with its own comment, then re-run. Nothing done." >&2
      exit 1
    fi
    # The lines rebuilt: the one entry's line, and nothing else.
    TARGET_LINE="${E_LINE[$k]}"
    KEEP_ON_LINE=()
    for i in "${!E_LINE[@]}"; do
      [[ "${E_LINE[$i]}" == "$TARGET_LINE" && "$i" != "$k" ]] && KEEP_ON_LINE+=("\"${E_CANON[$i]}\"")
    done
    JOINED=""
    for v in ${KEEP_ON_LINE[@]+"${KEEP_ON_LINE[@]}"}; do JOINED+="${JOINED:+, }${v}"; done
    TARGET_LINE="$TARGET_LINE" SINGLE="$SINGLE_LINE" JOINED="$JOINED" VAR_NAME="$TFVAR_NAME" \
    NOTE="${E_NOTE[$k]}" awk '
      NR == ENVIRON["TARGET_LINE"] + 0 {
        if (ENVIRON["SINGLE"] == "1") {
          printf "%s = [%s]%s\n", ENVIRON["VAR_NAME"], ENVIRON["JOINED"], (ENVIRON["NOTE"] == "" ? "" : " " ENVIRON["NOTE"])
          next
        }
        if (ENVIRON["JOINED"] == "") next
        indent = $0; sub(/[^ \t].*$/, "", indent)
        printf "%s%s,\n", indent, ENVIRON["JOINED"]
        next
      }
      { print }
    ' "$TFVARS_PATH" > "$TFVARS_TMP"
  else
    NEW_LINE_TEXT="\"${ADDRESS}\", # ${ATTRIBUTION}"
    if (( SINGLE_LINE )); then
      # The whole list on the assignment line is opened out, one entry per
      # line, which is the only shape a second attributed entry fits. An
      # existing entry keeps its comment only where it is the line's sole
      # entry; a comment shared by several could belong to any of them.
      SINGLE_NOTE=""
      for i in "${!E_LINE[@]}"; do SINGLE_NOTE="${E_NOTE[$i]}"; done
      if (( ${#E_CANON[@]} > 1 )) && [[ -n "$SINGLE_NOTE" ]]; then
        echo "ERROR: the ${TFVAR_NAME} list is on one line under one comment for several" >&2
        echo "       entries: ${SINGLE_NOTE}" >&2
        echo "       Opening it out would have to guess which entry the comment belongs" >&2
        echo "       to. Put each entry on a line of its own first. Nothing done." >&2
        exit 1
      fi
      BODY=""
      for i in "${!E_CANON[@]}"; do
        BODY+="  \"${E_CANON[$i]}\","
        [[ -n "${E_NOTE[$i]}" ]] && BODY+=" ${E_NOTE[$i]}"
        BODY+=$'\n'
      done
      BODY+="  ${NEW_LINE_TEXT}"$'\n'
      TARGET_LINE="$LIST_START" BODY="$BODY" VAR_NAME="$TFVAR_NAME" awk '
        NR == ENVIRON["TARGET_LINE"] + 0 { printf "%s = [\n%s]\n", ENVIRON["VAR_NAME"], ENVIRON["BODY"]; next }
        { print }
      ' "$TFVARS_PATH" > "$TFVARS_TMP"
    else
      INDENT="  "
      if (( ${#E_LINE[@]} )); then
        INDENT="$(sed -n "${E_LINE[-1]}p" "$TFVARS_PATH" | sed 's/[^ \t].*$//')"
      fi
      TARGET_LINE="$LIST_END" ADD="${INDENT}${NEW_LINE_TEXT}" awk '
        NR == ENVIRON["TARGET_LINE"] + 0 { print ENVIRON["ADD"] }
        { print }
      ' "$TFVARS_PATH" > "$TFVARS_TMP"
    fi
  fi

  # Proved before it is shown, rather than trusted: the rewritten list is read
  # back with the same parser and must hold exactly the old entries plus or
  # minus this one, every line outside the list must be byte for byte what it
  # was, and the whole file must still be valid HCL.
  NEW_PARSED="$(parse_list "$TFVARS_TMP" || true)"
  if [[ "$NEW_PARSED" == ERROR* || -z "$NEW_PARSED" ]]; then
    echo "ERROR: the rewritten list could not be read back (${NEW_PARSED#ERROR$'\t'}). Nothing done." >&2
    exit 1
  fi
  EXPECTED="$(printf '%s\n' "${E_CANON[@]}" | { if (( REMOVE )); then grep -vxF "$ADDRESS"; else cat; printf '%s\n' "$ADDRESS"; fi; } | sort)"
  GOT=""
  while IFS=$'\t' read -r kind _ value _ _; do
    [[ "$kind" == "ENTRY" ]] || continue
    canonical_cidr "$value" >/dev/null || { echo "ERROR: the rewrite produced an unreadable entry. Nothing done." >&2; exit 1; }
    GOT+="${CANON}"$'\n'
  done <<<"$NEW_PARSED"
  GOT="$(printf '%s' "$GOT" | sort)"
  if [[ "$GOT" != "$EXPECTED" ]]; then
    echo "ERROR: the rewritten list does not hold exactly the old entries with" >&2
    echo "       ${ADDRESS} $( (( REMOVE )) && echo removed || echo added ). Nothing done." >&2
    exit 1
  fi
  NEW_START="$(awk -F'\t' '$1=="META"{print $2}' <<<"$NEW_PARSED")"
  NEW_END="$(awk -F'\t' '$1=="META"{print $3}' <<<"$NEW_PARSED")"
  if [[ "$(head -n $(( LIST_START - 1 )) "$TFVARS_PATH")" != "$(head -n $(( NEW_START - 1 )) "$TFVARS_TMP")" ]] \
     || [[ "$(tail -n +$(( LIST_END + 1 )) "$TFVARS_PATH")" != "$(tail -n +$(( NEW_END + 1 )) "$TFVARS_TMP")" ]]; then
    echo "ERROR: the rewrite changed a line outside the ${TFVAR_NAME} list. Nothing done." >&2
    exit 1
  fi
  if ! FMT_ERR="$("$TERRAFORM_BIN" fmt - <"$TFVARS_TMP" 2>&1 >/dev/null)"; then
    cr_die "the rewritten values file is not valid HCL. Nothing done. terraform fmt said: $(tail -n 1 <<<"$FMT_ERR")"
  fi

  echo ""
  echo "The change to ${TFVARS_LINK}:"
  echo ""
  # diff exits 1 when the files differ, which is the point of showing it; only
  # its exit 2, a file it could not read, stops the run.
  diff -u "$TFVARS_PATH" "$TFVARS_TMP" || [[ $? == 1 ]]
  echo ""
fi

if (( REMOVE )); then
  echo "This takes ${ADDRESS} off ${TARGET}'s SSH allow-list, applies, and then reads"
else
  echo "This puts ${ADDRESS} on ${TARGET}'s SSH allow-list, applies, and then reads"
fi
echo "the live firewall back and refuses to report success unless it agrees."
(( EDIT )) || echo "The values file already says so; the firewall is what is behind it."
echo ""

# Production's apply asks at the terminal, so a production run with no terminal
# is refused before the file is written rather than after.
if [[ "$TARGET" == "production" ]] && ! { true >/dev/tty; } 2>/dev/null; then
  echo "ERROR: no terminal, and production's apply asks at one. Nothing written." >&2
  exit 1
fi
# Production has one confirmation: the apply's typed APPLY, asked after
# Terraform's plan shows what the firewall will become, and answered by nothing
# but the operator. Staging's apply asks nothing, so staging asks here, once.
if [[ "$TARGET" == "production" ]]; then
  echo "The one APPLY comes after Terraform's plan, below. If the apply does not go"
  echo "ahead, the values file is put back as it was."
  echo ""
elif ! confirm_from_tty "Type 'APPLY' to change ${TARGET}'s allow-list: " "APPLY"; then
  echo "Not confirmed; nothing was changed." >&2
  exit 1
fi

# On production the values file is written before the one confirmation, so a
# copy of what it held is kept until the apply has gone ahead.
VALUES_BACKUP=""
# Cleared from just before the apply until its outcome is settled; the
# interrupt path reads it to decide whether a write is still to be judged.
APPLY_SETTLED=1
backup_cleanup() { [[ -n "$VALUES_BACKUP" && -e "$VALUES_BACKUP" ]] && rm -f -- "$VALUES_BACKUP"; return 0; }
cr_cleanup backup_cleanup

BEFORE_SSH="$(ssh_snapshot)"

# undo_if_unapplied <exit>: after a production apply that did not end cleanly.
# This run's write is undone only when the live firewall's SSH ports admit
# exactly what they did before the run, so nothing it asked for has landed. A
# firewall that has changed, or cannot be read, may carry part of the change,
# so the write is kept and the report says so rather than making the file
# disagree with the firewall.
undo_if_unapplied() {
  APPLY_SETTLED=1
  if live_read && [[ "$(ssh_snapshot)" == "$BEFORE_SSH" ]]; then
    tfvars_replace "$TFVARS_PATH" < "$VALUES_BACKUP"
    cr_error "the apply was declined, refused or failed (exit $1). The firewall's SSH ports admit what they did before, so the values file was restored; nothing was applied."
  elif [[ -n "$LIVE_WHY" ]]; then
    cr_error "the apply did not complete (exit $1), and the firewall could not be read afterwards (${LIVE_WHY}), so the values file keeps the change. Re-run this to pick up where it stopped."
  else
    cr_error "the apply did not complete (exit $1), and the firewall has changed since the run began, so the values file keeps the change. Re-run this to pick up where it stopped."
  fi
}
on_unsettled_exit() {
  local status
  status="$(cr_exit_status)"
  (( status != 0 && ! APPLY_SETTLED )) || return 0
  undo_if_unapplied "$status"
}
cr_cleanup on_unsettled_exit

if (( EDIT )); then
  if [[ "$TARGET" == "production" ]]; then
    VALUES_BACKUP="$(mktemp /tmp/footbag-operator-cidrs-backup.XXXXXX)"
    chmod 600 "$VALUES_BACKUP"
    cat "$TFVARS_PATH" > "$VALUES_BACKUP"
  fi
  tfvars_replace "$TFVARS_PATH" < "$TFVARS_TMP"
  if ! cmp -s "$TFVARS_TMP" "$TFVARS_PATH"; then
    # Kept, not cleaned up: the cleanup removes only the path it is given.
    KEPT="$TFVARS_TMP"
    TFVARS_TMP=""
    cr_die "${TFVARS_PATH} does not hold what was written. The intended content is kept at ${KEPT} so nothing is lost; compare the two."
  fi
  echo "== ${TFVAR_NAME} written"
fi

echo "== Applying ${TARGET}'s firewall"
# Held to the firewall and this one address: the values file changes only this
# entry, so the only SSH change the plan may carry is this address going in or
# out, and anything else pending in the tree is refused by name rather than
# carried by the typed word for one address.
declare -a FIREWALL_NAME=(--firewall-add "$ADDRESS")
(( REMOVE )) && FIREWALL_NAME=(--firewall-remove "$ADDRESS")
# Run directly, not through cr_run, because production's apply asks on the
# terminal; its own problems reach this run's report through nested mode.
[[ -n "$VALUES_BACKUP" ]] && APPLY_SETTLED=0
apply_rc=0
bash "$APPLY_CMD" --target "$TARGET" --firewall-only "${FIREWALL_NAME[@]}" || apply_rc=$?
if (( apply_rc != 0 )) && [[ -n "$VALUES_BACKUP" ]]; then
  undo_if_unapplied "$apply_rc"
  exit 1
fi
APPLY_SETTLED=1
if (( apply_rc != 0 )); then
  cr_error "the apply did not complete, so the firewall is whatever it left."
  echo "       The values file carries the intended state: re-run this to pick up" >&2
  echo "       where it stopped." >&2
  exit 1
fi

# ── Prove it ─────────────────────────────────────────────────────────────────

echo "== Reading the firewall back"
live_or_die "The apply ran, so the firewall may or may not carry the change."
if (( REMOVE )); then
  if present_anywhere; then
    cr_error "${INSTANCE} still carries ${ADDRESS} on an SSH port. Their access has NOT ended."
    HELD_BY=""
    if [[ "$TARGET" == "staging" ]]; then
      dev_tester_owners "$ADDRESS"
      HELD_BY="$DEV_TESTER_OWNERS"
    fi
    if [[ -n "$HELD_BY" ]]; then
      echo "       It is also the dev-and-tester address of ${HELD_BY}, which the staging" >&2
      echo "       firewall admits from that parameter; offboarding that person removes it." >&2
    else
      echo "       The apply reported success, so what it applied did not remove" >&2
      echo "       this address." >&2
    fi
    echo "       Their access has NOT ended." >&2
    exit 1
  fi
  if COVER="$(still_covered)"; then
    whose "${COVER%% on port*}"
    cr_error "${ADDRESS} is off the list, but the firewall still admits it through ${COVER}, whose entry reads: ${WHOSE}."
    echo "       Their access has NOT ended." >&2
    exit 1
  fi
  echo "    ${ADDRESS} is no longer admitted on ports ${SSH_PORTS[*]}"
else
  if ! admitted_everywhere; then
    cr_error "${INSTANCE} does not admit ${ADDRESS} on every SSH port."
    echo "       The apply reported success, so what it applied did not carry" >&2
    echo "       this address. They still cannot reach the host." >&2
    exit 1
  fi
  echo "    ${ADDRESS} is admitted on ports ${SSH_PORTS[*]}"
fi

echo ""
echo "Done, and proved against the firewall rather than the file."
cr_proved "the live firewall on ${INSTANCE}, read back after the apply, agrees with the values file for ${ADDRESS}"
cr_finish
