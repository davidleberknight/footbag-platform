#!/usr/bin/env bash
# provision-turnstile-key.sh
#
# Puts the captcha's secret key into production's Parameter Store.
#
# WHY THIS EXISTS.
#
# Production refuses to boot without a live captcha, and the secret half of that
# captcha comes off a vendor dashboard. Until now the only instruction for
# getting it into Parameter Store was a hand-typed `aws ssm put-parameter` in a
# runbook, which is the shape this estate has been removing all along: the value
# lands in argv where every process on the machine can read it, the KMS alias is
# retyped each time, and nothing reads the parameter back afterwards to confirm
# it is no longer the placeholder Terraform seeded.
#
# Its sibling `provision-ssm-secret.sh` is deliberately not the home for this.
# That script generates opaque secrets, and its own refusal branch says a value
# "an operator pastes from a provider console" is not its job. That is the right
# boundary: a generated secret can be destroyed and remade freely, and a pasted
# one often cannot be re-displayed by the vendor at all.
#
# PRODUCTION ONLY, and the refusal matters.
#
# `aws_ssm_parameter.turnstile_secret_key` is declared in
# terraform/production/ssm.tf and nowhere else. Staging's ssm.tf carries an
# explicit block headed "Production-only parameters, intentionally absent here"
# naming this among them, because staging runs the stub captcha adapter: the
# deploy forces it on any non-production target and the host verifier asserts it.
# So a staging run here would create a parameter no Terraform declares, sitting
# outside every apply and every inventory, holding a live vendor secret nothing
# reads. This script refuses instead of creating it.
#
# The public site key is not this script's either. It is not a secret, it is a
# committed line in docker/env/production.env, and the deploy owns it.
#
# The hostnames the widget accepts are set on the vendor's side, and a page
# served from a hostname missing there fails every challenge. The hostnames
# action adds to that list through the vendor's API. The update replaces the
# widget's settings as sent, so it always sends the whole list read just
# before, with the widget's name and mode unchanged, and judges the run by a
# fresh read afterwards rather than by the update being accepted.
#
# Usage:
#   bash scripts/provision-turnstile-key.sh --target production status
#   bash scripts/provision-turnstile-key.sh --target production store
#   bash scripts/provision-turnstile-key.sh --target production rotate
#   bash scripts/provision-turnstile-key.sh --target production \
#     hostnames --add <hostname> [--add <hostname> ...]
#
# Actions:
#   status     report absent / placeholder / set, printing no value. Read-only.
#   store      prompt for the secret, write it over the placeholder Terraform
#              seeded, and prove the write. Refuses a key that is set.
#   rotate     replace a key that is set, once the rotation is confirmed with
#              a typed APPLY on the terminal; then prompt, write and prove the
#              write as store does. Refuses when no key is set yet.
#   hostnames  add hostnames to the production widget, keeping the ones it
#              has, and read the list back. Asks at the terminal for a
#              Cloudflare API token (hidden) and the account id.
#
# Flags:
#   --target production   required, and production is the only accepted value.
#   --profile <p>      AWS profile; else the identity this run settles and proves.
#                      The hostnames action reaches no AWS and ignores it.
#   --add <hostname>   with hostnames: a bare lowercase hostname, such as
#                      preview.footbag.org. Repeat to add several.
#
# Test seams (CI only; operators never set these): VENDOR_SECRET_AWS_BIN
# replaces the aws CLI and PROVISION_TURNSTILE_CURL_BIN replaces curl. A run
# using either says so, because a stubbed write proves nothing.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

# shellcheck source=lib/vendor-secret.sh
source "${SCRIPT_DIR}/lib/vendor-secret.sh"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# The typed confirmation, read from the terminal.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

# The store path hands the pasted key to the AWS CLI through a mode-600 temp file
# rather than through argv, where `ps` could read it. That file is destroyed as
# soon as the call returns, but an interrupt does not return: without this trap a
# Ctrl-C while the put is in flight leaves the vendor's secret on disk.
trap secret_file_sweep EXIT
# A signal ends the run; a handler that only cleaned up would return to it.
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM
trap "trap '' HUP INT TERM; exit 129" HUP

TARGET_ENV=""
ACTION=""
AWS_PROFILE_ARG=""
ADD_HOSTS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_ENV="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --add)
      ADD_HOSTS+=("${2:-}")
      shift 2 || { echo "ERROR: --add requires an argument" >&2; exit 2; }
      ;;
    status|store|rotate|hostnames) ACTION="$1"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage 2 >&2 ;;
  esac
