#!/usr/bin/env bash
# production-live-marker.sh
#
# Reads and moves the production-live marker,
# /footbag/production/app/production_live.
#
# The marker is the switch that decides whether production may still be
# treated as a scratch environment. While it reads "false" (pre-live) the
# database-replacing deploy is permitted and a Stripe test-mode key is
# accepted; while it reads "true" (live) both are refused, with no bypass flag.
# Returning it to pre-live is this script's --set pre-live.
#
# Why this is a script and not `terraform apply`: the marker resource in
# terraform/production/ssm.tf carries `lifecycle { ignore_changes = [value] }`
# precisely so that a routine apply can never silently revert a live
# production to pre-live and re-arm the destructive deploy paths. That means
# Terraform cannot move the marker in either direction, and an operator told
# to "run terraform apply to restore the marker" would watch it change nothing
# and stay refused. Both the flip and the restore are deliberate out-of-band
# put-parameter calls, and this is where they live.
#
# The marker is a plain String parameter (no KMS): it is a state flag, not a
# secret, and the deploy guards read it with the host's own runtime profile.
#
# REFUSED: going live while the CloudFront-to-origin hop is not https-only, read
# from the live distribution (scripts/lib/origin-tls.sh), because going live is
# what lets real member data onto production. Also refused: moving the marker
# when its current value cannot be read, since a read that fails is not a state.
#
# REFUSED: returning to pre-live once the cutover is recorded complete on the
# host, asked of the host's own cutover guard (scripts/cutover-marker-host.sh
# --check-guard, handed the host's sudo password, which this run asks for once
# at the terminal); a host that cannot answer refuses too.
#
# Test seam: PRODUCTION_LIVE_CUTOVER_CHECK_BIN replaces that host check,
# announced on stderr.
#
# Ends with the closing report (scripts/lib/closing-report.sh) on stderr; the
# "currently reads:" line stays on stdout, where the readiness sitting reads it.
#
# Usage:
#   scripts/production-live-marker.sh --status --profile <prod-profile>
#   scripts/production-live-marker.sh --set live     --profile <prod-profile>
#   scripts/production-live-marker.sh --set pre-live --profile <prod-profile>
#   scripts/production-live-marker.sh --set live --dry-run
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# tty_discard_pending: a line typed while this script was reading AWS must not
# answer the go-live confirmation the operator has not yet read.
# shellcheck source=lib/terminal.sh
source "$SCRIPT_DIR/lib/terminal.sh"
# shellcheck source=lib/closing-report.sh
source "$SCRIPT_DIR/lib/closing-report.sh"

TARGET="production"
AWS_PROFILE_ARG=""
AWS_REGION_ARG="${AWS_REGION:-us-east-1}"
MODE=""
DESIRED=""
DRY_RUN=0

# One word for every confirmation in the tree. The direction comes from the flag
# and is stated in full, with its consequences, immediately before the prompt; it
# was once also encoded in the phrase, which meant an operator had two phrases to
# look up here and a different pair in every other script.
CONFIRM_WORD="APPLY"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --set)
      MODE="set"
      DESIRED="${2:-}"
      shift 2 || { cr_error "--set requires 'live' or 'pre-live'"; exit 2; }
      ;;
    --status)
      MODE="status"
      shift
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { cr_error "--profile requires an argument"; exit 2; }
      ;;
    --region)
      AWS_REGION_ARG="${2:-}"
      shift 2 || { cr_error "--region requires an argument"; exit 2; }
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      # Bounded by the first `set -eu` rather than a line number, so editing the
      # header cannot truncate the help text or, as here, run past it and print
      # the script's own code to the operator.
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
      exit 0
      ;;
    *)
      cr_error "unknown argument '$1'"
      exit 2
      ;;
  esac
done

PARAM="/footbag/$TARGET/app/production_live"

if [[ -z "$MODE" ]]; then
  cr_error "one of --status or --set live|pre-live is required."
  exit 2
fi

if [[ "$MODE" == "set" ]]; then
  case "$DESIRED" in
    live)     WANT_VALUE="true" ;;
    pre-live) WANT_VALUE="false" ;;
    *)
      cr_error "--set takes 'live' or 'pre-live' (got '$DESIRED')."
      exit 2
      ;;
  esac
fi

if (( DRY_RUN )); then
  echo "== dry run: production-live marker =="
  echo ""
  echo "Parameter: $PARAM"
  if [[ "$MODE" == "status" ]]; then
    echo "Would read the current value and report pre-live / live."
  else
    echo "Would read the current value, then, after a typed confirmation:"
    echo "  aws ssm put-parameter --name $PARAM --type String \\"
    echo "    --value $WANT_VALUE --overwrite --profile <profile>"
    if [[ "$WANT_VALUE" == "true" ]]; then
      echo ""
      echo "Going live forbids the database-replacing deploy while the marker reads live"
      echo "and makes the runtime refuse a Stripe test-mode key at the next payment use."
      echo "It is refused unless the CloudFront-to-origin hop is https-only."
    else
      echo ""
      echo "Returning to pre-live re-arms the database-replacing deploy paths."
    fi
  fi
  cr_unproved "the marker's value: a dry run reads and changes nothing"
  cr_finish
