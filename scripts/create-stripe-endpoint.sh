#!/usr/bin/env bash
# create-stripe-endpoint.sh
#
# Creates the Stripe webhook endpoint for an environment through the Stripe API,
# rather than through the Dashboard's event picker.
#
# Why this exists as a script rather than a documented set of commands: the
# picker is the one un-scripted step in an otherwise scripted activation, and it
# is the step most able to fail silently. It asks a human to select nineteen
# events from a list whose near-misses sit directly beside the ones wanted (a
# dispute *updated* event, an invoice *paid* event, a payment-intent *canceled*
# event). A subscription narrower than the dispatcher expects means money moves
# and nothing records it: the payment row simply never leaves pending, with
# nothing errored anywhere.
#
# One API call sets the URL, the API version and every event at once, and the
# result is then diffed against the activation script's own REQUIRED_WEBHOOK_EVENTS
# so the registered set is proved equal to the dispatcher's rather than merely
# the right length.
#
# Creating refuses while any endpoint, disabled included, is already at this
# environment's address, or an enabled one is anywhere in the account, and says
# what puts that account right.
#
# --verify exists because a diff run only at creation proves what Stripe had
# just echoed back and nothing afterwards: an endpoint edited in the Dashboard,
# or left behind by a code change that added an event, would both pass
# unnoticed. The
# repository's own test proves the service constant, the dispatcher's switch and
# the copy in the activation script agree with one another, but all three are
# local files and none of them is the copy that decides what Stripe delivers.
# --verify reads the endpoint that actually exists and diffs that.
#
# --repair corrects a short event set through this script rather than by hand,
# and re-enables the endpoint when Stripe has disabled it (it does so by itself
# after deliveries keep failing), so the fix is a tested path with the correction proved by re-reading the
# endpoint afterwards instead of trusting the write. It refuses to touch an
# endpoint whose API version disagrees with the pin: payload shapes are
# version-specific, so that disagreement is a decision, not a repair.
#
# The secret key is read from the terminal, never a file and never argv, and is
# unset as soon as the curl config is built. The signing secret the call returns
# is printed to /dev/tty, so a caller who redirects stdout collects the
# surrounding prose and never the secret. That secret goes straight into the
# activation script's prompt; it is readable again from the Dashboard afterwards,
# so nothing is lost by not saving it.
#
# Usage (run from the repository root, in a real terminal):
#   scripts/create-stripe-endpoint.sh --target production --mode live
#   scripts/create-stripe-endpoint.sh --target production --mode test
#   scripts/create-stripe-endpoint.sh --target production --mode live --dry-run
#   scripts/create-stripe-endpoint.sh --target production --mode live --verify
#   scripts/create-stripe-endpoint.sh --target production --mode live --verify --repair
#   scripts/create-stripe-endpoint.sh --target production --mode test --verify \
#     --expect-disabled --disable
#
# --expect-disabled, alongside --verify and never with --repair, turns the
# verify into the read a disarm waits on: it passes only where Stripe lists
# exactly one endpoint at this environment's address, disabled, and none there
# enabled.
#
# --disable, alongside --verify --expect-disabled and only in test mode, is the
# step that closes the test-mode stage: where exactly one endpoint at this
# environment's address is enabled and none there is disabled, it disables that
# one after a typed APPLY, then reads the account again and holds it to the same
# proof as --expect-disabled. An endpoint already disabled is reported as done
# and nothing is changed, so a re-run is its own proof. The live endpoint is
# never disabled from here.
#
# --verify changes nothing and exits non-zero on any disagreement, so it can be
# used as a gate. --repair is only meaningful alongside it.
#
# --yes accepts the confirmation without being asked, on staging only: production
# refuses it and asks at the terminal every time. The refusal a run with no
# terminal prints does not name it, because most scripts sharing the
# confirmation helper take no such flag and naming one there sends a reader to a
# parser that rejects it; a caller that does take one says so in its own usage,
# which is here.
#
# --mode is the money-safety floor: it is checked against the key's own prefix,
# so a test key cannot create the live endpoint and a live key cannot quietly
# create a rehearsal one.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Sourced for confirm_from_tty, which --repair uses, and for the unconditional
# ASSUME_YES assignment it carries: a guard an exported environment variable can
# satisfy is not a guard, so the library overwrites it and every caller parses
# its own flags afterwards. This file does exactly that, below.
source "$REPO_ROOT/scripts/lib/host-env-remote.sh"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "$REPO_ROOT/scripts/lib/aws-profile.sh"
# Every refusal, disagreement and failed call is listed once at the end, with
# what the run proved, so a failure part way through a long sitting names its
# reason instead of ending on a bare exit status. The Stripe calls carry the key
# in their config and a created endpoint's signing secret in their response, so
# they run through the report's marked form, which never keeps their output.
# shellcheck source=lib/closing-report.sh
source "$REPO_ROOT/scripts/lib/closing-report.sh"

