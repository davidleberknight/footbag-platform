#!/usr/bin/env bash
# activate-payments.sh
#
# First-time live-payments activation for a deployed host, end to end:
#
#   1. Store the Stripe secret API key in SSM Parameter Store
#      (/footbag/<target>/secrets/stripe_secret_key, SecureString under the
#      environment's KMS alias). The key is prompted silently and written via
#      a 0600 temp file so it never appears in shell history or process args.
#   2. Create the webhook endpoint. With --create-endpoint this happens through
#      the Stripe API using the key just read, and the signing secret goes
#      straight from the response into Parameter Store without ever being
#      displayed. Without the flag, the script pauses instead so the endpoint can
#      be built in the Dashboard, and prompts silently for its whsec_... secret.
#      Prefer the flag: the manual path makes an operator reveal a live secret on
#      one screen and retype it into another, so it exists in a clipboard and a
#      scrollback for no reason.
#   3. Store the signing secret in Parameter Store too
#      (/footbag/<target>/secrets/stripe_webhook_secret). Parameter Store is the
#      one canonical source for every secret in an environment, and the deploy
#      syncs this value into the host env file on every run; writing only the
#      host would leave the canonical parameter on its placeholder and the
#      running value with no declared source.
#   4. Rewrite /srv/footbag/env on the host: STRIPE_WEBHOOK_SECRET=<value>,
#      replace-or-append with duplicate assignments collapsed. A secret-masked
#      diff is shown for confirmation before the push, and no backup copy is
#      left on the host: the deploy rebuilds that file from the parameter
#      store, so undoing an activation means restoring the previous parameter
#      value and deploying. PAYMENT_ADAPTER is never
#      written here: the deploy derives it from the SSM payments arming flag
#      (armed -> live, dark -> stub), so activation provisions credentials and
#      arming is scripts/arming.sh, which owns the values-file change, the
#      apply and the deploy as one gated sequence.
#   5. Run the PAYMENTS-BOOT gate (validate-payments-boot.sh) against the
#      updated file, then print the arming and verification steps.
#
# Activation targets production only: the config loader refuses the live
# payment SDK below production, so staging never activates and never holds a
# Stripe key. The server key is a restricted key (rk_) scoped to the calls the
# service makes, as Stripe advises; a standard secret key (sk_) is still
# accepted. The key mode follows the production-live marker: a test-mode
# key (rk_test_ or sk_test_) is valid only while the marker reads pre-live (the
# pre-cutover test-mode exercise); the live key (rk_live_ or sk_live_) takes
# over from the live canary onward, and the runtime refuses a mismatched key
# at first use. The webhook secret must be a real whsec_ value; the stub adapter's
# whsec_stub prefix is rejected. A live key is refused while the
# CloudFront-to-origin hop is not https-only, read from the live distribution
# (lib/origin-tls.sh), because real money must not cross a plaintext hop.
#
# The host env file is read and written through the shared wire in
# lib/host-env-remote.sh: the sudo password is line one of the ssh stdin stream
# and the root-side body follows it on the same stream, so nothing secret
# reaches an argument list, no terminal is involved, and the host is left
# holding no staged copy of the file.
#
# Webhook signing-secret rotation (after first-time activation) is a two-step
# roll, so no delivery is dropped while both the old and new secrets are briefly
# valid:
#   --rotate-webhook-secret shifts the current STRIPE_WEBHOOK_SECRET to
#     STRIPE_WEBHOOK_SECRET_PREVIOUS and installs a new one, in the host env
#     file and in the two Parameter Store entries alike, so a deploy during the
#     roll window reinstalls the pair rather than reverting it. It touches no
#     Stripe API key. Plain activation refuses to overwrite an existing
#     differing secret and points here instead.
#   --complete-webhook-rotation clears STRIPE_WEBHOOK_SECRET_PREVIOUS once every
#     delivery signs with the new secret, returning its parameter to the
#     placeholder. It judges whether a window is open from the host env file
#     and the previous-secret parameter both, says what it found in each, and
#     refuses if the parameter cannot be read; a previous secret held only in
#     the parameter means the rotation never reached the host, and is refused
#     until a deploy finishes it.
#     Idempotent. A deploy also removes the host line whenever the parameter
#     reads the placeholder, so a completion whose host push failed converges.
#
# --deactivate is the reverse of activation, and exists so a test-mode exercise
# on pre-cutover production leaves nothing behind. Without it the exercise closes
# a door: the signing secret it installs survives disarming, because the deploy
# re-syncs it from Parameter Store on every run whatever the arming state, and a
# later plain activation then refuses to replace a secret already in service and
# sends the operator to the rotation, which in turn refuses because it requires
# the live payment adapter that disarming has just removed. Deactivation returns
# both Stripe parameters and the rotation twin to the placeholder and removes the
# signing-secret lines from the host env file, so the next activation is a first
# activation again. It requires the host to be dark already, and the payments
# arming switch in Parameter Store to read dark: removing the secret from a
# live-adapter host would fail signature verification immediately and refuse to
# boot on the next restart, and an armed switch makes the host live on the next
# deploy. It reads no secret and prompts for none.
#
# Usage (every mode that touches the host needs its sudo password; --dry-run
# opens no connection and needs none).
#
# Production is reached only as the shared footbag account, whose password is
# never filed: the run asks for it once at the terminal.
#
#   bash scripts/activate-payments.sh --target production --profile <prod-profile>
#   scripts/activate-payments.sh --target production --dry-run
#   bash scripts/activate-payments.sh --target production --profile <p> --rotate-webhook-secret
#   bash scripts/activate-payments.sh --target production --profile <p> --complete-webhook-rotation
#   bash scripts/activate-payments.sh --target production --profile <p> --deactivate
#
#   --create-endpoint creates the webhook endpoint through the Stripe API rather
#   than pausing for the Dashboard, deriving the URL from the environment's
#   cloudfront_domain terraform output and the version and event list from this
#   script's own constants, then diffing the registered events back against
#   REQUIRED_WEBHOOK_EVENTS. It refuses if any enabled endpoint already exists,
#   because Stripe delivers every event to every enabled destination. Activation
#   only; rotation rolls an existing endpoint's secret and still pauses. A
#   restricted server key carries no webhook permission, so with one the run
#   asks for the vault's standard secret key of the same mode for the endpoint
#   calls alone; that key is never stored.
#
#   --rotate-api-key replaces the Stripe API key already in service, and is the
#   only mode that does: activation refuses a parameter holding a different
#   real key, because the current value cannot be recovered from here and a
#   silent replacement is invisible and one-way. It refuses when no real key is
#   stored yet, which is activation's job; checks the new key's shape, and the
#   origin hop for a live key, exactly as activation does; and writes only after
#   a typed APPLY, reading the parameter back. It writes Parameter Store alone
#   and never reaches the host, so it reads no credential line on stdin.
#
#     scripts/activate-payments.sh --target production --profile <p> --rotate-api-key
#
# Synthetic mode (CI tests only; operators never use these):
#   --env-file <path> treats the local file as the host env, skips ssh and
#   aws entirely, and reads the secrets from STRIPE_SECRET_KEY_VALUE and
#   STRIPE_WEBHOOK_SECRET_VALUE instead of prompting. Rotation reads only
#   STRIPE_WEBHOOK_SECRET_VALUE (the new secret); completion reads neither, and
#   takes STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE, when set, as the value of
#   the previous-secret parameter (unset reads as the placeholder).
set -euo pipefail

# One closing report for the whole run, with the exit status following from it.
# The library owns the exit and signal traps, so the secret-bearing temp files
# below are registered with it rather than set on a trap here.
# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"
# shellcheck source=lib/vendor-secret.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/vendor-secret.sh"

TARGET=""
AWS_PROFILE_ARG=""
ENV_FILE_OVERRIDE=""
# The digest the host's copy carried when this run read it, which the install
# compares against before overwriting. Empty until a read has happened, so a
# path that reached the install without one is refused by name rather than
# dying on an unbound variable.
HOST_ENV_SHA_AT_READ=""
DRY_RUN=0
CREATE_ENDPOINT=0
MODE="activate"
HOST_ENV_PATH="/srv/footbag/env"

# Kept equal to the dispatcher's required-event constant and the pinned Stripe
# API version in the application source; a unit test asserts the three match, so
# editing one side without the others fails the suite. An endpoint subscribed to
# a narrower list silently drops the rest: money moves and nothing records it.
REQUIRED_WEBHOOK_EVENTS="payment_intent.succeeded payment_intent.payment_failed charge.refunded refund.failed refund.updated charge.dispute.created charge.dispute.updated charge.dispute.closed charge.dispute.funds_withdrawn charge.dispute.funds_reinstated payout.failed checkout.session.expired customer.subscription.created customer.subscription.updated customer.subscription.deleted invoice.paid invoice.payment_succeeded invoice.payment_failed invoice_payment.paid"
STRIPE_API_VERSION="2026-07-29.dahlia"