fi

if [[ -z "$AWS_PROFILE_ARG" ]]; then
  cr_error "--profile is required (the AWS profile that may read and write $PARAM)"
  exit 2
fi

read_marker() {
  aws ssm get-parameter \
    --name "$PARAM" \
    --region "$AWS_REGION_ARG" \
    --profile "$AWS_PROFILE_ARG" \
    --query 'Parameter.Value' \
    --output text
}

describe_marker() {
  case "$1" in
    false) echo "pre-live (destructive deploys permitted; a test-mode Stripe key is accepted)" ;;
    true)  echo "live (destructive deploys forbidden; only a live Stripe key is accepted)" ;;
    *)     echo "UNRECOGNISED — every guard fails closed on this" ;;
  esac
}

# A failed read keeps the tool's own words, so a status that cannot see the
# marker says why rather than reading as either state.
READ_WHY=""
if READ_OUT="$(read_marker 2>&1)"; then
  CURRENT="$READ_OUT"
else
  CURRENT="<unreadable>"
  READ_WHY="$(tail -n 1 <<<"$READ_OUT")"
fi

echo "Marker $PARAM currently reads: $CURRENT"
echo "  meaning: $(describe_marker "$CURRENT")"

if [[ "$MODE" == "status" ]]; then
  # Status proves a state only when the marker reads one: anything else is
  # not pre-live and not live, and a caller judging the exit must see that.
  case "$CURRENT" in
    false|true) cr_proved "the marker reads ${CURRENT}"; cr_finish ;;
    "<unreadable>") cr_die "the marker could not be read: ${READ_WHY:-no output}" ;;
    *) cr_die "the marker reads neither false nor true" ;;
  esac
fi

# A marker that cannot be read is in no known state, so moving it would act on a
# guess, and the read's own reason would otherwise be lost under a later write.
if [[ "$CURRENT" == "<unreadable>" ]]; then
  cr_die "the marker could not be read, so it was not moved: ${READ_WHY:-no output}"
fi

if [[ "$CURRENT" == "$WANT_VALUE" ]]; then
  echo ""
  echo "Already $DESIRED; nothing to do."
  cr_proved "the marker already reads ${CURRENT} ($DESIRED); nothing was written"
  cr_finish
fi

# Going live is what lets real member data and real money onto production, so it
# waits until the CloudFront-to-origin hop is encrypted. Checked before the
# confirmation so the operator is not asked to confirm an act that would be
# refused. Returning to pre-live carries no such risk and is not gated.
if [[ "$WANT_VALUE" == "true" ]]; then
  REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
  export AWS_PROFILE="$AWS_PROFILE_ARG"
  # shellcheck source=lib/origin-tls.sh
  source "$REPO_ROOT/scripts/lib/origin-tls.sh"
  if ! origin_hop_encrypted "$REPO_ROOT/terraform/$TARGET" "$AWS_REGION_ARG"; then
    origin_hop_refusal "take production live"
    cr_die "refused to take production live: the CloudFront-to-origin hop is not https-only"
  fi
  echo "Origin hop: https-only, so production may go live."
fi

# Returning to pre-live is the abort path of the cutover, open from the flip
# until the cutover is recorded complete at its close. From then on production's
# database is the only truth, and pre-live would re-arm the deploy that replaces
# it, so the return is refused for good. Whether the close is recorded is asked
# of the host's own cutover guard, the same check the database-replacing deploy
# runs, and anything but its clear allow refuses: a host that cannot be reached
# or answers nothing has not shown the abort path is still open.
if [[ "$WANT_VALUE" == "false" ]]; then
  CUTOVER_CHECK_OUT="$(mktemp)"
  CUTOVER_CHECK_REPORT="$(mktemp)"
  cr_cleanup rm -f -- "$CUTOVER_CHECK_OUT" "$CUTOVER_CHECK_REPORT"
  cutover_status=0
  if [[ -n "${PRODUCTION_LIVE_CUTOVER_CHECK_BIN:-}" ]]; then
    echo "SYNTHETIC: PRODUCTION_LIVE_CUTOVER_CHECK_BIN='${PRODUCTION_LIVE_CUTOVER_CHECK_BIN}' -- this run proves nothing about the estate." >&2
    FOOTBAG_CR_REPORT_TO="$CUTOVER_CHECK_REPORT" "$PRODUCTION_LIVE_CUTOVER_CHECK_BIN" \
      </dev/null >"$CUTOVER_CHECK_OUT" 2>&1 || cutover_status=$?
  else
    # shellcheck source=lib/operator-credential.sh
    source "$SCRIPT_DIR/lib/operator-credential.sh"
    # The host's sudo password is asked for here, at this run's terminal, and
    # handed on to the guard read, which captures its output and so has no
    # terminal of its own to ask on.
    operator_password_acquire "footbag-${TARGET}" \
      || cr_die "refused to return production to pre-live: the host's sudo password is needed to ask whether the cutover is recorded complete, and it was not given. The marker has not been moved."
    echo "Asking footbag-${TARGET} whether the cutover is recorded complete."
    FOOTBAG_CR_REPORT_TO="$CUTOVER_CHECK_REPORT" FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$SCRIPT_DIR/cutover-marker-host.sh" \
      --target "$TARGET" --check-guard < <(printf '%s\n' "$SUDO_PASS") >"$CUTOVER_CHECK_OUT" 2>&1 || cutover_status=$?
  fi
  cutover_answer="$(grep -E '^cutover guard on ' "$CUTOVER_CHECK_OUT" | tail -n 1)" || cutover_answer=""
  case "$cutover_status" in
    0)
      echo "The cutover is not recorded complete on ${TARGET}, so the return to pre-live is still open."
      ;;
    3)
      cr_die "refused to return production to pre-live: the cutover is recorded complete on ${TARGET} (${cutover_answer:-the guard refuses}). From the cutover's close production stays live; recover its database with scripts/restore-db.sh, never a rebuild. The marker has not been moved."
      ;;
    *)
      cr_die "refused to return production to pre-live: whether the cutover is recorded complete on ${TARGET} could not be read ($(tail -n 1 "$CUTOVER_CHECK_OUT" 2>/dev/null || echo 'no output')). The marker has not been moved."
      ;;
  esac