TARGET=""
MODE=""
DRY_RUN=0
VERIFY=0
REPAIR=0
EXPECT_DISABLED=0
DISABLE=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  cr_finish_with 2 USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)  TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    --mode)    MODE="${2:-}";   shift 2 || { cr_error "--mode requires live or test"; exit 2; } ;;
    --dry-run) DRY_RUN=1; shift ;;
    --verify)  VERIFY=1; shift ;;
    --repair)  REPAIR=1; shift ;;
    --expect-disabled) EXPECT_DISABLED=1; shift ;;
    --disable) DISABLE=1; shift ;;
    --yes)     ASSUME_YES="yes"; shift ;;
    -h|--help) usage ;;
    *)         cr_error "unknown argument: $1"; usage ;;
  esac
done

[[ "$TARGET" == "production" || "$TARGET" == "staging" ]] || {
  cr_error "--target must be production or staging."; exit 2; }
if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  cr_error "--yes does not carry a production change; it asks at the terminal every time."
  exit 2
fi
[[ "$MODE" == "live" || "$MODE" == "test" ]] || {
  cr_error "--mode must be live or test."; exit 2; }
# Staging never holds a live key, so nothing here reads or registers one for it.
[[ "$TARGET" == "production" || "$MODE" == "test" ]] || {
  cr_error "--mode live is for production only: staging never holds a live Stripe key."; exit 2; }

# --repair alone would read as "create, and also repair", which is two different
# writes to the same account. It only ever means "fix what --verify just found".
if (( REPAIR )) && (( ! VERIFY )); then
  cr_error "--repair only applies alongside --verify."
  exit 2
fi
# --expect-disabled turns the verify into the read that a disarm waits on: the
# endpoint the stage's close disabled (--disable) is disabled. It
# never repairs, since re-enabling is the opposite of what it checks.
if (( EXPECT_DISABLED )) && { (( ! VERIFY )) || (( REPAIR )); }; then
  cr_error "--expect-disabled applies alongside --verify, and never with --repair."
  exit 2
fi
# --disable is the write that --expect-disabled then proves, so it never stands
# alone; and it is for the rehearsal's test endpoint only, never the one that
# carries real money.
if (( DISABLE )) && { (( ! EXPECT_DISABLED )) || [[ "$MODE" != test ]]; }; then
  cr_error "--disable applies alongside --verify --expect-disabled, and only with --mode test."
  exit 2
fi

command -v jq   >/dev/null || cr_die "jq is required."
command -v curl >/dev/null || cr_die "curl is required."

# Test seams. A stubbed run proves nothing about the account, so it says so.
CURL_BIN="${FOOTBAG_STRIPE_ENDPOINT_CURL_BIN:-curl}"
TF_BIN="${FOOTBAG_STRIPE_ENDPOINT_TF_BIN:-terraform}"
if [[ -n "${FOOTBAG_STRIPE_ENDPOINT_CURL_BIN:-}${FOOTBAG_STRIPE_ENDPOINT_TF_BIN:-}" ]]; then
  echo "SYNTHETIC: a test seam is in use -- this run proves nothing about the account." >&2
  cr_unproved "anything about the Stripe account or the terraform state: a test seam stood in for curl or terraform"
fi

# Both facts come from the activation script, which is the single source for the
# pinned version and the dispatcher's event list. Reading them here rather than
# restating them is what keeps the endpoint and the code from drifting apart.
ACTIVATE="$REPO_ROOT/scripts/activate-payments.sh"
API_VERSION="$(grep '^STRIPE_API_VERSION=' "$ACTIVATE" | cut -d'"' -f2)"
EVENTS="$(grep '^REQUIRED_WEBHOOK_EVENTS=' "$ACTIVATE" | cut -d'"' -f2)"
[[ -n "$API_VERSION" && -n "$EVENTS" ]] \
  || cr_die "could not read the pinned API version and event list from the activation script."
EVENT_COUNT="$(printf '%s\n' $EVENTS | wc -l)"

# The reads below reach the state backend, so the identity is settled and proved
# here rather than left for terraform to discover: a credential failure would
# otherwise arrive as an empty value.
aws_profile_ensure \
  || cr_die "the AWS identity this run reads terraform as could not be settled; the lines above say why."