# Prints the Stripe Dashboard webhook-endpoint setup an operator must complete
# by hand: the endpoint path, the exact API version to pin, and every event the
# dispatcher handles. Reused by the dry-run summary and the activation pause so
# the operator sees one authoritative list.
print_endpoint_requirements() {
  echo "  - endpoint URL: the distribution's own cloudfront.net address + /payments/webhook"
  echo "  - endpoint API version: exactly $STRIPE_API_VERSION"
  echo "  - subscribed events:"
  local evt
  for evt in $REQUIRED_WEBHOOK_EVENTS; do
    echo "      $evt"
  done
}

# endpoint_setup_key_check <setup-key> <server-key>
# A restricted server key carries only the permissions the running service
# uses, and creating a webhook endpoint is not one of them, so a restricted key
# is paired with the vault's standard secret key for this one step. Refuses a
# setup key that is not a standard secret key, or that is live where the server
# key is test or the other way round: an endpoint made in the other mode's
# account never receives this environment's events.
endpoint_setup_key_check() {
  local setup="$1" server="$2" setup_mode server_mode
  if [[ "$setup" != sk_live_* && "$setup" != sk_test_* ]]; then
    echo "ERROR: the endpoint setup key must be a standard secret key (sk_live_ or sk_test_)." >&2
    return 1
  fi
  setup_mode=test; [[ "$setup" == sk_live_* ]] && setup_mode=live
  server_mode=test; [[ "$server" == ?k_live_* ]] && server_mode=live
  if [[ "$setup_mode" != "$server_mode" ]]; then
    echo "ERROR: the endpoint setup key and the server key must both be live or both be test." >&2
    return 1
  fi
}

# Creates the webhook endpoint through the Stripe API and leaves its signing
# secret in WEBHOOK_SECRET. Reads ENDPOINT_KEY, which the caller has set from the
# server key or, for a restricted server key, from the setup key prompt, and
# never writes it to a file or an argument list: curl takes it from a mode-0600
# config file that is shredded on every exit path.
#
# Everything it sends is derived rather than restated. The URL is the target's
# own distribution name from its terraform output: the webhook is registered
# against that name and stays there, as scripts/create-stripe-endpoint.sh
# records, because the name serves this environment's webhook before the
# custom domain and after it. The version and the event list come from this
# script's constants, so the endpoint and the dispatcher cannot drift apart.
create_endpoint_via_api() {
  command -v jq   >/dev/null || { echo "ERROR: --create-endpoint needs jq." >&2; return 1; }
  command -v curl >/dev/null || { echo "ERROR: --create-endpoint needs curl." >&2; return 1; }

  local repo_root; repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  local domain="" tf_err=""
  # The identity was settled and proved before the first prompt, so a dead
  # credential cannot arrive here disguised as an empty output. The output is
  # read from stdout alone; terraform's own reason is fetched only on a failure,
  # so the refusal carries it.
  if ! domain="$(terraform -chdir="$repo_root/terraform/$TARGET" output -raw cloudfront_domain 2>/dev/null)"; then
    if tf_err="$(terraform -chdir="$repo_root/terraform/$TARGET" output -raw cloudfront_domain 2>&1 >/dev/null)"; then
      tf_err=""
    fi
    domain=""
  fi
  if [[ -z "$domain" ]]; then
    cr_error "could not read cloudfront_domain from the $TARGET terraform output${tf_err:+: $(tail -n 1 <<<"$tf_err")}"
    echo "       Create the endpoint in the Dashboard and re-run without --create-endpoint." >&2
    return 1
  fi
  local url="https://${domain}/payments/webhook"

  local work; work="$(mktemp -d)"
  # Known to the run's cleanup as well, because the curl config written here
  # holds the Stripe key and an interrupt would otherwise leave it in /tmp.
  ENDPOINT_WORK="$work"
  # Shredded here rather than by the caller's trap: the curl config holds the key.
  local cleanup_work='find "$work" -type f -exec shred -u {} + 2>/dev/null || true; rm -rf "$work"'
  printf 'user = "%s:"\n' "$ENDPOINT_KEY" > "$work/curlrc"

  # Stripe delivers every event to every enabled destination, so a second one
  # silently takes a copy of all live traffic. Listing first costs one call.
  if ! curl -sS --max-time 60 --config "$work/curlrc" https://api.stripe.com/v1/webhook_endpoints -o "$work/existing.json"; then
    echo "ERROR: could not reach Stripe to list the endpoints (curl's reason is above). Nothing was created; run it again." >&2
    eval "$cleanup_work"; return 1
  fi
  if [[ -n "$(jq -r '.error.message // empty' "$work/existing.json")" ]]; then
    echo "ERROR from Stripe listing endpoints: $(jq -r '.error.message' "$work/existing.json")" >&2
    eval "$cleanup_work"; return 1
  fi
  local enabled; enabled="$(jq -r '[.data[] | select(.status=="enabled")] | length' "$work/existing.json")"
  if [[ "$enabled" != "0" ]]; then
    echo "REFUSING: $enabled enabled endpoint(s) already exist in this Stripe account:" >&2
    jq -r '.data[] | select(.status=="enabled") | "  \(.id)  \(.url)"' "$work/existing.json" >&2
    echo "Disable or delete them first; every enabled endpoint receives every event." >&2
    eval "$cleanup_work"; return 1
  fi

  local curl_args=() evt
  for evt in $REQUIRED_WEBHOOK_EVENTS; do curl_args+=(-d "enabled_events[]=$evt"); done

  if ! curl -sS --max-time 60 --config "$work/curlrc" https://api.stripe.com/v1/webhook_endpoints \
      -d url="$url" -d api_version="$STRIPE_API_VERSION" "${curl_args[@]}" \
      -o "$work/created.json"; then
    echo "ERROR: no answer from Stripe to the request to create the endpoint (curl's reason is above)," >&2
    echo "       so it may or may not exist. Look for $url in the Dashboard," >&2
    echo "       delete it if it is there, then run this again." >&2
    eval "$cleanup_work"; return 1
  fi

  if [[ -n "$(jq -r '.error.message // empty' "$work/created.json")" ]]; then
    echo "ERROR from Stripe creating the endpoint: $(jq -r '.error.message' "$work/created.json")" >&2
    echo "" >&2
    echo "If the pinned API version was rejected as unavailable, do NOT edit the adapter" >&2
    echo "constant to match: it is asserted equal to the version the installed Stripe" >&2
    echo "library pins, so they move together or the suite fails." >&2
    eval "$cleanup_work"; return 1
  fi

  # Proves the registered set equals the dispatcher's rather than merely counting
  # to the same number: a near-miss (dispute updated, invoice paid, payment-intent
  # canceled) is one row away from something on the list and cannot pass here.
  jq -r '.enabled_events[]' "$work/created.json" | sort > "$work/got"
  printf '%s\n' $REQUIRED_WEBHOOK_EVENTS | sort > "$work/want"
  if ! diff "$work/want" "$work/got"; then
    echo "ERROR: the created endpoint does not subscribe to the dispatcher's event set." >&2
    echo "       It exists; delete it in the Dashboard and investigate before activating." >&2
    eval "$cleanup_work"; return 1
  fi

  jq -r '"  created \(.id)  status=\(.status)  version=\(.api_version)  events=\(.enabled_events|length) (exact match)"' "$work/created.json"
  WEBHOOK_SECRET="$(jq -r '.secret' "$work/created.json")"
  eval "$cleanup_work"

  if [[ "$WEBHOOK_SECRET" != whsec_* ]]; then
    echo "ERROR: Stripe returned no signing secret for the new endpoint." >&2
    return 1
  fi
  echo "  signing secret captured; it is not displayed and goes straight to Parameter Store."
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --env-file)
      ENV_FILE_OVERRIDE="${2:-}"
      shift 2 || { echo "ERROR: --env-file requires an argument" >&2; exit 2; }
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --rotate-api-key)
      MODE="rotate-key"
      shift
      ;;
    --create-endpoint)
      CREATE_ENDPOINT=1
      shift
      ;;
    --deactivate)
      MODE="deactivate"
      shift
      ;;
    --rotate-webhook-secret)
      MODE="rotate"
      shift
      ;;
    --complete-webhook-rotation)
      MODE="complete"
      shift
      ;;
    --help|-h)
      # Bounded by the first `set -eu` rather than a line number, so editing
      # the header cannot silently truncate the help text. It did: the usage
      # block, the only place the credential-file invocation appears, sat past
      # the old bound and was never printed.
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

case "$TARGET" in
  staging|production) ;;
  *)
    echo "ERROR: --target must be 'staging' or 'production' (got '$TARGET')" >&2
    exit 2
    ;;
esac

