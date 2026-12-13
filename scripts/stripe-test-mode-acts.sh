#!/usr/bin/env bash
# stripe-test-mode-acts.sh
#
# Makes, through the Stripe API in test mode, the acts the payment rehearsal on
# pre-cutover production would otherwise ask a person to make in the Stripe
# Dashboard: a partial and a full refund, closing a dispute, and setting,
# clearing and pausing a subscription's collection. The platform then learns of
# each act the way it would of a Dashboard click, from Stripe's own signed
# webhook, so the flow under test is unchanged; only the hand on the mouse is
# replaced.
#
# Why this exists. A Dashboard click is a step held in a person's head, made
# under time pressure in the middle of a long sitting, on objects the person has
# to find by eye. Each act here picks its object by a rule, says which it chose,
# makes the change, reads it back from Stripe, and then waits until Stripe has
# delivered the resulting event to every endpoint, so the read that follows in
# the sitting reads a finished act rather than one still in flight. Ordering
# matters for the subscription: the platform ignores an update older than the one
# it has already applied, so the flag is cleared only once the setting has been
# delivered.
#
# The acts (--act):
#   refunds             refund part of one renewal charge (an invoice whose
#                       billing reason is a subscription cycle) and the whole of
#                       one one-time donation (a completed payment checkout made
#                       by the platform whose one line item reads Donation),
#                       each paid since --since. Half the renewal charge, rounded
#                       down, is refunded.
#   dispute             close (accept) the newest open dispute since --since on
#                       a payment the platform made; the dispute itself comes
#                       from paying with the dispute test card.
#   subscription-flags  on the newest active subscription since --since that the
#                       platform made and that carries no cancellation flag and no
#                       pause: set the cancel-at-period-end flag, clear it, then
#                       pause collection (keep invoices as drafts). Each step is
#                       recorded on the subscription's metadata under
#                       footbag_rehearsal_step, so a run stopped part way resumes
#                       at the next step on the same subscription.
#
# Idempotent: "already done" is read from Stripe, never from a local file. A
# partly refunded renewal charge, a fully refunded donation charge, a closed
# platform dispute, and a subscription whose step reads paused while its
# collection is paused each mean that act is done, and the run says so and
# changes nothing. A refund is also sent with an idempotency key naming the
# charge, so a retried request cannot refund twice.
#
# What it refuses:
#   - any target but production, the only host whose payment adapter can hold a
#     test key;
#   - a production-live marker that does not read exactly "false", or cannot be
#     read: after go-live production holds real money;
#   - a live key, a restricted key, or anything that is not a standard test
#     secret key (the restricted key production holds cannot refund, dispute or
#     read events);
#   - an act with nothing to act on (no renewal charge, no donation, no open
#     dispute, no eligible subscription): it names the step that makes one;
#   - running without a terminal, because it reads a key, and changing anything
#     without --apply and a typed APPLY.
#
# Without --apply it is a dry run: it reads the marker, the key and the account,
# says what it would do or that the act is already done, and changes nothing. It
# exits non-zero when there is nothing to act on, so the dry run is also the read
# that an act's precondition holds.
#
# Usage (from the repository root, in a real terminal; nothing is read from
# stdin, so no credential file is redirected into it):
#   bash scripts/stripe-test-mode-acts.sh --target production \
#     --profile footbag-operator --act refunds --since 2026-12-01T10:00:00Z
#   bash scripts/stripe-test-mode-acts.sh --target production \
#     --profile footbag-operator --act refunds --since 2026-12-01T10:00:00Z --apply
#
# Flags:
#   --target production   Required, no default.
#   --act <act>           refunds, dispute or subscription-flags.
#   --since <UTC time>    YYYY-MM-DDTHH:MM:SSZ; only objects since then are acted on.
#   --profile <p>         AWS profile for the marker read; else the shared default.
#   --apply               Make the change, after a typed APPLY.
#
# The test secret key, starting sk_test_, is in the Stripe Dashboard, in the
# sandbox, under Developers, API keys; it is read from the terminal, never argv,
# and lives only in a mode-0600 curl config shredded when the run ends.
#
# Test seams (CI only), each announced on stderr:
#   FOOTBAG_STRIPE_ACTS_CURL_BIN      replaces curl for the Stripe calls
#   FOOTBAG_STRIPE_ACTS_AWS_BIN       replaces the aws CLI for the marker read
#   FOOTBAG_STRIPE_ACTS_KEY_VALUE     the key, honoured only with the curl seam
#   FOOTBAG_STRIPE_ACTS_WAIT_SECONDS  how long to wait for a delivery (default
#                                     300), honoured only with the curl seam
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# Sourced for confirm_from_tty and terminal_present, and for its unconditional
# ASSUME_YES assignment: no exported variable can stand in for the typed APPLY.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