# tf_output <name> <var>
# Reads one terraform output into <var>, from stdout alone. On a failure <var>
# is empty and TF_ERR carries terraform's own last line, fetched by asking again
# for stderr only, so a refusal names terraform's reason rather than an empty
# value.
tf_output() {
  local value=""
  TF_ERR=""
  if ! value="$("$TF_BIN" -chdir="$REPO_ROOT/terraform/$TARGET" output -raw "$1" 2>/dev/null)"; then
    if TF_ERR="$("$TF_BIN" -chdir="$REPO_ROOT/terraform/$TARGET" output -raw "$1" 2>&1 >/dev/null)"; then
      TF_ERR=""
    fi
    TF_ERR="$(tail -n 1 <<<"$TF_ERR")"
    value=""
  fi
  printf -v "$2" '%s' "$value"
}

# The distribution domain is a terraform output rather than a literal, so this
# cannot be pointed at a stale host. A wrong URL fails silently at delivery time.
tf_output cloudfront_domain DOMAIN
[[ -n "$DOMAIN" ]] \
  || cr_die "could not read cloudfront_domain from terraform output for $TARGET: ${TF_ERR:-terraform printed nothing for it}"
URL="https://${DOMAIN}/payments/webhook"

# The endpoint is registered against the distribution's own name and stays
# there. That name serves this environment's webhook permanently, and nginx pins
# the upstream Host to the canonical value whichever name the caller used, so
# nothing about going live requires moving it. Verification still accepts the
# canonical host as well: an endpoint somebody has moved there is this
# environment's webhook too, and reporting it as a mismatch would fail the gate
# that names --verify over a working endpoint.
#
# The published origin comes from terraform's own `platform_url` output rather
# than being rebuilt here. That output is the canonical origin the site is served
# at: the distribution's own name while the custom-domain flag is off, the `www`
# host once it is on, following the same flag that moves the site. Its own
# description carries the reason the apex form is wrong and would be easy to
# reconstruct by mistake: the apex only 301s to www, and the provider counts a
# redirect as a failed delivery.
#
# Unread, it is a warning rather than a refusal: the distribution's own name is
# still checked, but an endpoint moved to the canonical host would then be
# reported as a mismatch.
tf_output platform_url PLATFORM_URL
CANONICAL_URL=""
if [[ -n "$PLATFORM_URL" ]]; then
  CANONICAL_URL="${PLATFORM_URL%/}/payments/webhook"
else
  cr_warn "could not read platform_url from terraform output for $TARGET (${TF_ERR:-terraform printed nothing for it}); only $URL counts as this environment's webhook address this run"
fi

if (( VERIFY )); then
  ACTION_LABEL="verify"
  DRY_RUN_TAIL="nothing read."
else
  ACTION_LABEL="create"
  DRY_RUN_TAIL="nothing created."
fi

echo "== $ACTION_LABEL Stripe webhook endpoint: $TARGET ($MODE mode) =="
echo "  url:     $URL"
echo "  version: $API_VERSION"
echo "  events:  $EVENT_COUNT"
if (( DRY_RUN )); then
  echo ""
  printf '%s\n' $EVENTS | sed 's/^/    /'
  echo ""
  echo "Dry run: no key read, no call made, $DRY_RUN_TAIL"
  cr_unproved "the endpoint itself: a dry run reads no key and makes no call"
  cr_finish
fi

# The key may come from the environment only when the curl seam has replaced the
# real binary, so no key can reach Stripe on this path and there is nothing for a
# terminal to protect. Gating on the seam rather than on the value means an
# exported variable alone cannot bypass the prompt against the real account.
SYNTHETIC_KEY=""
if [[ -n "${FOOTBAG_STRIPE_ENDPOINT_CURL_BIN:-}" ]]; then
  SYNTHETIC_KEY="${FOOTBAG_STRIPE_ENDPOINT_KEY_VALUE:-}"
fi

if [[ -z "$SYNTHETIC_KEY" ]] && ! { true >/dev/tty; } 2>/dev/null; then
  cr_die "no terminal. This reads a secret key, and the creating path prints a signing secret, so it refuses to run where either could land in a captured stream."
fi

umask 077
WORK="$(mktemp -d)"
# The curl config holds the key and a created endpoint's response holds its
# signing secret, so every file is shredded before the directory goes; a
# failure is listed as a warning.
cleanup() {
  find "$WORK" -type f -exec shred -u {} +
  rm -rf -- "$WORK"
}
cr_cleanup cleanup

if [[ -n "$SYNTHETIC_KEY" ]]; then
  STRIPE_KEY="$SYNTHETIC_KEY"
