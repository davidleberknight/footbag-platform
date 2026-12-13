#!/usr/bin/env bash
# rehearse-stripe-dunning.sh
#
# Runs the dunning rehearsal on the payment rehearsal's test clock, in Stripe
# test mode: it makes the rehearsal subscription's next renewal fail, then moves
# the clock through the retry schedule until Stripe gives up and cancels it.
#
# Why this exists. The readiness sitting has to see a recurring donation go past
# due on its first failed charge and end canceled when Stripe stops retrying.
# Producing that by hand means attaching a card that declines to the
# subscription and stepping a test clock through two weeks of retries in the
# Dashboard, which the Dashboard does not document and an operator cannot do
# reliably. The subscription was made through Checkout, which sets the card it
# paid with as the subscription's own payment method, so a card added only to
# the customer would never be charged: the failing card has to become the
# subscription's default.
#
# What it does, against the one subscription on the rehearsal's test clock:
#   1. attaches Stripe's "decline after attaching" test card
#      (pm_card_chargeCustomerFail, card ending 0341) to the subscription's
#      customer and makes it the subscription's default payment method;
#   2. advances the clock to just past the next renewal, waits for it to finish,
#      reads the subscription, which should now be past due, and waits until
#      Stripe has delivered the failed charge (invoice.payment_failed) to every
#      endpoint: the platform ignores anything after a cancellation, so the
#      failure must land first;
#   3. advances the clock past the retry window (sixteen days after the renewal:
#      the sandbox retries over fourteen), reads the subscription again, which
#      must be canceled, and waits until the cancellation
#      (customer.subscription.deleted) has been delivered too.
# The platform's half (the past-due row, the declined-charge work item, the
# cancellation recorded as Stripe ending it) is read afterwards by
# scripts/verify-payment-flows.sh --flow dunning, with nothing left in flight.
#
# Which subscription. The test clock the test-clock link created carries the
# name below; with exactly one such clock it is used, or --clock names one. The
# clock must hold exactly one subscription, in test mode, whose customer is on
# that clock and which carries the platform's member id, so a subscription the
# platform did not make is never touched.
#
# What it refuses:
#   - any target but production, the only host whose payment adapter can hold a
#     test key;
#   - a production-live marker that does not read exactly "false", or cannot be
#     read: after go-live production holds real money and no test key;
#   - a live key, or anything that is not a test secret key;
#   - no rehearsal clock, several without --clock, or a clock holding no
#     subscription or more than one;
#   - a live-mode object, a customer not on the clock, a subscription without
#     the platform's member id, or one that is not active or past due;
#   - running without a terminal, because it reads a key, and changing anything
#     without --apply and a typed APPLY.
#
# Idempotent. A subscription already canceled is reported done and nothing is
# changed. A failing card already the subscription's default, or already on the
# customer, is not attached again. A run stopped after the renewal (the
# subscription past due) carries on from the retry window. The verdict is the
# subscription's status read back from Stripe, never that a request was sent.
#
# Without --apply it is a dry run: it reads everything above, says what it
# would do, and changes nothing. With --apply it makes the same reads, then
# asks for a typed APPLY.
#
# Usage. It reads no credential on stdin: the key is typed at the terminal.
#
#   bash scripts/rehearse-stripe-dunning.sh --target production
#   bash scripts/rehearse-stripe-dunning.sh --target production --apply
#
# Flags:
#   --target production   Required, no default.
#   --clock clock_...     The rehearsal clock, when more than one exists.
#   --apply               Make the changes, after a typed APPLY.
#
# The test key is in the Stripe Dashboard, in the sandbox, under Developers, API
# keys; it is read from the terminal, never argv, and lives only in a mode-0600
# curl config shredded when the run ends.
#
# Test seams (CI only), each announced on stderr:
#   FOOTBAG_STRIPE_DUNNING_CURL_BIN   replaces curl for the Stripe calls
#   FOOTBAG_STRIPE_DUNNING_AWS_BIN    replaces the aws CLI for the marker read
#   FOOTBAG_STRIPE_DUNNING_KEY_VALUE  the key, honoured only with the curl seam
#   FOOTBAG_STRIPE_DUNNING_POLL_SECS  seconds between clock and event reads (default 5)
#   FOOTBAG_STRIPE_DUNNING_WAIT_SECS  longest wait for one advance or one delivery (default 600)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