# Staging never reaches Stripe: the config loader refuses the live payment SDK
# below production, so there is nothing to activate there. The stub adapter and
# its deploy-seeded signing secret are staging's permanent shape. Rotation
# modes are not refused by target: their own precondition (an env file already
# on the live adapter) refuses a stub host naturally.
if [[ ( "$MODE" == "activate" || "$MODE" == "rotate-key" ) && "$TARGET" == "staging" && -z "$ENV_FILE_OVERRIDE" ]]; then
  echo "ERROR: staging never activates live payments; the live payment SDK boots only on" >&2
  echo "       production, and every real-Stripe exercise (test mode included) runs on" >&2
  echo "       pre-cutover production. There is no staging Stripe key to provision." >&2
  exit 1
fi

SSH_ALIAS="footbag-$TARGET"

# The credential file a printed next command needs is the one this run's
# require_operator_stdin already selected by the account rule; a placeholder
# only where no selection was made. Staging only: production names no file,
# since its password is asked for at the terminal, so its printed commands
# carry no redirect.
payments_cred_file() {
  echo "${OPERATOR_CREDENTIAL_DISPLAY:-~/AWS/<your credential file>}"
}

SSM_PARAM="/footbag/$TARGET/secrets/stripe_secret_key"
SSM_WEBHOOK_PARAM="/footbag/$TARGET/secrets/stripe_webhook_secret"
SSM_WEBHOOK_PREV_PARAM="/footbag/$TARGET/secrets/stripe_webhook_secret_previous"
KMS_ALIAS="alias/footbag-$TARGET"
# The value Terraform seeds into a secret parameter it does not own. The deploy
# treats it as "no value yet", and clearing a rotation window means putting it
# back rather than deleting a parameter Terraform declares.
SSM_PLACEHOLDER="TODO-set-via-cli-after-apply"

# Writes one secret to Parameter Store. The value travels through a 0600 temp
# file passed as file://, never as an argument, so it cannot be read out of the
# process table by any account on this host; the file is shredded on every exit
# path including a failed put.
put_ssm_secret() {
  local param_name="$1" param_value="$2"
  umask 077
  # KEY_TMP is deliberately global. A cleanup cannot see a function-local, and
  # the window that matters is between creating this file and shredding it: an
  # interrupt there leaves the plaintext secret in /tmp unless the cleanup names
  # this very variable and it has been assigned. The cleanup that covers it,
  # payments_cleanup, is registered immediately below this definition.
  KEY_TMP="$(mktemp "${TMPDIR:-/tmp}/footbag-ssm-val.XXXXXX")"
  printf '%s' "$param_value" > "$KEY_TMP"
  if ! aws ssm put-parameter \
    --name "$param_name" \
    --value "file://$KEY_TMP" \
    --type SecureString \
    --key-id "$KMS_ALIAS" \
    --overwrite \
    --profile "$AWS_PROFILE_ARG" >/dev/null; then
    shred_key_tmp
    cr_error "failed to write $param_name to Parameter Store."
    return 1
  fi
  shred_key_tmp
  # The outcome, not the invocation: the parameter must now hold this value,
  # the placeholder included when the write is a reset.
  if ! ssm_secret_reads_back "$param_name" "$param_value" --profile "$AWS_PROFILE_ARG"; then
    cr_error "${VENDOR_SECRET_ERROR}."
    return 1
  fi
  echo "  stored $param_name, read back and confirmed"
}

# A plaintext secret left in /tmp is listed in the closing report rather than
# silenced, so the operator knows there is a file to destroy by hand.
shred_key_tmp() {
  if [[ -n "$KEY_TMP" && -e "$KEY_TMP" ]]; then
    shred -u "$KEY_TMP" || cr_warn "could not shred $KEY_TMP, which holds a secret; destroy it by hand"
  fi
  KEY_TMP=""
}

# Every local copy this run makes of a secret, destroyed at exit, interrupt
# included. Only local copies need destroying: the wire leaves nothing on the
# host. The new env copy is always this script's own, so it always goes; the old
# copy is this script's only when it fetched one, because under --env-file it is
# the caller's own file and shredding that would destroy their input. Registered
# before any of them exists, so no exit path can outrun it.
KEY_TMP=""
NEW_LOCAL=""
OLD_LOCAL=""
OLD_LOCAL_OWNED=0
ENDPOINT_WORK=""
payments_cleanup() {
  shred_key_tmp
  if [[ -n "$NEW_LOCAL" && -e "$NEW_LOCAL" ]]; then
    shred -u "$NEW_LOCAL"
  fi
  if [[ "$OLD_LOCAL_OWNED" == "1" && -n "$OLD_LOCAL" && -e "$OLD_LOCAL" ]]; then
    shred -u "$OLD_LOCAL"
  fi
  if [[ -n "$ENDPOINT_WORK" && -d "$ENDPOINT_WORK" ]]; then
    find "$ENDPOINT_WORK" -type f -exec shred -u {} +
    rm -rf -- "$ENDPOINT_WORK"
  fi
}
cr_cleanup payments_cleanup
# The shared vendor-secret writer the key rotation uses destroys its own temp
# file when it returns; an interrupt does not return, so the sweep covers it.
cr_cleanup secret_file_sweep

# Reads a Parameter Store value without decrypting it into a variable any longer
# than the comparison needs. Returns empty when the parameter is absent or
# unreadable; callers that must distinguish those cases check the exit status,
# and ssm_read_error gives the reason.
read_ssm_secret() {
  aws ssm get-parameter \
    --name "$1" \
    --with-decryption \
    --query 'Parameter.Value' \
    --output text \
    --profile "$AWS_PROFILE_ARG" 2>/dev/null
}

# ssm_read_error <name> -- the client's reason a read of <name> failed, from the
# same read made again with its answer discarded, so no value is printed.
ssm_read_error() {
  local err
  if err="$(aws ssm get-parameter \
      --name "$1" \
      --with-decryption \
      --query 'Parameter.Value' \
      --output text \
      --profile "$AWS_PROFILE_ARG" 2>&1 >/dev/null)"; then
    err="the read failed, then succeeded when repeated"
  fi
  printf '%s' "$err"
}

# read_current_stripe_key -- sets CURRENT_KEY to what $SSM_PARAM holds, empty
# when the parameter does not exist. Any other failure stops the run: the value
# decides whether activation would silently replace a key already in service,
# and a denied or unreachable read taken as "absent" lets the overwrite through.
CURRENT_KEY=""
read_current_stripe_key() {
  local err
  if CURRENT_KEY="$(read_ssm_secret "$SSM_PARAM")"; then
    return 0
  fi
  CURRENT_KEY=""
  err="$(ssm_read_error "$SSM_PARAM")"
  if [[ "$err" == *"(ParameterNotFound)"* ]]; then
    return 0
  fi
  cr_die "could not read $SSM_PARAM, so whether it already holds a different Stripe API key is unknown. Nothing has been written: $(tail -n 1 <<<"$err")"
}