else
  # Where the key comes from, said before it is asked for, so the operator does
  # not leave the run to find out. A live secret key is shown once when it is
  # created and cannot be revealed again, so the credential vault's Stripe entry
  # holds it; a sandbox key stays visible in the Dashboard.
  if [[ "$MODE" == live ]]; then
    printf 'The live secret key, starting sk_live_, is in the credential vault'"'"'s Stripe entry:\n' > /dev/tty
    printf 'Stripe shows a live secret key only once, so the Dashboard cannot display it again.\n' > /dev/tty
  else
    printf 'The test secret key, starting sk_test_, is in the Stripe Dashboard, in the sandbox,\n' > /dev/tty
    printf 'under Developers, API keys.\n' > /dev/tty
  fi
  printf 'Paste it; it is used for this run only.\n' > /dev/tty
  printf 'Stripe secret key for %s mode (input hidden): ' "$MODE" > /dev/tty
  read -rs STRIPE_KEY < /dev/tty
  printf '\n' > /dev/tty
fi

# Restricted keys are rejected here: managing the webhook endpoint needs the
# standard secret key, because the restricted key the server holds carries no
# webhook permission, and finding out later means finding out mid-procedure.
case "$STRIPE_KEY" in
  sk_live_*) KEY_MODE="live" ;;
  sk_test_*) KEY_MODE="test" ;;
  rk_*)      cr_die "restricted keys are not accepted; use the standard secret key." ;;
  *)         cr_die "that is not a Stripe secret key." ;;
esac
if [[ "$KEY_MODE" != "$MODE" ]]; then
  cr_die "--mode $MODE was given but the key is a $KEY_MODE key. Refusing."
fi

printf 'user = "%s:"\n' "$STRIPE_KEY" > "$WORK/curlrc"
unset STRIPE_KEY

# stripe_call <label> <curl args...>
# One Stripe API call, its response written by curl to the file the arguments
# name. Run through the marked form of the report: curl reads the key from its
# config and a creation response carries the signing secret, so nothing it
# prints is kept whole; only curl's own error line is listed, which names a
# network or TLS failure and never a credential.
stripe_call() {
  local label="$1"; shift
  cr_run_marked --errors '^curl: \(' "$label" -- "$CURL_BIN" -sS --config "$WORK/curlrc" "$@"
}

# stripe_refusal <file>
# Prints why the Stripe response in <file> is not a usable answer: the error
# Stripe returned, or that it is not JSON at all. Prints nothing for a good
# answer. The message is listed in the closing report, so anything in it shaped
# like a key or a signing secret is masked first.
stripe_refusal() {
  local msg
  if ! jq -e . "$1" >/dev/null 2>&1; then
    echo "its answer could not be read as JSON"
    return 0
  fi
  msg="$(jq -r '.error.message // empty' "$1")"
  [[ -n "$msg" ]] || return 0
  sed -E 's/(sk|rk|pk|whsec)_[A-Za-z0-9_*]+/[redacted]/g' <<<"$msg"
}

# Stripe delivers every event to every enabled destination, so a second enabled
# endpoint silently takes a copy of all traffic. Listing first costs one call.
stripe_call "listing the account's webhook endpoints" \
  https://api.stripe.com/v1/webhook_endpoints -o "$WORK/existing.json" || exit 1
REFUSAL="$(stripe_refusal "$WORK/existing.json")"
[[ -z "$REFUSAL" ]] || cr_die "Stripe refused listing the account's webhook endpoints: $REFUSAL"

