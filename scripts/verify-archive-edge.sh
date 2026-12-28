#!/usr/bin/env bash
# verify-archive-edge.sh
#
# The archive edge proof, scripted end to end: every refusal and serving claim
# the members-only archive rests on, checked against a live distribution with
# hand-signed CloudFront cookies. Read-only against the bucket except for one
# temporary probe object it creates and removes when the archive holds no
# content yet. A removal that fails is a warning in the closing report naming
# the object left behind.
#
# What it refuses to do: write the probe object into a bucket it has not seen to
# have never held content. That takes S3's own answers that the landing page is
# missing and that the bucket's version history names nothing beside Terraform's
# _gate/ pages and this script's own probe. A read that fails, or a listing that
# is not whole, is not such an answer. An archive whose landing page is gone while
# other pages remain, or whose pages were all deleted, is broken rather than new.
# Each of these stops the run.
#
# What it proves, one row per claim:
#   1. Gate page, no cookies          200 + noindex   (unauthenticated behavior serves it)
#   2. Root, no cookies               403 + denied    (CloudFront validates before the
#                                                      viewer function, so a cookie-less
#                                                      visitor draws the denied page and
#                                                      there is deliberately no edge
#                                                      login redirect)
#   3. Corrupted signature            403 + denied    (a CloudFront-generated 403 does
#                                                      route through the error mapping)
#
# Rows 2 and 3 read the environment's declared cookie posture and assert the
# answer that posture calls for. Where archive content is not gated on a signed
# cookie, both expect the content to be served instead, and the run says so in
# its output. Inverting rather than skipping keeps every environment's proof a
# statement about what it actually does. The expectation comes from the declared
# intent and never from the live distribution, so an environment that lost its
# key group fails here rather than being taken for one that meant to be open.
#   4. Valid cookies, missing key     404 + notfound  (only true because the bucket policy
#                                                      grants ListBucket; without it S3
#                                                      answers 403 and every broken link
#                                                      would read as access denied)
#   5. Valid cookies, existing key    200             (key group, custom policy, OAC)
#   6. Valid cookies, directory URL   200             (the viewer function's index.html
#                                                      rewrite, on a validated request)
#   7. Capture identity               the expected one (the record the archive
#                                                      publish writes at
#                                                      _capture/identity.txt, read with
#                                                      a valid cookie; only with
#                                                      --expect-capture, and otherwise
#                                                      listed as not proven, since the
#                                                      rows above pass on any capture)
#   8. Changed pages                  the new content (each page an archive edit wrote,
#                                                      at its own address and, for an
#                                                      index.html, at its folder's,
#                                                      asked again until the edge has
#                                                      dropped the old one; a
#                                                      withdrawn page must be gone; only
#                                                      with --expect-pages)
#
# With --check-logs it also confirms access-log objects are being delivered.
# That check exists because a wrong log-bucket policy fails SILENTLY: the
# distribution serves normally and simply never writes a log.
#
# The signing key never appears in a process argument: openssl reads it from
# the file, and the resulting cookie (a bearer credential) reaches curl through
# a 0600 header file rather than the command line.
#
# Usage:
#   scripts/verify-archive-edge.sh --target staging --profile <p>
#   scripts/verify-archive-edge.sh --target staging --profile <p> --check-logs
#
# Flags:
#   --target staging|production   Target environment (required).
#   --profile <p>              AWS profile, for Terraform and the AWS CLI alike;
#                              refused in a shell that exports AWS keys, which
#                              Terraform would use instead. Without it, the
#                              identity this run settles and proves.
#   --signing-key <pem>        Private key (default the environment's own,
#                              ~/AWS/archive-signing-key-<env>.pem).
#   --check-logs               Also assert access-log delivery.
#   --expect-capture <sha256>  The capture identity the distribution must serve;
#                              the archive publish passes the one it recorded.
#   --expect-pages <file>      Pages the distribution must serve, one per line: the
#                              key, a tab, and its ETag or the word absent.
#
# Test seams: VERIFY_ARCHIVE_EDGE_CURL_BIN, VERIFY_ARCHIVE_EDGE_TERRAFORM_BIN and
# VERIFY_ARCHIVE_EDGE_AWS_BIN replace curl, Terraform and the AWS CLI, and
# VERIFY_ARCHIVE_EDGE_PAGE_TIMEOUT sets how many seconds changed pages are given
# to appear. A run
# using any of them says so on stderr, because a stubbed run proves nothing
# about the distribution.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# The AWS identity this run uses, supplied and proved rather than inherited from
# whichever shell the operator started from.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# The one closing report. Run by another script on the library, this run is
# nested and its problems land in that script's report.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