if (( DRY_RUN )); then
  case "$MODE" in
    activate)
      echo "== dry run: activate live payments on $TARGET (ssh alias: $SSH_ALIAS) =="
      echo ""
      echo "Would run, in order:"
      echo "  1. Take the host sudo password and confirm $SSH_ALIAS is $TARGET, then"
      echo "     prompt (silent) for the Stripe secret API key and check its shape"
      echo "     (rk_test_ or sk_test_ while the production-live marker reads pre-live; rk_live_ or sk_live_ from the canary on)"
      if [[ "$TARGET" == "production" ]]; then
        echo "     Production: state whether the key moves live or test money, and require the typed APPLY"
      fi
      echo "  2. Read $HOST_ENV_PATH down from $SSH_ALIAS over the shared wire, and refuse"
      echo "     unless SECRETS_ADAPTER=live is set there"
      echo "  3. Refuse if $SSM_PARAM already holds a different Stripe key"
      echo "     (replacing one is --rotate-api-key)"
      if [[ "$CREATE_ENDPOINT" == "1" ]]; then
        echo "  4. Refuse if a signing secret is already in service, then create the webhook"
        echo "     endpoint through the Stripe API with that key, refusing if one is already"
        echo "     enabled, and diff its events against the dispatcher's list."
        echo "     The signing secret is taken from the response and never displayed."
      else
        echo "  4. Pause: create the webhook endpoint in the Stripe Dashboard"
        echo "     (the distribution's cloudfront.net address + /payments/webhook), then prompt"
        echo "     (silent) for its whsec_ secret"
        echo "     (--create-endpoint does this step through the API instead, with no copy-paste)"
      fi
      echo "  5. Check every refusal BEFORE anything is written: whsec_ shape, and no signing"
      echo "     secret already in service"
      echo "  6. aws ssm put-parameter --name $SSM_PARAM --type SecureString \\"
      echo "       --key-id $KMS_ALIAS --overwrite --profile <profile> --value file://<0600 temp>"
      echo "  7. aws ssm put-parameter --name $SSM_WEBHOOK_PARAM --type SecureString \\"
      echo "       --key-id $KMS_ALIAS --overwrite --profile <profile> --value file://<0600 temp>"
      echo "  8. Rewrite STRIPE_WEBHOOK_SECRET=... (the deploy"
      echo "     derives PAYMENT_ADAPTER from the arming flag, so it is not written here)"
      echo "  9. Show a secret-masked diff, confirm, push back (no .bak left on host)"
      echo " 10. Run the PAYMENTS-BOOT gate against the updated file"
      echo " 11. Print the deploy (./deploy_to_aws.sh) and checkout+refund verification steps"
      echo ""
      echo "The webhook endpoint (step 4) must be created in the Stripe Dashboard with:"
      print_endpoint_requirements
      ;;
    rotate)
      echo "== dry run: rotate the webhook signing secret on $TARGET (ssh alias: $SSH_ALIAS) =="
      echo ""
      echo "Would run, in order:"
      echo "  1. Take the host sudo password and confirm $SSH_ALIAS is $TARGET"
      echo "  2. Stage $HOST_ENV_PATH down from $SSH_ALIAS, and refuse unless"
      echo "     SECRETS_ADAPTER=live is set there"
      echo "  3. Pause to roll the signing secret in the Stripe Dashboard, then prompt"
      echo "     (silent) for the NEW whsec_ signing secret (no API key is read)"
      echo "  4. Refuse unless STRIPE_WEBHOOK_SECRET is already set, PAYMENT_ADAPTER=live,"
      echo "     no rotation window is already open, and the new secret differs"
      echo "  5. Write the new secret to $SSM_WEBHOOK_PARAM and the outgoing one to"
      echo "     $SSM_WEBHOOK_PREV_PARAM, so a deploy mid-roll reinstalls the pair"
      echo "  6. Shift the current secret to STRIPE_WEBHOOK_SECRET_PREVIOUS and install"
      echo "     the new STRIPE_WEBHOOK_SECRET (secrets masked in the diff)"
      echo "  7. Confirm, push back, run the PAYMENTS-BOOT gate, print the completion step"
      ;;
    rotate-key)
      echo "== dry run: rotate the Stripe API key on $TARGET =="
      echo ""
      echo "Would run, in order:"
      echo "  1. Read $SSM_PARAM and refuse unless it holds a real key"
      echo "     (storing the first one is activation's job)"
      echo "  2. Prompt (silent) for the new Stripe API key and check its shape; a live"
      echo "     key also needs the CloudFront-to-origin hop to be https-only"
      echo "  3. Show the old and new key prefixes and require the typed APPLY"
      echo "  4. aws ssm put-parameter --name $SSM_PARAM --type SecureString \\"
      echo "       --key-id $KMS_ALIAS --overwrite --profile <profile> --value file://<0600 temp>"
      echo "     then read it back"
      echo "  5. Print how the new key reaches the running service"
      echo ""
      echo "The host env file and the webhook signing secrets are not touched."
      ;;
    complete)
      echo "== dry run: complete a webhook-secret rotation on $TARGET (ssh alias: $SSH_ALIAS) =="
      echo ""
      echo "Would stage $HOST_ENV_PATH from $SSH_ALIAS, refuse unless"
      echo "SECRETS_ADAPTER=live is set there, read"
      echo "$SSM_WEBHOOK_PREV_PARAM (refusing if it cannot be read), and judge"
      echo "the window from both. Then return the parameter to its placeholder and"
      echo "remove the STRIPE_WEBHOOK_SECRET_PREVIOUS line, push back and run the"
      echo "PAYMENTS-BOOT gate (idempotent: a no-op when neither holds a previous"
      echo "secret; refused when only the parameter does, until a deploy finishes"
      echo "the rotation)."
      ;;
    deactivate)
      echo "== dry run: remove payment credentials from $TARGET (ssh alias: $SSH_ALIAS) =="
      echo ""
      echo "Would run, in order:"
      echo "  1. Require the typed APPLY confirmation"
      echo "  2. Stage $HOST_ENV_PATH down from $SSH_ALIAS; refuse unless"
      echo "     SECRETS_ADAPTER=live is set there, and REFUSE if"
      echo "     PAYMENT_ADAPTER=live: disarm payments first, or the host fails every"
      echo "     delivery at once and refuses to boot on its next restart. REFUSE too"
      echo "     if /footbag/$TARGET/app/payments_armed reads anything but dark"
      echo "  3. Return all three parameters to the placeholder:"
      echo "       $SSM_PARAM"
      echo "       $SSM_WEBHOOK_PARAM"
      echo "       $SSM_WEBHOOK_PREV_PARAM"
      echo "  4. Remove the STRIPE_WEBHOOK_SECRET and STRIPE_WEBHOOK_SECRET_PREVIOUS"
      echo "     lines from the host env file (the stub twin is left alone; a dark"
      echo "     host verifies against it)"
      echo "  5. Show a secret-masked diff, confirm, push back, run the PAYMENTS-BOOT gate"
      echo ""
      echo "Point of the mode: a test-mode exercise leaves nothing behind, so the next"
      echo "activation is a first activation rather than a rotation."
      ;;
  esac
  cr_unproved "anything: a dry run reads, writes and checks nothing"
  cr_finish
fi

# -----------------------------------------------------------------------------
# Collect and validate the secrets each mode needs.
# activate needs the Stripe API key and a webhook secret; rotate needs only the
# new webhook secret; complete needs neither (it clears one env line).
# -----------------------------------------------------------------------------
STRIPE_KEY=""
ENDPOINT_KEY=""
WEBHOOK_SECRET=""
if [[ -n "$ENV_FILE_OVERRIDE" ]]; then
  if [[ ! -f "$ENV_FILE_OVERRIDE" ]]; then
    echo "ERROR: --env-file path '$ENV_FILE_OVERRIDE' does not exist" >&2
    exit 2
  fi
  case "$MODE" in
    activate)
      STRIPE_KEY="${STRIPE_SECRET_KEY_VALUE:-}"
      WEBHOOK_SECRET="${STRIPE_WEBHOOK_SECRET_VALUE:-}"
      if [[ -z "$STRIPE_KEY" || -z "$WEBHOOK_SECRET" ]]; then
        echo "ERROR: --env-file activation requires STRIPE_SECRET_KEY_VALUE and STRIPE_WEBHOOK_SECRET_VALUE in the environment." >&2
        exit 2
      fi
      ;;
    rotate)
      WEBHOOK_SECRET="${STRIPE_WEBHOOK_SECRET_VALUE:-}"
      if [[ -z "$WEBHOOK_SECRET" ]]; then
        echo "ERROR: --env-file rotation requires STRIPE_WEBHOOK_SECRET_VALUE (the new signing secret) in the environment." >&2
        exit 2
      fi
      ;;
    complete)
      : # completing a rotation only clears an env line; no secret is read
      ;;
    deactivate)
      : # deactivation only removes env lines and resets parameters
      ;;
    rotate-key)
      echo "ERROR: --rotate-api-key writes Parameter Store alone, which the synthetic" >&2
      echo "       --env-file mode never reaches, so it has nothing to do there." >&2
      exit 2
      ;;
  esac