TARGET="" ACT="" SINCE="" AWS_PROFILE_ARG="" APPLY=0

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
    --target)  TARGET="${2:-}";          shift 2 || usage_error "--target requires an argument" ;;
    --act)     ACT="${2:-}";             shift 2 || usage_error "--act requires an act" ;;
    --since)   SINCE="${2:-}";           shift 2 || usage_error "--since requires a UTC time" ;;
    --profile) AWS_PROFILE_ARG="${2:-}"; shift 2 || usage_error "--profile requires a profile" ;;
    --apply)   APPLY=1; shift ;;
    -h|--help) usage ;;
    *)         echo "ERROR: unknown argument: $1" >&2; usage ;;
  esac
done

[[ "$TARGET" == "production" ]] \
  || usage_error "--target must be production: it is the only host whose payment adapter can hold a test key"
case "$ACT" in
  refunds|dispute|subscription-flags) ;;
  *) usage_error "--act must be refunds, dispute or subscription-flags (got '${ACT}')" ;;
esac
[[ "$SINCE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
  || usage_error "--since takes a UTC time, YYYY-MM-DDTHH:MM:SSZ (got '${SINCE}')"
SINCE_EPOCH="$(date -u -d "$SINCE" +%s 2>/dev/null)" || usage_error "--since is not a real time: ${SINCE}"
command -v jq >/dev/null || cr_die "jq is required"

# Test seams. A stubbed run proves nothing about the account, so it says so.
CURL_BIN="${FOOTBAG_STRIPE_ACTS_CURL_BIN:-curl}"
AWS_BIN="${FOOTBAG_STRIPE_ACTS_AWS_BIN:-aws}"
WAIT_SECONDS=300
# The name link-stripe-test-clock.sh gives the rehearsal's test clock.
REHEARSAL_CLOCK_NAME="footbag payment rehearsal"
SYNTHETIC_KEY=""
if [[ -n "${FOOTBAG_STRIPE_ACTS_CURL_BIN:-}${FOOTBAG_STRIPE_ACTS_AWS_BIN:-}" ]]; then
  echo "SYNTHETIC: a test seam is in use -- this run proves nothing about the account or the marker." >&2
fi
if [[ -n "${FOOTBAG_STRIPE_ACTS_CURL_BIN:-}" ]]; then
  SYNTHETIC_KEY="${FOOTBAG_STRIPE_ACTS_KEY_VALUE:-}"
  WAIT_SECONDS="${FOOTBAG_STRIPE_ACTS_WAIT_SECONDS:-$WAIT_SECONDS}"
  [[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]] || cr_die "FOOTBAG_STRIPE_ACTS_WAIT_SECONDS must be a whole number of seconds"
fi

# The marker is read before anything else is asked of the operator. Only the
# exact pre-launch value lets the run go on, and a failed read is never taken to
# mean pre-launch.
if [[ -n "$AWS_PROFILE_ARG" ]]; then export AWS_PROFILE="$AWS_PROFILE_ARG"; fi
if [[ -z "${FOOTBAG_STRIPE_ACTS_AWS_BIN:-}" ]]; then
  aws_profile_ensure || cr_die "no AWS identity to read the production-live marker with (the reason is printed above)"
fi
MARKER="$("$AWS_BIN" ssm get-parameter --name /footbag/production/app/production_live \
  --query 'Parameter.Value' --output text 2>&1)" \
  || cr_die "could not read the production-live marker: ${MARKER}. Nothing was changed."
[[ "$MARKER" == "false" ]] \
  || cr_die "the production-live marker reads '${MARKER}', not 'false': production is live or its state is unknown, and test-mode acts are made only before launch. Nothing was changed."
echo "The production-live marker reads 'false': before launch."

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
  read -rs STRIPE_KEY < /dev/tty || STRIPE_KEY=""
  printf '\n' > /dev/tty
fi
case "$STRIPE_KEY" in
  sk_test_*) ;;
  sk_live_*|rk_live_*) unset STRIPE_KEY; cr_die "that is a live key. These acts are made in test mode only; nothing was changed." ;;
  rk_*) unset STRIPE_KEY; cr_die "restricted keys are not accepted: the one production holds cannot refund, close a dispute or read events. Use the sandbox's standard test secret key; nothing was changed." ;;
  *) unset STRIPE_KEY; cr_die "that is not a Stripe test secret key (sk_test_...); nothing was changed." ;;