TARGET_ENV=""
AWS_PROFILE_ARG=""
# Resolved after --target is parsed, because the default carries the environment:
# each environment signs with its own keypair, so a default fixed at assignment
# time would sign this proof with whichever key happened to be provisioned first.
SIGNING_KEY=""
CHECK_LOGS=0
EXPECT_CAPTURE=""
EXPECT_PAGES=""

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot truncate the help text or run past it into the script body.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_ENV="${2:-}"
      shift 2 || { cr_error "--target requires an argument"; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      [[ -n "$AWS_PROFILE_ARG" ]] || { cr_error "--profile requires an argument"; exit 2; }
      shift 2
      ;;
    --signing-key)
      SIGNING_KEY="${2:-}"
      shift 2 || { cr_error "--signing-key requires an argument"; exit 2; }
      ;;
    --check-logs) CHECK_LOGS=1; shift ;;
    --expect-capture)
      EXPECT_CAPTURE="${2:-}"
      shift 2 || { cr_error "--expect-capture requires an argument"; exit 2; }
      ;;
    --expect-pages)
      EXPECT_PAGES="${2:-}"
      [[ -f "$EXPECT_PAGES" && -r "$EXPECT_PAGES" ]] || { cr_error "--expect-pages needs a file it can read: ${EXPECT_PAGES:-none given}"; exit 2; }
      shift 2
      ;;
    -h|--help) usage ;;
    *) cr_error "unknown argument: $1"; usage ;;
  esac
done

if [[ "$TARGET_ENV" != "staging" && "$TARGET_ENV" != "production" ]]; then
  cr_error "--target must be 'staging' or 'production'"
  exit 2
fi

: "${SIGNING_KEY:=${HOME}/AWS/archive-signing-key-${TARGET_ENV}.pem}"

CURL_BIN="${VERIFY_ARCHIVE_EDGE_CURL_BIN:-curl}"
TF_BIN="${VERIFY_ARCHIVE_EDGE_TERRAFORM_BIN:-terraform}"
AWS_BIN="${VERIFY_ARCHIVE_EDGE_AWS_BIN:-aws}"
[[ -n "${VERIFY_ARCHIVE_EDGE_CURL_BIN:-}" ]] && echo "NOTE: using a stand-in for curl; this run proves nothing about the distribution." >&2
[[ -n "${VERIFY_ARCHIVE_EDGE_TERRAFORM_BIN:-}" ]] && echo "NOTE: using a stand-in for Terraform; the identifiers this run uses are not the environment's." >&2
[[ -n "${VERIFY_ARCHIVE_EDGE_AWS_BIN:-}" ]] && echo "NOTE: using a stand-in for the AWS CLI; this run proves nothing about the bucket." >&2

PAGE_TIMEOUT="${VERIFY_ARCHIVE_EDGE_PAGE_TIMEOUT:-600}"
[[ "$PAGE_TIMEOUT" =~ ^(0|[1-9][0-9]*)$ ]] || { cr_error "VERIFY_ARCHIVE_EDGE_PAGE_TIMEOUT is not a number of seconds: ${PAGE_TIMEOUT}"; exit 2; }
[[ -n "${VERIFY_ARCHIVE_EDGE_PAGE_TIMEOUT:-}" ]] && echo "NOTE: changed pages are given ${PAGE_TIMEOUT} seconds to appear, not the usual time." >&2