# The name the test-clock link gives the clock it creates.
REHEARSAL_CLOCK_NAME="footbag payment rehearsal"
# Stripe's test PaymentMethod whose attach succeeds and whose charges fail.
FAILING_CARD_TOKEN="pm_card_chargeCustomerFail"
FAILING_CARD_LAST4="0341"
# A renewal invoice stays a draft for about an hour before its first charge.
FIRST_ATTEMPT_MARGIN_SECS=$((3 * 3600))
# The sandbox retries a failed renewal over fourteen days, then cancels.
RETRY_WINDOW_SECS=$((16 * 86400))

TARGET=""
CLOCK_ARG=""
APPLY=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 2
}
# An invocation refused before any work exits 2, not 1, so a caller can tell a
# mistyped command from a run that found a problem.
usage_error() {
  cr_error "$*"
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}";    shift 2 || usage_error "--target requires an argument" ;;
    --clock)  CLOCK_ARG="${2:-}"; shift 2 || usage_error "--clock requires a clock id" ;;
    --apply)  APPLY=1; shift ;;
    -h|--help) usage ;;
    *)        echo "ERROR: unknown argument: $1" >&2; usage ;;
  esac
done

[[ "$TARGET" == "production" ]] \
  || usage_error "--target must be production: it is the only host whose payment adapter can hold a test key"
[[ -z "$CLOCK_ARG" || "$CLOCK_ARG" =~ ^clock_[A-Za-z0-9]+$ ]] \
  || usage_error "--clock must be a test clock id (clock_...)"
command -v jq >/dev/null || cr_die "jq is required"

# Test seams. A stubbed run proves nothing about the account, so it says so.
CURL_BIN="${FOOTBAG_STRIPE_DUNNING_CURL_BIN:-curl}"
AWS_BIN="${FOOTBAG_STRIPE_DUNNING_AWS_BIN:-aws}"
POLL_SECS="${FOOTBAG_STRIPE_DUNNING_POLL_SECS:-5}"
WAIT_SECS="${FOOTBAG_STRIPE_DUNNING_WAIT_SECS:-600}"
for seam in FOOTBAG_STRIPE_DUNNING_CURL_BIN FOOTBAG_STRIPE_DUNNING_AWS_BIN \
    FOOTBAG_STRIPE_DUNNING_POLL_SECS FOOTBAG_STRIPE_DUNNING_WAIT_SECS; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam} is set -- this run proves nothing about the account or the marker." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ && "$WAIT_SECS" =~ ^[0-9]+$ ]] \
  || cr_die "the poll and wait seconds must be whole numbers"

# The marker is read before anything else is asked of the operator. Only the
# exact pre-launch value lets the run go on, and a failed read is never taken to
# mean pre-launch.
aws_profile_ensure || exit 1
MARKER="$("$AWS_BIN" ssm get-parameter --name /footbag/production/app/production_live \
  --query 'Parameter.Value' --output text 2>&1)" \
  || cr_die "could not read the production-live marker: ${MARKER}. Nothing was changed."
[[ "$MARKER" == "false" ]] \
  || cr_die "the production-live marker reads '${MARKER}', not 'false': production is live or its state is unknown, and the dunning rehearsal runs only before launch. Nothing was changed."
echo "The production-live marker reads 'false': before launch."

SYNTHETIC_KEY=""
if [[ -n "${FOOTBAG_STRIPE_DUNNING_CURL_BIN:-}" ]]; then
  SYNTHETIC_KEY="${FOOTBAG_STRIPE_DUNNING_KEY_VALUE:-}"
fi
if [[ -z "$SYNTHETIC_KEY" ]] && ! terminal_present; then
  cr_die "no terminal: this reads a Stripe key and asks for a typed APPLY. Run it from an interactive shell."
fi

umask 077
WORK="$(mktemp -d)"
# Cleanups run newest first: every file is shredded, then the directory goes.
cr_cleanup rm -rf "$WORK"
cr_cleanup find "$WORK" -type f -exec shred -u {} +

if [[ -n "$SYNTHETIC_KEY" ]]; then
  STRIPE_KEY="$SYNTHETIC_KEY"
else
  printf 'The test secret key, starting sk_test_, is in the Stripe Dashboard, in the sandbox,\n' > /dev/tty
  printf 'under Developers, API keys. Paste it; it is used for this run only.\n' > /dev/tty
  printf 'Stripe test secret key (input hidden): ' > /dev/tty
  read -rs STRIPE_KEY < /dev/tty
  printf '\n' > /dev/tty