esac
printf 'user = "%s:"\n' "$STRIPE_KEY" > "$WORK/curlrc"
unset STRIPE_KEY

# stripe_call <out> <curl args...>: one call, refused on a transport failure or
# an error Stripe reports. Nothing it runs reads the terminal, which holds the
# operator's APPLY.
stripe_call() {
  local out="$1" err
  shift
  "$CURL_BIN" -s --config "$WORK/curlrc" "$@" -o "$out" </dev/null \
    || cr_die "a request to Stripe failed before Stripe answered"
  err="$(jq -r '.error.message // empty' "$out" 2>/dev/null)" || cr_die "Stripe's answer is not JSON"
  [[ -z "$err" ]] || cr_die "Stripe refused the request: ${err}"
}
stripe_get() { local path="$1" out="$2"; shift 2; stripe_call "$out" -G "https://api.stripe.com${path}" "$@"; }
stripe_post() { local path="$1" out="$2"; shift 2; stripe_call "$out" "https://api.stripe.com${path}" "$@"; }

# stripe_list <path> <out.jsonl> [curl args...]: every object of a list since
# --since, one per line, newest first, across every page.
stripe_list() {
  local path="$1" out="$2" after=""
  shift 2
  : > "$out"
  while :; do
    local page_args=(--data-urlencode "limit=100" --data-urlencode "created[gte]=${SINCE_EPOCH}" "$@")
    [[ -n "$after" ]] && page_args+=(--data-urlencode "starting_after=${after}")
    stripe_get "$path" "$WORK/page.json" "${page_args[@]}"
    jq -c '.data[]' "$WORK/page.json" >> "$out"
    [[ "$(jq -r '.has_more' "$WORK/page.json")" == "true" ]] || break
    after="$(jq -r '.data[-1].id' "$WORK/page.json")"
  done
}

# wait_delivered <event type> <object id> <jq condition on .data.object> <what>:
# waits until Stripe has an event of the type about the object, matching the
# condition, that every endpoint has accepted (pending_webhooks reads 0). Prints
# the event id. The platform answers a delivery only once it has recorded it, so
# a delivered event is one the platform holds.
wait_delivered() {
  local type="$1" id="$2" cond="$3" what="$4" deadline evt pending
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  while :; do
    stripe_list /v1/events "$WORK/events.jsonl" --data-urlencode "type=${type}"
    evt="$(jq -s -r --arg id "$id" "[.[] | select(.data.object.id == \$id) | select(.data.object | ${cond})] | first | if . == null then \"\" else \"\\(.id) \\(.pending_webhooks)\" end" "$WORK/events.jsonl")"
    if [[ -n "$evt" ]]; then
      pending="${evt#* }"
      if [[ "$pending" == 0 ]]; then
        echo "  ${type} ${evt%% *} delivered: ${what}"
        DELIVERED_EVENTS+=("${evt%% *} ${type} (${what})")
        return 0
      fi
    fi
    if (( $(date +%s) >= deadline )); then
      cr_error "Stripe had not delivered the ${type} for ${what} within ${WAIT_SECONDS} seconds (${evt:-no such event yet}); read the endpoint's delivery attempts in the Dashboard, then re-run"
      return 1
    fi
    sleep 5
  done
}
DELIVERED_EVENTS=()
# Acts made at Stripe whose event was not seen delivered. Each is already an
# error in the closing report, so the run fails while the act itself stands and
# a re-run reads it as done.
UNDELIVERED=0