AWS_ARGS=()
if [[ -n "$AWS_PROFILE_ARG" ]]; then
  AWS_ARGS+=(--profile "$AWS_PROFILE_ARG")
  # Terraform reads the state through the environment, not through a flag, so
  # the named profile is exported and proved before anything reads.
  aws_profile_use "$AWS_PROFILE_ARG" \
    "The profile named with --profile is the one identity this proof reads the state and the bucket as." \
    || cr_die "no AWS identity to read the archive with (the reason is printed above)"
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile. Nothing here asks the operator to export anything.
  aws_profile_ensure || cr_die "no AWS identity to read the archive with (the reason is printed above)"
fi

if [[ ! -r "$SIGNING_KEY" ]]; then
  cr_error "signing key not readable: ${SIGNING_KEY}"
  echo "       Provision it with scripts/provision-archive-signing-key.sh," >&2
  echo "       or point --signing-key at the operator key directory." >&2
  exit 1
fi

TF_DIR="${REPO_ROOT}/terraform/${TARGET_ENV}"
TOOL_ERR="$(mktemp /tmp/footbag-archive-edge-err.XXXXXX)"
cr_cleanup rm -f "$TOOL_ERR"
# What the last tool to fail said: its first line naming an error, since
# Terraform and the AWS CLI can both print more below it, else its last line.
tool_said() {
  grep -i -m 1 'error' "$TOOL_ERR" | sed 's/^│ *//' \
    || grep -v '^[[:space:]]*$' "$TOOL_ERR" | tail -n 1 \
    || { [[ $? == 1 ]] && echo "it gave no reason"; }
}
# tf_read <variable> <output>: reads one output into the named variable, in this
# shell rather than a command substitution, so a failed read stops the run with
# Terraform's own message in the closing report.
tf_read() {
  local -n _tf_into="$1"
  if ! _tf_into="$("$TF_BIN" -chdir="$TF_DIR" output -raw "$2" 2> "$TOOL_ERR")"; then
    cr_error "could not read the Terraform output $2 from ${TF_DIR}: $(tool_said)"
    echo "       If Terraform says the output is missing or null, the archive stack" >&2
    echo "       must be applied (enable_archive = true)." >&2
    exit 1
  fi
}
tf_read DOMAIN archive_domain
tf_read KEY_PAIR_ID archive_key_pair_id
tf_read BUCKET archive_bucket_name
if [[ -z "$DOMAIN" || -z "$KEY_PAIR_ID" || -z "$BUCKET" ]]; then
  cr_error "archive terraform outputs are empty in ${TF_DIR}."
  echo "       The archive stack must be applied (enable_archive = true)." >&2
  exit 1
fi
# Which answer a cookie-less request should draw depends on whether this
# environment gates archive content at all. Where the gate is off the two
# refusal rows below are inverted rather than skipped, so the run still states
# what it found and a reader of the output can see the posture it ran under.
# Taken from the declared intent, never from the live distribution: an
# environment that lost its key group would otherwise be read as deliberately
# open and pass.
tf_read REQUIRE_COOKIES archive_requires_signed_cookies
if [[ -z "$REQUIRE_COOKIES" ]]; then
  cr_error "archive_requires_signed_cookies is not published by ${TF_DIR}."
  echo "       Apply the archive stack so the output lands in state." >&2
  exit 1
fi
if [[ "$REQUIRE_COOKIES" == "true" ]]; then
  GATED_CODE=403
  GATED_BODY="Sign in"
elif [[ "$REQUIRE_COOKIES" == "false" ]]; then
  GATED_CODE=200
  GATED_BODY=""
else
  # Anything else declares no posture, and reading it as open would pass an
  # archive that serves its pages to everybody.
  cr_die "archive_requires_signed_cookies from ${TF_DIR} is '${REQUIRE_COOKIES}', neither true nor false, so the answers to expect are not known"
fi

