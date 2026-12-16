#!/usr/bin/env bash
# smoke-security.sh
# Blocking security probes for the post-deploy smoke gate. Sibling of
# smoke-local.sh: same check/PASS/FAIL style, run by both deploy scripts
# right after the route smoke, and runnable standalone against any target.
#
# Probes (each a sub-second HTTP check):
#   auth-gate      unauthenticated requests to a member-only and an admin-only
#                  route must redirect to the login page, never serve content.
#   internal       /internal/ must answer 404 in every environment: it has no
#                  router anywhere.
#   anti-enum     POST /password/forgot must return an identical response for
#                  a registered and an unregistered address, so the endpoint
#                  leaks nothing about account existence. One exception by
#                  design: hosts running the stub email adapter (development
#                  and staging) render a simulated-email tester card for the
#                  submitted address's captured mail, so the card differs by
#                  account existence there; production never renders it. The
#                  probe strips the card before comparing and asserts identity
#                  on everything else. Not run against production (the
#                  registered-address branch enqueues a real reset email).
#                  Note: this probe is deliberately not read-only on
#                  staging/dev — the registered branch mints a reset token
#                  and enqueues mail to the non-deliverable test address.
#   headers        the security headers the application sets reach the visitor
#                  through whatever sits in front of it: a content security
#                  policy that forbids framing and admits the captcha host;
#                  over HTTPS, HSTS with a max-age of at least six months,
#                  includeSubDomains and no preload; nosniff; a referrer
#                  policy; and a permissions policy denying camera, microphone,
#                  geolocation, payment, usb, serial, bluetooth, midi,
#                  display-capture and magnetometer to every origin.
#   session-cookie on staging and development, a session issued by the persona
#                  switch carries the __Host- prefix, a value, HttpOnly, Secure,
#                  SameSite=Lax and Path=/. The switch writes one audit row on
#                  the host, as every persona switch does. Production has no persona switch and no way to
#                  mint a session unattended, so the cookie is proved there by the
#                  operator's post-deploy sign-in instead.
#   dev-surface    the dev/test harness must match the environment contract:
#                  absent (404) in production, where the image strip and the
#                  env-gated mount exclude it; present in staging/development,
#                  where persona seeding depends on it. The production
#                  first-admin route /admin/bootstrap-claim is NOT part of this
#                  surface and is never probed: it is a real production route.
#
# Usage:
#   ./scripts/smoke-security.sh --base-url https://<name>
#   BASE_URL=https://<target> SMOKE_ENV=staging ./scripts/smoke-security.sh
#
#   --base-url <url>  The site to probe. Must be https://, except a plain-HTTP
#                     address on this machine (localhost, 127.0.0.1). Wins over
#                     BASE_URL. With no SMOKE_ENV it holds the site to the
#                     production contract, which sends no mail and mints no
#                     session, so a read of the live site needs nothing else.
#   BASE_URL          The site to probe when --base-url is absent (default
#                     http://localhost:3000).
#   SMOKE_ENV         development | staging | production. Required with
#                     BASE_URL; optional with --base-url.
#
# Test seam: SMOKE_SECURITY_CURL_BIN replaces curl. A run using it says so on
# stderr, because a stubbed run proves nothing about the site.
#
# Exits 0 if all probes pass, 1 if any fail, and 2 when the command line or
# SMOKE_ENV is refused before any probe runs.

set -euo pipefail

BASE_URL_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)
      [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: --base-url requires an argument." >&2; exit 2; }
      BASE_URL_ARG="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,/^set -euo/{/^set -euo/d;p;}' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -n "$BASE_URL_ARG" ]]; then
  if [[ "$BASE_URL_ARG" != https://* \
      && ! "$BASE_URL_ARG" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/.*)?$ ]]; then
    echo "ERROR: --base-url must be https:// (or plain HTTP on localhost); got '${BASE_URL_ARG}'." >&2
    exit 2
  fi
  BASE_URL="$BASE_URL_ARG"
  SMOKE_ENV="${SMOKE_ENV:-production}"
else
  BASE_URL="${BASE_URL:-http://localhost:3000}"
  SMOKE_ENV="${SMOKE_ENV:-}"
fi
BASE_URL="${BASE_URL%/}"

CURL_BIN="${SMOKE_SECURITY_CURL_BIN:-curl}"
[[ -n "${SMOKE_SECURITY_CURL_BIN:-}" ]] && echo "NOTE: using a stand-in for curl; this run proves nothing about the site." >&2

case "$SMOKE_ENV" in
  development|staging|production) ;;
  *)
    echo "ERROR: SMOKE_ENV must be 'development', 'staging', or 'production' (got '${SMOKE_ENV}')." >&2
    exit 2
    ;;