else
  # Every real-host mode now writes Parameter Store, so every one needs a
  # profile: rotation and completion move the signing-secret parameters just as
  # activation does, and a roll that updated only the host would be undone by
  # the next deploy's sync.
  if [[ -z "$AWS_PROFILE_ARG" ]]; then
    echo "ERROR: --profile is required (the AWS profile that may write the" >&2
    echo "       /footbag/$TARGET/secrets/stripe_* parameters)" >&2
    exit 2
  fi
  # The parameter writes run as this profile. It is settled and its ARN proved
  # here, before the first prompt, so a dead or wrong credential is named now
  # rather than after the operator has worked through the Stripe Dashboard.
  export AWS_PROFILE="$AWS_PROFILE_ARG"
  # shellcheck source=lib/aws-profile.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/aws-profile.sh"
  aws_profile_ensure || exit 1

  # Take the credential line before the first prompt, not at the first ssh.
  # Checked later, this refuses only after the operator has typed the Stripe
  # secret key, worked through the Stripe Dashboard, and typed the signing
  # secret -- and then throws all of it away. Nothing is written either way, so
  # the cost is the operator's time and a second trip to the Dashboard.
  # Key rotation writes Parameter Store alone and never reaches the host, so it
  # takes no credential line and asks the host nothing.
  if [[ "$MODE" != "rotate-key" ]]; then
    require_operator_stdin "scripts/activate-payments.sh --target $TARGET --profile <profile>" \
      "$SSH_ALIAS" "$TARGET" || exit 1
    # The host confirms it is the target before the first prompt, for the same
    # reason: the parameter paths follow the label and the env file follows the
    # host, so a host that is not the target would split one activation across
    # two environments, and that is discovered only after the operator's work is
    # done.
    require_ssh_alias "$SSH_ALIAS" || exit 1
    require_host_is "$SSH_ALIAS" "$TARGET" "$HOST_ENV_PATH" || exit 1
  fi
  # Every prompt on this path reads from the terminal, never stdin. Stdin is the
  # credential pipe, so a prompt reading from it would silently take the next
  # line of the operator's credential file as the typed answer: a Stripe key
  # that is really a password, accepted without anyone seeing it happen.
  # Opening the device is the test: with no controlling terminal /dev/tty still
  # exists and is world-readable, so a readability check passes and lets the run
  # through to a prompt nothing can answer.
  if ! (exec 3< /dev/tty) 2>/dev/null; then
    echo "ERROR: no terminal available; this mode has to prompt for secrets." >&2
    exit 1
  fi
  if [[ "$MODE" == "rotate-key" ]]; then
    # Rotation replaces a key in service, so it starts from one, and asks for no
    # key when there is none: storing the first is activation's job, and the
    # named rotation path must not become a second way to store one. A read
    # that fails for any reason but absence stops the run here.
    read_current_stripe_key
    if [[ -z "$CURRENT_KEY" || "$CURRENT_KEY" == TODO-* ]]; then
      echo "ERROR: $SSM_PARAM holds no Stripe API key yet, so there is nothing to rotate." >&2
      echo "       Nothing was read and nothing was written. Store the first key by" >&2
      echo "       activating:" >&2
      [[ "$TARGET" == production ]] || echo "         < $(payments_cred_file) \\" >&2
      echo "         bash scripts/activate-payments.sh --target $TARGET \\" >&2
      echo "         --profile $AWS_PROFILE_ARG" >&2
      exit 1
    fi
  fi
  if [[ "$MODE" == "activate" || "$MODE" == "rotate-key" ]]; then
    # The confirmation that names live or test money comes after the paste,
    # where the pasted key's own prefix decides which it is.
    printf '%s\n' "Paste a restricted key (rk_live_, or rk_test_ made in the Stripe sandbox) created under Developers, API keys, Create restricted key, with the permission set the runbook's Stripe steps list." > /dev/tty
    printf "Stripe secret API key (input hidden): " > /dev/tty
    read -rs STRIPE_KEY < /dev/tty
    echo "" > /dev/tty
  fi
  if [[ "$MODE" == "deactivate" ]]; then
    echo "This removes the Stripe payment credentials from $TARGET: both parameters"
    echo "and the rotation twin go back to the placeholder, and the signing-secret"
    echo "lines are removed from the host env file. The next activation will be a"
    echo "first activation again. Nothing else is touched, and no money is involved."
    if ! confirm_from_tty "Type 'APPLY' to continue: " "APPLY"; then
      echo ""
      echo "Aborted: confirmation phrase not entered." >&2
      exit 1
    fi
  fi
fi

if [[ "$MODE" == "activate" || "$MODE" == "rotate-key" ]]; then
  # Stripe's guidance is a restricted key scoped to the calls the service makes;
  # a standard secret key is still accepted.
  case "$STRIPE_KEY" in
    rk_live_*|rk_test_*|sk_live_*|sk_test_*) ;;
    *)
      echo "ERROR: Stripe server keys start with rk_live_ or rk_test_ (restricted, preferred), or sk_live_ or sk_test_." >&2
      exit 1
      ;;
  esac
  if [[ "$TARGET" == "production" && ( "$STRIPE_KEY" == sk_test_* || "$STRIPE_KEY" == rk_test_* ) ]]; then
    echo "NOTICE: test-mode key supplied. Production accepts it only while the production-live"
    echo "        marker (/footbag/production/app/production_live) reads pre-live; the runtime"
    echo "        refuses a test key at first payment use once the marker flips at go-live."
  fi
  # A live key takes real money, and its webhook deliveries cross the
  # CloudFront-to-origin hop, so it waits until that hop is encrypted. Checked
  # here, straight after the key is read and before anything is written or the
  # operator is sent to the Dashboard. The synthetic env-file mode reaches no AWS
  # and is not gated.
  if [[ "$TARGET" == "production" && ( "$STRIPE_KEY" == sk_live_* || "$STRIPE_KEY" == rk_live_* ) && -z "$ENV_FILE_OVERRIDE" ]]; then
    _ap_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    # shellcheck source=lib/origin-tls.sh
    source "$_ap_repo_root/scripts/lib/origin-tls.sh"
    if ! origin_hop_encrypted "$_ap_repo_root/terraform/$TARGET" "${AWS_REGION:-us-east-1}"; then
      origin_hop_refusal "install a live Stripe key"
      exit 1
    fi
  fi
fi

# Production confirms what the pasted key will do, read from its prefix, so a
# test key is never confirmed as live money and a live key never as a test.
if [[ "$MODE" == "activate" && "$TARGET" == "production" && -z "$ENV_FILE_OVERRIDE" ]]; then
  case "$STRIPE_KEY" in
    *_live_*) echo "This activates LIVE Stripe payments on production: the pasted key is a live key (${STRIPE_KEY:0:8}), so payments take real money." ;;
    *)        echo "This activates Stripe TEST-mode payments on production: the pasted key is a test key (${STRIPE_KEY:0:8}), so no money moves." ;;
  esac
  if ! confirm_from_tty "Type 'APPLY' to continue: " "APPLY"; then
    echo ""
    echo "Aborted: confirmation phrase not entered." >&2
    exit 1
  fi
fi

# Key rotation: the key in service gives way to the pasted one, in Parameter
# Store only. The webhook signing secrets and the host env file are not this
# mode's, so the run ends here, before anything reads the host.
if [[ "$MODE" == "rotate-key" ]]; then
  if [[ "$CURRENT_KEY" == "$STRIPE_KEY" ]]; then
    echo "$SSM_PARAM already holds the pasted key. Nothing was written."
    cr_proved "$SSM_PARAM already holds the pasted key"
    cr_finish
  fi
  echo "This rotates the Stripe API key on $TARGET: the key in service (${CURRENT_KEY:0:8})"
  echo "gives way to the pasted one (${STRIPE_KEY:0:8}) in $SSM_PARAM."
  case "$STRIPE_KEY" in
    *_live_*) echo "The pasted key is a live key, so payments made with it take real money." ;;
    *)        echo "The pasted key is a test key, so no money moves with it." ;;
  esac
  echo "The key in service cannot be read back from here once replaced; keep it in"
  echo "the vault until the new one is proved."
  if ! confirm_from_tty "Type 'APPLY' to rotate it: " "APPLY"; then
    echo ""
    echo "Aborted: confirmation phrase not entered. Nothing was written." >&2
    exit 1
  fi
  # The shared writer refuses to replace a set key unless told this is a
  # rotation, keeps the key off the command line, and proves the write by
  # reading it back.
  if ! vendor_secret_put "$SSM_PARAM" "$KMS_ALIAS" "$STRIPE_KEY" 1 --profile "$AWS_PROFILE_ARG"; then
    cr_die "${VENDOR_SECRET_ERROR}."
  fi
  STRIPE_KEY=""
  echo "  rotated $SSM_PARAM, read back and confirmed"
  cr_proved "$SSM_PARAM holds the new key, read back after the write"
  cr_unproved "that the running service uses it: see how it gets there below"
  echo ""
  # The adapter re-reads a test key on its own; a live key is cached for the
  # life of the process.
  echo "== Stripe API key rotated for $TARGET =="
  echo ""
  echo "A test key (rk_test_ or sk_test_) reaches the running service within a"
  echo "minute, with no restart. A live key is held until the service restarts:"
  echo "  ./deploy_to_aws.sh --target $TARGET"
  echo "Then revoke the old key in the Stripe Dashboard."
  cr_finish
fi

# The Stripe key is NOT written here. Replacing it is the one irreversible write
# in this script, and three refusals can still abort the run after this point:
# the webhook-secret shape check below, the SECRETS_ADAPTER check, and the
# refusal to replace a signing secret already in service. Written here, an abort
# at any of them would leave the key parameter replaced with no way back to the
# previous value. So both secrets are written together, after every check has
# passed.

# -----------------------------------------------------------------------------
# Before step 2: read the host env file (or use the local override) and run its
# refusals, so a refusal stops the run before anything is created at Stripe.
# The rewrite is step 4.
# -----------------------------------------------------------------------------
# The env-file copies made below are destroyed by payments_cleanup, registered
# with the closing-report library before the first secret was read.
OLD_LOCAL_OWNED=0

if [[ -n "$ENV_FILE_OVERRIDE" ]]; then
  OLD_LOCAL="$ENV_FILE_OVERRIDE"
else
  # The credential line was already taken, and the host confirmed, before the
  # first prompt.
  OLD_LOCAL_OWNED=1
  umask 077
  OLD_LOCAL="$(mktemp "${TMPDIR:-/tmp}/footbag-env-old.XXXXXX")"
  echo ""
  echo "Reading $HOST_ENV_PATH from $SSH_ALIAS."
  host_env_fetch "$SSH_ALIAS" "$OLD_LOCAL" "" "$HOST_ENV_PATH" || exit 1
  # Captured here rather than taken from the library's variable at install time,
  # so a second read added between these two points cannot quietly become the
  # thing the install compares against.
  HOST_ENV_SHA_AT_READ="$HOST_ENV_FETCHED_SHA256"
fi

