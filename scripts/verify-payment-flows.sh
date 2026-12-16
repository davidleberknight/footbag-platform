#!/usr/bin/env bash
# verify-payment-flows.sh -- read what one Stripe test-mode flow did, from the
# platform's own rows and from Stripe, so the readiness sitting asks no
# question about it.
#
# WHY THIS EXISTS.
#
# The test-mode stretch of the readiness sitting has a person pay, refund,
# dispute and cancel through the real checkout, then check a page of claims:
# a tier granted once, a decline in the ledger, a note carried to Stripe. A
# person checking a page of claims by eye checks some of them. Every claim
# that leaves a trace is read here instead: the platform's half from the
# production database, through the host diagnostics, and Stripe's half from
# Stripe with the key production holds. The act stays the person's; whether it
# worked is this script's verdict.
#
# What it reads:
#   - the host diagnostics' payment-flows check for the flow, which prints one
#     CHECK line per claim and ID lines naming the Stripe objects to read;
#   - those objects from Stripe (GET only), with the key in Parameter Store at
#     /footbag/<target>/secrets/stripe_secret_key, for the claims only Stripe
#     holds: checkout offering cards only, the donation line item, the note on
#     a subscription, an invoice's currency, a refunded amount, a cancellation
#     flag. --flow key-revoked reads only Stripe: that it refuses the key.
#     --flow live-canary, the one real-money donation before launch, reads
#     only the platform's rows (one $10 donation settled once, its webhook
#     replay a duplicate, its receipt sent), so Stripe is never called with
#     the live key.
#
# What it refuses:
#   - any target but production, the only environment with the live adapter;
#   - a key in Parameter Store that is not a test key (rk_test_ or sk_test_):
#     it never calls Stripe with a live key;
#   - a flow it does not know, or a time that is not a UTC timestamp.
# It changes nothing on the host or at Stripe.
#
# Usage:
#   bash scripts/verify-payment-flows.sh --target production \
#     --profile footbag-operator --flow <flow> --since <YYYY-MM-DDTHH:MM:SSZ>
#
# Flags:
#   --target production   Required, no default.
#   --flow <flow>         one-time, recurring-signup, renewal, dunning,
#                         cancellation, refunds, dispute, registration,
#                         registration-withdrawn, registration-expired,
#                         checkout-expired, settled, live-canary, key-reload,
#                         kill-switch, key-revoked.
#   --since <UTC time>    The flow's acts happened after this time.
#   --profile <p>         AWS profile for the key read; else the shared default.
#
# Exit: 0 every claim holds; 1 a claim failed, or any error; 2 usage error.
#
# Test seams (CI only), each announced on stderr:
#   FOOTBAG_PAYMENT_FLOWS_DIAG_BIN  replaces scripts/host-diagnostics.sh
#   FOOTBAG_PAYMENT_FLOWS_AWS_BIN   replaces the aws CLI for the key read
#   FOOTBAG_PAYMENT_FLOWS_CURL_BIN  replaces curl for the Stripe reads
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

TARGET="" FLOW="" SINCE="" AWS_PROFILE_ARG=""
usage() { echo "usage: verify-payment-flows.sh --target production --flow <flow> --since <YYYY-MM-DDTHH:MM:SSZ> [--profile <p>]" >&2; exit 2; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || usage ;;
    --flow) FLOW="${2:-}"; shift 2 || usage ;;
    --since) SINCE="${2:-}"; shift 2 || usage ;;
    --profile) AWS_PROFILE_ARG="${2:-}"; shift 2 || usage ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage ;;
  esac
done
[[ "$TARGET" == production ]] || { echo "ERROR: --target production is required: only production runs the live payment adapter." >&2; exit 2; }
case "$FLOW" in
  one-time|recurring-signup|renewal|dunning|cancellation|refunds|dispute|registration|registration-withdrawn|registration-expired|checkout-expired|settled|live-canary|key-reload|kill-switch|key-revoked) ;;
  *) echo "ERROR: --flow '${FLOW}' is not a flow this reads." >&2; usage ;;
