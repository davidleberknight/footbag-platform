#!/usr/bin/env bash
# rehearse-planned-maintenance.sh
#
# The planned-maintenance rehearsal, as one command.
#
# WHAT IT PROVES.
#
# That the deliberate maintenance window actually works on the real
# distribution, before anyone needs it:
#
#   1. Every page path answers 503 carrying the branded page, not the storage
#      service's XML.
#   2. The page's own URL still answers 200 while the window is up, which is what
#      the custom-error routing resolves against.
#   3. Turning the flag off puts the site back.
#
# It is deliberately NOT the cutover lever. The cutover's migration notice lives
# in the distribution's viewer-request function and is served per hostname; this
# flag swaps the default cache behaviour's origin, which blanks every hostname
# the distribution answers on, preview included. The two are different acts with
# different blast radii and this script rehearses only the second.
#
# WHY IT IS A SCRIPT AND NOT A RUNBOOK.
#
# The sequence is flag on, apply, check, flag off, apply, check. Typed from
# memory it loses a step, and the step it loses is the last one, which leaves
# production serving a maintenance page to the public with nothing recording
# that it should not be. Nothing alarms on that state either: the CloudFront 5xx
# alarm counts the window's own deliberate 503s and cannot tell them from an
# outage. So the run owns its own reversal, and when it cannot finish it says so
# in terms an operator cannot miss.
#
# WHAT IT REFUSES.
#
#   - Any target but staging or production. Both trees carry the same
#     maintenance-page resources and the same flag, so the window is rehearsed
#     on staging first and then on production.
#   - A run where the page object is not in the bucket. The window would then
#     serve the storage service's 403 XML on every path, which is the exact
#     failure the maintenance page exists to prevent, and it is what production
#     did before the object became Terraform-managed. Checked by fetching, not by
#     asking.
#   - A run where the flag does not already read false. The script restores what
#     it changed and nothing else; a flag someone else set true may be true on
#     purpose.
#   - A run with no terminal, unless --yes is given on staging or in synthetic
#     mode. Raising and lowering the window each stop for a typed confirmation,
#     and a run that cannot be confirmed must refuse rather than proceed.
#
# WHAT IT NEVER DOES.
#
# Apply on the trap. An interrupted run restores the values file, because the run
# is what changed it, and then reports the live state and stops. Applying to
# production unattended is the thing the confirmation exists to prevent, and a
# trap is the least attended moment there is.
#
# Usage:
#   scripts/rehearse-planned-maintenance.sh --target staging
#   scripts/rehearse-planned-maintenance.sh --target production
#
# It verifies against the target's own distribution domain from terraform
# output, which is the right answer before the custom domain is live and after.
#
# Flags:
#   --target <env>   Required, no default: staging or production.
#   --tfvars <path>  Synthetic mode: rewrite a local file, run the injected apply
#                    command, and never touch a real environment. The test path.
#   --yes            Accept this script's two confirmations without a terminal.
#                    Refused in a real production run; accepted on staging and
#                    in synthetic mode.
#
# Exits 0 when the whole cycle passed and the flag is back to false, 1 when any
# step failed, 2 on invalid invocation.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Sourced for confirm_from_tty. Sourced before the flag loop because the library
# assigns the accept-without-asking flag unconditionally, and a caller parsing
# its own flags first would have the answer overwritten.
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"

TARGET=""
DOMAIN=""
TFVARS_OVERRIDE=""
SYNTHETIC=0

# The apply command lives in one place so the preview and the command actually
# run cannot drift apart. The injected form exists only so a test can assert the
# real argument list; it is never set in operator use, and on its own it is not a
# safety interlock. What keeps a test away from real infrastructure is synthetic
# mode, which --tfvars turns on.
APPLY_CMD="${FOOTBAG_MAINT_APPLY_CMD:-$REPO_ROOT/scripts/terraform-apply.sh}"
if [[ -n "${FOOTBAG_MAINT_APPLY_CMD:-}" ]]; then
  echo "SYNTHETIC: apply command='${APPLY_CMD}' -- not the real apply." >&2
  echo "           Pass --tfvars as well, or this run applies for real." >&2
fi

# Likewise for the fetch, so the verification can be driven without a network.
CURL_CMD="${FOOTBAG_MAINT_CURL_CMD:-curl}"
if [[ -n "${FOOTBAG_MAINT_CURL_CMD:-}" ]]; then
  echo "SYNTHETIC: fetch command='${CURL_CMD}' -- not reaching the real edge." >&2
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --tfvars)
      TFVARS_OVERRIDE="${2:-}"
      SYNTHETIC=1
      shift 2 || { echo "ERROR: --tfvars requires a path" >&2; exit 2; }
      ;;
    --yes) ASSUME_YES=yes; shift ;;
    -h|--help)
      sed -n '2,/^set -euo pipefail/{/^set -euo pipefail/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