WORK_DIR="$(mktemp -d /tmp/footbag-archive-edge.XXXXXX)"
cr_cleanup rm -rf "$WORK_DIR"
PROBE_KEY=""
PROBE_STORED=0
remove_probe() {
  # Remove the probe object even on failure, so a failed run never leaves
  # content in an otherwise-empty archive bucket. A removal that fails is a
  # warning naming the object, because the bucket then serves it to members
  # until someone deletes it by hand.
  local state="is still in the bucket; delete it by hand"
  [[ -n "$PROBE_KEY" ]] || return 0
  (( PROBE_STORED )) || state="may be in the bucket, since its upload did not finish; look, and delete it by hand if it is"
  if ! "$AWS_BIN" s3 rm "s3://${BUCKET}/${PROBE_KEY}" "${AWS_ARGS[@]}" >/dev/null 2> "$TOOL_ERR"; then
    cr_warn "the probe object could not be removed: s3://${BUCKET}/${PROBE_KEY} ${state}: $(tool_said)"
  fi
  return 0
}
cr_cleanup remove_probe

# ---- Sign a short-lived cookie set --------------------------------------------

EXPIRES="$(( $(date +%s) + 3600 ))"
POLICY="$(printf '{"Statement":[{"Resource":"https://%s/*","Condition":{"DateLessThan":{"AWS:EpochTime":%s}}}]}' \
  "$DOMAIN" "$EXPIRES")"
cf_b64() { openssl base64 -A | tr '+=/' '-_~'; }
POLICY_B64="$(printf '%s' "$POLICY" | cf_b64)"
SIGNATURE="$(printf '%s' "$POLICY" | openssl dgst -sha1 -sign "$SIGNING_KEY" | cf_b64)"

COOKIE_FILE="${WORK_DIR}/cookie.txt"
BAD_COOKIE_FILE="${WORK_DIR}/cookie_bad.txt"
touch "$COOKIE_FILE" "$BAD_COOKIE_FILE"
chmod 600 "$COOKIE_FILE" "$BAD_COOKIE_FILE"
printf 'Cookie: CloudFront-Policy=%s; CloudFront-Signature=%s; CloudFront-Key-Pair-Id=%s\n' \
  "$POLICY_B64" "$SIGNATURE" "$KEY_PAIR_ID" > "$COOKIE_FILE"
# Same cookie with the first signature character replaced by a different one,
# so the signature is well-formed but invalid: that is what exercises the
# CloudFront-generated 403. Replaced rather than swapped with its neighbour,
# because a swap changes nothing when the two characters are equal, which
# happens about one run in sixty-four, and the proof then fails a healthy
# distribution on this row.
if [[ "${SIGNATURE:0:1}" == "A" ]]; then
  BAD_SIGNATURE="B${SIGNATURE:1}"
else
  BAD_SIGNATURE="A${SIGNATURE:1}"
fi
printf 'Cookie: CloudFront-Policy=%s; CloudFront-Signature=%s; CloudFront-Key-Pair-Id=%s\n' \
  "$POLICY_B64" "$BAD_SIGNATURE" "$KEY_PAIR_ID" > "$BAD_COOKIE_FILE"

# ---- Ensure there is a real object and a real directory URL to fetch ----------