if (( VERIFY && EXPECT_DISABLED )); then
  # This environment's endpoints are the ones at its own address (or at the
  # canonical address it may have been moved to). Disabled means Stripe lists
  # exactly one there, disabled, and none there enabled.
  jq -r --arg u "$URL" --arg c "$CANONICAL_URL" \
    '[.data[] | select(.url==$u or ($c != "" and .url==$c))]' "$WORK/existing.json" > "$WORK/here.json"
  if (( DISABLE )) && [[ "$(jq -r '[.[] | select(.status=="enabled")] | length' "$WORK/here.json")" != "0" ]]; then
    # Only the unambiguous case is acted on: one endpoint here, and it enabled.
    # Anything else is not guessed at, and the proof below names what it found.
    if [[ "$(jq -r 'length' "$WORK/here.json")" == "1" ]]; then
      EP_ID="$(jq -r '.[0].id' "$WORK/here.json")"
      echo ""
      echo "--disable disables ${MODE} endpoint ${EP_ID} at $(jq -r '.[0].url' "$WORK/here.json"),"
      echo "so Stripe delivers nothing to it until it is re-enabled."
      confirm_from_tty "Type 'APPLY' to continue: " "APPLY" || cr_die "Not confirmed; nothing was changed."
      stripe_call "disabling endpoint $EP_ID" "https://api.stripe.com/v1/webhook_endpoints/$EP_ID" \
        -d "disabled=true" -o "$WORK/disabled.json" \
        || cr_die "whether endpoint $EP_ID was disabled is unknown; re-run to read it."
      REFUSAL="$(stripe_refusal "$WORK/disabled.json")"
      [[ -z "$REFUSAL" ]] || cr_die "Stripe refused disabling endpoint $EP_ID: $REFUSAL"
      echo "  Disabled $EP_ID; reading the account again."
      # The proof below reads the account afresh, never the write's own echo.
      stripe_call "re-listing the account's webhook endpoints" \
        https://api.stripe.com/v1/webhook_endpoints -o "$WORK/existing.json" || exit 1
      REFUSAL="$(stripe_refusal "$WORK/existing.json")"
      [[ -z "$REFUSAL" ]] || cr_die "Stripe refused re-listing the account's webhook endpoints: $REFUSAL"
      jq -r --arg u "$URL" --arg c "$CANONICAL_URL" \
        '[.data[] | select(.url==$u or ($c != "" and .url==$c))]' "$WORK/existing.json" > "$WORK/here.json"
    fi
  elif (( DISABLE )); then
    echo "  Nothing to disable: no ${MODE} endpoint at this environment's address is enabled."
  fi
  if [[ "$(jq -r '[.[] | select(.status=="enabled")] | length' "$WORK/here.json")" != "0" ]]; then
    jq -r '.[] | select(.status=="enabled") | "  enabled: \(.id)  \(.url)"' "$WORK/here.json" >&2
    cr_die "Stripe still lists this environment's ${MODE} endpoint as enabled. Disable it, then re-run. Nothing has been changed."
  fi
  if [[ "$(jq -r 'length' "$WORK/here.json")" != "1" ]]; then
    cr_die "Stripe lists $(jq -r 'length' "$WORK/here.json") ${MODE} endpoints at this environment's address, not exactly one disabled one."
  fi
  echo "  ${MODE} endpoint $(jq -r '.[0].id' "$WORK/here.json"): disabled (stripe)"
  cr_proved "this environment's ${MODE} webhook endpoint is disabled at Stripe, and none at its address is enabled"
  cr_finish
fi