done

case "$TARGET_ENV" in
  production) ;;
  '')
    echo "ERROR: --target is required, and there is no default." >&2
    exit 2
    ;;
  staging)
    if [[ "$ACTION" == "hostnames" ]]; then
      echo "REFUSING: staging uses no Turnstile widget; it runs the stub captcha" >&2
      echo "       adapter. The one widget is production's. Nothing done." >&2
      exit 2
    fi
    echo "REFUSING: staging holds no Turnstile secret, by design." >&2
    echo "       Staging runs the stub captcha adapter: the deploy forces it on" >&2
    echo "       any non-production target and the host verifier asserts it, so" >&2
    echo "       there is nothing there to authenticate. terraform/staging/ssm.tf" >&2
    echo "       names this parameter in its 'Production-only parameters,"  >&2
    echo "       intentionally absent here' block." >&2
    echo "" >&2
    echo "       Writing it anyway would create a parameter no Terraform" >&2
    echo "       declares, outside every apply and every inventory, holding a" >&2
    echo "       live vendor secret nothing reads. Nothing done." >&2
    exit 2
    ;;
  *)
    echo "ERROR: --target must be 'production' (got '${TARGET_ENV}')." >&2
    exit 2
    ;;
esac

if [[ -z "$ACTION" ]]; then
  echo "ERROR: name an action: 'status', 'store', 'rotate' or 'hostnames'." >&2
  exit 2
fi