CONTENT_KEY="index.html"
DIR_URL="https://${DOMAIN}/"
if ! "$AWS_BIN" s3api head-object --bucket "$BUCKET" --key "$CONTENT_KEY" "${AWS_ARGS[@]}" >/dev/null 2> "$TOOL_ERR"; then
  # Only S3's own 404 is a missing page. A HEAD answer has no body, so the CLI
  # reports the bare status as the code.
  if ! grep -qF 'An error occurred (404) when calling the HeadObject operation' "$TOOL_ERR"; then
    cr_die "could not tell whether s3://${BUCKET}/${CONTENT_KEY} exists, so nothing was written: $(tool_said)"
  fi
  # A missing bucket answers a HEAD with the same 404, and so does an archive
  # that lost its landing page or every page. Listing the versions tells them
  # apart: it fails on a missing bucket, and a deleted page still has its old
  # version or its delete marker there. The delimiter keeps it to the top level.
  command -v jq >/dev/null 2>&1 \
    || cr_die "jq is not installed, so s3://${BUCKET} cannot be shown to be new and nothing was written"
  versions="${WORK_DIR}/versions.json"
  if ! "$AWS_BIN" s3api list-object-versions --bucket "$BUCKET" --delimiter / --output json \
      "${AWS_ARGS[@]}" > "$versions" 2> "$TOOL_ERR"; then
    cr_die "could not list s3://${BUCKET}, so it is not known to be new and nothing was written: $(tool_said)"
  fi
  # Counts the names beside the gate pages and the probe, whose own history an
  # earlier run leaves behind. A list with nothing in it is left out of the
  # answer, but Prefix and RequestCharged are always there, even for an empty
  # bucket, so output with none of these fields is not a listing.
  # shellcheck disable=SC2016
  if ! others="$(jq -r '
      def names($list; $name): (.[$list] // [])
        | if type == "array" then .[] else error("\($list) is not a list") end
        | .[$name] | if type == "string" then . else error("an entry in \($list) has no \($name)") end;
      if type != "object" or ([has("Versions", "DeleteMarkers", "CommonPrefixes", "Prefix", "RequestCharged")] | any | not)
        then error("not a listing of versions")
      elif .IsTruncated == true or has("NextToken") then error("the listing was cut short")
      else [names("Versions"; "Key"), names("DeleteMarkers"; "Key"), names("CommonPrefixes"; "Prefix")]
        | unique - ["_gate/", "edge-proof/"] | length
      end' "$versions" 2> "$TOOL_ERR")" || [[ ! "$others" =~ ^[0-9]+$ ]]; then
    cr_die "the version listing of s3://${BUCKET} could not be read, so it is not known to be new and nothing was written: $(tool_said)"
  fi
  if (( others > 0 )); then
    cr_die "the archive's landing page s3://${BUCKET}/${CONTENT_KEY} is missing, but the bucket is not new: its history holds ${others} top-level names beside the gate pages, deleted ones included. Nothing was written. Put the pages back with scripts/restore-bucket.sh --target ${TARGET_ENV} --bucket archive, which copies them from the backup, or with --from-versions --as-of <a time before the loss> added, which undoes deletes and overwrites"
  fi
  # New archive (first bring-up): stand up a probe object under its own
  # prefix. Never under _gate/, which Terraform owns. Its key is recorded before
  # the upload, because S3 can store an object whose upload is then interrupted
  # or reported as failed.
  PROBE_KEY="edge-proof/index.html"
  printf '<h1>edge proof</h1>\n' > "${WORK_DIR}/probe.html"
  "$AWS_BIN" s3 cp "${WORK_DIR}/probe.html" "s3://${BUCKET}/${PROBE_KEY}" \
    --content-type "text/html" "${AWS_ARGS[@]}" >/dev/null 2> "$TOOL_ERR" \
    || cr_die "the probe object s3://${BUCKET}/${PROBE_KEY} could not be stored: $(tool_said)"
  PROBE_STORED=1
  CONTENT_KEY="$PROBE_KEY"
  DIR_URL="https://${DOMAIN}/edge-proof/"
  echo "Archive holds no content yet; using a temporary probe object (removed on exit)."
fi

# ---- The proof ----------------------------------------------------------------

failures=0
# A request that got no answer says nothing about what the edge serves, so it
# stops the run rather than failing a row.
no_answer() { cr_die "the request for $1 got no answer: $(tool_said)"; }
check() {
  local name="$1" expected_code="$2" url="$3" cookie="$4" expect_body="${5:-}"
  local body_file="${WORK_DIR}/body.$$"
  local code
  if [[ -n "$cookie" ]]; then
    code="$("$CURL_BIN" -sS -o "$body_file" -w '%{http_code}' -H "@${cookie}" "$url" 2> "$TOOL_ERR")" || no_answer "$url"
  else
    code="$("$CURL_BIN" -sS -o "$body_file" -w '%{http_code}' "$url" 2> "$TOOL_ERR")" || no_answer "$url"
  fi
  local detail=""
  if [[ -n "$expect_body" ]] && ! grep -qi -- "$expect_body" "$body_file"; then
    detail=" (body did not contain '${expect_body}')"
  fi
  if [[ "$code" == "$expected_code" && -z "$detail" ]]; then
    printf '  PASS  %-34s %s\n' "$name" "$code"
  else
    printf '  FAIL  %-34s got %s, want %s%s\n' "$name" "$code" "$expected_code" "$detail"
    failures=$((failures + 1))
  fi
  rm -f "$body_file"
}

echo "Archive edge proof: ${TARGET_ENV} (${DOMAIN})"
if [[ "$REQUIRE_COOKIES" != "true" ]]; then
  echo "  NOTE  archive content is not cookie-gated here; the two rows below assert"
  echo "        that a cookie-less request is served, which is this environment's"
  echo "        stated posture. The platform's login-gated redirect is the gate."
fi

check "gate page, no cookies"        200 "https://${DOMAIN}/_gate/denied.html" "" "archive"
check "root, no cookies"             "$GATED_CODE" "https://${DOMAIN}/"               "" "$GATED_BODY"
check "corrupted signature"          "$GATED_CODE" "https://${DOMAIN}/${CONTENT_KEY}" "$BAD_COOKIE_FILE" "$GATED_BODY"
check "valid cookies, missing key"   404 "https://${DOMAIN}/no-such-key-$$"    "$COOKIE_FILE" "Not in the archive"
check "valid cookies, existing key"  200 "https://${DOMAIN}/${CONTENT_KEY}"    "$COOKIE_FILE"
check "valid cookies, directory URL" 200 "$DIR_URL"                            "$COOKIE_FILE"

# The noindex header must reach the gate pages both directly and when one is
# served as an error body, or the archive risks being indexed.
gate_headers="$("$CURL_BIN" -sSI "https://${DOMAIN}/_gate/denied.html" 2> "$TOOL_ERR")" \
  || no_answer "https://${DOMAIN}/_gate/denied.html"
robots="$(tr -d '\r' <<< "$gate_headers" | grep -i '^x-robots-tag:' || [[ $? == 1 ]])"
if [[ "$robots" == *noindex* ]]; then
  printf '  PASS  %-34s %s\n' "noindex on gate page" "${robots#*: }"
else
  printf '  FAIL  %-34s missing X-Robots-Tag noindex\n' "noindex on gate page"
  failures=$((failures + 1))
fi
# Every row above passes on any capture the bucket holds, the one a publish
# replaced included, so which capture members are served is its own row: the
# record the publish wrote, read through the distribution as a member reads it.
if [[ -n "$EXPECT_CAPTURE" ]]; then
  identity_body="${WORK_DIR}/identity.txt"
  identity_code="$("$CURL_BIN" -sS -o "$identity_body" -w '%{http_code}' -H "@${COOKIE_FILE}" \
    "https://${DOMAIN}/_capture/identity.txt" 2> "$TOOL_ERR")" \
    || no_answer "https://${DOMAIN}/_capture/identity.txt"
  served_capture=""
  if [[ "$identity_code" == "200" ]]; then
    served_capture="$(sed -n '0,/^capture /s/^capture //p' "$identity_body")"
  fi
  if [[ -n "$served_capture" && "$served_capture" == "$EXPECT_CAPTURE" ]]; then
    printf '  PASS  %-34s %s\n' "capture identity" "$served_capture"
  else
    printf '  FAIL  %-34s served %s, want %s\n' "capture identity" \
      "${served_capture:-nothing (HTTP ${identity_code})}" "$EXPECT_CAPTURE"
    failures=$((failures + 1))
  fi
else
  cr_unproved "which capture the archive serves (no --expect-capture given)"
fi

# A page an edit wrote is proved by reading it: the edge can go on serving the
# old one until its invalidation completes, so it is asked again until it serves
# the new one or the time given to all of them runs out. Every page is asked for
# at least once.
PAGE_DEADLINE=$(( $(date +%s) + PAGE_TIMEOUT ))
prove_page() {
  local url="$1" want="$2" body="${WORK_DIR}/page-body" code got
  while :; do
    rm -f -- "$body"
    if code="$("$CURL_BIN" -sS -o "$body" -w '%{http_code}' -H "@${COOKIE_FILE}" "$url" 2> "$TOOL_ERR")"; then
      if [[ "$want" == "absent" ]]; then
        got="HTTP ${code}"
        [[ "$code" != "404" ]] || { printf '  PASS  %s is gone\n' "$url"; return 0; }
      elif [[ "$code" == "200" && -f "$body" ]]; then
        got="other content"
        [[ "$(md5sum -- "$body" | cut -d' ' -f1)" != "$want" ]] || { printf '  PASS  %s serves the new content\n' "$url"; return 0; }
      else
        got="HTTP ${code}"
      fi
    else
      got="no answer: $(tool_said)"
    fi
    (( $(date +%s) < PAGE_DEADLINE )) || break
    sleep 5
  done
  printf '  FAIL  %s still answers with %s\n' "$url" "$got"
  failures=$((failures + 1))
}
if [[ -n "$EXPECT_PAGES" ]]; then
  while IFS=$'\t' read -r page_key page_etag; do
    [[ -n "$page_key" ]] || continue
    page_want="${page_etag//\"/}"
    # S3 gives a file uploaded in parts an ETag that is not its content's MD5.
    if [[ "$page_want" != "absent" && ! "$page_want" =~ ^[0-9a-f]{32}$ ]]; then
      cr_unproved "that ${page_key} is served as written: its ETag ${page_want:-(none)} is not a fingerprint of its content"
      continue
    fi
    page_url="https://${DOMAIN}$(python3 -c 'import sys, urllib.parse; print("/" + urllib.parse.quote(sys.argv[1], safe="/"))' "$page_key")"
    prove_page "$page_url" "$page_want"
    case "$page_key" in
      index.html|*/index.html) prove_page "${page_url%index.html}" "$page_want" ;;
    esac
  done < "$EXPECT_PAGES"