if ! grep -qE '^SECRETS_ADAPTER=["'"'"']?live["'"'"']?$' "$OLD_LOCAL"; then
  echo "ERROR: SECRETS_ADAPTER=live is not set in the host env file." >&2
  echo "Every mode that reads the host env file requires it, since the payment" >&2
  echo "credentials this script manages are read through the live SecretsAdapter;" >&2
  echo "set SECRETS_ADAPTER=live (and its FOOTBAG_ENV companion) first." >&2
  exit 1
fi

# Reads the last assignment of an env var from the staged file, matching how the
# application parses it (last-wins). An absent key is grep finding no line, which
# is an answer and returns 0; a file grep cannot read is not, and stops the run.
env_value() {
  grep -E "^$1=" "$OLD_LOCAL" | tail -1 | cut -d= -f2- || [[ $? == 1 ]]
}
CURRENT_WS="$(env_value STRIPE_WEBHOOK_SECRET)"
PREVIOUS_WS="$(env_value STRIPE_WEBHOOK_SECRET_PREVIOUS)"

# The API key parameter is written with --overwrite, so a re-run replaces
# whatever is there. That is right for a first activation and wrong for a
# second one: the previous key is not recoverable from here, and a running host
# keeps working against the old key until the next deploy, so a silent
# replacement is a change nobody can see and nobody can undo. Replacing a key in
# service is a rotation, which has its own named mode. Matches the protection
# the signing secret already has. Refused here, before the endpoint step, so a
# refusal leaves nothing created at Stripe and nothing written anywhere. The
# synthetic env-file mode reaches no AWS and has no parameter to read.
if [[ "$MODE" == "activate" && -z "$ENV_FILE_OVERRIDE" ]]; then
  read_current_stripe_key
  if [[ -n "$CURRENT_KEY" && "$CURRENT_KEY" != TODO-* && "$CURRENT_KEY" != "$STRIPE_KEY" ]]; then
    echo "ERROR: $SSM_PARAM already holds a different Stripe API key." >&2
    echo "Activation never replaces it: the current value cannot be recovered from" >&2
    echo "here, and hosts keep using the old key until their next deploy." >&2
    echo "To replace it, rotate it, which asks for a typed APPLY:" >&2
    echo "  scripts/activate-payments.sh --target $TARGET --profile <profile> --rotate-api-key" >&2
    exit 1
  fi
fi

# Step 2: the endpoint and its signing secret. Activation creates the endpoint;
# rotation rolls its signing secret. Completion supplies no secret and skips this.
#
# --create-endpoint does it through the Stripe API instead of pausing for a human
# in the Dashboard, using the key already read above. That matters for more than
# convenience: the manual path requires the operator to reveal a live signing
# secret on one screen and retype it into another, so the secret exists in a
# clipboard and a scrollback for no reason. Created here, it goes from Stripe's
# response straight into the variable this script installs from, and is never
# displayed at all. The event set comes from REQUIRED_WEBHOOK_EVENTS below and is
# diffed back against it, so the endpoint cannot subscribe to a near-miss of the
# dispatcher's list.
#
# The manual pause stays the default, because an operator part-way through a
# Dashboard setup should not have the ground moved under them.
if [[ "$MODE" == "activate" && "$CREATE_ENDPOINT" == "1" && -z "$ENV_FILE_OVERRIDE" ]]; then
  # A created endpoint's secret can never equal one already in service, so the
  # refusal below would always fire after the create; it fires here instead.
  if [[ -n "$CURRENT_WS" ]]; then
    echo "ERROR: STRIPE_WEBHOOK_SECRET is already set to a different value; plain activation will not overwrite it." >&2
    echo "To change the signing secret, run a two-step roll: --rotate-webhook-secret now," >&2
    echo "then --complete-webhook-rotation once every delivery signs with the new secret." >&2
    exit 1
  fi
  if [[ "$STRIPE_KEY" == rk_* ]]; then
    echo ""
    echo "The server key is restricted, so it cannot create the webhook endpoint."
    printf 'Stripe standard secret key for the endpoint setup only (from the credential vault; used for this step and never stored; input hidden): ' > /dev/tty
    read -rs ENDPOINT_KEY < /dev/tty
    echo "" > /dev/tty
    endpoint_setup_key_check "$ENDPOINT_KEY" "$STRIPE_KEY" || exit 1
  else
    ENDPOINT_KEY="$STRIPE_KEY"
  fi
  echo ""
  echo "Creating the webhook endpoint through the Stripe API..."
  create_endpoint_via_api || exit 1
  ENDPOINT_KEY=""
elif [[ ( "$MODE" == "activate" || "$MODE" == "rotate" ) && -z "$ENV_FILE_OVERRIDE" ]]; then
  echo ""
  if [[ "$MODE" == "activate" ]]; then
    echo "Now create the webhook endpoint in the Stripe Dashboard:"
    print_endpoint_requirements
  else
    echo "Now roll the endpoint's signing secret in the Stripe Dashboard"
    echo "(Developers > Webhooks > the endpoint > Roll secret), leaving the old secret"
    echo "valid for an overlap, and keeping the endpoint"
    echo "subscribed to:"
    print_endpoint_requirements
  fi
  echo "Then copy the endpoint's signing secret (whsec_...)."
  echo ""
  # From the terminal, not stdin, for the reason given at the key prompt above.
  printf "Webhook signing secret (input hidden): " > /dev/tty
  read -rs WEBHOOK_SECRET < /dev/tty
  echo "" > /dev/tty
fi

# Only the modes that install a secret validate its shape. Completion and
# deactivation supply none: they remove lines and reset parameters.
if [[ "$MODE" != "complete" && "$MODE" != "deactivate" ]]; then
  if [[ "$WEBHOOK_SECRET" != whsec_* ]]; then
    echo "ERROR: webhook signing secrets start with whsec_." >&2
    exit 1
  fi
  if [[ "$WEBHOOK_SECRET" == whsec_stub* ]]; then
    echo "ERROR: whsec_stub is the stub adapter's placeholder; supply the real Dashboard signing secret." >&2
    exit 1
  fi
fi