if [[ "$ACTION" != "hostnames" && ${#ADD_HOSTS[@]} -gt 0 ]]; then
  echo "ERROR: --add belongs to the hostnames action." >&2
  exit 2
fi

# hostnames_main: everything the hostnames action does. It reaches Cloudflare
# only, so it runs before anything that settles an AWS identity.
hostnames_main() {
  local curl_bin="${PROVISION_TURNSTILE_CURL_BIN:-curl}"
  local api="https://api.cloudflare.com/client/v4"
  local host_re='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
  local h

  if [[ ${#ADD_HOSTS[@]} -eq 0 ]]; then
    echo "ERROR: name at least one hostname with --add." >&2
    exit 2
  fi
  # A bare name only: the vendor matches the hostname a page is served from,
  # and a scheme, port, path or wildcard is stored as a name nothing visits.
  for h in "${ADD_HOSTS[@]}"; do
    if [[ ! "$h" =~ $host_re || ${#h} -gt 253 ]]; then
      echo "ERROR: '${h}' is not a bare lowercase hostname (for example" >&2
      echo "       preview.footbag.org: no scheme, port, path or wildcard)." >&2
      exit 2
    fi
  done

  command -v jq >/dev/null 2>&1 || { echo "ERROR: jq is required. Nothing done." >&2; exit 1; }
  if [[ -n "${PROVISION_TURNSTILE_CURL_BIN:-}" ]]; then
    echo "SYNTHETIC: curl='${curl_bin}' -- this run proves nothing about the widget." >&2
  fi

  # The site key names the widget, and the committed env file is where the
  # deploy takes it from, so the widget changed is the one production serves.
  local env_file="${SCRIPT_DIR}/../docker/env/production.env" site_key
  site_key="$(sed -n 's/^TURNSTILE_SITE_KEY=//p' "$env_file")"
  if [[ ! "$site_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo "ERROR: could not read one TURNSTILE_SITE_KEY line from ${env_file}." >&2
    exit 1
  fi

  if ! terminal_present --with-stdin; then
    echo "ERROR: no terminal to type the API token on; nothing was read." >&2
    exit 1
  fi
  local token="" account=""
  echo "A Cloudflare API token with Turnstile edit permission, and the account"
  echo "id the widget belongs to (both on the Cloudflare dashboard)."
  tty_discard_pending
  printf 'API token (input hidden): ' > /dev/tty
  IFS= read -rs token < /dev/tty || token=""
  printf '\n' > /dev/tty
  if [[ -z "$token" ]]; then
    echo "ERROR: no token was entered. Nothing done." >&2
    exit 1
  fi
  tty_discard_pending
  printf 'Account id: ' > /dev/tty
  IFS= read -r account < /dev/tty || account=""
  if [[ ! "$account" =~ ^[0-9a-f]{32}$ ]]; then
    echo "ERROR: an account id is 32 lowercase hex characters. Nothing done." >&2
    exit 2
  fi

  local url="${api}/accounts/${account}/challenges/widgets/${site_key}"
  # The token reaches curl as a config on its stdin, from printf, a builtin, so
  # it is never in any process's argv. Escaped for curl's quoted config syntax.
  local esc="${token//\\/\\\\}"
  esc="${esc//\"/\\\"}"
  token=""

  local get1 put get2 body
  get1="$(mktemp)"; secret_file_register "$get1"
  put="$(mktemp)"; secret_file_register "$put"
  get2="$(mktemp)"; secret_file_register "$get2"
  body="$(mktemp)"; secret_file_register "$body"

  # cf_call <method> <out-file> [body-file]: true only when the vendor answered
  # 200 with success true. Anything else prints the vendor's errors.
  cf_call() {
    local method="$1" out="$2" data="${3:-}" code
    local args=(-sS -X "$method" -o "$out" -w '%{http_code}' -K -)
    if [[ -n "$data" ]]; then
      args+=(-H 'Content-Type: application/json' --data-binary "@${data}")
    fi
    if ! code="$(printf 'header = "Authorization: Bearer %s"\n' "$esc" \
      | "$curl_bin" "${args[@]}" "$url")"; then
      echo "ERROR: the ${method} request to Cloudflare did not complete." >&2
      return 1
    fi
    if ! jq -e 'type == "object"' "$out" >/dev/null 2>&1; then
      echo "ERROR: Cloudflare's ${method} reply (HTTP ${code}) is not JSON." >&2
      return 1
    fi
    if [[ "$code" != "200" ]] || ! jq -e '.success == true' "$out" >/dev/null; then
      echo "ERROR: Cloudflare refused the ${method} (HTTP ${code}):" >&2
      jq -r '.errors[]? | "         \(.code // ""): \(.message // "")"' "$out" >&2
      return 1
    fi
  }

  # widget_complete <file>: true only when the reply carries the widget's name,
  # mode and hostname list. A failed or partial read is never an empty list:
  # taken as one, the update would replace the live list.
  widget_complete() {
    jq -e '.result | type == "object"
      and (.name | type == "string") and (.mode | type == "string")
      and (.domains | type == "array") and (.domains | all(type == "string"))' \
      "$1" >/dev/null
  }

  if ! cf_call GET "$get1"; then
    echo "       Nothing was changed." >&2
    exit 1
  fi
  if ! widget_complete "$get1"; then
    echo "ERROR: the widget read lacks its name, mode or hostname list." >&2
    echo "       Nothing was changed." >&2
    exit 1
  fi

  local existing=() union=() added=0
  mapfile -t existing < <(jq -r '.result.domains[]' "$get1")
  local -A have=()
  for h in ${existing[@]+"${existing[@]}"}; do
    [[ -n "${have[$h]:-}" ]] && continue
    have[$h]=1
    union+=("$h")
  done
  for h in "${ADD_HOSTS[@]}"; do
    [[ -n "${have[$h]:-}" ]] && continue
    have[$h]=1
    union+=("$h")
    added=$((added + 1))
  done

  echo ""
  echo "Hostnames on the widget now:"
  if [[ ${#existing[@]} -eq 0 ]]; then
    echo "  (none)"
  else
    printf '  %s\n' "${existing[@]}"
  fi
  if [[ $added -eq 0 ]]; then
    echo ""
    echo "Every hostname named is already on the widget, as the read just showed."
    echo "Nothing to change."
    exit 0
  fi
  if [[ ${#union[@]} -gt 10 ]]; then
    echo "ERROR: that makes ${#union[@]} hostnames; a widget holds at most 10." >&2
    echo "       Nothing was changed." >&2
    exit 1
  fi
  echo "Hostnames after this change:"
  printf '  %s\n' "${union[@]}"
  echo ""

  if ! confirm_from_tty "Type APPLY to set these hostnames on the production widget: " "APPLY"; then
    echo "Not confirmed. Nothing was changed." >&2
    exit 1
  fi

  # Name and mode go back exactly as read, with the settings the widget
  # carried, and nothing read-only such as the site key or timestamps.
  local want
  want="$(printf '%s\n' "${union[@]}" | jq -R . | jq -cs .)"
  jq --argjson d "$want" '.result
    | {name, mode}
      + with_entries(select(.key | IN("bot_fight_mode", "clearance_level", "offlabel", "ephemeral_id")))
      + {domains: $d}' "$get1" > "$body"

  if ! cf_call PUT "$put" "$body"; then
    echo "       The widget may or may not have changed; re-run to read it." >&2
    exit 1
  fi
  if ! cf_call GET "$get2" || ! widget_complete "$get2"; then
    echo "ERROR: the update was accepted but the widget could not be read back." >&2
    echo "       Re-run to read it; a re-run with the same names changes nothing" >&2
    echo "       if they are on." >&2
    exit 1
  fi

  local missing extra
  missing="$(jq -r --argjson d "$want" '$d - .result.domains | join(" ")' "$get2")"
  extra="$(jq -r --argjson d "$want" '.result.domains - $d | join(" ")' "$get2")"
  if [[ -n "$missing" || -n "$extra" ]]; then
    echo "ERROR: the widget reads back with a different hostname list." >&2
    [[ -n "$missing" ]] && echo "       missing: ${missing}" >&2
    [[ -n "$extra" ]] && echo "       unexpected: ${extra}" >&2
    exit 1
  fi

  echo "Hostnames on the widget, read back after the change:"
  jq -r '.result.domains[] | "  " + .' "$get2"
  echo ""
  echo "Proved: the widget holds exactly this list. Not proved: that a challenge"
  echo "passes on each hostname; load a protected form there to see one."
  exit 0
}

if [[ "$ACTION" == "hostnames" ]]; then
  hostnames_main
fi

AWS_ARGS=()
if [[ -n "$AWS_PROFILE_ARG" ]]; then
  AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile. Nothing here asks the operator to export anything.
  aws_profile_ensure || exit 1
fi

if [[ "$VENDOR_SECRET_AWS_BIN" != "aws" ]]; then
  echo "SYNTHETIC: aws='${VENDOR_SECRET_AWS_BIN}' -- this run proves nothing about the estate." >&2
fi

PARAM="/footbag/${TARGET_ENV}/secrets/turnstile_secret_key"
KMS_ALIAS="alias/footbag-${TARGET_ENV}"

case "$ACTION" in
  status)
    # Not `STATE="$(...)"`: that runs the function in a subshell and the detail
    # explaining an unreadable parameter dies with it, which is the whole point
    # of separating unreadable from absent.
    vendor_secret_status "$PARAM" ${AWS_ARGS[@]+"${AWS_ARGS[@]}"}
    STATE="$VENDOR_SECRET_STATE"
    echo "  parameter: ${PARAM}"
    echo "  state:     ${STATE}"
    case "$STATE" in
      unreadable)
        echo "" >&2
        echo "ERROR: the parameter could not be read, which is not the same as it" >&2
        echo "       not being there. AWS said:" >&2
        printf '%s\n' "$VENDOR_SECRET_STATUS_DETAIL" | sed 's/^/         /' >&2
        echo "" >&2
        echo "       Most likely the profile's key no longer authenticates, or it" >&2
        echo "       lacks ssm:GetParameter or kms:Decrypt on this environment's" >&2
        echo "       key. Do NOT read this as 'apply Terraform': applying" >&2
        echo "       production to fix a credential fault is the wrong move." >&2
        exit 1
        ;;
      absent)
        echo ""
        echo "The parameter does not exist. Terraform declares it, so this means"
        echo "terraform/production has not been applied yet rather than that"
        echo "somebody deleted it. Apply first."
        exit 1
        ;;
      placeholder)
        echo ""
        echo "The parameter exists and still holds the value Terraform seeded."
        echo "Production will refuse to boot: the captcha adapter rejects it."
        echo "  next: $0 --target ${TARGET_ENV} store"
        exit 1
        ;;
      set)
        echo ""
        echo "A real value is stored. This says nothing about whether it is the"
        echo "CURRENT key on the vendor dashboard, which nothing here can know."
        exit 0
        ;;
    esac
    ;;

  store)
    echo "Reading the Turnstile secret key for ${TARGET_ENV}."
    echo ""
    echo "Take it from the vendor dashboard, from the widget this environment"
    echo "uses. Record it in the vault BEFORE storing it here: this parameter is"
    echo "not somewhere you can read it back from in a hurry, and some vendors"
    echo "will not re-display a secret once it has been issued."
    echo ""

    # A real key already stored is what production's sign-in and registration
    # checks run on, so store never replaces one; it only fills the placeholder
    # Terraform seeded, which loses nothing.
    vendor_secret_status "$PARAM" ${AWS_ARGS[@]+"${AWS_ARGS[@]}"}
    if [[ "$VENDOR_SECRET_STATE" == "set" ]]; then
      echo "ERROR: ${PARAM} already holds a real Turnstile secret key; this run never replaces a key that is set." >&2
      echo "       Nothing was changed. To replace it, rotate it:" >&2
      echo "         $0 --target ${TARGET_ENV} rotate" >&2
      exit 1
    fi

    if ! vendor_secret_read "Paste the Turnstile secret key (input hidden): "; then
      echo "ERROR: ${VENDOR_SECRET_ERROR}." >&2
      echo "       Nothing has been written." >&2
      exit 1
    fi

    if ! vendor_secret_put "$PARAM" "$KMS_ALIAS" "$VENDOR_SECRET_VALUE" 0 \
      ${AWS_ARGS[@]+"${AWS_ARGS[@]}"}; then
      echo "ERROR: ${VENDOR_SECRET_ERROR}." >&2
      exit 1
    fi
    VENDOR_SECRET_VALUE=""

    echo "    stored and read back: ${PARAM}"
    echo ""
    echo "The host picks it up at the next deploy, which re-syncs from Parameter"
    echo "Store. Confirm with a real challenge on a Turnstile-protected form"
    echo "afterwards: a stored value is not a working one, and the pairing of"
    echo "site key and secret key is what a challenge actually tests."
    ;;

  rotate)
    # Rotation replaces a key in service, so it starts from one: first
    # provisioning is store's, and the named rotation path must not become a
    # second way to store. An unreadable parameter is not an empty one.
    vendor_secret_status "$PARAM" ${AWS_ARGS[@]+"${AWS_ARGS[@]}"}
    case "$VENDOR_SECRET_STATE" in
      set) ;;
      unreadable)
        echo "ERROR: ${PARAM} could not be read, so whether it holds a key to rotate" >&2
        echo "       is unknown. AWS said:" >&2
        printf '%s\n' "$VENDOR_SECRET_STATUS_DETAIL" | sed 's/^/         /' >&2
        echo "       Nothing was changed." >&2
        exit 1
        ;;
      *)
        echo "ERROR: ${PARAM} holds no real key yet (${VENDOR_SECRET_STATE}), so there is" >&2
        echo "       nothing to rotate. Nothing was changed. Store the first one:" >&2
        echo "         $0 --target ${TARGET_ENV} store" >&2
        exit 1
        ;;
    esac

    if ! terminal_present --with-stdin; then
      echo "ERROR: rotating the key needs a typed confirmation on a terminal, and" >&2
      echo "       there is none here. Nothing was changed." >&2
      exit 1
    fi

    echo "Rotating the Turnstile secret key for ${TARGET_ENV}."
    echo ""
    echo "This replaces the key production's sign-in and registration checks run"
    echo "on. Rotate it on the vendor dashboard first, from the widget this"
    echo "environment uses, and record the new key in the vault before storing it"
    echo "here. The running service keeps the old key until the host restarts."
    echo ""
    if ! confirm_from_tty "Type 'APPLY' to rotate it, anything else to abort: " "APPLY"; then
      echo "Aborted. Nothing was read and nothing was written." >&2
      exit 1
    fi

    if ! vendor_secret_read "Paste the new Turnstile secret key (input hidden): "; then
      echo "ERROR: ${VENDOR_SECRET_ERROR}." >&2
      echo "       Nothing has been written." >&2
      exit 1
    fi

    if ! vendor_secret_put "$PARAM" "$KMS_ALIAS" "$VENDOR_SECRET_VALUE" 1 \
      ${AWS_ARGS[@]+"${AWS_ARGS[@]}"}; then
      echo "ERROR: ${VENDOR_SECRET_ERROR}." >&2
      exit 1
    fi
    VENDOR_SECRET_VALUE=""

    echo "    rotated, stored and read back: ${PARAM}"
    echo ""
    echo "The running service still holds the old key: it reads the key once and"
    echo "keeps it for the life of the process. Restart the host so it reads the"
    echo "new one (it asks for the production sudo password at the terminal):"
    echo "  bash scripts/restart-host.sh --target ${TARGET_ENV}"
    echo "Then pass a real challenge on a Turnstile-protected form: a stored"
    echo "value is not a working one."
    ;;
esac