esac

# The anti-enumeration probe needs one login email that is registered on the
# target. Every dev and staging build seeds the canonical test personas, whose
# addresses derive as <slug>@personas.test (a reserved, undeliverable domain),
# so the first canonical persona is always present wherever the probe runs.
REGISTERED_PROBE_EMAIL="t0_fresh@personas.test"

# The device features the site never uses, which the application denies to
# every origin including its own so no script on a page can reach for them.
# Kept equal to the application's own list by the script's test, since this
# script reads the deployed site and cannot read the source.
DENIED_FEATURES=(camera microphone geolocation payment usb serial bluetooth midi display-capture magnetometer)
# HSTS lifetime the application sets: six months, in seconds.
HSTS_MIN_MAX_AGE=15552000

PASS=0
FAIL=0

pass() { echo "  ✓  $1"; PASS=$((PASS + 1)); }
fail() { echo "  ✗  $1"; FAIL=$((FAIL + 1)); }

# A probe that gets no HTTP answer at all (curl timed out, or the connection was
# refused or reset) fails by name like any other, and the run goes on to the
# next probe. Each capture below appends this marker and curl's exit status
# instead of failing: under set -e a failed capture would end the whole run at
# that line, naming no probe and running none of the rest.
NO_ANSWER="no answer from the site, curl exit"

status_of() {
  "$CURL_BIN" -s -o /dev/null -w "%{http_code}" --max-time 10 "${BASE_URL}$1" \
    || printf ' (%s %s)' "$NO_ANSWER" "$?"
}

# Assert an unauthenticated GET is turned away to the login page (302 with a
# Location that lands on /login), so the route serves no content anonymously.
check_login_redirect() {
  local label="$1"
  local path="$2"
  local out status location
  out=$("$CURL_BIN" -s -o /dev/null -w "%{http_code} %{redirect_url}" --max-time 10 "${BASE_URL}${path}" \
    || printf '(%s %s)' "$NO_ANSWER" "$?")
  status="${out%% *}"
  location="${out#* }"
  if [[ "$status" == "302" && "$location" == *"/login"* ]]; then
    pass "${label} (302 → login)"
  else
    fail "${label} — expected 302 to /login, got ${status} → ${location:-<none>}  [${path}]"
  fi
}

check_status() {
  local label="$1"
  local expected="$2"
  local path="$3"
  local actual
  actual=$(status_of "$path")
  if [[ "$actual" == "$expected" ]]; then
    pass "${label} (${actual})"
  else
    fail "${label} — expected ${expected}, got ${actual}  [${path}]"
  fi
}

# Strip what legitimately differs between two renders of the same page before
# comparing: the simulated-email tester card (stub-adapter hosts render it only
# for an address with captured mail, so it tracks account existence by design,
# and production never renders it) and per-render attribute values (form value
# refill), then collapse whitespace. The page also echoes the address the
# visitor typed in its text, and the two probes type different addresses, so
# the caller passes the address it submitted and every literal occurrence is
# replaced by a placeholder. What remains is the structural/content difference
# that would leak account existence.
normalize_body() {
  local body
  body=$(cat)
  body="${body//"$1"/SUBMITTED_ADDRESS}"
  printf '%s' "$body" \
    | sed '/<section class="sec-card sec-card-dev"/,/<\/section>/d' \
    | sed 's/value="[^"]*"//g' | tr -s '[:space:]' ' '
}

echo "Security smoke: ${BASE_URL} (env: ${SMOKE_ENV})"
echo "────────────────────────────────────────"

# ── Auth-gate enforcement ─────────────────────────────────────────────────────
check_login_redirect "member-only route gated"  "/members/placeholder/edit"
check_login_redirect "admin-only route gated"   "/admin/"
# The internal QC subsystem is retired. /internal/ has no router in any
# environment, so absence is the contract everywhere rather than a login gate
# in dev and a 404 in production.
check_status "internal tooling absent: /internal/" 404 "/internal/"

# ── Anti-enumeration response equivalence ─────────────────────────────────────
if [[ "$SMOKE_ENV" == "production" ]]; then
  echo "  -  anti-enumeration probe skipped on production (registered branch sends real mail)"