case "$MODE" in
  activate)
    # First-time activation must not silently replace a signing secret already
    # in service; changing it is a rotation, not an activation.
    if [[ -n "$CURRENT_WS" && "$CURRENT_WS" != "$WEBHOOK_SECRET" ]]; then
      echo "ERROR: STRIPE_WEBHOOK_SECRET is already set to a different value; plain activation will not overwrite it." >&2
      echo "To change the signing secret, run a two-step roll: --rotate-webhook-secret now," >&2
      echo "then --complete-webhook-rotation once every delivery signs with the new secret." >&2
      exit 1
    fi
    ;;
  rotate)
    if [[ -z "$CURRENT_WS" ]]; then
      echo "ERROR: no STRIPE_WEBHOOK_SECRET is set, so there is nothing to rotate." >&2
      echo "Use plain activation to set the signing secret for the first time." >&2
      exit 1
    fi
    if [[ "$CURRENT_WS" == "$WEBHOOK_SECRET" ]]; then
      echo "ERROR: the new webhook secret is identical to the current one." >&2
      exit 1
    fi
    if [[ -n "$PREVIOUS_WS" ]]; then
      echo "ERROR: STRIPE_WEBHOOK_SECRET_PREVIOUS is already set; a rotation window is open." >&2
      echo "Finish it with --complete-webhook-rotation before starting another roll." >&2
      exit 1
    fi
    if ! grep -qE '^PAYMENT_ADAPTER=["'"'"']?live["'"'"']?$' "$OLD_LOCAL"; then
      echo "ERROR: PAYMENT_ADAPTER=live is not set; rotate the signing secret only on a live host." >&2
      exit 1
    fi
    ;;
  complete)
    # The window is judged from both places it can be open. A rotation that
    # stopped at its host push leaves the outgoing secret in Parameter Store and
    # none on the host; judged from the host alone that reads as "no window",
    # and the next deploy reinstalls the outgoing secret from the parameter.
    if [[ -n "$ENV_FILE_OVERRIDE" ]]; then
      SSM_PREV_VALUE="${STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE:-}"
      if [[ -n "${STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE:-}" ]]; then
        echo "SYNTHETIC: the previous-secret parameter is read from STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE, not Parameter Store." >&2
      fi
    else
      # The read's own status decides: an unreadable parameter is not an empty one.
      if ! SSM_PREV_VALUE="$(read_ssm_secret "$SSM_WEBHOOK_PREV_PARAM")"; then
        echo "ERROR: could not read $SSM_WEBHOOK_PREV_PARAM from Parameter Store." >&2
        echo "       Refusing to judge the rotation window from the host alone: a previous" >&2
        echo "       secret held only in the parameter is reinstalled by the next deploy." >&2
        echo "       Nothing has been changed." >&2
        exit 1
      fi
    fi
    SSM_PREV_STATE="placeholder"
    [[ -n "$SSM_PREV_VALUE" && "$SSM_PREV_VALUE" != TODO-* ]] && SSM_PREV_STATE="holds a previous secret"
    unset SSM_PREV_VALUE
    HOST_PREV_STATE="not set"
    [[ -n "$PREVIOUS_WS" ]] && HOST_PREV_STATE="set"
    echo "Rotation window, as found:"
    echo "  host STRIPE_WEBHOOK_SECRET_PREVIOUS: $HOST_PREV_STATE"
    echo "  Parameter Store $SSM_WEBHOOK_PREV_PARAM: $SSM_PREV_STATE"
    if [[ -z "$PREVIOUS_WS" && "$SSM_PREV_STATE" == "placeholder" ]]; then
      echo "Neither the host nor Parameter Store holds a previous secret; no rotation window to close."
      cr_proved "no rotation window is open: the host env and $SSM_WEBHOOK_PREV_PARAM hold no previous secret"
      cr_finish
    fi
    # A previous secret held only in Parameter Store means the rotation stopped
    # before its host push: the host still verifies with the outgoing secret as
    # its current one. Closing the window here would let the next deploy install
    # the new secret with no overlap, failing every delivery still signed with
    # the old one. The rotation is finished first, then completed.
    if [[ -z "$PREVIOUS_WS" ]]; then
      echo "ERROR: Parameter Store holds a previous secret the host does not: the rotation" >&2
      echo "       stopped before its host push, so the host has not yet taken the new secret." >&2
      echo "       Finish the rotation first (deploy, which installs both secrets from" >&2
      echo "       Parameter Store and opens the window), then run --complete-webhook-rotation." >&2
      echo "       Nothing has been changed." >&2
      exit 1
    fi
    ;;
  deactivate)
    # A live host verifies every incoming delivery against this secret, and the
    # boot gate refuses the live adapter without one, so removing it here would
    # fail deliveries at once and stop the host coming back on its next restart.
    # Disarming is what makes removal safe, and it is a separate deliberate step.
    if grep -qE '^PAYMENT_ADAPTER=["'"'"']?live["'"'"']?$' "$OLD_LOCAL"; then
      echo "ERROR: PAYMENT_ADAPTER=live on this host; disarm payments before removing" >&2
      echo "       the credentials. Disable the Stripe webhook endpoint in the Dashboard," >&2
      echo "       then: scripts/arming.sh --target $TARGET --switch payments --state dark \\" >&2
      echo "         --profile ${AWS_PROFILE_ARG:-<profile>}" >&2
      exit 1
    fi
    # The host shows only what the last deploy set. Payments armed since then go
    # live on the next one, which would find the credentials gone. A switch that
    # does not exist arms nothing; any other failed read refuses.
    if [[ -z "$ENV_FILE_OVERRIDE" ]]; then
      armed_param="/footbag/${TARGET}/app/payments_armed"
      if ! armed_now="$(read_ssm_secret "$armed_param")"; then
        armed_err="$(ssm_read_error "$armed_param")"
        [[ "$armed_err" == *"(ParameterNotFound)"* ]] \
          || cr_die "could not read $armed_param, so whether payments are armed is unknown. Nothing has been changed: $(tail -n 1 <<<"$armed_err")"
        armed_now="dark"
      fi
      if [[ "$armed_now" != "dark" ]]; then
        echo "ERROR: payments are armed ($armed_param reads '$armed_now'), so the next deploy" >&2
        echo "       would take this host live with no credentials. Disarm first:" >&2
        echo "       scripts/arming.sh --target $TARGET --switch payments --state dark \\" >&2
        echo "         --profile ${AWS_PROFILE_ARG:-<profile>}" >&2
        exit 1
      fi
    fi
    if [[ -z "$CURRENT_WS" && -z "$PREVIOUS_WS" ]]; then
      echo "No STRIPE_WEBHOOK_SECRET on the host; resetting the parameters only."
    fi
    ;;
esac

# Parameter Store is the declared source for the signing secrets and the deploy
# syncs both into the host env file on every run, so they are written here
# before the host is touched: an abort after this point converges on the next
# deploy, whereas writing only the host would be reverted by it. Skipped
# entirely in the synthetic --env-file mode, which reaches no AWS.
if [[ -z "$ENV_FILE_OVERRIDE" ]]; then
  echo ""
  echo "Storing the webhook signing secret(s) in Parameter Store..."
  case "$MODE" in
    activate)
      # The key already in service was refused before the endpoint step.
      put_ssm_secret "$SSM_PARAM" "$STRIPE_KEY"
      put_ssm_secret "$SSM_WEBHOOK_PARAM" "$WEBHOOK_SECRET"
      ;;
    rotate)
      # Both halves of the roll window are declared, so a deploy landing between
      # the roll and its completion reinstalls the pair that is actually in
      # service rather than dropping the outgoing secret and failing deliveries
      # Stripe is still signing with it.
      put_ssm_secret "$SSM_WEBHOOK_PARAM" "$WEBHOOK_SECRET"
      put_ssm_secret "$SSM_WEBHOOK_PREV_PARAM" "$CURRENT_WS"
      ;;
    complete)
      # Back to the placeholder rather than deleted: Terraform declares the
      # parameter, so removing it would be reverted on the next apply, and the
      # deploy reads the placeholder as "no outgoing secret".
      put_ssm_secret "$SSM_WEBHOOK_PREV_PARAM" "$SSM_PLACEHOLDER"
      ;;
    deactivate)
      # All three back to the placeholder, for the same reason completion resets
      # its twin: Terraform declares them, so a delete would be reverted on the
      # next apply. The parameters go first and the host env second, matching
      # activation's order, because a deploy landing between the two steps reads
      # a placeholder and leaves the host alone, whereas the reverse order would
      # let that deploy reinstall the secret this run is removing.
      put_ssm_secret "$SSM_PARAM" "$SSM_PLACEHOLDER"
      put_ssm_secret "$SSM_WEBHOOK_PARAM" "$SSM_PLACEHOLDER"
      put_ssm_secret "$SSM_WEBHOOK_PREV_PARAM" "$SSM_PLACEHOLDER"
      ;;
  esac
fi

umask 077
NEW_LOCAL="$(mktemp "${TMPDIR:-/tmp}/footbag-env-new.XXXXXX")"
# Replace-or-append, collapsing duplicate assignments so last-wins parsing
# cannot diverge from what the diff shows. Secrets travel via the environment,
# not argv, so they never appear in the process table.
case "$MODE" in
  activate)
    # PAYMENT_ADAPTER is deliberately untouched: the deploy derives it from
    # the SSM payments arming flag, so activation writes credentials only.
    WS_VALUE="$WEBHOOK_SECRET" awk '
      BEGIN { seen_ws = 0 }
      /^STRIPE_WEBHOOK_SECRET=/ {
        if (!seen_ws) { print "STRIPE_WEBHOOK_SECRET=" ENVIRON["WS_VALUE"]; seen_ws = 1 }
        next
      }
      { print }
      END {
        if (!seen_ws) print "STRIPE_WEBHOOK_SECRET=" ENVIRON["WS_VALUE"]
      }
    ' "$OLD_LOCAL" > "$NEW_LOCAL"
    ;;
  rotate)
    # Move the in-service secret to STRIPE_WEBHOOK_SECRET_PREVIOUS and install
    # the new one. PAYMENT_ADAPTER is left untouched; the host is already live.
    WS_VALUE="$WEBHOOK_SECRET" WS_PREV_VALUE="$CURRENT_WS" awk '
      BEGIN { seen_ws = 0; seen_prev = 0 }
      /^STRIPE_WEBHOOK_SECRET_PREVIOUS=/ {
        if (!seen_prev) { print "STRIPE_WEBHOOK_SECRET_PREVIOUS=" ENVIRON["WS_PREV_VALUE"]; seen_prev = 1 }
        next
      }
      /^STRIPE_WEBHOOK_SECRET=/ {
        if (!seen_ws) { print "STRIPE_WEBHOOK_SECRET=" ENVIRON["WS_VALUE"]; seen_ws = 1 }
        next
      }
      { print }
      END {
        if (!seen_ws) print "STRIPE_WEBHOOK_SECRET=" ENVIRON["WS_VALUE"]
        if (!seen_prev) print "STRIPE_WEBHOOK_SECRET_PREVIOUS=" ENVIRON["WS_PREV_VALUE"]
      }
    ' "$OLD_LOCAL" > "$NEW_LOCAL"
    ;;
  complete)
    # Drop every STRIPE_WEBHOOK_SECRET_PREVIOUS line; keep the rest verbatim.
    awk '
      /^STRIPE_WEBHOOK_SECRET_PREVIOUS=/ { next }
      { print }
    ' "$OLD_LOCAL" > "$NEW_LOCAL"
    ;;
  deactivate)
    # Drop both signing-secret lines and keep the rest verbatim. The stub twin
    # STRIPE_WEBHOOK_SECRET_STUB stays: it is what a dark host verifies against,
    # the deploy seeds it when absent, and it is not a Stripe value. The Stripe
    # API key is never written to the host env file by this script, so there is
    # no key line to remove; its parameter reset above is the whole of it.
    awk '
      /^STRIPE_WEBHOOK_SECRET_PREVIOUS=/ { next }
      /^STRIPE_WEBHOOK_SECRET=/ { next }
      { print }
    ' "$OLD_LOCAL" > "$NEW_LOCAL"
    ;;