fi
case "$STRIPE_KEY" in
  sk_test_*) ;;
  sk_live_*|rk_live_*) unset STRIPE_KEY; cr_die "that is a live key. A test clock exists only in test mode; nothing was changed." ;;
  *)                   unset STRIPE_KEY; cr_die "that is not a Stripe test secret key (sk_test_...); nothing was changed." ;;
esac
printf 'user = "%s:"\n' "$STRIPE_KEY" > "$WORK/curlrc"
unset STRIPE_KEY

# stripe_call <output file> <curl args...>: one call, refused on a transport
# failure or an error the provider reports. Nothing it runs reads the terminal,
# which holds the operator's APPLY.
stripe_call() {
  local out="$1"
  shift
  "$CURL_BIN" -s --config "$WORK/curlrc" "$@" -o "$out" </dev/null \
    || cr_die "a request to Stripe failed before Stripe answered: ${*}"
  local err
  err="$(jq -r '.error.message // empty' "$out" 2>/dev/null)" || cr_die "Stripe's answer is not JSON: ${*}"
  [[ -z "$err" ]] || cr_die "Stripe refused the request (${*}): $err"
}
stripe_get() { local out="$1"; shift; stripe_call "$out" -G "$@"; }

# wait_delivered <event type> <object id> <what>: waits, bounded, until Stripe
# holds an event of the type about the object that every endpoint has accepted
# (pending_webhooks reads 0). The platform accepts a delivery only once it has
# recorded it, so a delivered event is one the platform holds. Order matters:
# a subscription the platform has recorded as canceled absorbs no later update,
# so the failed charge must have landed before the clock reaches the end of the
# retries, or the platform never records the subscription going past due.
wait_delivered() {
  local type="$1" id="$2" what="$3" deadline=$((SECONDS + WAIT_SECS)) evt
  while :; do
    stripe_get "$WORK/events.json" https://api.stripe.com/v1/events -d type="$type" -d limit=100
    evt="$(jq -r --arg id "$id" '[.data[] | select(.data.object.id == $id)] | first | if . == null then "" else "\(.id) \(.pending_webhooks)" end' "$WORK/events.json")"
    if [[ -n "$evt" && "${evt#* }" == 0 ]]; then
      echo "Stripe delivered ${type} ${evt%% *} (${what}) to every endpoint."
      return 0
    fi
    (( SECONDS < deadline )) \
      || cr_die "Stripe had not delivered the ${type} for ${what} within ${WAIT_SECS} seconds (${evt:-no such event yet}); read the endpoint's delivery attempts in the Dashboard, then re-run"
    sleep "$POLL_SECS"
  done
}

# ── Find the rehearsal subscription ──────────────────────────────────────────
if [[ -n "$CLOCK_ARG" ]]; then
  CLOCK="$CLOCK_ARG"