else
  post_forgot() {
    # Origin header satisfies the origin-pin CSRF perimeter. The captcha token
    # is a placeholder: the stub adapter accepts it; under a live captcha both
    # branches get the identical captcha-failed page, so equivalence still holds.
    "$CURL_BIN" -s --max-time 10 \
      -H "Origin: ${BASE_URL}" \
      -H "Content-Type: application/x-www-form-urlencoded" \
      --data-urlencode "email=$1" \
      --data-urlencode "cf-turnstile-response=smoke-security-probe" \
      -w '\n%{http_code}' \
      "${BASE_URL}/password/forgot" \
      || printf ' (%s %s)' "$NO_ANSWER" "$?"
  }
  UNREGISTERED_PROBE_EMAIL="smoke-probe-unregistered@example.com"
  registered_raw=$(post_forgot "$REGISTERED_PROBE_EMAIL")
  unregistered_raw=$(post_forgot "$UNREGISTERED_PROBE_EMAIL")
  registered_status="${registered_raw##*$'\n'}"
  unregistered_status="${unregistered_raw##*$'\n'}"
  registered_body=$(printf '%s' "${registered_raw%$'\n'*}" \
    | normalize_body "$REGISTERED_PROBE_EMAIL")
  unregistered_body=$(printf '%s' "${unregistered_raw%$'\n'*}" \
    | normalize_body "$UNREGISTERED_PROBE_EMAIL")
  if [[ "$registered_status" == *"$NO_ANSWER"* || "$unregistered_status" == *"$NO_ANSWER"* ]]; then
    # Not a difference by account existence: one of the two posts got no answer,
    # so there is nothing to compare.
    fail "password-forgot equivalence — registered ${registered_status}, unregistered ${unregistered_status}  [/password/forgot]"
  elif [[ "$registered_status" != "$unregistered_status" ]]; then
    fail "password-forgot equivalence — status differs by account existence (${registered_status} vs ${unregistered_status})"
  elif [[ "$registered_body" != "$unregistered_body" ]]; then
    fail "password-forgot equivalence — response body differs by account existence (status ${registered_status})"
    # Both bodies are already in hand. "Differs" on its own sends the reader off
    # to reproduce the probe by curl to find out where, so name the divergence.
    # normalize_body has already dropped the form-value refill that would echo the
    # submitted address, and anything address-shaped is redacted here as well, so
    # neither probe address reaches this output.
    divergence_offset=0
    while (( divergence_offset < ${#registered_body} )) \
      && [[ "${registered_body:divergence_offset:64}" == "${unregistered_body:divergence_offset:64}" ]]; do
      divergence_offset=$(( divergence_offset + 64 ))
    done
    echo "     first divergence near character ${divergence_offset}:"
    echo "       registered:   $(printf '%s' "${registered_body:divergence_offset:200}" \
      | sed -E 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/<address>/g')"
    echo "       unregistered: $(printf '%s' "${unregistered_body:divergence_offset:200}" \
      | sed -E 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/<address>/g')"
  else
    pass "password-forgot equivalence (identical ${registered_status} both ways)"
  fi
fi

# ── Security headers ──────────────────────────────────────────────────────────
# Read from a public page as a visitor receives it, so a proxy or edge that drops
# or rewrites a header fails here even when the application set it.
headers=$( { "$CURL_BIN" -s -D - -o /dev/null --max-time 10 "${BASE_URL}/login" \
  || printf '\n(%s %s)\n' "$NO_ANSWER" "$?"; } | tr -d '\r')
header_value() { printf '%s\n' "$headers" | tr 'A-Z' 'a-z' | sed -n "s/^$1: //p" | head -n 1; }
if [[ "$headers" == *"$NO_ANSWER"* ]]; then
  # One failure, named once, rather than every header reported absent.
  fail "security headers — $(printf '%s\n' "$headers" | grep -F "$NO_ANSWER")  [/login]"
else
csp=$(header_value content-security-policy)
if [[ -z "$csp" ]]; then
  fail "content security policy — header absent on /login"
elif [[ "$csp" != *"frame-ancestors 'none'"* ]]; then
  fail "content security policy — does not forbid framing (frame-ancestors 'none')"
elif [[ "$csp" != *"https://challenges.cloudflare.com"* ]]; then
  fail "content security policy — does not admit the captcha host, so sign-in cannot load it"
else
  pass "content security policy present, forbids framing, admits the captcha host"
fi
if [[ "$(header_value x-content-type-options)" == "nosniff" ]]; then
  pass "X-Content-Type-Options: nosniff"
else
  fail "X-Content-Type-Options — expected nosniff, got '$(header_value x-content-type-options)'"
fi
if [[ -n "$(header_value referrer-policy)" ]]; then
  pass "Referrer-Policy present ($(header_value referrer-policy))"
else
  fail "Referrer-Policy — header absent"
fi
permissions=$(header_value permissions-policy)
if [[ -z "$permissions" ]]; then
  fail "Permissions-Policy — header absent"
else
  # Each denied feature must appear with an empty allowlist, so a policy that
  # drops one or grants it to any origin, the site's own included, fails.
  not_denied=""
  for feature in "${DENIED_FEATURES[@]}"; do
    [[ ",${permissions// /}," == *",${feature}=(),"* ]] || not_denied="${not_denied} ${feature}"
  done
  if [[ -n "$not_denied" ]]; then
    fail "Permissions-Policy — does not deny${not_denied} to every origin"
  else
    pass "Permissions-Policy denies ${#DENIED_FEATURES[@]} device features to every origin"
  fi
fi
if [[ "$BASE_URL" == https://* ]]; then
  # Six months over every subdomain, and never preloaded: the public name is not
  # yet one the preload list accepts, and a preload entry is slow to withdraw.
  hsts=$(header_value strict-transport-security)
  hsts_max_age=$(printf '%s' "$hsts" | sed -n 's/.*max-age=\([0-9][0-9]*\).*/\1/p')
  if [[ -z "$hsts" ]]; then
    fail "Strict-Transport-Security — absent over HTTPS"
  elif [[ -z "$hsts_max_age" ]] || (( 10#$hsts_max_age < HSTS_MIN_MAX_AGE )); then
    fail "Strict-Transport-Security — max-age ${hsts_max_age:-<none>}, want at least ${HSTS_MIN_MAX_AGE}"
  elif [[ "$hsts" != *includesubdomains* ]]; then
    fail "Strict-Transport-Security — missing includeSubDomains"
  elif [[ "$hsts" == *preload* ]]; then
    fail "Strict-Transport-Security — carries preload, which stays off until the public name is eligible"
  else
    pass "Strict-Transport-Security max-age ${hsts_max_age}, includeSubDomains, no preload"
  fi
fi
fi

# ── Session cookie flags ──────────────────────────────────────────────────────
if [[ "$SMOKE_ENV" == "production" ]]; then
  echo "  -  session-cookie flags not probed on production (no persona switch; the operator's post-deploy sign-in covers it)"
else
  # A cookie carrying a value, not one clearing a session (empty value).
  switch_headers=$("$CURL_BIN" -s -D - -o /dev/null --max-time 10 "${BASE_URL}/dev/switch?as=${REGISTERED_PROBE_EMAIL%@*}" \
    || printf '\n(%s %s)\n' "$NO_ANSWER" "$?")
  # grep finding no cookie line is an answer (exit 1); anything else is not.
  cookie=$(printf '%s\n' "$switch_headers" | tr -d '\r' \
    | grep -i '^set-cookie: __Host-footbag_session=[^;]' | head -n 1) || [[ $? == 1 ]]
  if [[ "$switch_headers" == *"$NO_ANSWER"* ]]; then
    fail "session cookie — $(printf '%s\n' "$switch_headers" | grep -F "$NO_ANSWER")  [/dev/switch]"
  elif [[ -z "$cookie" ]]; then
    fail "session cookie — the persona switch issued no __Host-footbag_session cookie with a value"
  else
    lower=$(printf '%s' "$cookie" | tr 'A-Z' 'a-z')
    lower="${lower};"
    missing=""
    [[ "$lower" == *"; httponly;"* ]] || missing="${missing} HttpOnly"
    [[ "$lower" == *"; secure;"* ]] || missing="${missing} Secure"
    [[ "$lower" == *"; samesite=lax;"* ]] || missing="${missing} SameSite=Lax"
    [[ "$lower" == *"; path=/;"* ]] || missing="${missing} Path=/"
    if [[ -n "$missing" ]]; then
      fail "session cookie — missing${missing}"
    else
      pass "session cookie carries __Host-, HttpOnly, Secure, SameSite=Lax, Path=/"
    fi
  fi
fi

# ── Dev-surface environment contract ──────────────────────────────────────────
if [[ "$SMOKE_ENV" == "production" ]]; then
  check_status "dev harness absent: /dev/switch"    404 "/dev/switch"
  check_status "dev harness absent: /dev/personas"  404 "/dev/personas"
  check_status "dev harness absent: /dev/outbox"    404 "/dev/outbox"
else
  check_status "dev harness present: /dev/personas" 200 "/dev/personas"
fi

echo "────────────────────────────────────────"
echo "  Passed: ${PASS}   Failed: ${FAIL}"

if [[ "$FAIL" -gt 0 ]]; then
  echo "SECURITY SMOKE FAILED"
  exit 1
else
  echo "SECURITY SMOKE PASSED"
  exit 0
fi