fi

# The confirmation below is read from stdin, and this script expects stdin to be
# the operator's terminal. Redirect anything into it and `read` consumes that
# instead: point an operator credential file at it and the host's sudo password
# silently becomes the answer to the phrase prompt. Refusing a non-terminal stdin
# costs nothing, because moving the marker is gated on a typed phrase and is not
# scriptable in any case. A read-only invocation never reaches this point.
if ! { [[ -t 0 ]] && [[ -t 1 ]] && [[ -t 2 ]]; }; then
  echo "" >&2
  echo "Re-run from an interactive shell. Do NOT redirect a credential file into" >&2
  echo "this script: its prompt reads stdin, so the credential would be consumed as" >&2
  echo "an answer. The marker has not been moved." >&2
  cr_die "moving the marker requires an interactive terminal for its typed confirmation, but stdin/stdout/stderr are not all TTYs."
fi

echo ""
if [[ "$WANT_VALUE" == "true" ]]; then
  echo "This takes production LIVE."
  echo ""
  echo "From this point the database-replacing deploy is refused, with no bypass flag,"
  echo "and the runtime refuses a Stripe test-mode key at the next payment"
  echo "use. Restoring pre-live afterwards is possible with this same script, but any"
  echo "full-refresh deploy you were relying on should happen BEFORE this flip, not after."
else
  echo "This returns production to PRE-LIVE."
  echo ""
  echo "It re-arms the database-replacing deploy paths against production. Do this only"
  echo "while production genuinely holds no real member data: the real-member tripwire is"
  echo "the only guard left once the marker no longer refuses on its own."
fi

echo ""
tty_discard_pending
printf "Type '%s' to continue: " "$CONFIRM_WORD"
read -r TYPED
if [[ "$TYPED" != "$CONFIRM_WORD" ]]; then
  cr_die "Aborted: confirmation phrase not entered. The marker has not been moved."
fi

# The CLI's own reason is kept, so a refused write says why in the report.
if ! PUT_ERR="$(aws ssm put-parameter \
  --name "$PARAM" \
  --value "$WANT_VALUE" \
  --type String \
  --overwrite \
  --region "$AWS_REGION_ARG" \
  --profile "$AWS_PROFILE_ARG" 2>&1 >/dev/null)"; then
  cr_die "the write of ${PARAM} failed, so the marker may not have moved: $(tail -n 1 <<<"${PUT_ERR:-no output from the aws CLI}")"
fi

# Read back rather than trusting the write: every deploy guard reads this
# parameter, and a marker that did not actually move is the one failure mode
# nobody notices until a deploy behaves the wrong way.
AFTER_WHY=""
if AFTER_OUT="$(read_marker 2>&1)"; then
  AFTER="$AFTER_OUT"
else
  AFTER="<unreadable>"
  AFTER_WHY="$(tail -n 1 <<<"$AFTER_OUT")"
fi
echo ""
echo "Marker now reads: $AFTER"
echo "  meaning: $(describe_marker "$AFTER")"

if [[ "$AFTER" == "<unreadable>" ]]; then
  cr_die "the marker could not be read back after the write, so it is not known to have moved; investigate before deploying: ${AFTER_WHY:-no output}"
fi
if [[ "$AFTER" != "$WANT_VALUE" ]]; then
  cr_die "the marker did not take the intended value; investigate before deploying."
fi
cr_proved "the marker reads ${AFTER} ($DESIRED), read back after the write"
cr_finish