fi

if [[ "$CHECK_LOGS" -eq 1 ]]; then
  LOG_BUCKET="${BUCKET}-logs"
  listing="${WORK_DIR}/logs.txt"
  log_fault=""
  count=0
  if ! account="$("$AWS_BIN" sts get-caller-identity --query Account --output text "${AWS_ARGS[@]}" 2> "$TOOL_ERR")"; then
    log_fault="the account id could not be read: $(tool_said)"
  elif [[ ! "$account" =~ ^[0-9]{12}$ ]]; then
    log_fault="the account id could not be read: AWS answered '${account}'"
  elif ! "$AWS_BIN" s3 ls "s3://${LOG_BUCKET}/AWSLogs/${account}/" --recursive "${AWS_ARGS[@]}" > "$listing" 2> "$TOOL_ERR" \
      && [[ -s "$TOOL_ERR" || -s "$listing" ]]; then
    # An empty prefix exits non-zero too, but prints nothing at all.
    log_fault="s3://${LOG_BUCKET} could not be listed: $(tool_said)"
  else
    count="$(grep -c . "$listing" || [[ $? == 1 ]])"
  fi
  if [[ -n "$log_fault" ]]; then
    printf '  FAIL  %-34s not checked\n' "access-log delivery"
    cr_error "access-log delivery was not checked: ${log_fault}"
    failures=$((failures + 1))
  elif [[ "$count" -gt 0 ]]; then
    printf '  PASS  %-34s %s objects\n' "access-log delivery" "$count"
  else
    printf '  FAIL  %-34s no objects under AWSLogs/%s/\n' "access-log delivery" "$account"
    echo "        Delivery lags traffic by up to an hour, so re-check before"
    echo "        concluding the log-bucket policy is wrong; silent"
    echo "        non-delivery is exactly what this row exists to catch." >&2
    failures=$((failures + 1))
  fi
fi

if [[ "$failures" -ne 0 ]]; then
  cr_error "EDGE PROOF FAILED: ${failures} check(s). The FAIL rows above name each one."
  cr_unproved "the archive edge on ${TARGET_ENV}: ${failures} check(s) failed"
  cr_finish
fi
echo "EDGE PROOF PASSED: every refusal and serving claim holds."
cr_proved "every refusal and serving claim of the archive edge on ${TARGET_ENV}"
cr_finish