# charges_for <payment intent> <out.jsonl>: the succeeded charges of an intent.
charges_for() {
  stripe_list /v1/charges "$WORK/ch.jsonl" --data-urlencode "payment_intent=$1"
  jq -c 'select(.status == "succeeded" and .livemode == false)' "$WORK/ch.jsonl" >> "$2"
}

confirm_or_stop() {
  echo ""
  echo "About to, in Stripe test mode:"
  printf '  %s\n' "$@"
  confirm_from_tty "Type 'APPLY' to continue: " "APPLY" || cr_die "not confirmed; nothing was changed"
}

finish_with_events() {
  local e
  if (( ${#DELIVERED_EVENTS[@]} > 0 )); then
    echo ""
    echo "Events delivered, for the golden-payload manifest:"
    for e in "${DELIVERED_EVENTS[@]}"; do echo "  ${e}"; done
  fi
  (( UNDELIVERED == 0 )) || cr_unproved "that the platform holds ${UNDELIVERED} of the acts: their events were not seen delivered"
  cr_finish
}

act_refunds() {
  : > "$WORK/renewal.jsonl"
  : > "$WORK/donation.jsonl"
  echo "Reading renewal charges and one-time donations since ${SINCE}..."
  stripe_list /v1/invoices "$WORK/invoices.jsonl" --data-urlencode "status=paid"
  # A renewal is made by advancing the rehearsal's test clock, and Stripe's
  # lists leave out a test clock's customers unless asked for that clock, so
  # the renewal invoices are read customer by customer from the clock.
  local clock cus
  stripe_get /v1/test_helpers/test_clocks "$WORK/clocks.json" --data-urlencode "limit=100"
  while IFS= read -r clock; do
    stripe_get /v1/customers "$WORK/customers.json" --data-urlencode "limit=100" --data-urlencode "test_clock=${clock}"
    while IFS= read -r cus; do
      stripe_list /v1/invoices "$WORK/clock-invoices.jsonl" --data-urlencode "status=paid" --data-urlencode "customer=${cus}"
      cat "$WORK/clock-invoices.jsonl" >> "$WORK/invoices.jsonl"
    done < <(jq -r '.data[].id' "$WORK/customers.json")
  done < <(jq -r --arg name "$REHEARSAL_CLOCK_NAME" '.data[] | select(.name == $name and .livemode == false) | .id' "$WORK/clocks.json")
  jq -s -c 'reduce .[] as $i ({seen: {}, out: []}; if .seen[$i.id] then . else .seen[$i.id] = true | .out += [$i] end) | .out[]' "$WORK/invoices.jsonl" > "$WORK/invoices.unique.jsonl"
  mv -f "$WORK/invoices.unique.jsonl" "$WORK/invoices.jsonl"
  local inv pi sess
  while IFS= read -r inv; do
    stripe_list /v1/invoice_payments "$WORK/ip.jsonl" --data-urlencode "invoice=${inv}" --data-urlencode "status=paid"
    while IFS= read -r pi; do charges_for "$pi" "$WORK/renewal.jsonl"; done \
      < <(jq -r 'select(.payment.type == "payment_intent") | .payment.payment_intent // empty' "$WORK/ip.jsonl")
  done < <(jq -r 'select(.billing_reason == "subscription_cycle" and .livemode == false) | .id' "$WORK/invoices.jsonl")

  stripe_list /v1/checkout/sessions "$WORK/sessions.jsonl" --data-urlencode "status=complete"
  while IFS= read -r sess; do
    stripe_get "/v1/checkout/sessions/${sess% *}/line_items" "$WORK/li.json"
    if [[ "$(jq -r '(.data | length) == 1 and .data[0].description == "Donation"' "$WORK/li.json")" == true ]]; then
      charges_for "${sess#* }" "$WORK/donation.jsonl"
    fi
  done < <(jq -r 'select(.mode == "payment" and .payment_status == "paid" and .livemode == false
      and (.payment_intent | type) == "string"
      and (.metadata.paymentId // "") != "") | "\(.id) \(.payment_intent)"' "$WORK/sessions.jsonl")

  local partial_done full_done partial full
  partial_done="$(jq -s -r '[.[] | select(.amount_refunded > 0 and .refunded == false)] | first | .id // empty' "$WORK/renewal.jsonl")"
  full_done="$(jq -s -r '[.[] | select(.refunded == true)] | first | .id // empty' "$WORK/donation.jsonl")"
  partial="$(jq -s -c '[.[] | select(.amount_refunded == 0 and .disputed == false and .amount >= 2)] | first // empty' "$WORK/renewal.jsonl")"
  full="$(jq -s -c '[.[] | select(.amount_refunded == 0 and .disputed == false)] | first // empty' "$WORK/donation.jsonl")"

  local plan=() partial_id="" partial_amount="" full_id=""
  if [[ -n "$partial_done" ]]; then
    echo "  Already done: renewal charge ${partial_done} is partly refunded."
  elif [[ -n "$partial" ]]; then
    partial_id="$(jq -r '.id' <<<"$partial")"
    partial_amount=$(( $(jq -r '.amount' <<<"$partial") / 2 ))
    plan+=("refund ${partial_amount} of the $(jq -r '.amount' <<<"$partial") $(jq -r '.currency' <<<"$partial") of renewal charge ${partial_id}")
  else
    cr_die "no renewal charge since ${SINCE} to refund in part: the renewal (a recurring donation whose test clock was advanced a year) comes first. Nothing was changed."
  fi
  if [[ -n "$full_done" ]]; then
    echo "  Already done: donation charge ${full_done} is fully refunded."
  elif [[ -n "$full" ]]; then
    full_id="$(jq -r '.id' <<<"$full")"
    plan+=("refund the whole $(jq -r '.amount' <<<"$full") $(jq -r '.currency' <<<"$full") of one-time donation charge ${full_id}")
  else
    cr_die "no one-time donation since ${SINCE} to refund in full: the one-time payments step makes one. Nothing was changed."
  fi

  if (( ${#plan[@]} == 0 )); then
    cr_proved "both refunds are already made at Stripe: renewal charge ${partial_done} in part, donation charge ${full_done} in full"
    cr_finish
  fi
  if (( ! APPLY )); then
    printf '  Would %s.\n' "${plan[@]}"
    cr_proved "the marker reads false, the key is a test key, and there is a charge for each refund still to make"
    cr_unproved "nothing was refunded: re-run with --apply"
    cr_finish
  fi
  confirm_or_stop "${plan[@]}"

  if [[ -n "$partial_id" ]]; then
    stripe_post /v1/refunds "$WORK/r1.json" -H "Idempotency-Key: footbag-rehearsal-refund-partial-${partial_id}" \
      -d charge="$partial_id" -d amount="$partial_amount" -d reason=requested_by_customer
    stripe_get "/v1/charges/${partial_id}" "$WORK/c1.json"
    [[ "$(jq -r --argjson a "$partial_amount" '.amount_refunded == $a and .refunded == false' "$WORK/c1.json")" == true ]] \
      || cr_die "Stripe does not show ${partial_amount} of ${partial_id} refunded after the refund was made"
    echo "  Refunded ${partial_amount} of ${partial_id}; Stripe shows it partly refunded."
    wait_delivered charge.refunded "$partial_id" ".amount_refunded == ${partial_amount}" "the partial refund of ${partial_id}" \
      || UNDELIVERED=$((UNDELIVERED + 1))
    cr_proved "renewal charge ${partial_id} is partly refunded at Stripe (${partial_amount})"
  fi
  if [[ -n "$full_id" ]]; then
    stripe_post /v1/refunds "$WORK/r2.json" -H "Idempotency-Key: footbag-rehearsal-refund-full-${full_id}" \
      -d charge="$full_id" -d reason=requested_by_customer
    stripe_get "/v1/charges/${full_id}" "$WORK/c2.json"
    [[ "$(jq -r '.refunded == true and .amount_refunded == .amount' "$WORK/c2.json")" == true ]] \
      || cr_die "Stripe does not show ${full_id} fully refunded after the refund was made"
    echo "  Refunded the whole of ${full_id}; Stripe shows it refunded."
    wait_delivered charge.refunded "$full_id" ".refunded == true" "the full refund of ${full_id}" \
      || UNDELIVERED=$((UNDELIVERED + 1))
    cr_proved "donation charge ${full_id} is fully refunded at Stripe"
  fi
  finish_with_events
}

act_dispute() {
  echo "Reading disputes since ${SINCE}..."
  stripe_list /v1/disputes "$WORK/disputes.jsonl"
  : > "$WORK/ours.jsonl"
  local line pi
  while IFS= read -r line; do
    pi="$(jq -r '.payment_intent // empty' <<<"$line")"
    [[ -n "$pi" ]] || continue
    stripe_get "/v1/payment_intents/${pi}" "$WORK/pi.json"
    if [[ "$(jq -r '(.metadata.paymentId // "") != ""' "$WORK/pi.json")" == true ]]; then
      printf '%s\n' "$line" >> "$WORK/ours.jsonl"
    fi
  done < <(jq -c 'select(.livemode == false)' "$WORK/disputes.jsonl")

  local closed open
  closed="$(jq -s -r '[.[] | select(.status == "lost" or .status == "won" or .status == "warning_closed")] | first | .id // empty' "$WORK/ours.jsonl")"
  open="$(jq -s -r '[.[] | select(.status == "needs_response" or .status == "warning_needs_response")] | first | .id // empty' "$WORK/ours.jsonl")"
  if [[ -n "$closed" ]]; then
    echo "  Already done: dispute ${closed} is closed."
    cr_proved "a dispute on a platform payment since ${SINCE} is closed at Stripe (${closed})"
    cr_finish
  fi
  [[ -n "$open" ]] \
    || cr_die "no open dispute since ${SINCE} on a payment the platform made: pay with the dispute test card 4000 0000 0000 0259 first. Nothing was changed."
  if (( ! APPLY )); then
    echo "  Would close dispute ${open}, accepting it."
    cr_proved "the marker reads false, the key is a test key, and dispute ${open} is open to close"
    cr_unproved "nothing was closed: re-run with --apply"
    cr_finish
  fi
  confirm_or_stop "close dispute ${open}, accepting it, so Stripe reads it lost (irreversible)"
  stripe_post "/v1/disputes/${open}/close" "$WORK/closed.json" -X POST
  stripe_get "/v1/disputes/${open}" "$WORK/d.json"
  [[ "$(jq -r '.status' "$WORK/d.json")" == lost ]] \
    || cr_die "Stripe reads dispute ${open} as $(jq -r '.status' "$WORK/d.json") after closing it, not lost"
  echo "  Closed ${open}; Stripe reads it lost."
  wait_delivered charge.dispute.closed "$open" '.status == "lost"' "the closing of ${open}" \
    || UNDELIVERED=$((UNDELIVERED + 1))
  cr_proved "dispute ${open} is closed at Stripe"
  finish_with_events
}

act_subscription_flags() {
  echo "Reading active subscriptions since ${SINCE}..."
  stripe_list /v1/subscriptions "$WORK/subs.jsonl" --data-urlencode "status=active"
  jq -c 'select(.livemode == false and (.metadata.memberId // "") != "")' "$WORK/subs.jsonl" > "$WORK/ours.jsonl"
  local done_id step_sub sub step=""
  done_id="$(jq -s -r '[.[] | select(.metadata.footbag_rehearsal_step == "paused" and .pause_collection != null)] | first | .id // empty' "$WORK/ours.jsonl")"
  if [[ -n "$done_id" ]]; then
    echo "  Already done: subscription ${done_id} had its flag set and cleared, and its collection is paused."
    cr_proved "the flag on subscription ${done_id} was set and cleared and its collection is paused at Stripe"
    cr_finish
  fi
  step_sub="$(jq -s -c '[.[] | select(.metadata.footbag_rehearsal_step == "flag_set" or .metadata.footbag_rehearsal_step == "flag_cleared" or .metadata.footbag_rehearsal_step == "paused")] | first // empty' "$WORK/ours.jsonl")"
  if [[ -n "$step_sub" ]]; then
    sub="$(jq -r '.id' <<<"$step_sub")"
    step="$(jq -r '.metadata.footbag_rehearsal_step' <<<"$step_sub")"
    echo "  Resuming on subscription ${sub}, whose last step reads ${step}."
  else
    sub="$(jq -s -r '[.[] | select(.cancel_at_period_end == false and .pause_collection == null and (.metadata.footbag_rehearsal_step // "") == "")] | first | .id // empty' "$WORK/ours.jsonl")"
    [[ -n "$sub" ]] \
      || cr_die "no active subscription since ${SINCE}, made by the platform, without a cancellation flag or a pause: start one more recurring donation first. Nothing was changed."
  fi

  local plan=()
  case "$step" in
    "")           plan=("set the cancel-at-period-end flag on ${sub}" "clear it" "pause its collection, keeping invoices as drafts") ;;
    flag_set)     plan=("clear the cancel-at-period-end flag on ${sub}" "pause its collection, keeping invoices as drafts") ;;
    flag_cleared|paused) plan=("pause the collection of ${sub}, keeping invoices as drafts") ;;
  esac
  if (( ! APPLY )); then
    printf '  Would %s.\n' "${plan[@]}"
    cr_proved "the marker reads false, the key is a test key, and subscription ${sub} is ready for the Dashboard acts"
    cr_unproved "nothing was changed: re-run with --apply"
    cr_finish
  fi
  confirm_or_stop "${plan[@]}"

  # Each step is delivered before the next is made: the platform drops an update
  # older than the one it last applied, so an out-of-order pair would lose one.
  if [[ -z "$step" ]]; then
    stripe_post "/v1/subscriptions/${sub}" "$WORK/s1.json" \
      -d cancel_at_period_end=true -d "metadata[footbag_rehearsal_step]=flag_set"
    [[ "$(jq -r '.cancel_at_period_end' "$WORK/s1.json")" == true ]] || cr_die "Stripe did not set the flag on ${sub}"
    echo "  Set the cancellation flag on ${sub}."
    step=flag_set
  fi
  if [[ "$step" == flag_set ]]; then
    wait_delivered customer.subscription.updated "$sub" '.cancel_at_period_end == true and .metadata.footbag_rehearsal_step == "flag_set"' "the flag set on ${sub}" \
      || cr_die "the flag was set on ${sub} but its event was not delivered, so it is not cleared yet; re-run to resume"
    stripe_post "/v1/subscriptions/${sub}" "$WORK/s2.json" \
      -d cancel_at_period_end=false -d "metadata[footbag_rehearsal_step]=flag_cleared"
    [[ "$(jq -r '.cancel_at_period_end' "$WORK/s2.json")" == false ]] || cr_die "Stripe did not clear the flag on ${sub}"
    echo "  Cleared the cancellation flag on ${sub}."
    step=flag_cleared
  fi
  if [[ "$step" == flag_cleared || "$step" == paused ]]; then
    wait_delivered customer.subscription.updated "$sub" '.cancel_at_period_end == false and .metadata.footbag_rehearsal_step == "flag_cleared"' "the flag cleared on ${sub}" \
      || cr_die "the flag was cleared on ${sub} but its event was not delivered, so collection is not paused yet; re-run to resume"
    stripe_post "/v1/subscriptions/${sub}" "$WORK/s3.json" \
      -d "pause_collection[behavior]=keep_as_draft" -d "metadata[footbag_rehearsal_step]=paused"
    echo "  Paused the collection of ${sub}."
  fi
  stripe_get "/v1/subscriptions/${sub}" "$WORK/final.json"
  [[ "$(jq -r '.cancel_at_period_end == false and .pause_collection.behavior == "keep_as_draft" and .metadata.footbag_rehearsal_step == "paused"' "$WORK/final.json")" == true ]] \
    || cr_die "Stripe does not read ${sub} as unflagged with its collection paused after the acts"
  wait_delivered customer.subscription.updated "$sub" '.pause_collection != null and .metadata.footbag_rehearsal_step == "paused"' "the pause on ${sub}" \
    || UNDELIVERED=$((UNDELIVERED + 1))
  cr_proved "the flag on subscription ${sub} was set and cleared and its collection is paused at Stripe"
  finish_with_events
}

case "$ACT" in
  refunds) act_refunds ;;
  dispute) act_dispute ;;
  subscription-flags) act_subscription_flags ;;
esac
