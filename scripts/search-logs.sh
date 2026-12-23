#!/usr/bin/env bash
# search-logs.sh -- read the logs the site shipped to CloudWatch.
#
# WHY THIS EXISTS.
#
# A deploy, or a start that failed, replaces the containers and their local logs
# with them, and a lost host takes everything. Every container also ships its
# output to CloudWatch as it is written, so what happened is still there. This
# reads it from the workstation and never connects to the host.
#
# WHAT IT READS.
#
#   --request <id>  every line of one request, nginx's and the application's, in
#                   time order. The id is the 32 characters nginx gives each
#                   request: the last field of its access line, and requestId in
#                   the application's lines. Lines in nginx's error log carry no
#                   request id; --problems and --service nginx find those.
#   --problems      each kind of warning and error once, with its count, when it
#                   last happened and its latest example: what the application
#                   logged, what nginx's error log holds, and, as TEXT, output
#                   that is not a structured line, which is how a crash reads.
#   --service <s>   the latest 1000 lines of web, worker, image or nginx, oldest
#                   first. --text keeps only lines holding that text, exactly as
#                   typed, capitals included.
#   --check         does each container's log still arrive: the last line of each
#                   stream, whether nginx's masking policy is on, and whether the
#                   newest CloudFront access log delivered holds only the fields
#                   terraform lists (names only; no value is printed). AWS can
#                   take an hour to update a stream's last line.
#
# WHAT IT REFUSES TO DO.
#
#   - Call a search that failed, ran out of time or was cut short "nothing
#     found". The first two are errors; the last ends INCOMPLETE.
#   - Print an account token from a verify or password-reset link, or what a
#     member searched for: both are masked, by the rule the host reads use.
#   - Keep anything. What it reads is printed and never written to disk.
#
# CloudWatch charges by the data a search scans, so each run says how many log
# lines, and how many megabytes, it scanned. --check scans none.
#
# Usage:
#   bash scripts/search-logs.sh --target production --problems
#   bash scripts/search-logs.sh --target staging --service worker --hours 6
#   bash scripts/search-logs.sh --target staging --service web --text "sign in"
#   bash scripts/search-logs.sh --target production \
#     --request 0123456789abcdef0123456789abcdef
#   bash scripts/search-logs.sh --target staging --check
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --hours <n>                    how far back to look, 1 to 2160 (24). 2160 is
#                                  90 days, the longest any log is kept.
#   --request, --problems, --service, --check
#                                  what to read: exactly one.
#   --text <text>                  with --service only.
#
# Exit: 0 read, whether or not a line matched; 1 a search failed or --check
# found a fault; 2 a bad invocation; 3 what was asked for is not wholly read: no
# line was scanned, a service was silent, the result was cut short, or the
# window reaches back past what is kept.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# SEARCH_LOGS_AWS_BIN replaces the aws tool; SEARCH_LOGS_POLL_SECS sets the wait
# between reads of a running search (1); SEARCH_LOGS_WAIT_SECS how long one may
# run (120).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/log-redaction-remote.sh
source "${SCRIPT_DIR}/lib/log-redaction-remote.sh"

TARGET=""
HOURS=24
MODES=()
REQUEST=""
SERVICE=""
TEXT=""
MAX_ROWS=1000

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target|--hours|--request|--service|--text)
      [[ $# -ge 2 && -n "$2" ]] || { cr_error "$1 requires a value"; exit 2; }
      case "$1" in
        --target) TARGET="$2" ;;
        --hours) HOURS="$2" ;;
        --request) REQUEST="$2"; MODES+=(request) ;;
        --service) SERVICE="$2"; MODES+=(service) ;;
        --text) TEXT="$2" ;;
      esac
      shift 2 ;;
    --problems) MODES+=(problems); shift ;;
    --check) MODES+=(check); shift ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