# ── Refusals that cost nothing to check ──────────────────────────────────────

if [[ -z "$TARGET" ]]; then
  echo "ERROR: name the environment with --target. There is no default." >&2
  exit 2
fi

if [[ "$TARGET" != "staging" && "$TARGET" != "production" ]]; then
  echo "ERROR: --target must be staging or production (got '$TARGET')." >&2
  exit 2
fi

if [[ "$ASSUME_YES" == "yes" && "$SYNTHETIC" -eq 0 && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes is refused for a real production run." >&2
  echo "       This run applies to production twice. Each apply stops for a" >&2
  echo "       typed confirmation and no flag supplies it in advance." >&2
  exit 2
fi

# One closing report from here on: every refusal, every unmet expectation and a
# window left up are listed once at the end. Sourced after the usage checks, so
# they keep their plain exits; the library owns the exit and signal traps, so
# the restore below is a registered cleanup.
# shellcheck source=lib/closing-report.sh
source "$REPO_ROOT/scripts/lib/closing-report.sh"

TF_DIR="terraform/${TARGET}"
TFVAR_NAME="enable_planned_maintenance"

# ── The values file ──────────────────────────────────────────────────────────

TFVARS_PATH="${TFVARS_OVERRIDE:-$TF_DIR/terraform.tfvars}"
if [[ ! -f "$TFVARS_PATH" ]]; then
  cr_error "no values file at $TFVARS_PATH."
  echo "       Each environment's terraform.tfvars is a symlink into the" >&2
  echo "       maintainers' private operations checkout. Without that checkout" >&2
  echo "       the link dangles and nothing here can be planned or applied." >&2
  exit 1
fi

read_flag() {
  awk -v name="$TFVAR_NAME" '
    $0 ~ "^[ \t]*" name "[ \t]*=" {
      line = $0
      sub(/^[^=]*=[ \t]*/, "", line)
      gsub(/[ \t"]/, "", line)
      sub(/#.*$/, "", line)
      print line
      exit
    }
  ' "$1"
}

CURRENT="$(read_flag "$TFVARS_PATH")"
if [[ -z "$CURRENT" ]]; then
  cr_error "no $TFVAR_NAME assignment in $TFVARS_PATH."
  echo "       Add one rather than letting this script invent the line." >&2
  exit 1
fi
if [[ "$CURRENT" != "false" ]]; then
  cr_error "$TFVAR_NAME already reads \"$CURRENT\"."
  echo "       This run restores what it changed and nothing else. A flag that" >&2
  echo "       is already true may be true on purpose, and turning it off here" >&2
  echo "       would end someone else's window. Settle that first." >&2
  exit 1
fi

# ── Cleanup, on every exit path ──────────────────────────────────────────────
#
# One handler, not one per step: a second trap REPLACES the first, so a later
# step installing its own would silently stop restoring the values file.

ORIGINAL_TFVARS=""
# 0: nothing applied; 1: the raising apply started and did not finish; 2: the
# window is up.
WINDOW_APPLIED=0
CYCLE_COMPLETE=0
TMPS=()

cleanup() {
  local f
  for f in ${TMPS[@]+"${TMPS[@]}"}; do
    [[ -n "$f" ]] && rm -f "$f" 2>/dev/null
  done
  # Restore the declared value. This undoes what the run itself wrote and
  # nothing beyond it.
  if [[ -n "$ORIGINAL_TFVARS" && -f "$TFVARS_PATH" ]]; then
    if [[ "$(read_flag "$TFVARS_PATH")" != "$CURRENT" ]]; then
      printf '%s' "$ORIGINAL_TFVARS" | tfvars_replace "$TFVARS_PATH"
      echo "  values file restored to $TFVAR_NAME = $CURRENT" >&2
    fi
  fi
  # The live environment is a different matter. If the window went up and the
  # closing apply did not run, the environment is still serving the maintenance
  # page and only an apply brings it back. This run will not apply unattended, so
  # it says so instead, as loudly as it can.
  #
  # A raising apply that failed or was interrupted part way may already have
  # switched the distribution, so its state is unknown rather than normal. The
  # fix is the same apply, which is harmless if nothing switched.
  if (( WINDOW_APPLIED == 1 )); then
    cr_error "${TARGET} may be serving the maintenance page: the apply that raises the window did not finish"
    echo "" >&2
    echo "########################################################################" >&2
    echo "## ${TARGET^^} MAY BE SERVING THE MAINTENANCE PAGE." >&2
    echo "##" >&2
    echo "## The apply that raises the window failed or was interrupted part way," >&2
    echo "## so the live distribution may already have switched. The values file" >&2
    echo "## has been restored to $TFVAR_NAME = false, so the fix is one apply" >&2
    echo "## with no further edit, harmless if nothing switched:" >&2
    echo "##" >&2
    echo "##     bash scripts/terraform-apply.sh --target ${TARGET}" >&2
    echo "##" >&2
    echo "## Nothing will alarm on this state. The CloudFront 5xx alarm counts" >&2
    echo "## the window's own 503s and cannot tell them from an outage." >&2
    echo "########################################################################" >&2
  fi
  if (( WINDOW_APPLIED == 2 && CYCLE_COMPLETE == 0 )); then
    cr_error "${TARGET} is still serving the maintenance page: this run put the window up and did not take it down"
    echo "" >&2
    echo "########################################################################" >&2
    echo "## ${TARGET^^} IS STILL SERVING THE MAINTENANCE PAGE." >&2
    echo "##" >&2
    echo "## This run put the window up and did not take it down. The values" >&2
    echo "## file has been restored to $TFVAR_NAME = false, so the fix is one" >&2
    echo "## apply with no further edit:" >&2
    echo "##" >&2
    echo "##     bash scripts/terraform-apply.sh --target ${TARGET}" >&2
    echo "##" >&2
    echo "## Nothing will alarm on this state. The CloudFront 5xx alarm counts" >&2
    echo "## the window's own 503s and cannot tell them from an outage." >&2
    echo "########################################################################" >&2
  fi
  return 0
}
cr_cleanup cleanup

ORIGINAL_TFVARS="$(cat "$TFVARS_PATH")"

# ── Where to verify ──────────────────────────────────────────────────────────

# The target's own distribution, and no address typed beside it: a rehearsal
# that switched one environment's flag and verified against another address
# would report a window it never observed.
if [[ "$SYNTHETIC" -eq 0 ]]; then
  # The read below discards its own stderr, so a dead credential would arrive
  # here as an empty domain and be reported as an uninitialised tree. A
  # synthetic run reaches no account.
  aws_profile_ensure || cr_die "no AWS identity is available for the terraform output read; nothing changed"
  DOMAIN="$(terraform -chdir="$TF_DIR" output -raw cloudfront_domain 2>/dev/null || true)"
  if [[ -z "$DOMAIN" || "$DOMAIN" == "null" ]]; then
    cr_error "could not read the distribution domain from terraform output."
    echo "       Initialise the tree first." >&2
    exit 1
  fi
fi
DOMAIN="${DOMAIN:-synthetic.invalid}"

# The page checks are shared with the gate setter, which raises and lowers the
# same window for an incident, so the two cannot disagree on what a raised
# window looks like. This run counts the results for its own gate line.
# shellcheck source=lib/maintenance-page-check.sh
source "${REPO_ROOT}/scripts/lib/maintenance-page-check.sh"
PASS=0
FAIL=0
mpc_pass() { printf '  ok    %s\n' "$1"; PASS=$((PASS + 1)); }
mpc_fail() { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL + 1)); cr_error "$1"; }

# The reason is printed above by the check itself.
mpc_page_marker "$REPO_ROOT" || cr_die "the maintenance page has no heading to verify the window against; nothing changed."

run_apply() {
  echo ""
  echo "-- apply: $TARGET --"
  if ! "$APPLY_CMD" --target "$TARGET"; then
    cr_error "the apply failed."
    return 1
  fi
  return 0
}

write_flag() {
  local value="$1" tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/footbag-maint-tfvars.XXXXXX")"
  TMPS+=("$tmp")
  VALUE="$value" VAR_NAME="$TFVAR_NAME" awk '
    BEGIN { pattern = "^[ \t]*" ENVIRON["VAR_NAME"] "[ \t]*=" }
    $0 ~ pattern && !done {
      match($0, pattern "[ \t]*")
      printf "%s%s\n", substr($0, 1, RLENGTH), ENVIRON["VALUE"]
      done = 1
      next
    }
    { print }
  ' "$TFVARS_PATH" > "$tmp"
  # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
  tfvars_replace "$TFVARS_PATH" < "$tmp"
}

# ── Precondition: the page is actually in the bucket ─────────────────────────

echo "== planned-maintenance rehearsal: $TARGET =="
echo "   verifying against: $DOMAIN"
echo ""
# Said up front because identical prompts in one run are how an operator learns
# to type through them without reading, which is the opposite of what they are
# for. Two are this script's. On production the apply wrapper it calls adds one
# after each plan, and those two are the ones that matter. On staging the
# wrapper shows each plan and applies it without a typed word, by design, so
# the run stops only twice.
if [[ "$TARGET" == "production" ]]; then
  echo "This run will stop for a typed APPLY four times, in this order:"
  echo ""
  echo "  1. here, to raise the window. Everything after it is public downtime."
  echo "  2. the apply wrapper, AFTER showing you a plan. Read that one: the"
  echo "     default cache behaviour's origin should move to the maintenance"
  echo "     bucket and 403/404 error mappings should appear. Anything touching"
  echo "     the database, the host or DNS means the tree carries other pending"
  echo "     work, and you should answer no."
  echo "  3. here, to take the window down."
  echo "  4. the apply wrapper again, AFTER showing you the reverse plan."
  echo ""
  echo "Between 1 and 4 the site is down to the public. There is no timer: the"
  echo "window stays up for as long as you take over the plans."
else
  echo "This run will stop for a typed APPLY twice, in this order:"
  echo ""
  echo "  1. here, to raise the window. Everything after it is downtime on ${TARGET}."
  echo "  2. here, to take the window down."
  echo ""
  echo "After each, the apply wrapper shows its plan and applies it without"
  echo "stopping, which is deliberate for ${TARGET}. Anything else pending in the"
  echo "tree is applied with it, so settle other pending work before typing"
  echo "the first APPLY. Between 1 and the second apply ${TARGET} serves the"
  echo "maintenance page. There is no timer."
fi
echo ""
echo "-- precondition: the page object is in place --"
PAGE_STATUS="$(mpc_status "$CURL_CMD" "$DOMAIN" "$MPC_PAGE_PATH")"
if [[ "$PAGE_STATUS" != "200" ]]; then
  cr_error "$MPC_PAGE_PATH answered $PAGE_STATUS, expected 200."
  echo "       The page object is not in the bucket, so raising the window would" >&2
  echo "       serve the storage service's error on every path instead of the" >&2
  echo "       branded page. Terraform places the object; run the apply first:" >&2
  echo "" >&2
  echo "           bash scripts/terraform-apply.sh --target $TARGET" >&2
  exit 1
fi
mpc_pass "$MPC_PAGE_PATH: 200 before the window"

# ── Raise the window ─────────────────────────────────────────────────────────

echo ""
echo "-- raising the window --"
echo "This applies to $TARGET and every page path will serve the maintenance"
echo "page until this run takes it down. Expect the CloudFront 5xx alarm to fire:"
echo "it counts the window's own 503s and cannot tell them from an outage. It"
echo "clears through its own OK action when the window comes down."
echo ""
if ! confirm_from_tty "Type APPLY to raise the maintenance window on ${TARGET}: " "APPLY"; then
  cr_die "Aborted: nothing changed."
fi

write_flag true
# Set before the apply: from its first change the live state is no longer known
# to be normal, so a failure or an interrupt during it is reported, not assumed
# harmless.
WINDOW_APPLIED=1
run_apply || exit 1
WINDOW_APPLIED=2

# ── Verify the window ────────────────────────────────────────────────────────

echo ""
echo "-- verifying the window --"
# Every failure is counted and reported by mpc_fail; the run goes on to take
# the window down whatever the check found.
mpc_verify "$CURL_CMD" "$DOMAIN" up || [[ $? == 1 ]]

# ── Take it down ─────────────────────────────────────────────────────────────

echo ""
echo "-- taking the window down --"
if ! confirm_from_tty "Type APPLY to return ${TARGET} to normal service: " "APPLY"; then
  cr_die "Refused to take the window down. ${TARGET} is still serving the page."
fi

write_flag false
run_apply || exit 1
CYCLE_COMPLETE=1

echo ""
echo "-- verifying normal service --"
mpc_verify "$CURL_CMD" "$DOMAIN" down || [[ $? == 1 ]]

echo ""
echo "  passed: ${PASS}   failed: ${FAIL}"
if [[ "$FAIL" -gt 0 ]]; then
  echo "GATE: PLANNED-MAINTENANCE FAIL: ${FAIL} expectation(s) unmet"
  cr_finish
fi
echo "GATE: PLANNED-MAINTENANCE PASS: the window raised, served the branded page"
echo "      on every page path, and came down again with the flag back to false."
cr_proved "the window raised, served the branded page on every page path, and came down again with the flag back to false"
cr_finish