esac

# Mask every value whose key names a secret or key, so a secret sitting in the
# diff's unchanged context window is not printed in the clear alongside the line
# that actually changed.
mask() {
  sed -E 's/^([A-Za-z_][A-Za-z0-9_]*(SECRET|KEY)[A-Za-z0-9_]*)=.*/\1=********/' "$1"
}

echo ""
echo "Env file change (secrets masked):"
# diff exits 1 when the files differ, which is the point of showing it; only its
# exit 2, a file it could not read, stops the run.
diff -u <(mask "$OLD_LOCAL") <(mask "$NEW_LOCAL") || [[ $? == 1 ]]
echo ""

# -----------------------------------------------------------------------------
# Step 4, continued: push the rewritten file back (or finish in place in
# override mode); then step 5, the PAYMENTS-BOOT gate against the result.
# -----------------------------------------------------------------------------
if [[ -n "$ENV_FILE_OVERRIDE" ]]; then
  cp "$NEW_LOCAL" "$ENV_FILE_OVERRIDE"
  shred -u "$NEW_LOCAL"
  GATE_FILE="$ENV_FILE_OVERRIDE"
else
  # Confirmation reads from the terminal, not stdin: stdin is the credential
  # pipe, and a prompt reading from it would swallow what follows the password.
  if ! confirm_from_tty "Type APPLY to push this change to ${HOST_ENV_PATH} on ${SSH_ALIAS}: " "APPLY"; then
    echo ""
    cr_error "Aborted: env file not pushed. What Parameter Store already holds is said below."
    # Parameter Store is already written by this point, in every mode that
    # writes it. Saying so is the whole value of this branch: the operator has
    # just declined, and without being told they will reasonably assume
    # declining undid the run.
    case "$MODE" in
      activate)
        echo "Parameter Store is already updated: both the Stripe API key and the" >&2
        echo "signing secret. The host still holds the previous signing secret." >&2
        echo "Re-run to finish, or put the previous values back and deploy." >&2
        ;;
      rotate)
        echo "Parameter Store already holds the new signing secret and the previous" >&2
        echo "one as its twin. The host still signs with the old secret alone." >&2
        echo "Re-run to finish the roll." >&2
        ;;
      complete)
        echo "The previous-secret parameter is already back to the placeholder, but the" >&2
        echo "host still holds STRIPE_WEBHOOK_SECRET_PREVIOUS, so the outgoing secret still" >&2
        echo "verifies deliveries. The next deploy removes it, because a placeholder there" >&2
        echo "means no window is open; or re-run --complete-webhook-rotation to remove it now." >&2
        ;;
      deactivate)
        echo "All three parameters are already back to the placeholder, but the host" >&2
        echo "still holds its signing secret, and a deploy will NOT remove it: a" >&2
        echo "placeholder parameter means 'no outgoing secret', so the deploy leaves" >&2
        echo "the host's value alone. That is what keeps a deploy landing mid-run from" >&2
        echo "reinstalling the secret, and it is why this state does not resolve by" >&2
        echo "itself. Re-run --deactivate to finish removing it." >&2
        ;;
    esac
    exit 1
  fi
  # No backup copy is left behind. The only value this script writes is the
  # Stripe webhook signing secret, and the deploy re-syncs it from the parameter
  # store on every run, so a backup here would be a second, staler copy of a file
  # that is already re-derivable, holding the whole secret set at rest for as
  # long as nobody remembered to delete it. To undo a bad activation, put the
  # previous value back in the parameter store and deploy.
  #
  # That re-sync is what makes the host recoverable, and it has one deliberate
  # gap: a parameter reading the placeholder means "no outgoing secret", so the
  # deploy leaves the host's value alone rather than clearing it. Removal is
  # therefore this script's job alone, not something a later deploy finishes.
  echo "Installing the rewritten env file..."
  host_env_install "$SSH_ALIAS" "$NEW_LOCAL" "$HOST_ENV_PATH" "$HOST_ENV_SHA_AT_READ" || exit 1
  GATE_FILE="$NEW_LOCAL"
fi

echo ""
# The boot gate asks whether the live adapter is configured and bootable, which
# is the right question after every mode that installs credentials and the wrong
# one after deactivation, whose intended end state is a dark host holding no
# Stripe secret. Running it here would fail on success. Deactivation asserts its
# own end state instead.
if [[ "$MODE" == "deactivate" ]]; then
  if grep -qE '^STRIPE_WEBHOOK_SECRET(_PREVIOUS)?=' "$GATE_FILE"; then
    cr_die "a Stripe signing secret is still present after deactivation."
  fi
  echo "GATE: no Stripe signing secret remains in the env file."
  cr_proved "the env file carries no Stripe signing secret after deactivation"
else
  # The gate's FAIL lines are errors and its NOTICE lines (an open rotation
  # window, say) warnings, read into the closing report rather than left in
  # the scroll above it.
  payments_boot_gate() { FOOTBAG_ENV_FILE="$GATE_FILE" bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/validate-payments-boot.sh"; }
  cr_run --errors 'PAYMENTS-BOOT FAIL' --warnings 'PAYMENTS-BOOT NOTICE' "PAYMENTS-BOOT gate" -- \
    payments_boot_gate || exit 1
  cr_proved "the PAYMENTS-BOOT gate passed against the env file as installed"
fi

echo ""
case "$MODE" in
  activate)
    echo "== payment credentials provisioned for $TARGET =="
    echo ""
    echo "Activation provisions; arming is separate and is never a hand edit. Next:"
    echo "  1. Arm payments when ready:"
    echo "       scripts/arming.sh --target $TARGET --switch payments --state armed \\"
    echo "         --profile ${AWS_PROFILE_ARG:-<profile>}"
    echo "     That one script owns all three actions in order (the values file, the"
    echo "     apply that publishes SSM app/payments_armed, and the deploy that"
    echo "     derives PAYMENT_ADAPTER=live). Doing them by hand is how a half-armed"
    echo "     state happens, and a half-armed state is invisible. Until then the"
    echo "     host stays dark on the stub adapter."
    echo "  2. Verify per the two-stage doctrine: test-mode end-to-end while the"
    echo "     production-live marker reads pre-live; then, with the live key, one"
    echo "     real checkout (smallest tier), payment row 'succeeded' plus the tier"
    echo "     grant, then refund from the Stripe Dashboard and confirm the row"
    echo "     moves to 'refunded' with the tier grant preserved. Verify from the"
    echo "     admin payment screens and the Dashboard's own delivery status, NOT"
    echo "     from the logs: production runs at warn level and a successful"
    echo "     webhook logs nothing, so silence reads exactly like failure."
    echo "  3. After a test-mode exercise, --deactivate returns the parameters and"
    echo "     the host env to their pre-activation state, so installing the live"
    echo "     credentials later is a first activation rather than a rotation."
    ;;
  rotate)
    echo "== webhook signing secret rotated for $TARGET =="
    echo ""
    echo "After the deploy below, both the new and previous secrets verify deliveries."
    echo "Next steps:"
    echo "  1. Deploy, so the running service loads the new secret; it reads the"
    echo "     secret only when it starts: ./deploy_to_aws.sh --target $TARGET"
    echo "  2. Confirm webhook deliveries succeed under the new secret."
    echo "  3. Once every delivery signs with the new secret, close the window:"
    [[ "$TARGET" == production ]] || echo "     < $(payments_cred_file) \\"
    echo "       bash scripts/activate-payments.sh --target $TARGET \\"
    echo "       --profile ${AWS_PROFILE_ARG:-<profile>} --complete-webhook-rotation"
    ;;
  complete)
    echo "== webhook-secret rotation completed for $TARGET =="
    echo ""
    echo "STRIPE_WEBHOOK_SECRET_PREVIOUS is cleared; after the deploy below, only the current secret verifies."
    echo "Next step: deploy, so the running service stops accepting the old secret:"
    echo "  ./deploy_to_aws.sh --target $TARGET"
    ;;
  deactivate)
    echo "== payment credentials removed from $TARGET =="
    echo ""
    echo "Both Stripe parameters and the rotation twin read the placeholder again,"
    echo "and the host env file carries no Stripe signing secret. The next"
    echo "activation is a first activation: it will not meet the refusal that"
    echo "protects a secret already in service, so no rotation is needed to install"
    echo "live credentials later."
    echo "Next steps:"
    echo "  1. Confirm with: scripts/bringup-status.sh --target $TARGET --profile <profile>"
    echo "     Expect the Stripe key to read placeholder and payments to read dark."
    echo "  2. Disable the Stripe webhook endpoint in the Dashboard if it is still"
    echo "     enabled; nothing here reaches the provider."
    ;;
esac
cr_finish