if (( VERIFY )); then
  ENABLED_COUNT="$(jq -r '[.data[] | select(.status=="enabled")] | length' "$WORK/existing.json")"
  EP_DISABLED=0
  if [[ "$ENABLED_COUNT" == "0" ]]; then
    # Stripe switches an endpoint off by itself after its deliveries keep
    # failing, and one switched off at this environment's own address is still
    # this environment's webhook: reported as such, and re-enabled by --repair.
    # Any other disabled endpoint, or more than one here, is not guessed at.
    jq -r --arg u "$URL" --arg c "$CANONICAL_URL" \
      '[.data[] | select(.status=="disabled" and (.url==$u or ($c != "" and .url==$c)))]' \
      "$WORK/existing.json" > "$WORK/disabled_here.json"
    if [[ "$(jq -r 'length' "$WORK/disabled_here.json")" != "1" ]]; then
      jq -r '.data[] | select(.status=="disabled") | "  disabled: \(.id)  \(.url)"' "$WORK/existing.json" >&2
      cr_die "no enabled webhook endpoint exists in this account, and not exactly one disabled one at this environment's address: nothing is receiving events at all."
    fi
    jq -r '.[0]' "$WORK/disabled_here.json" > "$WORK/endpoint.json"
    EP_DISABLED=1
  elif [[ "$ENABLED_COUNT" != "1" ]]; then
    jq -r '.data[] | select(.status=="enabled") | "  enabled: \(.id)  \(.url)"' "$WORK/existing.json" >&2
    cr_die "$ENABLED_COUNT enabled endpoints exist; exactly one is expected, since every enabled endpoint receives a copy of every event. Disable the extras first."
  else
    jq -r '[.data[] | select(.status=="enabled")][0]' "$WORK/existing.json" > "$WORK/endpoint.json"
  fi
  EP_ID="$(jq -r '.id' "$WORK/endpoint.json")"
  EP_URL="$(jq -r '.url' "$WORK/endpoint.json")"
  EP_VERSION="$(jq -r '.api_version // "unset"' "$WORK/endpoint.json")"

  echo ""
  echo "Registered endpoint:"
  echo "  id:      $EP_ID"
  echo "  url:     $EP_URL"
  echo "  version: $EP_VERSION"
  echo ""

  # Each disagreement is shown as it is found and kept here, and becomes an
  # error in the closing report only when the run ends with it unrepaired: a
  # confirmed --repair that the re-read proves is a success, not a failure.
  FINDINGS=()
  # report_findings
  # Lists every disagreement as an error, for a run ending with them in place.
  report_findings() {
    local finding
    for finding in "${FINDINGS[@]+"${FINDINGS[@]}"}"; do cr_error "endpoint $EP_ID: $finding"; done
  }

  if (( EP_DISABLED )); then
    echo "  DISABLED: Stripe delivers nothing to this endpoint until it is re-enabled." >&2
    FINDINGS+=("DISABLED: Stripe delivers nothing to it until it is re-enabled")
  fi

  # Compared rather than assumed: an endpoint pointing at a stale distribution
  # receives nothing and still reads as healthy from the account's own list.
  URL_OK=1
  if [[ "$EP_URL" != "$URL" && ( -z "$CANONICAL_URL" || "$EP_URL" != "$CANONICAL_URL" ) ]]; then
    echo "  MISMATCH url: expected $URL" >&2
    [[ -n "$CANONICAL_URL" ]] && echo "                or $CANONICAL_URL if it has been moved there" >&2
    FINDINGS+=("MISMATCH url: it is $EP_URL, expected $URL${CANONICAL_URL:+ or $CANONICAL_URL}")
    URL_OK=0
  fi

  # Reported, never repaired. Payload shapes are version-specific, so moving an
  # endpoint between versions is a decision someone makes, not a drift to tidy.
  if [[ "$EP_VERSION" != "$API_VERSION" ]]; then
    echo "  MISMATCH api_version: the adapter pins $API_VERSION" >&2
    FINDINGS+=("MISMATCH api_version: it is $EP_VERSION, the adapter pins $API_VERSION")
  fi

  jq -r '.enabled_events[]' "$WORK/endpoint.json" | sort > "$WORK/got"
  printf '%s\n' $EVENTS | sort > "$WORK/want"

  if [[ "$(cat "$WORK/got")" == "*" ]]; then
    # Stripe's wildcard delivers everything, so nothing is missing; it is still
    # wrong, because the dispatcher's set is the documented contract and a
    # wildcard hides the next addition instead of failing on it.
    echo "  MISMATCH events: the endpoint subscribes to all events (\"*\")" >&2
    echo "    rather than the dispatcher's set. Nothing is dropped, but a future" >&2
    echo "    event this platform does not handle arrives unannounced." >&2
    FINDINGS+=("MISMATCH events: it subscribes to all events (\"*\") rather than the dispatcher's set")
  else
    MISSING="$(comm -23 "$WORK/want" "$WORK/got")"
    UNEXPECTED="$(comm -13 "$WORK/want" "$WORK/got")"
    if [[ -n "$MISSING" ]]; then
      echo "  MISSING -- Stripe never delivers these, so nothing records them:" >&2
      printf '%s\n' "$MISSING" | sed 's/^/    /' >&2
      FINDINGS+=("MISSING events Stripe never delivers, so nothing records them: $(paste -sd' ' <<<"$MISSING")")
    fi
    if [[ -n "$UNEXPECTED" ]]; then
      echo "  UNEXPECTED -- registered here but not dispatched by the code:" >&2
      printf '%s\n' "$UNEXPECTED" | sed 's/^/    /' >&2
      FINDINGS+=("UNEXPECTED events registered but not dispatched by the code: $(paste -sd' ' <<<"$UNEXPECTED")")
    fi
  fi

  if (( ${#FINDINGS[@]} == 0 )); then
    echo "  events:  exact match ($(wc -l < "$WORK/got") events)"
    echo ""
    echo "The registered endpoint matches the dispatcher."
    cr_proved "endpoint $EP_ID, read from Stripe, is enabled at $EP_URL on api_version $API_VERSION with exactly the dispatcher's $EVENT_COUNT events"
    cr_unproved "that Stripe's deliveries reach the platform: only the endpoint's registration was read"
    cr_finish
  fi

  if (( ! REPAIR )); then
    echo "" >&2
    if (( EP_DISABLED )); then
      echo "Re-run with --repair to re-enable it and set the event list to the dispatcher's." >&2
    else
      echo "Re-run with --repair to set the event list to the dispatcher's." >&2
    fi
    # The verdict itself, reached at the end of the check: the errors just
    # recorded make the exit 1.
    report_findings
    cr_finish
  fi

  # --repair rewrites one field. A url or version disagreement is neither its
  # business nor safe to guess at, and repairing around one would leave the run
  # reporting success over an endpoint that is still wrong.
  if [[ "$EP_VERSION" != "$API_VERSION" ]]; then
    echo "" >&2
    report_findings
    cr_die "REFUSING to repair: the api_version disagrees, and --repair does not change it. Resolve that first."
  fi
  if (( ! URL_OK )); then
    echo "" >&2
    report_findings
    cr_die "REFUSING to repair: the url is neither this environment's distribution nor its published name, and --repair does not change it."
  fi

  echo ""
  if (( EP_DISABLED )); then
    echo "--repair re-enables this endpoint, so Stripe delivers to it again, and in the"
    echo "same update replaces its whole event list with the dispatcher's"
  else
    echo "--repair replaces this endpoint's whole event list with the dispatcher's"
  fi
  echo "$EVENT_COUNT events, so anything listed as unexpected above is removed too."
  if ! confirm_from_tty "Type 'APPLY' to continue: " "APPLY"; then
    report_findings
    cr_die "Not confirmed; nothing was changed."
  fi

  CURL_ARGS=()
  (( EP_DISABLED )) && CURL_ARGS+=(-d "disabled=false")
  for evt in $EVENTS; do CURL_ARGS+=(-d "enabled_events[]=$evt"); done
  if ! stripe_call "updating endpoint $EP_ID" \
      "https://api.stripe.com/v1/webhook_endpoints/$EP_ID" \
      "${CURL_ARGS[@]}" \
      -o "$WORK/repaired.json"; then
    report_findings
    cr_die "whether the update reached endpoint $EP_ID is unknown; re-run --verify to read what it now holds."
  fi
  REFUSAL="$(stripe_refusal "$WORK/repaired.json")"
  if [[ -n "$REFUSAL" ]]; then
    report_findings
    cr_die "Stripe refused updating endpoint $EP_ID: $REFUSAL"
  fi

  # Re-read rather than diff the update's own response. Trusting what the write
  # echoed back is the exact habit that let this drift go unnoticed for weeks.
  if ! stripe_call "re-reading endpoint $EP_ID" \
      "https://api.stripe.com/v1/webhook_endpoints/$EP_ID" \
      -o "$WORK/reread.json"; then
    report_findings
    cr_die "the update was sent but endpoint $EP_ID could not be re-read, so the repair is unproved; re-run --verify."
  fi
  REFUSAL="$(stripe_refusal "$WORK/reread.json")"
  if [[ -n "$REFUSAL" ]]; then
    report_findings
    cr_die "Stripe refused re-reading endpoint $EP_ID, so the repair is unproved: $REFUSAL"
  fi
  jq -r '.enabled_events[]' "$WORK/reread.json" | sort > "$WORK/after"
  echo ""
  REREAD_STATUS="$(jq -r '.status' "$WORK/reread.json")"
  if [[ "$REREAD_STATUS" != "enabled" ]]; then
    cr_die "endpoint $EP_ID reads as '$REREAD_STATUS' after the update, not enabled."
  fi
  if diff "$WORK/want" "$WORK/after"; then
    echo "Repaired: the endpoint now carries the dispatcher's event set ($(wc -l < "$WORK/after") events)."
    cr_proved "endpoint $EP_ID repaired and re-read from Stripe: enabled, with exactly the dispatcher's $EVENT_COUNT events (it had: $(printf '%s; ' "${FINDINGS[@]}" | sed 's/; $//'))"
    cr_unproved "that Stripe's deliveries reach the platform: only the endpoint's registration was read"
    cr_finish
  fi
  cr_die "endpoint $EP_ID still disagrees with the dispatcher after the update; the difference is above."
fi

# An endpoint at this environment's address is its webhook whatever its status,
# since a disarm and Stripe itself both leave one disabled. A second beside it
# would carry another signing secret, and the later reads expect exactly one.
ENABLED="$(jq -r '[.data[] | select(.status=="enabled")] | length' "$WORK/existing.json")"
HERE="$(jq -r --arg u "$URL" --arg c "$CANONICAL_URL" \
  '[.data[] | select(.url==$u or ($c != "" and .url==$c))] | length' "$WORK/existing.json")"
if [[ "$HERE" != "0" ]]; then
  jq -r '.data[] | "  \(.status): \(.id)  \(.url)"' "$WORK/existing.json" >&2
  REPAIR_CMD="bash scripts/create-stripe-endpoint.sh --target $TARGET --mode $MODE --verify --repair"
  # The API version of the endpoint --verify would settle on, or empty where it
  # would settle on none here, so the refusal never names a repair that refuses.
  FOUND_VERSION="$(jq -r --arg u "$URL" --arg c "$CANONICAL_URL" '
    def here: .url==$u or ($c != "" and .url==$c);
    [.data[] | select(.status=="enabled")] as $enabled
    | (if ($enabled | length) == 0 then [.data[] | select(here)] else $enabled end)
    | if length == 1 and (.[0] | here) then (.[0].api_version // "unset") else "" end' "$WORK/existing.json")"
  if [[ "$FOUND_VERSION" == "$API_VERSION" ]]; then
    cr_die "REFUSING to create: this environment's ${MODE} endpoint already exists, listed above. Run $REPAIR_CMD, which re-enables it if it is disabled and sets its events."
  elif [[ -n "$FOUND_VERSION" ]]; then
    cr_die "REFUSING to create: this environment's ${MODE} endpoint already exists, listed above, but its api_version is $FOUND_VERSION and the adapter pins $API_VERSION. Stripe cannot change that on an existing endpoint, so --repair refuses it: once the pin is confirmed right, delete it in the Stripe Dashboard, then re-run this."
  fi
  cr_die "REFUSING to create: the account already holds $HERE ${MODE} endpoint(s) at this environment's address and $ENABLED enabled in all, listed above, and --repair acts only where one is unambiguous. In the Stripe Dashboard, delete the extras at this address, keeping the one whose signing secret the host holds, and disable any enabled one elsewhere; then run $REPAIR_CMD."
fi
# With the canonical address unread, a listed endpoint cannot be called absent
# from it, nor an enabled one called somebody else's to disable.
if [[ -z "$CANONICAL_URL" && "$(jq -r '.data | length' "$WORK/existing.json")" != "0" ]]; then
  jq -r '.data[] | "  \(.status): \(.id)  \(.url)"' "$WORK/existing.json" >&2
  cr_die "REFUSING to create: platform_url could not be read from terraform, so whether an endpoint listed above is already this environment's is unknown. Fix that read, then re-run."
fi
if [[ "$ENABLED" != "0" ]]; then
  jq -r '.data[] | select(.status=="enabled") | "  enabled: \(.id)  \(.url)"' "$WORK/existing.json" >&2
  cr_die "REFUSING to create: $ENABLED enabled endpoint(s) already exist in this account, and every enabled endpoint receives every event. Disable or delete them first."
fi

CURL_ARGS=()
for evt in $EVENTS; do CURL_ARGS+=(-d "enabled_events[]=$evt"); done

stripe_call "creating the endpoint" https://api.stripe.com/v1/webhook_endpoints \
  -d url="$URL" \
  -d api_version="$API_VERSION" \
  "${CURL_ARGS[@]}" \
  -o "$WORK/created.json" \
  || cr_die "whether Stripe created the endpoint is unknown; a re-run lists the account first and refuses if one now exists."

REFUSAL="$(stripe_refusal "$WORK/created.json")"
if [[ -n "$REFUSAL" ]]; then
  echo "" >&2
  echo "If the pinned API version was rejected as unavailable, do NOT edit the adapter" >&2
  echo "constant to match: it is asserted equal to the version the installed Stripe" >&2
  echo "library pins, so they move together or the suite fails." >&2
  cr_die "Stripe refused creating the endpoint: $REFUSAL"
fi

echo ""
jq -r '"Created:\n  id:      \(.id)\n  status:  \(.status)\n  url:     \(.url)\n  version: \(.api_version)"' "$WORK/created.json"
CREATED_ID="$(jq -r '.id' "$WORK/created.json")"

echo ""
echo "Registered events vs the dispatcher's list:"
jq -r '.enabled_events[]' "$WORK/created.json" | sort > "$WORK/got"
printf '%s\n' $EVENTS | sort > "$WORK/want"
if diff "$WORK/want" "$WORK/got"; then
  echo "  exact match ($(wc -l < "$WORK/got") events)"
else
  cr_die "endpoint $CREATED_ID was created but does not carry the dispatcher's events (the difference is above); delete it and investigate before activating."
fi

printf '\nSigning secret. It goes straight into the activation prompt; it stays readable\nin the Dashboard, so do not save it anywhere else:\n\n' > /dev/tty
jq -r '"  " + .secret' "$WORK/created.json" > /dev/tty
printf '\n' > /dev/tty

# The activation script takes staging's host sudo password on stdin, so a
# staging next command carries the credential redirect, naming the file the
# shared rule picks. Production's password is asked for at the terminal, so its
# command carries no redirect at all.
NEXT_REDIRECT=""
if [[ "$TARGET" != production ]]; then
  if operator_credential_select "footbag-${TARGET}" "$TARGET" 2>/dev/null; then
    NEXT_REDIRECT="< ${OPERATOR_CREDENTIAL_DISPLAY} "
  else
    NEXT_REDIRECT="< ~/AWS/<your credential file> "
  fi
fi
echo ""
echo "Next: ${NEXT_REDIRECT}bash scripts/activate-payments.sh --target $TARGET --profile <profile>"
if [[ "$TARGET" == production ]]; then
  echo "      It asks for the host sudo password once, then prompts for the key and"
  echo "      this signing secret, and installs both together."
else
  echo "      It prompts for the key and this signing secret, and installs both together."
fi
cr_proved "endpoint $CREATED_ID created at $URL on api_version $API_VERSION, carrying exactly the dispatcher's $EVENT_COUNT events as Stripe returned them"
cr_unproved "that the signing secret reached the activation script: it was shown on the terminal only"
cr_finish