(( ${#MODES[@]} == 1 )) || { cr_error "give exactly one of --request, --problems, --service and --check"; exit 2; }
MODE="${MODES[0]}"
if ! [[ "$HOURS" =~ ^[0-9]{1,4}$ ]] || (( 10#$HOURS < 1 || 10#$HOURS > 2160 )); then
  cr_error "--hours must be a whole number from 1 to 2160, not '${HOURS}'"; exit 2
fi
HOURS="$((10#$HOURS))"
if [[ "$MODE" == request && ! "$REQUEST" =~ ^[0-9a-f]{32}$ ]]; then
  cr_error "--request takes the 32-character id nginx gives a request (digits and a to f)"; exit 2
fi
if [[ "$MODE" == service ]]; then
  case "$SERVICE" in
    web|worker|image|nginx) ;;
    *) cr_error "--service must be web, worker, image or nginx, not '${SERVICE}'"; exit 2 ;;
  esac
fi
if [[ -n "$TEXT" ]]; then
  [[ "$MODE" == service ]] || { cr_error "--text is read only with --service"; exit 2; }
  # The text sits inside a quoted string of the query.
  if [[ "$TEXT" == *[\"\\]* || "$TEXT" == *[[:cntrl:]]* ]]; then
    cr_error "--text cannot hold a double quote, a backslash or a control character"; exit 2
  fi
fi

AWS_BIN="${SEARCH_LOGS_AWS_BIN:-aws}"
POLL_SECS="${SEARCH_LOGS_POLL_SECS:-1}"
WAIT_SECS="${SEARCH_LOGS_WAIT_SECS:-120}"
for seam in SEARCH_LOGS_AWS_BIN SEARCH_LOGS_POLL_SECS SEARCH_LOGS_WAIT_SECS; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
[[ "$POLL_SECS" =~ ^[0-9]+$ && "$WAIT_SECS" =~ ^[0-9]+$ ]] \
  || { cr_error "the poll and wait times must be whole numbers of seconds"; exit 2; }

command -v jq >/dev/null || cr_die "jq is not installed"
aws_profile_ensure || cr_die "no AWS identity is available to read the logs"

APP_GROUP="/footbag/${TARGET}/app"
NGINX_GROUP="/footbag/${TARGET}/nginx"

# Only the aws tool's own error text ever goes in this file, never a log line.
ERR_FILE="$(mktemp)"
cr_cleanup rm -f -- "$ERR_FILE"
aws_said() { grep -v '^[[:space:]]*$' "$ERR_FILE" | tail -n 1 || [[ $? == 1 ]]; }
aws_read() { "$AWS_BIN" "$@" --region us-east-1 </dev/null 2>"$ERR_FILE"; }

INCOMPLETE=0
incomplete() { cr_unproved "$*"; INCOMPLETE=1; }

finish() {
  (( INCOMPLETE )) && cr_finish_with 3 "INCOMPLETE"
  cr_finish
}

GROUPS_JSON="$(aws_read logs describe-log-groups --log-group-name-prefix "/footbag/${TARGET}/" --output json)" \
  || cr_die "could not list the ${TARGET} log groups: $(aws_said)"

# need_group <group>: the group exists, and the window lies inside what it keeps.
need_group() {
  local days
  days="$(printf '%s' "$GROUPS_JSON" | jq -r --arg g "$1" '.logGroups[] | select(.logGroupName == $g) | .retentionInDays // 0')"
  [[ -n "$days" ]] || cr_die "there is no log group $1"
  if (( days > 0 && HOURS > days * 24 )); then
    incomplete "$1 keeps ${days} days, so anything older in the ${HOURS} hours asked for is gone"
  fi
}

# ── --check ──────────────────────────────────────────────────────────────────

# check_streams <group> <stream...>
check_streams() {
  local group="$1" listing stream last now
  shift
  if ! listing="$(aws_read logs describe-log-streams --log-group-name "$group" --output json)"; then
    cr_error "could not list the streams of ${group}: $(aws_said)"
    return 0
  fi
  now="$(date -u +%s)"
  for stream in "$@"; do
    last="$(printf '%s' "$listing" | jq -r --arg s "$stream" '.logStreams[] | select(.logStreamName == $s) | (.lastEventTimestamp // 0) / 1000 | floor')"
    if [[ -z "$last" || "$last" == 0 ]]; then
      incomplete "${stream}: no stream in ${group}, so no line of it ever arrived"
      continue
    fi
    printf '  %-7s last line %s, %s hours ago\n' "$stream" "$(date -u -d "@${last}" +%FT%TZ)" "$(( (now - last) / 3600 ))"
    if (( now - last > HOURS * 3600 )); then
      incomplete "${stream}: no line in the last ${HOURS} hours; a quiet service and one that stopped shipping look the same from here"
    else
      cr_proved "${stream}: lines arrive"
    fi
  done
}

# The fields terraform tells CloudFront to deliver, one per line.
listed_fields() {
  awk '/^resource "aws_cloudwatch_log_delivery" "platform_access_logs"/ { on = 1 }
       on && /record_fields = \[/ { list = 1; next }
       list && /\]/ { exit }
       list { gsub(/[ ",]/, ""); if ($0 != "") print }' "${REPO_ROOT}/terraform/${TARGET}/cloudfront.tf" | LC_ALL=C sort
}

check_cloudfront() {
  local bucket="footbag-${TARGET}-platform-logs" newest key header want got extra missing
  # The JSON form is asked for because the tool applies the query once to every
  # page together; in its text form it would answer once per page.
  if ! newest="$(aws_read s3api list-objects-v2 --bucket "$bucket" --output json \
      --query 'sort_by(Contents || `[]`, &LastModified)[-1].{Key: Key, LastModified: LastModified}')"; then
    cr_error "could not list the CloudFront access logs in ${bucket}: $(aws_said)"
    return 0
  fi
  key="$(printf '%s' "$newest" | jq -r '.Key // empty')"
  if [[ -z "$key" ]]; then
    incomplete "no CloudFront access log is in ${bucket}, so its fields were not read"
    return 0
  fi
  # The whole object goes through the pipe and only its header line is kept.
  if ! header="$(aws_read s3 cp "s3://${bucket}/${key}" - | gzip -dc | awk '/^#Fields:/ && !n++ { sub(/^#Fields:[ \t]*/, ""); print }')"; then
    cr_error "could not read the newest CloudFront access log: $(aws_said)"
    return 0
  fi
  [[ -n "$header" ]] || { cr_error "the newest CloudFront access log has no field list in its header"; return 0; }
  got="$(printf '%s\n' "$header" | tr -s ' \t' '\n\n' | LC_ALL=C sort)"
  want="$(listed_fields)"
  [[ -n "$want" ]] || { cr_error "no field list was found in terraform/${TARGET}/cloudfront.tf"; return 0; }
  echo "  CloudFront access log delivered $(printf '%s' "$newest" | jq -r .LastModified): $(printf '%s\n' "$got" | wc -l) fields"
  echo "    ${header}"
  extra="$(LC_ALL=C comm -23 <(printf '%s\n' "$got") <(printf '%s\n' "$want") | paste -sd' ' -)"
  missing="$(LC_ALL=C comm -13 <(printf '%s\n' "$got") <(printf '%s\n' "$want") | paste -sd' ' -)"
  [[ -z "$extra" ]] || cr_error "the delivered CloudFront log holds fields not listed in terraform: ${extra}"
  [[ -z "$missing" ]] || cr_error "the delivered CloudFront log lacks fields terraform lists: ${missing}"
  [[ -n "$extra$missing" ]] || cr_proved "the newest CloudFront access log holds exactly the fields terraform lists"
}

if [[ "$MODE" == check ]]; then
  echo "== log arrival, ${TARGET}"
  check_streams "$APP_GROUP" web worker image
  check_streams "$NGINX_GROUP" nginx
  masking="$(printf '%s' "$GROUPS_JSON" | jq -r --arg g "$NGINX_GROUP" '.logGroups[] | select(.logGroupName == $g) | .dataProtectionStatus // "none"')"
  echo "  masking policy on ${NGINX_GROUP}: ${masking:-none} (whether it masks a given line is not read here)"
  [[ "$masking" == ACTIVATED ]] || cr_error "the masking policy on ${NGINX_GROUP} is not on (${masking:-none})"
  check_cloudfront
  finish
fi

# ── Searches ─────────────────────────────────────────────────────────────────

END="$(date -u +%s)"
START="$(( END - HOURS * 3600 ))"
SCANNED=0
BYTES=0
QUERY_ID=""

# A search left running goes on scanning, and charging, after its reader is gone.
stop_query() {
  [[ -n "$QUERY_ID" ]] || return 0
  "$AWS_BIN" logs stop-query --region us-east-1 --query-id "$QUERY_ID" </dev/null >/dev/null
}
cr_cleanup stop_query

# search <label> <query> <group...>: runs one query to its end. Sets ROWS, a JSON
# list of objects. Returns 1, with the error recorded, unless it completed.
search() {
  local label="$1" query="$2" began=$SECONDS answer status shown matched
  shift 2
  ROWS='[]'
  if ! QUERY_ID="$(aws_read logs start-query --log-group-names "$@" --start-time "$START" --end-time "$END" \
      --query-string "$query" --query queryId --output text)"; then
    QUERY_ID=""
    cr_error "${label}: the search could not start: $(aws_said)"
    return 1
  fi
  while :; do
    if ! answer="$(aws_read logs get-query-results --query-id "$QUERY_ID" --output json)"; then
      cr_error "${label}: the search's results could not be read: $(aws_said)"
      return 1
    fi
    status="$(printf '%s' "$answer" | jq -r '.status // "Unknown"')"
    case "$status" in
      Complete) break ;;
      Scheduled|Running|Unknown) ;;
      *) QUERY_ID=""; cr_error "${label}: the search ended ${status}, so what it would have found is not known"; return 1 ;;
    esac
    if (( SECONDS - began >= WAIT_SECS )); then
      cr_error "${label}: the search did not finish in ${WAIT_SECS}s and was stopped; try fewer --hours"
      return 1
    fi
    sleep "$POLL_SECS"
  done
  QUERY_ID=""
  ROWS="$(printf '%s' "$answer" | jq -c '[.results[] | map({(.field): .value}) | add]')"
  SCANNED="$(( SCANNED + $(printf '%s' "$answer" | jq '.statistics.recordsScanned // 0 | floor') ))"
  BYTES="$(( BYTES + $(printf '%s' "$answer" | jq '.statistics.bytesScanned // 0 | floor') ))"
  shown="$(printf '%s' "$ROWS" | jq length)"
  matched="$(printf '%s' "$answer" | jq '.statistics.recordsMatched // 0 | floor')"
  # A grouped query matches many lines per row, so there only a full page tells.
  if [[ "$query" == *'| stats '* ]]; then
    (( shown < MAX_ROWS )) || incomplete "${label}: cut short at ${MAX_ROWS} kinds; try fewer --hours"
  elif (( matched > shown )); then
    incomplete "${label}: cut short: ${shown} of ${matched} matching lines are shown; try fewer --hours or a --text"
  fi
}

print_lines() {
  printf '%s' "$1" | jq -r '.[] | [."@timestamp", (."@logStream" // empty), ."@message"] | join("  ")' | redact_tokens
}

# print_kinds <level> <source> <message>: jq expressions for the three columns.
print_kinds() {
  printf '%s' "$ROWS" | jq -r "
    def when: if test(\"^[0-9.]+\$\") then (tonumber / 1000 | floor | todate) else . end;
    def pad(n): tostring | . + (\" \" * ([n - length, 0] | max));
    .[] | \"\($1 | ascii_upcase | pad(6)) \(.n | pad(6)) \(.last | when | pad(24)) \($2 | pad(7)) \($3)\n         latest: \(.example)\"" \
    | redact_tokens
}

case "$MODE" in
  request)
    need_group "$APP_GROUP"; need_group "$NGINX_GROUP"
    echo "== request ${REQUEST}, ${TARGET}, last ${HOURS}h"
    if search "request" "fields @timestamp, @logStream, @message | filter @message like \"${REQUEST}\" | sort @timestamp asc | limit ${MAX_ROWS}" "$APP_GROUP" "$NGINX_GROUP"; then
      print_lines "$ROWS"
      if [[ "$ROWS" == '[]' ]] && (( SCANNED )); then echo "No line matched."; fi
    fi ;;
  service)
    group="$APP_GROUP"; [[ "$SERVICE" == nginx ]] && group="$NGINX_GROUP"
    need_group "$group"
    echo "== ${SERVICE}, ${TARGET}, last ${HOURS}h${TEXT:+, holding \"${TEXT}\"}"
    if search "$SERVICE" "fields @timestamp, @message | filter @logStream = \"${SERVICE}\"${TEXT:+ | filter @message like \"${TEXT}\"} | sort @timestamp desc | limit ${MAX_ROWS}" "$group"; then
      print_lines "$(printf '%s' "$ROWS" | jq -c reverse)"
      if [[ "$ROWS" == '[]' ]] && (( SCANNED )); then
        if [[ -n "$TEXT" ]]; then
          echo "No line matched."
        else
          incomplete "${SERVICE} logged no line in the last ${HOURS} hours; a quiet service and one that stopped shipping look the same from here (--check shows when its last line arrived)"
        fi
      fi
    fi ;;
  problems)
    need_group "$APP_GROUP"; need_group "$NGINX_GROUP"
    echo "== warnings and errors by kind, ${TARGET}, last ${HOURS}h"
    printf '%-6s %-6s %-24s %-7s %s\n' LEVEL COUNT LAST SOURCE MESSAGE
    found=0
    failed=0
    tally='stats count(*) as n, max(@timestamp) as last, latest(@message) as example by'
    order="| sort n desc | limit ${MAX_ROWS}"
    if search "application" "filter level in [\"warn\", \"error\"] | ${tally} level, msg, @logStream ${order}" "$APP_GROUP"; then
      print_kinds .level '."@logStream"' .msg
      [[ "$ROWS" == '[]' ]] || found=1
    else failed=1; fi
    if search "application text" "filter @message not like /^\\{\"ts\":/ | ${tally} @logStream ${order}" "$APP_GROUP"; then
      print_kinds '"text"' '."@logStream"' '"output that is not a structured line; --service shows it in place"'
      [[ "$ROWS" == '[]' ]] || found=1
    else failed=1; fi
    if search "nginx" "parse @message /^\\d+\\/\\d+\\/\\d+ \\d+:\\d+:\\d+ \\[(?<sev>[a-z]+)\\] \\d+#\\d+: (?:\\*\\d+ )?(?<what>[^,]+)/ | filter sev in [\"warn\", \"error\", \"crit\", \"alert\", \"emerg\"] | ${tally} sev, what ${order}" "$NGINX_GROUP"; then
      print_kinds .sev '"nginx"' .what
      [[ "$ROWS" == '[]' ]] || found=1
    else failed=1; fi
    if (( ! found && ! failed && SCANNED )); then echo "No warning or error in the lines scanned."; fi ;;
esac

echo
echo "${SCANNED} log lines scanned ($(awk -v b="$BYTES" 'BEGIN { printf "%.1f", b / 1000000 }') MB); CloudWatch charges by the data scanned."
if (( ${#CR_ERRORS[@]} == 0 && SCANNED == 0 )); then
  incomplete "no log line at all was scanned in the last ${HOURS} hours, so nothing is shown about what happened"
fi
(( SCANNED == 0 )) || cr_proved "${SCANNED} log lines shipped from ${TARGET} were read"
finish