esac
[[ "$SINCE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { echo "ERROR: --since takes a UTC time, YYYY-MM-DDTHH:MM:SSZ (got '${SINCE}')." >&2; usage; }

DIAG_BIN="${FOOTBAG_PAYMENT_FLOWS_DIAG_BIN:-${SCRIPT_DIR}/host-diagnostics.sh}"
AWS_BIN="${FOOTBAG_PAYMENT_FLOWS_AWS_BIN:-aws}"
CURL_BIN="${FOOTBAG_PAYMENT_FLOWS_CURL_BIN:-curl}"
for seam in FOOTBAG_PAYMENT_FLOWS_DIAG_BIN FOOTBAG_PAYMENT_FLOWS_AWS_BIN FOOTBAG_PAYMENT_FLOWS_CURL_BIN; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
command -v jq >/dev/null || cr_die "jq is required"

umask 077
WORK="$(mktemp -d)"
cr_cleanup rm -rf "$WORK"
cr_cleanup find "$WORK" -type f -exec shred -u {} +

FAILED=0
# claim <ok 0|1> <text>: one line per claim, Stripe's half beside the host's.
claim() {
  if [[ "$1" == 1 ]]; then echo "CHECK PASS $2"; else echo "CHECK FAIL $2"; FAILED=$((FAILED + 1)); cr_error "not proved: $2"; fi
}

# ── The platform's half ──────────────────────────────────────────────────────
declare -A IDS=()
CANCEL_SUBS=()
if [[ "$FLOW" != key-revoked ]]; then
  echo "== The platform's rows: ${FLOW} since ${SINCE} =="
  rc=0
  # The host diagnostics read the operator credential file themselves; their
  # stdin is closed so nothing here can answer for them.
  bash "$DIAG_BIN" --target "$TARGET" payment-flows "$FLOW" --since "$SINCE" </dev/null > "$WORK/host.out" || rc=$?
  grep -E '^(CHECK|PAYMENT FLOW) ' "$WORK/host.out" || [[ $? == 1 ]]
  [[ "$rc" == 0 || "$rc" == 3 ]] || cr_die "the host read of the ${FLOW} flow did not finish (exit ${rc}); its output is above"
  # A failed claim fails the flow whatever the exit said, so a read that lost
  # its exit status on the way back cannot pass over one.
  while IFS= read -r line; do
    FAILED=$((FAILED + 1))
    cr_error "not proved: ${line#CHECK FAIL }"
  done < <(grep '^CHECK FAIL ' "$WORK/host.out" || [[ $? == 1 ]])
  (( rc == 0 || FAILED > 0 )) || cr_die "the host read of the ${FLOW} flow reported it not proved, naming no claim"
  grep -q '^CHECK PASS \|^CHECK FAIL ' "$WORK/host.out" || cr_die "the host read printed no claim, so it proved nothing"
  while read -r _ kind value; do
    [[ "$kind" =~ ^[A-Z0-9_]+$ && "$value" =~ ^[A-Za-z0-9_+/=]+$ ]] || cr_die "the host read named an object Stripe cannot be asked for: ${kind} ${value}"
    if [[ "$kind" == CANCEL_AT_PERIOD_END ]]; then CANCEL_SUBS+=("$value"); else IDS["$kind"]="$value"; fi
  done < <(grep '^ID ' "$WORK/host.out" || [[ $? == 1 ]])
fi

# ── Stripe's half ────────────────────────────────────────────────────────────
needs_stripe() {
  case "$FLOW" in one-time|recurring-signup|renewal|cancellation|refunds|key-reload|key-revoked) return 0 ;; *) return 1 ;; esac
}
if needs_stripe; then
  echo "== Stripe: the objects the flow made =="
  if [[ -n "$AWS_PROFILE_ARG" ]]; then export AWS_PROFILE="$AWS_PROFILE_ARG"; fi
  if [[ -z "${FOOTBAG_PAYMENT_FLOWS_AWS_BIN:-}" ]]; then
    aws_profile_ensure || cr_die "no AWS identity to read the Stripe key with (the reason is printed above)"
  fi
  PARAM="/footbag/${TARGET}/secrets/stripe_secret_key"
  # The key goes from the read straight into a mode-0600 curl config and is
  # never held in argv; the read's error, if any, carries no value.
  if ! key="$("$AWS_BIN" ssm get-parameter --name "$PARAM" --with-decryption --query 'Parameter.Value' --output text 2>"$WORK/ssm.err")"; then
    cr_die "could not read ${PARAM}: $(tail -n 1 "$WORK/ssm.err")"
  fi
  case "$key" in
    rk_test_*|sk_test_*) ;;
    *) unset key; cr_die "${PARAM} does not hold a test key, so Stripe is not called: these reads are for the test-mode stretch only" ;;
  esac
  printf 'user = "%s:"\n' "$key" > "$WORK/curlrc"
  unset key

  # stripe_get <path> <output file>: one GET, setting STATUS to the HTTP
  # status. A transport failure stops the run with the request and curl's own
  # error line (which names the host and the cause, never the key). It runs in
  # this shell, never inside a substitution, where the stop would end only the
  # subshell and its reason would never reach the closing report. A refusal is
  # the caller's to judge.
  stripe_get() {
    local rc=0
    STATUS="$("$CURL_BIN" -sS -G --config "$WORK/curlrc" -o "$2" -w '%{http_code}' "https://api.stripe.com$1" </dev/null 2>"$WORK/curl.err")" || rc=$?
    (( rc == 0 )) || cr_die "the request to $1 failed before Stripe answered (curl exit ${rc}): $(tail -n 1 "$WORK/curl.err")"
  }
  # read_ok <path> <file> <what>: a GET that must succeed.
  read_ok() {
    local status
    stripe_get "$1" "$2"
    status="$STATUS"
    [[ "$status" == 200 ]] || { claim 0 "$3 (Stripe answered ${status}: $(jq -r '.error.message // empty' "$2" 2>/dev/null))"; return 1; }
  }
  # jq_true <file> <filter>: whether the filter reads true on the object.
  jq_true() { [[ "$(jq -r "$2" "$1" 2>/dev/null)" == true ]]; }
  have() { [[ -n "${IDS[$1]:-}" ]] || { claim 0 "the host named no ${1} for Stripe to show"; return 1; }; }
  # The host sends only the note's SHA-256, never the donor's words; the
  # comment Stripe holds is hashed here, byte for byte, and the two compared.
  note_check() {
    local comment_sha
    have SUBSCRIPTION && have NOTE_SHA256 || return 0
    read_ok "/v1/subscriptions/${IDS[SUBSCRIPTION]}" "$WORK/sub.json" "Stripe shows the subscription" || return 0
    comment_sha="$(jq -j '.metadata.comment // empty' "$WORK/sub.json" | sha256sum)"
    [[ "${comment_sha%% *}" == "${IDS[NOTE_SHA256]}" ]] && claim 1 "the note is the comment on the Stripe subscription" \
      || claim 0 "the note is the comment on the Stripe subscription"
  }

  case "$FLOW" in
    one-time)
      if have MEMBERSHIP_SESSION && read_ok "/v1/checkout/sessions/${IDS[MEMBERSHIP_SESSION]}" "$WORK/s.json" "Stripe shows the membership checkout"; then
        jq_true "$WORK/s.json" '.payment_method_types == ["card"]' && claim 1 "checkout offered cards only" || claim 0 "checkout offered cards only"
      fi
      if have DONATION_SESSION && read_ok "/v1/checkout/sessions/${IDS[DONATION_SESSION]}/line_items" "$WORK/li.json" "Stripe shows the donation line item"; then
        jq_true "$WORK/li.json" '(.data | length) == 1 and .data[0].description == "Donation"' \
          && claim 1 "the donation's one line item reads exactly Donation" || claim 0 "the donation's one line item reads exactly Donation"
      fi ;;
    recurring-signup) note_check ;;
    renewal)
      note_check
      if have RENEWAL_INVOICE && have RENEWAL_CURRENCY && read_ok "/v1/invoices/${IDS[RENEWAL_INVOICE]}" "$WORK/in.json" "Stripe shows the renewal invoice"; then
        # Stripe reports a currency code in lower case and the platform stores it
        # upper case, so the two are compared case-insensitively.
        [[ "$(jq -r '.currency | ascii_downcase' "$WORK/in.json")" == "${IDS[RENEWAL_CURRENCY],,}" ]] \
          && claim 1 "the renewal is booked in the invoice currency" || claim 0 "the renewal is booked in the invoice currency"
      fi
      if have RENEWAL_INTENT && read_ok "/v1/payment_intents/${IDS[RENEWAL_INTENT]}" "$WORK/pi.json" "Stripe shows the renewal's payment intent"; then
        jq_true "$WORK/pi.json" '.status == "succeeded"' \
          && claim 1 "the payment intent the renewal row records settled at Stripe" || claim 0 "the payment intent the renewal row records settled at Stripe"
      fi ;;
    cancellation)
      (( ${#CANCEL_SUBS[@]} > 0 )) || claim 0 "the host named no cancelled subscription for Stripe to show"
      for sub in "${CANCEL_SUBS[@]}"; do
        if read_ok "/v1/subscriptions/${sub}" "$WORK/c.json" "Stripe shows subscription ${sub}"; then
          jq_true "$WORK/c.json" '.cancel_at_period_end == true' \
            && claim 1 "Stripe holds the cancellation flag on ${sub}" || claim 0 "Stripe holds the cancellation flag on ${sub}"
        fi
      done ;;
    refunds)
      if have PARTIAL_CHARGE && read_ok "/v1/charges/${IDS[PARTIAL_CHARGE]}" "$WORK/p.json" "Stripe shows the partly refunded charge"; then
        jq_true "$WORK/p.json" '.amount_refunded > 0 and .amount_refunded < .amount and .refunded == false' \
          && claim 1 "Stripe shows part of the charge refunded" || claim 0 "Stripe shows part of the charge refunded"
      fi
      if have FULL_CHARGE && read_ok "/v1/charges/${IDS[FULL_CHARGE]}" "$WORK/f.json" "Stripe shows the fully refunded charge"; then
        jq_true "$WORK/f.json" '.refunded == true and .amount_refunded == .amount' \
          && claim 1 "Stripe shows the whole charge refunded" || claim 0 "Stripe shows the whole charge refunded"
      fi ;;
    key-reload)
      if have SESSION && read_ok "/v1/checkout/sessions/${IDS[SESSION]}" "$WORK/k.json" "the checkout made since the key was replaced reached Stripe"; then
        claim 1 "the checkout made since the key was replaced reached Stripe"
      fi ;;
    key-revoked)
      # Stripe answers 401 to a key that was rolled or revoked; any other
      # answer means the key production holds still works.
      stripe_get "/v1/charges?limit=1" "$WORK/r.json"
      status="$STATUS"
      [[ "$status" == 401 ]] && claim 1 "Stripe refuses the key Parameter Store holds (401)" \
        || claim 0 "Stripe refuses the key Parameter Store holds (it answered ${status})" ;;
  esac
fi

if (( FAILED > 0 )); then
  cr_unproved "the ${FLOW} flow: ${FAILED} claim(s) not proved"
  cr_finish
fi
cr_proved "the ${FLOW} flow since ${SINCE}: every claim read from the platform's rows and, where Stripe holds it, from Stripe"
cr_finish