else
  stripe_get "$WORK/clocks.json" https://api.stripe.com/v1/test_helpers/test_clocks -d limit=100
  [[ "$(jq -r '.has_more // false' "$WORK/clocks.json")" == "false" ]] \
    || cr_die "the account holds more than 100 test clocks; name the rehearsal's with --clock. Nothing was changed."
  mapfile -t CLOCKS < <(jq -r --arg n "$REHEARSAL_CLOCK_NAME" '.data[] | select(.name == $n) | .id' "$WORK/clocks.json")
  (( ${#CLOCKS[@]} > 0 )) \
    || cr_die "no test clock is named '${REHEARSAL_CLOCK_NAME}': link one first with scripts/link-stripe-test-clock.sh. Nothing was changed."
  (( ${#CLOCKS[@]} == 1 )) \
    || cr_die "${#CLOCKS[@]} test clocks are named '${REHEARSAL_CLOCK_NAME}' (${CLOCKS[*]}); name the rehearsal's with --clock. Nothing was changed."
  CLOCK="${CLOCKS[0]}"
fi

# read_clock: the clock's state into clock.json.
read_clock() {
  stripe_get "$WORK/clock.json" "https://api.stripe.com/v1/test_helpers/test_clocks/${CLOCK}"
  [[ "$(jq -r '.id' "$WORK/clock.json")" == "$CLOCK" && "$(jq -r '.livemode' "$WORK/clock.json")" == "false" ]] \
    || cr_die "Stripe did not return test-mode clock ${CLOCK}"
}
read_clock
[[ "$(jq -r '.status' "$WORK/clock.json")" == "ready" ]] \
  || cr_die "test clock ${CLOCK} reads '$(jq -r '.status' "$WORK/clock.json")', not ready; wait for it, then re-run. Nothing was changed."

stripe_get "$WORK/subs.json" https://api.stripe.com/v1/subscriptions \
  -d test_clock="$CLOCK" -d status=all -d limit=10
mapfile -t SUBS < <(jq -r '.data[].id' "$WORK/subs.json")
(( ${#SUBS[@]} == 1 )) \
  || cr_die "test clock ${CLOCK} holds ${#SUBS[@]} subscriptions (${SUBS[*]:-none}), not one: start the recurring donation on the linked member first, or name the right clock. Nothing was changed."
SUB="${SUBS[0]}"

# read_sub: the subscription, with its latest invoice and its own payment
# method, into sub.json.
read_sub() {
  stripe_get "$WORK/sub.json" "https://api.stripe.com/v1/subscriptions/${SUB}" \
    -d 'expand[]=latest_invoice' -d 'expand[]=default_payment_method'
  [[ "$(jq -r '.id' "$WORK/sub.json")" == "$SUB" && "$(jq -r '.livemode' "$WORK/sub.json")" == "false" ]] \
    || cr_die "Stripe did not return test-mode subscription ${SUB}"
  SUB_STATUS="$(jq -r '.status' "$WORK/sub.json")"
}
read_sub
[[ "$(jq -r '.test_clock' "$WORK/sub.json")" == "$CLOCK" ]] \
  || cr_die "subscription ${SUB} is not on test clock ${CLOCK}. Nothing was changed."
MEMBER_ID="$(jq -r '.metadata.memberId // empty' "$WORK/sub.json")"
[[ -n "$MEMBER_ID" ]] \
  || cr_die "subscription ${SUB} carries no platform member id, so the platform did not make it. Nothing was changed."
CUSTOMER="$(jq -r '.customer' "$WORK/sub.json")"
[[ "$CUSTOMER" =~ ^cus_[A-Za-z0-9]+$ ]] || cr_die "subscription ${SUB} names no customer. Nothing was changed."

stripe_get "$WORK/customer.json" "https://api.stripe.com/v1/customers/${CUSTOMER}"
[[ "$(jq -r '.livemode' "$WORK/customer.json")" == "false" && "$(jq -r '.test_clock' "$WORK/customer.json")" == "$CLOCK" ]] \
  || cr_die "customer ${CUSTOMER} is not a test-mode customer on test clock ${CLOCK}. Nothing was changed."
echo "Subscription ${SUB} (member ${MEMBER_ID}, customer ${CUSTOMER}) on test clock ${CLOCK} reads ${SUB_STATUS}."

if [[ "$SUB_STATUS" == "canceled" ]]; then
  wait_delivered customer.subscription.deleted "$SUB" "the cancellation of ${SUB}"
  cr_proved "subscription ${SUB} already reads canceled at Stripe (cancellation reason: $(jq -r '.cancellation_details.reason // "not given"' "$WORK/sub.json")) and the cancellation reached every endpoint; nothing was changed"
  cr_unproved "the platform's half: run scripts/verify-payment-flows.sh --flow dunning"
  cr_finish
fi
[[ "$SUB_STATUS" == "active" || "$SUB_STATUS" == "past_due" ]] \
  || cr_die "subscription ${SUB} reads ${SUB_STATUS}, not active or past due, so it cannot be dunned. Nothing was changed."

# Where the rehearsal stands. A renewal already under way (past due, or a cycle
# invoice still open) is anchored on that invoice, so a re-run does not wait
# for another year's renewal.
INVOICE_REASON="$(jq -r '.latest_invoice.billing_reason // empty' "$WORK/sub.json")"
INVOICE_STATUS="$(jq -r '.latest_invoice.status // empty' "$WORK/sub.json")"
if [[ "$SUB_STATUS" == "past_due" || ( "$INVOICE_REASON" == "subscription_cycle" && ( "$INVOICE_STATUS" == "open" || "$INVOICE_STATUS" == "draft" ) ) ]]; then
  RENEWAL_UNDER_WAY=1
  ANCHOR="$(jq -r '.latest_invoice.created // empty' "$WORK/sub.json")"
  [[ "$ANCHOR" =~ ^[0-9]+$ ]] || cr_die "subscription ${SUB} is ${SUB_STATUS} but its latest invoice carries no creation time"
else
  RENEWAL_UNDER_WAY=0
  ANCHOR="$(jq -r '.items.data[0].current_period_end // .current_period_end // empty' "$WORK/sub.json")"
  [[ "$ANCHOR" =~ ^[0-9]+$ ]] || cr_die "subscription ${SUB} carries no current period end"
fi
FROZEN="$(jq -r '.frozen_time' "$WORK/clock.json")"
(( RENEWAL_UNDER_WAY || ANCHOR > FROZEN )) \
  || cr_die "test clock ${CLOCK} is already past the renewal at ${ANCHOR} but subscription ${SUB} reads ${SUB_STATUS} with its latest invoice ${INVOICE_STATUS:-absent}; read it in the Dashboard. Nothing was changed."
FIRST_TARGET=$((ANCHOR + FIRST_ATTEMPT_MARGIN_SECS))
FINAL_TARGET=$((ANCHOR + RETRY_WINDOW_SECS))
utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

DEFAULT_LAST4="$(jq -r '.default_payment_method.card.last4 // empty' "$WORK/sub.json")"
CARD_IS_DEFAULT=0
[[ "$DEFAULT_LAST4" == "$FAILING_CARD_LAST4" ]] && CARD_IS_DEFAULT=1
EXISTING_CARD=""
if (( ! CARD_IS_DEFAULT )); then
  stripe_get "$WORK/cards.json" "https://api.stripe.com/v1/customers/${CUSTOMER}/payment_methods" \
    -d type=card -d limit=100
  EXISTING_CARD="$(jq -r --arg l "$FAILING_CARD_LAST4" '[.data[] | select(.card.last4 == $l) | .id][0] // empty' "$WORK/cards.json")"
fi

echo ""
echo "Plan, in Stripe test mode:"
if (( CARD_IS_DEFAULT )); then
  echo "  - the failing card (ending ${FAILING_CARD_LAST4}) is already the subscription's payment method;"
elif [[ -n "$EXISTING_CARD" ]]; then
  echo "  - make the failing card already on the customer (${EXISTING_CARD}) the subscription's payment method;"
else
  echo "  - attach the failing test card (ending ${FAILING_CARD_LAST4}) to ${CUSTOMER} and make it the subscription's payment method;"
fi
if (( ! RENEWAL_UNDER_WAY )); then
  echo "  - advance ${CLOCK} from $(utc "$FROZEN") to $(utc "$FIRST_TARGET"), just past the renewal, and read that it went past due;"
fi
echo "  - advance ${CLOCK} to $(utc "$FINAL_TARGET"), past the retry window, and read that Stripe canceled it."

if (( ! APPLY )); then
  cr_proved "the marker reads false, the key is a test key, and subscription ${SUB} on ${CLOCK} can be dunned"
  cr_unproved "nothing was changed: re-run with --apply"
  cr_finish
fi

echo ""
echo "This charges the failing card at the renewal and lets Stripe cancel subscription"
echo "${SUB} when its retries run out. A test clock only moves forward."
confirm_from_tty "Type 'APPLY' to continue: " "APPLY" || cr_die "not confirmed; nothing was changed"

# ── The failing card ─────────────────────────────────────────────────────────
if (( ! CARD_IS_DEFAULT )); then
  CARD="$EXISTING_CARD"
  if [[ -z "$CARD" ]]; then
    stripe_call "$WORK/attached.json" "https://api.stripe.com/v1/payment_methods/${FAILING_CARD_TOKEN}/attach" \
      -d customer="$CUSTOMER"
    CARD="$(jq -r '.id // empty' "$WORK/attached.json")"
    [[ "$CARD" == pm_* && "$(jq -r '.customer' "$WORK/attached.json")" == "$CUSTOMER" \
       && "$(jq -r '.card.last4' "$WORK/attached.json")" == "$FAILING_CARD_LAST4" ]] \
      || cr_die "Stripe did not return the failing card attached to ${CUSTOMER}"
    echo "Attached the failing card ${CARD} to ${CUSTOMER}."
  fi
  stripe_call "$WORK/updated.json" "https://api.stripe.com/v1/subscriptions/${SUB}" \
    -d default_payment_method="$CARD"
  read_sub
  [[ "$(jq -r '.default_payment_method.id // empty' "$WORK/sub.json")" == "$CARD" ]] \
    || cr_die "subscription ${SUB} does not read ${CARD} as its payment method after the update"
  echo "The failing card ${CARD} is now the subscription's payment method."
fi

# advance_to <unix time>: move the clock and wait, bounded, until it is ready.
advance_to() {
  local target="$1"
  stripe_call "$WORK/advance.json" "https://api.stripe.com/v1/test_helpers/test_clocks/${CLOCK}/advance" \
    -d frozen_time="$target"
  echo "Advancing ${CLOCK} to $(utc "$target")..."
  local deadline=$((SECONDS + WAIT_SECS)) status
  while :; do
    read_clock
    status="$(jq -r '.status' "$WORK/clock.json")"
    case "$status" in
      ready)
        [[ "$(jq -r '.frozen_time' "$WORK/clock.json")" == "$target" ]] \
          || cr_die "test clock ${CLOCK} reads ready but not at $(utc "$target")"
        return 0 ;;
      advancing) ;;
      *) cr_die "test clock ${CLOCK} reads '${status}' while advancing: $(jq -c '.status_details // {}' "$WORK/clock.json")" ;;
    esac
    (( SECONDS < deadline )) \
      || cr_die "test clock ${CLOCK} was still advancing after ${WAIT_SECS} seconds; re-run to carry on from where it stands"
    sleep "$POLL_SECS"
  done
}

# ── The renewal ──────────────────────────────────────────────────────────────
PAST_DUE_SEEN=0
[[ "$SUB_STATUS" == "past_due" ]] && PAST_DUE_SEEN=1
if (( ! RENEWAL_UNDER_WAY )); then
  advance_to "$FIRST_TARGET"
  read_sub
  case "$SUB_STATUS" in
    past_due) PAST_DUE_SEEN=1; echo "After the renewal, subscription ${SUB} reads past_due: the first charge failed." ;;
    canceled) echo "After the renewal, subscription ${SUB} already reads canceled." ;;
    *) cr_die "after the renewal, subscription ${SUB} reads ${SUB_STATUS} with its latest invoice $(jq -r '.latest_invoice.status // "absent"' "$WORK/sub.json"), not past_due: the failing card was not charged as expected" ;;
  esac
fi

# ── The retries ──────────────────────────────────────────────────────────────
if [[ "$SUB_STATUS" != "canceled" ]]; then
  FAILED_INVOICE="$(jq -r '.latest_invoice.id // empty' "$WORK/sub.json")"
  [[ "$FAILED_INVOICE" =~ ^in_[A-Za-z0-9]+$ ]] || cr_die "subscription ${SUB} is ${SUB_STATUS} but names no latest invoice"
  wait_delivered invoice.payment_failed "$FAILED_INVOICE" "the failed renewal charge on ${FAILED_INVOICE}"
  read_clock
  if (( $(jq -r '.frozen_time' "$WORK/clock.json") < FINAL_TARGET )); then
    advance_to "$FINAL_TARGET"
  fi
  read_sub
fi
[[ "$SUB_STATUS" == "canceled" ]] \
  || cr_die "past the retry window, subscription ${SUB} reads ${SUB_STATUS} with its latest invoice $(jq -r '.latest_invoice.status // "absent"' "$WORK/sub.json") after $(jq -r '.latest_invoice.attempt_count // "unknown"' "$WORK/sub.json") attempts, not canceled: check the sandbox's revenue-recovery settings cancel the subscription when all retries fail"
wait_delivered customer.subscription.deleted "$SUB" "the cancellation of ${SUB}"

if (( PAST_DUE_SEEN )); then
  cr_proved "subscription ${SUB} went past due when its renewal failed, then Stripe canceled it when its retries ran out, and both events reached every endpoint"
else
  cr_proved "subscription ${SUB} reads canceled at Stripe after its renewal failed, and the cancellation reached every endpoint"
  cr_unproved "Stripe's past-due state was not observed between the clock's steps; the platform's rows say whether it arrived"
fi
cr_unproved "the platform's half: run scripts/verify-payment-flows.sh --flow dunning"
cr_finish
